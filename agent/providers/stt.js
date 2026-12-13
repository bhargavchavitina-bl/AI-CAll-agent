import { inference } from '@livekit/agents';
import { getConfig } from '../../server/config.js';

/**
 * Streaming STT provider adapter.
 * Reads STT_PROVIDER and credentials exclusively from config/env.
 */
export function createSTTProvider(overrideConfig) {
  const cfg = overrideConfig || getConfig();
  const sttCfg = cfg.stt;

  if (sttCfg.provider === 'livekit') {
    const instance = new inference.STT({
      model: sttCfg.model,
      apiKey: cfg.livekit.apiKey,
      apiSecret: cfg.livekit.apiSecret,
    });
    return {
      provider: 'livekit',
      model: sttCfg.model,
      instance,
    };
  }

  if (sttCfg.provider === 'deepgram' || sttCfg.provider === 'openai' || sttCfg.provider === 'groq') {
    // LiveKit Inference supports custom gateway or provider adapters; fail loudly if direct plugin not wired.
    throw new Error(
      `STT_PROVIDER="${sttCfg.provider}" requires its dedicated streaming plugin or STT_PROVIDER=livekit.`
    );
  }

  throw new Error(`Unsupported STT_PROVIDER: ${sttCfg.provider}`);
}
