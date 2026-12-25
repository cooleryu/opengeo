import { NextRequest, NextResponse } from 'next/server';
import { resolveRequestUiLanguage, routeErrorResponse } from '@/lib/geo/i18n-server';
import { requireLocalRequest } from '@/lib/geo/local-request';
import { getGeoState, GeoError } from '@/lib/geo/store';
import { withGeoProject, currentGeoProject } from '@/lib/geo/projects';
import { getResearchBatch, listResearchRuns } from '@/lib/geo/research';
import { requestResearchStop } from '@/lib/geo/research-store';
import { buildQuestionDetail, parseQuestionDetailFilters } from '@/lib/geo/question-detail';
import { attachOverviewData } from '@/lib/geo/overview-data';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const response = (data: unknown) => NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });

export async function GET(request: NextRequest) {
  try {
    requireLocalRequest(request);
    let filters;
    try { filters = parseQuestionDetailFilters(request.nextUrl.searchParams); }
    catch (error) { throw error instanceof Error ? new GeoError(error.message, 400) : GeoError.coded('invalid_request'); }
    return withGeoProject(request.nextUrl.searchParams.get('project'), () => {
    const state = getGeoState();
    const batchId = request.nextUrl.searchParams.get('batch');
    const batch = batchId && batchId !== state.latestResearch?.id
      ? attachOverviewData(getResearchBatch(currentGeoProject(), batchId))
      : (state.latestResearch ?? null);
    if (batchId && !batch) throw GeoError.coded('not_found', 404, { reason: 'research_batch' });
    const questionId = request.nextUrl.searchParams.get('question');
    const detail = questionId ? buildQuestionDetail(batch, currentGeoProject(), questionId, filters) : null;
    if (questionId && !detail) throw GeoError.coded('not_found', 404, { reason: 'question' });
    return response({ batch, runs: listResearchRuns(currentGeoProject()), providers: state.settings.collectionProviders,
      ...(questionId ? { question: [...batch!.questions, ...batch!.deferredQuestions].find(q => q.id === questionId), detail } : {}) });
  }); } catch (error) { return failure(error, request); }
}

export async function POST(request: NextRequest) {
  try {
    requireLocalRequest(request, true);
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw GeoError.coded('invalid_request');
    if (body.action === 'stop') {
      if (typeof body.projectId !== 'string' || typeof body.runId !== 'string' || !body.runId) throw GeoError.coded('invalid_request', 400, { reason: 'run_ids' });
      return withGeoProject(body.projectId, () => response({ run: requestResearchStop(currentGeoProject(), body.runId) }));
    }
    throw GeoError.coded('search_api_retired', 410);
  } catch (error) { return failure(error, request); }
}

function failure(error: unknown, request: NextRequest) {
  return routeErrorResponse(error, resolveRequestUiLanguage(request), 'research_request_failed');
}
