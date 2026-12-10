import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PlanQuestionKind, PlanResultKind } from './planProtocol';
import { PlanPhase, planRequest } from './projectPlan';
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

test('plan can be approved exactly once for the visible proposal and current project version', async () => {
  const store = await import('./storage');
  const project = await store.createProject(ProjectKind.Real);
  const waiting = await store.startPlan(project.id, 'Build a counter');
  const request = waiting.plan?.request;
  assert.ok(waiting.plan && request);
  const plan = { title: 'Counter', overview: 'Count items', decisions: ['Use one counter'], steps: ['Add buttons'], acceptance: ['Count changes'] };
  const reviewed = await store.resolvePlanRequest(project.id, waiting.plan.id, request.id, { type: PlanResultKind.Plan, plan });
  assert.ok(reviewed.plan?.token);
  await assert.rejects(store.approvePlan(project.id, reviewed.plan.id, 'stale token'), /plan_stale/);
  assert.equal((await store.readProject(project.id)).runs.length, 0);
  const approvals = await Promise.allSettled([
    store.approvePlan(project.id, reviewed.plan.id, reviewed.plan.token),
    store.approvePlan(project.id, reviewed.plan.id, reviewed.plan.token),
  ]);
  assert.equal(approvals.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal((await store.readProject(project.id)).runs.length, 1);
});

test('edited or deleted project rejects an earlier plan response and approval', async () => {
  const store = await import('./storage');
  const plan = { title: 'Counter', overview: 'Clear goal', decisions: ['Decision'], steps: ['Step'], acceptance: ['Check'] };
  const project = await store.createProject(ProjectKind.Real);
  const waiting = await store.startPlan(project.id, 'Build a counter');
  assert.ok(waiting.plan?.request);
  const reviewed = await store.resolvePlanRequest(project.id, waiting.plan.id, waiting.plan.request.id, { type: PlanResultKind.Plan, plan });
  assert.ok(reviewed.plan?.token);
  const direct = await store.startRun(project.id, 'Build something else');
  await store.commitVersion(project.id, direct.id, artifact, 0, { model: 'test', elapsedMs: 0, checks: 3 });
  await assert.rejects(store.approvePlan(project.id, reviewed.plan.id, reviewed.plan.token), /plan_stale/);
  const next = await store.startPlan(project.id, 'Modify the counter');
  assert.ok(next.plan?.request);
  await store.deleteLocalProject(project.id);
  await assert.rejects(store.resolvePlanRequest(project.id, next.plan.id, next.plan.request.id, { type: PlanResultKind.Plan, plan }), /missing/);
});


test('plan drafts retain normalized answers through errors and freeze them only on approval', async () => {
  const store = await import('./storage');
  const project = await store.createProject(ProjectKind.Real);
  const opening = await store.startPlan(project.id, 'Make a budget tracker');
  assert.ok(opening.plan?.request);
  const planId = opening.plan.id;
  const input = await store.resolvePlanRequest(project.id, planId, opening.plan.request.id, {
    type: PlanResultKind.Questions,
    questions: [{
      id: 'formats', prompt: 'Choose supported formats', kind: PlanQuestionKind.Multiple,
      options: [{ id: 'csv', label: 'CSV' }, { id: 'json', label: 'JSON' }],
    }, {
      id: 'medium', prompt: 'Choose a layout', kind: PlanQuestionKind.Single,
      options: [{ id: 'table', label: 'Table' }, { id: 'cards', label: 'Cards' }],
    }],
  });
  assert.equal(input.plan?.phase, PlanPhase.Questions);
  await store.updatePlanAnswers(project.id, planId, { answer: { questionId: 'formats', optionIds: ['csv'], other: ' Offline ' } });
  await assert.rejects(store.requestNextPlan(project.id, planId, { skipAll: false }), /plan_answers_needed/);
  await store.updatePlanAnswers(project.id, planId, { answer: { questionId: 'medium', optionIds: [], skipped: true } });
  const proposal = await store.requestNextPlan(project.id, planId, { skipAll: false });
  assert.ok(proposal.plan?.request);
  const initialRequest = proposal.plan.request.id;
  assert.deepEqual(planRequest(proposal.plan).answers?.map((answer) => answer.other), ['Offline', undefined]);
  await store.resolvePlanRequest(project.id, planId, initialRequest, { error: 'service_unavailable' });
  assert.equal((await store.readProject(project.id)).runs.length, 0);
  const retried = await store.requestNextPlan(project.id, planId, { retry: initialRequest });
  assert.ok(retried.plan?.request);
  assert.notEqual(retried.plan.request.id, initialRequest);
  await assert.rejects(store.resolvePlanRequest(project.id, planId, initialRequest, { error: 'old' }), /plan_stale/);
  const reviewed = await store.resolvePlanRequest(project.id, planId, retried.plan.request.id, {
    type: PlanResultKind.Plan,
    plan: { title: 'Budget tracker', overview: 'Track costs', decisions: ['Offline friendly'], steps: ['Add a total'], acceptance: ['Save a row'] },
  });
  assert.ok(reviewed.plan?.token);
  const approved = await store.approvePlan(project.id, planId, reviewed.plan.token);
  const brief = JSON.parse(approved.brief);
  assert.deepEqual(brief.answers, [
    { question: 'Choose supported formats', selected: ['CSV'], other: 'Offline' },
    { question: 'Choose a layout', selected: [], skipped: true },
  ]);
  await store.finishRun(project.id, approved.run.id, RunStatus.Interrupted);
  const recovered = await store.readProject(project.id);
  assert.equal(recovered.plan?.phase, PlanPhase.Review);
  assert.equal(recovered.plan?.error, RunStatus.Interrupted);
  assert.notEqual(recovered.plan?.token, reviewed.plan.token);
  assert.equal(recovered.runs.length, 1);
});
