import type { DataValue } from './preview';
import type { Artifact, Candidate, Metrics } from './types';
import { ProjectKind, RunStatus } from './types';

export { ProjectKind, RunStatus } from './types';

export enum StorageError {
  Conflict = 'conflict',
  Busy = 'busy',
  Missing = 'missing',
  SaveFailed = 'save_failed',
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
};

const storeName = 'projects';
// 无 Web Locks 的浏览器也要覆盖两路顺序生成、一次修复与启动校验的最大时长。
const leaseMs = 7 * 60_000;
let connection: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  connection ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('atoms-mini', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: 'id' });
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close();
        connection = undefined;
      };
      resolve(request.result);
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

// 读取、校验和写入使用同一个事务。并发标签页不会读到相同的可写修订号。
async function modify<T>(id: string, change: (project: Project) => T): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    const request = store.get(id);
    let value: T;
    let failure: unknown;
    request.onsuccess = () => {
      try {
        const project = request.result as Project | undefined;
        if (!project) throw new Error(StorageError.Missing);
        value = change(project);
        project.updated = Date.now();
        store.put(project);
      } catch (error) {
        // IndexedDB 同步错误和事务中止均走同一保存失败入口。
        failure = error instanceof DOMException ? undefined : error;
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve(value);
    transaction.onabort = () => reject(failure ?? new Error(StorageError.SaveFailed));
  });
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

export async function createProject(kind: ProjectKind, title = ''): Promise<Project> {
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
  };
  await query((store) => store.add(project), 'readwrite');
  return project;
}

export async function startRun(id: string, prompt: string): Promise<Run> {
  return modify(id, (project) => {
    const previous = project.runs.at(-1);
    if (previous?.status === RunStatus.Comparing) throw new Error(StorageError.Busy);
    if (previous?.status === RunStatus.Running) {
      if (Date.now() - previous.created < leaseMs) throw new Error(StorageError.Busy);
      previous.status = RunStatus.Interrupted;
    }
    const run: Run = { id: crypto.randomUUID(), prompt, created: Date.now(), base: project.currentId, status: RunStatus.Running };
    project.runs.push(run);
    project.messages.push({ speaker: 'user', text: prompt, runId: run.id });
    return run;
  });
}

// 新标签页只在取得同名 Web Lock 后标记中断，避免把另一个窗口仍在运行的任务当成失败。
export async function readRecoverableProject(id: string, localPendingRun?: string): Promise<Project> {
  const project = await readProject(id);
  const last = project.runs.at(-1);
  if (last?.status !== RunStatus.Running || last.id === localPendingRun || !navigator.locks) return project;
  return navigator.locks.request(projectLock(id), { ifAvailable: true }, async (lock) => {
    if (!lock) return readProject(id);
    await finishRun(id, last.id, RunStatus.Interrupted);
    return readProject(id);
  });
}

export function projectLock(id: string): string {
  return 'atoms-mini:' + id;
}

export function finishRun(id: string, runId: string, status: RunStatus.Failed | RunStatus.Interrupted, error?: string): Promise<Project> {
  return modify(id, (project) => {
    const run = project.runs.at(-1);
    if (run?.id === runId && (run.status === RunStatus.Running || run.status === RunStatus.Comparing)) {
      run.status = status;
      run.error = error;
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
    project.title = artifact.title;
    run.status = RunStatus.Done;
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
