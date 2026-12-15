import { describe, expect, it } from 'vitest';
import { buildTTSModelOptions, createTTSProvider } from '../agent/providers/tts.js';
import { loadConfig } from '../server/config.js';
import { createTurnLatencyTracker } from '../agent/latency.js';
import { createStreamingTurnPipeline } from '../agent/pipeline.js';
import { isSimpleSmallTalk, trimChunkToRelevantSentences } from '../rag/chain.js';
import { createVectorStore } from '../rag/vectorStore.js';

const baseEnv = {
  LIVEKIT_URL: 'wss://example.livekit.cloud',
  LIVEKIT_API_KEY: 'lk_key',
  LIVEKIT_API_SECRET: 'lk_secret',
  GROQ_API_KEY: 'groq_key',
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'sb_role',
  ADMIN_API_KEY: 'admin_test_key_at_least_32_characters_long',
};

describe('Phase 1 config flags', () => {
  it('validates TURN_END_SILENCE_MS, LATENCY_DEBUG, LLM_MODEL, RETRIEVAL_TOP_K, and VITE_API_URL', () => {
    const defaults = loadConfig(baseEnv);
    expect(defaults.latency.turnEndSilenceMs).toBe(500);
    expect(defaults.latency.debug).toBe(false);
    expect(defaults.rag.retrievalTopK).toBe(3);

    const custom = loadConfig({
      ...baseEnv,
      TURN_END_SILENCE_MS: '420',
      LATENCY_DEBUG: 'true',
      LLM_MODEL: 'llama-3.1-8b-instant',
      RETRIEVAL_TOP_K: '4',
      VITE_API_URL: 'https://api.example.com',
    });

    expect(custom.latency.turnEndSilenceMs).toBe(420);
    expect(custom.latency.debug).toBe(true);
    expect(custom.llm.model).toBe('llama-3.1-8b-instant');
    expect(custom.rag.retrievalTopK).toBe(4);
    expect(custom.viteApiUrl).toBe('https://api.example.com');
  });

  it('fails fast on invalid VITE_API_URL, TURN_END_SILENCE_MS, empty production CORS_ORIGIN, or short ADMIN_API_KEY', () => {
    expect(() => loadConfig({ ...baseEnv, VITE_API_URL: 'not-a-url' })).toThrow(/VITE_API_URL/);
    expect(() => loadConfig({ ...baseEnv, TURN_END_SILENCE_MS: '20' })).toThrow(/TURN_END_SILENCE_MS/);
    expect(() => loadConfig({ ...baseEnv, ADMIN_API_KEY: 'too-short' })).toThrow(/ADMIN_API_KEY/);
    expect(() =>
      loadConfig({ ...baseEnv, NODE_ENV: 'production', CORS_ORIGIN: '' })
    ).toThrow(/CORS_ORIGIN/);

    const multiCors = loadConfig({
      ...baseEnv,
      CORS_ORIGIN: ' https://app.vercel.app/ , http://localhost:5173 ',
    });
    expect(multiCors.corsOrigins).toEqual(['https://app.vercel.app', 'http://localhost:5173']);
  });

  it('validates TTS_SPEED within [0.7, 1.2] and passes speed to LiveKit Cartesia TTS', () => {
    const def = loadConfig(baseEnv);
    expect(def.tts.speed).toBe(1.0);

    const slower = loadConfig({ ...baseEnv, TTS_SPEED: '0.9' });
    expect(slower.tts.speed).toBe(0.9);

    expect(() => loadConfig({ ...baseEnv, TTS_SPEED: '0.6' })).toThrow(/TTS_SPEED/);
    expect(() => loadConfig({ ...baseEnv, TTS_SPEED: '1.3' })).toThrow(/TTS_SPEED/);

    expect(buildTTSModelOptions('cartesia/sonic-3', 0.9)).toEqual({ speed: 0.9 });
    expect(buildTTSModelOptions('inworld/inworld-tts-1', 0.9)).toEqual({ speaking_rate: 0.9 });
    expect(buildTTSModelOptions('deepgram/aura-2', 0.9)).toBeUndefined();

    const tts = createTTSProvider(slower);
    expect(tts.speed).toBe(0.9);
    expect(tts.modelOptions).toEqual({ speed: 0.9 });
  });
});

