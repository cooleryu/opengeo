import { NextRequest, NextResponse } from 'next/server';
import { resolveRequestUiLanguage, routeErrorResponse } from '@/lib/geo/i18n-server';
import { requireLocalRequest } from '@/lib/geo/local-request';
import { resolveGeoProject } from '@/lib/geo/projects';
import { checkProjectRobotsTxt } from '@/lib/geo/robots-check';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    requireLocalRequest(request);
    const projectId = resolveGeoProject(
      request.nextUrl.searchParams.get('project') || undefined,
    );
    const check = await checkProjectRobotsTxt(projectId);
    return NextResponse.json(
      { check },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return routeErrorResponse(error, resolveRequestUiLanguage(request), 'robots_check_failed');
  }
}
