/**
 * OpenGEO vendor signals.
 *
 * Spots signs that a "review site" or "directory" actually sells software, so nobody pitches a disguised competitor.
 * Pure functions: linear-time scans of untrusted HTML, no files, no network, no dependencies.
 */

import { domainMatches } from './answer-scoring.mjs';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', copy: '(c)', reg: '(R)', trade: '(TM)' };

function decodeEntities(text) {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (whole, dec, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = dec ? Number(dec) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
  });
}

export const textOf = (html) => decodeEntities(String(html ?? '').replace(/<[^<>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

export function removeComments(rawHtml) {
  const html = String(rawHtml ?? '');
  let out = '';
  let pos = 0;
  for (;;) {
    const start = html.indexOf('<!--', pos);
    const end = start === -1 ? -1 : html.indexOf('-->', start + 4);
    if (end === -1) return out + html.slice(pos);
    out += html.slice(pos, start);
    pos = end + 3;
  }
}

export function removeBlocks(html, names) {
  const open = new RegExp(`<(${names.join('|')})(?=[\\s/>])[^<>]*>`, 'gi');
  const unclosed = new Set();
  let out = '';
  let pos = 0;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const name = m[1].toLowerCase();
    if (unclosed.has(name)) continue;
    const close = new RegExp(`</${name}[^<>]*>`, 'gi');
    close.lastIndex = open.lastIndex;
    const end = close.exec(html);
    if (!end && name !== 'script' && name !== 'style') {
      unclosed.add(name); // keep the text: a missing </nav> must not delete the rest of the page
      continue;
    }
    out += `${html.slice(pos, m.index)} `;
    pos = end ? close.lastIndex : html.length;
    open.lastIndex = pos;
  }
  return out + html.slice(pos);
}

export function attribute(tag, name) {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '').trim() : null;
}

export const clickables = (html) => [...html.matchAll(/<(a|button)\b([^<>]*)>([\s\S]{0,2000}?)<\/\1>/gi)]
  .map((m) => ({ href: attribute(m[2], 'href'), text: textOf(m[3]) || attribute(m[2], 'aria-label') || '' }));

const TRIAL_CTA_RE = /\b(?:free trial|start (?:your |a )?trial|try (?:it |us )?(?:for )?free|(?:book|request|get|schedule|watch) (?:a |your )?(?:live |free )?demo)\b/i;
const SIGNUP_CTA_RE = /^(?:sign up|get started|create (?:an |your )?(?:free )?account|start (?:for )?free)\b/i;

/**
 * Signs that the site sells software: pricing_nav, trial_demo_cta, software_jsonld, signup_cta.
 * One can be a coincidence. Two or more mean a person should check the site before treating it as neutral.
 */
export function detectVendorSignals(rawHtml, siteDomain) {
  const html = removeBlocks(removeComments(rawHtml), ['script', 'style', 'noscript', 'template', 'svg', 'iframe']);
  const anchors = clickables(html);
  const ownPath = (href) => {
    if (!href) return null;
    try {
      const u = new URL(href, `https://${siteDomain}`);
      return domainMatches(u.hostname, siteDomain) ? u.pathname : null;
    } catch {
      return null;
    }
  };
  const signals = [];
  if (anchors.some((a) => ownPath(a.href) !== null && (/^(?:pricing|plans|(?:plans|pricing) (?:&|and) (?:plans|pricing))$/i.test(a.text) || /\/(?:pricing|plans)\/?$/i.test(ownPath(a.href))))) signals.push('pricing_nav');
  if (anchors.some((a) => TRIAL_CTA_RE.test(a.text))) signals.push('trial_demo_cta');
  if (/"@type"\s*:\s*(?:\[[^\]]{0,200})?"(?:Software|Web|Mobile)Application"/i.test(rawHtml)) signals.push('software_jsonld');
  // One "Start free trial" button is one signal, not two.
  if (anchors.some((a) => SIGNUP_CTA_RE.test(a.text) && !TRIAL_CTA_RE.test(a.text) && !/newsletter|email|updates/i.test(a.text))) signals.push('signup_cta');
  return signals;
}
