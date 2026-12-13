import { WORKSPACE_REQUEST_LIMIT, type WorkspaceProject, type WorkspaceRevision } from './cloudProtocol';
import type { DataValue } from './preview';
import type { Artifact, Candidate, ComposerSettings, Metrics } from './types';
import { Action, ComposerMode, Direction, ProjectKind, RunStatus } from './types';
import { PlanPhase, planBrief, type PlanAnswersRevision, type PlanDraft } from './projectPlan';
import {
  MAX_GENERATION_SOURCE_BYTES, MAX_PLAN_GENERATION_REQUEST_BYTES, PLAN_BRIEF_MAX_LENGTH, PLAN_MAX_FEEDBACK_LENGTH,
  PLAN_REQUEST_LEASE_GRACE_MS, PLAN_REQUEST_TIMEOUT_MS,
  PlanAction, PlanResultKind, validatePlanAnswers, type PlanAnswer, type PlanResult,
} from './planProtocol';

export { ProjectKind, RunStatus } from './types';

export enum StorageError {
  Conflict = 'conflict',
  Busy = 'busy',
  Missing = 'missing',
  SaveFailed = 'save_failed',
  CloudTooLarge = 'payload_too_large',
  PlanStale = 'plan_stale',
  PlanChanged = 'plan_changed',
  PlanTooLarge = 'plan_too_large',
  PlanAnswers = 'plan_answers_needed',
}

export type Version = {
  id: string;
  created: number;
  artifact: Artifact;
  metrics: Metrics;
  restoredFrom?: string;
};

export type Run = {
  id: string;
  prompt: string;
  created: number;
  base: string | null;
  status: RunStatus;
  error?: string;
  candidates?: Candidate[];
  sequential?: boolean;
};

export type Project = {
  id: string;
  title: string;
  kind: ProjectKind;
  updated: number;
  currentId: string | null;
  data: DataValue;
  dataRevision: number;
  versions: Version[];
  runs: Run[];
  messages: { speaker: 'user' | 'assistant'; text: string; runId: string }[];
  plan?: PlanDraft;
  composerSettings?: ComposerSettings;
  autoPublishVersion?: string;
  autoPublished?: true;
};

type CloudWrite = WorkspaceRevision & { body: string };
type CloudState = WorkspaceRevision & { id: string; confirmedRevision: number; upload?: CloudWrite };
type ProjectDeletion = { id: string; confirmed: boolean };

const storeName = 'projects';
const cloudStoreName = 'cloudProjects';
const projectDeletionPrefix = 'deleted:';
const projectEvents = new EventTarget();

export function onProjectChange(listener: (id: string) => void): () => void {
  const receive = (event: Event) => listener((event as CustomEvent<string>).detail);
  projectEvents.addEventListener('stored', receive);
  return () => projectEvents.removeEventListener('stored', receive);
}

export function onProjectDeletion(listener: (id: string) => void): () => void {
  const receive = (event: Event) => listener((event as CustomEvent<string>).detail);
  projectEvents.addEventListener('deleted', receive);
  return () => projectEvents.removeEventListener('deleted', receive);
}

function projectChanged(id: string): void {
  projectEvents.dispatchEvent(new CustomEvent('stored', { detail: id }));
}
// 无 Web Locks 的浏览器也要覆盖两路顺序生成、一次修复与启动校验的最大时长。
const leaseMs = 7 * 60_000;
const planRequestLeaseMs = PLAN_REQUEST_TIMEOUT_MS + PLAN_REQUEST_LEASE_GRACE_MS;
let connection: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  connection ??= new Promise((resolve, reject) => {
    // 升级将关闭仍按 v2 恢复项目的页面连接，避免旧页面绕过删除标记。
    const request = indexedDB.open('atoms-mini', 3);
    request.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) request.result.createObjectStore(storeName, { keyPath: 'id' });
      if (event.oldVersion < 2) request.result.createObjectStore(cloudStoreName, { keyPath: 'id' });
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close();
        connection = undefined;
      };
      resolve(request.result);
    };
    request.onblocked = () => {
      connection = undefined;
      reject(new Error(StorageError.SaveFailed));
    };
    request.onerror = () => {
      connection = undefined;
      reject(new Error(StorageError.SaveFailed));
    };
  });
  return connection;
}

