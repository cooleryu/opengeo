import { NextRequest, NextResponse } from 'next/server';
import { GeoSettingsError, getGeoConnectionSettings, saveGeoConnectionSettings } from '@/lib/geo/connection-settings';
import { resolveRequestUiLanguage, serverErrorResponse } from '@/lib/geo/i18n-server';
import { requireLocalRequest } from '@/lib/geo/local-request';
import { getGeoModelSettings } from '@/lib/geo/planner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };

export async function GET(request: NextRequest) {
  const lang = resolveRequestUiLanguage(request);
  try {
    requireLocalRequest(request);
    return NextResponse.json(
      { ...getGeoConnectionSettings(), modelConfigured: getGeoModelSettings().modelConfigured },
      { headers },
    );
  } catch (error) {
    return serverErrorResponse(error, lang);
  }
}

export async function PUT(request: NextRequest) {
  const lang = resolveRequestUiLanguage(request);
  try {
    requireLocalRequest(request, true);
    const body = await request.text();
    if (body.length > 16_384) {
      throw new GeoSettingsError('input_too_large', 400);
    }
    const saved = saveGeoConnectionSettings(JSON.parse(body));
    return NextResponse.json(
      { ...saved, modelConfigured: getGeoModelSettings().modelConfigured },
      { headers },
    );
  } catch (error) {
    return serverErrorResponse(error, lang);
  }
}
