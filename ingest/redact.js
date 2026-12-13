const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

// Matches Indian mobile numbers (+91/0/bare 10-digit starting 6-9) and formatted international numbers,
// while avoiding decimals like "299.50" or time ranges like "19:00-22:00".
const PHONE_REGEX =
  /(?:\+91[\s-]?|(?<!\d)0)(?:[6-9]\d{4}[\s-]?\d{5}|[6-9]\d{9})\b|(?<![\d.:-])(?:[6-9]\d{9})(?!\d)|(?<!\d)\+(?!91\b)\d{1,3}[\s-]?\d{4,5}[\s-]?\d{4,6}\b/g;

// Matches explicit account/customer/subscriber/SIM/ICCID/Aadhaar/PAN identifiers
// while avoiding normal English phrases like "customer support" or "account verification".
const ACCOUNT_LABEL_REGEX =
  /\b(?:account|acct|customer|subscriber|cust|billing|consumer)\s+(?:id|no|number|#)\s*[:#-]?\s*(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{4,20}\b/gi;
const ACCOUNT_COLON_REGEX =
  /\b(?:account|acct|customer|subscriber|cust|billing|consumer)\s*[:#]\s*(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{4,20}\b/gi;
const SIM_ICCID_REGEX = /\b8991\d{14,16}\b/g;
const AADHAAR_REGEX = /\b\d{4}\s\d{4}\s\d{4}\b/g;
const PAN_REGEX = /\b[A-Z]{5}\d{4}[A-Z]\b/g;

function countAndReplace(input, regex, replacement) {
  let matches = 0;
  const output = input.replace(regex, () => {
    matches += 1;
    return replacement;
  });
  return { output, matches };
}

/**
 * Redacts phone numbers, email addresses, and account-like IDs from text.
 * Returns sanitized text along with total and per-category redaction counts.
 */
export function redactPII(text) {
  if (!text || typeof text !== 'string') {
    return {
      text: text ?? '',
      count: 0,
      counts: { phone: 0, email: 0, accountId: 0 },
    };
  }

  let current = text;

  const emailRes = countAndReplace(current, EMAIL_REGEX, '[REDACTED_EMAIL]');
  current = emailRes.output;

  const phoneRes = countAndReplace(current, PHONE_REGEX, '[REDACTED_PHONE]');
  current = phoneRes.output;

  let accountIdCount = 0;
  for (const regex of [ACCOUNT_LABEL_REGEX, ACCOUNT_COLON_REGEX, SIM_ICCID_REGEX, AADHAAR_REGEX, PAN_REGEX]) {
    const res = countAndReplace(current, regex, '[REDACTED_ID]');
    current = res.output;
    accountIdCount += res.matches;
  }

  return {
    text: current,
    count: emailRes.matches + phoneRes.matches + accountIdCount,
    counts: {
      phone: phoneRes.matches,
      email: emailRes.matches,
      accountId: accountIdCount,
    },
  };
}
