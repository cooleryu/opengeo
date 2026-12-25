'use client';

import Link from 'next/link';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft, ArrowRight, BookOpen, Check, ChevronDown, CircleAlert, Copy,
  Github, Globe2, Loader2, PencilLine, Plus, Sparkles, Terminal, X,
} from 'lucide-react';
import type { GeoConnectionSettings } from '@/lib/geo/connection-settings-types';
import type { GeoProject } from '@/lib/geo/types';
import type { QuestionGenerationJob } from '@/lib/geo/question-types';
import { deriveProjectNameFromUrl, inferProjectEntryKind, type OnboardingRecord } from '@/lib/geo/project-onboarding-types';
import BackgroundPreparationStatus from './BackgroundPreparationStatus';
import { CompanionLinks, REMOTE_MCP_ENDPOINT } from './CompanionLinks';
import DevI18nLeakHighlighter from './DevI18nLeakHighlighter';
import ModelSettingsCard from './ModelSettingsCard';
import OpenGeoBrandMark from './OpenGeoBrandMark';
import { UiLanguageProvider, UiLanguageToggle, useUiLanguage } from './UiLanguageContext';
import './project-onboarding.css';

type ProjectResponse = {
  project: GeoProject;
  onboarding: OnboardingRecord | null;
  questionGeneration?: QuestionGenerationJob | null;
  openUrl?: string;
};

const SKILL_INSTALL_CMD = 'npx skills add cooleryu/opengeo';

function CapabilityText({ text }: { text: string }) {
  const cnSeparator = text.indexOf('：');
  const enSeparator = cnSeparator > 0 ? -1 : text.indexOf(': ');
  const separator = cnSeparator > 0 ? cnSeparator : enSeparator;
  if (separator <= 0) return <>{text}</>;
  const divider = cnSeparator > 0 ? '：' : ': ';
  return <><strong>{text.slice(0, separator)}</strong>{divider}{text.slice(separator + divider.length)}</>;
}

