import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  defaultAgentHub,
  type AgentSpec,
  type HumanProgressStep,
  type LLMTransport,
} from '../../agent-hub';
import { readAgentText } from '../agent-files';
import { resolveAssetOwnership } from '../asset-ownership';
import {
  createProjectInspectionTools,
  isSelfWorkspaceRepo,
  readAnswerTextFromFile,
  resolveLocalRepoFileForAsset,
  resolveOwnedAssetContent,
} from '../agents/project-tools';
import { ensureProjectRelationalData, parseSourcesJson, withProjectDb } from '../db';
import { resolveProjectTargetLanguage, resolveProjectUiLanguage } from '../i18n';
import { readProjectContextForAgents } from '../project-context';
import { loadProjectSeed } from '../project-data';
import { evidenceLocation, projectDataDirectory, withGeoProject } from '../projects';
import { containsSnippet, findSnippet } from '../text-snippet';
import type { GeoAsset } from '../types';
import { parseGitHubRepoSlug, pushEditsToProjectRepo, resolveRepoRelativeDocPath, type PublishGitHubOptions } from './git-publisher';
import { buildCompactCitationSummary } from './citation-landscape';
import {
  buildScreenshotNeedles,
  captureLiveWebSectionScreenshots,
  cleanScreenshotQuote,
  normalizeScreenshotText,
} from './page-audit-screenshots';
import {
  auditShotsDirectory,
  buildSiteFacts,
  chooseAuditContent,
  extractKeySiteLinks,
  extractStructuredMarkdownFromHtml,
  fetchLiveWebPageMarkdown,
  formatPublicUrlLabel,
  isLiveWebUrl,
  isPublicRenderableUrl,
  isStructuredLiveMarkdown,
  normalizeUrlStem,
  readAuditContentSnapshot,
  summarizePageFacts,
  writeAuditContentSnapshot,
  type SiteFactsPage,
  type SiteFactsReader,
} from './page-audit-web';
import { OptimizationStateError } from './repository';

export {
  auditShotsDirectory,
  buildScreenshotNeedles,
  buildSiteFacts,
  captureLiveWebSectionScreenshots,
  chooseAuditContent,
  cleanScreenshotQuote,
  extractKeySiteLinks,
  extractStructuredMarkdownFromHtml,
  isStructuredLiveMarkdown,
  normalizeScreenshotText,
  readAuditContentSnapshot,
  summarizePageFacts,
  type SiteFactsPage,
  type SiteFactsReader,
};

export type PageAuditEngine = 'chatgpt' | 'google';
export type PageAuditFindingCategory =
  | 'missing_definition'
  | 'competitor_angle_gap'
  | 'answer_coverage_gap'
  | 'weak_claim_check';

export interface PageSection {
  id: string;
  heading: string;
  startLine: number;
  endLine: number;
  content: string;
}

export interface AnswerShardItem {
  questionId: string;
  engine: PageAuditEngine;
  query: string;
  mention: string;
  citation: string;
  answerText: string;
  sources: Array<{ title: string; url: string }>;
}

export interface AnswerShardInput {
  engine: PageAuditEngine;
  shardIndex: number;
  shardTotal: number;
  uiLanguage: 'en' | 'zh';
  projectName: string;
  items: AnswerShardItem[];
}

export const answerSignalShardSchema = z.object({
  engine: z.enum(['chatgpt', 'google']),
  categoryLabels: z.array(z.string().min(1)).max(8),
  competitorAngles: z
    .array(
      z.object({
        competitor: z.string().min(1),
        praisedFor: z.string().min(1),
        /** One sentence copied word for word from the answer; checked in code before use. */
        quote: z.string().max(600).nullish(),
        questionId: z.string().max(120).nullish(),
      }),
    )
    .max(8),
  buyerCriteria: z.array(z.string().min(1)).max(6),
  projectPerception: z.string().min(1),
});

export type AnswerSignalShard = z.infer<typeof answerSignalShardSchema>;

export const answerSignalSheetSchema = z.object({
  dominantCategory: z.string().min(1),
  platformDifferences: z.object({
    chatgpt: z.string().min(1),
    google: z.string().min(1),
  }),
  topCompetitorAngles: z
    .array(
      z.object({
        dimension: z.string().min(1),
        competitors: z.array(z.string().min(1)).max(5),
        engines: z.array(z.enum(['chatgpt', 'google'])).min(1),
      }),
    )
    .max(6),
  mustAnswerCriteria: z.array(z.string().min(1)).max(6),
  summary: z.string().min(1),
});

export type AnswerSignalSheet = z.infer<typeof answerSignalSheetSchema>;

/** A competitor quote that code found word for word in a captured AI answer. */
export interface VerifiedCompetitorQuote {
  competitor: string;
  praisedFor: string;
  /** Exact slice of the stored answer text (never the model's copy). */
  quote: string;
  engine: PageAuditEngine;
  questionId: string;
  query: string;
  /** 1-based order in which the competitor is first named in that answer; null when unknown. */
  position: number | null;
}

/** Stored signal sheet: the reducer output plus code-verified quotes (kept out of the reducer schema). */
export type PageAuditSignalSheet = AnswerSignalSheet & { verifiedQuotes?: VerifiedCompetitorQuote[] };

const rawFindingSchema = z.object({
  category: z.enum([
    'missing_definition',
    'competitor_angle_gap',
    'answer_coverage_gap',
    'weak_claim_check',
  ]),
  impact: z.enum(['high', 'medium']),
  sectionId: z.string().min(1),
  anchorQuote: z.string().min(1),
  title: z.string().min(4).max(160),
  whyAiMissed: z.string().min(8).max(600),
  citedEngines: z.array(z.enum(['chatgpt', 'google'])).min(1),
  codebaseFact: z.string().min(4).max(500),
  suggestedDirection: z.string().min(8).max(500),
});

export const pageSectionAuditOutputSchema = z.object({
  findings: z.array(rawFindingSchema).min(1).max(5),
});

export type PageSectionAuditOutput = z.infer<typeof pageSectionAuditOutputSchema>;

export const surgicalPatchOutputSchema = z.object({
  insertionMode: z.enum(['replace', 'insert_after']),
  beforeExcerpt: z.string().min(4).max(2500),
  afterExcerpt: z.string().min(8).max(3500),
  plainSummary: z.string().min(6).max(320),
});

export type SurgicalPatchOutput = z.infer<typeof surgicalPatchOutputSchema>;

export interface SurgicalPatchPreview extends SurgicalPatchOutput {
  unifiedDiff: string;
  generatedAt: string;
  model?: string;
}

export interface PageAuditFinding {
  id: string;
  category: PageAuditFindingCategory;
  impact: 'high' | 'medium';
  sectionId: string;
  sectionHeading: string;
  startLine: number;
  endLine: number;
  sectionExcerpt: string;
  anchorQuote: string;
  screenshotFile?: string;
  /** What the screenshot was located by: the quoted text itself, or only the section heading. */
  screenshotMatch?: 'quote' | 'heading';
  title: string;
  whyAiMissed: string;
  citedEngines: PageAuditEngine[];
  codebaseFact: string;
  suggestedDirection: string;
  status: 'open' | 'applied' | 'dismissed';
  patchPreview?: SurgicalPatchPreview;
  appliedAt?: string;
}

export interface PageAuditShippedRecord {
  id: string;
  targetLabel: string;
  liveUrl: string;
  findingIds: string[];
  findingTitles: string[];
  shippedAt: string;
  note?: string;
}

