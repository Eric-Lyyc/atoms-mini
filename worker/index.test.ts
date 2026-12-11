import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './index';
import { Direction, ErrorCode, GenerationAction, RepairDiagnostic } from './protocol';

const ORIGIN = 'https://atoms-mini.example';
const TEST_KEY = 'test-worker-secret';
const REQUEST_ID = 'request_test';
const MODEL = 'test-model';
const ENV = {
  GENERATION_ENABLED: 'true',
  LLM_MODEL: MODEL,
  LLM_API_KEY: TEST_KEY,
  GENERATION_RATE_LIMIT: { limit: async () => ({ success: true }) },
};
const INPUT = { requestId: REQUEST_ID, prompt: '做一个待办表', action: GenerationAction.Create, direction: Direction.Single };
const encoder = new TextEncoder();
const ARTIFACT = JSON.stringify({ title: '清单', plan: [], summary: '', html: '<!doctype html><html><body>应用</body></html>', limitations: [] });

function request(input: unknown = INPUT, headerOverrides?: Record<string, string>, signal?: AbortSignal) {
  return new Request(`${ORIGIN}/api/generate`, {
    method: 'POST',
    body: JSON.stringify(input),
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...headerOverrides },
    signal,
  });
}

function sse(body: BodyInit) {
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

function arkData(data: object | '[DONE]', lineEnding = '\n'): string {
  return `data: ${data === '[DONE]' ? data : JSON.stringify(data)}${lineEnding}${lineEnding}`;
}

function delta(text: string) {
  return { choices: [{ index: 0, delta: { content: text, reasoning_content: 'internal reasoning' }, finish_reason: null }] };
}

function finish(reason: string) {
  return { choices: [{ index: 0, delta: {}, finish_reason: reason }] };
}

function readSse(body: string): Array<{ event: string; data: Record<string, unknown> }> {
  return body.trim().split('\n\n').map((message) => {
    const [event, data] = message.split('\n');
    return { event: event.slice(7), data: JSON.parse(data.slice(6)) };
  });
}

test('health and disabled requests avoid the provider and report the comparison setting', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response());
  const health = await worker.fetch(new Request(`${ORIGIN}/api/health`), { COMPARISON_SEQUENTIAL: 'true' });
  assert.deepEqual(await health.json(), {
    ok: true,
    generationEnabled: false,
    model: 'deepseek-v4-1-flash-economy-261017',
    comparisonSequential: true,
    planningEnabled: false,
    raceModels: null,
  });
  const response = await worker.fetch(request(), { ...ENV, GENERATION_ENABLED: 'false' });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { code: ErrorCode.GenerationDisabled });
  assert.equal(upstream.mock.callCount(), 0);
});

