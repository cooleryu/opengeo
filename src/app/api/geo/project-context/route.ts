import { NextRequest, NextResponse } from 'next/server';
import { resolveRequestUiLanguage, routeErrorResponse, serverErrorResponse } from '@/lib/geo/i18n-server';
import { requireLocalRequest } from '@/lib/geo/local-request';
import {
  readProjectContext,
  synthesizeProjectContextMarkdown,
  writeProjectContext,
} from '@/lib/geo/project-context';
import { resolveGeoProject } from '@/lib/geo/projects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_CONTEXT_BYTES = 64 * 1024;
const HEADERS = { 'Cache-Control': 'no-store' };

export async function GET(request: NextRequest) {
  try {
    requireLocalRequest(request);
    const projectParam = request.nextUrl.searchParams.get('project');
    const projectId = resolveGeoProject(projectParam);
    const current = readProjectContext(projectId);
    const synthesizedMarkdown =
      current.source === 'synthesized'
        ? current.markdown
        : synthesizeProjectContextMarkdown(projectId);

    return NextResponse.json(
      {
        projectId,
        path: current.path,
        source: current.source,
        markdown: current.markdown,
        synthesizedMarkdown,
      },
      { headers: HEADERS },
    );
  } catch (error) {
    return routeErrorResponse(error, resolveRequestUiLanguage(request), 'project_context_read_failed');
  }
}

export async function PUT(request: NextRequest) {
  const lang = resolveRequestUiLanguage(request);
  try {
    requireLocalRequest(request, true);
    const body = (await request.json().catch(() => null)) as {
      project?: unknown;
      markdown?: unknown;
    } | null;

    if (!body || typeof body !== 'object') {
      return serverErrorResponse({ code: 'invalid_request', status: 400 }, lang);
    }

    const projectId = resolveGeoProject(
      typeof body.project === 'string' ? body.project : null,
    );
    const markdown = typeof body.markdown === 'string' ? body.markdown : '';
    if (!markdown.trim()) {
      return serverErrorResponse(
        { code: 'invalid_request', status: 400, params: { reason: 'project_context_empty' } },
        lang,
      );
    }
    if (Buffer.byteLength(markdown, 'utf8') > MAX_CONTEXT_BYTES) {
      return serverErrorResponse(
        { code: 'input_too_large', status: 400, params: { reason: 'project_context' } },
        lang,
      );
    }

    const savedPath = writeProjectContext(projectId, markdown);
    const current = readProjectContext(projectId);
    return NextResponse.json(
      {
        projectId,
        path: savedPath,
        source: current.source,
        markdown: current.markdown,
      },
      { headers: HEADERS },
    );
  } catch (error) {
    return routeErrorResponse(error, lang, 'project_context_save_failed');
  }
}
