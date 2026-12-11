import { cloudRequest, type CloudEnv } from './cloud';
export { PublishedWork, WorkspaceStore } from './cloud';

import { generate } from './ark';
import { generatePlan, readPlanRequest } from './plan';
import { PLAN_A2UI_HEADER, PLAN_A2UI_VERSION, planSurfaceMessages } from '../src/planProtocol';
import { Direction, ErrorCode, GenerationError, jsonError, JSON_HEADERS, readGenerationRequest } from './protocol';

interface Env extends CloudEnv {
  GENERATION_ENABLED?: string;
  GENERATION_MODEL_ROLE?: string;
  COMPARISON_SEQUENTIAL?: string;
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
  LLM_BACKUP_MODEL?: string;
  GENERATION_RATE_LIMIT?: RateLimiter;
  PLAN_RATE_LIMIT?: RateLimiter;
}

interface RateLimiter {
  limit(input: { key: string }): Promise<{ success: boolean }>;
}

enum ModelRole {
  Primary = 'primary',
  Backup = 'backup',
}

const DEFAULT_PRIMARY_MODEL = 'doubao-seed-2-1-lite-260915';
const DEFAULT_BACKUP_MODEL = 'deepseek-v4-1-flash-economy-261017';

function configuredModel(env: Env): string | undefined {
  // 每次请求只选部署指定的模型。请求失败仍使用原有错误与回放路径。
  switch (env.GENERATION_MODEL_ROLE ?? ModelRole.Primary) {
    case ModelRole.Primary: return env.LLM_MODEL?.trim() || DEFAULT_PRIMARY_MODEL;
    case ModelRole.Backup: return env.LLM_BACKUP_MODEL?.trim() || DEFAULT_BACKUP_MODEL;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cloud = cloudRequest(request, url, env);
    if (cloud) return cloud;

    const key = env.LLM_API_KEY?.trim();
    const model = configuredModel(env);
    const configured = env.GENERATION_ENABLED === 'true' && Boolean(model && key);
    const generationEnabled = configured && Boolean(env.GENERATION_RATE_LIMIT);
    const planningEnabled = configured && Boolean(env.PLAN_RATE_LIMIT);
    const comparisonSequential = env.COMPARISON_SEQUENTIAL === 'true';
    const primary = env.LLM_MODEL?.trim();
    const backup = env.LLM_BACKUP_MODEL?.trim();
    const raceModels = generationEnabled && !comparisonSequential && primary && backup && primary !== backup
      ? { a: primary, b: backup } : null;

    if (url.pathname === '/api/health') {
      if (request.method !== 'GET') {
        return jsonError(new GenerationError(ErrorCode.MethodNotAllowed, 405), { Allow: 'GET' });
      }
      return Response.json({
        ok: true,
        generationEnabled,
        model,
        comparisonSequential,
        planningEnabled,
        raceModels,
      }, { headers: JSON_HEADERS });
    }
    const planning = url.pathname === '/api/plan';
    if (!planning && url.pathname !== '/api/generate') return jsonError(new GenerationError(ErrorCode.NotFound, 404));
    if (request.method !== 'POST') {
      return jsonError(new GenerationError(ErrorCode.MethodNotAllowed, 405), { Allow: 'POST' });
    }
    if (env.GENERATION_ENABLED !== 'true') return jsonError(new GenerationError(ErrorCode.GenerationDisabled, 503));
    const limiter = planning ? env.PLAN_RATE_LIMIT : env.GENERATION_RATE_LIMIT;
    if (!model || !key || !limiter) return jsonError(new GenerationError(ErrorCode.ServiceUnavailable, 503));
    if (request.headers.get('origin') !== url.origin) return jsonError(new GenerationError(ErrorCode.InvalidOrigin, 403));

    let requestId: string | undefined;
    try {
      // 仅使用 Cloudflare 提供的连接 IP。校验输入和模型设定后才计入对应限流。
      const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
      if (planning) {
        const input = await readPlanRequest(request);
        requestId = input.requestId;
        if (!(await limiter.limit({ key: ip })).success) throw new GenerationError(ErrorCode.RateLimited, 429, requestId);
        const result = await generatePlan(request, input, model, key);
        const body = request.headers.get(PLAN_A2UI_HEADER) === PLAN_A2UI_VERSION ? planSurfaceMessages(result) : result;
        return Response.json(body, { headers: JSON_HEADERS });
      }
      const input = await readGenerationRequest(request);
      requestId = input.requestId;
      let selected = model;
      if (input.direction !== Direction.Single) {
        if (!raceModels) throw new GenerationError(ErrorCode.RaceUnavailable, 503, requestId);
        selected = raceModels[input.direction];
        // 期望模型只核验配置是否变化，从始至终由 Worker 选择实际模型。
        if (input.expectedModel !== undefined && input.expectedModel !== selected) {
          throw new GenerationError(ErrorCode.ModelConfigurationChanged, 409, requestId);
        }
      }
      if (!(await limiter.limit({ key: ip })).success) throw new GenerationError(ErrorCode.RateLimited, 429, requestId);
      return await generate(request, input, selected, key);
    } catch (error) {
      return jsonError(error instanceof GenerationError ? error : new GenerationError(ErrorCode.ServiceUnavailable, 503, requestId));
    }
  },
};
