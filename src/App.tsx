import { Component, lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import {
  ArrowDownToLine, ArrowUp, ArrowUpRight, Box, Check, Code2, Columns2, Copy, Cloud, ClipboardList,
  FlaskConical, Folder, GitCompareArrows, History, LayoutTemplate, ListTodo, Menu,
  Monitor, PanelTop, RefreshCw, Smartphone, Sparkles, SplitSquareHorizontal, Square, Terminal, Trash2, X,
} from 'lucide-react';
import { Stage } from './agent';
import { errorText, t } from './copy';
import { PlanPhase } from './projectPlan';
import { PLAN_MAX_PROMPT_LENGTH } from './planProtocol';
import { PreviewPane } from './PreviewPane';
import { PublishButton } from './PublishButton';
import { PublicWorks } from './PublicWorks';
import { CloudErrorCode, CloudSyncStatus } from './cloudWorkspace';
import { standaloneHtml } from './preview';
import type { DataValue } from './preview';
import { readComposerSettings, StorageError, type Project, type Version } from './storage';
import { ComposerMode, Direction, ProjectKind, RunStatus } from './types';
import type { Candidate, ComposerSettings, Metrics } from './types';
import { useWorkspace } from './useWorkspace';

type Workspace = ReturnType<typeof useWorkspace>;
const PlanPane = lazy(async () => ({ default: (await import('./PlanPane')).PlanPane }));

class PlanPaneBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    // 发布后旧页面可能请求已替换的代码块，刷新可拿到对应的新资源。
    return <div className="plan-message" role="alert">
      <span>{t('planLoadFailed')}</span>
      <button type="button" className="button soft" onClick={() => window.location.reload()}>{t('reloadPage')}</button>
    </div>;
  }
}

enum View {
  Preview = 'preview',
  Code = 'code',
  Versions = 'versions',
  Plan = 'plan',
}

enum MobilePane {
  Chat = 'chat',
  Stage = 'stage',
}

const stageName: Record<Stage, string> = {
  [Stage.Request]: t('request'),
  [Stage.Validate]: t('validate'),
  [Stage.Boot]: t('boot'),
  [Stage.Repair]: t('repair'),
};

const prompts = [
  { name: t('exampleTodo'), prompt: t('todoPrompt'), Icon: ListTodo },
  { name: t('exampleSplit'), prompt: t('splitPrompt'), Icon: SplitSquareHorizontal },
  { name: t('exampleSite'), prompt: t('sitePrompt'), Icon: LayoutTemplate },
];

function displayName(project: Project) {
  return project.title || t('untitled');
}

function Status({ state }: { state: Workspace }) {
  const live = state.online && state.health?.generationEnabled;
  const label = !state.online ? t('offline') : live ? t('live') : t('disabled');
  return <span className={'status-pill' + (live ? ' live' : '')} title={live ? state.health?.model : undefined}><i />{label}</span>;
}

function CloudStatus({ state }: { state: Workspace }) {
  const project = state.project;
  if (!project) return null;
  const { status, error } = state.cloudState ?? { status: CloudSyncStatus.Pending };
  const label = status === CloudSyncStatus.Conflict ? t('cloudConflict') : status === CloudSyncStatus.Synced ? t('cloudSynced') :
    !state.online ? t('cloudOffline') : status === CloudSyncStatus.Syncing ? t('cloudSyncing') :
    status === CloudSyncStatus.Failed ? t('cloudFailed') : t('cloudPending');
  const details = status === CloudSyncStatus.Conflict ? t('cloudConflictHint') : error === CloudErrorCode.TooLarge ? t('cloudTooLarge') :
    error === CloudErrorCode.Disabled ? t('cloudDisabled') : error === CloudErrorCode.RateLimited ? t('cloudRateLimited') :
    status === CloudSyncStatus.Failed ? t('cloudSaveFailed') : label;
  return <div className="cloud-indicator" title={details}>
    <span className="status-pill" role="status" aria-label={details}><Cloud size={14}/>{label}</span>
    {status === CloudSyncStatus.Conflict
      ? <button className="icon-button" type="button" aria-label={t('cloudConflictCopy')} title={t('cloudConflictCopy')}
        disabled={!state.online || state.busy} onClick={() => void state.resolveCloud(project.id)}><Copy size={14}/></button>
      : status === CloudSyncStatus.Failed && <button className="icon-button" type="button" aria-label={t('cloudRetry')} title={t('cloudRetry')}
        disabled={!state.online} onClick={() => state.retryCloud(project.id)}><RefreshCw size={14}/></button>}
  </div>;
}

