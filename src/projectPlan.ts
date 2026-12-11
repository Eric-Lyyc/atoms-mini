import {
  PlanAction, type PlanAnswer, type PlanProposal, type PlanQuestion, type PlanRequest, type PlanResult,
  PLAN_OPTION_DESCRIPTIONS_HEADER, PLAN_OPTION_DESCRIPTIONS_VALUE,
  PLAN_A2UI_HEADER, PLAN_A2UI_VERSION, PLAN_REQUEST_LEASE_GRACE_MS, PLAN_REQUEST_MAX_BYTES, PLAN_REQUEST_TIMEOUT_MS,
  readPlanResponse,
} from './planProtocol';

export enum PlanPhase {
  Request = 'request',
  Questions = 'questions',
  Review = 'review',
  Failed = 'failed',
  Building = 'building',
  Built = 'built',
}

export type PlanAnswersRevision = string | number;

export interface PlanDraft {
  id: string;
  prompt: string;
  base: string | null;
  existingSummary?: string;
  phase: PlanPhase;
  questions: PlanQuestion[];
  answers: PlanAnswer[];
  questionIndex: number;
  answersRevision?: PlanAnswersRevision;
  proposal?: PlanProposal;
  token?: string;
  request?: { id: string; action: PlanAction; feedback?: string; expiresAt?: number };
  error?: string;
  runId?: string;
}

export function planRequest(draft: PlanDraft): PlanRequest {
  const request = draft.request;
  if (!request) throw new Error('plan_stale');
  const base = { requestId: request.id, action: request.action, prompt: draft.prompt, existingSummary: draft.existingSummary };
  if (request.action === PlanAction.Discover) return base;
  if (request.action === PlanAction.Clarify) return { ...base, previousPlan: draft.proposal };
  return {
    ...base,
    questions: draft.questions.length ? draft.questions : undefined,
    answers: draft.questions.length ? draft.answers : undefined,
    previousPlan: draft.proposal,
    feedback: request.feedback,
  };
}

export async function fetchPlan(draft: PlanDraft, signal: AbortSignal): Promise<PlanResult> {
  const input = planRequest(draft);
  const body = JSON.stringify(input);
  if (new TextEncoder().encode(body).byteLength > PLAN_REQUEST_MAX_BYTES) throw new Error('plan_too_large');
  const now = Date.now();
  const expiresAt = draft.request?.expiresAt;
  // 总截止覆盖连接、上传和读取。租约余量留给中断传播与本地状态更新。
  const deadline = expiresAt === undefined ? now + PLAN_REQUEST_TIMEOUT_MS
    : Math.min(now + PLAN_REQUEST_TIMEOUT_MS, expiresAt - PLAN_REQUEST_LEASE_GRACE_MS);
  signal.throwIfAborted();
  if (deadline <= now) throw new Error('generation_timeout');
  const timeout = AbortSignal.timeout(deadline - now);
  const transport = AbortSignal.any([signal, timeout]);
  function checkDeadline() {
    signal.throwIfAborted();
    if (timeout.aborted || Date.now() >= deadline) throw new Error('generation_timeout');
  }
  const response = await fetch('/api/plan', {
    method: 'POST', headers: {
      'Content-Type': 'application/json',
      [PLAN_OPTION_DESCRIPTIONS_HEADER]: PLAN_OPTION_DESCRIPTIONS_VALUE,
      [PLAN_A2UI_HEADER]: PLAN_A2UI_VERSION,
    }, body, signal: transport,
  }).catch(() => {
    checkDeadline();
    throw new Error('stream_interrupted');
  });
  const output: unknown = await response.json().catch(() => null);
  checkDeadline();
  if (!response.ok) {
    const code = (output as { code?: unknown } | null)?.code;
    throw new Error(typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : 'service_unavailable');
  }
  const result = readPlanResponse(output, input.action);
  if (!result) throw new Error('invalid_output');
  return result;
}

export function planBrief(draft: PlanDraft): string {
  const answers = draft.questions.map((question) => {
    const answer = draft.answers.find((entry) => entry.questionId === question.id);
    return {
      question: question.prompt,
      // 旧草稿继续使用选项名，新选项一起传递用户确认过的交付边界。
      selected: question.options.filter((option) => answer?.optionIds.includes(option.id)).map(({ label, description }) =>
        description ? { label, description } : label),
      other: answer?.other,
      skipped: answer?.skipped,
    };
  });
  return JSON.stringify({ proposal: draft.proposal, answers, feedback: draft.request?.feedback });
}
