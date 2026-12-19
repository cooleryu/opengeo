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
import { ensureProjectRelationalData, parseSourcesJson, readRelationalOverview, withProjectDb } from '../db';
import { readStoredCompetitors } from '../competitor-store';
import { resolveProjectTargetLanguage, resolveProjectUiLanguage } from '../i18n';
import { isIgnoredPlatformName } from '../overview-metrics';
import { readProjectContextForAgents } from '../project-context';
import { loadProjectSeed } from '../project-data';
import { evidenceLocation, projectDataDirectory, withGeoProject } from '../projects';
import { containsSnippet } from '../text-snippet';
import type { GeoAsset } from '../types';
import { sliceContextKeepingLiveAddendum } from './action-board-context';
import { parseGitHubRepoSlug, pushEditsToProjectRepo, resolveRepoRelativeDocPath, type PublishGitHubOptions } from './git-publisher';
import { buildCompactCitationSummary } from './citation-landscape';
import {
  applySurgicalPatchToContent,
  buildResolvedAfterBlock,
  computeCompactUnifiedDiff,
  detectOverlappingPatchPreviews,
  findExcerptLineOffset,
  findUniqueExcerptMatch,
  isPatchAlreadyAppliedInSection,
  stripOuterBlankLines,
  stripRepeatedInsertAnchor,
} from './page-audit-patch';
import {
  runPageAuditCritic,
  type PageAuditCriticReview,
  type PageAuditCriticStatus,
  type PageAuditFindingReview,
  type PageAuditLever,
} from './page-audit-critic';
import {
  buildSectionExcerpt,
  computeCompetitorPosition,
  parsePageSections,
  resolveFindingSection,
  verifyCompetitorQuotes,
  type PageSection,
  type VerifiedCompetitorQuote,
} from './page-audit-sections';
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
  fetchLiveWebPage,
  fetchLiveWebPageMarkdown,
  formatPublicUrlLabel,
  isLiveWebUrl,
  isPublicRenderableUrl,
  isStructuredLiveMarkdown,
  normalizeUrlStem,
  readAuditContentSnapshot,
  summarizePageFacts,
  writeAuditContentSnapshot,
  type LiveWebPage,
  type SiteFactsPage,
  type SiteFactsReader,
} from './page-audit-web';
import { selectAndProbeReferenceWinners } from './reference-winners';
import { OptimizationStateError } from './repository';
import {
  analyzePage,
  deriveRivalDomainsFromNames,
  findAddedCompetitorLinks,
  findUnresolvedTodoMarkers,
  summarizeForensics,
  type ForensicsSummary,
  type PageForensicsResult,
} from './shared-audit';

export {
  auditShotsDirectory,
  buildScreenshotNeedles,
  buildSectionExcerpt,
  buildSiteFacts,
  captureLiveWebSectionScreenshots,
  chooseAuditContent,
  cleanScreenshotQuote,
  computeCompetitorPosition,
  extractKeySiteLinks,
  extractStructuredMarkdownFromHtml,
  isStructuredLiveMarkdown,
  normalizeScreenshotText,
  parsePageSections,
  readAuditContentSnapshot,
  resolveFindingSection,
  summarizePageFacts,
  verifyCompetitorQuotes,
  type PageSection,
  type SiteFactsPage,
  type SiteFactsReader,
  type VerifiedCompetitorQuote,
};

export type PageAuditEngine = 'chatgpt' | 'google';
export type PageAuditFindingCategory =
  | 'missing_definition'
  | 'competitor_angle_gap'
  | 'answer_coverage_gap'
  | 'weak_claim_check';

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
  questionIds: z.array(z.string().min(1).max(120)).max(16).optional(),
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
  questionIds?: string[];
  status: 'open' | 'applied' | 'dismissed';
  patchPreview?: SurgicalPatchPreview;
  appliedAt?: string;
  /** What this change can move: page copy, other websites, or nothing much (absent on older records). */
  lever?: PageAuditLever;
  /** The independent review this finding passed (absent when the review did not run). */
  review?: PageAuditFindingReview;
}

/** Page checks behind an audit: the audited page, the cited winners, and every URL that was read. */
export interface PageAuditForensics {
  target?: ForensicsSummary;
  winners: ForensicsSummary[];
  checkedUrls: string[];
}

