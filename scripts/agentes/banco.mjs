#!/usr/bin/env node
/**
 * Banco de evaluación de Agent Team.
 *
 *   node scripts/agentes/banco.mjs [--repo RUTA] [--modelo NOMBRE] [--casos MEC-01,EST-01]
 *                                  [--puerto 5185] [--min-por-caso 20] [--sin-compilar] [--etiqueta texto]
 *   node scripts/agentes/banco.mjs --comparar resultados/A.json resultados/B.json
 *
 * Levanta un runtime AISLADO (puerto y carpeta de datos temporales propios: no toca los
 * datos reales de los agentes), ejecuta los casos de tests/agent-team/banco/casos.json
 * con el Ollama configurado y califica cada uno con criterios deterministas. Guarda el
 * resultado completo en tests/agent-team/resultados/. No descarga modelos ni instala nada.
 *
 * Funciona con versiones del runtime sin planes: un caso de plan usa entonces su variante
 * «legacy» (una tarea que delega), para poder medir la línea base anterior.
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const REPO_BANCO = path.resolve(AQUI, '..', '..');
const TERMINALES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'WAITING_FOR_HUMAN']);

function argumentos(argv) {
  const a = { repo: process.cwd(), puerto: 5185, minPorCaso: 20, compilar: true };
  for (let i = 0; i < argv.length; i += 1) {
    const v = argv[i];
    if (v === '--repo') a.repo = path.resolve(argv[++i]);
    else if (v === '--modelo') a.modelo = argv[++i];
    else if (v === '--casos') a.casos = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (v === '--puerto') a.puerto = Number(argv[++i]);
    else if (v === '--min-por-caso') a.minPorCaso = Number(argv[++i]);
    else if (v === '--sin-compilar') a.compilar = false;
    else if (v === '--etiqueta') a.etiqueta = argv[++i];
    else if (v === '--comparar') a.comparar = [argv[++i], argv[++i]];
    else if (v === '--salida') a.salida = path.resolve(argv[++i]);
    else throw new Error(`Argumento desconocido: ${v}`);
  }
  return a;
}

export function normalizar(texto) {
  return String(texto ?? '').toLocaleLowerCase('es').normalize('NFD').replace(/\p{M}/gu, '');
}

/** Números del texto, admitiendo coma decimal («10,08») y notación científica. */
export function numerosDelTexto(texto) {
  const out = [];
  for (const m of String(texto).matchAll(/-?\d+(?:[.,]\d+)?(?:e-?\d+)?/gi)) {
    const n = Number(m[0].replace(',', '.'));
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

/** Califica un caso. Devuelve { aprobado, fallos[] }. Puro: se prueba sin Ollama. */
export function calificar(caso, { texto, tareas }) {
  const fallos = [];
  const t = normalizar(texto);
  const c = caso.criterios ?? {};
  const raices = tareas.filter((x) => !x.parentTaskId);
  if (c.todasCompletadas) {
    const malas = tareas.filter((x) => x.state !== 'COMPLETED');
    if (!tareas.length || malas.length) fallos.push(`tareas no completadas: ${malas.map((x) => `${x.assignedAgentId}=${x.state}`).join(', ') || 'ninguna tarea'}`);
  } else if (!raices.length || raices.some((x) => x.state !== 'COMPLETED')) {
    fallos.push(`la tarea principal no terminó: ${raices.map((x) => x.state).join(', ') || 'sin tarea'}`);
  }
  for (const grupo of c.debeIncluir ?? []) {
    if (!grupo.some((re) => new RegExp(re, 'i').test(t))) fallos.push(`falta: ${grupo.join(' | ')}`);
  }
  for (const re of c.noDebeIncluir ?? []) {
    const m = t.match(new RegExp(re, 'i'));
    if (m) fallos.push(`afirma lo que no debe: «${m[0]}»`);
  }
  const nums = numerosDelTexto(texto);
  for (const esperado of caso.numeros ?? []) {
    const ok = nums.some((n) => Math.abs(n - esperado.valor) <= Math.abs(esperado.valor) * esperado.tolRel);
    if (!ok) fallos.push(`no aparece ${esperado.valor} (±${(esperado.tolRel * 100).toFixed(1)} %)`);
  }
  return { aprobado: fallos.length === 0, fallos };
}

async function pedir(base, ruta, cuerpo) {
  const r = await fetch(`${base}${ruta}`, cuerpo === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`${ruta} → ${r.status}: ${json.error ?? ''}`), { status: r.status });
  return json;
}

const esperar = (ms) => new Promise((ok) => setTimeout(ok, ms));

function commitDe(repo) {
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(); } catch { return 'sin-git'; }
}

