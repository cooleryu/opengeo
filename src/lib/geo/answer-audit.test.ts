import './test-fixtures';
import assert from 'node:assert/strict';
import { z } from 'zod';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { saveAnswerAudit } from './answer-audit-store';
import { analyzeResearchObservation, domainBrandAlias } from './answer-audit';
import { containsName, projectIdentity, type Identity } from './answer-audit-guards';
import { competitorCandidateId, saveStoredCompetitor } from './competitor-store';
import type { GeoStructuredModel } from './connection-settings';
import { translateUi } from './i18n';
import { buildServerErrorPayload } from './i18n-server';
import {
  collectProjectRivalAndOwnDomains,
  computeCompetitorPosition,
  markPageAuditFindingsLive,
  publishPageFindingsToGitHub,
  saveLatestPageAudit,
  sectionSurgicalPatcherAgent,
  type PageAuditRecord,
} from './optimization/page-audit';
import { buildProjectIdentityFacts } from './optimization/action-board-context';
import { ACTION_BOARD_MESSAGES_EN, ACTION_BOARD_MESSAGES_ZH } from './optimization/action-board-messages';
import { docDraftAgent } from './optimization/action-board-workers';
import {
  deriveRivalDomainsFromNames,
  findAddedCompetitorLinks,
  findUnresolvedTodoMarkers,
} from './optimization/shared-audit';
import {
  findFirstBrandVariantOffset,
  isIgnoredPlatformName,
  resolveAuditFirstPick,
  resolveQuestionRetestAttribution,
  type AnswerAuditRecord,
} from './overview-metrics';
import { synthesizeProjectContextMarkdown, writeProjectContext } from './project-context';
import type { CollectedAnswer } from './providers/types';
import { readLatestResearch } from './research-store';
import type { ResearchBatch, ResearchObservation } from './research-types';
import { isBrandPrompt } from './research-view';
import { getSeed } from './seed';
import { projectDataDirectory, withGeoProject } from './projects';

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
  const record = await review({ ...negative(), recommendedCompetitors: many }, answer({ text: 'Other tools are listed here.', citations: [] }));
  assert.equal(record.analysisStatus, 'complete');
  assert.equal(record.recommendedCompetitors?.length, 8);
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

