import { containsSnippet, findSnippet, stripMarkdownSyntax } from '../text-snippet';

export interface PageSection {
  id: string;
  heading: string;
  startLine: number;
  endLine: number;
  content: string;
}

export interface QuoteShardItem {
  questionId: string;
  engine: 'chatgpt' | 'google';
  query: string;
  answerText: string;
}

export interface QuoteAngleCandidate {
  competitor: string;
  praisedFor: string;
  quote?: string | null;
  questionId?: string | null;
}

/** A competitor quote that code found word for word in a captured AI answer. */
export interface VerifiedCompetitorQuote {
  competitor: string;
  praisedFor: string;
  /** Exact slice of the stored answer text (never the model's copy). */
  quote: string;
  engine: 'chatgpt' | 'google';
  questionId: string;
  query: string;
  /** 1-based order in which the competitor is first named in that answer; null when unknown. */
  position: number | null;
}

const firstTextLine = (chunk: string): string =>
  chunk.split('\n').map((l) => l.replace(/<[^>]+>/g, ' ').replace(/^#+\s*/, '').trim()).find(Boolean)?.slice(0, 42) ?? '';

/** Parses Markdown or plain page snapshots into numbered sections with 1-based line spans; headings stay verbatim. */
export function parsePageSections(rawContent: string): PageSection[] {
  const normalized = rawContent.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (!lines.length || !normalized.trim()) return [];

  const boundaries: Array<{ heading: string; startIdx: number }> = [];
  let inFence = false;
  let firstH1 = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!firstH1 && /^#\s+(.+)$/.test(line.trim())) {
      firstH1 = line.trim().replace(/^#\s+/, '').trim();
      continue;
    }
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      boundaries.push({ heading: h2[1].trim(), startIdx: i });
    }
  }

  const sections: PageSection[] = [];
  if (boundaries.length > 0) {
    if (boundaries[0].startIdx > 0) {
      const introLines = lines.slice(0, boundaries[0].startIdx);
      if (introLines.join('\n').trim()) {
        sections.push({
          id: 'S0',
          heading: firstH1 || firstTextLine(introLines.join('\n')) || 'S0',
          startLine: 1,
          endLine: boundaries[0].startIdx,
          content: introLines.join('\n').trimEnd(),
        });
      }
    }

    for (let b = 0; b < boundaries.length; b += 1) {
      const startIdx = boundaries[b].startIdx;
      const endIdx = b + 1 < boundaries.length ? boundaries[b + 1].startIdx - 1 : lines.length - 1;
      const chunk = lines.slice(startIdx, endIdx + 1).join('\n').trimEnd();
      if (!chunk.trim()) continue;
      sections.push({
        id: `S${sections.length}`,
        heading: boundaries[b].heading,
        startLine: startIdx + 1,
        endLine: endIdx + 1,
        content: chunk,
      });
    }
    return sections;
  }

  // Fallback for pages without H2 headings: chunk cleanly by paragraph groups (~28 lines each)
  const chunkSize = 28;
  let cursor = 0;
  while (cursor < lines.length) {
    let end = Math.min(lines.length - 1, cursor + chunkSize - 1);
    if (end < lines.length - 1) {
      for (let look = end; look > cursor + 10; look -= 1) {
        if (!lines[look].trim()) {
          end = look;
          break;
        }
      }
    }
    const chunk = lines.slice(cursor, end + 1).join('\n').trimEnd();
    if (chunk.trim()) {
      sections.push({
        id: `S${sections.length}`,
        heading: firstTextLine(chunk) || `S${sections.length}`,
        startLine: cursor + 1,
        endLine: end + 1,
        content: chunk,
      });
    }
    cursor = end + 1;
  }

  return sections;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where a brand name is first written in a text (CJK-safe, whole-word for ASCII names), or -1. */
function firstNameOffset(text: string, name: string): number {
  const clean = name.trim();
  if (clean.length < 2) return -1;
  if (/[^\x00-\x7F]/.test(clean)) {
    return text.toLowerCase().indexOf(clean.toLowerCase());
  }
  const pattern = new RegExp(`(?<![a-z0-9_])${escapeRegExp(clean)}(?![a-z0-9_])`, 'i');
  const match = pattern.exec(text);
  return match ? match.index : -1;
}

/**
 * 1-based order in which `name` is first written in `answerText`, counted among `allNames`.
 * Returns null when the name is not in the answer: unknown, never zero.
 */
export function computeCompetitorPosition(answerText: string, name: string, allNames: string[]): number | null {
  const own = firstNameOffset(answerText, name);
  if (own < 0) return null;
  const self = name.trim().toLowerCase();
  const earlier = [...new Set(allNames.map((n) => n.trim().toLowerCase()))]
    .filter((n) => n && n !== self)
    .map((n) => firstNameOffset(answerText, n))
    .filter((offset) => offset >= 0 && offset < own);
  return earlier.length + 1;
}

/** Enclosing line/bullet (or immediate sentence for long paragraphs) around a matched quote span. */
function enclosingQuoteContext(text: string, start: number, end: number): string {
  const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const nextNl = text.indexOf('\n', end);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  if (lineEnd - lineStart <= 420) return text.slice(lineStart, lineEnd);
  const windowStart = Math.max(lineStart, start - 220);
  const windowEnd = Math.min(lineEnd, end + 220);
  const before = text.slice(windowStart, start);
  const after = text.slice(end, windowEnd);
  const prevBreak = Math.max(
    before.lastIndexOf('. '),
    before.lastIndexOf('。'),
    before.lastIndexOf('! '),
    before.lastIndexOf('? '),
  );
  const sentStart = prevBreak >= 0 ? windowStart + prevBreak + 1 : windowStart;
  const nextBreaks = [
    after.indexOf('. '),
    after.indexOf('。'),
    after.indexOf('! '),
    after.indexOf('? '),
  ].filter((i) => i >= 0);
  const sentEnd = nextBreaks.length ? end + Math.min(...nextBreaks) + 1 : windowEnd;
  return text.slice(sentStart, sentEnd);
}

/**
 * Keeps only mapper quotes that code finds word for word in the answer they came from, and whose
 * competitor is named right in the quote or its immediately enclosing line/sentence. Stores the
 * answer's own slice, at most 2 per competitor and `limit` overall.
 */
export function verifyCompetitorQuotes<
  TItem extends QuoteShardItem = QuoteShardItem,
  TShard extends { items: TItem[] } = { items: TItem[] },
  TOutput extends { competitorAngles: QuoteAngleCandidate[] } = { competitorAngles: QuoteAngleCandidate[] },
>(
  shardPairs: Array<{ shard: TShard; output: TOutput }>,
  limit = 12,
): VerifiedCompetitorQuote[] {
  const verified: VerifiedCompetitorQuote[] = [];
  const seen = new Set<string>();
  const perCompetitor = new Map<string, number>();
  for (const { shard, output } of shardPairs) {
    const shardNames = output.competitorAngles.map((angle) => angle.competitor);
    for (const angle of output.competitorAngles) {
      if (verified.length >= limit) return verified;
      const quote = angle.quote?.trim();
      if (!quote) continue;
      const key = angle.competitor.trim().toLowerCase();
      if ((perCompetitor.get(key) ?? 0) >= 2) continue;
      const byId = angle.questionId ? shard.items.filter((item) => item.questionId === angle.questionId) : [];
      const candidates = [...byId, ...shard.items.filter((item) => !byId.includes(item))];
      for (const item of candidates) {
        const hit = findSnippet(item.answerText, quote);
        if (!hit) continue;
        const localContext = enclosingQuoteContext(item.answerText, hit.start, hit.end);
        if (firstNameOffset(localContext, angle.competitor) < 0) continue;
        const position = computeCompetitorPosition(item.answerText, angle.competitor, shardNames);
        if (position === null) continue;
        const exact = item.answerText.slice(hit.start, hit.end).replace(/\s+/g, ' ').trim();
        const dedupeKey = `${key}|${exact.toLowerCase()}`;
        if (seen.has(dedupeKey)) break;
        seen.add(dedupeKey);
        perCompetitor.set(key, (perCompetitor.get(key) ?? 0) + 1);
        verified.push({
          competitor: angle.competitor.trim(),
          praisedFor: angle.praisedFor.trim(),
          quote: exact,
          engine: item.engine,
          questionId: item.questionId,
          query: item.query,
          position,
        });
        break;
      }
    }
  }
  return verified;
}

/** Locates a raw char span in Markdown when the anchor matches only after stripping Markdown formatting. */
function findStrippedMarkdownSpan(text: string, cleanAnchor: string): { start: number; end: number } | null {
  const plainNeedle = stripMarkdownSyntax(cleanAnchor).trim();
  if (!plainNeedle) return null;
  const lines = text.split('\n');
  const offsets: number[] = [];
  let cursor = 0;
  for (const line of lines) {
    offsets.push(cursor);
    cursor += line.length + 1;
  }
  for (let span = 1; span <= Math.min(3, lines.length); span += 1) {
    for (let i = 0; i <= lines.length - span; i += 1) {
      const chunk = lines.slice(i, i + span).join('\n');
      if (findSnippet(stripMarkdownSyntax(chunk), plainNeedle)) {
        const start = offsets[i];
        const end = offsets[i + span - 1] + lines[i + span - 1].length;
        return { start, end };
      }
    }
  }
  return null;
}

/**
 * Excerpt around the finding's anchor. A tolerant match (quotes, dashes, spacing) returns the
 * page's own wording; a stripped-Markdown match still centers around the right paragraph rather
 * than truncating to the top of the section.
 */
export function buildSectionExcerpt(section: PageSection, anchorQuote: string): { excerpt: string; anchor: string } {
  const text = section.content.trim();
  const cleanAnchor = anchorQuote.trim();
  const hit = cleanAnchor ? findSnippet(text, cleanAnchor) : null;
  if (hit) {
    const start = Math.max(0, hit.start - 120);
    const end = Math.min(text.length, hit.end + 160);
    const slice = text.slice(start, end).trim();
    return {
      excerpt: `${start > 0 ? '…' : ''}${slice}${end < text.length ? '…' : ''}`,
      anchor: text.slice(hit.start, hit.end),
    };
  }
  const strippedHit = cleanAnchor ? findStrippedMarkdownSpan(text, cleanAnchor) : null;
  if (strippedHit) {
    const start = Math.max(0, strippedHit.start - 120);
    const end = Math.min(text.length, strippedHit.end + 160);
    const slice = text.slice(start, end).trim();
    return {
      excerpt: `${start > 0 ? '…' : ''}${slice}${end < text.length ? '…' : ''}`,
      anchor: cleanAnchor,
    };
  }
  return {
    excerpt: text.slice(0, 420) + (text.length > 420 ? '…' : ''),
    anchor: cleanAnchor,
  };
}

/**
 * The section a stored finding belongs to in the current page text: exact id+heading+quote first,
 * then unambiguous heading match (disambiguated by quote/id on duplicate headings), then same id
 * holding the quote, then a unique quote match. Null on ambiguity or drift; never guesses.
 */
export function resolveFindingSection(
  sections: PageSection[],
  finding: { sectionId: string; sectionHeading: string; anchorQuote: string },
): PageSection | null {
  const holdsQuote = (section: PageSection) =>
    Boolean(finding.anchorQuote?.trim()) && containsSnippet(section.content, finding.anchorQuote);

  const exact = sections.find(
    (s) => s.id === finding.sectionId && s.heading === finding.sectionHeading && holdsQuote(s),
  );
  if (exact) return exact;

  const byHeading = sections.filter((s) => s.heading === finding.sectionHeading);
  if (byHeading.length === 1) return byHeading[0];
  if (byHeading.length > 1) {
    const headingQuoteHits = byHeading.filter(holdsQuote);
    if (headingQuoteHits.length === 1) return headingQuoteHits[0];
    const byIdInHeading = byHeading.find((s) => s.id === finding.sectionId);
    if (byIdInHeading && (headingQuoteHits.length === 0 || holdsQuote(byIdInHeading))) {
      return byIdInHeading;
    }
    return null;
  }

  const byId = sections.find((s) => s.id === finding.sectionId);
  if (byId && holdsQuote(byId)) return byId;

  const quoteHits = sections.filter(holdsQuote);
  return quoteHits.length === 1 ? quoteHits[0] : null;
}
