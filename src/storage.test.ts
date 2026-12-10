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
