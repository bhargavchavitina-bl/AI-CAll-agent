import { randomUUID } from 'node:crypto';
import { DEFAULT_API_CONNECT_OPTIONS, llm } from '@livekit/agents';
import { createTelecomChain } from '../../rag/chain.js';
import { getConfig } from '../../server/config.js';

function extractMessagesFromChatContext(chatCtx) {
  const items = chatCtx?.items || [];
  const messages = [];

  for (const item of items) {
    if (item?.type !== 'message') continue;
    if (item.role !== 'user' && item.role !== 'assistant') continue;

    const text =
      typeof item.textContent === 'string'
        ? item.textContent
        : Array.isArray(item.content)
          ? item.content.filter((c) => typeof c === 'string').join(' ')
          : String(item.content || '');

    if (text.trim()) {
      messages.push({ role: item.role, content: text.trim() });
    }
  }

  if (messages.length === 0) {
    return { userMessage: 'Hello', history: [] };
  }

  const last = messages[messages.length - 1];
  if (last.role === 'user') {
    return {
      userMessage: last.content,
      history: messages.slice(0, -1),
    };
  }

  return {
    userMessage: 'Please continue.',
    history: messages,
  };
}

function normalizeTokenForSpeech(token) {
  if (!token) return '';
  return token
    .replace(/₹\s*/g, 'Rs. ')
    .replace(/[*`#]/g, '')
    .replace(/[•|]/g, ' ')
    .replace(/\r?\n+/g, ' ');
}

class TelecomLLMStream extends llm.LLMStream {
  #chain;
  #onSources;
  #onRagDone;
  #onFirstToken;

  constructor(llmInstance, { chatCtx, toolCtx, connOptions, chain, onSources, onRagDone, onFirstToken }) {
    super(llmInstance, { chatCtx, toolCtx, connOptions });
    this.#chain = chain;
    this.#onSources = onSources;
    this.#onRagDone = onRagDone;
    this.#onFirstToken = onFirstToken;
  }

  async run() {
    const requestId = randomUUID();
    const { userMessage, history } = extractMessagesFromChatContext(this.chatCtx);
    let emitted = false;

    try {
      const result = await this.#chain.runTurn({
        userMessage,
        history,
        signal: this.abortController.signal,
        onRagDone: this.#onRagDone,
        onFirstToken: this.#onFirstToken,
        onToken: (token) => {
          if (this.abortController.signal.aborted) return;
          const clean = normalizeTokenForSpeech(token);
          if (!clean) return;
          emitted = true;
          this.queue.put({
            id: requestId,
            delta: {
              role: 'assistant',
              content: clean,
            },
          });
        },
      });

      if (!emitted && result.text && !this.abortController.signal.aborted) {
        this.queue.put({
          id: requestId,
          delta: {
            role: 'assistant',
            content: normalizeTokenForSpeech(result.text),
          },
        });
      }

      if (this.#onSources && result.sources?.length) {
        this.#onSources(result.sources, result.text);
      }
    } catch (err) {
      if (this.abortController.signal.aborted) return;
      this.logger.error({ err }, 'TelecomLLMStream turn failed');
      if (!emitted) {
        this.queue.put({
          id: requestId,
          delta: {
            role: 'assistant',
            content: 'Sorry, I hit a brief delay checking that. Could you repeat your question?',
          },
        });
      }
    }
  }
}

/**
 * LiveKit LLM adapter wrapping our LangChain.js + Groq/xAI RAG chain.
 */
export class TelecomLangChainLLM extends llm.LLM {
  #cfg;
  #chain;
  #onSources;
  #onRagDone;
  #onFirstToken;

  constructor({ config = getConfig(), chain = createTelecomChain(), onSources, onRagDone, onFirstToken } = {}) {
    super();
    this.#cfg = config.llm;
    this.#chain = chain;
    this.#onSources = onSources;
    this.#onRagDone = onRagDone;
    this.#onFirstToken = onFirstToken;
  }

  label() {
    return `${this.#cfg.provider}:${this.#cfg.model}`;
  }

  get model() {
    return this.#cfg.model;
  }

  get provider() {
    return this.#cfg.provider;
  }

  async _prewarmImpl(signal) {
    await fetch(`${this.#cfg.baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.#cfg.apiKey}` },
      signal,
    }).catch(() => {});
  }

  chat({ chatCtx, toolCtx, connOptions = DEFAULT_API_CONNECT_OPTIONS }) {
    return new TelecomLLMStream(this, {
      chatCtx,
      toolCtx,
      connOptions,
      chain: this.#chain,
      onSources: this.#onSources,
      onRagDone: this.#onRagDone,
      onFirstToken: this.#onFirstToken,
    });
  }
}

/**
 * LLM provider factory reading LLM_PROVIDER/model/baseUrl from config/env.
 */
export function createLLMProvider({ config = getConfig(), chain, onSources, onRagDone, onFirstToken } = {}) {
  const resolvedChain = chain || createTelecomChain();
  const livekitLLM = new TelecomLangChainLLM({
    config,
    chain: resolvedChain,
    onSources,
    onRagDone,
    onFirstToken,
  });

  return {
    provider: config.llm.provider,
    model: config.llm.model,
    livekitLLM,
    streamReply: (args) => resolvedChain.runTurn(args),
  };
}
