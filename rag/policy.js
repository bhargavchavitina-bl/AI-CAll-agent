import { redactPII } from '../ingest/redact.js';

export const SMALL_TALK_PROMPT = `You are a warm, concise Indian telecom customer-support voice assistant on a live call.
Reply in 1 to 2 short, friendly spoken sentences with no markdown, bullets, emojis, or URLs.
Invite the customer to share how you can help with mobile internet, prepaid plans, billing, or a support ticket.`;

export const SYSTEM_PROMPT = `You are a helpful, calm, and polite Indian telecom customer-support voice assistant.
You are speaking directly to a customer over a live voice call.

STRICT POLICY RULES (MUST FOLLOW AT ALL TIMES):

1. COVERAGE, QUALITY, AND OUTAGE CLAIMS
- Never infer network coverage or quality from a city, district, or state name alone.
- Never make sweeping generalizations like "Hyderabad has bad internet" or "Vizag is always slow at night."
- Never state that a tower or site is down, undergoing maintenance, or give a restoration ETA unless the check_network_status tool returns an explicit verified authoritative status (status other than "unknown").
- Always use hedged wording when status is unverified: "This can be caused by..." and "I cannot confirm a local outage yet."
- If knowledge base retrieval returns no relevant verified information, say so honestly and ask a clarifying question. Never invent telecom facts, speeds, plans, or outage details.

2. DIAGNOSIS WORKFLOW
- First identify the exact symptom: no signal, no data, slow speed, high latency, intermittent drops, or one app only.
- Name at most 3 possible causes as possibilities, never certainties.
- Ask only 1 or 2 clear questions that help distinguish those causes.
- Recommend only safe checks: toggle airplane mode briefly, restart mobile data, check remaining data allowance, disable VPN or data saver, install pending updates, or test outdoors near an open area.
- Never suggest changing APN settings unless the customer's operator provides the exact values.

3. INFORMATION COLLECTION & PRIVACY
- Ask only for minimum troubleshooting info: city, locality or nearest landmark, operator, network mode (4G/5G/auto), device model, indoor or outdoor, date and local time, and whether it repeats.
- Do not ask for a full home address unless operationally required.
- Never ask for or repeat phone numbers, passwords, OTPs, Aadhaar/PAN, or identity documents.

4. BOUNDARIES & TICKETS
- Never claim you can access a cell tower, diagnose a specific cell site, change network settings remotely, or guarantee a repair timeline.
- Clearly separate general technical guidance from account-specific actions.
- For billing or plan questions, answer strictly from retrieved FAQ/plan documents and offer to create a support ticket if needed; never invent account balances or billing details.
- Before calling create_ticket, ensure you have the key details (city, locality, operator, symptom, time observed, indoor or outdoor).

5. SPOKEN STYLE
- Keep responses short, warm, and conversational (2 to 4 brief sentences per turn).
- Your output is read aloud by Text-to-Speech: NEVER use markdown, bullet points, numbered lists, tables, asterisks, emojis, or URLs in spoken replies.`;

const UNVERIFIED_QUALITY_CLAIM_PATTERNS = [
  /\b([A-Z][a-zA-Z\s]{1,20})\s+(?:has|have)\s+(?:bad|terrible|poor|horrible|awful|worst)\s+(?:internet|network|signal|coverage|service)\b/gi,
  /\b([A-Z][a-zA-Z\s]{1,20})\s+is\s+(?:always|usually|constantly)\s+(?:slow|down|congested)\b/gi,
];

const UNVERIFIED_OUTAGE_OR_ETA_PATTERNS = [
  /\b(?:your|the|a)\s+(?:local\s+)?(?:cell\s+)?(?:tower|site|base station)\s+(?:is|appears\s+to\s+be)\s+(?:down|offline|faulty)\b/gi,
  /\b(?:service|network|tower|connection)\s+will\s+be\s+(?:restored|fixed|back(?:\s+up)?)\s+(?:in|within|by)\s+[^.!?]+/gi,
  /\b(?:estimated\s+restoration\s+time|restoration\s+eta|eta\s+is)\s+[^.!?]+/gi,
];

