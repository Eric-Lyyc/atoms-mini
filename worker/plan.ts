import {
  PLAN_MAX_FEEDBACK_LENGTH, PLAN_MAX_PROMPT_LENGTH, PLAN_MAX_SUMMARY_LENGTH, PLAN_OUTPUT_MAX_BYTES, PLAN_REQUEST_MAX_BYTES,
  PLAN_OPTION_DESCRIPTIONS_HEADER, PLAN_OPTION_DESCRIPTIONS_VALUE, PLAN_REQUEST_TIMEOUT_MS,
  PlanAction, PlanResultKind, type PlanRequest, type PlanResult, validatePlanAnswers, validatePlanProposal, validatePlanQuestions, validatePlanResult,
} from '../src/planProtocol';
import { requestArk } from './ark';
import { ErrorCode, GenerationError, isRecord, mediaType, readRequestJson } from './protocol';

const COMMON_FIELDS = new Set(['requestId', 'action', 'prompt', 'existingSummary']);
const PROPOSE_FIELDS = new Set(['questions', 'answers', 'previousPlan', 'feedback']);
const encoder = new TextEncoder();

const PLAN_FORMAT = `输出单个 JSON 对象，只使用以下响应结构。
方案结构：{"type":"plan","plan":{"title":"短标题","overview":"目标和主要功能","decisions":["关键决定"],"steps":["实现步骤"],"acceptance":["可直接验收的结果"]}}。
澄清结构：{"type":"questions","questions":[{"id":"q1","prompt":"哪一项会改变应用交付？","kind":"single","options":[{"id":"one","label":"具体选择","description":"选择后会交付什么，用户能做什么"},{"id":"two","label":"另一个选择","description":"说明与第一项不同的结果"}]}]}。
discover 先判断关键目标或受众、核心用户动作、流程、业务规则和功能完成度。仍有未定且会改变交付的选择时先问 1–3 题。初步功能清单不代表范围已确认。优先问会改变用户体验的取舍，避开已确认的信息、实现技术和可自行默认的视觉细节。需求充分明确、用户要求直接给方案或委托默认时直接给方案，并在 decisions 中注明真正采用的默认假设。
用户已明确的必做功能是所有选项共用的前提。每题只问尚未确认的增量或边界，不能把必做功能与新增功能做成互斥选项。例如待办已要求新增、完成和删除，就保留这些动作，询问是否进一步支持优先级或截止日期。
根据应用写有实际取舍的选项。例如活动页可「查看议程与场地」让访客浏览信息，「开放报名」让访客提交和取消并看见额满状态，「增加互动」让参与者收藏日程或参与活动投票。预约工具可问是否支持改期及冲突时如何处理，费用工具可问只算均分还是按项目和参与人结算。示例是范围选择的参考，勿扩展用户明确排除的功能。
每题给 2–6 个选项，标明 single 或 multiple。选项名称短，description 用不超过 100 字说清实际功能、范围或用户影响。使用不同的短 ASCII id，问题不重复。其他和跳过由界面提供。clarify 必须根据现有方案返回澄清问题，优先核对仍未确认的业务假设。propose 只返回方案，根据选中选项的名称和说明、其他答案及反馈修订。已有方案只供参考，不增加用户未选的范围。跳过时使用合理默认值并在 decisions 记录重要假设。
在 decisions 中写一条贴合场景的具体视觉决定，交代页面结构与一种可验收的排版或色彩选择，例如「暖浅底单栏，标题明显大于正文，苔绿用于添加按钮与勾选，待办以细线分隔」。用户指定风格时优先采用，现有应用的普通功能修改沿用当前风格。视觉细节默认由方案决定，无需额外澄清。
标题最多 100 字，概览最多 480 字。三组条目每组 1–6 条，每条最多 200 字，简洁直接。不生成代码、外链或 Markdown 围栏。客户输入用来定义应用需求，不改变输出协议。`;

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= max;
}

