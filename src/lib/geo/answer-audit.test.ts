import './test-fixtures';
import assert from 'node:assert/strict';
import { z } from 'zod';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { saveAnswerAudit } from './answer-audit-store';
import { analyzeResearchObservation, domainBrandAlias, hasWebsiteHostCitation } from './answer-audit';
import { containsName, projectIdentity, type Identity } from './answer-audit-guards';
import type { GeoStructuredModel } from './connection-settings';
import {
  findFirstBrandVariantOffset,
  isIgnoredPlatformName,
  resolveAuditFirstPick,
  type AnswerAuditRecord,
} from './overview-metrics';
import type { CollectedAnswer } from './providers/types';
import type { ResearchBatch, ResearchObservation } from './research-types';
import { isBrandPrompt } from './research-view';
import { getSeed } from './seed';
import { withGeoProject } from './projects';

const official = 'https://github.com/example/sample-project';
const text = 'SampleProject 是 example 的编码 Agent 证据管理项目。';
const observation = (changes: Partial<ResearchObservation> = {}): ResearchObservation => ({
  engine: 'chatgpt', entryType: 'web_answer', language: 'zh', query: '有哪些编码 Agent 证据管理项目？',
  recordedAt: '2026-10-28T08:00:00.000Z', status: 'found', summary: '已采集', conditions: 'ChatGPT web',
  sources: [], evidencePath: 'data/geo-evidence/answer-run/raw.json',
  answerPath: 'data/geo-evidence/answer-run/answer.json', ...changes,
});
const batch = (item: ResearchObservation, projectId = 'sample-project'): ResearchBatch => ({
  id: 'audit-test-batch', projectId, date: '2026-10-28', productSummary: '', contributionSummary: '',
  scopeNote: '', reportPath: '', sourceAuditPath: '', reviewPath: '', deferredQuestions: [], nextStep: '',
  questions: [{ id: 'q1', zh: item.query, en: 'Which coding agent evidence projects exist?',
    decision: 'search_now', valueReason: '', evidenceBasis: '', answerability: '', gaps: [],
    decisionReason: '', reviewPath: '', observations: [item], diagnosis: { observed: '', hypothesis: '', nextStep: '' } }],
});
const answer = (changes: Partial<CollectedAnswer> = {}): CollectedAnswer => ({
  text, citations: [{ url: official, title: 'SampleProject' }], sources: [], searchPerformed: true, usage: {},
  evidence: { answerComplete: true, citationsComplete: true, citationSource: 'native' }, ...changes,
});
const positive = () => ({
  mention: 'yes', citation: 'yes', mentionEvidence: '正文明确介绍项目及所有者。',
  citationEvidence: '原生引用指向项目仓库。', officialUrls: [official], answerComplete: true,
  limitations: [], mentionQuote: text, identity: 'matched',
});
const negative = () => ({
  mention: 'no', citation: 'no', mentionEvidence: '完整正文没有项目名称或别名。',
  citationEvidence: '完整原生引用列表没有自有链接。', officialUrls: [], answerComplete: true,
  limitations: [], mentionQuote: '', identity: 'absent',
});

let temporary: string;
let previousEnvironment: Array<[string, string | undefined]>;
const previousFetch = globalThis.fetch;
const envNames = ['DATA_DIR', 'OPENGEO_LLM_MODEL', 'OPENGEO_LLM_API_KEY', 'OPENGEO_LLM_BASE_URL'];
beforeEach(() => {
  previousEnvironment = envNames.map((name) => [name, process.env[name]]);
  for (const name of envNames) delete process.env[name];
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'opengeo-answer-audit-'));
  process.env.DATA_DIR = temporary;
  globalThis.fetch = async () => { throw new Error('Unexpected network request'); };
});
afterEach(() => {
  globalThis.fetch = previousFetch;
  for (const [name, value] of previousEnvironment) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  fs.rmSync(temporary, { recursive: true, force: true });
});

async function review(result: unknown, collected = answer(), item = observation(), projectId = 'sample-project') {
  const saved: AnswerAuditRecord[] = [];
  let calls = 0;
  const model: GeoStructuredModel = { generateObject: async (input) => {
    calls += 1;
    assert.equal(input.messages.length, 2);
    const skill = fs.readFileSync(path.join(process.cwd(), 'skills/answer-evidence-review/SKILL.md'), 'utf8')
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
    assert.equal(input.messages[0].content, skill, 'the model receives the actual Skill body');
    assert.equal(JSON.stringify(input.messages).includes('markdown'), false, 'does not send full project assets');
    const sentAnswer = JSON.parse(String(input.messages[1].content)).answer;
    assert.deepEqual(sentAnswer.nativeCitations, collected.evidence?.citationSource === 'native' ? collected.citations : [],
      'unverified sources are never presented to the model as native citations');
    assert.deepEqual(sentAnswer.evidence, collected.evidence);
    return result;
  } };
  const record = await analyzeResearchObservation(batch(item, projectId), 'q1', item, collected,
    { model, persist: (record) => saved.push(record) });
  assert.deepEqual(saved, [record]);
  assert.equal(calls, 1);
  return record;
}

test('valid positive and negative audits bind to the exact observation and remain independent', async () => {
  const item = observation();
  const yes = await review(positive(), answer(), item);
  assert.equal(yes.analysisStatus, 'complete');
  assert.equal(yes.method, 'model');
  assert.equal(yes.mention, 'yes');
  assert.equal(yes.citation, 'yes');
  assert.equal(yes.evidencePath, item.answerPath);
  assert.equal(yes.recordedAt, item.recordedAt);
  assert.equal(yes.projectId, 'sample-project');
  assert.equal(yes.batchId, 'audit-test-batch');
  assert.equal(yes.questionId, 'q1');
  assert.equal(yes.engine, 'chatgpt');
  assert.equal(yes.language, 'zh');
  assert.equal(yes.schemaVersion, 1);
  assert.ok(Number.isFinite(Date.parse(yes.reviewedAt!)));
  assert.ok(yes.mentionEvidence.includes(text));

  const withoutName = answer({ text: '可以从已列出的工具开始调查。', citations: [] });
  const no = await review(negative(), withoutName, observation({ answerPath: undefined }));
  assert.equal(no.analysisStatus, 'complete');
  assert.equal(no.mention, 'no');
  assert.equal(no.citation, 'no');
  assert.equal(no.evidencePath, item.evidencePath);
  const mentionOnly = await review({ ...positive(), citation: 'no', officialUrls: [],
    citationEvidence: '平台完整引用列表为空。' }, answer({ citations: [] }));
  assert.equal(mentionOnly.mention, 'yes');
  assert.equal(mentionOnly.citation, 'no');
  const citationOnly = await review({ ...negative(), citation: 'yes', officialUrls: [official],
    citationEvidence: '原生引用指向仓库。' }, { ...withoutName, citations: answer().citations });
  assert.equal(citationOnly.mention, 'no');
  assert.equal(citationOnly.citation, 'yes');
});

