import { generate } from './ark';
import { ErrorCode, GenerationError, readGenerationRequest } from './protocol';

interface Env {
  GENERATION_ENABLED?: string;
  GENERATION_MODEL_ROLE?: string;
  COMPARISON_SEQUENTIAL?: string;
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
  LLM_BACKUP_MODEL?: string;
  GENERATION_RATE_LIMIT?: { limit(input: { key: string }): Promise<{ success: boolean }> };
}

enum ModelRole {
  Primary = 'primary',
  Backup = 'backup',
}

const DEFAULT_PRIMARY_MODEL = 'doubao-seed-2-1-lite-260915';
const DEFAULT_BACKUP_MODEL = 'deepseek-v4-1-flash-economy-261017';
const JSON_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function configuredModel(env: Env): string | undefined {
  // 每次请求只选部署指定的模型。请求失败仍使用原有错误与回放路径。
  switch (env.GENERATION_MODEL_ROLE ?? ModelRole.Primary) {
    case ModelRole.Primary: return env.LLM_MODEL || DEFAULT_PRIMARY_MODEL;
    case ModelRole.Backup: return env.LLM_BACKUP_MODEL || DEFAULT_BACKUP_MODEL;
  }
}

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
    const model = configuredModel(env);
    const generationEnabled = env.GENERATION_ENABLED === 'true' && Boolean(model && key && env.GENERATION_RATE_LIMIT);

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
    if (!model || !key || !env.GENERATION_RATE_LIMIT) return jsonError(new GenerationError(ErrorCode.ServiceUnavailable, 503));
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
