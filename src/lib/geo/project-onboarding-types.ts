import { parseGitHubRepoUrl } from './source-identity';

export type ProjectEntryKind = 'repository' | 'store' | 'company' | 'creator';

/** Infers open-source repository vs company/product site directly from the pasted entry URL. */
export function inferProjectEntryKind(rawUrl: string): 'repository' | 'company' {
  const parsed = parseGitHubRepoUrl(rawUrl, { allowSubpaths: true, allowSchemeless: true });
  return parsed ? 'repository' : 'company';
}

const TWO_LABEL_TLDS = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'com.au',
  'com.cn',
  'org.cn',
  'net.cn',
  'co.jp',
  'co.kr',
  'com.br',
  'com.sg',
  'com.hk',
  'com.tw',
  'co.in',
]);

const SUBDOMAIN_PREFIXES = new Set([
  'www',
  'app',
  'docs',
  'get',
  'try',
  'use',
  'my',
  'go',
]);

/** Derives a clean default product or repository name from a website or GitHub URL. */
export function deriveProjectNameFromUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  const repo = parseGitHubRepoUrl(trimmed, {
    allowSubpaths: true,
    allowSchemeless: true,
  });
  if (repo?.repo) return repo.repo;
  try {
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const parsed = new URL(candidate);
    const host = parsed.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .replace(/^www\./i, '');
    if (!host) return '';
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return host;
    const labels = host.split('.').filter(Boolean);
    if (labels.length <= 1) return host;
    const lastTwo =
      `${labels[labels.length - 2]}.${labels[labels.length - 1]}`.toLowerCase();
    const tldCount =
      labels.length >= 3 && TWO_LABEL_TLDS.has(lastTwo) ? 2 : 1;
    const domainIdx = Math.max(0, labels.length - 1 - tldCount);
    let stem = labels[domainIdx];
    if (
      domainIdx > 0 &&
      !SUBDOMAIN_PREFIXES.has(labels[0].toLowerCase()) &&
      stem.length <= 2
    ) {
      stem = labels[0];
    }
    return /^[a-z][a-z0-9-]*$/.test(stem)
      ? `${stem[0].toUpperCase()}${stem.slice(1)}`
      : stem;
  } catch {
    return '';
  }
}

export interface OnboardingAnalysis {
  summary: string;
  audience: string;
  capabilities: string[];
  unknowns: string[];
  sources?: { title: string; url: string }[];
  /**
   * `agent`: positioning supplied by the user's own coding agent;
   * `manual`: entered directly in /new without calling an in-app model.
   */
  provenance?: 'agent' | 'manual';
}

export interface OnboardingRevision {
  id: string;
  feedback: string;
  createdAt: string;
  completedAt?: string;
  previousAnalysis: OnboardingAnalysis;
}

export interface OnboardingRecord {
  projectId: string;
  kind: ProjectEntryKind;
  url: string;
  notes: string;
  targetLanguage?: 'en' | 'zh';
  uiLanguage?: 'en' | 'zh';
  status: 'queued' | 'reading' | 'analyzing' | 'ready' | 'failed';
  message: string;
  messageCode?: string;
  messageParams?: Record<string, string | number>;
  createdAt: string;
  updatedAt: string;
  analysis?: OnboardingAnalysis;
  readLimitations?: string[];
  sourceReads?: { title: string; url: string; readAt: string }[];
  revision?: OnboardingRevision;
  revisionHistory?: OnboardingRevision[];
  error?: string;
  errorCode?: string;
  errorParams?: Record<string, string | number>;
  outputLanguage?: 'en' | 'zh';
}
