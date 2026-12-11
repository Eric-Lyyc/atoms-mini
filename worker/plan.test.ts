import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PLAN_MAX_OPTION_DESCRIPTION_LENGTH, PLAN_OPTION_DESCRIPTIONS_HEADER, PLAN_OPTION_DESCRIPTIONS_VALUE, PLAN_REQUEST_MAX_BYTES,
  PLAN_REQUEST_TIMEOUT_MS,
} from '../src/planProtocol';
import worker from './index';

const origin = 'https://atoms-mini.example';
const primary = 'test-primary';
const backup = 'test-backup';
const prompt = '做一个费用分摊应用';
const allow = { limit: async () => ({ success: true }) };
const env = {
  GENERATION_ENABLED: 'true',
  LLM_API_KEY: 'mock-worker-credential',
  LLM_MODEL: primary,
  LLM_BACKUP_MODEL: backup,
  GENERATION_RATE_LIMIT: allow,
  PLAN_RATE_LIMIT: allow,
};
const expense = {
  id: 'expense', kind: 'single', prompt: '怎么分摊？',
  options: [
    { id: 'equal', label: '均分', description: '按人数等分总费用。' },
    { id: 'amount', label: '按金额', description: '为每位参与者录入各自承担的金额。' },
  ],
};
const scheme = {
  title: '费用分摊', overview: '记录并拆分支出', decisions: ['先支持均分'],
  steps: ['添加支出'], acceptance: ['可以查看每个人应付金额'],
};

function post(path: 'plan' | 'generate', input: Record<string, unknown>, extraHeaders?: Record<string, string>) {
  return new Request(origin + '/api/' + path, {
    method: 'POST',
    headers: {
      Origin: origin, 'Content-Type': 'application/json',
      ...(path === 'plan' ? { [PLAN_OPTION_DESCRIPTIONS_HEADER]: PLAN_OPTION_DESCRIPTIONS_VALUE } : {}), ...extraHeaders,
    },
    body: JSON.stringify({ requestId: 'fixture', prompt, ...input }),
  });
}

function planResponse(result: unknown): Response {
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }] });
}

test('plans use the deployed model and accept only a valid response for the current step', async (t) => {
  const questions = { type: 'questions', questions: [expense] };
  const proposal = { type: 'plan', plan: scheme };
  const output = [questions, proposal, questions, questions];
  const upstream = t.mock.method(globalThis, 'fetch', async (_url: unknown, _init?: RequestInit) => planResponse(output.shift()));
  const target = { ...env, GENERATION_MODEL_ROLE: 'backup' };
  const discovered = await worker.fetch(post('plan', { action: 'discover', existingSummary: '已有分摊界面' }), target);
  assert.equal(discovered.status, 200);
  assert.deepEqual(await discovered.json(), questions);
  const body = { action: 'propose', questions: [expense], answers: [{ questionId: 'expense', optionIds: ['equal'] }] };
  const proposed = await worker.fetch(post('plan', body), target);
  assert.equal(proposed.status, 200);
  assert.deepEqual(await proposed.json(), proposal);
  const incorrectStep = await worker.fetch(post('plan', body), target);
  assert.equal(incorrectStep.status, 502);
  assert.equal((await incorrectStep.json()).code, 'invalid_output');
  const provider = JSON.parse(upstream.mock.calls[1].arguments[1]?.body as string);
  assert.equal(provider.model, backup);
  assert.equal(provider.stream, false);
  assert.equal(JSON.parse(provider.messages[1].content).answers[0].optionIds[0], 'equal');
  assert.deepEqual(JSON.parse(provider.messages[1].content).questions[0].options, expense.options);
  assert.equal(JSON.stringify(provider).includes('mock-worker-credential'), false);
  assert.equal(upstream.mock.callCount(), 4);
});

