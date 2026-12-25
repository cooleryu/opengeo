import { NextRequest, NextResponse } from 'next/server';
import { getCompetitorComparison, saveCompetitorTarget } from '@/lib/geo/competitors';
import { resolveRequestUiLanguage, routeErrorResponse } from '@/lib/geo/i18n-server';
import { requireLocalRequest } from '@/lib/geo/local-request';
import { withGeoProject } from '@/lib/geo/projects';
import { GeoError } from '@/lib/geo/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function failure(error: unknown, request: NextRequest) {
  return routeErrorResponse(error, resolveRequestUiLanguage(request), 'competitor_target_failed');
}

export async function GET(request: NextRequest) {
  try {
    requireLocalRequest(request);
    return withGeoProject(request.nextUrl.searchParams.get('project'), () =>
      NextResponse.json(
        getCompetitorComparison(
          request.nextUrl.searchParams.get('batch') ?? undefined,
        ),
        {
          headers: { 'Cache-Control': 'no-store' },
        },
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
    return withGeoProject(body.projectId, () => {
      // Validate the requested batch before changing the project's Target.
      if (body.batchId !== undefined) getCompetitorComparison(body.batchId);
      saveCompetitorTarget(body.target, body.batchId);
      return NextResponse.json(getCompetitorComparison(body.batchId), {
        headers: { 'Cache-Control': 'no-store' },
      });
    });
  } catch (error) {
    return failure(error, request);
  }
}
