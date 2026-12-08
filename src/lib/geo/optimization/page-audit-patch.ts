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

export function findUniqueExcerptMatch(
  normalizedFull: string,
  normalizedBefore: string,
  sectionRange?: { startLine: number; endLine: number },
): { idx: number; matchLen: number; status: 'unique' | 'not_found' | 'ambiguous' } {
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
    return { idx: regionStart + first, matchLen: normalizedBefore.length, status: 'unique' };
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
    };
  }
  return { idx: -1, matchLen: 0, status: 'not_found' };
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

/** Deterministically applies a surgical section patch without disturbing any other line. */
export function applySurgicalPatchToContent(
  fullContent: string,
  patch: SurgicalPatchSpec,
  options?: { sectionRange?: { startLine: number; endLine: number }; uiLanguage?: 'en' | 'zh' },
): { patchedContent: string; matchedIndex: number } {
  const isEn = options?.uiLanguage === 'en';
  const hadCrlf = /\r\n/.test(fullContent);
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

  const head = normalizedFull.slice(0, match.idx);
  const matched = normalizedFull.slice(match.idx, match.idx + match.matchLen);
  const tail = normalizedFull.slice(match.idx + match.matchLen);

  const patchedLf =
    patch.insertionMode === 'insert_after'
      ? `${head}${matched}${insertSeparator(matched, effectiveAfter, tail)}${effectiveAfter}${tail}`
      : `${head}${effectiveAfter}${tail}`;

  const patchedContent = hadCrlf ? patchedLf.replace(/\n/g, '\r\n') : patchedLf;
  const matchedIndex = hadCrlf ? head.replace(/\n/g, '\r\n').length : match.idx;
  return { patchedContent, matchedIndex };
}