test('planning retries invalid output once with the same model and original input, then returns A2UI', async (t) => {
  const questions = { type: 'questions', questions: [expense] };
  const invalid = Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'invalid JSON' } }] });
  const output = [invalid, planResponse(questions)];
  const upstream = t.mock.method(globalThis, 'fetch', async (_url: unknown, _init?: RequestInit) => output.shift()!);
  const limit = t.mock.fn(allow.limit);
  const response = await worker.fetch(post('plan', { action: 'discover' }, { 'X-Atoms-Plan-A2UI': '1.0' }), {
    ...env, PLAN_RATE_LIMIT: { limit },
  });
  assert.equal(response.status, 200);
  const messages = await response.json();
  assert.deepEqual(messages[2].updateDataModel.value, questions);
  assert.equal(upstream.mock.callCount(), 2);
  assert.equal(limit.mock.callCount(), 1);
  const [first, second] = upstream.mock.calls.map(({ arguments: [, init] }) => JSON.parse(init?.body as string));
  assert.equal(second.model, first.model);
  assert.deepEqual(second.messages[1], first.messages[1]);
  assert.match(second.messages[0].content, /上次输出未通过格式校验/);
  assert.match(second.messages[0].content, /只返回.*questions/);
  assert.equal(second.messages[0].content.includes('invalid JSON'), false);
});

test('planning does not retry provider 502 or client cancellation', async (t) => {
  const controller = new AbortController();
  const unavailable = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 502 }));
  const response = await worker.fetch(post('plan', { action: 'discover' }), env);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { code: 'upstream_unavailable', requestId: 'fixture' });
  assert.equal(unavailable.mock.callCount(), 1);
  unavailable.mock.restore();

  const aborted = t.mock.method(globalThis, 'fetch', async () => {
    controller.abort();
    return planResponse(null);
  });
  const request = new Request(post('plan', { action: 'discover' }), { signal: controller.signal });
  const canceled = await worker.fetch(request, env);
  assert.equal(canceled.status, 408);
  assert.deepEqual(await canceled.json(), { code: 'request_aborted', requestId: 'fixture' });
  assert.equal(aborted.mock.callCount(), 1);
});

test('planning retry uses the remainder of the first attempt’s time budget', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const remainingMs = 10_000;
  let started!: () => void;
  const retryStarted = new Promise<void>((resolve) => { started = resolve; });
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++attempts === 1) {
      t.mock.timers.tick(PLAN_REQUEST_TIMEOUT_MS - remainingMs);
      return planResponse(null);
    }
    return new Response(new ReadableStream<Uint8Array>({
      pull() { started(); return new Promise<void>(() => {}); },
    }), { headers: { 'content-type': 'application/json' } });
  });
  const response = worker.fetch(post('plan', { action: 'discover' }), env);
  const first = await Promise.race([response, retryStarted]);
  assert.equal(first, undefined, 'invalid output should start the retry');
  t.mock.timers.tick(remainingMs);
  const timeout = await Promise.race([response, new Promise<void>((resolve) => setImmediate(resolve))]);
  assert.equal(timeout?.status, 504);
  assert.deepEqual(await timeout?.json(), { code: 'generation_timeout', requestId: 'fixture' });
  assert.equal(attempts, 2);
});

test('A2UI-aware clients receive one versioned surface for the validated question or proposal', async (t) => {
  const results = [{ type: 'questions', questions: [expense] }, { type: 'plan', plan: scheme }];
  t.mock.method(globalThis, 'fetch', async () => planResponse(results.shift()));
  const capability = { 'X-Atoms-Plan-A2UI': '1.0' };
  const responses = [
    await worker.fetch(post('plan', { action: 'discover' }, capability), env),
    await worker.fetch(post('plan', {
      action: 'propose', questions: [expense], answers: [{ questionId: 'expense', optionIds: ['equal'] }],
    }, capability), env),
  ];
  const expected = [
    ['PlanClarification', { type: 'questions', questions: [expense] }],
    ['PlanProposal', { type: 'plan', plan: scheme }],
  ];
  for (const [index, response] of responses.entries()) {
    assert.equal(response.status, 200);
    const [create, components, data] = await response.json();
    const surface = create.createSurface.surfaceId;
    assert.equal(create.version, '1.0');
    assert.match(create.createSurface.catalogId, /plan/);
    assert.deepEqual(components, {
      version: '1.0', updateComponents: {
        surfaceId: surface,
        components: [{ id: 'root', component: expected[index][0], content: { '@path': '/content' } }],
      },
    });
    assert.deepEqual(data, {
      version: '1.0', updateDataModel: { surfaceId: surface, path: '/content', value: expected[index][1] },
    });
  }
});

