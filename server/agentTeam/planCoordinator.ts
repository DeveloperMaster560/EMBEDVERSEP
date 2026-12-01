/**
 * Coordinador de planes: ejecuta pasos explícitos con dependencias.
 *
 * Sustituye a la orquestación que deducía qué faltaba leyendo nombres de agentes y
 * frases dentro del objetivo. Un plan declara sus pasos (agente, objetivo, resultado
 * esperado, dependencias); el coordinador crea la tarea de cada paso cuando sus
 * dependencias han terminado, le pasa sus informes (referencias task://) y mantiene
 * el estado del plan. Todo queda en el registro de eventos, así que tras reiniciar el
 * runtime el plan se reconstruye y continúa.
 *
 * Estados del paso:  WAITING → RUNNING ⇄ BLOCKED → COMPLETED
 *                    (dependencia fallida o cancelada) → SKIPPED; CANCELLED; FAILED
 * Estados del plan:  RUNNING ⇄ BLOCKED → COMPLETED | FAILED | CANCELLED
 *
 * Pasos sin dependencias entre sí se encolan a la vez; que corran en paralelo depende
 * de la concurrencia del orquestador (EMBEDVERSE_AGENT_CONCURRENCY, 1 por omisión:
 * con un único modelo local en CPU, paralelizar solo reparte la misma CPU).
 */
import type { AgentPlan, AgentPlanStep, AgentTask, CreatePlanInput, PlanStepState, TaskState } from '../../src/agent-team/contracts.js';
import type { AgentRuntime } from './runtime.js';

const PASO_FINAL: readonly PlanStepState[] = ['COMPLETED', 'FAILED', 'CANCELLED', 'SKIPPED'];
const TAREA_A_PASO: Partial<Record<TaskState, PlanStepState>> = {
  PENDING: 'RUNNING', IN_PROGRESS: 'RUNNING', WAITING_FOR_AGENT: 'RUNNING',
  WAITING_FOR_HUMAN: 'BLOCKED', COMPLETED: 'COMPLETED', FAILED: 'FAILED', CANCELLED: 'CANCELLED',
};

export interface PlanCoordinatorHooks {
  enqueue(taskId: string): void;
  cancelTask(taskId: string, expectedState: TaskState, reason: string): Promise<unknown>;
}

export class PlanCoordinator {
  private readonly runtime: AgentRuntime;
  private readonly hooks: PlanCoordinatorHooks;
  /** Serializa el avance de cada plan: dos transiciones simultáneas no crean dos tareas. */
  private readonly colas = new Map<string, Promise<unknown>>();

  constructor(runtime: AgentRuntime, hooks: PlanCoordinatorHooks) {
    this.runtime = runtime;
    this.hooks = hooks;
  }

  private enSerie<T>(planId: string, trabajo: () => Promise<T>): Promise<T> {
    const previo = this.colas.get(planId) ?? Promise.resolve();
    const siguiente = previo.then(trabajo, trabajo);
    const cola = siguiente.catch(() => undefined);
    this.colas.set(planId, cola);
    void cola.then(() => { if (this.colas.get(planId) === cola) this.colas.delete(planId); });
    return siguiente;
  }

  async create(input: CreatePlanInput): Promise<AgentPlan> {
    const plan = await this.runtime.createPlan(input);
    await this.advance(plan.id);
    return this.runtime.getPlan(plan.id)!;
  }

  /** Lo llama el runtime en cada transición de una tarea. */
  async onTaskTransition(task: AgentTask): Promise<void> {
    if (!task.planId || !task.planStepId) return;
    const plan = this.runtime.getPlan(task.planId);
    if (!plan || ['COMPLETED', 'FAILED', 'CANCELLED'].includes(plan.state)) return;
    await this.enSerie(plan.id, async () => {
      const actual = this.runtime.getPlan(plan.id);
      const paso = actual?.steps.find((s) => s.id === task.planStepId);
      if (!actual || !paso || paso.taskId !== task.id) return;
      const estado = TAREA_A_PASO[task.state];
      if (estado && estado !== paso.state) await this.runtime.updatePlanStep(actual.id, paso.id, { state: estado });
      await this.advanceUnlocked(actual.id);
    });
  }

  advance(planId: string): Promise<void> {
    return this.enSerie(planId, () => this.advanceUnlocked(planId));
  }

  private async advanceUnlocked(planId: string): Promise<void> {
    let plan = this.runtime.getPlan(planId);
    if (!plan || ['COMPLETED', 'FAILED', 'CANCELLED'].includes(plan.state)) return;
    // Repetir hasta que no cambie nada: un SKIPPED puede saltar a otros pasos.
    for (let cambios = true; cambios;) {
      cambios = false;
      plan = this.runtime.getPlan(planId)!;
      for (const paso of plan.steps.filter((s) => s.state === 'WAITING')) {
        const deps = paso.dependsOn.map((id) => plan!.steps.find((s) => s.id === id)!);
        if (deps.some((d) => ['FAILED', 'CANCELLED', 'SKIPPED'].includes(d.state))) {
          await this.runtime.updatePlanStep(planId, paso.id, { state: 'SKIPPED' });
          cambios = true;
          continue;
        }
        if (deps.every((d) => d.state === 'COMPLETED')) {
          await this.iniciarPaso(plan, paso, deps);
          cambios = true;
        }
      }
    }
    await this.recalcularEstado(planId);
  }

