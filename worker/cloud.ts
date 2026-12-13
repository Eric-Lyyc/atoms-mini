import {
  PUBLISH_REQUEST_LIMIT, PUBLISH_SOURCE_LIMIT, PUBLISH_TITLE_LIMIT, UUID_PATTERN, WORKSPACE_REQUEST_LIMIT,
  type PublicWork, type PublicWorkList, type WorkSnapshot, type WorkspaceProject, type WorkspaceProjectSummary, type WorkspaceRevision, type WorkspaceWrite,
} from '../src/cloudProtocol';
import { DATA_LIMIT, encodeData, validateSource, type DataValue } from '../src/previewRuntime';
import { ProjectKind, RunStatus } from '../src/types';
import { ErrorCode, GenerationError, isRecord, jsonError, JSON_HEADERS, mediaType, readRequestJson } from './protocol';

interface RateLimit {
  limit(input: { key: string }): Promise<{ success: boolean }>;
}

interface ObjectNamespace {
  idFromName(name: string): object;
  get(id: object): { fetch(request: Request): Promise<Response> };
}

interface StorageReaderWriter {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export interface ObjectStorage extends StorageReaderWriter {
  transaction<T>(action: (transaction: StorageReaderWriter) => Promise<T>): Promise<T>;
  list<T>(options: { prefix: string; startAfter?: string; limit: number }): Promise<Map<string, T>>;
}

export interface CloudEnv {
  WORKSPACE_STORE?: ObjectNamespace;
  PUBLISHED_WORKS?: ObjectNamespace;
  WORKSPACE_SYNC_ENABLED?: string;
  PUBLISHING_ENABLED?: string;
  WORKSPACE_WRITE_RATE_LIMIT?: RateLimit;
  WORKSPACE_IP_RATE_LIMIT?: RateLimit;
  PUBLISH_WRITE_RATE_LIMIT?: RateLimit;
  PUBLISHED_WORKS_BLOCKED_IDS?: string;
}

const workspaceRoot = '/api/workspace/projects';
const worksRoot = '/api/works';
const directoryPath = '/api/works/directory';
const directoryName = 'public-work-directory';
const directoryPrefix = 'listed:';
const workPageSize = 18;
const metadataPrefix = 'meta:';
const workspaceDeletionPrefix = 'deleted:';
const workKey = 'work';
const workspacePageSize = 50;
const credentialPattern = /^Bearer ([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/;
const encoder = new TextEncoder();

function uuid(input: unknown): input is string {
  return typeof input === 'string' && UUID_PATTERN.test(input);
}

function invalidRequest(status = 400): never {
  throw new GenerationError(status === 404 ? ErrorCode.NotFound : ErrorCode.InvalidRequest, status);
}

function ok(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: JSON_HEADERS });
}

function exactFields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function dataValue(value: unknown): DataValue {
  try {
    // 和预览桥使用同一套 JSON 大小与嵌套限制，历史数据恢复后可以直接启动。
    return JSON.parse(encodeData(value, DATA_LIMIT)) as DataValue;
  } catch (error) {
    if (error instanceof Error && /exceeds/.test(error.message)) {
      throw new GenerationError(ErrorCode.PayloadTooLarge, 413);
    }
    return invalidRequest();
  }
}

async function callCloud(action: () => Promise<Response>): Promise<Response> {
  try {
    return await action();
  } catch (error) {
    return jsonError(error instanceof GenerationError ? error : new GenerationError(ErrorCode.ServiceUnavailable, 503));
  }
}

async function limited(limiter: RateLimit, key: string): Promise<void> {
  if (!(await limiter.limit({ key })).success) throw new GenerationError(ErrorCode.RateLimited, 429);
}

function checkWrite(request: Request, url: URL, enabled: string | undefined): void {
  if (request.headers.get('origin') !== url.origin) throw new GenerationError(ErrorCode.InvalidOrigin, 403);
  if (enabled !== 'true') throw new GenerationError(ErrorCode.WritesDisabled, 503);
  if (request.method !== 'DELETE' && mediaType(request.headers) !== 'application/json') throw new GenerationError(ErrorCode.InvalidContentType, 415);
}

async function workspaceName(request: Request): Promise<string> {
  const match = credentialPattern.exec(request.headers.get('Authorization') ?? '');
  if (!match) throw new GenerationError(ErrorCode.InvalidWorkspaceCredential, 401);
  return hashHex(match[1]);
}

async function hashHex(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function objectRequest(namespace: ObjectNamespace, name: string, request: Request): Promise<Response> {
  const headers = new Headers();
  for (const name of ['Content-Type', 'Content-Length']) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  // 只传递对象读写所需的头部，工作区凭证在网关完成寻址后不进入存储层。
  return namespace.get(namespace.idFromName(name)).fetch(new Request(request, { headers }));
}

function methodNotAllowed(allow: string): Response {
  return jsonError(new GenerationError(ErrorCode.MethodNotAllowed, 405), { Allow: allow });
}

function blockedWork(env: CloudEnv, id: string): boolean {
  return env.PUBLISHED_WORKS_BLOCKED_IDS?.split(',').some((blocked) => blocked.trim() === id) ?? false;
}

async function projectPublication(request: Request, url: URL, env: CloudEnv, projectId: string, ip: string): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'PUT') return methodNotAllowed('GET, PUT');
  const scope = await workspaceName(request);
  if (!env.PUBLISHED_WORKS) throw new GenerationError(ErrorCode.ServiceUnavailable, 503);
  // 同一匿名工作区的同一项目始终路由到一个作品对象，公开 UUID 不包含项目 ID 或凭证。
  const hex = await hashHex(`${scope}:publication:${projectId}`);
  // 以摘要的前 128 位生成自定义 UUID v8，沿用现有公开链接格式。
  const variant = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  if (request.method === 'GET') {
    const status = await objectRequest(env.PUBLISHED_WORKS, id, new Request(request, { method: 'HEAD' }));
    if (status.status === 404) return ok({ id: null });
    return status.ok ? ok({ id }) : status;
  }
  checkWrite(request, url, env.PUBLISHING_ENABLED);
  if (!env.PUBLISH_WRITE_RATE_LIMIT) throw new GenerationError(ErrorCode.ServiceUnavailable, 503);
  await limited(env.PUBLISH_WRITE_RATE_LIMIT, ip);
  const result = await objectRequest(env.PUBLISHED_WORKS, id, request);
  if (!result.ok) return result;
  // 目录只使用已保存快照的标题，重试可以补齐目录，且不会覆盖首次快照。
  const entry = await result.json() as { title: string };
  const indexed = await objectRequest(env.PUBLISHED_WORKS, directoryName, new Request(new URL(directoryPath, url), {
    method: 'PUT', body: JSON.stringify({ id, title: entry.title }),
  }));
  return indexed.ok ? ok({ id }, result.status) : indexed;
}

