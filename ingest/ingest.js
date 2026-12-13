import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getConfig } from '../server/config.js';
import { logger } from '../server/lib/logger.js';
import { createEmbeddingsAdapter } from '../rag/embeddings.js';
import { createVectorStore } from '../rag/vectorStore.js';
import { computeFileHash } from './hash.js';
import { extractPdfPages } from './pdfExtract.js';
import { chunkPages } from './chunker.js';
import { redactPII } from './redact.js';

/**
 * Ingests all PDF files in docsDir into Supabase pgvector idempotently,
 * removing stale documents no longer present in docsDir.
 */
export async function ingestDocs({
  docsDir = path.resolve(process.cwd(), 'docs'),
  config = getConfig(),
  embedder = createEmbeddingsAdapter(config.embeddings),
  vectorStore = createVectorStore(),
  log = logger,
} = {}) {
  const entries = await readdir(docsDir, { withFileTypes: true });
  const pdfFiles = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.pdf'))
    .map((entry) => entry.name)
    .sort();

  const pdfSet = new Set(pdfFiles);

  const summary = {
    filesFound: pdfFiles.length,
    filesProcessed: 0,
    filesSkipped: 0,
    filesRemoved: 0,
    chunksCreated: 0,
    chunksPerDocument: {},
    redactionsTotal: 0,
  };

  if (typeof vectorStore.listIngestedFiles === 'function' && typeof vectorStore.deleteDocument === 'function') {
    const existingFiles = await vectorStore.listIngestedFiles();
    for (const row of existingFiles) {
      if (!pdfSet.has(row.source_file)) {
        await vectorStore.deleteDocument(row.source_file);
        summary.filesRemoved += 1;
        log.info({ fileName: row.source_file }, 'Removed stale document from vector store');
      }
    }
  }

  for (const fileName of pdfFiles) {
    const filePath = path.join(docsDir, fileName);
    const fileHash = await computeFileHash(filePath);
    const existing = await vectorStore.getIngestedFile(fileName);

    if (existing && existing.source_hash === fileHash) {
      summary.filesSkipped += 1;
      summary.chunksPerDocument[fileName] = 0;
      log.info({ fileName, existingChunks: existing.chunk_count }, 'Skipping unchanged PDF');
      continue;
    }

    const pages = await extractPdfPages(filePath);
    const rawChunks = chunkPages(pages, {
      sourceFile: fileName,
      minWords: config.rag.chunkMinWords,
      maxWords: config.rag.chunkMaxWords,
      overlapWords: 30,
    });

    let fileRedactions = 0;
    const sanitizedChunks = rawChunks.map((chunk) => {
      const redacted = redactPII(chunk.content);
      fileRedactions += redacted.count;
      return {
        ...chunk,
        content: redacted.text,
      };
    });

    summary.redactionsTotal += fileRedactions;
    log.info({ fileName, redactions: fileRedactions }, 'Redacted PII before embedding');

    const embeddings = await embedder.embedDocuments(sanitizedChunks.map((c) => c.content));
    const embeddedChunks = sanitizedChunks.map((chunk, idx) => ({
      ...chunk,
      embedding: embeddings[idx],
    }));

    const insertedCount = await vectorStore.replaceDocumentChunks({
      sourceFile: fileName,
      sourceHash: fileHash,
      chunks: embeddedChunks,
    });

    summary.filesProcessed += 1;
    summary.chunksCreated += insertedCount;
    summary.chunksPerDocument[fileName] = insertedCount;
    log.info(
      { fileName, chunksCreated: insertedCount, pages: pages.length },
      'Ingested PDF into vector store'
    );
  }

  return summary;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  ingestDocs()
    .then((summary) => {
      console.log('\n=== Ingestion Summary ===');
      console.log(`Files found:     ${summary.filesFound}`);
      console.log(`Files processed: ${summary.filesProcessed}`);
      console.log(`Files skipped:   ${summary.filesSkipped}`);
      console.log(`Files removed:   ${summary.filesRemoved}`);
      console.log(`Chunks created:  ${summary.chunksCreated}`);
      console.log(`PII redacted:    ${summary.redactionsTotal}`);
      console.log('Chunks per document:');
      for (const [doc, count] of Object.entries(summary.chunksPerDocument)) {
        console.log(`  - ${doc}: ${count}`);
      }
    })
    .catch((err) => {
      logger.error({ err }, 'Ingestion failed');
      console.error(`Ingestion failed: ${err.message}`);
      process.exitCode = 1;
    });
}
