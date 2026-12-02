/**
 * Pruebas de la evolución del equipo (fases 1–5): cola por prioridad, limpieza de
 * estado, contexto persistido, reanudación tras reinicio, reintentos ante fallos de
 * Ollama, modelo por agente con respaldo, planes con dependencias, informes
 * compactos, niveles de memoria, unidades y herramientas de dominio.
 *
 * Ninguna llama a un modelo real: el proveedor es un guion determinista.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentId, CreateTaskInput, TaskPriority } from '../../src/agent-team/contracts.js';
import { AgentOrchestrator, isTransientProviderError, referenciasInventadas } from './orchestrator.js';
import { AgentRuntime } from './runtime.js';
import type { AgentModelProvider, ChatMessage, ModelResponse, ProviderStatus } from './providers/ollama.js';
import { PriorityTaskQueue } from './taskQueue.js';
import { ProjectContextStore } from './projectContextStore.js';
import { compactReport, MAX_COMPACT_REPORT_CHARS, reportChunk, structureReport } from './reports.js';
import { convertUnits } from './units.js';
import { KnowledgeStore, effectiveLevel } from './knowledgeStore.js';
import { WorkspaceToolRegistry } from './tools.js';
import type { CommandRunner } from './domainTools.js';
import { parseTscOutput, planMuestreo } from './domainTools.js';
import { readAgentModelConfig } from './modelConfig.js';

const directories: string[] = [];
const abiertos: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const a of abiertos.splice(0).reverse()) await a.close().catch(() => undefined);
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function dir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'embedverse-fases-'));
  directories.push(d);
  return d;
}

const DISPONIBLE: ProviderStatus = { provider: 'ollama', model: 'guion', available: true };
const agenteDe = (m: ChatMessage[]) => (m[0]?.content.match(/Tu identificador es (\w+)/)?.[1] ?? '') as AgentId;
const objetivoDe = (m: ChatMessage[]) => m[1]?.content.match(/Objetivo de la tarea: (.*)/)?.[1] ?? '';

/** Proveedor con guion: una función decide la respuesta según la conversación. */
function guion(
  responder: (messages: ChatMessage[], n: number) => Partial<ModelResponse['message']> | Promise<Partial<ModelResponse['message']>>,
  opciones: { model?: string; status?: () => ProviderStatus } = {},
): AgentModelProvider & { llamadas: ChatMessage[][] } {
  const llamadas: ChatMessage[][] = [];
  return {
    name: 'ollama', model: opciones.model ?? 'guion', llamadas,
    async status() { return opciones.status?.() ?? { ...DISPONIBLE, model: opciones.model ?? 'guion' }; },
    async chat(input) {
      llamadas.push([...input.messages]);
      const m = await responder(input.messages, llamadas.length);
      return { message: { role: 'assistant', content: '', ...m }, promptTokens: 5, completionTokens: 5 };
    },
  };
}

async function montar(provider: AgentModelProvider, extra: Partial<ConstructorParameters<typeof AgentOrchestrator>[0]> = {}, directorio?: string) {
  const d = directorio ?? await dir();
  const runtime = await AgentRuntime.open(d);
  const orchestrator = new AgentOrchestrator({ runtime, workspaceRoot: process.cwd(), provider, retryBaseMs: 1, ...extra });
  abiertos.push(runtime, orchestrator);
  await orchestrator.start();
  return { runtime, orchestrator, directorio: d };
}

/**
 * Barrera para medir paralelismo sin depender de la velocidad del disco: la llamada
 * espera a que haya otra en curso (o 400 ms). Con concurrencia 1 nunca coinciden.
 */
async function coincidir(listo: () => boolean): Promise<void> {
  const fin = Date.now() + 400;
  while (!listo() && Date.now() < fin) await new Promise((r) => setTimeout(r, 5));
}

const tarea = (agent: AgentId, goal: string, extra: Partial<CreateTaskInput> = {}): CreateTaskInput => ({
  projectId: 'casa-demo', goal, expectedResult: 'Informe.', assignedAgentId: agent, requiresEvidence: false, ...extra,
});

// ── Cola, concurrencia y limpieza ────────────────────────────────────────────

describe('cola por prioridad', () => {
  it('ordena URGENT > HIGH > NORMAL > LOW y respeta el orden de llegada en cada prioridad', () => {
    const q = new PriorityTaskQueue();
    const datos: [string, TaskPriority][] = [['a', 'LOW'], ['b', 'NORMAL'], ['c', 'URGENT'], ['d', 'NORMAL'], ['e', 'HIGH']];
    for (const [id, p] of datos) q.push(id, p);
    expect([q.shift(), q.shift(), q.shift(), q.shift(), q.shift()]).toEqual(['c', 'e', 'b', 'd', 'a']);
  });

  it('el orquestador atiende primero la tarea urgente aunque llegue después', async () => {
    const orden: string[] = [];
    const provider = guion((m) => { orden.push(objetivoDe(m)); return { content: 'Hecho.' }; });
    const { runtime, orchestrator } = await montar(provider);
    const t1 = await runtime.createTask(tarea('structural_engineer', 'primera baja', { priority: 'LOW' }));
    const t2 = await runtime.createTask(tarea('structural_engineer', 'segunda normal', { priority: 'NORMAL' }));
    const t3 = await runtime.createTask(tarea('structural_engineer', 'tercera urgente', { priority: 'URGENT' }));
    orchestrator.enqueue(t1.id); // arranca ya (concurrencia 1)
    orchestrator.enqueue(t2.id);
    orchestrator.enqueue(t3.id);
    await orchestrator.waitForIdle();
    expect(orden).toEqual(['primera baja', 'tercera urgente', 'segunda normal']);
  });
});

