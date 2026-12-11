import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AgentApiError, agentOpenUrl, zodIssueDetail } from './agent-api';
import { translateServerCode } from './i18n-server';
import { projectContextExists, synthesizeProjectContextMarkdown, writeProjectContext } from './project-context';
import { loadProjectSeed, readRuntimeProjects, writeRuntimeProjects, type RuntimeProjectEntry } from './project-data';
import { getProjectOnboarding, normalizeProjectEntryUrl, ProjectOnboardingError } from './project-onboarding-store';
import { inferProjectEntryKind, type OnboardingRecord } from './project-onboarding-types';
import { listGeoProjects } from './projects';
import type { GeoProject, GeoSeed } from './types';

const RUNTIME_PROJECT_ID = /^project-[a-f0-9]{24}$/;
const PENDING = new Set<OnboardingRecord['status']>(['queued', 'reading', 'analyzing']);

// Matches the question planner's positioning bounds (5-1000 characters, at most 100 words).
const upsertSchema = z.object({
  action: z.literal('upsert_agent_project'),
  projectId: z.string().min(1).max(160).optional(),
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
  name: z.string().trim().min(1).max(120),
  positioning: z.string().trim().min(5).max(1000)
    .refine((value) => (value.match(/\S+/g) ?? []).length <= 100, 'must be at most 100 words'),
  targetLanguage: z.enum(['en', 'zh']).optional(),
  siteUrl: z.string().max(2048).optional(),
  repositoryUrl: z.string().max(2048).optional(),
  audience: z.string().trim().max(300).optional(),
  uiLanguage: z.enum(['en', 'zh']).optional(),
}).strict();
type UpsertInput = z.infer<typeof upsertSchema>;

function entryUrl(field: 'siteUrl' | 'repositoryUrl', value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  try {
    return normalizeProjectEntryUrl(value);
  } catch (error) {
    const reason = error instanceof ProjectOnboardingError ? String(error.params?.reason ?? 'format') : 'format';
    throw new AgentApiError('invalid_url', 400, `${field} must be a public http(s) URL (${reason}).`, { reason });
  }
}

function projectUrls(project: Pick<GeoProject, 'siteUrl' | 'repositoryUrl'>): string[] {
  return [project.siteUrl, project.repositoryUrl].flatMap((value) => {
    try { return value ? [normalizeProjectEntryUrl(value)] : []; } catch { return []; }
  });
}

function findTarget(input: UpsertInput, urls: string[], runtime: RuntimeProjectEntry[]): RuntimeProjectEntry | undefined {
  const known = listGeoProjects();
  const runtimeIds = new Set(runtime.map((entry) => entry.seed.project.id));
  const shadow = (id: string) => new AgentApiError('stale_request', 409,
    `Project "${id}" is defined in the local project manifest and is managed there; use its projectId directly instead of upserting it.`,
    { reason: 'already_exists' });
  let target: RuntimeProjectEntry | undefined;
  if (input.projectId !== undefined) {
    target = runtime.find((entry) => entry.seed.project.id === input.projectId);
    if (!target && known.some((project) => project.id === input.projectId)) throw shadow(input.projectId);
    if (!RUNTIME_PROJECT_ID.test(input.projectId)) {
      throw new AgentApiError('invalid_request', 400, 'projectId must be a runtime project id such as project-<24 hex>.');
    }
    if (!target) throw new AgentApiError('project_not_found', 404, `Project "${input.projectId}" does not exist.`);
  } else if (input.requestId) {
    target = runtime.find((entry) => entry.requestId === input.requestId);
  }
  // A URL already owned by another project must not be split into a second project.
  const owner = known.find((project) => project.id !== target?.seed.project.id &&
    projectUrls(project).some((url) => urls.includes(url)));
  if (owner && !runtimeIds.has(owner.id)) throw shadow(owner.id);
  if (owner && target) {
    throw new AgentApiError('stale_request', 409, `Another project (${owner.id}) already uses this URL.`, { reason: 'url_conflict' });
  }
  return target ?? runtime.find((entry) => entry.seed.project.id === owner?.id);
}

