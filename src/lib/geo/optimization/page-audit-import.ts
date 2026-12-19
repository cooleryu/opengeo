import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveOwnedAssetContent } from '../agents/project-tools';
import { readStoredCompetitors } from '../competitor-store';
import { resolveProjectTargetLanguage, resolveProjectUiLanguage } from '../i18n';
import { loadProjectSeed } from '../project-data';
import { projectDataDirectory, withGeoProject } from '../projects';
import { containsSnippet, fold, stripMarkdownSyntax } from '../text-snippet';
import { rebindActionBoardPageDiff } from './action-board-engine';
import {
  LIVE_SITE_HOME_ASSET_ID,
  collectProjectRivalAndOwnDomains,
  listAuditableTargets,
  loadFullMeasuredAnswers,
  readLatestPageAudit,
  saveLatestPageAudit,
  type AnswerShardItem,
  type PageAuditFinding,
  type PageAuditFindingCategory,
  type PageAuditRecord,
  type PageAuditTargetOption,
} from './page-audit';
import { applyLeverGuardrail, type PageAuditCriticReview } from './page-audit-critic';
import { buildSectionExcerpt, parsePageSections, type PageSection } from './page-audit-sections';
import { fetchLiveWebPage, readAuditContentSnapshot, writeAuditContentSnapshot } from './page-audit-web';
import { OptimizationStateError } from './repository';
import {
  findAddedCompetitorLinks,
  pageUrlKey,
  summarizeForensics,
  validateAudit,
  type AuditFile,
  type AuditFinding,
} from './shared-audit';

/**
 * App side of the coding-agent loop: `context` hands an agent full measured answers and target
 * metadata, and `import` validates and stores the finished audit. Server-derived fields (target,
 * URLs, file paths, status, shipped history) are never trusted from the client.
 */

export const AGENT_AUDIT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const AGENT_AUDIT_DIR = 'agent-audits';
const IDEMPOTENCY_LEDGER_FILE = 'agent-audit-ledger.json';
const MAX_LEDGER_ENTRIES = 100;
const FINDING_CATEGORIES: readonly PageAuditFindingCategory[] = [
  'missing_definition',
  'competitor_angle_gap',
  'answer_coverage_gap',
  'weak_claim_check',
];
const MAX_REPORTED_ERRORS = 50;

/** A refused import: status 400, 409 or 413 plus the exact problems, for the agent to fix and resend. */
export class AgentAuditImportError extends OptimizationStateError {
  constructor(
    message: string,
    status: number,
    code: string,
    public readonly errors: string[] = [],
  ) {
    super(message, status, code);
    this.name = 'AgentAuditImportError';
  }
}

export interface AgentAuditContext {
  projectId: string;
  projectName: string;
  siteUrl: string | null;
  targetLanguage: 'en' | 'zh';
  uiLanguage: 'en' | 'zh';
  targetAssetId: string | null;
  targetUrl: string | null;
  localFilePath: string | null;
  targetKind: 'repo_doc' | 'live_web' | null;
  targetLabel: string | null;
  targets: Array<Pick<PageAuditTargetOption, 'assetId' | 'label' | 'targetKind' | 'publicUrl' | 'localFilePath'>>;
  baseAuditId: string | null;
  measuredAnswers: AnswerShardItem[];
  knownRivals: string[];
  rules: string[];
}

function pickTarget(
  targets: PageAuditTargetOption[],
  assetId: string | null | undefined,
  hint: { latestAssetId?: string; url?: string } = {},
): PageAuditTargetOption | null {
  const wanted = assetId?.trim();
  if (wanted) return targets.find((t) => t.assetId === wanted) ?? null;
  const key = pageUrlKey(hint.url);
  const byUrl = key ? targets.filter((t) => pageUrlKey(t.publicUrl) === key) : [];
  if (byUrl.length === 1) return byUrl[0];
  return targets.find((t) => t.assetId === hint.latestAssetId) ?? (targets.length === 1 ? targets[0] : null);
}

function targetList(targets: PageAuditTargetOption[]): AgentAuditContext['targets'] {
  return targets.map(({ assetId, label, targetKind, publicUrl, localFilePath }) => ({
    assetId,
    label,
    targetKind,
    publicUrl: publicUrl ?? null,
    localFilePath: localFilePath ?? null,
  }));
}