  private async iniciarPaso(plan: AgentPlan, paso: AgentPlanStep, deps: AgentPlanStep[]): Promise<void> {
    const refsPrevias = deps.map((d) => `task://${d.taskId}`);
    const task = await this.runtime.createTask({
      projectId: plan.projectId,
      goal: paso.goal,
      expectedResult: paso.expectedResult,
      assignedAgentId: paso.agentId,
      requestedBy: 'human',
      priority: plan.priority,
      contextRefs: [...paso.contextRefs, ...refsPrevias],
      requiresEvidence: paso.requiresEvidence,
      mustRecordKnowledge: paso.mustRecordKnowledge,
      planId: plan.id,
      planStepId: paso.id,
    });
    await this.runtime.updatePlanStep(plan.id, paso.id, { state: 'RUNNING', taskId: task.id, attempts: paso.attempts + 1 });
    this.hooks.enqueue(task.id);
  }

  private async recalcularEstado(planId: string): Promise<void> {
    const plan = this.runtime.getPlan(planId);
    if (!plan || ['COMPLETED', 'FAILED', 'CANCELLED'].includes(plan.state)) return;
    const estados = plan.steps.map((s) => s.state);
    // Tras advanceUnlocked, un paso WAITING solo puede estar esperando a uno que corre o a
    // uno bloqueado: no cuenta como actividad propia (si no, el plan nunca pasaba a BLOCKED).
    const activos = estados.some((e) => e === 'RUNNING' || e === 'READY');
    if (estados.every((e) => e === 'COMPLETED')) {
      await this.runtime.transitionPlan(planId, 'COMPLETED', 'system', 'Todos los pasos completados.');
    } else if (!activos && estados.includes('BLOCKED')) {
      const bloqueados = plan.steps.filter((s) => s.state === 'BLOCKED').map((s) => s.id);
      await this.runtime.transitionPlan(planId, 'BLOCKED', 'system', `Esperando revisión humana en: ${bloqueados.join(', ')}.`);
    } else if (!activos && estados.every((e) => PASO_FINAL.includes(e))) {
      const malos = plan.steps.filter((s) => s.state !== 'COMPLETED').map((s) => `${s.id}=${s.state}`);
      const cancelado = plan.steps.some((s) => s.state === 'CANCELLED');
      await this.runtime.transitionPlan(planId, cancelado ? 'CANCELLED' : 'FAILED', 'system', `Pasos sin completar: ${malos.join(', ')}.`);
    } else if (plan.state === 'BLOCKED' && estados.some((e) => e === 'RUNNING')) {
      await this.runtime.transitionPlan(planId, 'RUNNING', 'system', 'Se reanudó un paso bloqueado.');
    }
  }

  async cancel(planId: string, reason = 'Plan cancelado por supervisión humana.'): Promise<AgentPlan> {
    const plan = this.runtime.getPlan(planId);
    if (!plan) throw new Error(`No existe el plan ${planId}.`);
    if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(plan.state)) {
      return this.runtime.transitionPlan(planId, 'CANCELLED', 'human', reason); // lanza el conflicto
    }
    // Primero los pasos que aún no empezaron: así cancelar una tarea no arranca el siguiente.
    await this.enSerie(planId, async () => {
      for (const paso of this.runtime.getPlan(planId)!.steps.filter((s) => s.state === 'WAITING')) {
        await this.runtime.updatePlanStep(planId, paso.id, { state: 'CANCELLED' });
      }
    });
    for (const paso of plan.steps) {
      const task = paso.taskId ? this.runtime.getTask(paso.taskId) : undefined;
      if (task && !['COMPLETED', 'FAILED', 'CANCELLED'].includes(task.state)) {
        await this.hooks.cancelTask(task.id, task.state, reason).catch(() => undefined);
      }
    }
    await this.idle();
    const actual = this.runtime.getPlan(planId)!;
    if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(actual.state)) return actual;
    return this.runtime.transitionPlan(planId, 'CANCELLED', 'human', reason);
  }

  /** Tras un reinicio: alinea los pasos con el estado real de sus tareas y continúa. */
  async recover(): Promise<void> {
    for (const plan of this.runtime.listPlans().filter((p) => p.state === 'RUNNING' || p.state === 'BLOCKED')) {
      await this.enSerie(plan.id, async () => {
        for (const paso of plan.steps) {
          const task = paso.taskId ? this.runtime.getTask(paso.taskId) : undefined;
          const estado = task ? TAREA_A_PASO[task.state] : undefined;
          if (estado && estado !== paso.state) await this.runtime.updatePlanStep(plan.id, paso.id, { state: estado });
        }
        await this.advanceUnlocked(plan.id);
      });
    }
  }

  async idle(): Promise<void> {
    while (this.colas.size) await Promise.allSettled([...this.colas.values()]);
  }
}
