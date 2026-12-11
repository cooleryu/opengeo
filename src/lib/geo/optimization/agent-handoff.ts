import type { PageAuditCriticReview } from './page-audit-critic';
import type { PageAuditRecord } from './page-audit';
import { buildResolvedAfterBlock } from './page-audit-patch';
import { pageUrlKey, renderAuditBrief, type AuditEvidence, type AuditFile, type AuditFinding, type CriticReview } from './shared-audit';

/**
 * Builds the copyable prompt that hands a page audit to an external coding agent using the
 * ai-search-visibility-check skill and submits verified results back to the local OpenGEO app.
 */

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Findings the review removed, with their reasons; they never reach the edit list. */
export function droppedReviews(audit: PageAuditRecord | null): PageAuditCriticReview[] {
  return (audit?.criticReviews ?? []).filter((review) => review.verdict === 'drop');
}

/** True when `audit` belongs to the given target (never mixes another page's assetId or findings). */
export function auditMatchesTarget(
  target: { assetId?: string | null; url?: string | null; label?: string | null },
  audit: PageAuditRecord | null,
): boolean {
  if (!audit) return false;
  if (target.assetId) return audit.targetAssetId === target.assetId;
  const tUrl = pageUrlKey(target.url);
  const aUrl = pageUrlKey(audit.targetUrl);
  if (tUrl && aUrl) return tUrl === aUrl;
  return Boolean(target.label && audit.targetLabel === target.label);
}

/** Maps a saved PageAuditRecord to the shared brief shape, preserving real recorded evidence. */
export function pageAuditToBriefInput(audit: PageAuditRecord): AuditFile {
  const where = audit.targetUrl || audit.localFilePath || audit.targetLabel;
  const open = audit.findings.filter((finding) => finding.status === 'open');
  const findings: AuditFinding[] = open.map((finding) => {
    const evidence: AuditEvidence[] = [];
    if (finding.whyAiMissed.trim()) {
      evidence.push({ kind: 'answer_quote', source: finding.citedEngines.join(' / ') || 'AI answers', text: finding.whyAiMissed });
    }
    if (finding.codebaseFact.trim()) {
      evidence.push({ kind: 'page_quote', source: where, text: finding.codebaseFact });
    }
    if (!evidence.length && finding.anchorQuote.trim()) {
      evidence.push({ kind: 'page_quote', source: where, text: finding.anchorQuote });
    }
    return {
      id: finding.id,
      title: finding.title,
      targetUrl: where,
      anchorQuote: finding.anchorQuote,
      lever: finding.lever ?? 'on-page',
      engines: finding.citedEngines,
      evidence,
      fix: finding.patchPreview
        ? { before: finding.patchPreview.beforeExcerpt, after: buildResolvedAfterBlock(finding.patchPreview) }
        : { before: '', after: `Not drafted yet. Direction: ${finding.suggestedDirection}` },
      assert: [],
    };
  });
  const reviews: CriticReview[] = open.flatMap((finding) =>
    finding.review
      ? [{ findingId: finding.id, verdict: finding.review.verdict, reason: (finding.review.reason ?? null) as CriticReview['reason'], note: finding.review.note ?? '' }]
      : [],
  );
  for (const review of droppedReviews(audit)) {
    findings.push({ id: review.findingId, title: review.title, targetUrl: where, anchorQuote: '', lever: 'on-page', engines: [], evidence: [], fix: { before: '', after: '' }, assert: [] });
    reviews.push({ findingId: review.findingId, verdict: 'drop', reason: (review.reason ?? null) as CriticReview['reason'], note: review.note ?? '' });
  }
  return {
    schemaVersion: 1,
    targetForensics: undefined as unknown as AuditFile['targetForensics'],
    winnerForensics: [],
    findings,
    criticReviews: reviews,
    deliverables: { humanSummary: audit.humanSummary ?? [] },
    provenance: { origin: audit.origin === 'coding_agent' ? 'coding_agent' : 'app', createdAt: audit.createdAt },
  };
}

