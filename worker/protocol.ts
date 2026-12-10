import { MAX_GENERATION_REQUEST_BYTES, PLAN_BRIEF_MAX_LENGTH, PLAN_MAX_PROMPT_LENGTH } from '../src/planProtocol';

export enum GenerationAction {
  Create = 'create',
  Iterate = 'iterate',
  Repair = 'repair',
}

export enum Direction {
  Single = 'single',
  A = 'a',
  B = 'b',
}

export enum RepairDiagnostic {
  ResponseFormat = 'artifact_format_invalid',
  Html = 'html_validation_failed',
  Script = 'script_validation_failed',
  Startup = 'app_startup_failed',
}

export enum ErrorCode {
  GenerationDisabled = 'generation_disabled',
  RaceUnavailable = 'race_unavailable',
  ModelConfigurationChanged = 'model_configuration_changed',
  InvalidOrigin = 'invalid_origin',
  InvalidContentType = 'invalid_content_type',
  PayloadTooLarge = 'payload_too_large',
  InvalidRequest = 'invalid_request',
  RateLimited = 'rate_limited',
  ServiceUnavailable = 'service_unavailable',
  UpstreamAuth = 'upstream_auth',
  UpstreamBilling = 'upstream_billing',
  UpstreamRateLimited = 'upstream_rate_limited',
  UpstreamUnavailable = 'upstream_unavailable',
  UpstreamRejected = 'upstream_rejected',
  GenerationTimeout = 'generation_timeout',
  StreamInterrupted = 'stream_interrupted',
  OutputTruncated = 'output_truncated',
  OutputBlocked = 'output_blocked',
  InvalidOutput = 'invalid_output',
  OutputTooLarge = 'output_too_large',
  RequestAborted = 'request_aborted',
  NotFound = 'not_found',
  MethodNotAllowed = 'method_not_allowed',
  InvalidWorkspaceCredential = 'invalid_workspace_credential',
  WorkspaceRevisionConflict = 'workspace_revision_conflict',
  WorkspaceProjectDeleted = 'workspace_project_deleted',
  PublishIdempotencyConflict = 'publish_idempotency_conflict',
  WritesDisabled = 'writes_disabled',
}

export class GenerationError extends Error {
  constructor(readonly code: ErrorCode, readonly status: number, readonly requestId?: string) {
    super(code);
  }
}

export interface GenerationRequest {
  requestId: string;
  action: GenerationAction;
  direction: Direction;
  prompt: string;
  html?: string;
  diagnostic?: RepairDiagnostic;
  planBrief?: string;
  expectedModel?: string;
}

const MAX_SOURCE_BYTES = 96 * 1024;
const REQUEST_FIELDS = new Set(['requestId', 'action', 'direction', 'prompt', 'html', 'diagnostic', 'planBrief', 'expectedModel']);
const REPAIR_DIAGNOSTICS = new Set<unknown>(Object.values(RepairDiagnostic));
const encoder = new TextEncoder();

function isRepairDiagnostic(value: unknown): value is RepairDiagnostic {
  return REPAIR_DIAGNOSTICS.has(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function mediaType(headers: Headers): string | undefined {
  return headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
}

export async function readRequestJson(
  request: Request | Response, maxBytes = MAX_GENERATION_REQUEST_BYTES, signal?: AbortSignal,
): Promise<unknown> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) throw new GenerationError(ErrorCode.InvalidRequest, 400);
    if (Number(contentLength) > maxBytes) {
      throw new GenerationError(ErrorCode.PayloadTooLarge, 413);
    }
  }
  if (!request.body) throw new GenerationError(ErrorCode.InvalidRequest, 400);
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let byteCount = 0;
  let body = '';
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    // Content-Length 只用于提前拒绝，实际读取仍逐块计算原始字节数。
    for (;;) {
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      byteCount += chunk.value.byteLength;
      if (byteCount > maxBytes) throw new GenerationError(ErrorCode.PayloadTooLarge, 413);
      body += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch (error) {
    void reader.cancel().catch(() => {});
    if (error instanceof GenerationError) throw error;
    throw new GenerationError(ErrorCode.InvalidRequest, 400);
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export async function readGenerationRequest(request: Request): Promise<GenerationRequest> {
  if (mediaType(request.headers) !== 'application/json') {
    throw new GenerationError(ErrorCode.InvalidContentType, 415);
  }
  const body = await readRequestJson(request);
  if (!isRecord(body) || typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(body.requestId)) {
    throw new GenerationError(ErrorCode.InvalidRequest, 400);
  }
  const { action, direction, prompt, html, diagnostic, requestId, planBrief, expectedModel } = body;
  // 修复请求只带失败类别，避免把运行时异常内容转发给模型。
  if (
    Object.keys(body).some((key) => !REQUEST_FIELDS.has(key)) ||
    (action !== GenerationAction.Create && action !== GenerationAction.Iterate && action !== GenerationAction.Repair) ||
    (direction !== Direction.Single && direction !== Direction.A && direction !== Direction.B) ||
    typeof prompt !== 'string' || !prompt.trim() || prompt.length > PLAN_MAX_PROMPT_LENGTH ||
    (planBrief !== undefined && (typeof planBrief !== 'string' || !planBrief.trim() || planBrief.length > PLAN_BRIEF_MAX_LENGTH)) ||
    (expectedModel !== undefined && (direction === Direction.Single || typeof expectedModel !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$/.test(expectedModel))) ||
    (html !== undefined && typeof html !== 'string') ||
    (diagnostic !== undefined && !isRepairDiagnostic(diagnostic)) ||
    (action === GenerationAction.Iterate && !html?.trim()) ||
    (action === GenerationAction.Repair && diagnostic === undefined) ||
    (action !== GenerationAction.Repair && diagnostic !== undefined) ||
    (action === GenerationAction.Create && html !== undefined)
  ) {
    throw new GenerationError(ErrorCode.InvalidRequest, 400, requestId);
  }
  if (html !== undefined && encoder.encode(html).byteLength > MAX_SOURCE_BYTES) {
    throw new GenerationError(ErrorCode.PayloadTooLarge, 413, requestId);
  }
  return { requestId, action, direction, prompt: prompt.trim(), html, diagnostic, planBrief, expectedModel };
}

export const JSON_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export function jsonError(error: GenerationError, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  for (const [name, value] of Object.entries(JSON_HEADERS)) headers.set(name, value);
  if (error.code === ErrorCode.RateLimited) headers.set('Retry-After', '60');
  return Response.json({ code: error.code, requestId: error.requestId }, { status: error.status, headers });
}
