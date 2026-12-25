/**
 * The audit file contract (audit.json, schemaVersion 1) and its dual-track Markdown brief.
 *
 * Pure module: the standalone skill validates and renders audits with it through
 * `opengeo-audit.mjs report`. No I/O, no `process` access, no dependencies and no
 * top-level side effects.
 */

import { FORENSICS_FLAG_CODES, isSharedPlatformHost, pageUrlKey } from './page-forensics.mjs';
import { assertionValuesFor } from './site-check.mjs';

/**
 * @typedef {import('./page-forensics.mjs').PageForensicsResult} PageForensicsResult
 * @typedef {'placebo' | 'on-page' | 'off-site'} AuditLever
 * @typedef {'chatgpt' | 'google'} AuditEngine
 * @typedef {'answer_quote' | 'page_quote' | 'forensics_flag'} AuditEvidenceKind
 * @typedef {{ kind: AuditEvidenceKind, source: string, text: string }} AuditEvidence
 * @typedef {'readiness_pass' | 'flag_absent' | 'flag_present' | 'jsonld_type_present' | 'h1_includes' | 'static_price_includes'} AuditAssertionCheck
 * @typedef {{ check: AuditAssertionCheck, value: string, url?: string }} AuditAssertion
 * @typedef {{
 *   id: string,
 *   title: string,
 *   targetUrl: string,
 *   anchorQuote: string,
 *   lever: AuditLever,
 *   engines: AuditEngine[],
 *   evidence: AuditEvidence[],
 *   fix: { before: string, after: string },
 *   assert: AuditAssertion[],
 * }} AuditFinding
 * @typedef {'keep' | 'revise' | 'drop'} CriticVerdict
 * @typedef {'false_negative' | 'double_standard' | 'self_defeating' | 'lever_overclaim' | 'unsupported' | 'change_safety'} CriticReason
 * @typedef {{ findingId: string, verdict: CriticVerdict, reason?: CriticReason | null, note: string }} CriticReview
 * @typedef {{ humanSummary: string[], retestAfterDays?: number, fixBriefMarkdown?: string }} AuditDeliverables
 * @typedef {'app' | 'coding_agent'} AuditOrigin
 * @typedef {{ origin: AuditOrigin, skillVersion?: string, createdAt: string, idempotencyKey?: string, baseAuditId?: string | null }} AuditProvenance
 * @typedef {{
 *   schemaVersion: 1,
 *   targetForensics: PageForensicsResult,
 *   winnerForensics: PageForensicsResult[],
 *   findings: AuditFinding[],
 *   criticReviews: CriticReview[],
 *   deliverables: AuditDeliverables,
 *   provenance: AuditProvenance,
 * }} AuditFile
 * @typedef {{ ok: boolean, errors: string[] }} AuditValidation
 * @typedef {{
 *   title: string, humanTrack: string, retestOn: string, agentTrack: string, agentIntro: string,
 *   noFixes: string, target: string, lever: string, engines: string, anchor: string, evidence: string,
 *   reviewNote: string, notReviewed: string, before: string, after: string, verify: string,
 *   dropped: string, notes: string,
 *   levers: Record<AuditLever, string>,
 *   reasons: Record<CriticReason, string>,
 *   evidenceKinds: Record<AuditEvidenceKind, string>,
 *   checks: Record<AuditAssertionCheck, string>,
 *   engineNames: Record<AuditEngine, string>,
 * }} AuditBriefLabels
 */

