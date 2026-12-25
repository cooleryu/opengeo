/**
 * GitHub repository AI-visibility audit logic (URL classification, README hero & value-prop
 * inspection, custom-domain entity check, HTML rate-limit fallback parsing, and CLI summary).
 *
 * Pure, zero-dependency module shared inside the standalone skill folder: no `node:` imports,
 * no network I/O, no timers, and no top-level side effects.
 */

export const GITHUB_README_MAX_BYTES = 128 * 1024;
export const GITHUB_HTML_MAX_BYTES = 512 * 1024;
export const GITHUB_API_MAX_BYTES = 256 * 1024;

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const SUBPATH_SEG_RE = /^[A-Za-z0-9._@-]+$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const IPV6_RE = /^\[?[0-9a-f:]+\]?$/i;
const RAW_IP_URL_RE = /https?:\/\/(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:\/[^\s)"'<>]*)?/gi;
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

const RESERVED_GITHUB_ROOTS = new Set([
  'about',
  'account',
  'advisories',
  'apps',
  'blog',
  'codespaces',
  'collections',
  'contact',
  'copilot',
  'customer-stories',
  'desktop',
  'edu',
  'enterprise',
  'events',
  'explore',
  'features',
  'gist',
  'issues',
  'join',
  'login',
  'marketplace',
  'mobile',
  'new',
  'nonprofit',
  'notifications',
  'organizations',
  'orgs',
  'pricing',
  'pull',
  'pulls',
  'readme',
  'resources',
  'search',
  'security',
  'settings',
  'signup',
  'site',
  'solutions',
  'sponsors',
  'stars',
  'team',
  'topics',
  'trending',
  'users',
  'watching',
]);

const SHARED_HOMEPAGE_SUFFIXES = Object.freeze([
  'github.com',
  'github.io',
  'vercel.app',
  'pages.dev',
  'netlify.app',
  'herokuapp.com',
  'onrender.com',
  'fly.dev',
  'railway.app',
  'streamlit.app',
  'huggingface.co',
  'hf.space',
  'notion.site',
  'replit.app',
  'glitch.me',
  'appspot.com',
  'web.app',
  'firebaseapp.com',
  'surge.sh',
  'workers.dev',
  'readthedocs.io',
  'gitbook.io',
]);

const QUICKSTART_COMMAND_RE =
  /(?:^|[\s`$])(?:npx|npm\s+(?:i|install|run|create)|pnpm\s+(?:add|i|install|dlx)|yarn\s+(?:add|install)|pip3?\s+install|pipx\s+install|uv\s+(?:pip|tool|run|add)|docker(?:\s+compose|-compose|\s+run|\s+build)|brew\s+install|cargo\s+(?:install|add|run)|go\s+(?:install|get|run)|git\s+clone|helm\s+install|apt(?:-get)?\s+install|choco\s+install|scoop\s+install|winget\s+install)\b/i;

const QUICKSTART_HEADING_RE =
  /^(?:quick\s*start|getting\s*started|install(?:ation)?|setup|usage|run\s+locally|deployment|self[- ]?host(?:ing)?)\b/i;

const ENGLISH_README_LINK_RE = /\b(README(?:[_.-]en|\.en)\.(?:md|markdown))\b/i;

function decodeHtmlEntities(input) {
  return String(input ?? '').replace(/&(?:lt|gt|quot|apos|nbsp|amp|#x[0-9a-f]+|#\d+);/gi, (entity) => {
    const lower = entity.toLowerCase();
    if (lower === '&lt;') return '<';
    if (lower === '&gt;') return '>';
    if (lower === '&quot;') return '"';
    if (lower === '&apos;') return "'";
    if (lower === '&nbsp;') return ' ';
    if (lower === '&amp;') return '&';
    if (lower.startsWith('&#x')) {
      const code = Number.parseInt(lower.slice(3, -1), 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    const code = Number.parseInt(lower.slice(2, -1), 10);
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

function shellSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "'\\''")}'`;
}

function collapseSpaces(input) {
  return String(input ?? '').replace(/\s+/g, ' ').trim();
}

function capText(input, maxLen = 160) {
  const clean = collapseSpaces(input);
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}...` : clean;
}

function isPrivateIpv4(ip) {
  const parts = String(ip ?? '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function findPublicRawIpUrl(text) {
  for (const match of String(text ?? '').matchAll(RAW_IP_URL_RE)) {
    if (!isPrivateIpv4(match[1])) return match[0];
  }
  return null;
}

function isIpLiteralHost(host) {
  const bare = String(host ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!bare) return false;
  if (IPV4_RE.test(bare)) {
    const parts = bare.split('.').map(Number);
    return parts.every((n) => n >= 0 && n <= 255);
  }
  return bare.includes(':') && IPV6_RE.test(bare);
}

function isSharedPlatformHost(host) {
  const lower = String(host ?? '').toLowerCase().replace(/^www\./, '');
  return SHARED_HOMEPAGE_SUFFIXES.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`));
}

/**
 * Classifies a URL as either a valid GitHub repository URL (root or monorepo `/tree/<ref>/<subpath>`),
 * an unsupported non-repo GitHub path (e.g. `/issues`, `/pull`, `/topics/...`, profile-only),
 * or a non-GitHub URL (`<user>.github.io` stays `not_github` because it is a static website).
 */
