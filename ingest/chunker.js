export const DATA_QUALITY_NOTICE =
  'Important data-quality notice: This is general starter technical guidance, not a live coverage report or verified outage record. It does not claim any operator has good or poor service in a city or locality. Verify exact locality, operator, and authoritative status before stating service quality.';

const OLD_CITY_HEADING_REGEX =
  /^([A-Z][A-Za-z\s()]+?)\s+[—-]\s+(Telangana|Andhra Pradesh|Karnataka|Tamil Nadu|Maharashtra|NCT of Delhi|West Bengal|Rajasthan|Uttar Pradesh|Kerala|Assam|[A-Z][A-Za-z\s]+)$/;

const TABLE_CITY_ROW_REGEX =
  /^(Hyderabad|Visakhapatnam|Vijayawada|Bengaluru|Chennai|Mumbai|Delhi\s*&\s*NCR|Pune|Kolkata|Jaipur|Lucknow|Kochi|Guwahati)\s*\(([^)]+)\)(?:\s*\|\s*|\s+)(.+)$/i;

const SECTION_COLON_REGEX = /^Section\s+(\d{1,2}):\s+(.+)$/i;
const SECTION_NUM_REGEX = /^(\d{1,2})\.\s+([A-Z].+)$/;

const CITY_ALIASES = new Map([
  ['visakhapatnam (vizag)', 'Visakhapatnam'],
  ['delhi and new delhi', 'Delhi'],
  ['delhi & ncr', 'Delhi'],
]);

