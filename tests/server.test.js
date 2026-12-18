import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { normalizeVercelApiUrl } from '../api/index.js';
import { createApp } from '../server/index.js';

const VERCEL_ORIGIN = 'https://ai-calling-agent-a9j13w170-bhargavchavitina-9815s-projects.vercel.app';

const testConfig = {
  nodeEnv: 'production',
  port: 3001,
  corsOrigin: `${VERCEL_ORIGIN},http://localhost:5173`,
  corsOrigins: [VERCEL_ORIGIN, 'http://localhost:5173'],
  logLevel: 'silent',
  livekit: {
    url: 'wss://example.livekit.cloud',
    apiKey: 'API_TEST_KEY',
    apiSecret: 'TEST_SECRET_VALUE_AT_LEAST_32_CHARS_LONG',
    sipOutboundTrunkId: '',
  },
  supabase: {
    url: 'https://example.supabase.co',
    serviceRoleKey: 'test-service-role',
  },
  admin: {
    apiKey: 'admin_test_key_at_least_32_characters_long',
  },
  calling: {
    hoursStart: '09:00',
    hoursEnd: '20:00',
    timeZone: 'Asia/Kolkata',
    dndProvider: 'none',
  },
};

describe('Express API routes', () => {
  const mockVectorStore = {
    async checkConnection() {
      return { ok: true };
    },
  };

  const mockSupabase = {
    from() {
      return {
        select() {
          return {
            eq(_col, id) {
              return {
                async maybeSingle() {
                  if (id === '11111111-1111-4111-8111-111111111111') {
                    return {
                      data: { id, city: 'Hyderabad', status: 'open' },
                      error: null,
                    };
                  }
                  return { data: null, error: null };
                },
              };
            },
          };
        },
      };
    },
  };

  const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };

  it('GET / and GET /api/health return status without Origin or auth', async () => {
    const app = createApp({
      config: testConfig,
      supabaseClient: mockSupabase,
      vectorStore: mockVectorStore,
      log: noopLogger,
    });

    const rootRes = await request(app).get('/');
    expect(rootRes.status).toBe(200);
    expect(rootRes.body).toEqual({ service: 'ai-calling-agent-api', status: 'ok' });

    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.supabase).toBe('ok');
    expect(res.body.version).toBeDefined();
  });

  it('POST /api/token mints a 1-hour LiveKit JWT and enforces multi-origin CORS allow/block rules', async () => {
    const logs = [];
    const app = createApp({
      config: testConfig,
      supabaseClient: mockSupabase,
      vectorStore: mockVectorStore,
      log: { info: (obj, msg) => logs.push({ obj, msg }), warn: () => {}, error: () => {} },
    });

    const res = await request(app)
      .post('/api/token')
      .set('Origin', VERCEL_ORIGIN)
      .set('x-request-id', 'req-trace-123')
      .send({ identity: 'customer_1', roomName: 'support_room_1' });

    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(VERCEL_ORIGIN);
    expect(res.headers['x-request-id']).toBe('req-trace-123');
    expect(res.body.requestId).toBe('req-trace-123');
    expect(res.body.token).toBeTypeOf('string');
    expect(res.body.token.split('.')).toHaveLength(3);
    expect(res.body.url).toBe('wss://example.livekit.cloud');
    expect(res.body.roomName).toBe('support_room_1');
    expect(res.body.expiresIn).toBe(3600);
    expect(logs.some((l) => l.obj?.requestId === 'req-trace-123' && typeof l.obj?.token_request_ms === 'number')).toBe(true);

    // Unlisted origin is blocked cleanly
    const evilRes = await request(app)
      .post('/api/token')
      .set('Origin', 'https://evil.example.com')
      .send({ identity: 'customer_1', roomName: 'support_room_1' });
    expect(evilRes.status).toBe(403);
    expect(evilRes.body.code).toBe('CORS_BLOCKED');

    // Missing Origin is blocked on non-health endpoints
    const noOriginRes = await request(app)
      .post('/api/token')
      .send({ identity: 'customer_1', roomName: 'support_room_1' });
    expect(noOriginRes.status).toBe(403);
    expect(noOriginRes.body.code).toBe('CORS_BLOCKED');
  });

  it('POST /api/token rejects invalid characters cleanly without stack traces', async () => {
    const app = createApp({
      config: testConfig,
      supabaseClient: mockSupabase,
      vectorStore: mockVectorStore,
      log: noopLogger,
    });

    const res = await request(app)
      .post('/api/token')
      .set('Origin', 'http://localhost:5173')
      .send({ roomName: 'invalid room name!' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(res.body.stack).toBeUndefined();
  });

  it('GET /api/tickets/:id validates UUIDs and returns ticket or 404', async () => {
    const app = createApp({
      config: testConfig,
      supabaseClient: mockSupabase,
      vectorStore: mockVectorStore,
      log: noopLogger,
    });

    const bad = await request(app)
      .get('/api/tickets/not-a-uuid')
      .set('Origin', 'http://localhost:5173');
    expect(bad.status).toBe(400);

    const found = await request(app)
      .get('/api/tickets/11111111-1111-4111-8111-111111111111')
      .set('Origin', 'http://localhost:5173');
    expect(found.status).toBe(200);
    expect(found.body.ticket.city).toBe('Hyderabad');

    const missing = await request(app)
      .get('/api/tickets/22222222-2222-4222-8222-222222222222')
      .set('Origin', 'http://localhost:5173');
    expect(missing.status).toBe(404);
  });

  it('allows same-origin Vercel requests based on x-forwarded-host and sec-fetch-site', async () => {
    const app = createApp({
      config: testConfig,
      supabaseClient: mockSupabase,
      vectorStore: mockVectorStore,
      log: noopLogger,
    });

    const previewHost = 'ai-calling-agent-git-main.vercel.app';
    const sameOriginPost = await request(app)
      .post('/api/token')
      .set('x-forwarded-host', previewHost)
      .set('Origin', `https://${previewHost}`)
      .send({ identity: 'caller_1', roomName: 'room_1' });
    expect(sameOriginPost.status).toBe(200);
    expect(sameOriginPost.headers['access-control-allow-origin']).toBe(`https://${previewHost}`);

    const sameOriginGet = await request(app)
      .get('/api/tickets/11111111-1111-4111-8111-111111111111')
      .set('sec-fetch-site', 'same-origin');
    expect(sameOriginGet.status).toBe(200);
  });

  it('compresses JSON responses with gzip when Accept-Encoding includes gzip', async () => {
    const app = createApp({
      config: testConfig,
      supabaseClient: mockSupabase,
      vectorStore: mockVectorStore,
      log: noopLogger,
    });

    const res = await request(app)
      .post('/api/token')
      .set('Origin', VERCEL_ORIGIN)
      .set('Accept-Encoding', 'gzip')
      .send({ identity: 'caller_gzip', roomName: 'room_gzip' });

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.body.roomName).toBe('room_gzip');
  });

  it('normalizes Vercel rewritten /api/index.js?__route=... URLs cleanly', () => {
    expect(normalizeVercelApiUrl('/api/index.js?__route=health')).toBe('/api/health');
    expect(normalizeVercelApiUrl('/api/index.js?__route=token')).toBe('/api/token');
    expect(normalizeVercelApiUrl('/api/index.js?__route=calls%2Fabc&reveal=true')).toBe(
      '/api/calls/abc?reveal=true'
    );
    expect(normalizeVercelApiUrl('/api/health')).toBe('/api/health');
  });
});