async function query<T>(operation: (store: IDBObjectStore) => IDBRequest<T>, mode: IDBTransactionMode = 'readonly'): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const request = operation(transaction.objectStore(storeName));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(new Error(StorageError.SaveFailed));
  });
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error(StorageError.SaveFailed));
  });
}

// 项目、修订号和待发送快照共享本地事务，标签页切换时不会丢失待同步编辑。
async function projectTransaction<T>(
  action: (projects: IDBObjectStore, cloud: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const db = await open();
  const transaction = db.transaction([storeName, cloudStoreName], 'readwrite');
  const completed = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(new Error(StorageError.SaveFailed));
  });
  try {
    const [result] = await Promise.all([action(transaction.objectStore(storeName), transaction.objectStore(cloudStoreName)), completed]);
    return result;
  } catch (failure) {
    try { transaction.abort(); } catch { /* 同一个事务可能已经中止。 */ }
    throw failure instanceof DOMException ? new Error(StorageError.SaveFailed) : failure;
  }
}

function initialCloudState(id: string): CloudState {
  return { id, revision: 1, mutationId: crypto.randomUUID(), confirmedRevision: 0 };
}

async function modify<T>(id: string, change: (project: Project) => T): Promise<T> {
  const result = await projectTransaction(async (projects, cloud) => {
    const [project, saved] = await Promise.all([
      requestValue<Project | undefined>(projects.get(id)),
      requestValue<CloudState | undefined>(cloud.get(id)),
    ]);
    if (!project) throw new Error(StorageError.Missing);
    const value = change(project);
    project.updated = Date.now();
    const state = saved
      ? { ...saved, revision: saved.revision + 1, mutationId: crypto.randomUUID() }
      : initialCloudState(id);
    await requestValue(projects.put(project));
    await requestValue(cloud.put(state));
    return value;
  });
  projectChanged(id);
  return result;
}

export async function listProjects(): Promise<Project[]> {
  const projects = await query<Project[]>((store) => store.getAll());
  return projects.sort((a, b) => b.updated - a.updated);
}

export async function readProject(id: string): Promise<Project> {
  const project = await query<Project | undefined>((store) => store.get(id));
  if (!project) throw new Error(StorageError.Missing);
  return project;
}

export function readComposerSettings(project?: Project): ComposerSettings {
  const mode = project?.composerSettings?.mode;
  const race = project?.composerSettings?.race;
  // 旧项目从已有运行记录回显。赛马采用后也会保留 sequential 字段。
  return {
    mode: mode === ComposerMode.Build || mode === ComposerMode.Plan ? mode : project?.plan ? ComposerMode.Plan : ComposerMode.Build,
    race: typeof race === 'boolean' ? race : project?.runs.some((run) => typeof run.sequential === 'boolean') ?? false,
  };
}

export async function createProject(kind: ProjectKind, title = '', settings?: ComposerSettings): Promise<Project> {
  const project: Project = {
    id: crypto.randomUUID(),
    title,
    kind,
    updated: Date.now(),
    currentId: null,
    data: null,
    dataRevision: 0,
    versions: [],
    messages: [],
    runs: [],
    ...(settings && { composerSettings: settings }),
  };
  await projectTransaction(async (projects, cloud) => {
    await requestValue(projects.add(project));
    await requestValue(cloud.add(initialCloudState(project.id)));
  });
  projectChanged(project.id);
  return project;
}

export function updateComposerSettings(id: string, change: Partial<ComposerSettings>): Promise<Project> {
  return modify(id, (project) => {
    // 以事务读取的最新项目为准，另一标签页更新的另一项选择不会被覆盖。
    project.composerSettings = { ...readComposerSettings(project), ...change };
    return project;
  });
}