export function countWords(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function normalizeCityName(rawCity) {
  const trimmed = rawCity.trim();
  const alias = CITY_ALIASES.get(trimmed.toLowerCase());
  return alias || trimmed;
}

function inferDocumentType(sourceFile) {
  const lower = (sourceFile || '').toLowerCase();
  if (lower.includes('billing')) return 'billing_faq';
  if (lower.includes('coverage')) return 'network_coverage';
  if (lower.includes('plans') && (lower.includes('network') || lower.includes('knowledge-base'))) {
    return 'telecom_plans_and_network_kb';
  }
  if (lower.includes('plan')) return 'plans';
  if (lower.includes('network-intelligence') || lower.includes('telecom')) {
    return 'telecom_network_knowledge';
  }
  return 'general_support';
}

function inferIssueType(text, docType) {
  const lower = text.toLowerCase();
  if (docType === 'billing_faq') return 'billing';
  if (docType === 'plans') return 'plans';
  if (lower.includes('plans-comparison-02') || lower.includes('section 2: prepaid price comparison')) {
    return 'cheaper_prepaid';
  }
  if (lower.includes('plans-catalogue-01') || lower.includes('section 1: value prepaid plans')) {
    return 'plan_pricing';
  }
  if (lower.includes('no signal') || lower.includes('no service')) return 'no_signal';
  if (lower.includes('high_latency') || lower.includes('latency') || lower.includes('jitter')) {
    return 'high_latency';
  }
  if (lower.includes('intermittent') || lower.includes('drops') || lower.includes('handover')) {
    return 'intermittent';
  }
  if (lower.includes('slow_data') || lower.includes('slow') || lower.includes('congestion') || lower.includes('indoor')) {
    return 'slow_data';
  }
  return 'general';
}

function inferCategory(text, issueType) {
  const lower = text.toLowerCase();
  if (lower.includes('city-profiles-06') || lower.includes('city investigation profile')) {
    return 'city_profile';
  }
  if (issueType === 'cheaper_prepaid') return 'competitor_comparison';
  if (issueType === 'plan_pricing' || issueType === 'plans') return 'prepaid_plans';
  return 'troubleshooting';
}

function inferNetworkGeneration(text) {
  const has4g = /\b4g\b/i.test(text);
  const has5g = /\b5g\b/i.test(text);
  if (has4g && has5g) return '4G/5G';
  if (has5g) return '5G';
  if (has4g) return '4G';
  return 'unknown';
}

function inferTimeWindow(text) {
  const lower = text.toLowerCase();
  if (lower.includes('17:00') || lower.includes('19:00') || lower.includes('evening')) {
    return 'evening_peak';
  }
  if (lower.includes('06:00') || lower.includes('morning')) {
    return 'morning';
  }
  if (lower.includes('09:00') || lower.includes('workday') || lower.includes('office')) {
    return 'workday';
  }
  if (lower.includes('00:00') || lower.includes('late at night') || lower.includes('night')) {
    return 'night';
  }
  return 'unknown';
}

function parseOldCityHeading(line) {
  const match = line.trim().match(OLD_CITY_HEADING_REGEX);
  if (!match) return null;
  const city = normalizeCityName(match[1]);
  const state = match[2].trim();
  return { city, state, district: city, heading: line.trim() };
}

function buildMetadata({
  sourceFile,
  page,
  city = 'Unknown',
  state = 'Unknown',
  district = 'Unknown',
  locality = 'Unknown',
  operator = 'Unknown',
  evidenceLevel,
  sourceType = 'general_technical_guidance',
  category,
  timeWindow,
  issueType,
  text,
}) {
  const documentType = inferDocumentType(sourceFile);
  const resolvedIssue = issueType || inferIssueType(text, documentType);
  const resolvedCategory = category || inferCategory(text, resolvedIssue);
  const resolvedEvidence =
    evidenceLevel ||
    (resolvedCategory === 'prepaid_plans' || resolvedCategory === 'competitor_comparison'
      ? 'operator_published'
      : 'general_hypothesis');

  return {
    document_type: documentType,
    country: 'India',
    category: resolvedCategory,
    state,
    city,
    district,
    locality,
    operator,
    network_generation: inferNetworkGeneration(text),
    issue_type: resolvedIssue,
    time_window: timeWindow || inferTimeWindow(text),
    evidence_level: resolvedEvidence,
    verified_at: null,
    source_file: sourceFile,
    page,
    source_type: sourceType,
  };
}

/**
 * Splits a multi-page PDF into logical atomic units:
 * - Supports "Section N: Title" (v2 Plans & Network KB) and "N. Title" (v1 KB)
 * - Keeps multi-page city profile tables separated per city with city metadata
 * - Never separates a city heading from its diagnostic hypotheses
 */
function extractLogicalBlocks(pages) {
  const lines = [];
  for (const { page, text } of pages) {
    if (!text) continue;
    for (const line of text.split('\n')) {
      lines.push({ page, line: line.trimEnd() });
    }
  }

  const blocks = [];
  let current = null;

  const flush = () => {
    if (current && current.lines.join('\n').trim()) {
      blocks.push({
        heading: current.heading,
        page: current.page,
        kind: current.kind,
        cityInfo: current.cityInfo,
        text: current.lines.join('\n').trim(),
      });
    }
    current = null;
  };

  for (const { page, line } of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (current) current.lines.push('');
      continue;
    }

    const oldCityInfo = parseOldCityHeading(trimmed);
    if (oldCityInfo) {
      flush();
      current = {
        heading: oldCityInfo.heading,
        page,
        kind: 'city_profile',
        cityInfo: oldCityInfo,
        lines: [trimmed],
      };
      continue;
    }

    const colonSection = trimmed.match(SECTION_COLON_REGEX);
    if (colonSection) {
      flush();
      const secNum = colonSection[1];
      current = {
        heading: trimmed,
        page,
        kind: secNum === '6' ? 'city_table_section' : 'section',
        cityInfo: null,
        lines: [trimmed],
      };
      continue;
    }

    if (/^Recommended Vector Metadata Schema/i.test(trimmed)) {
      flush();
      current = {
        heading: trimmed,
        page,
        kind: 'section',
        cityInfo: null,
        lines: [trimmed],
      };
      continue;
    }

    const numSection = trimmed.match(SECTION_NUM_REGEX);
    if (numSection && current?.kind !== 'section') {
      flush();
      current = {
        heading: trimmed,
        page,
        kind: numSection[1] === '9' ? 'sample_records' : 'section',
        cityInfo: null,
        lines: [trimmed],
      };
      continue;
    }

    if (!current) {
      current = {
        heading: 'Overview',
        page,
        kind: 'section',
        cityInfo: null,
        lines: [],
      };
    }

    current.lines.push(trimmed);
  }

  flush();
  return blocks;
}