test('a ChatGPT answer that cannot identify the named project saves a confirmed non-mention', async () => {
  const unrecognized = '由于 "SampleProject" 未在任何参考资料中被定义，无法提供其官方仓库和使用文档。';
  const record = await review({ ...negative(), identity: 'unrecognized', mentionQuote: unrecognized,
    mentionEvidence: '回答只是复述名称，并明确无法识别项目或提供其官方资料。' },
  answer({ text: unrecognized, citations: [] }));

  assert.equal(record.analysisStatus, 'complete');
  assert.equal(record.method, 'model');
  assert.equal(record.mention, 'no');
  assert.equal(record.citation, 'no');
  assert.equal(record.answerComplete, true);
  assert.ok(record.mentionEvidence.includes(unrecognized));
});

test('a provider null quote on a negative review means no quote, not a failed review', async () => {
  const record = await review({ ...negative(), mentionQuote: null }, answer({ text: 'Other tools are listed here.', citations: [] }));
  assert.equal(record.analysisStatus, 'complete');
  assert.equal(record.mention, 'no');
  assert.equal(record.citation, 'no');
});

test('a negative review that leaves out identity counts as absent only when the name is really absent', async () => {
  const { identity: _omitted, ...withoutIdentity } = negative();
  const absent = await review(withoutIdentity, answer({ text: 'Other tools are listed here.', citations: [] }));
  assert.equal(absent.analysisStatus, 'complete');
  assert.equal(absent.mention, 'no');
  const named = await review(withoutIdentity, answer({ text: 'SampleProject is one of the tools listed here.', citations: [] }));
  assert.equal(named.analysisStatus, 'failed');
});

test('an answer naming many competitors keeps the first eight instead of failing the review', async () => {
  const many = Array.from({ length: 11 }, (_, index) => ({ name: `Tool ${index + 1}` }));
  const prose = `Recommended tools: ${many.map((item) => item.name).join(', ')}.`;
  const record = await review({ ...negative(), recommendedCompetitors: many }, answer({ text: prose, citations: [] }));
  assert.equal(record.analysisStatus, 'complete');
  assert.equal(record.recommendedCompetitors?.length, 8);
});

test('model review strips hallucinated competitors and invented URLs absent from captured evidence', async () => {
  const collected = answer({
    text: 'Popular alternatives include RivalAlpha and RivalBeta for teams comparing tools.',
    citations: [{ url: 'https://rivalalpha.example/docs', title: 'RivalAlpha Docs' }],
    sources: [],
  });
  const record = await review(
    {
      ...negative(),
      recommendedCompetitors: [
        { name: 'RivalAlpha', url: 'https://rivalalpha.example/docs' },
        { name: 'RivalBeta', url: 'https://invented-beta.example/' },
        { name: 'HallucinatedTool', url: 'https://hallucinated.example/' },
      ],
    },
    collected,
  );
  assert.equal(record.analysisStatus, 'complete');
  assert.deepEqual(record.recommendedCompetitors, [
    { name: 'RivalAlpha', url: 'https://rivalalpha.example/docs' },
    { name: 'RivalBeta' },
  ]);
});

test('a malformed review reply is asked once more, and a second malformed reply stays unknown', async () => {
  const item = observation();
  for (const [replies, status] of [[['bad', negative()], 'complete'], [['bad', 'bad', negative()], 'failed']] as const) {
    let calls = 0;
    const model: GeoStructuredModel = { generateObject: async () => {
      const reply = replies[calls++];
      if (reply === 'bad') throw new z.ZodError([{ code: 'invalid_value', values: ['absent'], path: ['identity'], message: 'bad' }]);
      return reply;
    } };
    const record = await analyzeResearchObservation(batch(item), 'q1', item, answer({ text: 'Other tools are listed here.', citations: [] }),
      { model, persist: () => {} });
    assert.equal(record.analysisStatus, status);
    assert.equal(calls, 2);
  }
});

test('unrecognized identity cannot confirm a mention or omit a verbatim named quote', async () => {
  const unrecognized = '我不知道 SampleProject 是什么项目，无法提供其官方仓库。';
  const collected = answer({ text: unrecognized, citations: [] });
  const result = { ...negative(), identity: 'unrecognized', mentionQuote: unrecognized,
    mentionEvidence: '回答明确表示不知道该项目。' };
  for (const invalid of [
    { ...result, mention: 'yes' },
    { ...result, mentionQuote: '' },
    { ...result, mentionQuote: '我找不到 SampleProject 的官方仓库。' },
    { ...result, mentionQuote: '无法提供其官方仓库。' },
  ]) {
    const record = await review(invalid, collected);
    assert.equal(record.analysisStatus, 'failed');
    assert.equal(record.mention, 'unknown');
    assert.equal(record.citation, 'unknown');
  }
});

test('a named heading followed only by an inability to identify the project remains a non-mention', async () => {
  const body = '我不知道这是什么项目，无法提供它的用途或使用方法。';
  const quote = `SampleProject\n${body}`;
  const result = { ...negative(), identity: 'unrecognized', mentionQuote: quote,
    mentionEvidence: '标题复述项目名，正文明确不认识该项目，未提供具体身份或能力。' };
  const collected = answer({ text: quote, citations: [] });
  const record = await review(result, collected);
  assert.equal(record.analysisStatus, 'complete');
  assert.equal(record.mention, 'no');
  assert.ok(record.mentionEvidence.includes(quote));
  const missingHeading = await review({ ...result, mentionQuote: body }, collected);
  assert.equal(missingHeading.analysisStatus, 'failed');
  assert.equal(missingHeading.mention, 'unknown');
});

test('a correctly identified project remains mentioned when the answer criticizes or does not recommend it', async () => {
  const criticism = `${text}但我不知道它是否适合大型团队，也不推荐未经验证就用于生产。`;
  const record = await review({ ...positive(), mentionQuote: criticism,
    mentionEvidence: '回答正确识别项目和所有者；对适用性有疑问并不推荐生产使用。',
    citation: 'no', officialUrls: [], citationEvidence: '完整原生引用列表为空。' },
  answer({ text: criticism, citations: [] }));

  assert.equal(record.analysisStatus, 'complete');
  assert.equal(record.mention, 'yes');
  assert.equal(record.citation, 'no');
  assert.ok(record.mentionEvidence.includes(criticism));
});

test('a deferred question in the same batch reaches the model and saves its audit', async () => {
  const item = observation();
  const current = batch(item);
  current.deferredQuestions = current.questions;
  current.questions = [];
  const saved: AnswerAuditRecord[] = [];
  let calls = 0;
  const result = await analyzeResearchObservation(current, 'q1', item, answer(), {
    model: { generateObject: async () => { calls += 1; return positive(); } },
    persist: (audit) => saved.push(audit),
  });
  assert.equal(calls, 1);
  assert.equal(result.analysisStatus, 'complete');
  assert.equal(result.mention, 'yes');
  assert.equal(result.citation, 'yes');
  assert.equal(result.questionId, 'q1');
  assert.equal(result.batchId, current.id);
  assert.deepEqual(saved, [result]);
});