function assertRunIdle(project: Project): void {
  const previous = project.runs.at(-1);
  if (previous?.status === RunStatus.Comparing) throw new Error(StorageError.Busy);
  if (previous?.status === RunStatus.Running) {
    if (Date.now() - previous.created < leaseMs) throw new Error(StorageError.Busy);
    endRun(project, previous, RunStatus.Interrupted);
  }
}

function appendRun(project: Project, prompt: string): Run {
  assertRunIdle(project);
  const run: Run = { id: crypto.randomUUID(), prompt, created: Date.now(), base: project.currentId, status: RunStatus.Running };
  project.runs.push(run);
  project.messages.push({ speaker: 'user', text: prompt, runId: run.id });
  return run;
}

export function startRun(id: string, prompt: string): Promise<Run> {
  return modify(id, (project) => appendRun(project, prompt));
}

function currentPlan(project: Project, id: string): PlanDraft {
  const draft = project.plan;
  if (!draft || draft.id !== id || draft.base !== project.currentId) throw new Error(StorageError.PlanStale);
  return draft;
}

function assertPlanRequestIdle(draft: PlanDraft | undefined, lockHeld: boolean): void {
  if (!lockHeld && draft?.phase === PlanPhase.Request && (draft.request?.expiresAt ?? 0) > Date.now()) {
    throw new Error(StorageError.Busy);
  }
}

export function startPlan(id: string, prompt: string, lockHeld = false): Promise<Project> {
  return modify(id, (project) => {
    assertRunIdle(project);
    assertPlanRequestIdle(project.plan, lockHeld);
    const baseline = project.versions.find((version) => version.id === project.currentId);
    project.plan = {
      id: crypto.randomUUID(), prompt, base: project.currentId, existingSummary: baseline?.artifact.summary || undefined,
      phase: PlanPhase.Request, questions: [], answers: [], questionIndex: 0,
      request: { id: crypto.randomUUID(), action: PlanAction.Discover, expiresAt: Date.now() + planRequestLeaseMs },
    };
    return project;
  });
}

function assertAnswerRevision(draft: PlanDraft, revision: PlanAnswersRevision): void {
  // 旧草稿可读历史数值，没有修订号时以 0 比对。新写入一律使用独立标识。
  if (draft.phase !== PlanPhase.Questions || (draft.answersRevision ?? 0) !== revision) {
    throw new Error(StorageError.PlanChanged);
  }
}

export function updatePlanAnswers(id: string, planId: string, change: ({ answer: PlanAnswer } | { index: number }) & { revision: PlanAnswersRevision }): Promise<Project> {
  return modify(id, (project) => {
    const draft = currentPlan(project, planId);
    assertAnswerRevision(draft, change.revision);
    if ('answer' in change) {
      const answer = change.answer;
      if (!draft.questions.some((question) => question.id === answer.questionId)) throw new Error(StorageError.PlanStale);
      draft.answers = [...draft.answers.filter((item) => item.questionId !== answer.questionId), answer];
    } else if (change.index >= 0 && change.index < draft.questions.length) {
      draft.questionIndex = change.index;
    }
    draft.answersRevision = crypto.randomUUID();
    return project;
  });
}

type PlanContinuation = { retry: string } | { clarify: string } | { feedback: string; token: string } |
  { skipAll: boolean; revision: PlanAnswersRevision };

