import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { OpenAIEmbeddings } from '@langchain/openai';
import { getConfig } from '../server/config.js';

const WORKER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'localEmbedWorker.js'
);

let workerProc = null;
let nextRequestId = 1;
const pending = new Map();

function updateChannelRef() {
  if (!workerProc) return;
  if (pending.size > 0) {
    workerProc.ref?.();
    workerProc.channel?.ref?.();
  } else {
    workerProc.unref?.();
    workerProc.channel?.unref?.();
  }
}

function ensureWorker() {
  if (workerProc && workerProc.connected) {
    return workerProc;
  }

  workerProc = fork(WORKER_PATH, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  workerProc.unref();
  workerProc.channel?.unref?.();

  workerProc.on('message', (msg) => {
    if (!msg || !msg.id) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    updateChannelRef();
    if (msg.error) {
      entry.reject(new Error(msg.error));
    } else {
      entry.resolve(msg.result);
    }
  });

  workerProc.on('exit', (code) => {
    for (const [, entry] of pending) {
      entry.reject(new Error(`Local embedding worker exited unexpectedly (code ${code})`));
    }
    pending.clear();
    workerProc = null;
  });

  return workerProc;
}

function callWorker(payload) {
  return new Promise((resolve, reject) => {
    const proc = ensureWorker();
    const id = nextRequestId++;
    pending.set(id, { resolve, reject });
    updateChannelRef();
    proc.send({ ...payload, id });
  });
}

function createLocalEmbedder({ model, dimensions }) {
  const queryCache = new Map();
  const MAX_CACHE = 200;

  return {
    provider: 'local',
    model,
    dimensions,
    async embedQuery(text) {
      if (queryCache.has(text)) {
        return queryCache.get(text);
      }
      const vector = await callWorker({ type: 'embedQuery', model, text });
      if (queryCache.size >= MAX_CACHE) {
        const oldestKey = queryCache.keys().next().value;
        queryCache.delete(oldestKey);
      }
      queryCache.set(text, vector);
      return vector;
    },
    async embedDocuments(texts) {
      if (!texts || texts.length === 0) return [];
      return callWorker({ type: 'embedDocuments', model, texts });
    },
  };
}

function createHuggingFaceApiEmbedder({ apiKey, model, dimensions }) {
  const endpoint = `https://router.huggingface.co/hf-inference/models/${model}/pipeline/feature-extraction`;

  async function requestEmbeddings(inputs) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ inputs }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`HuggingFace embedding error (${response.status}): ${body}`);
    }

    return response.json();
  }

  return {
    provider: 'huggingface',
    model,
    dimensions,
    async embedQuery(text) {
      const res = await requestEmbeddings(text);
      return Array.isArray(res[0]) ? res[0] : res;
    },
    async embedDocuments(texts) {
      if (!texts || texts.length === 0) return [];
      return requestEmbeddings(texts);
    },
  };
}

/**
 * Embedding provider adapter.
 * Supports:
 * - local (free ONNX via @huggingface/transformers isolated in a child worker process to avoid native ORT DLL conflicts with Silero VAD)
 * - huggingface (HuggingFace Inference API)
 * - openai (OpenAI text-embedding-3-small)
 */
export function createEmbeddingsAdapter(overrideConfig) {
  const embConfig = overrideConfig || getConfig().embeddings;

  if (embConfig.provider === 'local') {
    return createLocalEmbedder(embConfig);
  }

  if (embConfig.provider === 'huggingface') {
    return createHuggingFaceApiEmbedder(embConfig);
  }

  if (embConfig.provider === 'openai') {
    const client = new OpenAIEmbeddings({
      apiKey: embConfig.apiKey,
      model: embConfig.model,
    });
    return {
      provider: 'openai',
      model: embConfig.model,
      dimensions: embConfig.dimensions,
      embedQuery: (text) => client.embedQuery(text),
      embedDocuments: (texts) => client.embedDocuments(texts),
    };
  }

  throw new Error(`Unsupported EMBEDDING_PROVIDER: ${embConfig.provider}`);
}
