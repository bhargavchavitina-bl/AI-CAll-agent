import { tool } from '@langchain/core/tools';
import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { redactPII } from '../ingest/redact.js';
import { getConfig } from '../server/config.js';
import { retrieveKnowledge } from './retriever.js';

function getDefaultSupabase() {
  const { supabase } = getConfig();
  return createClient(supabase.url, supabase.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function sanitizeFields(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string') {
      out[key] = redactPII(value).text.trim();
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

export const createTicketSchema = z.object({
  city: z.string().min(1).describe('Customer city name'),
  locality: z.string().min(1).describe('Locality or nearest landmark (do not ask for full home address)'),
  operator: z.string().min(1).describe('Telecom operator name'),
  symptom: z.string().min(1).describe('Observed symptom such as slow speed, no signal, high latency, or intermittent drops'),
  time_observed: z.string().min(1).describe('Date and local time window observed'),
  indoor_outdoor: z.string().min(1).describe('Whether the issue happens indoors, outdoors, or both'),
  device_model: z.string().optional().default('').describe('Device make and model if known'),
  tests_performed: z.string().optional().default('').describe('Safe checks already tried and results'),
  customer_impact: z.string().optional().default('').describe('Impact on calls, work, or apps'),
});

export const checkNetworkStatusSchema = z.object({
  city: z.string().min(1).describe('City name'),
  locality: z.string().optional().default('').describe('Locality or landmark'),
  operator: z.string().optional().default('').describe('Telecom operator name'),
});

export const searchKnowledgeBaseSchema = z.object({
  query: z.string().min(1).describe('Customer issue or question to search in the telecom knowledge base'),
  city: z.string().optional().describe('Optional city name ONLY if explicitly named by the customer'),
  issue_type: z
    .enum(['slow_data', 'no_signal', 'high_latency', 'intermittent', 'billing', 'plans', 'general'])
    .optional()
    .describe('Optional issue category filter'),
});

/**
 * Creates the LangChain.js tools for the telecom voice agent.
 * Dependencies are injectable for deterministic unit testing.
 */
export function createTelecomTools({
  supabaseClient,
  retriever = retrieveKnowledge,
  onSources,
} = {}) {
  const getDb = () => supabaseClient || getDefaultSupabase();

  const createTicketTool = tool(
    async (input) => {
      const sanitized = sanitizeFields(input);
      const { data, error } = await getDb()
        .from('tickets')
        .insert({
          city: sanitized.city,
          locality: sanitized.locality,
          operator: sanitized.operator,
          symptom: sanitized.symptom,
          time_observed: sanitized.time_observed,
          indoor_outdoor: sanitized.indoor_outdoor,
          device_model: sanitized.device_model || null,
          tests_performed: sanitized.tests_performed || null,
          customer_impact: sanitized.customer_impact || null,
          status: 'open',
        })
        .select('id, status, created_at')
        .single();

      if (error) {
        throw new Error(`Failed to create support ticket: ${error.message}`);
      }

      return JSON.stringify({
        ticket_id: data.id,
        status: data.status,
        created_at: data.created_at,
      });
    },
    {
      name: 'create_ticket',
      description:
        'Create a telecom customer support ticket after gathering minimum troubleshooting details. Strips any phone numbers or emails before saving.',
      schema: createTicketSchema,
    }
  );

  const checkNetworkStatusTool = tool(
    async ({ city, locality, operator }) => {
      // Authoritative operator outage feed is not connected yet; must always return unknown.
      return JSON.stringify({
        status: 'unknown',
        source: 'not_configured',
        city: redactPII(city).text,
        locality: redactPII(locality || '').text,
        operator: redactPII(operator || '').text,
      });
    },
    {
      name: 'check_network_status',
      description:
        'Check authoritative live operator outage or restoration status for a city, locality, and operator. Treat status="unknown" as NOT CONFIRMED.',
      schema: checkNetworkStatusSchema,
    }
  );

  const searchKnowledgeBaseTool = tool(
    async ({ query, city, issue_type }) => {
      const res = await retriever({
        query,
        city: city || null,
        issueType: issue_type || null,
      });

      if (onSources && res.results.length > 0) {
        onSources(
          res.results.map((r) => ({
            source_file: r.source_file,
            page: r.page,
            evidence_level: r.evidence_level,
            city: r.metadata?.city || 'Unknown',
          }))
        );
      }

      if (!res.found) {
        return JSON.stringify({
          found: false,
          results: [],
          instruction: 'No verified match found in the knowledge base. State this clearly and ask a clarifying question.',
        });
      }

      return JSON.stringify({
        found: true,
        cityFilter: res.cityFilter,
        results: res.results.map((r) => ({
          content: r.content,
          source_file: r.source_file,
          page: r.page,
          evidence_level: r.evidence_level,
          similarity: Number(r.similarity.toFixed(4)),
        })),
      });
    },
    {
      name: 'search_knowledge_base',
      description:
        'Search the Indian telecom knowledge base for plans, billing, troubleshooting workflow, and city diagnostic hypotheses. Pass city ONLY if the customer named that city.',
      schema: searchKnowledgeBaseSchema,
    }
  );

  return {
    createTicketTool,
    checkNetworkStatusTool,
    searchKnowledgeBaseTool,
    all: [searchKnowledgeBaseTool, checkNetworkStatusTool, createTicketTool],
  };
}