export function requestNextPlan(id: string, planId: string, continuation: PlanContinuation, lockHeld = false): Promise<Project> {
  return modify(id, (project) => {
    const draft = currentPlan(project, planId);
    let action = PlanAction.Propose;
    let feedback: string | undefined;
    if ('retry' in continuation) {
      const previous = draft.request;
      if (!previous || previous.id !== continuation.retry || (draft.phase !== PlanPhase.Request && draft.phase !== PlanPhase.Failed)) {
        throw new Error(StorageError.PlanStale);
      }
      assertPlanRequestIdle(draft, lockHeld);
      ({ action, feedback } = previous);
    } else if ('clarify' in continuation) {
      if (draft.phase !== PlanPhase.Review || !draft.proposal || draft.token !== continuation.clarify || draft.questions.length) {
        throw new Error(StorageError.PlanChanged);
      }
      // 补问和撤销旧批准令牌一起提交，其他标签页不能继续批准原方案。
      action = PlanAction.Clarify;
    } else if ('feedback' in continuation) {
      if (draft.phase !== PlanPhase.Review || !draft.proposal || draft.token !== continuation.token) {
        throw new Error(StorageError.PlanChanged);
      }
      feedback = continuation.feedback.trim();
      if (!feedback || feedback.length > PLAN_MAX_FEEDBACK_LENGTH) throw new Error(StorageError.PlanTooLarge);
    } else {
      assertAnswerRevision(draft, continuation.revision);
      const answers = continuation.skipAll
        ? draft.questions.map(({ id: questionId }) => ({ questionId, optionIds: [], skipped: true }))
        : draft.answers.map((answer) => ({ ...answer, other: answer.other?.trim() || undefined }));
      if (!validatePlanAnswers(draft.questions, answers)) throw new Error(StorageError.PlanAnswers);
      draft.answers = answers;
      draft.answersRevision = crypto.randomUUID();
    }
    draft.phase = PlanPhase.Request;
    draft.request = { id: crypto.randomUUID(), action, feedback, expiresAt: Date.now() + planRequestLeaseMs };
    delete draft.error;
    delete draft.token;
    return project;
  });
}

export function resolvePlanRequest(id: string, planId: string, requestId: string, result: PlanResult | { error: string }): Promise<Project> {
  return modify(id, (project) => {
    const draft = currentPlan(project, planId);
    if (draft.phase !== PlanPhase.Request || draft.request?.id !== requestId) throw new Error(StorageError.PlanStale);
    // 较早的请求不能覆盖另一标签页更新的问答或方案。
    if ('error' in result) {
      draft.phase = PlanPhase.Failed;
      draft.error = result.error;
    } else if (result.type === PlanResultKind.Questions) {
      draft.phase = PlanPhase.Questions;
      draft.questions = result.questions;
      draft.answers = [];
      draft.questionIndex = 0;
      draft.answersRevision = crypto.randomUUID();
      delete draft.request;
    } else {
      draft.phase = PlanPhase.Review;
      draft.proposal = result.plan;
      draft.token = crypto.randomUUID();
    }
    return project;
  });
}

export function approvePlan(id: string, planId: string, token: string): Promise<{ run: Run; previous?: string; brief: string }> {
  return modify(id, (project) => {
    const draft = currentPlan(project, planId);
    if (draft.phase !== PlanPhase.Review || draft.token !== token || !draft.proposal) throw new Error(StorageError.PlanChanged);
    const brief = planBrief(draft);
    const previous = project.versions.find((version) => version.id === draft.base)?.artifact.html;
    const payload = {
      requestId: crypto.randomUUID(), action: previous ? Action.Iterate : Action.Create,
      direction: Direction.Single, prompt: draft.prompt, html: previous, planBrief: brief,
    };
    const encoder = new TextEncoder();
    if (brief.length > PLAN_BRIEF_MAX_LENGTH || (previous && encoder.encode(previous).byteLength > MAX_GENERATION_SOURCE_BYTES) ||
        encoder.encode(JSON.stringify(payload)).byteLength > MAX_PLAN_GENERATION_REQUEST_BYTES) {
      throw new Error(StorageError.PlanTooLarge);
    }
    // 核对可见方案、冻结输入和创建 Run 在同一个事务内，刷新及双击都无法重复批准。
    const run = appendRun(project, draft.prompt);
    draft.phase = PlanPhase.Building;
    draft.runId = run.id;
    delete draft.token;
    delete draft.error;
    return { run, previous, brief };
  });
}

function hasPlanRun(project: Project, run: Run | undefined): run is Run {
  return project.plan?.phase === PlanPhase.Building && run?.status === RunStatus.Running && project.plan.runId === run.id;
}

export function projectRecoveryDeadline(project: Project): number | undefined {
  if (project.plan?.phase === PlanPhase.Request) return project.plan.request?.expiresAt;
  const last = project.runs.at(-1);
  return hasPlanRun(project, last) ? last.created + leaseMs : undefined;
}