export interface PageAuditRecord {
  id: string;
  projectId: string;
  targetAssetId: string;
  targetLabel: string;
  targetUrl?: string | null;
  localFilePath?: string | null;
  targetKind: 'repo_doc' | 'live_web';
  targetLanguage: 'en' | 'zh';
  uiLanguage: 'en' | 'zh';
  shardStats: {
    totalAnswers: number;
    chatgptAnswers: number;
    googleAnswers: number;
    shardCount: number;
    /** Answer shards that could not be read and were left out. */
    failedShards?: number;
  };
  signalSheet: PageAuditSignalSheet;
  /** Where the audited page text came from; absent on records written before this field existed. */
  contentSource?: 'live' | 'snapshot' | 'repo';
  /** Exact audited copy, relative to the project data directory (live pages only). */
  contentSnapshotFile?: string;
  /** Other same-site pages checked before calling something missing. */
  siteFactsPages?: string[];
  findings: PageAuditFinding[];
  progress: HumanProgressStep[];
  shippedRecords?: PageAuditShippedRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface PageAuditTargetOption {
  assetId: string;
  label: string;
  targetKind: 'repo_doc' | 'live_web';
  publicUrl?: string | null;
  localFilePath?: string | null;
}

interface PageAuditStorePayload {
  version: 1;
  latest: PageAuditRecord | null;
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

/** Most characters of answer text one mapper shard reads (about 6k tokens). */
export const SHARD_CHAR_BUDGET = 24_000;
/** Safety cap for a single runaway answer; normal answers are passed whole. */
export const ANSWER_CHAR_CAP = 16_000;
const SHARD_SOURCE_CAP = 12;

/**
 * Splits full captured AI answers strictly by engine into parallel Map shards. Answers are passed
 * whole (up to a safety cap); shards are balanced by item count and by characters so long answers
 * spread out instead of being cut.
 */
export function buildEngineAnswerShards(
  items: AnswerShardItem[],
  options: { maxPerShard?: number; charBudget?: number; uiLanguage: 'en' | 'zh'; projectName: string },
): AnswerShardInput[] {
  const maxPerShard = Math.max(1, options.maxPerShard ?? 4);
  const charBudget = Math.max(1_000, options.charBudget ?? SHARD_CHAR_BUDGET);
  const shards: AnswerShardInput[] = [];

  for (const engine of ['chatgpt', 'google'] as const) {
    const bucket = items
      .filter((item) => item.engine === engine && item.answerText.trim().length > 0)
      .map((entry) => ({
        ...entry,
        answerText: entry.answerText.slice(0, ANSWER_CHAR_CAP),
        sources: entry.sources.slice(0, SHARD_SOURCE_CAP),
      }));
    if (!bucket.length) continue;
    const totalChars = bucket.reduce((sum, entry) => sum + entry.answerText.length, 0);
    const shardCount = Math.min(
      bucket.length,
      Math.max(Math.ceil(bucket.length / maxPerShard), Math.ceil(totalChars / charBudget)),
    );
    const balancedPerShard = Math.ceil(bucket.length / shardCount);
    const balanced: AnswerShardItem[][] = [];
    let balancedFits = balancedPerShard <= maxPerShard;
    if (balancedFits) {
      for (let i = 0; i < bucket.length; i += balancedPerShard) {
        const chunk = bucket.slice(i, i + balancedPerShard);
        const chars = chunk.reduce((sum, entry) => sum + entry.answerText.length, 0);
        if (chunk.length > 1 && chars > charBudget) {
          balancedFits = false;
          break;
        }
        balanced.push(chunk);
      }
    }
    let filled: AnswerShardItem[][];
    if (balancedFits && balanced.length) {
      filled = balanced;
    } else {
      // Greedy sequential packing guarantees every shard respects both maxPerShard and charBudget.
      filled = [];
      let current: AnswerShardItem[] = [];
      let currentChars = 0;
      for (const entry of bucket) {
        if (
          current.length > 0 &&
          (current.length >= maxPerShard || currentChars + entry.answerText.length > charBudget)
        ) {
          filled.push(current);
          current = [];
          currentChars = 0;
        }
        current.push(entry);
        currentChars += entry.answerText.length;
      }
      if (current.length > 0) filled.push(current);
    }
    filled.forEach((group, i) => {
      shards.push({
        engine,
        shardIndex: i + 1,
        shardTotal: filled.length,
        uiLanguage: options.uiLanguage,
        projectName: options.projectName,
        items: group,
      });
    });
  }

  return shards;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where a brand name is first written in a text (case-insensitive, whole word), or -1. */
function firstNameOffset(text: string, name: string): number {
  const clean = name.trim();
  if (clean.length < 2) return -1;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?![\\p{L}\\p{N}])`, 'iu');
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

/**
 * Keeps only mapper quotes that code finds word for word in the answer they came from, and whose
 * competitor is actually named in that answer. Stores the answer's own slice, at most 2 per
 * competitor and `limit` overall.
 */
export function verifyCompetitorQuotes(
  shardPairs: Array<{ shard: AnswerShardInput; output: AnswerSignalShard }>,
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
      // The model's questionId is only a hint: search that answer first, then the rest of the shard.
      const byId = angle.questionId ? shard.items.filter((item) => item.questionId === angle.questionId) : [];
      const candidates = [...byId, ...shard.items.filter((item) => !byId.includes(item))];
      for (const item of candidates) {
        const hit = findSnippet(item.answerText, quote);
        if (!hit) continue;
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
function insertSeparator(matched: string, inserted: string, tail: string): string {
  const last = matched.split('\n').pop() ?? '';
  const first = inserted.split('\n')[0] ?? '';
  const atLineEnd = tail === '' || tail.startsWith('\n');
  const sameBlock = (TABLE_ROW.test(last) && TABLE_ROW.test(first)) || (LIST_ITEM.test(last) && LIST_ITEM.test(first));
  return atLineEnd && sameBlock ? '\n' : '\n\n';
}

/** Deterministically applies a surgical section patch without disturbing any other line. */
export function applySurgicalPatchToContent(
  fullContent: string,
  patch: Pick<SurgicalPatchOutput, 'insertionMode' | 'beforeExcerpt' | 'afterExcerpt'>,
): { patchedContent: string; matchedIndex: number } {
  const normalizedFull = fullContent.replace(/\r\n/g, '\n');
  const normalizedBefore = patch.beforeExcerpt.replace(/\r\n/g, '\n').trim();
  const normalizedAfter = patch.afterExcerpt.replace(/\r\n/g, '\n').trim();

  if (!normalizedBefore) {
    throw new Error('缺少可定位的原文锚点片段，无法安全应用局部修改。');
  }

  let idx = normalizedFull.indexOf(normalizedBefore);
  let matchLen = normalizedBefore.length;

  if (idx < 0) {
    // Tolerant line-trimmed fallback so minor trailing spaces do not block safe patching
    const needleLines = normalizedBefore.split('\n').map((l) => l.trim());
    const hayLines = normalizedFull.split('\n');
    for (let i = 0; i <= hayLines.length - needleLines.length; i += 1) {
      let ok = true;
      for (let j = 0; j < needleLines.length; j += 1) {
        if (hayLines[i + j].trim() !== needleLines[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const prefixText = hayLines.slice(0, i).join('\n');
        const matchedText = hayLines.slice(i, i + needleLines.length).join('\n');
        idx = i === 0 ? 0 : prefixText.length + 1;
        matchLen = matchedText.length;
        break;
      }
    }
  }

  if (idx < 0) {
    throw new Error('目标文件该区块内容已发生变化，未找到原定位片段；请重新生成预览后再应用。');
  }

  const head = normalizedFull.slice(0, idx);
  const matched = normalizedFull.slice(idx, idx + matchLen);
  const tail = normalizedFull.slice(idx + matchLen);

  const patchedContent =
    patch.insertionMode === 'insert_after'
      ? `${head}${matched}${insertSeparator(matched, normalizedAfter, tail)}${normalizedAfter}${tail}`
      : `${head}${normalizedAfter}${tail}`;

  return { patchedContent, matchedIndex: idx };
}

/**
 * Excerpt around the finding's anchor. A tolerant match (quotes, dashes, spacing) returns the
 * page's own wording; otherwise the model's anchor is kept rather than swapped for another line.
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
  return {
    excerpt: text.slice(0, 420) + (text.length > 420 ? '…' : ''),
    anchor: cleanAnchor,
  };
}

/** Per-section and whole-page character caps for the auditor prompt. */
export const AUDIT_SECTION_CHAR_CAP = 6_000;
export const AUDIT_TOTAL_CHAR_CAP = 30_000;

/** Section text the auditor sees: each section capped, and the page capped as a whole. */
export function capAuditSections(
  sections: Array<Pick<PageSection, 'id' | 'heading' | 'startLine' | 'endLine' | 'content'>>,
  perSection = AUDIT_SECTION_CHAR_CAP,
  total = AUDIT_TOTAL_CHAR_CAP,
): Array<{ id: string; heading: string; lines: string; content: string; truncated?: true }> {
  let remaining = total;
  return sections.map((s) => {
    const room = Math.max(0, Math.min(perSection, remaining));
    const content = s.content.slice(0, room);
    remaining -= content.length;
    return {
      id: s.id,
      heading: s.heading,
      lines: `${s.startLine}-${s.endLine}`,
      content,
      ...(content.length < s.content.length ? { truncated: true as const } : {}),
    };
  });
}

/** Reasons a set of auditor findings cannot be used, or null when every finding is anchored. */
export function checkAuditFindings(
  findings: PageSectionAuditOutput['findings'],
  sections: Array<Pick<PageSection, 'id' | 'content'>>,
): string | null {
  const byId = new Map(sections.map((s) => [s.id, s]));
  for (const f of findings) {
    const section = byId.get(f.sectionId);
    if (!section) {
      return `finding 的 sectionId "${f.sectionId}" 不在允许列表 [${[...byId.keys()].join(', ')}] 中。`;
    }
    if (!containsSnippet(section.content, f.anchorQuote)) {
      return `finding「${f.title}」的 anchorQuote 不在区块 ${f.sectionId} 原文中，请从该区块逐字复制一句。`;
    }
  }
  if (findings.filter((f) => f.category === 'weak_claim_check').length > 1) {
    return 'weak_claim_check 属于克制加分项，最多只允许输出 1 条。';
  }
  return null;
}

/** Drops findings that point at an unknown section or quote text the page does not contain. */
export function salvageAuditFindings(
  output: PageSectionAuditOutput,
  sections: Array<Pick<PageSection, 'id' | 'content'>>,
): PageSectionAuditOutput | null {
  const byId = new Map(sections.map((s) => [s.id, s]));
  let weakKept = false;
  const kept = output.findings.filter((f) => {
    const section = byId.get(f.sectionId);
    if (!section || !containsSnippet(section.content, f.anchorQuote)) return false;
    if (f.category === 'weak_claim_check') {
      if (weakKept) return false;
      weakKept = true;
    }
    return true;
  });
  return kept.length ? { findings: kept } : null;
}

/** Registered AgentHub Strategy 1: Parallel Map Worker reading one engine shard of full answers. */
export const answerSignalMapperAgent: AgentSpec<AnswerShardInput, AnswerSignalShard> = {
  id: 'answer-signal-mapper',
  title: '实测回答分片提纯官',
  titleEn: 'AI answer reader',
  // Full answers are long; the default model reads them reliably where the fast tier skimmed.
  role: 'default',
  maxTurns: 2,
  maxTokens: 4096,
  temperature: 0.1,
  outputSchema: answerSignalShardSchema,
  buildPrompt(input) {
    const system = readAgentText('improvement-planning', 'page-audit-mapper.md');
    return {
      system: `${system}\n\n输出语言（uiLanguage）：${input.uiLanguage === 'en' ? 'English' : '简体中文'}。`,
      user: JSON.stringify(
        {
          engine: input.engine,
          shard: `${input.shardIndex}/${input.shardTotal}`,
          targetProject: input.projectName,
          answers: input.items,
        },
        null,
        2,
      ),
    };
  },
};

export interface AnswerSignalReducerInput {
  projectName: string;
  uiLanguage: 'en' | 'zh';
  shards: AnswerSignalShard[];
}

/** Registered AgentHub Strategy 2: Reduce Synthesizer combining ChatGPT & Google shards. */
export const answerSignalReducerAgent: AgentSpec<AnswerSignalReducerInput, AnswerSignalSheet> = {
  id: 'answer-signal-reducer',
  title: '跨平台回答信号汇总官',
  titleEn: 'Cross-platform answer summary',
  role: 'fast',
  maxTurns: 2,
  temperature: 0.1,
  outputSchema: answerSignalSheetSchema,
  buildPrompt(input, ctx) {
    return {
      system: `${readAgentText('improvement-planning', 'page-audit-reducer.md')}\n\n输出语言（uiLanguage）：${input.uiLanguage === 'en' ? 'English' : '简体中文'}。`,
      user: JSON.stringify({ ...input, citationLandscape: buildCompactCitationSummary(ctx.projectId) }),
    };
  },
};

export interface PageSectionAuditorInput {
  targetLabel: string;
  targetKind: 'repo_doc' | 'live_web';
  targetLanguage: 'en' | 'zh';
  uiLanguage: 'en' | 'zh';
  signalSheet: AnswerSignalSheet;
  sections: Array<{
    id: string;
    heading: string;
    startLine: number;
    endLine: number;
    content: string;
  }>;
  /** Other same-site pages: a fact shown here must never be reported as missing. */
  siteFacts?: SiteFactsPage[];
  /** Competitor quotes code found word for word in the captured AI answers. */
  aiAnswerEvidence?: VerifiedCompetitorQuote[];
}

/** Registered AgentHub Strategy 3: Section-level Page Auditor with local codebase fact checking. */
export const pageSectionAuditorAgent: AgentSpec<PageSectionAuditorInput, PageSectionAuditOutput> = {
  id: 'page-section-auditor',
  title: '页面分块活页体检官',
  titleEn: 'Page section audit',
  role: 'default',
  maxTurns: 6,
  temperature: 0.15,
  outputSchema: pageSectionAuditOutputSchema,
  tools: (input) => {
    const allTools = createProjectInspectionTools({ targetLanguage: input.targetLanguage });
    return allTools.filter(
      (tool) =>
        tool.name === 'read_project_context' ||
        tool.name === 'read_workspace_file' ||
        tool.name === 'list_project_media',
    );
  },
  buildPrompt(input, ctx) {
    const seed = loadProjectSeed(ctx.projectId);
    const projectContext = readProjectContextForAgents(ctx.projectId).markdown;
    const system = readAgentText('improvement-planning', 'page-section-auditor.md');
    const hasLocalWorkspace = isSelfWorkspaceRepo(seed);
    const verificationDirective = hasLocalWorkspace
      ? '当前为本地代码仓库：最多用 1 轮调用 read_workspace_file 查看 package.json / LICENSE 等关键文件核实真实能力与协议。'
      : '当前为纯公开网站（无本地代码仓库）：严禁假设 GitHub 仓库或 package.json 存在，事实核实严格依据输入中的 projectContextSummary、项目描述与页面原文。';
    return {
      system: `${system}\n\n输出语言（uiLanguage）：${input.uiLanguage === 'en' ? 'English' : '简体中文'}。\n${verificationDirective}`,
      user: JSON.stringify(
        {
          project: {
            name: seed.project.name,
            description: seed.project.description,
            repositoryUrl: seed.project.repositoryUrl,
            siteUrl: seed.project.siteUrl,
            hasLocalWorkspace,
          },
          targetPage: {
            label: input.targetLabel,
            kind: input.targetKind,
            targetLanguage: input.targetLanguage,
          },
          projectContextSummary: projectContext.slice(0, 3_500),
          aiAnswerSignalSheet: input.signalSheet,
          ...(input.aiAnswerEvidence?.length ? { aiAnswerEvidence: input.aiAnswerEvidence } : {}),
          ...(input.siteFacts?.length ? { siteFacts: input.siteFacts } : {}),
          sections: capAuditSections(input.sections),
        },
        null,
        2,
      ),
    };
  },
  validate(output, input) {
    return checkAuditFindings(output.findings, input.sections);
  },
  salvage(output, input) {
    return salvageAuditFindings(output, input.sections);
  },
};

export interface SectionPatcherInput {
  targetLabel: string;
  targetLanguage: 'en' | 'zh';
  uiLanguage: 'en' | 'zh';
  finding: PageAuditFinding;
  section: PageSection;
}

/** Registered AgentHub Strategy 4: On-demand Single-Section Surgical Patcher. */
export const sectionSurgicalPatcherAgent: AgentSpec<SectionPatcherInput, SurgicalPatchOutput> = {
  id: 'section-surgical-patcher',
  title: '单区块手术刀改稿官',
  titleEn: 'Section edit draft',
  role: 'default',
  maxTurns: 3,
  temperature: 0.2,
  outputSchema: surgicalPatchOutputSchema,
  buildPrompt(input, ctx) {
    const projectContext = readProjectContextForAgents(ctx.projectId).markdown;
    const system = readAgentText('improvement-planning', 'section-surgical-patcher.md');
    return {
      system: `${system}\n\n成稿语言（afterExcerpt）：${input.targetLanguage === 'en' ? '地道自然 English' : '平实自然简体中文'}。\n人话摘要语言（plainSummary）：${input.uiLanguage === 'en' ? 'English' : '简体中文'}。`,
      user: JSON.stringify(
        {
          targetLabel: input.targetLabel,
          finding: {
            category: input.finding.category,
            title: input.finding.title,
            whyAiMissed: input.finding.whyAiMissed,
            codebaseFact: input.finding.codebaseFact,
            suggestedDirection: input.finding.suggestedDirection,
            anchorQuote: input.finding.anchorQuote,
          },
          section: {
            id: input.section.id,
            heading: input.section.heading,
            lines: `${input.section.startLine}-${input.section.endLine}`,
            content: input.section.content,
          },
          projectContextExcerpt: projectContext.slice(0, 2_500),
        },
        null,
        2,
      ),
    };
  },
  validate(output, input) {
    const hay = input.section.content.replace(/\r\n/g, '\n');
    const needle = output.beforeExcerpt.replace(/\r\n/g, '\n').trim();
    if (!needle) return 'beforeExcerpt 不能为空。';
    if (!hay.includes(needle)) {
      const needleLines = needle.split('\n').map((l) => l.trim());
      const hayLines = hay.split('\n').map((l) => l.trim());
      let found = false;
      for (let i = 0; i <= hayLines.length - needleLines.length; i += 1) {
        if (needleLines.every((nl, j) => hayLines[i + j] === nl)) {
          found = true;
          break;
        }
      }
      if (!found) {
        return 'beforeExcerpt 必须逐字取自输入 section.content，以便安全精确替换。';
      }
    }
    return null;
  },
};

// Register all 4 strategies on the shared AgentHub singleton immediately
defaultAgentHub
  .register(answerSignalMapperAgent)
  .register(answerSignalReducerAgent)
  .register(pageSectionAuditorAgent)
  .register(sectionSurgicalPatcherAgent);

function auditFilePath(): string {
  return path.join(projectDataDirectory(), 'page-audit.json');
}

export function readLatestPageAudit(projectId: string): PageAuditRecord | null {
  return withGeoProject(projectId, () => {
    const file = auditFilePath();
    if (!fs.existsSync(file)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PageAuditStorePayload>;
      return raw.latest ?? null;
    } catch {
      return null;
    }
  });
}

/** Picks up to `limit` code-verified competitor quotes relevant to a deliverable or card. */
export function selectRelevantVerifiedQuotes(
  projectId: string,
  options: { questionIds?: string[]; competitors?: string[]; limit?: number } = {},
): VerifiedCompetitorQuote[] {
  const quotes = readLatestPageAudit(projectId)?.signalSheet?.verifiedQuotes ?? [];
  if (!quotes.length) return [];
  const wantedQ = new Set(options.questionIds ?? []);
  const wantedComp = new Set((options.competitors ?? []).map((c) => c.toLowerCase()));
  const matched =
    wantedQ.size || wantedComp.size
      ? quotes.filter((q) => wantedQ.has(q.questionId) || wantedComp.has(q.competitor.toLowerCase()))
      : [];
  const rest = quotes.filter((q) => !matched.includes(q));
  return [...matched, ...rest].slice(0, options.limit ?? 6);
}

function saveLatestPageAudit(projectId: string, record: PageAuditRecord): PageAuditRecord {
  return withGeoProject(projectId, () => {
    const file = auditFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: 1, latest: record } satisfies PageAuditStorePayload, null, 2),
      'utf8',
    );
    fs.renameSync(tmp, file);
    return record;
  });
}

export const LIVE_SITE_HOME_ASSET_ID = '__site_home__';

function formatAssetLabel(asset: GeoAsset, localRepoPath?: string | null): string {
  if (localRepoPath) {
    return path.relative(process.cwd(), localRepoPath).split(path.sep).join('/');
  }
  if (asset.publicUrl) {
    return formatPublicUrlLabel(asset.publicUrl, asset.title);
  }
  return asset.title;
}

export function listAuditableTargets(projectId: string): PageAuditTargetOption[] {
  const seed = loadProjectSeed(projectId);
  const owned = seed.assets.filter((a) => resolveAssetOwnership(a, seed).ownership === 'owned');
  const options: PageAuditTargetOption[] = owned.map((asset) => {
    const localRepoPath = resolveLocalRepoFileForAsset(projectId, asset);
    const liveWeb = !localRepoPath && isLiveWebUrl(asset.publicUrl);
    return {
      assetId: asset.id,
      label: formatAssetLabel(asset, localRepoPath),
      targetKind: liveWeb ? 'live_web' : 'repo_doc',
      publicUrl: asset.publicUrl,
      localFilePath: localRepoPath ? path.relative(process.cwd(), localRepoPath).split(path.sep).join('/') : null,
    };
  });

  // Ensure pure public SaaS / website projects with `siteUrl` always have a first-class live_web homepage target
  const siteUrl = seed.project.siteUrl?.trim() || '';
  if (isLiveWebUrl(siteUrl)) {
    const siteStem = normalizeUrlStem(siteUrl);
    const alreadyListed = options.some((opt) => normalizeUrlStem(opt.publicUrl) === siteStem);
    if (!alreadyListed) {
      options.unshift({
        assetId: LIVE_SITE_HOME_ASSET_ID,
        label: formatPublicUrlLabel(siteUrl, seed.project.name),
        targetKind: 'live_web',
        publicUrl: siteUrl,
        localFilePath: null,
      });
    }
  }
  return options;
}

async function selectTargetOwnedAssetAsync(
  projectId: string,
  preferredAssetId?: string,
  signal?: AbortSignal,
): Promise<{
  asset: GeoAsset;
  markdown: string;
  localRepoPath: string | null;
  targetKind: 'repo_doc' | 'live_web';
  targetLabel: string;
  contentSource: 'live' | 'snapshot' | 'repo';
}> {
  const seed = loadProjectSeed(projectId);
  const owned = seed.assets.filter((a) => resolveAssetOwnership(a, seed).ownership === 'owned');
  const siteUrl = seed.project.siteUrl?.trim() || '';

  const buildVirtualSiteTarget = async () => {
    if (!isLiveWebUrl(siteUrl)) {
      throw new Error('当前项目还没有登记可体检的自有页面、官网地址或 README 文档。');
    }
    const markdown = await fetchLiveWebPageMarkdown(projectId, siteUrl, { signal });
    if (!markdown.trim()) {
      throw new Error(`未能抓取公开官网「${siteUrl}」的页面正文，请检查网址是否可公开访问。`);
    }
    const virtualAsset: GeoAsset = {
      id: LIVE_SITE_HOME_ASSET_ID,
      title: formatPublicUrlLabel(siteUrl, seed.project.name),
      type: 'homepage',
      language: resolveProjectTargetLanguage(seed.project),
      status: 'published',
      publishedAt: '',
      publicUrl: siteUrl,
      summary: seed.project.description || '',
      sourcePath: '',
      evidencePaths: [],
      markdown,
    };
    return {
      asset: virtualAsset,
      markdown,
      localRepoPath: null,
      targetKind: 'live_web' as const,
      targetLabel: formatPublicUrlLabel(siteUrl, seed.project.name),
      contentSource: 'live' as const,
    };
  };

  if (preferredAssetId === LIVE_SITE_HOME_ASSET_ID) {
    return buildVirtualSiteTarget();
  }

  let chosen = preferredAssetId ? owned.find((a) => a.id === preferredAssetId) : undefined;
  if (!chosen) {
    // Prefer README.md for local/GitHub repos, or homepage / live website for SaaS projects
    chosen =
      owned.find((a) => /readme\.md$/i.test(a.publicUrl || '') || /\breadme\b/i.test(a.title)) ??
      owned.find((a) => a.type === 'homepage' || a.type === 'landing_page') ??
      owned[0];
  }

  if (!chosen) {
    return buildVirtualSiteTarget();
  }

  const resolved = resolveOwnedAssetContent(projectId, chosen.id);
  const localRepoPath = resolved.localRepoPath ?? null;
  const targetKind: 'repo_doc' | 'live_web' =
    !localRepoPath && isLiveWebUrl(chosen.publicUrl) ? 'live_web' : 'repo_doc';

  let markdown = resolved.markdown?.trim() ?? '';
  let contentSource: 'live' | 'snapshot' | 'repo' = localRepoPath ? 'repo' : 'snapshot';
  if (targetKind === 'live_web' && chosen.publicUrl) {
    // Audit what is online now when it reads as a real page; otherwise keep the stored copy.
    const liveMd = await fetchLiveWebPageMarkdown(projectId, chosen.publicUrl, { signal }).catch(() => '');
    const picked = chooseAuditContent(liveMd, markdown);
    markdown = picked.markdown;
    contentSource = picked.source;
  }

  if (!markdown) {
    throw new Error(`未能读取「${chosen.title}」的页面正文，无法开展分块体检。`);
  }

  return {
    asset: chosen,
    markdown,
    localRepoPath,
    targetKind,
    targetLabel: formatAssetLabel(chosen, localRepoPath),
    contentSource,
  };
}

function loadFullMeasuredAnswers(projectId: string, targetLanguage: 'en' | 'zh'): AnswerShardItem[] {
  return withProjectDb(projectId, (db, id) => {
    ensureProjectRelationalData(id, db);
    const questions = db
      .prepare(
        `SELECT id, query_en, query_zh FROM opengeo_questions WHERE project_id = ? AND status = 'active' ORDER BY sort_order ASC`,
      )
      .all(id) as Array<{ id: string; query_en: string; query_zh: string }>;

    const items: AnswerShardItem[] = [];
    for (const q of questions) {
      for (const engine of ['chatgpt', 'google'] as const) {
        type Row = {
          query_text: string;
          answer_path: string | null;
          evidence_path: string;
          sources_json: string;
          mention: string | null;
          citation: string | null;
        };
        const langRow = db
          .prepare(
            `SELECT o.query_text, o.answer_path, o.evidence_path, o.sources_json, a.mention, a.citation
             FROM opengeo_observations o
             LEFT JOIN opengeo_answer_audits a
               ON a.project_id = o.project_id AND a.observation_id = o.id AND a.is_current = 1
             WHERE o.project_id = ? AND o.question_id = ? AND o.engine = ? AND o.language = ?
             ORDER BY o.seq DESC LIMIT 1`,
          )
          .get(id, q.id, engine, targetLanguage) as Row | undefined;

        const row =
          langRow ??
          (db
            .prepare(
              `SELECT o.query_text, o.answer_path, o.evidence_path, o.sources_json, a.mention, a.citation
               FROM opengeo_observations o
               LEFT JOIN opengeo_answer_audits a
                 ON a.project_id = o.project_id AND a.observation_id = o.id AND a.is_current = 1
               WHERE o.project_id = ? AND o.question_id = ? AND o.engine = ?
               ORDER BY o.seq DESC LIMIT 1`,
            )
            .get(id, q.id, engine) as Row | undefined);

        if (!row) continue;
        const relPath = row.answer_path ?? row.evidence_path;
        if (!relPath) continue;
        const fullPath = withGeoProject(id, () => evidenceLocation(relPath).target);
        if (!fs.existsSync(fullPath)) continue;
        const answerText = readAnswerTextFromFile(fullPath).trim();
        if (!answerText) continue;

        const sources = parseSourcesJson(row.sources_json).map((s) => ({
          title: s.title || s.url,
          url: s.url,
        }));

        items.push({
          questionId: q.id,
          engine,
          query: row.query_text || (targetLanguage === 'zh' ? q.query_zh || q.query_en : q.query_en || q.query_zh),
          mention: row.mention ?? 'unknown',
          citation: row.citation ?? 'unknown',
          answerText,
          sources,
        });
      }
    }
    return items;
  });
}

/** Captures/refreshes highlighted live-page section screenshots for the latest saved audit (0 LLM cost). */
export async function refreshPageAuditScreenshots(projectId: string): Promise<PageAuditRecord | null> {
  const existing = readLatestPageAudit(projectId);
  if (!existing || !existing.targetUrl || !isPublicRenderableUrl(existing.targetUrl)) {
    return existing;
  }
  const findingsCopy = existing.findings.map((f) => ({ ...f }));
  await captureLiveWebSectionScreenshots(projectId, existing.id, existing.targetUrl, findingsCopy);
  const updated: PageAuditRecord = {
    ...existing,
    findings: findingsCopy,
    updatedAt: new Date().toISOString(),
  };
  return saveLatestPageAudit(projectId, updated);
}

export interface RunPageAuditOptions {
  assetId?: string;
  uiLanguage?: 'en' | 'zh';
  preferredProvider?: 'gemini' | 'deepseek';
  transport?: LLMTransport;
  concurrency?: number;
  captureLiveScreenshots?: boolean;
  onProgress?: (step: HumanProgressStep) => void;
  signal?: AbortSignal;
}

/**
 * End-to-end unified Map-Reduce Page Content Audit built directly on AgentHub:
 *   Pass 1 (Map-Reduce): Parallel shards read full ChatGPT & Google AI answers -> AnswerSignalSheet
 *   Pass 2 (Section Audit): Section-chunked target doc/page + local codebase verification -> 3-5 Findings
 *   Optional: Live web DOM highlight screenshots for website targets
 */
export async function runPageContentAudit(
  projectId: string,
  options: RunPageAuditOptions = {},
): Promise<PageAuditRecord> {
  const seed = loadProjectSeed(projectId);
  const targetLanguage = resolveProjectTargetLanguage(seed.project);
  const uiLanguage = options.uiLanguage ?? resolveProjectUiLanguage(seed.project);
  const isEn = uiLanguage === 'en';
  const progress: HumanProgressStep[] = [];
  const emit = (step: HumanProgressStep) => {
    progress.push(step);
    options.onProgress?.(step);
  };

  const target = await selectTargetOwnedAssetAsync(projectId, options.assetId, options.signal);
  const sections = parsePageSections(target.markdown);
  if (!sections.length) {
    throw new Error(isEn
      ? `"${target.targetLabel}" has no text to check yet. Add the page content first, then run the check again.`
      : `「${target.targetLabel}」正文为空，请先补充基础文档后再体检。`);
  }

  const allAnswers = loadFullMeasuredAnswers(projectId, targetLanguage);
  if (!allAnswers.length) {
    throw new Error(isEn
      ? 'There are no saved ChatGPT or Google AI answers for this project yet. Run one browser check first.'
      : '当前项目还没有可用的 ChatGPT 或 Google AI 实测回答原文，请先运行一次浏览器实测。');
  }

  // Other pages of the same site, read while the answers are being mapped.
  const siteFactsPromise: Promise<SiteFactsPage[]> =
    target.targetKind === 'live_web' && target.asset.publicUrl
      ? buildSiteFacts(projectId, { targetUrl: target.asset.publicUrl, signal: options.signal })
      : Promise.resolve([]);

  const shards = buildEngineAnswerShards(allAnswers, {
    maxPerShard: 4,
    uiLanguage,
    projectName: seed.project.name,
  });

  emit({
    at: new Date().toISOString(),
    agentId: 'page-audit',
    kind: 'start',
    message: isEn
      ? `Splitting ${allAnswers.length} full AI answers into ${shards.length} parallel shards (ChatGPT / Google)…`
      : `正在把 ${allAnswers.length} 条完整 AI 回答拆成 ${shards.length} 个分片（按 ChatGPT / Google 并发阅读）…`,
  });

  // Pass 1: Unified AgentHub Map-Reduce over full AI answers
  const mrResult = await defaultAgentHub.mapReduce({
    mapSpec: answerSignalMapperAgent,
    mapInputs: shards,
    reduceSpec: answerSignalReducerAgent,
    // Quotes are checked in code below; the reducer keeps reading the same signals as before.
    buildReduceInput: (mapped) => ({
      projectName: seed.project.name,
      uiLanguage,
      shards: mapped.map((shard) => ({
        ...shard,
        competitorAngles: shard.competitorAngles.map(({ competitor, praisedFor }) => ({ competitor, praisedFor })),
      })),
    }),
    concurrency: options.concurrency ?? 4,
    shardLabel: (shard) =>
      `${shard.engine === 'chatgpt' ? 'ChatGPT' : 'Google'} ${shard.shardIndex}/${shard.shardTotal}`,
    // One unreadable shard should not sink the audit; the record says how many were left out.
    allowPartial: { minSuccess: 1 },
    projectId,
    transport: options.transport,
    preferredProvider: options.preferredProvider,
    signal: options.signal,
    uiLanguage,
    onProgress: emit,
  });

  const verifiedQuotes = verifyCompetitorQuotes(
    mrResult.mapped.map((res, i) => ({ shard: shards[mrResult.mapIndices[i]], output: res.output })),
    12,
  );
  const siteFacts = await siteFactsPromise.catch(() => [] as SiteFactsPage[]);

  // Pass 2: Section-level Page Auditor with local codebase tools
  const auditRes = await defaultAgentHub.run(
    pageSectionAuditorAgent,
    {
      targetLabel: target.targetLabel,
      targetKind: target.targetKind,
      targetLanguage,
      uiLanguage,
      signalSheet: mrResult.output,
      sections,
      siteFacts,
      aiAnswerEvidence: verifiedQuotes,
    },
    {
      projectId,
      transport: options.transport,
      preferredProvider: options.preferredProvider,
      signal: options.signal,
      uiLanguage,
      onProgress: emit,
    },
  );

  const sectionMap = new Map(sections.map((s) => [s.id, s]));
  const auditId = `pa-${randomUUID().slice(0, 8)}`;

  // The auditor's checks guarantee known sections; anything else is dropped, never moved to S0.
  const anchored = auditRes.output.findings.flatMap((raw) => {
    const section = sectionMap.get(raw.sectionId);
    return section ? [{ raw, section }] : [];
  });
  const findings: PageAuditFinding[] = anchored.map(({ raw, section }, idx) => {
    const { excerpt, anchor } = buildSectionExcerpt(section, raw.anchorQuote);
    return {
      id: `f-${idx + 1}`,
      category: raw.category,
      impact: raw.impact,
      sectionId: section.id,
      sectionHeading: section.heading,
      startLine: section.startLine,
      endLine: section.endLine,
      sectionExcerpt: excerpt,
      anchorQuote: anchor,
      title: raw.title,
      whyAiMissed: raw.whyAiMissed,
      citedEngines: raw.citedEngines,
      codebaseFact: raw.codebaseFact,
      suggestedDirection: raw.suggestedDirection,
      status: 'open',
    };
  });

  if (
    options.captureLiveScreenshots !== false &&
    target.asset.publicUrl &&
    isPublicRenderableUrl(target.asset.publicUrl)
  ) {
    await captureLiveWebSectionScreenshots(
      projectId,
      auditId,
      target.asset.publicUrl,
      findings,
      emit,
    );
  }

  // A live page changes; keep the exact copy that was audited so previews line up with it.
  const contentSnapshotFile =
    target.contentSource === 'live' ? writeAuditContentSnapshot(projectId, auditId, target.markdown) : null;

  const nowIso = new Date().toISOString();
  const previousShipped = readLatestPageAudit(projectId)?.shippedRecords ?? [];
  const record: PageAuditRecord = {
    id: auditId,
    projectId,
    targetAssetId: target.asset.id,
    targetLabel: target.targetLabel,
    targetUrl: target.asset.publicUrl ?? null,
    localFilePath: target.localRepoPath
      ? path.relative(process.cwd(), target.localRepoPath).split(path.sep).join('/')
      : null,
    targetKind: target.targetKind,
    targetLanguage,
    uiLanguage,
    shardStats: {
      totalAnswers: allAnswers.length,
      chatgptAnswers: allAnswers.filter((a) => a.engine === 'chatgpt').length,
      googleAnswers: allAnswers.filter((a) => a.engine === 'google').length,
      shardCount: shards.length,
      ...(mrResult.mapFailures.length ? { failedShards: mrResult.mapFailures.length } : {}),
    },
    signalSheet: verifiedQuotes.length ? { ...mrResult.output, verifiedQuotes } : mrResult.output,
    contentSource: target.contentSource,
    ...(contentSnapshotFile ? { contentSnapshotFile } : {}),
    ...(siteFacts.length ? { siteFactsPages: siteFacts.map((page) => page.url) } : {}),
    findings,
    progress,
    ...(previousShipped.length > 0 ? { shippedRecords: previousShipped } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return saveLatestPageAudit(projectId, record);
}

async function resolveAuditTargetMarkdownAsync(
  projectId: string,
  audit: PageAuditRecord,
  signal?: AbortSignal,
): Promise<{ markdown: string; localRepoPath: string | null; sourcePath: string | null }> {
  // Live pages: use the exact copy the audit read, so section ids and quotes still line up.
  const saved = readAuditContentSnapshot(projectId, audit.contentSnapshotFile);
  if (saved) return { markdown: saved, localRepoPath: null, sourcePath: null };
  if (audit.targetAssetId === LIVE_SITE_HOME_ASSET_ID && audit.targetUrl) {
    const md = await fetchLiveWebPageMarkdown(projectId, audit.targetUrl, { signal });
    if (!md) throw new Error('无法读取公开网站页面快照，请重新体检后再试。');
    return { markdown: md, localRepoPath: null, sourcePath: null };
  }
  const resolved = resolveOwnedAssetContent(projectId, audit.targetAssetId);
  if (resolved.found && resolved.markdown?.trim()) {
    return {
      markdown: resolved.markdown,
      localRepoPath: resolved.localRepoPath ?? null,
      sourcePath: resolved.asset?.sourcePath ?? null,
    };
  }
  if (audit.targetKind === 'live_web' && audit.targetUrl) {
    const md = await fetchLiveWebPageMarkdown(projectId, audit.targetUrl, { signal });
    if (md) return { markdown: md, localRepoPath: null, sourcePath: null };
  }
  throw new Error('无法读取目标页面当前内容，请刷新后重试。');
}

/**
 * The section a stored finding belongs to in the current page text: same heading first, then the
 * same id when it still holds the quote, then any section holding the quote. Null when the page
 * changed too much; callers must not guess another section.
 */
export function resolveFindingSection(
  sections: PageSection[],
  finding: Pick<PageAuditFinding, 'sectionId' | 'sectionHeading' | 'anchorQuote'>,
): PageSection | null {
  const holdsQuote = (section: PageSection) =>
    Boolean(finding.anchorQuote?.trim()) && containsSnippet(section.content, finding.anchorQuote);
  const byHeading = sections.filter((s) => s.heading === finding.sectionHeading);
  if (byHeading.length === 1) return byHeading[0];
  if (byHeading.length > 1) {
    return byHeading.find(holdsQuote) ?? byHeading.find((s) => s.id === finding.sectionId) ?? byHeading[0];
  }
  const byId = sections.find((s) => s.id === finding.sectionId);
  if (byId && holdsQuote(byId)) return byId;
  return sections.find(holdsQuote) ?? null;
}

/**
 * Pass 3 (On-demand): Generates a surgical preview for ONE finding only (no whole-file rewrite).
 */
export async function previewPageFindingPatch(
  projectId: string,
  findingId: string,
  options: {
    preferredProvider?: 'gemini' | 'deepseek';
    transport?: LLMTransport;
    signal?: AbortSignal;
  } = {},
): Promise<PageAuditRecord> {
  const existing = readLatestPageAudit(projectId);
  if (!existing) {
    throw new Error('请先运行页面分块体检，再生成单处修改预览。');
  }
  const finding = existing.findings.find((f) => f.id === findingId);
  if (!finding) {
    throw new Error('未找到对应的体检诊断条目。');
  }
  const isEn = existing.uiLanguage === 'en';

  const targetContent = await resolveAuditTargetMarkdownAsync(projectId, existing, options.signal);
  const sections = parsePageSections(targetContent.markdown);
  const section = resolveFindingSection(sections, finding);
  if (!section) {
    throw new Error(isEn
      ? 'This part of the page has changed since the check, so it can no longer be found. Run the page check again.'
      : '页面这一块在体检后已变化，已找不到对应位置，请重新运行页面体检。');
  }

  const patchRes = await defaultAgentHub.run(
    sectionSurgicalPatcherAgent,
    {
      targetLabel: existing.targetLabel,
      targetLanguage: existing.targetLanguage,
      uiLanguage: existing.uiLanguage,
      finding,
      section,
    },
    {
      projectId,
      transport: options.transport,
      preferredProvider: options.preferredProvider,
      signal: options.signal,
      uiLanguage: existing.uiLanguage,
    },
  );

  const previewAfterBlock =
    patchRes.output.insertionMode === 'insert_after'
      ? `${patchRes.output.beforeExcerpt.trim()}\n\n${patchRes.output.afterExcerpt.trim()}`
      : patchRes.output.afterExcerpt.trim();

  const unifiedDiff = computeCompactUnifiedDiff(
    patchRes.output.beforeExcerpt.trim(),
    previewAfterBlock,
    section.startLine,
  );

  const nowIso = new Date().toISOString();
  const updated: PageAuditRecord = {
    ...existing,
    updatedAt: nowIso,
    findings: existing.findings.map((f) =>
      f.id === findingId
        ? {
            ...f,
            status: 'open',
            patchPreview: {
              ...patchRes.output,
              unifiedDiff,
              generatedAt: nowIso,
              model: patchRes.model,
            },
          }
        : f,
    ),
  };

  return saveLatestPageAudit(projectId, updated);
}

/**
 * Pass 3 (Parallel Batch): Generates surgical previews for multiple findings concurrently via AgentHub.runBatch.
 */
export async function previewPageFindingBatch(
  projectId: string,
  findingIds?: string[],
  options: {
    forceRegenerate?: boolean;
    preferredProvider?: 'gemini' | 'deepseek';
    transport?: LLMTransport;
    concurrency?: number;
    signal?: AbortSignal;
  } = {},
): Promise<PageAuditRecord> {
  const existing = readLatestPageAudit(projectId);
  if (!existing) {
    throw new Error('请先运行页面分块体检，再批量生成修改预览。');
  }

  const wantedIds = findingIds?.length
    ? new Set(findingIds)
    : new Set(existing.findings.filter((f) => f.status === 'open').map((f) => f.id));

  const targets = existing.findings.filter(
    (f) => wantedIds.has(f.id) && (options.forceRegenerate || !f.patchPreview),
  );
  if (!targets.length) {
    return existing;
  }

  const targetContent = await resolveAuditTargetMarkdownAsync(projectId, existing, options.signal);
  const sections = parsePageSections(targetContent.markdown);
  if (!sections.length) {
    throw new Error('未定位到目标页面的可改写区块。');
  }

  // Findings whose section can no longer be found are skipped instead of being drafted against another block.
  const resolvable = targets.flatMap((finding) => {
    const section = resolveFindingSection(sections, finding);
    return section ? [{ finding, section }] : [];
  });
  if (!resolvable.length) {
    const isEn = existing.uiLanguage === 'en';
    throw new Error(isEn
      ? 'The page has changed since the check, so these parts can no longer be found. Run the page check again.'
      : '页面在体检后已变化，这些位置都已找不到，请重新运行页面体检。');
  }
  const inputs: SectionPatcherInput[] = resolvable.map(({ finding, section }) => ({
    targetLabel: existing.targetLabel,
    targetLanguage: existing.targetLanguage,
    uiLanguage: existing.uiLanguage,
    finding,
    section,
  }));

  const batchResults = await defaultAgentHub.runBatch(sectionSurgicalPatcherAgent, inputs, {
    projectId,
    concurrency: options.concurrency ?? 3,
    transport: options.transport,
    preferredProvider: options.preferredProvider,
    signal: options.signal,
    uiLanguage: existing.uiLanguage,
  });

  const nowIso = new Date().toISOString();
  const previewById = new Map<string, PageAuditFinding['patchPreview']>();
  for (let i = 0; i < inputs.length; i += 1) {
    const finding = inputs[i].finding;
    const section = inputs[i].section;
    const res = batchResults.results[i];
    const previewAfterBlock =
      res.output.insertionMode === 'insert_after'
        ? `${res.output.beforeExcerpt.trim()}\n\n${res.output.afterExcerpt.trim()}`
        : res.output.afterExcerpt.trim();
    const unifiedDiff = computeCompactUnifiedDiff(
      res.output.beforeExcerpt.trim(),
      previewAfterBlock,
      section.startLine,
    );
    previewById.set(finding.id, {
      ...res.output,
      unifiedDiff,
      generatedAt: nowIso,
      model: res.model,
    });
  }

  const updated: PageAuditRecord = {
    ...existing,
    updatedAt: nowIso,
    findings: existing.findings.map((f) =>
      previewById.has(f.id)
        ? { ...f, patchPreview: previewById.get(f.id) }
        : f,
    ),
  };

  return saveLatestPageAudit(projectId, updated);
}

/**
 * Safely applies ONE previewed surgical patch directly to a real writable local repository file.
 * Never modifies stored evidence snapshots under data/.
 */
export function applyPageFindingPatch(
  projectId: string,
  findingId: string,
): { audit: PageAuditRecord; writtenPath: string | null } {
  const res = applyPageFindingBatch(projectId, [findingId]);
  if (!res.appliedIds.includes(findingId)) {
    throw new OptimizationStateError(res.errors[0] || '应用该处改动失败，请先生成修改预览。', 400);
  }
  return { audit: res.audit, writtenPath: res.writtenPath };
}

/**
 * Safely applies a batch of previewed surgical patches sequentially ONLY when a real writable
 * local repository file exists on disk. Never mutates stored evidence snapshots under data/.
 * For pure live websites or remote repositories without a local checkout, users copy the brief
 * and call markPageAuditFindingsLive() once live with a verified URL.
 */
export function applyPageFindingBatch(
  projectId: string,
  findingIds: string[],
): { audit: PageAuditRecord; appliedIds: string[]; errors: string[]; writtenPath: string | null } {
  const existing = readLatestPageAudit(projectId);
  if (!existing) {
    throw new OptimizationStateError('未找到页面体检记录。', 404);
  }
  const wanted = findingIds.filter(Boolean);
  if (!wanted.length) {
    throw new OptimizationStateError('请至少勾选 1 处改动后再应用。', 400);
  }

  const resolved =
    existing.targetAssetId === LIVE_SITE_HOME_ASSET_ID
      ? { found: false, localRepoPath: null, asset: undefined, markdown: undefined }
      : resolveOwnedAssetContent(projectId, existing.targetAssetId);

  const writableLocal =
    resolved.localRepoPath && fs.existsSync(resolved.localRepoPath) ? resolved.localRepoPath : null;

  if (!writableLocal) {
    throw new OptimizationStateError(
      '当前目标页面没有可写的本地仓库文件，不会改写 data/ 中的原始观测快照；请复制改稿清单并更新线上页面后，点击「我已上线」并填入线上链接入账。',
      400,
    );
  }

  let currentContent = resolved.markdown ?? fs.readFileSync(writableLocal, 'utf8');
  let mutated = false;
  const appliedIds: string[] = [];
  const errors: string[] = [];

  for (const id of wanted) {
    const finding = existing.findings.find((f) => f.id === id);
    if (!finding) {
      errors.push(`未找到诊断条目 ${id}`);
      continue;
    }
    if (!finding.patchPreview) {
      errors.push(`「${finding.title}」尚未生成改稿预览`);
      continue;
    }
    try {
      const { patchedContent } = applySurgicalPatchToContent(currentContent, finding.patchPreview);
      currentContent = patchedContent;
      mutated = true;
      appliedIds.push(id);
    } catch (err) {
      errors.push(`「${finding.title}」：${err instanceof Error ? err.message : '锚点定位失败'}`);
    }
  }

  let writtenPath: string | null = null;
  if (mutated && appliedIds.length > 0) {
    fs.writeFileSync(writableLocal, `${currentContent.trimEnd()}\n`, 'utf8');
    writtenPath = path.relative(process.cwd(), writableLocal).split(path.sep).join('/');
  }

  const appliedSet = new Set(appliedIds);
  const nowIso = new Date().toISOString();
  const updated: PageAuditRecord = {
    ...existing,
    updatedAt: nowIso,
    findings: existing.findings.map((f) =>
      appliedSet.has(f.id) ? { ...f, status: 'applied', appliedAt: nowIso } : f,
    ),
  };

  return {
    audit: appliedIds.length > 0 ? saveLatestPageAudit(projectId, updated) : existing,
    appliedIds,
    errors,
    writtenPath,
  };
}

/**
 * Records Track 1 page updates as explicitly shipped live with a verified public URL and timestamp,
 * closing the loop into Shipped Log and the retest clock without ever mutating stored snapshots.
 */
export function markPageAuditFindingsLive(
  projectId: string,
  findingIds: string[],
  options: { liveUrl: string; note?: string },
): { audit: PageAuditRecord; shippedRecord: PageAuditShippedRecord } {
  const existing = readLatestPageAudit(projectId);
  if (!existing) {
    throw new OptimizationStateError('未找到页面体检记录。', 404);
  }
  const cleanUrl = options.liveUrl.trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(cleanUrl);
  } catch {
    throw new OptimizationStateError('请填入有效的线上公开链接（以 http:// 或 https:// 开头）。', 400);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new OptimizationStateError('线上公开链接必须以 http:// 或 https:// 开头。', 400);
  }

  const wanted = findingIds.filter(Boolean);
  const matchedFindings =
    wanted.length > 0
      ? existing.findings.filter((f) => wanted.includes(f.id))
      : existing.findings.filter((f) => f.status !== 'dismissed');
  if (matchedFindings.length === 0) {
    throw new OptimizationStateError('请至少选择 1 处已上线的修改条目。', 400);
  }

  const matchedIds = new Set(matchedFindings.map((f) => f.id));
  const nowIso = new Date().toISOString();
  const shippedRecord: PageAuditShippedRecord = {
    id: `pa-ship-${randomUUID().slice(0, 8)}`,
    targetLabel: existing.targetLabel,
    liveUrl: parsedUrl.href,
    findingIds: matchedFindings.map((f) => f.id),
    findingTitles: matchedFindings.map((f) => f.title),
    shippedAt: nowIso,
    ...(options.note?.trim() ? { note: options.note.trim() } : {}),
  };

  const updated: PageAuditRecord = {
    ...existing,
    updatedAt: nowIso,
    findings: existing.findings.map((f) =>
      matchedIds.has(f.id)
        ? { ...f, status: 'applied', appliedAt: f.appliedAt || nowIso }
        : f,
    ),
    shippedRecords: [shippedRecord, ...(existing.shippedRecords ?? [])],
  };

  return {
    audit: saveLatestPageAudit(projectId, updated),
    shippedRecord,
  };
}

/**
 * One click from approved edits to live for a document in the project's GitHub repository:
 * re-applies the chosen verbatim patches onto a fresh clone of the file on GitHub, pushes them to
 * the default branch and logs them live with the GitHub link. Newer remote changes are kept, edits
 * already on GitHub are not added twice, and the user's own working copy is never touched.
 */
export function publishPageFindingsToGitHub(
  projectId: string,
  findingIds: string[],
  options: Pick<PublishGitHubOptions, 'remoteUrlOverride' | 'branchOverride'> = {},
): { audit: PageAuditRecord; shippedRecord: PageAuditShippedRecord; commitHash: string; branch: string; changed: boolean } {
  const existing = readLatestPageAudit(projectId);
  if (!existing) {
    throw new OptimizationStateError('No page audit found.', 404, 'page_audit_missing');
  }
  const slug = parseGitHubRepoSlug(loadProjectSeed(projectId).project.repositoryUrl);
  const repoPath = existing.targetUrl ? resolveRepoRelativeDocPath(existing.targetUrl, slug) : null;
  if (!repoPath) {
    throw new OptimizationStateError(`${existing.targetUrl || existing.targetLabel} is not a document in the project's GitHub repository.`, 400, 'github_publish_not_repo_doc');
  }
  const wanted = new Set(findingIds.filter(Boolean));
  const findings = existing.findings.filter((f) => wanted.has(f.id) && f.status !== 'dismissed' && f.patchPreview);
  if (!findings.length) {
    throw new OptimizationStateError('No drafted edit was selected.', 400, 'github_publish_nothing_selected');
  }

