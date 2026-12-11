import { useId, useRef, useState } from 'react';
import { ArrowRight, Check, ClipboardList } from 'lucide-react';
import { errorText, t } from './copy';
import { PLAN_MAX_FEEDBACK_LENGTH, PLAN_MAX_OTHER_LENGTH, PlanQuestionKind } from './planProtocol';
import type { PlanAnswer, PlanProposal, PlanQuestion } from './planProtocol';
import { PlanPhase, type PlanDraft } from './projectPlan';
import type { useWorkspace } from './useWorkspace';

type Workspace = ReturnType<typeof useWorkspace>;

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

  return <>
    <div className="plan-step">
      <span>{t('planQuestionStep')} {plan.questionIndex + 1} / {plan.questions.length}</span>
      {answer.skipped && <span>{t('planSkipped')}</span>}
    </div>
    <p className="plan-input-hint">{t('planClarificationHint')}</p>
    <fieldset className="plan-questions" disabled={disabled}>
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
      <button type="button" className="button" disabled={disabled || plan.questionIndex === 0} onClick={() => void move(-1)}>{t('planPrevious')}</button>
      <button type="button" className="button" disabled={disabled || (last && !planningAvailable)}
        onClick={() => void move(1, { questionId: question.id, optionIds: [], skipped: true })}>{t('planSkip')}</button>
      <button type="button" className="button" disabled={disabled || !planningAvailable} onClick={() => void move(1, undefined, true)}>{t('planSkipAll')}</button>
      <button type="button" className="button primary" disabled={disabled || !valid || (last && !planningAvailable)}
        onClick={() => void move(1)}>{last ? t('planMakeProposal') : t('planNext')}<ArrowRight size={15}/></button>
    </div>
  </>;
}

function Proposal({ plan }: { plan: PlanProposal }) {
  const sections = [
    { heading: t('planDecisions'), items: plan.decisions },
    { heading: t('planSteps'), items: plan.steps },
    { heading: t('planAcceptance'), items: plan.acceptance },
  ];
  return <div className="plan-proposal">
    <h2>{plan.title}</h2>
    <p>{plan.overview}</p>
    {sections.map(({ heading, items }) => items.length > 0 && <section key={heading}>
      <h3>{heading}</h3>
      <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </section>)}
  </div>;
}

export function PlanPane({ state, plan }: { state: Workspace; plan: PlanDraft }) {
  const [feedbackDraft, setFeedbackDraft] = useState<{ token: string; text: string }>();
  const feedback = feedbackDraft?.token === plan.token ? feedbackDraft?.text ?? '' : '';
  const planningAvailable = !!state.health?.planningEnabled && state.online;
  const generationAvailable = !!state.health?.generationEnabled && state.online;
  const stale = plan.phase !== PlanPhase.Built &&
    (state.project?.currentId !== plan.base || state.error === 'plan_stale');
  const interactionError = ['plan_too_large', 'plan_answers_needed', 'plan_changed'].includes(state.error) ? state.error : '';
  const question = plan.questions[plan.questionIndex];
  const review = plan.phase === PlanPhase.Review && plan.proposal;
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
      <Questions key={[plan.id, question.id, state.planReconcile].join(':')} state={state} plan={plan} question={question}/> : <>
        {plan.proposal && <Proposal plan={plan.proposal}/>}
        {plan.phase === PlanPhase.Built && <div className="plan-message"><Check size={15}/>{t('planBuilt')}</div>}
        {plan.phase === PlanPhase.Building && <div className="plan-message" role="status"><i className="spinner"/>{t('planBuilding')}</div>}
        {plan.phase === PlanPhase.Request && !interrupted &&
          <div className="plan-message" role="status"><i className="spinner"/>{leased && !state.busy ? t('planLeaseWaiting') : t('planWorking')}</div>}
        {needsRetry && <div className="plan-message" role="status">
          <span>{plan.error ? errorText(plan.error) : t('planInterrupted')}</span>
          <button type="button" className="button soft" disabled={state.busy || !planningAvailable}
            onClick={() => void state.retryPlan()}>{t('planRetry')}</button>
        </div>}
        {review && <div className="plan-review">
          {plan.error && <div className="error" role="alert">{errorText(plan.error)}</div>}
          <form onSubmit={(event) => {
            event.preventDefault();
            const note = feedback.trim();
            if (!note || !plan.token || !planningAvailable || state.busy) return;
            setFeedbackDraft(undefined);
            void state.revisePlan(note, plan.token);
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
                onClick={() => { if (plan.token) void state.clarifyPlan(plan.token); }}>{t('planClarify')}</button>}
              <button type="submit" className="button soft" disabled={state.busy || !planningAvailable || !feedback.trim()}>{t('planRevise')}</button>
              <button type="button" className="button primary"
                disabled={state.busy || state.pending || !generationAvailable || !plan.token}
                onClick={() => void state.approvePlan()}>{t('planApprove')}<ArrowRight size={15}/></button>
            </div>
          </form>
        </div>}
      </>}
  </section>;
}
