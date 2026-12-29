/**
 * OpenGEO answer scoring.
 *
 * Decides whether an AI answer names a brand and whether it cites that brand's own pages: the domain, declared path
 * prefixes, and owned assets such as a repo, channel or store listing on another platform. A reviewer's label
 * (see MENTION_LABELS) replaces the name-matching guess.
 *
 * Pure functions: no files, no network, no dependencies.
 *
 * brand  = { name | brand, domain, aliases?, ownedAssets?, pathPrefixes?, excludePathPrefixes?, negativeEntities?, positiveAnchors? }
 * link   = { url, domain, title?, sourceName?, publisherName?, snippet?, urlBasis?, isGoogleRedirect? }
 */

// Category-neutral platform table. domains[0] is the canonical domain; `aliases` are exact alternative source names.
const PLATFORM_SOURCES = [
  { platform: 'youtube', name: 'YouTube', domains: ['youtube.com', 'youtu.be'] },
  { platform: 'reddit', name: 'Reddit', domains: ['reddit.com', 'redd.it'] },
  { platform: 'reviews', name: 'G2', domains: ['g2.com'] },
  { platform: 'reviews', name: 'Capterra', domains: ['capterra.com'] },
  { platform: 'reviews', name: 'TrustRadius', domains: ['trustradius.com'] },
  { platform: 'reviews', name: 'GetApp', domains: ['getapp.com'] },
  { platform: 'reviews', name: 'Trustpilot', domains: ['trustpilot.com'] },
  { platform: 'reviews', name: 'Software Advice', domains: ['softwareadvice.com'] },
  { platform: 'reviews', name: 'Gartner', domains: ['gartner.com'], aliases: ['Gartner Peer Insights'] },
  { platform: 'reviews', name: 'Product Hunt', domains: ['producthunt.com'] },
  { platform: 'linkedin', name: 'LinkedIn', domains: ['linkedin.com'] },
  { platform: 'github', name: 'GitHub', domains: ['github.com'] },
  { platform: 'app_stores', name: 'Google Play', domains: ['play.google.com'], aliases: ['Google Play Store'] },
  { platform: 'app_stores', name: 'App Store', domains: ['apps.apple.com'], aliases: ['Apple App Store'] },
  { platform: 'app_stores', name: 'Chrome Web Store', domains: ['chromewebstore.google.com'] },
  { platform: 'social', name: 'X', domains: ['x.com', 'twitter.com'], aliases: ['Twitter', 'X (formerly Twitter)'] },
  { platform: 'social', name: 'Facebook', domains: ['facebook.com'] },
  { platform: 'social', name: 'Instagram', domains: ['instagram.com'] },
  { platform: 'social', name: 'TikTok', domains: ['tiktok.com'] },
  { platform: 'qa_forums', name: 'Quora', domains: ['quora.com'] },
  { platform: 'qa_forums', name: 'Stack Overflow', domains: ['stackoverflow.com'] },
  { platform: 'qa_forums', name: 'Stack Exchange', domains: ['stackexchange.com'] },
  { platform: 'qa_forums', name: 'Hacker News', domains: ['news.ycombinator.com'] },
  { platform: 'wikipedia', name: 'Wikipedia', domains: ['wikipedia.org'] },
];

// Sites Google shows by name only. Kept out of PLATFORM_SOURCES so platform groups stay comparable with older data.
const MORE_SOURCE_HOSTS = new Map([['medium', 'medium.com'], ['substack', 'substack.com'], ['threads', 'threads.net'], ['pinterest', 'pinterest.com']]);

export const MENTION_LABELS = Object.freeze(['mentioned', 'cautioned_or_unrecognized', 'wrong_entity']);

// --- text and domains ------------------------------------------------------------------------------------------

