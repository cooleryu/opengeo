import { NextRequest, NextResponse } from 'next/server';
import { readAgentView } from '@/lib/geo/agent-read';
import { resolveRequestUiLanguage, serverErrorResponse } from '@/lib/geo/i18n-server';
import { requireLocalRequest } from '@/lib/geo/local-request';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Bounded, read-only agent projections: GET /api/geo/read?project=<id>&view=overview|missed|competitors */
export function GET(request: NextRequest) {
  const lang = resolveRequestUiLanguage(request);
  try {
    requireLocalRequest(request, false);
    const params = request.nextUrl.searchParams;
    const body = readAgentView({
      project: params.get('project'),
      view: params.get('view'),
      language: params.get('language'),
      limit: params.get('limit'),
    });
    return NextResponse.json(body, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return serverErrorResponse(error, lang);
  }
}
