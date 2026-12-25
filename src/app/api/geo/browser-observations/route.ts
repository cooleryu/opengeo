import { NextRequest, NextResponse } from 'next/server';
import {
  agentCaptureMode,
  ingestAgentDeferredObservation,
  isAgentReviewRequest,
  submitAgentReview,
} from '@/lib/geo/agent-review';
import { BrowserCollectionError, getBrowserObservation, ingestBrowserObservation, requireBrowserCollectionRequest } from '@/lib/geo/browser-collection';
import { resolveRequestUiLanguage, routeErrorResponse } from '@/lib/geo/i18n-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 900;
const response = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: NextRequest) {
  try {
    requireBrowserCollectionRequest(request, true);
    const body = await request.text();
    if (Buffer.byteLength(body, 'utf8') > 2 * 1024 * 1024) throw BrowserCollectionError.coded('input_too_large', 413, { reason: 'capture' });
    const payload: unknown = JSON.parse(body);
    // Agent mode (explicit only): store evidence or accept a checked verdict with zero model calls.
    if (isAgentReviewRequest(payload)) return response(submitAgentReview(payload));
    const { mode, capture } = agentCaptureMode(payload);
    if (mode === 'agent_deferred') return response(await ingestAgentDeferredObservation(capture));
    return response(await ingestBrowserObservation(capture));
  } catch (error) { return failure(error, request); }
}

export function GET(request: NextRequest) {
  try {
    requireBrowserCollectionRequest(request);
    const projectId = request.nextUrl.searchParams.get('projectId');
    const captureId = request.nextUrl.searchParams.get('captureId');
    if (!projectId || !captureId) throw BrowserCollectionError.coded('invalid_request', 400, { reason: 'capture_ids' });
    return response(getBrowserObservation(projectId, captureId));
  } catch (error) { return failure(error, request); }
}

function failure(error: unknown, request: NextRequest) {
  return routeErrorResponse(error, resolveRequestUiLanguage(request), 'browser_observation_failed');
}