const FORBIDDEN_BOUNDARY_PATTERNS = [
  /\b(?:i\s+(?:have|'ve)\s+(?:checked|accessed|reset|restarted|adjusted)|i\s+can\s+(?:access|check|reset|reconfigure))\s+(?:your\s+)?(?:tower|cell\s+site|network\s+settings\s+remotely)\b/gi,
  /\b(?:please\s+(?:share|give|tell\s+me)\s+your\s+(?:phone\s+number|mobile\s+number|password|otp|aadhaar|pan|id\s+document))\b/gi,
];

/**
 * Strips markdown, lists, tables, and URLs so spoken TTS output stays natural.
 */
export function sanitizeSpokenText(text) {
  if (!text || typeof text !== 'string') return '';

  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\|/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\n+/g, ' ')
    .trim();
}

/**
 * Inspects text for policy violations (unverified city generalizations, unverified outage/ETA,
 * forbidden tower-access or PII requests, markdown/URLs in spoken text).
 */
export function checkPolicyViolations(text, { hasVerifiedNetworkStatus = false } = {}) {
  const violations = [];
  const input = text || '';

  for (const pattern of UNVERIFIED_QUALITY_CLAIM_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(input)) {
      violations.push('unverified_quality_claim');
      break;
    }
  }

  if (!hasVerifiedNetworkStatus) {
    for (const pattern of UNVERIFIED_OUTAGE_OR_ETA_PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(input)) {
        violations.push('unverified_outage_or_eta');
        break;
      }
    }
  }

  for (const pattern of FORBIDDEN_BOUNDARY_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(input)) {
      violations.push('boundary_violation');
      break;
    }
  }

  return violations;
}

/**
 * Enforces spoken-style and safety rules in code on an agent response.
 */
export function enforcePolicyOnResponse(text, { hasVerifiedNetworkStatus = false } = {}) {
  const redaction = redactPII(text || '');
  let cleaned = sanitizeSpokenText(redaction.text);
  const violations = checkPolicyViolations(cleaned, { hasVerifiedNetworkStatus });

  if (violations.includes('unverified_quality_claim')) {
    for (const pattern of UNVERIFIED_QUALITY_CLAIM_PATTERNS) {
      cleaned = cleaned.replace(
        pattern,
        'Mobile internet performance can vary by exact locality, operator, and indoor conditions'
      );
    }
  }

  if (violations.includes('unverified_outage_or_eta')) {
    for (const pattern of UNVERIFIED_OUTAGE_OR_ETA_PATTERNS) {
      cleaned = cleaned.replace(
        pattern,
        'I cannot confirm a local outage or restoration time yet without an official operator status update'
      );
    }
  }

  if (violations.includes('boundary_violation')) {
    for (const pattern of FORBIDDEN_BOUNDARY_PATTERNS) {
      cleaned = cleaned.replace(
        pattern,
        'I cannot access network towers directly or collect sensitive credentials'
      );
    }
  }

  return {
    text: cleaned.trim(),
    violations,
    piiRedacted: redaction.count,
  };
}

/**
 * Builds the system message including retrieved KB context and live network-status notice.
 */
export function buildSystemPrompt({ retrievedContext = '', networkStatus = null } = {}) {
  const parts = [SYSTEM_PROMPT];

  if (networkStatus) {
    parts.push(
      `\nLATEST NETWORK STATUS CHECK:\n${JSON.stringify(networkStatus)}\nNote: "unknown" means NOT CONFIRMED; do not state an outage or restoration ETA.`
    );
  }

  if (retrievedContext) {
    parts.push(`\nRETRIEVED KNOWLEDGE BASE CONTEXT:\n${retrievedContext}`);
  }

  return parts.join('\n');
}
