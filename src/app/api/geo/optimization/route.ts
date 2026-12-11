import { NextRequest, NextResponse } from 'next/server';
import { GeoSettingsError } from '@/lib/geo/connection-settings';
import { resolveRequestUiLanguage, serverErrorResponse } from '@/lib/geo/i18n-server';
import { LocalRequestError, requireLocalRequest } from '@/lib/geo/local-request';
import { getGeoModelSettings } from '@/lib/geo/planner';
import {
  AGENT_AUDIT_MAX_BODY_BYTES,
  AgentAuditImportError,
  applyOptimizationDeliverables,
  applyPageFindingBatch,
  applyPageFindingPatch,
  buildAgentAuditContext,
  buildOptimizationRunViewModel,
  cancelOptimizationRun,
  finalizeOptimizationBrowserRetest,
  generateDeliverableChineseCompanion,
  importAgentAudit,
  listAuditableTargets,
  listOptimizationRuns,
  markPageAuditFindingsLive,
  OptimizationCancelledError,
  OptimizationStateError,
  previewPageFindingBatch,
  previewPageFindingPatch,
  publishPageFindingsToGitHub,
  publishRepoDeliverablesToGitHub,
  readLatestActionBoard,
  readLatestPageAudit,
  resumeOptimizationRun,
  runOptimizationRetest,
  runPageContentAudit,
  startOptimizationRun,
  updatePageFindingStatus,
  type CapturedRetestAnswer,
  type DeliverableDecisionInput,
} from '@/lib/geo/optimization';
import { readOutreachRecords } from '@/lib/geo/outreach/outreach-store';
import { GeoProjectError, resolveGeoProject, withGeoProject } from '@/lib/geo/projects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Structured refusal for the coding-agent endpoints: the CLI prints it and the agent fixes `errors`. */
function agentAuditError(status: number, error: string, code: string, errors: string[] = []) {
  return NextResponse.json({ ok: false, error, code, errors }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function agentAuditFailure(error: unknown) {
  if (error instanceof AgentAuditImportError) return agentAuditError(error.status, error.message, error.code ?? 'agent_audit', error.errors);
  if (error instanceof LocalRequestError) return agentAuditError(error.status, error.message, error.code);
  if (error instanceof GeoProjectError) return agentAuditError(error.status, error.message, 'agent_audit_project');
  return null;
}

export async function GET(request: NextRequest) {
  if (request.nextUrl.searchParams.get('action') === 'agent_audit_context') {
    try {
      requireLocalRequest(request, false);
      const project = request.nextUrl.searchParams.get('project')?.trim();
      if (!project) return agentAuditError(400, 'The project query parameter is required.', 'agent_audit_project');
      const projectId = resolveGeoProject(project);
      const assetId = request.nextUrl.searchParams.get('asset')?.trim() || undefined;
      const context = withGeoProject(projectId, () => buildAgentAuditContext(projectId, assetId));
      return NextResponse.json({ ok: true, ...context }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      return agentAuditFailure(error) ?? errorResponse(error);
    }
  }
  try {
    const projectId = resolveGeoProject(request.nextUrl.searchParams.get('project'));
    const runId = request.nextUrl.searchParams.get('runId') || undefined;
    return await withGeoProject(projectId, async () => {
      const viewModel = buildOptimizationRunViewModel(projectId, runId);
      const runs = listOptimizationRuns(projectId);
      const pageAudit = readLatestPageAudit(projectId);
      const auditTargets = listAuditableTargets(projectId);
      const actionBoard = readLatestActionBoard(projectId);
      const shippedTimestamps = [
        ...runs.flatMap((r) =>
          r.status === 'failed'
            ? []
            : r.deliverables
                .filter((d) => d.status === 'applied' && d.appliedRecord?.mode !== 'local_file')
                .map((d) => d.appliedRecord?.appliedAt || d.updatedAt),
        ),
        ...readOutreachRecords(projectId)
          .filter((a) => a.status === 'completed')
          .map((a) => a.completedAt || a.updatedAt),
        ...(actionBoard?.cards ?? [])
          .filter((c) => Boolean(c.completedAt && c.publishedUrl?.trim()))
          .map((c) => c.completedAt),
        ...(pageAudit?.shippedRecords ?? []).map((rec) => rec.shippedAt),
      ]
        .filter((iso): iso is string => Boolean(iso && Number.isFinite(Date.parse(iso))))
        .sort((a, b) => Date.parse(b) - Date.parse(a));
      const latestShippedAt = shippedTimestamps[0] ?? null;

      return NextResponse.json(
        {
          projectId,
          viewModel,
          runs,
          latestShippedAt,
          pageAudit,
          auditTargets,
          actionBoard,
        },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    });
  } catch (error) {
    return errorResponse(error);
  }
}

async function readBoundedBody(
  request: NextRequest,
  maxBytes: number,
): Promise<{ ok: true; rawText: string } | { ok: false }> {
  const declaredBytes = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) return { ok: false };
  if (!request.body) {
    const rawText = await request.text();
    return Buffer.byteLength(rawText, 'utf8') > maxBytes ? { ok: false } : { ok: true, rawText };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false };
    }
    chunks.push(value);
  }
  return { ok: true, rawText: Buffer.concat(chunks).toString('utf8') };
}

export async function POST(request: NextRequest) {
  let requestBody: Record<string, unknown> | null = null;
  try {
    requireLocalRequest(request, true);

    // Stream raw bytes with a hard 2 MiB cap before decoding or JSON.parse.
    const read = await readBoundedBody(request, AGENT_AUDIT_MAX_BODY_BYTES);
    if (!read.ok) {
      return agentAuditError(413, 'The request body is larger than 2 MiB.', 'payload_too_large');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.rawText);
    } catch {
      return agentAuditError(400, 'Invalid JSON request body.', 'invalid_json_body');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return agentAuditError(400, 'Request body must be a JSON object.', 'invalid_json_body');
    }
    const body = parsed as Record<string, unknown>;
    requestBody = body;

    if (body.action === 'import_agent_audit') {
      // An import names its project explicitly; it never falls back to the default project.
      const explicitProject = typeof body.projectId === 'string' ? body.projectId.trim() : '';
      if (!explicitProject) return agentAuditError(400, 'projectId is required.', 'agent_audit_project');
      let targetAssetId: string | null = null;
      if ('targetAssetId' in body && body.targetAssetId !== undefined && body.targetAssetId !== null) {
        if (typeof body.targetAssetId !== 'string' || !body.targetAssetId.trim()) {
          return agentAuditError(400, 'targetAssetId must be a non-empty string when provided.', 'agent_audit_target');
        }
        targetAssetId = body.targetAssetId.trim();
      }
      try {
        const importProjectId = resolveGeoProject(explicitProject);
        const result = await withGeoProject(importProjectId, () =>
          importAgentAudit({ projectId: importProjectId, targetAssetId, audit: body.audit }),
        );
        return NextResponse.json({ ok: true, projectId: importProjectId, ...result }, { headers: { 'Cache-Control': 'no-store' } });
      } catch (error) {
        const refused = agentAuditFailure(error);
        if (refused) return refused;
        throw error;
      }
    }

    const projectId = resolveGeoProject(body.projectId);
    const action = body.action;

    if (action === 'cancel') {
      const runId = typeof body.runId === 'string' && body.runId ? body.runId : undefined;
      return withGeoProject(projectId, () => {
        const { cancelledRunId } = cancelOptimizationRun(projectId, runId);
        return NextResponse.json({
          projectId,
          cancelledRunId,
          viewModel: buildOptimizationRunViewModel(projectId),
          runs: listOptimizationRuns(projectId),
        });
      });
    }

    if (action === 'start' || action === 'retry') {
      const requestUiLanguage = resolveRequestUiLanguage(request, body);
      if (action === 'start' && !getGeoModelSettings().modelConfigured) {
        return serverErrorResponse(
          { code: 'model_not_configured', status: 400 },
          requestUiLanguage,
        );
      }
      const onlyNewContent = body.onlyNewContent === true;
      const angleBrief =
        typeof body.angleBrief === 'string' && body.angleBrief.trim()
          ? body.angleBrief.trim().slice(0, 600)
          : undefined;
      const mode = body.mode === 'focus' || onlyNewContent ? 'focus' : 'deep';
      const runIdToResume = action === 'retry' && typeof body.runId === 'string' ? body.runId : '';
      const includeChineseCompanion =
        typeof body.includeChineseCompanion === 'boolean' ? body.includeChineseCompanion : undefined;
      const preferredProvider =
        body.preferredProvider === 'gemini' || body.preferredProvider === 'deepseek'
          ? body.preferredProvider
          : undefined;
      const runExecutor = (
        onProgress?: NonNullable<Parameters<typeof startOptimizationRun>[1]>['onProgress'],
      ) =>
        runIdToResume
          ? resumeOptimizationRun(projectId, runIdToResume, {
              uiLanguage: requestUiLanguage,
              preferredProvider,
              includeChineseCompanion,
              onProgress,
              signal: request.signal,
            })
          : startOptimizationRun(projectId, {
              mode,
              uiLanguage: requestUiLanguage,
              preferredProvider,
              includeChineseCompanion,
              onlyNewContent,
              angleBrief,
              onProgress,
              signal: request.signal,
            });

      if (request.headers.get('accept')?.includes('application/x-ndjson')) {
        let closed = false;
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (payload: unknown) => {
              if (!closed) controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
            };
            void withGeoProject(projectId, async () => {
              try {
                const run = await runExecutor((step, runStatus) =>
                  send({ type: 'progress', step, runStatus }),
                );
                send({
                  type: 'result',
                  viewModel: buildOptimizationRunViewModel(projectId, run.id),
                  runs: listOptimizationRuns(projectId),
                });
              } catch (error) {
                if (error instanceof OptimizationCancelledError) {
                  send({
                    type: 'cancelled',
                    viewModel: buildOptimizationRunViewModel(projectId),
                    runs: listOptimizationRuns(projectId),
                  });
                } else {
                  send({
                    type: 'error',
                    error: error instanceof Error ? error.message : '优化执行异常。',
                  });
                }
              } finally {
                if (!closed) controller.close();
              }
            });
          },
          cancel() {
            closed = true;
          },
        });
        return new Response(stream, {
          headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store, no-transform',
            'X-Accel-Buffering': 'no',
          },
        });
      }

      return await withGeoProject(projectId, async () => {
        const run = await runExecutor();
        return NextResponse.json({
          projectId,
          viewModel: buildOptimizationRunViewModel(projectId, run.id),
          runs: listOptimizationRuns(projectId),
        });
      });
    }

    if (action === 'apply') {
      const runId = typeof body.runId === 'string' ? body.runId : '';
      const decisions = Array.isArray(body.decisions) ? (body.decisions as DeliverableDecisionInput[]) : [];
      return withGeoProject(projectId, () => {
        const run = applyOptimizationDeliverables(projectId, runId, decisions);
        return NextResponse.json({
          projectId,
          viewModel: buildOptimizationRunViewModel(projectId, run.id),
          runs: listOptimizationRuns(projectId),
        });
      });
    }

    if (action === 'push_github') {
      const runId = typeof body.runId === 'string' ? body.runId : '';
      const deliverableIds = Array.isArray(body.deliverableIds)
        ? body.deliverableIds.filter((item): item is string => typeof item === 'string')
        : undefined;
      try {
        return withGeoProject(projectId, () => {
          const run = publishRepoDeliverablesToGitHub(projectId, runId, { deliverableIds });
          return NextResponse.json({
            projectId,
            viewModel: buildOptimizationRunViewModel(projectId, run.id),
            runs: listOptimizationRuns(projectId),
          });
        });
      } catch (error) {
        // Push failures carry a code, so the user reads them in their own language.
        if (error instanceof OptimizationStateError && error.code) {
          return serverErrorResponse(error, resolveRequestUiLanguage(request, body));
        }
        throw error;
      }
    }

    if (action === 'generate_zh_companion') {
      const runId = typeof body.runId === 'string' ? body.runId : '';
      const deliverableId = typeof body.deliverableId === 'string' ? body.deliverableId : '';
      const preferredProvider =
        body.preferredProvider === 'gemini' || body.preferredProvider === 'deepseek'
          ? body.preferredProvider
          : undefined;
      return await withGeoProject(projectId, async () => {
        const run = await generateDeliverableChineseCompanion(projectId, runId, deliverableId, {
          preferredProvider,
        });
        return NextResponse.json({
          projectId,
          viewModel: buildOptimizationRunViewModel(projectId, run.id),
          runs: listOptimizationRuns(projectId),
        });
      });
    }

    if (action === 'finalize_retest') {
      const runId = typeof body.runId === 'string' ? body.runId : '';
      return withGeoProject(projectId, () => {
        const run = finalizeOptimizationBrowserRetest(projectId, runId);
        return NextResponse.json({
          projectId,
          viewModel: buildOptimizationRunViewModel(projectId, run.id),
          runs: listOptimizationRuns(projectId),
        });
      });
    }

    if (action === 'retest') {
      const runId = typeof body.runId === 'string' ? body.runId : '';
      const capturedAnswers = Array.isArray(body.capturedAnswers)
        ? (body.capturedAnswers as CapturedRetestAnswer[])
        : undefined;
      return await withGeoProject(projectId, async () => {
        const run = await runOptimizationRetest(projectId, runId, { capturedAnswers });
        return NextResponse.json({
          projectId,
          viewModel: buildOptimizationRunViewModel(projectId, run.id),
          runs: listOptimizationRuns(projectId),
        });
      });
    }

    if (action === 'audit_page') {
      const requestUiLanguage = resolveRequestUiLanguage(request, body);
      const assetId = typeof body.assetId === 'string' && body.assetId.trim() ? body.assetId.trim() : undefined;
      const preferredProvider =
        body.preferredProvider === 'gemini' || body.preferredProvider === 'deepseek'
          ? body.preferredProvider
          : undefined;
      const captureLiveScreenshots = body.captureLiveScreenshots !== false;

      if (request.headers.get('accept')?.includes('application/x-ndjson')) {
        let closed = false;
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (payload: unknown) => {
              if (!closed) controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
            };
            void withGeoProject(projectId, async () => {
              try {
                const pageAudit = await runPageContentAudit(projectId, {
                  assetId,
                  uiLanguage: requestUiLanguage,
                  preferredProvider,
                  captureLiveScreenshots,
                  signal: request.signal,
                  onProgress: (step) => send({ type: 'progress', step }),
                });
                send({
                  type: 'result',
                  pageAudit,
                  auditTargets: listAuditableTargets(projectId),
                });
              } catch (error) {
                send({
                  type: 'error',
                  error: error instanceof Error ? error.message : '页面分块体检失败，请稍后重试。',
                });
              } finally {
                if (!closed) controller.close();
              }
            });
          },
          cancel() {
            closed = true;
          },
        });
        return new Response(stream, {
          headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store, no-transform',
            'X-Accel-Buffering': 'no',
          },
        });
      }

      return await withGeoProject(projectId, async () => {
        const pageAudit = await runPageContentAudit(projectId, {
          assetId,
          uiLanguage: requestUiLanguage,
          preferredProvider,
          captureLiveScreenshots,
          signal: request.signal,
        });
        return NextResponse.json({
          projectId,
          pageAudit,
          auditTargets: listAuditableTargets(projectId),
        });
      });
    }

    const expectedAuditId =
      typeof body.auditId === 'string' && body.auditId.trim() ? body.auditId.trim() : undefined;

    if (action === 'preview_finding_patch') {
      const findingId = typeof body.findingId === 'string' ? body.findingId.trim() : '';
      const preferredProvider =
        body.preferredProvider === 'gemini' || body.preferredProvider === 'deepseek'
          ? body.preferredProvider
          : undefined;
      return await withGeoProject(projectId, async () => {
        const pageAudit = await previewPageFindingPatch(projectId, findingId, {
          expectedAuditId,
          preferredProvider,
          signal: request.signal,
        });
        return NextResponse.json({ projectId, pageAudit });
      });
    }

    if (action === 'preview_finding_batch') {
      const findingIds = Array.isArray(body.findingIds)
        ? body.findingIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
        : undefined;
      const forceRegenerate = body.forceRegenerate === true;
      const preferredProvider =
        body.preferredProvider === 'gemini' || body.preferredProvider === 'deepseek'
          ? body.preferredProvider
          : undefined;
      return await withGeoProject(projectId, async () => {
        const pageAudit = await previewPageFindingBatch(projectId, findingIds, {
          expectedAuditId,
          forceRegenerate,
          preferredProvider,
          signal: request.signal,
        });
        return NextResponse.json({ projectId, pageAudit });
      });
    }

    if (action === 'apply_finding_batch') {
      const findingIds = Array.isArray(body.findingIds)
        ? body.findingIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
        : [];
      return withGeoProject(projectId, () => {
        const result = applyPageFindingBatch(projectId, findingIds, { expectedAuditId });
        return NextResponse.json({
          projectId,
          pageAudit: result.audit,
          appliedIds: result.appliedIds,
          errors: result.errors,
          writtenPath: result.writtenPath,
        });
      });
    }

    if (action === 'mark_findings_live') {
      const findingIds = Array.isArray(body.findingIds)
        ? body.findingIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
        : [];
      const liveUrl = typeof body.liveUrl === 'string' ? body.liveUrl : '';
      const note = typeof body.note === 'string' ? body.note : undefined;
      return withGeoProject(projectId, () => {
        const result = markPageAuditFindingsLive(projectId, findingIds, { liveUrl, note, expectedAuditId });
        return NextResponse.json({
          projectId,
          pageAudit: result.audit,
          shippedRecord: result.shippedRecord,
        });
      });
    }

    if (action === 'publish_findings_github') {
      const requestUiLanguage = resolveRequestUiLanguage(request, body);
      const findingIds = Array.isArray(body.findingIds)
        ? body.findingIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
        : [];
      try {
        return withGeoProject(projectId, () => {
          const result = publishPageFindingsToGitHub(projectId, findingIds, { expectedAuditId });
          return NextResponse.json({
            projectId,
            pageAudit: result.audit,
            shippedRecord: result.shippedRecord,
            branch: result.branch,
            commitHash: result.commitHash,
            changed: result.changed,
          });
        });
      } catch (error) {
        return serverErrorResponse(error, requestUiLanguage);
      }
    }

    if (action === 'apply_finding_patch') {
      const findingId = typeof body.findingId === 'string' ? body.findingId.trim() : '';
      return withGeoProject(projectId, () => {
        const { audit: pageAudit, writtenPath } = applyPageFindingPatch(projectId, findingId, { expectedAuditId });
        return NextResponse.json({ projectId, pageAudit, writtenPath });
      });
    }

    if (action === 'dismiss_finding') {
      const findingId = typeof body.findingId === 'string' ? body.findingId.trim() : '';
      const status = body.status === 'open' ? 'open' : 'dismissed';
      return withGeoProject(projectId, () => {
        const pageAudit = updatePageFindingStatus(projectId, findingId, status, { expectedAuditId });
        return NextResponse.json({ projectId, pageAudit });
      });
    }

    return NextResponse.json({ error: '不支持的优化操作。' }, { status: 400 });
  } catch (error) {
    if ((error instanceof OptimizationStateError || error instanceof GeoSettingsError || error instanceof LocalRequestError) && error.code) {
      return serverErrorResponse(error, resolveRequestUiLanguage(request, requestBody));
    }
    return errorResponse(error);
  }
}

function errorResponse(error: unknown) {
  const message = error instanceof Error ? error.message : '操作失败，请稍后重试。';
  const status =
    error instanceof OptimizationStateError || error instanceof GeoProjectError
      ? error.status
      : error instanceof SyntaxError
        ? 400
        : 500;
  return NextResponse.json({ error: message }, { status });
}
