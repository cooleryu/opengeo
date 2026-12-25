import { NextRequest, NextResponse } from 'next/server';
import { resolveRequestUiLanguage, routeErrorResponse } from '@/lib/geo/i18n-server';
import { requireLocalRequest } from '@/lib/geo/local-request';
import { getOverviewOrder, saveOverviewOrder } from '@/lib/geo/overview-order-store';
import { GeoError } from '@/lib/geo/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };

export function GET(request: NextRequest) {
  try {
    requireLocalRequest(request);
    return NextResponse.json(getOverviewOrder(request.nextUrl.searchParams.get('project')), { headers });
  } catch (error) { return failure(error, request); }
}

export async function POST(request: NextRequest) {
  try {
    requireLocalRequest(request, true);
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
      throw GeoError.coded('invalid_request', 400, { reason: 'json_required' });
    }
    const text = await request.text();
    if (Buffer.byteLength(text, 'utf8') > 1_048_576) throw GeoError.coded('input_too_large', 400, { reason: 'overview_order' });
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw GeoError.coded('invalid_request');
    return NextResponse.json(saveOverviewOrder(body.projectId, body.questionIds), { headers });
  } catch (error) { return failure(error, request); }
}

function failure(error: unknown, request: NextRequest) {
  return routeErrorResponse(error, resolveRequestUiLanguage(request), 'overview_order_failed');
}