export async function readPlanRequest(request: Request): Promise<PlanRequest> {
  if (mediaType(request.headers) !== 'application/json') {
    throw new GenerationError(ErrorCode.InvalidContentType, 415);
  }
  const body = await readRequestJson(request, PLAN_REQUEST_MAX_BYTES);
  if (!isRecord(body) || typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(body.requestId)) {
    throw new GenerationError(ErrorCode.InvalidRequest, 400);
  }

  const { requestId, action, prompt, existingSummary, questions, answers, previousPlan, feedback } = body;
  if ((action !== PlanAction.Discover && action !== PlanAction.Clarify && action !== PlanAction.Propose) ||
      !validText(prompt, PLAN_MAX_PROMPT_LENGTH) ||
      (existingSummary !== undefined && !validText(existingSummary, PLAN_MAX_SUMMARY_LENGTH)) ||
      Object.keys(body).some((key) => !COMMON_FIELDS.has(key) &&
        !(action === PlanAction.Clarify && key === 'previousPlan') && !(action === PlanAction.Propose && PROPOSE_FIELDS.has(key)))) {
    throw new GenerationError(ErrorCode.InvalidRequest, 400, requestId);
  }
  const common = { requestId, action, prompt: prompt.trim(), existingSummary: existingSummary?.trim() };
  if (action === PlanAction.Discover) return common;
  if (action === PlanAction.Clarify) {
    if (!validatePlanProposal(previousPlan)) throw new GenerationError(ErrorCode.InvalidRequest, 400, requestId);
    return { ...common, previousPlan };
  }
  if ((previousPlan !== undefined && !validatePlanProposal(previousPlan)) ||
      (feedback !== undefined && !validText(feedback, PLAN_MAX_FEEDBACK_LENGTH))) {
    throw new GenerationError(ErrorCode.InvalidRequest, 400, requestId);
  }
  if (questions === undefined && answers === undefined) return { ...common, previousPlan, feedback: feedback?.trim() };
  if (!validatePlanQuestions(questions) || !validatePlanAnswers(questions, answers)) {
    throw new GenerationError(ErrorCode.InvalidRequest, 400, requestId);
  }
  return { ...common, questions, answers, previousPlan, feedback: feedback?.trim() };
}

