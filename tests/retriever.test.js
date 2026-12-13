import { describe, expect, it } from 'vitest';
import {
  detectCityFromQuery,
  detectIssueTypeFromQuery,
  retrieveKnowledge,
} from '../rag/retriever.js';

describe('Retriever city & issue detection', () => {
  it('detects canonical cities only when explicitly named', () => {
    expect(detectCityFromQuery('slow data indoors in Madhapur, Hyderabad, 7 PM to 10 PM on 5G')).toBe(
      'Hyderabad'
    );
    expect(detectCityFromQuery('Is Vizag network slow at night?')).toBe('Visakhapatnam');
    expect(detectCityFromQuery('My 5G internet is slow indoors')).toBeNull();
  });

  it('infers issue_type from query keywords', () => {
    expect(detectIssueTypeFromQuery('slow data indoors on 5G')).toBe('slow_data');
    expect(detectIssueTypeFromQuery('phone shows no signal at all')).toBe('no_signal');
    expect(detectIssueTypeFromQuery('high latency and jitter in video calls')).toBe('high_latency');
    expect(detectIssueTypeFromQuery('What is the 299 plan validity?')).toBe('plan_pricing');
    expect(detectIssueTypeFromQuery('How does your 249 plan compare to Jio?')).toBe('cheaper_prepaid');
  });
});

describe('retrieveKnowledge filtering', () => {
  const sampleRows = [
    {
      id: 'hyd-1',
      content: 'Hyderabad — Telangana\nDiagnostic hypotheses: High-rise apartments indoor penetration...',
      source_file: 'india-telecom-network-intelligence-kb.pdf',
      page: 4,
      metadata: { city: 'Hyderabad', issue_type: 'slow_data', evidence_level: 'general_hypothesis' },
      similarity: 0.78,
    },
    {
      id: 'gen-1',
      content: 'High cell-site load / congestion and Indoor signal penetration...',
      source_file: 'india-telecom-network-intelligence-kb.pdf',
      page: 2,
      metadata: { city: 'Unknown', issue_type: 'slow_data', evidence_level: 'general_hypothesis' },
      similarity: 0.81,
    },
    {
      id: 'che-1',
      content: 'Chennai — Tamil Nadu\nDiagnostic hypotheses: 5G coastal...',
      source_file: 'india-telecom-network-intelligence-kb.pdf',
      page: 5,
      metadata: { city: 'Chennai', issue_type: 'slow_data', evidence_level: 'general_hypothesis' },
      similarity: 0.85,
    },
    {
      id: 'mum-1',
      content: 'Mumbai — Maharashtra\nDiagnostic hypotheses: 5G high-rise...',
      source_file: 'india-telecom-network-intelligence-kb.pdf',
      page: 5,
      metadata: { city: 'Mumbai', issue_type: 'slow_data', evidence_level: 'general_hypothesis' },
      similarity: 0.84,
    },
  ];

  const mockEmbedder = {
    async embedQuery() {
      return [0.1, 0.2, 0.3];
    },
  };

  const mockVectorStore = {
    async similaritySearch({ filter, topK }) {
      return sampleRows
        .filter((row) =>
          Object.entries(filter || {}).every(([k, v]) => row.metadata[k] === v)
        )
        .slice(0, topK);
    },
  };

  it('returns Hyderabad and general congestion/indoor chunks without Chennai or Mumbai', async () => {
    const res = await retrieveKnowledge({
      query: 'slow data indoors in Madhapur, Hyderabad, 7 PM to 10 PM on 5G',
      topK: 5,
      embedder: mockEmbedder,
      vectorStore: mockVectorStore,
    });

    expect(res.found).toBe(true);
    expect(res.cityFilter).toBe('Hyderabad');
    const cities = res.results.map((r) => r.metadata.city);
    expect(cities).toContain('Hyderabad');
    expect(cities).toContain('Unknown');
    expect(cities).not.toContain('Chennai');
    expect(cities).not.toContain('Mumbai');
    expect(res.results[0]).toHaveProperty('source_file');
    expect(res.results[0]).toHaveProperty('page');
    expect(res.results[0]).toHaveProperty('evidence_level');
  });

  it('does not apply a city filter when no city is named', async () => {
    const seenFilters = [];
    const trackingStore = {
      async similaritySearch({ filter }) {
        seenFilters.push(filter);
        return [];
      },
    };

    const res = await retrieveKnowledge({
      query: 'My 5G connection is dropping on the highway',
      topK: 5,
      embedder: mockEmbedder,
      vectorStore: trackingStore,
    });

    expect(res.cityFilter).toBeNull();
    expect(res.found).toBe(false);
    expect(seenFilters.every((f) => !('city' in f))).toBe(true);
  });
});
