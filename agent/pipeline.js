import { initializeLogger, voice } from '@livekit/agents';
import { logger } from '../server/lib/logger.js';
import { SYSTEM_PROMPT } from '../rag/policy.js';
import { createBargeInController } from './bargeIn.js';
import { createSentenceStream } from './sentenceStream.js';
import { createLLMProvider } from './providers/llm.js';
import { createSTTProvider } from './providers/stt.js';
import { createOrderedTTSQueue, createTTSProvider } from './providers/tts.js';

/**
 * Runs a single streaming voice turn:
 * STT final utterance -> RAG/LLM streaming tokens -> sentenceStream -> ordered TTS -> playback
 * with barge-in cancellation and per-stage INFO latency logging.
 */
export function createStreamingTurnPipeline({
  llmProvider,
  synthesizeSentence,
  playAudio,
  bargeIn = createBargeInController({ log: logger }),
  log = logger,
} = {}) {
  async function handleUtterance({
    transcript,
    history = [],
    vadEndAt = performance.now(),
    sttFinalAt = performance.now(),
  }) {
    const abortController = new AbortController();
    const vadEndToSttMs = Math.max(0, Math.round(sttFinalAt - vadEndAt));
    const turnStart = performance.now();

    let firstLlmTokenAt = null;
    let firstTtsByteAt = null;

    const ttsQueue = createOrderedTTSQueue({
      synthesizeSentence,
      playAudio,
      signal: abortController.signal,
      onFirstAudioByte: (ts) => {
        firstTtsByteAt = ts;
      },
    });

    const sentenceStream = createSentenceStream({
      maxWords: 40,
      maxWaitMs: 1500,
      onSentence: (sentence) => {
        if (!abortController.signal.aborted) {
          bargeIn.setAgentSpeaking(true);
          ttsQueue.enqueue(sentence);
        }
      },
    });

    const signal = bargeIn.beginTurn({
      abortController,
      stream: sentenceStream,
      stopPlayback: () => sentenceStream.destroy(),
    });

    try {
      const result = await llmProvider.streamReply({
        userMessage: transcript,
        history,
        signal,
        onToken: (token) => {
          if (firstLlmTokenAt === null) {
            firstLlmTokenAt = performance.now();
          }
          sentenceStream.push(token);
        },
      });

      sentenceStream.flush();
      await ttsQueue.finish();

      const llmFirstTokenMs =
        firstLlmTokenAt !== null ? Math.round(firstLlmTokenAt - turnStart) : result.firstTokenMs;
      const firstTtsByteMs =
        firstTtsByteAt !== null ? Math.round(firstTtsByteAt - turnStart) : null;

      log.info(
        {
          vadEndToSttMs,
          llmFirstTokenMs,
          firstTtsByteMs,
          sourcesCount: result.sources?.length || 0,
        },
        'Voice turn latency metrics'
      );

      return {
        ...result,
        metrics: {
          vadEndToSttMs,
          llmFirstTokenMs,
          firstTtsByteMs,
        },
      };
    } finally {
      sentenceStream.destroy();
      bargeIn.endTurn();
    }
  }

  return {
    bargeIn,
    handleUtterance,
  };
}

/**
 * Builds the LiveKit AgentSession pipeline (Silero VAD -> STT -> RAG/LLM -> TTS)
 * with interruption/barge-in handling, live transcript & source-badge publishing,
 * and per-stage INFO latency logs.
 */
export function createVoiceSessionPipeline({
  vad,
  config,
  room,
  log = logger,
} = {}) {
  if (!globalThis[Symbol.for('@livekit/agents:logger')]) {
    initializeLogger({ pretty: false, level: config?.logLevel || 'info' });
  }

  const stt = createSTTProvider(config);
  const tts = createTTSProvider(config);
  let latestSources = [];

  const publishEvent = async (payload) => {
    if (!room?.localParticipant) return;
    try {
      const encoded = new TextEncoder().encode(JSON.stringify(payload));
      await room.localParticipant.publishData(encoded, { reliable: true });
    } catch (err) {
      log.warn({ err }, 'Failed to publish transcript/source event to room');
    }
  };

  const llmAdapter = createLLMProvider({
    config,
    onSources: (sources) => {
      latestSources = sources;
    },
  });

  const agent = new voice.Agent({
    instructions: SYSTEM_PROMPT,
  });

  const session = new voice.AgentSession({
    vad,
    stt: stt.instance,
    llm: llmAdapter.livekitLLM,
    tts: tts.instance,
    aecWarmupDuration: 3000,
    turnHandling: {
      turnDetection: 'vad',
      endpointing: {
        mode: 'fixed',
        minDelay: 350,
        maxDelay: 1800,
      },
      interruption: {
        enabled: true,
        mode: 'vad',
        minDuration: 600,
        minWords: 2,
      },
      preemptiveGeneration: {
        enabled: false,
      },
    },
  });

  const bargeIn = createBargeInController({
    log,
    onInterrupt: async () => {
      try {
        await session.interrupt({ force: true });
      } catch {
        // Ignore if no active speech handle
      }
    },
  });

  const stageMetrics = {
    vadEndToSttMs: null,
    llmFirstTokenMs: null,
    firstTtsByteMs: null,
  };

  session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
    bargeIn.setAgentSpeaking(ev.newState === 'speaking');
  });

  session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
    if (ev.isFinal && ev.transcript?.trim()) {
      void publishEvent({
        type: 'transcript',
        role: 'user',
        text: ev.transcript.trim(),
        timestamp: ev.createdAt,
      });
    }
  });

  session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
    if (ev.item?.type === 'message' && ev.item?.role === 'assistant') {
      const text = ev.item.textContent || '';
      if (text.trim()) {
        void publishEvent({
          type: 'transcript',
          role: 'agent',
          text: text.trim(),
          sources: latestSources,
          timestamp: ev.createdAt,
        });
        latestSources = [];
      }
    }
  });

  session.on(voice.AgentSessionEventTypes.MetricsCollected, (ev) => {
    const m = ev.metrics;
    if (m.type === 'eou_metrics') {
      stageMetrics.vadEndToSttMs = Math.round(m.transcriptionDelayMs);
    } else if (m.type === 'llm_metrics') {
      stageMetrics.llmFirstTokenMs = Math.round(m.ttftMs);
    } else if (m.type === 'tts_metrics') {
      stageMetrics.firstTtsByteMs = Math.round(m.ttfbMs);
      log.info(
        {
          vadEndToSttMs: stageMetrics.vadEndToSttMs,
          llmFirstTokenMs: stageMetrics.llmFirstTokenMs,
          firstTtsByteMs: stageMetrics.firstTtsByteMs,
        },
        'LiveKit voice stage latency'
      );
    }
  });

  return {
    agent,
    session,
    bargeIn,
    providers: {
      stt: stt.provider,
      tts: tts.provider,
      llm: llmAdapter.provider,
    },
  };
}