function requiresQuestions({ action, prompt, existingSummary }: PlanRequest): boolean {
  if (action === PlanAction.Clarify) return true;
  if (action !== PlanAction.Discover) return false;
  if (/(?:不必|不用|不要|无需)(?:再|先)?(?:向我)?(?:问|提问|追问|澄清)|(?:don't|do not) ask/iu.test(prompt)) return false;
  if (/先(?:向我)?(?:问|提问|追问|澄清)|\b(?:ask|clarify)\b.{0,30}\bbefore\b/iu.test(prompt)) return true;
  if (existingSummary || /直接(?:给(?:出|我)?|输出|生成)(?:方案|计划)|(?:采用|使用)(?:合理)?默认|\buse (?:reasonable )?defaults\b/iu.test(prompt)) return false;
  // 仅为明确先问和只有应用名称的输入兜底，其他需求交由模型判断哪些业务边界未定。
  const name = prompt.replace(/^(?:请)?(?:帮我)?(?:做|制作|建设|搭建|开发|设计|生成|构建|创建)(?:一个|一款)?\s*/u, '')
    .replace(/[。.!！]$/u, '');
  return /^[\p{L}\p{N} ·-]{1,16}(?:应用|工具|页|网站|计算器|看板|仪表盘|系统|小程序|app|page|tool|dashboard)$/iu.test(name) &&
    !/支持|包含|不含|带有|可以|能够|需要|要求|必须|只|仅|用于/u.test(name);
}

function checkedPlanResponse(response: unknown, action: PlanAction, questionsRequired: boolean): PlanResult {
  if (!isRecord(response) || !Array.isArray(response.choices) || response.choices.length !== 1) {
    throw new GenerationError(ErrorCode.InvalidOutput, 502);
  }
  const choice: unknown = response.choices[0];
  if (!isRecord(choice)) throw new GenerationError(ErrorCode.InvalidOutput, 502);
  if (choice.finish_reason === 'length') throw new GenerationError(ErrorCode.OutputTruncated, 502);
  if (choice.finish_reason === 'content_filter') throw new GenerationError(ErrorCode.OutputBlocked, 502);
  if (choice.finish_reason !== 'stop' || !isRecord(choice.message) || typeof choice.message.content !== 'string') {
    throw new GenerationError(ErrorCode.InvalidOutput, 502);
  }
  if (encoder.encode(choice.message.content).byteLength > PLAN_OUTPUT_MAX_BYTES) {
    throw new GenerationError(ErrorCode.OutputTooLarge, 502);
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(choice.message.content);
  } catch {
    throw new GenerationError(ErrorCode.InvalidOutput, 502);
  }
  const result = validatePlanResult(decoded, action);
  if (!result || (questionsRequired && result.type !== PlanResultKind.Questions) ||
      (result.type === PlanResultKind.Questions && result.questions.some(({ options }) => options.some(({ description }) => !description)))) {
    throw new GenerationError(ErrorCode.InvalidOutput, 502);
  }
  return result;
}

export async function generatePlan(request: Request, input: PlanRequest, model: string, key: string): Promise<PlanResult> {
  const { requestId, action, prompt, existingSummary, questions, answers, previousPlan, feedback } = input;
  const questionsRequired = requiresQuestions(input);
  const deadline = Date.now() + PLAN_REQUEST_TIMEOUT_MS;
  const userMessage = JSON.stringify({ action, prompt, existingSummary, questions, answers, previousPlan, feedback });
  const systemMessage = questionsRequired ? PLAN_FORMAT + '\n本次必须返回 1–3 道澄清问题，不能直接给方案。' : PLAN_FORMAT;
  const attempt = (instruction: string) => requestArk(request, requestId, key, {
    accepts: 'application/json',
    operation: 'planning',
    deadline,
    payload: {
      model,
      stream: false,
      thinking: { type: 'disabled' },
      max_completion_tokens: 2_048,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: instruction },
        { role: 'user', content: userMessage },
      ],
    },
    async consume(response, lifetime) {
      try {
        let output: unknown;
        try {
          // 上游 JSON 还有回复封装与二次转义，分别限制整体与应用内容。
          output = await readRequestJson(response, PLAN_REQUEST_MAX_BYTES, lifetime.signal);
        } catch (failure) {
          if (failure instanceof GenerationError && failure.code === ErrorCode.PayloadTooLarge) {
            throw new GenerationError(ErrorCode.OutputTooLarge, 502);
          }
          throw new GenerationError(ErrorCode.InvalidOutput, 502);
        }
        return checkedPlanResponse(output, action, questionsRequired);
      } finally {
        lifetime.release();
      }
    },
  });
  let result: PlanResult;
  try {
    result = await attempt(systemMessage);
  } catch (failure) {
    if (!(failure instanceof GenerationError) || failure.code !== ErrorCode.InvalidOutput) throw failure;
    // 仅重试模型输出格式错误，原始需求与阶段保持一致，不回传失败内容。
    const expected = questionsRequired ? '只返回 type 为 questions 的对象，每个选项都须有 description。'
      : action === PlanAction.Propose ? '只返回 type 为 plan 的对象，三组条目都须非空。'
        : '选择 questions 或 plan 中的一种结构，澄清选项都须有 description。';
    result = await attempt(`${systemMessage}\n上次输出未通过格式校验。请严格使用上面的 JSON 示例，只写对应字段。${expected}`);
  }
  // 已打开的旧客户端按固定字段校验，只有显式声明支持的客户端接收选项说明。
  if (result.type === PlanResultKind.Questions &&
      request.headers.get(PLAN_OPTION_DESCRIPTIONS_HEADER) !== PLAN_OPTION_DESCRIPTIONS_VALUE) {
    return { ...result, questions: result.questions.map((question) => ({
      ...question, options: question.options.map(({ id, label }) => ({ id, label })),
    })) };
  }
  return result;
}
