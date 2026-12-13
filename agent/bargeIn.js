/**
 * Coordinates barge-in interruption when Silero VAD detects user speech during agent playback.
 * Stops active audio playback, aborts pending LLM/TTS work, and records interruption latency.
 */
export function createBargeInController({ onInterrupt, log } = {}) {
  let agentSpeaking = false;
  let activeAbortController = null;
  let stopPlaybackFn = null;
  let sentenceStream = null;
  let interruptionCount = 0;

  return {
    get isAgentSpeaking() {
      return agentSpeaking;
    },

    get interruptionCount() {
      return interruptionCount;
    },

    beginTurn({ abortController = new AbortController(), stopPlayback, stream } = {}) {
      activeAbortController = abortController;
      stopPlaybackFn = stopPlayback || null;
      sentenceStream = stream || null;
      return abortController.signal;
    },

    setAgentSpeaking(speaking) {
      agentSpeaking = Boolean(speaking);
    },

    async handleUserSpeechStart({ timestamp = performance.now() } = {}) {
      if (!agentSpeaking && !activeAbortController) {
        return { interrupted: false, elapsedMs: 0 };
      }

      const start = timestamp;
      interruptionCount += 1;
      agentSpeaking = false;

      if (sentenceStream && typeof sentenceStream.destroy === 'function') {
        sentenceStream.destroy();
      }
      sentenceStream = null;

      if (activeAbortController && !activeAbortController.signal.aborted) {
        activeAbortController.abort(new Error('Barge-in interruption'));
      }
      activeAbortController = null;

      if (typeof stopPlaybackFn === 'function') {
        await Promise.resolve(stopPlaybackFn());
      }
      stopPlaybackFn = null;

      if (typeof onInterrupt === 'function') {
        await Promise.resolve(onInterrupt());
      }

      const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
      if (log) {
        log.info({ elapsedMs, interruptionCount }, 'Barge-in processed: playback and generation stopped');
      }

      return { interrupted: true, elapsedMs };
    },

    endTurn() {
      agentSpeaking = false;
      activeAbortController = null;
      stopPlaybackFn = null;
      sentenceStream = null;
    },
  };
}
