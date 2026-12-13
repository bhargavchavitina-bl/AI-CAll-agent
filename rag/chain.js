import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { ChatOpenAI } from '@langchain/openai';
import { getConfig } from '../server/config.js';
import { buildSystemPrompt, enforcePolicyOnResponse } from './policy.js';
import { retrieveKnowledge } from './retriever.js';
import { createTelecomTools } from './tools.js';

/**
 * Instantiates the LangChain ChatOpenAI client configured for Groq (or xAI Grok via LLM_PROVIDER=xai).
 */
export function createChatModel(llmConfig, { modelOverride, reasoningEffort } = {}) {
  const cfg = llmConfig || getConfig().llm;
  const resolvedModel = modelOverride || cfg.model;
  const isGptOss = resolvedModel.toLowerCase().includes('gpt-oss');

  return new ChatOpenAI({
    apiKey: cfg.apiKey,
    model: resolvedModel,
    temperature: 0.2,
    streaming: true,
    ...(isGptOss ? { modelKwargs: { reasoning_effort: reasoningEffort || 'low' } } : {}),
    configuration: {
      baseURL: cfg.baseUrl,
    },
  });
}

function detectTurnToolIntents(userMessage, history = [], initialFound = true) {
  const text = `${history.map((m) => m.content).join(' ')} ${userMessage}`.toLowerCase();
  const needsNetworkCheck = /\b(outage|down|tower|restore|restoration|eta|maintenance|working again|network status|signal gone)\b/i.test(
    userMessage
  );
  const needsTicket =
    /\b(ticket|complaint|escalate|log this|raise a|create a|register a|report this|indoor|outdoor|madhapur|hyderabad|vizag|bengaluru|mumbai|chennai|delhi|airtel|jio|vi|bsnl|pixel|iphone|samsung|oneplus)\b/i.test(
      userMessage
    ) && text.length > 40;

  return {
    needsNetworkCheck,
    needsTicket,
    needsSearchFallback: !initialFound,
  };
}

function toLangChainMessages(history = []) {
  return history.map((msg) => {
    if (msg.role === 'assistant') return new AIMessage(msg.content);
    return new HumanMessage(msg.content);
  });
}

function formatRetrievedContext(results) {
  if (!results || results.length === 0) return '';
  return results
    .slice(0, 3)
    .map((r, idx) => {
      const compactContent = r.content
        .replace(/\n*Important data-quality notice:[\s\S]*$/i, '')
        .trim();
      return `[${idx + 1}] (${r.source_file}, page ${r.page}, evidence=${r.evidence_level})\n${compactContent}`;
    })
    .join('\n\n');
}