export function cloudRequest(request: Request, url: URL, env: CloudEnv): Promise<Response> | undefined {
  const path = url.pathname;
  const method = request.method;
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  if (path === workspaceRoot || path.startsWith(workspaceRoot + '/')) {
    return callCloud(async () => {
      const list = path === workspaceRoot;
      const [projectId, subpath, ...rest] = path.slice(workspaceRoot.length + 1).split('/');
      if (!list && (!uuid(projectId) || rest.length || (subpath !== undefined && subpath !== 'publication'))) return invalidRequest(404);
      if (subpath === 'publication') return projectPublication(request, url, env, projectId, ip);
      if (method !== 'GET' && (list || (method !== 'PUT' && method !== 'DELETE'))) {
        return methodNotAllowed(list ? 'GET' : 'GET, PUT, DELETE');
      }
      const scope = await workspaceName(request);
      if (method !== 'GET') {
        checkWrite(request, url, env.WORKSPACE_SYNC_ENABLED);
        if (!env.WORKSPACE_WRITE_RATE_LIMIT || !env.WORKSPACE_IP_RATE_LIMIT) {
          throw new GenerationError(ErrorCode.ServiceUnavailable, 503);
        }
        await limited(env.WORKSPACE_IP_RATE_LIMIT, ip);
        await limited(env.WORKSPACE_WRITE_RATE_LIMIT, scope);
      }
      if (!env.WORKSPACE_STORE) throw new GenerationError(ErrorCode.ServiceUnavailable, 503);
      return objectRequest(env.WORKSPACE_STORE, scope, request);
    });
  }
  if (path === worksRoot || path.startsWith(worksRoot + '/')) {
    return callCloud(async () => {
      if (method !== 'GET') return methodNotAllowed('GET');
      if (!env.PUBLISHED_WORKS) throw new GenerationError(ErrorCode.ServiceUnavailable, 503);
      if (path === worksRoot) {
        const target = new URL(directoryPath + url.search, url);
        const result = await objectRequest(env.PUBLISHED_WORKS, directoryName, new Request(target));
        if (!result.ok) return result;
        const page = await result.json() as PublicWorkList;
        return ok({ ...page, works: page.works.filter(({ id }) => !blockedWork(env, id)) });
      }
      const id = path.slice(worksRoot.length + 1);
      if (!uuid(id) || blockedWork(env, id)) return invalidRequest(404);
      return objectRequest(env.PUBLISHED_WORKS, id, request);
    });
  }
  return undefined;
}

