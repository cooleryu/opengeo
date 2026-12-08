/**
 * Pure surgical patch helpers for Page Audit: section-scoped unique anchor matching,
 * CRLF and indentation preservation, duplicate insert_after guards, unified diffs,
 * and preview overlap detection.
 */

export interface SurgicalPatchSpec {
  insertionMode: 'replace' | 'insert_after';
  beforeExcerpt: string;
  afterExcerpt: string;
}

/** Computes a compact, human-inspectable unified diff for the collapsed technical drawer. */
export function computeCompactUnifiedDiff(
  beforeText: string,
  afterText: string,
  startLineHint = 1,
): string {
  const beforeLines = beforeText.replace(/\r\n/g, '\n').split('\n');
  const afterLines = afterText.replace(/\r\n/g, '\n').split('\n');

  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ctxBefore = beforeLines.slice(Math.max(0, prefix - 2), prefix);
  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  const ctxAfter = beforeLines.slice(
    beforeLines.length - suffix,
    Math.min(beforeLines.length, beforeLines.length - suffix + 2),
  );

  const lineStart = Math.max(1, startLineHint + Math.max(0, prefix - 2));
  const out: string[] = [
    `@@ -${lineStart},${ctxBefore.length + removed.length + ctxAfter.length} +${lineStart},${ctxBefore.length + added.length + ctxAfter.length} @@`,
  ];
  for (const line of ctxBefore) out.push(`  ${line}`);
  for (const line of removed) out.push(`- ${line}`);
  for (const line of added) out.push(`+ ${line}`);
  for (const line of ctxAfter) out.push(`  ${line}`);
  return out.join('\n');
}

// Rows added after a table row, or items after a list item, continue that block: a blank
// line between them would split the table or list. Anything else starts a new block.
const TABLE_ROW = /^\s*\|/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

export function insertSeparator(matched: string, inserted: string, tail: string): string {
  const last = matched.split('\n').pop() ?? '';
  const first = inserted.split('\n')[0] ?? '';
  const atLineEnd = tail === '' || tail.startsWith('\n');
  const sameBlock =
    (TABLE_ROW.test(last) && TABLE_ROW.test(first)) ||
    (LIST_ITEM.test(last) && LIST_ITEM.test(first));
  return atLineEnd && sameBlock ? '\n' : '\n\n';
}

export function stripOuterBlankLines(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '');
}

export function stripRepeatedInsertAnchor(before: string, after: string): string {
  if (after.startsWith(before)) {
    const rest = after.slice(before.length);
    if (rest === '' || rest.startsWith('\n')) return stripOuterBlankLines(rest);
  }
  const beforeLines = before.split('\n').map((l) => l.trim());
  const afterLines = after.split('\n');
  if (
    afterLines.length >= beforeLines.length &&
    beforeLines.every((bl, idx) => afterLines[idx].trim() === bl)
  ) {
    return stripOuterBlankLines(afterLines.slice(beforeLines.length).join('\n'));
  }
  return after;
}

export function buildResolvedAfterBlock(
  patch: Pick<SurgicalPatchSpec, 'insertionMode' | 'beforeExcerpt' | 'afterExcerpt'>,
): string {
  const before = stripOuterBlankLines(patch.beforeExcerpt);
  const rawAfter = stripOuterBlankLines(patch.afterExcerpt);
  if (patch.insertionMode !== 'insert_after') return rawAfter;
  const effective = stripRepeatedInsertAnchor(before, rawAfter);
  if (!effective.trim()) return before;
  return `${before}${insertSeparator(before, effective, '')}${effective}`;
}

