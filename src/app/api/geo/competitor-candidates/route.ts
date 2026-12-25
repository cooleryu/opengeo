import { NextRequest, NextResponse } from 'next/server';
import {
  analyzeCompetitorCandidates,
  auditCompetitorCandidateCitations,
  getCompetitorCandidates,
  updateCompetitorCandidate,
} from '@/lib/geo/competitor-candidates';
import { resolveRequestUiLanguage, routeErrorResponse } from '@/lib/geo/i18n-server';
import { requireLocalRequest } from '@/lib/geo/local-request';
import { withGeoProject } from '@/lib/geo/projects';
import { isResearchEngine } from '@/lib/geo/research-engines';
import { GeoError } from '@/lib/geo/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function scope(language: unknown, engine: unknown) {
  if (language != null && language !== 'zh' && language !== 'en')
    throw GeoError.coded('invalid_request', 400, { reason: 'language_scope' });
  if (engine != null && engine !== 'all' && !isResearchEngine(engine))
    throw GeoError.coded('invalid_request', 400, { reason: 'engine_scope' });
  return {
    language: language === 'en' ? 'en' as const : 'zh' as const,
    engine: isResearchEngine(engine) ? engine : 'all' as const,
  };
}

function failure(error: unknown, request: NextRequest) {
  return routeErrorResponse(error, resolveRequestUiLanguage(request), 'competitor_candidates_failed');
}

export async function GET(request: NextRequest) {
  try {
    requireLocalRequest(request);
    const params = request.nextUrl.searchParams;
    return withGeoProject(params.get('project'), () =>
      NextResponse.json(
        getCompetitorCandidates(
          params.get('batch') ?? undefined,
          params.get('candidate') ?? undefined,
          scope(params.get('language'), params.get('engine')),
        ),
        { headers: { 'Cache-Control': 'no-store' } },
      ),
    );
  } catch (error) {
    return failure(error, request);
  }
}

export async function POST(request: NextRequest) {
  try {
    requireLocalRequest(request, true);
    const body = await request.json();
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof body.projectId !== 'string'
    )
      throw GeoError.coded('invalid_request');
    if (body.force !== undefined && typeof body.force !== 'boolean')
      throw GeoError.coded('invalid_request', 400, { reason: 'retry_flag' });
    const requestedScope = scope(body.language, body.engine);
    return await withGeoProject(body.projectId, async () => {
      if (body.action === 'analyze')
        await analyzeCompetitorCandidates(body.batchId, { force: body.force });
      else if (body.action === 'audit-citations')
        await auditCompetitorCandidateCitations(body.batchId, { force: true });
      else updateCompetitorCandidate(body.action, body.candidateId, body.batchId);
      return NextResponse.json(
        getCompetitorCandidates(body.batchId, undefined, requestedScope),
        { headers: { 'Cache-Control': 'no-store' } },
      );
    });
  } catch (error) {
    return failure(error, request);
  }
}