function Composer({ state, home = false }: { state: Workspace; home?: boolean }) {
  const [homeSettings, setHomeSettings] = useState(() => readComposerSettings());
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsFailed, setSettingsFailed] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const settings = home ? homeSettings : readComposerSettings(state.project);
  const { mode, race } = settings;
  const comparing = state.project?.runs.at(-1)?.status === RunStatus.Comparing;
  const disabled = state.busy || comparing || state.pending || state.project?.kind === ProjectKind.Replay;
  const planning = mode === ComposerMode.Plan;
  const raceAvailable = !!state.health?.raceModels;
  const planningAvailable = !!state.health?.planningEnabled;
  const modeAvailable = planning ? planningAvailable : !!state.health?.generationEnabled && (!race || raceAvailable);
  const settingsDisabled = disabled || savingSettings;
  const canSend = !settingsDisabled && modeAvailable && state.online && !!state.draft.trim();
  const sendLabel = planning ? t('planStart') : home ? t('send') : t('iterate');

  async function chooseSettings(change: Partial<ComposerSettings>) {
    if ((change.mode ?? mode) === mode && (change.race ?? race) === race) return;
    if (home) {
      setHomeSettings((current) => ({ ...current, ...change }));
      return;
    }
    // 等选择保存后才允许提交，立即按 Enter 也不会使用提交前的模式。
    setSavingSettings(true);
    setSettingsFailed(false);
    try {
      await state.saveComposerSettings(change);
    } catch {
      setSettingsFailed(true);
    } finally {
      setSavingSettings(false);
    }
  }

  function submit() {
    if (!canSend) return;
    if (planning) void state.startPlanning(state.draft, settings);
    else void state.generate(settings);
  }
  function send(event: FormEvent) {
    event.preventDefault();
    submit();
  }
  function key(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  }
  return <>
    <form className="composer" onSubmit={send}>
      <textarea
        ref={area}
        aria-label={t('promptLabel')}
        placeholder={home ? t('homePlaceholder') : t('iteratePlaceholder')}
        value={state.draft}
        maxLength={PLAN_MAX_PROMPT_LENGTH}
        onChange={(event) => state.setDraft(event.target.value)}
        onKeyDown={key}
        disabled={disabled}
        rows={home ? 3 : 2}
      />
      <div className="composer-foot">
        <div className="composer-modes">
          <div className="segmented" role="group" aria-label={t('composerMode')}>
            <button type="button" aria-pressed={!planning} onClick={() => void chooseSettings({ mode: ComposerMode.Build })}
              disabled={settingsDisabled}>{t('buildMode')}</button>
            <button type="button" aria-pressed={planning} onClick={() => void chooseSettings({ mode: ComposerMode.Plan })}
              disabled={settingsDisabled}>{home && <ClipboardList size={14}/>} {t('planMode')}</button>
          </div>
          {!planning && <div className="segmented" role="group" aria-label={t('buildMethod')}>
            <button type="button" aria-pressed={!race} aria-label={t('single')} onClick={() => void chooseSettings({ race: false })}
              disabled={settingsDisabled}>{home ? <><Sparkles size={14}/>{t('single')}</> : t('singleShort')}</button>
            <button type="button" aria-pressed={race} aria-label={t('race')} onClick={() => void chooseSettings({ race: true })}
              disabled={settingsDisabled || !raceAvailable} title={!raceAvailable ? t('race_unavailable') : undefined}>
              {home ? <><GitCompareArrows size={14}/>{t('race')}</> : t('raceShort')}</button>
          </div>}
        </div>
        {state.busy
          ? <button type="button" className="button stop" onClick={state.stop} aria-label={t('stop')} title={home ? undefined : t('stop')}>
            <Square size={13}/>{home && t('stop')}</button>
          : <button type="submit" className="button primary" disabled={!canSend} aria-label={sendLabel} title={home ? undefined : sendLabel}>
            {home && sendLabel}<ArrowUp size={16}/></button>}
      </div>
      {state.health?.generationEnabled && <p className="composer-mode-hint">{t('autoPublishNotice')}</p>}
      {settingsFailed && <p className="error" role="alert">{t('composerSettingsFailed')}</p>}
      {state.online && state.health?.generationEnabled && (planning ? !planningAvailable : !raceAvailable) &&
        <p className="composer-mode-hint">{planning ? t('planning_unavailable') : t('race_unavailable')}</p>}
    </form>
    {home && <div className="prompts" aria-label={t('promptLabel')}>
      {prompts.map(({ name, prompt, Icon }) => <button key={name} type="button" className="chip" onClick={() => {
        state.setDraft(prompt);
        area.current?.focus();
      }}><Icon size={15}/>{name}</button>)}
    </div>}
  </>;
}

