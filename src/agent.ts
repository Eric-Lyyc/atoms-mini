import { checkBoot, PreviewStage, PreviewValidationError, validateHtml } from './preview';
import { RepairDiagnostic } from '../worker/protocol';
import type { DataValue } from './preview';
import { Action, Direction } from './types';
import type { Artifact, Candidate, Result } from './types';

export enum Stage {
  Request = 'request',
  Validate = 'validate',
  Boot = 'boot',
  Repair = 'repair',
}

export type Activity = (stage: Stage, direction: Direction) => void;
export type RunInput = { prompt: string; previous?: string; direction: Direction; planBrief?: string; expectedModel?: string };
type Done = { model: string; elapsedMs: number; finishReason: string; usage?: { input: number; output: number } };

export class GenerationError extends Error {
  constructor(public code: string, public diagnostic?: string, public checks = 0, public repairDiagnostic?: RepairDiagnostic) {
    super(code);
    this.name = 'GenerationError';
  }
}

function fieldArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 12 && value.every((line) => typeof line === 'string' && line.length <= 280);
}

export function parseArtifact(text: string): Artifact {
  const clean = text.trim().replace(/^```(?:json)?\s*\n/i, '').replace(/\n```\s*$/, '');
  try {
    const value = JSON.parse(clean) as Partial<Artifact> | null;
    if (!value || typeof value.title !== 'string' || !value.title.trim() || value.title.length > 100 ||
        typeof value.summary !== 'string' || value.summary.length > 1500 || typeof value.html !== 'string' ||
        new TextEncoder().encode(value.html).byteLength > 96 * 1024 || !fieldArray(value.plan) || !fieldArray(value.limitations)) {
      throw new Error('Required fields: title, plan[], summary, html, limitations[].');
    }
    return { title: value.title, summary: value.summary, html: value.html, plan: value.plan, limitations: value.limitations };
  } catch (error) {
    throw new GenerationError('invalid_output', error instanceof SyntaxError ? 'Response was not a complete JSON object.' : String(error), 0, RepairDiagnostic.ResponseFormat);
  }
}

export async function readGeneration(response: Response, signal: AbortSignal): Promise<{ result: Result }> {
  if (!response.ok) {
    const failure = await response.json().catch(() => ({})) as { code?: string };
    throw new GenerationError(failure.code ?? 'service_unavailable');
  }
  if (!response.body) throw new GenerationError('stream_interrupted');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let output = '';
  let done: Done | undefined;
  function consume(raw: string) {
    const lines = raw.split(/\r?\n/);
    const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!event || !data) return;
    let value;
    try { value = JSON.parse(data); } catch { throw new GenerationError('stream_interrupted'); }
    if (event === 'error') throw new GenerationError(typeof value.code === 'string' ? value.code : 'upstream_unavailable');
    if (event === 'delta' && typeof value.text === 'string') output += value.text;
    if (output.length > 120 * 1024) throw new GenerationError('output_too_large');
    if (event === 'done' && value.finishReason === 'stop' && typeof value.model === 'string' &&
        Number.isFinite(value.elapsedMs) && value.elapsedMs >= 0) done = value as Done;
  }

  try {
    // 完整 SSE 事件可能横跨任意网络块，保留末尾直到收到下一个事件分隔符。
    while (!done) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      pending += decoder.decode(chunk.value, { stream: true });
      const events = pending.split(/\r?\n\r?\n/);
      pending = events.pop() ?? '';
      for (const event of events) consume(event);
      if (pending.length > 128 * 1024) throw new GenerationError('output_too_large');
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof GenerationError) throw error;
    throw new GenerationError('stream_interrupted');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (!done) throw new GenerationError('stream_interrupted');
  return { result: { artifact: parseArtifact(output), metrics: { model: done.model, elapsedMs: done.elapsedMs, usage: done.usage, checks: 0 } } };
}

