import type { AgentToRendererMessage } from '@a2ui/web_core/v1_0';

export enum PlanAction {
  Discover = 'discover',
  Clarify = 'clarify',
  Propose = 'propose',
}

export enum PlanQuestionKind {
  Single = 'single',
  Multiple = 'multiple',
}

export enum PlanResultKind {
  Questions = 'questions',
  Plan = 'plan',
}

export const MAX_GENERATION_REQUEST_BYTES = 192 * 1024;
export const MAX_GENERATION_SOURCE_BYTES = 96 * 1024;
// 上限覆盖所有合法字段的 JSON 转义，并为构建时再次转义方案与已有 HTML 留出预算。
export const MAX_PLAN_GENERATION_REQUEST_BYTES = 1024 * 1024;
export const PLAN_REQUEST_MAX_BYTES = 112 * 1024;
export const PLAN_OUTPUT_MAX_BYTES = 32 * 1024;
export const PLAN_REQUEST_TIMEOUT_MS = 120_000;
export const PLAN_REQUEST_LEASE_GRACE_MS = 5_000;
export const PLAN_MAX_PROMPT_LENGTH = 4_000;
export const PLAN_BRIEF_MAX_LENGTH = 68 * 1024;
export const PLAN_MAX_FEEDBACK_LENGTH = 1_000;
export const PLAN_MAX_OTHER_LENGTH = 300;
export const PLAN_MAX_SUMMARY_LENGTH = 1_500;
export const PLAN_MAX_OPTION_DESCRIPTION_LENGTH = 100;
export const PLAN_OPTION_DESCRIPTIONS_HEADER = 'X-Atoms-Plan-Options';
export const PLAN_OPTION_DESCRIPTIONS_VALUE = 'descriptions';
export const PLAN_A2UI_HEADER = 'X-Atoms-Plan-A2UI';
export const PLAN_A2UI_VERSION = '1.0';
export const PLAN_A2UI_CATALOG = 'https://atoms-mini.ljx94nb.workers.dev/a2ui/catalogs/plan-v1';
export const PLAN_A2UI_SURFACE = 'plan';
export const PLAN_A2UI_ROOT = 'root';
const PLAN_A2UI_CONTENT = '/content';

export enum PlanComponent {
  Clarification = 'PlanClarification',
  Proposal = 'PlanProposal',
}

const MAX_QUESTIONS = 3;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;
const MAX_QUESTION_LENGTH = 180;
const MAX_OPTION_LENGTH = 120;
const MAX_PLAN_TITLE_LENGTH = 100;
const MAX_PLAN_OVERVIEW_LENGTH = 480;
const MAX_PLAN_LIST_LENGTH = 6;
const MAX_PLAN_ITEM_LENGTH = 200;
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/;

export interface PlanQuestion {
  id: string;
  prompt: string;
  kind: PlanQuestionKind;
  options: { id: string; label: string; description?: string }[];
}

export interface PlanAnswer {
  questionId: string;
  optionIds: string[];
  other?: string;
  skipped?: boolean;
}

export interface PlanProposal {
  title: string;
  overview: string;
  decisions: string[];
  steps: string[];
  acceptance: string[];
}

export interface PlanRequest {
  requestId: string;
  action: PlanAction;
  prompt: string;
  existingSummary?: string;
  questions?: PlanQuestion[];
  answers?: PlanAnswer[];
  previousPlan?: PlanProposal;
  feedback?: string;
}

export type PlanResult = { type: PlanResultKind.Questions; questions: PlanQuestion[] } |
  { type: PlanResultKind.Plan; plan: PlanProposal };

export function planSurfaceMessages(result: PlanResult): AgentToRendererMessage[] {
  const surfaceId = PLAN_A2UI_SURFACE;
  // 组件和绑定路径由应用决定，模型只提供已经校验的业务内容。
  return [
    { version: PLAN_A2UI_VERSION, createSurface: { surfaceId, catalogId: PLAN_A2UI_CATALOG } },
    { version: PLAN_A2UI_VERSION, updateComponents: { surfaceId, components: [{
      id: PLAN_A2UI_ROOT, component: result.type === PlanResultKind.Questions ? PlanComponent.Clarification : PlanComponent.Proposal,
      content: { '@path': PLAN_A2UI_CONTENT },
    }] } },
    { version: PLAN_A2UI_VERSION, updateDataModel: { surfaceId, path: PLAN_A2UI_CONTENT, value: result } },
  ];
}

function recordWithKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key));
}