function readKnownRivals(projectId: string, latest: PageAuditRecord | null): string[] {
  let saved: string[] = [];
  try {
    saved = withGeoProject(projectId, () => readStoredCompetitors().filter((c) => c.saved).map((c) => c.name));
  } catch {
    // Saved rivals are optional; signal-sheet rivals are still included below.
  }
  const fromAudit = [
    ...(latest?.signalSheet?.topCompetitorAngles ?? []).flatMap((angle) => angle.competitors),
    ...(latest?.signalSheet?.verifiedQuotes ?? []).map((quote) => quote.competitor),
  ];
  return [...new Set([...saved, ...fromAudit].map((name) => name.trim()).filter(Boolean))].slice(0, 20);
}

/** Everything a coding agent needs to audit one page; measured answers are passed whole. */
export function buildAgentAuditContext(projectId: string, assetId?: string | null): AgentAuditContext {
  const seed = loadProjectSeed(projectId);
  const targetLanguage = resolveProjectTargetLanguage(seed.project);
  const targets = listAuditableTargets(projectId);
  const latest = readLatestPageAudit(projectId);
  const target = pickTarget(targets, assetId, { latestAssetId: latest?.targetAssetId });
  if (assetId?.trim() && !target) {
    throw new AgentAuditImportError(
      `"${assetId.trim()}" is not a page this project can audit.`,
      400,
      'agent_audit_target',
      targets.map((t) => `available: ${t.assetId} (${t.label})`),
    );
  }
  return {
    projectId,
    projectName: seed.project.name,
    siteUrl: seed.project.siteUrl?.trim() || null,
    targetLanguage,
    uiLanguage: resolveProjectUiLanguage(seed.project),
    targetAssetId: target?.assetId ?? null,
    targetUrl: target?.publicUrl ?? null,
    localFilePath: target?.localFilePath ?? null,
    targetKind: target?.targetKind ?? null,
    targetLabel: target?.label ?? null,
    targets: targetList(targets),
    baseAuditId: latest?.id ?? null,
    measuredAnswers: loadFullMeasuredAnswers(projectId, targetLanguage),
    knownRivals: readKnownRivals(projectId, latest),
    rules: [
      'Set provenance.baseAuditId to baseAuditId (or null/omit when none exists); stale submits return 409.',
      'Set provenance.idempotencyKey to a stable id; resending the exact same payload replays idempotently.',
      'anchorQuote must appear verbatim on the target page; answer_quote verbatim in measuredAnswers.',
      'Submit one audit per target page with --asset set to targetAssetId.',
    ],
  };
}

interface TargetCopy {
  markdown: string;
  staticMarkdown?: string;
  source: 'live' | 'snapshot' | 'repo';
}

export interface ImportAgentAuditDeps {
  /** Reads the live page text (and optional staticMarkdown); defaults to guarded force-refresh fetch. */
  readLivePage?: (projectId: string, url: string) => Promise<string | { markdown: string; staticMarkdown?: string }>;
}

/**
 * Reads target content for quote verification. A successful live read is authoritative and never
 * falls back to older snapshots; snapshots are only used when the live fetch fails or is blocked.
 */
async function resolveTargetCopy(
  projectId: string,
  target: PageAuditTargetOption,
  latest: PageAuditRecord | null,
  deps: ImportAgentAuditDeps,
): Promise<TargetCopy | null> {
  const owned = target.assetId === LIVE_SITE_HOME_ASSET_ID ? null : resolveOwnedAssetContent(projectId, target.assetId);
  if (target.targetKind === 'repo_doc') {
    if (owned?.found && owned.markdown?.trim()) {
      return { markdown: owned.markdown, source: owned.localRepoPath ? 'repo' : 'snapshot' };
    }
    return null;
  }
  if (target.publicUrl) {
    try {
      if (deps.readLivePage) {
        const res = await deps.readLivePage(projectId, target.publicUrl);
        const markdown = (typeof res === 'string' ? res : res.markdown).trim();
        const staticMarkdown = typeof res === 'string' ? undefined : res.staticMarkdown?.trim() || undefined;
        if (markdown || staticMarkdown) {
          return { markdown: markdown || staticMarkdown || '', staticMarkdown, source: 'live' };
        }
      } else {
        const live = await fetchLiveWebPage(projectId, target.publicUrl, { forceRefresh: true });
        if (live.markdown || live.staticMarkdown) {
          return {
            markdown: live.markdown || live.staticMarkdown,
            staticMarkdown: live.staticMarkdown || undefined,
            source: 'live',
          };
        }
      }
    } catch {
      // Fall back to snapshot only when live fetch could not read the page.
    }
  }
  const base = latest?.targetAssetId === target.assetId ? readAuditContentSnapshot(projectId, latest.contentSnapshotFile) : null;
  if (base?.trim()) return { markdown: base, source: 'snapshot' };
  if (owned?.found && owned.markdown?.trim()) return { markdown: owned.markdown, source: 'snapshot' };
  return null;
}

