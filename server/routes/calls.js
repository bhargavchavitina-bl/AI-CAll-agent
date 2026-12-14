import { randomUUID } from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { RoomServiceClient, SipClient } from 'livekit-server-sdk';
import { z } from 'zod';
import { logger } from '../lib/logger.js';
import {
  dnd_check,
  E164_PHONE_REGEX,
  hashPhoneNumber,
  isWithinCallingHours,
  maskPhoneNumber,
} from '../lib/phone.js';

export const ALLOWED_CALL_PURPOSES = [
  'Network support follow-up',
  'Plan information',
  'Ticket update',
];

const createCallSchema = z.object({
  phoneNumber: z
    .string()
    .trim()
    .regex(E164_PHONE_REGEX, 'Phone number must be in E.164 format (e.g. +919876543210)'),
  purpose: z.enum(ALLOWED_CALL_PURPOSES, {
    errorMap: () => ({
      message: `purpose must be one of: ${ALLOWED_CALL_PURPOSES.join(', ')}`,
    }),
  }),
  customerFirstName: z
    .string()
    .trim()
    .max(40, 'First name must be 40 characters or fewer')
    .optional()
    .default(''),
  consent: z.literal(true, {
    errorMap: () => ({
      message: 'Explicit customer consent (consent: true) is required to place an outbound call',
    }),
  }),
});

const uuidSchema = z.string().uuid();

const SAFE_CALL_COLUMNS =
  'id, room_name, direction, phone_masked, purpose, customer_first_name, status, outcome, failure_reason, started_at, answered_at, ended_at, duration_seconds, dnd_status, consent_recorded';

const listCallsQuerySchema = z.object({
  direction: z.enum(['test', 'outbound']).optional(),
  outcome: z.string().trim().min(1).max(40).optional(),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  search: z.string().trim().max(80).optional(),
  page: z.coerce.number().int().min(1).default(1),
});

function parseDateBound(raw, boundary) {
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const suffix = boundary === 'start' ? 'T00:00:00.000+05:30' : 'T23:59:59.999+05:30';
    const parsed = new Date(`${raw}${suffix}`);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function formatIstForExport(isoString) {
  if (!isoString) return 'N/A';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return 'N/A';
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'medium',
    hour12: true,
  }).format(date)} IST`;
}

function formatDurationForExport(seconds) {
  if (typeof seconds !== 'number' || Number.isNaN(seconds)) return 'N/A';
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function formatCallTranscriptTxt(call, turns) {
  const header = [
    `Call ID: ${call.id}`,
    `Room: ${call.room_name}`,
    `Direction: ${call.direction === 'outbound' ? 'Outbound' : 'Test'}`,
    `Number: ${call.direction === 'test' ? 'Browser' : call.phone_masked || 'N/A'}`,
    ...(call.purpose ? [`Purpose: ${call.purpose}`] : []),
    ...(call.customer_first_name ? [`Customer: ${call.customer_first_name}`] : []),
    `Started: ${formatIstForExport(call.started_at)}`,
    `Duration: ${formatDurationForExport(call.duration_seconds)}`,
    `Status: ${call.status}${call.outcome ? ` (${call.outcome})` : ''}`,
    '------------------------------------------------------------',
  ];

  const lines = turns.map((turn) => {
    const label = turn.speaker === 'customer' ? 'Customer' : 'Agent';
    const time = formatIstForExport(turn.created_at);
    const latency = typeof turn.latency_ms === 'number' ? ` [${turn.latency_ms} ms]` : '';
    const line = `#${turn.turn_index + 1} [${time}] ${label}${latency}: ${turn.text}`;
    if (Array.isArray(turn.sources) && turn.sources.length > 0) {
      const refs = turn.sources
        .map((s) => `${s.source_file} p.${s.page} (${s.evidence_level})`)
        .join('; ');
      return `${line}\n  Sources: ${refs}`;
    }
    return line;
  });

  return `${[...header, ...lines].join('\n')}\n`;
}

function toLiveKitHttpHost(wsOrHttpUrl) {
  return wsOrHttpUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
}