  const remoteChanged = (title: string) => new OptimizationStateError(
    `${repoPath} on GitHub no longer contains the text "${title}" edits.`, 409, 'github_publish_remote_changed');
  const pushed = pushEditsToProjectRepo(projectId, `docs: improve ${repoPath} via OpenGEO`, (cloneDir) => {
    const filePath = path.join(cloneDir, repoPath);
    if (!fs.existsSync(filePath)) throw remoteChanged(findings[0].title);
    let content = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
    let edited = false;
    for (const finding of findings) {
      const patch = finding.patchPreview!;
      // Already on GitHub (published earlier or by hand): adding it again would duplicate it.
      if (content.includes(patch.afterExcerpt.replace(/\r\n/g, '\n').trim())) continue;
      try {
        content = applySurgicalPatchToContent(content, patch).patchedContent;
        edited = true;
      } catch {
        throw remoteChanged(finding.title);
      }
    }
    if (edited) fs.writeFileSync(filePath, `${content.trimEnd()}\n`, 'utf8');
    return [repoPath];
  }, options);

  const liveUrl = pushed.slug
    ? `https://github.com/${pushed.slug.owner}/${pushed.slug.repo}/blob/${pushed.defaultBranch}/${repoPath}`
    : existing.targetUrl!;
  const en = existing.uiLanguage === 'en';
  const note = pushed.changed
    ? (en ? `Pushed to ${pushed.defaultBranch} (${pushed.commitHash})` : `已推送到 ${pushed.defaultBranch}（${pushed.commitHash}）`)
    : (en ? `${pushed.defaultBranch} already had these edits (${pushed.commitHash})` : `${pushed.defaultBranch} 已包含这些修改（${pushed.commitHash}）`);
  const { audit, shippedRecord } = markPageAuditFindingsLive(projectId, findings.map((f) => f.id), { liveUrl, note });
  return { audit, shippedRecord, commitHash: pushed.commitHash, branch: pushed.defaultBranch, changed: pushed.changed };
}

/**
 * Pure helper for pure SaaS / live websites without a local repository:
 * builds a crisp, copy-paste-ready Markdown change brief for CMS / Webflow / frontend teams.
 */
export function buildLiveWebChangeBrief(
  audit: PageAuditRecord,
  findingIds?: string[],
): string {
  const wanted = findingIds?.length ? new Set(findingIds) : null;
  const selected = audit.findings.filter((f) => (wanted ? wanted.has(f.id) : f.status !== 'dismissed'));
  const header = [
    `# ${audit.targetLabel} — Page Update Brief`,
    ...(audit.targetUrl ? [`URL: ${audit.targetUrl}`] : []),
    `Generated from ${audit.shardStats.totalAnswers} live AI answers (${audit.shardStats.chatgptAnswers} ChatGPT / ${audit.shardStats.googleAnswers} Google AI).`,
    '',
  ];
  const sections = selected.map((f, idx) => {
    const modeLabel =
      f.patchPreview?.insertionMode === 'insert_after'
        ? 'Insert right after the matched block'
        : 'Replace the matched block';
    return [
      `## ${idx + 1}. ${f.title} (${f.sectionHeading})`,
      `- **Why**: ${f.whyAiMissed}`,
      `- **Verified basis**: ${f.codebaseFact}`,
      `- **Target spot**: "${f.anchorQuote}"`,
      ...(f.patchPreview
        ? [
            `- **How**: ${modeLabel}`,
            '',
            '```markdown',
            f.patchPreview.afterExcerpt.trim(),
            '```',
          ]
        : [`- **Suggested direction**: ${f.suggestedDirection}`]),
      '',
    ].join('\n');
  });
  return [...header, ...sections].join('\n').trim();
}

export function updatePageFindingStatus(
  projectId: string,
  findingId: string,
  status: 'open' | 'dismissed',
): PageAuditRecord {
  const existing = readLatestPageAudit(projectId);
  if (!existing) {
    throw new Error('未找到页面体检记录。');
  }
  const nowIso = new Date().toISOString();
  const updated: PageAuditRecord = {
    ...existing,
    updatedAt: nowIso,
    findings: existing.findings.map((f) => (f.id === findingId ? { ...f, status } : f)),
  };
  return saveLatestPageAudit(projectId, updated);
}
