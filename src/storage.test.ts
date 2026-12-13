import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_GENERATION_SOURCE_BYTES, MAX_GENERATION_REQUEST_BYTES, PLAN_MAX_FEEDBACK_LENGTH, PLAN_MAX_OTHER_LENGTH,
  PLAN_MAX_OPTION_DESCRIPTION_LENGTH, PLAN_MAX_PROMPT_LENGTH, PLAN_MAX_SUMMARY_LENGTH, PlanAction, PlanQuestionKind, PlanResultKind,
} from './planProtocol';
import { PlanPhase, planRequest, type PlanAnswersRevision } from './projectPlan';
import {
  createProject, startRun, readProject, saveBusinessData, commitVersion, finishRun,
  ProjectKind, RunStatus, resumePendingRun, readComposerSettings, updateComposerSettings, prepareCloudWrite,
  confirmAutomaticPublication, resolvePlanRequest, saveCandidates, startPlan,
} from './storage';
import { ComposerMode, Direction } from './types';

const artifact = { title: 'Test', plan: [], summary: '', html: '<html></html>', limitations: [] };

test('composer choices are initialized with the project and independent patches merge before cloud backup', async () => {
  const original = { mode: ComposerMode.Plan, race: true };
  const first = await createProject(ProjectKind.Real, '', original);
  const second = await createProject(ProjectKind.Real, '', { mode: ComposerMode.Build, race: true });
  const opening = await prepareCloudWrite(first.id);
  assert.ok(opening);
  assert.deepEqual(JSON.parse(opening.body).project.composerSettings, original);
  const initial = await startPlan(first.id, 'Build a task board');
  assert.ok(initial.plan?.request);
  await resolvePlanRequest(first.id, initial.plan.id, initial.plan.request.id, { error: 'service_unavailable' });
  assert.deepEqual(readComposerSettings(await readProject(first.id)), original);
  await Promise.all([
    updateComposerSettings(first.id, { mode: ComposerMode.Build }),
    updateComposerSettings(first.id, { race: false }),
  ]);
  assert.deepEqual(readComposerSettings(await readProject(first.id)), { mode: ComposerMode.Build, race: false });
  assert.deepEqual(readComposerSettings(await readProject(second.id)), { mode: ComposerMode.Build, race: true });
});

test('legacy composer choices infer planning and historical comparisons without a migration', async () => {
  const project = await createProject(ProjectKind.Real);
  assert.deepEqual(readComposerSettings(project), { mode: ComposerMode.Build, race: false });
  const run = await startRun(project.id, 'Compare views');
  await saveCandidates(project.id, run.id, [
    { direction: Direction.A, error: 'invalid_output' }, { direction: Direction.B, error: 'invalid_output' },
  ], false);
  const ended = await finishRun(project.id, run.id, RunStatus.Interrupted);
  assert.deepEqual(readComposerSettings(ended), { mode: ComposerMode.Build, race: true });
  const planned = await startPlan(project.id, 'Plan a new feature');
  assert.equal(planned.composerSettings, undefined);
  assert.deepEqual(readComposerSettings(planned), { mode: ComposerMode.Plan, race: true });
  await updateComposerSettings(project.id, { race: false });
  assert.deepEqual(readComposerSettings(await readProject(project.id)), { mode: ComposerMode.Plan, race: false });
});

test('sample data persists across reload and stale versions cannot write', async () => {
  const project = await createProject(ProjectKind.Replay, 'Sample');
  const run = await startRun(project.id, 'replay');
  const first = await commitVersion(project.id, run.id, artifact, 0, { model: '', elapsedMs: 0, checks: 3 });
  const revised = await saveBusinessData(project.id, first.currentId!, 0, { tasks: [1] });
  const iteration = await startRun(project.id, 'theme');
  const next = await commitVersion(project.id, iteration.id, artifact, revised.dataRevision, { model: 'test', elapsedMs: 7, checks: 3 });
  await assert.rejects(saveBusinessData(project.id, first.currentId!, revised.dataRevision, { tasks: [2] }), /conflict/);
  const reopened = await readProject(project.id);
  assert.equal(reopened.autoPublishVersion, undefined);
  assert.equal(reopened.currentId, next.currentId);
  assert.deepEqual(reopened.data, { tasks: [1] });
  assert.equal(reopened.versions.length, 2);
  assert.equal(reopened.messages.length, 4);
  assert.equal(reopened.runs.length, 2);
});

