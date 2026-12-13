import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { PublishedWork, WorkspaceStore } from './index';
import type { ObjectStorage } from './cloud';
import { UUID_PATTERN } from '../src/cloudProtocol';
import { ComposerMode, ProjectKind } from '../src/types';

const origin = 'https://atoms-mini.example';
const allow = { limit: async () => ({ success: true }) };
const id = 'ad4a4adf-ab04-4ec2-b4e0-83d08facc770';
const credential = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
const publicationPath = `${origin}/api/workspace/projects/${id}/publication`;

test('cloud routes have isolated write switches and do not depend on the model key', async () => {
  const response = await worker.fetch(new Request(`${origin}/api/workspace/projects/${id}`, {
    method: 'PUT',
    headers: { Origin: origin, 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential() },
    body: JSON.stringify({
      baseRevision: 0, revision: 1, mutationId: id,
      project: {
        id, title: '', kind: ProjectKind.Replay, updated: 1, currentId: null,
        data: null, dataRevision: 0, versions: [], messages: [], runs: [],
      },
    }),
  }), {});
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'writes_disabled');

  const publication = await worker.fetch(new Request(publicationPath, {
    method: 'PUT',
    headers: { Origin: origin, 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential() },
    body: JSON.stringify({ title: '作品', html: '<!doctype html><main>发布</main>', data: null }),
  }), { PUBLISHING_ENABLED: 'true', PUBLISH_WRITE_RATE_LIMIT: allow });
  assert.equal(publication.status, 503);
  assert.equal((await publication.json()).code, 'service_unavailable');
});

function namespace(make: (state: { storage: ObjectStorage }) => { fetch(request: Request): Promise<Response> }) {
  const objects = new Map<object, ReturnType<typeof make>>();
  const ids = new Map<string, object>();
  return {
    idFromName(name: string): object {
      const existing = ids.get(name);
      if (existing) return existing;
      const id = {};
      ids.set(name, id);
      return id;
    },
    get(id: object) {
      const existing = objects.get(id);
      if (existing) return existing;
      const records = new Map<string, unknown>();
      let pending = Promise.resolve();
      const storage: ObjectStorage = {
        async get<T>(key: string) { return records.get(key) as T | undefined; },
        async put<T>(key: string, value: T) { records.set(key, structuredClone(value)); },
        async delete(key: string) { return records.delete(key); },
        transaction<T>(action: (transaction: Pick<ObjectStorage, 'get' | 'put' | 'delete'>) => Promise<T>) {
          const operation = pending.then(() => action(storage));
          pending = operation.then(() => undefined, () => undefined);
          return operation;
        },
        async list<T>({ prefix, startAfter, limit }: { prefix: string; startAfter?: string; limit: number }) {
          return new Map(Array.from(records.keys()).sort()
            .filter((key) => key.startsWith(prefix) && (!startAfter || key > startAfter))
            .slice(0, limit).map((key) => [key, records.get(key) as T]));
        },
      };
      const object = make({ storage });
      objects.set(id, object);
      return object;
    },
  };
}

test('workspace Cas retains latest project, accepts retries and isolates anonymous scopes', async () => {
  const env = {
    WORKSPACE_SYNC_ENABLED: 'true',
    WORKSPACE_STORE: namespace((state) => new WorkspaceStore(state)),
    WORKSPACE_WRITE_RATE_LIMIT: allow,
    WORKSPACE_IP_RATE_LIMIT: allow,
  };
  const bearer = credential();
  const project = {
    id, title: '项目', kind: ProjectKind.Real, updated: 1, currentId: null,
    data: { rows: [1] }, dataRevision: 0, versions: [], messages: [], runs: [],
    composerSettings: { mode: ComposerMode.Plan, race: true },
  };
  const first = { baseRevision: 0, revision: 1, mutationId: crypto.randomUUID(), project };
  const next = { baseRevision: 1, revision: 2, mutationId: crypto.randomUUID(), project: { ...project, data: { rows: [2] } } };
  const base = origin + '/api/workspace/projects';
  const put = (value: unknown) => worker.fetch(new Request(base + '/' + id, {
    method: 'PUT',
    headers: { Origin: origin, 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer },
    body: JSON.stringify(value),
  }), env);
  const auth = { Authorization: 'Bearer ' + bearer };
  assert.equal((await put(first)).status, 200);
  assert.equal((await put(next)).status, 200);
  assert.deepEqual(await (await put(next)).json(), { revision: 2, mutationId: next.mutationId });
  assert.equal((await put(first)).status, 409);
  assert.equal((await put({ ...next, revision: 3, baseRevision: 1 })).status, 409);
  assert.equal((await put({ ...next, revision: 3, baseRevision: 2, project: { ...project, title: 'x'.repeat(4 * 1024 * 1024) } })).status, 413);
  assert.deepEqual(await (await worker.fetch(new Request(base, { headers: auth }), env)).json(), {
    projects: [{ id, revision: 2, mutationId: next.mutationId }], cursor: null,
  });
  const item = await worker.fetch(new Request(base + '/' + id, { headers: auth }), { ...env, WORKSPACE_SYNC_ENABLED: 'false' });
  assert.deepEqual(await item.json(), { revision: 2, mutationId: next.mutationId, project: next.project });
  const separate = await worker.fetch(new Request(base + '/' + id, { headers: { Authorization: 'Bearer ' + credential() } }), env);
  assert.equal(separate.status, 404);
  assert.equal((await worker.fetch(new Request(base), env)).status, 401);
});

