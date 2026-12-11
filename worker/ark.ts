import { arkPayload } from './prompt';
import { ErrorCode, GenerationError, type GenerationRequest, isRecord, mediaType } from './protocol';

const ARK_URL = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
const ARK_TIMEOUT_MS = 120_000;
const MAX_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_EVENT_LENGTH = 160 * 1024;
const MAX_OUTPUT_BYTES = 120 * 1024;
const encoder = new TextEncoder();
const ACCOUNT_OVERDUE = 'AccountOverdueError';

const enum FinishReason {
  Stop = 'stop',
  Length = 'length',
  ContentFilter = 'content_filter',
}

const enum StreamEvent {
  Delta = 'delta',
  Done = 'done',
  Error = 'error',
}

interface Usage {
  input: number;
  output: number;
}

interface ArkEvent {
  type: string;
  data: string;
}

class SseParser {
  private buffer = '';
  private data: string[] = [];
  private type = '';
  private eventLength = 0;
  private readonly lineEnd = /\r\n|[\r\n]/g;

  *write(text: string, eof = false): Generator<ArkEvent> {
    this.buffer += text;
    this.lineEnd.lastIndex = 0;
    let start = 0;
    for (let end = this.lineEnd.exec(this.buffer); end; end = this.lineEnd.exec(this.buffer)) {
      // 保留块尾的 CR，避免下一块的 LF 被误读为第二个换行。
      if (!eof && end[0] === '\r' && this.lineEnd.lastIndex === this.buffer.length) break;
      const line = this.buffer.slice(start, end.index);
      start = this.lineEnd.lastIndex;
      if (!line) {
        if (this.data.length || this.type === StreamEvent.Error) {
          yield { type: this.type, data: this.data.join('\n') };
        }
        this.data = [];
        this.type = '';
        this.eventLength = 0;
        continue;
      }
      this.checkLength(line.length + 1);
      this.eventLength += line.length + 1;
      if (line.startsWith('data:')) this.data.push(line.slice(5).replace(/^ /, ''));
      if (line.startsWith('event:')) this.type = line.slice(6).replace(/^ /, '');
    }
    this.buffer = this.buffer.slice(start);
    this.checkLength(this.buffer.length);
  }

  private checkLength(length: number): void {
    if (this.eventLength + length > MAX_EVENT_LENGTH) {
      throw new GenerationError(ErrorCode.OutputTooLarge, 502);
    }
  }
}

function frame(event: StreamEvent, data: object): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function safeUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return;
  const { prompt_tokens: input, completion_tokens: output } = value;
  if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 &&
      typeof output === 'number' && Number.isSafeInteger(output) && output >= 0) {
    return { input, output };
  }
}

function arkError(status: number): GenerationError {
  if (status === 401 || status === 403) return new GenerationError(ErrorCode.UpstreamAuth, 502);
  if (status === 429) return new GenerationError(ErrorCode.UpstreamRateLimited, 429);
  if (status >= 500) return new GenerationError(ErrorCode.UpstreamUnavailable, 502);
  return new GenerationError(ErrorCode.UpstreamRejected, 502);
}

async function isBillingError(upstream: Response): Promise<boolean> {
  if (upstream.status !== 403 || !upstream.body || mediaType(upstream.headers) !== 'application/json') return false;

  // 只识别方舟账务状态的固定错误码。限制读取长度，正文与详细信息不离开 Worker。
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 8192) return false;
      text += decoder.decode(chunk.value, { stream: true });
    }
    const result: unknown = JSON.parse(text + decoder.decode());
    return isRecord(result) && isRecord(result.error) && result.error.code === ACCOUNT_OVERDUE;
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function asGenerationError(error: unknown, fallback: ErrorCode): GenerationError {
  return error instanceof GenerationError ? error : new GenerationError(fallback, 502);
}