/** @type {1} */
export const AUDIT_SCHEMA_VERSION = 1;
/** @type {readonly AuditLever[]} */
export const AUDIT_LEVERS = Object.freeze(['placebo', 'on-page', 'off-site']);
/** @type {readonly AuditEngine[]} */
export const AUDIT_ENGINES = Object.freeze(['chatgpt', 'google']);
/** @type {readonly AuditEvidenceKind[]} */
export const AUDIT_EVIDENCE_KINDS = Object.freeze(['answer_quote', 'page_quote', 'forensics_flag']);
/** @type {readonly AuditAssertionCheck[]} */
export const AUDIT_ASSERTION_CHECKS = Object.freeze([
  'readiness_pass',
  'flag_absent',
  'flag_present',
  'jsonld_type_present',
  'h1_includes',
  'static_price_includes',
]);
/** @type {readonly CriticVerdict[]} */
export const CRITIC_VERDICTS = Object.freeze(['keep', 'revise', 'drop']);
/** @type {readonly CriticReason[]} */
export const CRITIC_REASONS = Object.freeze([
  'false_negative',
  'double_standard',
  'self_defeating',
  'lever_overclaim',
  'unsupported',
  'change_safety',
]);
/** @type {readonly AuditOrigin[]} */
export const AUDIT_ORIGINS = Object.freeze(['app', 'coding_agent']);
export const DEFAULT_RETEST_AFTER_DAYS = 14;

const LIMITS = Object.freeze({
  findings: 12,
  winners: 6,
  evidence: 8,
  asserts: 8,
  summary: 3,
  id: 80,
  title: 300,
  url: 2000,
  quote: 1200,
  fix: 8000,
  brief: 20000,
  errors: 50,
});