function readyOnboarding(projectId: string, input: UpsertInput, url: string, now: string, previous?: OnboardingRecord): OnboardingRecord {
  const prevAnalysis = previous?.analysis;
  const preserveNonAgent =
    Boolean(prevAnalysis && prevAnalysis.provenance !== 'agent') &&
    prevAnalysis!.summary === input.positioning &&
    (input.audience === undefined || input.audience === prevAnalysis!.audience);
  const nextRevisionHistory =
    prevAnalysis && prevAnalysis.provenance !== 'agent' && !preserveNonAgent
      ? [
          ...(previous?.revisionHistory ?? []),
          {
            id: `agent-upsert-${randomBytes(6).toString('hex')}`,
            feedback: 'Updated positioning via coding agent upsert.',
            createdAt: now,
            completedAt: now,
            previousAnalysis: prevAnalysis,
          },
        ]
      : previous?.revisionHistory;
  const analysis = preserveNonAgent
    ? prevAnalysis!
    : {
        summary: input.positioning,
        audience: input.audience ?? prevAnalysis?.audience ?? '',
        capabilities: prevAnalysis?.capabilities ?? [],
        unknowns: prevAnalysis?.unknowns ?? [],
        ...(prevAnalysis?.sources ? { sources: prevAnalysis.sources } : {}),
        provenance: 'agent' as const,
      };
  const record: OnboardingRecord = {
    ...(previous ?? { createdAt: now, notes: '' }),
    projectId,
    kind: inferProjectEntryKind(url),
    url,
    ...(input.targetLanguage ? { targetLanguage: input.targetLanguage } : {}),
    ...(input.uiLanguage ? { uiLanguage: input.uiLanguage } : {}),
    status: 'ready',
    messageCode: 'onboarding.status.ready',
    messageParams: undefined,
    message: translateServerCode('zh', 'onboarding.status.ready'),
    updatedAt: now,
    analysis,
    ...(nextRevisionHistory ? { revisionHistory: nextRevisionHistory } : {}),
  } as OnboardingRecord;
  delete record.error;
  delete record.errorCode;
  delete record.errorParams;
  return record;
}

/**
 * Create or repair a runtime project from a positioning the user's coding agent wrote.
 * The onboarding record is saved as ready, so project understanding never calls a model.
 */
export function upsertAgentProject(body: unknown) {
  const parsed = upsertSchema.safeParse(body);
  if (!parsed.success) throw new AgentApiError('invalid_request', 400, zodIssueDetail(parsed.error));
  const input = parsed.data;
  const siteUrl = entryUrl('siteUrl', input.siteUrl);
  const repositoryUrl = entryUrl('repositoryUrl', input.repositoryUrl);
  const urls = [siteUrl, repositoryUrl].filter((value): value is string => Boolean(value));
  if (!urls.length) throw new AgentApiError('invalid_url', 400, 'Provide siteUrl and/or repositoryUrl.', { reason: 'format' });

  const runtime = readRuntimeProjects();
  const target = findTarget(input, urls, runtime);
  if (target && PENDING.has(getProjectOnboarding(target.seed.project.id)?.status ?? 'ready')) {
    throw new AgentApiError('stale_request', 409, 'In-app project understanding is still running for this project; retry when it finishes.',
      { reason: 'understanding_in_progress' });
  }
  const now = new Date().toISOString();
  const entries = readRuntimeProjects();
  const existing = target && entries.find((entry) => entry.seed.project.id === target.seed.project.id);
  const projectId = existing?.seed.project.id ?? `project-${randomBytes(12).toString('hex')}`;
  const previous = existing?.seed.project;
  const targetLanguage = input.targetLanguage ?? previous?.targetLanguage;
  const project: GeoProject = {
    ...(previous ?? { owner: '', asOf: now.slice(0, 10) }),
    id: projectId,
    name: input.name,
    description: input.positioning,
    siteUrl: siteUrl ?? previous?.siteUrl ?? '',
    repositoryUrl: repositoryUrl ?? previous?.repositoryUrl ?? '',
    ...(targetLanguage ? { targetLanguage } : {}),
  };
  const onboarding = readyOnboarding(projectId, input, siteUrl ?? repositoryUrl!, now, existing?.onboarding);
  if (existing) {
    existing.seed = { ...existing.seed, project };
    existing.onboarding = onboarding;
    writeRuntimeProjects(entries);
  } else {
    const seed: GeoSeed = { project, assets: [], questions: [], observations: [], findings: [], gaps: [],
      proposal: { id: `${projectId}-unreviewed`, title: '', status: 'unreviewed', rationale: '', targetAssetId: '',
        targetUrl: '', before: '', after: '', changes: [], evidencePaths: [], successCriteria: [], limitations: [] },
      monitoringPlan: [], boundaries: [] };
    const owner = { pid: process.pid, token: 'agent-upsert' };
    writeRuntimeProjects([...entries, { seed, onboarding, ...(input.requestId ? { requestId: input.requestId } : {}), owner }]);
  }
  try {
    if (!projectContextExists(projectId)) writeProjectContext(projectId, synthesizeProjectContextMarkdown(projectId));
  } catch {
    // Non-fatal, as in model onboarding: the context file is synthesized again on demand.
  }
  return {
    ok: true as const,
    created: !existing,
    project: loadProjectSeed(projectId).project,
    onboarding: { status: onboarding.status, provenance: 'agent' as const, updatedAt: onboarding.updatedAt },
    openUrl: agentOpenUrl(projectId),
  };
}