test('automatic publication keeps the first completed generation and its receipt across edits', async () => {
  const project = await createProject(ProjectKind.Real);
  const first = await startRun(project.id, 'first');
  const metrics = { model: 'test', elapsedMs: 1, checks: 3 };
  await saveCandidates(project.id, first.id, [], false);
  assert.equal((await readProject(project.id)).autoPublishVersion, undefined);
  const completed = await commitVersion(project.id, first.id, artifact, 0, metrics);
  assert.equal(completed.autoPublishVersion, completed.currentId);
  assert.equal(completed.autoPublished, undefined);
  await confirmAutomaticPublication(project.id, completed.currentId!);
  const second = await startRun(project.id, 'revision');
  const revised = await commitVersion(project.id, second.id, { ...artifact, title: 'revision' }, 0, metrics);
  assert.notEqual(revised.currentId, completed.currentId);
  assert.equal(revised.autoPublishVersion, completed.currentId);
  assert.equal(revised.autoPublished, true);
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

test('cloud restores invalidate old answers even when an intervening plan replaced the restored one', async () => {
  const store = await import('./storage');
  for (const mode of ['pull', 'conflict', 'replacement']) {
    const project = await store.createProject(ProjectKind.Real);
    const initial = await store.startPlan(project.id, 'Build a task board');
    assert.ok(initial.plan?.request);
    const planId = initial.plan.id;
    const questions = {
      type: PlanResultKind.Questions as const,
      questions: [{ id: 'scope', prompt: 'Choose a scope', kind: PlanQuestionKind.Single,
        options: [{ id: 'work', label: 'Work' }, { id: 'private', label: 'Private' }] }],
    };
    const asked = await store.resolvePlanRequest(project.id, planId, initial.plan.request.id, questions);
    const local = await store.updatePlanAnswers(project.id, planId, {
      revision: asked.plan?.answersRevision ?? 0, answer: { questionId: 'scope', optionIds: ['work'] },
    });
    assert.ok(local.plan?.answersRevision);
    const revision = local.plan.answersRevision;
    let previousRevision: PlanAnswersRevision = revision;
    const upload = await store.prepareCloudWrite(project.id);
    assert.ok(upload);
    const snapshot = {
      revision: upload.revision + 1,
      mutationId: crypto.randomUUID(),
      project: { ...local, plan: { ...local.plan, answers: [{ questionId: 'scope', optionIds: ['private'] }] } },
    };
    if (mode === 'pull') {
      await store.confirmCloudWrite(project.id, upload);
      assert.ok(await store.applyCloudProject(snapshot));
    } else {
      if (mode === 'replacement') {
        const replacement = await store.startPlan(project.id, 'Build a different app');
        assert.ok(replacement.plan?.request);
        assert.notEqual(replacement.plan.id, planId);
        const current = await store.resolvePlanRequest(project.id, replacement.plan.id, replacement.plan.request.id, questions);
        previousRevision = current.plan?.answersRevision ?? 0;
      }
      assert.ok(await store.resolveCloudConflict(snapshot));
    }
    await assert.rejects(store.requestNextPlan(project.id, planId, { skipAll: false, revision }), /plan_changed/);
    const recovered = await store.readProject(project.id);
    assert.ok(recovered.plan?.answersRevision);
    assert.notEqual(recovered.plan.answersRevision, snapshot.project.plan.answersRevision);
    assert.notEqual(recovered.plan.answersRevision, previousRevision);
    const proposed = await store.requestNextPlan(project.id, planId, {
      skipAll: false, revision: recovered.plan.answersRevision,
    });
    assert.ok(proposed.plan);
    assert.deepEqual(planRequest(proposed.plan).answers?.[0].optionIds, ['private']);
  }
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
  await assert.rejects(store.approvePlan(project.id, reviewed.plan.id, 'stale token'), /plan_changed/);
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
  const first = await store.updatePlanAnswers(project.id, planId, {
    revision: input.plan?.answersRevision ?? 0, answer: { questionId: 'formats', optionIds: ['csv'], other: ' Offline ' },
  });
  const revision = first.plan?.answersRevision ?? 0;
  await assert.rejects(store.requestNextPlan(project.id, planId, { skipAll: false, revision }), /plan_answers_needed/);
  const second = await store.updatePlanAnswers(project.id, planId, {
    revision, answer: { questionId: 'medium', optionIds: [], skipped: true },
  });
  const proposal = await store.requestNextPlan(project.id, planId, { skipAll: false, revision: second.plan?.answersRevision ?? 0 });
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

test('stale tabs cannot write or submit unseen answers or update an unseen proposal', async () => {
  const store = await import('./storage');
  const project = await store.createProject(ProjectKind.Real);
  const initial = await store.startPlan(project.id, 'Build a task board');
  assert.ok(initial.plan?.request);
  const id = initial.plan.id;
  const question = {
    id: 'scope', prompt: 'Choose a scope', kind: PlanQuestionKind.Single,
    options: [{ id: 'work', label: 'Work' }, { id: 'private', label: 'Private' }],
  };
  const asked = await store.resolvePlanRequest(project.id, id, initial.plan.request.id, { type: PlanResultKind.Questions, questions: [question] });
  const visible = await store.updatePlanAnswers(project.id, id, {
    revision: asked.plan?.answersRevision ?? 0, answer: { questionId: 'scope', optionIds: ['work'] },
  });
  assert.ok(visible.plan);
  await store.updatePlanAnswers(project.id, id, { answer: { questionId: 'scope', optionIds: ['private'] }, revision: visible.plan.answersRevision ?? 0 });
  await assert.rejects(store.updatePlanAnswers(project.id, id, { index: 0, revision: visible.plan.answersRevision ?? 0 }), /plan_changed/);
  await assert.rejects(store.requestNextPlan(project.id, id, { skipAll: false, revision: visible.plan.answersRevision ?? 0 }), /plan_changed/);
  const latest = await store.readProject(project.id);
  assert.equal(latest.plan?.answers[0].optionIds[0], 'private');
  const sent = await store.requestNextPlan(project.id, id, { skipAll: false, revision: latest.plan?.answersRevision ?? 0 });
  assert.ok(sent.plan?.request);
  const proposal = { title: 'Task Board', overview: 'Private tasks', decisions: ['Private data'], steps: ['Create list'], acceptance: ['Add a task'] };
  const oldReview = await store.resolvePlanRequest(project.id, id, sent.plan.request.id, { type: PlanResultKind.Plan, plan: proposal });
  assert.ok(oldReview.plan?.token);
  const revised = await store.requestNextPlan(project.id, id, { feedback: 'Keep it simple', token: oldReview.plan.token });
  assert.ok(revised.plan?.request);
  const updatedReview = await store.resolvePlanRequest(project.id, id, revised.plan.request.id, {
    type: PlanResultKind.Plan, plan: { ...proposal, title: 'Updated board' },
  });
  assert.ok(updatedReview.plan?.token);
  await assert.rejects(store.requestNextPlan(project.id, id, { feedback: 'Edit old board', token: oldReview.plan.token }), /plan_changed/);
  assert.equal((await store.readProject(project.id)).plan?.proposal?.title, 'Updated board');
});

test('clarifying an existing proposal revokes approval and carries the selected scope through the next proposal', async () => {
  const store = await import('./storage');
  const project = await store.createProject(ProjectKind.Real);
  const initial = await store.startPlan(project.id, 'Build an event page');
  assert.ok(initial.plan?.request);
  const { id } = initial.plan;
  const initialProposal = { title: 'Event', overview: 'Event details', decisions: ['List sessions'],
    steps: ['Show event information'], acceptance: ['Sessions are visible'] };
  const reviewed = await store.resolvePlanRequest(project.id, id, initial.plan.request.id, {
    type: PlanResultKind.Plan, plan: initialProposal,
  });
  assert.ok(reviewed.plan?.token);
  const oldToken = reviewed.plan.token;
  await assert.rejects(store.requestNextPlan(project.id, id, { clarify: 'stale-token' }), /plan_changed/);
  const clarifying = await store.requestNextPlan(project.id, id, { clarify: oldToken });
  assert.ok(clarifying.plan?.request);
  assert.equal(clarifying.plan.request.action, PlanAction.Clarify);
  assert.deepEqual(planRequest(clarifying.plan).previousPlan, initialProposal);
  assert.equal(clarifying.plan.token, undefined);
  await assert.rejects(store.approvePlan(project.id, id, oldToken), /plan_changed/);
  const question = { id: 'scope', prompt: 'How far should registration go?', kind: PlanQuestionKind.Single, options: [
    { id: 'view', label: 'View agenda', description: 'Show the event sessions and venue.' },
    { id: 'register', label: 'Register', description: 'Allow registration and cancellation, including when capacity is reached.' },
  ] };
  const asked = await store.resolvePlanRequest(project.id, id, clarifying.plan.request.id, {
    type: PlanResultKind.Questions, questions: [question],
  });
  assert.equal(asked.runs.length, 0);
  const answered = await store.updatePlanAnswers(project.id, id, { revision: asked.plan?.answersRevision ?? 0,
    answer: { questionId: 'scope', optionIds: ['register'] },
  });
  const proposing = await store.requestNextPlan(project.id, id, { revision: answered.plan?.answersRevision ?? 0, skipAll: false });
  assert.ok(proposing.plan?.request);
  const input = planRequest(proposing.plan);
  assert.equal(input.action, PlanAction.Propose);
  assert.deepEqual(input.questions?.[0].options, question.options);
  assert.deepEqual(input.answers?.[0].optionIds, ['register']);
  const ready = await store.resolvePlanRequest(project.id, id, proposing.plan.request.id, {
    type: PlanResultKind.Plan, plan: { ...initialProposal, decisions: [question.options[1].description] },
  });
  assert.ok(ready.plan?.token);
  assert.notEqual(ready.plan.token, oldToken);
  assert.equal(ready.runs.length, 0);
  await assert.rejects(store.requestNextPlan(project.id, id, { clarify: ready.plan.token }), /plan_changed/);
  const approved = await store.approvePlan(project.id, id, ready.plan.token);
  const { label, description } = question.options[1];
  assert.deepEqual(JSON.parse(approved.brief).answers, [{ question: question.prompt, selected: [{ label, description }] }]);
});

test('expired plans and builds recover without Web Locks and never start a second request or run automatically', async (t) => {
  const store = await import('./storage');
  const start = Date.now();
  const clock = t.mock.method(Date, 'now', () => start);
  const project = await store.createProject(ProjectKind.Real);
  const waiting = await store.startPlan(project.id, 'Build a list');
  assert.ok(waiting.plan?.request);
  const id = waiting.plan.id;
  const firstRequest = waiting.plan.request.id;
  await assert.rejects(store.startPlan(project.id, 'Replace active request'), /busy/);
  await assert.rejects(store.requestNextPlan(project.id, id, { retry: firstRequest }), /busy/);
  clock.mock.mockImplementation(() => start + 180_000);
  const expired = await store.readRecoverableProject(project.id);
  assert.equal(expired.plan?.phase, PlanPhase.Failed);
  assert.equal(expired.plan?.request?.id, firstRequest);
  assert.equal(expired.runs.length, 0);
  const retried = await store.requestNextPlan(project.id, id, { retry: firstRequest });
  assert.ok(retried.plan?.request);
  const plan = { title: 'Task Board', overview: 'Tasks', decisions: ['Private data'], steps: ['Create list'], acceptance: ['Add a task'] };
  const review = await store.resolvePlanRequest(project.id, id, retried.plan.request.id, { type: PlanResultKind.Plan, plan });
  assert.ok(review.plan?.token);
  const built = await store.approvePlan(project.id, id, review.plan.token);
  assert.equal((await store.readRecoverableProject(project.id)).plan?.phase, PlanPhase.Building);
  clock.mock.mockImplementation(() => start + 180_000 + 421_000);
  const recovered = await store.readRecoverableProject(project.id);
  assert.equal(recovered.plan?.phase, PlanPhase.Review);
  assert.notEqual(recovered.plan?.token, review.plan.token);
  assert.equal(recovered.runs.length, 1);
  assert.equal(recovered.runs[0].id, built.run.id);
  assert.equal(recovered.runs[0].status, RunStatus.Interrupted);
});

test('legacy drafts without request leases or answer revisions allow explicit progress', async () => {
  const store = await import('./storage');
  const project = await store.createProject(ProjectKind.Real);
  const waiting = await store.startPlan(project.id, 'Build a counter');
  assert.ok(waiting.plan?.request);
  delete waiting.plan.request.expiresAt;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('atoms-mini');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  async function saveLegacy(value: typeof waiting) {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('projects', 'readwrite');
      transaction.objectStore('projects').put(value);
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
  }
  try {
    await saveLegacy(waiting);
    const recovered = await store.readRecoverableProject(project.id);
    assert.equal(recovered.plan?.request?.id, waiting.plan.request.id);
    const retried = await store.requestNextPlan(project.id, waiting.plan.id, { retry: waiting.plan.request.id });
    assert.ok(retried.plan?.request?.expiresAt);
    const questionDraft = await store.resolvePlanRequest(project.id, waiting.plan.id, retried.plan.request.id, {
      type: PlanResultKind.Questions,
      questions: [{
        id: 'style', prompt: 'Which style?', kind: PlanQuestionKind.Single,
        options: [{ id: 'simple', label: 'Simple' }, { id: 'colorful', label: 'Colorful' }],
      }],
    });
    assert.ok(questionDraft.plan);
    for (const prior of [undefined, 7]) {
      questionDraft.plan.answersRevision = prior;
      await saveLegacy(questionDraft);
      const updated = await store.updatePlanAnswers(project.id, waiting.plan.id, {
        revision: prior ?? 0, answer: { questionId: 'style', optionIds: ['simple'] },
      });
      assert.equal(typeof updated.plan?.answersRevision, 'string');
    }
  } finally {
    db.close();
  }
});

test('the largest valid plan, answers, and feedback fit with a full UTF-8 HTML source', async () => {
  const store = await import('./storage');
  const { readPlanRequest } = await import('../worker/plan');
  const { readGenerationRequest } = await import('../worker/protocol');
  const denseText = (length: number, prefix = '中') => prefix + '\u0001'.repeat(length - prefix.length);
  const textList = () => Array.from({ length: 6 }, () => denseText(200));
  const proposal = { title: denseText(100), overview: denseText(480), decisions: textList(), steps: textList(), acceptance: textList() };
  const questions = Array.from({ length: 3 }, (_, index) => ({
    id: 'question' + String(index).padStart(32, '0'), prompt: denseText(180, String(index)), kind: PlanQuestionKind.Multiple,
    options: Array.from({ length: 6 }, (_, i) => ({
      id: 'opt' + String(i).padStart(37, '0'), label: denseText(120, String(i)),
      description: denseText(PLAN_MAX_OPTION_DESCRIPTION_LENGTH),
    })),
  }));
  const htmlPrefix = '<html><!--中-->';
  const htmlSuffix = '</html>';
  const encoder = new TextEncoder();
  const html = htmlPrefix + denseText(MAX_GENERATION_SOURCE_BYTES - encoder.encode(htmlPrefix + htmlSuffix).byteLength, '') + htmlSuffix;
  assert.equal(encoder.encode(html).byteLength, MAX_GENERATION_SOURCE_BYTES);
  const project = await store.createProject(ProjectKind.Real);
  const firstRun = await store.startRun(project.id, 'Initial version');
  await store.commitVersion(project.id, firstRun.id, { ...artifact, html, summary: denseText(PLAN_MAX_SUMMARY_LENGTH) }, 0,
    { model: 'test', elapsedMs: 0, checks: 3 });
  const waiting = await store.startPlan(project.id, denseText(PLAN_MAX_PROMPT_LENGTH));
  assert.ok(waiting.plan?.request);
  const id = waiting.plan.id;
  let answered = await store.resolvePlanRequest(project.id, id, waiting.plan.request.id, { type: PlanResultKind.Questions, questions });
  for (const question of questions) {
    answered = await store.updatePlanAnswers(project.id, id, { revision: answered.plan?.answersRevision ?? 0, answer: {
      questionId: question.id, optionIds: question.options.map((option) => option.id), other: denseText(PLAN_MAX_OTHER_LENGTH),
    } });
  }
  const proposed = await store.requestNextPlan(project.id, id, { revision: answered.plan?.answersRevision ?? 0, skipAll: false });
  assert.ok(proposed.plan?.request);
  const reviewed = await store.resolvePlanRequest(project.id, id, proposed.plan.request.id, { type: PlanResultKind.Plan, plan: proposal });
  assert.ok(reviewed.plan?.token);
  const feedback = denseText(PLAN_MAX_FEEDBACK_LENGTH);
  const revised = await store.requestNextPlan(project.id, id, { feedback, token: reviewed.plan.token });
  assert.ok(revised.plan?.request);
  const request = (url: string, payload: unknown) => new Request('https://example.com/api/' + url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const incoming = await readPlanRequest(request('plan', planRequest(revised.plan)));
  assert.equal(incoming.feedback, feedback);
  assert.equal(incoming.answers?.[0].optionIds.length, 6);
  assert.equal(incoming.questions?.[0].options[0].description, questions[0].options[0].description);
  const latest = await store.resolvePlanRequest(project.id, id, revised.plan.request.id, { type: PlanResultKind.Plan, plan: proposal });
  assert.ok(latest.plan?.token);
  const approved = await store.approvePlan(project.id, id, latest.plan.token);
  const build = {
    requestId: 'approved-max', action: 'iterate', direction: 'single', prompt: approved.run.prompt,
    html: approved.previous, planBrief: approved.brief,
  };
  assert.ok(encoder.encode(JSON.stringify(build)).byteLength > MAX_GENERATION_REQUEST_BYTES);
  const parsed = await readGenerationRequest(request('generate', build));
  assert.equal(parsed.html, html);
  assert.equal(JSON.parse(parsed.planBrief!).feedback, feedback);
  assert.equal(JSON.parse(parsed.planBrief!).answers[0].selected[0].description, questions[0].options[0].description);
  await assert.rejects(readGenerationRequest(request('generate', { ...build, html: html + '中' })), /payload_too_large/);
  await assert.rejects(readGenerationRequest(request('generate', { ...build, planBrief: undefined })), /payload_too_large/);
});