/**
 * Splits Section 6 city profile table into individual per-city chunks so city-filtered
 * retrieval never pulls unrelated cities.
 */
const CITY_START_REGEX =
  /^(Hyderabad|Visakhapatnam|Vijayawada|Bengaluru|Chennai|Mumbai|Delhi\s*&\s*NCR|Pune|Kolkata|Jaipur|Lucknow|Kochi|Guwahati)(?:\s*\(([^)]*)\)?)?(?:\s*\|\s*(.+)|\s+(.*))?$/i;

const KNOWN_CITY_STATES = {
  Hyderabad: 'Telangana',
  Visakhapatnam: 'Andhra Pradesh',
  Vijayawada: 'Andhra Pradesh',
  Bengaluru: 'Karnataka',
  Chennai: 'Tamil Nadu',
  Mumbai: 'Maharashtra',
  Delhi: 'NCT of Delhi',
  Pune: 'Maharashtra',
  Kolkata: 'West Bengal',
  Jaipur: 'Rajasthan',
  Lucknow: 'Uttar Pradesh',
  Kochi: 'Kerala',
  Guwahati: 'Assam',
};

function splitCityTableBlock(block, sourceFile) {
  const lines = block.text.split('\n');
  const cityEntries = [];
  let activeCity = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^City\s*&\s*State/i.test(line) || /^Section\s+6:/i.test(line) || /^\[Chunk ID:/i.test(line)) {
      continue;
    }

    const match = line.match(CITY_START_REGEX);
    if (match) {
      if (activeCity) cityEntries.push(activeCity);
      const city = normalizeCityName(match[1]);
      const state = KNOWN_CITY_STATES[city] || (match[2] ? match[2].trim() : 'India');
      activeCity = {
        city,
        state,
        lines: [line],
      };
    } else if (activeCity) {
      activeCity.lines.push(line);
    }
  }

  if (activeCity) cityEntries.push(activeCity);
  if (cityEntries.length === 0) return null;

  return cityEntries.map((entry) => {
    const content = `City Investigation Profile — ${entry.city} (${entry.state})\n${entry.lines.join(' ')}\n\n${DATA_QUALITY_NOTICE}`;
    return {
      content,
      page: block.page,
      metadata: buildMetadata({
        sourceFile,
        page: block.page,
        city: entry.city,
        state: entry.state,
        district: entry.city,
        category: 'city_profile',
        evidenceLevel: 'general_hypothesis',
        sourceType: 'general_technical_guidance',
        text: content,
      }),
    };
  });
}

function splitLongBlockWithOverlap(block, { minWords, maxWords, overlapWords }) {
  const words = block.text.split(/\s+/);
  if (words.length <= maxWords) {
    return [{ text: block.text, page: block.page }];
  }

  const paragraphs = block.text
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const pieces = [];
  let buffer = [];
  let bufferWords = 0;

  const headingPrefix = block.heading && !block.text.startsWith(block.heading) ? `${block.heading}\n` : '';
  const headingLine = block.heading ? `${block.heading}\n` : '';

  for (const para of paragraphs) {
    const paraWords = countWords(para);
    if (bufferWords > 0 && bufferWords + paraWords > maxWords && bufferWords >= minWords) {
      const chunkText = buffer.join('\n');
      pieces.push({ text: chunkText, page: block.page });

      const prevWords = chunkText.split(/\s+/);
      const overlap = prevWords.slice(Math.max(0, prevWords.length - overlapWords)).join(' ');
      buffer = [headingLine ? `${block.heading} (continued)\n${overlap}` : overlap, para];
      bufferWords = countWords(buffer.join('\n'));
    } else if (paraWords > maxWords) {
      if (buffer.length > 0) {
        pieces.push({ text: buffer.join('\n'), page: block.page });
        buffer = [];
        bufferWords = 0;
      }
      const pWords = para.split(/\s+/);
      let start = 0;
      while (start < pWords.length) {
        const end = Math.min(start + maxWords, pWords.length);
        const slice = pWords.slice(start, end).join(' ');
        pieces.push({
          text: start === 0 ? `${headingPrefix}${slice}` : `${headingLine}${slice}`,
          page: block.page,
        });
        if (end >= pWords.length) break;
        start = Math.max(start + 1, end - overlapWords);
      }
    } else {
      buffer.push(para);
      bufferWords += paraWords;
    }
  }

  if (buffer.length > 0) {
    pieces.push({ text: buffer.join('\n'), page: block.page });
  }

  return pieces;
}