test('legacy planning callers receive and can submit options with labels only', async (t) => {
  const questions = { type: 'questions', questions: [expense] };
  const proposal = { type: 'plan', plan: scheme };
  const output = [questions, proposal];
  const upstream = t.mock.method(globalThis, 'fetch', async () => planResponse(output.shift()));
  const discovery = post('plan', { action: 'discover' });
  discovery.headers.delete(PLAN_OPTION_DESCRIPTIONS_HEADER);
  const discovered = await worker.fetch(discovery, env);
  assert.equal(discovered.status, 200);
  const legacyQuestions = await discovered.json();
  assert.deepEqual(legacyQuestions, { ...questions, questions: [{
    ...expense, options: expense.options.map(({ id, label }) => ({ id, label })),
  }] });
  const response = post('plan', {
    action: 'propose', questions: legacyQuestions.questions, answers: [{ questionId: 'expense', optionIds: ['equal'] }],
  });
  response.headers.delete(PLAN_OPTION_DESCRIPTIONS_HEADER);
  const proposed = await worker.fetch(response, env);
  assert.equal(proposed.status, 200);
  assert.deepEqual(await proposed.json(), proposal);
  assert.equal(upstream.mock.callCount(), 2);
});

test('discovery requires actionable questions for an app idea and accepts a fully specified proposal', async (t) => {
  const proposal = { type: 'plan', plan: scheme };
  const questions = { type: 'questions', questions: [expense] };
  const output = [proposal, questions, proposal, proposal, proposal, proposal];
  const upstream = t.mock.method(globalThis, 'fetch', async (_url: unknown, _init?: RequestInit) => planResponse(output.shift()));
  const bare = { action: 'discover', prompt: '做一个费用分摊应用。' };
  const discovered = await worker.fetch(post('plan', bare), env);
  assert.equal(discovered.status, 200);
  assert.deepEqual(await discovered.json(), questions);
  const direct = await worker.fetch(post('plan', {
    action: 'discover', prompt: '只输入金额与人数，均分费用，结果仅显示每个人的金额。不保存历史。',
  }), env);
  assert.equal(direct.status, 200);
  assert.deepEqual(await direct.json(), proposal);
  assert.equal((await worker.fetch(post('plan', { ...bare, prompt: '费用分摊。先问我关键需求。' }), env)).status, 502);
  assert.equal((await worker.fetch(post('plan', { ...bare, prompt: '做一个费用分摊应用，不用先问我。' }), env)).status, 200);
  const systemPrompt = JSON.parse(upstream.mock.calls[0].arguments[1]?.body as string).messages[0].content;
  assert.match(systemPrompt, /本次必须返回 1–3 道澄清问题/);
  assert.equal(upstream.mock.callCount(), 6);
});