function text(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length <= maximum && value.trim().length > 0;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function validOption(value: unknown): value is PlanQuestion['options'][number] {
  return recordWithKeys(value, ['id', 'label', 'description']) && validId(value.id) && text(value.label, MAX_OPTION_LENGTH) &&
    (value.description === undefined || text(value.description, PLAN_MAX_OPTION_DESCRIPTION_LENGTH));
}

function distinct<T>(items: T[]): boolean {
  return new Set(items).size === items.length;
}

function validQuestion(value: unknown): value is PlanQuestion {
  return recordWithKeys(value, ['id', 'prompt', 'kind', 'options']) && validId(value.id) &&
    text(value.prompt, MAX_QUESTION_LENGTH) && (value.kind === PlanQuestionKind.Single || value.kind === PlanQuestionKind.Multiple) &&
    Array.isArray(value.options) && value.options.length >= MIN_OPTIONS && value.options.length <= MAX_OPTIONS &&
    value.options.every(validOption) && distinct(value.options.map((option) => option.id)) &&
    distinct(value.options.map((option) => option.label.trim().toLowerCase()));
}

export function validatePlanQuestions(value: unknown): value is PlanQuestion[] {
  return Array.isArray(value) && value.length <= MAX_QUESTIONS && value.every(validQuestion) &&
    distinct(value.map((question) => question.id)) && distinct(value.map((question) => question.prompt.trim()));
}

export function validatePlanAnswers(questions: PlanQuestion[], value: unknown): value is PlanAnswer[] {
  if (!Array.isArray(value) || value.length !== questions.length) return false;
  const seen = new Set<string>();
  return value.every((answer: unknown) => {
    if (!recordWithKeys(answer, ['questionId', 'optionIds', 'other', 'skipped']) || !validId(answer.questionId) ||
        !Array.isArray(answer.optionIds) || !answer.optionIds.every(validId) || !distinct(answer.optionIds) ||
        (answer.other !== undefined && !text(answer.other, PLAN_MAX_OTHER_LENGTH)) ||
        (answer.skipped !== undefined && typeof answer.skipped !== 'boolean') || seen.has(answer.questionId)) return false;
    const question = questions.find(({ id }) => id === answer.questionId);
    if (!question || answer.optionIds.length > question.options.length ||
        answer.optionIds.some((id) => !question.options.some((option) => option.id === id))) return false;
    seen.add(answer.questionId);
    const choices = answer.optionIds.length + (answer.other === undefined ? 0 : 1);
    // 跳过时不附带废弃答案，单选的其他输入也算一个有效选择。
    if (answer.skipped) return choices === 0;
    return choices > 0 && (question.kind !== PlanQuestionKind.Single || choices === 1);
  });
}

function validPlanItems(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_PLAN_LIST_LENGTH &&
    value.every((item) => text(item, MAX_PLAN_ITEM_LENGTH));
}

export function validatePlanProposal(value: unknown): value is PlanProposal {
  return recordWithKeys(value, ['title', 'overview', 'decisions', 'steps', 'acceptance']) &&
    text(value.title, MAX_PLAN_TITLE_LENGTH) && text(value.overview, MAX_PLAN_OVERVIEW_LENGTH) &&
    validPlanItems(value.decisions) && validPlanItems(value.steps) && validPlanItems(value.acceptance);
}

export function validatePlanResult(value: unknown, action?: PlanAction): PlanResult | undefined {
  if (action !== PlanAction.Clarify && recordWithKeys(value, ['type', 'plan']) &&
      value.type === PlanResultKind.Plan && validatePlanProposal(value.plan)) {
    return { type: PlanResultKind.Plan, plan: value.plan };
  }
  if (action !== PlanAction.Propose && recordWithKeys(value, ['type', 'questions']) &&
      value.type === PlanResultKind.Questions && validatePlanQuestions(value.questions) && value.questions.length) {
    return { type: PlanResultKind.Questions, questions: value.questions };
  }
  return undefined;
}

function readSurfaceMessage(message: unknown, kind: string, fields: string[]): Record<string, unknown> | undefined {
  if (!recordWithKeys(message, ['version', kind]) || message.version !== PLAN_A2UI_VERSION) return;
  const payload = message[kind];
  if (recordWithKeys(payload, ['surfaceId', ...fields]) && payload.surfaceId === PLAN_A2UI_SURFACE) return payload;
}

export function readPlanResponse(value: unknown, action: PlanAction): PlanResult | undefined {
  // 新客户端可能在旧 Worker 或回滚期间收到原有的业务 JSON。
  if (!Array.isArray(value)) return validatePlanResult(value, action);
  if (value.length !== 3) return;
  const create = readSurfaceMessage(value[0], 'createSurface', ['catalogId']);
  const update = readSurfaceMessage(value[1], 'updateComponents', ['components']);
  const data = readSurfaceMessage(value[2], 'updateDataModel', ['path', 'value']);
  if (create?.catalogId !== PLAN_A2UI_CATALOG || data?.path !== PLAN_A2UI_CONTENT ||
      !Array.isArray(update?.components) || update.components.length !== 1) return;
  const [root] = update.components;
  if (!recordWithKeys(root, ['id', 'component', 'content']) || root.id !== PLAN_A2UI_ROOT ||
      !recordWithKeys(root.content, ['@path']) || root.content['@path'] !== PLAN_A2UI_CONTENT) return;
  const result = validatePlanResult(data.value, action);
  if (!result) return;
  const component = result.type === PlanResultKind.Questions ? PlanComponent.Clarification : PlanComponent.Proposal;
  if (root.component === component) return result;
}