describe('concurrencia configurable', () => {
  async function maximoSimultaneo(maxConcurrent: number): Promise<number> {
    let activos = 0;
    let maximo = 0;
    const provider = guion(async () => {
      activos += 1;
      maximo = Math.max(maximo, activos);
      await coincidir(() => activos >= 2);
      activos -= 1;
      return { content: 'Hecho.' };
    });
    const { runtime, orchestrator } = await montar(provider, { maxConcurrent });
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) ids.push((await runtime.createTask(tarea('software_engineer', `t${i}`))).id);
    for (const id of ids) orchestrator.enqueue(id);
    await orchestrator.waitForIdle();
    expect(runtime.listTasks().every((t) => t.state === 'COMPLETED')).toBe(true);
    return maximo;
  }
  it('con 1 (por omisión) nunca hay dos llamadas al modelo a la vez', async () => {
    expect(await maximoSimultaneo(1)).toBe(1);
  });
  it('con 2 corre dos tareas en paralelo', async () => {
    expect(await maximoSimultaneo(2)).toBe(2);
  });
});

describe('limpieza del estado temporal', () => {
  it('al terminar una tarea no queda nada suyo en memoria ni su contexto en disco', async () => {
    const provider = guion(() => ({ content: 'Hecho según project://casa-demo/a.ino.' }));
    const { runtime, orchestrator, directorio } = await montar(provider);
    const t = await runtime.createTask(tarea('software_engineer', 'Revisa a.ino', { requiresEvidence: true }));
    orchestrator.attachProjectContext(t.id, [{ path: 'a.ino', content: 'void setup(){}\nvoid loop(){}' }], 'arduino-uno');
    expect(new ProjectContextStore(directorio).list()).toEqual([t.id]);
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(t.id)?.state).toBe('COMPLETED');
    const estado = orchestrator.internalState();
    for (const [clave, valor] of Object.entries(estado)) expect(valor, clave).toBe(0);
    expect(new ProjectContextStore(directorio).list()).toEqual([]);
  });
});

// ── Persistencia y recuperación ──────────────────────────────────────────────

describe('contexto del proyecto persistido', () => {
  it('sobrevive a un reinicio del runtime', async () => {
    const d = await dir();
    const a = new ProjectContextStore(d);
    a.set('11111111-1111-4111-8111-111111111111', { boardId: 'esp32-devkit', files: [{ path: 'main.cpp', content: 'int x;' }] });
    const b = new ProjectContextStore(d);
    expect(b.get('11111111-1111-4111-8111-111111111111')).toEqual({ boardId: 'esp32-devkit', files: [{ path: 'main.cpp', content: 'int x;' }] });
  });
});

describe('reanudación tras reinicio', () => {
  async function interrumpida() {
    const d = await dir();
    const r = await AgentRuntime.open(d);
    const t = await r.createTask(tarea('structural_engineer', 'calcula algo'));
    await r.transitionTask(t.id, 'IN_PROGRESS', { actor: 'system', expectedState: 'PENDING' });
    await r.close();
    return { d, id: t.id };
  }

  it('por omisión, una tarea IN_PROGRESS se vuelve a encolar y termina', async () => {
    const { d, id } = await interrumpida();
    const { runtime, orchestrator } = await montar(guion(() => ({ content: 'Hecho.' })), {}, d);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(id)?.state).toBe('COMPLETED');
    expect(runtime.listEvents({ taskId: id }).some((e) => e.type === 'runtime.error' && e.payload.code === 'RUNTIME_RESTARTED')).toBe(true);
  });

  it('en modo manual queda esperando supervisión humana', async () => {
    const { d, id } = await interrumpida();
    const { runtime, orchestrator } = await montar(guion(() => ({ content: 'Hecho.' })), { resumeOnStart: 'manual' }, d);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(id)).toMatchObject({ state: 'WAITING_FOR_HUMAN', error: { code: 'RUNTIME_RESTARTED' } });
  });
});

// ── Fallos de Ollama ─────────────────────────────────────────────────────────

describe('fallos del proveedor', () => {
  it('clasifica qué errores son transitorios', () => {
    expect(isTransientProviderError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))).toBe(true);
    expect(isTransientProviderError(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe(true);
    expect(isTransientProviderError(Object.assign(new Error('Ollama 503'), { transient: true }))).toBe(true);
    expect(isTransientProviderError(Object.assign(new Error('model not found'), { transient: false }))).toBe(false);
    expect(isTransientProviderError(new Error('JSON inválido'))).toBe(false);
  });

  it('reintenta con espera un fallo transitorio y deja constancia', async () => {
    let fallos = 0;
    const provider = guion(() => {
      if (fallos < 2) { fallos += 1; throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } }); }
      return { content: 'Hecho.' };
    });
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('structural_engineer', 'x'));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(t.id)?.state).toBe('COMPLETED');
    expect(runtime.listEvents({ taskId: t.id }).filter((e) => e.type === 'agent.provider_retry')).toHaveLength(2);
  });

  it('agotados los reintentos, pasa a supervisión humana con código PROVIDER_FAILED', async () => {
    const provider = guion(() => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('structural_engineer', 'x', { budget: { maxRetries: 1 } }));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(t.id)).toMatchObject({ state: 'WAITING_FOR_HUMAN', error: { code: 'PROVIDER_FAILED' } });
    expect(runtime.listEvents({ taskId: t.id }).filter((e) => e.type === 'agent.provider_retry')).toHaveLength(1);
  });

  it('un error no transitorio no se reintenta', async () => {
    const provider = guion(() => { throw Object.assign(new Error('Petición inválida'), { transient: false }); });
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('structural_engineer', 'x'));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(t.id)?.state).toBe('WAITING_FOR_HUMAN');
    expect(runtime.listEvents({ taskId: t.id }).some((e) => e.type === 'agent.provider_retry')).toBe(false);
  });

  it('si Ollama arranca tarde, espera a que esté disponible', async () => {
    let consultas = 0;
    const provider = guion(() => ({ content: 'Hecho.' }), {
      status: () => (++consultas <= 2 ? { ...DISPONIBLE, available: false, transient: true, reason: 'Ollama no responde.' } : DISPONIBLE),
    });
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('structural_engineer', 'x'));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(t.id)?.state).toBe('COMPLETED');
  });
});

