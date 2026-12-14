import { randomUUID } from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { AgentDispatchClient, RoomServiceClient, SipClient } from 'livekit-server-sdk';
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

const TELECOM_AGENT_NAME = 'telecom-agent';

const phoneSchema = z
  .string()
  .trim()
  .regex(
    E164_PHONE_REGEX,
    'Phone number must be in E.164 format (+ followed by 8 to 15 digits, e.g. +919876543210).'
  );

const purposeSchema = z.enum(ALLOWED_CALL_PURPOSES, {
  errorMap: () => ({
    message: `purpose must be one of: ${ALLOWED_CALL_PURPOSES.join(', ')}`,
  }),
});

const firstNameSchema = z
  .string()
  .trim()
  .max(40, 'First name must be 40 characters or fewer')
  .optional()
  .default('');

const uuidSchema = z.string().uuid();

const SAFE_CALL_COLUMNS =
  'id, room_name, phone_masked, status, failure_reason, started_at, answered_at, ended_at';

function toLiveKitHttpHost(wsOrHttpUrl) {
  return wsOrHttpUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
}

export function createDefaultSipService(config) {
  const host = toLiveKitHttpHost(config.livekit.url);
  const roomClient = new RoomServiceClient(host, config.livekit.apiKey, config.livekit.apiSecret);
  const dispatchClient = new AgentDispatchClient(
    host,
    config.livekit.apiKey,
    config.livekit.apiSecret
  );
  const sipClient = new SipClient(host, config.livekit.apiKey, config.livekit.apiSecret);

  return {
    isConfigured() {
      return Boolean(config.livekit?.sipOutboundTrunkId);
    },

    async dispatchOutboundCall({ roomName, phone, callId, purpose, firstName, onStatusUpdate }) {
      const trunkId = config.livekit?.sipOutboundTrunkId;
      if (!trunkId) {
        return { configured: false };
      }

      const metadata = JSON.stringify({
        direction: 'outbound',
        purpose,
        firstName: firstName || '',
        callId,
      });

      await roomClient.createRoom({
        name: roomName,
        metadata,
      });

      await dispatchClient.createDispatch(roomName, TELECOM_AGENT_NAME, { metadata });
      await onStatusUpdate?.('ringing');

      // Kick off SIP participant dialing without blocking the HTTP response so UI polling tracks Dialing -> Ringing -> Connected -> Ended.
      void sipClient
        .createSipParticipant(trunkId, phone, roomName, {
          participantIdentity: `sip-${callId.slice(0, 8)}`,
          participantName: firstName || 'Customer',
          waitUntilAnswered: true,
        })
        .then(async () => {
          await onStatusUpdate?.('connected');
        })
        .catch(async (err) => {
          await onStatusUpdate?.('failed', err?.message || 'sip_dial_failed');
        });

      return { configured: true };
    },
  };
}

