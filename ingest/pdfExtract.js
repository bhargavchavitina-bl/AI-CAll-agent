import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Import internal entry directly to avoid pdf-parse v1.1.1's index.js test-file side effect.
const pdfParse = require('pdf-parse/lib/pdf-parse.js');

function cleanPageText(rawText) {
  return rawText
    .replace(/^India Telecom Network Intelligence Knowledge BasePage\s+\d+\s*/im, '')
    .replace(/India Telecom Plans & Network Knowledge Base \(Vector-Ready\)\s*(?:\|\s*)?Page\s+\d+\s+of\s+\d+\s*$/gim, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extracts per-page text from a PDF Buffer using pdf-parse while preserving page numbers
 * and column spacing on tabular rows.
 */
export async function extractPdfBufferPages(buffer) {
  const pages = [];

  await pdfParse(buffer, {
    pagerender: async (pageData) => {
      const textContent = await pageData.getTextContent();
      let lastY = null;
      let lastEndX = null;
      let text = '';

      for (const item of textContent.items) {
        const str = item.str || '';
        const x = item.transform?.[4] ?? 0;
        const y = item.transform?.[5] ?? 0;
        const width = item.width ?? 0;

        if (lastY === null || Math.abs(lastY - y) > 2) {
          text += (text ? '\n' : '') + str;
        } else {
          const gap = lastEndX !== null ? x - lastEndX : 0;
          if (gap > 8 && text && !text.endsWith(' ') && !str.startsWith(' ')) {
            text += ' | ' + str;
          } else if (gap > 1.5 && text && !text.endsWith(' ') && !str.startsWith(' ')) {
            text += ' ' + str;
          } else {
            text += str;
          }
        }

        lastY = y;
        lastEndX = x + width;
      }

      const cleaned = cleanPageText(text);
      pages.push({
        page: pages.length + 1,
        text: cleaned,
      });
      return cleaned;
    },
  });

  return pages;
}

/**
 * Reads a PDF file from disk and returns an array of `{ page, text }` objects.
 */
export async function extractPdfPages(filePath) {
  const buffer = await readFile(filePath);
  return extractPdfBufferPages(buffer);
}