describe('modelo por agente', () => {
  it('lee la configuración central y descarta lo que coincide con el modelo por omisión', () => {
    expect(readAgentModelConfig({ EMBEDVERSE_OLLAMA_MODEL_STRUCTURAL: 'qwen3:8b', EMBEDVERSE_OLLAMA_MODEL_SOFTWARE: 'qwen2.5-coder:7b' }))
      .toEqual({ defaultModel: 'qwen2.5-coder:7b', perAgent: { structural_engineer: 'qwen3:8b' } });
    expect(() => readAgentModelConfig({ EMBEDVERSE_AGENT_MODELS: '{malo' })).toThrow(/JSON/);
  });

  it('si el modelo del agente no está instalado, usa el de por omisión y lo registra', async () => {
    const porOmision = guion(() => ({ content: 'Hecho.' }), { model: 'base' });
    const propio = guion(() => ({ content: 'no debería llamarse' }), {
      model: 'grande', status: () => ({ provider: 'ollama', model: 'grande', available: false, transient: false, reason: 'Modelo no instalado.' }),
    });
    const { runtime, orchestrator } = await montar(porOmision, { providers: { structural_engineer: propio } });
    expect(orchestrator.models().structural_engineer).toBe('grande');
    const t = await runtime.createTask(tarea('structural_engineer', 'x'));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(t.id)?.result?.model).toBe('base');
    expect(runtime.listEvents({ taskId: t.id }).find((e) => e.type === 'runtime.error')?.payload).toMatchObject({ code: 'MODEL_FALLBACK', from: 'grande', to: 'base' });
    expect(propio.llamadas).toHaveLength(0);
  });
});

// ── Planes ───────────────────────────────────────────────────────────────────

const PLAN = {
  projectId: 'casa-demo', title: 'Frecuencia y muestreo',
  steps: [
    { id: 'frecuencia', agentId: 'structural_engineer' as const, goal: 'Calcula f1.', expectedResult: 'f1 en Hz.', dependsOn: [], requiresEvidence: false },
    { id: 'muestreo', agentId: 'mechatronics_engineer' as const, goal: 'Propón muestreo.', expectedResult: 'fs en Hz.', dependsOn: ['frecuencia'], requiresEvidence: false },
  ],
};

describe('planes con dependencias', () => {
  it('ejecuta los pasos en orden y pasa el informe del anterior al siguiente', async () => {
    const provider = guion((m) => ({ content: agenteDe(m) === 'structural_engineer' ? 'Resumen: f1 = 10.08 Hz.' : 'Resumen: muestrear a 100 Hz.' }));
    const { runtime, orchestrator } = await montar(provider);
    const plan = await orchestrator.createPlan(PLAN);
    await orchestrator.waitForIdle();
    const final = runtime.getPlan(plan.id)!;
    expect(final.state).toBe('COMPLETED');
    const [a, b] = final.steps.map((s) => runtime.getTask(s.taskId!)!);
    expect(b.contextRefs).toContain(`task://${a.id}`);
    const promptB = provider.llamadas.find((m) => agenteDe(m) === 'mechatronics_engineer')![1].content;
    expect(promptB).toMatch(/Resultado del paso previo \(structural_engineer\)/);
    expect(promptB).toContain('10.08 Hz');
    // Solo los especialistas que el plan pide.
    expect(new Set(provider.llamadas.map(agenteDe))).toEqual(new Set(['structural_engineer', 'mechatronics_engineer']));
  });

  it('rechaza ciclos, dependencias inexistentes y agentes desconocidos', async () => {
    const { orchestrator } = await montar(guion(() => ({ content: 'x' })));
    await expect(orchestrator.createPlan({ ...PLAN, steps: [{ ...PLAN.steps[0], dependsOn: ['muestreo'] }, PLAN.steps[1]] })).rejects.toThrow(/ciclo/i);
    await expect(orchestrator.createPlan({ ...PLAN, steps: [{ ...PLAN.steps[0], dependsOn: ['nada'] }] })).rejects.toThrow();
    await expect(orchestrator.createPlan({ ...PLAN, steps: [{ ...PLAN.steps[0], agentId: 'otro' as AgentId }] })).rejects.toThrow();
  });

  it('si un paso queda bloqueado, el plan se bloquea; al cancelarlo, los pendientes se cancelan', async () => {
    const provider = guion(() => { throw new Error('modelo roto'); });
    const { runtime, orchestrator } = await montar(provider);
    const plan = await orchestrator.createPlan(PLAN);
    await orchestrator.waitForIdle();
    expect(runtime.getPlan(plan.id)!.state).toBe('BLOCKED');
    expect(runtime.getPlan(plan.id)!.steps.map((s) => s.state)).toEqual(['BLOCKED', 'WAITING']);
    const cancelado = await orchestrator.cancelPlan(plan.id);
    expect(cancelado.state).toBe('CANCELLED');
    expect(runtime.getPlan(plan.id)!.steps.map((s) => s.state)).toEqual(['CANCELLED', 'CANCELLED']);
    expect(runtime.getTask(cancelado.steps[0].taskId!)?.state).toBe('CANCELLED');
  });

  it('un plan creado antes de un reinicio se reconstruye del registro y continúa', async () => {
    const d = await dir();
    const r = await AgentRuntime.open(d);
    const plan = await r.createPlan(PLAN); // sin coordinador: ningún paso arrancó
    await r.close();
    const { runtime, orchestrator } = await montar(guion(() => ({ content: 'Hecho.' })), {}, d);
    await orchestrator.waitForIdle();
    expect(runtime.getPlan(plan.id)!.state).toBe('COMPLETED');
  });

  it('pasos independientes corren en paralelo si la concurrencia lo permite', async () => {
    let activos = 0;
    let maximo = 0;
    const provider = guion(async () => {
      activos += 1; maximo = Math.max(maximo, activos);
      await coincidir(() => activos >= 2);
      activos -= 1;
      return { content: 'Hecho.' };
    });
    const { runtime, orchestrator } = await montar(provider, { maxConcurrent: 2 });
    const plan = await orchestrator.createPlan({ ...PLAN, steps: [PLAN.steps[0], { ...PLAN.steps[1], dependsOn: [] }] });
    await orchestrator.waitForIdle();
    expect(runtime.getPlan(plan.id)!.state).toBe('COMPLETED');
    expect(maximo).toBe(2);
  });
});