export function classifyGitHubUrl(input) {
  let parsed;
  try {
    parsed = new URL(String(input ?? '').trim());
  } catch {
    return { kind: 'not_github' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { kind: 'not_github' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') {
    return { kind: 'not_github' };
  }

  const rawSegments = parsed.pathname.split('/').filter(Boolean);
  const segments = [];
  for (const raw of rawSegments) {
    try {
      segments.push(decodeURIComponent(raw));
    } catch {
      return {
        kind: 'unsupported_github_path',
        reason: 'non_repo_route',
        message: 'Malformed GitHub URL path. Pass https://github.com/<owner>/<repo>.',
      };
    }
  }

  if (segments.length === 0 || RESERVED_GITHUB_ROOTS.has(segments[0].toLowerCase())) {
    return {
      kind: 'unsupported_github_path',
      reason: 'non_repo_route',
      message: 'That GitHub URL points to a non-repository route. Pass https://github.com/<owner>/<repo>.',
    };
  }

  if (segments.length === 1) {
    return {
      kind: 'unsupported_github_path',
      reason: 'profile_only',
      message: `https://github.com/${segments[0]} is a user or organization profile, not a repository. Pass https://github.com/<owner>/<repo>.`,
    };
  }

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (!OWNER_RE.test(owner) || /--/.test(owner) || !REPO_RE.test(repo) || repo === '.' || repo === '..') {
    return {
      kind: 'unsupported_github_path',
      reason: 'non_repo_route',
      message: 'Invalid GitHub repository owner or name. Pass https://github.com/<owner>/<repo>.',
    };
  }

  let ref = null;
  let monorepoSubpath = null;
  if (segments.length > 2) {
    const third = segments[2].toLowerCase();
    if (third === 'tree' && segments.length >= 4) {
      const candidateRef = segments[3];
      if (!REF_RE.test(candidateRef) || candidateRef.includes('..')) {
        return {
          kind: 'unsupported_github_path',
          reason: 'non_repo_subpath',
          subpath: segments.slice(2).join('/'),
          message: 'Invalid branch or ref in GitHub /tree/ URL. Pass https://github.com/<owner>/<repo> or /tree/<branch>/<subpath>.',
        };
      }
      ref = candidateRef;
      const subpathParts = segments.slice(4);
      if (subpathParts.length > 0) {
        const validSubpath =
          subpathParts.every((part) => part && part !== '.' && part !== '..' && SUBPATH_SEG_RE.test(part)) &&
          subpathParts.join('/').length <= 200;
        if (!validSubpath) {
          return {
            kind: 'unsupported_github_path',
            reason: 'non_repo_subpath',
            subpath: segments.slice(2).join('/'),
            message: 'Invalid monorepo subpath in GitHub URL. Pass https://github.com/<owner>/<repo>/tree/<branch>/<subpath>.',
          };
        }
        monorepoSubpath = subpathParts.join('/');
      }
    } else {
      const subpath = segments.slice(2).join('/');
      return {
        kind: 'unsupported_github_path',
        reason: 'non_repo_subpath',
        subpath,
        message: `GitHub sub-page "/${subpath}" is not a repository root or monorepo directory. Pass https://github.com/${owner}/${repo} (or /tree/<branch>/<subpath>).`,
      };
    }
  }

  return {
    kind: 'repo',
    parsed: {
      owner,
      repo,
      slug: `${owner}/${repo}`.toLowerCase(),
      canonicalUrl: `https://github.com/${owner}/${repo}`,
      ref,
      monorepoSubpath,
    },
  };
}

/** Strips HTML tags and Markdown image/badge/link chrome to measure visible plain text. */
function stripVisualMarkdownAndHtml(text) {
  let out = String(text ?? '');
  // Remove HTML comments
  out = out.replace(/<!--[\s\S]*?-->/g, ' ');
  // Remove linked badge images: [![alt](img)](href)
  out = out.replace(/\[\s*!\[[^\]]*\]\([^)]*\)\s*\]\([^)]*\)/g, ' ');
  // Remove standalone markdown images: ![alt](img)
  out = out.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  // Replace normal markdown links [label](url) with label
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Remove HTML tags (images, pictures, spans, anchors, etc.)
  out = out.replace(/<[^>]+>/g, ' ');
  // Remove markdown emphasis/code delimiters
  out = out.replace(/[`*_~]/g, '');
  return collapseSpaces(decodeHtmlEntities(out));
}

function extractAltFromHtmlOrMarkdown(fragment) {
  const htmlAlt = /\balt\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(fragment);
  if (htmlAlt) return collapseSpaces(decodeHtmlEntities(htmlAlt[1] || htmlAlt[2] || ''));
  const mdAlt = /!\[([^\]]+)\]\([^)]*\)/.exec(fragment);
  if (mdAlt) return collapseSpaces(mdAlt[1]);
  return null;
}

function hasVisualMediaTag(fragment) {
  return /<(?:img|picture|svg)\b/i.test(fragment) || /!\[[^\]]*\]\([^)]*\)/.test(fragment);
}

function isPureBadgeOrSwitcherLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return true;
  if (/^[-*_]{3,}$/.test(trimmed)) return true;
  // Pure HTML layout wrapper tags like <p align="center">, </p>, <div ...>, </div>, <br>, <hr>
  if (/^<\/?(?:p|div|center|br|hr|picture|source|img|a|span|table|tr|td|th|thead|tbody)(?:\s[^>]*)?\/?>$/i.test(trimmed)) {
    return true;
  }
  // Pure badge / shield image lines
  const withoutBadges = trimmed
    .replace(/\[\s*!\[[^\]]*\]\([^)]*\)\s*\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/<a\b[^>]*>\s*<(?:img|picture)\b[\s\S]*?<\/a>/gi, '')
    .replace(/<(?:img|picture|source)\b[^>]*\/?>/gi, '')
    .replace(/<\/?(?:p|div|center|span|br)[^>]*>/gi, '')
    .trim();
  if (!withoutBadges) return true;
  // Pure link-bar navigation / language switcher (e.g. "[English](README_en.md) | [Docs](...)")
  const withoutLinks = trimmed
    .replace(/\[[^\]]+\]\([^)]*\)/g, '')
    .replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, '')
    .replace(/<\/?(?:strong|b|em|span)(?:\s[^>]*)?>/gi, '')
    .replace(/[\s|/\u00b7\u2022\-:()[\]]+/g, '');
  if (!withoutLinks && (trimmed.includes('|') || trimmed.includes('\u00b7') || /README/i.test(trimmed))) {
    return true;
  }
  return false;
}

function isMostlyNonAsciiCjk(text) {
  const sample = String(text ?? '');
  let cjkCount = 0;
  let latinCount = 0;
  for (const ch of sample) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0xac00 && cp <= 0xd7af)) {
      cjkCount += 1;
    } else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) {
      latinCount += 1;
    }
  }
  return cjkCount >= 12 && cjkCount * 2 >= latinCount;
}

/**
 * Inspects README Markdown/HTML for AI-visibility signals:
 * H1 text vs image-only H1, first-paragraph value proposition, quickstart presence,
 * non-English default opening + English README link, and H2/H3 outline.
 */
export function analyzeReadme(readmeText) {
  const raw = String(readmeText ?? '');
  if (!raw.trim()) {
    return {
      present: false,
      h1Text: null,
      imageOnlyH1: false,
      h1ImageAlt: null,
      firstParagraph: null,
      firstParagraphChars: 0,
      hasClearValueProp: false,
      hasQuickstart: false,
      openingNonEnglish: false,
      englishReadmeLink: null,
      headings: [],
      rawIpDemoUrl: null,
    };
  }

  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let h1Text = null;
  let imageOnlyH1 = false;
  let h1ImageAlt = null;
  let foundH1 = false;
  const headings = [];
  let hasQuickstartHeading = false;

  // Strip fenced code blocks when scanning headings and HTML H1s.
  const nonCodeLines = [];
  let inFence = false;
  let fenceChar = '';
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (!inFence) nonCodeLines.push(line);
  }

  const nonCodeText = nonCodeLines.join('\n').replace(/<!--[\s\S]*?-->/g, '');
  const cleanNonCodeLines = nonCodeText.split('\n');

  // 1. Detect H1 in document order (either HTML <h1>...</h1> or Markdown # ... or Setext ===).
  const htmlH1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(nonCodeText);
  let mdH1LineIdx = -1;
  let mdH1Raw = '';
  for (let i = 0; i < cleanNonCodeLines.length; i += 1) {
    const line = cleanNonCodeLines[i];
    const atx = /^\s*#\s+(.+?)\s*#*\s*$/.exec(line);
    if (atx) {
      mdH1LineIdx = i;
      mdH1Raw = atx[1];
      break;
    }
    if (
      i + 1 < cleanNonCodeLines.length &&
      line.trim() &&
      !/^\s*#/.test(line) &&
      /^\s*={3,}\s*$/.test(cleanNonCodeLines[i + 1])
    ) {
      mdH1LineIdx = i;
      mdH1Raw = line.trim();
      break;
    }
  }

  const htmlH1Pos = htmlH1Match ? htmlH1Match.index : Number.POSITIVE_INFINITY;
  const mdH1Pos = mdH1LineIdx >= 0 ? cleanNonCodeLines.slice(0, mdH1LineIdx).join('\n').length : Number.POSITIVE_INFINITY;

  if (htmlH1Pos < mdH1Pos && htmlH1Match) {
    foundH1 = true;
    const inner = htmlH1Match[1];
    const visible = stripVisualMarkdownAndHtml(inner);
    if (visible) {
      h1Text = capText(visible, 140);
    } else if (hasVisualMediaTag(inner)) {
      imageOnlyH1 = true;
      h1ImageAlt = extractAltFromHtmlOrMarkdown(inner);
    }
  } else if (mdH1LineIdx >= 0) {
    foundH1 = true;
    const visible = stripVisualMarkdownAndHtml(mdH1Raw);
    if (visible) {
      h1Text = capText(visible, 140);
    } else if (hasVisualMediaTag(mdH1Raw)) {
      imageOnlyH1 = true;
      h1ImageAlt = extractAltFromHtmlOrMarkdown(mdH1Raw);
    }
  }

  // 2. Collect H2/H3 headings for structure and quickstart detection (comments already stripped).
  for (const line of cleanNonCodeLines) {
    const hMatch = /^\s*#{2,3}\s+(.+?)\s*#*\s*$/.exec(line);
    if (hMatch) {
      const cleanHeading = stripVisualMarkdownAndHtml(hMatch[1]);
      if (cleanHeading) {
        if (headings.length < 12) headings.push(capText(cleanHeading, 80));
        if (QUICKSTART_HEADING_RE.test(cleanHeading)) hasQuickstartHeading = true;
      }
    }
  }
  const htmlSubHeadings = nonCodeText.matchAll(/<h[23]\b[^>]*>([\s\S]*?)<\/h[23]>/gi);
  for (const match of htmlSubHeadings) {
    const cleanHeading = stripVisualMarkdownAndHtml(match[1]);
    if (cleanHeading) {
      if (headings.length < 12 && !headings.includes(cleanHeading)) headings.push(capText(cleanHeading, 80));
      if (QUICKSTART_HEADING_RE.test(cleanHeading)) hasQuickstartHeading = true;
    }
  }

  // 3. Extract first substantive paragraph from the top of the README (before first H2/H3 or within first 30 non-empty lines).
  const openingSource = nonCodeText
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi, '')
    .replace(/<div\b[^>]*class=["'][^"']*markdown-heading[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, '')
    .replace(/<h[2-6]\b[^>]*>[\s\S]*?<\/h[2-6]>/gi, '')
    .replace(/<picture\b[^>]*>[\s\S]*?<\/picture>/gi, '');

  const openingLines = openingSource.split('\n');
  let nonEmptySeen = 0;
  let paragraphLines = [];
  let firstParagraph = null;

  const flushParagraph = () => {
    if (paragraphLines.length === 0 || firstParagraph) return;
    const joined = stripVisualMarkdownAndHtml(paragraphLines.join(' '));
    paragraphLines = [];
    if (joined && !/^https?:\/\/\S+$/i.test(joined) && joined.length >= 12) {
      firstParagraph = capText(joined, 260);
    }
  };

  for (let i = 0; i < openingLines.length && nonEmptySeen < 30; i += 1) {
    const line = openingLines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      flushParagraph();
      if (firstParagraph) break;
      continue;
    }
    nonEmptySeen += 1;
    // Skip ATX headings; stop opening scan once we hit a second-level section after already passing line 1.
    if (/^#\s+/.test(trimmed)) {
      flushParagraph();
      continue;
    }
    if (/^#{2,6}\s+/.test(trimmed) || /<h[2-6]\b/i.test(trimmed)) {
      flushParagraph();
      if (firstParagraph) break;
      // Allow checking right under an introductory H2 only if nothing came before it, up to line budget.
      continue;
    }
    if (/^={3,}$/.test(trimmed) || /^-{3,}$/.test(trimmed)) {
      paragraphLines = [];
      continue;
    }
    if (isPureBadgeOrSwitcherLine(trimmed)) {
      flushParagraph();
      if (firstParagraph) break;
      continue;
    }
    // Strip leading blockquote marker ">" for lead tagline lines like "> Open-source ..."
    const contentLine = trimmed.replace(/^>\s*/, '');
    if (isPureBadgeOrSwitcherLine(contentLine)) {
      flushParagraph();
      continue;
    }
    paragraphLines.push(contentLine);
  }
  flushParagraph();

  const firstNonEmpty25 = cleanNonCodeLines
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 25)
    .join('\n');

  const openingPlainSample = stripVisualMarkdownAndHtml(firstNonEmpty25);
  const openingNonEnglish = isMostlyNonAsciiCjk(openingPlainSample);
  const englishReadmeMatch = ENGLISH_README_LINK_RE.exec(firstNonEmpty25);
  const englishReadmeLink = englishReadmeMatch ? englishReadmeMatch[1] : null;
  const rawIpDemoUrl = findPublicRawIpUrl(raw);

  const firstParagraphChars = firstParagraph ? firstParagraph.length : 0;
  const hasClearValueProp = Boolean(firstParagraph && firstParagraphChars >= 45);
  const hasQuickstart = hasQuickstartHeading || QUICKSTART_COMMAND_RE.test(raw);

  return {
    present: true,
    foundH1,
    h1Text,
    imageOnlyH1,
    h1ImageAlt,
    firstParagraph,
    firstParagraphChars,
    hasClearValueProp,
    hasQuickstart,
    openingNonEnglish,
    englishReadmeLink,
    headings,
    rawIpDemoUrl,
  };
}

/**
 * Evaluates a repository's GitHub `homepage` URL and builds a warm, direct custom-domain
 * recommendation when the homepage is missing, a raw IP, or a shared hosting subdomain.
 */
export function analyzeHomepageField(homepage, repoInfo = {}, readmeRawIpDemoUrl = null) {
  const raw = String(homepage ?? '').trim();
  const repoName = repoInfo.repo || 'this project';
  const slug = repoInfo.slug || `${repoInfo.owner || 'owner'}/${repoName}`.toLowerCase();

  const makeNudge = (reasonSummary) => ({
    reason: reasonSummary,
    title: `Give ${repoName} its own ~$10/yr custom domain`,
    message:
      `Google and ChatGPT treat github.com/${slug} as one sub-page inside github.com alongside millions of other repositories. ` +
      `Attaching a ~$10/yr custom domain backed by a free 1-page static site on Cloudflare Pages or GitHub Pages, ` +
      `then adding it to your repo's About Website field, lets search engines and AI index ${repoName} as its own brand entity.`,
  });

  if (!raw) {
    const ipNote = readmeRawIpDemoUrl
      ? `Homepage field is empty (README links to a raw IP demo: ${readmeRawIpDemoUrl}).`
      : 'Homepage Website field is empty.';
    return {
      status: 'missing',
      homepageUrl: null,
      homepageHost: null,
      evidence: ipNote,
      nudge: makeNudge(ipNote),
    };
  }

  const normalizedInput = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    const reason = `Homepage value "${capText(raw, 80)}" is not a valid URL.`;
    return {
      status: 'invalid',
      homepageUrl: null,
      homepageHost: null,
      evidence: reason,
      nudge: makeNudge(reason),
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const reason = `Homepage uses unsupported protocol "${parsed.protocol}".`;
    return {
      status: 'invalid',
      homepageUrl: null,
      homepageHost: null,
      evidence: reason,
      nudge: makeNudge(reason),
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) {
    const reason = `Homepage points to a local host (${host}).`;
    return {
      status: 'invalid',
      homepageUrl: parsed.href,
      homepageHost: null,
      evidence: reason,
      nudge: makeNudge(reason),
    };
  }

  if (isIpLiteralHost(host)) {
    const reason = `Homepage points to a raw IP address (${parsed.host}).`;
    return {
      status: 'ip_literal',
      homepageUrl: parsed.href,
      homepageHost: null,
      evidence: reason,
      nudge: makeNudge(reason),
    };
  }

  if (isSharedPlatformHost(host)) {
    const reason = `Homepage uses a shared platform domain (${host}) instead of a custom domain.`;
    return {
      status: 'shared_subdomain',
      homepageUrl: parsed.href,
      homepageHost: host,
      evidence: reason,
      nudge: makeNudge(reason),
    };
  }

  if (!host.includes('.')) {
    const reason = `Homepage host "${host}" is not a public domain.`;
    return {
      status: 'invalid',
      homepageUrl: parsed.href,
      homepageHost: null,
      evidence: reason,
      nudge: makeNudge(reason),
    };
  }

  return {
    status: 'custom_domain',
    homepageUrl: parsed.href,
    homepageHost: host,
    evidence: `Custom domain configured: ${host}`,
    nudge: null,
  };
}