export function findUniqueExcerptMatch(
  normalizedFull: string,
  normalizedBefore: string,
  sectionRange?: { startLine: number; endLine: number },
): { idx: number; matchLen: number; status: 'unique' | 'not_found' | 'ambiguous'; matchedByTrim?: boolean } {
  const allLines = normalizedFull.split('\n');
  const startLineIdx = sectionRange ? Math.max(0, sectionRange.startLine - 1) : 0;
  const endLineIdx = sectionRange
    ? Math.min(allLines.length - 1, sectionRange.endLine - 1)
    : allLines.length - 1;
  if (startLineIdx > endLineIdx) return { idx: -1, matchLen: 0, status: 'not_found' };

  const regionStart =
    startLineIdx === 0 ? 0 : allLines.slice(0, startLineIdx).join('\n').length + 1;
  const regionText = sectionRange
    ? allLines.slice(startLineIdx, endLineIdx + 1).join('\n')
    : normalizedFull;

  const first = regionText.indexOf(normalizedBefore);
  if (first >= 0) {
    if (regionText.indexOf(normalizedBefore, first + 1) >= 0) {
      return { idx: -1, matchLen: 0, status: 'ambiguous' };
    }
    return { idx: regionStart + first, matchLen: normalizedBefore.length, status: 'unique', matchedByTrim: false };
  }

  // Tolerant line-trimmed fallback strictly within the target section range
  const needleLines = normalizedBefore.split('\n').map((l) => l.trim());
  const hits: number[] = [];
  for (let i = startLineIdx; i <= endLineIdx - needleLines.length + 1; i += 1) {
    let ok = true;
    for (let j = 0; j < needleLines.length; j += 1) {
      if (allLines[i + j].trim() !== needleLines[j]) {
        ok = false;
        break;
      }
    }
    if (ok) hits.push(i);
  }
  if (hits.length > 1) return { idx: -1, matchLen: 0, status: 'ambiguous' };
  if (hits.length === 1) {
    const hitLine = hits[0];
    const prefixText = allLines.slice(0, hitLine).join('\n');
    const matchedText = allLines.slice(hitLine, hitLine + needleLines.length).join('\n');
    return {
      idx: hitLine === 0 ? 0 : prefixText.length + 1,
      matchLen: matchedText.length,
      status: 'unique',
      matchedByTrim: true,
    };
  }
  return { idx: -1, matchLen: 0, status: 'not_found' };
}

/** 0-based line offset of `beforeExcerpt` inside `sectionContent` so unified diffs show real line numbers. */
export function findExcerptLineOffset(sectionContent: string, beforeExcerpt: string): number {
  const hay = sectionContent.replace(/\r\n/g, '\n');
  const needle = stripOuterBlankLines(beforeExcerpt);
  if (!needle.trim()) return 0;
  const match = findUniqueExcerptMatch(hay, needle);
  const idx = match.status === 'unique' ? match.idx : hay.indexOf(needle);
  if (idx <= 0) return 0;
  let offset = 0;
  for (let i = 0; i < idx; i += 1) {
    if (hay.charCodeAt(i) === 10) offset += 1;
  }
  return offset;
}

