import { describe, expect, it } from 'vitest';
import { createTelecomTools } from '../rag/tools.js';

describe('LangChain telecom tools', () => {
  it('create_ticket strips phone numbers and emails before saving to Supabase', async () => {
    let insertedRow = null;

    const mockSupabase = {
      from(table) {
        expect(table).toBe('tickets');
        return {
          insert(row) {
            insertedRow = row;
            return {
              select() {
                return {
                  async single() {
                    return {
                      data: {
                        id: '11111111-2222-3333-4444-555555555555',
                        status: 'open',
                        created_at: '2026-12-13T06:30:00Z',
                      },
                      error: null,
                    };
                  },
                };
              },
            };
          },
        };
      },
    };

    const { createTicketTool } = createTelecomTools({ supabaseClient: mockSupabase });
    const rawResult = await createTicketTool.invoke({
      city: 'Hyderabad',
      locality: 'Madhapur',
      operator: 'Lauki Telecom',
      symptom: 'Slow 5G data; call me on +91 98765 43210 or email raj@example.com',
      time_observed: '7 PM to 10 PM daily',
      indoor_outdoor: 'indoors',
      device_model: 'Pixel 8',
      tests_performed: 'Toggled airplane mode',
      customer_impact: 'Video calls freeze',
    });

    const parsed = JSON.parse(rawResult);
    expect(parsed.ticket_id).toBe('11111111-2222-3333-4444-555555555555');
    expect(parsed.status).toBe('open');
    expect(insertedRow.symptom).not.toContain('98765');
    expect(insertedRow.symptom).not.toContain('raj@example.com');
    expect(insertedRow.symptom).toContain('[REDACTED_PHONE]');
    expect(insertedRow.symptom).toContain('[REDACTED_EMAIL]');
  });

  it('check_network_status returns status="unknown" and source="not_configured"', async () => {
    const { checkNetworkStatusTool } = createTelecomTools();
    const raw = await checkNetworkStatusTool.invoke({
      city: 'Visakhapatnam',
      locality: 'MVP Colony',
      operator: 'Airtel',
    });

    expect(JSON.parse(raw)).toEqual({
      status: 'unknown',
      source: 'not_configured',
      city: 'Visakhapatnam',
      locality: 'MVP Colony',
      operator: 'Airtel',
    });
  });

  it('search_knowledge_base wraps the retriever and surfaces source metadata', async () => {
    const surfaced = [];
    const mockRetriever = async ({ query, city }) => ({
      found: true,
      cityFilter: city || 'Hyderabad',
      results: [
        {
          content: 'Hyderabad — Telangana diagnostic hypotheses',
          source_file: 'india-telecom-network-intelligence-kb.pdf',
          page: 4,
          evidence_level: 'general_hypothesis',
          metadata: { city: 'Hyderabad' },
          similarity: 0.89,
        },
      ],
    });

    const { searchKnowledgeBaseTool } = createTelecomTools({
      retriever: mockRetriever,
      onSources: (srcs) => surfaced.push(...srcs),
    });

    const raw = await searchKnowledgeBaseTool.invoke({
      query: 'slow 5G indoors in Madhapur Hyderabad',
      city: 'Hyderabad',
      issue_type: 'slow_data',
    });

    const parsed = JSON.parse(raw);
    expect(parsed.found).toBe(true);
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0].source_file).toBe('india-telecom-network-intelligence-kb.pdf');
    expect(surfaced).toHaveLength(1);
    expect(surfaced[0].evidence_level).toBe('general_hypothesis');
  });
});