/** Verbatim match supporting short literal anchors (e.g. "$19" or 2–5 char CJK phrases) as well as full snippets. */
function matchesAnchorText(content: string, quote: string): boolean {
  if (containsSnippet(content, quote)) return true;
  const foldedQuote = fold(quote).replace(/\s+/g, ' ').trim();
  if (foldedQuote.length < 2 || foldedQuote.length >= 6) return false;
  const checkIn = (hay: string): boolean => {
    const foldedHay = fold(hay).replace(/\s+/g, ' ');
    let idx = foldedHay.indexOf(foldedQuote);
    while (idx !== -1) {
      const before = idx > 0 ? foldedHay[idx - 1] : '';
      const after = idx + foldedQuote.length < foldedHay.length ? foldedHay[idx + foldedQuote.length] : '';
      const leftOk = !(/[A-Za-z0-9]/.test(foldedQuote[0]) && /[A-Za-z0-9]/.test(before));
      const rightOk = !(/[A-Za-z0-9]/.test(foldedQuote[foldedQuote.length - 1]) && /[A-Za-z0-9]/.test(after));
      if (leftOk && rightOk) return true;
      idx = foldedHay.indexOf(foldedQuote, idx + 1);
    }
    return false;
  };
  return checkIn(content) || checkIn(stripMarkdownSyntax(content));
}

function locateAnchorSection(
  sections: PageSection[],
  staticSections: PageSection[],
  finding: AuditFinding,
): { ok: true; section: PageSection } | { ok: false; reason: 'missing' | 'ambiguous'; ids?: string[] } {
  const preferredId = (finding as AuditFinding & { sectionId?: unknown }).sectionId;
  const findIn = (pool: PageSection[]) => {
    const matched = pool.filter((s) => matchesAnchorText(s.content, finding.anchorQuote));
    if (matched.length === 1) return { ok: true as const, section: matched[0] };
    if (matched.length > 1) {
      if (typeof preferredId === 'string') {
        const picked = matched.find((s) => s.id === preferredId.trim());
        if (picked) return { ok: true as const, section: picked };
      }
      return { ok: false as const, reason: 'ambiguous' as const, ids: matched.map((s) => s.id) };
    }
    return { ok: false as const, reason: 'missing' as const };
  };
  const primary = findIn(sections);
  if (primary.ok || primary.reason === 'ambiguous') return primary;
  if (staticSections.length) return findIn(staticSections);
  return primary;
}

function needsAnchor(finding: AuditFinding): boolean {
  return finding.lever !== 'off-site' || Boolean(finding.anchorQuote.trim());
}

function anchorErrors(
  findings: AuditFinding[],
  target: PageAuditTargetOption,
  sections: PageSection[],
  staticSections: PageSection[],
): string[] {
  const errors: string[] = [];
  const targetKey = pageUrlKey(target.publicUrl);
  findings.forEach((finding, index) => {
    if (!needsAnchor(finding)) return;
    const findingKey = pageUrlKey(finding.targetUrl);
    if (finding.lever !== 'off-site' && targetKey && findingKey && findingKey !== targetKey) {
      errors.push(`findings[${index}].targetUrl is ${finding.targetUrl}, but this import is for ${target.publicUrl}; submit one audit per page`);
      return;
    }
    const located = locateAnchorSection(sections, staticSections, finding);
    if (!located.ok) {
      if (located.reason === 'ambiguous') {
        errors.push(`findings[${index}].anchorQuote matches multiple sections (${located.ids?.join(', ')}); use a more specific quote`);
      } else {
        errors.push(`findings[${index}].anchorQuote is not word for word on ${target.publicUrl || target.label}: "${finding.anchorQuote.slice(0, 160)}"`);
      }
    }
  });
  return errors;
}