async function callModel(input: RunInput, signal: AbortSignal, repair?: RepairDiagnostic): Promise<Result> {
  const requestId = crypto.randomUUID();
  const response = await fetch('/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId,
      action: repair ? Action.Repair : input.previous ? Action.Iterate : Action.Create,
      prompt: input.prompt,
      direction: input.direction,
      html: input.previous,
      diagnostic: repair,
      planBrief: input.planBrief,
      expectedModel: input.expectedModel,
    }),
    signal,
  }).catch(() => {
    signal.throwIfAborted();
    throw new GenerationError('stream_interrupted');
  });
  const result = (await readGeneration(response, signal)).result;
  // 只接纳与开赛时的候选模型一致的回执，避免配置变更后仍显示旧分支身份。
  if (input.expectedModel && result.metrics.model !== input.expectedModel) throw new GenerationError('model_configuration_changed');
  return result;
}

export async function checkArtifact(
  artifact: Artifact, data: DataValue, options: { signal?: AbortSignal; update?: (stage: Stage) => void; replay?: boolean } = {},
) {
  const { signal, update, replay } = options;
  signal?.throwIfAborted();
  update?.(Stage.Validate);
  try { await validateHtml(artifact.html, !replay); } catch (error) {
    const category = error instanceof PreviewValidationError && error.stage === PreviewStage.Script
      ? RepairDiagnostic.Script
      : RepairDiagnostic.Html;
    throw new GenerationError('invalid_output', error instanceof Error ? error.message : String(error), 0, category);
  }
  signal?.throwIfAborted();
  update?.(Stage.Boot);
  try { await checkBoot(artifact.html, data, signal, !replay); } catch (error) {
    signal?.throwIfAborted();
    // 运行时异常可能包含应用中的本地记录。原文仅供浏览器展示，修复请求使用固定分类。
    throw new GenerationError('invalid_output', error instanceof Error ? error.message : String(error), 2, RepairDiagnostic.Startup);
  }
}

export async function generateCandidate(
  input: RunInput,
  data: DataValue,
  signal: AbortSignal,
  onStage: Activity,
  claimRepair: () => boolean,
): Promise<Candidate> {
  const started = performance.now();
  let attempts = 0;
  let totalUsage: Result['metrics']['usage'];
  let repairDiagnostic: RepairDiagnostic | undefined;
  let repairHtml = input.previous;
  while (true) {
    attempts++;
    let result: Result | undefined;
    try {
      onStage(repairDiagnostic ? Stage.Repair : Stage.Request, input.direction);
      result = await callModel({ ...input, previous: repairHtml }, signal, repairDiagnostic);
      const usage = result.metrics.usage;
      if (usage) totalUsage = { input: (totalUsage?.input ?? 0) + usage.input, output: (totalUsage?.output ?? 0) + usage.output };
      await checkArtifact(result.artifact, data, { signal, update: (stage) => onStage(stage, input.direction) });
      return {
        direction: input.direction,
        model: result.metrics.model,
        result: {
          artifact: result.artifact,
          metrics: { ...result.metrics, usage: totalUsage, checks: 3, elapsedMs: Math.round(performance.now() - started), repaired: attempts > 1 },
        },
      };
    } catch (error) {
      signal.throwIfAborted();
      const failure = error instanceof GenerationError ? error : new GenerationError('upstream_unavailable');
      if (failure.code === 'invalid_output' && failure.repairDiagnostic && attempts === 1 && claimRepair()) {
        repairDiagnostic = failure.repairDiagnostic;
        // 修复收到而尚未发布的候选，避免将有问题的候选误当成已通过版本。
        repairHtml = result?.artifact.html ?? input.previous;
        continue;
      }
      return {
        direction: input.direction,
        model: input.expectedModel,
        error: failure.code,
        diagnostic: failure.diagnostic?.slice(0, 300),
        elapsedMs: Math.round(performance.now() - started),
        checks: failure.checks,
      };
    }
  }
}