function connectLifetime(requestSignal: AbortSignal, timeoutMs: number) {
  const controller = new AbortController();
  const abortClient = () => controller.abort(new GenerationError(ErrorCode.RequestAborted, 408));
  if (requestSignal.aborted) abortClient();
  requestSignal.addEventListener('abort', abortClient, { once: true });
  // 上游等待、生成和流结束都共用这段预算。
  const timer = setTimeout(() => {
    controller.abort(new GenerationError(ErrorCode.GenerationTimeout, 504));
  }, timeoutMs);
  return {
    signal: controller.signal,
    abortClient,
    release() {
      clearTimeout(timer);
      requestSignal.removeEventListener('abort', abortClient);
    },
  };
}

function streamArk(
  body: ReadableStream<Uint8Array>,
  input: GenerationRequest,
  model: string,
  startedAt: number,
  lifetime: ReturnType<typeof connectLifetime>,
): Response {
  const reader = body.getReader();
  const parser = new SseParser();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const { signal } = lifetime;
  let receivedBytes = 0;
  let outputBytes = 0;
  let finishReason: FinishReason | undefined;
  let usage: Usage | undefined;
  let finished = false;

  const cancelArk = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancelArk, { once: true });
  function finish(status: ErrorCode | 'ok') {
    if (finished) return;
    finished = true;
    lifetime.release();
    signal.removeEventListener('abort', cancelArk);
    cancelArk();
    console.info('generation', { status, elapsedMs: Date.now() - startedAt, finishReason, usage });
  }

  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        signal.throwIfAborted();
        for (;;) {
          const { value, done } = await reader.read();
          signal.throwIfAborted();
          receivedBytes += value?.byteLength ?? 0;
          if (receivedBytes > MAX_STREAM_BYTES) throw new GenerationError(ErrorCode.OutputTooLarge, 502);
          let frames = '';
          for (const event of parser.write(decoder.decode(value, { stream: !done }), done)) {
            if (event.type === StreamEvent.Error) throw new GenerationError(ErrorCode.UpstreamRejected, 502);
            if (event.data === '[DONE]') {
              // 结束标记、正常停止原因和非空内容必须同时存在。用量尾帧可选。
              if (finishReason !== FinishReason.Stop) throw new GenerationError(ErrorCode.StreamInterrupted, 502);
              if (!outputBytes) throw new GenerationError(ErrorCode.InvalidOutput, 502);
              frames += frame(StreamEvent.Done, { model, elapsedMs: Date.now() - startedAt, usage, finishReason });
              controller.enqueue(encoder.encode(frames));
              controller.close();
              finish('ok');
              return;
            }
            const chunk: unknown = JSON.parse(event.data);
            if (!isRecord(chunk) || chunk.error) throw new GenerationError(ErrorCode.UpstreamRejected, 502);
            usage = safeUsage(chunk.usage) ?? usage;
            const choice: unknown = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
            if (!isRecord(choice)) continue;
            const text = isRecord(choice.delta) ? choice.delta.content : undefined;
            if (typeof text === 'string' && text) {
              if (finishReason) throw new GenerationError(ErrorCode.StreamInterrupted, 502);
              outputBytes += encoder.encode(text).byteLength;
              if (outputBytes > MAX_OUTPUT_BYTES) throw new GenerationError(ErrorCode.OutputTooLarge, 502);
              frames += frame(StreamEvent.Delta, { text });
            }
            if (choice.finish_reason === FinishReason.Length) {
              finishReason = FinishReason.Length;
              throw new GenerationError(ErrorCode.OutputTruncated, 502);
            }
            if (choice.finish_reason === FinishReason.ContentFilter) {
              finishReason = FinishReason.ContentFilter;
              throw new GenerationError(ErrorCode.OutputBlocked, 502);
            }
            if (choice.finish_reason === FinishReason.Stop && !finishReason) finishReason = FinishReason.Stop;
            else if (choice.finish_reason != null && choice.finish_reason !== '') {
              throw new GenerationError(ErrorCode.InvalidOutput, 502);
            }
          }
          if (done) throw new GenerationError(ErrorCode.StreamInterrupted, 502);
          if (frames) {
            // 每次读取批量写出完整下游帧，同时让响应流的背压控制上游读取。
            controller.enqueue(encoder.encode(frames));
            return;
          }
        }
      } catch (error) {
        if (finished) return;
        const { code } = asGenerationError(signal.aborted ? signal.reason : error, ErrorCode.StreamInterrupted);
        controller.enqueue(encoder.encode(frame(StreamEvent.Error, { code, requestId: input.requestId })));
        controller.close();
        finish(code);
      }
    },
    cancel() {
      lifetime.abortClient();
      finish(ErrorCode.RequestAborted);
    },
  }), {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

type ArkRequest<T> = {
  payload: object;
  accepts: 'application/json' | 'text/event-stream';
  operation: 'planning' | 'generation';
  deadline?: number;
  consume: (response: Response, lifetime: ReturnType<typeof connectLifetime>, startedAt: number) => T | Promise<T>;
};

// 规划和构建沿用同一方舟连接与脱敏状态映射，各自校验响应结构。
export async function requestArk<T>(
  request: Request, requestId: string, key: string, options: ArkRequest<T>,
): Promise<T> {
  const startedAt = Date.now();
  // 计划重试沿用原请求的截止时间，等待和读响应都计入同一预算。
  const timeoutMs = options.deadline === undefined ? ARK_TIMEOUT_MS : options.deadline - startedAt;
  if (request.signal.aborted) throw new GenerationError(ErrorCode.RequestAborted, 408, requestId);
  if (timeoutMs <= 0) throw new GenerationError(ErrorCode.GenerationTimeout, 504, requestId);
  const lifetime = connectLifetime(request.signal, timeoutMs);
  let upstreamStatus: number | undefined;
  let upstreamErrorCode: typeof ACCOUNT_OVERDUE | undefined;
  try {
    lifetime.signal.throwIfAborted();
    const upstream = await fetch(ARK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': options.accepts,
        'Authorization': `Bearer ${key}`,
      },
      body: JSON.stringify(options.payload),
      signal: lifetime.signal,
      // Workers 支持 manual。收到重定向状态时拒绝处理，不把方舟密钥发给新地址。
      redirect: 'manual',
    });
    upstreamStatus = upstream.status;
    if (!upstream.ok || !upstream.body || mediaType(upstream.headers) !== options.accepts) {
      if (await isBillingError(upstream)) {
        upstreamErrorCode = ACCOUNT_OVERDUE;
        throw new GenerationError(ErrorCode.UpstreamBilling, 503);
      }
      // 其余错误正文可能含供应商返回的敏感信息，直接丢弃。
      void upstream.body?.cancel().catch(() => {});
      if (!upstream.ok) throw arkError(upstream.status);
      throw new GenerationError(options.operation === 'planning' ? ErrorCode.InvalidOutput : ErrorCode.StreamInterrupted, 502);
    }
    return await options.consume(upstream, lifetime, startedAt);
  } catch (error) {
    lifetime.release();
    const failure = asGenerationError(lifetime.signal.aborted ? lifetime.signal.reason : error, ErrorCode.UpstreamUnavailable);
    // 区分有上游 HTTP 响应和请求未连通。只记录固定分类，不保存错误原文。
    let exception: 'TypeError' | 'Error' | undefined;
    if (upstreamStatus === undefined && !lifetime.signal.aborted && error instanceof Error) {
      exception = error instanceof TypeError ? 'TypeError' : 'Error';
    }
    console.info(options.operation, { status: failure.code, elapsedMs: Date.now() - startedAt, upstreamStatus, upstreamErrorCode, exception });
    throw new GenerationError(failure.code, failure.status, requestId);
  }
}

export function generate(request: Request, input: GenerationRequest, model: string, key: string): Promise<Response> {
  return requestArk(request, input.requestId, key, {
    payload: arkPayload(input, model),
    accepts: 'text/event-stream',
    operation: 'generation',
    consume: (upstream, lifetime, startedAt) => streamArk(upstream.body!, input, model, startedAt, lifetime),
  });
}
