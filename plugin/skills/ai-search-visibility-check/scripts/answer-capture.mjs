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
