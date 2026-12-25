import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeAiBotsInRobotsTxt,
  findBlockedAiBotsInRobotsTxt,
  isRobotsResponseWafBlocked,
  resolveCheckableWebsiteOrigin,
} from './robots-check';

test('separates Tier 1 AI search crawlers from Tier 2 training crawlers', () => {
  const robots = `
User-agent: GPTBot
Disallow: /

User-agent: ClaudeBot
Disallow: /

User-agent: Google-Extended
Disallow: /

User-agent: OAI-SearchBot
Disallow: /

User-agent: Claude-SearchBot
Disallow: /
`;
  const analysis = analyzeAiBotsInRobotsTxt(robots);
  assert.deepEqual(analysis.blockedSearchBots, ['OAI-SearchBot', 'Claude-SearchBot']);
  assert.deepEqual(analysis.blockedTrainingBots, ['GPTBot', 'ClaudeBot', 'Google-Extended']);
  assert.deepEqual(findBlockedAiBotsInRobotsTxt(robots), ['OAI-SearchBot', 'Claude-SearchBot']);
});

test('does not raise search-visibility warnings when only training crawlers are blocked', () => {
  const robots = `
User-agent: *
Allow: /

User-agent: GPTBot
Disallow: /

User-agent: ClaudeBot
Disallow: /

User-agent: Google-Extended
Disallow: /
`;
  const analysis = analyzeAiBotsInRobotsTxt(robots);
  assert.deepEqual(analysis.blockedSearchBots, []);
  assert.deepEqual(analysis.blockedTrainingBots, ['GPTBot', 'ClaudeBot', 'Google-Extended']);
  assert.deepEqual(findBlockedAiBotsInRobotsTxt(robots), []);
});

test('ignores subpath Disallow rules so normal sites without root block trigger zero noise', () => {
  const robots = `
User-agent: *
Disallow: /api/
Disallow: /admin
`;
  assert.deepEqual(findBlockedAiBotsInRobotsTxt(robots), []);
});

test('respects specific User-agent Allow: / and empty Disallow: overriding wildcard Disallow: /', () => {
  const robots = `
User-agent: *
Disallow: /

User-agent: OAI-SearchBot
Allow: /

User-agent: Perplexity-User
Disallow:
`;
  const analysis = analyzeAiBotsInRobotsTxt(robots);
  assert.equal(analysis.blockedSearchBots.includes('OAI-SearchBot'), false);
  assert.equal(analysis.blockedSearchBots.includes('Perplexity-User'), false);
  assert.equal(analysis.blockedSearchBots.includes('ChatGPT-User'), true);
  assert.equal(analysis.blockedSearchBots.includes('Claude-SearchBot'), true);
  assert.equal(analysis.blockedSearchBots.includes('Googlebot'), true);
  assert.equal(analysis.blockedSearchBots.includes('Bingbot'), true);
  assert.equal(analysis.blockedTrainingBots.includes('GPTBot'), true);
});

test('strips leading UTF-8 BOM so the first User-agent group is parsed properly', () => {
  const robots = `\uFEFFUser-agent: OAI-SearchBot\nDisallow: /\n`;
  assert.deepEqual(findBlockedAiBotsInRobotsTxt(robots), ['OAI-SearchBot']);
});

test('detects WAF blocks on /robots.txt via HTTP 403 or cf-mitigated header', () => {
  assert.equal(isRobotsResponseWafBlocked(403, null), true);
  assert.equal(isRobotsResponseWafBlocked(200, 'challenge'), true);
  assert.equal(isRobotsResponseWafBlocked(200, null), false);
  assert.equal(isRobotsResponseWafBlocked(404, null), false);
  assert.equal(isRobotsResponseWafBlocked(200, '   '), false);
});

test('resolveCheckableWebsiteOrigin skips local IPs and shared platforms', () => {
  assert.equal(
    resolveCheckableWebsiteOrigin([
      'https://github.com/cooleryu/opengeo',
      'http://127.0.0.1:4327',
      'http://192.168.1.10/test',
      'https://dev.to/cooleryu/article',
    ]),
    null,
  );
  assert.equal(
    resolveCheckableWebsiteOrigin([
      'https://github.com/outwrite/app',
      'https://outwrite.ai/features',
    ]),
    'https://outwrite.ai',
  );
});

test('tracks CCBot as a Tier 2 training crawler without triggering search-bot failures', () => {
  const groupedCdnRobots = `
User-agent: *
Allow: /

User-agent: GPTBot
User-agent: CCBot
Disallow: /
`;
  const analysis = analyzeAiBotsInRobotsTxt(groupedCdnRobots);
  assert.deepEqual(analysis.blockedSearchBots, []);
  assert.deepEqual(analysis.blockedTrainingBots, ['GPTBot', 'CCBot']);
  assert.deepEqual(findBlockedAiBotsInRobotsTxt(groupedCdnRobots), []);

  const allowOverrideRobots = `
User-agent: *
Disallow: /

User-agent: CCBot
Allow: /
`;
  const overrideAnalysis = analyzeAiBotsInRobotsTxt(allowOverrideRobots);
  assert.equal(overrideAnalysis.blockedTrainingBots.includes('CCBot'), false);
  assert.equal(overrideAnalysis.blockedTrainingBots.includes('GPTBot'), true);
});

test('keeps parsing rules across blank lines and comments inside a User-agent group (RFC 9309)', () => {
  const robots = `
User-agent: OAI-SearchBot
Allow: /public/

# Block everything else after a blank line
Disallow: /

User-agent: GPTBot

# Comment between User-agent headers
User-agent: ClaudeBot
Disallow: /
`;
  const analysis = analyzeAiBotsInRobotsTxt(robots);
  assert.deepEqual(analysis.blockedSearchBots, ['OAI-SearchBot']);
  assert.deepEqual(analysis.blockedTrainingBots, ['GPTBot', 'ClaudeBot']);
  assert.deepEqual(findBlockedAiBotsInRobotsTxt(robots), ['OAI-SearchBot']);
});

test('Content-Signal ends the wildcard group and exact-root /$ rules are respected', () => {
  const cloudflareRobots = `
User-agent: *
Content-Signal: search=yes,ai-train=no

User-agent: GPTBot
Disallow: /
`;
  const cfAnalysis = analyzeAiBotsInRobotsTxt(cloudflareRobots);
  assert.deepEqual(cfAnalysis.blockedSearchBots, []);
  assert.deepEqual(cfAnalysis.blockedTrainingBots, ['GPTBot']);

  const rootOnlyBlock = `
User-agent: OAI-SearchBot
Disallow: /$
`;
  assert.deepEqual(analyzeAiBotsInRobotsTxt(rootOnlyBlock, '/').blockedSearchBots, ['OAI-SearchBot']);
  assert.deepEqual(analyzeAiBotsInRobotsTxt(rootOnlyBlock, '/docs').blockedSearchBots, []);

  const rootAllowOverride = `
User-agent: Googlebot
Disallow: /
Allow: /$
`;
  assert.deepEqual(analyzeAiBotsInRobotsTxt(rootAllowOverride, '/').blockedSearchBots, []);
  assert.deepEqual(analyzeAiBotsInRobotsTxt(rootAllowOverride, '/pricing').blockedSearchBots, ['Googlebot']);
});