// ── Informes ─────────────────────────────────────────────────────────────────

describe('informes estructurados y compactos', () => {
  const largo = [
    'Resumen: la frecuencia fundamental de la viga es f1 = 10.0767 Hz (calc://embedlib/beam_natural_frequency#sha256=abc).',
    'Datos técnicos:',
    '- L = 6 m, E = 200 GPa, I = 8e-6 m4, m = 30 kg/m.',
    'Supuestos:',
    '- Viga simplemente apoyada, sección constante.',
    'Incertidumbres:',
    '- Rigidez real de los apoyos desconocida.',
    'Hallazgos:',
    ...Array.from({ length: 400 }, (_, i) => `- Observación de relleno número ${i} sin datos relevantes para el resultado.`),
  ].join('\n');

  it('separa las secciones del informe', () => {
    const r = structureReport({ taskId: 't1', agentId: 'structural_engineer', specialty: 'x', text: largo, evidenceRefs: [], verification: 'COMPUTATIONAL' });
    expect(r.summary).toContain('10.0767');
    expect(r.technicalData[0]).toContain('L = 6 m');
    expect(r.assumptions).toHaveLength(1);
    expect(r.uncertainties).toHaveLength(1);
    // Lo citado en el texto va a files; evidenceRefs es solo lo que obtuvieron las herramientas.
    expect(r.files.some((x) => x.startsWith('calc://'))).toBe(true);
    expect(r.evidenceRefs).toEqual([]);
  });

  it('el compacto cabe en el límite, conserva los datos críticos y dice cómo leer el resto', () => {
    const r = structureReport({ taskId: 't1', agentId: 'structural_engineer', specialty: 'x', text: largo, evidenceRefs: [], verification: 'COMPUTATIONAL' });
    const c = compactReport(r);
    expect(largo.length).toBeGreaterThan(20_000);
    expect(c.length).toBeLessThanOrEqual(MAX_COMPACT_REPORT_CHARS);
    expect(c).toContain('10.0767');
    expect(c).toContain('200 GPa');
    expect(c).toMatch(/Supuestos/);
    expect(c).toMatch(/team_read_report/);
  });

  it('el informe completo se lee por tramos', () => {
    const t = reportChunk(largo, 0, 1000);
    expect(t).toMatchObject({ from: 0, to: 1000, more: true });
    expect(reportChunk(largo, t.to, 1000).from).toBe(1000);
  });

  it('la tarea padre recibe el informe compacto una sola vez, no el completo dos veces', async () => {
    const provider = guion((m) => {
      // Sin la cita calc:// del texto de ejemplo: en esta tarea no se calculó nada.
      if (agenteDe(m) === 'mechatronics_engineer') return { content: largo.replace(/ \(calc:\/\/[^)]+\)/, '') };
      const recibido = m.some((x) => x.content.includes('Respuesta del agente mechatronics_engineer'));
      return recibido
        ? { content: 'Resumen: integro la respuesta del compañero en mi parte.' }
        : { tool_calls: [{ function: { name: 'team_delegate_task', arguments: { agentId: 'mechatronics_engineer', goal: 'Analiza la viga.', expectedResult: 'Informe.' } } }] };
    });
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('structural_engineer', 'Coordina.', { requiredDelegations: ['mechatronics_engineer'] }));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(t.id)?.state).toBe('COMPLETED');
    const respuesta = runtime.listMessages({ taskId: t.id }).find((x) => x.requestType === 'delegation.response')!;
    expect(respuesta.description.length).toBeLessThanOrEqual(MAX_COMPACT_REPORT_CHARS);
    expect(JSON.stringify(respuesta.technicalContext).length).toBeLessThan(400);
    expect(respuesta.technicalContext.fullReportChars).toBe(Math.min(largo.length, 14_000));
  });
});

// ── Memoria ──────────────────────────────────────────────────────────────────