/** Enumerates all exact (or line-trimmed fallback) spans of `needle` inside LF-normalized `hay`. */
function findAllExcerptSpans(hay: string, needle: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  if (!needle) return spans;
  let from = 0;
  while (from <= hay.length - needle.length) {
    const idx = hay.indexOf(needle, from);
    if (idx < 0) break;
    spans.push({ start: idx, end: idx + needle.length });
    from = idx + 1;
  }
  if (spans.length > 0) return spans;

  const allLines = hay.split('\n');
  const needleLines = needle.split('\n').map((l) => l.trim());
  for (let i = 0; i <= allLines.length - needleLines.length; i += 1) {
    let ok = true;
    for (let j = 0; j < needleLines.length; j += 1) {
      if (allLines[i + j].trim() !== needleLines[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const start = i === 0 ? 0 : allLines.slice(0, i).join('\n').length + 1;
      const len = allLines.slice(i, i + needleLines.length).join('\n').length;
      spans.push({ start, end: start + len });
    }
  }
  return spans;
}

/**
 * Checks whether `patch` is already live inside a single target section without falsely skipping
 * substring-tightening/straddling replacements or duplicating substring-expanding replacements.
 */
export function isPatchAlreadyAppliedInSection(
  sectionContent: string,
  patch: SurgicalPatchSpec,
): boolean {
  const hay = sectionContent.replace(/\r\n/g, '\n');
  const before = stripOuterBlankLines(patch.beforeExcerpt);
  const rawAfter = stripOuterBlankLines(patch.afterExcerpt);
  if (!before.trim() || !rawAfter.trim()) return false;

  if (patch.insertionMode === 'replace') {
    const afterMatch = findUniqueExcerptMatch(hay, rawAfter);
    const hasAfter = afterMatch.status !== 'not_found' || hay.includes(rawAfter);
    if (!hasAfter) return false;
    const beforeSpans = findAllExcerptSpans(hay, before);
    if (beforeSpans.length === 0) return true;
    if (afterMatch.status !== 'unique') return false;
    const afterStart = afterMatch.idx;
    const afterEnd = afterMatch.idx + afterMatch.matchLen;
    return beforeSpans.every((span) => span.start >= afterStart && span.end <= afterEnd);
  }

  const effective = stripRepeatedInsertAnchor(before, rawAfter);
  if (!effective.trim()) return false;
  const beforeMatch = findUniqueExcerptMatch(hay, before);
  if (beforeMatch.status === 'unique') {
    const following = hay.slice(beforeMatch.idx + beforeMatch.matchLen).replace(/^(?:[ \t]*\n)+/, '');
    if (following.startsWith(effective)) return true;
    const effLines = effective.split('\n').map((l) => l.trim());
    const followLines = following.split('\n');
    if (
      followLines.length >= effLines.length &&
      effLines.every((line, idx) => followLines[idx].trim() === line)
    ) {
      return true;
    }
    return false;
  }
  return hay.includes(buildResolvedAfterBlock(patch));
}

/** Detects pairs of previewed findings in the same section whose anchor excerpts overlap. */
export function detectOverlappingPatchPreviews(
  items: Array<{ findingId: string; sectionId: string; beforeExcerpt: string; sectionContent?: string }>,
): Array<[string, string]> {
  const overlaps: Array<[string, string]> = [];
  const normalized = items.map((item) => {
    const before = stripOuterBlankLines(item.beforeExcerpt);
    const span =
      item.sectionContent && before.trim()
        ? findUniqueExcerptMatch(item.sectionContent.replace(/\r\n/g, '\n'), before)
        : null;
    return {
      findingId: item.findingId,
      sectionId: item.sectionId,
      beforeTrim: before.trim(),
      start: span?.status === 'unique' ? span.idx : -1,
      end: span?.status === 'unique' ? span.idx + span.matchLen : -1,
    };
  });
  for (let i = 0; i < normalized.length; i += 1) {
    const a = normalized[i];
    if (!a.beforeTrim) continue;
    for (let j = i + 1; j < normalized.length; j += 1) {
      const b = normalized[j];
      if (!b.beforeTrim || a.sectionId !== b.sectionId) continue;
      const spanOverlap = a.start >= 0 && b.start >= 0 && a.start < b.end && b.start < a.end;
      const textOverlap = a.beforeTrim.includes(b.beforeTrim) || b.beforeTrim.includes(a.beforeTrim);
      if (spanOverlap || textOverlap) {
        overlaps.push([a.findingId, b.findingId]);
      }
    }
  }
  return overlaps;
}

interface RawLineSpan {
  rawStart: number;
  contentEnd: number;
  rawEnd: number;
  eol: '\r\n' | '\n' | '';
  normStart: number;
  normEnd: number;
}

function indexRawLines(fullContent: string): RawLineSpan[] {
  const spans: RawLineSpan[] = [];
  let rawPos = 0;
  let normPos = 0;
  while (rawPos <= fullContent.length) {
    let idx = rawPos;
    while (
      idx < fullContent.length &&
      fullContent[idx] !== '\n' &&
      !(fullContent[idx] === '\r' && fullContent[idx + 1] === '\n')
    ) {
      idx += 1;
    }
    const len = idx - rawPos;
    let eol: '\r\n' | '\n' | '' = '';
    let rawEnd = idx;
    if (idx < fullContent.length) {
      if (fullContent[idx] === '\r' && fullContent[idx + 1] === '\n') {
        eol = '\r\n';
        rawEnd = idx + 2;
      } else {
        eol = '\n';
        rawEnd = idx + 1;
      }
    }
    spans.push({
      rawStart: rawPos,
      contentEnd: idx,
      rawEnd,
      eol,
      normStart: normPos,
      normEnd: normPos + len,
    });
    if (!eol) break;
    rawPos = rawEnd;
    normPos += len + 1;
  }
  return spans;
}

function normOffsetToRaw(spans: RawLineSpan[], normPos: number): { rawOffset: number; spanIdx: number } {
  for (let i = 0; i < spans.length; i += 1) {
    const s = spans[i];
    if (normPos >= s.normStart && normPos <= s.normEnd) {
      return { rawOffset: s.rawStart + (normPos - s.normStart), spanIdx: i };
    }
  }
  const last = spans[spans.length - 1];
  return { rawOffset: last ? last.rawEnd : 0, spanIdx: Math.max(0, spans.length - 1) };
}

function commonLeadingIndent(text: string): string {
  const indents = text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => line.match(/^[ \t]*/)?.[0] ?? '');
  if (!indents.length) return '';
  let prefix = indents[0];
  for (const ind of indents.slice(1)) {
    let k = 0;
    while (k < prefix.length && k < ind.length && prefix[k] === ind[k]) k += 1;
    prefix = prefix.slice(0, k);
  }
  return prefix;
}

function preserveMatchedIndentation(matched: string, before: string, after: string): string {
  const matchedIndent = commonLeadingIndent(matched);
  const beforeIndent = commonLeadingIndent(before);
  if (!matchedIndent || matchedIndent.length <= beforeIndent.length || !matchedIndent.startsWith(beforeIndent)) {
    return after;
  }
  const extraIndent = matchedIndent.slice(beforeIndent.length);
  const afterIndent = commonLeadingIndent(after);
  if (afterIndent.startsWith(matchedIndent)) return after;
  return after
    .split('\n')
    .map((line) => (line.trim().length > 0 ? `${extraIndent}${line}` : line))
    .join('\n');
}

/** Deterministically applies a surgical section patch without disturbing any other line or EOL style. */
export function applySurgicalPatchToContent(
  fullContent: string,
  patch: SurgicalPatchSpec,
  options?: { sectionRange?: { startLine: number; endLine: number }; uiLanguage?: 'en' | 'zh' },
): { patchedContent: string; matchedIndex: number } {
  const isEn = options?.uiLanguage === 'en';
  const normalizedFull = fullContent.replace(/\r\n/g, '\n');
  const normalizedBefore = stripOuterBlankLines(patch.beforeExcerpt);
  const rawAfter = stripOuterBlankLines(patch.afterExcerpt);

  if (!normalizedBefore.trim()) {
    throw new Error(
      isEn
        ? 'Missing anchor excerpt, so the surgical edit cannot be applied safely.'
        : '缺少可定位的原文锚点片段，无法安全应用局部修改。',
    );
  }

  const effectiveAfter =
    patch.insertionMode === 'insert_after'
      ? stripRepeatedInsertAnchor(normalizedBefore, rawAfter)
      : rawAfter;

  if (patch.insertionMode === 'insert_after' && !effectiveAfter.trim()) {
    throw new Error(
      isEn
        ? 'Inserted text cannot be empty or identical to the anchor excerpt in insert_after mode.'
        : 'insert_after 模式下新增内容不能为空或与原文锚点完全重复。',
    );
  }

  const match = findUniqueExcerptMatch(normalizedFull, normalizedBefore, options?.sectionRange);
  if (match.status === 'ambiguous') {
    throw new Error(
      isEn
        ? 'The anchor excerpt appears more than once in this section; regenerate a longer anchor before applying.'
        : '原文定位片段在当前区块出现多次，无法确定唯一修改位置；请重新生成更长锚点后再应用。',
    );
  }
  if (match.status === 'not_found') {
    throw new Error(
      isEn
        ? 'This section changed and the anchor excerpt was not found; regenerate the preview before applying.'
        : '目标文件该区块内容已发生变化，未找到原定位片段；请重新生成预览后再应用。',
    );
  }

  const matchedNorm = normalizedFull.slice(match.idx, match.idx + match.matchLen);
  const tailNorm = normalizedFull.slice(match.idx + match.matchLen);
  const indentedAfter = match.matchedByTrim
    ? preserveMatchedIndentation(matchedNorm, normalizedBefore, effectiveAfter)
    : effectiveAfter;

  const spans = indexRawLines(fullContent);
  const startMap = normOffsetToRaw(spans, match.idx);
  const endMap = normOffsetToRaw(spans, match.idx + match.matchLen);
  const rawHead = fullContent.slice(0, startMap.rawOffset);
  const rawMatched = fullContent.slice(startMap.rawOffset, endMap.rawOffset);
  const rawTail = fullContent.slice(endMap.rawOffset);

  const localEol: '\r\n' | '\n' = rawMatched.includes('\r\n')
    ? '\r\n'
    : spans[startMap.spanIdx]?.eol ||
      spans[Math.max(0, startMap.spanIdx - 1)]?.eol ||
      (/\r\n/.test(fullContent) ? '\r\n' : '\n');
  const applyEol = (lfText: string) => (localEol === '\r\n' ? lfText.replace(/\n/g, '\r\n') : lfText);

  const patchedContent =
    patch.insertionMode === 'insert_after'
      ? `${rawHead}${rawMatched}${applyEol(`${insertSeparator(matchedNorm, indentedAfter, tailNorm)}${indentedAfter}`)}${rawTail}`
      : `${rawHead}${applyEol(indentedAfter)}${rawTail}`;

  return { patchedContent, matchedIndex: startMap.rawOffset };
}