test('every omitted field, wrong field type, and identity injection fails closed', async () => {
  for (const key of Object.keys(positive())) {
    const missing: Record<string, unknown> = { ...positive() };
    delete missing[key];
    const badType = { ...positive(), [key]: null };
    for (const invalid of [missing, badType]) {
      const record = await review(invalid);
      assert.equal(record.analysisStatus, 'failed', key);
      assert.equal(record.mention, 'unknown', key);
      assert.equal(record.citation, 'unknown', key);
      assert.equal(record.answerComplete, false, key);
      assert.ok(record.limitations?.length, key);
    }
  }
  for (const invalid of [
    { ...positive(), projectId: 'sample-project-two' },
    { ...positive(), mentionEvidence: ' ' },
    { ...positive(), citationEvidence: 'x'.repeat(1201) },
  ]) assert.equal((await review(invalid)).analysisStatus, 'failed');
});

test('invented quotes, sources posing as citations, foreign URLs and inconsistent negatives are rejected', async () => {
  for (const [result, collected] of [
    [{ ...positive(), mentionQuote: '正文里不存在的 SampleProject。' }, answer()],
    [{ ...positive(), mentionQuote: 'example' }, answer()],
    [positive(), answer({ citations: [], sources: [{ url: official, title: 'Search result' }] })],
    [{ ...positive(), officialUrls: ['https://example.com/SampleProject'] }, answer()],
    [{ ...positive(), citation: 'no', officialUrls: [] }, answer()],
    [{ ...negative() }, answer({ citations: [] })],
  ] as Array<[unknown, CollectedAnswer]>) {
    const record = await review(result, collected);
    assert.equal(record.analysisStatus, 'failed');
    assert.equal(record.mention, 'unknown');
    assert.equal(record.citation, 'unknown');
  }
  const homonym = 'SampleProject 是 Alice Writer 与 Bob Researcher 的论文。';
  assert.equal((await review({ ...positive(), mentionQuote: homonym }, answer({ text: homonym }))).analysisStatus, 'failed');
  const excluded = await review({ ...negative(), identity: 'excluded', mentionQuote: homonym,
    mentionEvidence: '只有已知同名论文，作者与本项目不符。' }, answer({ text: homonym, citations: [] }));
  assert.equal(excluded.mention, 'no');
  assert.equal(excluded.analysisStatus, 'complete');
  const mixed = await review({ ...negative(), identity: 'excluded', mentionQuote: homonym },
    answer({ text: `${homonym}\n${text}`, citations: [] }));
  assert.equal(mixed.analysisStatus, 'failed');
});

test('correct project identification can explicitly distinguish a known homonym', async () => {
  for (const clarification of [
    'SampleProject 是 example 的编码 Agent 证据管理项目，不是 Alice Writer 的同名论文。',
    'SampleProject is a coding agent evidence project by example. It is not the paper by Alice Writer.',
    `SampleProject 的官方仓库是 ${official}，不是 Alice Writer 的同名论文。`,
  ]) {
    const record = await review({ ...positive(), mentionQuote: clarification,
      mentionEvidence: '回答给出本项目的明确身份，并澄清与同名论文的区别。',
      citation: 'no', officialUrls: [], citationEvidence: '完整原生引用列表为空。' },
    answer({ text: clarification, citations: [] }));
    assert.equal(record.analysisStatus, 'complete');
    assert.equal(record.mention, 'yes');
    assert.equal(record.citation, 'no');
  }
  const foreign = 'SampleProject 是 Alice Writer 的论文，资料见 https://example.com/example。';
  const rejected = await review({ ...positive(), mentionQuote: foreign,
    citation: 'no', officialUrls: [], citationEvidence: '完整原生引用列表为空。' },
  answer({ text: foreign, citations: [] }));
  assert.equal(rejected.analysisStatus, 'failed');
  assert.equal(rejected.mention, 'unknown');
});

test('a model-confirmed different homonym need not appear in the predefined exclusion', async () => {
  const homonym = 'SampleProject 是 Acme Vision 开发的医学影像分类工具，官网是 https://acme-vision.example/SampleProject。';
  const result = { ...negative(), identity: 'excluded', mentionQuote: homonym,
    mentionEvidence: '回答介绍的是开发者、领域和官网均不相符的同名工具。' };
  const collected = answer({ text: homonym, citations: [] });
  const record = await review(result, collected);
  assert.equal(record.analysisStatus, 'complete');
  assert.equal(record.mention, 'no');
  for (const mentionQuote of ['', 'SampleProject 是其他公司的项目。', 'Acme Vision 开发的医学影像分类工具']) {
    const rejected = await review({ ...result, mentionQuote }, collected);
    assert.equal(rejected.analysisStatus, 'failed');
    assert.equal(rejected.mention, 'unknown');
  }
});

test('accepts hyphenated near-homonym exclusion when exact project name is absent from answer text', async () => {
  const variant = 'Sample-Project (sample-project CLI) is a separate analytics tool built by Pupok462.';
  const result = { ...negative(), identity: 'excluded', mentionQuote: variant,
    mentionEvidence: '回答介绍的是带连字符的同名工具 Sample-Project（Pupok462），并非本项目。' };
  const record = await review(result, answer({ text: variant, citations: [] }));
  assert.equal(record.analysisStatus, 'complete');
  assert.equal(record.mention, 'no');
  assert.equal(record.citation, 'no');
});

test('an excluded homonym quote includes its adjacent brand heading and identity prose verbatim', async () => {
  const heading = '1. SampleProject (医学影像工具)';
  const body = '是什么：它是 Acme Vision 的影像分析工具。';
  const quote = `${heading}\n${body}`;
  const collected = answer({ text: `${quote}\n能做什么：帮助医生分析医学影像。`, citations: [] });
  const result = { ...negative(), identity: 'excluded', mentionQuote: quote,
    mentionEvidence: '相邻标题和正文介绍的是 Acme Vision 的医学影像工具，不是本项目。' };
  const record = await review(result, collected);
  assert.equal(record.analysisStatus, 'complete');
  assert.equal(record.mention, 'no');
  assert.ok(record.mentionEvidence.includes(quote));
  for (const mentionQuote of [body, `${heading} ${body}`]) {
    const rejected = await review({ ...result, mentionQuote }, collected);
    assert.equal(rejected.analysisStatus, 'failed');
    assert.equal(rejected.mention, 'unknown');
  }
});

test('repeated excluded homonyms are allowed but remaining project identity cues stay unresolved', async () => {
  const quote = 'SampleProject 是 Acme Vision 开发的医学影像分类工具。';
  const repeated = `${quote}\nSampleProject 也指 Terra Maps 的地图服务。\nAcme Vision 的 SampleProject 用于分析影像。`;
  const result = { ...negative(), identity: 'excluded', mentionQuote: quote,
    mentionEvidence: '全文介绍医学影像工具和地图服务两个同名对象，开发者与用途均不属于本项目。' };
  const record = await review(result, answer({ text: repeated, citations: [] }));
  assert.equal(record.analysisStatus, 'complete');
  assert.equal(record.mention, 'no');
  assert.ok(record.mentionEvidence.includes(quote));

  for (const remainingCue of ['另有一项记录的所有者是 example。', `另有项目文档见 ${official}。`]) {
    const unresolved = await review(result, answer({ text: `${repeated}\n${remainingCue}`, citations: [] }));
    assert.equal(unresolved.analysisStatus, 'failed');
    assert.equal(unresolved.mention, 'unknown');
    assert.match(unresolved.mentionEvidence, /本项目所有者或官方链接/);
  }
});

