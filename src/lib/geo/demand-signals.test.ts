import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildAutocompletePrefixes,
  collectDemandSignals,
  sanitizeCompetitorDomain,
  slugToTopic,
} from './demand-signals';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain' },
  });
}

test('sanitizeCompetitorDomain blocks localhost, private IPs, and invalid inputs (SSRF guard)', () => {
  assert.equal(sanitizeCompetitorDomain('https://www.Otterly.ai/pricing'), 'otterly.ai');
  assert.equal(sanitizeCompetitorDomain('tryprofound.com'), 'tryprofound.com');
  assert.equal(sanitizeCompetitorDomain('http://localhost:3000'), null);
  assert.equal(sanitizeCompetitorDomain('http://127.0.0.1/sitemap.xml'), null);
  assert.equal(sanitizeCompetitorDomain('192.168.1.5'), null);
  assert.equal(sanitizeCompetitorDomain('internal.local'), null);
  assert.equal(sanitizeCompetitorDomain('https://user:pass@example.com'), null);
  assert.equal(sanitizeCompetitorDomain('not a domain'), null);
});

test('slugToTopic converts high-intent URL slugs cleanly and ignores boilerplate routes', () => {
  assert.equal(slugToTopic('https://peec.ai/blog/how-to-get-cited-by-chatgpt'), 'how to get cited by chatgpt');
  assert.equal(slugToTopic('https://peec.ai/comparison/peec-vs-profound.html'), 'peec vs profound');
  assert.equal(slugToTopic('https://peec.ai/blog'), null);
  assert.equal(slugToTopic('https://peec.ai/privacy'), null);
});

test('buildAutocompletePrefixes builds high-intent templates for English and Chinese', () => {
  const en = buildAutocompletePrefixes({
    seeds: ['ai visibility'],
    painVerbs: ['get cited by chatgpt'],
    competitors: [{ name: 'Otterly AI' }],
    targetLanguage: 'en',
  });
  assert.ok(en.some(p => p.includes('best ai visibility')));
  assert.ok(en.some(p => p.includes('ai visibility pricing')));
  assert.ok(!en.some(p => p.startsWith('free ')));
  assert.ok(en.some(p => p.includes('how to get cited by chatgpt')));
  assert.ok(en.some(p => p.includes('Otterly AI alternatives')));

  const zh = buildAutocompletePrefixes({
    seeds: ['AI 搜索监测'],
    painVerbs: ['提高 ChatGPT 引用率'],
    competitors: [{ name: '竞品甲' }],
    targetLanguage: 'zh',
  });
  assert.ok(zh.some(p => p.includes('AI 搜索监测 推荐')));
  assert.ok(zh.some(p => p.includes('怎么 提高 ChatGPT 引用率')));
  assert.ok(zh.some(p => p.includes('竞品甲 替代')));
});

test('free default track parses Autocomplete, robots.txt -> sitemap index, and HN Algolia', async () => {
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://suggestqueries.google.com/')) {
      return jsonResponse(['q', ['best ai visibility tools', 'otterly ai alternatives', 'peec ai vs profound']]);
    }
    if (url === 'https://peec.ai/robots.txt') {
      return textResponse('User-agent: *\nSitemap: https://peec.ai/custom-index.xml\n');
    }
    if (url === 'https://peec.ai/custom-index.xml') {
      return textResponse('<sitemapindex><sitemap><loc>https://peec.ai/blog-sitemap.xml</loc></sitemap></sitemapindex>');
    }
    if (url === 'https://peec.ai/blog-sitemap.xml') {
      return textResponse(
        '<urlset><url><loc>https://peec.ai/comparison/peec-vs-profound</loc></url><url><loc>https://peec.ai/blog/how-to-get-cited-by-chatgpt</loc></url></urlset>',
      );
    }
    if (url.startsWith('https://hn.algolia.com/')) {
      return jsonResponse({
        hits: [
          { title: 'Show HN: Open-source AI search visibility tracker', points: 42, num_comments: 15, objectID: '999' },
          { title: 'Zero engagement noise post', points: 0, num_comments: 0, objectID: '100' },
        ],
      });
    }
    return textResponse('', 404);
  };

  const result = await collectDemandSignals({
    seeds: ['ai visibility'],
    painVerbs: ['get cited by chatgpt'],
    competitors: [{ name: 'Peec AI', domain: 'peec.ai' }],
    targetLanguage: 'en',
    dataForSeo: null,
    fetcher,
  });

  assert.equal(result.trackUsed, 'free');
  assert.equal(result.costUsd, 0);
  assert.equal(result.selfCorrected, false);
  assert.ok(result.signals.every((s, idx) => s.id === `sig-${idx + 1}`));
  assert.ok(result.signals.some(s => s.keyword === 'best ai visibility tools' && s.source === 'google_autocomplete'));
  assert.ok(result.signals.some(s => s.keyword === 'peec vs profound' && s.competitorDomain === 'peec.ai'));
  assert.ok(result.signals.some(s => s.keyword.includes('Open-source AI search visibility tracker') && s.source === 'hn_discussion'));
  assert.ok(!result.signals.some(s => s.keyword.includes('Zero engagement noise')));
});

