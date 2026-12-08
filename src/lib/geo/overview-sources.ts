const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'ref',
  'spm',
]);

function isGoogleRedirect(url: URL): boolean {
  const host = url.hostname.replace(/^www\./i, '').toLowerCase();
  return host === 'google.com' && (url.pathname === '/goto' || url.pathname === '/url');
}

export function unwrapSourceUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (isGoogleRedirect(parsed)) {
      for (const param of ['q', 'url']) {
        const candidate = parsed.searchParams.get(param);
        if (candidate && /^https?:\/\//i.test(candidate)) {
          return candidate;
        }
      }
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

export function canonicalSourceKey(rawUrl: string): string | null {
  try {
    const unwrapped = unwrapSourceUrl(rawUrl);
    const parsed = new URL(unwrapped);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    if (isGoogleRedirect(parsed)) {
      return `${parsed.origin}${parsed.pathname}?url=${parsed.searchParams.get('url') ?? ''}`;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.hash = '';
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
    const path = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : '/';
    const sorted = new URLSearchParams([...parsed.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b)));
    const qs = sorted.toString();
    return `https://${host}${path}${qs ? `?${qs}` : ''}`;
  } catch {
    return null;
  }
}

export function sameCanonicalSource(urlA: string, urlB: string): boolean {
  if (urlA === urlB) return true;
  const keyA = canonicalSourceKey(urlA);
  return Boolean(keyA && keyA === canonicalSourceKey(urlB));
}