export interface AgentHandoffInput {
  projectId: string;
  targetAssetId?: string | null;
  targetLabel: string;
  targetUrl?: string | null;
  targetKind?: 'repo_doc' | 'live_web' | null;
  localFilePath?: string | null;
  audit: PageAuditRecord | null;
}

export function buildAgentHandoffPrompt({
  projectId,
  targetAssetId,
  targetLabel,
  targetUrl,
  targetKind,
  localFilePath,
  audit,
}: AgentHandoffInput): string {
  const sameTarget = auditMatchesTarget({ assetId: targetAssetId, url: targetUrl, label: targetLabel }, audit);
  const assetId = targetAssetId || (sameTarget ? audit?.targetAssetId : '') || '';
  const pageUrl = targetUrl || (sameTarget ? audit?.targetUrl : '') || '';
  const repoPath = localFilePath || (sameTarget ? audit?.localFilePath : '') || '';
  const isLocalOnlyRepo = !pageUrl && ((targetKind || (sameTarget ? audit?.targetKind : null)) === 'repo_doc' || Boolean(repoPath));
  const project = shellQuote(projectId);
  const asset = assetId ? ` --asset ${shellQuote(assetId)}` : '';
  const cli = 'node <skill-dir>/scripts/opengeo-audit.mjs';
  const lines = [
    '# OpenGEO page audit handoff',
    '',
    `- projectId: ${projectId}`,
    `- targetAssetId: ${assetId || 'not set (the context lists every page)'}`,
    `- baseAuditId: ${audit?.id ?? 'null'}`,
    `- Page: ${targetLabel}${pageUrl ? ` (${pageUrl})` : repoPath ? ` (${repoPath})` : ''}`,
    ...(sameTarget && audit?.origin === 'coding_agent' && audit.artifactFile
      ? [`- Previous full agent audit sidecar: ${audit.artifactFile}`]
      : []),
    '',
    'Use the ai-search-visibility-check skill. `<skill-dir>` is the folder that holds its installed `SKILL.md`.',
    '',
    '0. Create a private temporary workspace for this run:',
    '   WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/opengeo-audit.XXXXXX")" && chmod 700 "$WORKDIR"',
    '1. Pull the full evidence (saved AI answers, target metadata, baseAuditId):',
    `   ${cli} context --project ${project}${asset} --out "$WORKDIR/context.json"`,
    ...(isLocalOnlyRepo
      ? [
          `2. Read the local document directly (${repoPath || targetLabel}) and run page checks on up to 3 rival URLs the answers cited:`,
          `   ${cli} page --url <rival URL> --cdp-url auto --out "$WORKDIR/rival-1.json"`,
        ]
      : [
          '2. Check the target page and up to 3 rival pages the answers cited:',
          `   ${cli} page --url ${pageUrl ? shellQuote(pageUrl) : '<target URL>'} --cdp-url auto --out "$WORKDIR/target.json"`,
        ]),
    '3. Draft findings into "$WORKDIR/audit.json" (schemaVersion 1). Set provenance.baseAuditId to the context\'s baseAuditId (or null when none exists) and give provenance.idempotencyKey a stable value. Copy anchorQuote verbatim from the target page and answer_quote evidence verbatim from measuredAnswers.',
    '4. Run a zero-context critic pass with references/critic.md: give a fresh subagent only the checklist, the audit file, the context file and the list of checked URLs, never your notes.',
    '5. Validate, then send it back:',
    `   ${cli} report --file "$WORKDIR/audit.json" --format md`,
    `   ${cli} submit --project ${project}${asset} --file "$WORKDIR/audit.json"`,
  ];
  const hasFindings = sameTarget && audit && (audit.findings.some((f) => f.status === 'open') || droppedReviews(audit).length > 0);
  if (hasFindings && audit) {
    lines.push(
      '',
      'The latest check of this page found the following. Re-verify each point against the evidence before keeping it.',
      ...(audit.origin === 'coding_agent' && audit.artifactFile
        ? [`(Full prior evidence, before/after blocks, and assertions are stored in project sidecar \`${audit.artifactFile}\`.)`]
        : []),
      '',
      renderAuditBrief(pageAuditToBriefInput(audit)).trim(),
    );
  }
  return `${lines.join('\n')}\n`;
}
