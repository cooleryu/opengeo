import { readPublicSource } from './project-public-source';

const DEFAULT_TIMEOUT_MS = 7000;
const USER_AGENT = 'OpenGEO-DemandSignals/1.0 (+https://github.com/cooleryu/OpenGEO)';

const normalizeKey = (raw: string) =>
  raw.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

export function sanitizeCompetitorDomain(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed)) return null;
  let host = trimmed;
  try {
    const url = trimmed.includes('://') ? new URL(trimmed) : new URL(`https://${trimmed}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    host = url.hostname.toLowerCase();
  } catch {
    return null;
  }
  host = host.replace(/^www\./, '');
  // Basic SSRF guard: require a public-looking multi-label hostname, never IPs or local hosts.
  if (
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
    host.includes(':') ||
    !/^[a-z0-9.-]+$/.test(host)
  ) {
    return null;
  }
  return host;
}

export function isSafePublicHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return false;
    return Boolean(sanitizeCompetitorDomain(parsed.hostname));
  } catch {
    return false;
  }
}

export function slugToTopic(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    const segments = url.pathname.split('/').filter(Boolean);
    if (!segments.length) return null;
    const last = decodeURIComponent(segments[segments.length - 1])
      .replace(/\.(html?|php|aspx?|md)$/i, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (last.length < 4 || last.length > 120) return null;
    if (/^(index|home|page|blog|posts|category|tag|author|privacy|terms|contact|about|login|signup)$/i.test(last)) return null;
    if (/^\d+$/.test(last)) return null;
    return last;
  } catch {
    return null;
  }
}

async function safeFetchText(
  fetcher: typeof fetch | null,
  url: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: boolean; text: string | null }> {
  if (!isSafePublicHttpUrl(url)) return { ok: false, text: null };
  if (!fetcher) {
    try {
      const source = await readPublicSource(url, {
        maxBytes: 600_000,
        timeoutMs,
        maxRedirects: 3,
        accept: 'text/plain, application/xml, text/xml;q=0.9, */*;q=0.1',
      });
      return { ok: true, text: source.text.slice(0, 600_000) };
    } catch {
      return { ok: false, text: null };
    }
  }
  try {
    let current = url;
    for (let hop = 0; hop <= 3; hop += 1) {
      if (!isSafePublicHttpUrl(current)) return { ok: false, text: null };
      const res = await fetcher(current, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/plain, application/xml, text/xml;q=0.9, */*;q=0.1' },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) return { ok: false, text: null };
        current = new URL(loc, current).href;
        continue;
      }
      if (!res.ok) return { ok: false, text: null };
      return { ok: true, text: (await res.text()).slice(0, 600_000) };
    }
    return { ok: false, text: null };
  } catch {
    return { ok: false, text: null };
  }
}

export async function fetchCompetitorSitemapTopics(
  fetcher: typeof fetch | null,
  domain: string,
): Promise<{ ok: boolean; topics: { topic: string; url: string; urlIntentBonus: number }[] }> {
  const sitemapCandidates: string[] = [];
  const robotsRes = await safeFetchText(fetcher, `https://${domain}/robots.txt`, 5000);
  if (robotsRes.text) {
    for (const match of robotsRes.text.matchAll(/^\s*sitemap:\s*(https?:\/\/\S+)/gim)) {
      const candidate = match[1].trim();
      if (isSafePublicHttpUrl(candidate) && !sitemapCandidates.includes(candidate)) sitemapCandidates.push(candidate);
    }
  }
  for (const fallback of [`https://${domain}/sitemap.xml`, `https://${domain}/sitemap_index.xml`, `https://www.${domain}/sitemap.xml`]) {
    if (!sitemapCandidates.includes(fallback)) sitemapCandidates.push(fallback);
  }

  let anySitemapOk = false;
  let pageUrls: string[] = [];
  for (const smUrl of sitemapCandidates.slice(0, 4)) {
    const xmlRes = await safeFetchText(fetcher, smUrl, 6000);
    if (xmlRes.ok) anySitemapOk = true;
    const xml = xmlRes.text;
    if (!xml || !xml.includes('<loc>')) continue;
    const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map(m => m[1].trim());
    if (!locs.length) continue;
    const subSitemaps = locs.filter(l => /\.xml(?:\?.*)?$/i.test(l) && isSafePublicHttpUrl(l));
    if (subSitemaps.length > 0 && subSitemaps.length >= locs.length * 0.6) {
      const prioritized = [
        ...subSitemaps.filter(s => /compare|vs|alt|pricing|product|post|blog|tool|guide|page/i.test(s)),
        ...subSitemaps.filter(s => !/compare|vs|alt|pricing|product|post|blog|tool|guide|page/i.test(s)),
      ].slice(0, 3);
      for (const sub of prioritized) {
        const subRes = await safeFetchText(fetcher, sub, 5000);
        if (subRes.ok) anySitemapOk = true;
        if (!subRes.text) continue;
        for (const m of subRes.text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) pageUrls.push(m[1].trim());
      }
    } else {
      pageUrls = locs;
    }
    if (pageUrls.length) break;
  }

  const highIntent = pageUrls.filter(u =>
    /\/(vs|compare|comparison|alternative|alternatives|pricing|plans|integrations|tools|guides?|blog|use-cases?|solutions?)(?:\/|$)/i.test(u)
  );
  const pool = highIntent.length >= 5 ? highIntent : pageUrls;
  const seen = new Set<string>();
  const out: { topic: string; url: string; urlIntentBonus: number }[] = [];
  const scored = pool
    .map(url => {
      const topic = slugToTopic(url);
      if (!topic) return null;
      let rank = 1;
      if (/\/(vs|compare|comparison|alternative|alternatives|pricing)(?:\/|$)/i.test(url)) rank += 6;
      else if (/\b(vs|alternative|alternatives|best|pricing|how to)\b/i.test(topic)) rank += 4;
      if (/\/(tools|guides?|integrations|use-cases?|solutions?)(?:\/|$)/i.test(url)) rank += 2;
      if (/\/blog\//i.test(url)) rank -= 2;
      if (/\.(md|xml|json)$/i.test(url)) rank -= 2;
      return { topic, url, rank };
    })
    .filter((x): x is { topic: string; url: string; rank: number } => Boolean(x))
    .sort((a, b) => b.rank - a.rank);

  for (const item of scored) {
    const key = normalizeKey(item.topic);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ topic: item.topic, url: item.url, urlIntentBonus: item.rank - 1 });
    if (out.length >= 15) break;
  }
  return { ok: anySitemapOk, topics: out };
}
