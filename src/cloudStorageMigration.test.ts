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