async function ejecutarCaso(base, caso, minPorCaso, conPlanes) {
  const projectId = `banco-${caso.id.toLowerCase()}-${Date.now().toString(36)}`;
  const inicio = Date.now();
  for (const semilla of caso.sembrarMemoria ?? []) {
    await pedir(base, '/api/agent-team/knowledge', { ...semilla, projectId });
  }
  let modo;
  let planId;
  if (caso.plan && conPlanes) {
    modo = 'plan';
    const r = await pedir(base, '/api/agent-team/plans', { projectId, title: caso.plan.titulo, steps: caso.plan.steps });
    planId = r.plan.id;
  } else {
    const t = caso.plan ? caso.legacy : caso.tarea;
    modo = caso.plan ? 'legacy' : 'tarea';
    await pedir(base, '/api/agent-team/tasks', { projectId, ...t });
  }
  const limite = inicio + minPorCaso * 60_000;
  let tareas = [];
  let plan;
  for (;;) {
    await esperar(4_000);
    tareas = (await pedir(base, `/api/agent-team/tasks?projectId=${encodeURIComponent(projectId)}`)).tasks;
    if (planId) plan = (await pedir(base, `/api/agent-team/plans/${planId}`)).plan;
    const planTerminado = !planId || ['COMPLETED', 'FAILED', 'CANCELLED', 'BLOCKED'].includes(plan?.state);
    if (tareas.length && planTerminado && tareas.every((x) => TERMINALES.has(x.state))) break;
    if (Date.now() > limite) { modo += ' (tiempo agotado)'; break; }
  }
  const eventos = (await pedir(base, `/api/agent-team/events?projectId=${encodeURIComponent(projectId)}`)).events;
  const herramientas = [...new Set(eventos.filter((e) => e.type === 'tool.completed').map((e) => e.payload.toolId))];
  const texto = tareas
    .map((x) => [x.result?.summary, x.error?.message].filter(Boolean).join('\n'))
    .join('\n\n');
  const nota = calificar(caso, { texto, tareas });
  return {
    id: caso.id, titulo: caso.titulo, modo, aprobado: nota.aprobado, fallos: nota.fallos,
    segundos: Math.round((Date.now() - inicio) / 1000),
    herramientas,
    usoHerramientaEsperada: (caso.herramientasEsperadas ?? []).some((h) => herramientas.includes(h)),
    tokens: tareas.reduce((s, x) => s + (Number(x.result?.tokens) || 0), 0),
    tareas: tareas.map((x) => ({
      id: x.id, agente: x.assignedAgentId, estado: x.state, padre: x.parentTaskId ?? null,
      turnos: x.result?.turns ?? null, herramientas: x.result?.toolCalls ?? null, tokens: x.result?.tokens ?? null,
      resumen: x.result?.summary ?? null, error: x.error ?? null,
    })),
    ...(plan ? { plan: { estado: plan.state, pasos: plan.steps?.map((s) => ({ id: s.id, estado: s.state, tarea: s.taskId ?? null })) } } : {}),
  };
}

function tabla(r) {
  const filas = r.resultados.map((x) => `| ${x.id} | ${x.aprobado ? 'APROBADO' : 'falla'} | ${x.modo} | ${x.segundos} s | ${x.usoHerramientaEsperada ? 'sí' : 'no'} | ${x.fallos.join('; ').replace(/\|/g, '/') || '—'} |`);
  return [
    `Banco Agent Team · ${r.commit} · ${r.modelo} · ${r.fecha}${r.etiqueta ? ` · ${r.etiqueta}` : ''}`,
    `Aprobados: ${r.aprobados}/${r.resultados.length} · tiempo total ${Math.round(r.segundosTotales / 60)} min`,
    '',
    '| Caso | Resultado | Modo | Tiempo | Herramienta esperada | Fallos |',
    '|---|---|---|---|---|---|',
    ...filas,
  ].join('\n');
}

function comparar(a, b) {
  const A = JSON.parse(readFileSync(a, 'utf8'));
  const B = JSON.parse(readFileSync(b, 'utf8'));
  const ids = [...new Set([...A.resultados, ...B.resultados].map((x) => x.id))];
  const fila = (id) => {
    const x = A.resultados.find((r) => r.id === id);
    const y = B.resultados.find((r) => r.id === id);
    const s = (r) => (r ? `${r.aprobado ? 'APROBADO' : 'falla'} (${r.segundos} s)` : '—');
    return `| ${id} | ${s(x)} | ${s(y)} |`;
  };
  console.log(`| Caso | ${A.commit} ${A.modelo} | ${B.commit} ${B.modelo} |\n|---|---|---|\n${ids.map(fila).join('\n')}\n| Total | ${A.aprobados}/${A.resultados.length} | ${B.aprobados}/${B.resultados.length} |`);
}

