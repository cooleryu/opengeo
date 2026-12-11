/**
 * Local OpenGEO app bridge commands for opengeo-audit.mjs (zero dependencies, Node.js 22+).
 * Talks strictly to loopback http://127.0.0.1 via OpenGEO's HTTP API (never writes SQLite or
 * projects.json directly, never spawns Next.js silently, zero CJK literal characters).
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const APP_TIMEOUT_MS = 30_000;

const CANONICAL_VIEW = {
  overview: 'overview',
  questions: 'question-plan',
  'question-plan': 'question-plan',
  missed: 'question-plan',
  competitors: 'competitor',
  competitor: 'competitor',
};

export function canonicalOpenUrl(base, projectId, view = 'overview') {
  const mapped = CANONICAL_VIEW[view] ?? 'overview';
  return `${base}/?project=${encodeURIComponent(projectId)}&view=${mapped}`;
}

export function projectLinks(base, projectId) {
  return {
    overview: canonicalOpenUrl(base, projectId, 'overview'),
    questions: canonicalOpenUrl(base, projectId, 'questions'),
    competitors: canonicalOpenUrl(base, projectId, 'competitors'),
  };
}

function absolutizeOpenUrl(base, openUrl, projectId, fallbackView = 'overview') {
  if (typeof openUrl === 'string' && openUrl.startsWith('/')) return `${base}${openUrl}`;
  if (typeof openUrl === 'string' && openUrl.startsWith(base)) return openUrl;
  return projectId ? canonicalOpenUrl(base, projectId, fallbackView) : `${base}/`;
}

async function readJsonFile(file) {
  const text = await fs.readFile(path.resolve(file), 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function fetchApp(base, pathname, { method = 'GET', query, body, timeoutMs = APP_TIMEOUT_MS } = {}) {
  const url = new URL(pathname, base);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const headers = { Accept: 'application/json' };
  if (method !== 'GET' && method !== 'HEAD') {
    headers.Origin = base;
    headers['Content-Type'] = 'application/json';
  }
  let res;
  try {
    res = await fetch(url, {
      method,
      redirect: 'manual',
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      networkError: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { networkError: false, ok: res.ok, status: res.status, json, text };
}

function offlineResult(base, error) {
  return {
    ok: false,
    state: 'offline',
    base,
    error: `Local OpenGEO server is not reachable at ${base}${error ? ` (${error})` : ''}.`,
    startCommand: 'npm run dev',
    hint: 'Start OpenGEO in a foreground terminal (npm run dev or npm start) and run this command again.',
  };
}

function normalizeFailure(base, res, fallbackMessage) {
  if (res.networkError) return offlineResult(base, res.error);
  if (res.json && typeof res.json === 'object') {
    return {
      ok: false,
      status: res.status,
      ...res.json,
      error: res.json.detail || res.json.error || fallbackMessage,
    };
  }
  return {
    ok: false,
    status: res.status,
    error: (res.text || '').slice(0, 500) || `${fallbackMessage} (HTTP ${res.status})`,
  };
}

export async function runStatusCommand({ base, projectId, printJson }) {
  const probe = await fetchApp(base, '/api/geo/projects');
  if (probe.networkError) {
    printJson(offlineResult(base, probe.error));
    return 1;
  }
  const validCatalog = Boolean(
    probe.ok && probe.json && Array.isArray(probe.json.projects) && typeof probe.json.hasProjects === 'boolean',
  );
  if (!validCatalog) {
    printJson({
      ok: false,
      state: 'incompatible_app',
      status: probe.status,
      base,
      error: `Service at ${base} did not return a valid OpenGEO project catalog.`,
    });
    return 1;
  }
  const projects = probe.json.projects.map((p) => ({
    id: p.id,
    name: p.name,
    siteUrl: p.siteUrl ?? '',
    repositoryUrl: p.repositoryUrl ?? '',
    targetLanguage: p.targetLanguage ?? null,
    openUrl: canonicalOpenUrl(base, p.id, 'overview'),
  }));
  if (!probe.json.hasProjects || projects.length === 0) {
    printJson({
      ok: true,
      state: 'empty_catalog',
      base,
      hasProjects: false,
      projects: [],
      nextStep: 'Run opengeo-audit.mjs init --file profile.json to create a project.',
    });
    return 0;
  }
  if (!projectId) {
    printJson({
      ok: true,
      state: 'ready',
      base,
      hasProjects: true,
      projects,
      openUrl: `${base}/`,
    });
    return 0;
  }
  const matched = projects.find((p) => p.id === projectId);
  if (!matched) {
    printJson({
      ok: false,
      state: 'project_not_found',
      base,
      projectId,
      projects,
      error: `Project "${projectId}" was not found in OpenGEO at ${base}.`,
    });
    return 1;
  }
  const [overviewRes, jobRes] = await Promise.all([
    fetchApp(base, '/api/geo/read', { query: { project: projectId, view: 'overview' } }),
    fetchApp(base, '/api/geo/browser-collect', { query: { project: projectId } }),
  ]);
  printJson({
    ok: true,
    state: 'ready',
    base,
    project: matched,
    overview: overviewRes.ok ? overviewRes.json : null,
    collectJob: jobRes.ok && jobRes.json ? jobRes.json.job ?? null : null,
    openUrl: canonicalOpenUrl(base, projectId, 'overview'),
    links: projectLinks(base, projectId),
  });
  return 0;
}

export async function runUiCommand({ base, projectId, view = 'overview', printJson, UsageError }) {
  if (!CANONICAL_VIEW[view]) {
    throw new UsageError('--view must be overview, questions, or competitors.');
  }
  const openUrl = canonicalOpenUrl(base, projectId, view);
  printJson({
    ok: true,
    projectId,
    view: CANONICAL_VIEW[view],
    openUrl,
    links: projectLinks(base, projectId),
  });
  return 0;
}

export async function runInitCommand({ base, file, printJson }) {
  const profile = await readJsonFile(file);
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    printJson({ ok: false, error: `${file} must be a JSON object.` });
    return 1;
  }
  const res = await fetchApp(base, '/api/geo/projects', {
    method: 'POST',
    body: { ...profile, action: 'upsert_agent_project' },
  });
  if (!res.ok || !res.json || res.json.ok !== true || !res.json.project?.id) {
    printJson(normalizeFailure(base, res, 'Project upsert failed.'));
    return 1;
  }
  const id = res.json.project.id;
  printJson({
    ...res.json,
    openUrl: absolutizeOpenUrl(base, res.json.openUrl, id, 'overview'),
    links: projectLinks(base, id),
  });
  return 0;
}

export async function runQuestionsCommand({ base, projectId, file, expectedRevision, printJson, UsageError }) {
  const raw = await readJsonFile(file);
  let questions;
  let revision = expectedRevision ? Number.parseInt(expectedRevision, 10) : undefined;
  let reason;
  if (Array.isArray(raw)) {
    questions = raw;
  } else if (raw && typeof raw === 'object' && Array.isArray(raw.questions)) {
    questions = raw.questions;
    if (revision === undefined && typeof raw.expectedRevision === 'number') revision = raw.expectedRevision;
    if (typeof raw.reason === 'string') reason = raw.reason;
  } else {
    printJson({ ok: false, error: `${file} must be a JSON array of questions or { "questions": [...] }.` });
    return 1;
  }
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision <= 0)) {
    throw new UsageError('--expected-revision must be a positive integer.');
  }
  const res = await fetchApp(base, '/api/geo', {
    method: 'POST',
    body: {
      action: 'apply_agent_questions',
      projectId,
      questions,
      ...(revision !== undefined ? { expectedRevision: revision } : {}),
      ...(reason ? { reason } : {}),
    },
  });
  if (!res.ok || !res.json || res.json.ok !== true) {
    printJson(normalizeFailure(base, res, 'Applying questions failed.'));
    return 1;
  }
  printJson({
    ...res.json,
    openUrl: absolutizeOpenUrl(base, res.json.openUrl, projectId, 'questions'),
    links: projectLinks(base, projectId),
  });
  return 0;
}

export async function runCollectCommand({ base, subcommand, options, printJson, requireOption, UsageError }) {
  const action = subcommand || 'start';
  const projectId = requireOption(options.project, '--project');

  if (action === 'status') {
    const res = await fetchApp(base, '/api/geo/browser-collect', { query: { project: projectId } });
    if (!res.ok || !res.json || !res.json.job) {
      printJson(normalizeFailure(base, res, 'Failed to read collection status.'));
      return 1;
    }
    printJson({
      ok: true,
      projectId,
      job: res.json.job,
      openUrl: canonicalOpenUrl(base, projectId, 'overview'),
      links: projectLinks(base, projectId),
    });
    return 0;
  }

  if (action === 'start') {
    const engine = options.engine ?? 'all';
    if (!['all', 'chatgpt', 'google'].includes(engine)) {
      throw new UsageError('--engine must be all, chatgpt, or google.');
    }
    const questionIds = options.questions
      ? options.questions.split(',').map((item) => item.trim()).filter(Boolean)
      : undefined;
    const res = await fetchApp(base, '/api/geo/browser-collect', {
      method: 'POST',
      body: {
        action: 'start',
        projectId,
        mode: 'agent',
        engine,
        ...(options.retest || options.force ? { force: true, retest: true } : {}),
        ...(questionIds?.length ? { questionIds } : {}),
        ...(options.round ? { roundId: options.round } : {}),
      },
    });
    if (!res.ok || !res.json || !res.json.job) {
      printJson(normalizeFailure(base, res, 'Failed to start browser collection.'));
      return 1;
    }
    const job = res.json.job;
    printJson({
      ok: true,
      projectId,
      jobId: job.jobId ?? null,
      roundId: job.roundId ?? null,
      status: job.status,
      job,
      openUrl: canonicalOpenUrl(base, projectId, 'overview'),
      links: projectLinks(base, projectId),
    });
    return 0;
  }

  if (action === 'resume') {
    const spaceId = options.space !== undefined ? Number.parseInt(options.space, 10) : undefined;
    if (spaceId !== undefined && (!Number.isSafeInteger(spaceId) || spaceId <= 0)) {
      throw new UsageError('--space must be a positive integer.');
    }
    const res = await fetchApp(base, '/api/geo/browser-collect', {
      method: 'POST',
      body: {
        action: 'resume',
        projectId,
        ...(options.round ? { roundId: options.round } : {}),
        ...(options.job ? { jobId: options.job } : {}),
        ...(spaceId !== undefined ? { spaceId } : {}),
      },
    });
    if (!res.ok || !res.json || !res.json.job) {
      printJson(normalizeFailure(base, res, 'Failed to resume browser collection.'));
      return 1;
    }
    const job = res.json.job;
    printJson({
      ok: true,
      projectId,
      jobId: job.jobId ?? null,
      roundId: job.roundId ?? null,
      status: job.status,
      job,
      openUrl: canonicalOpenUrl(base, projectId, 'overview'),
    });
    return 0;
  }

  if (action === 'stop') {
    const res = await fetchApp(base, '/api/geo/browser-collect', {
      method: 'POST',
      body: {
        action: 'stop',
        projectId,
        ...(options.round ? { roundId: options.round } : {}),
        ...(options.job ? { jobId: options.job } : {}),
      },
    });
    if (!res.ok || !res.json || !res.json.job) {
      printJson(normalizeFailure(base, res, 'Failed to stop browser collection.'));
      return 1;
    }
    printJson({
      ok: true,
      projectId,
      job: res.json.job,
      openUrl: canonicalOpenUrl(base, projectId, 'overview'),
    });
    return 0;
  }

  if (action === 'review') {
    const captureId = requireOption(options.capture, '--capture');
    const verdict = await readJsonFile(requireOption(options.file, '--file'));
    if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict)) {
      printJson({ ok: false, error: `${options.file} must be a JSON object.` });
      return 1;
    }
    const res = await fetchApp(base, '/api/geo/browser-observations', {
      method: 'POST',
      body: {
        ...verdict,
        action: 'submit_agent_review',
        projectId,
        captureId,
      },
    });
    if (!res.ok || !res.json || res.json.ok !== true) {
      printJson(normalizeFailure(base, res, 'Submitting agent review failed.'));
      return 1;
    }
    printJson({
      ...res.json,
      openUrl: absolutizeOpenUrl(base, res.json.openUrl, projectId, 'overview'),
      links: projectLinks(base, projectId),
    });
    return 0;
  }

  throw new UsageError(`Unknown collect subcommand "${action}". Expected start, status, resume, stop, or review.`);
}

export async function runReadCommand({ base, subcommand, options, printJson, writeJson, requireOption, UsageError }) {
  const target = subcommand || 'overview';
  const projectId = requireOption(options.project, '--project');

  if (target === 'overview' || target === 'missed' || target === 'competitors') {
    const res = await fetchApp(base, '/api/geo/read', {
      query: {
        project: projectId,
        view: target,
        ...(options.language ? { language: options.language } : {}),
        ...(options.limit ? { limit: options.limit } : {}),
      },
    });
    if (!res.ok || !res.json || res.json.ok !== true) {
      printJson(normalizeFailure(base, res, `Failed to read ${target}.`));
      return 1;
    }
    const payload = {
      ...res.json,
      openUrl: absolutizeOpenUrl(base, res.json.openUrl, projectId, target),
      links: projectLinks(base, projectId),
    };
    if (options.out) await writeJson(options.out, payload);
    printJson(payload);
    return 0;
  }

  if (target === 'answer' || target === 'citations') {
    const captureId = requireOption(options.capture, '--capture');
    const obsRes = await fetchApp(base, '/api/geo/browser-observations', {
      query: { projectId, captureId },
    });
    if (!obsRes.ok || !obsRes.json || !obsRes.json.observation) {
      printJson(normalizeFailure(base, obsRes, `Capture "${captureId}" could not be read.`));
      return 1;
    }
    const data = obsRes.json;
    const obs = data.observation;
    const hasStructuredFields =
      Array.isArray(data.citations) &&
      typeof data.citationsComplete === 'boolean' &&
      typeof data.answerComplete === 'boolean';
    let rawCapture = null;
    let evidenceParseFailed = false;
    if ((!hasStructuredFields || (target === 'answer' && !obs.answerPath)) && obs.evidencePath) {
      const evRes = await fetchApp(base, '/api/geo/evidence', {
        query: { project: projectId, path: obs.evidencePath },
      });
      if (evRes.ok && typeof evRes.json?.content === 'string') {
        try {
          rawCapture = JSON.parse(evRes.json.content)?.input ?? null;
        } catch {
          rawCapture = null;
          evidenceParseFailed = true;
        }
      } else {
        evidenceParseFailed = true;
      }
    }

    if (!hasStructuredFields && !rawCapture && evidenceParseFailed) {
      printJson({
        ok: false,
        code: 'evidence_unreadable',
        status: 502,
        error: `Capture "${captureId}" evidence could not be parsed cleanly and structured fields were unavailable.`,
        openUrl: canonicalOpenUrl(base, projectId, 'questions'),
      });
      return 1;
    }

    const resolvedQuestionId = data.questionId ?? rawCapture?.questionId ?? null;
    const resolvedCitations = Array.isArray(data.citations)
      ? data.citations
      : Array.isArray(rawCapture?.citations)
        ? rawCapture.citations
        : [];
    const resolvedCitationsComplete = typeof data.citationsComplete === 'boolean'
      ? data.citationsComplete
      : Boolean(rawCapture?.citationsComplete);
    const resolvedAnswerComplete = typeof data.answerComplete === 'boolean'
      ? data.answerComplete
      : Boolean(rawCapture?.answerComplete);
    const resolvedCitationSource = data.citationSource ?? rawCapture?.citationSource ?? 'unknown';

    if (target === 'citations') {
      const payload = {
        ok: true,
        projectId,
        captureId,
        questionId: resolvedQuestionId,
        engine: obs.engine,
        language: obs.language,
        citationSource: resolvedCitationSource,
        citationsComplete: resolvedCitationsComplete,
        citations: resolvedCitations,
        sources: Array.isArray(obs.sources) ? obs.sources : [],
        officialUrls: Array.isArray(data.audit?.officialUrls) ? data.audit.officialUrls : [],
        openUrl: canonicalOpenUrl(base, projectId, 'questions'),
      };
      if (options.out) await writeJson(options.out, payload);
      printJson(payload);
      return 0;
    }

    let answerText = typeof rawCapture?.answerText === 'string' ? rawCapture.answerText : null;
    if (obs.answerPath) {
      const ansRes = await fetchApp(base, '/api/geo/evidence', {
        query: { project: projectId, path: obs.answerPath, view: 'answer' },
      });
      if (ansRes.ok && typeof ansRes.json?.content === 'string') {
        answerText = ansRes.json.content;
      }
    }
    const payload = {
      ok: true,
      projectId,
      captureId,
      questionId: resolvedQuestionId,
      query: data.query ?? obs.query,
      engine: obs.engine,
      language: obs.language,
      entryType: data.entryType ?? obs.entryType ?? rawCapture?.entryType ?? null,
      pageUrl: data.originalURL ?? rawCapture?.pageUrl ?? null,
      recordedAt: obs.recordedAt ?? null,
      answerComplete: resolvedAnswerComplete,
      citationsComplete: resolvedCitationsComplete,
      citationSource: resolvedCitationSource,
      answerText: answerText ?? '',
      sources: Array.isArray(obs.sources) ? obs.sources : [],
      citations: resolvedCitations,
      audit: data.audit ?? null,
      openUrl: canonicalOpenUrl(base, projectId, 'questions'),
    };
    if (options.out) await writeJson(options.out, payload);
    printJson(payload);
    return 0;
  }

  throw new UsageError(`Unknown read target "${target}". Expected overview, missed, competitors, answer, or citations.`);
}
