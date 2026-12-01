/** Endpoints de planes, revisión humana de la memoria y campos explícitos de tarea. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRuntime } from './runtime.js';
import { AgentOrchestrator } from './orchestrator.js';
import { createAgentTeamServer } from './api.js';
import type { AgentModelProvider } from './providers/ollama.js';

const cierres: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cierres.splice(0).reverse()) await c(); });

const provider: AgentModelProvider = {
  name: 'ollama', model: 'guion',
  async status() { return { provider: 'ollama', model: 'guion', available: true }; },
  async chat(input) {
    if (input.format) {
      return { message: { role: 'assistant', content: JSON.stringify({ title: 'Viga', steps: [{ id: 'f1', agentId: 'structural_engineer', goal: 'Calcula f1 con L=6 m.', expectedResult: 'f1 en Hz.', dependsOn: [] }] }) }, promptTokens: 1, completionTokens: 1 };
    }
    return { message: { role: 'assistant', content: 'Hecho.' }, promptTokens: 1, completionTokens: 1 };
  },
};

async function arrancar() {
  const directory = await mkdtemp(join(tmpdir(), 'embedverse-api-planes-'));
  const runtime = await AgentRuntime.open(directory);
  const orchestrator = new AgentOrchestrator({ runtime, workspaceRoot: process.cwd(), provider, retryBaseMs: 1 });
  await orchestrator.start();
  const server = createAgentTeamServer(runtime, { orchestrator });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cierres.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await orchestrator.close();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (ruta: string, cuerpo: unknown) => {
    const r = await fetch(`${base}${ruta}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo) });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  const get = async (ruta: string) => { const r = await fetch(`${base}${ruta}`); return { status: r.status, body: await r.json() as Record<string, any> }; };
  return { runtime, orchestrator, post, get };
}

const PASOS = [
  { id: 'a', agentId: 'structural_engineer', goal: 'Paso A.', expectedResult: 'A.', requiresEvidence: false },
  { id: 'b', agentId: 'mechatronics_engineer', goal: 'Paso B.', expectedResult: 'B.', dependsOn: ['a'], requiresEvidence: false },
];

describe('API de planes', () => {
  it('crea un plan, lo ejecuta y lo devuelve con sus tareas', async () => {
    const { orchestrator, post, get } = await arrancar();
    const creado = await post('/api/agent-team/plans', { projectId: 'casa-demo', title: 'Dos pasos', steps: PASOS });
    expect(creado.status).toBe(201);
    await orchestrator.waitForIdle();
    const leido = await get(`/api/agent-team/plans/${creado.body.plan.id}`);
    expect(leido.body.plan.state).toBe('COMPLETED');
    expect(leido.body.tasks).toHaveLength(2);
    expect((await get('/api/agent-team/plans?projectId=casa-demo')).body.plans).toHaveLength(1);
  });

  it('valida la entrada', async () => {
    const { post } = await arrancar();
    expect((await post('/api/agent-team/plans', { projectId: 'casa-demo', title: 'x', steps: [{ id: 'a', agentId: 'nadie', goal: 'g', expectedResult: 'r' }] })).status).toBe(400);
    expect((await post('/api/agent-team/plans', { projectId: 'casa-demo', title: 'x', steps: [{ ...PASOS[0], dependsOn: ['a'] }] })).status).toBe(400);
  });

  it('cancela un plan', async () => {
    const { runtime, post } = await arrancar();
    const plan = await runtime.createPlan({ projectId: 'casa-demo', title: 'x', steps: PASOS.map((p) => ({ ...p, dependsOn: p.dependsOn ?? [] })) as never });
    const r = await post(`/api/agent-team/plans/${plan.id}/cancel`, { reason: 'Ya no hace falta.' });
    expect(r.status).toBe(200);
    expect(r.body.plan.state).toBe('CANCELLED');
    expect((await post(`/api/agent-team/plans/${plan.id}/cancel`, {})).status).toBe(409);
  });

  it('propone un plan con el modelo sin ejecutarlo', async () => {
    const { runtime, post } = await arrancar();
    const r = await post('/api/agent-team/plans/propose', { projectId: 'casa-demo', goal: 'Frecuencia de una viga de 6 m.' });
    expect(r.status).toBe(200);
    expect(r.body.errors).toEqual([]);
    expect(r.body.proposal.steps[0].agentId).toBe('structural_engineer');
    expect(runtime.listPlans()).toHaveLength(0);
  });
});

describe('API de memoria y tareas', () => {
  it('revisión humana, retirada y filtro por nivel', async () => {
    const { post, get } = await arrancar();
    const nuevo = await post('/api/agent-team/knowledge', { category: 'component', subject: 'MPU6050', content: 'IMU de 6 ejes por I2C.', sourceRefs: ['catalog://sensor-mpu6050'] });
    expect(nuevo.body.record.verificationLevel).toBe('UNVERIFIED');
    expect((await get('/api/agent-team/knowledge?query=MPU6050&minLevel=HUMAN_REVIEWED')).body.records).toHaveLength(0);
    expect((await post(`/api/agent-team/knowledge/${nuevo.body.record.id}/review`, { verificationLevel: 'HUMAN_REVIEWED' })).status).toBe(400);
    const rev = await post(`/api/agent-team/knowledge/${nuevo.body.record.id}/review`, { verificationLevel: 'HUMAN_REVIEWED', verifiedBy: 'Ing. responsable', note: 'Hoja de datos rev. 3.4' });
    expect(rev.status).toBe(201);
    expect(rev.body.record).toMatchObject({ verificationLevel: 'HUMAN_REVIEWED', verifiedBy: 'Ing. responsable', version: 2 });
    expect((await get('/api/agent-team/knowledge?query=MPU6050&minLevel=HUMAN_REVIEWED')).body.records).toHaveLength(1);
    expect((await post(`/api/agent-team/knowledge/${rev.body.record.id}/retract`, { verifiedBy: 'Ing.' })).status).toBe(400);
    expect((await post(`/api/agent-team/knowledge/${rev.body.record.id}/retract`, { verifiedBy: 'Ing.', reason: 'Error de referencia.' })).status).toBe(201);
    expect((await get('/api/agent-team/knowledge?query=MPU6050')).body.records).toHaveLength(0);
  });

  it('acepta requisitos explícitos de tarea y rechaza los mal formados', async () => {
    const { post } = await arrancar();
    const base = { projectId: 'casa-demo', goal: 'x', expectedResult: 'y', assignedAgentId: 'structural_engineer', requiresEvidence: false };
    const ok = await post('/api/agent-team/tasks', { ...base, requiredDelegations: ['mechatronics_engineer'], mustRecordKnowledge: true });
    expect(ok.status).toBe(201);
    expect(ok.body.task).toMatchObject({ requiredDelegations: ['mechatronics_engineer'], mustRecordKnowledge: true });
    expect((await post('/api/agent-team/tasks', { ...base, requiredDelegations: ['nadie'] })).status).toBe(400);
    expect((await post('/api/agent-team/tasks', { ...base, requiredDelegations: ['structural_engineer'] })).status).toBe(400);
  });

  it('informa el modelo de cada agente', async () => {
    const { get } = await arrancar();
    expect((await get('/api/agent-team/provider')).body.models).toEqual({ structural_engineer: 'guion', mechatronics_engineer: 'guion', software_engineer: 'guion' });
  });
});
