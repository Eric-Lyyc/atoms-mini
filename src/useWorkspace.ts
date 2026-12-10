import { useEffect, useRef, useState } from 'react';
import { checkArtifact, generateCandidate, GenerationError } from './agent';
import type { Stage } from './agent';
import { replay } from './demo';
import type { DataValue } from './preview';
import {
  commitVersion, createProject, finishRun, listProjects, projectLock, readProject, readRecoverableProject,
  resumePendingRun, saveBusinessData, saveCandidates, startRun, StorageError,
} from './storage';
import type { Project, Run, Version } from './storage';
import { Direction, ProjectKind, RunStatus } from './types';
import type { Candidate, Result } from './types';
import { t } from './copy';
import { CloudErrorCode, CloudRequestError, CloudSyncStatus, workspaceCloud, type SyncState } from './cloudWorkspace';

export type Health = {
  ok: true;
  generationEnabled: boolean;
  model?: string;
  comparisonSequential?: boolean;
};
type Attempt = { projectId: string; runId: string } & (
  { result: Result; restoredFrom?: string } | { candidates: Candidate[]; sequential: boolean }
);
type Activity = { id: string; start: number; stages: Partial<Record<Direction, Stage>> };

function projectLocation() {
  return /^#project\/([a-f\d-]{36})$/.exec(location.hash)?.[1] ?? null;
}

function goToProject(id?: string) {
  location.hash = id ? 'project/' + id : '';
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.message : 'save_failed';
}

