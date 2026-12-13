import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractPdfPages } from '../ingest/pdfExtract.js';
import { chunkPages, countWords, DATA_QUALITY_NOTICE } from '../ingest/chunker.js';
import { redactPII } from '../ingest/redact.js';
import { computeBufferHash } from '../ingest/hash.js';
import { ingestDocs } from '../ingest/ingest.js';

const KB_PDF = path.resolve(process.cwd(), 'docs', 'india-telecom-knowledge-base-and-plans.pdf');

describe('PDF extraction & chunking', () => {
  it('extracts all 6 pages from the India telecom plans & network KB PDF with page numbers', async () => {
    const pages = await extractPdfPages(KB_PDF);
    expect(pages).toHaveLength(6);
    expect(pages[0].page).toBe(1);
    expect(pages[5].page).toBe(6);
    expect(pages[0].text).toContain('India Telecom Plans & Network Knowledge Base');
  });

  it('extracts prepaid plans, competitor comparisons, and all 13 city profiles with data-quality notice', async () => {
    const pages = await extractPdfPages(KB_PDF);
    const chunks = chunkPages(pages, {
      sourceFile: 'india-telecom-knowledge-base-and-plans.pdf',
      minWords: 150,
      maxWords: 350,
    });

    const plans = chunks.find((c) => c.metadata.category === 'prepaid_plans');
    expect(plans).toBeDefined();
    expect(plans.metadata.evidence_level).toBe('operator_published');
    expect(plans.content).toContain('Starter Value 149');

    const comparison = chunks.find((c) => c.metadata.category === 'competitor_comparison');
    expect(comparison).toBeDefined();
    expect(comparison.content).toContain('Jio');
    expect(comparison.content).toContain('Airtel');

    const cityChunks = chunks.filter((c) => c.metadata.category === 'city_profile');
    expect(cityChunks).toHaveLength(13);

    const hyderabad = cityChunks.find((c) => c.metadata.city === 'Hyderabad');
    expect(hyderabad).toBeDefined();
    expect(hyderabad.content).toContain(DATA_QUALITY_NOTICE);
    expect(hyderabad.metadata.state).toBe('Telangana');
    expect(hyderabad.metadata.evidence_level).toBe('general_hypothesis');
    expect(hyderabad.metadata.verified_at).toBeNull();

    const vizag = cityChunks.find((c) => c.metadata.city === 'Visakhapatnam');
    expect(vizag).toBeDefined();
    expect(vizag.metadata.state).toBe('Andhra Pradesh');

    const delhi = cityChunks.find((c) => c.metadata.city === 'Delhi');
    expect(delhi).toBeDefined();
    expect(delhi.metadata.state).toBe('NCT of Delhi');
  });

  it('splits long sections near 150-350 words with overlap', () => {
    const paragraphs = Array.from({ length: 12 }, (_, idx) => {
      const words = Array.from({ length: 55 }, (__, w) => `word${idx}_${w}`).join(' ');
      return `Item ${idx + 1}: ${words}`;
    }).join('\n');

    const chunks = chunkPages([{ page: 1, text: `2. Long Section\n${paragraphs}` }], {
      sourceFile: 'test.pdf',
      minWords: 150,
      maxWords: 350,
      overlapWords: 30,
    });

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(countWords(chunk.content)).toBeLessThanOrEqual(380);
    }
  });
});

describe('PII redaction', () => {
  it('redacts Indian phone numbers, emails, and account IDs without touching prices or time windows', () => {
    const input =
      'Customer support on Rs. 299.50 plan called from +91 98765 43210 or 9811223344, email user@example.in, account id: ACCT998811, window 19:00-22:00 on 5G.';
    const res = redactPII(input);

    expect(res.counts.phone).toBe(2);
    expect(res.counts.email).toBe(1);
    expect(res.counts.accountId).toBe(1);
    expect(res.count).toBe(4);
    expect(res.text).toContain('Customer support');
    expect(res.text).toContain('Rs. 299.50');
    expect(res.text).toContain('19:00-22:00');
    expect(res.text).not.toContain('98765');
    expect(res.text).not.toContain('9811223344');
    expect(res.text).not.toContain('user@example.in');
    expect(res.text).not.toContain('ACCT998811');
  });
});

describe('Idempotent ingestion & stale removal', () => {
  it('removes stale PDFs, ingests new PDFs, and skips unchanged files on a second run', async () => {
    const storedFiles = new Map([
      ['old-kb.pdf', { source_file: 'old-kb.pdf', source_hash: 'oldhash', chunk_count: 10 }],
    ]);
    const deletedFiles = [];
    let replaceCalls = 0;

    const mockVectorStore = {
      async listIngestedFiles() {
        return Array.from(storedFiles.values());
      },
      async deleteDocument(sourceFile) {
        deletedFiles.push(sourceFile);
        storedFiles.delete(sourceFile);
      },
      async getIngestedFile(sourceFile) {
        return storedFiles.get(sourceFile) || null;
      },
      async replaceDocumentChunks({ sourceFile, sourceHash, chunks }) {
        replaceCalls += 1;
        storedFiles.set(sourceFile, {
          source_file: sourceFile,
          source_hash: sourceHash,
          chunk_count: chunks.length,
        });
        return chunks.length;
      },
    };

    const mockEmbedder = {
      async embedDocuments(texts) {
        return texts.map(() => new Array(384).fill(0.01));
      },
    };

    const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };
    const mockConfig = { rag: { chunkMinWords: 150, chunkMaxWords: 350 } };

    const first = await ingestDocs({
      docsDir: path.resolve(process.cwd(), 'docs'),
      config: mockConfig,
      embedder: mockEmbedder,
      vectorStore: mockVectorStore,
      log: noopLogger,
    });

    expect(deletedFiles).toEqual(['old-kb.pdf']);
    expect(first.filesRemoved).toBe(1);
    expect(first.filesProcessed).toBe(1);
    expect(first.filesSkipped).toBe(0);
    expect(first.chunksCreated).toBe(19);
    expect(replaceCalls).toBe(1);

    const second = await ingestDocs({
      docsDir: path.resolve(process.cwd(), 'docs'),
      config: mockConfig,
      embedder: mockEmbedder,
      vectorStore: mockVectorStore,
      log: noopLogger,
    });

    expect(second.filesRemoved).toBe(0);
    expect(second.filesProcessed).toBe(0);
    expect(second.filesSkipped).toBe(1);
    expect(second.chunksCreated).toBe(0);
    expect(replaceCalls).toBe(1);
    expect(computeBufferHash('abc')).toHaveLength(64);
  });
});
