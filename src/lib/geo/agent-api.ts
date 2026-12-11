import type { ServerErrorParams } from './i18n-server';

/**
 * Coded error for the agent-facing endpoints. `buildServerErrorPayload` localizes `error`
 * from `code` (existing en/zh pairs) and passes the precise English `detail` through.
 */
export class AgentApiError extends Error {
  constructor(
    public code: string,
    public status = 400,
    public detail?: string,
    public params?: ServerErrorParams,
  ) {
    super(detail ?? code);
    this.name = 'AgentApiError';
  }
}

export type AgentView = 'overview' | 'missed' | 'competitors';

const VIEW_PAGES: Record<AgentView, string> = {
  overview: 'overview',
  missed: 'question-plan',
  competitors: 'competitor',
};

/** Canonical deep link into the local UI for the same data the agent just read or wrote. */
export function agentOpenUrl(projectId: string, view: AgentView = 'overview'): string {
  return `/?project=${encodeURIComponent(projectId)}&view=${VIEW_PAGES[view]}`;
}

/** First failing field of a Zod error, as a short English hint for `detail`. */
export function zodIssueDetail(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  const issue = error.issues[0];
  const field = issue?.path.map(String).join('.') || 'body';
  return `${field}: ${issue?.message ?? 'invalid value'}`;
}