function validProject(value: unknown, id: string): value is WorkspaceProject['project'] {
  if (!isRecord(value) || value.id !== id || typeof value.title !== 'string' ||
      (value.kind !== ProjectKind.Real && value.kind !== ProjectKind.Replay) ||
      !revision(value.updated) || !revision(value.dataRevision) ||
      !Array.isArray(value.versions) || !Array.isArray(value.runs) || !Array.isArray(value.messages)) return false;

  const versionsValid = value.versions.every((item: unknown) => isRecord(item) && uuid(item.id) &&
    revision(item.created) && isRecord(item.artifact) && typeof item.artifact.html === 'string' &&
    typeof item.artifact.title === 'string' && typeof item.artifact.summary === 'string' &&
    Array.isArray(item.artifact.plan) && Array.isArray(item.artifact.limitations) && isRecord(item.metrics));
  const currentValid = value.currentId === null || value.versions.some((item) => item.id === value.currentId);
  const publicationValid = value.autoPublishVersion === undefined || value.versions.some((item) => item.id === value.autoPublishVersion);
  if (!publicationValid || (value.autoPublished !== undefined && (value.autoPublished !== true || !value.autoPublishVersion))) return false;
  const runsValid = value.runs.every((item: unknown) => isRecord(item) && uuid(item.id) &&
    revision(item.created) && typeof item.prompt === 'string' && Object.values(RunStatus).some((status) => status === item.status));
  const messagesValid = value.messages.every((item: unknown) => isRecord(item) && uuid(item.runId) &&
    typeof item.text === 'string' && (item.speaker === 'user' || item.speaker === 'assistant'));
  if (!versionsValid || !currentValid || !runsValid || !messagesValid) return false;
  dataValue(value.data);
  return true;
}

function workspaceWrite(input: unknown, id: string): WorkspaceWrite {
  if (!exactFields(input, ['baseRevision', 'revision', 'mutationId', 'project']) ||
      !revision(input.baseRevision) || !revision(input.revision) || input.revision <= 0 ||
      !uuid(input.mutationId) || !validProject(input.project, id)) return invalidRequest();
  return { baseRevision: input.baseRevision, revision: input.revision, mutationId: input.mutationId, project: input.project };
}

export class WorkspaceStore {
  constructor(private readonly state: { storage: ObjectStorage }) {}

  fetch(request: Request): Promise<Response> {
    return callCloud(async () => {
      const url = new URL(request.url);
      const storage = this.state.storage;
      if (url.pathname === workspaceRoot) {
        const cursor = url.searchParams.get('cursor');
        if (cursor !== null && !uuid(cursor)) return invalidRequest();
        const rows = await storage.list<WorkspaceProjectSummary>({
          prefix: metadataPrefix,
          startAfter: cursor ? metadataPrefix + cursor : undefined,
          limit: workspacePageSize + 1,
        });
        const projects = Array.from(rows.values()).slice(0, workspacePageSize);
        return ok({ projects, cursor: rows.size > workspacePageSize ? projects.at(-1)?.id : null });
      }

      const id = url.pathname.slice(workspaceRoot.length + 1);
      const key = 'project:' + id;
      if (request.method === 'GET') {
        const snapshot = await storage.get<WorkspaceProject>(key);
        return snapshot ? ok(snapshot) : invalidRequest(404);
      }
      const marker = workspaceDeletionPrefix + id;
      if (request.method === 'DELETE') {
        await storage.transaction(async (transaction) => {
          // 即使未上传过项目也留下标记，防止断线期间排队的首个快照稍后创建同一个 ID。
          if (await transaction.get<boolean>(marker)) return;
          await transaction.delete(key);
          await transaction.delete(metadataPrefix + id);
          await transaction.put(marker, true);
        });
        return ok({ deleted: true });
      }
      const input = workspaceWrite(await readRequestJson(request, WORKSPACE_REQUEST_LIMIT), id);
      const result = await storage.transaction(async (transaction) => {
        if (await transaction.get<boolean>(marker)) {
          throw new GenerationError(ErrorCode.WorkspaceProjectDeleted, 410);
        }
        const stored = await transaction.get<WorkspaceRevision>(metadataPrefix + id);
        const ack = { revision: input.revision, mutationId: input.mutationId };
        if (stored?.revision === ack.revision && stored.mutationId === ack.mutationId) return ack;
        const previous = stored?.revision ?? 0;
        if (input.baseRevision !== previous || input.revision <= previous) return undefined;
        // 元数据用于分页和 CAS，快照用于恢复，两者须在同一个事务中提交。
        await transaction.put(key, { ...ack, project: input.project } satisfies WorkspaceProject);
        await transaction.put(metadataPrefix + id, { ...ack, id } satisfies WorkspaceProjectSummary);
        return ack;
      });
      return result ? ok(result) : jsonError(new GenerationError(ErrorCode.WorkspaceRevisionConflict, 409));
    });
  }
}