export async function readRecoverableProject(id: string, localPendingRun?: string): Promise<Project> {
  const project = await readProject(id);
  const last = project.runs.at(-1);
  const deadline = projectRecoveryDeadline(project);
  const recover = (checkLease: boolean) => modify(id, (latest) => {
    if (checkLease && projectRecoveryDeadline(latest) !== deadline) throw new Error(StorageError.Conflict);
    const draft = latest.plan;
    if (checkLease && draft?.phase === PlanPhase.Request && draft.request?.id === project.plan?.request?.id) {
      draft.phase = PlanPhase.Failed;
      draft.error = RunStatus.Interrupted;
      return latest;
    }
    const current = latest.runs.at(-1);
    // 到期定时器不能把另一个窗口后来批准的构建标记为中断。
    if (current?.status !== RunStatus.Running || current.id !== last?.id ||
        (checkLease && (!hasPlanRun(latest, current) || draft?.id !== project.plan?.id))) {
      throw new Error(StorageError.Conflict);
    }
    endRun(latest, current, RunStatus.Interrupted);
    return latest;
  }).catch((error: unknown) => {
    if (!(error instanceof Error) || error.message !== StorageError.Conflict) throw error;
    return readProject(id);
  });
  if (!navigator.locks) {
    if (!deadline || deadline > Date.now() || (hasPlanRun(project, last) && last.id === localPendingRun)) return project;
    return recover(true);
  }
  if (last?.status !== RunStatus.Running || last.id === localPendingRun) return project;
  // 有 Web Locks 时，以能否取得项目锁来判断原窗口是否仍在工作。
  return navigator.locks.request(projectLock(id), { ifAvailable: true }, async (lock) => lock ? recover(false) : readProject(id));
}

export function projectLock(id: string): string {
  return 'atoms-mini:' + id;
}

function endRun(project: Project, run: Run, status: RunStatus.Failed | RunStatus.Interrupted, error?: string): void {
  run.status = status;
  run.error = error;
  const draft = project.plan;
  if (draft?.phase === PlanPhase.Building && draft.runId === run.id) {
    draft.phase = PlanPhase.Review;
    draft.token = crypto.randomUUID();
    draft.error = error ?? status;
  }
}

export function finishRun(id: string, runId: string, status: RunStatus.Failed | RunStatus.Interrupted, error?: string): Promise<Project> {
  return modify(id, (project) => {
    const run = project.runs.at(-1);
    if (run?.id === runId && (run.status === RunStatus.Running || run.status === RunStatus.Comparing)) {
      endRun(project, run, status, error);
    }
    return project;
  });
}

function activeRun(project: Project, runId: string): Run {
  const run = project.runs.at(-1);
  if (run?.id !== runId || run.base !== project.currentId ||
      (run.status !== RunStatus.Running && run.status !== RunStatus.Comparing)) {
    throw new Error(StorageError.Conflict);
  }
  return run;
}

export function resumePendingRun(id: string, runId: string): Promise<void> {
  return modify(id, (project) => {
    const run = project.runs.at(-1);
    if (run?.id === runId && run.base === project.currentId && run.status === RunStatus.Interrupted) {
      // 当前窗口仍持有经过校验的产物，另一标签页报中断后也可显式继续提交。
      run.status = RunStatus.Running;
    }
    activeRun(project, runId);
  });
}

export function saveCandidates(id: string, runId: string, candidates: Candidate[], sequential: boolean): Promise<Project> {
  return modify(id, (project) => {
    const run = activeRun(project, runId);
    run.status = RunStatus.Comparing;
    run.candidates = candidates;
    run.sequential = sequential;
    return project;
  });
}

