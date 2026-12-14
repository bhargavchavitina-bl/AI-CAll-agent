import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { buildInitialGreeting, createCallRecorder } from '../agent/callRecorder.js';
import { createApp } from '../server/index.js';
import {
  dnd_check,
  hashPhoneNumber,
  isValidE164,
  isWithinCallingHours,
  maskPhoneNumber,
} from '../server/lib/phone.js';

const ADMIN_KEY = 'admin_test_key_at_least_32_characters_long';

const baseConfig = {
  nodeEnv: 'production',
  port: 3001,
  corsOrigin: 'http://localhost:5173',
  logLevel: 'silent',
  livekit: {
    url: 'wss://example.livekit.cloud',
    apiKey: 'API_TEST_KEY',
    apiSecret: 'TEST_SECRET_VALUE_AT_LEAST_32_CHARS_LONG',
    sipOutboundTrunkId: 'ST_TEST_TRUNK',
  },
  supabase: {
    url: 'https://example.supabase.co',
    serviceRoleKey: 'test-service-role',
  },
  admin: {
    apiKey: ADMIN_KEY,
  },
  calling: {
    hoursStart: '09:00',
    hoursEnd: '20:00',
    timeZone: 'Asia/Kolkata',
    dndProvider: 'none',
  },
};

function createMockSupabase({ initialRows = [], initialTurns = [] } = {}) {
  const rows = [...initialRows];
  const turnRows = [...initialTurns];
  let seq = 1;
  let turnSeq = 1;

  function projectRow(row, cols) {
    if (!cols || cols === '*') return row;
    const fields = cols.split(',').map((c) => c.trim());
    const out = {};
    for (const f of fields) {
      out[f] = row[f] ?? null;
    }
    return out;
  }

  return {
    rows,
    turnRows,
    from(table) {
      if (table !== 'calls' && table !== 'call_turns') {
        throw new Error(`Unexpected table: ${table}`);
      }
      const targetRows = table === 'calls' ? rows : turnRows;

      return {
        select(cols, opts) {
          let filtered = [...targetRows];
          const headMode = Boolean(opts?.head);
          const wantsCount = opts?.count === 'exact';
          let rangeBounds = null;

          const builder = {
            eq(col, val) {
              filtered = filtered.filter((r) => r[col] === val);
              return builder;
            },
            gte(col, val) {
              filtered = filtered.filter((r) => String(r[col] || '') >= val);
              return builder;
            },
            lte(col, val) {
              filtered = filtered.filter((r) => String(r[col] || '') <= val);
              return builder;
            },
            or(expr) {
              // Parses `room_name.ilike.%q%,phone_masked.ilike.%q%`
              const match = expr.match(/%([^%]+)%/);
              const q = (match?.[1] || '').toLowerCase();
              filtered = filtered.filter(
                (r) =>
                  String(r.room_name || '').toLowerCase().includes(q) ||
                  String(r.phone_masked || '').toLowerCase().includes(q)
              );
              return builder;
            },
            order(col, { ascending = true } = {}) {
              filtered.sort((a, b) => {
                const av = a[col];
                const bv = b[col];
                if (av === bv) return 0;
                if (av == null) return ascending ? -1 : 1;
                if (bv == null) return ascending ? 1 : -1;
                return ascending ? (av < bv ? -1 : 1) : av > bv ? -1 : 1;
              });
              return builder;
            },
            range(fromIdx, toIdx) {
              rangeBounds = [fromIdx, toIdx];
              return builder;
            },
            async maybeSingle() {
              return { data: filtered[0] ? projectRow(filtered[0], cols) : null, error: null };
            },
            then(resolve) {
              if (headMode) {
                resolve({ count: filtered.length, error: null });
                return;
              }
              const total = filtered.length;
              const sliced = rangeBounds
                ? filtered.slice(rangeBounds[0], rangeBounds[1] + 1)
                : filtered;
              resolve({
                data: sliced.map((r) => projectRow(r, cols)),
                ...(wantsCount ? { count: total } : {}),
                error: null,
              });
            },
          };
          return builder;
        },
        insert(payload) {
          const suffix = String(table === 'calls' ? seq++ : turnSeq++).padStart(2, '0');
          const idPrefix =
            table === 'calls'
              ? '22222222-2222-4222-8222-2222222222'
              : '33333333-3333-4333-8333-3333333333';
          const row = {
            id: `${idPrefix}${suffix}`,
            ...(table === 'calls'
              ? {
                  outcome: null,
                  failure_reason: null,
                  answered_at: null,
                  ended_at: null,
                  duration_seconds: null,
                }
              : {}),
            ...payload,
          };
          targetRows.push(row);
          return {
            select() {
              return {
                async single() {
                  return { data: row, error: null };
                },
              };
            },
            then(resolve) {
              resolve({ data: row, error: null });
            },
          };
        },
        upsert(payload, { onConflict } = {}) {
          const existing = onConflict
            ? targetRows.find((r) => r[onConflict] === payload[onConflict])
            : null;
          let saved;
          if (existing) {
            Object.assign(existing, payload);
            saved = existing;
          } else {
            const suffix = String(seq++).padStart(2, '0');
            saved = {
              id: `22222222-2222-4222-8222-2222222222${suffix}`,
              outcome: null,
              failure_reason: null,
              answered_at: null,
              ended_at: null,
              duration_seconds: null,
              ...payload,
            };
            targetRows.push(saved);
          }
          return {
            select() {
              return {
                async single() {
                  return { data: saved, error: null };
                },
              };
            },
          };
        },
        update(patch) {
          const eqFilters = [];
          const exec = () => {
            for (const r of targetRows) {
              if (eqFilters.every(([col, val]) => r[col] === val)) {
                Object.assign(r, patch);
              }
            }
            return { error: null };
          };
          const updater = {
            eq(col, val) {
              eqFilters.push([col, val]);
              return updater;
            },
            then(resolve) {
              resolve(exec());
            },
          };
          return updater;
        },
      };
    },
  };
}