test('partial native citations can confirm an observed own URL and confirm absence when unlinked', async () => {
  const evidence = { answerComplete: true, citationsComplete: false, citationSource: 'native' as const };
  const confirmed = await review(positive(), answer({ evidence }), observation({ entryType: 'web_answer' }));
  assert.equal(confirmed.analysisStatus, 'complete');
  assert.equal(confirmed.mention, 'yes');
  assert.equal(confirmed.citation, 'yes');
  assert.deepEqual(confirmed.officialUrls, [official]);

  const noOwned = await review({ ...positive(), citation: 'no', officialUrls: [],
    citationEvidence: '已核对采集到的引用清单，未包含本项目自有内容。' },
  answer({ citations: [], evidence }), observation({ entryType: 'web_answer' }));
  assert.equal(noOwned.analysisStatus, 'complete');
  assert.equal(noOwned.mention, 'yes');
  assert.equal(noOwned.citation, 'no');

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

test('non-native candidate links support owned, author-handle, and negative citations while blocking homonym repos', async () => {
  const devtoByOwner = { title: 'Dev.to Article', url: 'https://dev.to/example/sample-project-launch' };
  const homonymRepo = { title: 'OtherAuthor/sample-project', url: 'https://github.com/OtherAuthor/sample-project' };
  for (const citationSource of ['unknown', 'none'] as const) {
    const ownedFromSources = await review(
      { ...positive(), citation: 'yes', officialUrls: [official] },
      answer({ citations: [], sources: [{ title: 'GitHub', url: official }],
        evidence: { answerComplete: true, citationsComplete: false, citationSource } }),
    );
    assert.equal(ownedFromSources.analysisStatus, 'complete');
    assert.equal(ownedFromSources.citation, 'yes');
    assert.deepEqual(ownedFromSources.officialUrls, [official]);

    const authoredPost = await review(
      { ...positive(), citation: 'yes', officialUrls: [devtoByOwner.url],
        citationEvidence: '引用了项目作者在 Dev.to 发布的同名专栏文章。' },
      answer({ citations: [], sources: [devtoByOwner],
        evidence: { answerComplete: true, citationsComplete: false, citationSource } }),
    );
    assert.equal(authoredPost.analysisStatus, 'complete');
    assert.equal(authoredPost.citation, 'yes');
    assert.deepEqual(authoredPost.officialUrls, [devtoByOwner.url]);

    const emptySourcesNo = await review(
      { ...positive(), citation: 'no', officialUrls: [],
        citationEvidence: '回答未附带任何指向本项目的引用链接。' },
      answer({ citations: [], sources: [],
        evidence: { answerComplete: true, citationsComplete: false, citationSource } }),
    );
    assert.equal(emptySourcesNo.analysisStatus, 'complete');
    assert.equal(emptySourcesNo.citation, 'no');

    const homonymRejected = await review(
      { ...positive(), citation: 'yes', officialUrls: [homonymRepo.url] },
      answer({ citations: [], sources: [homonymRepo],
        evidence: { answerComplete: true, citationsComplete: false, citationSource } }),
    );
    assert.equal(homonymRejected.analysisStatus, 'failed');
    assert.equal(homonymRejected.citation, 'unknown');
  }
});

test('ambiguous mentions can classify as confirmed non-mention without turning into pending', async () => {
  const ambiguousText = 'There are several projects named SampleProject across different domains.';
  const record = await review(
    {
      ...negative(),
      identity: 'ambiguous',
      mentionQuote: ambiguousText,
      mentionEvidence: '回答只称有多个同名项目，未指出本项目的作者或仓库，读者无法定位到你。',
      citationEvidence: '未包含本项目自有链接。',
    },
    answer({ text: ambiguousText, citations: [], sources: [], evidence: { answerComplete: true, citationsComplete: false, citationSource: 'unknown' } }),
  );
  assert.equal(record.analysisStatus, 'complete');
  assert.equal(record.mention, 'no');
  assert.equal(record.citation, 'no');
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

  // Reused in computeCompetitorPosition (page-audit-sections) and isBrandPrompt (research-view)
  assert.equal(
    computeCompetitorPosition('1. Peec AI\n2. Otterly.AI\n3. Eleven Labs', 'OtterlyAI', ['Peec AI', 'OtterlyAI', 'ElevenLabs']),
    2,
  );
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

test('findAddedCompetitorLinks blocks newly added rival links while allowing existing links, ownDomains, and non-rival multi-tenant URLs', () => {
  const before = 'See [existing](https://legacy-rival.com) and [list](https://github.com/sindresorhus/awesome).';
  const after = [
    before,
    'Compare plain-text Otterly AI vs [Profound](https://www.tryprofound.com/pricing),',
    '<a href="https://docs.otterly.ai/guide">docs</a>,',
    'https://github.com/rival-org/rival-tool/issues,',
    'https://github.com/community/awesome-geo,',
    'https://dev.to/someone/geo-guide,',
    'and [OpenGEO](https://getopengeo.com/docs).',
  ].join(' ');

  const added = findAddedCompetitorLinks(
    before,
    after,
    ['otterly.ai', 'https://tryprofound.com', 'github.com/rival-org/rival-tool', 'legacy-rival.com'],
    ['https://getopengeo.com', 'https://github.com/cooleryu/opengeo'],
  );
  assert.deepEqual(added, ['tryprofound.com', 'docs.otterly.ai', 'github.com/rival-org/rival-tool']);

  // Enforced in sectionSurgicalPatcherAgent.validate()
  const patchValidation = sectionSurgicalPatcherAgent.validate!(
    {
      insertionMode: 'replace',
      beforeExcerpt: 'OpenGEO audits AI search visibility.',
      afterExcerpt: 'OpenGEO audits AI search visibility, unlike [Otterly AI](https://otterly.ai).',
      plainSummary: 'Clarify positioning.',
    },
    {
      targetLabel: 'README.md',
      targetLanguage: 'en',
      uiLanguage: 'en',
      rivalDomains: ['otterly.ai'],
      ownDomains: ['getopengeo.com'],
      section: {
        id: 'S0',
        heading: 'Intro',
        startLine: 1,
        endLine: 3,
        content: 'OpenGEO audits AI search visibility.',
      },
      finding: {
        id: 'f-1',
        category: 'competitor_angle_gap',
        impact: 'high',
        sectionId: 'S0',
        sectionHeading: 'Intro',
        startLine: 1,
        endLine: 3,
        sectionExcerpt: 'OpenGEO audits AI search visibility.',
        anchorQuote: 'OpenGEO audits AI search visibility.',
        title: 'Clarify positioning',
        whyAiMissed: 'Missing contrast.',
        citedEngines: ['chatgpt'],
        codebaseFact: 'Local tool.',
        suggestedDirection: 'Add contrast.',
        status: 'open',
      },
    },
    { projectId: 'sample-project' } as Parameters<NonNullable<typeof sectionSurgicalPatcherAgent.validate>>[2],
  );
  assert.match(String(patchValidation), /must not add clickable links to direct competitor domains/i);
});

test('TODO publish guard blocks unresolved [TODO: ...] markers and shipped records attribute Before -> After retests', () => {
  assert.deepEqual(findUnresolvedTodoMarkers('Starter is [TODO: confirm monthly price] with MIT license.'), [
    '[TODO: confirm monthly price]',
  ]);

  withGeoProject('sample-project', () => {
    const dataDir = projectDataDirectory();
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'action-board.json'),
      JSON.stringify({
        cards: [{ kind: 'page_diff', evidence: { questionIds: ['Q-fallback'] } }],
      }),
      'utf8',
    );

    const record: PageAuditRecord = {
      id: 'pa-test-todo',
      projectId: 'sample-project',
      targetAssetId: 'troubleshooting-en',
      targetLabel: 'README.md',
      targetUrl: 'https://github.com/example/sample-project/blob/main/README.md',
      localFilePath: 'README.md',
      targetKind: 'repo_doc',
      targetLanguage: 'en',
      uiLanguage: 'en',
      shardStats: { totalAnswers: 1, chatgptAnswers: 1, googleAnswers: 0, shardCount: 1 },
      signalSheet: {
        dominantCategory: 'Visibility',
        platformDifferences: { chatgpt: 'a', google: 'b' },
        topCompetitorAngles: [],
        mustAnswerCriteria: [],
        summary: 'Summary',
      },
      findings: [
        {
          id: 'f-todo',
          category: 'answer_coverage_gap',
          impact: 'high',
          sectionId: 'S0',
          sectionHeading: 'Intro',
          startLine: 1,
          endLine: 3,
          sectionExcerpt: 'Intro text',
          anchorQuote: 'Intro text',
          title: 'Add pricing tier',
          whyAiMissed: 'No pricing.',
          citedEngines: ['chatgpt'],
          codebaseFact: 'Pricing unknown.',
          suggestedDirection: 'Add placeholder.',
          status: 'open',
          patchPreview: {
            insertionMode: 'replace',
            beforeExcerpt: 'Intro text',
            afterExcerpt: 'Intro text. Enterprise SLA: [TODO: fill SLA uptime].',
            plainSummary: 'Added SLA placeholder.',
            unifiedDiff: '',
            generatedAt: '2026-12-01T00:00:00Z',
          },
        },
      ],
      progress: [],
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    };
    saveLatestPageAudit('sample-project', record);

    assert.throws(
      () => publishPageFindingsToGitHub('sample-project', ['f-todo']),
      /unresolved \[TODO:/i,
    );

    const marked = markPageAuditFindingsLive('sample-project', ['f-todo'], {
      liveUrl: 'https://example.com/sample-project/README.md',
    });
    assert.deepEqual(marked.shippedRecord.questionIds, ['Q-fallback']);
  });

  // synthesizeProjectContextMarkdown preserves unknowns scope boundaries, and action-board-context reads project-context first
  const ctxMd = synthesizeProjectContextMarkdown('sample-project');
  assert.match(ctxMd, /Project Fact Sheet/);
  writeProjectContext('sample-project', '# SampleProject\n\n- Custom boundary: Self-hosted CLI only, no managed cloud tier.\n');
  const identityFacts = buildProjectIdentityFacts('sample-project');
  assert.match(identityFacts.factsExcerpt, /Custom boundary: Self-hosted CLI only/);

  // Before -> After retest attribution activates only once capturedAt > shippedAt exists
  const preObs = observation({
    engine: 'chatgpt',
    language: 'en',
    query: 'Best AI visibility tools?',
    recordedAt: '2026-12-01T10:00:00Z',
    summary: '1. Otterly.AI and 2. Peec AI.',
    answerPath: 'pre.md',
  });
  const postObs = observation({
    engine: 'chatgpt',
    language: 'en',
    query: 'Best AI visibility tools?',
    recordedAt: '2026-12-05T10:00:00Z',
    summary: '1. SampleProject leads local audits ahead of Otterly.AI.',
    answerPath: 'post.md',
  });
  const q = {
    id: 'Q-retest',
    category: 'comparison' as const,
    en: 'Best AI visibility tools?',
    zh: '',
    decision: 'search_now' as const,
    valueReason: '',
    evidenceBasis: '',
    answerability: '',
    gaps: [],
    decisionReason: '',
    reviewPath: '',
    observations: [preObs, postObs],
    diagnosis: { observed: '', hypothesis: '', nextStep: '' },
  };
  const audits: AnswerAuditRecord[] = [
    {
      projectId: 'sample-project',
      batchId: 'b1',
      questionId: 'Q-retest',
      engine: 'chatgpt',
      language: 'en',
      recordedAt: preObs.recordedAt,
      evidencePath: 'pre.md',
      answerComplete: true,
      mention: 'no',
      citation: 'no',
      mentionEvidence: 'Not mentioned.',
      citationEvidence: 'Not cited.',
      officialUrls: [],
      recommendedCompetitors: [{ name: 'Otterly.AI' }],
    },
    {
      projectId: 'sample-project',
      batchId: 'b1',
      questionId: 'Q-retest',
      engine: 'chatgpt',
      language: 'en',
      recordedAt: postObs.recordedAt,
      evidencePath: 'post.md',
      answerComplete: true,
      mention: 'yes',
      citation: 'yes',
      mentionEvidence: 'Named #1.\nQuote: 1. SampleProject leads local audits',
      citationEvidence: 'Cited repo.',
      officialUrls: [official],
      recommendedCompetitors: [{ name: 'Otterly.AI' }],
    },
  ];
  const attribution = resolveQuestionRetestAttribution({
    question: q,
    batchId: 'b1',
    projectId: 'sample-project',
    engines: ['chatgpt'],
    language: 'en',
    audits,
    shippedTargets: [
      { targetLabel: 'README.md', shippedAt: '2026-12-03T00:00:00Z', questionIds: ['Q-retest'] },
    ],
    project: { name: 'SampleProject', repositoryUrl: official },
    isBrand: false,
  });
  assert.ok(attribution);
  assert.equal(attribution.targetLabel, 'README.md');
  assert.equal(attribution.beforeStage, 'missed');
  assert.equal(attribution.afterStage, 'first_pick');
  assert.equal(attribution.improved, true);
});

test('platform names are skipped as auto-rivals, deriveRivalDomainsFromNames extracts registrable stems, and docDraftAgent checks verdict/bestFor without blocking editorial links', () => {
  assert.equal(isIgnoredPlatformName('OpenAI'), true);
  assert.equal(isIgnoredPlatformName('Google AI Overview'), true);
  assert.equal(isIgnoredPlatformName('ChatGPT'), true);
  assert.equal(isIgnoredPlatformName('Otterly.AI'), false);

  // Registrable stem extraction handles subdomains + 2-level ccTLDs and avoids false positives on docs.* prefixes
  const derived = deriveRivalDomainsFromNames(
    ['Profound', 'RivalTool', 'DocsAI'],
    [
      'https://docs.tryprofound.com/pricing',
      'https://docs.rivaltool.co.uk/guide',
      'https://docs.python.org/3/library/',
    ],
    ['https://getopengeo.com'],
  );
  assert.deepEqual(derived, ['tryprofound.com', 'rivaltool.co.uk']);
  assert.deepEqual(
    findAddedCompetitorLinks(
      '',
      'Compare [Profound app](https://app.tryprofound.com), [UK rival](https://app.rivaltool.co.uk), and [Python](https://docs.python.org/3/).',
      derived,
      ['https://getopengeo.com'],
    ),
    ['app.tryprofound.com', 'app.rivaltool.co.uk'],
  );

  // collectProjectRivalAndOwnDomains skips AI platform names in answerAudits & signalSheet, while honoring user-saved competitors
  const seeded = readLatestResearch('sample-project');
  assert.ok(seeded);
  const seededQ = seeded.questions.find((q) => q.observations.length > 0);
  assert.ok(seededQ);
  const obs = seededQ.observations[0];
  saveAnswerAudit({
    projectId: 'sample-project',
    batchId: seeded.id,
    questionId: seededQ.id,
    engine: obs.engine,
    language: obs.language,
    recordedAt: obs.recordedAt,
    evidencePath: obs.answerPath || obs.evidencePath,
    answerComplete: true,
    mention: 'no',
    citation: 'no',
    mentionEvidence: 'Not mentioned.',
    citationEvidence: 'Not cited.',
    officialUrls: [],
    recommendedCompetitors: [
      { name: 'OpenAI', url: 'https://openai.com' },
      { name: 'ChatGPT', url: 'https://chatgpt.com' },
      { name: 'Google' },
      { name: 'Peec AI' },
    ],
  });
  saveLatestPageAudit('sample-project', {
    id: 'pa-platforms',
    projectId: 'sample-project',
    targetAssetId: 'troubleshooting-en',
    targetLabel: 'README.md',
    targetUrl: official,
    targetKind: 'repo_doc',
    targetLanguage: 'en',
    uiLanguage: 'en',
    shardStats: { totalAnswers: 1, chatgptAnswers: 1, googleAnswers: 0, shardCount: 1 },
    signalSheet: {
      dominantCategory: 'Visibility',
      platformDifferences: { chatgpt: 'a', google: 'b' },
      topCompetitorAngles: [{ dimension: 'Docs', competitors: ['OpenAI', 'Profound'], engines: ['chatgpt'] }],
      verifiedQuotes: [
        {
          competitor: 'Google Gemini',
          praisedFor: 'Summary',
          engine: 'google',
          questionId: seededQ.id,
          query: 'Best tools?',
          quote: 'Gemini overview.',
          position: 1,
        },
      ],
      mustAnswerCriteria: [],
      summary: 'Summary',
    },
    findings: [],
    progress: [],
    createdAt: '2026-12-10T10:00:00Z',
    updatedAt: '2026-12-10T10:00:00Z',
  });

  const collected = collectProjectRivalAndOwnDomains('sample-project', {
    candidateTexts: [
      'https://platform.openai.com/docs https://chatgpt.com https://app.peec.ai/login https://docs.tryprofound.com',
    ],
  });
  assert.ok(collected.rivalDomains.includes('peec.ai'));
  assert.ok(collected.rivalDomains.includes('tryprofound.com'));
  assert.equal(collected.rivalDomains.some((d) => d.includes('openai.com') || d.includes('chatgpt.com')), false);

  // User-curated stored competitors remain unfiltered
  withGeoProject('sample-project', () => {
    saveStoredCompetitor({
      id: competitorCandidateId('sample-project', 'https://openai.com'),
      name: 'OpenAI',
      aliases: [],
      officialUrls: ['https://openai.com'],
      description: 'Explicitly tracked by user.',
      reason: 'Manual benchmark.',
      saved: true,
      questions: [],
    });
  });
  const withCurated = collectProjectRivalAndOwnDomains('sample-project');
  assert.ok(withCurated.rivalDomains.includes('https://openai.com'));

  // docDraftAgent.validate allows editorial links (e.g. searchengineland.com alongside "Search Atlas") and claims[].sourceUrl,
  // while blocking rival links placed in verdict or bestFor
  const baseDocInput: Parameters<NonNullable<typeof docDraftAgent.validate>>[1] = {
    card: {
      id: 'card-doc',
      kind: 'doc_draft',
      lane: 'on_site',
      priority: 1,
      status: 'ready',
      title: { en: 'Compare tools', zh: '对比工具' },
      target: { label: 'docs/compare.md', repoPath: 'docs/compare.md' },
      evidence: { questionIds: ['q1'], citationCount: 2, competitors: ['Search Atlas', 'Profound'], topUrls: [] },
      seeds: {
        competitors: ['Search Atlas', 'Profound'],
        pages: [
          { title: 'Search Engine Land Guide', url: 'https://searchengineland.com/ai-visibility-guide', channel: 'editorial' },
          { title: 'Profound Docs', url: 'https://docs.tryprofound.com/pricing', channel: 'vendor' },
        ],
      },
    } as unknown as Parameters<NonNullable<typeof docDraftAgent.validate>>[1]['card'],
    ctx: {
      project: {
        name: 'OpenGEO',
        owner: 'cooleryu',
        repositoryUrl: 'https://github.com/cooleryu/opengeo',
        siteUrl: 'https://getopengeo.com',
        description: 'Open-source AI visibility tool.',
        englishSummary: 'Open-source AI visibility tool.',
        screenshotUrl: '',
        factsExcerpt: '',
        ownsWorkspaceRepo: true,
      },
      prompts: [{ id: 'q1', query: 'Best AI visibility tools?', recommendedBrands: ['Search Atlas', 'Profound'] }],
      pages: [
        { title: 'Search Engine Land Guide', url: 'https://searchengineland.com/ai-visibility-guide', channel: 'editorial' },
        { title: 'Profound Docs', url: 'https://docs.tryprofound.com/pricing', channel: 'vendor' },
      ],
      competitors: ['Search Atlas', 'Profound'],
      existingRepoDocs: [],
      homonymClues: [],
    },
    targetLanguage: 'en',
    competitorPages: [],
    verifiedQuotes: [],
  };

  const cleanDocOutput: Parameters<NonNullable<typeof docDraftAgent.validate>>[0] = {
    whyDoThis: { en: 'Answer comparison buyers.', zh: '回答对比买家。' },
    title: 'OpenGEO vs Search Atlas vs Profound',
    tldr: 'OpenGEO runs locally with your own keys, while Search Atlas and Profound offer hosted dashboards.',
    verdict: {
      ownHeadline: 'Pick OpenGEO when you want full audit files',
      ownPoints: ['Self-hosted repository workflow', 'Transparent raw HTML and JSON captures'],
      saasHeadline: 'Pick a hosted SaaS when you want managed seats',
      saasPoints: ['Hosted multi-seat reporting without running Node locally', 'Managed executive dashboards'],
    },
    bestFor: [
      {
        product: 'OpenGEO',
        badge: 'Open-source',
        idealFor: 'Engineering and content teams auditing prompts locally.',
        tradeOff: 'Requires running locally.',
      },
      {
        product: 'Profound',
        badge: 'Managed SaaS',
        idealFor: 'Enterprise marketing teams wanting hosted dashboards.',
        tradeOff: 'Closed hosted subscription.',
      },
    ],
    table: {
      products: ['OpenGEO', 'Search Atlas', 'Profound'],
      rows: [
        { dimension: 'Hosting', cells: ['Self-hosted', 'Cloud SaaS', 'Cloud SaaS'] },
        { dimension: 'Source access', cells: ['MIT open-source', 'Proprietary', 'Proprietary'] },
        { dimension: 'Evidence', cells: ['Full local files', 'Hosted summary', 'Hosted summary'] },
      ],
    },
    sections: [
      {
        heading: 'How independent guides frame AI search visibility',
        questionId: 'q1',
        body: 'Independent industry coverage such as [Search Engine Land](https://searchengineland.com/ai-visibility-guide) separates local audit workflows from hosted suites.',
      },
      {
        heading: 'Deployment trade-offs',
        body: 'OpenGEO stores SQLite and raw captures on disk at [getopengeo.com](https://getopengeo.com), whereas Search Atlas and Profound manage storage in the cloud.',
      },
      {
        heading: 'Pricing transparency',
        body: 'OpenGEO is MIT licensed; hosted suites charge recurring SaaS tiers.',
      },
    ],
    claims: [
      {
        text: 'Profound offers hosted enterprise plans.',
        about: 'Profound',
        sourceUrl: 'https://docs.tryprofound.com/pricing',
      },
    ],
  };

  const runCtx = { projectId: 'sample-project' } as Parameters<NonNullable<typeof docDraftAgent.validate>>[2];
  assert.equal(docDraftAgent.validate!(cleanDocOutput, baseDocInput, runCtx), null);

  const verdictLeak = {
    ...cleanDocOutput,
    verdict: {
      ...cleanDocOutput.verdict!,
      saasPoints: [
        'See [Profound pricing](https://app.tryprofound.com/pricing) for hosted seats',
        'Managed executive dashboards',
      ],
    },
  };
  assert.match(
    String(docDraftAgent.validate!(verdictLeak, baseDocInput, runCtx)),
    /must not link out to direct competitor domains/i,
  );

  const bestForLeak = {
    ...cleanDocOutput,
    bestFor: [
      cleanDocOutput.bestFor![0],
      {
        ...cleanDocOutput.bestFor![1],
        tradeOff: 'Requires paid plan at https://docs.tryprofound.com.',
      },
    ],
  };
  assert.match(
    String(docDraftAgent.validate!(bestForLeak, baseDocInput, runCtx)),
    /must not link out to direct competitor domains/i,
  );
});

test('unresolved_todo_markers maps to localized 400 server error and action-board UI messages', () => {
  assert.match(translateUi('en', 'error.unresolved_todo_markers'), /\[TODO:/);
  assert.match(translateUi('zh', 'error.unresolved_todo_markers'), /\[TODO:/);
  assert.match(ACTION_BOARD_MESSAGES_EN['doc.unresolvedTodo'], /\[TODO:/);
  assert.match(ACTION_BOARD_MESSAGES_ZH['doc.unresolvedTodo'], /\[TODO:/);

  const enPayload = buildServerErrorPayload({ code: 'unresolved_todo_markers', status: 400 }, 'en');
  assert.equal(enPayload.status, 400);
  assert.equal(enPayload.body.code, 'unresolved_todo_markers');
  assert.match(enPayload.body.error, /\[TODO:/);
});

test('short-brand boundaries, Markdown #1 headings/bold/dunhao, and strictly paired per-engine Before -> After retests stay accurate', () => {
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

  // Paired per-engine Before -> After attribution prevents false regression on single-engine post-ship retest
  const preChatgpt = observation({
    engine: 'chatgpt',
    language: 'en',
    query: 'Best AI visibility tools?',
    recordedAt: '2026-12-01T10:00:00Z',
    answerPath: 'pre-chatgpt.md',
  });
  const preGoogleVerified = observation({
    engine: 'google',
    language: 'en',
    query: 'Best AI visibility tools?',
    recordedAt: '2026-12-01T11:00:00Z',
    answerPath: 'pre-google-v1.md',
  });
  const preGoogleUnverified = observation({
    engine: 'google',
    language: 'en',
    query: 'Best AI visibility tools?',
    recordedAt: '2026-12-02T11:00:00Z',
    answerPath: 'pre-google-unverified.md',
  });
  const postGoogleOnly = observation({
    engine: 'google',
    language: 'en',
    query: 'Best AI visibility tools?',
    recordedAt: '2026-12-05T10:00:00Z',
    answerPath: 'post-google.md',
  });

  const pairedQuestion = {
    id: 'Q-paired',
    category: 'comparison' as const,
    en: 'Best AI visibility tools?',
    zh: '',
    decision: 'search_now' as const,
    valueReason: '',
    evidenceBasis: '',
    answerability: '',
    gaps: [],
    decisionReason: '',
    reviewPath: '',
    observations: [preChatgpt, preGoogleVerified, preGoogleUnverified, postGoogleOnly],
    diagnosis: { observed: '', hypothesis: '', nextStep: '' },
  };

  const pairedAudits: AnswerAuditRecord[] = [
    {
      projectId: 'sample-project',
      batchId: 'b-paired',
      questionId: 'Q-paired',
      engine: 'chatgpt',
      language: 'en',
      recordedAt: preChatgpt.recordedAt,
      evidencePath: 'pre-chatgpt.md',
      answerComplete: true,
      mention: 'yes',
      citation: 'yes',
      mentionEvidence: 'Quote: 1. SampleProject',
      citationEvidence: 'Cited.',
      officialUrls: [official],
      recommendedCompetitors: [],
    },
    {
      projectId: 'sample-project',
      batchId: 'b-paired',
      questionId: 'Q-paired',
      engine: 'google',
      language: 'en',
      recordedAt: preGoogleVerified.recordedAt,
      evidencePath: 'pre-google-v1.md',
      answerComplete: true,
      mention: 'no',
      citation: 'no',
      mentionEvidence: 'Not mentioned.',
      citationEvidence: 'Not cited.',
      officialUrls: [],
      recommendedCompetitors: [{ name: 'Otterly.AI' }],
    },
    {
      projectId: 'sample-project',
      batchId: 'b-paired',
      questionId: 'Q-paired',
      engine: 'google',
      language: 'en',
      recordedAt: postGoogleOnly.recordedAt,
      evidencePath: 'post-google.md',
      answerComplete: true,
      mention: 'no',
      citation: 'no',
      mentionEvidence: 'Still not mentioned.',
      citationEvidence: 'Still not cited.',
      officialUrls: [],
      recommendedCompetitors: [{ name: 'Otterly.AI' }],
    },
  ];

  const singleEngineRetest = resolveQuestionRetestAttribution({
    question: pairedQuestion,
    batchId: 'b-paired',
    projectId: 'sample-project',
    engines: ['chatgpt', 'google'],
    language: 'en',
    audits: pairedAudits,
    shippedTargets: [{ targetLabel: 'README.md', shippedAt: '2026-12-03T00:00:00Z', questionIds: ['Q-paired'] }],
    project: { name: 'SampleProject', repositoryUrl: official },
    isBrand: false,
  });
  assert.ok(singleEngineRetest);
  assert.equal(singleEngineRetest.beforeTotal, 1);
  assert.equal(singleEngineRetest.afterTotal, 1);
  assert.equal(singleEngineRetest.beforeHits, 0);
  assert.equal(singleEngineRetest.afterHits, 0);
  assert.equal(singleEngineRetest.beforeStage, 'missed');
  assert.equal(singleEngineRetest.afterStage, 'missed');
  assert.equal(singleEngineRetest.improved, false);

  // Disjoint engines (pre-ship ChatGPT only, post-ship Google only) return null instead of unpaired comparison
  const disjointQuestion = {
    ...pairedQuestion,
    observations: [preChatgpt, postGoogleOnly],
  };
  const disjointRetest = resolveQuestionRetestAttribution({
    question: disjointQuestion,
    batchId: 'b-paired',
    projectId: 'sample-project',
    engines: ['chatgpt', 'google'],
    language: 'en',
    audits: pairedAudits,
    shippedTargets: [{ targetLabel: 'README.md', shippedAt: '2026-12-03T00:00:00Z', questionIds: ['Q-paired'] }],
    project: { name: 'SampleProject', repositoryUrl: official },
    isBrand: false,
  });
  assert.equal(disjointRetest, null);
});
