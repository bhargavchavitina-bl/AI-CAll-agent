import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/**
 * Computes a SHA-256 hex digest for a Buffer or string.
 */
export function computeBufferHash(data) {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Computes a SHA-256 hex digest for a file on disk for idempotent re-ingestion.
 */
export async function computeFileHash(filePath) {
  const buffer = await readFile(filePath);
  return computeBufferHash(buffer);
}
