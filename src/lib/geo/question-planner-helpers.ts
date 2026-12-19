import type { QuestionCandidate } from './question-types';

const ENGLISH_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'by', 'at', 'as',
  'it', 'its', 'that', 'this', 'these', 'those', 'from', 'your', 'you',
  'our', 'we', 'they', 'their', 'can', 'not', 'but', 'all', 'any', 'has',
  'have', 'had', 'will', 'into', 'than', 'then',
]);

const PUNCT_NORMALIZATION: Record<string, string> = {
  '\u201c': '"',
  '\u201d': '"',
  '\u2018': "'",
  '\u2019': "'",
  '\u2014': '-',
  '\u2013': '-',
  '\uff0c': ',',
  '\u3002': '.',
  '\uff1a': ':',
  '\uff1b': ';',
  '\uff08': '(',
  '\uff09': ')',
  '\uff1f': '?',
  '\uff01': '!',
};

interface NormalizedSpanMap {
  text: string;
  starts: number[];
  ends: number[];
}

function normalizeWithMap(source: string): NormalizedSpanMap {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  let atLineStart = true;

  const pushSpace = (start: number, end: number) => {
    if (chars.length === 0 || chars[chars.length - 1] === ' ') return;
    chars.push(' ');
    starts.push(start);
    ends.push(end);
  };

  while (i < source.length) {
    const ch = source[i];

    if (ch === '\n' || ch === '\r') {
      pushSpace(i, i + 1);
      atLineStart = true;
      i++;
      continue;
    }

    if (atLineStart) {
      // Skip leading indentation and markdown list/heading/blockquote prefixes.
      let j = i;
      while (j < source.length && (source[j] === ' ' || source[j] === '\t')) j++;
      if (j < source.length) {
        const rest = source.slice(j);
        const headingOrQuote = /^(?:#{1,6}|>+)\s+/.exec(rest);
        const bullet = /^(?:[-*+]|\d+\.)\s+/.exec(rest);
        const prefix = headingOrQuote || bullet;
        if (prefix) {
          pushSpace(i, j + prefix[0].length);
          i = j + prefix[0].length;
          atLineStart = false;
          continue;
        }
      }
      atLineStart = false;
      if (j > i) {
        pushSpace(i, j);
        i = j;
        continue;
      }
    }

    // Markdown inline link [label](url): keep label characters mapped to their real offsets.
    if (ch === '[') {
      const closeBracket = source.indexOf(']', i + 1);
      if (closeBracket > i + 1 && source[closeBracket + 1] === '(') {
        const closeParen = source.indexOf(')', closeBracket + 2);
        const label = source.slice(i + 1, closeBracket);
        const url = closeParen > closeBracket + 2 ? source.slice(closeBracket + 2, closeParen) : '';
        if (closeParen > closeBracket + 2 && !label.includes('\n') && !url.includes('\n') && !url.includes(' ')) {
          for (let k = i + 1; k < closeBracket; k++) {
            const inner = source[k];
            if (inner === '*' || inner === '_' || inner === '`' || inner === '~') continue;
            if (/\s/.test(inner)) {
              pushSpace(k, k + 1);
              continue;
            }
            const mapped = (PUNCT_NORMALIZATION[inner] ?? inner).normalize('NFKC').toLowerCase();
            for (const part of mapped) {
              chars.push(part);
              starts.push(k);
              ends.push(k + 1);
            }
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Skip inline markdown emphasis/code delimiters.
    if (ch === '*' || ch === '_' || ch === '`' || ch === '~') {
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < source.length && source[j] !== '\n' && source[j] !== '\r' && /\s/.test(source[j])) j++;
      pushSpace(i, j);
      i = j;
      continue;
    }

    const mapped = (PUNCT_NORMALIZATION[ch] ?? ch).normalize('NFKC').toLowerCase();
    for (const part of mapped) {
      chars.push(part);
      starts.push(i);
      ends.push(i + 1);
    }
    i++;
  }

  while (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop();
    starts.pop();
    ends.pop();
  }

  return { text: chars.join(''), starts, ends };
}

function stripOuterWrapper(text: string): string {
  return text
    .trim()
    .replace(/^["'\u201c\u2018\u300c\u300e]+|["'\u201d\u2019\u300d\u300f]+$/g, '')
    .replace(/^(?:\.\.\.|\u2026)+|(?:\.\.\.|\u2026)+$/g, '')
    .trim();
}

function extractMeaningfulTokens(text: string): Set<string> {
  const cleaned = text
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
    .normalize('NFKC')
    .toLowerCase();
  const tokens = new Set<string>();
  for (const word of cleaned.match(/[a-z0-9]{2,}/g) ?? []) {
    if (!ENGLISH_STOP_WORDS.has(word)) tokens.add(word);
  }
  for (const run of cleaned.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    for (let i = 0; i + 2 <= run.length; i++) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return tokens;
}

interface TextSpan {
  start: number;
  end: number;
  text: string;
}

function trimSpan(source: string, rawStart: number, rawEnd: number): TextSpan | null {
  let start = rawStart;
  let end = rawEnd;
  while (start < end && /\s/.test(source[start])) start++;
  while (end > start && /\s/.test(source[end - 1])) end--;
  if (end <= start) return null;
  return { start, end, text: source.slice(start, end) };
}

function extractCandidateSpans(source: string, minLength: number, maxLength: number): TextSpan[] {
  const spans: TextSpan[] = [];
  const seen = new Set<string>();
  const add = (rawStart: number, rawEnd: number) => {
    const span = trimSpan(source, rawStart, rawEnd);
    if (!span || span.text.length < minLength || span.text.length > maxLength) return;
    const key = `${span.start}:${span.end}`;
    if (seen.has(key)) return;
    seen.add(key);
    spans.push(span);
  };

  let lineStart = 0;
  while (lineStart <= source.length) {
    const nextNewline = source.indexOf('\n', lineStart);
    const lineEnd = nextNewline === -1 ? source.length : nextNewline;
    add(lineStart, lineEnd);

    // Split long lines into individual sentences and adjacent 2-sentence windows.
    const line = source.slice(lineStart, lineEnd);
    const sentenceSpans: TextSpan[] = [];
    const boundaryRe = /[.!?\u3002\uff01\uff1f]+(?:\s+|$)/g;
    let segStart = 0;
    let match: RegExpExecArray | null;
    while ((match = boundaryRe.exec(line)) !== null) {
      const segEnd = match.index + match[0].length;
      const span = trimSpan(source, lineStart + segStart, lineStart + segEnd);
      if (span) {
        sentenceSpans.push(span);
        add(span.start, span.end);
      }
      segStart = segEnd;
    }
    if (segStart < line.length) {
      const tail = trimSpan(source, lineStart + segStart, lineEnd);
      if (tail) {
        sentenceSpans.push(tail);
        add(tail.start, tail.end);
      }
    }
    for (let i = 0; i + 1 < sentenceSpans.length; i++) {
      add(sentenceSpans[i].start, sentenceSpans[i + 1].end);
    }

    if (nextNewline === -1) break;
    lineStart = nextNewline + 1;
  }

  return spans;
}

/**
 * Resolves a model-supplied evidence quote back to an exact verbatim substring
 * from one of the supplied source texts (markdown / summary / provided quotes).
 *
 * Returns null if the quote does not reliably match any supplied text (e.g.
 * fabricated or unseen text), so downstream repair/rejection remains strict.
 */
export function resolveEvidenceQuote(
  quote: string,
  sources: readonly string[],
  options: { minLength?: number; maxLength?: number } = {},
): string | null {
  const minLength = options.minLength ?? 12;
  const maxLength = options.maxLength ?? 700;
  const nonEmptySources = sources.filter(Boolean);
  if (!quote || !nonEmptySources.length) return null;

  // Tier 1: Exact verbatim substring.
  if (nonEmptySources.some(source => source.includes(quote))) return quote;
  const trimmed = quote.trim();
  if (trimmed.length >= minLength && trimmed.length <= maxLength && nonEmptySources.some(source => source.includes(trimmed))) {
    return trimmed;
  }

  // Tier 2: Normalized verbatim span snap (ignores markdown formatting, whitespace/newlines, smart quotes, case).
  const candidateQueries = [trimmed, stripOuterWrapper(trimmed)].filter(
    (item, idx, arr) => Boolean(item) && arr.indexOf(item) === idx,
  );
  const normalizedMaps = nonEmptySources.map(source => ({ source, map: normalizeWithMap(source) }));
  for (const query of candidateQueries) {
    const normQuery = normalizeWithMap(query).text;
    if (normQuery.length < 10) continue;
    for (const { source, map } of normalizedMaps) {
      const pos = map.text.indexOf(normQuery);
      if (pos < 0) continue;
      const origStart = map.starts[pos];
      const origEnd = map.ends[pos + normQuery.length - 1];
      const snapped = source.slice(origStart, origEnd).trim();
      if (snapped.length >= minLength && snapped.length <= maxLength && source.includes(snapped)) {
        return snapped;
      }
    }
  }

  // Tier 3: High-confidence sentence/passage token overlap snap for mild model paraphrasing.
  const quoteTokens = extractMeaningfulTokens(stripOuterWrapper(trimmed) || trimmed);
  if (quoteTokens.size < 3) return null;
  const minRecall = quoteTokens.size >= 4 ? 0.55 : 0.66;
  const minMatched = quoteTokens.size >= 4 ? 3 : 2;

  let best: { text: string; score: number; length: number } | null = null;
  for (const source of nonEmptySources) {
    for (const span of extractCandidateSpans(source, minLength, maxLength)) {
      const spanTokens = extractMeaningfulTokens(span.text);
      if (spanTokens.size === 0) continue;
      let matched = 0;
      for (const token of quoteTokens) {
        if (spanTokens.has(token)) matched++;
      }
      if (matched < minMatched) continue;
      const recall = matched / quoteTokens.size;
      if (recall < minRecall) continue;
      const precision = matched / spanTokens.size;
      const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
      const score = recall * 0.72 + f1 * 0.28;
      if (
        !best ||
        score > best.score + 0.005 ||
        (Math.abs(score - best.score) <= 0.005 && span.text.length < best.length)
      ) {
        best = { text: span.text, score, length: span.text.length };
      }
    }
  }

  return best && nonEmptySources.some(source => source.includes(best.text)) ? best.text : null;
}

export interface EvidenceMaterialSlice {
  id: string;
  markdown: string;
  summary: string;
}

export interface EvidenceQuoteCandidate {
  evidence: Array<{ assetId: string; quote: string }>;
}

/**
 * Deterministically snaps slightly drifted evidence quotes (formatting, whitespace,
 * markdown syntax, or mild paraphrasing) back to exact verbatim substrings of the
 * supplied excerpts before invoking model-based quote repair.
 */
export function snapCandidateEvidenceQuotes(
  candidates: QuestionCandidate[],
  scope: 'draft' | 'review',
  materials: readonly EvidenceMaterialSlice[],
  providedCandidates: readonly EvidenceQuoteCandidate[] = [],
): QuestionCandidate[] {
  const byAsset = new Map(materials.map(item => [item.id, item]));
  const extraByAsset = new Map<string, string[]>();
  for (const candidate of providedCandidates) {
    for (const item of candidate.evidence) {
      const list = extraByAsset.get(item.assetId) ?? [];
      list.push(item.quote);
      extraByAsset.set(item.assetId, list);
    }
  }
  const cloned = structuredClone(candidates);
  let changed = false;
  for (const candidate of cloned) {
    const list = scope === 'draft' ? candidate.evidence : candidate.review.assessment?.evidence ?? [];
    for (const item of list) {
      const asset = byAsset.get(item.assetId);
      if (!asset) continue;
      const extras = extraByAsset.get(item.assetId) ?? [];
      if (asset.markdown.includes(item.quote) || asset.summary.includes(item.quote) || extras.some(q => q.includes(item.quote))) {
        continue;
      }
      const snapped = resolveEvidenceQuote(item.quote, [asset.markdown, asset.summary, ...extras]);
      if (snapped) {
        item.quote = snapped;
        changed = true;
      }
    }
  }
  return changed ? cloned : candidates;
}

export function resolveRepairQuote(
  quote: string,
  assetId: string,
  materials: readonly EvidenceMaterialSlice[],
  providedCandidateEvidence: readonly { assetId: string; quote: string }[],
): string {
  const asset = materials.find(item => item.id === assetId);
  const sources = [
    ...(asset ? [asset.markdown, asset.summary] : []),
    ...providedCandidateEvidence.filter(item => item.assetId === assetId).map(item => item.quote),
  ];
  return resolveEvidenceQuote(quote, sources) ?? quote;
}

const QUERY_FRAMING_BOILERPLATE = new Set([
  'what', 'which', 'who', 'how', 'can', 'do', 'does', 'should',
  'i', 'we', 'find', 'choose', 'pick', 'use', 'is', 'are',
  'the', 'for', 'in', 'on', 'to', 'of', 'a', 'an', 'my', 'our',
]);

const ZH_FRAMING_RE = /推荐|哪个|哪些|什么|怎么|如何|好用|最好/gu;

const BUYER_SYNONYM_MAP: Record<string, string> = {
  best: 'best',
  top: 'best',
  leading: 'best',
  popular: 'best',
  recommended: 'best',
  tool: 'tool',
  tools: 'tool',
  software: 'tool',
  platform: 'tool',
  platforms: 'tool',
  app: 'tool',
  apps: 'tool',
  solution: 'tool',
  solutions: 'tool',
  product: 'tool',
  products: 'tool',
  alternative: 'alt',
  alternatives: 'alt',
  competitor: 'alt',
  competitors: 'alt',
  replace: 'alt',
  replacement: 'alt',
  replacements: 'alt',
  versus: 'alt',
  vs: 'alt',
  like: 'alt',
  price: 'price',
  pricing: 'price',
  cost: 'price',
  costs: 'price',
  plan: 'price',
  plans: 'price',
  affordable: 'cheap',
  budget: 'cheap',
};

const ALT_GENERIC_FILLER = new Set([
  'best', 'alt', 'tool', 'good', 'great', 'new', 'other', 'similar',
  'ai', 'geo', 'seo', 'aeo', 'llm', 'search', 'visibility', 'brand',
  'mention', 'citation', 'track', 'tracker', 'tracking', 'monitor',
  'monitoring', 'analytic', 'optimization', 'engine', 'answer',
  'and', 'or', 'with', 'without', 'from', 'that', 'than', 'there', 'any',
]);

const ALT_CONSTRAINT_TOKENS = new Set([
  'opensource', 'free', 'price', 'cheap',
  'selfhosted', 'local', 'privacy', 'private',
  'enterprise', 'agency', 'small', 'team', 'startup', 'indie', 'developer',
  'b2b', 'saas', 'ecommerce', 'api', 'cli', 'mcp', 'github', 'wordpress',
  'shopify', 'hubspot', 'salesforce', 'chinese', 'multilingual', 'global',
  'realtime', 'automated', '开源', '免费', '私有', '本地', '企业', '团队', '出海',
]);

function stemAsciiToken(raw: string): string {
  const mapped = BUYER_SYNONYM_MAP[raw];
  if (mapped) return mapped;
  if (raw.length < 4 || !/^[a-z0-9]+$/.test(raw)) return raw;
  let stemmed = raw;
  if (raw.endsWith('ies') && raw.length >= 5) {
    stemmed = `${raw.slice(0, -3)}y`;
  } else if (raw.endsWith('s') && !/(?:ss|us|is)$/.test(raw)) {
    stemmed = raw.slice(0, -1);
  }
  return BUYER_SYNONYM_MAP[stemmed] ?? stemmed;
}

function canonicalizeQueryTokens(query: string): string[] {
  const normalized = query
    .normalize('NFKC')
    .toLowerCase()
    .replace(ZH_FRAMING_RE, ' ')
    .replace(/\bopen[\s_-]*source\b/gu, ' opensource ')
    .replace(/\bself[\s_-]*hosted\b/gu, ' selfhosted ')
    .replace(/\breal[\s_-]*time\b/gu, ' realtime ')
    .replace(/\be[\s_-]*commerce\b/gu, ' ecommerce ')
    .replace(/平替|替代品|替代|竞品|对比/gu, ' alt ')
    .replace(/工具|软件|平台|系统|产品/gu, ' tool ')
    .replace(/价格|定价|多少钱|收费|费用/gu, ' price ');

  const out: string[] = [];
  for (const word of normalized.match(/[a-z0-9]{2,}/g) ?? []) {
    if (QUERY_FRAMING_BOILERPLATE.has(word)) continue;
    out.push(stemAsciiToken(word));
  }
  for (const run of normalized.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (ALT_CONSTRAINT_TOKENS.has(run)) {
      out.push(run);
      continue;
    }
    if (run.length === 2) {
      out.push(run);
    } else {
      for (let i = 0; i + 2 <= run.length; i++) {
        out.push(run.slice(i, i + 2));
      }
    }
  }
  return [...new Set(out)];
}

function extractSingleCompetitorAltProfile(tokens: readonly string[]): {
  competitor: string | null;
  constraints: Set<string>;
} | null {
  if (!tokens.includes('alt')) return null;
  const competitors: string[] = [];
  const constraints = new Set<string>();
  for (const tok of tokens) {
    if (ALT_CONSTRAINT_TOKENS.has(tok)) {
      constraints.add(tok);
    } else if (!ALT_GENERIC_FILLER.has(tok)) {
      competitors.push(tok);
    }
  }
  if (competitors.length !== 1) return null;
  return { competitor: competitors[0], constraints };
}

/**
 * Deterministic near-duplicate buyer prompt detector:
 * strips framing boilerplate, canonicalizes buyer synonym classes and plurals,
 * and flags pairs with high Jaccard/containment overlap or redundant generic
 * single-competitor "alternatives to <SameCompetitor>" variants.
 */
export function areQueriesNearDuplicate(a: string, b: string): boolean {
  const cleanA = a.trim();
  const cleanB = b.trim();
  if (!cleanA || !cleanB) return false;
  if (cleanA.normalize('NFKC').toLowerCase() === cleanB.normalize('NFKC').toLowerCase()) return true;

  const tokensA = canonicalizeQueryTokens(cleanA);
  const tokensB = canonicalizeQueryTokens(cleanB);
  if (tokensA.length === 0 || tokensB.length === 0) return false;

  const constraintsA = new Set(tokensA.filter((t) => ALT_CONSTRAINT_TOKENS.has(t)));
  const constraintsB = new Set(tokensB.filter((t) => ALT_CONSTRAINT_TOKENS.has(t)));
  const hasDistinctConstraint =
    [...constraintsA].some((c) => !constraintsB.has(c)) ||
    [...constraintsB].some((c) => !constraintsA.has(c));
  if (hasDistinctConstraint) return false;

  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  if (union > 0 && intersection / union >= 0.72) return true;

  const minSize = Math.min(setA.size, setB.size);
  if (minSize >= 3 && intersection / minSize >= 0.85) return true;

  const altA = extractSingleCompetitorAltProfile(tokensA);
  const altB = extractSingleCompetitorAltProfile(tokensB);
  if (altA?.competitor && altA.competitor === altB?.competitor) {
    return true;
  }

  return false;
}