test('follow-up clarification validates its proposal context and requires explained choices', async (t) => {
  const questions = { type: 'questions', questions: [expense] };
  const missingExplanation = { ...questions, questions: [{ ...expense,
    options: expense.options.map(({ id, label }) => ({ id, label })),
  }] };
  const output = [{ type: 'plan', plan: scheme }, missingExplanation, questions];
  const upstream = t.mock.method(globalThis, 'fetch', async (_url: unknown, _init?: RequestInit) => planResponse(output.shift()));
  const followUp = { action: 'clarify', previousPlan: scheme };
  const tooLong = { ...expense, options: expense.options.map((option) => ({
    ...option, description: '长'.repeat(PLAN_MAX_OPTION_DESCRIPTION_LENGTH + 1),
  })) };
  for (const invalid of [{ action: 'clarify' }, { ...followUp, feedback: '改变范围' }, {
    action: 'propose', questions: [tooLong], answers: [{ questionId: 'expense', optionIds: ['equal'] }],
  }]) {
    assert.equal((await worker.fetch(post('plan', invalid), env)).status, 400);
  }
  assert.equal(upstream.mock.callCount(), 0);
  const failed = await worker.fetch(post('plan', followUp), env);
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { code: 'invalid_output', requestId: 'fixture' });
  assert.equal(upstream.mock.callCount(), 2);
  const response = await worker.fetch(post('plan', followUp), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), questions);
  const input = JSON.parse(JSON.parse(upstream.mock.calls[0].arguments[1]?.body as string).messages[1].content);
  assert.equal(input.action, 'clarify');
  assert.deepEqual(input.previousPlan, scheme);
});

test('race splits configured providers on the same upstream payload without using a caller model selector', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async (_url: unknown, _init?: RequestInit) =>
    new Response('data: {"choices":[{"index":0,"delta":{"content":"{}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    }));
  const base = { action: 'create', planBrief: '明确使用均分' };
  const health = await worker.fetch(new Request(origin + '/api/health'), env);
  assert.deepEqual((await health.json()).raceModels, { a: primary, b: backup });
  const results = await Promise.all([
    worker.fetch(post('generate', { ...base, direction: 'a', expectedModel: primary }), env),
    worker.fetch(post('generate', { ...base, direction: 'b', expectedModel: backup }), env),
  ]);
  for (const response of results) assert.equal(response.status, 200);
  for (const response of results) await response.text();
  const payloads = upstream.mock.calls.map((call) => JSON.parse(call.arguments[1]?.body as string));
  const { model: a, ...left } = payloads[0];
  const { model: b, ...right } = payloads[1];
  assert.deepEqual([a, b], [primary, backup]);
  assert.deepEqual(left, right);
  assert.equal(JSON.parse(left.messages[1].content).planBrief, base.planBrief);
  assert.equal(JSON.stringify(left).includes('expectedModel'), false);
  const stale = await worker.fetch(post('generate', { ...base, direction: 'a', expectedModel: backup }), env);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'model_configuration_changed');
  const sequential = await worker.fetch(post('generate', { ...base, direction: 'b' }), { ...env, COMPARISON_SEQUENTIAL: 'true' });
  assert.equal(sequential.status, 503);
  assert.equal((await sequential.json()).code, 'race_unavailable');
  assert.equal(upstream.mock.callCount(), 2);
});

test('planning validates byte boundaries and submitted options before its independent limiter', async (t) => {
  const food = { ...expense, id: 'food', prompt: '要记录哪些开支？', kind: 'multiple' };
  const base = { action: 'propose', questions: [expense, food] };
  const planLimit = t.mock.fn(async (_input: { key: string }) => ({ success: false }));
  const genLimit = t.mock.fn(async (_input: { key: string }) => ({ success: true }));
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 502 }));
  const target = { ...env, PLAN_RATE_LIMIT: { limit: planLimit }, GENERATION_RATE_LIMIT: { limit: genLimit } };
  const invalid = [
    post('plan', { action: 'discover', data: { private: true } }),
    post('plan', { ...base, answers: [{ questionId: 'expense', optionIds: ['unknown'] }, { questionId: 'food', optionIds: [], skipped: true }] }),
    post('plan', { ...base, answers: [{ questionId: 'expense', optionIds: ['equal'], skipped: true }, { questionId: 'food', optionIds: [], skipped: true }] }),
    post('plan', { ...base, answers: [{ questionId: 'expense', optionIds: ['equal', 'amount'] }, { questionId: 'food', optionIds: [], skipped: true }] }),
    post('plan', { ...base, answers: [{ questionId: 'expense', optionIds: ['equal'] }] }),
    post('plan', { action: 'discover', answers: [] }),
  ];
  for (const request of invalid) assert.equal((await worker.fetch(request, target)).status, 400);
  const huge = await worker.fetch(post('plan', { action: 'discover', prompt: '中'.repeat(PLAN_REQUEST_MAX_BYTES / 3) }, { 'Content-Length': '12' }), target);
  assert.equal(huge.status, 413);
  assert.equal(planLimit.mock.callCount(), 0);

  const answerable = await worker.fetch(post('plan', {
    ...base,
    answers: [{ questionId: 'expense', optionIds: [], skipped: true }, { questionId: 'food', optionIds: ['equal', 'amount'], other: '交通费' }],
    previousPlan: scheme,
    feedback: '增加导出',
  }, { 'CF-Connecting-IP': '192.0.2.1' }), target);
  assert.equal(answerable.status, 429);
  assert.equal(answerable.headers.get('Retry-After'), '60');
  assert.deepEqual(planLimit.mock.calls[0].arguments, [{ key: '192.0.2.1' }]);
  assert.equal(genLimit.mock.callCount(), 0);
  assert.equal(upstream.mock.callCount(), 0);
});