describe('niveles de verificación de la memoria', () => {
  const BASE = { category: 'component' as const, subject: 'MPU6050', content: 'Acelerómetro y giroscopio de 6 ejes, I2C, 3–3.6 V.', sourceRefs: ['catalog://sensor-mpu6050#sha256=1'], createdBy: 'mechatronics_engineer' as const };

  it('SOURCE_VERIFIED exige una fuente obtenida en la tarea; COMPUTATIONAL, un cálculo', async () => {
    const k = await KnowledgeStore.open(await dir());
    await expect(k.record({ ...BASE, verificationLevel: 'SOURCE_VERIFIED' })).rejects.toThrow();
    const ok = await k.record({ ...BASE, verificationLevel: 'SOURCE_VERIFIED' }, new Set(BASE.sourceRefs));
    expect(ok.verificationLevel).toBe('SOURCE_VERIFIED');
    await expect(k.record({ ...BASE, subject: 'f1 viga', sourceRefs: ['calc://embedlib/x#sha256=2'], verificationLevel: 'COMPUTATIONAL' })).rejects.toThrow(/calc/);
    const c = await k.record({ ...BASE, subject: 'f1 viga', sourceRefs: ['calc://embedlib/x#sha256=2'], verificationLevel: 'COMPUTATIONAL' }, new Set(['calc://embedlib/x#sha256=2']));
    expect(c.verificationLevel).toBe('COMPUTATIONAL');
  });

  it('un COMPUTATIONAL antiguo sin cálculo cuenta como fuente o como hipótesis', () => {
    const base = { ...BASE, schemaVersion: 1 as const, id: 'x', projectId: undefined, version: 1, createdAt: '', hash: '', previousHash: '' };
    expect(effectiveLevel({ ...base, verificationLevel: 'COMPUTATIONAL', sourceRefs: ['workspace://a.ts'] } as never)).toBe('SOURCE_VERIFIED');
    expect(effectiveLevel({ ...base, verificationLevel: 'COMPUTATIONAL', sourceRefs: ['task://y'] } as never)).toBe('UNVERIFIED');
  });

  it('no duplica lo idéntico y obliga a versionar una contradicción', async () => {
    const k = await KnowledgeStore.open(await dir());
    const a = await k.record(BASE);
    const b = await k.record({ ...BASE, content: '  Acelerómetro y giroscopio de 6 ejes, I2C, 3–3.6 V. ' });
    expect(b.duplicateOf).toBe(a.id);
    expect(k.size).toBe(1);
    await expect(k.record({ ...BASE, content: 'Sensor de humedad.' })).rejects.toThrow(/supersedes/);
  });

  it('un agente no puede corregir lo que una persona revisó; la revisión y la retirada quedan auditadas', async () => {
    const runtime = await AgentRuntime.open(await dir());
    abiertos.push(runtime);
    const a = await runtime.recordKnowledge(null, BASE);
    const revisado = await runtime.reviewKnowledge(a.id, { verificationLevel: 'HUMAN_REVIEWED', verifiedBy: 'Ing. responsable', note: 'Contrastado con la hoja de datos.' });
    expect(revisado).toMatchObject({ verificationLevel: 'HUMAN_REVIEWED', version: 2, createdBy: 'human' });
    await expect(runtime.recordKnowledge(null, { ...BASE, content: 'Otra cosa.', supersedes: revisado.id })).rejects.toThrow();
    const retirado = await runtime.retractKnowledge(revisado.id, { by: 'Ing. responsable', reason: 'Referencia equivocada.' });
    expect(retirado.retracted).toBe(true);
    expect(runtime.knowledge.search({ query: 'MPU6050' })).toHaveLength(0);
    expect(runtime.knowledge.history(a.id)).toHaveLength(3);
    expect(runtime.listEvents().filter((e) => e.type === 'knowledge.reviewed').map((e) => e.payload.action)).toEqual(['review', 'retract']);
  });

  it('una hipótesis UNVERIFIED no se inyecta como hecho en el prompt; una verificada sí', async () => {
    const provider = guion(() => ({ content: 'Hecho.' }));
    const { runtime, orchestrator } = await montar(provider);
    await runtime.recordKnowledge(null, { ...BASE, projectId: 'casa-demo', subject: 'MPU6050 falso', content: 'El MPU6050 mide humedad relativa.' });
    await runtime.recordKnowledge(null, { ...BASE, projectId: 'casa-demo', subject: 'DHT22', content: 'El DHT22 mide temperatura y humedad.', sourceRefs: ['catalog://dht22#sha256=3'], createdBy: 'human', verificationLevel: 'HUMAN_REVIEWED', verifiedBy: 'Ing.' });
    const t = await runtime.createTask(tarea('mechatronics_engineer', '¿Qué mide el MPU6050 y qué mide el DHT22?'));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    const prompt = provider.llamadas[0][1].content;
    expect(prompt).not.toContain('humedad relativa');
    expect(prompt).toContain('El DHT22 mide temperatura y humedad');
  });
});

// ── Unidades y herramientas de dominio ──────────────────────────────────────

describe('unidades', () => {
  it('convierte dentro de la misma magnitud', () => {
    expect(convertUnits(10, 'kN', 'N').value).toBe(10_000);
    expect(convertUnits(200, 'GPa', 'Pa').value).toBe(2e11);
    expect(convertUnits(8_000, 'cm4', 'm4').value).toBeCloseTo(8e-5, 12);
    expect(convertUnits(25, '°C', 'K').value).toBeCloseTo(298.15, 10);
    expect(convertUnits(1, 'g', 'm/s2').value).toBeCloseTo(9.80665, 10);
  });
  it('rechaza unidades de magnitudes distintas o desconocidas', () => {
    expect(() => convertUnits(1, 'kN', 'MPa')).toThrow(/incompatibles/);
    expect(() => convertUnits(1, 'furlong', 'm')).toThrow(/no reconocida/);
  });
});

