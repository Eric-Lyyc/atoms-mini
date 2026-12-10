import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { workspaceIdentity } from './cloudWorkspace';
import { listProjects, prepareCloudWrite, ProjectKind, type Project } from './storage';

test('version-one IndexedDB projects are backed up with full history after schema upgrade', async () => {
  const id = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const project: Project = {
    id, title: 'Migration', kind: ProjectKind.Real, updated: 1, currentId: versionId, data: { items: [1, 2] }, dataRevision: 2,
    versions: [{
      id: versionId, created: 1, artifact: { title: 'Legacy', html: '<main>Legacy</main>', plan: [], summary: '', limitations: [] },
      metrics: { model: 'test', elapsedMs: 1, checks: 3 },
    }],
    runs: [],
    messages: [{ speaker: 'user', text: 'Existing prompt', runId }],
  };
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('atoms-mini', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('projects', { keyPath: 'id' }).add(project);
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
  });

  assert.deepEqual(await listProjects(), [project]);
  const write = await prepareCloudWrite(id);
  assert.ok(write);
  assert.equal(write.revision, 1);
  assert.deepEqual(JSON.parse(write.body).project, project);
  assert.deepEqual(await prepareCloudWrite(id), write);

  const [first, second] = await Promise.all([workspaceIdentity(), workspaceIdentity()]);
  assert.equal(first, second);
  assert.equal(Buffer.from(first, 'base64url').byteLength, 32);
});


test('version-two pending snapshots survive the v3 upgrade until explicit deletion', async () => {
  const { deleteLocalProject, isProjectDeleted, listPendingProjectDeletions } = await import('./storage');
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase('atoms-mini');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
  const id = crypto.randomUUID();
  const mutationId = crypto.randomUUID();
  const project: Project = {
    id, title: 'Existing v2 project', kind: ProjectKind.Real, updated: 1, currentId: null,
    data: { items: [1] }, dataRevision: 1, versions: [], runs: [], messages: [],
  };
  const outbox = { revision: 2, mutationId, body: JSON.stringify({ baseRevision: 1, revision: 2, mutationId, project }) };
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('atoms-mini', 2);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('projects', { keyPath: 'id' }).add(project);
      request.result.createObjectStore('cloudProjects', { keyPath: 'id' }).add({
        id, revision: 2, mutationId, confirmedRevision: 1, upload: outbox,
      });
    };
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
  });
  assert.deepEqual(await listProjects(), [project]);
  assert.deepEqual(await prepareCloudWrite(id), outbox);
  await deleteLocalProject(id);
  assert.deepEqual(await listProjects(), []);
  assert.deepEqual(await listPendingProjectDeletions(), [id]);
  assert.equal(await isProjectDeleted(id), true);
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('atoms-mini', 3);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const read = db.transaction('cloudProjects').objectStore('cloudProjects').getAll();
      read.onsuccess = () => {
        db.close();
        try {
          assert.deepEqual(read.result, [{ id: 'deleted:' + id, confirmed: false }]);
          resolve();
        } catch (failure) { reject(failure); }
      };
      read.onerror = () => { db.close(); reject(read.error); };
    };
  });
});