test('a project reuses its first publication across concurrent writes and authenticated lookups', async () => {
  const env = {
    PUBLISHING_ENABLED: 'true',
    PUBLISHED_WORKS: namespace((state) => new PublishedWork(state)),
    PUBLISH_WRITE_RATE_LIMIT: allow,
  };
  const work = { title: '作品', html: '<!doctype html><main>分享内容</main>', data: { shared: 1 } };
  const base = origin + '/api/works';
  const auth = { Authorization: 'Bearer ' + credential() };
  const put = (value: unknown, site = origin) => worker.fetch(new Request(publicationPath, {
    method: 'PUT',
    headers: { ...auth, Origin: site, 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  }), env);
  const get = (headers: HeadersInit, publishing = 'true') => worker.fetch(new Request(publicationPath, { headers }), {
    ...env, PUBLISHING_ENABLED: publishing,
  });
  assert.equal((await get({})).status, 401);
  assert.deepEqual(await (await get(auth)).json(), { id: null });
  assert.equal((await put({ ...work, project: 'private only' })).status, 400);
  assert.equal((await put(work, 'https://unrelated.example')).status, 403);
  assert.equal((await put({ ...work, data: 'x'.repeat(64 * 1024) })).status, 413);
  const writes = await Promise.all([put(work), put(work)]);
  assert.deepEqual(writes.map(({ status }) => status).sort(), [200, 201]);
  const [first, second] = await Promise.all(writes.map((response) => response.json()));
  assert.match(first.id, UUID_PATTERN);
  assert.notEqual(first.id, id);
  assert.deepEqual(second, first);
  assert.deepEqual(await (await get(auth, 'false')).json(), first);
  assert.deepEqual(await (await get({ Authorization: 'Bearer ' + credential() })).json(), { id: null });
  const changed = await put({ ...work, title: '后续标题', data: { shared: 2 } });
  assert.equal(changed.status, 200);
  assert.deepEqual(await changed.json(), first);
  const incoming = new Request(base + '/' + first.id);
  const published = await worker.fetch(incoming, { ...env, PUBLISHING_ENABLED: 'false' });
  assert.match(published.headers.get('Content-Type') ?? '', /^application\/json/);
  assert.equal(published.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await published.json(), work);
  const directory = await worker.fetch(new Request(base), { ...env, PUBLISHING_ENABLED: 'false' });
  assert.deepEqual(await directory.json(), { works: [{ id: first.id, title: work.title }], cursor: null });
  assert.equal((await worker.fetch(incoming, { ...env, PUBLISHED_WORKS_BLOCKED_IDS: first.id })).status, 404);
  assert.deepEqual(await (await worker.fetch(new Request(base), { ...env, PUBLISHED_WORKS_BLOCKED_IDS: first.id })).json(),
    { works: [], cursor: null });
  const oldWriter = await worker.fetch(new Request(base, { method: 'POST' }), env);
  assert.equal(oldWriter.status, 405);
  const legacy = env.PUBLISHED_WORKS.get(env.PUBLISHED_WORKS.idFromName(id));
  await legacy.fetch(new Request(base, { method: 'PUT', body: JSON.stringify(work) }));
  assert.deepEqual(await (await worker.fetch(new Request(base + '/' + id), env)).json(), work);
});

test('workspace IP write limit is independent of per-workspace and publishing limits', async (t) => {
  const scope = t.mock.fn(async () => ({ success: true }));
  const env = {
    WORKSPACE_SYNC_ENABLED: 'true',
    WORKSPACE_STORE: namespace((state) => new WorkspaceStore(state)),
    WORKSPACE_WRITE_RATE_LIMIT: { limit: scope },
    WORKSPACE_IP_RATE_LIMIT: { limit: async () => ({ success: false }) },
    PUBLISHING_ENABLED: 'true',
    PUBLISHED_WORKS: namespace((state) => new PublishedWork(state)),
    PUBLISH_WRITE_RATE_LIMIT: allow,
  };
  const response = await worker.fetch(new Request(origin + '/api/workspace/projects/' + id, {
    method: 'PUT',
    headers: { Origin: origin, 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential() },
    body: '{}',
  }), env);
  assert.equal(scope.mock.callCount(), 0);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '60');
  const publish = await worker.fetch(new Request(publicationPath, {
    method: 'PUT',
    headers: { Origin: origin, 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential() },
    body: JSON.stringify({ title: '作品', html: '<!doctype html><main>发布</main>', data: null }),
  }), env);
  assert.equal(publish.status, 201);
});