describe('herramientas de dominio por especialista', () => {
  const respuestas: { file: string; args: string[]; input?: string }[] = [];
  const falso = (salida: Partial<{ code: number; stdout: string; stderr: string }>): CommandRunner => async (file, args, options) => {
    respuestas.push({ file, args, input: options.input });
    return { code: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1, ...salida };
  };

  it('cada agente solo ve sus herramientas', () => {
    const tools = new WorkspaceToolRegistry(process.cwd(), { runner: falso({}) });
    expect(tools.functionNamesForAgent('structural_engineer')).toEqual(expect.arrayContaining(['structural_calculate', 'unit_convert']));
    expect(tools.functionNamesForAgent('structural_engineer')).not.toContain('software_typecheck');
    expect(tools.functionNamesForAgent('mechatronics_engineer')).toEqual(expect.arrayContaining(['components_lookup', 'electrical_check_compatibility', 'electronics_calculate']));
    expect(tools.functionNamesForAgent('software_engineer')).toEqual(expect.arrayContaining(['software_typecheck', 'software_run_tests', 'software_git_inspect']));
    expect(tools.functionNamesForAgent('software_engineer')).not.toContain('structural_calculate');
  });

  it('structural_calculate devuelve el cálculo de embedlib como evidencia de tipo cálculo', async () => {
    const salida = JSON.stringify({ function: 'stress', module: 'embedlib.calc.structures', result: { value: 5e6, unit: 'Pa', warnings: [], reference: 'σ = F/A' } });
    const tools = new WorkspaceToolRegistry(process.cwd(), { runner: falso({ stdout: salida }) });
    const e = await tools.execute('structural_engineer', 'structural.calculate', { function: 'stress', inputs: { force_n: 10_000, area_m2: 0.002 } });
    expect(e.kind).toBe('computation');
    expect(e.evidenceRefs[0]).toMatch(/^calc:\/\/embedlib\/stress#sha256=/);
    expect(JSON.parse(respuestas.at(-1)!.input!)).toEqual({ function: 'stress', inputs: { force_n: 10_000, area_m2: 0.002 } });
    await expect(tools.execute('structural_engineer', 'structural.calculate', { function: 'eval', inputs: {} })).rejects.toThrow(/no disponible/);
    await expect(tools.execute('software_engineer', 'structural.calculate', { function: 'stress', inputs: {} })).rejects.toThrow();
  });

  it('un error de embedlib llega al agente como error, no como resultado', async () => {
    const tools = new WorkspaceToolRegistry(process.cwd(), { runner: falso({ stdout: JSON.stringify({ error: 'ValueError: span_m debe ser positivo' }) }) });
    await expect(tools.execute('structural_engineer', 'structural.calculate', { function: 'stress', inputs: { force_n: 1, area_m2: 0 } })).rejects.toThrow(/ValueError/);
  });

  it('software_typecheck interpreta la salida de tsc', async () => {
    const tsc = "tests/agent-team/banco/fixtures/lectura-sensor.ts(17,3): error TS2322: Type 'string' is not assignable to type 'number'.\n";
    expect(parseTscOutput(tsc)).toEqual([{ archivo: 'tests/agent-team/banco/fixtures/lectura-sensor.ts', linea: 17, columna: 3, codigo: 'TS2322', mensaje: "Type 'string' is not assignable to type 'number'." }]);
    const tools = new WorkspaceToolRegistry(process.cwd(), { runner: falso({ code: 2, stdout: tsc }) });
    const e = await tools.execute('software_engineer', 'software.typecheck', { project: 'tests/agent-team/banco/fixtures/tsconfig.json' });
    expect(e.kind).toBe('verification');
    expect(e.text).toContain('TS2322');
    await expect(tools.execute('software_engineer', 'software.typecheck', { project: '../fuera/tsconfig.json' })).rejects.toThrow();
  });

  it('la compatibilidad eléctrica usa el catálogo: MPU6050 a 5 V con el Uno no es compatible', async () => {
    const tools = new WorkspaceToolRegistry(process.cwd(), { runner: falso({}) });
    const e = await tools.execute('mechatronics_engineer', 'electrical.check_compatibility', { board: 'Arduino Uno', components: ['MPU6050'] });
    const r = JSON.parse(e.text) as { resultados: { componente: string; veredicto: string; problemas: string[] }[] };
    expect(r.resultados[0].veredicto).toBe('INCOMPATIBLE');
    expect(r.resultados[0].problemas.join(' ')).toMatch(/3\.6 V/);
    expect(e.evidenceRefs.some((x) => x.startsWith('catalog://'))).toBe(true);
    // Alimentado a 3,3 V la alimentación ya cuadra, pero la lógica del Uno sigue siendo de 5 V.
    const a33 = await tools.execute('mechatronics_engineer', 'electrical.check_compatibility', { board: 'Arduino Uno', components: ['MPU6050'], supplyVoltage: 3.3 });
    const p33 = JSON.parse(a33.text).resultados[0].problemas.join(' ') as string;
    expect(p33).not.toMatch(/Alimentación/);
    expect(p33).toMatch(/adaptación de niveles/);
  });

  it('components_lookup no inventa: un componente fuera del catálogo se declara como tal', async () => {
    const tools = new WorkspaceToolRegistry(process.cwd(), { runner: falso({}) });
    const e = await tools.execute('mechatronics_engineer', 'components.lookup', { query: 'BME999' });
    expect(JSON.parse(e.text)).toMatchObject({ encontrados: 0 });
    expect(e.text).toMatch(/hoja de datos/);
  });
});

// ── Validaciones de cierre por especialidad ─────────────────────────────────

describe('cierre con números o componentes sin verificar', () => {
  it('un número con unidad sin cálculo provoca un recordatorio (una sola vez)', async () => {
    const provider = guion(() => ({ content: 'Resumen: f1 = 10 Hz.' }));
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('structural_engineer', 'Frecuencia de la viga.'));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(t.id)?.state).toBe('COMPLETED');
    expect(provider.llamadas).toHaveLength(2);
    expect(provider.llamadas[1].at(-1)?.content).toMatch(/structural_calculate/);
  });

  it('nombrar un componente del catálogo sin consultarlo provoca un recordatorio', async () => {
    const provider = guion(() => ({ content: 'Resumen: el MPU6050 mide humedad.' }));
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('mechatronics_engineer', '¿Qué mide?'));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(provider.llamadas[1].at(-1)?.content).toMatch(/components_lookup.*MPU6050/);
  });
});