export function uniqCaseInsensitive(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const t = item.trim();
    if (!t) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

export function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const compactName = (name) => String(name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export function normalizeDomain(input) {
  if (!input || typeof input !== 'string') return '';
  let s = input.trim().toLowerCase();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    try {
      s = new URL(s).hostname;
    } catch {
      return '';
    }
  } else {
    s = s.split(/[/?#]/)[0];
  }
  return s.replace(/:\d+$/, '').replace(/^www\./, '').replace(/\.$/, '');
}

export function domainMatches(hostOrUrl, domain) {
  const h = normalizeDomain(hostOrUrl);
  const d = normalizeDomain(domain);
  if (!h || !d) return false;
  return h === d || h.endsWith(`.${d}`);
}

export function parseDomainSpec(domainOrUrl) {
  const raw = String(domainOrUrl ?? '').trim();
  if (!raw) return { host: '', pathPrefix: '' };
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = normalizeDomain(u.hostname);
    const p = u.pathname.toLowerCase().replace(/\/+$/, '');
    return { host, pathPrefix: p && p !== '/' ? p : '' };
  } catch {
    return { host: normalizeDomain(raw), pathPrefix: '' };
  }
}

function linkPathname(link) {
  const url = link?.url || link?.rawUrl || '';
  if (!url) return '';
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`);
    return u.pathname.toLowerCase().replace(/\/+$/, '') || '/';
  } catch {
    return '';
  }
}

function pathStartsWithPrefix(pathname, prefix) {
  const p = String(pathname ?? '').toLowerCase().replace(/\/+$/, '') || '/';
  const pre = String(prefix ?? '').toLowerCase().replace(/\/+$/, '');
  if (!pre || pre === '/') return true;
  const normPre = pre.startsWith('/') ? pre : `/${pre}`;
  return p === normPre || p.startsWith(`${normPre}/`);
}

function linkMatchesDomain(link, domainSpec) {
  if (!link || !domainSpec) return false;
  const rawSpec = String(domainSpec).trim();
  const specUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawSpec) ? rawSpec : `https://${rawSpec}`;
  const videoId = extractYoutubeVideoId(specUrl);
  if (videoId) return Boolean(link.url && extractYoutubeVideoId(link.url) === videoId);
  const { host, pathPrefix } = parseDomainSpec(rawSpec);
  if (!host) return false;
  const hostOk = domainMatches(link.domain, host) || domainMatches(link.url, host);
  if (!hostOk) return false;
  if (pathPrefix) {
    const pathname = linkPathname(link);
    if (pathname === '' || !pathStartsWithPrefix(pathname, pathPrefix)) return false;
  }
  try {
    const wanted = [...new URL(specUrl).searchParams];
    if (wanted.length > 0) {
      if (!link.url) return false;
      const actual = new URL(link.url).searchParams;
      if (!wanted.every(([k, v]) => actual.get(k) === v)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

// --- platforms and source names ----------------------------------------------------------------------------------

export function platformForDomain(domain) {
  return PLATFORM_SOURCES.find((p) => p.domains.some((d) => domainMatches(domain, d))) ?? null;
}

// "YouTube | Channel" -> "YouTube" and "Channel". Only the separators Google uses are split: a bar or a middle dot.
export function splitSourceName(name) {
  const [head = '', ...rest] = String(name ?? '').split(/\s*[\u00b7|]\s*/).map((s) => s.trim()).filter(Boolean);
  return { head, detail: rest.join(' \u00b7 ') || null };
}

// Exact name match only: "Reddit Marketing Blog" must never become reddit.com.
export function platformForSourceName(name) {
  const head = splitSourceName(name).head.toLowerCase();
  if (!head) return null;
  return PLATFORM_SOURCES.find((p) => [p.name, ...(p.aliases ?? [])].some((n) => n.toLowerCase() === head)) ?? null;
}

export function hostForSourceName(name) {
  return platformForSourceName(name)?.domains[0] ?? MORE_SOURCE_HOSTS.get(splitSourceName(name).head.toLowerCase()) ?? null;
}

export function extractYoutubeVideoId(item) {
  if (!item) return null;
  if (typeof item.video_id === 'string' && item.video_id) return item.video_id;
  const url = typeof item === 'string' ? item : item.url;
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    if (domainMatches(u.hostname, 'youtu.be')) return u.pathname.split('/').filter(Boolean)[0] || null;
    if (!domainMatches(u.hostname, 'youtube.com')) return null;
    if (u.searchParams.get('v')) return u.searchParams.get('v');
    const m = u.pathname.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,})/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// --- brand names in text -----------------------------------------------------------------------------------------

// Scripts that put no space between a name and the next word, so a name edge in one of them has no word boundary to check.
const UNSPACED_SCRIPT = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}]';
const STARTS_UNSPACED_RE = new RegExp(`^${UNSPACED_SCRIPT}`, 'u');
const ENDS_UNSPACED_RE = new RegExp(`${UNSPACED_SCRIPT}\\p{M}*$`, 'u');

// Regex source for a whole name. `source` replaces the escaped name when spelling variants are allowed.
export function wholeName(name, source = escapeRegex(name)) {
  const before = STARTS_UNSPACED_RE.test(name) ? '' : '(?<![\\p{L}\\p{N}_])';
  const after = ENDS_UNSPACED_RE.test(name) ? '' : '(?![\\p{L}\\p{N}_])';
  return `${before}${source}${after}`;
}

export function textMentions(text, names) {
  if (!text || typeof text !== 'string') return false;
  return (names || [])
    .filter((n) => typeof n === 'string' && n.trim().length > 1)
    .some((n) => new RegExp(wholeName(n.trim()), 'iu').test(text));
}

// Every name a brand goes by. Target objects may carry `brand`; competitor objects carry `name`.
export function brandNames(brand) {
  return uniqCaseInsensitive([brand?.name ?? brand?.brand, ...(brand?.aliases || []), brand?.domain]);
}

// Whole-name patterns that also accept spacing, dot and hyphen variants ("Acme.AI", "Acme AI", "AcmeAI").
export function buildProseVariantRegexes(names = []) {
  const out = [];
  const seen = new Set();
  for (const raw of names) {
    const clean = String(raw ?? '').trim();
    if (clean.length < 2 || clean.length > 80) continue;
    const add = (pattern) => {
      if (!seen.has(pattern)) {
        seen.add(pattern);
        out.push(new RegExp(pattern, 'iu'));
      }
    };
    add(wholeName(clean));
    const parts = clean.split(/[\s._/-]+/).filter(Boolean);
    if (parts.length >= 2) {
      add(wholeName(clean, parts.map(escapeRegex).join('[\\s._-]*')));
    } else if (/^[A-Za-z0-9][a-z0-9]+[A-Z]{2,}$/.test(clean)) {
      const m = /^([A-Za-z0-9][a-z0-9]+)([A-Z]{2,})$/.exec(clean);
      if (m) add(`(?<![\\p{L}\\p{N}_])${escapeRegex(m[1])}[\\s._-]*${escapeRegex(m[2])}(?![\\p{L}\\p{N}_])`);
    }
  }
  return out;
}

const LOWERCASE_HOST_OR_URL_RE = /^(?:https?:\/\/|[a-z0-9-]+(?:\.[a-z0-9-]+)+$)/;

// Matches brand names/aliases with spacing/dot/hyphen variants while keeping bare domains and repo paths literal
// so secondary domains like "notion.so" or "go.dev" never split into ordinary prose ("notion so", "go dev").
export function proseMentions(text, brand) {
  if (!text || typeof text !== 'string' || !brand) return false;
  const candidates = uniqCaseInsensitive([brand?.name ?? brand?.brand, ...(brand?.aliases || [])]);
  const proseNames = candidates.filter((n) => !n.includes('/') && !LOWERCASE_HOST_OR_URL_RE.test(n));
  const literalNames = uniqCaseInsensitive([...candidates.filter((n) => !proseNames.includes(n)), brand?.domain]);
  return buildProseVariantRegexes(proseNames).some((re) => re.test(text)) || textMentions(text, literalNames);
}

// --- links that belong to a brand ----------------------------------------------------------------------------------

// Resolved URL only: the raw Google redirect path says nothing about the page behind it.
const hasKnownPath = (link) => Boolean(link.url) && !['', '/'].includes(linkPathname({ url: link.url }));

function linkMatchesOwnedAsset(link, asset, brand) {
  const assetUrl = `https://${asset}`;
  const videoId = extractYoutubeVideoId(assetUrl);
  if (videoId) return extractYoutubeVideoId(link.url) === videoId;
  if (linkMatchesDomain(link, asset)) {
    // Listings such as play.google.com/store/apps/details?id=... are identified by their query.
    const wanted = [...new URL(assetUrl).searchParams];
    if (!wanted.length) return true;
    try {
      const actual = new URL(link.url).searchParams;
      return wanted.every(([key, value]) => actual.get(key) === value);
    } catch {
      return false;
    }
  }
  // Google often shows only "YouTube | Channel". Accept that when it is exactly the brand name or the declared handle.
  const platform = platformForDomain(asset);
  const { head, detail } = splitSourceName(link.publisherName ?? link.sourceName);
  if (!platform || !detail || platformForSourceName(head) !== platform) return false;
  if (hasKnownPath(link) && !extractYoutubeVideoId(link.url)) return false;
  return [...brandNames(brand), asset.split('/').pop()].some((name) => compactName(name) === compactName(detail));
}

export function matchedOwnedAsset(link, brand) {
  return (brand?.ownedAssets ?? []).find((asset) => linkMatchesOwnedAsset(link, asset, brand)) ?? null;
}

// True when Google shows only a platform name or the start of a path, and the brand owns something further down that path.
// Such a link could be theirs, so it is neither a citation nor a confirmed miss.
export function platformLinkMayBeOwned(link, brand) {
  if (link.url && link.urlBasis === 'exact') return false;
  const { head, detail } = splitSourceName(link.publisherName ?? link.sourceName);
  const host = normalizeDomain(link.domain) || platformForSourceName(head)?.domains[0];
  if (!host || (detail && platformForDomain(host))) return false; // "YouTube | Someone Else" names another account
  const segments = (pathname) => pathname.split('/').filter(Boolean);
  const seen = link.url ? segments(linkPathname({ url: link.url })) : [];
  const repoAliases = (brand?.aliases ?? []).filter((alias) => /^[\w-]+\/[\w.-]+$/.test(alias)).map((alias) => `github.com/${alias}`); // "owner/repo"
  return [...(brand?.ownedAssets ?? []), ...repoAliases].some((asset) => {
    const spec = parseDomainSpec(asset);
    const platform = platformForDomain(spec.host);
    if (!domainMatches(host, spec.host) && !(platform && platform === platformForDomain(host))) return false;
    const owned = segments(spec.pathPrefix);
    return seen.length <= owned.length && seen.every((part, i) => part === owned[i])
      && (!link.pathPartial || (owned[seen.length] ?? '').startsWith(link.pathPartial.toLowerCase()));
  });
}

export function linkMatchesBrand(link, brand) {
  if (!link || !brand) return false;
  if (matchedOwnedAsset(link, brand)) return true;
  if (!linkMatchesDomain(link, brand.domain)) return false;
  const pathname = linkPathname(link);
  if (Array.isArray(brand.pathPrefixes) && brand.pathPrefixes.length > 0) {
    if (!pathname || !brand.pathPrefixes.some((pre) => pathStartsWithPrefix(pathname, pre))) return false;
  }
  if (Array.isArray(brand.excludePathPrefixes) && brand.excludePathPrefixes.length > 0) {
    if (pathname && brand.excludePathPrefixes.some((pre) => pathStartsWithPrefix(pathname, pre))) return false;
  }
  const spec = parseDomainSpec(brand.domain);
  if (!spec.pathPrefix && !(brand.pathPrefixes?.length) && pathname && pathname !== '/') {
    const primary = String(brand.name ?? brand.brand ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    const hostBase = spec.host.replace(/[^a-z0-9]+/g, '');
    if (primary.length >= 4 && !hostBase.includes(primary)) {
      const m = /^\/(?:software|products?|blog)\/([a-z0-9_-]+)/i.exec(pathname)
        || /^\/([a-z0-9_-]+)\/docs(?:\/|$)/i.exec(pathname);
      if (m) {
        const slug = m[1].toLowerCase().replace(/[^a-z0-9]+/g, '');
        const brandTokens = brandNames(brand).map((n) => n.toLowerCase().replace(/[^a-z0-9]+/g, ''));
        if (slug && !brandTokens.some((bt) => bt && (bt.includes(slug) || slug.includes(bt)))) {
          return false;
        }
      }
    }
  }
  return true;
}

// The redirect hides the URL, but "Reddit" or "YouTube | Some Channel" is enough to know it is not the brand's own site.
function isIdentifiedThirdParty(link, brand) {
  if (link.twinDomain) return !domainMatches(link.twinDomain, brand.domain); // the named reference carries the full evidence
  const host = hostForSourceName(link.publisherName);
  return Boolean(host) && !domainMatches(host, brand.domain) && !platformLinkMayBeOwned(link, brand);
}

// The publisher itself must be the brand. "Reddit | r/Brand" is Reddit, and a review that quotes the brand's address is
// still the reviewer's page.
function publisherIsBrand(link, brand) {
  const { head } = splitSourceName(link.publisherName ?? link.sourceName);
  if (!head) return false;
  const platform = platformForSourceName(head);
  if (platform) return platform.domains.some((d) => domainMatches(d, brand.domain));
  return brandNames(brand).some((name) => name.toLowerCase() === head.toLowerCase());
}

// --- mentions and presence ------------------------------------------------------------------------------------------

// Google entity links repeat their own label: "Acme[Acme](url)".
export const collapseEntityLabels = (text) => text.replace(/([^[\]\n]{2,80})\[\1\]\([^)]*\)/g, '$1');

export function stripMarkdownLinkUrls(text) {
  return collapseEntityLabels(String(text ?? '')).replace(/\[([^\]]*)\]\([^)]+\)/g, '$1');
}

export function defaultPositiveAnchors(domain, aliases = []) {
  return [domain, ...aliases.filter((alias) => /[./]/.test(alias))];
}

function linkTextFields(links) {
  return (links || [])
    .flatMap((l) => [l.url, l.rawUrl, l.domain, l.title, l.sourceName, l.snippet])
    .filter(Boolean);
}

// `negativeEntities` are other companies that share the name. Only a citation or a visible anchor settles such a collision.
// A page the engine merely retrieved does not say whom it named.
export function classifyMention(rawMention, text, allLinks, brand, cited, citedLinks = allLinks) {
  if (!rawMention || cited || !brand.negativeEntities?.length) {
    return { mentioned: rawMention, ambiguousMention: false };
  }
  const visibleProse = stripMarkdownLinkUrls(text);
  const allFields = linkTextFields(allLinks);
  const citedFields = linkTextFields(citedLinks);
  const negativeInProse = textMentions(visibleProse, brand.negativeEntities);
  const negativeHit = negativeInProse
    || textMentions(text, brand.negativeEntities)
    || allFields.some((field) => brand.negativeEntities.some((name) => field.toLowerCase().includes(name.toLowerCase())));
  const anchors = brand.positiveAnchors ?? defaultPositiveAnchors(brand.domain, brand.aliases);
  const positiveInProse = textMentions(visibleProse, anchors);
  const positiveInCited = citedFields.some((field) => textMentions(field, anchors));
  // Uncited search results never rescue a namesake collision, and when the visible
  // answer prose itself explicitly names a rival namesake, a footnote/mirror link
  // alone does not override it unless the canonical domain was cited or prose names an anchor.
  const positiveAnchorHit = positiveInProse || (!negativeInProse && positiveInCited);
  const ambiguousMention = negativeHit && !positiveAnchorHit;
  return { mentioned: !ambiguousMention, ambiguousMention };
}

function normalizeScopePrefix(p) {
  const clean = String(p ?? '').trim().toLowerCase().replace(/\/+$/, '');
  if (!clean || clean === '/') return '';
  return clean.startsWith('/') ? clean : `/${clean}`;
}

function brandScopeKey(specOrBrand) {
  const raw = typeof specOrBrand === 'string' ? specOrBrand : specOrBrand?.domain;
  const str = String(raw ?? '').trim();
  if (!str) return '';
  const urlStr = /^[a-z][a-z0-9+.-]*:\/\//i.test(str) ? str : `https://${str}`;
  const vid = extractYoutubeVideoId(urlStr);
  if (vid) return `youtube:${vid}`;
  const { host, pathPrefix } = parseDomainSpec(str);
  const fallbackPrefix =
    typeof specOrBrand === 'object' && Array.isArray(specOrBrand?.pathPrefixes) && specOrBrand.pathPrefixes.length > 0
      ? specOrBrand.pathPrefixes.map(normalizeScopePrefix).filter(Boolean).join('|')
      : '';
  let queryKey = '';
  try {
    const params = [...new URL(urlStr).searchParams].sort(([a], [b]) => a.localeCompare(b));
    if (params.length) queryKey = `?${new URLSearchParams(params).toString()}`;
  } catch {
    // ignore malformed URL
  }
  return `${host}${pathPrefix || fallbackPrefix}${queryKey}`;
}

// A reviewer's label, saved as parsed.adjudicated = { domain, pathPrefixes?, label }, replaces the name-matching guess for that brand only.
function applyAdjudication(presence, parsed, brand) {
  const adj = parsed.adjudicated;
  const { label, domain } = adj ?? {};
  if (!label || !domain) return presence;
  const exactMatch = brandScopeKey(brand) === brandScopeKey(adj);
  const hostFallbackMatch =
    !exactMatch &&
    !adj.pathPrefixes?.length &&
    !/[/?]/.test(String(domain)) &&
    !platformForDomain(domain) &&
    brandScopeKey(brand?.domain) === brandScopeKey(domain);
  if (!exactMatch && !hostFallbackMatch) return presence;
  return { ...presence, mentioned: label === 'mentioned', ambiguousMention: label === 'wrong_entity' };
}

// ChatGPT answer: { answerText, sources, searchResults, brandEntities }. `retrieved` also counts pages it read but did not cite.
export function brandPresence(parsed, brand) {
  const cited = (parsed.sources || []).some((l) => linkMatchesBrand(l, brand));
  const searchResultsHit = (parsed.searchResults || []).some((l) => linkMatchesBrand(l, brand));
  const retrieved = cited || searchResultsHit;
  const entityHit = (parsed.brandEntities || []).some(
    (e) => proseMentions(e.title, brand) || (e.urls || []).some((u) => linkMatchesBrand({ url: u, domain: normalizeDomain(u) }, brand)),
  );
  const rawMention = proseMentions(parsed.answerText, brand) || entityHit || cited;
  const sources = parsed.sources || [];
  const allLinks = [...sources, ...(parsed.searchResults || [])];
  return applyAdjudication({ ...classifyMention(rawMention, parsed.answerText, allLinks, brand, cited, sources), cited, retrieved }, parsed, brand);
}

// Google answer: { text, references }. When Google hides a cited URL, citationIndeterminate means unknown, never "not cited".
export function answerPresence(parsed, brand) {
  const references = parsed.references || [];
  const redirects = references.filter((l) => l.isGoogleRedirect);
  const unresolved = redirects.filter((l) => (l.domain ? !linkMatchesBrand(l, brand) && platformLinkMayBeOwned(l, brand) : !isIdentifiedThirdParty(l, brand)));
  const cited = references.some((l) => linkMatchesBrand(l, brand))
    || redirects.some((l) => !l.domain && publisherIsBrand(l, brand));
  const rawMention = proseMentions(parsed.text, brand) || cited;
  const citationIndeterminate = !cited && unresolved.length > 0;
  return applyAdjudication({
    ...classifyMention(rawMention, parsed.text, references, brand, cited),
    cited,
    citationIndeterminate,
    unresolvedRedirectRefs: unresolved.length,
  }, parsed, brand);
}