test('the selected Ark backup reports completion usage and never retries with another model', async (t) => {
  const backup = 'doubao-seed-2-1-lite-260915';
  const finishWithUsage = { ...finish('stop'), usage: { prompt_tokens: 21, completion_tokens: 34 } };
  let limited = false;
  const upstream = t.mock.method(globalThis, 'fetch', async (_url: unknown, _init?: RequestInit) =>
    limited ? new Response(null, { status: 429 }) : sse(arkData(delta(ARTIFACT)) + arkData(finishWithUsage) + arkData('[DONE]')));
  t.mock.method(console, 'info', () => {});
  const env = { ...ENV, GENERATION_MODEL_ROLE: 'backup' };
  const health = await worker.fetch(new Request(ORIGIN + '/api/health'), env);
  assert.equal((await health.json()).model, backup);
  const invalid = await worker.fetch(request(), { ...env, GENERATION_MODEL_ROLE: 'unknown' });
  assert.equal(invalid.status, 503);
  assert.equal(upstream.mock.callCount(), 0);

  const response = await worker.fetch(request(), env);
  assert.equal(response.status, 200);
  assert.equal(upstream.mock.callCount(), 1);
  const result = readSse(await response.text()).at(-1);
  assert.equal(result?.event, 'done');
  assert.equal(result?.data.model, backup);
  assert.deepEqual(result?.data.usage, { input: 21, output: 34 });
  const [url, options] = upstream.mock.calls[0].arguments;
  assert.equal(url, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
  assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer ' + TEST_KEY);
  assert.equal(JSON.parse(options?.body as string).model, backup);

  limited = true;
  const failure = await worker.fetch(request(), env);
  assert.equal(failure.status, 429);
  assert.deepEqual(await failure.json(), { code: ErrorCode.UpstreamRateLimited, requestId: REQUEST_ID });
  assert.equal(upstream.mock.callCount(), 2);
  assert.equal(JSON.parse(upstream.mock.calls[1].arguments[1]?.body as string).model, backup);
});

test('origin, media type, size and allowed fields are validated before paid calls', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response());
  const limiter = t.mock.fn(async () => ({ success: true }));
  const env = { ...ENV, GENERATION_RATE_LIMIT: { limit: limiter } };
  const cases = [
    [request(INPUT, { Origin: 'https://unrelated.example' }), 403, ErrorCode.InvalidOrigin],
    [request(INPUT, { 'Content-Type': 'text/plain' }), 415, ErrorCode.InvalidContentType],
    [request(INPUT, { 'Content-Length': '196609' }), 413, ErrorCode.PayloadTooLarge],
    [request({ ...INPUT, prompt: '需求'.repeat(50_000) }, { 'Content-Length': '100' }), 413, ErrorCode.PayloadTooLarge],
    [request({ ...INPUT, model: 'another-model' }), 400, ErrorCode.InvalidRequest],
    [request({ ...INPUT, direction: 'both' }), 400, ErrorCode.InvalidRequest],
    [request({ ...INPUT, action: GenerationAction.Iterate }), 400, ErrorCode.InvalidRequest],
    [request({ ...INPUT, action: GenerationAction.Repair }), 400, ErrorCode.InvalidRequest],
    [request({ ...INPUT, action: GenerationAction.Repair, diagnostic: 'Runtime error details' }), 400, ErrorCode.InvalidRequest],
    [request({ ...INPUT, action: GenerationAction.Repair, diagnostic: `${RepairDiagnostic.Startup} ` }), 400, ErrorCode.InvalidRequest],
    [request({ ...INPUT, diagnostic: RepairDiagnostic.Html }), 400, ErrorCode.InvalidRequest],
    [request({ ...INPUT, prompt: 'a'.repeat(4_001) }), 400, ErrorCode.InvalidRequest],
    [request({ ...INPUT, action: GenerationAction.Iterate, html: '中'.repeat(33_000) }), 413, ErrorCode.PayloadTooLarge],
  ] as const;
  for (const [incoming, status, code] of cases) {
    const response = await worker.fetch(incoming, env);
    assert.equal(response.status, status);
    assert.equal((await response.json()).code, code);
  }
  assert.equal(limiter.mock.callCount(), 0);
  assert.equal(upstream.mock.callCount(), 0);
});

test('repair forwards only predefined diagnostic categories to Ark', async (t) => {
  t.mock.method(console, 'info', () => {});
  const upstream = t.mock.method(globalThis, 'fetch', async () =>
    sse(arkData(delta(ARTIFACT)) + arkData(finish('stop')) + arkData('[DONE]')));
  const html = '<!doctype html><title>待修复</title>';
  for (const diagnostic of Object.values(RepairDiagnostic)) {
    const response = await worker.fetch(request({ ...INPUT, action: GenerationAction.Repair, diagnostic, html }), ENV);
    assert.equal(response.status, 200);
    assert.equal(readSse(await response.text()).at(-1)?.event, 'done');
    const options = upstream.mock.calls.at(-1)?.arguments[1];
    const payload = JSON.parse(options?.body as string);
    assert.deepEqual(JSON.parse(payload.messages[1].content), { action: GenerationAction.Repair, prompt: INPUT.prompt, html, diagnostic });
  }
  assert.equal(upstream.mock.callCount(), 4);
});

test('rate limit is applied to the Cloudflare connecting IP and fails before contacting Ark', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response());
  const limiter = t.mock.fn(async (input: { key: string }) => ({ success: input.key !== '192.0.2.10' }));
  const response = await worker.fetch(request(INPUT, {
    'CF-Connecting-IP': '192.0.2.10', 'X-Forwarded-For': '192.0.2.11',
  }), { ...ENV, GENERATION_RATE_LIMIT: { limit: limiter } });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '60');
  assert.deepEqual(await response.json(), { code: ErrorCode.RateLimited, requestId: REQUEST_ID });
  assert.equal(upstream.mock.callCount(), 0);
  assert.deepEqual(limiter.mock.calls[0].arguments, [{ key: '192.0.2.10' }]);
});