describe('evidencia previa del especialista', () => {
  it('si el objetivo nombra un componente del catálogo, el mecatrónico recibe su ficha (no una búsqueda global)', async () => {
    const provider = guion(() => ({ content: 'Resumen: MPU6050 de TDK InvenSense, 3–3.6 V, I2C. Referencias: workspace://src/domain/catalog.ts' }));
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('mechatronics_engineer', 'Consulta el MPU6050 en el catálogo.', { requiresEvidence: true }));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    const previas = runtime.listEvents({ taskId: t.id }).filter((e) => e.type === 'tool.requested' && e.payload.source === 'evidence_preflight');
    expect(previas.map((e) => e.payload.toolId)).toEqual(['components.lookup']);
    expect(provider.llamadas[0].at(-1)?.content).toMatch(/catalog:\/\//);
    expect(runtime.getTask(t.id)?.state).toBe('COMPLETED');
  });

  it('si nombra una placa y un componente, la evidencia previa es la comprobación de compatibilidad', async () => {
    const provider = guion(() => ({ content: 'Resumen: no es compatible a 5 V (check://electrical).' }));
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('mechatronics_engineer', '¿Puedo alimentar el MPU6050 desde el pin de 5 V de un Arduino Uno R3?', { requiresEvidence: true }));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    const previa = runtime.listEvents({ taskId: t.id }).find((e) => e.type === 'tool.requested' && e.payload.source === 'evidence_preflight');
    expect(previa?.payload).toMatchObject({ toolId: 'electrical.check_compatibility', arguments: { board: 'board-arduino-uno-r3' } });
    expect(provider.llamadas[0].at(-1)?.content).toMatch(/INCOMPATIBLE/);
  });

  it('el estructural, que no tiene catálogo, sigue con la búsqueda en el repositorio', async () => {
    const { runtime, orchestrator } = await montar(guion(() => ({ content: 'Hecho (workspace://x).' })));
    const t = await runtime.createTask(tarea('structural_engineer', 'Busca MPU6050 en la documentación.', { requiresEvidence: true }));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    const previas = runtime.listEvents({ taskId: t.id }).filter((e) => e.type === 'tool.requested' && e.payload.source === 'evidence_preflight');
    expect(previas.map((e) => e.payload.toolId)).toEqual(['workspace.search']);
  });
});

describe('nombre del modelo en Ollama', () => {
  it('«llama3.2» encuentra «llama3.2:latest» y una etiqueta distinta no cuenta', async () => {
    const { OllamaProvider } = await import('./providers/ollama.js');
    const fetcher = (async () => new Response(JSON.stringify({ models: [{ name: 'llama3.2:latest' }, { name: 'qwen2.5-coder:7b' }] }), { status: 200 })) as typeof fetch;
    expect((await new OllamaProvider({ model: 'llama3.2', fetcher }).status()).available).toBe(true);
    expect((await new OllamaProvider({ model: 'qwen2.5-coder:7b', fetcher }).status()).available).toBe(true);
    expect((await new OllamaProvider({ model: 'qwen2.5-coder:14b', fetcher }).status()).available).toBe(false);
  });
});

describe('muestreo de señales', () => {
  it('f1 = 10,0767 Hz: Nyquist > 20,153 Hz, FFT ≥ 25,80 Hz, recomendada ≈ 100,8 Hz', () => {
    const r = planMuestreo(10.0767);
    expect(r.minimaNyquistHz.valor).toBeCloseTo(20.1534, 3);
    expect(r.minimaFftHz.valor).toBeCloseTo(25.7964, 3);
    expect(r.recomendadaHz.valor).toBeCloseTo(100.767, 2);
  });
  it('elige la menor tasa del sensor que alcanza la recomendada, o dice que no hay', () => {
    expect(planMuestreo(10, { tasasSensorHz: [4000, 125, 62.5, 250] }).tasaDelSensorHz).toBe(125);
    expect(planMuestreo(1000, { tasasSensorHz: [125, 250] }).tasaDelSensorHz).toBeNull();
  });
  it('rechaza entradas sin sentido', () => {
    expect(() => planMuestreo(0)).toThrow();
    expect(() => planMuestreo(10, { factor: 1.5 })).toThrow();
  });
  it('está disponible para estructural y mecatrónica como cálculo', async () => {
    const tools = new WorkspaceToolRegistry(process.cwd());
    expect(tools.functionNamesForAgent('mechatronics_engineer')).toContain('signal_sampling_plan');
    expect(tools.functionNamesForAgent('software_engineer')).not.toContain('signal_sampling_plan');
    const e = await tools.execute('mechatronics_engineer', 'signal.sampling_plan', { maxFrequencyHz: 10.0767 });
    expect(e.kind).toBe('computation');
    expect(e.evidenceRefs[0]).toMatch(/^calc:\/\/sampling#sha256=/);
  });
});

describe('evidencia previa: bibliotecas y término de búsqueda', () => {
  it('si pregunta por una biblioteca, el de software recibe su entrada del lock', async () => {
    const provider = guion(() => ({ content: 'Resumen: 2.2.2, BSD-3-Clause (workspace://server/bibliotecas.lock.json).' }));
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('software_engineer', 'En server/bibliotecas.lock.json, ¿qué versión y qué licencia tiene la biblioteca "Adafruit SHT31 Library"?', { requiresEvidence: true }));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    const previas = runtime.listEvents({ taskId: t.id }).filter((e) => e.type === 'tool.requested' && e.payload.source === 'evidence_preflight');
    expect(previas[0]?.payload).toMatchObject({ toolId: 'firmware.library_lookup', arguments: { name: 'Adafruit SHT31 Library' } });
    expect(provider.llamadas[0].at(-1)?.content).toContain('2.2.2');
  });

  it('sin comillas ni identificador técnico, busca el nombre propio a mitad de frase', async () => {
    const { runtime, orchestrator } = await montar(guion(() => ({ content: 'Hecho (workspace://x).' })));
    const t = await runtime.createTask(tarea('software_engineer', 'Un usuario quiere usar otro modelo de Ollama sin cambiar el código.', { requiresEvidence: true }));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    const previa = runtime.listEvents({ taskId: t.id }).find((e) => e.type === 'tool.requested' && e.payload.source === 'evidence_preflight');
    expect(previa?.payload.arguments).toEqual({ query: 'Ollama' });
  });
});