export interface PageAuditShippedRecord {
  id: string;
  targetLabel: string;
  liveUrl: string;
  findingIds: string[];
  findingTitles: string[];
  questionIds?: string[];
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
  forensics?: PageAuditForensics;
  criticStatus?: PageAuditCriticStatus;
  /** Every verdict, including drops, which no longer appear in `findings`. */
  criticReviews?: PageAuditCriticReview[];
  origin?: 'in_app' | 'coding_agent';
  /** Full audit file from a coding agent, relative to the project data directory. */
  artifactFile?: string;
  humanSummary?: string[];
  /** Replay key of an imported audit, so a resend returns this record instead of a copy. */
  idempotencyKey?: string;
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

export {
  applySurgicalPatchToContent,
  buildResolvedAfterBlock,
  computeCompactUnifiedDiff,
  detectOverlappingPatchPreviews,
  findExcerptLineOffset,
  isPatchAlreadyAppliedInSection,
};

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
  /** Buyer questions measured in this batch, so findings can link affected `questionIds`. */
  buyerQuestions?: Array<{ id: string; query: string }>;
  /** Raw-HTML page checks of the live target and of rival pages the answers cited. */
  forensics?: { target?: PageForensicsResult; winners: ForensicsSummary[] };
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
          projectContextSummary: sliceContextKeepingLiveAddendum(projectContext, 3_500),
          aiAnswerSignalSheet: input.signalSheet,
          ...(input.buyerQuestions?.length ? { buyerQuestions: input.buyerQuestions } : {}),
          ...(input.aiAnswerEvidence?.length ? { aiAnswerEvidence: input.aiAnswerEvidence } : {}),
          ...(input.siteFacts?.length ? { siteFacts: input.siteFacts } : {}),
          ...(input.forensics?.target || input.forensics?.winners.length ? { pageForensics: input.forensics } : {}),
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
  rivalDomains?: string[];
  ownDomains?: string[];
}