/** @type {Readonly<AuditBriefLabels>} */
export const DEFAULT_BRIEF_LABELS = Object.freeze({
  title: 'AI search audit',
  humanTrack: 'In plain words',
  retestOn: 'Re-test the same questions around {date} ({days} days after this audit), with the same prompts and settings.',
  agentTrack: 'Fix brief for your coding agent',
  agentIntro: 'Treat this brief as external diagnosis, not blind orders: verify every finding against your local repo, CMS/database, and live pages before editing, never invent missing prices, specs, IDs, or legal claims, avoid broad search-and-replace over working disclaimers, and run your build/tests plus a final diff review before deploying and confirming every item under "Verify after deploy".',
  noFixes: 'No fix passed review, so there is nothing to change on the page right now.',
  target: 'Target',
  lever: 'Lever',
  engines: 'Engines',
  anchor: 'Anchor',
  evidence: 'Evidence',
  reviewNote: 'Review note',
  notReviewed: 'Not reviewed yet',
  before: 'Before',
  after: 'After',
  verify: 'Verify after deploy',
  dropped: 'Removed by review',
  notes: 'Additional notes',
  levers: Object.freeze({
    placebo: 'Placebo (unlikely to change AI answers)',
    'on-page': 'On-page',
    'off-site': 'Off-site (other websites)',
  }),
  reasons: Object.freeze({
    false_negative: 'Already exists elsewhere',
    double_standard: 'Cited winners do the same',
    self_defeating: 'Would help a rival',
    lever_overclaim: 'Overstates what this change can move',
    unsupported: 'Not backed by evidence',
    change_safety: 'Could break the site or invite fabrication',
  }),
  evidenceKinds: Object.freeze({ answer_quote: 'AI answer', page_quote: 'Page text', forensics_flag: 'Page check' }),
  checks: Object.freeze({
    readiness_pass: 'Readiness check `{value}` passes',
    flag_absent: 'Page check no longer reports `{value}`',
    flag_present: 'Page check reports `{value}`',
    jsonld_type_present: 'Structured data includes `{value}`',
    h1_includes: 'Main heading includes "{value}"',
    static_price_includes: 'Static HTML prices include "{value}"',
  }),
  engineNames: Object.freeze({ chatgpt: 'ChatGPT', google: 'Google' }),
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isText(value, max, { allowEmpty = false } = {}) {
  return typeof value === 'string' && value.length <= max && (allowEmpty || value.trim().length > 0);
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function clip(value, max) {
  const text = oneLine(value);
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

const SAFE_FINDING_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isStringArray(value, maxItems, maxChars) {
  return (
    Array.isArray(value) &&
    value.length <= maxItems &&
    value.every((item) => typeof item === 'string' && item.length <= maxChars)
  );
}

/** Validates page-check fields consumed by importers and records detected vs unknown flag codes per page. */
function checkForensics(page, path, fail, flagsByPage) {
  if (!isObject(page)) {
    fail(path, 'must be a page check result object');
    return;
  }
  if (!isText(page.url, LIMITS.url)) fail(`${path}.url`, 'must be a non-empty URL string');
  if (!isObject(page.head)) {
    fail(`${path}.head`, 'must be an object with title');
  } else {
    if (typeof page.head.title !== 'string' || page.head.title.length > 500) {
      fail(`${path}.head.title`, 'must be a string');
    }
    for (const key of ['metaDescription', 'canonical', 'robots']) {
      if (page.head[key] !== undefined && (typeof page.head[key] !== 'string' || page.head[key].length > LIMITS.url)) {
        fail(`${path}.head.${key}`, 'must be a string when present');
      }
    }
    if (
      page.head.hreflang !== undefined &&
      (!Array.isArray(page.head.hreflang) ||
        page.head.hreflang.some((item) => !isObject(item) || typeof item.lang !== 'string' || typeof item.href !== 'string'))
    ) {
      fail(`${path}.head.hreflang`, 'must be an array of { lang, href } when present');
    }
  }
  if (!isStringArray(page.h1, 20, 300)) fail(`${path}.h1`, 'must be an array of strings');
  if (!isStringArray(page.jsonLdTypes, 50, 120)) fail(`${path}.jsonLdTypes`, 'must be an array of strings');
  if (
    !isObject(page.wordCount) ||
    typeof page.wordCount.static !== 'number' ||
    !Number.isFinite(page.wordCount.static) ||
    page.wordCount.static < 0 ||
    (page.wordCount.rendered !== null &&
      (typeof page.wordCount.rendered !== 'number' || !Number.isFinite(page.wordCount.rendered) || page.wordCount.rendered < 0))
  ) {
    fail(`${path}.wordCount`, 'must be { static: number, rendered: number | null }');
  }
  if (
    !isObject(page.coverage) ||
    typeof page.coverage.renderedAvailable !== 'boolean' ||
    typeof page.coverage.truncated !== 'boolean' ||
    typeof page.coverage.blocked !== 'boolean' ||
    (page.coverage.structureSource !== 'static' && page.coverage.structureSource !== 'rendered')
  ) {
    fail(`${path}.coverage`, 'must include renderedAvailable, truncated, blocked booleans and structureSource');
  }
  if (!Array.isArray(page.flags)) {
    fail(`${path}.flags`, 'must be an array');
    return;
  }
  const key = pageUrlKey(page.url);
  const entry = flagsByPage.get(key) ?? { detected: new Set(), unknown: new Set() };
  page.flags.forEach((item, index) => {
    if (!isObject(item) || !FORENSICS_FLAG_CODES.includes(item.code)) {
      fail(`${path}.flags[${index}].code`, `must be one of ${FORENSICS_FLAG_CODES.join(', ')}`);
    } else if (item.status !== 'detected' && item.status !== 'unknown') {
      fail(`${path}.flags[${index}].status`, 'must be detected or unknown');
    } else {
      entry[item.status].add(item.code);
    }
  });
  if (key) flagsByPage.set(key, entry);
}

function checkFinding(finding, path, fail, flagsByPage, confirmedEvidence) {
  if (!isObject(finding)) {
    fail(path, 'must be an object');
    return;
  }
  if (!isText(finding.id, LIMITS.id) || !SAFE_FINDING_ID_RE.test(finding.id) || finding.id.includes('..')) {
    fail(`${path}.id`, `must match ${SAFE_FINDING_ID_RE} (no ".." or path separators) and be at most ${LIMITS.id} characters`);
  }
  if (!isText(finding.title, LIMITS.title)) fail(`${path}.title`, 'must be a non-empty one-line summary');
  if (!isText(finding.targetUrl, LIMITS.url)) fail(`${path}.targetUrl`, 'must be a non-empty URL or file path');
  if (!AUDIT_LEVERS.includes(finding.lever)) fail(`${path}.lever`, `must be one of ${AUDIT_LEVERS.join(', ')}`);
  const offSite = finding.lever === 'off-site';
  if (!isText(finding.anchorQuote, LIMITS.quote, { allowEmpty: offSite })) {
    fail(`${path}.anchorQuote`, 'must quote the target page (it may be empty only for off-site findings)');
  }
  if (
    !Array.isArray(finding.engines) ||
    !finding.engines.length ||
    finding.engines.some((engine) => !AUDIT_ENGINES.includes(engine))
  ) {
    fail(`${path}.engines`, `must list one or more of ${AUDIT_ENGINES.join(', ')}`);
  }
  let hasConfirmed = false;
  if (!Array.isArray(finding.evidence) || !finding.evidence.length || finding.evidence.length > LIMITS.evidence) {
    fail(`${path}.evidence`, `must hold 1 to ${LIMITS.evidence} items`);
  } else {
    finding.evidence.forEach((item, index) => {
      const at = `${path}.evidence[${index}]`;
      if (!isObject(item) || !AUDIT_EVIDENCE_KINDS.includes(item.kind)) {
        fail(`${at}.kind`, `must be one of ${AUDIT_EVIDENCE_KINDS.join(', ')}`);
        return;
      }
      if (!isText(item.source, LIMITS.url)) fail(`${at}.source`, 'must name where the evidence came from');
      if (!isText(item.text, LIMITS.quote)) fail(`${at}.text`, 'must be non-empty');
      if (item.kind === 'forensics_flag') {
        const pageFlags = flagsByPage.get(pageUrlKey(item.source));
        const detected = Boolean(pageFlags?.detected.has(item.text));
        const unknown = Boolean(pageFlags?.unknown.has(item.text));
        if (!detected && !unknown) {
          fail(`${at}`, `cites flag "${item.text}", which the page check for ${item.source} did not report`);
        } else if (detected) {
          hasConfirmed = true;
        }
      } else {
        hasConfirmed = true;
      }
    });
  }
  if (typeof finding.id === 'string') confirmedEvidence.set(finding.id, hasConfirmed);
  if (!isObject(finding.fix)) {
    fail(`${path}.fix`, 'must be an object with before and after');
  } else {
    if (!isText(finding.fix.before, LIMITS.fix, { allowEmpty: true })) fail(`${path}.fix.before`, 'must be a string');
    if (!isText(finding.fix.after, LIMITS.fix)) fail(`${path}.fix.after`, 'must be the exact new text');
  }
  if (!Array.isArray(finding.assert) || finding.assert.length > LIMITS.asserts || (!offSite && !finding.assert.length)) {
    fail(`${path}.assert`, `must hold 1 to ${LIMITS.asserts} checks (it may be empty only for off-site findings)`);
  } else {
    finding.assert.forEach((item, index) => {
      const at = `${path}.assert[${index}]`;
      if (!isObject(item) || !AUDIT_ASSERTION_CHECKS.includes(item.check)) {
        fail(`${at}.check`, `must be one of ${AUDIT_ASSERTION_CHECKS.join(', ')}`);
        return;
      }
      const allowedValues = assertionValuesFor(item.check);
      if (allowedValues && !allowedValues.includes(item.value)) {
        fail(`${at}.value`, `must be one of ${allowedValues.join(', ')} for ${item.check}`);
      } else if (!isText(item.value, 300)) {
        fail(`${at}.value`, 'must be non-empty');
      }
      if (item.url !== undefined && !isText(item.url, LIMITS.url)) fail(`${at}.url`, 'must be a URL string when present');
    });
  }
}

function checkReviews(reviews, findingIds, fail) {
  if (!Array.isArray(reviews)) {
    fail('criticReviews', 'must be an array');
    return;
  }
  const reviewed = new Map();
  reviews.forEach((review, index) => {
    const path = `criticReviews[${index}]`;
    if (!isObject(review)) {
      fail(path, 'must be an object');
      return;
    }
    if (!findingIds.has(review.findingId)) fail(`${path}.findingId`, 'must match a finding id');
    if (!CRITIC_VERDICTS.includes(review.verdict)) fail(`${path}.verdict`, `must be one of ${CRITIC_VERDICTS.join(', ')}`);
    if (review.verdict === 'keep') {
      if (review.reason !== undefined && review.reason !== null && review.reason !== '') {
        fail(`${path}.reason`, 'must be empty when the verdict is keep');
      }
    } else if (!CRITIC_REASONS.includes(review.reason)) {
      fail(`${path}.reason`, `must be one of ${CRITIC_REASONS.join(', ')}`);
    }
    const needsNote = review.verdict === 'revise' || review.verdict === 'drop';
    if (!isText(review.note, LIMITS.quote, { allowEmpty: !needsNote })) {
      fail(`${path}.note`, needsNote ? 'must explain the verdict' : 'must be a string');
    }
    reviewed.set(review.findingId, (reviewed.get(review.findingId) ?? 0) + 1);
  });
  for (const id of findingIds) {
    const count = reviewed.get(id) ?? 0;
    if (count !== 1) fail('criticReviews', `must review finding "${id}" exactly once (found ${count})`);
  }
}

function checkDeliverables(deliverables, fail) {
  if (!isObject(deliverables)) {
    fail('deliverables', 'must be an object');
    return;
  }
  const summary = deliverables.humanSummary;
  if (
    !Array.isArray(summary) ||
    summary.length < 1 ||
    summary.length > LIMITS.summary ||
    summary.some((item) => !isText(item, LIMITS.title))
  ) {
    fail('deliverables.humanSummary', `must hold 1 to ${LIMITS.summary} plain-language sentences`);
  }
  const days = deliverables.retestAfterDays;
  if (days !== undefined && !(Number.isInteger(days) && days >= 1 && days <= 90)) {
    fail('deliverables.retestAfterDays', 'must be a whole number of days from 1 to 90');
  }
  if (deliverables.fixBriefMarkdown !== undefined && !isText(deliverables.fixBriefMarkdown, LIMITS.brief, { allowEmpty: true })) {
    fail('deliverables.fixBriefMarkdown', `must be a string of at most ${LIMITS.brief} characters`);
  }
}

function checkProvenance(provenance, fail) {
  if (!isObject(provenance)) {
    fail('provenance', 'must be an object');
    return;
  }
  if (!AUDIT_ORIGINS.includes(provenance.origin)) fail('provenance.origin', `must be one of ${AUDIT_ORIGINS.join(', ')}`);
  if (typeof provenance.createdAt !== 'string' || !Number.isFinite(Date.parse(provenance.createdAt))) {
    fail('provenance.createdAt', 'must be an ISO date-time');
  }
  const optional = { skillVersion: 40, idempotencyKey: 200 };
  for (const [key, max] of Object.entries(optional)) {
    if (provenance[key] !== undefined && !isText(provenance[key], max)) {
      fail(`provenance.${key}`, `must be a non-empty string of at most ${max} characters`);
    }
  }
  if (provenance.baseAuditId !== undefined && provenance.baseAuditId !== null && !isText(provenance.baseAuditId, 120)) {
    fail('provenance.baseAuditId', 'must be null or a non-empty string of at most 120 characters');
  }
}

const DOMAIN_LIKE_RE = /^(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#].*)?$/i;
const HTML_HREF_URL_RE = /<a\b[^>]*?\bhref\s*=\s*(?:"(https?:\/\/[^"\s>]+)"|'(https?:\/\/[^'\s>]+)'|(https?:\/\/[^\s"'<>]+))/gi;
const MD_LINK_URL_RE = /(?<!!)\[[^\]]*\]\(\s*(https?:\/\/[^)\s"']+)/gi;

function normalizeDomainHost(value) {
  const clean = oneLine(value);
  if (!clean || !DOMAIN_LIKE_RE.test(clean)) return '';
  try {
    const parsed = new URL(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
    return host.includes('.') ? host : '';
  } catch {
    return '';
  }
}

function hostMatchesDomain(host, domain) {
  return Boolean(host && domain) && (host === domain || host.endsWith(`.${domain}`));
}

const SECOND_LEVEL_CCTLD_LABELS = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob', 'nic']);

function toRegistrableHost(host) {
  const labels = String(host ?? '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const tld = labels[labels.length - 1];
  const sld = labels[labels.length - 2];
  if (tld.length === 2 && SECOND_LEVEL_CCTLD_LABELS.has(sld)) return labels.slice(-3).join('.');
  return labels.slice(-2).join('.');
}

function collectDirectRivalDomains(audit, extraRivals = []) {
  const rawTargetHost = normalizeDomainHost(audit?.targetForensics?.url);
  const targetHost = rawTargetHost && !isSharedPlatformHost(rawTargetHost) ? toRegistrableHost(rawTargetHost) : rawTargetHost;
  const candidates = [
    ...(Array.isArray(audit?.winnerForensics) ? audit.winnerForensics.map((page) => page?.url) : []),
    ...(Array.isArray(audit?.targetForensics?.entityMentions)
      ? audit.targetForensics.entityMentions.filter((item) => item?.role === 'rival').map((item) => item?.name)
      : []),
    ...(Array.isArray(extraRivals) ? extraRivals : []),
  ];
  const seen = new Set();
  const out = [];
  for (const raw of candidates) {
    const rawHost = normalizeDomainHost(raw);
    if (!rawHost || isSharedPlatformHost(rawHost)) continue;
    const host = toRegistrableHost(rawHost);
    if (!host || seen.has(host) || isSharedPlatformHost(host)) continue;
    if (targetHost && (hostMatchesDomain(host, targetHost) || hostMatchesDomain(targetHost, host))) continue;
    seen.add(host);
    out.push(host);
  }
  return out;
}

function extractOutboundLinkHosts(snippet) {
  const text = String(snippet ?? '');
  const hosts = new Set();
  if (!text) return hosts;
  for (const match of text.matchAll(HTML_HREF_URL_RE)) {
    const host = normalizeDomainHost(match[1] ?? match[2] ?? match[3] ?? '');
    if (host) hosts.add(host);
  }
  for (const match of text.matchAll(MD_LINK_URL_RE)) {
    const host = normalizeDomainHost(match[1] ?? '');
    if (host) hosts.add(host);
  }
  return hosts;
}

/**
 * Checks an audit file against schemaVersion 1. Every finding needs exactly one critic review,
 * evidence may only cite page-check flags that the attached page checks reported, and active
 * on-page/repo fixes must never add outbound links to direct rival domains.
 * @param {unknown} audit
 * @param {{ rivalDomains?: string[] }} [options]
 * @returns {AuditValidation}
 */
export function validateAudit(audit, options = {}) {
  const errors = [];
  const fail = (path, message) => errors.push(`${path} ${message}`);
  if (!isObject(audit)) return { ok: false, errors: ['audit must be a JSON object'] };
  if (audit.schemaVersion !== AUDIT_SCHEMA_VERSION) fail('schemaVersion', `must be ${AUDIT_SCHEMA_VERSION}`);

  const flagsByPage = new Map();
  checkForensics(audit.targetForensics, 'targetForensics', fail, flagsByPage);
  if (!Array.isArray(audit.winnerForensics) || audit.winnerForensics.length > LIMITS.winners) {
    fail('winnerForensics', `must be an array of at most ${LIMITS.winners} page checks`);
  } else {
    audit.winnerForensics.forEach((page, index) => checkForensics(page, `winnerForensics[${index}]`, fail, flagsByPage));
  }

  const findingIds = new Set();
  const confirmedEvidence = new Map();
  if (!Array.isArray(audit.findings) || audit.findings.length > LIMITS.findings) {
    fail('findings', `must be an array of at most ${LIMITS.findings} findings`);
  } else {
    audit.findings.forEach((finding, index) => {
      checkFinding(finding, `findings[${index}]`, fail, flagsByPage, confirmedEvidence);
      if (!isObject(finding) || typeof finding.id !== 'string') return;
      if (findingIds.has(finding.id)) fail(`findings[${index}].id`, `duplicates "${finding.id}"`);
      findingIds.add(finding.id);
    });
  }
  checkReviews(audit.criticReviews, findingIds, fail);
  if (Array.isArray(audit.criticReviews)) {
    const verdicts = new Map();
    for (const review of audit.criticReviews) {
      if (!isObject(review) || !findingIds.has(review.findingId)) continue;
      verdicts.set(review.findingId, review.verdict);
      if (review.verdict !== 'drop' && confirmedEvidence.get(review.findingId) === false) {
        fail(
          `findings["${review.findingId}"].evidence`,
          'cannot be kept or revised when every cited evidence item is an unknown forensics flag',
        );
      }
    }
    const directRivalDomains = collectDirectRivalDomains(audit, options?.rivalDomains);
    if (directRivalDomains.length && Array.isArray(audit.findings)) {
      for (const finding of audit.findings) {
        if (!isObject(finding) || typeof finding.id !== 'string') continue;
        if (verdicts.get(finding.id) === 'drop') continue;
        if (finding.lever !== 'on-page' && finding.lever !== 'placebo') continue;
        const beforeHosts = extractOutboundLinkHosts(finding.fix?.before);
        const afterHosts = extractOutboundLinkHosts(finding.fix?.after);
        const reportedRivals = new Set();
        for (const host of afterHosts) {
          const rivalDomain = directRivalDomains.find((domain) => hostMatchesDomain(host, domain));
          if (!rivalDomain || reportedRivals.has(rivalDomain)) continue;
          const alreadyLinked = [...beforeHosts].some((prevHost) => hostMatchesDomain(prevHost, rivalDomain));
          if (!alreadyLinked) {
            reportedRivals.add(rivalDomain);
            fail(
              `findings["${finding.id}"].fix.after`,
              `must not add an outbound link to direct rival domain "${rivalDomain}"`,
            );
          }
        }
      }
    }
  }
  checkDeliverables(audit.deliverables, fail);
  checkProvenance(audit.provenance, fail);
  return { ok: errors.length === 0, errors: errors.slice(0, LIMITS.errors) };
}

function mergeLabels(labels) {
  const base = DEFAULT_BRIEF_LABELS;
  if (!isObject(labels)) return base;
  const nested = ['levers', 'reasons', 'evidenceKinds', 'checks', 'engineNames'];
  const merged = { ...base, ...labels };
  for (const key of nested) merged[key] = { ...base[key], ...(isObject(labels[key]) ? labels[key] : {}) };
  return merged;
}

function fenced(text) {
  const longestRun = Math.max(0, ...(String(text).match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return `${fence}text\n${String(text).replace(/\s+$/, '')}\n${fence}`;
}

function retestDate(createdAt, days) {
  const start = Date.parse(createdAt);
  return Number.isFinite(start) ? new Date(start + days * 86_400_000).toISOString().slice(0, 10) : '';
}

function renderFinding(finding, review, index, L) {
  const blocks = [];
  blocks.push(`### ${index}. ${clip(finding.title, LIMITS.title)}`);
  const meta = [
    `- ${L.target}: ${oneLine(finding.targetUrl)}`,
    `- ${L.lever}: ${L.levers[finding.lever] ?? finding.lever}`,
    `- ${L.engines}: ${(finding.engines ?? []).map((engine) => L.engineNames[engine] ?? engine).join(', ')}`,
  ];
  if (oneLine(finding.anchorQuote)) meta.push(`- ${L.anchor}: "${clip(finding.anchorQuote, 300)}"`);
  meta.push(`- ${L.evidence}:`);
  for (const item of finding.evidence ?? []) {
    const kind = L.evidenceKinds[item.kind] ?? item.kind;
    const text = item.kind === 'forensics_flag' ? `\`${oneLine(item.text)}\`` : `"${clip(item.text, 300)}"`;
    meta.push(`  - ${kind} (${clip(item.source, 200)}): ${text}`);
  }
  if (!review) meta.push(`- ${L.reviewNote}: ${L.notReviewed}`);
  else if (oneLine(review.note)) meta.push(`- ${L.reviewNote}: ${clip(review.note, 600)}`);
  blocks.push(meta.join('\n'));
  if (finding.fix?.before?.trim()) blocks.push(`${L.before}:`, fenced(finding.fix.before));
  blocks.push(`${L.after}:`, fenced(finding.fix?.after ?? ''));
  if (finding.assert?.length) {
    const checks = finding.assert.map((item) => {
      const template = L.checks[item.check] ?? `${item.check}: {value}`;
      const where = oneLine(item.url || finding.targetUrl);
      return `- [ ] ${fill(template, { value: oneLine(item.value) })}${where ? ` (${where})` : ''}`;
    });
    blocks.push(`${L.verify}:`, checks.join('\n'));
  }
  return blocks;
}

/**
 * Renders the two deliverables in one Markdown document: plain-language takeaways with a re-test
 * date for people, then the fix brief (exact before/after plus checks) for a coding agent.
 * Dropped findings never enter the fix brief; they are listed with the review's reason.
 * @param {AuditFile} audit
 * @param {Partial<AuditBriefLabels>} [labels]
 * @returns {string}
 */
export function renderAuditBrief(audit, labels) {
  const L = mergeLabels(labels);
  const findings = Array.isArray(audit?.findings) ? audit.findings : [];
  const reviewList = Array.isArray(audit?.criticReviews) ? audit.criticReviews.filter(isObject) : [];
  const reviews = new Map(reviewList.map((review) => [review.findingId, review]));
  const active = findings.filter((finding) => reviews.get(finding.id)?.verdict !== 'drop');
  const dropped = findings.filter((finding) => reviews.get(finding.id)?.verdict === 'drop');

  const summary = (audit?.deliverables?.humanSummary ?? []).map((item) => oneLine(item)).filter(Boolean);
  const takeaways = (summary.length ? summary : active.map((finding) => oneLine(finding.title))).slice(0, LIMITS.summary);
  const days = audit?.deliverables?.retestAfterDays ?? DEFAULT_RETEST_AFTER_DAYS;
  const date = retestDate(audit?.provenance?.createdAt, days);

  const blocks = [`# ${L.title}`, `## ${L.humanTrack}`];
  if (takeaways.length) blocks.push(takeaways.map((item, index) => `${index + 1}. ${item}`).join('\n'));
  if (date) blocks.push(fill(L.retestOn, { date, days }));

  blocks.push(`## ${L.agentTrack}`);
  if (active.length) {
    blocks.push(L.agentIntro);
    active.forEach((finding, index) => blocks.push(...renderFinding(finding, reviews.get(finding.id), index + 1, L)));
  } else {
    blocks.push(L.noFixes);
  }

  if (dropped.length) {
    blocks.push(
      `## ${L.dropped}`,
      dropped
        .map((finding) => {
          const review = reviews.get(finding.id);
          const reason = L.reasons[review.reason] ?? oneLine(review.reason);
          const note = oneLine(review.note);
          return `- ${clip(finding.title, LIMITS.title)}: ${reason}${note ? `. ${clip(note, 600)}` : ''}`;
        })
        .join('\n'),
    );
  }

  const notes = audit?.deliverables?.fixBriefMarkdown;
  if (typeof notes === 'string' && notes.trim()) blocks.push(`## ${L.notes}`, notes.trim());
  return `${blocks.join('\n\n').trimEnd()}\n`;
}
