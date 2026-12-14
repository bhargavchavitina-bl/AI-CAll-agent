import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { ChatOpenAI } from '@langchain/openai';
import { getConfig } from '../server/config.js';
import { buildSystemPrompt, enforcePolicyOnResponse, SMALL_TALK_PROMPT } from './policy.js';
import { retrieveKnowledge } from './retriever.js';
import { createTelecomTools } from './tools.js';

const TELECOM_KEYWORD_REGEX =
  /\b(plan|plans|price|cost|rupee|rs|149|249|299|699|849|2999|79|gb|data|internet|speed|slow|signal|network|5g|4g|lte|jio|airtel|vi|bsnl|bill|billing|recharge|validity|booster|fup|tower|outage|down|restore|maintenance|latency|ping|drop|indoor|outdoor|apn|vpn|ticket|complaint|hyderabad|vizag|visakhapatnam|vijayawada|bengaluru|bangalore|chennai|mumbai|delhi|pune|kolkata|jaipur|lucknow|kochi|guwahati|call|calls|app|youtube|whatsapp|video)\b/i;

const SMALL_TALK_PHRASE_REGEX =
  /\b(?:hi+|hello+|hey+|namaste|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|thanks|thank\s+you|ok(?:ay)?|got\s+it|bye|goodbye)\b/i;

/**
 * Returns true for short greetings/acknowledgments that do not need knowledge base retrieval.
 */
export function isSimpleSmallTalk(text) {
  const cleaned = (text || '').trim();
  if (!cleaned || cleaned.length > 65) return false;
  if (cleaned.split(/\s+/).length > 9) return false;
  if (TELECOM_KEYWORD_REGEX.test(cleaned)) return false;
  return SMALL_TALK_PHRASE_REGEX.test(cleaned);
}

/**
 * Instantiates the LangChain ChatOpenAI client configured for Groq (or xAI Grok via LLM_PROVIDER=xai).
 */
export function createChatModel(llmConfig, { modelOverride, reasoningEffort, maxTokens = 180 } = {}) {
  const cfg = llmConfig || getConfig().llm;
  const resolvedModel = modelOverride || cfg.model;
  const isGptOss = resolvedModel.toLowerCase().includes('gpt-oss');

  return new ChatOpenAI({
    apiKey: cfg.apiKey,
    model: resolvedModel,
    temperature: 0.2,
    maxTokens,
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
    /\b(ticket|complaint|escalate|log this|raise a|create a|register a|report this)\b/i.test(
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

/**
 * Trims a retrieved chunk to its heading plus the sentences/lines most relevant to the query,
 * keeping prompt token counts compact for low-latency LLM streaming.
 */
export function trimChunkToRelevantSentences(content, query, maxChars = 480) {
  const compact = (content || '')
    .replace(/\n*Important data-quality notice:[\s\S]*$/i, '')
    .trim();

  if (compact.length <= maxChars) return compact;

  const queryTerms = Array.from(
    new Set(
      (query || '')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 2)
    )
  );

  const lines = compact
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (lines.length <= 2) return compact.slice(0, maxChars);

  const header = lines[0];
  const scored = lines.slice(1).map((line, idx) => {
    const lower = line.toLowerCase();
    let score = 0;
    for (const term of queryTerms) {
      if (lower.includes(term)) score += 2;
    }
    if (/₹|rs\.|gb|days|unlimited|ask:|diagnostic/i.test(lower)) score += 1;
    return { line, idx, score };
  });

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);

  const picked = [];
  let charCount = header.length;
  for (const item of scored) {
    if (charCount + item.line.length + 1 > maxChars && picked.length >= 2) break;
    picked.push(item);
    charCount += item.line.length + 1;
  }

  picked.sort((a, b) => a.idx - b.idx);
  return [header, ...picked.map((p) => p.line)].join(' ').slice(0, maxChars).trim();
}

function formatRetrievedContext(results, query) {
  if (!results || results.length === 0) return '';
  return results
    .slice(0, 3)
    .map(
      (r, idx) =>
        `[${idx + 1}] (${r.source_file}, p.${r.page}, ${r.evidence_level}) ${trimChunkToRelevantSentences(r.content, query)}`
    )
    .join('\n');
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
 */
export function createTelecomChain({
  model,
  fastModel,
  retriever = retrieveKnowledge,
  supabaseClient,
  maxToolRounds = 3,
} = {}) {
  const cfg = getConfig().llm;
  const toolCapableModel =
    model ||
    createChatModel(cfg, {
      modelOverride: cfg.provider === 'groq' ? cfg.toolModel : cfg.model,
      maxTokens: 220,
    });
  const directVoiceModel =
    model ||
    fastModel ||
    createChatModel(cfg, { modelOverride: cfg.model, maxTokens: 160 });

  let turnSourceCollector = null;
  const toolsBundle = createTelecomTools({
    supabaseClient,
    retriever,
    onSources: (srcs) => {
      if (turnSourceCollector) turnSourceCollector.push(...srcs);
    },
  });
  const toolMap = new Map(toolsBundle.all.map((t) => [t.name, t]));

  async function runTurn({
    userMessage,
    history = [],
    onToken,
    onRagDone,
    onFirstToken,
    signal,
  }) {
    const collectedSources = [];
    turnSourceCollector = collectedSources;
    let hasVerifiedNetworkStatus = false;
    let latestNetworkStatus = null;

    const smallTalk = isSimpleSmallTalk(userMessage);
    let initialRetrieval = { found: false, results: [] };
    let ragDurationMs = 0;
    let ragChunkCount = 0;

    if (!smallTalk) {
      const ragStartedAt = performance.now();
      initialRetrieval = await retriever({ query: userMessage });
      ragDurationMs = Math.round(performance.now() - ragStartedAt);
      ragChunkCount = initialRetrieval.results?.length || 0;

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
    }

    if (onRagDone) {
      onRagDone({ durationMs: ragDurationMs, chunkCount: ragChunkCount });
    }

    const intents = smallTalk
      ? { needsNetworkCheck: false, needsTicket: false, needsSearchFallback: false }
      : detectTurnToolIntents(userMessage, history, initialRetrieval.found);

    const activeTools = [];
    if (intents.needsSearchFallback) activeTools.push(toolsBundle.searchKnowledgeBaseTool);
    if (intents.needsNetworkCheck) activeTools.push(toolsBundle.checkNetworkStatusTool);
    if (intents.needsTicket) activeTools.push(toolsBundle.createTicketTool);

    const activeModel =
      activeTools.length > 0 && typeof toolCapableModel.bindTools === 'function'
        ? toolCapableModel.bindTools(activeTools)
        : directVoiceModel;

    const systemPrompt = smallTalk
      ? SMALL_TALK_PROMPT
      : buildSystemPrompt({
          retrievedContext: initialRetrieval.found
            ? `${formatRetrievedContext(initialRetrieval.results, userMessage)}\nAnswer directly from this context when sufficient.`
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

    try {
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
              if (onFirstToken) {
                onFirstToken({ durationMs: firstTokenMs });
              }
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
    } finally {
      turnSourceCollector = null;
    }

    const enforced = enforcePolicyOnResponse(finalRawText, { hasVerifiedNetworkStatus });

    return {
      text: enforced.text,
      rawText: finalRawText,
      violations: enforced.violations,
      sources: deduplicateSources(collectedSources),
      networkStatus: latestNetworkStatus,
      firstTokenMs,
      ragDurationMs,
      ragChunkCount,
    };
  }

  return { runTurn };
}