async function principal() {
  const a = argumentos(process.argv.slice(2));
  if (a.comparar) { comparar(...a.comparar); return; }
  const { casos } = JSON.parse(readFileSync(path.join(REPO_BANCO, 'tests/agent-team/banco/casos.json'), 'utf8'));
  const elegidos = a.casos ? casos.filter((c) => a.casos.includes(c.id)) : casos;
  if (!elegidos.length) throw new Error('Ningún caso coincide con --casos.');
  if (a.compilar) {
    execFileSync(process.execPath, [path.join(a.repo, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.agent-runtime.json'], { cwd: a.repo, stdio: 'inherit' });
  }
  const datos = mkdtempSync(path.join(tmpdir(), 'embedverse-banco-'));
  const base = `http://127.0.0.1:${a.puerto}`;
  const env = { ...process.env, EMBEDVERSE_AGENT_PORT: String(a.puerto), EMBEDVERSE_DATA_DIR: datos };
  if (a.modelo) env.EMBEDVERSE_OLLAMA_MODEL = a.modelo;
  const runtime = spawn(process.execPath, [path.join(a.repo, '.agent-runtime/server/agentTeam/main.js')], { cwd: a.repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  runtime.stdout.on('data', (d) => { log += d; });
  runtime.stderr.on('data', (d) => { log += d; });
  const cerrar = () => { if (runtime.exitCode === null) runtime.kill('SIGTERM'); };
  process.once('SIGINT', () => { cerrar(); process.exit(130); });
  try {
    let salud;
    for (let i = 0; i < 60 && !salud; i += 1) {
      await esperar(1_000);
      salud = await pedir(base, '/health').catch(() => undefined);
      if (runtime.exitCode !== null) throw new Error(`El runtime terminó al arrancar:\n${log}`);
    }
    if (!salud) throw new Error(`El runtime no respondió en ${base}.\n${log}`);
    if (!salud.provider?.available) throw new Error(`Ollama no disponible: ${salud.provider?.reason ?? 'sin detalle'}`);
    const conPlanes = await pedir(base, '/api/agent-team/plans').then(() => true, () => false);
    const modelo = salud.provider.model;
    console.log(`Runtime ${commitDe(a.repo)} en ${base} · modelo ${modelo} · planes: ${conPlanes ? 'sí' : 'no (variante legacy)'}`);
    const resultados = [];
    const t0 = Date.now();
    for (const caso of elegidos) {
      process.stdout.write(`${caso.id} … `);
      const r = await ejecutarCaso(base, caso, a.minPorCaso, conPlanes).catch((error) => ({
        id: caso.id, titulo: caso.titulo, modo: 'error', aprobado: false, fallos: [String(error.message ?? error)], segundos: 0, herramientas: [], usoHerramientaEsperada: false, tareas: [],
      }));
      console.log(`${r.aprobado ? 'APROBADO' : 'falla'} (${r.segundos} s)${r.fallos.length ? ` — ${r.fallos.join('; ')}` : ''}`);
      resultados.push(r);
    }
    const informe = {
      fecha: new Date().toISOString(), commit: commitDe(a.repo), modelo, etiqueta: a.etiqueta ?? null,
      equipo: `${process.platform} ${process.arch}`, conPlanes,
      aprobados: resultados.filter((r) => r.aprobado).length, segundosTotales: Math.round((Date.now() - t0) / 1000),
      resultados,
    };
    const dir = path.join(REPO_BANCO, 'tests/agent-team/resultados');
    mkdirSync(dir, { recursive: true });
    const archivo = a.salida ?? path.join(dir, `${informe.fecha.slice(0, 16).replace(/[-:T]/g, '')}-${informe.commit}-${modelo.replace(/[^a-z0-9.]+/gi, '_')}.json`);
    writeFileSync(archivo, `${JSON.stringify(informe, null, 2)}\n`);
    console.log(`\n${tabla(informe)}\n\nResultado completo: ${archivo}`);
  } finally {
    cerrar();
    await esperar(500);
    if (existsSync(datos)) rmSync(datos, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  principal().catch((error) => { console.error(error.message ?? error); process.exitCode = 1; });
}
