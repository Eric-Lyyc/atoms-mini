import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createProject, startRun, readProject, saveBusinessData, commitVersion, finishRun,
  ProjectKind, RunStatus, resumePendingRun,
} from './storage';

const artifact = { title: 'Test', plan: [], summary: '', html: '<html></html>', limitations: [] };

test('sample data persists across reload and stale versions cannot write', async () => {
  const project = await createProject(ProjectKind.Replay, 'Sample');
  const run = await startRun(project.id, 'replay');
  const first = await commitVersion(project.id, run.id, artifact, 0, { model: '', elapsedMs: 0, checks: 3 });
  const revised = await saveBusinessData(project.id, first.currentId!, 0, { tasks: [1] });
  const iteration = await startRun(project.id, 'theme');
  const next = await commitVersion(project.id, iteration.id, artifact, revised.dataRevision, { model: 'test', elapsedMs: 7, checks: 3 });
  await assert.rejects(saveBusinessData(project.id, first.currentId!, revised.dataRevision, { tasks: [2] }), /conflict/);
  const reopened = await readProject(project.id);
  assert.equal(reopened.currentId, next.currentId);
  assert.deepEqual(reopened.data, { tasks: [1] });
  assert.equal(reopened.versions.length, 2);
  assert.equal(reopened.messages.length, 4);
  assert.equal(reopened.runs.length, 2);
});

test('competing jobs and writes against changed data are atomic', async () => {
  const project = await createProject(ProjectKind.Real, 'Concurrent');
  const attempts = await Promise.allSettled([startRun(project.id, 'A'), startRun(project.id, 'B')]);
  assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
  const accepted = attempts.find((a) => a.status === 'fulfilled');
  if (!accepted) throw new Error('missing accepted run');
  const initial = await commitVersion(project.id, accepted.value.id, artifact, 0, { model: 'test', elapsedMs: 7, checks: 3 });
  const newRun = await startRun(project.id, 'second');
  await saveBusinessData(project.id, initial.currentId!, 0, { edited: true });
  await assert.rejects(commitVersion(project.id, newRun.id, artifact, 0, { model: 'test', elapsedMs: 5, checks: 3 }), /conflict/);
  await finishRun(project.id, newRun.id, RunStatus.Failed, 'conflict');
  assert.equal((await readProject(project.id)).currentId, initial.currentId);
});

test('separate projects retain independent data', async () => {
  const sample = await createProject(ProjectKind.Replay, 'Sample');
  const live = await createProject(ProjectKind.Real);
  const run = await startRun(sample.id, 'demo');
  const completed = await commitVersion(sample.id, run.id, artifact, 0, { model: '', elapsedMs: 0, checks: 3 });
  await saveBusinessData(sample.id, completed.currentId!, 0, { name: 'sample only' });
  assert.equal((await readProject(live.id)).data, null);
});


test('an explicitly retried local artifact may resume its run if no replacement exists', async () => {
  const project = await createProject(ProjectKind.Real, 'Pending');
  const abandoned = await startRun(project.id, 'First');
  await finishRun(project.id, abandoned.id, RunStatus.Interrupted);
  await resumePendingRun(project.id, abandoned.id);
  await finishRun(project.id, abandoned.id, RunStatus.Interrupted);
  const replacement = await startRun(project.id, 'Second');
  await assert.rejects(resumePendingRun(project.id, abandoned.id), /conflict/);
  assert.equal((await readProject(project.id)).runs.at(-1)?.id, replacement.id);
});

test('cloud outbox preserves the in-flight revision across a newer local edit and duplicate ack', async () => {
  const cloud = await import('./storage');
  const project = await cloud.createProject(ProjectKind.Real, 'Outbox');
  const first = await cloud.prepareCloudWrite(project.id);
  assert.ok(first);
  const run = await cloud.startRun(project.id, 'Offline edit');
  const repeat = await cloud.prepareCloudWrite(project.id);
  assert.deepEqual(repeat, first);
  assert.equal(await cloud.confirmCloudWrite(project.id, first), false);
  assert.equal(await cloud.confirmCloudWrite(project.id, first), false);
  const second = await cloud.prepareCloudWrite(project.id);
  assert.ok(second);
  assert.equal(second.revision, first.revision + 1);
  assert.equal(JSON.parse(second.body).baseRevision, first.revision);
  assert.equal(JSON.parse(second.body).project.runs[0].id, run.id);
  assert.equal(await cloud.confirmCloudWrite(project.id, second), true);
  assert.equal(await cloud.prepareCloudWrite(project.id), undefined);
});