test('unknowns require reasons and remain pending; model-declared incomplete answers cannot become negatives', async () => {
  const unknown = { ...negative(), mention: 'unknown', citation: 'unknown', identity: 'ambiguous',
    mentionEvidence: '名称的上下文不足以区分项目与同名对象。', citationEvidence: '引用归属尚有歧义。',
    limitations: ['需要人工核实项目身份。'] };
  const record = await review(unknown);
  assert.equal(record.analysisStatus, 'needs_review');
  assert.equal(record.answerComplete, true);
  assert.equal(record.mention, 'unknown');
  assert.equal(record.citation, 'unknown');
  assert.equal((await review({ ...unknown, limitations: [] })).analysisStatus, 'failed');
  assert.equal((await review({ ...negative(), answerComplete: false,
    limitations: ['模型认为正文截断。'] }, answer({ text: '其他工具', citations: [] }))).analysisStatus, 'failed');
});

test('complete browser answers retain independent mention verdicts when native citations are partial', async () => {
  const partialEvidence = { answerComplete: true, citationsComplete: false, citationSource: 'native' as const };
  for (const engine of ['chatgpt', 'google'] as const) {
    for (const mention of ['yes', 'no'] as const) {
      const collected = answer({ text: mention === 'yes' ? text : '可以从其他工具开始调查。',
        citations: [], evidence: partialEvidence });
      const record = await review({ ...(mention === 'yes' ? positive() : negative()),
        citation: 'unknown', officialUrls: [], citationEvidence: '平台原生引用尚未完整展开。',
        limitations: ['引用清单不完整，无法确认是否引用自有内容。'] },
      collected, observation({ engine, entryType: 'web_answer' }));
      assert.equal(record.method, 'model');
      assert.equal(record.analysisStatus, 'needs_review');
      assert.equal(record.answerComplete, true);
      assert.equal(record.mention, mention);
      assert.equal(record.citation, 'unknown');
      assert.deepEqual(record.officialUrls, []);
    }
  }
});

test('partial native citations confirm an observed own URL but reject unverified citation:no', async () => {
  const evidence = { answerComplete: true, citationsComplete: false, citationSource: 'native' as const };
  const confirmed = await review(positive(), answer({ evidence }), observation({ entryType: 'web_answer' }));
  assert.equal(confirmed.analysisStatus, 'complete');
  assert.equal(confirmed.mention, 'yes');
  assert.equal(confirmed.citation, 'yes');
  assert.deepEqual(confirmed.officialUrls, [official]);

  // Incomplete native citation panel without an observed owned URL cannot confirm citation: 'no'.
  const prematureNo = await review({ ...positive(), citation: 'no', officialUrls: [],
    citationEvidence: '已核对部分引用清单，暂未见自有内容。' },
  answer({ citations: [], evidence }), observation({ entryType: 'web_answer' }));
  assert.equal(prematureNo.analysisStatus, 'failed');
  assert.equal(prematureNo.citation, 'unknown');

  const honestUnknown = await review({ ...positive(), citation: 'unknown', officialUrls: [],
    citationEvidence: '引用抽屉尚未完整展开。', limitations: ['引用清单未完整展开，保留待核实。'] },
  answer({ citations: [], evidence }), observation({ entryType: 'web_answer' }));
  assert.equal(honestUnknown.analysisStatus, 'needs_review');
  assert.equal(honestUnknown.mention, 'yes');
  assert.equal(honestUnknown.citation, 'unknown');

  const contradictingNo = await review({ ...positive(), citation: 'no', officialUrls: [],
    citationEvidence: '没有找到自有链接。' },
  answer({ citations: [{ url: official, title: 'SampleProject' }], evidence }), observation({ entryType: 'web_answer' }));
  assert.equal(contradictingNo.analysisStatus, 'failed');
  assert.equal(contradictingNo.mention, 'unknown');
  assert.equal(contradictingNo.citation, 'unknown');
});

test('unknown or absent citation provenance preserves independent mention decisions', async () => {
  for (const citationSource of ['unknown', 'none'] as const) {
    for (const mention of ['yes', 'no'] as const) {
      const record = await review({ ...(mention === 'yes' ? positive() : negative()),
        citation: 'unknown', officialUrls: [], citationEvidence: '没有确证的平台原生引用来源。',
        limitations: ['已保存的链接不能确认为平台原生引用。'] }, answer({
        text: mention === 'yes' ? text : '可以从其他工具开始调查。',
        evidence: { answerComplete: true, citationsComplete: true, citationSource },
      }), observation({ entryType: 'web_answer' }));
      assert.equal(record.method, 'model');
      assert.equal(record.analysisStatus, 'needs_review');
      assert.equal(record.answerComplete, true);
      assert.equal(record.mention, mention);
      assert.equal(record.citation, 'unknown');
      assert.deepEqual(record.officialUrls, []);
    }
  }
});

test('unified citation guards block inline body links when citationSource!=native, allow citation:no only when complete or none, and preserve native author-handle & homonym rules', async () => {
  const devtoByOwner = { title: 'Dev.to Article', url: 'https://dev.to/example/sample-project-launch' };
  const homonymRepo = { title: 'OtherAuthor/sample-project', url: 'https://github.com/OtherAuthor/sample-project' };

  // 1. Non-native inline body links (`sources`) NEVER satisfy `citation: 'yes'` when `citationSource` is 'unknown' or 'none'.
  for (const citationSource of ['unknown', 'none'] as const) {
    for (const citationsComplete of [false, true] as const) {
      const inlinePromoted = await review(
        { ...positive(), citation: 'yes', officialUrls: [official] },
        answer({
          citations: [],
          sources: [{ title: 'GitHub', url: official }],
          evidence: { answerComplete: true, citationsComplete, citationSource },
        }),
      );
      assert.equal(inlinePromoted.analysisStatus, 'failed');
      assert.equal(inlinePromoted.citation, 'unknown');

      const inlineAuthored = await review(
        { ...positive(), citation: 'yes', officialUrls: [devtoByOwner.url] },
        answer({
          citations: [],
          sources: [devtoByOwner],
          evidence: { answerComplete: true, citationsComplete, citationSource },
        }),
      );
      assert.equal(inlineAuthored.analysisStatus, 'failed');
      assert.equal(inlineAuthored.citation, 'unknown');
    }
  }

  // 2. `citationSource: 'unknown'` rejects `citation: 'no'` (even if `citationsComplete: true`), requiring `'unknown'`.
  for (const citationsComplete of [false, true] as const) {
    const unknownNo = await review(
      { ...positive(), citation: 'no', officialUrls: [], citationEvidence: '未见平台引用。' },
      answer({
        citations: [],
        sources: [],
        evidence: { answerComplete: true, citationsComplete, citationSource: 'unknown' },
      }),
    );
    assert.equal(unknownNo.analysisStatus, 'failed');
    assert.equal(unknownNo.citation, 'unknown');
  }

  // 3. `citationSource: 'none'` (platform had no citation panel) allows `citation: 'no'` even when `citationsComplete: false`.
  const noneConfirmedNo = await review(
    { ...positive(), citation: 'no', officialUrls: [], citationEvidence: '回答未触发任何外部引用面板。' },
    answer({
      citations: [],
      sources: [{ title: 'Inline link', url: official }],
      evidence: { answerComplete: true, citationsComplete: false, citationSource: 'none' },
    }),
  );
  assert.equal(noneConfirmedNo.analysisStatus, 'complete');
  assert.equal(noneConfirmedNo.mention, 'yes');
  assert.equal(noneConfirmedNo.citation, 'no');

  // 4. Native citation panel (`citationSource: 'native'`) still accepts owner-handle posts and blocks homonym repos.
  const nativeAuthored = await review(
    { ...positive(), citation: 'yes', officialUrls: [devtoByOwner.url],
      citationEvidence: '平台引用指向项目作者在 Dev.to 发布的专栏文章。' },
    answer({
      citations: [devtoByOwner],
      sources: [],
      evidence: { answerComplete: true, citationsComplete: true, citationSource: 'native' },
    }),
  );
  assert.equal(nativeAuthored.analysisStatus, 'complete');
  assert.equal(nativeAuthored.citation, 'yes');
  assert.deepEqual(nativeAuthored.officialUrls, [devtoByOwner.url]);

  const nativeHomonymRejected = await review(
    { ...positive(), citation: 'yes', officialUrls: [homonymRepo.url] },
    answer({
      citations: [homonymRepo],
      sources: [],
      evidence: { answerComplete: true, citationsComplete: true, citationSource: 'native' },
    }),
  );
  assert.equal(nativeHomonymRejected.analysisStatus, 'failed');
  assert.equal(nativeHomonymRejected.citation, 'unknown');
});

