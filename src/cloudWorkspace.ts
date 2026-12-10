import type { WorkspaceProject, WorkspaceProjectList, WorkspaceRevision } from './cloudProtocol';
import {
  applyCloudProject, confirmCloudWrite, listProjectIds, localCloudState, onProjectChange,
  prepareCloudWrite, resolveCloudConflict, StorageError, type Project,
} from './storage';

export enum CloudSyncStatus {
  Pending = 'pending',
  Syncing = 'syncing',
  Synced = 'synced',
  Failed = 'failed',
  Conflict = 'conflict',
}

export enum CloudErrorCode {
  Conflict = 'workspace_revision_conflict',
  Disabled = 'writes_disabled',
  Unavailable = 'service_unavailable',
  RateLimited = 'rate_limited',
  TooLarge = 'payload_too_large',
  NotFound = 'not_found',
  InvalidRequest = 'invalid_request',
}

export type SyncState = { status: CloudSyncStatus; error?: CloudErrorCode };
const workspacePath = '/api/workspace/projects';
const identityDatabase = 'atoms-mini-identity';
const identityStore = 'credentials';
const requestTimeout = 20_000;
let identity: Promise<string> | undefined;

export function workspaceIdentity(): Promise<string> {
  identity ??= new Promise<string>((resolve, reject) => {
    const opening = indexedDB.open(identityDatabase, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore(identityStore);
    opening.onerror = () => reject(new Error(StorageError.SaveFailed));
    opening.onsuccess = () => {
      const database = opening.result;
      const tx = database.transaction(identityStore, 'readwrite');
      const store = tx.objectStore(identityStore);
      const found = store.get('workspace');
      let credential: string;
      found.onsuccess = () => {
        if (typeof found.result === 'string') {
          credential = found.result;
        } else {
          const bytes = crypto.getRandomValues(new Uint8Array(32));
          credential = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
          // 同一个写事务内读写身份，首次同时打开多个标签页也只会生成一份凭证。
          store.put(credential, 'workspace');
        }
      };
      tx.oncomplete = () => { database.close(); resolve(credential); };
      tx.onabort = () => { database.close(); reject(new Error(StorageError.SaveFailed)); };
    };
  }).catch((error) => {
    identity = undefined;
    throw error;
  });
  return identity;
}

export class CloudRequestError extends Error {
  constructor(readonly code: CloudErrorCode, readonly retryAfter = 0) { super(code); }
}

export async function cloudJson<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(requestTimeout);
  const response = await fetch(path, {
    ...init,
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { code?: CloudErrorCode } | null;
    const known = Object.values(CloudErrorCode).find((code) => code === payload?.code);
    const code = known ?? (response.status === 404 ? CloudErrorCode.NotFound : CloudErrorCode.Unavailable);
    const retryAfter = response.status === 429 ? Number(response.headers.get('Retry-After')) || 60 : 0;
    throw new CloudRequestError(code, retryAfter);
  }
  return await response.json() as T;
}

async function privateRequest<T>(path: string, signal: AbortSignal, body?: string): Promise<T> {
  const headers = new Headers({ Authorization: 'Bearer ' + await workspaceIdentity() });
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return cloudJson<T>(path, { headers, method: body === undefined ? 'GET' : 'PUT', body }, signal);
}

async function remoteProject(id: string, signal: AbortSignal): Promise<WorkspaceProject | undefined> {
  try {
    const result = await privateRequest<WorkspaceProject>(workspacePath + '/' + id, signal);
    if (result.project.id !== id || !Number.isSafeInteger(result.revision) || result.revision <= 0) {
      throw new CloudRequestError(CloudErrorCode.Unavailable);
    }
    return result;
  } catch (error) {
    if (error instanceof CloudRequestError && error.code === CloudErrorCode.NotFound) return undefined;
    throw error;
  }
}

function sameRevision(expected: WorkspaceRevision, received: WorkspaceRevision): boolean {
  return received.revision === expected.revision && received.mutationId === expected.mutationId;
}

type WorkspaceCloudOptions = {
  state: (id: string, state: SyncState) => void;
  restored: (project: Project) => void;
  restoreFailed: (failed: boolean) => void;
};

export function workspaceCloud(options: WorkspaceCloudOptions) {
  const stop = new AbortController();
  const queued = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let scan = false;
  let pull = false;
  let resumeAt = 0;

  function schedule(): void {
    if (running || timer || stop.signal.aborted || !navigator.onLine) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, Math.max(250, resumeAt - Date.now()));
  }

  function enqueue(id: string): void {
    queued.add(id);
    options.state(id, { status: CloudSyncStatus.Pending });
    schedule();
  }

  async function restore(id: string): Promise<Project | undefined> {
    const snapshot = await remoteProject(id, stop.signal);
    if (!snapshot) return undefined;
    const project = await applyCloudProject(snapshot);
    if (project) options.state(id, { status: CloudSyncStatus.Synced });
    return project;
  }

  async function restoreMissing(): Promise<void> {
    const local = new Set(await listProjectIds());
    let cursor: string | null = null;
    do {
      const query: string = cursor ? '?cursor=' + encodeURIComponent(cursor) : '';
      const result = await privateRequest<WorkspaceProjectList>(workspacePath + query, stop.signal);
      for (const remote of result.projects) {
        const existing = local.has(remote.id) ? await localCloudState(remote.id) : undefined;
        if (local.has(remote.id) && (!existing || existing.revision >= remote.revision)) continue;
        const restored = await restore(remote.id);
        if (restored && !stop.signal.aborted) options.restored(restored);
      }
      cursor = result.cursor;
    } while (cursor && !stop.signal.aborted);
  }

  async function upload(id: string): Promise<void> {
    const send = async () => {
      const attempt = await prepareCloudWrite(id);
      if (!attempt) {
        options.state(id, { status: CloudSyncStatus.Synced });
        return;
      }
      options.state(id, { status: CloudSyncStatus.Syncing });
      let ack: WorkspaceRevision;
      try {
        ack = await privateRequest<WorkspaceRevision>(workspacePath + '/' + id, stop.signal, attempt.body);
      } catch (error) {
        if (!(error instanceof CloudRequestError) || error.code !== CloudErrorCode.Conflict) throw error;
        const remote = await remoteProject(id, stop.signal);
        if (!remote || !sameRevision(attempt, remote)) throw error;
        ack = remote;
      }
      if (!sameRevision(attempt, ack)) throw new CloudRequestError(CloudErrorCode.Unavailable);
      const complete = await confirmCloudWrite(id, ack);
      if (complete) options.state(id, { status: CloudSyncStatus.Synced });
      else enqueue(id);
    };
    // 跨标签页优先用 Web Locks 合并传输，存储层幂等快照和云端 CAS 负责最后校验。
    if (navigator.locks) await navigator.locks.request('atoms-mini:cloud:' + id, { signal: stop.signal }, send);
    else await send();
  }

  async function flush(): Promise<void> {
    if (running || stop.signal.aborted || !navigator.onLine) return;
    running = true;
    try {
      if (pull) {
        pull = false;
        try {
          await restoreMissing();
          if (!stop.signal.aborted) options.restoreFailed(false);
        } catch {
          if (!stop.signal.aborted) options.restoreFailed(true);
        }
      }
      if (scan) {
        scan = false;
        for (const id of await listProjectIds()) queued.add(id);
      }
      const batch = Array.from(queued);
      for (const [index, id] of batch.entries()) {
        if (stop.signal.aborted || !navigator.onLine) break;
        queued.delete(id);
        try {
          await upload(id);
        } catch (error) {
          if (stop.signal.aborted) break;
          const kind = error instanceof CloudRequestError ? error.code :
            error instanceof Error && error.message === StorageError.CloudTooLarge ? CloudErrorCode.TooLarge : CloudErrorCode.Unavailable;
          options.state(id, {
            status: kind === CloudErrorCode.Conflict ? CloudSyncStatus.Conflict : CloudSyncStatus.Failed,
            error: kind,
          });
          if (error instanceof CloudRequestError && error.code === CloudErrorCode.RateLimited) {
            // 退避期间也保留当前任务，避免逐一碰到同一个免费限额。
            resumeAt = Date.now() + error.retryAfter * 1000;
            queued.add(id);
            for (const waiting of batch.slice(index + 1)) options.state(waiting, { status: CloudSyncStatus.Pending });
            break;
          }
        }
      }
    } catch {
      if (!stop.signal.aborted) options.restoreFailed(true);
    } finally {
      running = false;
      if (queued.size || scan || pull) schedule();
    }
  }

  const unsubscribe = onProjectChange(enqueue);
  return {
    refresh() {
      pull = true;
      scan = true;
      schedule();
    },
    retry: enqueue,
    restore,
    async resolve(id: string) {
      const snapshot = await remoteProject(id, stop.signal);
      if (!snapshot) throw new CloudRequestError(CloudErrorCode.Conflict);
      const resolved = await resolveCloudConflict(snapshot);
      if (!resolved) return;
      enqueue(resolved.copyId);
      options.state(id, { status: CloudSyncStatus.Synced });
      options.restored(resolved.project);
    },
    dispose() {
      stop.abort();
      clearTimeout(timer);
      unsubscribe();
    },
  };
}
