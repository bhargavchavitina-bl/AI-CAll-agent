import { createClient } from '@supabase/supabase-js';
import { getConfig } from '../server/config.js';

/**
 * Supabase pgvector wrapper (the only DB access layer for knowledge_chunks and ingest_files).
 */
export function createVectorStore(supabaseClient) {
  const client =
    supabaseClient ||
    (() => {
      const { supabase } = getConfig();
      return createClient(supabase.url, supabase.serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
    })();

  return {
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
      return data;
    },

    async similaritySearch({ queryEmbedding, topK = 5, filter = {} }) {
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
