/**
 * Instant site readiness checks (robots.txt AI crawlers + 10 static checks), post-deploy
 * assertion verification (`verify`), and two-round capture diffing (`diff`).
 *
 * Pure, zero-dependency module shared inside the standalone skill folder: no `node:` imports,
 * no network I/O, no timers, and no top-level side effects.
 */

export const ROBOTS_MAX_BYTES = 500 * 1024;
const MAX_PATTERN_LENGTH = 512;
const MAX_GLOB_STEPS = 20_000;
const EVIDENCE_CAP = 160;

export const AI_CRAWLERS = Object.freeze([
  Object.freeze({ id: 'googlebot', token: 'Googlebot', group: 'answers' }),
  Object.freeze({ id: 'oai_searchbot', token: 'OAI-SearchBot', group: 'answers' }),
  Object.freeze({ id: 'perplexitybot', token: 'PerplexityBot', group: 'answers' }),
  Object.freeze({ id: 'claude_searchbot', token: 'Claude-SearchBot', group: 'answers' }),
  Object.freeze({ id: 'gptbot', token: 'GPTBot', group: 'training' }),
  Object.freeze({ id: 'google_extended', token: 'Google-Extended', group: 'training' }),
  Object.freeze({ id: 'claudebot', token: 'ClaudeBot', group: 'training' }),
  Object.freeze({ id: 'ccbot', token: 'CCBot', group: 'training' }),
]);

export const HERO_SEMANTIC_CHECK_IDS = Object.freeze([
  'hero_names_category',
  'hero_names_buyer',
  'hero_differentiator',
  'hero_proof_point',
  'hero_answerable',
]);

export const READINESS_GAP_PRIORITY = Object.freeze([
  'waf_reachable',
  'robots_answer_bots',
  'noindex',
  'server_rendered_hero',
  'single_h1',
  'title_specific',
  'meta_description',
  'jsonld_entity',
  'canonical_ok',
  'html_lang',
]);

const USER_AGENT_KEYS = new Set(['useragent']);
const DISALLOW_KEYS = new Set(['disallow', 'dissallow', 'dissalow', 'disalow', 'diasllow', 'disallaw']);
const ALLOW_KEYS = new Set(['allow']);
const OTHER_MEMBER_KEYS = new Set(['crawldelay']);

const NOINDEX_TOKENS = new Set(['noindex', 'none']);
const COLON_DIRECTIVES = new Set(['max-snippet', 'max-image-preview', 'max-video-preview', 'unavailable_after']);
const RELEVANT_ROBOTS_SCOPES = new Set([
  'googlebot',
  'all',
  '*',
  'oai-searchbot',
  'perplexitybot',
  'claude-searchbot',
  'opengeo-audit',
]);

const GENERIC_TITLES = new Set([
  'home',
  'homepage',
  'home page',
  'welcome',
  'untitled',
  'untitled document',
  'index',
  'document',
  'new page',
  'react app',
  'vite app',
  'vite + react',
  'vite + react + ts',
  'my app',
  'loading',
  'loading...',
  'page not found',
  '404',
  'coming soon',
]);

const TITLE_SEPARATOR_RE = /\s+[|\-\u2013\u2014\u00b7\u2022:\u00bb/]\s+|\s*[|\u00b7\u2022\u00bb]\s*/;
const SECOND_LEVEL_LABELS = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob', 'nic']);
const ENTITY_TYPES = new Set([
  'organization',
  'softwareapplication',
  'product',
  'webapplication',
  'corporation',
  'mobileapplication',
  'localbusiness',
  'onlinebusiness',
  'onlinestore',
]);
const HTML_LANG_RE = /<html\b[^>]*\blang\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const VALID_LANG_TAG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
const USABLE_ANSWER_SCOPES = new Set(['assistant', 'ai_overview']);
const RENDERED_REQUIRED_FLAGS = new Set(['content_only_after_js', 'price_blank_in_static']);

function capEvidence(value) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > EVIDENCE_CAP ? `${clean.slice(0, EVIDENCE_CAP - 1).trimEnd()}…` : clean;
}

function isHexChar(ch) {
  return ch !== undefined && /^[0-9A-Fa-f]$/.test(ch);
}

function productToken(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith('*')) return '*';
  const match = /^[A-Za-z0-9_-]+/.exec(trimmed);
  return match ? match[0].toLowerCase() : null;
}

