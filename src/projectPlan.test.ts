import assert from 'node:assert/strict';
import test from 'node:test';
import { PLAN_OPTION_DESCRIPTIONS_HEADER, PLAN_OPTION_DESCRIPTIONS_VALUE, PlanAction } from './planProtocol';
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