test('L2 -> L1 self-correction triggers when initial competitor has 0 sitemap hits and autocomplete discovers peer', async () => {
  const requestedUrls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.startsWith('https://suggestqueries.google.com/')) {
      if (url.includes('Profound')) {
        return jsonResponse(['q', ['profound alternatives', 'profound pricing']]);
      }
      return jsonResponse(['q', ['unknowncomp vs profound', 'best geo tools']]);
    }
    return textResponse('', 404);
  };

  const result = await collectDemandSignals({
    seeds: ['geo tools'],
    competitors: [{ name: 'UnknownComp', domain: 'unknowncomp.example' }],
    targetLanguage: 'en',
    includeHn: false,
    dataForSeo: null,
    fetcher,
  });

  assert.equal(result.selfCorrected, true);
  assert.ok(result.discoveredCompetitors.some(c => c.toLowerCase().includes('profound')));
  assert.ok(requestedUrls.some(u => decodeURIComponent(u).toLowerCase().includes('profound alternatives')));
});

test('DataForSEO Pro track enriches signals, merges ranked keywords, respects budget cap, and warns explicitly on every skip', async () => {
  let rankedCalls = 0;
  let overviewCalls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://suggestqueries.google.com/')) {
      return jsonResponse(['q', ['best ai visibility tools', 'otterly ai alternatives']]);
    }
    if (url.includes('/ranked_keywords/live')) {
      rankedCalls++;
      const body = JSON.parse(String(init?.body ?? '[]')) as Array<{ target?: string }>;
      const domain = body[0]?.target ?? 'otterly.ai';
      return jsonResponse({
        status_code: 20000,
        cost: 0.025,
        tasks: [{
          status_code: 20000,
          cost: 0.025,
          result: [{
            items: [{
              keyword_data: {
                keyword: `${domain === 'otterly.ai' ? 'query fan out tool' : 'peec ai vs profound'}`,
                keyword_info: { search_volume: 140, cpc: 17.6 },
                search_intent_info: { main_intent: 'commercial' },
                keyword_properties: { keyword_difficulty: 16 },
              },
              ranked_serp_element: { serp_item: { rank_group: 2, relative_url: '/ai-query-fan-out' } },
            }],
          }],
        }],
      });
    }
    if (url.includes('/keyword_overview/live')) {
      overviewCalls++;
      return jsonResponse({
        status_code: 20000,
        cost: 0.015,
        tasks: [{
          status_code: 20000,
          cost: 0.015,
          result: [{
            items: [{
              keyword: 'best ai visibility tools',
              keyword_info: { search_volume: 590, cpc: 53.51 },
              search_intent_info: { main_intent: 'commercial' },
              keyword_properties: { keyword_difficulty: 9 },
            }],
          }],
        }],
      });
    }
    return textResponse('', 404);
  };

  // Budget cap = $0.055 -> allows 2 ranked calls ($0.05) and skips 3rd competitor + overview to stay <= $0.055!
  const result = await collectDemandSignals({
    seeds: ['ai visibility'],
    competitors: [
      { name: 'Otterly', domain: 'otterly.ai' },
      { name: 'Peec', domain: 'peec.ai' },
      { name: 'Profound', domain: 'tryprofound.com' },
    ],
    includeHn: false,
    dataForSeo: { login: 'demo', password: 'secret' },
    maxBudgetUsd: 0.055,
    fetcher,
  });

  assert.equal(result.trackUsed, 'dataforseo');
  assert.equal(rankedCalls, 2, 'must stop before 3rd competitor to respect budget cap');
  assert.equal(overviewCalls, 0, 'must skip overview when remaining budget is below cost');
  assert.ok(result.costUsd <= 0.055);
  assert.ok(
    result.warnings.some(w => w.includes('budget cap') && w.includes('tryprofound.com')),
    'must emit an explicit warning when ranked_keywords is skipped by budget cap',
  );
  assert.ok(
    result.warnings.some(w => w.includes('budget cap') && w.includes('keyword_overview')),
    'must emit an explicit warning when keyword_overview is skipped by budget cap',
  );
  const fanoutSig = result.signals.find(s => s.keyword === 'query fan out tool');
  assert.ok(fanoutSig);
  assert.equal(fanoutSig.searchVolume, 140);
  assert.equal(fanoutSig.kd, 16);
  assert.equal(fanoutSig.competitorDomain, 'otterly.ai');
});