test('SSE handles split UTF-8, CRLF, multi-line fields and final usage with a fixed Ark endpoint and payload', async (t) => {
  const usage = { prompt_tokens: 50, completion_tokens: 90 };
  const arkBody = `: keepalive\r\n\r\ndata: {\r\ndata: "choices":${JSON.stringify(delta(ARTIFACT).choices)}}\r\n\r\n` +
    arkData(finish('stop'), '\r\n') + arkData({ choices: [], usage }, '\r\n') + arkData('[DONE]', '\r\n');
  const arkBytes = encoder.encode(arkBody);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < arkBytes.length; i++) controller.enqueue(arkBytes.subarray(i, i + 1));
      controller.close();
    },
  });
  const upstream = t.mock.method(globalThis, 'fetch', async () => sse(stream));
  const log = t.mock.method(console, 'info', () => {});
  const response = await worker.fetch(request(), ENV);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Type') ?? '', /^text\/event-stream/);
  const body = await response.text();
  assert.equal(body.includes('internal reasoning'), false);
  const events = readSse(body);
  assert.deepEqual(events[0], { event: 'delta', data: { text: ARTIFACT } });
  assert.equal(events[1].event, 'done');
  assert.equal(events[1].data.model, MODEL);
  assert.equal(events[1].data.finishReason, 'stop');
  assert.deepEqual(events[1].data.usage, { input: 50, output: 90 });
  assert.equal(events.length, 2);
  const [url, init] = upstream.mock.calls[0].arguments;
  assert.equal(url, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
  assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${TEST_KEY}`);
  assert.equal(init?.redirect, 'manual');
  assert.equal(typeof init?.body, 'string');
  const payload = JSON.parse(init?.body as string);
  assert.equal(payload.model, MODEL);
  assert.equal(payload.stream, true);
  assert.deepEqual(payload.stream_options, { include_usage: true });
  assert.deepEqual(payload.response_format.json_schema.schema.required, ['title', 'plan', 'summary', 'html', 'limitations']);
  assert.match(payload.messages[0].content, /window\.AtomsData\.load\(\)/);
  assert.match(payload.messages[0].content, /label 的 for 属性与控件唯一 id 显式关联/);
  assert.equal(String(init?.body).includes(TEST_KEY), false);
  assert.equal(String(init?.body).includes(REQUEST_ID), false);
  assert.equal(JSON.stringify(log.mock.calls).includes(ARTIFACT), false);
});

test('JSON errors mask the provider error body and classify authentication, quota and outages', async (t) => {
  let arkStatus = 401;
  const log = t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async () => new Response(`secret=${TEST_KEY}`, { status: arkStatus }));
  for (const [status, expectedStatus, code] of [
    [401, 502, ErrorCode.UpstreamAuth],
    [403, 502, ErrorCode.UpstreamAuth],
    [429, 429, ErrorCode.UpstreamRateLimited],
    [500, 502, ErrorCode.UpstreamUnavailable],
  ] as const) {
    arkStatus = status;
    const response = await worker.fetch(request(), ENV);
    assert.equal(response.status, expectedStatus);
    assert.deepEqual(await response.json(), { code, requestId: REQUEST_ID });
  }
  assert.equal(JSON.stringify(log.mock.calls).includes(TEST_KEY), false);
  assert.deepEqual(log.mock.calls.map(({ arguments: [, fields] }) => fields.upstreamStatus), [401, 403, 429, 500]);
});

test('Ark fetch exceptions only log an allowlisted exception type', async (t) => {
  const log = t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError(TEST_KEY); });
  const response = await worker.fetch(request(), ENV);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { code: ErrorCode.UpstreamUnavailable, requestId: REQUEST_ID });
  assert.equal(log.mock.calls[0].arguments[1].exception, 'TypeError');
  assert.equal(log.mock.calls[0].arguments[1].upstreamStatus, undefined);
  assert.equal(JSON.stringify(log.mock.calls).includes(TEST_KEY), false);
});

test('billing-disabled account is classified without exposing the provider message', async (t) => {
  const log = t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: { code: 'AccountOverdueError', message: 'private provider details ' + TEST_KEY },
  }, { status: 403 }));
  const response = await worker.fetch(request(), ENV);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { code: 'upstream_billing', requestId: REQUEST_ID });
  assert.equal(log.mock.calls[0].arguments[1].upstreamStatus, 403);
  assert.equal(log.mock.calls[0].arguments[1].upstreamErrorCode, 'AccountOverdueError');
  assert.equal(JSON.stringify(log.mock.calls).includes(TEST_KEY), false);
});

test('HTTP 200 ends in an error unless the model successfully completes with its SSE sentinel', async (t) => {
  let arkBody = '';
  const log = t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async () => sse(arkBody));
  const content = arkData(delta(ARTIFACT));
  const end = arkData('[DONE]');
  for (const [body, code] of [
    [content + arkData(finish('stop')), ErrorCode.StreamInterrupted],
    [content + end, ErrorCode.StreamInterrupted],
    [content + arkData(finish('stop')) + 'data: [DONE]\n', ErrorCode.StreamInterrupted],
    [arkData(finish('stop')) + end, ErrorCode.InvalidOutput],
    [content + arkData(finish('length')) + end, ErrorCode.OutputTruncated],
    [content + arkData(finish('content_filter')) + end, ErrorCode.OutputBlocked],
    [content + `event: error\ndata: ${TEST_KEY}\n\n`, ErrorCode.UpstreamRejected],
    [arkData(delta('中'.repeat(41 * 1024))) + arkData(finish('stop')) + end, ErrorCode.OutputTooLarge],
  ] as const) {
    arkBody = body;
    const response = await worker.fetch(request(), ENV);
    assert.equal(response.status, 200);
    const wire = await response.text();
    assert.equal(wire.includes(TEST_KEY), false);
    const events = readSse(wire);
    assert.deepEqual(events.at(-1), { event: 'error', data: { code, requestId: REQUEST_ID } });
    assert.ok(events.every((event) => event.event !== 'done'));
  }
  assert.equal(JSON.stringify(log.mock.calls).includes(TEST_KEY), false);
});

test('non-SSE provider success response is rejected without consuming its body', async (t) => {
  t.mock.method(console, 'info', () => {});
  t.mock.method(globalThis, 'fetch', async () => Response.json({ secret: TEST_KEY }));
  const response = await worker.fetch(request(), ENV);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { code: ErrorCode.StreamInterrupted, requestId: REQUEST_ID });
});

test('Ark redirects are surfaced as an error without following the location', async (t) => {
  t.mock.method(console, 'info', () => {});
  const upstream = t.mock.method(globalThis, 'fetch', async (_url: unknown, _init?: RequestInit) =>
    new Response(null, { status: 307, headers: { Location: 'https://unrelated.example' } }));

  const response = await worker.fetch(request(), ENV);
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(upstream.mock.calls[0].arguments[1]?.redirect, 'manual');
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { code: ErrorCode.UpstreamRejected, requestId: REQUEST_ID });
});

test('timeout cancels a stalled upstream stream and sends one terminal error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'info', () => {});
  const cancel = t.mock.fn();
  t.mock.method(globalThis, 'fetch', async () => sse(new ReadableStream({ cancel })));
  const response = await worker.fetch(request(), ENV);
  t.mock.timers.tick(120_000);
  assert.deepEqual(readSse(await response.text()), [{
    event: 'error', data: { code: ErrorCode.GenerationTimeout, requestId: REQUEST_ID },
  }]);
  assert.equal(cancel.mock.callCount(), 1);
});

test('client disconnect aborts the upstream request and response body', async (t) => {
  t.mock.method(console, 'info', () => {});
  const cancel = t.mock.fn();
  const upstreamSignal: { signal?: AbortSignal | null } = {};
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    upstreamSignal.signal = init?.signal;
    return sse(new ReadableStream({ cancel }));
  });
  const controller = new AbortController();
  const response = await worker.fetch(request(INPUT, undefined, controller.signal), ENV);
  controller.abort();
  assert.equal(upstreamSignal.signal?.aborted, true);
  assert.equal(cancel.mock.callCount(), 1);
  assert.deepEqual(readSse(await response.text()), [{
    event: 'error', data: { code: ErrorCode.RequestAborted, requestId: REQUEST_ID },
  }]);
});