test('race repair stays on the selected model and missing or duplicate configurations block only race', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async (_url: unknown, _init?: RequestInit) => new Response(null, { status: 429 }));
  t.mock.method(console, 'info', () => {});
  const broken = [
    { ...env, LLM_BACKUP_MODEL: '' },
    { ...env, LLM_BACKUP_MODEL: primary },
  ];
  for (const target of broken) {
    const health = await worker.fetch(new Request(origin + '/api/health'), target);
    const body = await health.json();
    assert.equal(body.raceModels, null);
    assert.equal(body.generationEnabled, true);
    assert.equal(body.planningEnabled, true);
    assert.equal((await worker.fetch(post('generate', { action: 'create', direction: 'b' }), target)).status, 503);
  }
  assert.equal(upstream.mock.callCount(), 0);
  const response = await worker.fetch(post('generate', {
    action: 'repair', direction: 'b', expectedModel: backup, diagnostic: 'app_startup_failed', planBrief: '保留已批准的方案',
  }), env);
  assert.equal(response.status, 429);
  assert.equal((await response.json()).code, 'upstream_rate_limited');
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(JSON.parse(upstream.mock.calls[0].arguments[1]?.body as string).model, backup);
});

test('planning shares authentication, billing, timeout and same-origin handling without exposing provider text', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: { code: 'AccountOverdueError', message: 'private provider text' },
  }, { status: 403 }));
  const log = t.mock.method(console, 'info', () => {});
  assert.equal((await worker.fetch(post('plan', { action: 'discover' }, { Origin: 'https://unrelated.example' }), env)).status, 403);
  assert.equal((await worker.fetch(post('plan', { action: 'discover' }), { ...env, GENERATION_ENABLED: 'false' })).status, 503);
  assert.equal((await worker.fetch(post('plan', { action: 'discover' }), { ...env, PLAN_RATE_LIMIT: undefined })).status, 503);
  assert.equal(upstream.mock.callCount(), 0);
  const billing = await worker.fetch(post('plan', { action: 'discover' }), env);
  assert.equal(billing.status, 503);
  assert.deepEqual(await billing.json(), { code: 'upstream_billing', requestId: 'fixture' });
  assert.equal(JSON.stringify(log.mock.calls).includes('private provider text'), false);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started!: () => void;
  const inProgress = new Promise<void>((resolve) => { started = resolve; });
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream<Uint8Array>({
    pull() { started(); return new Promise<void>(() => {}); },
  }), { headers: { 'content-type': 'application/json' } }));
  const delayed = worker.fetch(post('plan', { action: 'discover' }), env);
  await inProgress;
  t.mock.timers.tick(120_000);
  const timeout = await delayed;
  assert.equal(timeout.status, 504);
  assert.deepEqual(await timeout.json(), { code: 'generation_timeout', requestId: 'fixture' });
});