test('DataForSEO default $0.08 budget covers 3 competitors plus keyword_overview at post-July-2026 rates and reads tasks[].cost fallback', async () => {
  let rankedCalls = 0;
  let overviewCalls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://suggestqueries.google.com/')) {
      return jsonResponse(['q', ['best ai visibility tools']]);
    }
    if (url.includes('/ranked_keywords/live')) {
      rankedCalls++;
      const body = JSON.parse(String(init?.body ?? '[]')) as Array<{ target?: string }>;
      const domain = body[0]?.target ?? 'otterly.ai';
      return jsonResponse({
        status_code: 20000,
        tasks: [{
          status_code: 20000,
          cost: 0.0144,
          result: [{
            items: [{
              keyword_data: {
                keyword: `${domain} review`,
                keyword_info: { search_volume: 300, cpc: 12.5 },
                search_intent_info: { main_intent: 'commercial' },
                keyword_properties: { keyword_difficulty: 18 },
              },
              ranked_serp_element: { serp_item: { rank_group: 3, relative_url: '/review' } },
            }],
          }],
        }],
      });
    }
    if (url.includes('/keyword_overview/live')) {
      overviewCalls++;
      return jsonResponse({
        status_code: 20000,
        cost: 0.0174,
        tasks: [{
          status_code: 20000,
          cost: 0.0174,
          result: [{
            items: [{
              keyword: 'best ai visibility tools',
              keyword_info: { search_volume: 590, cpc: 53.51 },
              search_intent_info: { main_intent: 'commercial' },
              keyword_properties: { keyword_difficulty: 9 },
            }],
          }],
        }],
      });
    }
    return textResponse('', 404);
  };

  const result = await collectDemandSignals({
    seeds: ['ai visibility'],
    competitors: [
      { name: 'Otterly', domain: 'otterly.ai' },
      { name: 'Peec', domain: 'peec.ai' },
      { name: 'Profound', domain: 'tryprofound.com' },
    ],
    includeHn: false,
    dataForSeo: { login: 'demo', password: 'secret' },
    fetcher,
  });

  assert.equal(result.trackUsed, 'dataforseo');
  assert.equal(rankedCalls, 3, 'default $0.08 budget must cover all 3 competitors');
  assert.equal(overviewCalls, 1, 'default $0.08 budget must cover keyword_overview after 3 competitors');
  assert.equal(result.costUsd, 0.0606);
  assert.equal(result.warnings.some(w => w.includes('budget cap')), false);
});

test('DataForSEO stops cleanly on 40203 daily spending limit embedded in HTTP 200 response', async () => {
  let dfsCalls = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://suggestqueries.google.com/')) {
      return jsonResponse(['q', ['best ai visibility tools']]);
    }
    if (url.includes('api.dataforseo.com')) {
      dfsCalls++;
      return jsonResponse({
        status_code: 20000,
        cost: 0,
        tasks: [{ status_code: 40203, status_message: 'You have reached your daily spending limit.' }],
      }, 200);
    }
    return textResponse('', 404);
  };

  const result = await collectDemandSignals({
    seeds: ['ai visibility'],
    competitors: [
      { name: 'Otterly', domain: 'otterly.ai' },
      { name: 'Peec', domain: 'peec.ai' },
    ],
    includeHn: false,
    dataForSeo: { login: 'demo', password: 'secret' },
    fetcher,
  });

  assert.equal(dfsCalls, 1, 'must stop immediately after 40203 daily limit without retrying remaining endpoints');
  assert.ok(result.warnings.some(w => /daily spending limit/i.test(w)));
});

