/**
 * Instant site readiness checks (robots.txt AI crawlers + 14 checks split by engine), post-deploy
 * assertion verification (`verify`), and two-round capture diffing (`diff`).
 *
 * Pure, zero-dependency module shared inside the standalone skill folder: no `node:` imports,
 * no network I/O, no timers, and no top-level side effects.
 */

import { FORENSICS_FLAG_CODES } from './page-forensics.mjs';

export const ROBOTS_MAX_BYTES = 500 * 1024;
const MAX_PATTERN_LENGTH = 512;
const MAX_GLOB_STEPS = 20_000;
const EVIDENCE_CAP = 160;

export const AI_CRAWLERS = Object.freeze([
  Object.freeze({ id: 'googlebot', token: 'Googlebot', group: 'answers' }),
  Object.freeze({ id: 'oai_searchbot', token: 'OAI-SearchBot', group: 'answers' }),
  Object.freeze({ id: 'chatgpt_user', token: 'ChatGPT-User', group: 'answers' }),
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

/** Same check ids and order as the hosted OpenGEO MCP server, so both reports line up. */
export const READINESS_CHECK_IDS = Object.freeze([
  'robots_answer_bots',
  'http_ok',
  'waf_reachable',
  'noindex',
  'snippet_controls',
  'server_rendered_hero',
  'single_h1',
  'title_specific',
  'meta_description',
  'canonical_ok',
  'html_lang',
  'jsonld_valid',
  'jsonld_entity',
  'entity_sameas',
]);

export const READINESS_GAP_PRIORITY = Object.freeze([
  'robots_answer_bots',
  'http_ok',
  'noindex',
  'snippet_controls',
  'server_rendered_hero',
  'waf_reachable',
  'single_h1',
  'jsonld_valid',
  'title_specific',
  'meta_description',
  'canonical_ok',
  'jsonld_entity',
  'entity_sameas',
  'html_lang',
]);

const CHECK_LABELS = Object.freeze({
  robots_answer_bots: 'AI answer crawlers allowed in robots.txt',
  http_ok: 'Page returns a success status',
  waf_reachable: 'No bot wall in front of the page',
  noindex: 'No noindex directive',
  snippet_controls: 'No strict snippet limit',
  server_rendered_hero: 'Main copy is in the static HTML',
  single_h1: 'One descriptive H1',
  title_specific: 'Specific page title',
  meta_description: 'Useful meta description',
  canonical_ok: 'Canonical link points here',
  html_lang: 'Valid html lang attribute',
  jsonld_valid: 'JSON-LD parses',
  jsonld_entity: 'Company or product JSON-LD',
  entity_sameas: 'Organization has sameAs profile links',
});

const ENGINE_IDS = Object.freeze(['chatgpt', 'google_ai']);
const ENGINE_LABELS = Object.freeze({ chatgpt: 'ChatGPT Search', google_ai: 'Google AI' });
/** The crawler that builds each engine's answer index comes first; only that one can block the engine. */
const ENGINE_CRAWLERS = Object.freeze({ chatgpt: ['OAI-SearchBot', 'ChatGPT-User'], google_ai: ['Googlebot'] });
const INDEX_CRAWLERS = Object.freeze(ENGINE_IDS.map((id) => ENGINE_CRAWLERS[id][0]));
const HARMFUL_CANONICALS = new Set(['origin_changed', 'conflicting', 'invalid', 'nonroot_to_root']);
const MIN_SNIPPET_CHARS = 50;

const USER_AGENT_KEYS = new Set(['useragent']);
const DISALLOW_KEYS = new Set(['disallow', 'dissallow', 'dissalow', 'disalow', 'diasllow', 'disallaw']);
const ALLOW_KEYS = new Set(['allow']);
/** Non-rule lines that still belong to a group, so a User-agent line after one starts a new group. */
const OTHER_MEMBER_KEYS = new Set(['crawldelay', 'contentsignal']);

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

function summarizeCrawlers(source, crawlers) {
  const answerBots = crawlers.filter((c) => c.group === 'answers');
  return {
    source,
    answerBotsAllowed: answerBots.filter((c) => c.access === 'allowed').length,
    answerBotsTotal: answerBots.length,
    blockedAnswerBots: answerBots.filter((c) => c.access === 'blocked').map((c) => c.token),
    blockedTrainingBots: crawlers.filter((c) => c.group === 'training' && c.access === 'blocked').map((c) => c.token),
    crawlers,
  };
}

/**
 * @typedef {{ id: string, token: string, group: string }} RobotsCrawler
 * @typedef {RobotsCrawler & { access: string, rule?: string, url?: string }} RobotsCrawlerAccess
 * @typedef {{
 *   source: string,
 *   answerBotsAllowed: number,
 *   answerBotsTotal: number,
 *   blockedAnswerBots: string[],
 *   blockedTrainingBots: string[],
 *   crawlers: RobotsCrawlerAccess[],
 *   truncated?: boolean,
 *   unreadable?: boolean,
 *   httpStatus?: number,
 *   contentType?: string,
 *   blockedByWaf?: boolean,
 *   hops?: { url: string, source: string, blockedAnswerBots: string[] }[],
 * }} RobotsReport
 */

/**
 * Applies one robots.txt response to one path (RFC 9309 groups, longest match, `*` and `$`).
 * @param {{ kind: string, text?: string, truncated?: boolean, status?: number, contentType?: string, blockedByWaf?: boolean }} outcome
 * @param {string} [pathAndQuery]
 * @param {readonly RobotsCrawler[]} [crawlerList]
 * @returns {RobotsReport}
 */
export function evaluateRobotsTxt(outcome, pathAndQuery = '/', crawlerList = AI_CRAWLERS) {
  const allCrawlers = (access) => crawlerList.map((c) => ({ id: c.id, token: c.token, group: c.group, access }));

  if (outcome?.kind === 'ok') {
    if (outcome.truncated) {
      return { ...summarizeCrawlers('unavailable', allCrawlers('unknown')), truncated: true };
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
    const crawlers = crawlerList.map((crawler) => {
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
    return summarizeCrawlers('parsed', crawlers);
  }

  if (outcome?.kind === 'unreadable') {
    return {
      ...summarizeCrawlers('unavailable', allCrawlers('unknown')),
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
    return summarizeCrawlers('missing', allCrawlers('allowed'));
  }

  const wafBlocked = Boolean(outcome?.blockedByWaf) || (outcome?.kind === 'status' && [401, 403, 429].includes(outcome.status));
  return {
    ...summarizeCrawlers('unavailable', allCrawlers('unknown')),
    ...(outcome?.kind === 'status' && outcome.status ? { httpStatus: outcome.status } : {}),
    ...(wafBlocked ? { blockedByWaf: true } : {}),
  };
}

/**
 * Combines the robots.txt decisions for every URL in a redirect chain. A crawler has to be allowed on each hop
 * to reach the final page, so one block decides, and an unreadable robots.txt on any hop leaves it unknown.
 * @param {{ url: string, robots: RobotsReport }[]} hops
 * @returns {RobotsReport | null}
 */
export function mergeRobotsHops(hops) {
  if (!hops.length) return null;
  if (hops.length === 1) return hops[0].robots;
  const crawlers = hops[0].robots.crawlers.map(({ id, token, group }, index) => {
    const decisions = hops.map((hop) => ({ ...hop.robots.crawlers[index], url: hop.url }));
    const blocked = decisions.find((item) => item.access === 'blocked');
    if (blocked) return blocked;
    return { id, token, group, access: decisions.some((item) => item.access === 'unknown') ? 'unknown' : 'allowed' };
  });
  const unavailable = hops.find((hop) => hop.robots.source === 'unavailable')?.robots;
  const source = unavailable ? 'unavailable' : hops.some((hop) => hop.robots.source === 'parsed') ? 'parsed' : 'missing';
  return {
    ...unavailable,
    ...summarizeCrawlers(source, crawlers),
    hops: hops.map(({ url, robots }) => ({ url, source: robots.source, blockedAnswerBots: robots.blockedAnswerBots })),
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
  if (clean.length < 15) return false;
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

export function extractHtmlLang(staticHtml) {
  const match = HTML_LANG_RE.exec(String(staticHtml ?? ''));
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
}

const EMPTY_COPY_SIGNALS = Object.freeze({
  robotsMeta: [],
  dataNosnippetHero: false,
  canonicals: [],
  h1: [],
  mainTextUnits: 0,
  jsonLd: { validBlocks: 0, invalidBlocks: 0, entityTypes: [], organizationNodes: 0, sameAsCount: 0 },
});

function directiveTargets(scope) {
  if (scope === null || scope === 'robots' || scope === 'all' || scope === '*') return ENGINE_IDS;
  if (scope === 'googlebot') return ['google_ai'];
  if (scope === 'oai-searchbot') return ['chatgpt'];
  return [];
}

function applyDirectives(controls, scope, content) {
  for (const engine of directiveTargets(scope)) {
    for (const token of content.toLowerCase().replace(/:\s+/g, ':').split(/[,\s]+/)) {
      if (NOINDEX_TOKENS.has(token)) controls[engine].noindex = `${scope ?? 'robots'}: ${token}`;
      const limit = /^max-snippet:(\d+)$/.exec(token);
      if (token === 'nosnippet' || (limit && Number(limit[1]) < MIN_SNIPPET_CHARS)) {
        controls[engine].snippet = `${scope ?? 'robots'}: ${token}`;
      }
    }
  }
}

/**
 * Which engines a noindex or snippet limit applies to. ChatGPT search reads only the static HTML;
 * Google can act on a directive in either copy, so its rendered copy adds to the static one.
 */
function readSearchControls(copies, xRobotsTag) {
  const controls = { chatgpt: { noindex: '', snippet: '' }, google_ai: { noindex: '', snippet: '' } };
  for (const meta of copies.static.robotsMeta) applyDirectives(controls, meta.name, meta.content);
  if (copies.rendered) {
    const rendered = { chatgpt: {}, google_ai: controls.google_ai };
    for (const meta of copies.rendered.robotsMeta) applyDirectives(rendered, meta.name, meta.content);
  }
  let scope = null;
  for (const rawPart of String(xRobotsTag ?? '').split(',')) {
    let part = rawPart.trim().toLowerCase();
    const scoped = /^([a-z0-9_*-]+)\s*:\s*(.*)$/.exec(part);
    if (scoped && !COLON_DIRECTIVES.has(scoped[1])) {
      scope = scoped[1];
      part = scoped[2];
    }
    applyDirectives(controls, scope, part);
  }
  // data-nosnippet is a Google-only attribute.
  if (!controls.google_ai.snippet && (copies.static.dataNosnippetHero || copies.rendered?.dataNosnippetHero)) {
    controls.google_ai.snippet = 'data-nosnippet on main content';
  }
  return controls;
}

function copiesOf(page) {
  return { static: page?.signals?.static ?? EMPTY_COPY_SIGNALS, rendered: page?.signals?.rendered ?? null };
}

/** Evidence for a noindex that reaches ChatGPT or Google (either HTML copy or X-Robots-Tag), or '' when there is none. */
function noindexEvidence(page, xRobotsTag, controls = readSearchControls(copiesOf(page), xRobotsTag)) {
  const flag = (Array.isArray(page?.flags) ? page.flags : []).find((item) => item.code === 'noindex' && item.status === 'detected');
  if (flag) return flag.evidence || 'noindex';
  if (xRobotsTagHasNoindex(xRobotsTag)) return `X-Robots-Tag: ${xRobotsTag}`;
  return controls.chatgpt.noindex || controls.google_ai.noindex;
}

function linkHeaderCanonicals(header) {
  const out = [];
  for (const match of String(header ?? '').slice(0, 8192).matchAll(/<([^<>]{0,2048})>\s*([^,]*)/g)) {
    const rel = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s,]+))/i.exec(match[2]);
    const value = (rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? '').toLowerCase();
    if (value.split(/\s+/).includes('canonical')) out.push(match[1].trim());
  }
  return out;
}

/** How a page's canonical links relate to its own URL: missing, self, path_changed, or one of the harmful relations. */
export function canonicalRelation(hrefs, finalUrl) {
  if (!hrefs.length) return 'missing';
  const targets = new Map();
  for (const href of hrefs) {
    let resolved = null;
    try {
      resolved = href && !/\s/.test(href) ? new URL(href, finalUrl) : null;
    } catch {
      resolved = null;
    }
    if (!resolved || !/^https?:$/.test(resolved.protocol)) return 'invalid';
    targets.set(`${resolved.origin}${resolved.pathname.replace(/\/$/, '')}`, resolved);
  }
  if (targets.size > 1) return 'conflicting';
  const [target] = targets.values();
  if (target.origin !== finalUrl.origin) return 'origin_changed';
  const targetPath = target.pathname.replace(/\/$/, '');
  const ownPath = finalUrl.pathname.replace(/\/$/, '');
  if (targetPath === ownPath) return 'self';
  return targetPath === '' ? 'nonroot_to_root' : 'path_changed';
}

function hasReadableHero(copy) {
  return copy.mainTextUnits >= 40 && (copy.h1.length > 0 || copy.mainTextUnits >= 80);
}

function readinessLabel(blockers, risks, crawlerUnknown) {
  if (blockers.length) return 'blocked';
  if (crawlerUnknown) return 'unknown';
  return risks.length ? 'at_risk' : 'ready';
}

/**
 * Runs the 14 readiness checks and splits the result by engine. `checks` is the combined view; `engines`
 * keeps the differences: ChatGPT search needs OAI-SearchBot plus text in the static HTML, while Google's AI
 * answers need Googlebot and can use the rendered HTML when a copy is available.
 */
export function evaluateSiteReadiness({
  forensics,
  robots = null,
  finalUrl,
  httpStatus = 200,
  xRobotsTag = null,
  linkHeader = null,
  staticHtml = '',
  challenged = false,
}) {
  let parsedFinal = null;
  try {
    parsedFinal = new URL(finalUrl || forensics?.url || '');
  } catch {
    parsedFinal = null;
  }
  const host = parsedFinal?.hostname ?? '';
  const flags = Array.isArray(forensics?.flags) ? forensics.flags : [];
  const flagOf = (code) => flags.find((item) => item.code === code) ?? null;
  const copies = copiesOf(forensics);
  const googleCopy = copies.rendered ?? copies.static;

  // A bare 403, 429 or 503 is an HTTP error; it is a bot wall only when the response carried a challenge.
  const wafBlocked = challenged || Boolean(forensics?.coverage?.blocked);
  const httpOk = httpStatus >= 200 && httpStatus < 300;

  const results = new Map();
  const addCheck = (id, pass, evidence = '', status = pass ? 'pass' : 'fail') => {
    const capped = capEvidence(evidence);
    results.set(id, { id, pass, status, ...(capped ? { evidence: capped } : {}) });
  };
  const engines = {};
  for (const id of ENGINE_IDS) {
    const crawlers = {};
    for (const token of ENGINE_CRAWLERS[id]) {
      crawlers[token] = robots?.crawlers?.find((crawler) => crawler.token === token)?.access ?? 'unknown';
    }
    engines[id] = { readiness: 'unknown', blockers: [], risks: [], crawlers, htmlSource: 'static' };
  }
  if (copies.rendered) engines.google_ai.htmlSource = 'rendered';
  const { chatgpt, google_ai: googleAi } = engines;

  const blockedIndexCrawler = robots?.crawlers?.find((c) => c.access === 'blocked' && INDEX_CRAWLERS.includes(c.token));
  if (robots === null) {
    addCheck('robots_answer_bots', null, 'robots.txt was skipped', 'unknown');
  } else if (blockedIndexCrawler) {
    const { token, rule, url } = blockedIndexCrawler;
    addCheck('robots_answer_bots', false, `${token}: ${rule || 'Disallow'}${url ? ` (${url})` : ''}`);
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
    const others = robots.blockedAnswerBots;
    addCheck(
      'robots_answer_bots',
      true,
      `${INDEX_CRAWLERS.join(' and ')} allowed${others.length ? `; ${others.join(', ')} blocked` : ''}`,
    );
  }
  for (const engine of Object.values(engines)) {
    if (Object.values(engine.crawlers)[0] === 'blocked') engine.blockers.push('robots_answer_bots');
  }

  addCheck('http_ok', httpOk, `HTTP ${httpStatus}`);
  if (!wafBlocked && (httpStatus === 403 || httpStatus === 429)) {
    addCheck('waf_reachable', null, `HTTP ${httpStatus} without a recognizable challenge page`, 'unknown');
  } else {
    addCheck('waf_reachable', !wafBlocked, wafBlocked ? `Bot challenge (HTTP ${httpStatus})` : `HTTP ${httpStatus}`);
  }

  if (wafBlocked || !httpOk) {
    const note = wafBlocked
      ? `Blocked by WAF or bot wall (HTTP ${httpStatus})`
      : `Not checked because the page returned HTTP ${httpStatus}`;
    for (const id of READINESS_CHECK_IDS) {
      if (!results.has(id)) addCheck(id, null, note, 'unknown');
    }
    for (const engine of Object.values(engines)) {
      // A challenge or a rate limit may only apply to this client, so neither proves the engine is blocked.
      if (wafBlocked) engine.risks.push('waf_reachable');
      else if (httpStatus === 429) engine.risks.push('http_ok');
      else engine.blockers.push('http_ok');
      engine.readiness = engine.blockers.length ? 'blocked' : 'unknown';
    }
  } else {
    const controls = readSearchControls(copies, xRobotsTag);
    const noindex = noindexEvidence(forensics, xRobotsTag, controls);
    addCheck('noindex', !noindex, noindex);

    const snippetLimit = controls.chatgpt.snippet || controls.google_ai.snippet;
    addCheck('snippet_controls', !snippetLimit, snippetLimit);

    const jsOnlyFlag = flagOf('content_only_after_js');
    const units = copies.static.mainTextUnits;
    const heroServerRendered = jsOnlyFlag?.status !== 'detected' && hasReadableHero(copies.static);
    addCheck(
      'server_rendered_hero',
      heroServerRendered,
      heroServerRendered ? `${units} static words` : jsOnlyFlag?.status === 'detected' ? jsOnlyFlag.evidence : `only ${units} static words`,
    );

    const h1 = copies.static.h1;
    if (!heroServerRendered) {
      addCheck('single_h1', null, 'Not measurable until the main copy is in the static HTML', 'unknown');
    } else {
      addCheck('single_h1', h1.length === 1 && h1[0].length >= 6, h1.length === 1 ? h1[0] : `${h1.length} static H1 tags`);
    }

    const title = forensics?.head?.title ?? '';
    addCheck('title_specific', isTitleSpecific(title, host), title);

    const metaDescription = forensics?.head?.metaDescription ?? '';
    addCheck('meta_description', metaDescription.trim().length >= 40, metaDescription);

    const relationOf = (copy) =>
      parsedFinal ? canonicalRelation([...copy.canonicals, ...linkHeaderCanonicals(linkHeader)], parsedFinal) : 'invalid';
    const staticRelation = relationOf(copies.static);
    const googleRelation = relationOf(googleCopy);
    const badRelation = [staticRelation, googleRelation].find((relation) => HARMFUL_CANONICALS.has(relation));
    const canonical = forensics?.head?.canonical ?? '';
    addCheck(
      'canonical_ok',
      !badRelation,
      badRelation ? `${badRelation}${canonical ? `: ${canonical}` : ''}` : canonical || 'no canonical link declared',
    );

    const htmlLang = extractHtmlLang(staticHtml);
    addCheck('html_lang', VALID_LANG_TAG_RE.test(htmlLang), htmlLang);

    const schemas = [copies.static.jsonLd, copies.rendered?.jsonLd].filter(Boolean);
    const invalidBlocks = Math.max(...schemas.map((schema) => schema.invalidBlocks));
    addCheck('jsonld_valid', invalidBlocks === 0, invalidBlocks ? `${invalidBlocks} JSON-LD block(s) with invalid JSON` : '');

    const entityTypes = [...new Set(schemas.flatMap((schema) => schema.entityTypes))];
    if (!entityTypes.length && forensics?.coverage?.truncated) {
      addCheck('jsonld_entity', null, 'The HTML was cut off before all structured data was read', 'unknown');
    } else {
      addCheck('jsonld_entity', entityTypes.length > 0, entityTypes.join(', '));
    }

    const sameAsCount = Math.max(...schemas.map((schema) => schema.sameAsCount));
    if (!schemas.some((schema) => schema.organizationNodes > 0)) {
      addCheck('entity_sameas', null, 'Not measurable until an Organization JSON-LD block is present', 'unknown');
    } else {
      addCheck('entity_sameas', sameAsCount > 0, `${sameAsCount} sameAs profile link(s)`);
    }

    const addEngineResult = (engine, control, relation, schema, heroMissing) => {
      if (control.noindex) engine.blockers.push('noindex');
      if (control.snippet) engine.risks.push('snippet_controls');
      if (heroMissing) engine.risks.push('server_rendered_hero');
      if (HARMFUL_CANONICALS.has(relation)) engine.risks.push('canonical_ok');
      if (schema.invalidBlocks > 0) engine.risks.push('jsonld_valid');
      const [indexAccess] = Object.values(engine.crawlers);
      engine.readiness = readinessLabel(engine.blockers, engine.risks, indexAccess === 'unknown');
    };
    addEngineResult(chatgpt, controls.chatgpt, staticRelation, copies.static.jsonLd, !heroServerRendered);
    // Google runs JavaScript, so thin static HTML alone does not show what it can read.
    const googleHeroMissing = Boolean(copies.rendered) && !hasReadableHero(copies.rendered);
    addEngineResult(googleAi, controls.google_ai, googleRelation, googleCopy.jsonLd, googleHeroMissing);
  }

  const checks = READINESS_CHECK_IDS.map((id) => results.get(id));
  const countOf = (status) => checks.filter((item) => item.status === status).length;
  return {
    passed: countOf('pass'),
    failed: countOf('fail'),
    unknown: countOf('unknown'),
    total: checks.length,
    blockedByWaf: wafBlocked,
    engines,
    topGaps: READINESS_GAP_PRIORITY.filter((id) => results.get(id).status === 'fail').slice(0, 4),
    checks,
    heroSemanticCriteria: wafBlocked || !httpOk ? [] : [...HERO_SEMANTIC_CHECK_IDS],
  };
}

function markdownCell(value) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  return clean.replace(/([\\`*_|<>[\]])/g, '\\$1');
}

/** One page's 14 checks and per-engine readiness as Markdown. Page text appears only as escaped evidence. */
export function renderReadinessMarkdown({ url, readiness, robots = null, checkedAt = '', error = '' }) {
  const failing = `${readiness.passed}/${readiness.total} passed, ${readiness.failed} failed, ${readiness.unknown} unknown`;
  const lines = [
    '# AI Search Readiness',
    '',
    `- **Page**: ${markdownCell(url)}`,
    ...(checkedAt ? [`- **Checked**: ${markdownCell(checkedAt)}`] : []),
    ...(error ? [`- **Problem**: ${markdownCell(error)}`] : []),
    `- **Checks**: ${failing}`,
    '',
    '## Readiness by Engine',
    '',
    '| Engine | Readiness | Blockers | Risks | Crawlers | HTML used |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  const listIds = (ids) => (ids.length ? ids.map((id) => `\`${id}\``).join(', ') : 'none');
  for (const id of ENGINE_IDS) {
    const engine = readiness.engines[id];
    const crawlers = Object.entries(engine.crawlers).map(([token, access]) => `${token} ${access}`).join(', ');
    lines.push(
      `| ${ENGINE_LABELS[id]} | **${engine.readiness.replace('_', ' ')}** | ${listIds(engine.blockers)} | ${listIds(engine.risks)} | ${crawlers} | ${engine.htmlSource} |`,
    );
  }
  if (readiness.topGaps.length) {
    lines.push('', '## Fix First', '');
    readiness.topGaps.forEach((id, index) => lines.push(`${index + 1}. ${CHECK_LABELS[id]} (\`${id}\`)`));
  }
  lines.push('', `## ${readiness.total} Checks`, '', '| Check | Status | Evidence |', '| --- | --- | --- |');
  for (const item of readiness.checks) {
    lines.push(`| ${CHECK_LABELS[item.id]} (\`${item.id}\`) | ${item.status.toUpperCase()} | ${markdownCell(item.evidence)} |`);
  }
  const otherAnswerBots = (robots?.blockedAnswerBots ?? []).filter((token) => !INDEX_CRAWLERS.includes(token));
  if (otherAnswerBots.length) {
    lines.push(
      '',
      `Other answer crawlers blocked in robots.txt: ${otherAnswerBots.join(', ')}. ChatGPT Search and Google can still index the page.`,
    );
  }
  if (robots?.blockedTrainingBots?.length) {
    lines.push(
      '',
      `Training crawlers blocked in robots.txt: ${robots.blockedTrainingBots.join(', ')}. This is a separate choice and does not affect AI search answers.`,
    );
  }
  lines.push('', 'These checks show whether engines can reach and read the page. They do not predict mentions or citations.');
  return `${lines.join('\n')}\n`;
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

/**
 * The names an assertion value may use, or null for checks that take free text.
 * @param {string} check
 * @returns {readonly string[] | null}
 */
export function assertionValuesFor(check) {
  if (check === 'flag_absent' || check === 'flag_present') return FORENSICS_FLAG_CODES;
  return check === 'readiness_pass' ? READINESS_CHECK_IDS : null;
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
      const allowedValues = assertionValuesFor(assertion.check);
      if (allowedValues && !allowedValues.includes(assertion.value)) {
        results.push({
          ...base,
          status: 'fail',
          detail: `Unknown ${assertion.check} value "${assertion.value}"; use one of ${allowedValues.join(', ')}.`,
        });
        continue;
      }

      const requestedUrl = entry?.requestedUrl || targetUrl;
      const loadedUrl = entry?.page?.url || entry?.url;
      if (requestedUrl && loadedUrl && !isBenignRedirect(requestedUrl, loadedUrl)) {
        results.push({
          ...base,
          status: 'fail',
          detail: `Target URL redirected to a different page (${requestedUrl} -> ${loadedUrl}).`,
        });
        continue;
      }

      // Readiness also exists for HTTP error responses, so it is read before the page itself is required.
      if (assertion.check === 'readiness_pass' && entry && (entry.readiness || entry.page)) {
        const item = entry.readiness?.checks?.find((check) => check.id === assertion.value);
        const status = item?.status === 'pass' || item?.status === 'fail' ? item.status : 'unknown';
        const outcome = status === 'pass' ? 'passes' : status === 'fail' ? 'still fails' : 'is unknown';
        results.push({
          ...base,
          status,
          detail: `Readiness check "${assertion.value}" ${outcome}${item?.evidence ? ` (${item.evidence})` : ''}.`,
        });
        continue;
      }

      if (!entry || entry.error || !entry.page) {
        results.push({
          ...base,
          // A rate limit says nothing about the page itself.
          status: entry?.httpStatus === 429 ? 'unknown' : 'fail',
          detail: entry?.error || 'Target page could not be loaded.',
        });
        continue;
      }

      const page = entry.page;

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
      const noindex = allowedValues && assertion.value === 'noindex' ? noindexEvidence(page, entry.xRobotsTag) : '';

      if (assertion.check === 'flag_absent') {
        if (noindex) {
          results.push({ ...base, status: 'fail', detail: `Page still sets noindex (${noindex}).` });
          continue;
        }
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
        if (noindex) {
          results.push({ ...base, status: 'pass', detail: `Page sets noindex (${noindex}).` });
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

function isPersonalizedTempChat(row) {
  const cond = row?.conditions;
  if (!cond) return false;
  if (typeof cond === 'string') return cond.includes('temporary_chat_personalized');
  return cond?.mode === 'temporary_chat_personalized';
}

function isUsableCaptureRow(row) {
  return Boolean(row && USABLE_ANSWER_SCOPES.has(row.answerScope) && row.answerComplete !== false && !isPersonalizedTempChat(row));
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
    mentionRateBefore: null,
    mentionRateAfter: null,
    mentionRateDelta: null,
    mentionPromptRateBefore: null,
    mentionPromptRateAfter: null,
    mentionPromptRateDelta: null,
    comparableFirstPicks: 0,
    firstPicksBefore: 0,
    firstPicksAfter: 0,
    firstPicksDelta: 0,
    firstPickRunsBefore: 0,
    firstPickRunsAfter: 0,
    firstPickHitsBefore: 0,
    firstPickHitsAfter: 0,
    firstPickRateBefore: null,
    firstPickRateAfter: null,
    firstPickRateDelta: null,
    firstPickPromptRateBefore: null,
    firstPickPromptRateAfter: null,
    firstPickPromptRateDelta: null,
    comparableCitations: 0,
    citationsBefore: 0,
    citationsAfter: 0,
    citationsDelta: 0,
    citationRunsBefore: 0,
    citationRunsAfter: 0,
    citationHitsBefore: 0,
    citationHitsAfter: 0,
    citationRateBefore: null,
    citationRateAfter: null,
    citationRateDelta: null,
    citationPromptRateBefore: null,
    citationPromptRateAfter: null,
    citationPromptRateDelta: null,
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

/** Hit rates over every counted run, so 1/1 before and 2/10 after reads as a drop. */
function setBucketRates(bucket, metric) {
  const before = bucket[`${metric}RunsBefore`];
  const after = bucket[`${metric}RunsAfter`];
  if (!before || !after) return;
  const beforeRate = bucket[`${metric}HitsBefore`] / before;
  const afterRate = bucket[`${metric}HitsAfter`] / after;
  bucket[`${metric}RateBefore`] = roundRate(beforeRate);
  bucket[`${metric}RateAfter`] = roundRate(afterRate);
  bucket[`${metric}RateDelta`] = roundRate(afterRate - beforeRate);
}

/** Rows with a settled #1 Pick verdict. Older captures, unclear rankings and brand-named prompts stay out of the denominator. */
function settledFirstPickRows(rows) {
  return rows.filter((row) => row?.firstPick?.status === 'yes' || row?.firstPick?.status === 'no');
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
      const personalizedExcluded =
        (!usablePrev.length && prevRows.some(isPersonalizedTempChat)) ||
        (!usableNext.length && nextRows.some(isPersonalizedTempChat));
      excluded.push({
        engine,
        language,
        query,
        reason: personalizedExcluded ? 'personalized_temporary_chat' : 'not_comparable_answer',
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
    const normalizeNamesakes = (val) =>
      String(val || '')
        .toLowerCase()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .sort()
        .join(',');
    const prevNamesakes = sharedNormalizedValue(usablePrev, (r) => normalizeNamesakes(r.namesakesChecked));
    const nextNamesakes = sharedNormalizedValue(usableNext, (r) => normalizeNamesakes(r.namesakesChecked));
    const namesakesMatch = prevNamesakes !== null && nextNamesakes !== null && prevNamesakes === nextNamesakes;
    const brandMatches = prevBrand !== null && nextBrand !== null && prevBrand === nextBrand && namesakesMatch;
    const mentionComparable =
      usablePrev.every((r) => typeof r.brandHintInPageText === 'boolean') &&
      usableNext.every((r) => typeof r.brandHintInPageText === 'boolean') &&
      brandMatches;
    const mentionBeforeHits = mentionComparable ? usablePrev.filter((r) => r.brandHintInPageText && !r.ambiguousMention).length : null;
    const mentionAfterHits = mentionComparable ? usableNext.filter((r) => r.brandHintInPageText && !r.ambiguousMention).length : null;
    const mentionBeforeRate = mentionComparable ? mentionBeforeHits / beforeRuns : null;
    const mentionAfterRate = mentionComparable ? mentionAfterHits / afterRuns : null;
    const mentionBefore = mentionComparable ? mentionBeforeHits > 0 : null;
    const mentionAfter = mentionComparable ? mentionAfterHits > 0 : null;

    const pickPrev = settledFirstPickRows(usablePrev).filter((r) => !r.ambiguousMention);
    const pickNext = settledFirstPickRows(usableNext).filter((r) => !r.ambiguousMention);
    const pickComparable = brandMatches && Boolean(prevBrand) && !isBrand && pickPrev.length > 0 && pickNext.length > 0;
    const pickBeforeHits = pickComparable ? pickPrev.filter((r) => r.firstPick.status === 'yes' && !r.ambiguousMention).length : null;
    const pickAfterHits = pickComparable ? pickNext.filter((r) => r.firstPick.status === 'yes' && !r.ambiguousMention).length : null;
    const pickBeforeRate = pickComparable ? pickBeforeHits / pickPrev.length : null;
    const pickAfterRate = pickComparable ? pickAfterHits / pickNext.length : null;

    const prevDomainKey = sharedNormalizedValue(usablePrev, (r) => normalizeDomainList(r.officialDomainChecked));
    const nextDomainKey = sharedNormalizedValue(usableNext, (r) => normalizeDomainList(r.officialDomainChecked));
    const citationsComparable =
      usablePrev.every(
        (r) =>
          r.citationsPresent === true &&
          r.citationsComplete !== false &&
          r.citationSource !== 'body_links' &&
          r.citationSource !== 'unknown',
      ) &&
      usableNext.every(
        (r) =>
          r.citationsPresent === true &&
          r.citationsComplete !== false &&
          r.citationSource !== 'body_links' &&
          r.citationSource !== 'unknown',
      ) &&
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
      firstPick: {
        comparable: pickComparable,
        before: pickComparable ? pickBeforeHits > 0 : null,
        after: pickComparable ? pickAfterHits > 0 : null,
        beforeHits: pickBeforeHits,
        beforeRuns: pickPrev.length,
        afterHits: pickAfterHits,
        afterRuns: pickNext.length,
        beforeRate: pickComparable ? roundRate(pickBeforeRate) : null,
        afterRate: pickComparable ? roundRate(pickAfterRate) : null,
        change: rateChange(pickComparable, pickBeforeRate, pickAfterRate),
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
      if (pickComparable) {
        bucket.comparableFirstPicks += 1;
        if (pickBeforeHits > 0) bucket.firstPicksBefore += 1;
        if (pickAfterHits > 0) bucket.firstPicksAfter += 1;
        bucket.firstPicksDelta = bucket.firstPicksAfter - bucket.firstPicksBefore;
        bucket.firstPickRunsBefore += pickPrev.length;
        bucket.firstPickRunsAfter += pickNext.length;
        bucket.firstPickHitsBefore += pickBeforeHits;
        bucket.firstPickHitsAfter += pickAfterHits;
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

  const applyPromptAverages = (bucket, entries) => {
    for (const metric of ['mention', 'firstPick', 'citation']) {
      const matched = entries.filter((item) => item[metric]?.comparable);
      if (!matched.length) continue;
      const beforeAvg = matched.reduce((sum, item) => sum + item[metric].beforeRate, 0) / matched.length;
      const afterAvg = matched.reduce((sum, item) => sum + item[metric].afterRate, 0) / matched.length;
      bucket[`${metric}PromptRateBefore`] = roundRate(beforeAvg);
      bucket[`${metric}PromptRateAfter`] = roundRate(afterAvg);
      bucket[`${metric}PromptRateDelta`] = roundRate(afterAvg - beforeAvg);
    }
  };

  for (const bucket of [overall, ...Object.values(byEngine)]) {
    for (const metric of ['mention', 'firstPick', 'citation']) setBucketRates(bucket, metric);
  }
  applyPromptAverages(overall, promptChanges);
  for (const [eng, bucket] of Object.entries(byEngine)) {
    applyPromptAverages(bucket, promptChanges.filter((item) => item.engine === eng));
  }

  const warnings = [];
  if (promptChanges.length >= 2) {
    const ratios = new Set(promptChanges.map((item) => `${item.beforeRuns}:${item.afterRuns}`));
    const weightShifted = promptChanges.some((item) => item.beforeRuns !== item.afterRuns);
    if (weightShifted && ratios.size > 1) {
      warnings.push(
        'Per-prompt repeat counts shifted differently between before and after rounds; inspect equal-weight prompt averages alongside pooled run rates.',
      );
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
    warnings,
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

/** The three scorecard metrics, always reported separately and in the same order as the dashboard. */
const DIFF_METRICS = Object.freeze([
  { key: 'mention', plural: 'mentions', comparable: 'comparableMentions', overall: 'Brand mentions', short: 'mentions', label: 'mention' },
  { key: 'firstPick', plural: 'firstPicks', comparable: 'comparableFirstPicks', overall: '#1 Pick', short: '#1 pick', label: '#1 pick' },
  { key: 'citation', plural: 'citations', comparable: 'comparableCitations', overall: 'Official site citations', short: 'citations', label: 'citation' },
]);

function promptCounts(bucket, metric) {
  const total = bucket[metric.comparable];
  const before = bucket[`${metric.plural}Before`];
  const after = bucket[`${metric.plural}After`];
  return `${before}/${total} -> ${after}/${total} (${signed(bucket[`${metric.plural}Delta`])})`;
}

function runRates(bucket, metric) {
  const pair = formatRunPair(
    bucket[`${metric.key}HitsBefore`],
    bucket[`${metric.key}RunsBefore`],
    bucket[`${metric.key}HitsAfter`],
    bucket[`${metric.key}RunsAfter`],
  );
  return `${pair}, ${signed(Math.round(bucket[`${metric.key}RateDelta`] * 100))} pp`;
}

function promptChangeLabel(change, isRepeat) {
  if (!change?.comparable) return 'n/a';
  if (isRepeat) return formatRunPair(change.beforeHits, change.beforeRuns, change.afterHits, change.afterRuns);
  return `${change.before ? 'yes' : 'no'} -> ${change.after ? 'yes' : 'no'}`;
}

const NOT_COMPARABLE_NOTES = Object.freeze({
  mention: 'not comparable (missing or mismatched `--brand` across rounds).',
  firstPick: 'not comparable (no clear ranking in both rounds, or an older capture without `firstPick`).',
  citation: 'not comparable (no visible citations in both rounds, or a missing or mismatched `--domain`).',
});

export function renderDiffMarkdown(diff) {
  const lines = ['# AI Search Visibility Diff (Comparable Prompts Only)', ''];
  const o = diff.overall;
  if (!o.comparablePrompts) {
    lines.push('No comparable non-branded prompts found between the two capture files.');
  } else {
    for (const metric of DIFF_METRICS) {
      lines.push(
        o[metric.comparable] > 0
          ? `- **${metric.overall} (overall)**: ${promptCounts(o, metric)} · runs: ${runRates(o, metric)}`
          : `- **${metric.overall} (overall)**: ${NOT_COMPARABLE_NOTES[metric.key]}`,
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
      const parts = DIFF_METRICS.map((metric) =>
        bucket[metric.comparable] > 0
          ? `${metric.short} ${promptCounts(bucket, metric)} [${runRates(bucket, metric)}]`
          : `${metric.short} n/a`,
      );
      lines.push(`- **${engine}**: ${parts.join(' · ')}`);
    }
    lines.push('', '## Per-Prompt Changes', '');
    for (const item of diff.promptChanges) {
      const isRepeat = (item.beforeRuns ?? 1) > 1 || (item.afterRuns ?? 1) > 1;
      const labels = DIFF_METRICS.map((metric) => `${metric.label}: ${promptChangeLabel(item[metric.key], isRepeat)}`);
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
      lines.push(`- **${item.engine}** (${item.language}) "${item.query}" | ${labels.join(' | ')}${extras.length ? ` | ${extras.join('; ')}` : ''}`);
    }
  }
  if (Array.isArray(diff.warnings) && diff.warnings.length) {
    lines.push('', '## Warnings', '');
    for (const w of diff.warnings) lines.push(`- ${w}`);
  }
  if (diff.brandPrompts.length) {
    lines.push('', `Direct-brand prompts reported separately: ${diff.brandPrompts.length}.`);
  }
  if (diff.excluded.length) {
    lines.push('', `Excluded non-comparable prompts: ${diff.excluded.length} (unmatched, language mismatch, or missing/incomplete answer).`);
  }
  return `${lines.join('\n')}\n`;
}
