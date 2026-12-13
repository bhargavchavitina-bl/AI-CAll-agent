const ABBREVIATIONS = new Set([
  'rs.',
  'dr.',
  'mr.',
  'mrs.',
  'ms.',
  'st.',
  'no.',
  'vs.',
  'etc.',
  'approx.',
  'min.',
  'max.',
  'e.g.',
  'i.e.',
  'u.s.',
  'a.m.',
  'p.m.',
]);

function countWords(text) {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function isProtectedBoundary(buffer, punctIndex) {
  const ch = buffer[punctIndex];
  if (ch !== '.') return false;

  const prevChar = punctIndex > 0 ? buffer[punctIndex - 1] : '';
  const nextChar = punctIndex + 1 < buffer.length ? buffer[punctIndex + 1] : '';

  // Never split decimals or IP/phone-like digit strings (e.g. "299.50", "192.168.1.1")
  if (/\d/.test(prevChar) && /\d/.test(nextChar)) {
    return true;
  }

  // Never split mid-token like "e.g." before the second dot
  if (/[a-z]/i.test(prevChar) && /[a-z]/i.test(nextChar)) {
    return true;
  }

  // Extract trailing token ending at punctIndex
  let start = punctIndex;
  while (start > 0 && !/\s/.test(buffer[start - 1])) {
    start -= 1;
  }
  const token = buffer.slice(start, punctIndex + 1).toLowerCase();

  if (ABBREVIATIONS.has(token)) {
    return true;
  }

  // Single-letter initials/acronyms like "A." or "e.g."
  if (/^(?:[a-z]\.){1,4}$/i.test(token)) {
    return true;
  }

  return false;
}

function findNextSentenceEnd(buffer) {
  for (let i = 0; i < buffer.length - 1; i += 1) {
    const ch = buffer[i];
    if (ch !== '.' && ch !== '!' && ch !== '?') continue;

    // Require whitespace after punctuation (allow optional closing quote/paren before whitespace)
    let after = i + 1;
    while (after < buffer.length && /["')\]]/.test(buffer[after])) {
      after += 1;
    }

    if (after >= buffer.length || !/\s/.test(buffer[after])) {
      continue;
    }

    if (isProtectedBoundary(buffer, i)) {
      continue;
    }

    return after;
  }
  return -1;
}

/**
 * Buffers streamed LLM tokens into speakable sentences for low-latency TTS.
 * - Splits on `. ! ?` followed by whitespace while protecting decimals, abbreviations, and digit strings.
 * - Flushes when reaching maxWords (~40) or maxWaitMs (1500ms) without punctuation.
 */
export function createSentenceStream({
  maxWords = 40,
  maxWaitMs = 1500,
  onSentence,
} = {}) {
  let buffer = '';
  let timer = null;
  let destroyed = false;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function emit(text) {
    const cleaned = text.trim();
    if (!cleaned || destroyed) return;
    if (onSentence) {
      onSentence(cleaned);
    }
  }

  function armTimer() {
    clearTimer();
    if (!buffer.trim() || destroyed || maxWaitMs <= 0) return;
    timer = setTimeout(() => {
      timer = null;
      if (buffer.trim() && !destroyed) {
        const out = buffer;
        buffer = '';
        emit(out);
      }
    }, maxWaitMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function drain() {
    while (!destroyed) {
      const endIdx = findNextSentenceEnd(buffer);
      if (endIdx === -1) break;
      const sentence = buffer.slice(0, endIdx);
      buffer = buffer.slice(endIdx).replace(/^\s+/, '');
      emit(sentence);
    }

    // Flush at word limit only on a trailing whitespace boundary so we don't chop a word in half
    if (!destroyed && countWords(buffer) >= maxWords && /\s$/.test(buffer)) {
      const out = buffer;
      buffer = '';
      clearTimer();
      emit(out);
      return;
    }

    if (buffer.trim()) {
      armTimer();
    } else {
      clearTimer();
    }
  }

  return {
    push(token) {
      if (destroyed || !token) return;
      buffer += token;
      drain();
    },

    flush() {
      clearTimer();
      if (destroyed) return;
      const remaining = buffer.trim();
      buffer = '';
      if (remaining) {
        emit(remaining);
      }
    },

    destroy() {
      destroyed = true;
      clearTimer();
      buffer = '';
    },

    get buffered() {
      return buffer;
    },
  };
}