test('gracefully degrades without throwing when offline or DataForSEO returns 40104 verification error', async () => {
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('api.dataforseo.com')) {
      return jsonResponse({
        status_code: 20000,
        cost: 0,
        tasks: [{ status_code: 40104, status_message: 'Please verify your account before using the API.' }],
      }, 403);
    }
    throw new Error('ECONNREFUSED offline');
  };

  const result = await collectDemandSignals({
    seeds: ['ai visibility'],
    competitors: [{ name: 'Otterly', domain: 'otterly.ai' }],
    dataForSeo: { login: 'demo', password: 'secret' },
    fetcher,
  });

  assert.equal(result.trackUsed, 'free');
  assert.equal(result.signals.length, 0);
  assert.equal(result.costUsd, 0);
  assert.ok(result.warnings.some(w => w.includes('verify')));
});

test('sparse kd=0 generic two-word phrase without CPC ranks below genuine commercial low-KD keyword', async () => {
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/ranked_keywords/live')) {
      return jsonResponse({
        status_code: 20000,
        cost: 0.015,
        tasks: [{
          status_code: 20000,
          cost: 0.015,
          result: [{
            items: [
              {
                keyword_data: {
                  keyword: 'different answers',
                  keyword_info: { search_volume: 2400, cpc: null },
                  search_intent_info: { main_intent: 'informational' },
                  keyword_properties: { keyword_difficulty: 0 },
                },
                ranked_serp_element: { serp_item: { rank_group: 9 } },
              },
              {
                keyword_data: {
                  keyword: 'best ai visibility tools',
                  keyword_info: { search_volume: 590, cpc: 53.51 },
                  search_intent_info: { main_intent: 'commercial' },
                  keyword_properties: { keyword_difficulty: 9 },
                },
                ranked_serp_element: { serp_item: { rank_group: 5 } },
              },
            ],
          }],
        }],
      });
    }
    return textResponse('', 404);
  };

  const result = await collectDemandSignals({
    seeds: [],
    competitors: [{ name: 'Otterly', domain: 'otterly.ai' }],
    includeHn: false,
    dataForSeo: { login: 'demo', password: 'secret' },
    maxBudgetUsd: 0.02,
    fetcher,
  });

  assert.equal(result.signals[0]?.keyword, 'best ai visibility tools');
  assert.ok(result.signals[0].score > (result.signals.find(s => s.keyword === 'different answers')?.score ?? 0));
});

test('collectDemandSignals records warnings on free-track fetch failures and ranks /compare and /pricing above /blog/', async () => {
  const failingFetcher: typeof fetch = async () => new Response('upstream error', { status: 503 });
  const failed = await collectDemandSignals({
    seeds: ['team wiki'],
    competitors: [{ name: 'Coda', domain: 'coda.io' }],
    targetLanguage: 'en',
    fetcher: failingFetcher,
  });
  assert.equal(failed.signals.length, 0);
  assert.ok(failed.warnings.some((w) => /Autocomplete/i.test(w)));
  assert.ok(failed.warnings.some((w) => /sitemap/i.test(w) && w.includes('coda.io')));
  assert.ok(failed.warnings.some((w) => /HN Algolia/i.test(w)));

  const sitemapUrls = [
    ...Array.from({ length: 16 }, (_, i) => `https://coda.io/blog/team-story-number-${i + 1}`),
    'https://coda.io/compare/coda-vs-notion',
    'https://coda.io/pricing',
    'https://coda.io/alternatives/confluence-alternatives',
  ];
  const xml = `<urlset>${sitemapUrls.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`;
  const sitemapFetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://suggestqueries.google.com/')) return jsonResponse(['q', []]);
    if (url === 'https://coda.io/robots.txt') return textResponse('User-agent: *\nSitemap: https://coda.io/sitemap.xml\n');
    if (url === 'https://coda.io/sitemap.xml') return textResponse(xml);
    return textResponse('', 404);
  };
  const ranked = await collectDemandSignals({
    seeds: ['team wiki'],
    competitors: [{ name: 'Coda', domain: 'coda.io' }],
    targetLanguage: 'en',
    includeHn: false,
    fetcher: sitemapFetcher,
  });
  const keywords = ranked.signals.map((s) => s.keyword);
  assert.ok(keywords.includes('coda vs notion'));
  assert.ok(keywords.includes('pricing'));
  assert.ok(keywords.includes('confluence alternatives'));
  const blogIdx = keywords.findIndex((k) => k.startsWith('team story number'));
  const compareIdx = keywords.indexOf('coda vs notion');
  const pricingIdx = keywords.indexOf('pricing');
  assert.ok(compareIdx >= 0 && (blogIdx < 0 || compareIdx < blogIdx));
  assert.ok(pricingIdx >= 0 && (blogIdx < 0 || pricingIdx < blogIdx));
});