export function normalizeRobotsPath(input) {
  let out = '';
  const encoder = new TextEncoder();
  const str = String(input ?? '');
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    const code = ch.charCodeAt(0);
    if (ch === '%' && isHexChar(str[i + 1]) && isHexChar(str[i + 2])) {
      out += `%${str.slice(i + 1, i + 3).toUpperCase()}`;
      i += 2;
      continue;
    }
    if (code <= 0x20 || code >= 0x7f) {
      const cp = str.codePointAt(i) ?? code;
      const charStr = String.fromCodePoint(cp);
      for (const byte of encoder.encode(charStr)) {
        out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
      }
      i += charStr.length - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

export function parseRobotsTxt(text) {
  const raw = String(text ?? '');
  const src = raw.startsWith('\ufeff') ? raw.slice(1) : raw;
  const lines = src.split(/\r\n|\r|\n/);
  const groups = [];
  let current = null;
  let inAgentRun = false;

  for (const rawLine of lines) {
    const hash = rawLine.indexOf('#');
    const line = (hash >= 0 ? rawLine.slice(0, hash) : rawLine).trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase().replace(/[\s_-]+/g, '');
    const value = line.slice(colon + 1).trim();

    if (USER_AGENT_KEYS.has(key)) {
      if (current === null || !inAgentRun) {
        current = { agents: [], rules: [], seenRules: new Set() };
        groups.push(current);
      }
      const token = productToken(value);
      if (token !== null && !current.agents.includes(token)) current.agents.push(token);
      inAgentRun = true;
      continue;
    }

    const isAllow = ALLOW_KEYS.has(key);
    const isDisallow = DISALLOW_KEYS.has(key);
    if (isAllow || isDisallow) {
      inAgentRun = false;
      if (current === null || !value) continue;
      let pattern = value;
      if (!pattern.startsWith('/') && !pattern.startsWith('*')) pattern = `/${pattern}`;
      pattern = normalizeRobotsPath(pattern).replace(/\*+/g, '*');
      if (pattern.length > MAX_PATTERN_LENGTH) continue;
      const ruleKey = `${isAllow ? 'A' : 'D'}:${pattern}`;
      if (current.seenRules.has(ruleKey)) continue;
      current.seenRules.add(ruleKey);
      current.rules.push({ allow: isAllow, pattern, line: `${isAllow ? 'Allow' : 'Disallow'}: ${value}` });
      continue;
    }

    if (OTHER_MEMBER_KEYS.has(key)) inAgentRun = false;
  }
  return { groups: groups.map(({ agents, rules }) => ({ agents, rules })) };
}

function globFullMatch(pattern, subject) {
  let pi = 0;
  let si = 0;
  let star = -1;
  let mark = 0;
  let steps = 0;
  while (si < subject.length) {
    steps += 1;
    if (steps > MAX_GLOB_STEPS) return false;
    if (pi < pattern.length && pattern[pi] === '*') {
      star = pi;
      pi += 1;
      mark = si;
    } else if (pi < pattern.length && pattern[pi] === subject[si]) {
      pi += 1;
      si += 1;
    } else if (star !== -1) {
      pi = star + 1;
      mark += 1;
      si = mark;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi += 1;
  return pi === pattern.length;
}

export function robotsPatternMatches(pattern, targetPath) {
  if (pattern.endsWith('$')) return globFullMatch(pattern.slice(0, -1), targetPath);
  return globFullMatch(`${pattern}*`, targetPath);
}

function evaluateRules(rules, targetPath) {
  if (targetPath === '/robots.txt') return { allowed: true };
  let best = null;
  for (const rule of rules) {
    if (!robotsPatternMatches(rule.pattern, targetPath)) continue;
    if (
      best === null ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)
    ) {
      best = rule;
    }
  }
  if (best === null) return { allowed: true };
  return { allowed: best.allow, rule: best };
}

export function evaluateRobotsTxt(outcome, pathAndQuery = '/') {
  const summarize = (source, crawlers) => {
    const answerBots = crawlers.filter((c) => c.group === 'answers');
    const blockedAnswerBots = answerBots.filter((c) => c.access === 'blocked').map((c) => c.token);
    const blockedTrainingBots = crawlers
      .filter((c) => c.group === 'training' && c.access === 'blocked')
      .map((c) => c.token);
    return {
      source,
      answerBotsAllowed: answerBots.filter((c) => c.access === 'allowed').length,
      answerBotsTotal: answerBots.length,
      blockedAnswerBots,
      blockedTrainingBots,
      crawlers,
    };
  };

  if (outcome?.kind === 'ok') {
    if (outcome.truncated) {
      return {
        ...summarize(
          'unavailable',
          AI_CRAWLERS.map((c) => ({ id: c.id, token: c.token, group: c.group, access: 'unknown' })),
        ),
        truncated: true,
      };
    }
    const parsed = parseRobotsTxt(outcome.text);
    const normalizedPath = normalizeRobotsPath(pathAndQuery || '/');
    const wildcardRules = parsed.groups.filter((g) => g.agents.includes('*')).flatMap((g) => g.rules);
    let wildcardDecision = null;
    const decide = (token) => {
      const lower = token.toLowerCase();
      const specific = parsed.groups.filter((g) => g.agents.includes(lower));
      if (specific.length > 0) return evaluateRules(specific.flatMap((g) => g.rules), normalizedPath);
      if (wildcardDecision === null) wildcardDecision = evaluateRules(wildcardRules, normalizedPath);
      return wildcardDecision;
    };
    const crawlers = AI_CRAWLERS.map((crawler) => {
      const decision = decide(crawler.token);
      return decision.allowed
        ? { id: crawler.id, token: crawler.token, group: crawler.group, access: 'allowed' }
        : {
            id: crawler.id,
            token: crawler.token,
            group: crawler.group,
            access: 'blocked',
            ...(decision.rule ? { rule: decision.rule.line } : {}),
          };
    });
    return summarize('parsed', crawlers);
  }

  if (outcome?.kind === 'unreadable') {
    return {
      ...summarize(
        'unavailable',
        AI_CRAWLERS.map((c) => ({ id: c.id, token: c.token, group: c.group, access: 'unknown' })),
      ),
      unreadable: true,
      ...(outcome.status ? { httpStatus: outcome.status } : {}),
      ...(outcome.contentType ? { contentType: outcome.contentType } : {}),
    };
  }

  if (
    outcome?.kind === 'status' &&
    !outcome.blockedByWaf &&
    outcome.status >= 400 &&
    outcome.status < 500 &&
    ![401, 403, 429].includes(outcome.status)
  ) {
    return summarize(
      'missing',
      AI_CRAWLERS.map((c) => ({ id: c.id, token: c.token, group: c.group, access: 'allowed' })),
    );
  }

  const wafBlocked = Boolean(outcome?.blockedByWaf) || (outcome?.kind === 'status' && [401, 403, 429].includes(outcome.status));
  return {
    ...summarize(
      'unavailable',
      AI_CRAWLERS.map((c) => ({ id: c.id, token: c.token, group: c.group, access: 'unknown' })),
    ),
    ...(outcome?.kind === 'status' && outcome.status ? { httpStatus: outcome.status } : {}),
    ...(wafBlocked ? { blockedByWaf: true } : {}),
  };
}

export function xRobotsTagHasNoindex(header) {
  if (!header) return false;
  let scope = null;
  for (const rawPart of String(header).split(',')) {
    let part = rawPart.trim().toLowerCase();
    if (!part) continue;
    const scoped = /^([a-z0-9_*-]+)\s*:\s*(.*)$/.exec(part);
    if (scoped && !COLON_DIRECTIVES.has(scoped[1])) {
      scope = scoped[1];
      part = scoped[2].trim();
    }
    for (const token of part.split(/\s+/)) {
      if (NOINDEX_TOKENS.has(token) && (scope === null || RELEVANT_ROBOTS_SCOPES.has(scope))) return true;
    }
  }
  return false;
}

function simplifyText(text) {
  return String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function hostVariants(host) {
  const clean = String(host ?? '').toLowerCase().replace(/^www\./, '');
  const firstLabel = clean.split('.')[0] ?? clean;
  return [simplifyText(host), simplifyText(clean), simplifyText(firstLabel)];
}

export function isTitleSpecific(title, host) {
  const clean = String(title ?? '').trim();
  if (clean.length < 10) return false;
  if (GENERIC_TITLES.has(clean.toLowerCase())) return false;
  const hostKeys = hostVariants(host);
  const segments = clean.split(TITLE_SEPARATOR_RE).map((s) => s.trim()).filter(Boolean);
  const descriptors = segments.filter((segment) => {
    if (GENERIC_TITLES.has(segment.toLowerCase())) return false;
    const key = simplifyText(segment);
    if (!key || hostKeys.includes(key)) return false;
    return true;
  });
  if (!descriptors.length) return false;
  if (segments.length === 1) {
    const words = clean.split(/\s+/);
    if (words.length <= 2 && hostKeys.includes(simplifyText(clean))) return false;
  }
  return true;
}

export function registrableDomain(host) {
  const labels = String(host ?? '').toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const tld = labels[labels.length - 1];
  const sld = labels[labels.length - 2];
  if (tld.length === 2 && SECOND_LEVEL_LABELS.has(sld)) return labels.slice(-3).join('.');
  return labels.slice(-2).join('.');
}

export function extractHtmlLang(staticHtml) {
  const match = HTML_LANG_RE.exec(String(staticHtml ?? ''));
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
}

export function evaluateSiteReadiness({ forensics, robots = null, finalUrl, httpStatus = 200, xRobotsTag = null, staticHtml = '' }) {
  let parsedFinal = null;
  try {
    parsedFinal = new URL(finalUrl || forensics?.url || '');
  } catch {
    parsedFinal = null;
  }
  const host = parsedFinal?.hostname ?? '';
  const flags = Array.isArray(forensics?.flags) ? forensics.flags : [];
  const flagOf = (code) => flags.find((item) => item.code === code) ?? null;

  const wafBlocked =
    Boolean(forensics?.coverage?.blocked) ||
    (typeof httpStatus === 'number' && [401, 403, 429, 503].includes(httpStatus));

  const checks = [];
  const addCheck = (id, pass, evidence = '', status = pass ? 'pass' : 'fail') => {
    const capped = capEvidence(evidence);
    checks.push({ id, pass, status, ...(capped ? { evidence: capped } : {}) });
  };

  if (robots === null) {
    addCheck('robots_answer_bots', null, 'robots.txt was skipped', 'unknown');
  } else if (robots.source === 'unavailable') {
    const reason = robots.blockedByWaf
      ? `robots.txt blocked (HTTP ${robots.httpStatus || 403})`
      : robots.truncated
        ? 'robots.txt exceeded 500 KiB limit'
        : robots.unreadable
          ? `robots.txt returned non-text content (${robots.contentType || 'HTML/XML'})`
          : 'robots.txt could not be read';
    addCheck('robots_answer_bots', null, reason, 'unknown');
  } else {
    const blocked = robots.crawlers.find((c) => c.group === 'answers' && c.access === 'blocked');
    addCheck(
      'robots_answer_bots',
      !blocked,
      blocked ? `${blocked.token}: ${blocked.rule || 'Disallow'}` : `${robots.answerBotsAllowed}/${robots.answerBotsTotal} answer bots allowed`,
    );
  }

  if (wafBlocked) {
    const blockedNote = `Blocked by WAF or bot wall (HTTP ${httpStatus})`;
    for (const id of [
      'noindex',
      'server_rendered_hero',
      'single_h1',
      'title_specific',
      'meta_description',
      'jsonld_entity',
      'canonical_ok',
      'html_lang',
    ]) {
      addCheck(id, null, blockedNote, 'unknown');
    }
  } else {
    const noindexFlag = flagOf('noindex');
    const headerNoindex = xRobotsTagHasNoindex(xRobotsTag);
    const noindexDetected = noindexFlag?.status === 'detected' || headerNoindex;
    addCheck('noindex', !noindexDetected, noindexDetected ? (noindexFlag?.evidence || String(xRobotsTag || 'noindex')) : '');

    const jsOnlyFlag = flagOf('content_only_after_js');
    const staticWords = forensics?.wordCount?.static ?? 0;
    const staticStructure = forensics?.coverage?.structureSource === 'static';
    const hasStaticHero = staticStructure && staticWords >= 30 && ((forensics?.h1?.length ?? 0) > 0 || (forensics?.firstBlocks?.length ?? 0) > 0);
    const heroServerRendered = jsOnlyFlag?.status !== 'detected' && hasStaticHero;
    addCheck(
      'server_rendered_hero',
      heroServerRendered,
      heroServerRendered ? `${staticWords} static words` : (jsOnlyFlag?.evidence || `only ${staticWords} static words`),
    );

    const staticH1List = staticStructure ? (forensics?.h1 ?? []) : [];
    const singleH1Pass = staticH1List.length === 1 && staticH1List[0].length >= 6;
    addCheck(
      'single_h1',
      singleH1Pass,
      staticH1List.length === 1 ? staticH1List[0] : `${staticH1List.length} static H1 tags`,
    );

    const title = forensics?.head?.title ?? '';
    addCheck('title_specific', isTitleSpecific(title, host), title);

    const metaDescription = forensics?.head?.metaDescription ?? '';
    addCheck('meta_description', metaDescription.trim().length >= 40, metaDescription);

    const entityTypes = (forensics?.jsonLdTypes ?? []).filter((type) => ENTITY_TYPES.has(String(type).toLowerCase()));
    addCheck('jsonld_entity', entityTypes.length > 0, entityTypes.join(', '));

    const canonical = forensics?.head?.canonical ?? '';
    let canonicalOk = false;
    if (canonical && !/\s/.test(canonical) && parsedFinal) {
      try {
        const resolved = new URL(canonical, parsedFinal);
        if (
          (resolved.protocol === 'http:' || resolved.protocol === 'https:') &&
          !resolved.username &&
          !resolved.password &&
          registrableDomain(resolved.hostname) === registrableDomain(parsedFinal.hostname) &&
          flagOf('canonical_elsewhere')?.status !== 'detected'
        ) {
          canonicalOk = true;
        }
      } catch {
        canonicalOk = false;
      }
    }
    addCheck('canonical_ok', canonicalOk, canonical);

    const htmlLang = extractHtmlLang(staticHtml);
    addCheck('html_lang', VALID_LANG_TAG_RE.test(htmlLang), htmlLang);
  }

  addCheck('waf_reachable', !wafBlocked, `HTTP ${httpStatus}`);

  const failingIds = new Set(checks.filter((item) => item.status === 'fail').map((item) => item.id));
  const topGaps = READINESS_GAP_PRIORITY.filter((id) => failingIds.has(id)).slice(0, 4);
  const passed = checks.filter((item) => item.status === 'pass').length;
  const failed = checks.filter((item) => item.status === 'fail').length;
  const unknown = checks.filter((item) => item.status === 'unknown').length;

  return {
    passed,
    failed,
    unknown,
    total: checks.length,
    blockedByWaf: wafBlocked,
    topGaps,
    checks,
    heroSemanticCriteria: wafBlocked ? [] : [...HERO_SEMANTIC_CHECK_IDS],
  };
}

/** Normalized URL key for live verification: preserves scheme, host, port, path, and query (drops #hash only). */
export function verifyUrlKey(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? '').trim());
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return String(rawUrl ?? '').trim();
  }
}

/** Benign redirects allow http->https, optional www. equivalence, and trailing-slash differences only. */
export function isBenignRedirect(requestedUrl, finalUrl) {
  try {
    const req = new URL(requestedUrl);
    const fin = new URL(finalUrl);
    const protoOk = req.protocol === fin.protocol || (req.protocol === 'http:' && fin.protocol === 'https:');
    const hostReq = req.hostname.toLowerCase().replace(/^www\./, '');
    const hostFin = fin.hostname.toLowerCase().replace(/^www\./, '');
    const portReq = req.port || '';
    const portFin = fin.port || '';
    const pathReq = req.pathname.replace(/\/+$/, '') || '/';
    const pathFin = fin.pathname.replace(/\/+$/, '') || '/';
    return protoOk && hostReq === hostFin && portReq === portFin && pathReq === pathFin && req.search === fin.search;
  } catch {
    return false;
  }
}

/** Extracts rival names from CLI flags and existing table_names_rival flags in audit.json. */
export function extractAuditRivalNames(audit, extraRivals = []) {
  const seen = new Set();
  const out = [];
  const add = (name) => {
    const clean = String(name ?? '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  for (const name of Array.isArray(extraRivals) ? extraRivals : []) add(name);
  const targetFlags = Array.isArray(audit?.targetForensics?.flags) ? audit.targetForensics.flags : [];
  for (const flag of targetFlags) {
    if (flag?.code !== 'table_names_rival' || flag?.status !== 'detected' || typeof flag.evidence !== 'string') continue;
    const idx = flag.evidence.indexOf(' (');
    add(idx > 0 ? flag.evidence.slice(0, idx) : flag.evidence);
  }
  return out;
}

export function collectVerifyUrls(audit) {
  const dropped = new Set(
    (Array.isArray(audit?.criticReviews) ? audit.criticReviews : [])
      .filter((review) => review?.verdict === 'drop')
      .map((review) => review.findingId),
  );
  const seen = new Set();
  const urls = [];
  for (const finding of Array.isArray(audit?.findings) ? audit.findings : []) {
    if (!finding || dropped.has(finding.id)) continue;
    for (const assertion of Array.isArray(finding.assert) ? finding.assert : []) {
      const url = String(assertion?.url || finding.targetUrl || '').trim();
      if (!url || !/^https?:\/\//i.test(url)) continue;
      const key = verifyUrlKey(url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      urls.push(url);
    }
  }
  return urls;
}

export function evaluateAuditAssertions(audit, pagesByUrl) {
  const dropped = new Set(
    (Array.isArray(audit?.criticReviews) ? audit.criticReviews : [])
      .filter((review) => review?.verdict === 'drop')
      .map((review) => review.findingId),
  );
  const lookup = (url) => {
    const key = verifyUrlKey(url);
    if (!key) return null;
    if (pagesByUrl instanceof Map) return pagesByUrl.get(key) ?? null;
    return pagesByUrl?.[key] ?? null;
  };

  const results = [];
  for (const finding of Array.isArray(audit?.findings) ? audit.findings : []) {
    if (!finding || dropped.has(finding.id)) continue;
    for (const assertion of Array.isArray(finding.assert) ? finding.assert : []) {
      const targetUrl = String(assertion?.url || finding.targetUrl || '').trim();
      const entry = lookup(targetUrl);
      const base = {
        findingId: finding.id,
        title: finding.title,
        url: targetUrl,
        check: assertion.check,
        value: assertion.value,
      };
      if (!entry || entry.error || !entry.page) {
        results.push({ ...base, status: 'fail', detail: entry?.error || 'Target page could not be loaded.' });
        continue;
      }

      const page = entry.page;
      const requestedUrl = entry.requestedUrl || targetUrl;
      if (requestedUrl && page.url && !isBenignRedirect(requestedUrl, page.url)) {
        results.push({
          ...base,
          status: 'fail',
          detail: `Target URL redirected to a different page (${requestedUrl} -> ${page.url}).`,
        });
        continue;
      }

      if (page.coverage?.blocked) {
        results.push({
          ...base,
          status: 'unknown',
          detail: 'Target page was blocked by WAF or bot wall; cannot verify page assertions.',
        });
        continue;
      }

      const flags = Array.isArray(page.flags) ? page.flags : [];
      const needle = String(assertion.value ?? '').trim().toLowerCase();

      if (assertion.check === 'flag_absent') {
        if (page.coverage?.truncated) {
          results.push({
            ...base,
            status: 'unknown',
            detail: `Static HTML was truncated; cannot confirm "${assertion.value}" is absent.`,
          });
          continue;
        }
        if (RENDERED_REQUIRED_FLAGS.has(assertion.value) && !page.coverage?.renderedAvailable) {
          results.push({
            ...base,
            status: 'unknown',
            detail: `Rendered HTML unavailable; pass --cdp-url to confirm "${assertion.value}" is absent.`,
          });
          continue;
        }
        if (assertion.value === 'table_names_rival' && !(Array.isArray(entry.rivalNames) && entry.rivalNames.length > 0)) {
          results.push({
            ...base,
            status: 'unknown',
            detail: 'No rival names were available to re-check "table_names_rival"; pass --rival <name>.',
          });
          continue;
        }
        if (assertion.value === 'noindex' && xRobotsTagHasNoindex(entry.xRobotsTag)) {
          results.push({
            ...base,
            status: 'fail',
            detail: `Response header X-Robots-Tag still sets noindex (${entry.xRobotsTag}).`,
          });
          continue;
        }
        const hit =
          flags.find((flag) => flag.code === assertion.value && flag.status === 'detected') ??
          flags.find((flag) => flag.code === assertion.value);
        if (!hit) {
          results.push({ ...base, status: 'pass', detail: `Flag "${assertion.value}" is absent.` });
        } else if (hit.status === 'unknown') {
          results.push({
            ...base,
            status: 'unknown',
            detail: `Flag "${assertion.value}" is unknown (${hit.evidence || 'pass --cdp-url to verify rendered HTML'}).`,
          });
        } else {
          results.push({ ...base, status: 'fail', detail: `Flag "${assertion.value}" is still detected (${hit.evidence}).` });
        }
      } else if (assertion.check === 'flag_present') {
        if (assertion.value === 'noindex' && xRobotsTagHasNoindex(entry.xRobotsTag)) {
          results.push({ ...base, status: 'pass', detail: `Header X-Robots-Tag detected noindex (${entry.xRobotsTag}).` });
          continue;
        }
        const hit = flags.find((flag) => flag.code === assertion.value);
        if (hit?.status === 'detected') {
          results.push({ ...base, status: 'pass', detail: `Flag "${assertion.value}" detected (${hit.evidence}).` });
        } else if (hit?.status === 'unknown') {
          results.push({ ...base, status: 'unknown', detail: `Flag "${assertion.value}" is unknown (${hit.evidence}).` });
        } else {
          results.push({ ...base, status: 'fail', detail: `Flag "${assertion.value}" was not detected.` });
        }
      } else if (assertion.check === 'jsonld_type_present') {
        const types = Array.isArray(page.jsonLdTypes) ? page.jsonLdTypes : [];
        const matched = types.some((type) => String(type).toLowerCase() === needle);
        results.push({
          ...base,
          status: matched ? 'pass' : 'fail',
          detail: matched
            ? `Found JSON-LD type "${assertion.value}".`
            : `JSON-LD types on page: ${types.length ? types.join(', ') : '(none)'}.`,
        });
      } else if (assertion.check === 'h1_includes') {
        const h1s = Array.isArray(page.h1) ? page.h1 : [];
        const matched = h1s.some((heading) => String(heading).toLowerCase().includes(needle));
        results.push({
          ...base,
          status: matched ? 'pass' : 'fail',
          detail: matched
            ? `Matched H1: "${h1s.find((h) => String(h).toLowerCase().includes(needle))}".`
            : `H1 on page: ${h1s.join(' | ') || '(none)'}.`,
        });
      } else if (assertion.check === 'static_price_includes') {
        const prices = Array.isArray(page.priceLines?.static) ? page.priceLines.static : [];
        const matched = prices.some((line) => String(line).toLowerCase().includes(needle));
        results.push({
          ...base,
          status: matched ? 'pass' : 'fail',
          detail: matched
            ? `Matched static price line: "${prices.find((line) => String(line).toLowerCase().includes(needle))}".`
            : `Static price lines on page: ${prices.length ? prices.join(' | ') : '(none)'}.`,
        });
      } else {
        results.push({ ...base, status: 'fail', detail: `Unsupported assertion check "${assertion.check}".` });
      }
    }
  }

  const passed = results.filter((item) => item.status === 'pass').length;
  const failed = results.filter((item) => item.status === 'fail').length;
  const unknown = results.filter((item) => item.status === 'unknown').length;
  const pages = [];
  const entries = pagesByUrl instanceof Map ? [...pagesByUrl.values()] : Object.values(pagesByUrl ?? {});
  for (const entry of entries) {
    if (!entry?.url) continue;
    pages.push({
      url: entry.url,
      ...(entry.requestedUrl && entry.requestedUrl !== entry.url ? { requestedUrl: entry.requestedUrl } : {}),
      ...(entry.robots
        ? {
            robotsSource: entry.robots.source,
            robotsAnswerBots:
              entry.robots.source === 'unavailable'
                ? 'unknown'
                : `${entry.robots.answerBotsAllowed}/${entry.robots.answerBotsTotal}`,
            blockedAnswerBots: entry.robots.blockedAnswerBots,
          }
        : {}),
      ...(entry.readiness ? { readinessPassed: `${entry.readiness.passed}/${entry.readiness.total}` } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    });
  }

  return {
    ok: failed === 0 && unknown === 0,
    summary: { passed, failed, unknown, total: results.length },
    pages,
    results,
  };
}

export function renderVerifyMarkdown(report) {
  const lines = [
    '# Post-Deploy Verification',
    '',
    `Summary: **${report.summary.passed}/${report.summary.total} passed**` +
      (report.summary.failed ? `, ${report.summary.failed} failed` : '') +
      (report.summary.unknown ? `, ${report.summary.unknown} unknown` : '') +
      '.',
  ];
  if (report.pages?.length) {
    lines.push('', '## Checked Pages', '');
    for (const page of report.pages) {
      const parts = [page.url];
      if (page.robotsAnswerBots) parts.push(`AI answer crawlers: ${page.robotsAnswerBots}`);
      if (page.blockedAnswerBots?.length) parts.push(`blocked: ${page.blockedAnswerBots.join(', ')}`);
      if (page.readinessPassed) parts.push(`readiness: ${page.readinessPassed}`);
      if (page.error) parts.push(`error: ${page.error}`);
      lines.push(`- ${parts.join(' · ')}`);
    }
  }
  lines.push('', '## Assertions', '');
  if (!report.results.length) {
    lines.push('No assertions to verify (all findings were off-site or dropped by review).');
  } else {
    for (const item of report.results) {
      const tag = item.status === 'pass' ? 'PASS' : item.status === 'unknown' ? 'UNKNOWN' : 'FAIL';
      lines.push(`- [${tag}] \`${item.findingId}\` (\`${item.check}\`: \`${item.value}\` on ${item.url}) - ${item.detail}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function captureRowsOf(input) {
  if (Array.isArray(input)) return input;
  if (Array.isArray(input?.results)) return input.results;
  return [];
}

function normalizeLanguage(value) {
  const clean = String(value ?? '').trim().toLowerCase();
  return clean || 'unknown';
}

function promptKeyOf(row) {
  const engine = String(row?.engine ?? '').trim().toLowerCase();
  const lang = normalizeLanguage(row?.language);
  const query = String(row?.query ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return `${engine}::${lang}::${query}`;
}

function normalizeDomainList(value) {
  const parts = String(value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase().replace(/^www\./, '').replace(/\/+$/, ''))
    .filter(Boolean)
    .sort();
  return parts.join(',');
}

function normalizeBrandName(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function isUsableCaptureRow(row) {
  return Boolean(row && USABLE_ANSWER_SCOPES.has(row.answerScope) && row.answerComplete !== false);
}

function officialUrlsOf(row) {
  return [...new Set((Array.isArray(row?.officialLinkMatches) ? row.officialLinkMatches : []).map((l) => String(l?.url ?? '').trim()).filter(Boolean))];
}

function competitorDomainsOf(row) {
  return [...new Set((Array.isArray(row?.externalDomains) ? row.externalDomains : []).map((d) => String(d?.domain ?? '').trim().toLowerCase()).filter(Boolean))];
}

function emptyScoreBucket() {
  return {
    comparablePrompts: 0,
    comparableMentions: 0,
    mentionsBefore: 0,
    mentionsAfter: 0,
    mentionsDelta: 0,
    mentionRunsBefore: 0,
    mentionRunsAfter: 0,
    mentionHitsBefore: 0,
    mentionHitsAfter: 0,
    comparableCitations: 0,
    citationsBefore: 0,
    citationsAfter: 0,
    citationsDelta: 0,
    citationRunsBefore: 0,
    citationRunsAfter: 0,
    citationHitsBefore: 0,
    citationHitsAfter: 0,
    comparableSignals: 0,
    signalRunsBefore: 0,
    signalRunsAfter: 0,
    citedUnnamedBefore: 0,
    citedUnnamedAfter: 0,
    citedUnnamedHitsBefore: 0,
    citedUnnamedHitsAfter: 0,
    hasRepeatRuns: false,
  };
}

function roundRate(rate) {
  return Math.round(rate * 1000) / 1000;
}

function rateChange(comparable, beforeRate, afterRate) {
  if (!comparable) return 'not_comparable';
  if (afterRate > beforeRate) return 'gained';
  if (afterRate < beforeRate) return 'lost';
  return 'unchanged';
}

function groupRowsByPrompt(rows) {
  const map = new Map();
  for (const row of rows) {
    const key = promptKeyOf(row);
    if (key.endsWith('::')) continue;
    const bucket = map.get(key);
    if (bucket) bucket.push(row);
    else map.set(key, [row]);
  }
  return map;
}

function sharedNormalizedValue(rows, selector) {
  const values = new Set(rows.map(selector));
  if (values.size !== 1) return null;
  return [...values][0];
}

export function diffCaptures(beforeCapture, afterCapture) {
  const beforeRows = captureRowsOf(beforeCapture);
  const afterRows = captureRowsOf(afterCapture);
  const beforeMap = groupRowsByPrompt(beforeRows);
  const afterMap = groupRowsByPrompt(afterRows);

  const allKeys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])];
  const overall = emptyScoreBucket();
  const byEngine = {};
  const promptChanges = [];
  const excluded = [];
  const brandPrompts = [];

  for (const key of allKeys) {
    const prevRows = beforeMap.get(key) ?? [];
    const nextRows = afterMap.get(key) ?? [];
    const ref = nextRows[nextRows.length - 1] ?? prevRows[prevRows.length - 1];
    const engine = String(ref?.engine ?? 'unknown').toLowerCase();
    const language = normalizeLanguage(ref?.language);
    const query = String(ref?.query ?? '');

    if (!prevRows.length || !nextRows.length) {
      excluded.push({ engine, language, query, reason: prevRows.length ? 'only_in_before' : 'only_in_after' });
      continue;
    }

    const usablePrev = prevRows.filter(isUsableCaptureRow);
    const usableNext = nextRows.filter(isUsableCaptureRow);
    if (!usablePrev.length || !usableNext.length) {
      excluded.push({
        engine,
        language,
        query,
        reason: 'not_comparable_answer',
        beforeScope: prevRows[prevRows.length - 1]?.answerScope ?? null,
        afterScope: nextRows[nextRows.length - 1]?.answerScope ?? null,
      });
      continue;
    }

    const isBrand = usablePrev.some((r) => r.queryContainsBrand) || usableNext.some((r) => r.queryContainsBrand);
    const beforeRuns = usablePrev.length;
    const afterRuns = usableNext.length;

    const prevBrand = sharedNormalizedValue(usablePrev, (r) => normalizeBrandName(r.brandChecked));
    const nextBrand = sharedNormalizedValue(usableNext, (r) => normalizeBrandName(r.brandChecked));
    const brandMatches = prevBrand !== null && nextBrand !== null && prevBrand === nextBrand;
    const mentionComparable =
      usablePrev.every((r) => typeof r.brandHintInPageText === 'boolean') &&
      usableNext.every((r) => typeof r.brandHintInPageText === 'boolean') &&
      brandMatches;
    const mentionBeforeHits = mentionComparable ? usablePrev.filter((r) => r.brandHintInPageText).length : null;
    const mentionAfterHits = mentionComparable ? usableNext.filter((r) => r.brandHintInPageText).length : null;
    const mentionBeforeRate = mentionComparable ? mentionBeforeHits / beforeRuns : null;
    const mentionAfterRate = mentionComparable ? mentionAfterHits / afterRuns : null;
    const mentionBefore = mentionComparable ? mentionBeforeHits > 0 : null;
    const mentionAfter = mentionComparable ? mentionAfterHits > 0 : null;

    const prevDomainKey = sharedNormalizedValue(usablePrev, (r) => normalizeDomainList(r.officialDomainChecked));
    const nextDomainKey = sharedNormalizedValue(usableNext, (r) => normalizeDomainList(r.officialDomainChecked));
    const citationsComparable =
      usablePrev.every((r) => r.citationsPresent === true) &&
      usableNext.every((r) => r.citationsPresent === true) &&
      Boolean(prevDomainKey) &&
      prevDomainKey === nextDomainKey;
    const prevOfficial = [...new Set(usablePrev.flatMap(officialUrlsOf))];
    const nextOfficial = [...new Set(usableNext.flatMap(officialUrlsOf))];
    const citationBeforeHits = citationsComparable
      ? usablePrev.filter((r) => officialUrlsOf(r).length > 0).length
      : null;
    const citationAfterHits = citationsComparable
      ? usableNext.filter((r) => officialUrlsOf(r).length > 0).length
      : null;
    const citationBeforeRate = citationsComparable ? citationBeforeHits / beforeRuns : null;
    const citationAfterRate = citationsComparable ? citationAfterHits / afterRuns : null;
    const citedBefore = citationsComparable ? citationBeforeHits > 0 : null;
    const citedAfter = citationsComparable ? citationAfterHits > 0 : null;

    const prevDomains = new Set(usablePrev.flatMap(competitorDomainsOf));
    const nextDomains = new Set(usableNext.flatMap(competitorDomainsOf));
    const signalStatusOf = (row) => String(row?.citationSignals?.status || '').trim() || null;
    const prevStatuses = usablePrev.map(signalStatusOf);
    const nextStatuses = usableNext.map(signalStatusOf);
    const signalsComparable =
      mentionComparable &&
      citationsComparable &&
      prevStatuses.every(Boolean) &&
      nextStatuses.every(Boolean);
    const countStatuses = (statuses) => {
      const counts = {};
      for (const s of statuses) {
        if (s) counts[s] = (counts[s] || 0) + 1;
      }
      return counts;
    };
    const citedUnnamedBeforeHits = signalsComparable
      ? prevStatuses.filter((s) => s === 'cited_unnamed').length
      : null;
    const citedUnnamedAfterHits = signalsComparable
      ? nextStatuses.filter((s) => s === 'cited_unnamed').length
      : null;
    const citedUnnamedBeforeRate = signalsComparable ? citedUnnamedBeforeHits / beforeRuns : null;
    const citedUnnamedAfterRate = signalsComparable ? citedUnnamedAfterHits / afterRuns : null;
    const addedOfficialUrls = citationsComparable ? nextOfficial.filter((url) => !prevOfficial.includes(url)) : [];
    const removedOfficialUrls = citationsComparable ? prevOfficial.filter((url) => !nextOfficial.includes(url)) : [];
    const addedCompetitorDomains = [...nextDomains].filter((d) => !prevDomains.has(d));
    const removedCompetitorDomains = [...prevDomains].filter((d) => !nextDomains.has(d));

    const entry = {
      engine,
      language,
      query,
      beforeRuns,
      afterRuns,
      mention: {
        comparable: mentionComparable,
        before: mentionBefore,
        after: mentionAfter,
        beforeHits: mentionBeforeHits,
        beforeRuns,
        afterHits: mentionAfterHits,
        afterRuns,
        beforeRate: mentionComparable ? roundRate(mentionBeforeRate) : null,
        afterRate: mentionComparable ? roundRate(mentionAfterRate) : null,
        change: rateChange(mentionComparable, mentionBeforeRate, mentionAfterRate),
      },
      citation: {
        comparable: citationsComparable,
        before: citedBefore,
        after: citedAfter,
        beforeHits: citationBeforeHits,
        beforeRuns,
        afterHits: citationAfterHits,
        afterRuns,
        beforeRate: citationsComparable ? roundRate(citationBeforeRate) : null,
        afterRate: citationsComparable ? roundRate(citationAfterRate) : null,
        change: rateChange(citationsComparable, citationBeforeRate, citationAfterRate),
      },
      signals: {
        comparable: signalsComparable,
        statusCountsBefore: signalsComparable ? countStatuses(prevStatuses) : null,
        statusCountsAfter: signalsComparable ? countStatuses(nextStatuses) : null,
        citedUnnamedBeforeHits,
        beforeRuns,
        citedUnnamedAfterHits,
        afterRuns,
        citedUnnamedBeforeRate: signalsComparable ? roundRate(citedUnnamedBeforeRate) : null,
        citedUnnamedAfterRate: signalsComparable ? roundRate(citedUnnamedAfterRate) : null,
        citedUnnamedChange: rateChange(signalsComparable, citedUnnamedBeforeRate, citedUnnamedAfterRate),
      },
      addedOfficialUrls,
      removedOfficialUrls,
      addedCompetitorDomains,
      removedCompetitorDomains,
    };

    if (isBrand) {
      brandPrompts.push(entry);
      continue;
    }

    promptChanges.push(entry);
    if (!byEngine[engine]) byEngine[engine] = emptyScoreBucket();
    const isRepeat = beforeRuns > 1 || afterRuns > 1;
    for (const bucket of [overall, byEngine[engine]]) {
      bucket.comparablePrompts += 1;
      if (isRepeat) bucket.hasRepeatRuns = true;
      if (mentionComparable) {
        bucket.comparableMentions += 1;
        if (mentionBefore) bucket.mentionsBefore += 1;
        if (mentionAfter) bucket.mentionsAfter += 1;
        bucket.mentionsDelta = bucket.mentionsAfter - bucket.mentionsBefore;
        bucket.mentionRunsBefore += beforeRuns;
        bucket.mentionRunsAfter += afterRuns;
        bucket.mentionHitsBefore += mentionBeforeHits;
        bucket.mentionHitsAfter += mentionAfterHits;
      }
      if (citationsComparable) {
        bucket.comparableCitations += 1;
        if (citedBefore) bucket.citationsBefore += 1;
        if (citedAfter) bucket.citationsAfter += 1;
        bucket.citationsDelta = bucket.citationsAfter - bucket.citationsBefore;
        bucket.citationRunsBefore += beforeRuns;
        bucket.citationRunsAfter += afterRuns;
        bucket.citationHitsBefore += citationBeforeHits;
        bucket.citationHitsAfter += citationAfterHits;
      }
      if (signalsComparable) {
        bucket.comparableSignals += 1;
        bucket.signalRunsBefore += beforeRuns;
        bucket.signalRunsAfter += afterRuns;
        if (citedUnnamedBeforeHits > 0) bucket.citedUnnamedBefore += 1;
        if (citedUnnamedAfterHits > 0) bucket.citedUnnamedAfter += 1;
        bucket.citedUnnamedHitsBefore += citedUnnamedBeforeHits;
        bucket.citedUnnamedHitsAfter += citedUnnamedAfterHits;
      }
    }
  }

  return {
    ok: true,
    beforeCapturedAt: beforeRows[0]?.capturedAt ?? null,
    afterCapturedAt: afterRows[0]?.capturedAt ?? null,
    overall,
    byEngine,
    promptChanges,
    brandPrompts,
    excluded,
  };
}

function signed(n) {
  return n > 0 ? `+${n}` : String(n);
}

function formatRunPair(hitsBefore, runsBefore, hitsAfter, runsAfter) {
  const pctBefore = runsBefore > 0 ? Math.round((hitsBefore / runsBefore) * 100) : 0;
  const pctAfter = runsAfter > 0 ? Math.round((hitsAfter / runsAfter) * 100) : 0;
  return `${hitsBefore}/${runsBefore} (${pctBefore}%) -> ${hitsAfter}/${runsAfter} (${pctAfter}%)`;
}

export function renderDiffMarkdown(diff) {
  const lines = ['# AI Search Visibility Diff (Comparable Prompts Only)', ''];
  const o = diff.overall;
  if (!o.comparablePrompts) {
    lines.push('No comparable non-branded prompts found between the two capture files.');
  } else {
    if (o.comparableMentions > 0) {
      const runNote = o.hasRepeatRuns
        ? ` · runs: ${formatRunPair(o.mentionHitsBefore, o.mentionRunsBefore, o.mentionHitsAfter, o.mentionRunsAfter)}`
        : '';
      lines.push(
        `- **Brand mentions (overall)**: ${o.mentionsBefore}/${o.comparableMentions} -> ${o.mentionsAfter}/${o.comparableMentions} (${signed(o.mentionsDelta)})${runNote}`,
      );
    } else {
      lines.push('- **Brand mentions (overall)**: not comparable (missing or mismatched `--brand` across rounds).');
    }
    if (o.comparableCitations > 0) {
      const runNote = o.hasRepeatRuns
        ? ` · runs: ${formatRunPair(o.citationHitsBefore, o.citationRunsBefore, o.citationHitsAfter, o.citationRunsAfter)}`
        : '';
      lines.push(
        `- **Official citations (overall)**: ${o.citationsBefore}/${o.comparableCitations} -> ${o.citationsAfter}/${o.comparableCitations} (${signed(o.citationsDelta)})${runNote}`,
      );
    }
    if (o.comparableSignals > 0 && (o.citedUnnamedHitsBefore > 0 || o.citedUnnamedHitsAfter > 0)) {
      const runNote = o.hasRepeatRuns
        ? ` · runs: ${formatRunPair(o.citedUnnamedHitsBefore, o.signalRunsBefore, o.citedUnnamedHitsAfter, o.signalRunsAfter)}`
        : '';
      lines.push(
        `- **Cited without brand mention (overall)**: ${o.citedUnnamedBefore}/${o.comparableSignals} -> ${o.citedUnnamedAfter}/${o.comparableSignals} (${signed(o.citedUnnamedAfter - o.citedUnnamedBefore)})${runNote}`,
      );
    }
    for (const [engine, bucket] of Object.entries(diff.byEngine)) {
      const mRun = bucket.hasRepeatRuns
        ? ` [${formatRunPair(bucket.mentionHitsBefore, bucket.mentionRunsBefore, bucket.mentionHitsAfter, bucket.mentionRunsAfter)}]`
        : '';
      const mPart = bucket.comparableMentions > 0
        ? `mentions ${bucket.mentionsBefore}/${bucket.comparableMentions} -> ${bucket.mentionsAfter}/${bucket.comparableMentions} (${signed(bucket.mentionsDelta)})${mRun}`
        : 'mentions n/a';
      const cRun = bucket.hasRepeatRuns
        ? ` [${formatRunPair(bucket.citationHitsBefore, bucket.citationRunsBefore, bucket.citationHitsAfter, bucket.citationRunsAfter)}]`
        : '';
      const citPart = bucket.comparableCitations > 0
        ? ` · citations ${bucket.citationsBefore}/${bucket.comparableCitations} -> ${bucket.citationsAfter}/${bucket.comparableCitations} (${signed(bucket.citationsDelta)})${cRun}`
        : '';
      lines.push(`- **${engine}**: ${mPart}${citPart}`);
    }
    lines.push('', '## Per-Prompt Changes', '');
    for (const item of diff.promptChanges) {
      const isRepeat = (item.beforeRuns ?? 1) > 1 || (item.afterRuns ?? 1) > 1;
      const mLabel = !item.mention.comparable
        ? 'n/a'
        : isRepeat
          ? formatRunPair(item.mention.beforeHits, item.mention.beforeRuns, item.mention.afterHits, item.mention.afterRuns)
          : `${item.mention.before ? 'yes' : 'no'} -> ${item.mention.after ? 'yes' : 'no'}`;
      const cLabel = !item.citation.comparable
        ? 'n/a'
        : isRepeat
          ? formatRunPair(item.citation.beforeHits, item.citation.beforeRuns, item.citation.afterHits, item.citation.afterRuns)
          : `${item.citation.before ? 'yes' : 'no'} -> ${item.citation.after ? 'yes' : 'no'}`;
      const extras = [];
      if (item.addedOfficialUrls.length) extras.push(`+cited: ${item.addedOfficialUrls.join(', ')}`);
      if (item.removedOfficialUrls.length) extras.push(`-cited: ${item.removedOfficialUrls.join(', ')}`);
      if (
        item.signals?.comparable &&
        ((item.signals.citedUnnamedBeforeHits || 0) > 0 || (item.signals.citedUnnamedAfterHits || 0) > 0)
      ) {
        extras.push(
          `cited-unnamed: ${formatRunPair(
            item.signals.citedUnnamedBeforeHits,
            item.signals.beforeRuns,
            item.signals.citedUnnamedAfterHits,
            item.signals.afterRuns,
          )}`,
        );
      }
      if (item.removedCompetitorDomains.length) extras.push(`rivals dropped: ${item.removedCompetitorDomains.slice(0, 4).join(', ')}`);
      lines.push(`- **${item.engine}** (${item.language}) "${item.query}" | mention: ${mLabel} | citation: ${cLabel}${extras.length ? ` | ${extras.join('; ')}` : ''}`);
    }
  }
  if (diff.brandPrompts.length) {
    lines.push('', `Direct-brand prompts reported separately: ${diff.brandPrompts.length}.`);
  }
  if (diff.excluded.length) {
    lines.push('', `Excluded non-comparable prompts: ${diff.excluded.length} (unmatched, language mismatch, or missing/incomplete answer).`);
  }
  return `${lines.join('\n')}\n`;
}