/**
 * Pure string/regex fallback extractor for public GitHub HTML when api.github.com is rate-limited (403/429).
 */
export function parseGitHubHtmlFallback(html, parsedRepo) {
  const source = String(html ?? '');
  const slug = `${parsedRepo.owner}/${parsedRepo.repo}`;

  // Description from <meta name="description" content="...">
  let description = '';
  const metaDesc =
    /<meta\b[^>]*\bname=(?:"description"|'description')[^>]*\bcontent=(?:"([^"]*)"|'([^']*)')/i.exec(source) ||
    /<meta\b[^>]*\bcontent=(?:"([^"]*)"|'([^']*)')[^>]*\bname=(?:"description"|'description')/i.exec(source);
  if (metaDesc) {
    description = decodeHtmlEntities(metaDesc[1] ?? metaDesc[2] ?? '').trim();
    const escapedOwner = parsedRepo.owner.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedRepo = parsedRepo.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const contribSuffixRe = new RegExp(
      `(?:\\s*[-.]\\s*|\\s+)?Contribute to ${escapedOwner}/${escapedRepo} development by creating an account on GitHub\\.?\\s*$`,
      'i',
    );
    description = description.replace(contribSuffixRe, '').trim();
    const suffixRe = new RegExp(`\\s*-\\s*${escapedOwner}/${escapedRepo}\\s*$`, 'i');
    description = description.replace(suffixRe, '').trim();
    if (/^Contribute to [^ ]+ development by creating an account on GitHub\.?$/i.test(description)) {
      description = '';
    }
  }

  // Topics from topic-tag anchor elements
  const topics = [];
  const topicSeen = new Set();
  for (const match of source.matchAll(/<a\b[^>]*class=["'][^"']*topic-tag[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const tag = collapseSpaces(decodeHtmlEntities(match[1].replace(/<[^>]+>/g, ''))).toLowerCase();
    if (tag && !topicSeen.has(tag)) {
      topicSeen.add(tag);
      topics.push(tag);
    }
  }

  // Homepage from About sidebar external link
  let homepage = '';
  const borderGridMatch = /<div\b[^>]*class=["'][^"']*BorderGrid[^"']*["']/i.exec(source);
  const aboutIdx = borderGridMatch ? borderGridMatch.index : -1;
  const sidebarSlice = aboutIdx >= 0 ? source.slice(aboutIdx, aboutIdx + 24_000) : source.slice(0, 32_000);
  const homepageMatch =
    /<a\b[^>]*role=["']link["'][^>]*href=["'](https?:\/\/(?!github\.com|docs\.github\.com|avatars\.githubusercontent\.com|raw\.githubusercontent\.com|img\.shields\.io)[^"']+)["']/i.exec(
      sidebarSlice,
    ) ||
    /<span[^>]*class=["'][^"']*flex-auto[^"']*["'][^>]*>\s*<a\b[^>]*href=["'](https?:\/\/(?!github\.com|docs\.github\.com|avatars\.githubusercontent\.com|raw\.githubusercontent\.com|img\.shields\.io)[^"']+)["']/i.exec(
      sidebarSlice,
    ) ||
    /<a\b[^>]*rel=["'][^"']*noopener[^"']*["'][^>]*href=["'](https?:\/\/(?!github\.com|docs\.github\.com|avatars\.githubusercontent\.com|raw\.githubusercontent\.com|img\.shields\.io)[^"']+)["']/i.exec(
      sidebarSlice,
    );
  if (homepageMatch) {
    homepage = decodeHtmlEntities(homepageMatch[1]).trim();
  }

  // License hint from sidebar
  let licenseSpdx = null;
  const licMatch = /\b(MIT|Apache-2\.0|GPL-3\.0|GPL-2\.0|AGPL-3\.0|BSD-3-Clause|BSD-2-Clause|ISC|MPL-2\.0|Unlicense)\s+license\b/i.exec(
    sidebarSlice,
  );
  if (licMatch) {
    licenseSpdx = licMatch[1];
  } else if (/View license/i.test(sidebarSlice)) {
    licenseSpdx = 'NOASSERTION';
  }

  // Releases presence
  const escapedSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const releaseMatch = new RegExp(`/${escapedSlug}/releases/tag/([^"'?#\\s]+)`, 'i').exec(source);
  const hasRelease = Boolean(releaseMatch);
  let latestReleaseTag = null;
  if (releaseMatch) {
    try {
      latestReleaseTag = decodeURIComponent(releaseMatch[1]);
    } catch {
      latestReleaseTag = releaseMatch[1];
    }
  }

  // README article HTML (preserve inner tags like <h1><picture><img></h1> so analyzeReadme catches image-only H1)
  let readmeText = '';
  const articleMatch = /<article\b[^>]*class=["'][^"']*markdown-body[^"']*["'][^>]*>([\s\S]*?)<\/article>/i.exec(source);
  if (articleMatch) {
    readmeText = articleMatch[1];
  }

  // Stars (best-effort; null if absent)
  let stars = null;
  const starMatch = /id=["']repo-stars-counter-star["'][^>]*title=["']([0-9,]+)["']/i.exec(source);
  if (starMatch) {
    const parsedStars = Number.parseInt(starMatch[1].replace(/,/g, ''), 10);
    if (Number.isFinite(parsedStars)) stars = parsedStars;
  }

  return {
    metadata: {
      fullName: slug,
      name: parsedRepo.repo,
      description,
      homepage,
      topics,
      language: null,
      licenseSpdx,
      stars,
      forks: null,
      archived: /This repository has been archived by the owner/i.test(source),
      isFork: /forked from\s+<a/i.test(source),
      defaultBranch: parsedRepo.ref || null,
    },
    readmeText,
    hasRelease,
    latestReleaseTag,
  };
}

/**
 * Evaluates all deterministic developer-native AI visibility checks on a GitHub repository.
 */
export function evaluateGitHubRepo({
  parsed,
  metadata = {},
  readmeText = '',
  hasRelease = null,
  latestReleaseTag = null,
  source = 'github_api',
  monorepoReadmeUsed = false,
}) {
  const description = collapseSpaces(metadata.description ?? '');
  const topics = Array.isArray(metadata.topics)
    ? metadata.topics.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
    : [];
  const licenseSpdx = metadata.licenseSpdx && metadata.licenseSpdx !== 'NOASSERTION' ? String(metadata.licenseSpdx) : null;
  const readme = analyzeReadme(readmeText);
  const homepageAnalysis = analyzeHomepageField(metadata.homepage, parsed, readme.rawIpDemoUrl);

  const checks = [];

  // 1. GitHub About description
  const descSameAsName = description.toLowerCase() === parsed.repo.toLowerCase();
  const descPass = description.length >= 35 && description.length <= 240 && !descSameAsName;
  checks.push({
    id: 'gh_about_description',
    label: 'About description',
    status: descPass ? 'pass' : 'fail',
    evidence: !description
      ? 'GitHub About description is empty.'
      : descSameAsName
        ? `Description only repeats the repository name ("${description}").`
        : description.length < 35
          ? `Description is too short (${description.length} chars): "${capText(description, 100)}".`
          : description.length > 240
            ? `Description is long (${description.length} chars; keep under 240 chars for crisp search snippets).`
            : `${description.length} chars: "${capText(description, 120)}"`,
    recommendation: descPass
      ? null
      : 'Write a 1-sentence plain-English GitHub About description (35-240 chars) naming the category, target user, and key differentiator.',
  });

  // 2. GitHub Topics completeness
  const topicsPass = topics.length >= 3;
  checks.push({
    id: 'gh_topics',
    label: 'GitHub Topics (3+)',
    status: topicsPass ? 'pass' : 'fail',
    evidence:
      topics.length === 0
        ? '0 topic tags configured.'
        : `${topics.length} topic tag${topics.length === 1 ? '' : 's'}: ${topics.slice(0, 8).join(', ')}`,
    recommendation: topicsPass
      ? null
      : `Add 5-10 category and stack topics via \`gh repo edit ${parsed.owner}/${parsed.repo} --add-topic <topic1>,<topic2>,...\`.`,
  });

  // 3. Custom domain in Homepage field
  const homepagePass = homepageAnalysis.status === 'custom_domain';
  checks.push({
    id: 'gh_homepage_custom_domain',
    label: 'Custom domain in Website field',
    status: homepagePass ? 'pass' : 'fail',
    evidence: homepageAnalysis.evidence,
    recommendation: homepagePass ? null : homepageAnalysis.nudge.message,
  });

  // 4. Open-source license
  const licensePass = Boolean(licenseSpdx);
  checks.push({
    id: 'gh_license_present',
    label: 'Open-source license',
    status: licensePass ? 'pass' : 'fail',
    evidence: licensePass
      ? `License: ${licenseSpdx}`
      : metadata.licenseSpdx === 'NOASSERTION'
        ? 'Custom or unrecognized LICENSE file (SPDX: NOASSERTION).'
        : 'No standard open-source license detected.',
    recommendation: licensePass
      ? null
      : 'Add a standard OSI-approved LICENSE file (e.g., MIT or Apache-2.0) at the repository root.',
  });

  // 5. Published GitHub Release
  const releaseStatus = hasRelease === true ? 'pass' : hasRelease === false ? 'fail' : 'unknown';
  checks.push({
    id: 'gh_release_published',
    label: 'Tagged GitHub Release',
    status: releaseStatus,
    evidence:
      releaseStatus === 'pass'
        ? latestReleaseTag
          ? `Latest release: ${latestReleaseTag}`
          : 'At least one published release detected.'
        : releaseStatus === 'fail'
          ? '0 published GitHub Releases.'
          : 'Release status could not be confirmed.',
    recommendation:
      releaseStatus === 'fail'
        ? 'Publish a versioned GitHub Release (e.g., v0.1.0) with concise release notes so AI search indexes current version history.'
        : null,
  });

  // 6. README plain-text H1 (explicitly flags image-only H1 like <h1><picture><img></h1>)
  const h1Pass = Boolean(readme.present && readme.h1Text && !readme.imageOnlyH1);
  checks.push({
    id: 'readme_h1_text',
    label: 'README plain-text H1',
    status: h1Pass ? 'pass' : 'fail',
    evidence: !readme.present
      ? 'No README found.'
      : readme.imageOnlyH1
        ? `Image-only H1 detected (no visible text inside <h1>${readme.h1ImageAlt ? `; image alt="${readme.h1ImageAlt}"` : ''}).`
        : readme.h1Text
          ? `H1: "${readme.h1Text}"`
          : 'No H1 heading found at the top of README.',
    recommendation: h1Pass
      ? null
      : readme.imageOnlyH1
        ? `Add a plain-text H1 (for example \`# ${parsed.repo} - <short category>\`) above or alongside the logo image so crawlers and text-only LLM parsers read your project title directly.`
        : `Start README.md with a plain-text \`# ${parsed.repo}\` heading naming the project and category.`,
  });

  // 7. README first-paragraph value proposition
  const vpPass = Boolean(readme.present && readme.hasClearValueProp);
  const vpEvidence = !readme.present
    ? 'No README found.'
    : readme.firstParagraph
      ? `${readme.firstParagraphChars} chars: "${capText(readme.firstParagraph, 130)}"${readme.openingNonEnglish ? ` (non-English opening${readme.englishReadmeLink ? `; links to ${readme.englishReadmeLink}` : ''})` : ''}`
      : 'No plain-text value proposition paragraph found in the top 30 lines of README.';
  checks.push({
    id: 'readme_first_paragraph',
    label: 'README first-paragraph value prop',
    status: vpPass ? 'pass' : 'fail',
    evidence: vpEvidence,
    recommendation: vpPass
      ? readme.openingNonEnglish
        ? 'Default README.md opens in a non-English language; add a 1-2 sentence English summary near the top if you target global English AI search.'
        : null
      : 'Add a direct 1-2 sentence opening paragraph right below the H1 stating what the project does, who it is for, and the exact problem it solves.',
  });

  // 8. README install / quickstart
  const qsPass = Boolean(readme.present && readme.hasQuickstart);
  checks.push({
    id: 'readme_quickstart',
    label: 'Install / quickstart command',
    status: qsPass ? 'pass' : 'fail',
    evidence: !readme.present
      ? 'No README found.'
      : qsPass
        ? 'Install or quickstart instructions detected.'
        : 'No install command or Quick Start section found in README.',
    recommendation: qsPass
      ? null
      : 'Add a short Quick Start section with a copy-pasteable install or run command.',
  });

  const passed = checks.filter((c) => c.status === 'pass').length;
  const failed = checks.filter((c) => c.status === 'fail').length;
  const unknown = checks.filter((c) => c.status === 'unknown').length;

  const topActions = checks
    .filter((c) => c.status === 'fail' && c.recommendation)
    .map((c) => ({ checkId: c.id, action: c.recommendation }));

  return {
    ok: true,
    mode: 'github_repo',
    repo: {
      owner: parsed.owner,
      repo: parsed.repo,
      slug: parsed.slug,
      canonicalUrl: parsed.canonicalUrl,
      ref: parsed.ref ?? null,
      monorepoSubpath: parsed.monorepoSubpath ?? null,
      monorepoReadmeUsed: Boolean(monorepoReadmeUsed),
      source,
      description,
      topics,
      homepage: homepageAnalysis.homepageUrl,
      homepageStatus: homepageAnalysis.status,
      homepageHost: homepageAnalysis.homepageHost,
      license: licenseSpdx,
      stars: typeof metadata.stars === 'number' ? metadata.stars : null,
      forks: typeof metadata.forks === 'number' ? metadata.forks : null,
      language: metadata.language ?? null,
      archived: Boolean(metadata.archived),
      isFork: Boolean(metadata.isFork),
      hasRelease,
      latestReleaseTag,
    },
    readme: {
      present: readme.present,
      h1Text: readme.h1Text,
      imageOnlyH1: readme.imageOnlyH1,
      h1ImageAlt: readme.h1ImageAlt,
      firstParagraph: readme.firstParagraph,
      firstParagraphChars: readme.firstParagraphChars,
      hasClearValueProp: readme.hasClearValueProp,
      hasQuickstart: readme.hasQuickstart,
      openingNonEnglish: readme.openingNonEnglish,
      englishReadmeLink: readme.englishReadmeLink,
      headings: readme.headings,
    },
    checks,
    summary: {
      total: checks.length,
      passed,
      failed,
      unknown,
    },
    homepageNudge: homepageAnalysis.nudge,
    nextStepSiteCheck:
      homepageAnalysis.status === 'custom_domain'
        ? `node opengeo-audit.mjs page --url ${shellSingleQuote(homepageAnalysis.homepageUrl)}`
        : null,
    topActions,
  };
}

/**
 * Renders a concise, 1-screen developer-friendly CLI summary in Markdown/plain text.
 */
export function renderRepoAuditMarkdown(report) {
  if (!report || report.ok !== true) {
    return `OpenGEO GitHub Repo Check Failed: ${report?.error || 'Unknown error'}\n`;
  }
  const { repo, readme, checks, summary, homepageNudge, nextStepSiteCheck, topActions } = report;
  const scopeLabel = repo.monorepoSubpath ? `${repo.owner}/${repo.repo} (${repo.monorepoSubpath})` : `${repo.owner}/${repo.repo}`;
  const metaBits = [
    repo.stars !== null ? `${repo.stars} stars` : null,
    repo.language || null,
    repo.license || 'No license',
    repo.source === 'html_fallback' ? 'HTML fallback' : 'GitHub API',
  ].filter(Boolean);

  const lines = [
    `# OpenGEO GitHub Repo AI Visibility Check: ${scopeLabel}`,
    '',
    `Repository: ${repo.canonicalUrl} (${metaBits.join(' | ')})`,
    ...(repo.archived ? ['Status: Archived repository'] : []),
    ...(repo.isFork ? ['Status: Forked repository (AI engines usually cite upstream unless the fork states a clear differentiator)'] : []),
    '',
    `## Entity & README Readiness (${summary.passed}/${summary.total} passed)`,
    '',
  ];

  for (const check of checks) {
    const tag = check.status === 'pass' ? '[PASS]' : check.status === 'fail' ? '[FAIL]' : '[UNKNOWN]';
    lines.push(`- ${tag} **${check.label}**: ${check.evidence}`);
  }

  if (readme.imageOnlyH1) {
    lines.push('');
    lines.push(
      `> Note: README H1 contains only an image/logo${readme.h1ImageAlt ? ` (alt="${readme.h1ImageAlt}")` : ''}. Plain-text H1 headings give AI crawlers and summarizers an unambiguous project title.`,
    );
  }
  if (readme.openingNonEnglish) {
    lines.push('');
    lines.push(
      `> Language note: Default README.md opens in a non-English language${readme.englishReadmeLink ? ` (links to ${readme.englishReadmeLink})` : ''}. Adding a short English summary at the top helps global English AI answers cite the repository directly.`,
    );
  }

  if (homepageNudge) {
    lines.push('');
    lines.push(`## ${homepageNudge.title}`);
    lines.push('');
    lines.push(homepageNudge.message);
  } else if (nextStepSiteCheck) {
    lines.push('');
    lines.push(`## Next Step: Audit Your Custom Domain (${repo.homepageHost})`);
    lines.push('');
    lines.push('```bash');
    lines.push(nextStepSiteCheck);
    lines.push('```');
  }

  if (topActions.length > 0) {
    lines.push('');
    lines.push('## Priority Fixes');
    lines.push('');
    topActions.slice(0, 5).forEach((item, idx) => {
      lines.push(`${idx + 1}. ${item.action}`);
    });
  }

  lines.push('');
  return lines.join('\n');
}
