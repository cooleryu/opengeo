/**
 * Shared, zero-dependency, pure browser answer extraction helpers.
 * Used by both standalone quick-check.mjs and OpenGEO's scripts/browser-collector.mjs (agent mode).
 * Must stay pure: no node: imports, no network/timers/globals, no CJK literal characters.
 */

export const AI_OVERVIEW_HEADING_LANGS = new Set(['en', 'zh']);

export const SECRET_QUERY_KEY =
  /^(?:auth|authorization|cookie|set-cookie|password|passwd|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|client[_-]?secret|session|session[_-]?id|sid|sig|signature)$/i;

export const SECRET_HASH_PATTERN =
  /(?:^|[#&])(?:access[_-]?token|id[_-]?token|refresh[_-]?token|token|api[_-]?key|secret|auth|session[_-]?id)=/i;

export const GOOGLE_CCTLD = new Set([
  'com', 'ad', 'ae', 'al', 'am', 'as', 'at', 'az', 'ba', 'be', 'bf', 'bg', 'bi', 'bj', 'bs', 'bt', 'by',
  'ca', 'cat', 'cd', 'cf', 'cg', 'ch', 'ci', 'cl', 'cm', 'cn', 'cv', 'cz', 'de', 'dj', 'dk', 'dm', 'dz',
  'ee', 'es', 'fi', 'fm', 'fr', 'ga', 'ge', 'gg', 'gl', 'gm', 'gr', 'gy', 'hn', 'hr', 'ht', 'hu', 'ie',
  'im', 'iq', 'is', 'it', 'je', 'jo', 'kg', 'ki', 'kz', 'la', 'li', 'lk', 'lt', 'lu', 'lv', 'md', 'me',
  'mg', 'mk', 'ml', 'mn', 'mu', 'mv', 'mw', 'ne', 'nl', 'no', 'nr', 'nu', 'pl', 'pn', 'ps', 'pt', 'ro',
  'rs', 'ru', 'rw', 'sc', 'se', 'sh', 'si', 'sk', 'sm', 'sn', 'so', 'sr', 'st', 'td', 'tg', 'tl', 'tm',
  'tn', 'to', 'tt', 'vg', 'vu', 'ws',
]);

export const GOOGLE_SECOND_LEVEL_CCTLD = new Set([
  'co.ao', 'co.bw', 'co.ck', 'co.cr', 'co.id', 'co.il', 'co.in', 'co.jp', 'co.ke', 'co.kr', 'co.ls',
  'co.ma', 'co.mz', 'co.nz', 'co.th', 'co.tz', 'co.ug', 'co.uk', 'co.uz', 'co.ve', 'co.vi', 'co.za',
  'co.zm', 'co.zw', 'com.af', 'com.ag', 'com.ar', 'com.au', 'com.bd', 'com.bh', 'com.bn', 'com.bo',
  'com.br', 'com.bz', 'com.co', 'com.cu', 'com.cy', 'com.do', 'com.ec', 'com.eg', 'com.et', 'com.fj',
  'com.gh', 'com.gi', 'com.gt', 'com.hk', 'com.jm', 'com.kh', 'com.kw', 'com.lb', 'com.ly', 'com.mm',
  'com.mt', 'com.mx', 'com.my', 'com.na', 'com.ng', 'com.ni', 'com.np', 'com.om', 'com.pa', 'com.pe',
  'com.pg', 'com.ph', 'com.pk', 'com.pr', 'com.py', 'com.qa', 'com.sa', 'com.sb', 'com.sg', 'com.sl',
  'com.sv', 'com.tj', 'com.tr', 'com.tw', 'com.ua', 'com.uy', 'com.vc', 'com.vn',
]);

export const INTERNAL_IGNORE_HOSTS = new Set([
  'chatgpt.com',
  'chat.openai.com',
  'openai.com',
  'auth.openai.com',
  'google.com',
  'www.google.com',
  'accounts.google.com',
  'support.google.com',
  'policies.google.com',
  'maps.google.com',
  'translate.google.com',
  'webcache.googleusercontent.com',
]);

export function normalizeHost(host) {
  return String(host || '')
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
}

export function isGenuineGoogleSearchHost(hostname) {
  const h = normalizeHost(hostname);
  if (!h.startsWith('google.')) return false;
  const suffix = h.slice('google.'.length);
  return GOOGLE_CCTLD.has(suffix) || GOOGLE_SECOND_LEVEL_CCTLD.has(suffix);
}

export function sanitizeUrl(urlString) {
  let u;
  try {
    u = new URL(urlString);
  } catch {
    return '';
  }
  if (!['http:', 'https:'].includes(u.protocol)) return '';
  if (u.href.length > 16000 || /\s/.test(u.href)) return '';
  u.username = '';
  u.password = '';
  for (const key of [...u.searchParams.keys()]) {
    if (SECRET_QUERY_KEY.test(key)) {
      u.searchParams.delete(key);
    }
  }
  if (u.hash && SECRET_HASH_PATTERN.test(u.hash)) {
    u.hash = '';
  }
  return u.href;
}

export function extractRegistrableDomain(urlString) {
  try {
    const u = new URL(urlString);
    return normalizeHost(u.hostname);
  } catch {
    return '';
  }
}

export function unwrapDirectRedirect(urlString) {
  try {
    const u = new URL(urlString);
    if (isGenuineGoogleSearchHost(u.hostname) && u.pathname === '/url') {
      const target = u.searchParams.get('q') || u.searchParams.get('url');
      if (target && /^https?:\/\//i.test(target)) {
        return sanitizeUrl(target) || '';
      }
    }
  } catch {
    // ignore malformed URL
  }
  return sanitizeUrl(urlString) || '';
}

export function isOpaqueGoogleGoto(urlString) {
  try {
    const u = new URL(urlString);
    return (
      u.protocol === 'https:' &&
      !u.port &&
      isGenuineGoogleSearchHost(u.hostname) &&
      u.pathname === '/goto' &&
      Boolean(u.searchParams.get('url'))
    );
  } catch {
    return false;
  }
}

export function isCitationCandidate(url) {
  if (isOpaqueGoogleGoto(url)) return true;
  const host = extractRegistrableDomain(url);
  return Boolean(host) && !INTERNAL_IGNORE_HOSTS.has(host) && !isGenuineGoogleSearchHost(host);
}

export function cleanCapturedText(raw) {
  return String(raw || '')
    .replace(/\u00a0/g, ' ')
    // Zero-width, directional marks, and bidi embedding / override / isolate controls.
    .replace(/[\u200b-\u200f\ufeff\u202a-\u202e\u2066-\u2069]/g, '')
    // Unicode Tag characters can smuggle invisible instructions into agent context.
    .replace(/[\u{E0000}-\u{E007F}]/gu, '')
    .replace(/\n?\[Highlight (?:start|end)\]\n?/gi, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function splitGoogleAiOverview(pageText) {
  const text = String(pageText || '');
  // Simplified-Chinese Google UI labels are written as escapes so plugin/ stays free of CJK text.
  const headingRe = /(?:^|\n)[ \t]*(?:AI Overview|AI \u6982\u89c8)[ \t]*(?:\n|$)/i;
  const boundaryRe =
    /(?:^|\n)[ \t]*(?:Web results|Search Results|People also ask|Discussions and forums|Related searches|Sponsored|More results|Dive deeper in AI Mode|\u7f51\u9875\u641c\u7d22\u7ed3\u679c|\u641c\u7d22\u7ed3\u679c|\u5927\u5bb6\u8fd8\u5728\u95ee|\u76f8\u5173\u641c\u7d22|\u8d5e\u52a9\u5546\u5e7f\u544a)[ \t]*(?:\n|$)/i;

  const headerMatch = headingRe.exec(text);
  if (!headerMatch) {
    return { hasAiOverview: false, aiOverviewText: '', organicText: text, boundaryFound: false };
  }

  // If an organic results section starts before the heading, there is no standalone AI Overview above Web results.
  const preText = text.slice(0, headerMatch.index);
  if (/(?:^|\n)[ \t]*(?:Web results|\u7f51\u9875\u641c\u7d22\u7ed3\u679c)[ \t]*(?:\n|$)/i.test(preText)) {
    return { hasAiOverview: false, aiOverviewText: '', organicText: text, boundaryFound: false };
  }

  const afterHeader = text.slice(headerMatch.index).trimStart();
  const afterHeadingLineIdx = afterHeader.indexOf('\n');
  const body = afterHeadingLineIdx >= 0 ? afterHeader.slice(afterHeadingLineIdx) : '';
  const boundaryMatch = boundaryRe.exec(body);
  if (boundaryMatch && afterHeadingLineIdx >= 0) {
    const splitAt = afterHeadingLineIdx + boundaryMatch.index;
    return {
      hasAiOverview: true,
      aiOverviewText: afterHeader.slice(0, splitAt).trim(),
      organicText: afterHeader.slice(splitAt).trim(),
      boundaryFound: true,
    };
  }
  const disclaimerMatch =
    /(?:AI responses may include mistakes|AI \u56de\u7b54\u53ef\u80fd\u5305\u542b\u9519\u8bef)[^\n]*/i.exec(afterHeader);
  if (disclaimerMatch) {
    const endIdx = disclaimerMatch.index + disclaimerMatch[0].length;
    return {
      hasAiOverview: true,
      aiOverviewText: afterHeader.slice(0, endIdx).trim(),
      organicText: afterHeader.slice(endIdx).trim(),
      boundaryFound: true,
    };
  }
  return { hasAiOverview: true, aiOverviewText: afterHeader.trim(), organicText: '', boundaryFound: false };
}

/** Best-effort Google UI language: <html lang>, then ?hl=, then the --language option. */
export function resolveGoogleUiLanguage({ pageLang = '', pageUrl = '', language = '' } = {}) {
  const fromPage = String(pageLang || '').trim().toLowerCase();
  if (fromPage) return fromPage;
  try {
    const hl = new URL(pageUrl).searchParams.get('hl');
    if (hl && hl.trim()) return hl.trim().toLowerCase();
  } catch {
    // ignore malformed URL
  }
  const fromOption = String(language || '').trim().toLowerCase();
  return fromOption && fromOption !== 'auto' ? fromOption : '';
}

export function detectRobotCheck({ pageUrl = '', title = '', pageText = '', phase = 'pre' } = {}) {
  const url = String(pageUrl).toLowerCase();
  const t = String(title).toLowerCase();
  const text = String(pageText);
  const sample = text.slice(0, 2500).toLowerCase();

  if (url.includes('/sorry/') || url.includes('google.com/sorry')) {
    return 'Google unusual traffic verification page (/sorry/)';
  }
  if (t.includes('just a moment') || t.includes('attention required')) {
    return 'Browser verification interstitial';
  }
  if (
    sample.includes('our systems have detected unusual traffic') ||
    sample.includes('detected unusual traffic from your computer network')
  ) {
    return 'Human verification / CAPTCHA check detected';
  }

  // Only treat generic verification copy as a gate when the page looks like a short interstitial
  // rather than a real AI answer discussing CAPTCHA / anti-bot tools.
  const looksLikeInterstitial = text.length < 500 && !/\[L\d+\]/.test(text);
  if (looksLikeInterstitial) {
    if (
      sample.includes("i'm not a robot") ||
      sample.includes('verify you are human') ||
      sample.includes('verifying your request') ||
      sample.includes('complete the security check') ||
      (phase === 'pre' && sample.includes('recaptcha'))
    ) {
      return 'Human verification / CAPTCHA check detected';
    }
  }
  return null;
}

export function linksReferencedIn(text, links) {
  const nums = new Set();
  for (const m of String(text || '').matchAll(/\[L(\d+)\]/g)) {
    nums.add(Number(m[1]));
  }
  return (Array.isArray(links) ? links : []).filter((l) => nums.has(l.n));
}

export function removeFirstOccurrence(text, needle) {
  if (!needle) return text;
  const idx = text.indexOf(needle);
  return idx < 0 ? text : `${text.slice(0, idx)}${text.slice(idx + needle.length)}`;
}

/**
 * Pure answer-scoping core shared between quick-check.mjs and browser-collector.mjs.
 * answerScope: 'assistant' | 'page' | 'ai_overview' | 'none' | 'unknown'.
 */
export function extractCapturedAnswer({ engine, query = '', language = '', snapshot = {} }) {
  const allLinks = Array.isArray(snapshot?.links) ? snapshot.links : [];
  const pageText = String(snapshot?.pageText || '');
  const pageUrl = sanitizeUrl(snapshot?.pageUrl || '') || '';
  const queryText = String(query || '');

  let aiOverviewDetected = null;
  let aiOverviewBoundaryFound = false;
  let answerScope = 'page';
  let evalText = pageText;
  let evalLinks = allLinks;

  if (engine === 'google') {
    let isGoogleSerp = false;
    try {
      const u = new URL(pageUrl);
      isGoogleSerp = isGenuineGoogleSearchHost(u.hostname) && u.pathname.startsWith('/search');
    } catch {
      isGoogleSerp = false;
    }
    const domOverview = String(snapshot?.aiOverviewText || '').trim();
    if (domOverview) {
      aiOverviewDetected = true;
      aiOverviewBoundaryFound = true;
      answerScope = 'ai_overview';
      evalText = domOverview;
      evalLinks = linksReferencedIn(evalText, allLinks);
    } else {
      const split = splitGoogleAiOverview(pageText);
      if (split.hasAiOverview) {
        aiOverviewDetected = true;
        aiOverviewBoundaryFound = Boolean(split.boundaryFound);
        answerScope = 'ai_overview';
        evalText = split.aiOverviewText;
        evalLinks = linksReferencedIn(evalText, allLinks);
      } else {
        const uiLang = resolveGoogleUiLanguage({ pageLang: snapshot?.pageLang, pageUrl, language })
          .split(/[-_]/)[0];
        if (isGoogleSerp && AI_OVERVIEW_HEADING_LANGS.has(uiLang)) {
          aiOverviewDetected = false;
          answerScope = 'none';
        } else {
          aiOverviewDetected = null;
          answerScope = 'unknown';
        }
        evalText = '';
        evalLinks = [];
      }
    }
  } else {
    const assistantText = String(snapshot?.assistantText || '');
    if (assistantText.trim()) {
      answerScope = 'assistant';
      evalText = assistantText;
      evalLinks = linksReferencedIn(assistantText, allLinks);
    } else {
      answerScope = 'page';
      evalText = removeFirstOccurrence(pageText, queryText);
      evalLinks = allLinks;
    }
  }

  const hasAnswer = answerScope !== 'none' && answerScope !== 'unknown';
  const answerLinks = evalLinks.filter((l) => isCitationCandidate(l.url));
  return {
    pageUrl,
    aiOverviewDetected,
    aiOverviewBoundaryFound,
    answerScope,
    hasAnswer,
    evalText,
    evalLinks,
    answerLinks,
  };
}

function dedupeSources(links, maxCount = 200) {
  const out = [];
  const seen = new Set();
  for (const link of Array.isArray(links) ? links : []) {
    const clean = sanitizeUrl(link?.url || '');
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const title = cleanCapturedText(link?.text || clean).slice(0, 300) || clean;
    out.push({ title, url: clean });
    if (out.length >= maxCount) break;
  }
  return out;
}

function stripLinkMarkers(text) {
  return cleanCapturedText(String(text || '').replace(/\s*\[L\d+\]/g, ''));
}

/**
 * Deterministic page classification for browser-collector.mjs in explicit agent mode (zero LLM calls).
 * Treats timeouts, ChatGPT whole-page fallback, and unrecognized Google UIs as unresolved/not_finished
 * instead of fabricating answers or claiming zero AI Overview.
 */
export function extractAgentObservation({
  engine,
  query = '',
  language = 'en',
  snapshot = {},
  quietSettled = true,
  resolvedLinks,
}) {
  const links = Array.isArray(resolvedLinks) ? resolvedLinks : (Array.isArray(snapshot?.links) ? snapshot.links : []);
  const pageUrl = sanitizeUrl(snapshot?.pageUrl || '') || '';
  const robot = detectRobotCheck({
    pageUrl,
    title: snapshot?.title || '',
    pageText: snapshot?.pageText || '',
    phase: 'post',
  });
  if (robot) return { state: 'robot_check', message: robot };

  if (engine === 'chatgpt' && snapshot?.signInVisible) {
    return { state: 'login_required', message: 'ChatGPT requires signing in before capturing an answer.' };
  }

  const extracted = extractCapturedAnswer({
    engine,
    query,
    language,
    snapshot: { ...snapshot, pageUrl, links },
  });
  const loginState = snapshot?.signInVisible ? 'signed_out' : (engine === 'chatgpt' ? 'signed_in' : 'unknown');

  if (engine === 'chatgpt') {
    // Reject whole-page fallback or unsettled generations: only real assistant reply nodes count.
    if (!quietSettled) {
      return { state: 'not_finished', message: 'ChatGPT reply did not finish settling before read timeout.' };
    }
    if (extracted.answerScope !== 'assistant') {
      return { state: 'not_finished', message: 'No ChatGPT assistant reply node was found after the latest user prompt.' };
    }
    const answerText = stripLinkMarkers(extracted.evalText);
    if (!answerText) {
      return { state: 'not_finished', message: 'ChatGPT assistant reply node was empty.' };
    }
    const drawerLinks = Array.isArray(snapshot?.citationDrawerLinks)
      ? snapshot.citationDrawerLinks.filter((l) => isCitationCandidate(l?.url || ''))
      : [];
    const citations = dedupeSources(drawerLinks);
    const sources = dedupeSources([...extracted.answerLinks, ...drawerLinks]);
    const citationsComplete = snapshot?.citationsCollapsed === false;
    const citationSource = citations.length > 0 ? 'native' : (citationsComplete ? 'none' : 'unknown');
    return {
      state: 'answer',
      reader: { method: 'agent_dom_capture', answerScope: extracted.answerScope, quietSettled: true },
      observation: {
        entryType: 'web_answer',
        answerText,
        sources,
        citations,
        citationSource,
        answerComplete: true,
        citationsComplete,
        conditions: {
          mode: 'web_agent_capture',
          region: 'unknown',
          loginState,
          searchMode: citations.length > 0 || sources.length > 0 ? 'on' : 'unknown',
          resultLanguage: language,
          notes: citationsComplete
            ? 'Captured directly via shared DOM extractor in agent mode (citation drawer verified without remaining collapsed controls).'
            : 'Captured directly via shared DOM extractor in agent mode (citation panel completeness not verified; body links kept in sources only).',
        },
      },
    };
  }

  if (extracted.answerScope === 'ai_overview') {
    if (!quietSettled) {
      return { state: 'not_finished', message: 'Google page did not finish settling before read timeout.' };
    }
    if (!extracted.aiOverviewBoundaryFound) {
      return { state: 'not_finished', message: 'Google AI Overview boundary could not be separated from organic search results.' };
    }
    const answerText = stripLinkMarkers(extracted.evalText);
    if (!answerText) {
      return { state: 'not_finished', message: 'Google AI Overview block was empty.' };
    }
    const sources = dedupeSources(extracted.answerLinks);
    const citationsComplete = snapshot?.citationsCollapsed === false;
    const citationSource = sources.length > 0 ? 'native' : (citationsComplete ? 'none' : 'unknown');
    return {
      state: 'answer',
      reader: { method: 'agent_dom_capture', answerScope: extracted.answerScope, quietSettled: true },
      observation: {
        entryType: 'web_answer',
        answerText,
        sources,
        citations: sources,
        citationSource,
        answerComplete: true,
        citationsComplete,
        conditions: {
          mode: 'google_ai_overview',
          region: 'unknown',
          loginState,
          searchMode: 'on',
          resultLanguage: language,
          notes: citationsComplete
            ? 'Captured Google AI Overview via shared DOM extractor in agent mode (source list expanded and verified).'
            : 'Captured Google AI Overview via shared DOM extractor in agent mode (citation completeness not verified).',
        },
      },
    };
  }

  if (extracted.answerScope === 'none') {
    if (!quietSettled) {
      return { state: 'not_finished', message: 'Google SERP did not finish settling before read timeout.' };
    }
    const organicSources = dedupeSources(links.filter((l) => isCitationCandidate(l.url)), 30);
    return {
      state: 'no_ai_answer',
      reader: { method: 'agent_dom_capture', answerScope: 'none', quietSettled: true },
      observation: {
        entryType: 'web_search',
        answerText: stripLinkMarkers(snapshot?.pageText || '').slice(0, 6000) || 'Google organic search results without AI Overview.',
        sources: organicSources,
        citations: [],
        citationSource: 'none',
        answerComplete: false,
        citationsComplete: false,
        conditions: {
          mode: 'google_web_search',
          region: 'unknown',
          loginState,
          searchMode: 'on',
          resultLanguage: language,
          notes: 'Confirmed EN/ZH Google SERP with no AI Overview heading.',
        },
      },
    };
  }

  return {
    state: 'not_finished',
    message: 'Google page did not show a recognized EN/ZH search results view or AI Overview.',
  };
}

export const CITATION_SIGNALS = Object.freeze([
  'named',
  'cited_unnamed',
  'cited_domain_only',
  'retrieved_uncited',
  'not_present',
  'brand_query',
]);

const ABBREV_BEFORE_DOT_RE =
  /(?:^|[\s(["'])(?:vs|e\.g|i\.e|etc|mr|mrs|ms|dr|prof|inc|ltd|no|fig|st|jr|sr|u\.s|u\.k)$/i;

function escapeRegexLiteral(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitLineIntoSentences(line) {
  const str = String(line || '').trim();
  if (!str) return [];
  const out = [];
  const boundaryRe = /(?:[.!?]|[\u3002\uff01\uff1f])["')\u201d\u2019\u300d\uff09]*(?:\s*\[L\d+\])*/g;
  let start = 0;
  for (const match of str.matchAll(boundaryRe)) {
    const idx = match.index ?? 0;
    const token = match[0];
    const endIdx = idx + token.length;
    const ch = token[0];
    const hasTrailingMarker = /\[L\d+\]$/.test(token);
    const nextChar = endIdx < str.length ? str[endIdx] : '';

    if (ch === '.') {
      if (!hasTrailingMarker && nextChar && !/\s/.test(nextChar)) continue;
      if (!hasTrailingMarker && ABBREV_BEFORE_DOT_RE.test(str.slice(0, idx))) continue;
    } else if ((ch === '!' || ch === '?') && !hasTrailingMarker && nextChar && !/\s/.test(nextChar)) {
      continue;
    }

    const piece = str.slice(start, endIdx).replace(/\s+/g, ' ').trim();
    if (piece) out.push(piece);
    start = endIdx;
    while (start < str.length && /\s/.test(str[start])) start += 1;
  }
  const tail = str.slice(start).replace(/\s+/g, ' ').trim();
  if (tail) out.push(tail);
  return out;
}

function splitAnswerUnits(text) {
  // Keep newline-separated [Ln] citation markers attached to the preceding sentence before splitting lines.
  const normalized = String(text || '').replace(
    /([.!?]|[\u3002\uff01\uff1f])(["')\u201d\u2019\u300d\uff09]*)[ \t]*\n+[ \t]*((?:\[L\d+\][ \t]*)+)/g,
    '$1$2 $3',
  );
  return normalized
    .split(/\n+/)
    .flatMap(splitLineIntoSentences);
}

function uniqueUrls(links) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(links) ? links : []) {
    const url = typeof item === 'string' ? item.trim() : String(item?.url || '').trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

/**
 * Extracts strictly objective brand-naming and official-citation signals from a captured answer.
 * Avoids heuristic sentiment or recommendation guesses: emits factual presence flags plus the
 * exact sentence excerpt so the coding agent can inspect recommendation vs. rival-only usage.
 */
export function extractCitationSignals({
  answerText = '',
  brand = '',
  brandMentioned = null,
  brandRegexes = null,
  officialLinks = [],
  retrievedLinks = [],
  queryContainsBrand = false,
  engine = '',
} = {}) {
  const cleanText = String(answerText || '').trim();
  const cleanBrand = String(brand || '').trim();
  const citedList = Array.isArray(officialLinks) ? officialLinks : [];
  // On Google SERPs, page-wide links include organic results outside AI Overviews, so ignore them here.
  const retrievedList =
    String(engine || '').toLowerCase() === 'google'
      ? []
      : (Array.isArray(retrievedLinks) ? retrievedLinks : []);
  const citedUrls = uniqueUrls(citedList);
  const retrievedUrls = uniqueUrls([...citedList, ...retrievedList]);
  const officialCited = citedUrls.length > 0;
  const officialRetrieved = retrievedUrls.length > 0;

  const activeBrandRegexes =
    Array.isArray(brandRegexes) && brandRegexes.length > 0
      ? brandRegexes.filter((re) => re instanceof RegExp)
      : cleanBrand
        ? [new RegExp(`(?<![A-Za-z0-9])${escapeRegexLiteral(cleanBrand)}(?![A-Za-z0-9])`, 'i')]
        : [];
  const matchesAnyBrand = (text) => activeBrandRegexes.some((re) => re.test(text));

  const proseWithoutMarkers = stripLinkMarkers(cleanText);
  const detectedInText = Boolean(activeBrandRegexes.length && proseWithoutMarkers && matchesAnyBrand(proseWithoutMarkers));
  const hasBrandMention = typeof brandMentioned === 'boolean' ? brandMentioned : detectedInText;

  const units = splitAnswerUnits(cleanText);
  const markerNums = citedList
    .map((l) => Number(l?.n))
    .filter((n) => Number.isInteger(n) && n > 0);
  const markerRe = markerNums.length
    ? new RegExp(`\\[L(?:${markerNums.join('|')})\\]`)
    : null;

  const citedUnits = markerRe ? units.filter((u) => markerRe.test(u)) : [];
  const brandUnits = activeBrandRegexes.length
    ? units.filter((u) => matchesAnyBrand(stripLinkMarkers(u)))
    : [];

  if (Boolean(queryContainsBrand)) {
    return {
      status: 'brand_query',
      brandMentioned: hasBrandMention,
      officialCited,
      officialRetrieved,
      citedUrls,
      evidenceExcerpt: (brandUnits[0] || citedUnits[0] || units[0] || '').slice(0, 360),
      needsAgentStanceReview: false,
      note: 'Query directly named the brand; keep separate from non-branded discovery prompts.',
    };
  }

  if (!hasBrandMention && !officialCited && !officialRetrieved) {
    return {
      status: 'not_present',
      brandMentioned: false,
      officialCited: false,
      officialRetrieved: false,
      citedUrls: [],
      evidenceExcerpt: '',
      needsAgentStanceReview: false,
      note: 'Brand and official site did not appear in the answer, citations, or visible retrieval links.',
    };
  }

  if (!hasBrandMention && !officialCited && officialRetrieved) {
    return {
      status: 'retrieved_uncited',
      brandMentioned: false,
      officialCited: false,
      officialRetrieved: true,
      citedUrls: [],
      evidenceExcerpt: '',
      needsAgentStanceReview: false,
      note: 'Official site appeared in visible retrieval links but was neither cited nor named in the answer.',
    };
  }

  if (officialCited && !hasBrandMention) {
    const excerpt = (citedUnits[0] || units[0] || '').slice(0, 360);
    if (!cleanBrand) {
      return {
        status: 'cited_domain_only',
        brandMentioned: false,
        officialCited: true,
        officialRetrieved: true,
        citedUrls,
        evidenceExcerpt: excerpt,
        needsAgentStanceReview: true,
        note: 'Official URL was cited (no --brand supplied to check brand naming); inspect evidenceExcerpt to see how your page was used.',
      };
    }
    return {
      status: 'cited_unnamed',
      brandMentioned: false,
      officialCited: true,
      officialRetrieved: true,
      citedUrls,
      evidenceExcerpt: excerpt,
      needsAgentStanceReview: true,
      note: 'Official URL was cited without naming the brand in the answer; inspect evidenceExcerpt to check if your page was cited to recommend rivals or as a raw source.',
    };
  }

  const excerpt = (brandUnits[0] || citedUnits[0] || units[0] || '').slice(0, 360);
  return {
    status: 'named',
    brandMentioned: true,
    officialCited,
    officialRetrieved,
    citedUrls,
    evidenceExcerpt: excerpt,
    needsAgentStanceReview: true,
    note: officialCited
      ? 'Brand was named alongside an official site citation; inspect evidenceExcerpt to verify recommendation vs. criticism or source-only attribution.'
      : 'Brand was named without an official site citation; inspect evidenceExcerpt to verify recommendation vs. criticism or source-only attribution.',
  };
}

const LIST_ORDINAL_RE = /^\s*(?:#{1,6}\s+)?(?:[-\u2022*]\s+)?\*{0,2}\s*(?:#(\d{1,2})\b[.):]?|(\d{1,2})(?:[.)]\s+|\u3001))\s*/;
const INLINE_ORDINAL_RE = /(?<=^|[\s,;:(])(\d{1,2})[.)]\s+(?=\S)/g;
const UNRANKED_LIST_RE =
  /\b(?:no|not\s+in\s+any)\s+(?:particular|specific)\s+order\b|\balphabetical(?:ly)?\b|\bnot\s+ranked\b|\bunranked\b|\b(?:sorted|ordered|listed|ranked|in\s+order)\s+(?:by|of)\s+(?:price|cost|name|date|release|age)\b|\u6392\u540d\u4e0d\u5206\u5148\u540e/i;
/** A heading that introduces a list of things to stay away from ("avoid" as the verdict, not "avoid lock-in"). */
const AVOID_LIST_RE =
  /\b(?:avoid|skip|stay\s+away\s+from|steer\s+clear\s+of)(?:\s+(?:these|those|them|the\s+following)\b|(?=[\s*_]*(?:[:.,(]|$|(?:if|for|in|when|at)\b)))|\b(?:not\s+recommended|(?:do\s+not|don['\u2019]t|would\s+not|wouldn['\u2019]t|cannot|can['\u2019]t|never)\s+(?:recommend|use|buy|choose|pick)|not\s+worth|worst|weakest|least\s+(?:recommended|useful))\b|\u4e0d\u63a8\u8350|\u4e0d\u5efa\u8bae|\u907f\u5f00|\u907f\u514d(?:\u4f7f\u7528|\u9009\u62e9)|\u907f\u96f7|\u8e29\u96f7/i;
/** Lists that count something other than preference; they never decide the pick. */
const NEUTRAL_LIST_RE =
  /\b(?:steps?|how\s+to|pric(?:e|es|ing)|costs?|cheapest|expensive|drawbacks?|downsides?|cons|limitations?|criteria|questions?|factors?|considerations?|timeline|history|best\s+(?:practices?|ways?|time|approach))\b|\u6b65\u9aa4|\u4ef7\u683c|\u7f3a\u70b9/i;
const POSITIVE_LIST_RE =
  /\b(?:best|top|leading|recommend(?:ed|ation|ations)?|picks?|favou?rites?|strongest|standouts?|popular|options?|choices?|alternatives?|shortlist|ranked|ranking|worth\s+(?:trying|using|considering|a\s+look))\b|\u63a8\u8350|\u9996\u9009|\u6700\u4f73|\u6700\u597d|\u6392\u540d|\u503c\u5f97|\u9009\u62e9/i;
const NEGATED_FRAMING_RE =
  /\b(?:not|never|aren['\u2019]t|isn['\u2019]t)\s+(?:\w+\s+){0,3}(?:best|top|leading|recommend\w*|good|great|picks?|options?|choices?)\b/i;
const POSITIVE_ITEM_RE =
  /\b(?:leads|best\s+overall|(?:is|as)\s+(?:the|my|our)\s+(?:best|top|strongest|standout|leading)|recommended|top\s+(?:pick|choice)|first\s+choice)\b/i;
const TOP_PICK_RE =
  /(?<![A-Za-z0-9])(?:#1\s+(?:pick|choice)|number\s+one\s+(?:pick|choice)|(?:top|first)\s+(?:pick|choice|recommendation)|best\s+overall(?:\s+(?:pick|choice|option|tool|app))?)(?![A-Za-z0-9])|\u9996\u9009(?!\u9879)|\u9996\u63a8|\u7b2c\u4e00(?:\u63a8\u8350|\u9009\u62e9)|\u6700\u4f73\u9009\u62e9/gi;
const ADVERB = '(?:still|currently|now|definitely|clearly|easily|probably|also)';
const PICK_VERB_BEFORE_RE = new RegExp(
  `(?:[\\s*](?:is|remains|stays|would\\s+be|as)\\s+(?:${ADVERB}\\s+)?(?:(?:my|our|the)\\s+)?|\\s*(?:\u4ecd\u662f|\u662f|\u4e3a)\\s*(?:(?:\u6211\u4eec|\u6211)\u7684)?\\s*)[*_]*$`,
  'i',
);
const PICK_PUNCTUATION_BEFORE_RE = /\s*(?:[,:(|\uff08\uff1a\uff0c]|\s[-\u2013\u2014])[\s*_]*(?:(?:my|our|the)\s+)?[*_]*$/i;
const PICK_VERB_AFTER_RE = new RegExp(`^[\\s*_]*(?:(?:is|would\\s+be)\\b|[:=\uff1a]|\u662f|\u4e3a)[\\s*_:\uff1a]*(?:${ADVERB}\\s+)?`, 'i');
const PICK_DASH_AFTER_RE = /^[\s*_]*(?:[|\u2013\u2014\u2192]|-+>?)\s*/;
const NAME_LEAD_RE = /^[\s*_"'\u201c\u300c([]*(?:the\s+)?/i;
/** Capitalized words that open a sentence without naming a product. */
const NOT_A_NAME = new Set(
  (
    'a an the i we you it this that these those which who what he she they there here one both neither none each any all ' +
    'if for when unless depends either use go start choose pick try and but or so also overall verdict winner conclusion ' +
    'summary recommendation option not my our your'
  ).split(' '),
);
const CONDITION_RE =
  /\b(?:if|for|when|whenever|unless|among|amongst|where|provided|depending|depends|assuming|only|budget|another|other|second|previous|former)\b|\bone\s+of\b|\u5982\u679c|\u82e5|\u5bf9\u4e8e|\u9002\u5408|\u5f53|\u5bf9.{1,12}\u6765\u8bf4|\u9664\u975e|\u4ec5/i;
/** "For" phrases that do not narrow the pick to one group. */
const GENERAL_FOR_RE =
  /\bfor\s+(?:(?:almost|nearly)\s+)?(?:(?:most|all)\b(?:\s+(?:people|users|teams|cases))?|(?:everyone|everybody|anyone)\b(?!\s+(?:else|who|with|in|on))|(?:its|their|this|these|now|20\d\d)\b)/gi;
const REASON_OR_CONTRAST_RE =
  /\b(?:because|since|due\s+to|thanks\s+to|which)\b|\b(?:but|while|whereas|though|although)\b(?!\s+(?:only|if|for|when))|[;:]|\u56e0\u4e3a|\u7531\u4e8e|\u4f46/i;
const NEGATION_BEFORE_BRAND_RE =
  /(?:\b(?:avoid|avoiding|skip|skipping|stay\s+away\s+from|steer\s+clear\s+of|rule\s+out|pass\s+on|rather\s+than|instead\s+of|unlike)\b|\b(?:do\s+not|don['\u2019]t|cannot|can['\u2019]t|would\s+not|wouldn['\u2019]t|never|not)\s+(?:recommend|suggest|advise|endorse|choose|pick|use)\b|(?:^|[\s,;:(])not\s+$|\u4e0d\u63a8\u8350|\u4e0d\u5efa\u8bae|\u907f\u514d(?:\u4f7f\u7528|\u9009\u62e9)?|\u907f\u5f00|\u8df3\u8fc7|\u5207\u52ff(?:\u4f7f\u7528|\u9009\u62e9)?|\u4e0d\u8981(?:\u7528|\u9009|\u4f7f\u7528|\u9009\u62e9)|\u522b(?:\u7528|\u9009)|\u5e76\u975e\u9996\u9009|\u800c\u975e|\u800c\u4e0d\u662f)/i;
const NEGATION_AFTER_BRAND_RE =
  /^[\s*]*(?:is|are|was|were)?\s*(?:not\s+(?:recommended|advised|suitable|a\s+good\s+fit|ideal|ready|maintained)|unsuitable|ill-suited|deprecated|discontinued|abandoned|unmaintained)\b|^[^A-Za-z]{0,12}(?:\u4e0d\u63a8\u8350|\u4e0d\u5efa\u8bae|\u4e0d\u9002\u5408|\u5df2\u505c\u66f4|\u5df2\u5e9f\u5f03|\u5df2\u505c\u6b62\u7ef4\u62a4|\u4e0d\u503c\u5f97\u63a8\u8350)/i;
const CLAUSE_BREAK_RE = /[.!?\n,;\u3002\uff01\uff1f\uff0c\uff1b]|\b(?:but|while|whereas|however)\b|\u4f46|\u800c(?![\u975e\u4e0d])/i;
const AFTER_BREAK_RE = /[.!?\n\u3002\uff01\uff1f\uff0c\uff1b]|\b(?:but|while|whereas|however)\b|\u4f46/i;

function firstBrandHit(text, brandRegexes) {
  let best = null;
  for (const re of brandRegexes) {
    const index = text.search(re);
    if (index < 0 || (best && index >= best.index)) continue;
    best = { index, length: re.exec(text.slice(index))?.[0].length ?? 0 };
  }
  return best;
}

function isNegatedBrand(text, hit) {
  const before = text.slice(Math.max(0, hit.index - 72), hit.index).split(CLAUSE_BREAK_RE).pop();
  const after = text.slice(hit.index + hit.length, hit.index + hit.length + 96).split(AFTER_BREAK_RE)[0];
  return NEGATION_BEFORE_BRAND_RE.test(before) || NEGATION_AFTER_BRAND_RE.test(after);
}

/** Puts the items of an inline list ("1. X, 2. Y") on their own lines. */
function splitInlineList(line) {
  const starts = [];
  for (const match of line.matchAll(INLINE_ORDINAL_RE)) {
    if (Number(match[1]) === starts.length + 1) starts.push(match.index);
  }
  if (starts.length < 2) return [line];
  return [line.slice(0, starts[0]), ...starts.map((start, i) => line.slice(start, starts[i + 1]))];
}

/**
 * Every numbered list with at least two items, with the text that introduces it: the nearest line above, plus the
 * nearest heading. `intro` is null when the answer opens with the list.
 */
function numberedLists(text) {
  const lists = [];
  let current = null;
  let previous = null;
  let heading = '';
  for (const line of text.split('\n').flatMap(splitInlineList)) {
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    const match = LIST_ORDINAL_RE.exec(line);
    const rank = match ? Number(match[1] ?? match[2]) : 0;
    if (rank === 1) {
      current = { intro: previous === null ? null : `${heading}\n${previous}`, items: [] };
      lists.push(current);
      heading = '';
    }
    if (match && current && rank === current.items.length + 1) {
      current.items.push({ rank, line: line.trim(), body: line.slice(match[0].length).replace(/^[\s*_"'\u201c]+/, '') });
    } else if (match) {
      current = null;
    } else if (/^\s*#{1,6}\s/.test(line)) {
      heading = line;
    }
    previous = line;
  }
  return lists.filter((list) => list.items.length >= 1);
}

/** True when a list item is about the brand: it opens with the name, or with a short label such as "Best overall: Name". */
function itemNamesBrandFirst(body, brandRegexes) {
  const hit = firstBrandHit(body, brandRegexes);
  if (!hit || /^[\s*_]*(?:vs\.?|and|or|&|\/)\s/i.test(body.slice(hit.index + hit.length))) return false;
  const lead = body.slice(0, hit.index);
  return /^[^\p{L}\p{N}]*(?:the\s+)?$/iu.test(lead) || /^best\b[^:.]{0,40}:[\s*]*$/i.test(lead);
}

function isName(word) {
  return /^\p{Lu}/u.test(word) && !NOT_A_NAME.has(word.toLowerCase());
}

/** Who the text right after "top pick is" names: the brand, another product, or something unclear. */
function subjectAfter(text, brandRegexes) {
  const rest = text.replace(LIST_ORDINAL_RE, '').replace(NAME_LEAD_RE, '');
  const hit = firstBrandHit(rest, brandRegexes);
  const word = /^[\p{L}\p{N}.'\u2019&+-]+/u.exec(rest)?.[0] ?? '';
  const isOwn = hit?.index === 0;
  const tail = rest.slice(isOwn ? hit.length : word.length);
  const shared = /^[\s*_]*(?:or|and|&|\/)\s+[*_]*\p{Lu}/u.test(tail) || /^['\u2019]s\b/.test(tail);
  if (shared) return { subject: 'unclear', tail };
  return { subject: isOwn ? 'own' : isName(word) ? 'other' : 'unclear', tail };
}

/** Who the text right before "is my top pick" names; 'none' for a pronoun or a label. */
function subjectBefore(text, brandRegexes) {
  const lead = text.replace(/[\s*_"'\u201d\u300d)\]]+$/, '');
  if (/\p{Lu}[\p{L}\p{N}.]*[\s*_]*(?:\bor\b|\band\b|&|\/)[\s*_]*[\p{L}\p{N}.]+$/u.test(lead)) return 'unclear';
  const isOwn = brandRegexes.some((re) =>
    [...lead.matchAll(new RegExp(re.source, `${re.flags.replace('g', '')}g`))].some(
      (match) => match.index + match[0].length === lead.length,
    ),
  );
  if (isOwn) return 'own';
  const word = /[\p{L}\p{N}.'\u2019&+-]+$/u.exec(lead)?.[0] ?? '';
  if (!word || NOT_A_NAME.has(word.toLowerCase())) return 'none';
  return isName(word) ? 'other' : 'unclear';
}

function isConditional(text) {
  return CONDITION_RE.test(text.replace(GENERAL_FOR_RE, ' '));
}

/**
 * Who one "top pick" phrase is about, in either word order, or null when the sentence does not say.
 * @returns {{ subject: string, tail: string } | null}
 */
function pickSubject({ before, phrase, after, nextLine, brandRegexes }) {
  const verbBefore = PICK_VERB_BEFORE_RE.exec(before);
  const verbSubject = verbBefore ? subjectBefore(before.slice(0, verbBefore.index), brandRegexes) : 'none';
  if (verbSubject === 'own' || verbSubject === 'other') return { subject: verbSubject, tail: after };

  const isHeading = !/[\p{L}\p{N}]/u.test(after) && /^[^\p{L}\p{N}]*(?:(?:my|our|the)\s+)?[*_]*$/iu.test(before);
  // Chinese names the product straight after the phrase, without a verb.
  const isBareName = /^[^A-Za-z]/.test(phrase) && /^\s*[A-Za-z]/.test(after);
  const verbAfter = PICK_VERB_AFTER_RE.exec(after)?.[0] ?? (isHeading || isBareName ? '' : null);
  if (verbAfter !== null) {
    const rest = after.slice(verbAfter.length);
    return subjectAfter(/[\p{L}\p{N}]/u.test(rest) ? rest : nextLine, brandRegexes);
  }

  const punctuationBefore = PICK_PUNCTUATION_BEFORE_RE.exec(before);
  const labelled = punctuationBefore ? subjectBefore(before.slice(0, punctuationBefore.index), brandRegexes) : 'none';
  if (labelled === 'own' || labelled === 'other') return { subject: labelled, tail: after };
  const dashAfter = PICK_DASH_AFTER_RE.exec(after)?.[0];
  const dashed = dashAfter ? subjectAfter(after.slice(dashAfter.length), brandRegexes) : null;
  if (dashed && dashed.subject !== 'unclear') return dashed;
  return verbSubject === 'unclear' && !firstBrandHit(`${before}${after}`, brandRegexes) ? { subject: 'unclear', tail: after } : null;
}

/**
 * Every sentence that states a top pick ("My top pick is X", "X is my top pick"). `conditional` marks a pick limited
 * to one group or case, on either side of the statement.
 * @returns {{ subject: string, conditional: boolean, negated: boolean, sentence: string }[]}
 */
function statedPicks(text, brandRegexes) {
  const picks = [];
  // "For everyone else I recommend Y" limits whatever pick came before it.
  const hasExceptions = /\b(?:everyone|everybody|anyone)\s+else\b/i.test(text);
  const lines = text.split('\n').filter((line) => /[\p{L}\p{N}]/u.test(line));
  for (const [index, line] of lines.entries()) {
    const above = lines[index - 1] ?? '';
    const context = /[:\uff1a][\s*_]*$|^\s*#{1,6}\s/.test(above) && !LIST_ORDINAL_RE.test(line) ? above : '';
    const sentences = line.split(/(?<=[.!?])\s+|(?<=[\u3002\uff01\uff1f])/);
    for (const [position, sentence] of sentences.entries()) {
      if (/[?\uff1f]\s*$/.test(sentence)) continue;
      const nextLine = position === sentences.length - 1 ? (lines[index + 1] ?? '').split(/(?<=[.!?])\s+/)[0] : '';
      for (const match of sentence.matchAll(TOP_PICK_RE)) {
        const before = sentence.slice(0, match.index);
        const after = sentence.slice(match.index + match[0].length);
        // "a top pick" is one of several.
        if (/\b(?:an?|another|one)\s+[*_]*$/i.test(before)) continue;
        if (/\b(?:not|never|isn['\u2019]t|no\s+longer)\b[^,;]*$|(?:\u4e0d\u662f|\u5e76\u975e|\u4e0d\u518d\u662f)[^\uff0c\uff1b]*$/i.test(before)) {
          if (firstBrandHit(before, brandRegexes)) picks.push({ subject: 'own', conditional: false, negated: true, sentence });
          continue;
        }
        const found = pickSubject({ before, phrase: match[0], after, nextLine, brandRegexes });
        if (!found) continue;
        const conditional =
          hasExceptions ||
          isConditional(before.split(REASON_OR_CONTRAST_RE).pop()) ||
          isConditional(found.tail.split(REASON_OR_CONTRAST_RE)[0]) ||
          isConditional(context);
        picks.push({ subject: found.subject, conditional, negated: false, sentence });
      }
    }
  }
  return picks;
}

/** @returns {{ status: 'yes' | 'no' | 'unknown' | 'not_comparable', reason: string, evidence?: string }} */
function pickResult(status, reason, evidence = '') {
  return { status, reason, ...(evidence ? { evidence: evidence.replace(/\s+/g, ' ').trim().slice(0, 200) } : {}) };
}

/**
 * Whether an answer ranks the brand first. Shared by the CLI and the dashboard, so both report the same number.
 * Only explicit evidence counts: a recommendation list, a stated top pick, or a rejection. The position of a name
 * in the text never does, and anything ambiguous is "unknown" and stays out of the rate.
 * @param {{
 *   answerText?: string,
 *   answerScope?: string,
 *   answerComplete?: boolean | null,
 *   brandRegexes?: RegExp[],
 *   brandMentioned?: boolean | null,
 *   queryContainsBrand?: boolean,
 * }} [input]
 * @returns {{ status: 'yes' | 'no' | 'unknown' | 'not_comparable', reason: string, evidence?: string }}
 */
export function detectFirstPick({
  answerText = '',
  answerScope = '',
  answerComplete = null,
  brandRegexes = [],
  brandMentioned = null,
  ambiguousMention = false,
  queryContainsBrand = false,
} = {}) {
  const regexes = (Array.isArray(brandRegexes) ? brandRegexes : []).filter((re) => re instanceof RegExp);
  if (!regexes.length) return pickResult('unknown', 'no_brand_checked');
  if (queryContainsBrand) return pickResult('not_comparable', 'brand_named_in_prompt');
  const text = stripLinkMarkers(answerText);
  if ((answerScope !== 'assistant' && answerScope !== 'ai_overview') || answerComplete === false || !text) {
    return pickResult('unknown', 'answer_not_usable');
  }
  if (ambiguousMention === true) {
    return pickResult('unknown', 'ambiguous_namesake');
  }
  const hit = firstBrandHit(text, regexes);
  if (!hit) {
    return brandMentioned === true ? pickResult('unknown', 'brand_position_unclear') : pickResult('no', 'brand_not_mentioned');
  }
  if (isNegatedBrand(text, hit)) {
    return pickResult('no', 'brand_not_recommended', text.slice(Math.max(0, hit.index - 72), hit.index + hit.length + 96));
  }

  const picks = statedPicks(text, regexes);
  const ownPicks = picks.filter((pick) => pick.subject === 'own');
  const ownPick = ownPicks.find((pick) => !pick.conditional && !pick.negated);
  const rivalPick = picks.find((pick) => pick.subject === 'other' && !pick.conditional);
  const contradicted = picks.some((pick) => pick.negated || (pick.subject !== 'own' && !pick.conditional));

  const ownItem = (list) => list.items.find((item) => itemNamesBrandFirst(item.body, regexes));
  const lists = UNRANKED_LIST_RE.test(text) ? [] : numberedLists(text);
  const avoided = lists.find((list) => AVOID_LIST_RE.test(list.intro ?? '') && ownItem(list));
  if (avoided) return pickResult('no', 'listed_to_avoid', `${avoided.intro} ${ownItem(avoided).line}`);
  const usable = lists.filter(
    ({ intro }) => !AVOID_LIST_RE.test(intro ?? '') && !NEUTRAL_LIST_RE.test(intro ?? '') && !NEGATED_FRAMING_RE.test(intro ?? ''),
  );
  const recommended = usable.filter(
    ({ intro }) =>
      intro === null ||
      (POSITIVE_LIST_RE.test(intro) && !NEGATED_FRAMING_RE.test(intro)) ||
      !/[:\uff1a][\s*_]*$/.test(intro.trim()),
  );
  // Without one overall list there is no first place: "Best for students" next to "Best for teams", or an opening
  // list the brand is not in.
  const noOverallList =
    (recommended.length > 1 && isConditional(recommended[0].intro ?? '')) ||
    (recommended[0]?.intro === null && !ownItem(recommended[0]));
  const list = noOverallList ? null : (recommended[0] ?? usable.find(ownItem));
  const own = list ? ownItem(list) : null;
  if (own && own.rank > 1) {
    return ownPick ? pickResult('unknown', 'conflicting_signals', own.line) : pickResult('no', 'later_in_numbered_list', own.line);
  }
  if (own && (recommended.includes(list) || POSITIVE_ITEM_RE.test(own.body))) {
    if (isNegatedBrand(own.body, firstBrandHit(own.body, regexes))) return pickResult('no', 'brand_not_recommended', own.line);
    if (contradicted) return pickResult('unknown', 'conflicting_signals', own.line);
    return pickResult('yes', 'first_in_numbered_list', own.line);
  }

  // One stated top pick decides the answer; several ("top pick for teams", "top pick for solo use") do not.
  if (ownPick && picks.length === ownPicks.length && !contradicted) return pickResult('yes', 'stated_top_pick', ownPick.sentence);
  if (rivalPick && !ownPicks.length) return pickResult('no', 'rival_stated_top_pick', rivalPick.sentence);
  return pickResult('unknown', 'no_clear_ranking');
}
