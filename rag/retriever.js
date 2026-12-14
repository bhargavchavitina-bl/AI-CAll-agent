import { getConfig } from '../server/config.js';
import { createEmbeddingsAdapter } from './embeddings.js';
import { getVectorStore } from './vectorStore.js';

const KNOWN_CITIES = [
  { canonical: 'Hyderabad', aliases: ['hyderabad', 'madhapur', 'gachibowli', 'hitec city', 'secunderabad'] },
  { canonical: 'Visakhapatnam', aliases: ['visakhapatnam', 'vizag'] },
  { canonical: 'Vijayawada', aliases: ['vijayawada'] },
  { canonical: 'Bengaluru', aliases: ['bengaluru', 'bangalore'] },
  { canonical: 'Chennai', aliases: ['chennai'] },
  { canonical: 'Mumbai', aliases: ['mumbai'] },
  { canonical: 'Delhi', aliases: ['new delhi', 'delhi'] },
  { canonical: 'Pune', aliases: ['pune'] },
  { canonical: 'Kolkata', aliases: ['kolkata', 'calcutta'] },
  { canonical: 'Jaipur', aliases: ['jaipur'] },
  { canonical: 'Lucknow', aliases: ['lucknow'] },
  { canonical: 'Kochi', aliases: ['kochi', 'cochin'] },
  { canonical: 'Guwahati', aliases: ['guwahati'] },
];

const ISSUE_KEYWORDS = [
  { issueType: 'cheaper_prepaid', terms: ['jio', 'airtel', 'compare', 'comparison', 'cheaper', 'savings'] },
  { issueType: 'plan_pricing', terms: ['plan', 'plans', 'recharge', 'validity', 'pack', 'tariff', 'booster', 'price', '149', '249', '299', '699', '849', '2999', 'add-on'] },
  { issueType: 'no_signal', terms: ['no signal', 'no service', 'emergency calls only'] },
  { issueType: 'high_latency', terms: ['latency', 'ping', 'lag', 'jitter', 'freeze', 'gaming'] },
  { issueType: 'intermittent', terms: ['intermittent', 'drops', 'disconnect', 'unstable', 'fluctuat'] },
  { issueType: 'slow_data', terms: ['slow', 'speed', 'buffering', 'congestion', 'indoor', 'data', 'fup'] },
  { issueType: 'billing', terms: ['bill', 'billing', 'invoice', 'charge', 'refund', 'payment', 'due'] },
];

/**
 * Extracts a canonical city name only when explicitly mentioned in the query.
 */
export function detectCityFromQuery(query) {
  const lower = (query || '').toLowerCase();
  for (const entry of KNOWN_CITIES) {
    for (const alias of entry.aliases) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(lower)) {
        return entry.canonical;
      }
    }
  }
  return null;
}

/**
 * Infers an issue_type metadata filter from query phrasing when clear.
 */
export function detectIssueTypeFromQuery(query) {
  const lower = (query || '').toLowerCase();
  for (const { issueType, terms } of ISSUE_KEYWORDS) {
    if (terms.some((term) => lower.includes(term))) {
      return issueType;
    }
  }
  return null;
}

function formatChunk(row) {
  return {
    id: row.id,
    content: row.content,
    source_file: row.source_file,
    page: row.page,
    evidence_level: row.metadata?.evidence_level || 'general_hypothesis',
    metadata: row.metadata || {},
    similarity: typeof row.similarity === 'number' ? row.similarity : 0,
  };
}

/**
 * Retrieves top-K relevant knowledge chunks from Supabase pgvector.
 * - Filters by city ONLY when a city is explicitly named (or supplied via parameter).
 * - When a city is named, merges city-specific chunks with general (`city: Unknown`) chunks,
 *   never pulling unrelated city profiles (e.g. Chennai or Mumbai for a Hyderabad query).
 */
export async function retrieveKnowledge({
  query,
  city = null,
  issueType = null,
  topK,
  minSimilarity = 0.25,
  embedder,
  vectorStore,
} = {}) {
  const resolvedTopK = topK ?? getConfig().rag.retrievalTopK;
  const resolvedEmbedder = embedder || createEmbeddingsAdapter();
  const resolvedStore = vectorStore || getVectorStore();

  const targetCity = city || detectCityFromQuery(query);
  const targetIssueType = issueType || detectIssueTypeFromQuery(query);

  const queryEmbedding = await resolvedEmbedder.embedQuery(query);

  let rawMatches = [];

  if (targetCity) {
    // Run city-scoped search + general technical guidance search (city: Unknown) in parallel
    // so unrelated city profiles are strictly excluded.
    const [cityRows, generalRows] = await Promise.all([
      resolvedStore.similaritySearch({
        queryEmbedding,
        topK: resolvedTopK,
        filter: { city: targetCity },
      }),
      resolvedStore.similaritySearch({
        queryEmbedding,
        topK: resolvedTopK,
        filter: { city: 'Unknown' },
      }),
    ]);

    const seen = new Set();
    const combined = [];

    // Prioritize the exact city profile/records first, then general congestion/troubleshooting chunks
    for (const row of cityRows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        combined.push({ ...row, _cityBoost: 0.12 });
      }
    }
    for (const row of generalRows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        combined.push({ ...row, _cityBoost: 0 });
      }
    }

    combined.sort(
      (a, b) => (b.similarity + b._cityBoost) - (a.similarity + a._cityBoost)
    );
    rawMatches = combined.slice(0, resolvedTopK);
  } else {
    // Single Supabase RPC round-trip; fetch extra candidates and boost matching issue_type in memory.
    const candidateLimit = targetIssueType ? Math.max(resolvedTopK * 2, 6) : resolvedTopK;
    const rows = await resolvedStore.similaritySearch({
      queryEmbedding,
      topK: candidateLimit,
      filter: {},
    });

    if (targetIssueType && rows.length > 0) {
      rows.sort((a, b) => {
        const aBoost = a.metadata?.issue_type === targetIssueType ? 0.08 : 0;
        const bBoost = b.metadata?.issue_type === targetIssueType ? 0.08 : 0;
        return (b.similarity + bBoost) - (a.similarity + aBoost);
      });
    }

    rawMatches = rows.slice(0, resolvedTopK);
  }

  const formatted = rawMatches
    .map(formatChunk)
    .filter((chunk) => chunk.similarity >= minSimilarity);

  return {
    found: formatted.length > 0,
    cityFilter: targetCity,
    issueTypeFilter: targetIssueType,
    results: formatted,
  };
}