function workSnapshot(input: unknown): WorkSnapshot {
  if (!exactFields(input, ['title', 'html', 'data']) ||
      typeof input.title !== 'string' || !input.title.trim() || input.title.length > PUBLISH_TITLE_LIMIT ||
      typeof input.html !== 'string' || !input.html.trim()) return invalidRequest();

  if (encoder.encode(input.html).byteLength > PUBLISH_SOURCE_LIMIT) {
    throw new GenerationError(ErrorCode.PayloadTooLarge, 413);
  }
  try {
    validateSource(input.html);
  } catch {
    return invalidRequest();
  }
  return { title: input.title, html: input.html, data: dataValue(input.data) };
}

async function workDirectory(request: Request, storage: ObjectStorage, url: URL): Promise<Response> {
  if (request.method === 'GET') {
    const cursor = url.searchParams.get('cursor');
    if (cursor !== null && (!/^\d{16}:/.test(cursor) || !uuid(cursor.slice(17)))) return invalidRequest();
    const rows = await storage.list<PublicWork>({ prefix: directoryPrefix,
      startAfter: cursor ? directoryPrefix + cursor : undefined, limit: workPageSize + 1 });
    const page = Array.from(rows).slice(0, workPageSize);
    return ok({ works: page.map(([, item]) => item),
      cursor: rows.size > workPageSize ? page.at(-1)?.[0].slice(directoryPrefix.length) : null });
  }
  if (request.method !== 'PUT') return methodNotAllowed('GET, PUT');
  const input = await readRequestJson(request, 1024);
  if (!exactFields(input, ['id', 'title']) || !uuid(input.id) || typeof input.title !== 'string' ||
      !input.title.trim() || input.title.length > PUBLISH_TITLE_LIMIT) return invalidRequest();
  const work: PublicWork = { id: input.id, title: input.title };
  const marker = 'entry:' + work.id;
  // 反向时间戳让现有前缀分页按发布时间倒序，标记防止重试重复入列。
  const rank = String(Number.MAX_SAFE_INTEGER - Date.now()).padStart(16, '0');
  await storage.transaction(async (transaction) => {
    if (await transaction.get(marker)) return;
    await transaction.put(directoryPrefix + rank + ':' + work.id, work);
    await transaction.put(marker, true);
  });
  return new Response(null, { status: 204 });
}

export class PublishedWork {
  constructor(private readonly state: { storage: ObjectStorage }) {}

  fetch(request: Request): Promise<Response> {
    return callCloud(async () => {
      const storage = this.state.storage;
      const url = new URL(request.url);
      if (url.pathname === directoryPath) return workDirectory(request, storage, url);
      if (request.method === 'GET') {
        const snapshot = await storage.get<WorkSnapshot>(workKey);
        return snapshot ? ok(snapshot) : invalidRequest(404);
      }
      if (request.method === 'HEAD') {
        return new Response(null, { status: await storage.get(workKey) ? 200 : 404 });
      }
      if (request.method !== 'PUT') return methodNotAllowed('GET, HEAD, PUT');
      const snapshot = workSnapshot(await readRequestJson(request, PUBLISH_REQUEST_LIMIT));
      const result = await storage.transaction(async (transaction) => {
        // 首次快照在一个事务内提交，重试和并发确认均返回同一个已保存作品。
        const stored = await transaction.get<WorkSnapshot>(workKey);
        if (stored) return { status: 200, title: stored.title };
        await transaction.put(workKey, snapshot);
        return { status: 201, title: snapshot.title };
      });
      return ok({ title: result.title }, result.status);
    });
  }
}