function extractSampleRecords(block, sourceFile) {
  const raw = block.text;
  const jsonObjects = [];
  let depth = 0;
  let startIdx = -1;

  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '{') {
      if (depth === 0) startIdx = i;
      depth += 1;
    } else if (raw[i] === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && startIdx !== -1) {
        jsonObjects.push(raw.slice(startIdx, i + 1));
        startIdx = -1;
      }
    }
  }

  if (jsonObjects.length === 0) return null;

  return jsonObjects.map((jsonStr) => {
    const normalizedJson = jsonStr.replace(/\s*\n\s*/g, ' ');
    let parsed = {};
    try {
      parsed = JSON.parse(normalizedJson);
    } catch {
      parsed = {};
    }

    const content = `Illustrative sample record (${parsed.city || 'India'}):\n${normalizedJson}\n${DATA_QUALITY_NOTICE}`;
    return {
      content,
      page: block.page,
      metadata: buildMetadata({
        sourceFile,
        page: block.page,
        city: parsed.city || 'Unknown',
        state: parsed.state || 'Unknown',
        district: parsed.city || 'Unknown',
        locality: parsed.locality || 'Unknown',
        evidenceLevel: parsed.evidence_level || 'illustrative_hypothesis',
        sourceType: 'illustrative_example',
        issueType: parsed.issue,
        timeWindow: parsed.time_window,
        text: content,
      }),
    };
  });
}

/**
 * Converts extracted PDF pages into metadata-enriched chunks (150-350 words where possible).
 * Preserves headings, keeps city profiles intact, and appends the data-quality notice to city chunks.
 */
export function chunkPages(
  pages,
  { sourceFile, minWords = 150, maxWords = 350, overlapWords = 30 } = {}
) {
  const blocks = extractLogicalBlocks(pages);
  const chunks = [];

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];

    if (block.kind === 'city_profile') {
      const content = `${block.text}\n\n${DATA_QUALITY_NOTICE}`;
      chunks.push({
        content,
        page: block.page,
        metadata: buildMetadata({
          sourceFile,
          page: block.page,
          city: block.cityInfo.city,
          state: block.cityInfo.state,
          district: block.cityInfo.district,
          category: 'city_profile',
          evidenceLevel: 'general_hypothesis',
          sourceType: 'general_technical_guidance',
          text: content,
        }),
      });
      continue;
    }

    if (block.kind === 'city_table_section') {
      const cityChunks = splitCityTableBlock(block, sourceFile);
      if (cityChunks) {
        chunks.push(...cityChunks);
        continue;
      }
    }

    if (block.kind === 'sample_records') {
      const records = extractSampleRecords(block, sourceFile);
      if (records) {
        chunks.push(...records);
        continue;
      }
    }

    let combinedText = block.text;
    const blockPage = block.page;
    while (
      countWords(combinedText) < minWords &&
      i + 1 < blocks.length &&
      blocks[i + 1].kind === 'section' &&
      countWords(combinedText) + countWords(blocks[i + 1].text) <= maxWords
    ) {
      i += 1;
      combinedText = `${combinedText}\n\n${blocks[i].text}`;
    }

    const pieces = splitLongBlockWithOverlap(
      { ...block, text: combinedText, page: blockPage },
      { minWords, maxWords, overlapWords }
    );

    for (const piece of pieces) {
      chunks.push({
        content: piece.text,
        page: piece.page,
        metadata: buildMetadata({
          sourceFile,
          page: piece.page,
          sourceType: 'general_technical_guidance',
          text: piece.text,
        }),
      });
    }
  }

  return chunks;
}