function deduplicateSources(sources) {
  const seen = new Set();
  const out = [];
  for (const s of sources) {
    const key = `${s.source_file}:${s.page}:${s.evidence_level}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(s);
    }
  }
  return out;
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('');
  }
  return '';
}

/**
 * Streams a single conversational turn through RAG + Groq/LangChain with tool support.
 * Yields `{ type: 'token', token }` during the final response stream and returns metadata at the end.
 */
export function createTelecomChain({
  model,
  fastModel,
  retriever = retrieveKnowledge,
  supabaseClient,
  maxToolRounds = 3,
} = {}) {
  const toolCapableModel = model || createChatModel();
  const directVoiceModel =
    model ||
    fastModel ||
    (() => {
      const cfg = getConfig().llm;
      if (cfg.provider === 'groq' && cfg.model.includes('gpt-oss')) {
        return createChatModel(cfg, { modelOverride: 'qwen/qwen3.8-27b' });
      }
      return toolCapableModel;
    })();

  async function runTurn({
    userMessage,
    history = [],
    onToken,
    signal,
  }) {
    const collectedSources = [];
    let hasVerifiedNetworkStatus = false;
    let latestNetworkStatus = null;

    // Fast upfront RAG lookup for the user utterance so the first LLM call already has grounded context.
    const initialRetrieval = await retriever({ query: userMessage });
    if (initialRetrieval.found) {
      for (const r of initialRetrieval.results) {
        collectedSources.push({
          source_file: r.source_file,
          page: r.page,
          evidence_level: r.evidence_level,
          city: r.metadata?.city || 'Unknown',
        });
      }
    }

    const intents = detectTurnToolIntents(userMessage, history, initialRetrieval.found);
    const toolsBundle = createTelecomTools({
      supabaseClient,
      retriever,
      onSources: (srcs) => collectedSources.push(...srcs),
    });

    const activeTools = [];
    if (intents.needsSearchFallback) activeTools.push(toolsBundle.searchKnowledgeBaseTool);
    if (intents.needsNetworkCheck) activeTools.push(toolsBundle.checkNetworkStatusTool);
    if (intents.needsTicket) activeTools.push(toolsBundle.createTicketTool);

    const toolMap = new Map(toolsBundle.all.map((t) => [t.name, t]));
    const activeModel =
      activeTools.length > 0 && typeof toolCapableModel.bindTools === 'function'
        ? toolCapableModel.bindTools(activeTools)
        : directVoiceModel;

    const systemPrompt = buildSystemPrompt({
      retrievedContext: initialRetrieval.found
        ? `${formatRetrievedContext(initialRetrieval.results)}\n\nNote: Answer directly from this context when sufficient; only call tools if you need additional KB details, network status, or to create a ticket.`
        : 'No matching chunks retrieved for this query yet. Use search_knowledge_base if needed, or state clearly if no verified details are available and ask a clarifying question.',
    });

    const messages = [
      new SystemMessage(systemPrompt),
      ...toLangChainMessages(history),
      new HumanMessage(userMessage),
    ];

    const startedAt = performance.now();
    let firstTokenMs = null;
    let finalRawText = '';

    for (let round = 0; round <= maxToolRounds; round += 1) {
      if (signal?.aborted) {
        throw new Error('Aborted');
      }

      const stream = await activeModel.stream(messages, { signal });
      let aggregated = null;
      let streamedText = '';

      for await (const chunk of stream) {
        if (signal?.aborted) {
          throw new Error('Aborted');
        }
        aggregated = aggregated ? aggregated.concat(chunk) : chunk;
        const delta = extractTextContent(chunk.content);
        const hasToolCall =
          (aggregated?.tool_calls?.length || 0) > 0 ||
          (aggregated?.tool_call_chunks?.length || 0) > 0;
        if (delta && !hasToolCall) {
          if (firstTokenMs === null) {
            firstTokenMs = Math.round(performance.now() - startedAt);
          }
          streamedText += delta;
          if (onToken) {
            onToken(delta);
          }
        }
      }

      const toolCalls = aggregated?.tool_calls || [];
      if (toolCalls.length === 0 || round === maxToolRounds) {
        finalRawText = streamedText || extractTextContent(aggregated?.content);
        break;
      }

      messages.push(aggregated);

      for (const call of toolCalls) {
        const targetTool = toolMap.get(call.name);
        let resultText = '';
        if (!targetTool) {
          resultText = JSON.stringify({ error: `Unknown tool: ${call.name}` });
        } else {
          try {
            resultText = await targetTool.invoke(call.args || {});
            if (call.name === 'check_network_status') {
              const parsed = JSON.parse(resultText);
              latestNetworkStatus = parsed;
              if (parsed.status && parsed.status !== 'unknown') {
                hasVerifiedNetworkStatus = true;
              }
            }
          } catch (err) {
            resultText = JSON.stringify({ error: err.message });
          }
        }

        messages.push(
          new ToolMessage({
            content: resultText,
            tool_call_id: call.id || call.name,
            name: call.name,
          })
        );
      }
    }

    const enforced = enforcePolicyOnResponse(finalRawText, { hasVerifiedNetworkStatus });

    return {
      text: enforced.text,
      rawText: finalRawText,
      violations: enforced.violations,
      sources: deduplicateSources(collectedSources),
      networkStatus: latestNetworkStatus,
      firstTokenMs,
    };
  }

  return { runTurn };
}