function createLoggerSpy() {
  const entries = [];
  return {
    entries,
    info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
    warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
    error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
  };
}

describe('Phone helpers & calling rules', () => {
  it('validates E.164 numbers, masks last 4 digits, and checks IST window', () => {
    expect(isValidE164('+919876543210')).toBe(true);
    expect(isValidE164('9876543210')).toBe(false);
    expect(maskPhoneNumber('+919876543210')).toBe('XXXXXXXX3210');

    // 10:30 IST == 05:00 UTC
    expect(
      isWithinCallingHours({ now: new Date('2026-04-15T05:00:00Z'), timeZone: 'Asia/Kolkata' }).allowed
    ).toBe(true);
    // 20:30 IST == 15:00 UTC
    expect(
      isWithinCallingHours({ now: new Date('2026-04-15T15:00:00Z'), timeZone: 'Asia/Kolkata' }).allowed
    ).toBe(false);
    // 08:59 IST == 03:29 UTC
    expect(
      isWithinCallingHours({ now: new Date('2026-04-15T03:29:00Z'), timeZone: 'Asia/Kolkata' }).allowed
    ).toBe(false);
  });

  it('supports pluggable dnd_check with not_checked warning and static blocklist', async () => {
    const noneRes = await dnd_check({ phoneHash: 'abc', provider: 'none' });
    expect(noneRes.status).toBe('not_checked');
    expect(noneRes.blocked).toBe(false);
    expect(noneRes.warning).toMatch(/not configured/i);

    const listed = await dnd_check({
      phoneHash: 'blocked_hash',
      provider: 'static',
      blockedHashes: ['blocked_hash'],
    });
    expect(listed.status).toBe('listed');
    expect(listed.blocked).toBe(true);
  });
});

