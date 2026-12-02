import { useCallback, useEffect, useState } from 'react';
import { ListChecks, Sparkles, XCircle } from 'lucide-react';
import type { AgentDefinition, AgentPlan, CreatePlanInput, PlanState, PlanStepState } from './contracts';
import { AGENT_NAMES, agentRequest, errorText } from './agentApi';

const PLAN_LABELS: Record<PlanState, string> = {
  RUNNING: 'En curso', BLOCKED: 'Requiere atención', COMPLETED: 'Completado', FAILED: 'Fallido', CANCELLED: 'Cancelado',
};
const PLAN_CLASS: Record<PlanState, string> = {
  RUNNING: 'state-in_progress', BLOCKED: 'state-waiting_for_human', COMPLETED: 'state-completed', FAILED: 'state-failed', CANCELLED: 'state-cancelled',
};
const STEP_LABELS: Record<PlanStepState, string> = {
  WAITING: 'En espera', READY: 'Lista', RUNNING: 'En curso', BLOCKED: 'Requiere atención',
  COMPLETED: 'Completado', FAILED: 'Fallido', SKIPPED: 'Omitido', CANCELLED: 'Cancelado',
};
const STEP_CLASS: Partial<Record<PlanStepState, string>> = {
  RUNNING: 'state-in_progress', BLOCKED: 'state-waiting_for_human', COMPLETED: 'state-completed',
  FAILED: 'state-failed', SKIPPED: 'state-cancelled', CANCELLED: 'state-cancelled',
};

interface Proposal { proposal: CreatePlanInput | null; errors: string[] }

/**
 * Planes del equipo: el modelo PROPONE pasos (agente, objetivo, dependencias); la persona
 * los revisa, puede corregir el texto de cada paso y decide si se ejecutan.
 */