function Controls({ state }: { state: Workspace }) {
  if (state.project?.kind === ProjectKind.Replay) {
    return <div className="replay-note"><FlaskConical size={17}/><div><strong>{t('replay')}</strong><span>{t('replayOnly')}</span></div></div>;
  }
  return <Composer key={state.project?.id} state={state}/>;
}

function Sidebar({ state, show, dismiss }: { state: Workspace; show: boolean; dismiss: () => void }) {
  const [target, setTarget] = useState<Project | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const opening = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);

  useEffect(() => {
    if (target) dialog.current?.showModal();
  }, [target]);

  function cancelDelete() {
    if (pending.current) return;
    dialog.current?.close();
    setTarget(null);
    opening.current?.focus();
  }

  async function confirmDelete() {
    if (!target || pending.current) return;
    pending.current = true;
    setDeleting(true);
    setFailure('');
    try {
      await state.removeProject(target.id);
      dialog.current?.close();
      setTarget(null);
      if (state.projectId === target.id) dismiss();
    } catch (error) {
      setFailure(error instanceof Error && error.message === StorageError.Busy ? t('busy') : t('deleteProjectFailed'));
    } finally {
      pending.current = false;
      setDeleting(false);
    }
  }

  return <aside className={'sidebar' + (show ? ' expanded' : '')}>
    <nav aria-label={t('projects')}>
      <button className={'nav-item' + (!state.projectId ? ' selected' : '')} type="button" onClick={() => { state.open(); dismiss(); }}>
        <PanelTop size={17}/>{t('navHome')}
      </button>
      <div className="nav-heading">{t('projects')} <span>{state.projects.length}</span></div>
      {!state.projects.length && <p className="nav-empty">{t('projectsEmpty')}</p>}
      {state.projects.map((project) => <div className="sidebar-project" key={project.id}>
        <button className={'nav-item project-link' + (project.id === state.projectId ? ' selected' : '')}
          type="button" onClick={() => { state.open(project.id); dismiss(); }} title={displayName(project)}>
          {project.kind === ProjectKind.Replay ? <FlaskConical size={16}/> : <Folder size={16}/>}<span>{displayName(project)}</span>
        </button>
        <button type="button" className="icon-button delete-project" title={t('deleteProject')}
          aria-label={t('deleteProject') + ' ' + displayName(project)} onClick={(event) => {
            opening.current = event.currentTarget;
            setFailure('');
            setTarget(project);
          }}><Trash2 size={15}/></button>
      </div>)}
    </nav>
    <div>
      {state.pendingDeletions > 0 && <div className="cloud-deletions" role="status">
        <span>{state.pendingDeletions} {t('pendingDelete')}</span>
        <button type="button" className="button soft" disabled={!state.online} onClick={state.retryDeletions}>{t('retryDelete')}</button>
      </div>}
      <p className="local-info"><Box size={14}/>{t('localData')}</p>
    </div>
    {target && <dialog ref={dialog} className="publish-dialog" aria-labelledby="delete-project-title"
      aria-describedby="delete-project-scope" onCancel={(event) => { event.preventDefault(); cancelDelete(); }}>
      <div className="publish-content">
        <h2 id="delete-project-title">{t('deleteProject')}</h2>
        <strong className="publish-work-title">{displayName(target)}</strong>
        <p id="delete-project-scope">{t('deleteProjectScope')} {t('deletePublishedScope')}</p>
        {failure && <div className="error" role="alert">{failure}</div>}
        <div className="publish-actions">
          <button type="button" className="button soft" autoFocus disabled={deleting} onClick={cancelDelete}>{t('cancel')}</button>
          <button type="button" className="button danger" disabled={deleting} onClick={() => void confirmDelete()}>
            {deleting ? t('deletingProject') : t('confirmDeleteProject')}
          </button>
        </div>
      </div>
    </dialog>}
  </aside>;
}

