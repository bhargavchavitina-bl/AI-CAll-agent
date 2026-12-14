import { randomUUID } from 'node:crypto';

/**
 * Tracks per-turn voice pipeline stage timings:
 * vad_end -> stt_final -> rag_done -> llm_first_token -> tts_first_audio
 * and computes total_turn_ms + slowest_stage.
 */
export function createTurnLatencyTracker({
  turnId = `turn-${randomUUID().slice(0, 8)}`,
  vadEndAt = performance.now(),
  latencyDebug = false,
  log,
} = {}) {
  const state = {
    turnId,
    vadEndAt,
    sttFinalAt: null,
    sttDurationMs: null,
    ragDoneAt: null,
    ragDurationMs: 0,
    ragChunks: 0,
    llmFirstTokenAt: null,
    llmDurationMs: null,
    ttsFirstAudioAt: null,
    ttsDurationMs: null,
    summarized: false,
  };

  function debugLog(stage, fields) {
    if (latencyDebug && log) {
      log.info({ turnId: state.turnId, stage, ...fields }, 'Turn stage latency');
    }
  }

  return {
    get turnId() {
      return state.turnId;
    },

    markVadEnd(at = performance.now()) {
      state.vadEndAt = at;
      debugLog('vad_end', { offsetMs: 0 });
    },

    markSttFinal({ at = performance.now(), durationMs } = {}) {
      state.sttFinalAt = at;
      state.sttDurationMs =
        typeof durationMs === 'number'
          ? Math.max(0, Math.round(durationMs))
          : Math.max(0, Math.round(at - state.vadEndAt));
      debugLog('stt_final', {
        stt_final_ms: state.sttDurationMs,
        offsetMs: Math.round(at - state.vadEndAt),
      });
    },

    markRagDone({ at = performance.now(), durationMs = 0, chunkCount = 0 } = {}) {
      state.ragDoneAt = at;
      state.ragDurationMs = Math.max(0, Math.round(durationMs));
      state.ragChunks = chunkCount;
      debugLog('rag_done', {
        rag_done_ms: state.ragDurationMs,
        rag_chunks: state.ragChunks,
        offsetMs: Math.round(at - state.vadEndAt),
      });
    },

    markLlmFirstToken({ at = performance.now(), durationMs } = {}) {
      if (state.llmFirstTokenAt !== null) return;
      state.llmFirstTokenAt = at;
      const baseAt = state.ragDoneAt ?? state.sttFinalAt ?? state.vadEndAt;
      state.llmDurationMs =
        typeof durationMs === 'number'
          ? Math.max(0, Math.round(durationMs))
          : Math.max(0, Math.round(at - baseAt));
      debugLog('llm_first_token', {
        llm_first_token_ms: state.llmDurationMs,
        offsetMs: Math.round(at - state.vadEndAt),
      });
    },

    markTtsFirstAudio({ at = performance.now(), durationMs } = {}) {
      if (state.ttsFirstAudioAt !== null) return null;
      state.ttsFirstAudioAt = at;
      const baseAt = state.llmFirstTokenAt ?? state.sttFinalAt ?? state.vadEndAt;
      state.ttsDurationMs =
        typeof durationMs === 'number'
          ? Math.max(0, Math.round(durationMs))
          : Math.max(0, Math.round(at - baseAt));
      debugLog('tts_first_audio', {
        tts_first_audio_ms: state.ttsDurationMs,
        offsetMs: Math.round(at - state.vadEndAt),
      });
      return this.emitSummary();
    },

    getSummary() {
      const sttMs = state.sttDurationMs ?? 0;
      const ragMs = state.ragDurationMs ?? 0;
      const llmMs = state.llmDurationMs ?? 0;
      const ttsMs = state.ttsDurationMs ?? 0;

      const totalTurnMs =
        state.ttsFirstAudioAt !== null
          ? Math.max(0, Math.round(state.ttsFirstAudioAt - state.vadEndAt))
          : sttMs + ragMs + llmMs + ttsMs;

      const stages = [
        ['stt_final', sttMs],
        ['rag_done', ragMs],
        ['llm_first_token', llmMs],
        ['tts_first_audio', ttsMs],
      ];
      stages.sort((a, b) => b[1] - a[1]);

      return {
        turnId: state.turnId,
        vad_end: 0,
        stt_final: sttMs,
        rag_done: ragMs,
        rag_chunks: state.ragChunks,
        llm_first_token: llmMs,
        tts_first_audio: ttsMs,
        total_turn_ms: totalTurnMs,
        slowest_stage: stages[0][0],
        slowest_stage_ms: stages[0][1],
      };
    },

    emitSummary() {
      if (state.summarized) return this.getSummary();
      state.summarized = true;
      const summary = this.getSummary();
      if (log) {
        log.info(summary, 'Turn latency summary');
      }
      return summary;
    },
  };
}
