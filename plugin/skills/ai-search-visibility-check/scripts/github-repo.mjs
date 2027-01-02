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
export const GITHUB_EMBEDDED_DATA_MAX_BYTES = 512 * 1024;
export const GITHUB_RELEASE_PROBE_TIMEOUT_MS = 1_800;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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
  'npmjs.com',
  'npmjs.org',
  'pypi.org',
  'crates.io',
  'pkg.go.dev',
  'docker.com',
  'hub.docker.com',
  'jsr.io',
  'rubygems.org',
  'packagist.org',
  'marketplace.visualstudio.com',
  'nuget.org',
  'pub.dev',
  'hex.pm',
  'cocoapods.org',
]);

const QUICKSTART_COMMAND_RE =
  /(?:^|[\s`$>])(?:npx|npm\s+(?:i|install|run|create)|pnpm\s+(?:add|i|install|dlx)|yarn\s+(?:add|install)|pip3?\s+install|pipx\s+install|uv\s+(?:pip|tool|run|add)|docker(?:\s+compose|-compose|\s+run|\s+build)|brew\s+install|cargo\s+(?:install|add|run)|go\s+(?:install|get|run)|git\s+clone|helm\s+install|apt(?:-get)?\s+install|choco\s+install|scoop\s+install|winget\s+install)\b/i;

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
  const lower = String(host ?? '').toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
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

/** Linear O(n) HTML comment stripper (never rescans suffixes on unclosed `<!--`). */
function stripHtmlComments(input, replacement = '') {
  const str = String(input ?? '');
  let openIdx = str.indexOf('<!--');
  if (openIdx === -1) return str;
  const chunks = [];
  let emitStart = 0;
  while (openIdx !== -1) {
    if (openIdx > emitStart) chunks.push(str.slice(emitStart, openIdx));
    const closeIdx = str.indexOf('-->', openIdx + 4);
    if (closeIdx === -1) {
      // Unclosed trailing comment: preserve remaining text after stopping comment scan in O(1)
      chunks.push(str.slice(openIdx));
      emitStart = str.length;
      break;
    }
    if (replacement) chunks.push(replacement);
    emitStart = closeIdx + 3;
    openIdx = str.indexOf('<!--', emitStart);
  }
  if (emitStart < str.length) chunks.push(str.slice(emitStart));
  return chunks.join('');
}

/** Linear O(n) HTML tag stripper (never rescans suffixes on unclosed `<`). */
function stripHtmlTagsLinear(input, replacement = ' ') {
  const str = String(input ?? '');
  let lt = str.indexOf('<');
  if (lt === -1) return str;
  const chunks = [];
  let emitStart = 0;
  let cachedGt = -2;
  while (lt !== -1) {
    if (cachedGt !== -1 && cachedGt < lt + 1) {
      cachedGt = str.indexOf('>', lt + 1);
    }
    if (cachedGt === -1) break;
    const firstChar = str[lt + 1] ?? '';
    if (/[A-Za-z/!?]/.test(firstChar)) {
      if (lt > emitStart) chunks.push(str.slice(emitStart, lt));
      if (replacement) chunks.push(replacement);
      emitStart = cachedGt + 1;
      lt = str.indexOf('<', emitStart);
    } else {
      lt = str.indexOf('<', lt + 1);
    }
  }
  if (emitStart === 0) return str;
  if (emitStart < str.length) chunks.push(str.slice(emitStart));
  return chunks.join('');
}

/**
 * Tokenizes same-line Markdown inline backtick code spans (`` `...` ``, ```` ``...`` ````) in O(n) amortized time,
 * applying `transformNonCode` strictly outside matched code spans while keeping matched code spans verbatim.
 */
/**
 * Collects matched same-line Markdown inline backtick code span `[start, end)` ranges in O(n) amortized time.
 */
function collectInlineBacktickRanges(str) {
  const len = str.length;
  if (!len || !str.includes('`')) return [];

  const cachedTickPos = new Map();
  let cachedNewline = -2;

  const findLineEnd = (from) => {
    if (from >= len) return len;
    if (cachedNewline !== -1 && cachedNewline < from) {
      cachedNewline = str.indexOf('\n', from);
    }
    return cachedNewline === -1 ? len : cachedNewline;
  };

  const findMatchingTickRun = (searchFrom, tickLen) => {
    let cached = cachedTickPos.get(tickLen) ?? -2;
    if (cached === -1) return -1;
    if (cached >= searchFrom) return cached;
    let scan = searchFrom;
    cached = -1;
    while (scan < len) {
      const nextTick = str.indexOf('`', scan);
      if (nextTick === -1) break;
      let nextEnd = nextTick + 1;
      while (nextEnd < len && str.charCodeAt(nextEnd) === 96) nextEnd += 1;
      if (nextEnd - nextTick === tickLen) {
        cached = nextTick;
        break;
      }
      scan = nextEnd;
    }
    cachedTickPos.set(tickLen, cached);
    return cached;
  };

  const ranges = [];
  let pos = 0;

  while (pos < len) {
    const tickIdx = str.indexOf('`', pos);
    if (tickIdx === -1) break;
    let tickEnd = tickIdx + 1;
    while (tickEnd < len && str.charCodeAt(tickEnd) === 96) tickEnd += 1;
    const tickLen = tickEnd - tickIdx;

    if (tickLen <= 16) {
      const lineEnd = findLineEnd(tickEnd);
      const closeTick = findMatchingTickRun(tickEnd, tickLen);
      if (closeTick !== -1 && closeTick + tickLen <= lineEnd) {
        ranges.push({ start: tickIdx, end: closeTick + tickLen });
        pos = closeTick + tickLen;
        continue;
      }
    }
    pos = tickEnd;
  }

  return ranges;
}

/**
 * Applies `transformNonCode` strictly outside matched same-line Markdown backtick code spans while keeping code spans verbatim.
 */
function transformOutsideInlineCodeSpans(input, transformNonCode) {
  const str = String(input ?? '');
  const ranges = collectInlineBacktickRanges(str);
  if (!ranges.length) return transformNonCode(str);

  const chunks = [];
  let emitStart = 0;
  for (const r of ranges) {
    if (r.start > emitStart) {
      chunks.push(transformNonCode(str.slice(emitStart, r.start)));
    }
    chunks.push(str.slice(r.start, r.end));
    emitStart = r.end;
  }
  if (emitStart < str.length) {
    chunks.push(transformNonCode(str.slice(emitStart)));
  }
  return chunks.join('');
}

/**
 * Strictly O(n) forward scanner for Markdown linked badges `[![alt](img)](href)`,
 * standalone images `![alt](img)`, and links `[label](href)`.
 * Protects `[` / `]` / `!` inside inline backtick `` `...` `` and HTML `<code>...</code>` spans while still
 * stripping outer links like ``[`foo`](https://...)`` whose label wraps inline code.
 */
function stripMarkdownSyntaxLinear(
  input,
  { stripBadgesAndImages = true, linkMode = 'keep_label', replacement = ' ' } = {},
) {
  const str = String(input ?? '');
  const len = str.length;
  if (!len || (!str.includes('[') && !str.includes('!'))) return str;

  // Pre-collect inline backtick `` `...` `` and HTML `<code>...</code>` spans in O(n).
  const rawCodeRanges = collectInlineBacktickRanges(str);
  if (str.includes('<')) {
    const openCodeRe = /<code(?=[\s>])/gi;
    const closeCodeRe = /<\/code\s*>/gi;
    let cachedCloseCodeEnd = -2;
    let cm;
    while ((cm = openCodeRe.exec(str)) !== null) {
      const openEnd = str.indexOf('>', cm.index + 5);
      if (openEnd === -1) break;
      if (str[openEnd - 1] === '/') {
        openCodeRe.lastIndex = openEnd + 1;
        continue;
      }
      if (cachedCloseCodeEnd < openEnd + 1) {
        closeCodeRe.lastIndex = openEnd + 1;
        const closeM = closeCodeRe.exec(str);
        if (!closeM) break;
        cachedCloseCodeEnd = closeM.index + closeM[0].length;
        rawCodeRanges.push({ start: cm.index, end: cachedCloseCodeEnd });
        openCodeRe.lastIndex = cachedCloseCodeEnd;
      }
    }
  }
  const codeRanges = mergeSortedOrUnsortedRanges(rawCodeRanges);

  let cachedCloseBracket = -2;
  let cachedCloseParen = -2;
  let cachedNewline = -2;

  const findCloseBracket = (from) => {
    let searchFrom = from;
    while (searchFrom < len) {
      if (cachedCloseBracket !== -1 && cachedCloseBracket < searchFrom) {
        cachedCloseBracket = str.indexOf(']', searchFrom);
      }
      if (cachedCloseBracket === -1) return -1;
      const inCode = findContainingRange(cachedCloseBracket, codeRanges);
      if (!inCode) return cachedCloseBracket;
      searchFrom = inCode.end;
    }
    return -1;
  };

  const findCloseParen = (from) => {
    if (from >= len) return -1;
    if (cachedCloseParen !== -1 && cachedCloseParen < from) {
      cachedCloseParen = str.indexOf(')', from);
    }
    return cachedCloseParen;
  };

  const findNewline = (from) => {
    if (from >= len) return -1;
    if (cachedNewline !== -1 && cachedNewline < from) {
      cachedNewline = str.indexOf('\n', from);
    }
    return cachedNewline;
  };

  const isInlineWs = (code) => code === 32 || code === 9 || code === 13 || code === 10;

  const skipWsForward = (pos) => {
    let p = pos;
    while (p < len && isInlineWs(str.charCodeAt(p))) p += 1;
    return p;
  };

  const skipWsBackward = (pos, floor) => {
    let p = pos;
    while (p >= floor && isInlineWs(str.charCodeAt(p))) p -= 1;
    return p;
  };

  const chunks = [];
  let emitStart = 0;
  let i = 0;

  while (i < len) {
    const inCode = findContainingRange(i, codeRanges);
    if (inCode) {
      i = inCode.end;
      continue;
    }

    const closeB = findCloseBracket(i + 1);
    if (closeB === -1) break;

    if (closeB + 1 >= len || str[closeB + 1] !== '(') {
      // No unescaped `[` or `![` anywhere in `[i, closeB]` can form `[...](...)` because `closeB` is their first unescaped `]`.
      i = closeB + 1;
      continue;
    }

    const closeP = findCloseParen(closeB + 2);
    if (closeP === -1) break;

    const nlInUrl = findNewline(closeB + 2);
    if (nlInUrl !== -1 && nlInUrl < closeP) {
      i = nlInUrl + 1;
      continue;
    }

    // Locate the innermost unescaped `[` strictly within `[i, closeB - 1]` (skipping over protected code spans).
    let lastOpenB = -1;
    for (let k = closeB - 1; k >= i; k -= 1) {
      const cr = findContainingRange(k, codeRanges);
      if (cr) {
        k = cr.start;
        continue;
      }
      if (str.charCodeAt(k) === 91 /* '[' */) {
        lastOpenB = k;
        break;
      }
    }
    if (lastOpenB < i) {
      i = closeB + 1;
      continue;
    }
    const nlInLabel = findNewline(lastOpenB + 1);
    if (nlInLabel !== -1 && nlInLabel < closeB) {
      i = closeB + 1;
      continue;
    }

    const isImage =
      lastOpenB > i && str[lastOpenB - 1] === '!' && !findContainingRange(lastOpenB - 1, codeRanges);
    if (isImage) {
      if (stripBadgesAndImages) {
        const imgStart = lastOpenB - 1;
        const beforeBang = skipWsBackward(imgStart - 1, i);
        const afterImgParen = skipWsForward(closeP + 1);
        if (
          beforeBang >= i &&
          str[beforeBang] === '[' &&
          !findContainingRange(beforeBang, codeRanges) &&
          afterImgParen + 1 < len &&
          str[afterImgParen] === ']' &&
          !findContainingRange(afterImgParen, codeRanges) &&
          str[afterImgParen + 1] === '('
        ) {
          const outerCloseP = findCloseParen(afterImgParen + 2);
          const nlInOuterUrl = findNewline(afterImgParen + 2);
          if (outerCloseP !== -1 && (nlInOuterUrl === -1 || nlInOuterUrl > outerCloseP)) {
            if (beforeBang > emitStart) chunks.push(str.slice(emitStart, beforeBang));
            if (replacement) chunks.push(replacement);
            i = outerCloseP + 1;
            emitStart = i;
            continue;
          }
        }
        if (imgStart > emitStart) chunks.push(str.slice(emitStart, imgStart));
        if (replacement) chunks.push(replacement);
        i = closeP + 1;
        emitStart = i;
        continue;
      }
      i = closeP + 1;
      continue;
    }

    // Normal Markdown link `[label](href)` (require non-empty label)
    if (linkMode !== 'ignore' && closeB > lastOpenB + 1) {
      if (lastOpenB > emitStart) chunks.push(str.slice(emitStart, lastOpenB));
      if (linkMode === 'keep_label') {
        chunks.push(str.slice(lastOpenB + 1, closeB));
      } else if (replacement) {
        chunks.push(replacement);
      }
      i = closeP + 1;
      emitStart = i;
      continue;
    }

    i = closeP + 1;
  }

  if (emitStart === 0) return str;
  if (emitStart < len) chunks.push(str.slice(emitStart));
  return chunks.join('');
}

/** Finds first Markdown image `![alt](src)` in linear O(n) time and returns its alt text (or `''` if empty alt, `null` if none). */
function findFirstMarkdownImageAltLinear(fragment) {
  const str = String(fragment ?? '');
  const len = str.length;
  let cachedCloseBracket = -2;
  let cachedCloseParen = -2;
  let pos = 0;

  while (pos < len) {
    const bangIdx = str.indexOf('![', pos);
    if (bangIdx === -1) return null;
    if (cachedCloseBracket !== -1 && cachedCloseBracket < bangIdx + 2) {
      cachedCloseBracket = str.indexOf(']', bangIdx + 2);
    }
    if (cachedCloseBracket === -1) return null;
    if (cachedCloseBracket + 1 >= len || str[cachedCloseBracket + 1] !== '(') {
      pos = cachedCloseBracket + 1;
      continue;
    }
    if (cachedCloseParen !== -1 && cachedCloseParen < cachedCloseBracket + 2) {
      cachedCloseParen = str.indexOf(')', cachedCloseBracket + 2);
    }
    if (cachedCloseParen === -1) return null;
    let start = bangIdx;
    for (let k = cachedCloseBracket - 2; k > bangIdx; k -= 1) {
      if (str.charCodeAt(k) === 33 && str.charCodeAt(k + 1) === 91) {
        start = k;
        break;
      }
    }
    return str.slice(start + 2, cachedCloseBracket);
  }
  return null;
}

/** Linear O(n) stripper for `<a ...>...</a>` blocks (either all anchors or only media-wrapping anchors). */
function stripHtmlAnchorBlocksLinear(input, { mediaOnly = false } = {}) {
  const str = String(input ?? '');
  if (!/<a(?=[\s>])/i.test(str)) return str;
  const openRe = /<a(?=[\s>])/gi;
  const closeRe = /<\/a\s*>/gi;
  const chunks = [];
  let emitStart = 0;
  let m;

  while ((m = openRe.exec(str)) !== null) {
    const tagStart = m.index;
    const openEnd = str.indexOf('>', tagStart + 2);
    if (openEnd === -1) break;
    if (str[openEnd - 1] === '/') {
      openRe.lastIndex = openEnd + 1;
      continue;
    }
    closeRe.lastIndex = openEnd + 1;
    const closeMatch = closeRe.exec(str);
    if (!closeMatch) break;
    const closeEnd = closeMatch.index + closeMatch[0].length;
    const innerHead = str.slice(openEnd + 1, Math.min(closeMatch.index, openEnd + 256));
    if (!mediaOnly || /^\s*<(?:img|picture|themed-picture)\b/i.test(innerHead)) {
      if (tagStart > emitStart) chunks.push(str.slice(emitStart, tagStart));
      emitStart = closeEnd;
    }
    openRe.lastIndex = closeEnd;
  }

  if (emitStart === 0) return str;
  if (emitStart < str.length) chunks.push(str.slice(emitStart));
  return chunks.join('');
}

/** Linear O(n) HTML element block finder/stripper (terminates immediately on first missing closing tag instead of O(n^2) rescanning). */
function findHtmlElementBlocksLinear(str, tagPattern, { openTagValidator = null, maxMatches = Number.POSITIVE_INFINITY } = {}) {
  const openRe = new RegExp(`<(${tagPattern})(?=[\\s>])`, 'gi');
  const results = [];
  let m;

  while (results.length < maxMatches && (m = openRe.exec(str)) !== null) {
    const tagStart = m.index;
    const tagName = m[1].toLowerCase();
    const openEnd = str.indexOf('>', tagStart + m[0].length);
    if (openEnd === -1) break;
    if (str[openEnd - 1] === '/') {
      openRe.lastIndex = openEnd + 1;
      continue;
    }
    if (openTagValidator && !openTagValidator(str.slice(tagStart, openEnd + 1))) {
      openRe.lastIndex = openEnd + 1;
      continue;
    }
    const closeRe = new RegExp(`</${tagName}\\s*>`, 'gi');
    closeRe.lastIndex = openEnd + 1;
    const closeMatch = closeRe.exec(str);
    if (!closeMatch) break;
    const blockEnd = closeMatch.index + closeMatch[0].length;
    results.push({
      index: tagStart,
      end: blockEnd,
      inner: str.slice(openEnd + 1, closeMatch.index),
    });
    openRe.lastIndex = blockEnd;
  }
  return results;
}

function stripHtmlElementBlocksLinear(str, tagPattern, openTagValidator = null) {
  const blocks = findHtmlElementBlocksLinear(str, tagPattern, { openTagValidator });
  if (!blocks.length) return str;
  const chunks = [];
  let pos = 0;
  for (const b of blocks) {
    if (b.index > pos) chunks.push(str.slice(pos, b.index));
    pos = b.end;
  }
  if (pos < str.length) chunks.push(str.slice(pos));
  return chunks.join('');
}

/** Strips HTML tags and Markdown image/badge/link chrome in linear O(n) time while preserving inline `` `...` `` code spans. */
function stripVisualMarkdownAndHtml(text) {
  let out = stripHtmlComments(text, ' ');
  out = stripMarkdownSyntaxLinear(out, {
    stripBadgesAndImages: true,
    linkMode: 'keep_label',
    replacement: ' ',
  });
  out = transformOutsideInlineCodeSpans(out, (segment) => {
    const noTags = stripHtmlTagsLinear(segment, ' ');
    return decodeHtmlEntities(noTags.replace(/[`*_~]/g, ''));
  });
  return collapseSpaces(out);
}

function extractAltFromHtmlOrMarkdown(fragment) {
  const htmlAlt = /\balt\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(fragment);
  if (htmlAlt) return collapseSpaces(decodeHtmlEntities(htmlAlt[1] || htmlAlt[2] || ''));
  const mdAlt = findFirstMarkdownImageAltLinear(fragment);
  if (mdAlt) return collapseSpaces(mdAlt);
  return null;
}

function hasVisualMediaTag(fragment) {
  return /<(?:img|picture|svg)\b/i.test(fragment) || findFirstMarkdownImageAltLinear(fragment) !== null;
}

function isPureBadgeOrSwitcherLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return true;
  // A line over 8 KiB cannot be a badge or language-switcher navigation bar.
  if (trimmed.length > 8192) return false;
  if (/^[-*_]{3,}$/.test(trimmed)) return true;
  // Pure HTML layout wrapper tags like <p align="center">, </p>, <div ...>, </div>, <br>, <hr>
  if (/^<\/?(?:p|div|center|br|hr|picture|source|img|a|span|table|tr|td|th|thead|tbody)(?:\s[^>]*)?\/?>$/i.test(trimmed)) {
    return true;
  }
  // Pure badge / shield image lines
  let withoutBadges = stripMarkdownSyntaxLinear(trimmed, {
    stripBadgesAndImages: true,
    linkMode: 'ignore',
    replacement: '',
  });
  withoutBadges = stripHtmlAnchorBlocksLinear(withoutBadges, { mediaOnly: true })
    .replace(/<(?:img|picture|themed-picture|source)\b[^>]*\/?>/gi, '')
    .replace(/<\/?(?:p|div|center|span|br|themed-picture)[^>]*>/gi, '')
    .trim();
  if (!withoutBadges) return true;
  // Pure link-bar navigation / language switcher (e.g. "[English](README_en.md) | [Docs](...)")
  let withoutLinks = stripMarkdownSyntaxLinear(trimmed, {
    stripBadgesAndImages: true,
    linkMode: 'strip',
    replacement: '',
  });
  withoutLinks = stripHtmlAnchorBlocksLinear(withoutLinks, { mediaOnly: false })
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

  const nonCodeText = stripHtmlComments(nonCodeLines.join('\n'), '');
  const cleanNonCodeLines = nonCodeText.split('\n');

  // 1. Detect H1 in document order (either HTML <h1>...</h1> or Markdown # ... or Setext ===).
  const htmlH1Blocks = findHtmlElementBlocksLinear(nonCodeText, 'h1', { maxMatches: 1 });
  const htmlH1Match = htmlH1Blocks.length > 0 ? { index: htmlH1Blocks[0].index, 1: htmlH1Blocks[0].inner } : null;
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
  const htmlSubHeadings = findHtmlElementBlocksLinear(nonCodeText, 'h[23]');
  for (const block of htmlSubHeadings) {
    const cleanHeading = stripVisualMarkdownAndHtml(block.inner);
    if (cleanHeading) {
      if (headings.length < 12 && !headings.includes(cleanHeading)) headings.push(capText(cleanHeading, 80));
      if (QUICKSTART_HEADING_RE.test(cleanHeading)) hasQuickstartHeading = true;
    }
  }

  // 3. Extract first substantive paragraph from the top of the README (before first H2/H3 or within first 30 non-empty lines).
  let openingSource = stripHtmlComments(nonCodeText, '');
  openingSource = stripHtmlElementBlocksLinear(openingSource, 'h1');
  openingSource = stripHtmlElementBlocksLinear(openingSource, 'div', (openTag) =>
    /\bclass\s*=\s*(?:"[^"]*\bmarkdown-heading\b[^"]*"|'[^']*\bmarkdown-heading\b[^']*')/i.test(openTag),
  );
  openingSource = stripHtmlElementBlocksLinear(openingSource, 'h[2-6]');
  openingSource = stripHtmlElementBlocksLinear(openingSource, 'picture');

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

  if (/[\s\u0000-\u001f\u007f]/.test(raw) || /^[/\\.]/.test(raw) || /^https?:\/\/[/\\]/i.test(raw)) {
    const reason = `Homepage value "${capText(raw, 80)}" is not a valid URL.`;
    return {
      status: 'invalid',
      homepageUrl: null,
      homepageHost: null,
      evidence: reason,
      nudge: makeNudge(reason),
    };
  }

  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
  if (hasExplicitScheme && !/^https?:\/\//i.test(raw)) {
    const scheme = raw.slice(0, raw.indexOf(':') + 1).toLowerCase();
    const reason = `Homepage uses unsupported protocol "${scheme}".`;
    return {
      status: 'invalid',
      homepageUrl: null,
      homepageHost: null,
      evidence: reason,
      nudge: makeNudge(reason),
    };
  }

  const normalizedInput = hasExplicitScheme ? raw : `https://${raw}`;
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

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !host ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..') ||
    host === 'localhost' ||
    LOCAL_SUFFIXES.some((s) => host.endsWith(s))
  ) {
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

function asRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function safeDecodeURIComponent(value) {
  const str = String(value ?? '');
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function escapeRegExp(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripOuterArticleTag(raw) {
  const str = String(raw ?? '');
  const trimmed = str.trim();
  if (!/^<article(?=[\s>])/i.test(trimmed)) return str;
  const openEnd = trimmed.indexOf('>');
  if (openEnd < 0) return str;
  return trimmed.slice(openEnd + 1).replace(/<\/article\s*>\s*$/i, '');
}

function normalizeLicenseSpdx(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (upper === 'NONE') return null;
  if (upper === 'NOASSERTION' || upper === 'OTHER') return 'NOASSERTION';
  return trimmed;
}

function extractLicenseSpdxFromValue(licValue) {
  const licObj = asRecord(licValue);
  if (licObj) {
    const primary = licObj.spdxId ?? licObj.spdx_id;
    if (typeof primary === 'string' && primary.trim()) {
      return normalizeLicenseSpdx(primary);
    }
    if (typeof licObj.key === 'string' && licObj.key.trim()) {
      return normalizeLicenseSpdx(licObj.key);
    }
    if (typeof licObj.name === 'string' && licObj.name.trim()) {
      return /^(?:none|no\s+license)$/i.test(licObj.name.trim()) ? null : 'NOASSERTION';
    }
    return null;
  }
  if (typeof licValue === 'string' && licValue.trim()) {
    return normalizeLicenseSpdx(licValue);
  }
  return null;
}

function sanitizeReleaseTag(rawTag) {
  const str = String(rawTag ?? '');
  if (!str || /[\u0000-\u001f\u007f\\]/.test(str)) return null;
  const trimmed = str.trim();
  if (!trimmed) return null;
  const subSegs = trimmed.split('/');
  if (subSegs.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  return trimmed.slice(0, 128);
}

/**
 * Scans all `<script\b...>` elements forward in O(n), collecting their `[start, end]` exclusion ranges
 * (extending any unclosed trailing `<script>` at EOF to `source.length`) AND extracting Primer React
 * `react-app.embeddedData` JSON (plus reporting `embeddedDataTruncated` if an embeddedData script was cut off or oversized).
 */
function scanScriptsAndEmbeddedData(source) {
  const openScriptRe = /<script(?=[\s/>])/gi;
  const closeScriptRe = /<\/script\s*>/gi;
  const scriptRanges = [];
  let primaryData = null;
  let fallbackData = null;
  let embeddedDataTruncated = false;
  let match;

  while ((match = openScriptRe.exec(source)) !== null) {
    const tagStart = match.index;
    const tagEnd = source.indexOf('>', tagStart + 7);
    if (tagEnd < 0) {
      scriptRanges.push({ start: tagStart, end: source.length });
      const partialOpenTag = source.slice(tagStart);
      if (/\bdata-target\s*=\s*(?:"react-app\.embeddedData"|'react-app\.embeddedData'|react-app\.embeddedData)/i.test(partialOpenTag)) {
        embeddedDataTruncated = true;
      }
      break;
    }

    if (source[tagEnd - 1] === '/') {
      scriptRanges.push({ start: tagStart, end: tagEnd + 1 });
      openScriptRe.lastIndex = tagEnd + 1;
      continue;
    }

    const openTag = tagEnd - tagStart <= 2048 ? source.slice(tagStart, tagEnd + 1) : '';
    const isReactEmbeddedTarget =
      openTag !== '' &&
      /\bdata-target\s*=\s*(?:"react-app\.embeddedData"|'react-app\.embeddedData'|react-app\.embeddedData(?=[\s/>]))/i.test(
        openTag,
      ) &&
      (!/\btype\s*=/i.test(openTag) ||
        /\btype\s*=\s*(?:"application\/json"|'application\/json'|application\/json(?=[\s/>]))/i.test(openTag));

    const jsonStart = tagEnd + 1;
    closeScriptRe.lastIndex = jsonStart;
    const closeMatch = closeScriptRe.exec(source);
    if (!closeMatch) {
      scriptRanges.push({ start: tagStart, end: source.length });
      if (isReactEmbeddedTarget) {
        embeddedDataTruncated = true;
      }
      break;
    }

    const jsonEnd = closeMatch.index;
    const blockEnd = jsonEnd + closeMatch[0].length;
    scriptRanges.push({ start: tagStart, end: blockEnd });
    openScriptRe.lastIndex = blockEnd;

    if (!isReactEmbeddedTarget || primaryData) continue;
    if (jsonEnd - jsonStart > GITHUB_EMBEDDED_DATA_MAX_BYTES) {
      embeddedDataTruncated = true;
      continue;
    }

    const rawJson = source.slice(jsonStart, jsonEnd).trim();
    if (!rawJson.startsWith('{')) continue;

    try {
      const parsed = asRecord(JSON.parse(rawJson));
      if (!parsed) continue;
      if (asRecord(parsed.payload)) {
        primaryData = parsed;
      } else if (!fallbackData) {
        fallbackData = parsed;
      }
    } catch {
      // Malformed embeddedData JSON falls back cleanly while still keeping this <script> range excluded.
    }
  }

  const data = primaryData ?? fallbackData;
  return {
    data,
    scriptRanges,
    embeddedDataTruncated: data ? false : embeddedDataTruncated,
  };
}

/** Binary search over sorted non-overlapping `[start, end)` ranges ($O(\log S)$). */
function findContainingRange(index, sortedRanges) {
  let lo = 0;
  let hi = sortedRanges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = sortedRanges[mid];
    if (index < r.start) {
      hi = mid - 1;
    } else if (index >= r.end) {
      lo = mid + 1;
    } else {
      return r;
    }
  }
  return null;
}

function mergeSortedOrUnsortedRanges(ranges) {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const prev = merged[merged.length - 1];
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

/**
 * Single forward $O(n + S \log S)$ pass across all outermost `<article\b...>` elements:
 * - Collects ALL outermost `<article>` ranges (extending unclosed EOF `<article>` to `source.length`) for release-link exclusion;
 * - Skips `<script>` ranges via binary search + `lastIndex = sr.end` jumps (including during nested `<article>` / `</article>` depth tracking);
 * - Selects the primary `.markdown-body` `<article>` (prioritizing `id="readme"` when present).
 */
function scanDomArticles(source, scriptRanges = []) {
  const openArticleRe = /<article(?=[\s/>])/gi;
  const tokenRe = /<\/?article(?=[\s>/])/gi;
  const allArticleRanges = [];
  const markdownArticles = [];
  let m;

  while ((m = openArticleRe.exec(source)) !== null) {
    const tagStart = m.index;
    const containingScript = findContainingRange(tagStart, scriptRanges);
    if (containingScript) {
      openArticleRe.lastIndex = containingScript.end;
      continue;
    }

    const openEnd = source.indexOf('>', tagStart + 8);
    if (openEnd < 0) {
      allArticleRanges.push({ start: tagStart, end: source.length });
      break;
    }
    if (source[openEnd - 1] === '/') {
      allArticleRanges.push({ start: tagStart, end: openEnd + 1 });
      openArticleRe.lastIndex = openEnd + 1;
      continue;
    }

    const openTag = openEnd - tagStart <= 2048 ? source.slice(tagStart, openEnd + 1) : '';
    const isMarkdownBody =
      openTag !== '' &&
      /\bclass\s*=\s*(?:"[^"]*\bmarkdown-body\b[^"]*"|'[^']*\bmarkdown-body\b[^']*')/i.test(openTag);

    const contentStart = openEnd + 1;
    tokenRe.lastIndex = contentStart;
    let depth = 1;
    let closedAt = -1;
    let innerEnd = source.length;
    let tok;

    while ((tok = tokenRe.exec(source)) !== null) {
      const tokenStart = tok.index;
      const tokScript = findContainingRange(tokenStart, scriptRanges);
      if (tokScript) {
        tokenRe.lastIndex = tokScript.end;
        continue;
      }
      const tokenEnd = source.indexOf('>', tokenStart + tok[0].length);
      if (tokenEnd < 0) {
        innerEnd = tokenStart;
        break;
      }
      tokenRe.lastIndex = tokenEnd + 1;
      if (tok[0][1] === '/') {
        depth -= 1;
        if (depth === 0) {
          closedAt = tokenEnd + 1;
          innerEnd = tokenStart;
          break;
        }
      } else if (source[tokenEnd - 1] !== '/') {
        depth += 1;
      }
    }

    if (closedAt !== -1) {
      allArticleRanges.push({ start: tagStart, end: closedAt });
      if (isMarkdownBody) {
        markdownArticles.push({
          text: source.slice(contentStart, innerEnd),
          start: tagStart,
          end: closedAt,
          closed: true,
        });
      }
      openArticleRe.lastIndex = closedAt;
    } else {
      allArticleRanges.push({ start: tagStart, end: source.length });
      if (isMarkdownBody) {
        markdownArticles.push({
          text: source.slice(contentStart, innerEnd),
          start: tagStart,
          end: source.length,
          closed: false,
        });
      }
      break;
    }
  }

  let selectedArticle = null;
  if (markdownArticles.length > 0) {
    const readmeRe = /\bid\s*=\s*(?:"readme"|'readme')(?=[\s/>])/gi;
    let rm;
    while ((rm = readmeRe.exec(source)) !== null) {
      const sr = findContainingRange(rm.index, scriptRanges);
      if (sr) {
        readmeRe.lastIndex = sr.end;
        continue;
      }
      const floor = Math.max(0, rm.index - 1024);
      let tagLt = -1;
      for (let k = rm.index; k >= floor; k -= 1) {
        if (source.charCodeAt(k) === 60 /* '<' */) {
          tagLt = k;
          break;
        }
      }
      const anchorStart = tagLt >= 0 ? tagLt : rm.index;
      selectedArticle = markdownArticles.find((a) => a.start >= anchorStart) ?? null;
      break;
    }
    if (!selectedArticle) {
      selectedArticle = markdownArticles[0];
    }
  }

  return { selectedArticle, allArticleRanges };
}

function extractReadmeContentFromRecord(record) {
  const rec = asRecord(record);
  if (!rec) return null;
  for (const target of [rec, asRecord(rec.blob)]) {
    if (!target) continue;
    if (typeof target.richText === 'string' && target.richText.trim()) {
      return { text: stripOuterArticleTag(target.richText), complete: true };
    }
    if (typeof target.text === 'string' && target.text.trim()) {
      return { text: target.text, complete: true };
    }
    if (Array.isArray(target.rawLines) && target.rawLines.length > 0) {
      const joined = target.rawLines.filter((line) => typeof line === 'string').join('\n');
      if (joined.trim()) {
        return { text: joined, complete: true };
      }
    }
  }
  return null;
}

function isReadmeFileLabel(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return false;
  const base = raw.split('/').pop() ?? '';
  return /^readme(?:\.[a-z0-9_-]+)*$/i.test(base);
}

function extractEmbeddedReadme(payload, repoRoute, overview) {
  const candidates = [];
  if (Array.isArray(overview?.overviewFiles)) {
    const readmeFile = overview.overviewFiles.find(
      (item) =>
        asRecord(item) &&
        (String(item.preferredFileType ?? '').toLowerCase() === 'readme' ||
          isReadmeFileLabel(item.displayName) ||
          isReadmeFileLabel(item.path) ||
          isReadmeFileLabel(item.tabName)),
    );
    if (readmeFile) candidates.push(readmeFile);
  }
  const treeRoute = asRecord(payload?.codeViewTreeRoute);
  candidates.push(
    asRecord(repoRoute?.tree)?.readme,
    repoRoute?.readme,
    asRecord(treeRoute?.tree)?.readme,
    treeRoute?.readme,
    payload?.readme,
  );

  for (const candidate of candidates) {
    const extracted = extractReadmeContentFromRecord(candidate);
    if (extracted) return extracted;
  }
  return null;
}

function execOutsideRanges(re, source, excludedRanges) {
  if (!excludedRanges.length) return re.exec(source);
  const sorted = [...excludedRanges].sort((a, b) => a.start - b.start);
  let pos = 0;
  for (const range of sorted) {
    if (range.start > pos) {
      const match = re.exec(source.slice(pos, range.start));
      if (match) return match;
    }
    if (range.end > pos) pos = range.end;
  }
  if (pos < source.length) {
    return re.exec(source.slice(pos));
  }
  return null;
}

/**
 * Validates an unfollowed (`redirect: 'manual'`) HTTP response from `https://github.com/<owner>/<repo>/releases/latest`.
 * Counts a release as published strictly when `301|302|303|307|308` `Location` points on `github.com` to
 * `/<owner>/<repo>/releases/tag/<tag>` (rejecting `/<owner>/<repo>/releases`, which GitHub returns when 0 published releases exist).
 */
export function parseGitHubReleaseRedirect(status, locationHeader, parsedRepo, options = {}) {
  if (status === 404) {
    return { hasRelease: false, latestReleaseTag: null };
  }
  if (status === 0 || status === 403 || status === 408 || status === 429 || status >= 500) {
    return { hasRelease: null, latestReleaseTag: null };
  }
  if (!REDIRECT_STATUSES.has(status)) {
    return { hasRelease: false, latestReleaseTag: null };
  }
  const rawLocation = String(locationHeader ?? '').trim();
  if (!rawLocation) {
    return { hasRelease: false, latestReleaseTag: null };
  }
  const baseUrl = options.baseUrl || 'https://github.com';
  let locUrl;
  try {
    locUrl = new URL(rawLocation, baseUrl);
  } catch {
    return { hasRelease: false, latestReleaseTag: null };
  }
  const host = locUrl.hostname.toLowerCase();
  if (
    locUrl.protocol !== 'https:' ||
    (host !== 'github.com' && host !== 'www.github.com') ||
    (locUrl.port && locUrl.port !== '443') ||
    locUrl.username ||
    locUrl.password
  ) {
    return { hasRelease: false, latestReleaseTag: null };
  }

  const rawSegs = locUrl.pathname.split('/').filter(Boolean);
  if (rawSegs.length < 3) {
    return { hasRelease: false, latestReleaseTag: null };
  }
  const segOwner = safeDecodeURIComponent(rawSegs[0]).toLowerCase();
  const segRepo = safeDecodeURIComponent(rawSegs[1]).replace(/\.git$/i, '').toLowerCase();
  const allowedPairs = [[String(parsedRepo?.owner ?? '').toLowerCase(), String(parsedRepo?.repo ?? '').toLowerCase()]];
  if (options.aliasRepo?.owner && options.aliasRepo?.repo) {
    allowedPairs.push([String(options.aliasRepo.owner).toLowerCase(), String(options.aliasRepo.repo).toLowerCase()]);
  }
  const repoMatches = allowedPairs.some(([o, r]) => o && r && segOwner === o && segRepo === r);
  if (!repoMatches || rawSegs[2].toLowerCase() !== 'releases') {
    return { hasRelease: false, latestReleaseTag: null };
  }
  if (rawSegs.length === 3) {
    return { hasRelease: false, latestReleaseTag: null };
  }
  if (rawSegs.length >= 5 && rawSegs[3].toLowerCase() === 'tag') {
    const decodedParts = rawSegs.slice(4).map(safeDecodeURIComponent);
    if (decodedParts.some((part) => !part || /[\u0000-\u001f\u007f\\]/.test(part))) {
      return { hasRelease: false, latestReleaseTag: null };
    }
    const tag = sanitizeReleaseTag(decodedParts.join('/'));
    if (!tag) {
      return { hasRelease: false, latestReleaseTag: null };
    }
    return { hasRelease: true, latestReleaseTag: tag };
  }
  return { hasRelease: false, latestReleaseTag: null };
}

/**
 * Pure string/JSON fallback extractor for public GitHub HTML when api.github.com is rate-limited (403/429).
 * Supports both Primer React (`react-app.embeddedData`) and legacy Rails (`BorderGrid` / `topic-tag`) HTML.
 */
export function parseGitHubHtmlFallback(html, parsedRepo, options = {}) {
  const source = String(html ?? '');
  const slug = `${parsedRepo.owner}/${parsedRepo.repo}`;

  // 1. Scan all <script> blocks forward in O(n) + extract Primer React embedded payload
  const { data: embedded, scriptRanges, embeddedDataTruncated } = scanScriptsAndEmbeddedData(source);
  const payload = asRecord(embedded?.payload) ?? embedded;
  const repoRoute = asRecord(payload?.codeViewRepoRoute);
  const overview = asRecord(repoRoute?.overview) ?? asRecord(payload?.overview);
  const sidebar = asRecord(payload?.sidebarAbout) ?? asRecord(overview?.sidebarAboutData);
  const sidebarRepo = asRecord(sidebar?.repo);
  const layoutRepo = asRecord(payload?.codeViewLayoutRoute?.repo) ?? asRecord(payload?.repo);

  // 2. Description: prefer Primer React sidebarAbout / layoutRepo; fall back to <meta name="description">
  let description = '';
  if (sidebar && 'description' in sidebar && sidebar.description !== undefined) {
    description = typeof sidebar.description === 'string' ? sidebar.description.trim() : '';
  } else if (layoutRepo && typeof layoutRepo.description === 'string' && layoutRepo.description.trim()) {
    description = layoutRepo.description.trim();
  } else {
    const headEnd = source.indexOf('</head>');
    const headSlice = headEnd >= 0 ? source.slice(0, Math.min(headEnd + 7, 131_072)) : source.slice(0, 131_072);
    const metaDesc =
      /<meta\b[^>]*\bname=(?:"description"|'description')[^>]*\bcontent=(?:"([^"]*)"|'([^']*)')/i.exec(headSlice) ||
      /<meta\b[^>]*\bcontent=(?:"([^"]*)"|'([^']*)')[^>]*\bname=(?:"description"|'description')/i.exec(headSlice);
    if (metaDesc) {
      description = decodeHtmlEntities(metaDesc[1] ?? metaDesc[2] ?? '').trim();
      const candidateSlugs = [slug];
      if (options.aliasRepo?.owner && options.aliasRepo?.repo) {
        const aliasSlug = `${options.aliasRepo.owner}/${options.aliasRepo.repo}`;
        if (aliasSlug.toLowerCase() !== slug.toLowerCase()) candidateSlugs.push(aliasSlug);
      }
      const embeddedOwner = sidebar?.ownerLogin ?? layoutRepo?.ownerLogin;
      const embeddedName = sidebar?.repoName ?? layoutRepo?.name;
      if (typeof embeddedOwner === 'string' && typeof embeddedName === 'string' && embeddedOwner && embeddedName) {
        const altSlug = `${embeddedOwner}/${embeddedName}`;
        if (!candidateSlugs.some((s) => s.toLowerCase() === altSlug.toLowerCase())) {
          candidateSlugs.push(altSlug);
        }
      }
      for (const candidateSlug of candidateSlugs) {
        const escapedCandidate = escapeRegExp(candidateSlug);
        const contribSuffixRe = new RegExp(
          `(?:\\s*[-.]\\s*|\\s+)?Contribute to ${escapedCandidate} development by creating an account on GitHub\\.?\\s*$`,
          'i',
        );
        description = description.replace(contribSuffixRe, '').trim();
        const suffixRe = new RegExp(`\\s*-\\s*${escapedCandidate}\\s*$`, 'i');
        description = description.replace(suffixRe, '').trim();
      }
      if (/^Contribute to [^ ]+ development by creating an account on GitHub\.?$/i.test(description)) {
        description = '';
      }
    }
  }

  // 3. Topics: prefer Primer React sidebarAbout.topics / layoutRepo.topics; fall back to legacy topic-tag anchors
  const topics = [];
  const topicSeen = new Set();
  const embeddedTopics = Array.isArray(sidebar?.topics)
    ? sidebar.topics
    : Array.isArray(layoutRepo?.topics)
      ? layoutRepo.topics
      : null;
  if (embeddedTopics) {
    for (const entry of embeddedTopics) {
      if (topics.length >= 20) break;
      const rawTopic =
        typeof entry === 'string'
          ? entry
          : typeof entry?.name === 'string'
            ? entry.name
            : typeof entry?.topic?.name === 'string'
              ? entry.topic.name
              : '';
      const tag = collapseSpaces(rawTopic).toLowerCase();
      if (tag && !topicSeen.has(tag)) {
        topicSeen.add(tag);
        topics.push(tag);
      }
    }
  } else if (!embeddedDataTruncated) {
    for (const match of source.matchAll(/<a\b[^>]*class=["'][^"']*topic-tag[^"']*["'][^>]*>([\s\S]{0,400}?)<\/a>/gi)) {
      if (topics.length >= 20) break;
      const tag = collapseSpaces(decodeHtmlEntities(match[1].replace(/<[^>]+>/g, ''))).toLowerCase();
      if (tag && !topicSeen.has(tag)) {
        topicSeen.add(tag);
        topics.push(tag);
      }
    }
  }

  // 4. Homepage & License: prefer Primer React sidebarAbout / layoutRepo; only run legacy BorderGrid scraping on legacy HTML
  let homepage = '';
  let licenseSpdx = null;

  if (sidebar || layoutRepo) {
    const rawWebsite =
      sidebar?.website ??
      sidebar?.websiteUrl ??
      sidebar?.homepageUrl ??
      sidebar?.homepage ??
      layoutRepo?.website ??
      layoutRepo?.websiteUrl ??
      layoutRepo?.homepageUrl ??
      layoutRepo?.homepage;
    if (typeof rawWebsite === 'string' && rawWebsite.trim()) {
      homepage = rawWebsite.trim();
    }

    licenseSpdx = extractLicenseSpdxFromValue(sidebarRepo?.license ?? sidebar?.license ?? layoutRepo?.license);
  } else if (!embeddedDataTruncated) {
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

    const licMatch = /\b(MIT|Apache-2\.0|GPL-3\.0|GPL-2\.0|AGPL-3\.0|BSD-3-Clause|BSD-2-Clause|ISC|MPL-2\.0|Unlicense)\s+license\b/i.exec(
      sidebarSlice,
    );
    if (licMatch) {
      licenseSpdx = licMatch[1];
    } else if (/View license/i.test(sidebarSlice)) {
      licenseSpdx = 'NOASSERTION';
    }
  }

  // 5. README extraction from embeddedData (`overviewFiles`, `tree.readme`, `payload.readme`) or DOM `<article>`
  let readmeText = '';
  let readmeComplete = false;
  const embeddedReadme = extractEmbeddedReadme(payload, repoRoute, overview);
  if (embeddedReadme) {
    readmeText = embeddedReadme.text;
    readmeComplete = embeddedReadme.complete;
  }
  const { selectedArticle: domArticle, allArticleRanges } = scanDomArticles(source, scriptRanges);
  if (!readmeText && domArticle) {
    readmeText = domArticle.text;
    readmeComplete = domArticle.closed;
  }

  // 6. Releases presence in embeddedData (rejecting draft/prerelease) or legacy chrome outside ALL <script> and ALL <article> ranges
  const sectionsObj = asRecord(sidebar?.sections);
  const releasesSection = asRecord(sectionsObj?.releases);
  const releaseCount =
    typeof releasesSection?.releaseCount === 'number' &&
    Number.isFinite(releasesSection.releaseCount) &&
    releasesSection.releaseCount >= 0
      ? releasesSection.releaseCount
      : null;

  let latestReleaseTag = null;
  const embeddedReleaseObj =
    asRecord(sidebar?.latestRelease) ??
    asRecord(sidebar?.release) ??
    asRecord(payload?.latestRelease) ??
    asRecord(layoutRepo?.latestRelease);
  const isDraftOrPrerelease =
    embeddedReleaseObj?.isDraft === true ||
    embeddedReleaseObj?.draft === true ||
    embeddedReleaseObj?.isPrerelease === true ||
    embeddedReleaseObj?.prerelease === true;
  const embeddedTagCandidate = !isDraftOrPrerelease
    ? (embeddedReleaseObj?.tagName ?? embeddedReleaseObj?.tag_name)
    : null;
  if (typeof embeddedTagCandidate === 'string' && embeddedTagCandidate.trim()) {
    latestReleaseTag = sanitizeReleaseTag(embeddedTagCandidate);
  } else if (releaseCount !== 0 && !sidebar) {
    const excludedRanges = mergeSortedOrUnsortedRanges([...scriptRanges, ...allArticleRanges]);

    const candidateSlugs = [slug];
    if (options.aliasRepo?.owner && options.aliasRepo?.repo) {
      const aliasSlug = `${options.aliasRepo.owner}/${options.aliasRepo.repo}`;
      if (aliasSlug.toLowerCase() !== slug.toLowerCase()) candidateSlugs.push(aliasSlug);
    }
    for (const candidateSlug of candidateSlugs) {
      const escapedSlug = escapeRegExp(candidateSlug);
      const releaseRe = new RegExp(`/${escapedSlug}/releases/tag/([^"'?#\\s<]+)`, 'i');
      const releaseMatch = execOutsideRanges(releaseRe, source, excludedRanges);
      if (releaseMatch) {
        const decoded = safeDecodeURIComponent(releaseMatch[1]);
        const cleanTag = sanitizeReleaseTag(decoded);
        if (cleanTag) {
          latestReleaseTag = cleanTag;
          break;
        }
      }
    }
  }
  const hasRelease = Boolean(latestReleaseTag);

  // 7. Stars, forks, language, archived, fork, and defaultBranch (with layoutRepo fallbacks)
  let stars = null;
  const embeddedStars = sidebar?.stargazerCount ?? layoutRepo?.stargazerCount ?? layoutRepo?.stars;
  if (typeof embeddedStars === 'number' && Number.isFinite(embeddedStars) && embeddedStars >= 0) {
    stars = embeddedStars;
  } else {
    const starMatch =
      /id=["']repo-stars-counter-star["'][^>]*title=["']([0-9,]+)["']/i.exec(source) ||
      /aria-label=["']([0-9,]+)\s+users?\s+starred\s+this\s+repository["']/i.exec(source);
    if (starMatch) {
      const parsedStars = Number.parseInt(starMatch[1].replace(/,/g, ''), 10);
      if (Number.isFinite(parsedStars)) stars = parsedStars;
    }
  }

  const embeddedForks = sidebar?.forksCount ?? layoutRepo?.forksCount ?? layoutRepo?.forks;
  const forks =
    typeof embeddedForks === 'number' && Number.isFinite(embeddedForks) && embeddedForks >= 0
      ? embeddedForks
      : null;

  let language = null;
  const primaryLang = asRecord(sidebar?.primaryLanguage) ?? asRecord(layoutRepo?.primaryLanguage);
  if (typeof primaryLang?.name === 'string' && primaryLang.name.trim()) {
    language = collapseSpaces(primaryLang.name).slice(0, 40);
  } else if (typeof layoutRepo?.language === 'string' && layoutRepo.language.trim()) {
    language = collapseSpaces(layoutRepo.language).slice(0, 40);
  } else if (!sidebar && !embeddedDataTruncated) {
    const langMatch = /itemprop=["']programmingLanguage["'][^>]*>([^<]{1,60})</i.exec(source);
    if (langMatch) {
      language = collapseSpaces(decodeHtmlEntities(langMatch[1])).slice(0, 40) || null;
    }
  }

  const archived =
    typeof sidebarRepo?.isArchived === 'boolean'
      ? sidebarRepo.isArchived
      : typeof layoutRepo?.isArchived === 'boolean'
        ? layoutRepo.isArchived
        : typeof layoutRepo?.archived === 'boolean'
          ? layoutRepo.archived
          : /This repository has been archived by the owner/i.test(source);

  const isFork =
    typeof sidebarRepo?.isFork === 'boolean'
      ? sidebarRepo.isFork
      : typeof layoutRepo?.isFork === 'boolean'
        ? layoutRepo.isFork
        : typeof layoutRepo?.fork === 'boolean'
          ? layoutRepo.fork
          : /forked from\s+<a/i.test(source);

  const htmlDefaultBranch =
    typeof layoutRepo?.defaultBranch === 'string' && layoutRepo.defaultBranch.trim()
      ? layoutRepo.defaultBranch.trim()
      : typeof sidebarRepo?.defaultBranch === 'string' && sidebarRepo.defaultBranch.trim()
        ? sidebarRepo.defaultBranch.trim()
        : null;
  const defaultBranch = parsedRepo.ref || htmlDefaultBranch;

  return {
    metadata: {
      fullName: slug,
      name: parsedRepo.repo,
      description,
      homepage,
      topics,
      language,
      licenseSpdx,
      stars,
      forks,
      archived,
      isFork,
      defaultBranch,
      embeddedDataTruncated,
    },
    readmeText,
    readmeComplete,
    hasRelease,
    latestReleaseTag,
    releaseCount,
    embeddedDataTruncated,
    htmlDefaultBranch,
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
  const seenTopics = new Set();
  const topics = [];
  if (Array.isArray(metadata.topics)) {
    for (const rawTopic of metadata.topics) {
      const cleanTopic = String(rawTopic).trim().toLowerCase();
      if (cleanTopic && !seenTopics.has(cleanTopic)) {
        seenTopics.add(cleanTopic);
        topics.push(cleanTopic);
        if (topics.length >= 20) break;
      }
    }
  }
  const normalizedMetaLicense = normalizeLicenseSpdx(metadata.licenseSpdx);
  const licenseSpdx =
    normalizedMetaLicense && normalizedMetaLicense !== 'NOASSERTION' ? normalizedMetaLicense : null;
  const embeddedDataTruncated = Boolean(metadata.embeddedDataTruncated);
  const readme = analyzeReadme(readmeText);
  const homepageAnalysis = analyzeHomepageField(metadata.homepage, parsed, readme.rawIpDemoUrl);

  const checks = [];

  // 1. GitHub About description (GitHub enforces its own 350-char limit; only reject empty, repo-name-only, or thin copy)
  const descSameAsName = description.toLowerCase() === parsed.repo.toLowerCase();
  const descUnknown = !description && embeddedDataTruncated;
  const descPass = description.length >= 35 && !descSameAsName;
  checks.push({
    id: 'gh_about_description',
    label: 'About description',
    status: descPass ? 'pass' : descUnknown ? 'unknown' : 'fail',
    evidence: descUnknown
      ? 'About description could not be confirmed (GitHub HTML payload truncated before embedded metadata closed).'
      : !description
        ? 'GitHub About description is empty.'
        : descSameAsName
          ? `Description only repeats the repository name ("${description}").`
          : description.length < 35
            ? `Description is too short (${description.length} chars): "${capText(description, 100)}".`
            : `${description.length} chars: "${capText(description, 120)}"`,
    recommendation: descPass || descUnknown
      ? null
      : "Write a clear plain-English GitHub About description (at least 35 chars, up to GitHub's 350-char limit) naming the category, target user, and key differentiator.",
  });

  // 2. GitHub Topics completeness
  const topicsPass = topics.length >= 3;
  const topicsUnknown = !topicsPass && topics.length === 0 && embeddedDataTruncated;
  checks.push({
    id: 'gh_topics',
    label: 'GitHub Topics (3+)',
    status: topicsPass ? 'pass' : topicsUnknown ? 'unknown' : 'fail',
    evidence: topicsUnknown
      ? 'Topics metadata could not be confirmed (GitHub HTML payload truncated before embedded metadata closed).'
      : topics.length === 0
        ? '0 topic tags configured.'
        : `${topics.length} topic tag${topics.length === 1 ? '' : 's'}: ${topics.slice(0, 8).join(', ')}`,
    recommendation: topicsPass || topicsUnknown
      ? null
      : `Add 5-10 category and stack topics via \`gh repo edit ${parsed.owner}/${parsed.repo} --add-topic <topic1>,<topic2>,...\`.`,
  });

  // 3. Custom domain in Homepage field
  const homepagePass = homepageAnalysis.status === 'custom_domain';
  const homepageUnknown = !homepagePass && homepageAnalysis.status === 'missing' && embeddedDataTruncated;
  checks.push({
    id: 'gh_homepage_custom_domain',
    label: 'Custom domain in Website field',
    status: homepagePass ? 'pass' : homepageUnknown ? 'unknown' : 'fail',
    evidence: homepageUnknown
      ? 'Website field could not be confirmed (GitHub HTML payload truncated before embedded metadata closed).'
      : homepageAnalysis.evidence,
    recommendation: homepagePass || homepageUnknown ? null : homepageAnalysis.nudge.message,
  });

  // 4. Open-source license
  const licensePass = Boolean(licenseSpdx);
  const licenseUnknown = !licensePass && !normalizedMetaLicense && embeddedDataTruncated;
  checks.push({
    id: 'gh_license_present',
    label: 'Open-source license',
    status: licensePass ? 'pass' : licenseUnknown ? 'unknown' : 'fail',
    evidence: licensePass
      ? `License: ${licenseSpdx}`
      : licenseUnknown
        ? 'License could not be confirmed (GitHub HTML payload truncated before embedded metadata closed).'
        : normalizedMetaLicense === 'NOASSERTION'
          ? 'Custom or unrecognized LICENSE file (SPDX: NOASSERTION).'
          : 'No standard open-source license detected.',
    recommendation: licensePass || licenseUnknown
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
    homepageNudge: homepageUnknown ? null : homepageAnalysis.nudge,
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