export function createCallsRouter({
  config,
  supabaseClient,
  sipService,
  dndCheck = dnd_check,
  nowFn = () => new Date(),
  postRateLimitMax = 10,
  perNumberHourlyMax = 3,
  log = logger,
} = {}) {
  const router = express.Router();
  const resolvedSipService = sipService || createDefaultSipService(config);

  const ipLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: postRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many calls to this number. Try again later.',
      code: 'RATE_LIMITED',
    },
  });

  // Strict validation order 2–5 before IP rate-limiter (step 1 is adminAuthMiddleware)
  function validateCallPreconditions(req, res, next) {
    const body = req.body || {};

    // 2. Consent check
    if (body.consent !== true) {
      return res.status(400).json({
        error: 'Please confirm the customer has agreed to receive this call.',
        code: 'CONSENT_REQUIRED',
      });
    }

    // 3. E.164 phone format check
    const rawPhone = typeof body.phone === 'string' ? body.phone : '';
    const parsedPhone = phoneSchema.safeParse(rawPhone);
    if (!parsedPhone.success) {
      return res.status(400).json({
        error: parsedPhone.error.issues[0]?.message || 'Invalid E.164 phone number.',
        code: 'VALIDATION_ERROR',
      });
    }

    // 4. Allowed purpose & optional firstName check
    const parsedPurpose = purposeSchema.safeParse(body.purpose);
    if (!parsedPurpose.success) {
      return res.status(400).json({
        error: parsedPurpose.error.issues[0]?.message || 'Invalid call purpose.',
        code: 'VALIDATION_ERROR',
      });
    }

    const parsedName = firstNameSchema.safeParse(body.firstName);
    if (!parsedName.success) {
      return res.status(400).json({
        error: parsedName.error.issues[0]?.message || 'Invalid first name.',
        code: 'VALIDATION_ERROR',
      });
    }

    // 5. IST calling-hours guard (09:00–20:00)
    const hoursCheck = isWithinCallingHours({
      now: nowFn(),
      start: config.calling.hoursStart,
      end: config.calling.hoursEnd,
      timeZone: config.calling.timeZone,
    });
    if (!hoursCheck.allowed) {
      return res.status(403).json({
        error: 'Calls can only be placed between 9:00 AM and 8:00 PM IST.',
        code: 'OUTSIDE_CALLING_HOURS',
      });
    }

    req.validatedCall = {
      phone: parsedPhone.data,
      purpose: parsedPurpose.data,
      firstName: parsedName.data,
    };
    return next();
  }

  // POST /api/calls — Place an outbound call with ordered server-side safety enforcement
  router.post('/', validateCallPreconditions, ipLimiter, async (req, res, next) => {
    try {
      const { phone, purpose, firstName } = req.validatedCall;
      const phoneMasked = maskPhoneNumber(phone);
      const phoneHash = hashPhoneNumber(phone);

      // 6. Per-destination-number hourly rate limit (max 3/hr)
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
          error: 'Too many calls to this number. Try again later.',
          code: 'NUMBER_RATE_LIMITED',
        });
      }

      // 7. Pluggable DND check
      const dnd = await dndCheck({
        phoneNumber: phone,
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

      const roomName = `call-${randomUUID().slice(0, 8)}`;
      const startedAtIso = nowFn().toISOString();

      const { data: created, error: insertErr } = await supabaseClient
        .from('calls')
        .insert({
          room_name: roomName,
          direction: 'outbound',
          phone_masked: phoneMasked,
          phone_hash: phoneHash,
          purpose,
          customer_first_name: firstName || null,
          status: 'dialing',
          dnd_status: dnd.status,
          consent_recorded: true,
          started_at: startedAtIso,
        })
        .select('id, room_name, status, phone_masked, dnd_status, started_at')
        .single();

      if (insertErr) {
        return next(new Error(`Failed to create call record: ${insertErr.message}`));
      }

      const updateStatus = async (status, failureReason = null) => {
        const patch = { status };
        if (status === 'connected') {
          patch.answered_at = nowFn().toISOString();
        }
        if (status === 'failed') {
          patch.outcome = 'failed';
          patch.failure_reason = failureReason;
          patch.ended_at = nowFn().toISOString();
        }
        await supabaseClient.from('calls').update(patch).eq('id', created.id);
      };

      const trunkConfigured =
        typeof resolvedSipService.isConfigured === 'function'
          ? resolvedSipService.isConfigured()
          : Boolean(config.livekit?.sipOutboundTrunkId);

      if (!trunkConfigured) {
        await updateStatus('failed', 'sip_not_configured');
        log.info(
          { callId: created.id, roomName, phoneMasked, purpose, dndStatus: dnd.status },
          'Outbound call recorded as failed (sip_not_configured)'
        );

        return res.status(202).json({
          id: created.id,
          roomName: created.room_name,
          status: 'failed',
          failureReason: 'sip_not_configured',
          phoneMasked: created.phone_masked,
          dndStatus: created.dnd_status,
          dndWarning: dnd.warning || null,
          startedAt: created.started_at,
        });
      }

      try {
        await resolvedSipService.dispatchOutboundCall({
          roomName,
          phone,
          callId: created.id,
          purpose,
          firstName,
          onStatusUpdate: updateStatus,
        });

        log.info(
          { callId: created.id, roomName, phoneMasked, purpose, dndStatus: dnd.status },
          'Outbound SIP call dispatched'
        );

        return res.status(201).json({
          id: created.id,
          roomName: created.room_name,
          status: 'dialing',
          phoneMasked: created.phone_masked,
          dndStatus: created.dnd_status,
          dndWarning: dnd.warning || null,
          startedAt: created.started_at,
        });
      } catch (sipErr) {
        await updateStatus('failed', sipErr.message);
        log.warn(
          { callId: created.id, roomName, phoneMasked, reason: sipErr.message },
          'Outbound SIP dispatch failed'
        );

        return res.status(sipErr.statusCode || 502).json({
          id: created.id,
          roomName: created.room_name,
          status: 'failed',
          failureReason: sipErr.message,
          phoneMasked: created.phone_masked,
          error: sipErr.message,
          code: sipErr.code || 'SIP_DISPATCH_FAILED',
        });
      }
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/calls/:id — Call status & masked metadata (used for 2s polling)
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

      return res.status(200).json({
        id: data.id,
        roomName: data.room_name,
        status: data.status,
        failureReason: data.failure_reason,
        phoneMasked: data.phone_masked,
        startedAt: data.started_at,
        answeredAt: data.answered_at,
        endedAt: data.ended_at,
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
