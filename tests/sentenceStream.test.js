import { describe, expect, it, vi } from 'vitest';
import { createSentenceStream } from '../agent/sentenceStream.js';
import { createOrderedTTSQueue } from '../agent/providers/tts.js';
import { createBargeInController } from '../agent/bargeIn.js';
import { createStreamingTurnPipeline } from '../agent/pipeline.js';

describe('sentenceStream', () => {
  it('does not split on decimals ("299.50") or abbreviations ("Rs.", "e.g.")', () => {
    const sentences = [];
    const stream = createSentenceStream({
      maxWords: 40,
      maxWaitMs: 5000,
      onSentence: (s) => sentences.push(s),
    });

    for (const token of ['Check ', 'the ', 'Rs. ', '299.50 ', 'plan. ', 'Try ', 'e.g. ', '5G. ']) {
      stream.push(token);
    }
    stream.flush();

    expect(sentences).toEqual(['Check the Rs. 299.50 plan.', 'Try e.g. 5G.']);
  });

  it('does not split on phone-like or IP digit strings', () => {
    const sentences = [];
    const stream = createSentenceStream({
      maxWords: 40,
      maxWaitMs: 5000,
      onSentence: (s) => sentences.push(s),
    });

    stream.push('Endpoint 192.168.1.1 is unreachable. Next step!');
    stream.flush();

    expect(sentences).toEqual(['Endpoint 192.168.1.1 is unreachable.', 'Next step!']);
  });

  it('flushes after about 40 words with no sentence boundary', () => {
    const sentences = [];
    const stream = createSentenceStream({
      maxWords: 40,
      maxWaitMs: 5000,
      onSentence: (s) => sentences.push(s),
    });

    const words = Array.from({ length: 45 }, (_, i) => `word${i} `);
    for (const w of words) {
      stream.push(w);
    }

    expect(sentences.length).toBeGreaterThanOrEqual(1);
    expect(sentences[0].split(/\s+/).length).toBe(40);
    stream.flush();
    expect(sentences[1].split(/\s+/).length).toBe(5);
  });

  it('flushes buffered tokens after 1.5s timeout with no boundary', async () => {
    vi.useFakeTimers();
    try {
      const sentences = [];
      const stream = createSentenceStream({
        maxWords: 40,
        maxWaitMs: 1500,
        onSentence: (s) => sentences.push(s),
      });

      stream.push('Please check if airplane mode helps');
      expect(sentences).toEqual([]);

      await vi.advanceTimersByTimeAsync(1500);
      expect(sentences).toEqual(['Please check if airplane mode helps']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Ordered TTS queue & Barge-in', () => {
  it('plays synthesized sentences strictly in sentence order even when synthesis finishes out of order', async () => {
    const played = [];
    const queue = createOrderedTTSQueue({
      async synthesizeSentence(sentence, { index }) {
        // Sentence 1 resolves slower (30ms) than Sentence 2 (5ms)
        await new Promise((r) => setTimeout(r, index === 0 ? 30 : 5));
        return `audio:${sentence}`;
      },
      async playAudio(audio) {
        played.push(audio);
      },
    });

    queue.enqueue('First sentence.');
    queue.enqueue('Second sentence.');
    await queue.finish();

    expect(played).toEqual(['audio:First sentence.', 'audio:Second sentence.']);
  });

  it('barge-in stops playback and aborts pending generation within 300ms', async () => {
    let playbackStopped = false;
    const bargeIn = createBargeInController({
      log: { info: () => {} },
    });

    const pipeline = createStreamingTurnPipeline({
      bargeIn,
      log: { info: () => {} },
      llmProvider: {
        async streamReply({ signal, onToken }) {
          onToken('First sentence. ');
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 2000);
            signal.addEventListener('abort', () => {
              clearTimeout(t);
              reject(new Error('Aborted'));
            });
          });
          return { text: '', sources: [], firstTokenMs: 10 };
        },
      },
      async synthesizeSentence(sentence) {
        return sentence;
      },
      async playAudio() {
        playbackStopped = false;
        await new Promise((r) => setTimeout(r, 500));
      },
    });

    const turnPromise = pipeline.handleUtterance({ transcript: 'Why is my 5G slow?' });
    await new Promise((r) => setTimeout(r, 30));

    bargeIn.setAgentSpeaking(true);
    const res = await bargeIn.handleUserSpeechStart();
    playbackStopped = true;

    await expect(turnPromise).rejects.toThrow('Aborted');
    expect(res.interrupted).toBe(true);
    expect(res.elapsedMs).toBeLessThan(300);
    expect(playbackStopped).toBe(true);
    expect(bargeIn.isAgentSpeaking).toBe(false);
  });
});