export function createDefaultSipService(config) {
  const host = toLiveKitHttpHost(config.livekit.url);
  const roomClient = new RoomServiceClient(host, config.livekit.apiKey, config.livekit.apiSecret);
  const sipClient = new SipClient(host, config.livekit.apiKey, config.livekit.apiSecret);

  return {
    async dispatchOutboundCall({ roomName, phoneNumber, callId, purpose, customerFirstName }) {
      const trunkId = config.livekit.sipTrunkId;
      if (!trunkId) {
        const err = new Error('LIVEKIT_SIP_TRUNK_ID is not configured on the server');
        err.statusCode = 503;
        err.code = 'SIP_TRUNK_NOT_CONFIGURED';
        throw err;
      }

      await roomClient.createRoom({
        name: roomName,
        metadata: JSON.stringify({
          direction: 'outbound',
          callId,
          purpose,
          customerFirstName,
        }),
      });

      await sipClient.createSipParticipant(trunkId, phoneNumber, roomName, {
        participantIdentity: `sip-${callId.slice(0, 8)}`,
        participantName: customerFirstName || 'Customer',
        waitUntilAnswered: false,
      });
    },
  };
}

export function createCallsRouter({
  config,
  supabaseClient,
  sipService,
  dndCheck = dnd_check,
  nowFn = () => new Date(),
  postRateLimitMax = 20,
  perNumberHourlyMax = 3,
  log = logger,
} = {}) {
  const router = express.Router();
  const resolvedSipService = sipService || createDefaultSipService(config);

  const postLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: postRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many outbound call requests from this IP. Please try again later.',
      code: 'RATE_LIMITED',
    },
  });

  // POST /api/calls — Place an outbound call with full server-side safety enforcement
  router.post('/', postLimiter, async (req, res, next) => {
    try {
      const parsed = createCallSchema.safeParse(req.body || {});
      if (!parsed.success) {
        const err = new Error(parsed.error.issues[0]?.message || 'Invalid call request payload');
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        err.details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
        return next(err);
      }

      const { phoneNumber, purpose, customerFirstName } = parsed.data;
      const phoneMasked = maskPhoneNumber(phoneNumber);
      const phoneHash = hashPhoneNumber(phoneNumber);

      // 1. Calling-hours guard (09:00–20:00 IST)
      const hoursCheck = isWithinCallingHours({
        now: nowFn(),
        start: config.calling.hoursStart,
        end: config.calling.hoursEnd,
        timeZone: config.calling.timeZone,
      });
      if (!hoursCheck.allowed) {
        return res.status(403).json({
          error: `Outbound calls are allowed only between ${config.calling.hoursStart} and ${config.calling.hoursEnd} IST (${hoursCheck.timeZone}). Current time is ${hoursCheck.currentTime}.`,
          code: 'OUTSIDE_CALLING_HOURS',
        });
      }

      // 2. Pluggable DND check
      const dnd = await dndCheck({
        phoneNumber,
        phoneHash,
        provider: config.calling.dndProvider,
      });
      if (dnd.blocked) {
        log.warn({ phoneMasked, dndStatus: dnd.status }, 'Blocked outbound call due to DND list');
        return res.status(403).json({
          error: 'Outbound call blocked: destination number is on the DND list.',
          code: 'DND_BLOCKED',
          dndStatus: dnd.status,
        });
      }

      // 3. Per-destination-number hourly rate limit (e.g. max 3 calls/hour)
      const oneHourAgoIso = new Date(nowFn().getTime() - 60 * 60 * 1000).toISOString();
      const { count, error: countErr } = await supabaseClient
        .from('calls')
        .select('id', { count: 'exact', head: true })
        .eq('phone_hash', phoneHash)
        .gte('started_at', oneHourAgoIso);

      if (countErr) {
        return next(new Error(`Failed to verify destination rate limit: ${countErr.message}`));
      }
      if ((count ?? 0) >= perNumberHourlyMax) {
        return res.status(429).json({
          error: `Rate limit exceeded for ${phoneMasked}: maximum ${perNumberHourlyMax} calls per hour allowed.`,
          code: 'NUMBER_RATE_LIMITED',
        });
      }

      const roomName = `outbound-${randomUUID().slice(0, 8)}`;
      const startedAtIso = nowFn().toISOString();

      const { data: created, error: insertErr } = await supabaseClient
        .from('calls')
        .insert({
          room_name: roomName,
          direction: 'outbound',
          phone_masked: phoneMasked,
          phone_hash: phoneHash,
          purpose,
          customer_first_name: customerFirstName || null,
          status: 'dialing',
          dnd_status: dnd.status,
          consent_recorded: true,
          started_at: startedAtIso,
        })
        .select('id, room_name, status, phone_masked, purpose, customer_first_name, dnd_status, started_at')
        .single();

      if (insertErr) {
        return next(new Error(`Failed to create call record: ${insertErr.message}`));
      }

      try {
        await resolvedSipService.dispatchOutboundCall({
          roomName,
          phoneNumber,
          callId: created.id,
          purpose,
          customerFirstName,
        });

        await supabaseClient
          .from('calls')
          .update({ status: 'ringing' })
          .eq('id', created.id);

        log.info(
          { callId: created.id, roomName, phoneMasked, purpose, dndStatus: dnd.status },
          'Outbound SIP call dispatched'
        );

        return res.status(201).json({
          id: created.id,
          roomName: created.room_name,
          status: 'ringing',
          phoneMasked: created.phone_masked,
          dndStatus: created.dnd_status,
          dndWarning: dnd.warning || null,
          startedAt: created.started_at,
        });
      } catch (sipErr) {
        await supabaseClient
          .from('calls')
          .update({
            status: 'failed',
            outcome: 'failed',
            failure_reason: sipErr.message,
            ended_at: new Date().toISOString(),
          })
          .eq('id', created.id);

        log.warn(
          { callId: created.id, roomName, phoneMasked, reason: sipErr.message },
          'Outbound SIP dispatch failed'
        );

        return res.status(sipErr.statusCode || 502).json({
          id: created.id,
          roomName: created.room_name,
          status: 'failed',
          error: sipErr.message,
          code: sipErr.code || 'SIP_DISPATCH_FAILED',
        });
      }
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/calls — Searchable, filterable, paginated call history (20 per page, newest first)
  router.get('/', async (req, res, next) => {
    try {
      const parsedQuery = listCallsQuerySchema.safeParse(req.query || {});
      if (!parsedQuery.success) {
        const err = new Error(parsedQuery.error.issues[0]?.message || 'Invalid list query parameters');
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        return next(err);
      }

      const { direction, outcome, from, to, search, page } = parsedQuery.data;
      const pageSize = 20;
      const offset = (page - 1) * pageSize;

      let query = supabaseClient
        .from('calls')
        .select(SAFE_CALL_COLUMNS, { count: 'exact' })
        .order('started_at', { ascending: false });

      if (direction) {
        query = query.eq('direction', direction);
      }
      if (outcome) {
        query = query.eq('outcome', outcome);
      }

      const fromIso = parseDateBound(from, 'start');
      if (from && !fromIso) {
        const err = new Error('Invalid "from" date filter');
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        return next(err);
      }
      if (fromIso) {
        query = query.gte('started_at', fromIso);
      }

      const toIso = parseDateBound(to, 'end');
      if (to && !toIso) {
        const err = new Error('Invalid "to" date filter');
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        return next(err);
      }
      if (toIso) {
        query = query.lte('started_at', toIso);
      }

      if (search) {
        const cleanSearch = search.replace(/[,()%]/g, '').trim();
        if (cleanSearch) {
          query = query.or(
            `room_name.ilike.%${cleanSearch}%,phone_masked.ilike.%${cleanSearch}%`
          );
        }
      }

      const { data, count, error } = await query.range(offset, offset + pageSize - 1);
      if (error) {
        return next(new Error(`Failed to list calls: ${error.message}`));
      }

      const total = count ?? (data ? data.length : 0);
      return res.status(200).json({
        calls: data || [],
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
      });
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/calls/:id/turns — Transcript turns ordered by turn_index
  router.get('/:id/turns', async (req, res, next) => {
    try {
      const parsedId = uuidSchema.safeParse(req.params.id);
      if (!parsedId.success) {
        const err = new Error('Call id must be a valid UUID');
        err.statusCode = 400;
        err.code = 'INVALID_CALL_ID';
        return next(err);
      }

      const { data: call, error: callErr } = await supabaseClient
        .from('calls')
        .select(SAFE_CALL_COLUMNS)
        .eq('id', parsedId.data)
        .maybeSingle();

      if (callErr) {
        return next(new Error(`Failed to fetch call: ${callErr.message}`));
      }
      if (!call) {
        return res.status(404).json({ error: 'Call not found', code: 'CALL_NOT_FOUND' });
      }

      const revealRequested = req.query.reveal === 'true';
      if (revealRequested) {
        log.warn(
          { callId: call.id, phoneMasked: call.phone_masked },
          'Admin requested phone reveal on transcript turns; plaintext phone numbers are not stored in DB'
        );
      }

      const { data: turns, error: turnsErr } = await supabaseClient
        .from('call_turns')
        .select('id, call_id, turn_index, speaker, text, sources, latency_ms, created_at')
        .eq('call_id', parsedId.data)
        .order('turn_index', { ascending: true });

      if (turnsErr) {
        return next(new Error(`Failed to fetch call turns: ${turnsErr.message}`));
      }

      return res.status(200).json({
        call: {
          ...call,
          ...(revealRequested ? { reveal_unavailable: true } : {}),
        },
        turns: turns || [],
      });
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/calls/:id/export?format=txt — Plain-text transcript download with masked phone numbers
  router.get('/:id/export', async (req, res, next) => {
    try {
      const parsedId = uuidSchema.safeParse(req.params.id);
      if (!parsedId.success) {
        const err = new Error('Call id must be a valid UUID');
        err.statusCode = 400;
        err.code = 'INVALID_CALL_ID';
        return next(err);
      }

      const format = String(req.query.format || 'txt').toLowerCase();
      if (format !== 'txt') {
        const err = new Error('Unsupported export format. Only format=txt is supported.');
        err.statusCode = 400;
        err.code = 'UNSUPPORTED_EXPORT_FORMAT';
        return next(err);
      }

      const { data: call, error: callErr } = await supabaseClient
        .from('calls')
        .select(SAFE_CALL_COLUMNS)
        .eq('id', parsedId.data)
        .maybeSingle();

      if (callErr) {
        return next(new Error(`Failed to fetch call for export: ${callErr.message}`));
      }
      if (!call) {
        return res.status(404).json({ error: 'Call not found', code: 'CALL_NOT_FOUND' });
      }

      const revealRequested = req.query.reveal === 'true';
      if (revealRequested) {
        log.warn(
          { callId: call.id, phoneMasked: call.phone_masked },
          'Admin requested phone reveal on transcript export; plaintext phone numbers are not stored in DB'
        );
      }

      const { data: turns, error: turnsErr } = await supabaseClient
        .from('call_turns')
        .select('id, call_id, turn_index, speaker, text, sources, latency_ms, created_at')
        .eq('call_id', parsedId.data)
        .order('turn_index', { ascending: true });

      if (turnsErr) {
        return next(new Error(`Failed to fetch call turns for export: ${turnsErr.message}`));
      }

      const safeRoom = String(call.room_name || call.id).replace(/[^a-zA-Z0-9._-]/g, '_');
      const txtBody = formatCallTranscriptTxt(call, turns || []);

      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="transcript-${safeRoom}.txt"`);
      return res.status(200).send(txtBody);
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/calls/:id — Call metadata & live status (used for 2s polling)
  router.get('/:id', async (req, res, next) => {
    try {
      const parsedId = uuidSchema.safeParse(req.params.id);
      if (!parsedId.success) {
        const err = new Error('Call id must be a valid UUID');
        err.statusCode = 400;
        err.code = 'INVALID_CALL_ID';
        return next(err);
      }

      const { data, error } = await supabaseClient
        .from('calls')
        .select(SAFE_CALL_COLUMNS)
        .eq('id', parsedId.data)
        .maybeSingle();

      if (error) {
        return next(new Error(`Failed to fetch call: ${error.message}`));
      }
      if (!data) {
        return res.status(404).json({ error: 'Call not found', code: 'CALL_NOT_FOUND' });
      }

      const revealRequested = req.query.reveal === 'true';
      if (revealRequested) {
        log.warn(
          { callId: data.id, phoneMasked: data.phone_masked },
          'Admin requested phone reveal; plaintext phone numbers are not stored in DB'
        );
      }

      return res.status(200).json({
        call: {
          ...data,
          ...(revealRequested ? { reveal_unavailable: true } : {}),
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