test('competitor sitemap blocks private/loopback SSRF URLs, warns when robots 200 masks failed sitemaps, and keeps URL intent bonus in final ranking', async () => {
  const seenUrls: string[] = [];
  const ssrfFetcher: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.startsWith('https://suggestqueries.google.com/')) return jsonResponse(['q', []]);
    if (url === 'https://evil.example/robots.txt') {
      return textResponse('User-agent: *\nSitemap: http://127.0.0.1:8080/internal.xml\nSitemap: https://evil.example/sitemap.xml\n');
    }
    return textResponse('not found', 404);
  };
  const ssrfRes = await collectDemandSignals({
    seeds: ['team wiki'],
    competitors: [{ name: 'Evil', domain: 'evil.example' }],
    includeHn: false,
    fetcher: ssrfFetcher,
  });
  assert.equal(seenUrls.some((u) => u.includes('127.0.0.1')), false, 'must never fetch private sitemap URL from robots.txt');
  assert.ok(ssrfRes.warnings.some((w) => /sitemap/i.test(w) && w.includes('evil.example')), 'robots 200 must not mask failed sitemaps');

  const tieFetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://suggestqueries.google.com/')) return jsonResponse(['q', []]);
    if (url === 'https://acme.example/robots.txt') return textResponse('Sitemap: https://acme.example/sitemap.xml\n');
    if (url === 'https://acme.example/sitemap.xml') {
      return textResponse(
        '<urlset><url><loc>https://acme.example/blog/annual-update</loc></url><url><loc>https://acme.example/compare/zebra-suite</loc></url></urlset>',
      );
    }
    return textResponse('', 404);
  };
  const tieRes = await collectDemandSignals({
    seeds: ['workspace'],
    competitors: [{ name: 'Acme', domain: 'acme.example' }],
    includeHn: false,
    fetcher: tieFetcher,
  });
  const cmpIdx = tieRes.signals.findIndex((s) => s.keyword === 'zebra suite');
  const blogIdx = tieRes.signals.findIndex((s) => s.keyword === 'annual update');
  assert.ok(cmpIdx >= 0 && blogIdx >= 0 && cmpIdx < blogIdx, '/compare URL intent bonus must outrank /blog/ even when blog sorts earlier alphabetically');
});

test('high-KD non-comparison keywords still receive direct-content tacticHint while preserving raw kd', async () => {
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://suggestqueries.google.com/')) {
      return jsonResponse(['q', ['free ai visibility checker', 'profound alternatives']]);
    }
    if (url.includes('/keyword_overview/live')) {
      return jsonResponse({
        status_code: 20000,
        cost: 0.0174,
        tasks: [{
          status_code: 20000,
          cost: 0.0174,
          result: [{
            items: [
              {
                keyword: 'free ai visibility checker',
                keyword_info: { search_volume: 210, cpc: 19.32 },
                search_intent_info: { main_intent: 'commercial' },
                keyword_properties: { keyword_difficulty: 48 },
              },
              {
                keyword: 'profound alternatives',
                keyword_info: { search_volume: 320, cpc: 58.0 },
                search_intent_info: { main_intent: 'commercial' },
                keyword_properties: { keyword_difficulty: 42 },
              },
            ],
          }],
        }],
      });
    }
    return textResponse('', 404);
  };

  const res = await collectDemandSignals({
    seeds: ['ai visibility'],
    includeHn: false,
    dataForSeo: { login: 'demo', password: 'secret' },
    fetcher,
  });

  const checker = res.signals.find((s) => s.keyword === 'free ai visibility checker');
  const alt = res.signals.find((s) => s.keyword === 'profound alternatives');
  assert.ok(checker);
  assert.equal(checker.kd, 48);
  assert.equal(checker.tacticHint, 'direct-content');
  assert.ok(alt);
  assert.equal(alt.tacticHint, 'competitor-intercept');
});
