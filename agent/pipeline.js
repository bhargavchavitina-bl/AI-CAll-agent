import { initializeLogger, voice } from '@livekit/agents';
import { logger } from '../server/lib/logger.js';
import { SYSTEM_PROMPT } from '../rag/policy.js';
import { createBargeInController } from './bargeIn.js';
import { createTurnLatencyTracker } from './latency.js';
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
  latencyDebug = false,
  log = logger,
} = {}) {
  async function handleUtterance({
    turnId,
    transcript,
    history = [],
    vadEndAt = performance.now(),
    sttFinalAt = performance.now(),
  }) {
    const abortController = new AbortController();
    const tracker = createTurnLatencyTracker({
      turnId,
      vadEndAt,
      latencyDebug,
      log,
    });
    tracker.markVadEnd(vadEndAt);
    tracker.markSttFinal({ at: sttFinalAt });

    const ttsQueue = createOrderedTTSQueue({
      synthesizeSentence,
      playAudio,
      signal: abortController.signal,
      onFirstAudioByte: (ts) => {
        tracker.markTtsFirstAudio({ at: ts });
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
        onRagDone: ({ durationMs, chunkCount }) => {
          tracker.markRagDone({ durationMs, chunkCount });
        },
        onFirstToken: () => {
          tracker.markLlmFirstToken();
        },
        onToken: (token) => {
          tracker.markLlmFirstToken();
          sentenceStream.push(token);
        },
      });

      sentenceStream.flush();
      await ttsQueue.finish();

      const summary = tracker.emitSummary();

      return {
        ...result,
        turnId: summary.turnId,
        metrics: summary,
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
  callRecorder,
  log = logger,
} = {}) {
  if (!globalThis[Symbol.for('@livekit/agents:logger')]) {
    initializeLogger({ pretty: false, level: config?.logLevel || 'info' });
  }

  const stt = createSTTProvider(config);
  const tts = createTTSProvider(config);
  const latencyDebug = Boolean(config?.latency?.debug);
  const turnEndSilenceMs = config?.latency?.turnEndSilenceMs ?? 500;
  let latestSources = [];
  let activeTracker = null;
  let lastCompletedTurnLatencyMs = null;
  let pendingLatencyTurnIndex = null;

  function ensureTracker() {
    if (!activeTracker) {
      activeTracker = createTurnLatencyTracker({ latencyDebug, log });
    }
    return activeTracker;
  }

  const publishEvent = async (payload, reliable = true) => {
    if (!room?.localParticipant) return;
    try {
      const encoded = new TextEncoder().encode(JSON.stringify(payload));
      await room.localParticipant.publishData(encoded, { reliable });
    } catch (err) {
      log.warn({ err }, 'Failed to publish transcript/source event to room');
    }
  };

  const llmAdapter = createLLMProvider({
    config,
    onSources: (sources) => {
      latestSources = sources;
    },
    onRagDone: ({ durationMs, chunkCount }) => {
      ensureTracker().markRagDone({ durationMs, chunkCount });
    },
    onFirstToken: () => {
      ensureTracker().markLlmFirstToken();
    },
  });

  // Prewarm LLM TLS and TTS WebSocket connections at session initialization
  llmAdapter.livekitLLM.prewarm?.();
  tts.instance.prewarm?.();

  const agent = new voice.Agent({
    instructions: SYSTEM_PROMPT,
  });

  const session = new voice.AgentSession({
    vad,
    stt: stt.instance,
    llm: llmAdapter.livekitLLM,
    tts: tts.instance,
    aecWarmupDuration: 1500,
    turnHandling: {
      turnDetection: 'vad',
      endpointing: {
        mode: 'fixed',
        minDelay: turnEndSilenceMs,
        maxDelay: Math.max(1800, turnEndSilenceMs * 3),
      },
      interruption: {
        enabled: true,
        mode: 'vad',
        minDuration: 350,
        minWords: 1,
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

  session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
    log.info(
      { oldState: ev.oldState, newState: ev.newState },
      'Voice session user state changed'
    );
    if (ev.oldState === 'speaking' && ev.newState !== 'speaking') {
      const vadEndAt = performance.now();
      activeTracker = createTurnLatencyTracker({ vadEndAt, latencyDebug, log });
      activeTracker.markVadEnd(vadEndAt);
    }
  });

  session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
    bargeIn.setAgentSpeaking(ev.newState === 'speaking');
  });

  session.on(voice.AgentSessionEventTypes.Error, (ev) => {
    const errObj = ev?.error;
    const message = errObj?.message || String(errObj || 'Voice pipeline error');
    log.error(
      { err: errObj, source: ev?.source?.label?.() || undefined },
      'LiveKit AgentSession error'
    );
    void publishEvent({
      type: 'error',
      message: `Agent audio/pipeline error: ${message}`,
      timestamp: Date.now(),
    });
  });

  session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
    const text = ev.transcript?.trim();
    if (!text) return;

    if (ev.isFinal) {
      log.info({ textLength: text.length }, 'STT final user utterance received');
      ensureTracker().markSttFinal();
      callRecorder?.recordTurn({ speaker: 'customer', text });
    }

    void publishEvent(
      {
        type: 'transcript',
        role: 'user',
        text,
        isFinal: Boolean(ev.isFinal),
        timestamp: ev.createdAt,
      },
      Boolean(ev.isFinal)
    );
  });

  session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
    if (ev.item?.type === 'message' && ev.item?.role === 'assistant') {
      const text = ev.item.textContent || '';
      if (text.trim()) {
        const sourcesSnapshot = [...latestSources];
        const latencySnapshot = lastCompletedTurnLatencyMs;
        lastCompletedTurnLatencyMs = null;

        const recordedIdx = callRecorder?.recordTurn({
          speaker: 'agent',
          text: text.trim(),
          sources: sourcesSnapshot,
          latencyMs: latencySnapshot,
        });
        if (latencySnapshot == null && typeof recordedIdx === 'number') {
          pendingLatencyTurnIndex = recordedIdx;
        }

        void publishEvent({
          type: 'transcript',
          role: 'agent',
          text: text.trim(),
          sources: sourcesSnapshot,
          timestamp: ev.createdAt,
        });
        latestSources = [];
      }
    }
  });

  session.on(voice.AgentSessionEventTypes.MetricsCollected, (ev) => {
    const m = ev.metrics;
    const tracker = ensureTracker();
    if (m.type === 'eou_metrics') {
      tracker.markSttFinal({ durationMs: m.transcriptionDelayMs });
    } else if (m.type === 'llm_metrics') {
      tracker.markLlmFirstToken({ durationMs: m.ttftMs });
    } else if (m.type === 'tts_metrics') {
      const summary = tracker.markTtsFirstAudio({ durationMs: m.ttfbMs });
      activeTracker = null;
      if (summary && typeof summary.total_turn_ms === 'number') {
        if (pendingLatencyTurnIndex !== null) {
          callRecorder?.attachLatency(pendingLatencyTurnIndex, summary.total_turn_ms);
          pendingLatencyTurnIndex = null;
        } else {
          lastCompletedTurnLatencyMs = summary.total_turn_ms;
        }
      }
    }
  });

  session.on(voice.AgentSessionEventTypes.Close, (ev) => {
    void callRecorder?.endCall({
      outcome: ev?.error ? 'failed' : undefined,
      status: ev?.error ? 'failed' : 'ended',
      failureReason: ev?.error ? String(ev.error.message || ev.error) : null,
    });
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
