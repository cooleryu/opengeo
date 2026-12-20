import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AgentApiError, agentOpenUrl, zodIssueDetail } from './agent-api';
import { translateServerCode } from './i18n-server';
import { projectContextExists, synthesizeProjectContextMarkdown, writeProjectContext } from './project-context';
import { loadProjectSeed, readRuntimeProjects, writeRuntimeProjects, type RuntimeProjectEntry } from './project-data';
import { getProjectOnboarding, normalizeProjectEntryUrl, ProjectOnboardingError } from './project-onboarding-store';
import {
  deriveProjectNameFromUrl,
  inferProjectEntryKind,
  type OnboardingRecord,
} from './project-onboarding-types';
import { listGeoProjects } from './projects';
import type { GeoProject, GeoSeed } from './types';

const RUNTIME_PROJECT_ID = /^project-[a-f0-9]{24}$/;
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const PENDING = new Set<OnboardingRecord['status']>(['queued', 'reading', 'analyzing']);

// Matches the question planner's positioning bounds (5-1000 characters, at most 100 words).
const upsertSchema = z.object({
  action: z.literal('upsert_agent_project'),
  projectId: z.string().min(1).max(160).optional(),
  requestId: z.string().regex(REQUEST_ID_RE).optional(),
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

type KeylessReadyInput = {
  positioning: string;
  targetLanguage?: 'en' | 'zh';
  audience?: string;
  uiLanguage?: 'en' | 'zh';
  notes?: string;
};

const MANUAL_ALLOWED_KEYS = new Set([
  'action',
  'url',
  'name',
  'positioning',
  'targetLanguage',
  'audience',
  'notes',
  'requestId',
  'uiLanguage',
]);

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

function readyOnboarding(
  projectId: string,
  input: KeylessReadyInput,
  url: string,
  now: string,
  provenance: 'agent' | 'manual',
  previous?: OnboardingRecord,
): OnboardingRecord {
  const prevAnalysis = previous?.analysis;
  const preservePrevious =
    Boolean(prevAnalysis && prevAnalysis.provenance !== provenance) &&
    prevAnalysis!.summary === input.positioning &&
    (input.audience === undefined || input.audience === prevAnalysis!.audience);
  const nextRevisionHistory =
    prevAnalysis && prevAnalysis.provenance !== provenance && !preservePrevious
      ? [
          ...(previous?.revisionHistory ?? []),
          {
            id: `${provenance}-upsert-${randomBytes(6).toString('hex')}`,
            feedback:
              provenance === 'manual'
                ? 'Updated positioning via manual project setup.'
                : 'Updated positioning via coding agent upsert.',
            createdAt: now,
            completedAt: now,
            previousAnalysis: prevAnalysis,
          },
        ]
      : previous?.revisionHistory;
  const analysis = preservePrevious
    ? prevAnalysis!
    : {
        summary: input.positioning,
        audience: input.audience ?? prevAnalysis?.audience ?? '',
        capabilities: prevAnalysis?.capabilities ?? [],
        unknowns: prevAnalysis?.unknowns ?? [],
        ...(prevAnalysis?.sources ? { sources: prevAnalysis.sources } : {}),
        provenance,
      };
  const record: OnboardingRecord = {
    ...(previous ?? { createdAt: now, notes: input.notes ?? '' }),
    projectId,
    kind: inferProjectEntryKind(url),
    url,
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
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

function persistKeylessRuntimeProject(options: {
  entries: RuntimeProjectEntry[];
  existing?: RuntimeProjectEntry;
  name: string;
  positioning: string;
  siteUrl?: string;
  repositoryUrl?: string;
  primaryUrl: string;
  targetLanguage?: 'en' | 'zh';
  uiLanguage?: 'en' | 'zh';
  audience?: string;
  notes?: string;
  requestId?: string;
  provenance: 'agent' | 'manual';
  ownerToken: string;
}): { projectId: string; onboarding: OnboardingRecord; created: boolean } {
  const { entries, existing } = options;
  const now = new Date().toISOString();
  const projectId = existing?.seed.project.id ?? `project-${randomBytes(12).toString('hex')}`;
  const previous = existing?.seed.project;
  const targetLanguage = options.targetLanguage ?? previous?.targetLanguage;
  const project: GeoProject = {
    ...(previous ?? { owner: '', asOf: now.slice(0, 10) }),
    id: projectId,
    name: options.name,
    description: options.positioning,
    siteUrl: options.siteUrl ?? previous?.siteUrl ?? '',
    repositoryUrl: options.repositoryUrl ?? previous?.repositoryUrl ?? '',
    ...(targetLanguage ? { targetLanguage } : {}),
  };
  const onboarding = readyOnboarding(
    projectId,
    {
      positioning: options.positioning,
      targetLanguage: options.targetLanguage,
      audience: options.audience,
      uiLanguage: options.uiLanguage,
      notes: options.notes,
    },
    options.primaryUrl,
    now,
    options.provenance,
    existing?.onboarding,
  );
  if (existing) {
    existing.seed = { ...existing.seed, project };
    existing.onboarding = onboarding;
    writeRuntimeProjects(entries);
  } else {
    const seed: GeoSeed = {
      project,
      assets: [],
      questions: [],
      observations: [],
      findings: [],
      gaps: [],
      proposal: {
        id: `${projectId}-unreviewed`,
        title: '',
        status: 'unreviewed',
        rationale: '',
        targetAssetId: '',
        targetUrl: '',
        before: '',
        after: '',
        changes: [],
        evidencePaths: [],
        successCriteria: [],
        limitations: [],
      },
      monitoringPlan: [],
      boundaries: [],
    };
    const owner = { pid: process.pid, token: options.ownerToken };
    writeRuntimeProjects([
      ...entries,
      {
        seed,
        onboarding,
        ...(options.requestId ? { requestId: options.requestId } : {}),
        owner,
      },
    ]);
  }
  try {
    if (!projectContextExists(projectId)) {
      writeProjectContext(projectId, synthesizeProjectContextMarkdown(projectId));
    }
  } catch {
    // Non-fatal, as in model onboarding: the context file is synthesized again on demand.
  }
  return { projectId, onboarding, created: !existing };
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
  const entries = readRuntimeProjects();
  const existing = target && entries.find((entry) => entry.seed.project.id === target.seed.project.id);
  const persisted = persistKeylessRuntimeProject({
    entries,
    existing,
    name: input.name,
    positioning: input.positioning,
    siteUrl,
    repositoryUrl,
    primaryUrl: siteUrl ?? repositoryUrl!,
    targetLanguage: input.targetLanguage,
    uiLanguage: input.uiLanguage,
    audience: input.audience,
    requestId: input.requestId,
    provenance: 'agent',
    ownerToken: 'agent-upsert',
  });
  return {
    ok: true as const,
    created: persisted.created,
    project: loadProjectSeed(persisted.projectId).project,
    onboarding: { status: persisted.onboarding.status, provenance: 'agent' as const, updatedAt: persisted.onboarding.updatedAt },
    openUrl: agentOpenUrl(persisted.projectId),
  };
}

/**
 * Create a ready project directly from `/new` without any configured LLM API key.
 * Reuses the keyless persistence path with `provenance: 'manual'` and routes straight to question planning.
 */
export function createManualProject(body: unknown): {
  project: GeoProject;
  onboarding: OnboardingRecord | null;
  created: boolean;
  openUrl: string;
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ProjectOnboardingError('invalid_request', 400);
  }
  const raw = body as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!MANUAL_ALLOWED_KEYS.has(key)) {
      throw new ProjectOnboardingError('invalid_request', 400);
    }
  }
  if (raw.action !== 'create_manual_project') {
    throw new ProjectOnboardingError('invalid_request', 400);
  }

  const normalizedUrl = normalizeProjectEntryUrl(raw.url);

  let requestId: string | undefined;
  if (raw.requestId !== undefined) {
    if (typeof raw.requestId !== 'string' || !REQUEST_ID_RE.test(raw.requestId)) {
      throw new ProjectOnboardingError('invalid_request', 400, { reason: 'request_id' });
    }
    requestId = raw.requestId;
  }

  let targetLanguage: 'en' | 'zh' = 'en';
  if (raw.targetLanguage !== undefined) {
    if (raw.targetLanguage !== 'en' && raw.targetLanguage !== 'zh') {
      throw new ProjectOnboardingError('invalid_request', 400, { reason: 'target_language' });
    }
    targetLanguage = raw.targetLanguage;
  }

  let uiLanguage: 'en' | 'zh' | undefined;
  if (raw.uiLanguage !== undefined) {
    if (raw.uiLanguage !== 'en' && raw.uiLanguage !== 'zh') {
      throw new ProjectOnboardingError('invalid_request', 400);
    }
    uiLanguage = raw.uiLanguage;
  }

  if (raw.notes !== undefined && (typeof raw.notes !== 'string' || raw.notes.length > 4000)) {
    throw new ProjectOnboardingError('notes_too_long', 400);
  }
  const notes = typeof raw.notes === 'string' ? raw.notes.trim() : '';

  if (raw.audience !== undefined && (typeof raw.audience !== 'string' || raw.audience.trim().length > 300)) {
    throw new ProjectOnboardingError('invalid_request', 400);
  }
  const audience = typeof raw.audience === 'string' ? raw.audience.trim() : '';

  if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.trim().length > 120)) {
    throw new ProjectOnboardingError('invalid_request', 400);
  }
  const providedName = typeof raw.name === 'string' ? raw.name.trim() : '';
  const name =
    providedName ||
    deriveProjectNameFromUrl(normalizedUrl) ||
    new URL(normalizedUrl).hostname;

  if (typeof raw.positioning !== 'string') {
    throw new ProjectOnboardingError(
      'invalid_request',
      400,
      undefined,
      'Positioning must be 5 to 1000 characters and at most 100 words.',
    );
  }
  const positioning = raw.positioning.trim();
  const wordCount = (positioning.match(/\S+/g) ?? []).length;
  if (positioning.length < 5 || positioning.length > 1000 || wordCount > 100) {
    throw new ProjectOnboardingError(
      'invalid_request',
      400,
      undefined,
      'Positioning must be 5 to 1000 characters and at most 100 words.',
    );
  }

  const questionPlanUrl = (id: string) =>
    `/?view=question-plan&project=${encodeURIComponent(id)}`;

  const initialRuntime = readRuntimeProjects();
  if (requestId) {
    const requested = initialRuntime.find((entry) => entry.requestId === requestId);
    if (requested) {
      if (requested.onboarding.url !== normalizedUrl) {
        throw new ProjectOnboardingError('stale_request', 409, { reason: 'url_conflict' });
      }
      const existingId = requested.seed.project.id;
      return {
        project: loadProjectSeed(existingId).project,
        onboarding: getProjectOnboarding(existingId),
        created: false,
        openUrl: questionPlanUrl(existingId),
      };
    }
  }

  const owner = listGeoProjects().find((project) =>
    projectUrls(project).includes(normalizedUrl),
  );
  if (owner) {
    const runtimeMatch = initialRuntime.some(
      (entry) => entry.seed.project.id === owner.id,
    );
    if (!runtimeMatch) {
      return {
        project: loadProjectSeed(owner.id).project,
        onboarding: getProjectOnboarding(owner.id),
        created: false,
        openUrl: questionPlanUrl(owner.id),
      };
    }
    const currentOnboarding = getProjectOnboarding(owner.id);
    if (currentOnboarding && PENDING.has(currentOnboarding.status)) {
      throw new ProjectOnboardingError('stale_request', 409, {
        reason: 'understanding_in_progress',
      });
    }
    if (currentOnboarding?.status === 'ready') {
      return {
        project: loadProjectSeed(owner.id).project,
        onboarding: currentOnboarding,
        created: false,
        openUrl: questionPlanUrl(owner.id),
      };
    }
  }

  const kind = inferProjectEntryKind(normalizedUrl);
  const entries = readRuntimeProjects();
  const existing = owner
    ? entries.find((entry) => entry.seed.project.id === owner.id)
    : undefined;
  const persisted = persistKeylessRuntimeProject({
    entries,
    existing,
    name,
    positioning,
    siteUrl: kind === 'repository' ? undefined : normalizedUrl,
    repositoryUrl: kind === 'repository' ? normalizedUrl : undefined,
    primaryUrl: normalizedUrl,
    targetLanguage,
    uiLanguage,
    audience,
    notes,
    requestId,
    provenance: 'manual',
    ownerToken: 'manual-create',
  });

  return {
    project: loadProjectSeed(persisted.projectId).project,
    onboarding: getProjectOnboarding(persisted.projectId),
    created: persisted.created,
    openUrl: questionPlanUrl(persisted.projectId),
  };
}
