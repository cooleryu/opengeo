/**
 * App-side entry to the audit core shared with the standalone skill.
 *
 * The skill folder (`plugin/skills/ai-search-visibility-check/`) is the single source of truth:
 * the app imports the same pure, dependency-free modules that the skill's `opengeo-audit.mjs` CLI
 * runs, and their JSDoc types are re-exported here, so a lesson learned in a client audit is one
 * edit that both sides pick up. Only this file knows the relative path into the skill folder.
 */

import type {
  ForensicsCoverage as SummaryCoverage,
  ForensicsFlag as SummaryFlag,
  PageForensicsResult as SummarySource,
} from '../../../../plugin/skills/ai-search-visibility-check/scripts/page-forensics.mjs';

export {
  analyzePage,
  FORENSICS_FLAG_CODES,
  hasStaticPricePlaceholder,
  pageUrlKey,
} from '../../../../plugin/skills/ai-search-visibility-check/scripts/page-forensics.mjs';
export type {
  AnalyzePageInput,
  EntityMention,
  EntityMentionContext,
  ForensicsCoverage,
  ForensicsFlag,
  ForensicsFlagCode,
  HreflangLink,
  PageForensicsResult,
  PageHead,
} from '../../../../plugin/skills/ai-search-visibility-check/scripts/page-forensics.mjs';

export {
  AUDIT_ASSERTION_CHECKS,
  AUDIT_ENGINES,
  AUDIT_EVIDENCE_KINDS,
  AUDIT_LEVERS,
  AUDIT_ORIGINS,
  AUDIT_SCHEMA_VERSION,
  CRITIC_REASONS,
  CRITIC_VERDICTS,
  DEFAULT_BRIEF_LABELS,
  DEFAULT_RETEST_AFTER_DAYS,
  renderAuditBrief,
  validateAudit,
} from '../../../../plugin/skills/ai-search-visibility-check/scripts/audit-report.mjs';
export type {
  AuditAssertion,
  AuditAssertionCheck,
  AuditBriefLabels,
  AuditDeliverables,
  AuditEngine,
  AuditEvidence,
  AuditEvidenceKind,
  AuditFile,
  AuditFinding,
  AuditLever,
  AuditOrigin,
  AuditProvenance,
  AuditValidation,
  CriticReason,
  CriticReview,
  CriticVerdict,
} from '../../../../plugin/skills/ai-search-visibility-check/scripts/audit-report.mjs';

/** File name of the critic checklist, read with `readSharedSkillReference()` from `../agent-files`. */
export const AUDIT_CRITIC_REFERENCE = 'critic.md';

/** A page check cut down to what a reviewer compares across pages; small enough to store and prompt. */
export interface ForensicsSummary {
  url: string;
  title: string;
  h1: string[];
  jsonLdTypes: string[];
  wordCount: { static: number; rendered: number | null };
  flags: SummaryFlag[];
  coverage: SummaryCoverage;
}

export function summarizeForensics(result: SummarySource): ForensicsSummary {
  return {
    url: result.url,
    title: result.head.title,
    h1: result.h1,
    jsonLdTypes: result.jsonLdTypes,
    wordCount: result.wordCount,
    flags: result.flags,
    coverage: result.coverage,
  };
}