describe('fecha límite explícita', () => {
  const pronto = (ms: number) => new Date(Date.now() + ms).toISOString();

  it('una tarea cuya fecha límite pasó en la cola falla sin llamar al modelo', async () => {
    const provider = guion(() => ({ content: 'Hecho.' }));
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('structural_engineer', 'x', { deadlineAt: pronto(40) }));
    expect(t.deadlineExplicit).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(t.id)).toMatchObject({ state: 'FAILED', error: { code: 'DEADLINE_EXCEEDED' } });
    expect(provider.llamadas).toHaveLength(0);
  });

  it('si vence durante la ejecución, se interrumpe y falla', async () => {
    const provider = guion(async () => { await new Promise((r) => setTimeout(r, 2_000)); return { content: 'tarde' }; });
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('structural_engineer', 'x', { deadlineAt: pronto(300) }));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(t.id)).toMatchObject({ state: 'FAILED', error: { code: 'DEADLINE_EXCEEDED' } });
  });

  it('la fecha calculada por omisión es orientativa: no hace fallar a una tarea que esperó en cola', async () => {
    const { runtime } = await montar(guion(() => ({ content: 'Hecho.' })));
    const t = await runtime.createTask(tarea('structural_engineer', 'x'));
    expect(t.deadlineExplicit).toBeUndefined();
  });
});

describe('referencias inventadas', () => {
  const REAL = 'calc://embedlib/beam_natural_frequency#sha256=8c35a688cb6b0c72';
  it('detecta una cita que ninguna herramienta devolvió y acepta las reales', () => {
    expect(referenciasInventadas(`f1 = 12,5 Hz (calc://structural_calculate/beam_natural_frequency#sha256=1234567890abcdef).`, [REAL])).toHaveLength(1);
    expect(referenciasInventadas(`f1 = 10,08 Hz (${REAL}).`, [REAL])).toEqual([]);
    // Mismo cálculo con hash cambiado: también es inventada.
    expect(referenciasInventadas('calc://embedlib/beam_natural_frequency#sha256=ffff', [REAL])).toHaveLength(1);
    // Sin hash basta la ruta; con número de línea, también.
    expect(referenciasInventadas('Ver workspace://server/bibliotecas.lock.json.', ['workspace://server/bibliotecas.lock.json#L304'])).toEqual([]);
    expect(referenciasInventadas('Ver workspace://server/otro.json', ['workspace://server/bibliotecas.lock.json#L304'])).toEqual(['workspace://server/otro.json']);
    // URL web inventada (caso SW-01 del banco) frente a una que sí devolvió una herramienta.
    expect(referenciasInventadas('Fuente: https://github.com/your-repo/scripts/enlazar-windows.sh', [])).toHaveLength(1);
    expect(referenciasInventadas('Hoja de datos: https://invensense.tdk.com/mpu-6000/.', ['https://invensense.tdk.com/mpu-6000/'])).toEqual([]);
  });

  it('el orquestador no cierra una tarea que cita un cálculo inventado (caso PLAN-01 del banco)', async () => {
    const provider = guion(() => ({ content: 'Resumen: f1 = 12.5 Hz. Referencias: calc://structural_calculate/beam_natural_frequency#sha256=1234567890abcdef' }));
    const { runtime, orchestrator } = await montar(provider);
    const t = await runtime.createTask(tarea('structural_engineer', 'Calcula f1 de la viga.'));
    orchestrator.enqueue(t.id);
    await orchestrator.waitForIdle();
    expect(runtime.getTask(t.id)?.state).toBe('WAITING_FOR_HUMAN');
    const razones = runtime.listEvents({ taskId: t.id }).filter((e) => e.type === 'agent.invalid_response').map((e) => String(e.payload.reason));
    expect(razones[0]).toMatch(/no devolvió ninguna herramienta/);
  });
});

describe('orden de la búsqueda', () => {
  it('código antes que configuración, pruebas y documentación', async () => {
    const { rangoBusqueda } = await import('./tools.js');
    const rutas = ['AGENT_TEAM_ARCHITECTURE.md', 'tests/agent-team/banco.test.mjs', 'package.json', 'server/agentTeam/modelConfig.ts', 'server/agentTeam/x.test.ts'];
    expect([...rutas].sort((a, b) => rangoBusqueda(a) - rangoBusqueda(b))).toEqual([
      'server/agentTeam/modelConfig.ts', 'package.json', 'tests/agent-team/banco.test.mjs', 'server/agentTeam/x.test.ts', 'AGENT_TEAM_ARCHITECTURE.md',
    ]);
  });

  it('en el repositorio real, EMBEDVERSE_OLLAMA_MODEL aparece primero en código, no en un .md', async () => {
    const { WorkspaceToolRegistry: AgentToolRegistry } = await import('./tools.js');
    const reg = new AgentToolRegistry(process.cwd(), { domainTools: false });
    const ev = await reg.execute('software_engineer', 'workspace.search', { query: 'EMBEDVERSE_OLLAMA_MODEL' });
    const primero = JSON.parse(ev.text).matches[0].path as string;
    expect(primero).toMatch(/\.(?:ts|mjs|js)$/);
  });
});