export function commitVersion(id: string, runId: string, artifact: Artifact, dataRevision: number, metrics: Metrics, restoredFrom?: string): Promise<Project> {
  return modify(id, (project) => {
    const run = activeRun(project, runId);
    // 启动验证所用的业务数据必须和提交时一致，候选副本永远不会被提交。
    if (project.dataRevision !== dataRevision) throw new Error(StorageError.Conflict);
    const version: Version = { id: crypto.randomUUID(), created: Date.now(), artifact, metrics, restoredFrom };
    project.versions.push(version);
    project.currentId = version.id;
    // 发布意图随正式版本入库，刷新和离线恢复也会重试同一版。
    if (project.kind === ProjectKind.Real && !restoredFrom) project.autoPublishVersion ??= version.id;
    project.title = artifact.title;
    run.status = RunStatus.Done;
    if (project.plan?.runId === runId) project.plan.phase = PlanPhase.Built;
    delete run.candidates;
    project.messages.push({ speaker: 'assistant', text: artifact.summary, runId });
    return project;
  });
}

export function saveBusinessData(id: string, versionId: string, revision: number, data: DataValue): Promise<Project> {
  return modify(id, (project) => {
    if (project.currentId !== versionId || project.dataRevision !== revision) throw new Error(StorageError.Conflict);
    project.data = data;
    project.dataRevision += 1;
    return project;
  });
}

export function confirmAutomaticPublication(id: string, versionId: string): Promise<void> {
  return modify(id, (project) => {
    if (project.autoPublishVersion === versionId) project.autoPublished = true;
  });
}

function deletionKey(id: string): string {
  return projectDeletionPrefix + id;
}

export async function deleteLocalProject(id: string, confirmed = false): Promise<void> {
  await projectTransaction(async (projects, cloud) => {
    const existing = await requestValue<ProjectDeletion | undefined>(cloud.get(deletionKey(id)));
    const latest = (await requestValue<Project | undefined>(projects.get(id)))?.runs.at(-1);
    if (!confirmed && latest?.status === RunStatus.Running && Date.now() - latest.created < leaseMs) {
      throw new Error(StorageError.Busy);
    }
    // 项目和上传记录都可能包含完整数据。移除它们时只留下可恢复补删的标记。
    await requestValue(projects.delete(id));
    await requestValue(cloud.delete(id));
    await requestValue(cloud.put({ id: deletionKey(id), confirmed: confirmed || existing?.confirmed === true } satisfies ProjectDeletion));
  });
  projectEvents.dispatchEvent(new CustomEvent('deleted', { detail: id }));
}

export async function isProjectDeleted(id: string): Promise<boolean> {
  const database = await open();
  const store = database.transaction(cloudStoreName).objectStore(cloudStoreName);
  return (await requestValue<ProjectDeletion | undefined>(store.get(deletionKey(id)))) !== undefined;
}

export async function listPendingProjectDeletions(): Promise<string[]> {
  const database = await open();
  const store = database.transaction(cloudStoreName).objectStore(cloudStoreName);
  const range = IDBKeyRange.bound(projectDeletionPrefix, projectDeletionPrefix + '\uffff');
  const rows = await requestValue<ProjectDeletion[]>(store.getAll(range));
  return rows.filter((marker) => !marker.confirmed).map((marker) => marker.id.slice(projectDeletionPrefix.length));
}

export function confirmProjectDeletion(id: string): Promise<void> {
  return projectTransaction(async (_projects, cloud) => {
    const key = deletionKey(id);
    const marker = await requestValue<ProjectDeletion | undefined>(cloud.get(key));
    if (marker && !marker.confirmed) await requestValue(cloud.put({ ...marker, confirmed: true }));
  });
}

export async function listProjectIds(): Promise<string[]> {
  return (await query((store) => store.getAllKeys())) as string[];
}

export async function localCloudState(id: string): Promise<WorkspaceRevision | undefined> {
  const database = await open();
  const tx = database.transaction(cloudStoreName, 'readonly');
  const saved = await requestValue<CloudState | undefined>(tx.objectStore(cloudStoreName).get(id));
  return saved?.confirmedRevision === saved?.revision ? saved : undefined;
}

