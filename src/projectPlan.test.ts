import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PLAN_A2UI_HEADER, PLAN_OPTION_DESCRIPTIONS_HEADER, PLAN_OPTION_DESCRIPTIONS_VALUE, PlanAction, PlanQuestionKind,
  PlanResultKind, planSurfaceMessages,
} from './planProtocol';
import { fetchPlan, PlanPhase, type PlanDraft } from './projectPlan';

test('a slow planning fetch is canceled before its stored lease can be taken over', async (t) => {
  const startedAt = Date.now();
  const clock = t.mock.method(Date, 'now', () => startedAt + 30_000);
  const timed = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', (_milliseconds: number) => timed.signal);
  const fetchMock = t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    assert.ok(signal);
    return new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const draft: PlanDraft = {
    id: 'fixture', prompt: 'Build a list', base: null, phase: PlanPhase.Request,
    questions: [], answers: [], questionIndex: 0,
    request: { id: 'attempt', action: PlanAction.Discover, expiresAt: startedAt + 125_000 },
  };
  const owner = new AbortController();
  const planned = fetchPlan(draft, owner.signal);
  assert.equal(new Headers(fetchMock.mock.calls[0]?.arguments[1]?.headers).get(PLAN_OPTION_DESCRIPTIONS_HEADER),
    PLAN_OPTION_DESCRIPTIONS_VALUE);
  const transportSignal = fetchMock.mock.calls[0]?.arguments[1]?.signal;
  assert.ok(transportSignal);
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[90_000]]);
  const failed = assert.rejects(planned, /generation_timeout/);
  timed.abort(new DOMException('Planning deadline', 'TimeoutError'));
  await failed;
  assert.equal(transportSignal.aborted, true);
  assert.equal(owner.signal.aborted, false);
  clock.mock.mockImplementation(() => startedAt + 121_000);
  await assert.rejects(fetchPlan(draft, owner.signal), /generation_timeout/);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('planning decodes the negotiated A2UI surface and accepts legacy responses during rollout', async (t) => {
  const draft: PlanDraft = {
    id: 'fixture', prompt: 'Build a list', base: null, phase: PlanPhase.Request,
    questions: [], answers: [], questionIndex: 0,
    request: { id: 'attempt', action: PlanAction.Discover },
  };
  const result = {
    type: PlanResultKind.Questions as const, questions: [{
      id: 'scope', prompt: 'Choose the scope', kind: PlanQuestionKind.Single,
      options: [{ id: 'one', label: 'A list' }, { id: 'two', label: 'A board' }],
    }],
  };
  const messages = planSurfaceMessages(result);
  const invalid = structuredClone(messages);
  if ('updateComponents' in invalid[1]) invalid[1].updateComponents.components[0].component = 'Image';
  const invalidSurface = structuredClone(messages);
  if ('updateDataModel' in invalidSurface[2]) invalidSurface[2].updateDataModel.surfaceId = 'another-surface';
  const answers = [messages, result, invalid, invalidSurface];
  const transport = t.mock.method(globalThis, 'fetch', async (_input: unknown, _init?: RequestInit) =>
    Response.json(answers.shift()));
  const signal = new AbortController().signal;

  assert.deepEqual(await fetchPlan(draft, signal), result);
  assert.equal(new Headers(transport.mock.calls[0]?.arguments[1]?.headers).get(PLAN_A2UI_HEADER), '1.0');
  assert.deepEqual(await fetchPlan(draft, signal), result);
  await assert.rejects(fetchPlan(draft, signal), /invalid_output/);
  await assert.rejects(fetchPlan(draft, signal), /invalid_output/);
});
