import { createContext, useContext, useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { A2uiSurface, createComponentImplementation, useA2uiSurface, type ReactCatalogComponent } from '@a2ui/react';
import { Catalog, DynamicValueSchema, MessageProcessor, type ActionListener, type SurfaceModel } from '@a2ui/web_core/v1_0';
import { ArrowRight, Check, ClipboardList } from 'lucide-react';
import { z } from 'zod';
import { ErrorCode } from '../worker/protocol';
import { errorText, t } from './copy';
import {
  PLAN_A2UI_CATALOG, PLAN_A2UI_ROOT, PLAN_A2UI_SURFACE, PLAN_A2UI_VERSION, PLAN_MAX_FEEDBACK_LENGTH,
  PLAN_MAX_OTHER_LENGTH, PlanComponent, PlanQuestionKind, PlanResultKind, planSurfaceMessages, validatePlanResult,
} from './planProtocol';
import type { PlanAnswer, PlanProposal, PlanQuestion, PlanResult } from './planProtocol';
import { PlanPhase, type PlanDraft } from './projectPlan';
import type { useWorkspace } from './useWorkspace';

type Workspace = ReturnType<typeof useWorkspace>;

enum PlanUiAction {
  Previous = 'plan_previous',
  Next = 'plan_next',
  Skip = 'plan_skip',
  SkipAll = 'plan_skip_all',
  Clarify = 'plan_clarify',
  Revise = 'plan_revise',
  Approve = 'plan_approve',
}

function usePlanAction(handler: ActionListener) {
  const surface = useA2uiSurface();
  const handle = useEffectEvent(handler);
  useEffect(() => {
    // 订阅保持稳定，避免保存答案引起重渲染时重复消费同一次动作。
    const subscription = surface?.onAction.subscribe((action) => {
      if (action.sourceComponentId === PLAN_A2UI_ROOT) return handle(action);
    });
    return () => subscription?.unsubscribe();
  }, [surface]);
  return (name: PlanUiAction, context?: Record<string, unknown>) => {
    void surface?.dispatchAction({ name, context }, PLAN_A2UI_ROOT);
  };
}

function Questions({ state, plan, question }: { state: Workspace; plan: PlanDraft; question: PlanQuestion }) {
  const [answer, setAnswer] = useState<PlanAnswer>(() => plan.answers.find(({ questionId }) => questionId === question.id) ??
    { questionId: question.id, optionIds: [] });
  const [advancing, setAdvancing] = useState(false);
  const [failed, setFailed] = useState(false);
  const name = useId();
  const writes = useRef(Promise.resolve());
  const revision = useRef(plan.answersRevision ?? 0);
  const multiple = question.kind === PlanQuestionKind.Multiple;
  const last = plan.questionIndex === plan.questions.length - 1;
  const valid = answer.skipped || !!answer.other?.trim() ||
    (answer.optionIds.length > 0 && (multiple || answer.other === undefined));
  const planningAvailable = !!state.health?.planningEnabled && state.online;
  const disabled = advancing || state.busy;

  function edit(next: PlanAnswer) {
    setAnswer(next);
    setFailed(false);
    // 先落盘当前选择，再允许翻题或提交，避免输入与导航同时发生时提交旧回答。
    writes.current = writes.current.catch(() => undefined).then(async () => {
      revision.current = await state.editPlanAnswer(next, revision.current);
    });
    void writes.current.catch(() => setFailed(true));
  }

  async function move(direction: number, nextAnswer?: PlanAnswer, skipAll = false) {
    if (disabled) return;
    setAdvancing(true);
    try {
      if (nextAnswer) edit(nextAnswer);
      else if (!skipAll && failed) edit(answer);
      if (skipAll) await writes.current.catch(() => undefined);
      else await writes.current;
      if (skipAll || (last && direction > 0)) await state.submitPlanAnswers(skipAll, revision.current);
      else revision.current = await state.movePlanQuestion(plan.questionIndex + direction, revision.current);
    } catch {
      setFailed(true);
    } finally {
      setAdvancing(false);
    }
  }

  function choose(id: string, checked: boolean) {
    const optionIds = multiple
      ? checked ? [...answer.optionIds, id] : answer.optionIds.filter((option) => option !== id)
      : [id];
    edit({ questionId: question.id, optionIds, other: multiple ? answer.other : undefined });
  }

  function chooseOther(checked: boolean) {
    edit({
      questionId: question.id,
      optionIds: multiple ? answer.optionIds : [],
      other: checked ? answer.other ?? '' : undefined,
    });
  }

  const dispatch = usePlanAction(({ name }) => {
    switch (name) {
      case PlanUiAction.Previous:
        if (plan.questionIndex > 0) return move(-1);
        return;
      case PlanUiAction.Next:
        if (valid && (!last || planningAvailable)) return move(1);
        return;
      case PlanUiAction.Skip:
        if (!last || planningAvailable) return move(1, { questionId: question.id, optionIds: [], skipped: true });
        return;
      case PlanUiAction.SkipAll:
        if (planningAvailable) return move(1, undefined, true);
    }
  });

  return <>
    <div className="plan-step">
      <span>{t('planQuestionStep')} {plan.questionIndex + 1} / {plan.questions.length}</span>
      {answer.skipped && <span>{t('planSkipped')}</span>}
    </div>
    <p className="plan-input-hint">{t('planClarificationHint')}</p>
    <fieldset className="plan-questions" data-plan-a2ui={PlanComponent.Clarification} disabled={disabled}>
      <legend>{question.prompt}</legend>
      <p className="plan-input-hint">{multiple ? t('planMultiple') : t('planSingle')}</p>
      {question.options.map((option) => {
        const labelId = name + '-label-' + option.id;
        const descriptionId = name + '-description-' + option.id;
        return <label className="plan-option" key={option.id}>
          <input type={multiple ? 'checkbox' : 'radio'} name={name} checked={answer.optionIds.includes(option.id)}
            aria-labelledby={labelId} aria-describedby={option.description ? descriptionId : undefined}
            onChange={(event) => choose(option.id, event.currentTarget.checked)}/>
          <span className="plan-option-copy">
            <span id={labelId}>{option.label}</span>
            {option.description && <small id={descriptionId}>{option.description}</small>}
          </span>
        </label>;
      })}
      <label className="plan-option">
        <input type={multiple ? 'checkbox' : 'radio'} name={name} checked={answer.other !== undefined}
          onChange={(event) => chooseOther(event.currentTarget.checked)}/>
        <span>{t('planOther')}</span>
      </label>
      {answer.other !== undefined && <textarea className="plan-textarea" aria-label={t('planOtherText')}
        placeholder={t('planOtherText')} maxLength={PLAN_MAX_OTHER_LENGTH} rows={2} value={answer.other}
        onChange={(event) => edit({ ...answer, other: event.currentTarget.value })}/>}
    </fieldset>
    {failed && <div className="error" role="alert">{t('save_failed')}</div>}
    <div className="plan-actions">
      <button type="button" className="button" disabled={disabled || plan.questionIndex === 0}
        onClick={() => dispatch(PlanUiAction.Previous)}>{t('planPrevious')}</button>
      <button type="button" className="button" disabled={disabled || (last && !planningAvailable)}
        onClick={() => dispatch(PlanUiAction.Skip)}>{t('planSkip')}</button>
      <button type="button" className="button" disabled={disabled || !planningAvailable}
        onClick={() => dispatch(PlanUiAction.SkipAll)}>{t('planSkipAll')}</button>
      <button type="button" className="button primary" disabled={disabled || !valid || (last && !planningAvailable)}
        onClick={() => dispatch(PlanUiAction.Next)}>{last ? t('planMakeProposal') : t('planNext')}<ArrowRight size={15}/></button>
    </div>
  </>;
}

function Proposal({ plan }: { plan: PlanProposal }) {
  const sections = [
    { heading: t('planDecisions'), items: plan.decisions },
    { heading: t('planSteps'), items: plan.steps },
    { heading: t('planAcceptance'), items: plan.acceptance },
  ];
  return <div className="plan-proposal" data-plan-a2ui={PlanComponent.Proposal}>
    <h2>{plan.title}</h2>
    <p>{plan.overview}</p>
    {sections.map(({ heading, items }) => items.length > 0 && <section key={heading}>
      <h3>{heading}</h3>
      <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </section>)}
  </div>;
}

type PlanSurfaceState = { state: Workspace; plan: PlanDraft };

function ReviewActions({ state, plan }: PlanSurfaceState) {
  const [feedbackDraft, setFeedbackDraft] = useState<{ token: string; text: string }>();
  const feedback = feedbackDraft?.token === plan.token ? feedbackDraft?.text ?? '' : '';
  const planningAvailable = !!state.health?.planningEnabled && state.online;
  const generationAvailable = !!state.health?.generationEnabled && state.online;
  const dispatch = usePlanAction(({ name, context }) => {
    const token = plan.token;
    if (state.busy || !token) return;
    switch (name) {
      case PlanUiAction.Clarify:
        if (planningAvailable && !plan.questions.length) return state.clarifyPlan(token);
        return;
      case PlanUiAction.Revise:
        if (planningAvailable && typeof context.feedback === 'string' && context.feedback.trim() &&
            context.feedback.length <= PLAN_MAX_FEEDBACK_LENGTH) {
          setFeedbackDraft(undefined);
          return state.revisePlan(context.feedback, token);
        }
        return;
      case PlanUiAction.Approve:
        if (generationAvailable && !state.pending) return state.approvePlan();
    }
  });
  return <div className="plan-review">
    {plan.error && <div className="error" role="alert">{errorText(plan.error)}</div>}
    <form onSubmit={(event) => {
      event.preventDefault();
      dispatch(PlanUiAction.Revise, { feedback: feedback.trim() });
    }}>
      <label className="plan-feedback-label">
        {t('planFeedback')}
        <textarea className="plan-textarea" placeholder={t('planFeedbackHint')} rows={2} disabled={state.busy}
          maxLength={PLAN_MAX_FEEDBACK_LENGTH} value={feedback} onChange={(event) => {
            if (plan.token) setFeedbackDraft({ token: plan.token, text: event.currentTarget.value });
          }}/>
      </label>
      <div className="plan-actions">
        {!plan.questions.length && <button type="button" className="button"
          disabled={state.busy || !planningAvailable || !plan.token}
          onClick={() => dispatch(PlanUiAction.Clarify)}>{t('planClarify')}</button>}
        <button type="submit" className="button soft" disabled={state.busy || !planningAvailable || !feedback.trim()}>{t('planRevise')}</button>
        <button type="button" className="button primary" disabled={state.busy || state.pending || !generationAvailable || !plan.token}
          onClick={() => dispatch(PlanUiAction.Approve)}>{t('planApprove')}<ArrowRight size={15}/></button>
      </div>
    </form>
  </div>;
}

const PlanSurfaceContext = createContext<PlanSurfaceState | null>(null);
const planComponentSchema = z.object({ content: DynamicValueSchema });
const planCatalog = new Catalog<ReactCatalogComponent>(PLAN_A2UI_CATALOG, PLAN_A2UI_VERSION, [
  createComponentImplementation({ name: PlanComponent.Clarification, schema: planComponentSchema }, ({ props }) => {
    const context = useContext(PlanSurfaceContext);
    const result = validatePlanResult(props.content);
    if (!context || result?.type !== PlanResultKind.Questions) return null;
    const { state, plan } = context;
    const question = result.questions[plan.questionIndex];
    return question ? <Questions key={[plan.id, question.id, state.planReconcile].join(':')} {...context} question={question}/> : null;
  }),
  createComponentImplementation({ name: PlanComponent.Proposal, schema: planComponentSchema }, ({ props }) => {
    const context = useContext(PlanSurfaceContext);
    const result = validatePlanResult(props.content);
    if (!context || result?.type !== PlanResultKind.Plan) return null;
    return <>
      <Proposal plan={result.plan}/>
      {context.plan.phase === PlanPhase.Review && <ReviewActions {...context}/>}
    </>;
  }),
]);

function PlanSurface({ result, ...context }: PlanSurfaceState & { result: PlanResult }) {
  // 只在计划内容更新时重建界面。已保存的答案、题号和租约继续由工作区管理。
  const messages = JSON.stringify(planSurfaceMessages(result));
  const [rendered, setRendered] = useState<{ messages: string; surface: SurfaceModel<ReactCatalogComponent> }>();
  useEffect(() => {
    const processor = new MessageProcessor([planCatalog]);
    processor.processMessages(JSON.parse(messages));
    const surface = processor.getSurface(PLAN_A2UI_SURFACE);
    if (surface) setRendered({ messages, surface });
    return () => processor.dispose();
  }, [messages]);
  return rendered?.messages === messages && <PlanSurfaceContext.Provider value={context}>
    <A2uiSurface surface={rendered.surface}/>
  </PlanSurfaceContext.Provider>;
}

export function PlanPane({ state, plan }: PlanSurfaceState) {
  const planningAvailable = !!state.health?.planningEnabled && state.online;
  const stale = plan.phase !== PlanPhase.Built &&
    (state.project?.currentId !== plan.base || state.error === 'plan_stale');
  const interactionError = ['plan_too_large', 'plan_answers_needed', 'plan_changed'].includes(state.error) ? state.error : '';
  const question = plan.questions[plan.questionIndex];
  const leased = !navigator.locks && (plan.request?.expiresAt ?? 0) > Date.now();
  const interrupted = plan.phase === PlanPhase.Request && !state.busy && !leased;
  const needsRetry = plan.phase === PlanPhase.Failed || interrupted;
  return <section className="plan-card app-window">
    <header className="plan-heading">
      <span className="sample-symbol"><ClipboardList size={20}/></span>
      <div><h2>{t('planPane')}</h2><p>{plan.prompt}</p></div>
    </header>
    {interactionError && <div className="error" role="alert">{errorText(interactionError)}</div>}
    {stale ? <div className="plan-message" role="status">
      <span>{t('planStaleHint')}</span>
      <button type="button" className="button soft" disabled={state.busy || !planningAvailable}
        onClick={() => void state.startPlanning(plan.prompt)}>{t('planRestart')}</button>
    </div> : plan.phase === PlanPhase.Questions && question ?
      <PlanSurface state={state} plan={plan} result={{ type: PlanResultKind.Questions, questions: plan.questions }}/> : <>
        {plan.proposal && <PlanSurface state={state} plan={plan} result={{ type: PlanResultKind.Plan, plan: plan.proposal }}/>}
        {plan.phase === PlanPhase.Built && <div className="plan-message"><Check size={15}/>{t('planBuilt')}</div>}
        {plan.phase === PlanPhase.Building && <div className="plan-message" role="status"><i className="spinner"/>{t('planBuilding')}</div>}
        {plan.phase === PlanPhase.Request && !interrupted &&
          <div className="plan-message" role="status"><i className="spinner"/>{leased && !state.busy ? t('planLeaseWaiting') : t('planWorking')}</div>}
        {needsRetry && <div className="plan-message" role="status">
          <span>{plan.error === ErrorCode.InvalidOutput ? t('planInvalidOutput')
            : plan.error ? errorText(plan.error) : t('planInterrupted')}</span>
          <button type="button" className="button soft" disabled={state.busy || !planningAvailable}
            onClick={() => void state.retryPlan()}>{t('planRetry')}</button>
        </div>}
      </>}
  </section>;
}
