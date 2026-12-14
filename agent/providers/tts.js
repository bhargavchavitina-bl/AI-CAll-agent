import { inference } from '@livekit/agents';
import { getConfig } from '../../server/config.js';

/**
 * Ordered TTS synthesis & playback queue.
 * Dispatches synthesis in sentence order and guarantees audio plays strictly in order
 * even if a later sentence finishes synthesizing earlier.
 */
export function createOrderedTTSQueue({
  synthesizeSentence,
  playAudio,
  onFirstAudioByte,
  signal,
} = {}) {
  const slots = [];
  let nextPlayIndex = 0;
  let playing = false;
  let failed = false;
  let firstByteRecorded = false;
  let queueResolve = null;
  let queueReject = null;
  let finishedEnqueue = false;

  const donePromise = new Promise((resolve, reject) => {
    queueResolve = resolve;
    queueReject = reject;
  });

  function maybeResolve() {
    if (finishedEnqueue && !playing && !failed && nextPlayIndex >= slots.length) {
      queueResolve();
    }
  }

  async function drainPlayback() {
    if (playing || failed) return;
    playing = true;
    try {
      while (nextPlayIndex < slots.length) {
        if (signal?.aborted) {
          queueResolve();
          return;
        }
        const slot = slots[nextPlayIndex];
        if (!slot.ready) break;

        if (slot.error) {
          throw slot.error;
        }

        if (!firstByteRecorded) {
          firstByteRecorded = true;
          if (onFirstAudioByte) {
            onFirstAudioByte(slot.firstByteAt ?? performance.now());
          }
        }

        if (playAudio && slot.audio !== undefined && !signal?.aborted) {
          await playAudio(slot.audio, slot.sentence, nextPlayIndex);
        }
        nextPlayIndex += 1;
      }
      maybeResolve();
    } catch (err) {
      failed = true;
      queueReject(err);
    } finally {
      playing = false;
      if (!failed && nextPlayIndex < slots.length && slots[nextPlayIndex]?.ready && !signal?.aborted) {
        void drainPlayback();
      } else {
        maybeResolve();
      }
    }
  }

  return {
    enqueue(sentence) {
      if (signal?.aborted || !sentence) return;
      const idx = slots.length;
      const slot = { sentence, ready: false, audio: undefined, error: null, firstByteAt: null };
      slots.push(slot);

      Promise.resolve()
        .then(() => synthesizeSentence(sentence, { index: idx, signal }))
        .then((audio) => {
          if (signal?.aborted) return;
          slot.firstByteAt = performance.now();
          slot.audio = audio;
          slot.ready = true;
          void drainPlayback();
        })
        .catch((err) => {
          if (signal?.aborted) {
            slot.ready = true;
            void drainPlayback();
            return;
          }
          slot.error = err;
          slot.ready = true;
          void drainPlayback();
        });
    },

    finish() {
      finishedEnqueue = true;
      maybeResolve();
      return donePromise;
    },
  };
}

/**
 * Streaming TTS provider adapter.
 * Reads TTS_PROVIDER and TTS_VOICE_ID exclusively from config/env.
 */
export function createTTSProvider(overrideConfig) {
  const cfg = overrideConfig || getConfig();
  const ttsCfg = cfg.tts;

  if (ttsCfg.provider === 'livekit') {
    const [model, voice] = inference.parseTTSModelString(ttsCfg.voiceId);
    const instance = new inference.TTS({
      model,
      voice,
      apiKey: cfg.livekit.apiKey,
      apiSecret: cfg.livekit.apiSecret,
    });
    return {
      provider: 'livekit',
      model,
      voice,
      instance,
    };
  }

  if (ttsCfg.provider === 'cartesia' || ttsCfg.provider === 'elevenlabs' || ttsCfg.provider === 'openai') {
    throw new Error(
      `TTS_PROVIDER="${ttsCfg.provider}" requires its dedicated streaming plugin or TTS_PROVIDER=livekit.`
    );
  }

  throw new Error(`Unsupported TTS_PROVIDER: ${ttsCfg.provider}`);
}
