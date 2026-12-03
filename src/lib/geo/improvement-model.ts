import { getGeoModelConnection, loadGeoModel, type GeoStructuredModel } from './connection-settings';

export function improvementModelSettings(
  api: Pick<ReturnType<typeof getGeoModelConnection>, 'configured' | 'model'> = getGeoModelConnection(),
) {
  return { modelConfigured: api.configured, modelName: api.configured ? api.model : null };
}

/** Improvements use the analysis model saved in Settings, and stop before any call without one. */
export async function loadImprovementModel(dependencies = {
  settings: improvementModelSettings,
  api: loadGeoModel,
}): Promise<GeoStructuredModel> {
  if (!dependencies.settings().modelConfigured) throw new Error('请先在设置中连接分析模型。');
  return dependencies.api();
}