test('public directory pages contain every work once', async () => {
  const env = {
    PUBLISHING_ENABLED: 'true',
    PUBLISHED_WORKS: namespace((state) => new PublishedWork(state)),
    PUBLISH_WRITE_RATE_LIMIT: allow,
  };
  const auth = 'Bearer ' + credential();
  const entries = await Promise.all(Array.from({ length: 19 }, async (_, index) => {
    const project = origin + '/api/workspace/projects/' + crypto.randomUUID() + '/publication';
    const response = await worker.fetch(new Request(project, {
      method: 'PUT', headers: { Origin: origin, Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '作品 ' + index, html: '<!doctype html><main>公开作品</main>', data: null }),
    }), env);
    assert.equal(response.status, 201);
    return (await response.json()).id as string;
  }));
  const first = await (await worker.fetch(new Request(origin + '/api/works'), env)).json();
  assert.equal(first.works.length, 18);
  const next = await (await worker.fetch(new Request(origin + '/api/works?cursor=' + encodeURIComponent(first.cursor)), env)).json();
  assert.equal(next.cursor, null);
  assert.deepEqual([...first.works, ...next.works].map(({ id }) => id).sort(), entries.sort());
});

test('deletion stays in its anonymous scope and prevents late puts while preserving a published snapshot', async () => {
  const env = {
    WORKSPACE_SYNC_ENABLED: 'true',
    WORKSPACE_STORE: namespace((state) => new WorkspaceStore(state)),
    WORKSPACE_WRITE_RATE_LIMIT: allow,
    WORKSPACE_IP_RATE_LIMIT: allow,
    PUBLISHING_ENABLED: 'true',
    PUBLISHED_WORKS: namespace((state) => new PublishedWork(state)),
    PUBLISH_WRITE_RATE_LIMIT: allow,
  };
  const bearer = credential();
  const stranger = credential();
  const base = origin + '/api/workspace/projects';
  const url = base + '/' + id;
  const put = (projectId: string, token = bearer) => worker.fetch(new Request(base + '/' + projectId, {
    method: 'PUT',
    headers: { Origin: origin, 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({
      baseRevision: 0, revision: 1, mutationId: id,
      project: { id: projectId, title: '项目', kind: ProjectKind.Real, updated: 1, currentId: null,
        data: { shared: 1 }, dataRevision: 0, versions: [], messages: [], runs: [] },
    }),
  }), env);
  const remove = (target = url, token = bearer, site = origin) => worker.fetch(new Request(target, {
    method: 'DELETE',
    headers: { Origin: site, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
  }), env);
  const work = { title: '作品', html: '<!doctype html><main>保留的公开作品</main>', data: { shared: 1 } };
  const shared = await worker.fetch(new Request(publicationPath, {
    method: 'PUT',
    headers: { Origin: origin, 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer },
    body: JSON.stringify(work),
  }), env);
  assert.equal(shared.status, 201);
  const { id: publicId } = await shared.json();
  assert.equal((await put(id)).status, 200);
  assert.equal((await remove(url, '')).status, 401);
  assert.equal((await remove(url, bearer, 'https://unrelated.example')).status, 403);
  assert.deepEqual(await (await remove(url, stranger)).json(), { deleted: true });
  const auth = { Authorization: 'Bearer ' + bearer };
  const get = (target: string) => worker.fetch(new Request(target, { headers: auth }), env);
  assert.equal((await get(url)).status, 200);
  const deleted = await remove();
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true });
  assert.equal((await remove()).status, 200);
  assert.equal((await get(url)).status, 404);
  assert.deepEqual(await (await get(base)).json(), { projects: [], cursor: null });
  const replay = await put(id);
  assert.equal(replay.status, 410);
  assert.equal((await replay.json()).code, 'workspace_project_deleted');
  const neverBackedUp = crypto.randomUUID();
  assert.equal((await remove(base + '/' + neverBackedUp)).status, 200);
  assert.equal((await put(neverBackedUp)).status, 410);
  const racing = crypto.randomUUID();
  const racingUrl = base + '/' + racing;
  const [putResponse, deleteResponse] = await Promise.all([put(racing), remove(racingUrl)]);
  assert.ok([200, 410].includes(putResponse.status));
  assert.equal(deleteResponse.status, 200);
  assert.equal((await get(racingUrl)).status, 404);
  const publicResponse = await worker.fetch(new Request(origin + '/api/works/' + publicId), env);
  assert.deepEqual(await publicResponse.json(), work);
});