export function AgentPlans({ projectId, providerReady, agents }: { projectId: string; providerReady: boolean; agents: AgentDefinition[] }) {
  const [plans, setPlans] = useState<AgentPlan[]>([]);
  const [goal, setGoal] = useState('');
  const [draft, setDraft] = useState<Proposal | null>(null);
  const [busy, setBusy] = useState<'' | 'proponer' | 'ejecutar' | 'cancelar'>('');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    if (!projectId) return;
    const result = await agentRequest<{ plans: AgentPlan[] }>(`/plans?projectId=${encodeURIComponent(projectId)}`);
    setPlans(result.plans);
  }, [projectId]);

  useEffect(() => {
    let active = true;
    const load = () => refresh().catch((reason: unknown) => { if (active) setError(errorText(reason, 'No se pudieron leer los planes.')); });
    void load();
    const timer = window.setInterval(() => void load(), 5_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [refresh]);

  const propose = async () => {
    setBusy('proponer'); setError('');
    try {
      setDraft(await agentRequest<Proposal>('/plans/propose', { method: 'POST', body: JSON.stringify({ projectId, goal: goal.trim() }) }));
    } catch (reason) { setError(errorText(reason, 'No se pudo proponer el plan.')); }
    finally { setBusy(''); }
  };

  const execute = async () => {
    if (!draft?.proposal) return;
    setBusy('ejecutar'); setError('');
    try {
      await agentRequest('/plans', { method: 'POST', body: JSON.stringify({ ...draft.proposal, projectId }) });
      setDraft(null); setGoal('');
      await refresh();
    } catch (reason) { setError(errorText(reason, 'No se pudo crear el plan.')); }
    finally { setBusy(''); }
  };

  const cancel = async (plan: AgentPlan) => {
    setBusy('cancelar'); setError('');
    try {
      await agentRequest(`/plans/${plan.id}/cancel`, { method: 'POST', body: JSON.stringify({ reason: 'Cancelado desde Centro de operaciones.' }) });
      await refresh();
    } catch (reason) { setError(errorText(reason, 'No se pudo cancelar el plan.')); }
    finally { setBusy(''); }
  };

  const editStep = (index: number, change: Partial<CreatePlanInput['steps'][number]>) => setDraft((current) => current?.proposal
    ? { ...current, proposal: { ...current.proposal, steps: current.proposal.steps.map((step, i) => (i === index ? { ...step, ...change } : step)) } }
    : current);

  return (
    <section className="agent-panel agent-plans">
      <div className="agent-panel-heading"><div><h2><ListChecks size={16} /> Planes</h2><p>Varios pasos con dependencias. Cada paso recibe el resultado de los anteriores. Nada se ejecuta sin tu confirmación.</p></div></div>
      {error && <div className="agent-alert" role="alert">{error}</div>}
      <div className="agent-task-form">
        <label>Objetivo del plan<textarea value={goal} onChange={(event) => setGoal(event.target.value)} maxLength={4_000} rows={3} placeholder="P. ej.: calcular la frecuencia natural de la viga y elegir la frecuencia de muestreo del acelerómetro." /></label>
        <button className="secondary-button" type="button" disabled={!providerReady || !projectId || !goal.trim() || busy !== ''} onClick={() => void propose()}>
          <Sparkles size={14} /> {busy === 'proponer' ? 'Proponiendo… (puede tardar minutos)' : 'Proponer pasos'}
        </button>
      </div>

      {draft && <div className="agent-plan-draft">
        <strong>{draft.proposal?.title ?? 'Propuesta'}</strong>
        {draft.errors.length > 0 && <ul className="agent-task-error">{draft.errors.map((e) => <li key={e}>{e}</li>)}</ul>}
        {draft.proposal?.steps.map((step, index) => <div className="agent-plan-step-edit" key={step.id}>
          <div className="agent-task-card-top">
            <span><code>{step.id}</code> · <select value={step.agentId} onChange={(event) => editStep(index, { agentId: event.target.value as AgentDefinition['id'] })}>
              {agents.map((agent) => <option key={agent.id} value={agent.id}>{AGENT_NAMES[agent.id]}</option>)}
            </select></span>
            <small>{step.dependsOn?.length ? `después de: ${step.dependsOn.join(', ')}` : 'sin dependencias'}</small>
          </div>
          <textarea value={step.goal} rows={2} maxLength={4_000} onChange={(event) => editStep(index, { goal: event.target.value })} aria-label={`Objetivo del paso ${step.id}`} />
          <textarea value={step.expectedResult} rows={1} maxLength={2_000} onChange={(event) => editStep(index, { expectedResult: event.target.value })} aria-label={`Resultado esperado del paso ${step.id}`} />
        </div>)}
        <div className="agent-task-actions">
          <button className="secondary-button" type="button" onClick={() => setDraft(null)} disabled={busy !== ''}>Descartar</button>
          <button className="primary-button" type="button" onClick={() => void execute()} disabled={!draft.proposal || draft.errors.length > 0 || busy !== ''}>Ejecutar plan</button>
        </div>
      </div>}

      <div className="agent-task-list">
        {plans.length === 0 && <div className="agent-empty">Este proyecto no tiene planes.</div>}
        {plans.map((plan) => <article className="agent-task-card" key={plan.id}>
          <div className="agent-task-card-top"><span className={`agent-task-state ${PLAN_CLASS[plan.state]}`}>{PLAN_LABELS[plan.state]}</span><small>{new Date(plan.createdAt).toLocaleString()}</small></div>
          <strong>{plan.title}</strong>
          <ol className="agent-plan-steps">
            {plan.steps.map((step) => <li key={step.id}>
              <span className={`agent-task-state ${STEP_CLASS[step.state] ?? ''}`}>{STEP_LABELS[step.state]}</span>
              <span><b>{AGENT_NAMES[step.agentId]}</b> — {step.goal}</span>
            </li>)}
          </ol>
          {plan.reason && <small>{plan.reason}</small>}
          {(plan.state === 'RUNNING' || plan.state === 'BLOCKED') && <div className="agent-task-actions">
            <button className="agent-cancel-button" disabled={busy !== ''} onClick={() => void cancel(plan)}><XCircle size={14} /> Cancelar plan</button>
          </div>}
        </article>)}
      </div>
    </section>
  );
}