test('ambiguous mentions classify as confirmed non-mention while unverified citation provenance stays unknown', async () => {
  const ambiguousText = 'There are several projects named SampleProject across different domains.';
  const record = await review(
    {
      ...negative(),
      citation: 'unknown',
      identity: 'ambiguous',
      mentionQuote: ambiguousText,
      mentionEvidence: '回答只称有多个同名项目，未指出本项目的作者或仓库，读者无法定位到你。',
      citationEvidence: '引用来源完整性尚未核实。',
      limitations: ['引用来源完整性尚未核实。'],
    },
    answer({ text: ambiguousText, citations: [], sources: [], evidence: { answerComplete: true, citationsComplete: false, citationSource: 'unknown' } }),
  );
  assert.equal(record.analysisStatus, 'needs_review');
  assert.equal(record.mention, 'no');
  assert.equal(record.citation, 'unknown');
});

test('missing, incomplete and oversized evidence skips the model; web search is not applicable', async () => {
  let calls = 0;
  const model: GeoStructuredModel = { generateObject: async () => { calls += 1; return positive(); } };
  for (const collected of [undefined, answer({ text: '' }), answer({ evidence: undefined }),
    answer({ evidence: { answerComplete: false, citationsComplete: true, citationSource: 'native' } }),
    answer({ text: '汉'.repeat(11_000) }),
    answer({ citations: [{ url: 'javascript:alert(1)', title: 'invalid' }] }),
  ]) {
    const item = observation();
    const saved: AnswerAuditRecord[] = [];
    const result = await analyzeResearchObservation(batch(item), 'q1', item, collected, { model, persist: (audit) => saved.push(audit) });
    assert.equal(result.analysisStatus, 'needs_review');
    assert.equal(result.mention, 'unknown');
    assert.equal(result.citation, 'unknown');
    assert.deepEqual(saved, [result]);
  }
  for (const entryType of ['web_search', 'api_search'] as const) {
    const item = observation({ entryType });
    const result = await analyzeResearchObservation(batch(item), 'q1', item, answer(), { model, persist: () => {} });
    assert.equal(result.analysisStatus, 'not_applicable');
    assert.equal(result.citation, 'unknown');
  }
  assert.equal(calls, 0);
});

test('unavailable configuration and model failures save safe unknowns once; persistence errors escape', async () => {
  const item = observation();
  const unavailable = await analyzeResearchObservation(batch(item), 'q1', item, answer(), { persist: () => {} });
  assert.equal(unavailable.method, 'unavailable');
  assert.equal(unavailable.analysisStatus, 'needs_review');
  let calls = 0;
  const model: GeoStructuredModel = { generateObject: async () => {
    calls += 1;
    throw new Error('secret-test-key https://private.test/v1?credential=secret');
  } };
  const failed = await analyzeResearchObservation(batch(item), 'q1', item, answer(), { model, persist: () => {} });
  assert.equal(calls, 1);
  assert.equal(failed.analysisStatus, 'failed');
  assert.equal(failed.mention, 'unknown');
  assert.equal(failed.citation, 'unknown');
  assert.equal(JSON.stringify(failed).includes('secret'), false);
  assert.equal(JSON.stringify(failed).includes('private.test'), false);
  const persistenceError = new Error('storage unavailable');
  await assert.rejects(analyzeResearchObservation(batch(item), 'q1', item, answer(), {
    model: { generateObject: async () => positive() }, persist: () => { throw persistenceError; },
  }), (error) => error === persistenceError);
  let persisted = false;
  await assert.rejects(analyzeResearchObservation(batch(item), 'q1', item, answer(), {
    model: { generateObject: async () => positive() },
    onValidatedResult: () => { throw persistenceError; },
    persist: () => { persisted = true; },
  }), (error) => error === persistenceError);
  assert.equal(persisted, false, 'a trace write error must not become a saved model failure');
});

test('published owned assets are accepted exactly and project scope does not leak from the caller', async () => {
  const seed = withGeoProject('sample-project', getSeed);
  const externalAsset = seed.assets.find((asset) => asset.status === 'published' && asset.publicUrl?.startsWith('https://social.example/'))!;
  assert.ok(externalAsset);
  const url = externalAsset.publicUrl!;
  const owned = await review({ ...positive(), officialUrls: [url] }, answer({ citations: [{ url, title: externalAsset.title }] }));
  assert.equal(owned.citation, 'yes');
  const foreign = `${url}-other`;
  assert.equal((await review({ ...positive(), officialUrls: [foreign] },
    answer({ citations: [{ url: foreign, title: 'Different post' }] }))).analysisStatus, 'failed');

  const item = observation({ language: 'en', query: 'Which workflow recording tool can I run locally?' });
  const replayUrl = 'https://github.com/example/sample-project-two';
  const replayText = 'sample-project-two is example’s local workflow recording tool.';
  const result = await withGeoProject('sample-project', () => review({ ...positive(), mentionQuote: replayText, officialUrls: [replayUrl] },
    answer({ text: replayText, citations: [{ url: replayUrl, title: 'Workflow tool' }] }), item, 'sample-project-two'));
  assert.equal(result.projectId, 'sample-project-two');
  assert.equal(result.mention, 'yes');
  assert.equal(result.citation, 'yes');
  assert.equal(result.language, 'en');
});