function ProjectOnboardingPageInner() {
  const { uiLanguage, t } = useUiLanguage();
  const isEn = uiLanguage === 'en';
  const [url, setUrl] = useState('');
  const [productName, setProductName] = useState('');
  const [positioning, setPositioning] = useState('');
  const [targetLanguage, setTargetLanguage] = useState<'en' | 'zh'>('en');
  const [modeChoice, setModeChoice] = useState<'manual' | 'ai' | null>(null);
  const [copiedText, setCopiedText] = useState('');
  const [notes, setNotes] = useState('');
  const [projectId, setProjectId] = useState('');
  const [result, setResult] = useState<ProjectResponse | null>(null);
  const [matchedExisting, setMatchedExisting] = useState(false);
  const [hasProjects, setHasProjects] = useState(false);
  const [settingsData, setSettingsData] = useState<GeoConnectionSettings | null>(null);
  const [showModelSetup, setShowModelSetup] = useState(false);
  const [autoAnalyzeOnSave, setAutoAnalyzeOnSave] = useState(false);
  const modelGateRef = useRef<HTMLDivElement>(null);
  const copyResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [pendingRevision, setPendingRevision] = useState('');
  const [revisionError, setRevisionError] = useState('');
  const revisionRequest = useRef({ id: '', feedback: '' });
  const revisionSubmitting = useRef(false);
  const requestId = useRef('');
  const submittedInput = useRef('');
  const inferredKind = inferProjectEntryKind(url);
  const derivedName = deriveProjectNameFromUrl(url);
  const record = result?.onboarding;
  const working = Boolean(record && ['queued', 'reading', 'analyzing'].includes(record.status));
  const ready = record?.status === 'ready';
  const questionGeneration = result?.questionGeneration;
  const analysis = record?.analysis;
  const analysisLang = record?.outputLanguage || (analysis?.summary && /[\p{Script=Han}]/u.test(analysis.summary) ? 'zh' : 'en');
  const revising = busy || Boolean(pendingRevision && working);
  const revisionFailed = record?.status === 'failed' && Boolean(record.revision);
  const modelConfigured = settingsData ? Boolean(settingsData.modelConfigured ?? settingsData.model.configured) : null;
  const activeMode: 'manual' | 'ai' = modeChoice ?? (modelConfigured === true ? 'ai' : 'manual');

  useEffect(() => () => { if (copyResetTimer.current) clearTimeout(copyResetTimer.current); }, []);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams(window.location.search);
    const id = params.get('project') || '';
    if (params.get('next') === 'questions' && params.get('revision')) {
      setPendingRevision(params.get('revision')!);
      setConfirmOpen(true);
    }
    void Promise.all([
      fetch('/api/geo/projects', { cache: 'no-store' }).then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error || (isEn ? 'Could not load projects right now.' : '暂时无法读取项目。'));
        return payload as { hasProjects: boolean };
      }),
      fetch('/api/geo/settings', { cache: 'no-store' })
        .then(async (response) => (response.ok ? ((await response.json()) as GeoConnectionSettings) : null))
        .catch(() => null),
    ])
      .then(([projectsPayload, loadedSettings]) => {
        if (!active) return;
        setHasProjects(projectsPayload.hasProjects);
        if (loadedSettings) setSettingsData(loadedSettings);
        setProjectId(id);
        if (!id) setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : isEn ? 'Could not load projects right now.' : '暂时无法读取项目。');
        setLoading(false);
      });
    return () => { active = false; };
  }, [isEn]);

  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const response = await fetch(`/api/geo/projects?project=${encodeURIComponent(projectId)}`, {
          cache: 'no-store', signal: controller.signal,
        });
        const payload: ProjectResponse & { error?: string; code?: string } = await response.json();
        if (!response.ok) throw new Error(payload.error || (isEn ? 'Could not load progress right now.' : '暂时无法读取进度。'));
        if (controller.signal.aborted) return;
        setResult(payload);
        setError('');
        setErrorCode('');
        setLoading(false);
        const continuation = new URLSearchParams(window.location.search);
        const requestedRevision = continuation.get('revision');
        if (
          !revisionSubmitting.current && continuation.get('next') === 'questions' && requestedRevision &&
          payload.onboarding?.status === 'ready' && payload.onboarding.revision?.id !== requestedRevision
        ) {
          setPendingRevision('');
          setRevisionError(
            isEn
              ? 'Could not find the saved record from your last update. Please add your note again or continue.'
              : '未找到上次修改的保存记录。请重新补充，或直接继续。',
          );
          window.history.replaceState(null, '', `/new?project=${encodeURIComponent(projectId)}`);
        }
        if (
          (payload.onboarding && ['queued', 'reading', 'analyzing'].includes(payload.onboarding.status)) ||
          (payload.questionGeneration && ['queued', 'running'].includes(payload.questionGeneration.status))
        ) {
          timer = setTimeout(poll, 2000);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : isEn ? 'Could not load progress right now.' : '暂时无法读取进度。');
          setLoading(false);
        }
      }
    };
    void poll();
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [projectId, refreshKey, isEn]);

  useEffect(() => {
    const restorePage = (event: PageTransitionEvent) => { if (event.persisted) setRefreshKey((key) => key + 1); };
    const refreshVisiblePage = () => { if (document.visibilityState === 'visible') setRefreshKey((key) => key + 1); };
    window.addEventListener('pageshow', restorePage);
    document.addEventListener('visibilitychange', refreshVisiblePage);
    return () => {
      window.removeEventListener('pageshow', restorePage);
      document.removeEventListener('visibilitychange', refreshVisiblePage);
    };
  }, []);

  useEffect(() => {
    const revision = record?.revision;
    if (!pendingRevision || revision?.id !== pendingRevision) return;
    revisionRequest.current = { id: revision.id, feedback: revision.feedback };
    setFeedback(revision.feedback);
    if (record?.status === 'ready' && revision.completedAt) {
      window.location.assign(`/?view=overview&project=${encodeURIComponent(projectId)}`);
    }
  }, [record, pendingRevision, projectId]);

  const continueToQuestions = async () => {
    if (revisionSubmitting.current || revising) return;
    const correction = feedback.trim();
    if (!correction) {
      if (!ready || pendingRevision) return;
      window.location.assign(`/?view=overview&project=${encodeURIComponent(projectId)}`);
      return;
    }
    if (revisionRequest.current.feedback !== correction) {
      revisionRequest.current = { id: crypto.randomUUID(), feedback: correction };
    }
    const id = revisionRequest.current.id;
    const retry = revisionFailed && record?.revision?.id === id;
    revisionSubmitting.current = true;
    setBusy(true);
    setRevisionError('');
    setPendingRevision(id);
    window.history.replaceState(
      null, '', `/new?project=${encodeURIComponent(projectId)}&revision=${encodeURIComponent(id)}&next=questions`,
    );
    try {
      const response = await fetch('/api/geo/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          retry
            ? { action: 'retry', projectId, requestId: id, uiLanguage }
            : { action: 'revise', projectId, feedback: correction, requestId: id, uiLanguage },
        ),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || (uiLanguage === 'en' ? 'Update could not be saved. Please try again.' : '修改还没有保存，请重试。'));
      }
      setResult(payload);
    } catch (err) {
      setRevisionError(
        err instanceof Error ? err.message : uiLanguage === 'en' ? 'Update could not be saved. Please try again.' : '修改还没有保存，请重试。',
      );
    } finally {
      revisionSubmitting.current = false;
      setBusy(false);
      setRefreshKey((key) => key + 1);
    }
  };

  const copyAgentText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedText(text);
      if (copyResetTimer.current) clearTimeout(copyResetTimer.current);
      copyResetTimer.current = setTimeout(() => setCopiedText(''), 2000);
    } catch { /* Ignore clipboard failures in restricted webviews. */ }
  };

  const revealModelSetup = () => {
    setShowModelSetup(true);
    setAutoAnalyzeOnSave(true);
    requestAnimationFrame(() => modelGateRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
  };

  const create = async (retry = false, skipModelGate = false) => {
    if (busy) return;
    const isManual = !retry && activeMode === 'manual' && !skipModelGate;
    if (isManual) {
      const trimmedPos = positioning.trim();
      const words = (trimmedPos.match(/\S+/g) ?? []).length;
      if (trimmedPos.length < 5 || words > 100) {
        setError(
          trimmedPos.length < 5
            ? isEn ? 'Please write at least 5 characters of positioning so buyer questions stay grounded.' : '请填写至少 5 个字的产品定位，以便准备贴合的买家问题。'
            : isEn ? 'Keep positioning to 1 or 2 sentences (at most 100 words).' : '产品定位请控制在 1 到 2 句话（不超过 100 个词）。',
        );
        setErrorCode('invalid_request');
        return;
      }
    } else if (!retry && !skipModelGate && modelConfigured === false) {
      setError('');
      setErrorCode('');
      revealModelSetup();
      return;
    }

    setBusy(true);
    setError('');
    setErrorCode('');
    setMatchedExisting(false);
    const detectedKind = inferProjectEntryKind(url);
    const trimmedName = productName.trim();
    const key = isManual
      ? JSON.stringify({ mode: 'manual', url: url.trim(), name: trimmedName, positioning: positioning.trim(), targetLanguage })
      : JSON.stringify({ mode: 'ai', kind: detectedKind, url: url.trim(), notes: notes.trim(), targetLanguage });
    if (!requestId.current || submittedInput.current !== key) {
      requestId.current = crypto.randomUUID();
      submittedInput.current = key;
    }
    const reqBody = retry
      ? { action: 'retry', projectId, uiLanguage }
      : isManual
        ? {
            action: 'create_manual_project', url: url.trim(), ...(trimmedName ? { name: trimmedName } : {}),
            positioning: positioning.trim(), targetLanguage, uiLanguage, requestId: requestId.current,
          }
        : { kind: detectedKind, targetLanguage, uiLanguage, url: url.trim(), notes: notes.trim(), requestId: requestId.current };
    try {
      const response = await fetch('/api/geo/projects', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reqBody),
      });
      const payload: ProjectResponse & { error?: string; code?: string } = await response.json();
      if (!response.ok) {
        if (typeof payload.code === 'string') {
          setErrorCode(payload.code);
          if (payload.code === 'model_not_configured' && !retry && !isManual) {
            revealModelSetup();
            setBusy(false);
            return;
          }
        }
        throw new Error(payload.error || (uiLanguage === 'en' ? 'Could not create project. Please try again.' : '项目暂时未能创建，请重试。'));
      }
      setHasProjects(true);
      if (isManual) {
        window.location.assign(payload.openUrl || `/?view=question-plan&project=${encodeURIComponent(payload.project.id)}`);
        return;
      }
      setMatchedExisting(!retry && response.status === 200);
      setResult(payload);
      setProjectId(payload.project.id);
      window.history.replaceState(null, '', `/new?project=${encodeURIComponent(payload.project.id)}`);
      setRefreshKey((key) => key + 1);
      setBusy(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : uiLanguage === 'en' ? 'Request failed. Please try again.' : '操作未完成，请重试。');
      setBusy(false);
    }
  };

  const projectLink = (view: string) => `/?view=${view}&project=${encodeURIComponent(projectId)}`;
  const stage = result ? (ready ? 2 : 1) : 0;

  return (
    <div className="og-onboarding">
      <header className="og-onboarding-topbar">
        <Link className="og-onboarding-brand" href="/"><OpenGeoBrandMark size={30} />OpenGEO</Link>
        <div className="og-onboarding-topbar-right">
          <UiLanguageToggle disabled={busy} />
          {hasProjects && (
            <Link className="og-onboarding-back" href={projectId ? projectLink('overview') : '/'}>
              <ArrowLeft size={15} />{t('onboarding.back')}
            </Link>
          )}
        </div>
      </header>
      <main className="og-onboarding-main">
        <ol className="og-onboarding-steps" aria-label={t('onboarding.step1')}>
          {[t('onboarding.step1'), t('onboarding.step2'), t('onboarding.step3')].map((label, index) => (
            <li key={label} className={index === stage ? 'current' : index < stage ? 'done' : ''} aria-current={index === stage ? 'step' : undefined}>
              <span>{index < stage ? <Check size={13} /> : index + 1}</span>{label}
            </li>
          ))}
        </ol>
        {loading ? (
          <div className="og-onboarding-loading" role="status">
            <Loader2 className="onboarding-spin" />{t('onboarding.loading')}
          </div>
        ) : !result && !projectId ? (
          <>
            <div className="og-onboarding-intro">
              <span className="og-onboarding-eyebrow">{t('onboarding.eyebrow')}</span>
              <h1>{t('onboarding.heading')}</h1>
              <p>
                {isEn
                  ? 'Use your coding agent with zero API key, or add your site below to start tracking ChatGPT and Google AI answers locally.'
                  : '用你的编程助手免 API Key 一键驱动，或在下方填写网址直接在本地跟进 ChatGPT 与 Google AI 真实回答。'}
              </p>
            </div>

            <section className="og-onboarding-agent-strip" aria-label={isEn ? 'Coding agent quickstart' : '编程助手免密钥快速入口'}>
              <div className="og-onboarding-agent-strip-head">
                <span className="og-onboarding-agent-pill">
                  <Terminal size={13} aria-hidden="true" />
                  {isEn ? 'Recommended · Zero API Key' : '推荐 · 免配置 API Key'}
                </span>
                <span className="og-onboarding-agent-hosts">Claude Code · Codex · Cursor · Antigravity</span>
              </div>
              <p className="og-onboarding-agent-desc">
                {isEn
                  ? 'Install the skill once and ask your coding agent to check your site. It creates the project, proposes buyer prompts, and syncs live captures into this dashboard automatically.'
                  : '安装一次技能插件后，直接让编程助手检查你的网站。它会自动建好项目、拟定买家问题，并把实测结果同步到这个本地看板。'}
              </p>
              <div className="og-onboarding-agent-cmds">
                {[
                  { label: isEn ? 'Skill' : '技能插件', text: SKILL_INSTALL_CMD },
                  { label: isEn ? 'Remote MCP' : '远程 MCP', text: REMOTE_MCP_ENDPOINT },
                ].map(({ label, text }) => (
                  <div className="og-onboarding-agent-cmd" key={text}>
                    <span>{label}</span>
                    <code>{text}</code>
                    <button
                      type="button"
                      aria-label={isEn ? `Copy ${label}` : `复制${label}`}
                      onClick={() => void copyAgentText(text)}
                      className="og-onboarding-copy-btn"
                    >
                      {copiedText === text ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                      {copiedText === text ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy' : '复制')}
                    </button>
                  </div>
                ))}
              </div>
              <CompanionLinks className="og-onboarding-companion-links" />
            </section>

            <form
              className="og-onboarding-form"
              action="/api/geo/projects"
              method="POST"
              onSubmit={(event) => { event.preventDefault(); void create(); }}
            >
              <div className="og-onboarding-lang-inline">
                <span className="og-onboarding-field is-inline">{t('onboarding.uiLangPrompt')}</span>
                <UiLanguageToggle disabled={busy} />
              </div>

              {modelConfigured === true && (
                <div className="og-onboarding-mode-switch" role="group" aria-label={isEn ? 'Project setup mode' : '建项方式'}>
                  <button
                    type="button" aria-pressed={activeMode === 'ai'} disabled={busy}
                    onClick={() => { setModeChoice('ai'); setError(''); setErrorCode(''); }}
                  >
                    <Sparkles size={14} aria-hidden="true" />
                    {isEn ? 'Auto-analyze site & suggest 8 questions' : 'AI 自动读站并生成 8 道问题'}
                  </button>
                  <button
                    type="button" aria-pressed={activeMode === 'manual'} disabled={busy}
                    onClick={() => { setModeChoice('manual'); setError(''); setErrorCode(''); }}
                  >
                    <PencilLine size={14} aria-hidden="true" />
                    {isEn ? 'Manual setup (no model call)' : '手动填写建项（免调模型）'}
                  </button>
                </div>
              )}

              <label className="og-onboarding-field" htmlFor="project-entry-url">
                {t('onboarding.unifiedUrlLabel')}
                {url.trim() && <span>{inferredKind === 'repository' ? t('onboarding.typeRepoTitle') : t('onboarding.typeProductTitle')}</span>}
              </label>
              <div className="og-onboarding-url">
                {url.trim() && inferredKind === 'repository' ? <Github size={19} aria-hidden="true" /> : <Globe2 size={19} aria-hidden="true" />}
                <input
                  id="project-entry-url" name="url" type="url" required maxLength={2048}
                  placeholder={t('onboarding.unifiedUrlPlaceholder')}
                  value={url}
                  onChange={(event) => { setUrl(event.target.value); if (error) setError(''); }}
                  disabled={busy} autoComplete="url" autoCorrect="off" autoCapitalize="none" spellCheck={false}
                  aria-describedby={error ? 'onboarding-error' : undefined}
                />
              </div>

              {activeMode === 'manual' ? (
                <>
                  <label className="og-onboarding-field" htmlFor="project-entry-name">
                    {isEn ? 'Product name' : '产品名称'}
                    <span>
                      {derivedName && !productName.trim()
                        ? isEn ? `Auto: ${derivedName}` : `自动提取：${derivedName}`
                        : t('onboarding.optional')}
                    </span>
                  </label>
                  <input
                    id="project-entry-name" name="name" type="text" className="og-onboarding-text-input" maxLength={120}
                    placeholder={derivedName || (isEn ? 'Auto-filled from URL if left blank' : '留空将根据网址自动提取')}
                    value={productName}
                    onChange={(event) => { setProductName(event.target.value); if (error) setError(''); }}
                    disabled={busy}
                  />

                  <label className="og-onboarding-field" htmlFor="project-entry-positioning">
                    {isEn ? '1 to 2 sentence positioning' : '1 到 2 句产品定位'}
                    <span>{isEn ? 'Required · 5+ chars' : '必填 · 至少 5 个字'}</span>
                  </label>
                  <textarea
                    id="project-entry-positioning" name="positioning" required minLength={5} maxLength={1000} rows={3}
                    placeholder={
                      isEn
                        ? 'Who uses your product, what problem it solves, and how it differs from alternatives.'
                        : '用一两句话写清目标用户、解决什么问题，以及与同类方案的核心区别。'
                    }
                    value={positioning}
                    onChange={(event) => { setPositioning(event.target.value); if (error) setError(''); }}
                    disabled={busy}
                  />
                </>
              ) : (
                <>
                  <label className="og-onboarding-field" htmlFor="project-entry-notes">
                    {t('onboarding.notesLabel')}<span>{t('onboarding.optional')}</span>
                  </label>
                  <textarea
                    id="project-entry-notes" name="notes" rows={3} maxLength={4000}
                    placeholder={t('onboarding.notesPlaceholder')}
                    value={notes} onChange={(event) => setNotes(event.target.value)} disabled={busy}
                  />
                </>
              )}

              <fieldset className="og-onboarding-lang-fieldset" disabled={busy}>
                <legend className="og-onboarding-field">{t('onboarding.targetLangLabel')}</legend>
                <div className="og-onboarding-radio-row">
                  <label className="og-onboarding-radio-card">
                    <input type="radio" name="targetLanguage" value="en" checked={targetLanguage === 'en'} onChange={() => setTargetLanguage('en')} />
                    <span>{t('onboarding.targetLangEn')}</span>
                  </label>
                  <label className="og-onboarding-radio-card">
                    <input type="radio" name="targetLanguage" value="zh" checked={targetLanguage === 'zh'} onChange={() => setTargetLanguage('zh')} />
                    <span>{t('onboarding.targetLangZh')}</span>
                  </label>
                </div>
              </fieldset>

              {error && (
                <p className="og-onboarding-error" id="onboarding-error" role="alert">
                  <CircleAlert size={16} />{error}
                  {errorCode === 'model_not_configured' && hasProjects && (
                    <Link href="/?view=settings#model">{isEn ? 'Open Settings' : '打开设置'}</Link>
                  )}
                </p>
              )}

              <div className="og-onboarding-form-footer">
                <p>
                  {activeMode === 'manual'
                    ? isEn ? 'Creates your local project right away with no API key, then opens Questions.' : '无需 API Key，直接在本地创建项目并打开问题列表。'
                    : modelConfigured === false && showModelSetup
                      ? isEn ? 'Save your API key below and analysis will start automatically.' : '在下方保存你的 API Key 后，系统会自动开始分析。'
                      : t('onboarding.footerHint')}
                </p>
                <button className="og-onboarding-primary" type="submit" disabled={busy}>
                  {busy ? (
                    <><Loader2 size={17} className="onboarding-spin" />{t('onboarding.creatingBtn')}</>
                  ) : (
                    <>
                      {activeMode === 'manual'
                        ? isEn ? 'Create Project & Add Questions' : '创建项目并添加问题'
                        : t('onboarding.submitBtn')}
                      <ArrowRight size={17} />
                    </>
                  )}
                </button>
              </div>
            </form>

            {modelConfigured === false && (
              <div className="og-onboarding-optional-ai">
                <button
                  type="button" className="og-onboarding-optional-ai-toggle"
                  aria-expanded={showModelSetup} aria-controls="onboarding-model-setup"
                  onClick={() => {
                    const nextOpen = !showModelSetup;
                    setShowModelSetup(nextOpen);
                    if (nextOpen) requestAnimationFrame(() => modelGateRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
                  }}
                >
                  <Sparkles size={15} aria-hidden="true" />
                  <span>
                    {isEn
                      ? 'Optional: Connect an AI model to auto-analyze your site and generate 8 buyer questions'
                      : '可选：连接 AI 模型以自动分析网站并生成 8 道买家问题'}
                  </span>
                  <ChevronDown size={16} aria-hidden="true" className={showModelSetup ? 'is-open' : ''} />
                </button>
                {showModelSetup && (
                  <div id="onboarding-model-setup" ref={modelGateRef} className="og-onboarding-model-gate">
                    <ModelSettingsCard
                      onboardingGate initialSettings={settingsData}
                      onSaved={(next) => {
                        setSettingsData(next);
                        if (Boolean(next.modelConfigured ?? next.model.configured)) {
                          setShowModelSetup(false);
                          setModeChoice('ai');
                          if (errorCode === 'model_not_configured') { setError(''); setErrorCode(''); }
                          if (autoAnalyzeOnSave && url.trim()) {
                            setAutoAnalyzeOnSave(false);
                            void create(false, true);
                          }
                        }
                      }}
                    />
                  </div>
                )}
              </div>
            )}
          </>
        ) : result ? (
          <>
            <div className="og-onboarding-intro">
              <span className="og-onboarding-eyebrow">{result.project.name}</span>
              <h1>
                {working
                  ? t('onboarding.stageWorkingTitle')
                  : ready
                    ? t('onboarding.stageReadyTitle')
                    : record?.status === 'failed' ? t('onboarding.stageFailedTitle') : t('onboarding.stageExistingTitle')}
              </h1>
              {matchedExisting && (
                <div className="og-onboarding-matched-badge" role="status">
                  <Check size={14} />{t('onboarding.matchedExistingBadge')}
                </div>
              )}
            </div>
            {working && (
              <section className="og-onboarding-progress" role="status" aria-live="polite">
                <div className="og-onboarding-progress-icon"><BookOpen size={30} /><span /></div>
                <h2>{record?.status === 'analyzing' ? t('onboarding.progressAnalyzingHeading') : t('onboarding.progressReadingHeading')}</h2>
                {record?.message && !(uiLanguage === 'en' && /[\p{Script=Han}]/u.test(record.message)) && <p>{record.message}</p>}
                <div className="og-onboarding-progress-stages">
                  <span className="done"><Check size={14} />{t('onboarding.progressSavedEntry')}</span>
                  <span className="active">
                    <Loader2 size={14} className="onboarding-spin" />
                    {record?.status === 'analyzing' ? t('onboarding.progressAiUnderstanding') : t('onboarding.progressReadingDocs')}
                  </span>
                  <span>{t('onboarding.progressNextQuestions')}</span>
                </div>
                <small>{t('onboarding.progressAutoHint')}</small>
              </section>
            )}
            {ready && analysis && (
              <section className="og-onboarding-understanding">
                <div className="og-onboarding-summary" lang={analysisLang}><p>{analysis.summary}</p></div>
                {analysis.audience && (
                  <div className="og-onboarding-audience">
                    <p><strong>{t('onboarding.audienceLabel')}</strong><span lang={analysisLang}>{analysis.audience}</span></p>
                  </div>
                )}
                {questionGeneration && (
                  <div className="og-onboarding-question-progress"><BackgroundPreparationStatus job={questionGeneration} /></div>
                )}
                <div className="og-onboarding-next">
                  <div className="og-onboarding-review-prompt">
                    {(!analysis.provenance || modelConfigured === true) && (
                      <button type="button" onClick={() => setConfirmOpen(true)}>
                        <PencilLine size={18} aria-hidden="true" />{t('onboarding.editUnderstandingBtn')}
                      </button>
                    )}
                    <p>
                      {analysis.provenance === 'manual'
                        ? isEn
                          ? 'Saved locally without calling an AI model. Add or confirm buyer questions next.'
                          : '已在本地保存定位（未调用模型），下一步添加或确认买家问题。'
                        : t('onboarding.publicEvidenceNote')}
                    </p>
                  </div>
                  <div className="og-onboarding-ready-actions">
                    {analysis.provenance && (
                      <a className="og-onboarding-secondary-link" href={projectLink('overview')}>{t('onboarding.goOverview')}</a>
                    )}
                    <a className="og-onboarding-primary" href={analysis.provenance ? projectLink('question-plan') : projectLink('overview')}>
                      {analysis.provenance ? (isEn ? 'Manage Buyer Questions' : '管理买家问题') : t('onboarding.goOverview')}
                      <ArrowRight size={17} />
                    </a>
                  </div>
                </div>
                {analysis.capabilities.length > 0 && (
                  <>
                    <h2>{t('onboarding.capabilitiesHeading')}</h2>
                    <ul className="og-onboarding-capabilities" lang={analysisLang}>
                      {analysis.capabilities.slice(0, 3).map((item, index) => <li key={index}><CapabilityText text={item} /></li>)}
                    </ul>
                  </>
                )}
                {analysis.capabilities.length > 3 && (
                  <details>
                    <summary>{t('onboarding.moreCapabilities', { count: analysis.capabilities.length - 3 })}</summary>
                    <ul className="og-onboarding-capabilities" lang={analysisLang}>
                      {analysis.capabilities.slice(3).map((item, index) => <li key={index}><CapabilityText text={item} /></li>)}
                    </ul>
                  </details>
                )}
              </section>
            )}
            {record?.status === 'failed' && (
              <section className="og-onboarding-failed">
                <CircleAlert size={30} />
                <h2>{uiLanguage === 'en' && /[\p{Script=Han}]/u.test(record.message) ? t('onboarding.stageFailedTitle') : record.message}</h2>
                {record.error && record.error !== record.message && <p>{record.error}</p>}
                <div className="og-onboarding-failed-actions">
                  <button
                    className="og-onboarding-primary"
                    onClick={() => {
                      if (record.revision) {
                        revisionRequest.current = { id: record.revision.id, feedback: record.revision.feedback };
                        setFeedback(record.revision.feedback);
                        setPendingRevision(record.revision.id);
                        setConfirmOpen(true);
                      } else void create(true);
                    }}
                    disabled={busy}
                  >
                    {busy ? t('onboarding.retryingBtn') : t('onboarding.retryBtn')}
                  </button>
                  <a href={`${projectLink('settings')}#model`}>
                    {record.errorCode === 'model_not_configured' ? (isEn ? 'Open Settings' : '打开设置') : t('onboarding.checkSettingsLink')}
                    <ArrowRight size={15} />
                  </a>
                  <a className="og-onboarding-start-over" href="/new"><ArrowLeft size={14} />{t('onboarding.startOverLink')}</a>
                </div>
                <p className="og-onboarding-note">{record.revision ? t('onboarding.failedRevisionNote') : t('onboarding.failedInitialNote')}</p>
              </section>
            )}
            {!record && (
              <section className="og-onboarding-understanding">
                <p>{t('onboarding.existingReuseNote')}</p>
                <a className="og-onboarding-primary" href={projectLink('overview')}>
                  {t('onboarding.goOverview')}<ArrowRight size={17} />
                </a>
              </section>
            )}
            <div className="og-onboarding-saved-entry">
              <Globe2 size={16} />
              <a href={record?.url || result.project.repositoryUrl || result.project.siteUrl} target="_blank" rel="noreferrer">
                {record?.url || result.project.repositoryUrl || result.project.siteUrl}
              </a>
              {ready && (
                <>
                  <span aria-hidden="true">·</span>
                  <a className="og-onboarding-start-over" href="/new"><ArrowLeft size={13} />{t('onboarding.startOverLink')}</a>
                </>
              )}
            </div>
            {error && (
              <div className="og-onboarding-error" role="alert">
                {error}
                <button onClick={() => setRefreshKey((key) => key + 1)}>{t('onboarding.reloadProgressBtn')}</button>
              </div>
            )}
          </>
        ) : (
          <section className="og-onboarding-failed">
            <p role="alert">{error || t('onboarding.loading')}</p>
            <button onClick={() => setRefreshKey((key) => key + 1)}>{t('onboarding.reloadProgressBtn')}</button>
            <a href="/new"><Plus size={16} />{t('onboarding.reAddEntryLink')}</a>
          </section>
        )}
      </main>
      <Dialog open={confirmOpen} onClose={() => { if (!revising) setConfirmOpen(false); }} className="og-onboarding-confirm">
        <div className="og-onboarding-confirm-backdrop" aria-hidden="true" />
        <div className="og-onboarding-confirm-position">
          <DialogPanel className="og-onboarding-confirm-panel">
            <button className="og-onboarding-confirm-close" aria-label={t('onboarding.dialogCloseAria')} disabled={revising} onClick={() => setConfirmOpen(false)}>
              <X size={20} />
            </button>
            <DialogTitle>{revising ? t('onboarding.dialogTitleUpdating') : t('onboarding.dialogTitleEdit')}</DialogTitle>
            {revising ? (
              <div className="og-onboarding-revising" role="status" aria-live="polite">
                <div className="og-onboarding-revising-icon"><Loader2 size={28} className="onboarding-spin" /></div>
                <strong>{t('onboarding.dialogUpdatingStrong')}</strong>
                <p>{t('onboarding.dialogUpdatingHint')}</p>
              </div>
            ) : (
              <form onSubmit={(event) => { event.preventDefault(); void continueToQuestions(); }}>
                <p className="og-onboarding-confirm-hint">{t('onboarding.dialogHint')}</p>
                <label htmlFor="onboarding-correction">{t('onboarding.dialogFieldLabel')}</label>
                <textarea
                  id="onboarding-correction" value={feedback} onChange={(event) => setFeedback(event.target.value)}
                  maxLength={4000} rows={4} placeholder={t('onboarding.dialogPlaceholder')}
                />
                {(revisionError || revisionFailed) && (
                  <p className="og-onboarding-confirm-error" role="alert">{revisionError || t('onboarding.dialogRevisionFailed')}</p>
                )}
                <div className="og-onboarding-confirm-actions">
                  <button type="button" className="og-onboarding-confirm-cancel" onClick={() => setConfirmOpen(false)}>
                    {t('onboarding.dialogCancelBtn')}
                  </button>
                  <button type="submit" className="og-onboarding-primary" disabled={!feedback.trim()}>
                    {revisionFailed ? t('onboarding.dialogRetrySubmitBtn') : t('onboarding.dialogSubmitBtn')}
                    <ArrowRight size={17} />
                  </button>
                </div>
              </form>
            )}
            {error && (
              <div className="og-onboarding-confirm-error" role="alert">
                {error}
                <button onClick={() => setRefreshKey((key) => key + 1)}>{t('onboarding.reloadProgressBtn')}</button>
              </div>
            )}
          </DialogPanel>
        </div>
      </Dialog>
    </div>
  );
}

export default function ProjectOnboardingPage() {
  return (
    <UiLanguageProvider>
      <ProjectOnboardingPageInner />
      <DevI18nLeakHighlighter />
    </UiLanguageProvider>
  );
}
