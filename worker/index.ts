import { generate } from './ark';
import { ErrorCode, GenerationError, readGenerationRequest } from './protocol';

interface Env {
  GENERATION_ENABLED?: string;
  COMPARISON_SEQUENTIAL?: string;
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
  GENERATION_RATE_LIMIT?: { limit(input: { key: string }): Promise<{ success: boolean }> };
}

const DEFAULT_MODEL = 'doubao-seed-2-0-mini-260428';
const JSON_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function jsonError(error: GenerationError, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  for (const [name, value] of Object.entries(JSON_HEADERS)) headers.set(name, value);
  if (error.code === ErrorCode.RateLimited) headers.set('Retry-After', '60');
  return Response.json({ code: error.code, requestId: error.requestId }, { status: error.status, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const key = env.LLM_API_KEY?.trim();
    const model = env.LLM_MODEL || DEFAULT_MODEL;
    const generationEnabled = env.GENERATION_ENABLED === 'true' && Boolean(key && env.GENERATION_RATE_LIMIT);

    if (url.pathname === '/api/health') {
      if (request.method !== 'GET') {
        return jsonError(new GenerationError(ErrorCode.MethodNotAllowed, 405), { Allow: 'GET' });
      }
      return Response.json({
        ok: true,
        generationEnabled,
        model,
        comparisonSequential: env.COMPARISON_SEQUENTIAL === 'true',
      }, { headers: JSON_HEADERS });
    }
    if (url.pathname !== '/api/generate') return jsonError(new GenerationError(ErrorCode.NotFound, 404));
    if (request.method !== 'POST') {
      return jsonError(new GenerationError(ErrorCode.MethodNotAllowed, 405), { Allow: 'POST' });
    }
    if (env.GENERATION_ENABLED !== 'true') return jsonError(new GenerationError(ErrorCode.GenerationDisabled, 503));
    if (!key || !env.GENERATION_RATE_LIMIT) return jsonError(new GenerationError(ErrorCode.ServiceUnavailable, 503));
    if (request.headers.get('origin') !== url.origin) return jsonError(new GenerationError(ErrorCode.InvalidOrigin, 403));

    let requestId: string | undefined;
    try {
      const input = await readGenerationRequest(request);
      requestId = input.requestId;
      // 仅使用 Cloudflare 提供的连接 IP。额度耗尽时在付费调用前返回。
      const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
      if (!(await env.GENERATION_RATE_LIMIT.limit({ key: ip })).success) {
        throw new GenerationError(ErrorCode.RateLimited, 429, requestId);
      }
      return await generate(request, input, model, key);
    } catch (error) {
      return jsonError(error instanceof GenerationError ? error : new GenerationError(ErrorCode.ServiceUnavailable, 503, requestId));
    }
  },
};
