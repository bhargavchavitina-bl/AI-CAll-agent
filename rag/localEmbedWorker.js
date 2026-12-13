import { pipeline } from '@huggingface/transformers';

const extractors = new Map();

async function getExtractor(model) {
  if (!extractors.has(model)) {
    extractors.set(model, pipeline('feature-extraction', model, { dtype: 'q8' }));
  }
  return extractors.get(model);
}

process.on('disconnect', () => {
  process.exit(0);
});

process.on('message', async (msg) => {
  if (!msg || !msg.id) return;
  try {
    const extractor = await getExtractor(msg.model);
    if (msg.type === 'embedQuery') {
      const output = await extractor(msg.text, { pooling: 'mean', normalize: true });
      process.send({ id: msg.id, result: Array.from(output.data) });
    } else if (msg.type === 'embedDocuments') {
      const vectors = [];
      for (const text of msg.texts || []) {
        const output = await extractor(text, { pooling: 'mean', normalize: true });
        vectors.push(Array.from(output.data));
      }
      process.send({ id: msg.id, result: vectors });
    }
  } catch (err) {
    process.send({ id: msg.id, error: err?.message || String(err) });
  }
});