describe('Outbound Calls API (/api/calls)', () => {
  const validNow = () => new Date('2026-04-15T06:00:00Z'); // 11:30 IST
  const mockVectorStore = { checkConnection: async () => ({ ok: true }) };

  it('rejects requests without a valid x-admin-key (401)', async () => {
    const app = createApp({
      config: baseConfig,
      supabaseClient: createMockSupabase(),
      vectorStore: mockVectorStore,
      sipService: { dispatchOutboundCall: vi.fn() },
      nowFn: validNow,
      log: createLoggerSpy(),
    });

    const missing = await request(app)
      .post('/api/calls')
      .set('Origin', 'http://localhost:5173')
      .send({});
    expect(missing.status).toBe(401);

    const wrong = await request(app)
      .post('/api/calls')
      .set('Origin', 'http://localhost:5173')
      .set('x-admin-key', 'wrong-admin-key-value')
      .send({});
    expect(wrong.status).toBe(401);
  });

  it('enforces exact validation order: consent -> E.164 phone -> purpose -> IST hours', async () => {
    const afterHours = () => new Date('2026-04-15T15:30:00Z'); // 21:00 IST
    const app = createApp({
      config: baseConfig,
      supabaseClient: createMockSupabase(),
      vectorStore: mockVectorStore,
      sipService: { dispatchOutboundCall: vi.fn(), isConfigured: () => true },
      nowFn: afterHours,
      log: createLoggerSpy(),
    });

    // Step 2: consent runs before E.164/purpose/hours even when phone is invalid and time is after-hours
    const noConsent = await request(app)
      .post('/api/calls')
      .set('Origin', 'http://localhost:5173')
      .set('x-admin-key', ADMIN_KEY)
      .send({ phone: 'bad', purpose: 'Sales pitch', consent: false });
    expect(noConsent.status).toBe(400);
    expect(noConsent.body.code).toBe('CONSENT_REQUIRED');

    // Step 3: E.164 phone runs before purpose & hours
    const badPhone = await request(app)
      .post('/api/calls')
      .set('Origin', 'http://localhost:5173')
      .set('x-admin-key', ADMIN_KEY)
      .send({ phone: '9876543210', purpose: 'Sales pitch', consent: true });
    expect(badPhone.status).toBe(400);
    expect(badPhone.body.error).toMatch(/E\.164/i);

    // Step 4: purpose runs before hours
    const badPurpose = await request(app)
      .post('/api/calls')
      .set('Origin', 'http://localhost:5173')
      .set('x-admin-key', ADMIN_KEY)
      .send({ phone: '+919876543210', purpose: 'Sales pitch', consent: true });
    expect(badPurpose.status).toBe(400);

    // Step 5: outside IST calling hours rejected with exact message
    const hoursRes = await request(app)
      .post('/api/calls')
      .set('Origin', 'http://localhost:5173')
      .set('x-admin-key', ADMIN_KEY)
      .send({
        phone: '+919876543210',
        purpose: 'Network support follow-up',
        consent: true,
      });
    expect(hoursRes.status).toBe(403);
    expect(hoursRes.body.code).toBe('OUTSIDE_CALLING_HOURS');
    expect(hoursRes.body.error).toBe('Calls can only be placed between 9:00 AM and 8:00 PM IST.');
  });

  it('blocks DND-listed numbers when provider returns blocked (403)', async () => {
    const app = createApp({
      config: baseConfig,
      supabaseClient: createMockSupabase(),
      vectorStore: mockVectorStore,
      sipService: { dispatchOutboundCall: vi.fn(), isConfigured: () => true },
      dndCheck: async () => ({ status: 'listed', blocked: true, warning: 'On DND' }),
      nowFn: validNow,
      log: createLoggerSpy(),
    });

    const res = await request(app)
      .post('/api/calls')
      .set('Origin', 'http://localhost:5173')
      .set('x-admin-key', ADMIN_KEY)
      .send({
        phone: '+919876543210',
        purpose: 'Ticket update',
        consent: true,
      });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('DND_BLOCKED');
  });

  it('records calls row as failed/sip_not_configured and returns HTTP 202 when trunk ID is empty', async () => {
    const emptyTrunkConfig = {
      ...baseConfig,
      livekit: {
        ...baseConfig.livekit,
        sipOutboundTrunkId: '',
      },
    };
    const db = createMockSupabase();
    const logSpy = createLoggerSpy();

    const app = createApp({
      config: emptyTrunkConfig,
      supabaseClient: db,
      vectorStore: mockVectorStore,
      nowFn: validNow,
      log: logSpy,
    });

    const res = await request(app)
      .post('/api/calls')
      .set('Origin', 'http://localhost:5173')
      .set('x-admin-key', ADMIN_KEY)
      .send({
        phone: '+919876543210',
        purpose: 'Network support follow-up',
        firstName: 'Aarav',
        consent: true,
      });

    expect(res.status).toBe(202);
    expect(res.body.status).toBe('failed');
    expect(res.body.failureReason).toBe('sip_not_configured');
    expect(res.body.phoneMasked).toBe('XXXXXXXX3210');
    expect(res.body.roomName).toMatch(/^call-/);
    expect(JSON.stringify(res.body)).not.toContain('9876543210');

    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].status).toBe('failed');
    expect(db.rows[0].failure_reason).toBe('sip_not_configured');
    expect(JSON.stringify(db.rows)).not.toContain('9876543210');

    const getRes = await request(app)
      .get(`/api/calls/${res.body.id}`)
      .set('Origin', 'http://localhost:5173')
      .set('x-admin-key', ADMIN_KEY);
    expect(getRes.status).toBe(200);
    expect(getRes.body).toMatchObject({
      id: res.body.id,
      roomName: res.body.roomName,
      status: 'failed',
      failureReason: 'sip_not_configured',
      phoneMasked: 'XXXXXXXX3210',
    });
  });

  it('dispatches outbound call with masked/hashed storage and enforces 3/hr number & 10/hr IP rate limits', async () => {
    const db = createMockSupabase();
    const sipDispatch = vi.fn().mockResolvedValue({ configured: true });
    const logSpy = createLoggerSpy();

    const app = createApp({
      config: baseConfig,
      supabaseClient: db,
      vectorStore: mockVectorStore,
      sipService: { dispatchOutboundCall: sipDispatch, isConfigured: () => true },
      nowFn: validNow,
      log: logSpy,
    });

    const payload = {
      phone: '+919876543210',
      purpose: 'Network support follow-up',
      firstName: 'Aarav',
      consent: true,
    };

    const res1 = await request(app)
      .post('/api/calls')
      .set('Origin', 'http://localhost:5173')
      .set('x-admin-key', ADMIN_KEY)
      .send(payload);

    expect(res1.status).toBe(201);
    expect(res1.body.phoneMasked).toBe('XXXXXXXX3210');
    expect(res1.body.roomName).toMatch(/^call-/);
    expect(res1.body.dndStatus).toBe('not_checked');
    expect(res1.body.dndWarning).toMatch(/not configured/i);
    expect(res1.body.status).toBe('dialing');
    expect(JSON.stringify(res1.body)).not.toContain('+919876543210');
    expect(sipDispatch).toHaveBeenCalledTimes(1);

    // Confirm plaintext phone number was never written to DB or logger
    expect(JSON.stringify(db.rows)).not.toContain('9876543210');
    expect(db.rows[0].phone_hash).toBe(hashPhoneNumber('+919876543210'));
    expect(JSON.stringify(logSpy.entries)).not.toContain('+919876543210');

    // Poll GET /api/calls/:id returns camelCase DTO with masked phone
    const statusRes = await request(app)
      .get(`/api/calls/${res1.body.id}`)
      .set('Origin', 'http://localhost:5173')
      .set('x-admin-key', ADMIN_KEY);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toEqual({
      id: res1.body.id,
      roomName: res1.body.roomName,
      status: 'dialing',
      failureReason: null,
      phoneMasked: 'XXXXXXXX3210',
      startedAt: res1.body.startedAt,
      answeredAt: null,
      endedAt: null,
    });

    // Calls 2 and 3 succeed; call 4 hits per-number hourly limit (3)
    const res2 = await request(app).post('/api/calls').set('Origin', 'http://localhost:5173').set('x-admin-key', ADMIN_KEY).send(payload);
    const res3 = await request(app).post('/api/calls').set('Origin', 'http://localhost:5173').set('x-admin-key', ADMIN_KEY).send(payload);
    const res4 = await request(app).post('/api/calls').set('Origin', 'http://localhost:5173').set('x-admin-key', ADMIN_KEY).send(payload);

    expect(res2.status).toBe(201);
    expect(res3.status).toBe(201);
    expect(res4.status).toBe(429);
    expect(res4.body.code).toBe('NUMBER_RATE_LIMITED');

    // Removed transcript routes no longer exist
    const removedList = await request(app).get('/api/calls').set('Origin', 'http://localhost:5173').set('x-admin-key', ADMIN_KEY);
    expect(removedList.status).toBe(404);
  });

  it('enforces default 10 calls/hour per-IP rate limit across different phone numbers', async () => {
    const db = createMockSupabase();
    const app = createApp({
      config: baseConfig,
      supabaseClient: db,
      vectorStore: mockVectorStore,
      sipService: { dispatchOutboundCall: vi.fn().mockResolvedValue({ configured: true }), isConfigured: () => true },
      nowFn: validNow,
      log: createLoggerSpy(),
    });

    for (let i = 0; i < 10; i++) {
      const ok = await request(app)
        .post('/api/calls')
        .set('Origin', 'http://localhost:5173')
        .set('x-admin-key', ADMIN_KEY)
        .send({
          phone: `+9198765400${String(i).padStart(2, '0')}`,
          purpose: 'Plan information',
          consent: true,
        });
      expect(ok.status).toBe(201);
    }

    const eleventh = await request(app)
      .post('/api/calls')
      .set('Origin', 'http://localhost:5173')
      .set('x-admin-key', ADMIN_KEY)
      .send({
        phone: '+919876540099',
        purpose: 'Plan information',
        consent: true,
      });
    expect(eleventh.status).toBe(429);
    expect(eleventh.body.code).toBe('RATE_LIMITED');
  });
});