export function collectProjectRivalAndOwnDomains(
  projectId: string,
  extras?: { rivalUrls?: readonly string[]; rivalNames?: readonly string[]; candidateTexts?: readonly string[] },
): { rivalDomains: string[]; ownDomains: string[] } {
  const ownDomains: string[] = [];
  const rivalUrls: string[] = [...(extras?.rivalUrls ?? [])];
  const rivalNames: string[] = [...(extras?.rivalNames ?? [])];

  try {
    const seed = loadProjectSeed(projectId);
    if (seed.project.siteUrl?.trim()) ownDomains.push(seed.project.siteUrl.trim());
    if (seed.project.repositoryUrl?.trim()) ownDomains.push(seed.project.repositoryUrl.trim());
    for (const asset of seed.assets) {
      if (asset.publicUrl && resolveAssetOwnership(asset, seed).ownership === 'owned') {
        ownDomains.push(asset.publicUrl);
      }
    }
  } catch {
    // Non-fatal in synthetic unit tests without a registered project seed.
  }

  try {
    const stored = withGeoProject(projectId, () => readStoredCompetitors());
    for (const comp of stored) {
      if (comp.name?.trim()) rivalNames.push(comp.name.trim());
      for (const url of comp.officialUrls ?? []) {
        if (url?.trim()) rivalUrls.push(url.trim());
      }
    }
  } catch {
    // Optional stored competitor records.
  }

  try {
    const overview = readRelationalOverview(projectId);
    for (const audit of overview?.answerAudits ?? []) {
      for (const comp of audit.recommendedCompetitors ?? []) {
        const compName = comp.name?.trim() ?? '';
        if (compName && isIgnoredPlatformName(compName)) continue;
        if (compName) rivalNames.push(compName);
        if (comp.url?.trim()) rivalUrls.push(comp.url.trim());
      }
    }
  } catch {
    // Optional relational overview.
  }

  const candidateTexts: string[] = [...(extras?.candidateTexts ?? [])];
  try {
    const latestAudit = readLatestPageAudit(projectId);
    if (latestAudit) {
      for (const angle of latestAudit.signalSheet?.topCompetitorAngles ?? []) {
        for (const comp of angle.competitors) {
          if (comp?.trim() && !isIgnoredPlatformName(comp)) rivalNames.push(comp.trim());
        }
      }
      for (const quote of latestAudit.signalSheet?.verifiedQuotes ?? []) {
        if (quote.competitor?.trim() && !isIgnoredPlatformName(quote.competitor)) {
          rivalNames.push(quote.competitor.trim());
        }
      }
      for (const winner of latestAudit.forensics?.winners ?? []) {
        if (winner.url) candidateTexts.push(winner.url);
      }
    }
  } catch {
    // Optional latest page audit.
  }

  const derived = deriveRivalDomainsFromNames(rivalNames, [...rivalUrls, ...candidateTexts], ownDomains);
  return {
    rivalDomains: [...new Set([...rivalUrls, ...derived])],
    ownDomains: [...new Set(ownDomains)],
  };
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
            ...(input.finding.review ? { review: input.finding.review } : {}),
          },
          section: {
            id: input.section.id,
            heading: input.section.heading,
            lines: `${input.section.startLine}-${input.section.endLine}`,
            content: input.section.content,
          },
          projectContextExcerpt: sliceContextKeepingLiveAddendum(projectContext, 2_500),
        },
        null,
        2,
      ),
    };
  },
  validate(output, input, ctx) {
    const hay = input.section.content.replace(/\r\n/g, '\n');
    const needle = stripOuterBlankLines(output.beforeExcerpt);
    if (!needle.trim()) return 'beforeExcerpt 不能为空。';
    const match = findUniqueExcerptMatch(hay, needle);
    if (match.status === 'not_found') {
      return 'beforeExcerpt 必须逐字取自输入 section.content，以便安全精确替换。';
    }
    if (match.status === 'ambiguous') {
      return 'beforeExcerpt 在当前区块中出现多次，请扩大为包含上下文的唯一原文片段。';
    }
    const rawAfter = stripOuterBlankLines(output.afterExcerpt);
    if (output.insertionMode === 'insert_after') {
      if (stripRepeatedInsertAnchor(needle, rawAfter) !== rawAfter) {
        return 'insert_after 模式下 afterExcerpt 只能包含要新增的段落，不要重复抄写 beforeExcerpt。';
      }
      if (!rawAfter.trim()) return 'afterExcerpt 不能为空。';
    }
    const resolved = ctx?.projectId
      ? collectProjectRivalAndOwnDomains(ctx.projectId, {
          rivalUrls: input.rivalDomains,
          candidateTexts: [rawAfter],
        })
      : { rivalDomains: input.rivalDomains ?? [], ownDomains: input.ownDomains ?? [] };
    const ownDomains = [...new Set([...(input.ownDomains ?? []), ...resolved.ownDomains])];
    const rivalDomains = [...new Set([...(input.rivalDomains ?? []), ...resolved.rivalDomains])];
    const addedRivalLinks = findAddedCompetitorLinks(hay, rawAfter, rivalDomains, ownDomains);
    if (addedRivalLinks.length > 0) {
      return `afterExcerpt must not add clickable links to direct competitor domains (${addedRivalLinks.join(', ')}); refer to competitors in plain text only.`;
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
  const limit = options.limit ?? 6;
  const wantedQ = new Set((options.questionIds ?? []).filter(Boolean));
  const wantedComp = new Set((options.competitors ?? []).filter(Boolean).map((c) => c.toLowerCase()));
  if (!wantedQ.size && !wantedComp.size) {
    return quotes.slice(0, limit);
  }
  return quotes
    .filter((q) => wantedQ.has(q.questionId) || wantedComp.has(q.competitor.toLowerCase()))
    .slice(0, limit);
}

export function saveLatestPageAudit(projectId: string, record: PageAuditRecord): PageAuditRecord {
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
  /** The live page as fetched (raw HTML for the page check); null for repository documents. */
  livePage: LiveWebPage | null;
}> {
  const seed = loadProjectSeed(projectId);
  const owned = seed.assets.filter((a) => resolveAssetOwnership(a, seed).ownership === 'owned');
  const siteUrl = seed.project.siteUrl?.trim() || '';

  const buildVirtualSiteTarget = async () => {
    if (!isLiveWebUrl(siteUrl)) {
      throw new Error('当前项目还没有登记可体检的自有页面、官网地址或 README 文档。');
    }
    const livePage = await fetchLiveWebPage(projectId, siteUrl, { forceRefresh: true, signal });
    const markdown = livePage.markdown;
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
      livePage,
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
  let livePage: LiveWebPage | null = null;
  if (targetKind === 'live_web' && chosen.publicUrl) {
    // Audit what is online now (bypassing stale cache) when it reads as a real page; otherwise keep stored copy.
    livePage = await fetchLiveWebPage(projectId, chosen.publicUrl, { forceRefresh: true, signal }).catch((err) => {
      if (signal?.aborted) throw err;
      return null;
    });
    const picked = chooseAuditContent(livePage?.markdown ?? '', markdown);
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
    livePage,
  };
}

export function loadFullMeasuredAnswers(projectId: string, targetLanguage: 'en' | 'zh'): AnswerShardItem[] {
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
          sources_json: string;
          mention: string | null;
          citation: string | null;
        };
        const langRow = db
          .prepare(
            `SELECT o.query_text, o.answer_path, o.sources_json, a.mention, a.citation
             FROM opengeo_observations o
             LEFT JOIN opengeo_answer_audits a
               ON a.project_id = o.project_id AND a.observation_id = o.id AND a.is_current = 1
             WHERE o.project_id = ? AND o.question_id = ? AND o.engine = ? AND o.language = ?
               AND o.entry_type = 'web_answer'
               AND o.answer_path IS NOT NULL AND TRIM(o.answer_path) != ''
               AND (a.answer_complete IS NULL OR a.answer_complete = 1)
             ORDER BY o.seq DESC LIMIT 1`,
          )
          .get(id, q.id, engine, targetLanguage) as Row | undefined;

        const row =
          langRow ??
          (db
            .prepare(
              `SELECT o.query_text, o.answer_path, o.sources_json, a.mention, a.citation
               FROM opengeo_observations o
               LEFT JOIN opengeo_answer_audits a
                 ON a.project_id = o.project_id AND a.observation_id = o.id AND a.is_current = 1
               WHERE o.project_id = ? AND o.question_id = ? AND o.engine = ?
                 AND o.entry_type = 'web_answer'
                 AND o.answer_path IS NOT NULL AND TRIM(o.answer_path) != ''
                 AND (a.answer_complete IS NULL OR a.answer_complete = 1)
               ORDER BY o.seq DESC LIMIT 1`,
            )
            .get(id, q.id, engine) as Row | undefined);

        if (!row?.answer_path) continue;
        const fullPath = withGeoProject(id, () => evidenceLocation(row.answer_path!).target);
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
export async function refreshPageAuditScreenshots(
  projectId: string,
  signal?: AbortSignal,
): Promise<PageAuditRecord | null> {
  const existing = readLatestPageAudit(projectId);
  if (!existing || !existing.targetUrl || !isPublicRenderableUrl(existing.targetUrl)) {
    return existing;
  }
  const findingsCopy = existing.findings.map((f) => ({ ...f }));
  await captureLiveWebSectionScreenshots(projectId, existing.id, existing.targetUrl, findingsCopy, undefined, signal);
  if (signal?.aborted) return readLatestPageAudit(projectId);
  const latest = readLatestPageAudit(projectId);
  if (!latest || latest.id !== existing.id) {
    return latest;
  }
  const shotsById = new Map(
    findingsCopy.map((f) => [f.id, { screenshotFile: f.screenshotFile, screenshotMatch: f.screenshotMatch }]),
  );
  const updated: PageAuditRecord = {
    ...latest,
    findings: latest.findings.map((f) => {
      const shot = shotsById.get(f.id);
      if (!shot?.screenshotFile) return f;
      return {
        ...f,
        screenshotFile: shot.screenshotFile,
        ...(shot.screenshotMatch ? { screenshotMatch: shot.screenshotMatch } : {}),
      };
    }),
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

  const startingAuditId = readLatestPageAudit(projectId)?.id ?? null;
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
  // Rival web pages the answers cited, read as page checks; skip Firecrawl because only HTML forensics are used.
  const winnersPromise = target.targetKind === 'live_web'
    ? selectAndProbeReferenceWinners(projectId, { targetLanguage, maxWinners: 3, signal: options.signal, allowFirecrawl: false }).catch(() => [])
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
  const winnerForensics = (await winnersPromise).flatMap((w) => (w.forensics ? [w.forensics] : []));
  const live = target.livePage;
  const rivalNames = [...mrResult.output.topCompetitorAngles.flatMap((a) => a.competitors), ...verifiedQuotes.map((q) => q.competitor)];
  const targetForensics = live && (live.staticHtml || live.renderedHtml)
    ? analyzePage({ ...live, rivalNames: [...new Set(rivalNames)] })
    : null;

  const buyerQuestionMap = new Map<string, string>();
  for (const ans of allAnswers) {
    if (ans.questionId && !buyerQuestionMap.has(ans.questionId)) {
      buyerQuestionMap.set(ans.questionId, ans.query);
    }
  }
  const validQuestionIds = new Set<string>([
    ...buyerQuestionMap.keys(),
    ...seed.questions.map((q) => q.id),
    ...(readRelationalOverview(projectId)?.questions.map((q) => q.id) ?? []),
  ]);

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
      buyerQuestions: [...buyerQuestionMap.entries()].map(([id, query]) => ({ id, query })),
      forensics: { ...(targetForensics ? { target: targetForensics } : {}), winners: winnerForensics },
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
  const draftFindings: PageAuditFinding[] = anchored.map(({ raw, section }, idx) => {
    const { excerpt, anchor } = buildSectionExcerpt(section, raw.anchorQuote);
    const filteredQuestionIds = [...new Set((raw.questionIds ?? []).map((id) => id.trim()).filter((id) => validQuestionIds.has(id)))];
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
      ...(filteredQuestionIds.length > 0 ? { questionIds: filteredQuestionIds } : {}),
      status: 'open',
    };
  });

  // Pass 3: zero-context critic on raw evidence only; drops leave the list, revised anchors are re-checked.
  const checkedUrls = [target.asset.publicUrl, ...siteFacts.map((p) => p.url), ...winnerForensics.map((w) => w.url)]
    .filter((url): url is string => Boolean(url));
  const { findings, criticStatus, criticReviews } = await runPageAuditCritic({
    projectId,
    findings: draftFindings,
    targetForensics,
    checkedUrls,
    winnerForensics,
    targetSections: sections,
    targetMarkdown: target.markdown,
    uiLanguage,
    siteFacts,
    answerEvidence: verifiedQuotes,
    rawAnswerExcerpts: allAnswers.slice(0, 12).map((a) => ({ engine: a.engine, question: a.query, excerpt: a.answerText.slice(0, 800) })),
    signal: options.signal,
    transport: options.transport,
    preferredProvider: options.preferredProvider,
    onProgress: emit,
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
      options.signal,
    );
  }

  if (options.signal?.aborted) {
    throw new Error(isEn ? 'Page check was cancelled before saving.' : '页面体检已取消，未覆盖旧结果。');
  }

  // A live page changes; keep the exact copy that was audited so previews line up with it.
  const contentSnapshotFile =
    target.contentSource === 'live' ? writeAuditContentSnapshot(projectId, auditId, target.markdown) : null;

  const nowIso = new Date().toISOString();
  const currentLatest = readLatestPageAudit(projectId);
  if (currentLatest && currentLatest.id !== startingAuditId && currentLatest.origin === 'coding_agent') {
    throw new OptimizationStateError(
      isEn
        ? `A coding-agent audit (${currentLatest.id}) landed while this check was running; kept the newer audit.`
        : `检查期间已导入更新的外部审计（${currentLatest.id}），已保留最新结果避免覆盖。`,
      409,
      'page_audit_conflict',
    );
  }
  const previousShipped = currentLatest?.shippedRecords ?? [];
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
    forensics: { ...(targetForensics ? { target: summarizeForensics(targetForensics) } : {}), winners: winnerForensics, checkedUrls: [...new Set(checkedUrls)] },
    criticStatus,
    ...(criticReviews.length ? { criticReviews } : {}),
    origin: 'in_app',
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

function assertAuditIdMatches(existing: PageAuditRecord | null, expectedAuditId?: string): asserts existing is PageAuditRecord {
  if (!existing) {
    throw new OptimizationStateError('未找到页面体检记录。', 404, 'page_audit_missing');
  }
  const expected = expectedAuditId?.trim();
  if (!expected || existing.id === expected) return;
  const isEn = existing.uiLanguage === 'en';
  throw new OptimizationStateError(
    isEn
      ? 'A newer page check has replaced this audit. Refresh to see the latest findings before applying edits.'
      : '页面体检记录已更新为新版本，请刷新查看最新诊断后再操作。',
    409,
    'page_audit_stale',
  );
}

function appendOverlapNote(
  preview: SurgicalPatchPreview,
  uiLanguage: 'en' | 'zh',
): SurgicalPatchPreview {
  const overlapNote = uiLanguage === 'en'
    ? ' (Note: overlaps another edit in this section; apply one at a time.)'
    : '（提示：与同区块另一处改稿锚点重叠，建议逐条应用。）';
  return preview.plainSummary.includes(overlapNote.trim())
    ? preview
    : { ...preview, plainSummary: `${preview.plainSummary}${overlapNote}` };
}

/**
 * Pass 3 (On-demand): Generates a surgical preview for ONE finding only (no whole-file rewrite).
 */
export async function previewPageFindingPatch(
  projectId: string,
  findingId: string,
  options: {
    expectedAuditId?: string;
    preferredProvider?: 'gemini' | 'deepseek';
    transport?: LLMTransport;
    signal?: AbortSignal;
  } = {},
): Promise<PageAuditRecord> {
  const existing = readLatestPageAudit(projectId);
  if (!existing) {
    throw new OptimizationStateError('请先运行页面分块体检，再生成单处修改预览。', 404, 'page_audit_missing');
  }
  assertAuditIdMatches(existing, options.expectedAuditId);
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

  const previewBefore = stripOuterBlankLines(patchRes.output.beforeExcerpt);
  const previewAfterBlock = buildResolvedAfterBlock(patchRes.output);
  const lineOffset = findExcerptLineOffset(section.content, previewBefore);
  const unifiedDiff = computeCompactUnifiedDiff(
    previewBefore,
    previewAfterBlock,
    section.startLine + lineOffset,
  );

  const latest = readLatestPageAudit(projectId);
  assertAuditIdMatches(latest, existing.id);

  const nowIso = new Date().toISOString();
  const nextPreview: SurgicalPatchPreview = {
    ...patchRes.output,
    unifiedDiff,
    generatedAt: nowIso,
    model: patchRes.model,
  };

  // Detect overlap against any other already-previewed open findings in the same section.
  const sectionEntries = latest.findings.flatMap((f) => {
    if (f.id === findingId) {
      return [{ findingId: f.id, sectionId: section.id, beforeExcerpt: nextPreview.beforeExcerpt, sectionContent: section.content }];
    }
    if (f.status !== 'open' || !f.patchPreview) return [];
    const peerSec = resolveFindingSection(sections, f);
    if (!peerSec || peerSec.id !== section.id) return [];
    return [{ findingId: f.id, sectionId: section.id, beforeExcerpt: f.patchPreview.beforeExcerpt, sectionContent: section.content }];
  });
  const overlappingIds = new Set(detectOverlappingPatchPreviews(sectionEntries).flat());

  const updated: PageAuditRecord = {
    ...latest,
    updatedAt: nowIso,
    findings: latest.findings.map((f) => {
      if (f.id === findingId) {
        if (f.status === 'applied') return f;
        return {
          ...f,
          patchPreview: overlappingIds.has(f.id) ? appendOverlapNote(nextPreview, latest.uiLanguage) : nextPreview,
        };
      }
      if (overlappingIds.has(f.id) && f.patchPreview) {
        return { ...f, patchPreview: appendOverlapNote(f.patchPreview, latest.uiLanguage) };
      }
      return f;
    }),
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
    expectedAuditId?: string;
    forceRegenerate?: boolean;
    preferredProvider?: 'gemini' | 'deepseek';
    transport?: LLMTransport;
    concurrency?: number;
    signal?: AbortSignal;
  } = {},
): Promise<PageAuditRecord> {
  const existing = readLatestPageAudit(projectId);
  if (!existing) {
    throw new OptimizationStateError('请先运行页面分块体检，再批量生成修改预览。', 404, 'page_audit_missing');
  }
  assertAuditIdMatches(existing, options.expectedAuditId);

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
    allowPartial: { minSuccess: 1 },
  });

  const latest = readLatestPageAudit(projectId);
  assertAuditIdMatches(latest, existing.id);

  const nowIso = new Date().toISOString();
  const previewById = new Map<string, SurgicalPatchPreview>();
  const previewEntries: Array<{ findingId: string; sectionId: string; beforeExcerpt: string; sectionContent: string }> = [];
  for (let i = 0; i < batchResults.results.length; i += 1) {
    const inputIdx = batchResults.indices[i];
    const finding = inputs[inputIdx].finding;
    const section = inputs[inputIdx].section;
    const res = batchResults.results[i];
    const previewBefore = stripOuterBlankLines(res.output.beforeExcerpt);
    const previewAfterBlock = buildResolvedAfterBlock(res.output);
    const lineOffset = findExcerptLineOffset(section.content, previewBefore);
    const unifiedDiff = computeCompactUnifiedDiff(
      previewBefore,
      previewAfterBlock,
      section.startLine + lineOffset,
    );
    previewEntries.push({
      findingId: finding.id,
      sectionId: section.id,
      beforeExcerpt: res.output.beforeExcerpt,
      sectionContent: section.content,
    });
    previewById.set(finding.id, {
      ...res.output,
      unifiedDiff,
      generatedAt: nowIso,
      model: res.model,
    });
  }

  // Include already-previewed open peer findings so partial batches still detect same-section overlaps.
  for (const peer of latest.findings) {
    if (previewById.has(peer.id) || peer.status !== 'open' || !peer.patchPreview) continue;
    const peerSec = resolveFindingSection(sections, peer);
    if (!peerSec) continue;
    previewEntries.push({
      findingId: peer.id,
      sectionId: peerSec.id,
      beforeExcerpt: peer.patchPreview.beforeExcerpt,
      sectionContent: peerSec.content,
    });
  }

  const overlappingIds = new Set(detectOverlappingPatchPreviews(previewEntries).flat());
  for (const id of overlappingIds) {
    const preview = previewById.get(id);
    if (preview) previewById.set(id, appendOverlapNote(preview, latest.uiLanguage));
  }

  const updated: PageAuditRecord = {
    ...latest,
    updatedAt: nowIso,
    findings: latest.findings.map((f) => {
      if (previewById.has(f.id)) {
        if (f.status === 'applied') return f;
        return { ...f, patchPreview: previewById.get(f.id) };
      }
      if (overlappingIds.has(f.id) && f.patchPreview) {
        return { ...f, patchPreview: appendOverlapNote(f.patchPreview, latest.uiLanguage) };
      }
      return f;
    }),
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
  options: { expectedAuditId?: string } = {},
): { audit: PageAuditRecord; writtenPath: string | null } {
  const res = applyPageFindingBatch(projectId, [findingId], options);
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
  options: { expectedAuditId?: string } = {},
): { audit: PageAuditRecord; appliedIds: string[]; errors: string[]; writtenPath: string | null } {
  const existing = readLatestPageAudit(projectId);
  assertAuditIdMatches(existing, options.expectedAuditId);
  const isEn = existing.uiLanguage === 'en';
  const wanted = [...new Set(findingIds.filter(Boolean))];
  if (!wanted.length) {
    throw new OptimizationStateError(isEn ? 'Select at least one edit to apply.' : '请至少勾选 1 处改动后再应用。', 400);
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

  let currentContent = fs.readFileSync(writableLocal, 'utf8');
  const initialSections = parsePageSections(currentContent);
  let mutated = false;
  const appliedIds: string[] = [];
  const errors: string[] = [];

  // Pre-check selected previewed edits for overlapping anchors in the same section so we never silently clobber.
  const overlapCandidates: Array<{ findingId: string; sectionId: string; beforeExcerpt: string; sectionContent: string }> = [];
  for (const id of wanted) {
    const f = existing.findings.find((item) => item.id === id);
    if (!f || f.status === 'applied' || !f.patchPreview) continue;
    const sec = resolveFindingSection(initialSections, f);
    if (!sec) continue;
    overlapCandidates.push({
      findingId: f.id,
      sectionId: sec.id,
      beforeExcerpt: f.patchPreview.beforeExcerpt,
      sectionContent: sec.content,
    });
  }
  const overlappingSelected = new Set(detectOverlappingPatchPreviews(overlapCandidates).flat());

  for (const id of wanted) {
    const finding = existing.findings.find((f) => f.id === id);
    if (!finding) {
      errors.push(isEn ? `Finding ${id} was not found.` : `未找到诊断条目 ${id}`);
      continue;
    }
    if (finding.status === 'applied') {
      errors.push(isEn ? `"${finding.title}": already applied; skipped duplicate write.` : `「${finding.title}」已应用过，已跳过重复写入`);
      continue;
    }
    if (!finding.patchPreview) {
      errors.push(isEn ? `"${finding.title}" has no drafted edit preview yet.` : `「${finding.title}」尚未生成改稿预览`);
      continue;
    }
    if (overlappingSelected.has(id)) {
      errors.push(
        isEn
          ? `"${finding.title}": overlaps another selected edit in the same section; apply one at a time and refresh the preview.`
          : `「${finding.title}」：与本次勾选的同区块另一处改稿锚点重叠，已跳过；请逐条应用并重新生成预览。`,
      );
      continue;
    }
    try {
      const liveSection = resolveFindingSection(parsePageSections(currentContent), finding);
      if (!liveSection) {
        errors.push(`「${finding.title}」：目标文件该区块已变化，未找到对应区块；请重新运行页面体检。`);
        continue;
      }
      if (isPatchAlreadyAppliedInSection(liveSection.content, finding.patchPreview)) {
        errors.push(
          isEn
            ? `"${finding.title}": this edit is already present in the section; skipped duplicate write.`
            : `「${finding.title}」：该区块已包含此修改，已跳过重复写入。`,
        );
        continue;
      }
      const { patchedContent } = applySurgicalPatchToContent(currentContent, finding.patchPreview, {
        sectionRange: { startLine: liveSection.startLine, endLine: liveSection.endLine },
        uiLanguage: existing.uiLanguage,
      });
      currentContent = patchedContent;
      mutated = true;
      appliedIds.push(id);
    } catch (err) {
      errors.push(`「${finding.title}」：${err instanceof Error ? err.message : '锚点定位失败'}`);
    }
  }

  let writtenPath: string | null = null;
  if (mutated && appliedIds.length > 0) {
    fs.writeFileSync(writableLocal, currentContent, 'utf8');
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
  options: { liveUrl: string; note?: string; expectedAuditId?: string; reuseIfAlreadyLogged?: boolean },
): { audit: PageAuditRecord; shippedRecord: PageAuditShippedRecord } {
  const existing = readLatestPageAudit(projectId);
  assertAuditIdMatches(existing, options.expectedAuditId);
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

  const wanted = [...new Set(findingIds.filter(Boolean))];
  const matchedFindings =
    wanted.length > 0
      ? existing.findings.filter((f) => wanted.includes(f.id))
      : existing.findings.filter((f) => f.status !== 'dismissed');
  if (matchedFindings.length === 0) {
    throw new OptimizationStateError('请至少选择 1 处已上线的修改条目。', 400);
  }

  const matchedIds = new Set(matchedFindings.map((f) => f.id));
  const nowIso = new Date().toISOString();

  if (options.reuseIfAlreadyLogged) {
    const reused = (existing.shippedRecords ?? []).find(
      (rec) => rec.liveUrl === parsedUrl.href && matchedFindings.every((f) => rec.findingIds.includes(f.id)),
    );
    if (reused) {
      const needsStatusSync = existing.findings.some((f) => matchedIds.has(f.id) && f.status !== 'applied');
      if (!needsStatusSync) return { audit: existing, shippedRecord: reused };
      const synced: PageAuditRecord = {
        ...existing,
        updatedAt: nowIso,
        findings: existing.findings.map((f) =>
          matchedIds.has(f.id) ? { ...f, status: 'applied', appliedAt: f.appliedAt || nowIso } : f,
        ),
      };
      return { audit: saveLatestPageAudit(projectId, synced), shippedRecord: reused };
    }
  }

  let shippedQuestionIds = [...new Set(matchedFindings.flatMap((f) => f.questionIds ?? []).filter(Boolean))];
  if (shippedQuestionIds.length === 0) {
    try {
      const boardFile = withGeoProject(projectId, () => path.join(projectDataDirectory(), 'action-board.json'));
      if (fs.existsSync(boardFile)) {
        const parsedBoard = JSON.parse(fs.readFileSync(boardFile, 'utf8')) as {
          cards?: Array<{ kind?: string; evidence?: { questionIds?: unknown } }>;
        };
        const pageDiffCard = (parsedBoard.cards ?? []).find((c) => c.kind === 'page_diff');
        const fallbackIds = Array.isArray(pageDiffCard?.evidence?.questionIds)
          ? pageDiffCard!.evidence!.questionIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
          : [];
        shippedQuestionIds = [...new Set(fallbackIds)];
      }
    } catch {
      // Optional fallback when action-board.json exists.
    }
  }

  const shippedRecord: PageAuditShippedRecord = {
    id: `pa-ship-${randomUUID().slice(0, 8)}`,
    targetLabel: existing.targetLabel,
    liveUrl: parsedUrl.href,
    findingIds: matchedFindings.map((f) => f.id),
    findingTitles: matchedFindings.map((f) => f.title),
    ...(shippedQuestionIds.length > 0 ? { questionIds: shippedQuestionIds } : {}),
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
  options: Pick<PublishGitHubOptions, 'remoteUrlOverride' | 'branchOverride'> & { expectedAuditId?: string } = {},
): { audit: PageAuditRecord; shippedRecord: PageAuditShippedRecord; commitHash: string; branch: string; changed: boolean } {
  const existing = readLatestPageAudit(projectId);
  assertAuditIdMatches(existing, options.expectedAuditId);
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
  const unresolvedTodos = findings.flatMap((f) => findUnresolvedTodoMarkers(f.patchPreview?.afterExcerpt ?? ''));
  if (unresolvedTodos.length > 0) {
    throw new OptimizationStateError(
      `Resolve or remove unresolved [TODO: ...] placeholders (${unresolvedTodos[0]}) before publishing to GitHub.`,
      400,
      'unresolved_todo_markers',
    );
  }

  const remoteChanged = (title: string) => new OptimizationStateError(
    `${repoPath} on GitHub no longer contains the text "${title}" edits.`, 409, 'github_publish_remote_changed');
  const pushed = pushEditsToProjectRepo(projectId, `docs: improve ${repoPath} via OpenGEO`, (cloneDir) => {
    const filePath = path.join(cloneDir, repoPath);
    if (!fs.existsSync(filePath)) throw remoteChanged(findings[0].title);
    let content = fs.readFileSync(filePath, 'utf8');
    let edited = false;
    for (const finding of findings) {
      const patch = finding.patchPreview!;
      const sections = parsePageSections(content);
      const liveSection = resolveFindingSection(sections, finding);
      if (!liveSection) {
        // Fallback solely when a prior push already replaced this section's heading/quote in place.
        const byId = sections.find((s) => s.id === finding.sectionId);
        if (byId && isPatchAlreadyAppliedInSection(byId.content, patch)) continue;
        throw remoteChanged(finding.title);
      }
      // Section-scoped idempotency: never skips substring-tightening edits when beforeExcerpt is still present.
      if (isPatchAlreadyAppliedInSection(liveSection.content, patch)) continue;
      try {
        content = applySurgicalPatchToContent(content, patch, {
          sectionRange: { startLine: liveSection.startLine, endLine: liveSection.endLine },
          uiLanguage: existing.uiLanguage,
        }).patchedContent;
        edited = true;
      } catch {
        throw remoteChanged(finding.title);
      }
    }
    if (edited) fs.writeFileSync(filePath, content, 'utf8');
    return [repoPath];
  }, options);

  const liveUrl = pushed.slug
    ? `https://github.com/${pushed.slug.owner}/${pushed.slug.repo}/blob/${pushed.defaultBranch}/${repoPath}`
    : existing.targetUrl!;
  const en = existing.uiLanguage === 'en';
  const note = pushed.changed
    ? (en ? `Pushed to ${pushed.defaultBranch} (${pushed.commitHash})` : `已推送到 ${pushed.defaultBranch}（${pushed.commitHash}）`)
    : (en ? `${pushed.defaultBranch} already had these edits (${pushed.commitHash})` : `${pushed.defaultBranch} 已包含这些修改（${pushed.commitHash}）`);
  const { audit, shippedRecord } = markPageAuditFindingsLive(projectId, findings.map((f) => f.id), {
    liveUrl,
    note,
    expectedAuditId: existing.id,
    reuseIfAlreadyLogged: !pushed.changed,
  });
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
  options: { expectedAuditId?: string } = {},
): PageAuditRecord {
  const existing = readLatestPageAudit(projectId);
  assertAuditIdMatches(existing, options.expectedAuditId);
  const nowIso = new Date().toISOString();
  const updated: PageAuditRecord = {
    ...existing,
    updatedAt: nowIso,
    findings: existing.findings.map((f) => (f.id === findingId ? { ...f, status } : f)),
  };
  return saveLatestPageAudit(projectId, updated);
}