/** Checks answer_quote against declared engine answers and page_quote against target or probed winner URLs. */
function evidenceErrors(
  findings: AuditFinding[],
  target: PageAuditTargetOption,
  sections: PageSection[],
  staticSections: PageSection[],
  answers: AnswerShardItem[],
  winnerUrlKeys: Set<string>,
): string[] {
  const errors: string[] = [];
  const targetKey = pageUrlKey(target.publicUrl);
  findings.forEach((finding, index) => {
    finding.evidence.forEach((item, at) => {
      const where = `findings[${index}].evidence[${at}]`;
      if (item.kind === 'answer_quote') {
        const src = item.source.toLowerCase();
        const wantsChatgpt = src.includes('chatgpt') && !src.includes('google');
        const wantsGoogle = src.includes('google') && !src.includes('chatgpt');
        const pool = wantsChatgpt
          ? answers.filter((a) => a.engine === 'chatgpt')
          : wantsGoogle
            ? answers.filter((a) => a.engine === 'google')
            : answers;
        if (!pool.some((answer) => matchesAnchorText(answer.answerText, item.text))) {
          errors.push(`${where} quotes "${item.text.slice(0, 160)}", which no matching saved AI answer contains`);
        }
        return;
      }
      if (item.kind === 'page_quote') {
        const srcKey = pageUrlKey(item.source);
        const onTarget = targetKey ? srcKey === targetKey : item.source.trim() === target.label;
        if (onTarget) {
          const ok =
            sections.some((s) => matchesAnchorText(s.content, item.text)) ||
            staticSections.some((s) => matchesAnchorText(s.content, item.text));
          if (!ok) errors.push(`${where} quotes "${item.text.slice(0, 160)}", which is not on ${item.source}`);
        } else if (!srcKey || !winnerUrlKeys.has(srcKey)) {
          errors.push(`${where} quotes page ${item.source}, which is neither the target page nor in winnerForensics`);
        }
      }
    });
  });
  return errors;
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function toPageFinding(
  finding: AuditFinding,
  section: PageSection,
  review: PageAuditCriticReview | undefined,
  uiLanguage: 'en' | 'zh',
): PageAuditFinding {
  const { excerpt, anchor } = buildSectionExcerpt(section, finding.anchorQuote);
  const requested = (finding as AuditFinding & { category?: unknown }).category;
  const basis = finding.evidence.find((item) => item.kind !== 'answer_quote') ?? finding.evidence[0];
  const pageFinding: PageAuditFinding = {
    id: finding.id,
    category: FINDING_CATEGORIES.includes(requested as PageAuditFindingCategory)
      ? (requested as PageAuditFindingCategory)
      : 'answer_coverage_gap',
    impact: finding.lever === 'on-page' ? 'high' : 'medium',
    sectionId: section.id,
    sectionHeading: section.heading,
    startLine: section.startLine,
    endLine: section.endLine,
    sectionExcerpt: excerpt,
    anchorQuote: anchor,
    title: clip(finding.title, 160),
    whyAiMissed: clip(finding.evidence.map((item) => `${item.source}: "${item.text}"`).join(' / '), 600),
    citedEngines: [...new Set(finding.engines)],
    codebaseFact: clip(`${basis.source}: ${basis.text}`, 500),
    suggestedDirection: clip(finding.fix.after, 500),
    status: 'open',
    patchPreview: undefined,
    lever: finding.lever,
    ...(review ? { review: { verdict: review.verdict, ...(review.reason ? { reason: review.reason } : {}), ...(review.note ? { note: review.note } : {}) } } : {}),
  };
  return applyLeverGuardrail(pageFinding, { suggestedDirection: finding.fix.after, fixAfter: finding.fix.after, uiLanguage });
}

interface LedgerEntry {
  key: string;
  targetAssetId: string;
  digest: string;
  auditId: string;
  artifactFile: string | null;
  counts: { findings: number; dropped: number; offSite: number };
}

function readIdempotencyLedger(projectId: string): LedgerEntry[] {
  return withGeoProject(projectId, () => {
    const file = path.join(projectDataDirectory(), IDEMPOTENCY_LEDGER_FILE);
    if (!fs.existsSync(file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(parsed) ? (parsed as LedgerEntry[]) : [];
    } catch {
      return [];
    }
  });
}

function appendIdempotencyLedger(projectId: string, entry: LedgerEntry): void {
  withGeoProject(projectId, () => {
    const file = path.join(projectDataDirectory(), IDEMPOTENCY_LEDGER_FILE);
    const existing = readIdempotencyLedger(projectId).filter((item) => item.key !== entry.key);
    const next = [...existing, entry].slice(-MAX_LEDGER_ENTRIES);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  });
}

function payloadDigest(targetAssetId: string, audit: AuditFile): string {
  return createHash('sha256').update(JSON.stringify({ targetAssetId, audit })).digest('hex');
}

function writeAgentAuditFile(projectId: string, auditId: string, audit: AuditFile): string {
  return withGeoProject(projectId, () => {
    const relative = `${AGENT_AUDIT_DIR}/${auditId.replace(/[^\w-]/g, '')}.json`;
    const file = path.join(projectDataDirectory(), relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(audit, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return relative;
  });
}

export interface AgentAuditImportResult {
  duplicate: boolean;
  auditId: string;
  artifactFile: string | null;
  pageAudit: PageAuditRecord | null;
  counts: { findings: number; dropped: number; offSite: number };
}

function checkIdempotency(
  projectId: string,
  latest: PageAuditRecord | null,
  target: PageAuditTargetOption,
  key: string | undefined,
  digest: string,
): AgentAuditImportResult | null {
  if (!key) return null;
  const entry = readIdempotencyLedger(projectId).find((item) => item.key === key);
  if (entry) {
    if (entry.targetAssetId !== target.assetId || entry.digest !== digest) {
      throw new AgentAuditImportError(
        `idempotencyKey "${key}" was already used with a different audit payload or target. Use a new idempotencyKey.`,
        409,
        'agent_audit_idempotency_conflict',
      );
    }
    return {
      duplicate: true,
      auditId: entry.auditId,
      artifactFile: entry.artifactFile,
      pageAudit: latest?.id === entry.auditId ? latest : latest,
      counts: entry.counts,
    };
  }
  if (latest && latest.idempotencyKey === key) {
    if (latest.targetAssetId !== target.assetId) {
      throw new AgentAuditImportError(
        `idempotencyKey "${key}" was already used for another target page.`,
        409,
        'agent_audit_idempotency_conflict',
      );
    }
    const reviews = latest.criticReviews ?? [];
    const dropped = reviews.filter((review) => review.verdict === 'drop').length;
    return {
      duplicate: true,
      auditId: latest.id,
      artifactFile: latest.artifactFile ?? null,
      pageAudit: latest,
      counts: { findings: latest.findings.length, dropped, offSite: Math.max(0, reviews.length - dropped - latest.findings.length) },
    };
  }
  return null;
}

function assertNotStale(latest: PageAuditRecord | null, baseAuditId: string | null | undefined): void {
  const base = typeof baseAuditId === 'string' && baseAuditId.trim() ? baseAuditId.trim() : null;
  if (!latest) {
    if (base) {
      throw new AgentAuditImportError(
        `This project has no prior page check yet, so provenance.baseAuditId "${base}" is stale. Set it to null or omit it.`,
        409,
        'agent_audit_stale',
      );
    }
    return;
  }
  if (base === latest.id) return;
  throw new AgentAuditImportError(
    base
      ? `A newer page check (${latest.id}) has replaced ${base}. Pull the context again and rebuild the audit on it.`
      : `This project already has a page check (${latest.id}). Set provenance.baseAuditId to it (the context command prints it) and submit again.`,
    409,
    'agent_audit_stale',
  );
}

/** Validates and stores a coding agent's audit, writing the full file to sidecar and rebinding Action Board. */
export async function importAgentAudit(
  input: { projectId: string; targetAssetId?: string | null; audit: unknown },
  deps: ImportAgentAuditDeps = {},
): Promise<AgentAuditImportResult> {
  const { projectId } = input;
  const validation = validateAudit(input.audit);
  if (!validation.ok) {
    throw new AgentAuditImportError('The audit file does not match schemaVersion 1.', 400, 'agent_audit_invalid', validation.errors);
  }
  const audit = input.audit as AuditFile;
  const targets = listAuditableTargets(projectId);
  const latestBefore = readLatestPageAudit(projectId);
  const target = pickTarget(targets, input.targetAssetId, {
    url: audit.targetForensics.url,
    latestAssetId: input.targetAssetId ? undefined : latestBefore?.targetAssetId,
  });
  if (!target) {
    const reason = input.targetAssetId?.trim()
      ? `"${input.targetAssetId.trim()}" is not a page this project can audit.`
      : 'Name the audited page with targetAssetId (--asset); this project has several.';
    throw new AgentAuditImportError(reason, 400, 'agent_audit_target', targets.map((t) => `available: ${t.assetId} (${t.label})`));
  }
  const targetUrlKey = pageUrlKey(target.publicUrl);
  const auditUrlKey = pageUrlKey(audit.targetForensics.url);
  if (targetUrlKey && auditUrlKey !== targetUrlKey) {
    throw new AgentAuditImportError(
      `targetForensics.url (${audit.targetForensics.url}) does not match target ${target.publicUrl}.`,
      400,
      'agent_audit_target',
    );
  }

  const key = audit.provenance.idempotencyKey;
  const digest = payloadDigest(target.assetId, audit);
  const early = checkIdempotency(projectId, latestBefore, target, key, digest);
  if (early) return early;
  assertNotStale(latestBefore, audit.provenance.baseAuditId);

  const project = loadProjectSeed(projectId).project;
  const targetLanguage = resolveProjectTargetLanguage(project);
  const uiLanguage = resolveProjectUiLanguage(project);
  const answers = loadFullMeasuredAnswers(projectId, targetLanguage);
  const reviews = new Map(audit.criticReviews.map((review) => [review.findingId, review]));
  const active = audit.findings.filter((finding) => reviews.get(finding.id)?.verdict !== 'drop');

  const anchored = active.some(needsAnchor);
  const copy = await resolveTargetCopy(projectId, target, latestBefore, deps);
  const sections = copy ? parsePageSections(copy.markdown) : [];
  const staticSections =
    copy?.staticMarkdown && copy.staticMarkdown !== copy.markdown ? parsePageSections(copy.staticMarkdown) : [];
  if (anchored && !copy) {
    throw new AgentAuditImportError(
      `Could not read ${target.publicUrl || target.label} to check the anchor quotes. Try again when the page is reachable.`,
      400,
      'agent_audit_unverifiable',
    );
  }
  const aErrors = anchored ? anchorErrors(active, target, sections, staticSections) : [];
  if (aErrors.length) {
    throw new AgentAuditImportError('Some anchor quotes are not on the target page.', 400, 'agent_audit_forged', aErrors.slice(0, MAX_REPORTED_ERRORS));
  }
  const winnerUrlKeys = new Set(audit.winnerForensics.map((w) => pageUrlKey(w.url)).filter(Boolean));
  const qErrors = evidenceErrors(active, target, sections, staticSections, answers, winnerUrlKeys);
  if (qErrors.length) {
    throw new AgentAuditImportError('Some quoted evidence is not in the saved answers or checked pages.', 400, 'agent_audit_forged', qErrors.slice(0, MAX_REPORTED_ERRORS));
  }

  const { rivalDomains, ownDomains } = collectProjectRivalAndOwnDomains(projectId, {
    rivalNames: readKnownRivals(projectId, latestBefore),
    candidateTexts: [
      ...audit.winnerForensics.map((w) => w.url),
      ...active.filter((f) => f.lever !== 'off-site').map((f) => f.fix.after),
    ],
  });
  const rivalLinkErrors: string[] = [];
  active.forEach((finding, index) => {
    if (finding.lever === 'off-site') return;
    const beforeBaseline = [copy?.markdown ?? '', copy?.staticMarkdown ?? '', finding.fix.before ?? ''].join('\n');
    const added = findAddedCompetitorLinks(beforeBaseline, finding.fix.after, rivalDomains, ownDomains);
    if (added.length > 0) {
      rivalLinkErrors.push(
        `findings[${index}].fix.after adds clickable link(s) to direct competitor domain(s) (${added.join(', ')}); name competitors in plain text only`,
      );
    }
  });
  if (rivalLinkErrors.length) {
    throw new AgentAuditImportError(
      'Proposed on-page edits must not add clickable links to direct competitor websites.',
      400,
      'agent_audit_competitor_link',
      rivalLinkErrors.slice(0, MAX_REPORTED_ERRORS),
    );
  }

  // No awaits below: re-verify freshness, build full record in memory first, then commit files.
  const latest = readLatestPageAudit(projectId);
  const replay = checkIdempotency(projectId, latest, target, key, digest);
  if (replay) return replay;
  assertNotStale(latest, audit.provenance.baseAuditId);

  const criticReviews: PageAuditCriticReview[] = audit.findings.flatMap((finding) => {
    const review = reviews.get(finding.id);
    if (!review) return [];
    return [{
      findingId: finding.id,
      title: clip(finding.title, 160),
      verdict: review.verdict,
      ...(review.reason ? { reason: review.reason } : {}),
      ...(review.note?.trim() ? { note: review.note.trim() } : {}),
    }];
  });
  const reviewById = new Map(criticReviews.map((review) => [review.findingId, review]));
  const onPage = active.filter((finding) => finding.lever !== 'off-site');
  const findings = onPage.map((finding) => {
    const located = locateAnchorSection(sections, staticSections, finding);
    if (!located.ok) throw new AgentAuditImportError('Anchor section could not be resolved.', 400, 'agent_audit_forged');
    return toPageFinding(finding, located.section, reviewById.get(finding.id), uiLanguage);
  });

  // Summarize forensics in memory before any disk write so a malformed payload never leaves orphan files.
  const summarizedForensics = {
    target: summarizeForensics(audit.targetForensics),
    winners: audit.winnerForensics.map(summarizeForensics),
    checkedUrls: [...new Set([audit.targetForensics.url, ...audit.winnerForensics.map((page) => page.url)])],
  };
  const auditId = `pa-${randomUUID().slice(0, 8)}`;
  const humanSummary = audit.deliverables.humanSummary.map((line) => clip(line, 300));
  const nowIso = new Date().toISOString();
  const previousShipped = latest?.shippedRecords ?? [];
  const artifactFile = writeAgentAuditFile(projectId, auditId, audit);
  const contentSnapshotFile =
    copy && copy.source !== 'repo' ? writeAuditContentSnapshot(projectId, auditId, copy.markdown) : null;
  const record: PageAuditRecord = {
    id: auditId,
    projectId,
    targetAssetId: target.assetId,
    targetLabel: target.label,
    targetUrl: target.publicUrl ?? null,
    localFilePath: target.localFilePath ?? null,
    targetKind: target.targetKind,
    targetLanguage,
    uiLanguage,
    shardStats: {
      totalAnswers: answers.length,
      chatgptAnswers: answers.filter((a) => a.engine === 'chatgpt').length,
      googleAnswers: answers.filter((a) => a.engine === 'google').length,
      shardCount: 0,
    },
    signalSheet: latest?.signalSheet ?? {
      dominantCategory: '',
      platformDifferences: { chatgpt: '', google: '' },
      topCompetitorAngles: [],
      mustAnswerCriteria: [],
      summary: humanSummary.join(' '),
    },
    ...(copy ? { contentSource: copy.source } : {}),
    ...(contentSnapshotFile ? { contentSnapshotFile } : {}),
    findings,
    progress: [],
    ...(previousShipped.length ? { shippedRecords: previousShipped } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
    forensics: summarizedForensics,
    criticStatus: 'ok',
    ...(criticReviews.length ? { criticReviews } : {}),
    origin: 'coding_agent',
    artifactFile,
    humanSummary,
    ...(key ? { idempotencyKey: key } : {}),
  };
  const saved = saveLatestPageAudit(projectId, record);
  const counts = {
    findings: findings.length,
    dropped: audit.findings.length - active.length,
    offSite: active.length - onPage.length,
  };
  if (key) {
    appendIdempotencyLedger(projectId, { key, targetAssetId: target.assetId, digest, auditId, artifactFile, counts });
  }
  rebindActionBoardPageDiff(projectId, saved);
  return { duplicate: false, auditId, artifactFile, pageAudit: saved, counts };
}