export function useWorkspace() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState(projectLocation);
  const [health, setHealth] = useState<Health | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState<Activity | null>(null);
  const [cloudStates, setCloudStates] = useState<ReadonlyMap<string, SyncState>>(() => new Map());
  const [cloudReloads, setCloudReloads] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [cloudRestoreFailed, setCloudRestoreFailed] = useState(false);
  const [projectRestoreIssue, setProjectRestoreIssue] = useState<string | null>(null);
  const cloud = useRef<(ReturnType<typeof workspaceCloud> & { reload: () => void }) | null>(null);
  const [pendingSaves, setPendingSaves] = useState<ReadonlyMap<string, Attempt>>(() => new Map());
  const inFlight = useRef<AbortController | null>(null);
  const deferredSaves = useRef(new Map<string, Attempt>());
  const project = projects.find((item) => item.id === projectId);
  const pending = projectId ? pendingSaves.get(projectId) : undefined;

  function apply(project: Project) {
    setProjects((current) => [project, ...current.filter((item) => item.id !== project.id)].sort((a, b) => b.updated - a.updated));
  }

  useEffect(() => {
    let alive = true;
    let loadSequence = 0;
    function showRestored(project: Project) {
      // 同一次更新提交恢复后的数据和预览代次，重挂载的 iframe 只能收到新快照。
      apply(project);
      setCloudReloads((current) => new Map(current).set(project.id, (current.get(project.id) ?? 0) + 1));
      setProjectRestoreIssue((issue) => issue === project.id ? null : issue);
      if (projectLocation() === project.id) {
        setError((failure) => failure === StorageError.Missing ? '' : failure);
      }
    }
    async function loadProjects() {
      const id = projectLocation();
      const sequence = ++loadSequence;
      // 导航事件负责切换项目，迟到的读取或恢复失败只属于发起读取时的页面。
      const isCurrentLoad = () => alive && sequence === loadSequence && id === projectLocation();
      try {
        const local = await listProjects();
        if (!isCurrentLoad()) return;
        setProjects(local);
        if (!id || inFlight.current) return;
        if (!local.some((project) => project.id === id)) {
          if (!navigator.onLine) {
            setProjectRestoreIssue(id);
            return;
          }
          try {
            const restored = await sync.restore(id);
            if (!isCurrentLoad()) return;
            if (restored) showRestored(restored);
            else setProjectRestoreIssue((issue) => issue === id ? null : issue);
          } catch {
            if (isCurrentLoad()) setProjectRestoreIssue(id);
            return;
          }
        }
        if (!isCurrentLoad()) return;
        await readRecoverableProject(id, deferredSaves.current.get(id)?.runId);
        const current = await listProjects();
        if (isCurrentLoad()) {
          setError((error) => error === StorageError.Missing ? '' : error);
          setProjectRestoreIssue((issue) => issue === id ? null : issue);
          setProjects(current);
        }
      } catch (failure) {
        if (isCurrentLoad()) setError(errorCode(failure));
      }
    }
    const sync = workspaceCloud({
      state(id, status) {
        if (alive) setCloudStates((current) => new Map(current).set(id, status));
      },
      restored(project) {
        if (!alive) return;
        loadSequence += 1;
        showRestored(project);
        void loadProjects();
      },
      restoreFailed(failed) {
        if (alive) setCloudRestoreFailed(failed);
      },
    });
    cloud.current = { ...sync, reload: () => void loadProjects() };
    function routeChanged() {
      setError('');
      setProjectRestoreIssue(null);
      setDraft('');
      setProjectId(projectLocation());
      void loadProjects();
    }
    function connectionChanged() {
      setOnline(navigator.onLine);
      if (navigator.onLine) {
        void loadHealth();
        void loadProjects();
        sync.refresh();
      }
    }
    async function loadHealth() {
      try {
        const response = await fetch('/api/health', { cache: 'no-store' });
        const next = response.ok ? await response.json() as Health : null;
        if (alive) setHealth(next?.ok === true ? next : null);
      } catch {
        if (alive) setHealth(null);
      }
    }
    function focused() {
      void loadProjects();
      sync.refresh();
    }
    function terminate() {
      inFlight.current?.abort();
    }
    void loadProjects();
    void loadHealth();
    window.addEventListener('hashchange', routeChanged);
    sync.refresh();
    window.addEventListener('focus', focused);
    window.addEventListener('online', connectionChanged);
    window.addEventListener('offline', connectionChanged);
    window.addEventListener('pagehide', terminate);
    return () => {
      alive = false;
      window.removeEventListener('hashchange', routeChanged);
      sync.dispose();
      cloud.current = null;
      window.removeEventListener('focus', focused);
      window.removeEventListener('online', connectionChanged);
      window.removeEventListener('offline', connectionChanged);
      window.removeEventListener('pagehide', terminate);
    };
  }, []);

  async function openTarget(kind: ProjectKind, current?: Project) {
    if (current?.kind === kind) return current;
    const next = await createProject(kind);
    apply(next);
    if (projectLocation() !== next.id) {
      // 生成进行时不触发 hashchange 的输入清理，错误时仍可用原提示手动重试。
      window.history.pushState(null, '', '#project/' + next.id);
      setProjectId(next.id);
    }
    return next;
  }

  async function exclusive(work: (signal: AbortSignal, setOwner: (id: string) => void) => Promise<void>, lockProjectId?: string) {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    setError('');
    let ownerId = lockProjectId ?? projectLocation();
    const execute = () => work(controller.signal, (id) => { ownerId = id; });
    try {
      if (lockProjectId && navigator.locks) {
        await navigator.locks.request(projectLock(lockProjectId), { ifAvailable: true }, async (lock) => {
          if (!lock) throw new Error('busy');
          await execute();
        });
      } else {
        await execute();
      }
    } catch (failure) {
      if (projectLocation() === ownerId) setError(controller.signal.aborted ? 'interrupted' : errorCode(failure));
    } finally {
      inFlight.current = null;
      setActivity(null);
      setBusy(false);
    }
  }

  function makePending(targetId: string, value?: Attempt) {
    // 保存失败后，另一个项目的重试或放弃只影响自己的记录。
    if (value) deferredSaves.current.set(targetId, value);
    else if (!deferredSaves.current.delete(targetId)) return;
    setPendingSaves(new Map(deferredSaves.current));
  }

  async function persist(attempt: Attempt, signal: AbortSignal) {
    try {
      if ('candidates' in attempt) {
        signal.throwIfAborted();
        apply(await saveCandidates(attempt.projectId, attempt.runId, attempt.candidates, attempt.sequential));
      } else {
        const latest = await readProject(attempt.projectId);
        // 回放随首屏加载，离线使用同一验证器。正式版本以最新业务数据再次检查。
        await checkArtifact(attempt.result.artifact, latest.data, { signal, replay: latest.kind === ProjectKind.Replay });
        signal.throwIfAborted();
        apply(await commitVersion(latest.id, attempt.runId, attempt.result.artifact, latest.dataRevision, attempt.result.metrics, attempt.restoredFrom));
      }
    } catch (failure) {
      const code = errorCode(failure);
      if (code === StorageError.SaveFailed || code === StorageError.Conflict) {
        makePending(attempt.projectId, attempt);
      }
      throw failure;
    }
    makePending(attempt.projectId);
    if (projectLocation() === attempt.projectId) setDraft('');
  }

  async function withRun(target: Project, prompt: string, signal: AbortSignal, runWork: (run: Run) => Promise<void>) {
    const run = await startRun(target.id, prompt);
    try {
      apply(await readProject(target.id));
      await runWork(run);
    } catch (failure) {
      if (deferredSaves.current.get(target.id)?.runId !== run.id) {
        await finishRun(target.id, run.id, signal.aborted ? RunStatus.Interrupted : RunStatus.Failed, errorCode(failure))
          .then(apply).catch(() => undefined);
      }
      throw failure;
    }
  }

  async function generate(race: boolean) {
    const prompt = draft.trim();
    if (!prompt || !health?.generationEnabled || !online || pending || project?.kind === ProjectKind.Replay) return;
    await exclusive(async (signal, setOwner) => {
      const target = await openTarget(ProjectKind.Real, project);
      setOwner(target.id);
      const execute = () => withRun(target, prompt, signal, async (run) => {
        const current = await readProject(target.id);
        const previous = current.versions.find((version) => version.id === run.base)?.artifact.html;
        const directions = race ? [Direction.A, Direction.B] : [Direction.Single];
        const started = Date.now();
        const sequential = race && !!health.comparisonSequential;
        let repairCount = 0;
        const candidate = (direction: Direction) => generateCandidate({ prompt, previous, direction }, current.data, signal, (stage, branch) => {
          setActivity((last) => ({ id: target.id, start: started, stages: { ...last?.stages, [branch]: stage } }));
        }, () => {
          if (repairCount >= 1 || signal.aborted) return false;
          repairCount += 1;
          return true;
        });
        const results = sequential ? [await candidate(Direction.A), await candidate(Direction.B)] : await Promise.all(directions.map(candidate));
        signal.throwIfAborted();
        if (race) {
          if (!results.some((item) => item.result)) throw new GenerationError(results[0]?.error ?? 'invalid_output');
          await persist({ projectId: target.id, runId: run.id, candidates: results, sequential }, signal);
          return;
        }
        const outcome = results[0];
        if (!outcome.result) throw new GenerationError(outcome.error ?? 'invalid_output');
        await persist({ projectId: target.id, runId: run.id, result: outcome.result }, signal);
      });
      // 新项目建成后才有锁名；已有项目在 exclusive 中已经取得锁。
      if (!project && navigator.locks) await navigator.locks.request(projectLock(target.id), execute);
      else await execute();
    }, project?.id);
  }

  async function openReplay() {
    await exclusive(async (signal, setOwner) => {
      const target = await openTarget(ProjectKind.Replay);
      setOwner(target.id);
      const execute = () => withRun(target, t('replayButton'), signal, (run) =>
        persist({ projectId: target.id, runId: run.id, result: replay() }, signal));
      if (navigator.locks) await navigator.locks.request(projectLock(target.id), execute);
      else await execute();
    });
  }

  async function choose(result: Result) {
    const run = project?.runs.at(-1);
    if (!project || !run || run.status !== RunStatus.Comparing) return;
    await exclusive((signal) => persist({ projectId: project.id, runId: run.id, result }, signal), project.id);
  }

  async function discardCompare() {
    const run = project?.runs.at(-1);
    if (!project || !run || run.status !== RunStatus.Comparing) return;
    await exclusive(async () => {
      apply(await finishRun(project.id, run.id, RunStatus.Interrupted));
      makePending(project.id);
      if (projectLocation() === project.id) setDraft(run.prompt);
    }, project.id);
  }

  async function restore(version: Version) {
    if (!project) return;
    await exclusive((signal) => withRun(project, t('restore'), signal, (run) => persist({
      projectId: project.id, runId: run.id, result: { artifact: version.artifact, metrics: version.metrics }, restoredFrom: version.id,
    }, signal)), project.id);
  }

  async function retrySave() {
    if (!pending) return;
    await exclusive(async (signal) => {
      try {
        await resumePendingRun(pending.projectId, pending.runId);
      } catch (failure) {
        if (errorCode(failure) === StorageError.Conflict) makePending(pending.projectId);
        throw failure;
      }
      await persist(pending, signal);
    }, pending.projectId);
  }

  async function discardSave() {
    if (!pending) return;
    await exclusive(async () => {
      apply(await finishRun(pending.projectId, pending.runId, RunStatus.Interrupted));
      makePending(pending.projectId);
    }, pending.projectId);
  }

  async function save(id: string, versionId: string, revision: number, data: DataValue) {
    try {
      const next = await saveBusinessData(id, versionId, revision, data);
      apply(next);
      return next.dataRevision;
    } catch (failure) {
      if (projectLocation() === id) setError(errorCode(failure));
      throw failure;
    }
  }

  async function resolveCloud(id: string) {
    try {
      await cloud.current?.resolve(id);
    } catch (failure) {
      const error = failure instanceof CloudRequestError ? failure.code : CloudErrorCode.Unavailable;
      setCloudStates((current) => new Map(current).set(id, { status: CloudSyncStatus.Conflict, error }));
    }
  }

  return {
    project, projects, projectId, health, online, busy, activity, error, draft, setDraft, save,
    cloudState: projectId ? cloudStates.get(projectId) : undefined,
    cloudReload: projectId ? cloudReloads.get(projectId) ?? 0 : 0,
    cloudRestoreFailed,
    projectRestoreFailed: projectId !== null && projectRestoreIssue === projectId,
    retryCloud(id?: string) {
      if (id) cloud.current?.retry(id);
      else {
        cloud.current?.reload();
        cloud.current?.refresh();
      }
    },
    resolveCloud,
    open: goToProject, openReplay, generate, choose, discardCompare, restore,
    pending: !!pending,
    retrySave, discardSave,
    stop: () => inFlight.current?.abort(),
  };
}