function Home({ state }: { state: Workspace }) {
  return <main className="home">
    <div className="intro">
      <div className="home-symbol" aria-hidden="true"><Sparkles size={28} strokeWidth={1.6}/></div>
      <h1>{t('homeHeading')}</h1>
      <p className="lead">{t('homeLead')}</p>
      {state.error && <div className="error" role="alert">{errorText(state.error)}</div>}
      {(state.projectRestoreFailed || (state.online && state.cloudRestoreFailed)) && <div className="cloud-restore" role="status">
        <span>{state.projectRestoreFailed ? t('cloudProjectRestoreFailed') : t('cloudRestoreFailed')}</span>
        <button className="button soft" type="button" disabled={!state.online} onClick={() => state.retryCloud()}>{t('cloudRetry')}</button>
      </div>}
      <Composer state={state} home/>
      {state.online && state.health?.generationEnabled && state.health.model && <p className="active-model">
        {t('modelLabel')} · {state.health.model}
      </p>}
      <div className="replay-tile">
        <span className="sample-symbol"><FlaskConical size={20}/></span>
        <div><h2>{t('replay')}</h2><p>{t('replayHint')}</p></div>
        <button type="button" className="button soft" onClick={() => void state.openReplay()} disabled={state.busy}>{t('replayButton')}<ArrowUpRight size={15}/></button>
      </div>
      <PublicWorks/>
      {state.projects.length > 0 && <section className="recent">
        <h2>{t('recent')}</h2>
        <div className="recent-grid">{state.projects.slice(0, 3).map((project) => <button className="recent-item" type="button" key={project.id} onClick={() => state.open(project.id)}>
          <Folder size={19}/><span>{displayName(project)}</span><ArrowUpRight size={14}/>
        </button>)}</div>
      </section>}
    </div>
  </main>;
}

function RunBanner({ state }: { state: Workspace }) {
  const [now, setNow] = useState(Date.now());
  const activity = state.activity;
  useEffect(() => {
    if (!activity) return;
    const timer = window.setInterval(() => setNow(Date.now()), 300);
    return () => window.clearInterval(timer);
  }, [activity]);
  if (!activity || activity.id !== state.projectId) return null;
  const stages = Object.entries(activity.stages) as [Direction, Stage][];
  return <div className="run-banner" role="status">
    <div className="run-name"><i className="spinner"/><strong>{t('thinking')}</strong><span>{seconds(Math.max(0, now - activity.start))}</span></div>
    <div className="stages">{stages.map(([branch, stage]) => <span key={branch}>{branch !== Direction.Single && (branch === Direction.A ? 'A · ' : 'B · ')}{stageName[stage]}</span>)}</div>
  </div>;
}

function seconds(milliseconds: number) {
  return (milliseconds / 1000).toFixed(1) + ' s';
}

function Meta({ metrics }: { metrics: Metrics }) {
  return <div className="meta">
    {metrics.model ? <><span>{metrics.model}</span><span>{seconds(metrics.elapsedMs)}</span></> : <span>{t('replay')}</span>}
    <span className="checked"><Check size={13}/>{metrics.checks} {t('checks')}</span>
    {metrics.repaired && <span>{t('repaired')}</span>}
    {metrics.usage && <span title={t('tokenLabel')}>{metrics.usage.input} ↑ · {metrics.usage.output} ↓</span>}
  </div>;
}