export function prepareCloudWrite(id: string): Promise<CloudWrite | undefined> {
  return projectTransaction(async (projects, cloud) => {
    const [project, stored] = await Promise.all([
      requestValue<Project | undefined>(projects.get(id)),
      requestValue<CloudState | undefined>(cloud.get(id)),
    ]);
    if (!project) return undefined;
    const state = stored ?? initialCloudState(id);
    if (!stored) await requestValue(cloud.put(state));
    if (state.confirmedRevision === state.revision) return undefined;
    if (state.upload) return state.upload;
    const { revision, mutationId } = state;
    const body = JSON.stringify({ baseRevision: state.confirmedRevision, revision, mutationId, project });
    if (new TextEncoder().encode(body).byteLength > WORKSPACE_REQUEST_LIMIT) throw new Error(StorageError.CloudTooLarge);
    // 请求或回执丢失时先重传完全相同的快照，后续本地编辑保留在项目库等待下一轮。
    const upload = { revision, mutationId, body };
    await requestValue(cloud.put({ ...state, upload } satisfies CloudState));
    return upload;
  });
}

export function confirmCloudWrite(id: string, ack: WorkspaceRevision): Promise<boolean> {
  return projectTransaction(async (_projects, cloud) => {
    const state = await requestValue<CloudState | undefined>(cloud.get(id));
    if (!state) return false;
    if (state.upload?.revision === ack.revision && state.upload.mutationId === ack.mutationId) {
      state.confirmedRevision = ack.revision;
      delete state.upload;
      await requestValue(cloud.put(state));
    }
    return state.confirmedRevision === state.revision;
  });
}

function confirmedState(snapshot: WorkspaceProject): CloudState {
  return {
    id: snapshot.project.id,
    revision: snapshot.revision,
    confirmedRevision: snapshot.revision,
    mutationId: snapshot.mutationId,
  };
}

function restoredProject(remote: Project, local?: Project): Project {
  const restored = local ? { ...remote, dataRevision: Math.max(remote.dataRevision, local.dataRevision) + 1 } : remote;
  // 云端可能重新装入已被其他计划替换的旧草稿，旧页面持有的任何答卷修订都必须失效。
  return remote.plan ? { ...restored, plan: { ...remote.plan, answersRevision: crypto.randomUUID() } } : restored;
}

export function applyCloudProject(snapshot: WorkspaceProject): Promise<Project | undefined> {
  return projectTransaction(async (projects, cloud) => {
    const id = snapshot.project.id;
    if (await requestValue<ProjectDeletion | undefined>(cloud.get(deletionKey(id)))) return undefined;
    const [local, state] = await Promise.all([
      requestValue<Project | undefined>(projects.get(id)),
      requestValue<CloudState | undefined>(cloud.get(id)),
    ]);
    // 已有未确认的本地编辑只走显式冲突处理，普通拉取不会覆盖它。
    if (local && (!state || state.confirmedRevision !== state.revision || state.revision >= snapshot.revision)) return undefined;
    const restored = restoredProject(snapshot.project, local);
    await requestValue(projects.put(restored));
    await requestValue(cloud.put(confirmedState(snapshot)));
    return restored;
  });
}

export function resolveCloudConflict(snapshot: WorkspaceProject): Promise<{ copyId: string; project: Project } | undefined> {
  return projectTransaction(async (projects, cloud) => {
    const id = snapshot.project.id;
    if (await requestValue<ProjectDeletion | undefined>(cloud.get(deletionKey(id)))) return undefined;
    const [local, state] = await Promise.all([
      requestValue<Project | undefined>(projects.get(id)),
      requestValue<CloudState | undefined>(cloud.get(id)),
    ]);
    if (!local || (state && state.revision === state.confirmedRevision)) return undefined;
    if (local.runs.at(-1)?.status === RunStatus.Running) throw new Error(StorageError.Busy);
    const copy = { ...local, id: crypto.randomUUID(), updated: Date.now() };
    delete copy.autoPublishVersion;
    delete copy.autoPublished;
    const restored = restoredProject(snapshot.project, local);
    await requestValue(projects.put(restored));
    await requestValue(cloud.put(confirmedState(snapshot)));
    await requestValue(projects.add(copy));
    await requestValue(cloud.add(initialCloudState(copy.id)));
    return { copyId: copy.id, project: restored };
  });
}
