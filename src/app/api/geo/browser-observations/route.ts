import { NextRequest, NextResponse } from 'next/server';
import { AgentApiError } from '@/lib/geo/agent-api';
import {
  agentCaptureMode,
  ingestAgentDeferredObservation,
  isAgentReviewRequest,
  submitAgentReview,
} from '@/lib/geo/agent-review';
import { BrowserCollectionError, getBrowserObservation, ingestBrowserObservation, requireBrowserCollectionRequest } from '@/lib/geo/browser-collection';
import type { GeoLanguage } from '@/lib/geo/i18n';
import { resolveRequestUiLanguage, serverErrorResponse } from '@/lib/geo/i18n-server';
import { GeoProjectError } from '@/lib/geo/projects';
import { ResearchStoreError } from '@/lib/geo/research-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 900;
const response = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: NextRequest) {
  const lang = resolveRequestUiLanguage(request);
  let agent = false;
  try {
    requireBrowserCollectionRequest(request, true);
    const body = await request.text();
    if (Buffer.byteLength(body, 'utf8') > 2 * 1024 * 1024) throw new BrowserCollectionError('浏览器采集超过 2 MiB，未入库。', 413);
    const payload: unknown = JSON.parse(body);
    // Agent mode (explicit only): store evidence or accept a checked verdict with zero model calls.
    if (isAgentReviewRequest(payload)) {
      agent = true;
      return response(submitAgentReview(payload));
    }
    const { mode, capture } = agentCaptureMode(payload);
    if (mode === 'agent_deferred') {
      agent = true;
      return response(await ingestAgentDeferredObservation(capture));
    }
    return response(await ingestBrowserObservation(capture));
  } catch (error) { return failure(error, lang, agent); }
}

export function GET(request: NextRequest) {
  try {
    requireBrowserCollectionRequest(request);
    const projectId = request.nextUrl.searchParams.get('projectId');
    const captureId = request.nextUrl.searchParams.get('captureId');
    if (!projectId || !captureId) throw new BrowserCollectionError('读取采集进度需要 projectId 和 captureId。');
    return response(getBrowserObservation(projectId, captureId));
  } catch (error) { return failure(error, resolveRequestUiLanguage(request), false); }
}

function failure(error: unknown, lang: GeoLanguage, agent: boolean) {
  if (error instanceof AgentApiError || (agent && error instanceof GeoProjectError)) return serverErrorResponse(error, lang);
  if (error instanceof BrowserCollectionError || error instanceof GeoProjectError || error instanceof ResearchStoreError) return response({ error: error.message }, error.status);
  return response({ error: error instanceof SyntaxError ? '请求不是有效的 JSON。' : '浏览器采集未完成；已保存的原文保留，请检查采集进度。' }, error instanceof SyntaxError ? 400 : 500);
}