test('remote restore keeps dirty local edits and retains them when resolving as a copy', async () => {
  const cloud = await import('./storage');
  const project = await cloud.createProject(ProjectKind.Real, 'Local source');
  const remote = { revision: 8, mutationId: crypto.randomUUID(), project: { ...project, title: 'Remote', data: { visible: true } } };
  assert.equal(await cloud.applyCloudProject(remote), undefined);
  const duplicate = await cloud.resolveCloudConflict(remote);
  assert.ok(duplicate);
  assert.notEqual(duplicate.copyId, project.id);
  assert.equal((await cloud.readProject(duplicate.copyId)).title, 'Local source');
  assert.equal((await cloud.readProject(project.id)).title, 'Remote');
  assert.equal(await cloud.resolveCloudConflict(remote), undefined);
  assert.equal(await cloud.prepareCloudWrite(project.id), undefined);
  assert.ok(await cloud.prepareCloudWrite(duplicate.copyId));
});

test('cloud size rejection keeps the complete local project', async () => {
  const cloud = await import('./storage');
  const project = await cloud.createProject(ProjectKind.Real, 'Oversized');
  const run = await cloud.startRun(project.id, 'Too large');
  await cloud.commitVersion(project.id, run.id, { ...artifact, html: 'x'.repeat(4 * 1024 * 1024) }, 0, {
    model: 'test', elapsedMs: 1, checks: 3,
  });
  await assert.rejects(cloud.prepareCloudWrite(project.id), /payload_too_large/);
  assert.equal((await cloud.readProject(project.id)).versions[0].artifact.html.length, 4 * 1024 * 1024);
});

test('replacing local data with an equal-revision cloud branch invalidates a delayed preview save', async () => {
  const cloud = await import('./storage');
  const project = await cloud.createProject(ProjectKind.Real, 'Shared version');
  const run = await cloud.startRun(project.id, 'create');
  const published = await cloud.commitVersion(project.id, run.id, artifact, 0, { model: '', elapsedMs: 0, checks: 3 });
  const versionId = published.currentId!;
  const local = await cloud.saveBusinessData(project.id, versionId, 0, { branch: 'local' });
  const delayed = () => cloud.saveBusinessData(project.id, versionId, local.dataRevision, { branch: 'stale iframe' });
  const remote = { revision: 8, mutationId: crypto.randomUUID(), project: { ...local, data: { branch: 'cloud' } } };
  assert.ok(await cloud.resolveCloudConflict(remote));
  await assert.rejects(delayed(), /conflict/);
  const recovered = await cloud.readProject(project.id);
  assert.ok(recovered.dataRevision > remote.project.dataRevision);
  assert.deepEqual(recovered.data, { branch: 'cloud' });
});

test('automatic cloud replacement invalidates a preview of the previously synced data', async () => {
  const cloud = await import('./storage');
  const project = await cloud.createProject(ProjectKind.Real, 'Synced version');
  const run = await cloud.startRun(project.id, 'create');
  const saved = await cloud.commitVersion(project.id, run.id, artifact, 0, { model: '', elapsedMs: 0, checks: 3 });
  const versionId = saved.currentId!;
  const ack = await cloud.prepareCloudWrite(project.id);
  assert.ok(ack);
  assert.equal(await cloud.confirmCloudWrite(project.id, ack), true);
  const remote = { revision: ack.revision + 1, mutationId: crypto.randomUUID(), project: { ...saved, data: { branch: 'cloud' } } };
  assert.ok(await cloud.applyCloudProject(remote));
  await assert.rejects(cloud.saveBusinessData(project.id, versionId, saved.dataRevision, { branch: 'stale iframe' }), /conflict/);
  assert.deepEqual((await cloud.readProject(project.id)).data, { branch: 'cloud' });
});

test('project deletion discards the queued payload and tombstones both late restore paths', async () => {
  const cloud = await import('./storage');
  const project = await cloud.createProject(ProjectKind.Real, 'Delete fixture');
  const outbox = await cloud.prepareCloudWrite(project.id);
  assert.ok(outbox);
  const remote = { revision: 2, mutationId: crypto.randomUUID(), project };
  await cloud.deleteLocalProject(project.id);
  assert.equal(await cloud.isProjectDeleted(project.id), true);
  assert.equal((await cloud.listProjects()).some((item) => item.id === project.id), false);
  assert.equal(await cloud.prepareCloudWrite(project.id), undefined);
  assert.equal(await cloud.confirmCloudWrite(project.id, outbox), false);
  assert.equal(await cloud.applyCloudProject(remote), undefined);
  assert.equal(await cloud.resolveCloudConflict(remote), undefined);
  assert.ok((await cloud.listPendingProjectDeletions()).includes(project.id));
  await cloud.confirmProjectDeletion(project.id);
  await cloud.deleteLocalProject(project.id);
  assert.equal((await cloud.listPendingProjectDeletions()).includes(project.id), false);
  assert.equal(await cloud.isProjectDeleted(project.id), true);
});
