import 'dotenv/config';
import { z } from 'zod';

const optionalString = z
  .string()
  .optional()
  .default('')
  .transform((val) => val.trim().replace(/^["'](.*)["']$/, '$1'));

const cleanString = () =>
  z.string().transform((val) => val.trim().replace(/^["'](.*)["']$/, '$1'));

const booleanString = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((val) => val === 'true' || val === '1');

const hhmmRegex = /^([01]\d|2[0-3]):[0-5]\d$/;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  CORS_ORIGIN: z
    .string()
    .trim()
    .min(1)
    .default('http://localhost:5173')
    .refine(
      (val) =>
        val
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean)
          .every((o) => z.string().url().safeParse(o).success),
      'CORS_ORIGIN must be a valid URL or comma-separated list of URLs'
    ),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  VITE_API_URL: optionalString,

  LIVEKIT_URL: cleanString().pipe(z.string().url('LIVEKIT_URL must be a valid WebSocket/HTTP URL')),
  LIVEKIT_API_KEY: cleanString().pipe(z.string().min(1, 'LIVEKIT_API_KEY is required')),
  LIVEKIT_API_SECRET: cleanString().pipe(z.string().min(1, 'LIVEKIT_API_SECRET is required')),
  LIVEKIT_SIP_OUTBOUND_TRUNK_ID: optionalString,

  ADMIN_API_KEY: cleanString().pipe(
    z.string().min(32, 'ADMIN_API_KEY must be at least 32 characters long')
  ),
  CALL_HOURS_START: z
    .string()
    .trim()
    .regex(hhmmRegex, 'CALL_HOURS_START must be in HH:MM 24-hour format')
    .default('09:00'),
  CALL_HOURS_END: z
    .string()
    .trim()
    .regex(hhmmRegex, 'CALL_HOURS_END must be in HH:MM 24-hour format')
    .default('20:00'),
  CALL_TIMEZONE: z.string().trim().min(1).default('Asia/Kolkata'),
  DND_PROVIDER: z.enum(['none', 'static', 'webhook']).default('none'),

  TURN_END_SILENCE_MS: z.coerce.number().int().min(100).max(5000).default(500),
  LATENCY_DEBUG: booleanString,

  LLM_PROVIDER: z.enum(['groq', 'xai']).default('groq'),
  LLM_MODEL: optionalString,
  GROQ_API_KEY: optionalString,
  GROQ_MODEL: z.string().trim().min(1).default('openai/gpt-oss-20b'),
  LLM_BASE_URL: z.string().url().default('https://api.groq.com/openai/v1'),
  XAI_API_KEY: optionalString,
  XAI_MODEL: z.string().trim().min(1).default('grok-3-mini'),

  STT_PROVIDER: z.enum(['livekit', 'deepgram', 'openai', 'groq']).default('livekit'),
  STT_API_KEY: optionalString,
  STT_MODEL: z.string().trim().min(1).default('deepgram/nova-3:en'),

  TTS_PROVIDER: z.enum(['livekit', 'cartesia', 'elevenlabs', 'openai']).default('livekit'),
  TTS_API_KEY: optionalString,
  TTS_VOICE_ID: z.string().trim().min(1).default('cartesia/sonic-3:9626c31c-bec5-4cca-baa8-f8ba9e84c8bc'),
  TTS_SPEED: z.coerce
    .number()
    .min(0.7, 'TTS_SPEED must be between 0.7 and 1.2')
    .max(1.2, 'TTS_SPEED must be between 0.7 and 1.2')
    .default(1.0),

  EMBEDDING_PROVIDER: z.enum(['local', 'openai', 'huggingface']).default('local'),
  EMBEDDING_API_KEY: optionalString,
  EMBEDDING_MODEL: z.string().trim().min(1).default('Xenova/bge-small-en-v1.5'),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(384),

  SUPABASE_URL: cleanString().pipe(z.string().url('SUPABASE_URL must be a valid URL')),
  SUPABASE_SERVICE_ROLE_KEY: cleanString().pipe(
    z.string().min(1, 'SUPABASE_SERVICE_ROLE_KEY is required')
  ),

  RETRIEVAL_TOP_K: z.coerce.number().int().min(1).max(20).default(3),
  CHUNK_MIN_WORDS: z.coerce.number().int().min(50).max(500).default(150),
  CHUNK_MAX_WORDS: z.coerce.number().int().min(100).max(1000).default(350),
});

/**
 * Validates environment variables and returns a frozen typed config object.
 * Throws a descriptive Error if any required variable is missing or malformed.
 */
export function loadConfig(env = process.env) {
  const effectiveEnv =
    env.VERCEL === '1' && !String(env.CORS_ORIGIN || '').trim() && env.VERCEL_URL
      ? { ...env, CORS_ORIGIN: `https://${env.VERCEL_URL}` }
      : env;

  const parsed = envSchema.safeParse(effectiveEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  const data = parsed.data;
  const missingProviderKeys = [];

  if (data.NODE_ENV === 'production' && !String(effectiveEnv.CORS_ORIGIN || '').trim()) {
    missingProviderKeys.push('  - CORS_ORIGIN: required when NODE_ENV=production');
  }
  if (data.VITE_API_URL) {
    const urlCheck = z.string().url().safeParse(data.VITE_API_URL);
    if (!urlCheck.success) {
      missingProviderKeys.push('  - VITE_API_URL: must be a valid URL when set');
    }
  }
  try {
    Intl.DateTimeFormat('en-US', { timeZone: data.CALL_TIMEZONE });
  } catch {
    missingProviderKeys.push(`  - CALL_TIMEZONE: invalid IANA timezone "${data.CALL_TIMEZONE}"`);
  }
  if (data.LLM_PROVIDER === 'groq' && !data.GROQ_API_KEY) {
    missingProviderKeys.push('  - GROQ_API_KEY: required when LLM_PROVIDER=groq');
  }
  if (data.LLM_PROVIDER === 'xai' && !data.XAI_API_KEY) {
    missingProviderKeys.push('  - XAI_API_KEY: required when LLM_PROVIDER=xai');
  }
  if (data.STT_PROVIDER !== 'livekit' && !data.STT_API_KEY) {
    missingProviderKeys.push(`  - STT_API_KEY: required when STT_PROVIDER=${data.STT_PROVIDER}`);
  }
  if (data.TTS_PROVIDER !== 'livekit' && !data.TTS_API_KEY) {
    missingProviderKeys.push(`  - TTS_API_KEY: required when TTS_PROVIDER=${data.TTS_PROVIDER}`);
  }
  if (data.EMBEDDING_PROVIDER !== 'local' && !data.EMBEDDING_API_KEY) {
    missingProviderKeys.push(
      `  - EMBEDDING_API_KEY: required when EMBEDDING_PROVIDER=${data.EMBEDDING_PROVIDER}`
    );
  }
  if (data.CHUNK_MIN_WORDS >= data.CHUNK_MAX_WORDS) {
    missingProviderKeys.push('  - CHUNK_MIN_WORDS must be less than CHUNK_MAX_WORDS');
  }

  if (missingProviderKeys.length > 0) {
    throw new Error(`Invalid environment configuration:\n${missingProviderKeys.join('\n')}`);
  }

  const isXai = data.LLM_PROVIDER === 'xai';
  const defaultModel = isXai ? data.XAI_MODEL : data.GROQ_MODEL;

  const corsOrigins = Object.freeze(
    data.CORS_ORIGIN.split(',')
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter(Boolean)
  );

  return Object.freeze({
    nodeEnv: data.NODE_ENV,
    port: data.PORT,
    corsOrigin: data.CORS_ORIGIN,
    corsOrigins,
    logLevel: data.LOG_LEVEL,
    viteApiUrl: data.VITE_API_URL,
    livekit: Object.freeze({
      url: data.LIVEKIT_URL,
      apiKey: data.LIVEKIT_API_KEY,
      apiSecret: data.LIVEKIT_API_SECRET,
      sipOutboundTrunkId: data.LIVEKIT_SIP_OUTBOUND_TRUNK_ID,
    }),
    admin: Object.freeze({
      apiKey: data.ADMIN_API_KEY,
    }),
    calling: Object.freeze({
      hoursStart: data.CALL_HOURS_START,
      hoursEnd: data.CALL_HOURS_END,
      timeZone: data.CALL_TIMEZONE,
      dndProvider: data.DND_PROVIDER,
    }),
    latency: Object.freeze({
      turnEndSilenceMs: data.TURN_END_SILENCE_MS,
      debug: data.LATENCY_DEBUG,
    }),
    llm: Object.freeze({
      provider: data.LLM_PROVIDER,
      apiKey: isXai ? data.XAI_API_KEY : data.GROQ_API_KEY,
      model: data.LLM_MODEL || defaultModel,
      toolModel: defaultModel,
      baseUrl: isXai ? 'https://api.x.ai/v1' : data.LLM_BASE_URL,
    }),
    stt: Object.freeze({
      provider: data.STT_PROVIDER,
      apiKey: data.STT_API_KEY,
      model: data.STT_MODEL,
    }),
    tts: Object.freeze({
      provider: data.TTS_PROVIDER,
      apiKey: data.TTS_API_KEY,
      voiceId: data.TTS_VOICE_ID,
      speed: data.TTS_SPEED,
    }),
    embeddings: Object.freeze({
      provider: data.EMBEDDING_PROVIDER,
      apiKey: data.EMBEDDING_API_KEY,
      model: data.EMBEDDING_MODEL,
      dimensions: data.EMBEDDING_DIMENSIONS,
    }),
    supabase: Object.freeze({
      url: data.SUPABASE_URL,
      serviceRoleKey: data.SUPABASE_SERVICE_ROLE_KEY,
    }),
    rag: Object.freeze({
      retrievalTopK: data.RETRIEVAL_TOP_K,
      chunkMinWords: data.CHUNK_MIN_WORDS,
      chunkMaxWords: data.CHUNK_MAX_WORDS,
    }),
  });
}

let cachedConfig = null;

export function getConfig() {
  if (!cachedConfig) {
    cachedConfig = loadConfig();
  }
  return cachedConfig;
}

export function resetConfigCache() {
  cachedConfig = null;
}

export default getConfig;