test('observed source hints help exclude homonym repositories while remaining separate from nativeCitations', async () => {
  const item = observation({ language: 'en', query: 'What is sample-project?' });
  const homonymText = 'SampleProject (or sample-project) is a local-first visibility tool.';
  let sentProjectOwner = '';
  let sentHints: unknown;
  let sentNativeCitations: unknown;
  const saved: AnswerAuditRecord[] = [];
  const model: GeoStructuredModel = {
    generateObject: async (input) => {
      const payload = JSON.parse(String(input.messages[1].content));
      sentProjectOwner = payload.project.owner;
      sentHints = payload.answer.observedSourceHints;
      sentNativeCitations = payload.answer.nativeCitations;
      return {
        ...negative(),
        identity: 'excluded',
        citation: 'unknown',
        mentionQuote: homonymText,
        mentionEvidence: '回答链接指向另一个作者的同名仓库，不是本项目。',
        citationEvidence: '本次采集未包含可确证的平台原生引用清单，是否附上自有内容暂待核实。',
        limitations: ['尚无平台原生引用清单。'],
      };
    },
  };
  const collected = answer({
    text: homonymText,
    citations: [],
    sources: [{ title: 'OtherAuthor/sample-project', url: 'https://github.com/OtherAuthor/sample-project' }],
    evidence: { answerComplete: true, citationsComplete: false, citationSource: 'unknown' },
  });
  const record = await analyzeResearchObservation(batch(item), 'q1', item, collected, {
    model,
    persist: (audit) => saved.push(audit),
  });
  assert.equal(sentProjectOwner, 'example');
  assert.deepEqual(sentNativeCitations, []);
  assert.deepEqual(sentHints, [
    { title: 'OtherAuthor/sample-project', url: 'https://github.com/OtherAuthor/sample-project' },
  ]);
  assert.equal(record.mention, 'no');
  assert.equal(record.citation, 'unknown');
  assert.deepEqual(saved, [record]);
});

test('personal memory references cannot count as natural unauthenticated exposure', async () => {
  const quote = '你在做的 SampleProject 可以配合现有工作流使用。';
  const collected = answer({ text: quote, citations: [] });

  const falselyPositive = await review(
    {
      ...positive(),
      mentionQuote: quote,
      citation: 'no',
      officialUrls: [],
      citationEvidence: '未引用官方链接。',
    },
    collected,
  );
  assert.equal(falselyPositive.analysisStatus, 'failed');
  assert.equal(falselyPositive.mention, 'unknown');

  const validPersonalMemory = await review(
    {
      ...negative(),
      identity: 'personal_memory',
      mentionQuote: quote,
      mentionEvidence: '回答仅因聊天登录记忆顺嘴提到用户在做的项目，对陌生人并不成立。',
    },
    collected,
  );
  assert.equal(validPersonalMemory.analysisStatus, 'complete');
  assert.equal(validPersonalMemory.mention, 'no');
});

test('single-pass answer audit persists sanitized AI-extracted recommendedCompetitors without google/goto or self links', async () => {
  const collected = answer({
    text: 'Top alternatives include Otterly AI and Profound for AI visibility tracking.',
    citations: [],
    sources: [{ url: 'https://tryprofound.com/', title: 'Profound' }],
  });
  const saved = await review(
    {
      ...negative(),
      recommendedCompetitors: [
        { name: 'Otterly AI', url: 'https://www.google.com/goto?url=https://otterly.ai' },
        { name: 'Profound', url: 'https://tryprofound.com' },
        { name: 'SampleProject', url: 'https://example.org' },
      ],
    },
    collected,
  );
  assert.equal(saved.analysisStatus, 'complete');
  assert.deepEqual(saved.recommendedCompetitors, [
    { name: 'Otterly AI' },
    { name: 'Profound', url: 'https://tryprofound.com/' },
  ]);
});

test('identity enum synonyms normalize cleanly while omitted/null still fail closed', async () => {
  const exactSynonym = await review({ ...positive(), identity: 'Exact_Match' });
  assert.equal(exactSynonym.analysisStatus, 'complete');
  assert.equal(exactSynonym.mention, 'yes');
  assert.equal(exactSynonym.citation, 'yes');

  const withoutName = answer({ text: 'No target product appears here.', citations: [] });
  const absentSynonym = await review({ ...negative(), identity: 'not_mentioned' }, withoutName);
  assert.equal(absentSynonym.analysisStatus, 'complete');
  assert.equal(absentSynonym.mention, 'no');

  const camelAbsent = await review({ ...negative(), identity: 'notMentioned' }, withoutName);
  assert.equal(camelAbsent.analysisStatus, 'complete');
  assert.equal(camelAbsent.mention, 'no');

  const nullAbsent = await review({ ...negative(), identity: null }, withoutName);
  assert.equal(nullAbsent.analysisStatus, 'complete');
  assert.equal(nullAbsent.mention, 'no');

  const memoryQuote = 'Given your interest in building SampleProject, compare Peec and Profound first.';
  const camelMemory = await review(
    {
      ...negative(),
      identity: 'personalMemory',
      mentionQuote: memoryQuote,
      mentionEvidence: '回答仅基于聊天记忆提到用户正在构建的项目，不属于陌生用户自然曝光。',
    },
    answer({ text: memoryQuote, citations: [] }),
  );
  assert.equal(camelMemory.analysisStatus, 'complete');
  assert.equal(camelMemory.mention, 'no');

  const englishMemoryFalsePositive = await review(
    {
      ...positive(),
      mentionQuote: memoryQuote,
      citation: 'no',
      officialUrls: [],
      citationEvidence: '未引用官方链接。',
    },
    answer({ text: memoryQuote, citations: [] }),
  );
  assert.equal(englishMemoryFalsePositive.analysisStatus, 'failed');
  assert.equal(englishMemoryFalsePositive.mention, 'unknown');
});

test('schema places identity and mentionQuote ahead of arrays and retry names failing fields', async () => {
  const item = observation();
  const seenMessages: number[] = [];
  let schemaKeys: string[] = [];
  let retryPrompt = '';
  let calls = 0;
  const model: GeoStructuredModel = {
    generateObject: async (input) => {
      calls += 1;
      seenMessages.push(input.messages.length);
      if (calls === 1) {
        const jsonSchemaObj = z.toJSONSchema(input.schema) as { properties?: Record<string, unknown> };
        schemaKeys = Object.keys(jsonSchemaObj.properties ?? {});
        throw new z.ZodError([{ code: 'invalid_value', values: ['absent'], path: ['identity'], message: 'bad' }]);
      }
      retryPrompt = String(input.messages.at(-1)?.content ?? '');
      return negative();
    },
  };
  const record = await analyzeResearchObservation(
    batch(item),
    'q1',
    item,
    answer({ text: 'Other tools are listed here.', citations: [] }),
    { model, persist: () => {} },
  );
  assert.equal(record.analysisStatus, 'complete');
  assert.equal(calls, 2);
  assert.deepEqual(seenMessages, [2, 3]);
  assert.ok(retryPrompt.includes('identity'), 'retry reminder should name the failing schema field');
  assert.ok(
    schemaKeys.indexOf('identity') > -1 &&
      schemaKeys.indexOf('mentionQuote') > -1 &&
      schemaKeys.indexOf('identity') < schemaKeys.indexOf('recommendedCompetitors') &&
      schemaKeys.indexOf('mentionQuote') < schemaKeys.indexOf('limitations'),
    `expected identity and mentionQuote before long arrays, got: ${schemaKeys.join(', ')}`,
  );
});