describe('Turn latency instrumentation', () => {
  it('logs only one summary line when LATENCY_DEBUG=false and stage details when LATENCY_DEBUG=true', () => {
    const silentLogs = [];
    const quietLogger = { info: (obj, msg) => silentLogs.push({ obj, msg }) };

    const t1 = createTurnLatencyTracker({
      turnId: 'turn-quiet',
      vadEndAt: 1000,
      latencyDebug: false,
      log: quietLogger,
    });
    t1.markSttFinal({ at: 1120 });
    t1.markRagDone({ at: 1200, durationMs: 80, chunkCount: 3 });
    t1.markLlmFirstToken({ at: 1550 });
    const summary = t1.markTtsFirstAudio({ at: 1750 });

    expect(silentLogs).toHaveLength(1);
    expect(silentLogs[0].msg).toBe('Turn latency summary');
    expect(summary.turnId).toBe('turn-quiet');
    expect(summary.total_turn_ms).toBe(750);
    expect(summary.rag_chunks).toBe(3);
    expect(summary.slowest_stage).toBe('llm_first_token');

    const debugLogs = [];
    const verboseLogger = { info: (obj, msg) => debugLogs.push({ obj, msg }) };
    const t2 = createTurnLatencyTracker({
      turnId: 'turn-debug',
      vadEndAt: 1000,
      latencyDebug: true,
      log: verboseLogger,
    });
    t2.markVadEnd(1000);
    t2.markSttFinal({ at: 1100 });
    t2.markRagDone({ at: 1150, durationMs: 50, chunkCount: 2 });
    t2.markLlmFirstToken({ at: 1350 });
    t2.markTtsFirstAudio({ at: 1500 });

    expect(debugLogs.length).toBe(6);
    expect(debugLogs.map((l) => l.obj.stage).filter(Boolean)).toEqual([
      'vad_end',
      'stt_final',
      'rag_done',
      'llm_first_token',
      'tts_first_audio',
    ]);
  });

  it('captures turnId and per-stage breakdown through createStreamingTurnPipeline', async () => {
    const infoLogs = [];
    const pipeline = createStreamingTurnPipeline({
      latencyDebug: false,
      log: { info: (obj, msg) => infoLogs.push({ obj, msg }), warn: () => {}, error: () => {} },
      llmProvider: {
        async streamReply({ onRagDone, onToken }) {
          onRagDone({ durationMs: 42, chunkCount: 3 });
          await new Promise((r) => setTimeout(r, 15));
          onToken('Hello there. ');
          return { text: 'Hello there.', sources: [], firstTokenMs: 15 };
        },
      },
      async synthesizeSentence(sentence) {
        return `audio:${sentence}`;
      },
      async playAudio() {},
    });

    const out = await pipeline.handleUtterance({
      turnId: 'turn-pipe-1',
      transcript: 'Hello',
      vadEndAt: performance.now() - 10,
      sttFinalAt: performance.now(),
    });

    expect(out.turnId).toBe('turn-pipe-1');
    expect(out.metrics.rag_done).toBe(42);
    expect(out.metrics.rag_chunks).toBe(3);
    expect(out.metrics.total_turn_ms).toBeGreaterThanOrEqual(15);
    expect(infoLogs).toHaveLength(1);
    expect(infoLogs[0].obj.turnId).toBe('turn-pipe-1');
  });

  it('skips RAG for simple small talk and trims long chunks to relevant sentences', () => {
    expect(isSimpleSmallTalk('Hello!')).toBe(true);
    expect(isSimpleSmallTalk('Hello, good evening!')).toBe(true);
    expect(isSimpleSmallTalk('Thank you, that helps!')).toBe(true);
    expect(isSimpleSmallTalk('Okay, thanks for the help today!')).toBe(true);
    expect(isSimpleSmallTalk('What is your 299 plan?')).toBe(false);
    expect(isSimpleSmallTalk('My internet is slow in Hyderabad')).toBe(false);

    const longChunk = [
      'Section 1: Value Prepaid Plans & Pricing Catalogue',
      'Entry Starter Value 149 costs ₹149 for 28 Days with 2 GB total.',
      'Smart Monthly 249 costs ₹249 for 28 Days with 1.5 GB/day.',
      'Power 5G 299 costs ₹299 for 28 Days with 2.0 GB/day.',
      'Quarterly Saver 699 costs ₹699 for 84 Days with 1.5 GB/day.',
      'Full-Year Value 2,999 costs ₹2,999 for 365 Days with 2.0 GB/day.',
      'Additional general terms apply across circles depending on local regulations and taxes.',
    ].join('\n');

    const trimmed = trimChunkToRelevantSentences(longChunk, '299 plan 2 GB', 240);
    expect(trimmed.length).toBeLessThanOrEqual(240);
    expect(trimmed).toContain('Section 1');
    expect(trimmed).toContain('299');
  });

  it('warms vectorStore index and filters similarity results in memory', async () => {
    const mockClient = {
      from() {
        return {
          select() {
            return {
              async limit() {
                return {
                  data: [
                    {
                      id: '1',
                      content: 'Hyderabad profile',
                      metadata: { city: 'Hyderabad' },
                      source_file: 'kb.pdf',
                      source_hash: 'h1',
                      page: 4,
                      embedding: '[1,0,0]',
                    },
                    {
                      id: '2',
                      content: 'Chennai profile',
                      metadata: { city: 'Chennai' },
                      source_file: 'kb.pdf',
                      source_hash: 'h1',
                      page: 4,
                      embedding: '[1,0,0]',
                    },
                  ],
                  error: null,
                };
              },
            };
          },
        };
      },
    };

    const store = createVectorStore(mockClient);
    const warmed = await store.warmIndex();
    expect(warmed).toEqual({ warmed: true, count: 2 });

    const hits = await store.similaritySearch({
      queryEmbedding: [1, 0, 0],
      topK: 3,
      filter: { city: 'Hyderabad' },
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toBe('1');
    expect(hits[0].similarity).toBeCloseTo(1, 5);
  });
});