function Chat({ state }: { state: Workspace }) {
  const project = state.project;
  const version = project?.versions.find((version) => version.id === project.currentId);
  const last = project?.runs.at(-1);
  const diagnostic = state.error || (state.pending ? 'save_failed' : '') || (last?.status === RunStatus.Interrupted ? 'interrupted' : last?.status === RunStatus.Failed ? last.error : '');
  const trail = useRef<HTMLDivElement>(null);
  useEffect(() => { trail.current?.scrollTo({ top: trail.current.scrollHeight, behavior: 'instant' }); }, [project?.messages.length]);
  return <section className="chat-pane" aria-label={t('chat')}>
    <div className="pane-title"><Sparkles size={18}/><b>{t('studio')}</b></div>
    <div className="trail" ref={trail}>
      {project?.messages.map(({ speaker, text, runId }, index) => <div className={'bubble ' + speaker} key={runId + ':' + index}>
        {speaker === 'assistant' && <span className="bubble-icon"><Sparkles size={15}/></span>}<div>{text}</div>
      </div>)}
      {version && <section className="run-card">
        <h2><Check size={16}/>{t('saved')}</h2>
        <Meta metrics={version.metrics}/>
        {!!version.artifact.plan.length && <details><summary>{t('plan')}</summary><ul>{version.artifact.plan.map((point, index) => <li key={index}>{point}</li>)}</ul></details>}
        {!!version.artifact.limitations.length && <details><summary>{t('limitations')}</summary><ul>{version.artifact.limitations.map((point, index) => <li key={index}>{point}</li>)}</ul></details>}
      </section>}
      <RunBanner state={state}/>
      {diagnostic && <div className="error" role="alert">
        {errorText(diagnostic)}
        {state.pending && <>
          <button type="button" className="button soft" disabled={state.busy} onClick={() => void state.retrySave()}>{t('retry')}</button>
          <button type="button" className="button soft" disabled={state.busy} onClick={() => void state.discardSave()}>{t('discardSave')}</button>
        </>}
        {!state.pending && last && !state.draft && <button type="button" className="button soft" onClick={() => state.setDraft(last.prompt)}>{t('retry')}</button>}
      </div>}
    </div>
    <Controls state={state}/>
  </section>;
}

function OfficialPreview({ state, project, version, onError }: {
  state: Workspace; project: Project; version: Version; onError: (message: string) => void;
}) {
  const revision = useRef(project.dataRevision);
  return <PreviewPane html={version.artifact.html} title={version.artifact.title} initialData={project.data} onError={onError}
    onSave={async (data: DataValue) => {
      revision.current = await state.save(project.id, version.id, revision.current, data);
    }}/>;
}

function CandidateCard({ candidate, state, project }: { candidate: Candidate; state: Workspace; project: Project }) {
  const [failure, setFailure] = useState('');
  const { result, direction } = candidate;
  const name = direction === Direction.A ? t('candidateA') : t('candidateB');
  return <article className="candidate">
    <header><span className="candidate-symbol">{direction.toUpperCase()}</span><div><h2>{name}</h2>
      {candidate.model
        ? !result && <p className="candidate-model">{t('candidateExpectedModel')} · {candidate.model}</p>
        : <p>{direction === Direction.A ? t('candidateAHint') : t('candidateBHint')}</p>}
    </div></header>
    {result ? <>
      <Meta metrics={result.metrics}/>
      {failure ? <div className="error" role="alert">{failure}</div>
        : <PreviewPane html={result.artifact.html} initialData={project.data} title={result.artifact.title + ' · ' + name} onError={setFailure}/>}
      <button type="button" className="button primary" disabled={state.busy || !!failure} onClick={() => void state.choose(result)}>{t('select')}<Check size={16}/></button>
    </> : <div className="error">
      {errorText(candidate.error ?? 'invalid_output')}
      <p>{seconds(candidate.elapsedMs ?? 0)} · {candidate.checks ?? 0} {t('checks')}</p>
      {candidate.diagnostic && <p>{candidate.diagnostic}</p>}
    </div>}
  </article>;
}