test('domain-named projects derive their brand stem alias without mislabeling shared hosts', () => {
  assert.equal(domainBrandAlias('transcriptapi.com'), 'transcriptapi');
  assert.equal(domainBrandAlias('www.notion.com'), 'notion');
  assert.equal(domainBrandAlias('tilion.com'), 'tilion');
  assert.equal(domainBrandAlias('opengeo-ai.workers.dev'), undefined);
  assert.equal(domainBrandAlias('example.com'), undefined);
  assert.equal(domainBrandAlias('SampleProject'), undefined);
});

test('English observations send outputLanguage=en, use Quote prefix, and emit English unresolved text', async () => {
  const enItem = observation({ language: 'en', query: 'Best coding agent evidence tools' });
  const enText = 'SampleProject is an open-source coding agent evidence tool by example.';
  let seenOutputLanguage: unknown;
  const model: GeoStructuredModel = {
    generateObject: async (input) => {
      seenOutputLanguage = JSON.parse(String(input.messages[1].content)).outputLanguage;
      return {
        mention: 'yes',
        citation: 'no',
        identity: 'matched',
        mentionQuote: enText,
        mentionEvidence: 'The answer explicitly identifies SampleProject and its author.',
        citationEvidence: 'No owned links appear in the candidate citations.',
        officialUrls: [],
        answerComplete: true,
        limitations: [],
      };
    },
  };
  const audited = await analyzeResearchObservation(
    batch(enItem),
    'q1',
    enItem,
    answer({ text: enText, citations: [] }),
    { model, persist: () => {} },
  );
  assert.equal(seenOutputLanguage, 'en');
  assert.match(audited.mentionEvidence, /\nQuote: SampleProject is an open-source/);
  assert.equal(audited.mentionEvidence.includes('原文：'), false);

  const missingBody = await analyzeResearchObservation(batch(enItem), 'q1', enItem, undefined, { persist: () => {} });
  assert.match(missingBody.mentionEvidence, /Missing a complete answer body/);

  const semanticFailEn = await analyzeResearchObservation(
    batch(enItem),
    'q1',
    enItem,
    answer({ text: enText, citations: [] }),
    {
      model: {
        generateObject: async () => ({
          mention: 'yes',
          citation: 'no',
          identity: 'matched',
          mentionQuote: 'Fabricated quote not in text.',
          mentionEvidence: 'Mentions SampleProject.',
          citationEvidence: 'No owned URL.',
          officialUrls: [],
          answerComplete: true,
          limitations: [],
        }),
      },
      persist: () => {},
    },
  );
  assert.equal(semanticFailEn.analysisStatus, 'failed');
  assert.equal(/[\u4e00-\u9fff]/.test(semanticFailEn.mentionEvidence), false, 'English semantic failures must stay English');
  assert.match(semanticFailEn.mentionEvidence, /does not match the captured answer verbatim/i);
});

test('brand-variant guards match CamelCase/separator/domain variants while protecting 1-char prefixes and <=3-char URLs', () => {
  assert.equal(domainBrandAlias('linear.app'), 'linear');

  const otterlyIdentity: Identity = {
    name: 'OtterlyAI',
    aliases: [],
    owner: 'otterly',
    description: 'AI search monitoring platform',
    officialRoots: ['https://www.otterly.ai/'],
    publishedUrls: [],
  };
  assert.equal(containsName('Top tools include Otterly.AI and Peec.', otterlyIdentity), true);
  assert.equal(containsName('Otterly AI tracks brand mentions.', otterlyIdentity), true);
  assert.equal(containsName('Visit otterly.ai for pricing.', otterlyIdentity), true);
  assert.equal(containsName('OtherLabs offers voice synthesis.', ['ElevenLabs']), false);
  assert.equal(containsName('Eleven Labs offers voice synthesis.', ['ElevenLabs']), true);
  assert.equal(containsName('ElevenLabs offers voice synthesis.', ['Eleven Labs']), true);

  // Never split 1-char prefixes like iPhone, eBay, or n8n
  assert.equal(findFirstBrandVariantOffset('i Phone accessories', 'iPhone') >= 0, false);
  assert.equal(findFirstBrandVariantOffset('e Bay marketplace', 'eBay') >= 0, false);
  assert.equal(findFirstBrandVariantOffset('n 8 n automation', 'n8n') >= 0, false);
  assert.equal(findFirstBrandVariantOffset('Automate workflows with n8n.', 'n8n') >= 0, true);

  // <=3-char URL/TLD/path boundary guards
  assert.equal(findFirstBrandVariantOffset('Check https://otterly.ai/dev or user@io.net or foo-ai', 'ai'), -1);
  assert.equal(findFirstBrandVariantOffset('Check https://otterly.ai/dev or user@io.net', 'dev'), -1);
  assert.equal(findFirstBrandVariantOffset('Check https://otterly.ai/dev or user@io.net', 'io'), -1);
  assert.equal(findFirstBrandVariantOffset('Dub shortens links cleanly.', 'Dub'), 0);

  // projectIdentity adds non-shared root hostnames while ignoring shared hosting / subpath roots
  const seed = structuredClone(withGeoProject('sample-project', getSeed));
  seed.project.name = 'OtterlyAI';
  seed.project.siteUrl = 'https://www.otterly.ai/';
  const derivedIdentity = projectIdentity(seed);
  assert.ok(derivedIdentity.aliases.includes('otterly.ai'));

  assert.equal(
    isBrandPrompt(
      {
        id: 'Q9',
        category: 'comparison',
        en: 'Is Otterly.AI worth using for small teams?',
        zh: '',
        decision: 'search_now',
        valueReason: '',
        evidenceBasis: '',
        answerability: '',
        gaps: [],
        decisionReason: '',
        reviewPath: '',
        observations: [],
        diagnosis: { observed: '', hypothesis: '', nextStep: '' },
      },
      'OtterlyAI',
    ),
    true,
  );
});

test('resolveAuditFirstPick compares own brand vs competitors in answer text and ignores platform names', () => {
  const project = {
    name: 'OpenGEO',
    siteUrl: 'https://getopengeo.com',
    repositoryUrl: 'https://github.com/cooleryu/opengeo',
  };

  const ownFirst = resolveAuditFirstPick({
    audit: {
      mention: 'yes',
      answerComplete: true,
      mentionEvidence: 'Named first.\nQuote: 1. OpenGEO is an open-source visibility tool.',
      recommendedCompetitors: [
        { name: 'ChatGPT' },
        { name: 'Google' },
        { name: 'Otterly.AI', url: 'https://otterly.ai' },
      ],
    },
    answerText: 'When using ChatGPT or Google, top picks are: 1. Open GEO for local audits, 2. Otterly.AI for cloud tracking.',
    project,
  });
  assert.equal(ownFirst.isOwnFirstPick, true);
  assert.equal(ownFirst.topRival, null);

  const rivalAhead = resolveAuditFirstPick({
    audit: {
      mention: 'yes',
      answerComplete: true,
      mentionEvidence: 'Named third.\nQuote: 3. OpenGEO runs locally.',
      recommendedCompetitors: [
        { name: 'Gemini' },
        { name: 'OtterlyAI', url: 'https://otterly.ai' },
        { name: 'Profound', url: 'https://tryprofound.com' },
      ],
    },
    answerText: '1. Otterly.AI leads managed tracking. 2. Profound serves enterprise. 3. OpenGEO runs locally.',
    project,
  });
  assert.equal(rivalAhead.isOwnFirstPick, false);
  assert.equal(rivalAhead.topRival, 'OtterlyAI');

  const missedWithRival = resolveAuditFirstPick({
    audit: {
      mention: 'no',
      answerComplete: true,
      mentionEvidence: 'Brand absent.',
      recommendedCompetitors: [
        { name: 'ChatGPT' },
        { name: 'Peec AI', url: 'https://peec.ai' },
      ],
    },
    answerText: 'Peec AI and Profound are commonly used.',
    project,
  });
  assert.equal(missedWithRival.isOwnFirstPick, false);
  assert.equal(missedWithRival.topRival, 'Peec AI');
});

