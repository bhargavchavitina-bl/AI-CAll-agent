import { createClient } from '@supabase/supabase-js';
import { getConfig } from '../server/config.js';

let defaultSupabaseClient = null;

/**
 * Returns a warm singleton Supabase client using service-role credentials.
 */
export function getSupabaseClient() {
  if (!defaultSupabaseClient) {
    const { supabase } = getConfig();
    defaultSupabaseClient = createClient(supabase.url, supabase.serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return defaultSupabaseClient;
}

function parseVector(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    return raw
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map(Number);
  }
  return [];
}

function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function matchesMetadataFilter(metadata, filter) {
  if (!filter) return true;
  const entries = Object.entries(filter);
  if (entries.length === 0) return true;
  return entries.every(([k, v]) => metadata?.[k] === v);
}

/**
 * Supabase pgvector wrapper (the only DB access layer for knowledge_chunks and ingest_files).
 * Supports an optional prewarmed read-through memory index for sub-millisecond similarity search
 * on small/medium knowledge bases while preserving Supabase pgvector as the source of truth.
 */
export function createVectorStore(supabaseClient) {
  const client = supabaseClient || getSupabaseClient();
  let cachedRows = null;
  let cachedAt = 0;
  const CACHE_TTL_MS = 5 * 60 * 1000;
  const MAX_CACHE_ROWS = 1000;

  function invalidateCache() {
    cachedRows = null;
    cachedAt = 0;
  }

  return {
    async warmIndex() {
      const { data, error } = await client
        .from('knowledge_chunks')
        .select('id, content, metadata, source_file, source_hash, page, embedding')
        .limit(MAX_CACHE_ROWS + 1);

      if (error || !data || data.length > MAX_CACHE_ROWS) {
        invalidateCache();
        return { warmed: false, count: 0 };
      }

      cachedRows = data.map((row) => ({
        ...row,
        _vec: parseVector(row.embedding),
      }));
      cachedAt = Date.now();
      return { warmed: true, count: cachedRows.length };
    },

    async listIngestedFiles() {
      const { data, error } = await client
        .from('ingest_files')
        .select('source_file, source_hash, chunk_count, ingested_at');

      if (error) {
        throw new Error(`Failed to list ingest_files: ${error.message}`);
      }
      return data || [];
    },

    async getIngestedFile(sourceFile) {
      const { data, error } = await client
        .from('ingest_files')
        .select('source_file, source_hash, chunk_count, ingested_at')
        .eq('source_file', sourceFile)
        .maybeSingle();

      if (error) {
        throw new Error(`Failed to query ingest_files for ${sourceFile}: ${error.message}`);
      }
      return data;
    },

    async deleteDocument(sourceFile) {
      const { error: chunkErr } = await client
        .from('knowledge_chunks')
        .delete()
        .eq('source_file', sourceFile);

      if (chunkErr) {
        throw new Error(`Failed to delete chunks for ${sourceFile}: ${chunkErr.message}`);
      }

      const { error: fileErr } = await client
        .from('ingest_files')
        .delete()
        .eq('source_file', sourceFile);

      if (fileErr) {
        throw new Error(`Failed to delete ingest_files entry for ${sourceFile}: ${fileErr.message}`);
      }
      invalidateCache();
    },

    async replaceDocumentChunks({ sourceFile, sourceHash, chunks }) {
      const payload = chunks.map((chunk) => ({
        content: chunk.content,
        embedding: `[${chunk.embedding.join(',')}]`,
        metadata: chunk.metadata,
        page: chunk.page,
      }));

      const { data, error } = await client.rpc('replace_document_chunks', {
        p_source_file: sourceFile,
        p_source_hash: sourceHash,
        p_chunks: payload,
      });

      if (error) {
        throw new Error(`Failed to replace chunks for ${sourceFile}: ${error.message}`);
      }
      invalidateCache();
      return data;
    },

    async similaritySearch({ queryEmbedding, topK = 5, filter = {} }) {
      if (cachedRows && Date.now() - cachedAt < CACHE_TTL_MS) {
        return cachedRows
          .filter((row) => matchesMetadataFilter(row.metadata, filter))
          .map((row) => ({
            id: row.id,
            content: row.content,
            metadata: row.metadata,
            source_file: row.source_file,
            source_hash: row.source_hash,
            page: row.page,
            similarity: cosineSimilarity(queryEmbedding, row._vec),
          }))
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, topK);
      }

      const vec = `[${queryEmbedding.join(',')}]`;
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { data, error } = await client.rpc('match_knowledge_chunks', {
          query_embedding: vec,
          match_count: topK,
          filter,
        });
        if (!error) {
          return data || [];
        }
        lastError = error;
        if (!/fetch failed|network|timeout/i.test(error.message)) break;
      }
      throw new Error(`Failed to run similarity search: ${lastError.message}`);
    },

    async checkConnection() {
      const { error } = await client.from('ingest_files').select('source_file').limit(1);
      if (error) {
        return { ok: false, error: error.message };
      }
      return { ok: true };
    },
  };
}

let defaultStore = null;

export function getVectorStore() {
  if (!defaultStore) {
    defaultStore = createVectorStore();
  }
  return defaultStore;
}
