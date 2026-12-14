import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../server/index.js';

const testConfig = {
  nodeEnv: 'production',
  port: 3001,
  corsOrigin: 'http://localhost:5173',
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

  it('GET /api/health returns status, version, and Supabase connectivity', async () => {
    const app = createApp({
      config: testConfig,
      supabaseClient: mockSupabase,
      vectorStore: mockVectorStore,
      log: noopLogger,
    });

    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.supabase).toEqual({ ok: true });
    expect(res.body.version).toBeDefined();
  });

  it('POST /api/token mints a 1-hour LiveKit JWT and respects CORS', async () => {
    const app = createApp({
      config: testConfig,
      supabaseClient: mockSupabase,
      vectorStore: mockVectorStore,
      log: noopLogger,
    });

    const res = await request(app)
      .post('/api/token')
      .set('Origin', 'http://localhost:5173')
      .send({ identity: 'customer_1', roomName: 'support_room_1' });

    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(res.body.token).toBeTypeOf('string');
    expect(res.body.token.split('.')).toHaveLength(3);
    expect(res.body.url).toBe('wss://example.livekit.cloud');
    expect(res.body.roomName).toBe('support_room_1');
    expect(res.body.expiresIn).toBe(3600);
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

    const bad = await request(app).get('/api/tickets/not-a-uuid');
    expect(bad.status).toBe(400);

    const found = await request(app).get('/api/tickets/11111111-1111-4111-8111-111111111111');
    expect(found.status).toBe(200);
    expect(found.body.ticket.city).toBe('Hyderabad');

    const missing = await request(app).get('/api/tickets/22222222-2222-4222-8222-222222222222');
    expect(missing.status).toBe(404);
  });
});