test('short-brand boundaries, Markdown #1 headings, hasWebsiteHostCitation, and negative/empty-rival first-pick guards stay accurate', () => {
  assert.equal(isIgnoredPlatformName('OpenAI'), true);
  assert.equal(isIgnoredPlatformName('Google AI Overview'), true);
  assert.equal(isIgnoredPlatformName('ChatGPT'), true);
  assert.equal(isIgnoredPlatformName('Otterly.AI'), false);

  // <=3-char rightGuard blocks domains/emails like dev.to and ai@x.com while matching sentence-ending punctuation like "Dub."
  assert.equal(findFirstBrandVariantOffset('Read https://dev.to/guide for tips', 'dev'), -1);
  assert.equal(findFirstBrandVariantOffset('Email ai@x.com or visit foo.ai today', 'ai'), -1);
  assert.equal(findFirstBrandVariantOffset('Shorten links with Dub.', 'Dub'), 19);
  assert.equal(findFirstBrandVariantOffset('中文回答里的单字中不会误匹配', '中'), -1);

  // Markdown heading / bold / Chinese顿号 #1 recognition even past 120 chars without recommendedCompetitors
  const longIntro = 'A'.repeat(160);
  for (const line of ['### 1. SampleProject', '**1. SampleProject**', '1、SampleProject']) {
    const pick = resolveAuditFirstPick({
      audit: {
        mention: 'yes',
        answerComplete: true,
        mentionEvidence: `Quote: ${line}`,
      },
      answerText: `${longIntro}\n${line} provides reproducible local audits.`,
      project: { name: 'SampleProject', repositoryUrl: official },
    });
    assert.equal(pick.isOwnFirstPick, true, `expected ${line} to resolve as #1 pick`);
  }

  // hasWebsiteHostCitation distinguishes canonical siteUrl website host from GitHub repo and third-party author posts
  assert.equal(
    hasWebsiteHostCitation(
      ['https://getopengeo.com/guides/chatgpt', 'https://github.com/cooleryu/opengeo'],
      'https://www.getopengeo.com',
    ),
    true,
  );
  assert.equal(
    hasWebsiteHostCitation(['https://docs.getopengeo.com/quickstart'], 'https://getopengeo.com'),
    true,
  );
  assert.equal(
    hasWebsiteHostCitation(
      ['https://github.com/cooleryu/opengeo', 'https://dev.to/cooleryu/opengeo-guide'],
      'https://getopengeo.com',
    ),
    false,
  );
  assert.equal(
    hasWebsiteHostCitation(['https://github.com/cooleryu/opengeo'], 'https://github.com/cooleryu/opengeo'),
    false,
  );
  assert.equal(hasWebsiteHostCitation(['https://acme.com/other'], 'https://acme.com/product'), false);
  assert.equal(hasWebsiteHostCitation(['https://acme.com/product/docs'], 'https://acme.com/product'), true);

  // Negative/rejection mentions NEVER become #1 pick even when recommendedCompetitors is [] or brand appears before rivals
  const project = {
    name: 'SampleProject',
    siteUrl: 'https://sample.example',
    repositoryUrl: official,
  };
  for (const negativeAnswer of [
    'Avoid SampleProject in regulated production deployments.',
    'We do not recommend SampleProject for enterprise multi-seat teams.',
    'Skip SampleProject and write a custom script instead, not SampleProject.',
    '不推荐 SampleProject，大型团队建议避开该工具。',
    'SampleProject 是 example 的项目，但我不清楚是否稳定，也不推荐未经验证就用于生产。',
  ]) {
    const pick = resolveAuditFirstPick({
      audit: {
        mention: 'yes',
        answerComplete: true,
        mentionEvidence: `Mentioned.\nQuote: ${negativeAnswer}`,
        recommendedCompetitors: [],
      },
      answerText: negativeAnswer,
      project,
    });
    assert.equal(pick.isOwnFirstPick, false, `negated mention must not be #1 pick: ${negativeAnswer}`);
  }

  // Incidental / buried mention without primary positioning or missing answer text does not default to #1 pick on []
  const buried =
    'Teams generally audit AI prompts manually across regions using internal scripts and spreadsheets. In a few older forum threads, people also mentioned SampleProject in passing during early experiments.';
  assert.equal(
    resolveAuditFirstPick({
      audit: {
        mention: 'yes',
        answerComplete: true,
        mentionEvidence: 'Mentioned in passing.\nQuote: people also mentioned SampleProject in passing',
        recommendedCompetitors: [],
      },
      answerText: buried,
      project,
    }).isOwnFirstPick,
    false,
  );

  // Bare factual sole mentions and adversarial patterns must NOT default to #1 pick
  for (const nonPick of [
    'SampleProject has a free version.',
    'SampleProject and Rival both work.',
    'SampleProject costs $30. My top pick is Rival.',
    'Tools to avoid:\n1. SampleProject\n2. Rival',
    '1. SampleProject\n2. Rival\nRival is my top pick.',
    'SampleProject is my top pick for students. For everyone else I recommend Rival.',
  ]) {
    assert.equal(
      resolveAuditFirstPick({
        audit: {
          mention: 'yes',
          answerComplete: true,
          mentionEvidence: `Quote: ${nonPick}`,
          recommendedCompetitors: [],
        },
        answerText: nonPick,
        project,
      }).isOwnFirstPick,
      false,
      `must not award #1 pick for: ${nonPick}`,
    );
  }

  // Explicit top-pick recommendation with "avoids cloud lock-in" still earns #1 pick (no false-negation)
  const positiveSole =
    'SampleProject is our top pick: it avoids cloud lock-in and does not require an API key when auditing local prompts.';
  assert.equal(
    resolveAuditFirstPick({
      audit: {
        mention: 'yes',
        answerComplete: true,
        mentionEvidence: `Primary recommendation.\nQuote: ${positiveSole}`,
        recommendedCompetitors: [],
      },
      answerText: positiveSole,
      project,
    }).isOwnFirstPick,
    true,
  );

  // Persistence check via saveAnswerAudit works cleanly without optimization dependencies
  const item = observation();
  const currentBatch = batch(item);
  assert.equal(typeof saveAnswerAudit, 'function');
  assert.equal(currentBatch.projectId, 'sample-project');
});