describe('Worker Call Recorder (calls & call_turns persistence)', () => {
  it('persists test call lifecycle and ordered turns with sources and latency', async () => {
    const db = createMockSupabase();
    let tick = 0;
    const nowFn = () => new Date(Date.parse('2026-04-20T10:00:00.000Z') + tick++ * 5000);

    const recorder = createCallRecorder({
      roomName: 'telecom-support-test123',
      roomMetadata: '',
      supabaseClient: db,
      nowFn,
      log: createLoggerSpy(),
    });

    const callId = await recorder.startCall();
    expect(callId).toBeTruthy();
    expect(db.rows[0].direction).toBe('test');
    expect(db.rows[0].phone_masked).toBeUndefined();
    expect(db.rows[0].phone_hash).toBeUndefined();

    await recorder.markConnected();
    expect(db.rows[0].status).toBe('connected');
    expect(db.rows[0].answered_at).toBeTruthy();

    recorder.recordTurn({ speaker: 'customer', text: 'Check 5G plans in Hyderabad.' });
    const agentTurnIdx = recorder.recordTurn({
      speaker: 'agent',
      text: 'We have unlimited 5G plans starting at Rs. 299.',
      sources: [{ source_file: 'lauki-plans.pdf', page: 1, evidence_level: 'operator_published' }],
      latencyMs: null,
    });
    await recorder.attachLatency(agentTurnIdx, 945.4);
    await recorder.endCall();

    expect(db.turnRows).toHaveLength(2);
    expect(db.turnRows[0]).toMatchObject({
      turn_index: 0,
      speaker: 'customer',
      text: 'Check 5G plans in Hyderabad.',
    });
    expect(db.turnRows[1]).toMatchObject({
      turn_index: 1,
      speaker: 'agent',
      latency_ms: 945,
    });
    expect(db.turnRows[1].sources[0].source_file).toBe('lauki-plans.pdf');
    expect(db.rows[0].status).toBe('ended');
    expect(db.rows[0].outcome).toBe('completed');
    expect(db.rows[0].duration_seconds).toBeGreaterThan(0);
  });

  it('builds purpose-specific greeting and reuses outbound callId without storing plaintext phone', async () => {
    const existingId = '77777777-7777-4777-8777-777777777701';
    const db = createMockSupabase({
      initialRows: [
        {
          id: existingId,
          room_name: 'outbound-abc12345',
          direction: 'outbound',
          phone_masked: 'XXXXXXXX3210',
          phone_hash: 'hashed',
          purpose: 'Ticket update',
          customer_first_name: 'Aarav',
          status: 'ringing',
          started_at: '2026-04-20T10:00:00.000Z',
        },
      ],
    });

    const recorder = createCallRecorder({
      roomName: 'call-abc12345',
      roomMetadata: JSON.stringify({
        direction: 'outbound',
        callId: existingId,
        purpose: 'Ticket update',
        firstName: 'Aarav',
      }),
      supabaseClient: db,
      log: createLoggerSpy(),
    });

    expect(buildInitialGreeting(recorder.metadata)).toMatch(/Namaste Aarav!.*support ticket/i);

    const resolvedId = await recorder.startCall();
    expect(resolvedId).toBe(existingId);
    await recorder.markConnected();
    await recorder.endCall();

    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].status).toBe('ended');
    expect(db.rows[0].outcome).toBe('completed');
  });
});