function StagePane({ state, project, viewing, onViewing }: { state: Workspace; project: Project; viewing: View; onViewing: (view: View) => void }) {
  const [narrow, setNarrow] = useState(false);
  const [reload, setReload] = useState(0);
  const [copied, setCopied] = useState(false);
  const [failure, setFailure] = useState('');
  const [historic, setHistoric] = useState<Version | null>(null);
  const current = project.versions.find((item) => item.id === project.currentId);
  const version = historic ?? current;
  const last = project.runs.at(-1);
  const comparing = last?.status === RunStatus.Comparing && last.candidates;
  const canExport = !!version && !comparing;
  const canPublish = !!current && !historic && viewing !== View.Versions && !comparing && !state.busy && !state.pending && state.online;
  const source = () => canExport ? standaloneHtml(version.artifact.html, project.id) : '';

  useEffect(() => {
    setFailure('');
    setHistoric(null);
  }, [current?.id]);

  async function copy() {
    if (!canExport) return;
    try {
      await navigator.clipboard.writeText(source());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setFailure(t('copy_failed'));
    }
  }

  function download() {
    if (!canExport) return;
    const url = URL.createObjectURL(new Blob([source()], { type: 'text/html' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = version.artifact.title.replace(/[^-\p{L}\p{N} ]/gu, '').trim().slice(0, 65) + '.html';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function change(view: View) {
    setFailure('');
    if (view !== View.Code) setHistoric(null);
    onViewing(view);
  }

  return <section className="stage-pane" aria-label={t('preview')}>
    <div className="stage-toolbar">
      <div className="view-tabs">
        {state.plan && <button type="button" disabled={!!comparing}
          className={viewing === View.Plan ? 'selected' : ''} onClick={() => change(View.Plan)}><ClipboardList size={16}/>{t('planPane')}</button>}
        <button type="button" className={viewing === View.Preview ? 'selected' : ''} onClick={() => change(View.Preview)}><Monitor size={16}/>{t('preview')}</button>
        <button type="button" disabled={!canExport} className={viewing === View.Code ? 'selected' : ''} onClick={() => change(View.Code)}><Code2 size={16}/>{t('code')}</button>
        <button type="button" disabled={!current || !!comparing} className={viewing === View.Versions ? 'selected' : ''} onClick={() => change(View.Versions)}><History size={16}/>{t('history')}</button>
      </div>
      <div className="stage-actions">
        <button type="button" className="icon-button" title={t('desktop')} aria-label={t('desktop')} aria-pressed={!narrow} onClick={() => setNarrow(false)} disabled={!canExport}><Monitor size={16}/></button>
        <button type="button" className="icon-button" title={t('mobile')} aria-label={t('mobile')} aria-pressed={narrow} onClick={() => setNarrow(true)} disabled={!canExport}><Smartphone size={16}/></button>
        <button type="button" className="icon-button" title={t('reload')} aria-label={t('reload')} onClick={() => { setReload((key) => key + 1); setFailure(''); onViewing(historic ? View.Versions : View.Preview); }} disabled={!canExport}><RefreshCw size={15}/></button>
        <span className="toolbar-divider"/>
        <button type="button" className="icon-button download" title={t('download')} aria-label={t('download')} onClick={download} disabled={!canExport}><ArrowDownToLine size={16}/></button>
        <PublishButton projectId={project.id} eligible={canPublish} onError={setFailure}/>
      </div>
    </div>
    <div className="canvas">
      {failure && <div className="error" role="alert">{failure}</div>}
      {comparing ? <>
        <div className="compare-heading"><div><span className="eyebrow"><Columns2 size={15}/>{last.sequential ? t('sequence') : t('parallel')}</span><h2>{t('compareTitle')}</h2><p>{t('compareHint')}</p></div><button type="button" className="button soft" disabled={state.busy} onClick={() => void state.discardCompare()}>{t('cancelCompare')}</button></div>
        <div className="compare-grid">{comparing.map((candidate) => <CandidateCard key={last.id + candidate.direction} candidate={candidate} project={project} state={state}/>)}</div>
      </> : viewing === View.Plan && state.plan ?
        <PlanPaneBoundary key={state.plan.id}>
          <Suspense fallback={<div className="plan-message" role="status"><i className="spinner"/>{t('planWorking')}</div>}>
            <PlanPane state={state} plan={state.plan}/>
          </Suspense>
        </PlanPaneBoundary>
        : viewing === View.Code && canExport ? <div className="code-panel">
        <div className="code-top"><span><Terminal size={16}/> {version.artifact.title}.html</span><button type="button" className="button soft" onClick={() => void copy()}>{copied ? <Check size={15}/> : <Copy size={15}/>} {copied ? t('copied') : t('copy')}</button></div>
        <pre tabIndex={0}><code>{source()}</code></pre>
      </div> : viewing === View.Versions && !historic ? <div className="history-list">
        <h2>{t('history')}</h2>
        {[...project.versions].reverse().map((item, index) => <button type="button" className="history-item" key={item.id} onClick={() => { setHistoric(item); setFailure(''); }}>
          <History size={17}/><span><strong>{t('versionLabel')} {project.versions.length - index} · {item.artifact.title}</strong><small>{new Date(item.created).toLocaleString('zh-CN')}</small></span>
          {item.id === project.currentId ? <span className="small-tag">{t('versionCurrent')}</span> : item.restoredFrom && <span className="small-tag">{t('versionRestored')}</span>}
          <ArrowUpRight size={15}/>
        </button>)}
      </div> : version ? <div className={'app-window workspace-preview' + (narrow ? ' narrow' : '')}>
        <div className="window-top"><span className="window-dots" aria-hidden="true"><i/><i/><i/></span><strong>{version.artifact.title}</strong><span className="small-tag">{historic ? t('versionPreview') : project.kind === ProjectKind.Replay ? t('replay') : t('loadedVersion')}</span></div>
        {historic ? <>
          <div className="history-bar"><span>{t('previewOnly')}</span><button type="button" className="button primary" disabled={state.busy || historic.id === project.currentId} onClick={() => void state.restore(historic)}>{t('restore')}</button></div>
          <PreviewPane key={historic.id + ':' + reload} html={historic.artifact.html} initialData={project.data} onError={setFailure} title={t('versionPreview')}/>
        </> : <OfficialPreview key={version.id + ':' + reload} state={state} project={project} version={version} onError={setFailure}/>}
      </div> : <div className="empty-stage"><span><Sparkles size={27}/></span><h2>{t('waiting')}</h2><p>{t('waitingHint')}</p></div>}
    </div>
  </section>;
}

export function App() {
  const state = useWorkspace();
  const [menu, setMenu] = useState(false);
  const [viewing, setViewing] = useState(View.Preview);
  const [mobile, setMobile] = useState(MobilePane.Chat);
  const project = state.project;
  const compare = project?.runs.at(-1)?.status === RunStatus.Comparing;
  const activePlanId = state.plan && state.plan.phase !== PlanPhase.Built && state.plan.base === project?.currentId
    ? state.plan.id : undefined;
  useEffect(() => {
    setViewing(activePlanId && !compare ? View.Plan : View.Preview);
    setMobile(activePlanId || project?.currentId || compare ? MobilePane.Stage : MobilePane.Chat);
  }, [state.projectId, project?.currentId, compare, activePlanId]);

  return <div className="app-shell">
    <header className="masthead">
      <button className="icon-button menu-toggle" type="button" aria-label={t('projects')} aria-expanded={menu} onClick={() => setMenu(!menu)}>
        {menu ? <X size={20}/> : <Menu size={20}/>}
      </button>
      <button className="brand" type="button" onClick={() => state.open()}>
        <span className="logo"><Sparkles size={19} strokeWidth={1.8}/></span><b>Atoms Mini</b>
      </button>
      {project && <span className="crumb"><span>/</span>{displayName(project)}</span>}
      <div className="header-right">
        <CloudStatus state={state}/>
        <Status state={state}/>
        <a className="icon-button github" href="https://github.com/Eric-Lyyc/atoms-mini" target="_blank" rel="noreferrer" aria-label={t('source')} title={t('source')}><Code2 size={17}/></a>
      </div>
    </header>
    <div className={'shell-grid' + (project ? ' in-workspace' : '')}>
      <Sidebar state={state} show={menu} dismiss={() => setMenu(false)}/>
      {project ? <main className={'workspace mobile-' + mobile}>
        <div className="mobile-tabs">
          <button type="button" aria-pressed={mobile === MobilePane.Chat} onClick={() => setMobile(MobilePane.Chat)}><Sparkles size={15}/>{t('chat')}</button>
          <button type="button" aria-pressed={mobile === MobilePane.Stage} onClick={() => setMobile(MobilePane.Stage)}><Monitor size={15}/>{t('preview')}</button>
        </div>
        <Chat state={state}/>
        <StagePane key={project.id + ':' + state.cloudReload} state={state} project={project} viewing={viewing} onViewing={setViewing}/>
      </main> : <Home state={state}/>}
    </div>
  </div>;
}
