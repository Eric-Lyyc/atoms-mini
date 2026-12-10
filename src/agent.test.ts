import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArtifact, readGeneration } from './agent';

const fixture = JSON.stringify({title: '作业簿', html: '<!doctype html>', plan: ['步骤'], summary: '完成', limitations: []});
const done = {model: 'test-model', elapsedMs: 95, finishReason: 'stop', usage: {input: 12, output: 8}};
const signal = new AbortController().signal;

function sse(event: string, data: unknown): string {
  return 'event: ' + event + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n';
}

function byteChunks(text: string): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

test('SSE accepts fragmented Unicode only after explicit completion', async () => {
  const stream = byteChunks(sse('delta', {text: fixture}) + sse('done', done));
  const { result } = await readGeneration(stream, signal);
  assert.equal(result.artifact.title, '作业簿');
  assert.deepEqual(result.metrics.usage, {input: 12, output: 8});
});

test('EOF with valid JSON but no model success is an interruption', async () => {
  const stream = byteChunks(sse('delta', {text: fixture}));
  await assert.rejects(readGeneration(stream, signal), /stream_interrupted/);
});

test('HTTP errors and explicit stream failures stay distinct', async () => {
  await assert.rejects(readGeneration(Response.json({code: 'upstream_auth'}, {status: 503}), signal), /upstream_auth/);
  await assert.rejects(readGeneration(byteChunks(sse('error', {code: 'output_truncated'})), signal), /output_truncated/);
});

test('completed text must match the app artifact contract', () => {
  assert.throws(() => parseArtifact('{"html":"<body></body>"}'), /invalid_output/);
  assert.throws(() => parseArtifact(JSON.stringify({title: 'a', html: '', plan: [1], summary: 'a', limitations: []})), /invalid_output/);
});
