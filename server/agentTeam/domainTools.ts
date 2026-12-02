/**
 * Herramientas propias de cada especialista.
 *
 * Antes los tres agentes tenían exactamente las mismas herramientas (leer y buscar en
 * el repositorio) y la «especialidad» era una frase del prompt. Aquí cada uno recibe
 * capacidades reales y verificables:
 *
 * - structural_engineer: cálculo estructural y de señales con embedlib; unidades.
 * - mechatronics_engineer: catálogo de componentes, compatibilidad eléctrica, cálculos
 *   electrónicos con embedlib, bibliotecas de firmware; unidades.
 * - software_engineer: tsc, vitest, oxlint, git y dependencias (solo lectura).
 *
 * Reglas comunes: argumentos cerrados y validados; los comandos se lanzan sin shell, con
 * plazo y salida acotada; nada instala, escribe en el repositorio ni accede a la red.
 * Cada resultado lleva referencias de evidencia y su tipo (fuente, cálculo, verificación),
 * que la memoria usa para decidir qué nivel de verificación puede declarar un agente.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AgentId } from '../../src/agent-team/contracts.js';
import type { ChatToolSchema } from './providers/ollama.js';
import { convertUnits, knownUnits } from './units.js';

export type EvidenceKind = 'source' | 'computation' | 'verification';

export interface DomainEvidence {
  text: string;
  evidenceRefs: string[];
  summary: string;
  kind: EvidenceKind;
}

export interface DomainTool {
  id: string;
  schema: ChatToolSchema;
  allowedAgents: readonly AgentId[];
  execute(args: Record<string, unknown>): Promise<DomainEvidence>;
}

export interface CommandResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number }
export type CommandRunner = (file: string, args: string[], options: { cwd: string; timeoutMs: number; input?: string; env?: NodeJS.ProcessEnv }) => Promise<CommandResult>;

export class DomainToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolExecutionError';
  }
}

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_CHARS = 3_800;

/** Entorno mínimo para los procesos hijos: sin variables con secretos del usuario. */
function entornoSeguro(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const copiar = ['PATH', 'Path', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA', 'APPDATA', 'PATHEXT', 'COMSPEC', 'LANG', 'EMBEDVERSE_EMBEDLIB'];
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1', FORCE_COLOR: '0', CI: '1' };
  for (const k of copiar) if (process.env[k] !== undefined) env[k] = process.env[k];
  return { ...env, ...extra };
}

export const defaultCommandRunner: CommandRunner = (file, args, options) => new Promise((resolve) => {
  const inicio = Date.now();
  const child = execFile(file, args, {
    cwd: options.cwd, timeout: options.timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true,
    env: options.env ?? entornoSeguro(), encoding: 'utf8',
  }, (error, stdout, stderr) => {
    const e = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
    resolve({
      code: e ? (typeof e.code === 'number' ? e.code : (e.code === 'ENOENT' ? -2 : -1)) : 0,
      stdout: String(stdout ?? ''), stderr: String(stderr ?? (e && typeof e.code === 'string' ? e.message : '')),
      timedOut: Boolean(e?.killed), durationMs: Date.now() - inicio,
    });
  });
  if (options.input !== undefined) child.stdin?.end(options.input);
});

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const recortar = (t: string, n = MAX_RESULT_CHARS) => (t.length > n ? `${t.slice(0, n)}…[recortado]` : t);

function soloClaves(args: Record<string, unknown>, permitidas: string[]): void {
  for (const k of Object.keys(args)) if (!permitidas.includes(k)) throw new DomainToolError(`Argumento no permitido: ${k}. Admitidos: ${permitidas.join(', ')}.`);
}

function textoArg(args: Record<string, unknown>, nombre: string, max = 200, opcional = false): string | undefined {
  const v = args[nombre];
  if (v === undefined || v === null || v === '') {
    if (opcional) return undefined;
    throw new DomainToolError(`Falta el argumento ${nombre}.`);
  }
  if (typeof v !== 'string' || v.length > max) throw new DomainToolError(`${nombre} debe ser texto de hasta ${max} caracteres.`);
  return v.trim();
}

const BLOQUEADAS = /(^|[\\/])(\.git|node_modules|\.env[^\\/]*|secret[^\\/]*|secrets|credential[^\\/]*|\.agent-runtime[^\\/]*|\.tools|datos)([\\/]|$)/i;

/** Ruta relativa segura dentro del repositorio. */
function rutaRelativa(root: string, valor: string): { abs: string; rel: string } {
  if (path.isAbsolute(valor) || /^[A-Za-z]:/.test(valor) || valor.startsWith('\\\\') || valor.split(/[\\/]+/).includes('..')) {
    throw new DomainToolError('Solo se aceptan rutas relativas dentro del repositorio.');
  }
  const abs = path.resolve(root, valor);
  const rel = path.relative(root, abs).split(path.sep).join('/') || '.';
  if (rel.startsWith('..') || BLOQUEADAS.test(rel)) throw new DomainToolError('Ruta fuera del repositorio o excluida (datos locales, dependencias o secretos).');
  if (!existsSync(abs)) throw new DomainToolError(`No existe ${rel}.`);
  return { abs, rel };
}

// ── embedlib ────────────────────────────────────────────────────────────────

const FUNCIONES_ESTRUCTURALES: Record<string, string> = {
  beam_natural_frequency: 'span_m, elastic_modulus_pa, inertia_m4, mass_per_length_kg_m → Hz (Euler-Bernoulli, apoyos simples, primer modo)',
  simply_supported_beam: 'span_m, elastic_modulus_pa, inertia_m4, [point_load_n], [distributed_load_n_per_m] → reacciones, momento y flecha máximos',
  rectangle_inertia: 'width_m, height_m → m4',
  circle_inertia: 'diameter_m → m4',
  concrete_elastic_modulus: 'compressive_strength_mpa → MPa',
  stress: 'force_n, area_m2 → Pa',
  force_from_stress: 'stress_pa, area_m2 → N',
  force_unit_conversions: 'force_n → N, kN, kg y t equivalentes',
  bar_mass_per_m: 'diameter_mm, [density_kg_m3] → kg/m',
  rebar_area: 'diameter_mm → mm2',
  load_combinations: 'loads_n (lista), factors (lista) → N',
  rms: 'samples (lista) → valor eficaz',
  peak: 'samples (lista) → pico absoluto',
  dominant_frequency: 'samples (lista), sample_rate_hz → Hz',
  frequency_changed: 'baseline_hz, current_hz, threshold_fraction → verdadero/falso',
};
const FUNCIONES_ELECTRONICAS: Record<string, string> = {
  ohms_law: 'dos de: voltage_v, current_a, resistance_ohm → el tercero',
  power: 'dos de: voltage_v, current_a, resistance_ohm → W',
  series_resistance: 'resistances_ohm (lista) → ohm',
  parallel_resistance: 'resistances_ohm (lista) → ohm',
  voltage_divider: 'input_v, top_ohm, bottom_ohm → V de salida',
  led_series_resistor: 'supply_v, led_forward_v, led_current_a → ohm',
  rc_time_constant: 'resistance_ohm, capacitance_f → s',
  rc_cutoff: 'resistance_ohm, capacitance_f → Hz',
  adc_to_voltage: 'raw, bits, reference_v → V',
  voltage_to_adc: 'voltage_v, bits, reference_v → cuentas',
  i2c_pullup_range: 'bus_capacitance_f, rise_time_s, pullup_voltage_v, sink_current_a, low_voltage_v → ohm mín./máx.',
  battery_runtime: 'capacity_mah, load_ma, efficiency → h',
  wheatstone_output: 'excitation_v, gauge_factor, strain, [active_gauges] → V',
  strain_from_wheatstone: 'output_v, excitation_v, gauge_factor → deformación',
};

function pythonCandidatos(): [string, string[]][] {
  const env = process.env.EMBEDVERSE_PYTHON?.trim();
  if (env) return [[env, []]];
  return process.platform === 'win32' ? [['py', ['-3']], ['python', []], ['python3', []]] : [['python3', []], ['python', []]];
}

async function llamarEmbedlib(root: string, runner: CommandRunner, funcion: string, inputs: Record<string, unknown>): Promise<DomainEvidence> {
  const puente = path.join(root, 'server', 'agentTeam', 'python', 'embedlib_bridge.py');
  if (!existsSync(puente)) throw new DomainToolError('Falta el puente de embedlib en el repositorio.');
  let ultimo = '';
  for (const [exe, previos] of pythonCandidatos()) {
    const r = await runner(exe, [...previos, '-I', puente], { cwd: root, timeoutMs: 60_000, input: JSON.stringify({ function: funcion, inputs }) });
    if (r.code === -2) { ultimo = `${exe} no está instalado`; continue; }
    if (r.timedOut) throw new DomainToolError('embedlib no respondió en 60 s.');
    let datos: Record<string, unknown>;
    try { datos = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '') as Record<string, unknown>; } catch {
      ultimo = `${exe}: ${recortar(r.stderr || r.stdout, 400)}`;
      continue;
    }
    if (typeof datos.error === 'string') throw new DomainToolError(`embedlib: ${datos.error}`);
    const texto = JSON.stringify(datos);
    const ref = `calc://embedlib/${funcion}#sha256=${sha(texto)}`;
    const resultado = datos.result as { value?: unknown; unit?: unknown } | undefined;
    return {
      text: JSON.stringify({ ...datos, evidenceRef: ref, nota: 'Resultado calculado por embedlib (no por el modelo). Cita la ecuación/referencia, los datos de entrada y las advertencias.' }),
      evidenceRefs: [ref],
      summary: `embedlib.${funcion} = ${JSON.stringify(resultado?.value)} ${resultado?.unit ?? ''}`.trim(),
      kind: 'computation',
    };
  }
  throw new DomainToolError(`No se pudo ejecutar Python para embedlib (${ultimo || 'sin intérprete'}). Define EMBEDVERSE_PYTHON.`);
}

function herramientaCalculo(root: string, runner: CommandRunner, id: string, nombre: string, descripcion: string, funciones: Record<string, string>, agentes: AgentId[]): DomainTool {
  return {
    id,
    allowedAgents: agentes,
    schema: {
      type: 'function',
      function: {
        name: nombre,
        description: `${descripcion} Funciones (argumentos en SI salvo que el nombre diga otra unidad): ${Object.entries(funciones).map(([f, d]) => `${f}(${d})`).join('; ')}.`,
        parameters: {
          type: 'object', required: ['function', 'inputs'], additionalProperties: false,
          properties: {
            function: { type: 'string', description: 'Nombre exacto de la función.', enum: Object.keys(funciones) },
            inputs: { type: 'object', description: 'Argumentos con los nombres exactos de la función, en las unidades que indica cada nombre (p. ej. {"span_m": 6, "elastic_modulus_pa": 2e11}).' },
          },
        },
      },
    },
    async execute(args) {
      soloClaves(args, ['function', 'inputs']);
      const funcion = textoArg(args, 'function', 60)!;
      if (!Object.hasOwn(funciones, funcion)) throw new DomainToolError(`Función no disponible para esta herramienta: ${funcion}. Disponibles: ${Object.keys(funciones).join(', ')}.`);
      const inputs = args.inputs;
      if (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs)) throw new DomainToolError('inputs debe ser un objeto con los argumentos de la función.');
      return llamarEmbedlib(root, runner, funcion, inputs as Record<string, unknown>);
    },
  };
}

// ── Catálogo de componentes ─────────────────────────────────────────────────

interface Componente {
  id: string; name: string; manufacturer: string; reference: string; category: string; description: string;
  operatingVoltage: { min: number; max: number } | null; interfaces: string[]; pins: { name: string; type: string }[];
  compatibleBoards: string[]; implementation: string;
}

async function cargarCatalogo(root: string): Promise<{ componentes: Componente[]; ref: string }> {
  const archivo = path.join(root, 'src', 'domain', 'catalog.ts');
  if (!existsSync(archivo)) throw new DomainToolError('No existe src/domain/catalog.ts en el repositorio.');
  let modulo: { componentCatalog?: Componente[] };
  try {
    // Node ≥ 23.6 importa TypeScript sin compilar (solo tipos que se borran).
    modulo = await import(pathToFileURL(archivo).href) as { componentCatalog?: Componente[] };
  } catch (error) {
    throw new DomainToolError(`No se pudo cargar el catálogo (${error instanceof Error ? error.message : error}). Requiere Node 23.6 o posterior.`);
  }
  if (!Array.isArray(modulo.componentCatalog)) throw new DomainToolError('El catálogo no exporta componentCatalog.');
  return { componentes: modulo.componentCatalog, ref: `workspace://src/domain/catalog.ts#sha256=${sha(readFileSync(archivo, 'utf8'))}` };
}

/** Nombres y referencias del catálogo por componente (para reconocerlos en un texto). */
export async function catalogEntries(root: string): Promise<{ id: string; names: string[]; board: boolean }[]> {
  const { componentes } = await cargarCatalogo(root);
  return componentes.map((c) => ({
    id: c.id, board: c.category === 'microcontrollers',
    names: [c.name, c.reference].filter((x) => typeof x === 'string' && x.length >= 4),
  }));
}

const refComponente = (c: Componente) => `catalog://${c.id}#sha256=${sha(JSON.stringify(c))}`;
const norm = (t: string) => t.toLocaleLowerCase('es').normalize('NFD').replace(/\p{M}/gu, '').replace(/[\s_-]+/g, '');

function buscarComponente(componentes: Componente[], consulta: string): Componente | undefined {
  const q = norm(consulta);
  return componentes.find((c) => c.id === consulta)
    ?? componentes.find((c) => [c.id, c.name, c.reference].some((v) => norm(v) === q))
    ?? componentes.find((c) => [c.id, c.name, c.reference].some((v) => norm(v).includes(q) || q.includes(norm(v))));
}

function fichaCompleta(c: Componente) {
  return {
    id: c.id, nombre: c.name, fabricante: c.manufacturer, referencia: c.reference, categoria: c.category,
    funcion: c.description, tensionOperacionV: c.operatingVoltage, interfaces: c.interfaces, pines: c.pins,
    placasCompatibles: c.compatibleBoards, fidelidad: c.implementation, fuente: refComponente(c),
  };
}

const INTERFAZ_A_PLACA: Record<string, string> = { 'single-wire': 'GPIO', digital: 'GPIO', gpio: 'GPIO', analog: 'ADC', adc: 'ADC', pwm: 'PWM', i2c: 'I2C', spi: 'SPI', uart: 'UART' };

export function evaluarCompatibilidad(placa: Componente, componentes: Componente[], railV?: number) {
  const logica = placa.operatingVoltage?.max;
  const interfacesPlaca = new Set(placa.interfaces.map((i) => i.toUpperCase()));
  const tensionAlimentacion = railV ?? logica;
  const resultados = componentes.map((c) => {
    const problemas: string[] = [];
    const avisos: string[] = [];
    const rango = c.operatingVoltage;
    if (!rango) {
      avisos.push('El catálogo no tiene la tensión de operación: verificar en la hoja de datos.');
    } else if (tensionAlimentacion !== undefined) {
      if (tensionAlimentacion > rango.max) problemas.push(`Alimentación ${tensionAlimentacion} V supera el máximo del componente (${rango.max} V).`);
      else if (tensionAlimentacion < rango.min) problemas.push(`Alimentación ${tensionAlimentacion} V por debajo del mínimo del componente (${rango.min} V).`);
    }
    const digitales = c.interfaces.filter((i) => !/analog/i.test(i));
    if (rango && logica !== undefined && digitales.length) {
      if (logica > rango.max) problemas.push(`Las señales lógicas de la placa (${logica} V) superan el máximo del componente (${rango.max} V): hace falta adaptación de niveles.`);
      else if (logica < rango.min) avisos.push(`La lógica de la placa (${logica} V) está por debajo del mínimo del componente (${rango.min} V): comprobar umbrales VIH/VOH en la hoja de datos.`);
    }
    for (const i of c.interfaces) {
      const necesaria = INTERFAZ_A_PLACA[i.toLowerCase()] ?? i.toUpperCase();
      if (!interfacesPlaca.has(necesaria)) problemas.push(`La placa no declara la interfaz ${i} (${necesaria}).`);
    }
    const idsPlaca = placa.compatibleBoards;
    if (c.compatibleBoards.length && idsPlaca.length && !idsPlaca.some((b) => c.compatibleBoards.includes(b))) {
      avisos.push(`El catálogo no lista ${placa.name} entre las placas compatibles de ${c.name} (${c.compatibleBoards.join(', ')}).`);
    }
    return {
      componente: c.id, referencia: `${c.manufacturer} ${c.reference}`, rangoV: rango, interfaces: c.interfaces,
      veredicto: problemas.length ? 'INCOMPATIBLE' : avisos.length ? 'REVISAR' : 'COMPATIBLE', problemas, avisos, fuente: refComponente(c),
    };
  });
  const i2c = componentes.filter((c) => c.interfaces.some((i) => /i2c/i.test(i)));
  const generales = [
    'Comprobación por reglas con los datos del catálogo; no calcula corrientes, caídas de tensión ni temporización.',
    'Un módulo comercial (breakout) puede incluir regulador y adaptación de niveles que el chip no tiene: verificar el módulo concreto.',
  ];
  if (i2c.length > 1) generales.push(`${i2c.length} dispositivos comparten I2C (${i2c.map((c) => c.id).join(', ')}): el catálogo no guarda direcciones; verificar que no coincidan.`);
  return { placa: { id: placa.id, logicaV: logica, alimentacionUsadaV: tensionAlimentacion, interfaces: placa.interfaces }, resultados, limitaciones: generales };
}

// ── Bibliotecas de firmware ────────────────────────────────────────────────

function buscarBiblioteca(root: string, consulta: string) {
  const q = norm(consulta);
  const salida: Record<string, unknown>[] = [];
  const refs: string[] = [];
  for (const [archivo, clave] of [['server/bibliotecas.lock.json', 'bloqueada'], ['server/bibliotecas-verificadas.json', 'verificada']] as const) {
    const abs = path.join(root, archivo);
    if (!existsSync(abs)) continue;
    const texto = readFileSync(abs, 'utf8');
    const datos = JSON.parse(texto) as { bibliotecas?: Record<string, unknown>[] } | Record<string, unknown>[];
    const lista = Array.isArray(datos) ? datos : (datos.bibliotecas ?? []);
    const lineas = texto.split('\n');
    for (const b of lista) {
      if (typeof b !== 'object' || b === null || typeof b.nombre !== 'string') continue;
      if (!norm(b.nombre).includes(q)) continue;
      const linea = lineas.findIndex((l) => l.includes(`"nombre": ${JSON.stringify(b.nombre)}`)) + 1;
      const ref = `workspace://${archivo}#L${linea}&sha256=${sha(JSON.stringify(b))}`;
      refs.push(ref);
      salida.push({
        origen: clave, nombre: b.nombre, version: b.version, licencia: b.licencia ?? null, licenciaFuente: b.licencia_fuente ?? null,
        repositorio: b.repositorio ?? null, arquitecturas: b.arquitecturas ?? null, cabeceras: b.cabeceras ?? null,
        estado: b.estado ?? null, motivos: b.motivos ?? null, checksum: b.checksum ?? null, fuente: ref,
      });
      if (salida.length >= 6) break;
    }
  }
  return { salida, refs };
}

// ── Software ────────────────────────────────────────────────────────────────

function nodeBin(root: string, rel: string): string {
  const abs = path.join(root, 'node_modules', ...rel.split('/'));
  if (!existsSync(abs)) throw new DomainToolError(`No está instalado ${rel} en node_modules (ejecuta npm install).`);
  return abs;
}

function tsconfigs(root: string): string[] {
  return readdirSync(root).filter((f) => /^tsconfig.*\.json$/.test(f));
}

export function parseTscOutput(salida: string) {
  const errores: { archivo: string; linea: number; columna: number; codigo: string; mensaje: string }[] = [];
  for (const m of salida.matchAll(/^(.+?)\((\d+),(\d+)\): error (TS\d+): (.+)$/gm)) {
    errores.push({ archivo: m[1], linea: Number(m[2]), columna: Number(m[3]), codigo: m[4], mensaje: m[5].slice(0, 300) });
  }
  return errores;
}

// ── Muestreo de señales ─────────────────────────────────────────────────────

/**
 * Frecuencias de muestreo para una señal cuya componente de interés más alta es fmax.
 * - Nyquist–Shannon: fs > 2·fmax es el mínimo TEÓRICO (con filtro anti-aliasing ideal).
 * - 2,56·fmax: relación habitual de los analizadores FFT (deja margen a la caída del
 *   filtro anti-aliasing real). Práctica de la industria, no norma.
 * - 10·fmax: práctica habitual para registrar la forma de onda en el tiempo (picos y
 *   RMS sin subestimar). Práctica, no norma.
 */
export function planMuestreo(fmaxHz: number, opciones: { factor?: number; tasasSensorHz?: number[] } = {}) {
  if (!Number.isFinite(fmaxHz) || fmaxHz <= 0 || fmaxHz > 1e7) throw new DomainToolError('maxFrequencyHz debe ser un número positivo (Hz).');
  const factor = opciones.factor ?? 10;
  if (!Number.isFinite(factor) || factor <= 2 || factor > 100) throw new DomainToolError('recommendedFactor debe estar entre 2 (exclusivo) y 100.');
  const redondear = (x: number) => Number(x.toPrecision(6));
  const nyquist = redondear(2 * fmaxHz);
  const fft = redondear(2.56 * fmaxHz);
  const recomendada = redondear(factor * fmaxHz);
  const tasas = (opciones.tasasSensorHz ?? []).filter((t) => Number.isFinite(t) && t > 0).sort((a, b) => a - b);
  const tasaSensor = tasas.length ? (tasas.find((t) => t >= recomendada) ?? null) : undefined;
  return {
    entrada: { fmaxHz, factorRecomendado: factor },
    minimaNyquistHz: { valor: nyquist, regla: 'fs > 2·fmax (Nyquist–Shannon). Mínimo teórico: exige un filtro anti-aliasing ideal; en la práctica no basta.' },
    minimaFftHz: { valor: fft, regla: 'fs ≥ 2,56·fmax: relación habitual de analizadores FFT por la caída real del filtro anti-aliasing (práctica, no norma).' },
    recomendadaHz: { valor: recomendada, regla: `fs ≈ ${factor}·fmax: práctica habitual para registrar la forma de onda en el tiempo (picos y RMS) en monitoreo estructural (práctica, no norma).` },
    ...(tasaSensor !== undefined ? { tasaDelSensorHz: tasaSensor, nota: tasaSensor === null ? 'Ninguna tasa del sensor alcanza la recomendada.' : 'Menor tasa del sensor que alcanza la recomendada.' } : {}),
    avisos: [
      'fmax es la frecuencia más alta que interesa medir (p. ej. el modo más alto de interés), no solo el primer modo.',
      'Configura el filtro anti-aliasing (paso bajo) del acelerómetro o del ADC por debajo de fs/2.',
    ],
  };
}

// ── Registro ─────────────────────────────────────────────────────────────────

export function createDomainTools(root: string, runner: CommandRunner = defaultCommandRunner): DomainTool[] {
  const unidades: DomainTool = {
    id: 'units.convert',
    allowedAgents: ['structural_engineer', 'mechatronics_engineer'],
    schema: {
      type: 'function',
      function: {
        name: 'unit_convert',
        description: 'Convierte un valor entre unidades de la MISMA magnitud y avisa si las magnitudes no coinciden (comprobación de unidades). Ej.: 200 GPa → Pa; 8000 cm4 → m4; 10 kN → N.',
        parameters: {
          type: 'object', required: ['value', 'from', 'to'], additionalProperties: false,
          properties: {
            value: { type: 'number', description: 'Valor numérico.' },
            from: { type: 'string', description: 'Unidad de origen (p. ej. kN, MPa, cm4, mm, kg/m, Hz, V, mA).' },
            to: { type: 'string', description: 'Unidad de destino.' },
          },
        },
      },
    },
    async execute(args) {
      soloClaves(args, ['value', 'from', 'to']);
      const valor = typeof args.value === 'number' ? args.value : Number(args.value);
      try {
        const r = convertUnits(valor, textoArg(args, 'from', 20)!, textoArg(args, 'to', 20)!);
        const texto = JSON.stringify({ entrada: `${valor} ${r.from}`, resultado: r.value, unidad: r.to, magnitud: r.quantity });
        const ref = `calc://units/${encodeURIComponent(r.from)}-${encodeURIComponent(r.to)}#sha256=${sha(texto)}`;
        return { text: JSON.stringify({ ...JSON.parse(texto), evidenceRef: ref }), evidenceRefs: [ref], summary: `${valor} ${r.from} = ${r.value} ${r.to}`, kind: 'computation' };
      } catch (error) {
        throw new DomainToolError(`${error instanceof Error ? error.message : error} Magnitudes: ${JSON.stringify(knownUnits()).slice(0, 1_500)}`);
      }
    },
  };

  const muestreo: DomainTool = {
    id: 'signal.sampling_plan',
    allowedAgents: ['structural_engineer', 'mechatronics_engineer'],
    schema: {
      type: 'function',
      function: {
        name: 'signal_sampling_plan',
        description: 'Frecuencia de muestreo para medir una señal: mínimo de Nyquist (> 2·fmax), mínimo práctico FFT (2,56·fmax) y recomendada para registro en el tiempo (≈10·fmax). Úsalo para elegir la tasa de un acelerómetro o ADC.',
        parameters: {
          type: 'object', required: ['maxFrequencyHz'], additionalProperties: false,
          properties: {
            maxFrequencyHz: { type: 'number', description: 'Frecuencia más alta de interés, en Hz (p. ej. la frecuencia natural calculada).' },
            recommendedFactor: { type: 'number', description: 'Opcional: múltiplo de fmax para la tasa recomendada (por omisión 10).' },
            sensorRatesHz: { type: 'array', description: 'Opcional: tasas de salida que admite el sensor, en Hz, para elegir la adecuada.' },
          },
        },
      },
    },
    async execute(args) {
      soloClaves(args, ['maxFrequencyHz', 'recommendedFactor', 'sensorRatesHz']);
      const r = planMuestreo(Number(args.maxFrequencyHz), {
        ...(args.recommendedFactor !== undefined ? { factor: Number(args.recommendedFactor) } : {}),
        ...(Array.isArray(args.sensorRatesHz) ? { tasasSensorHz: args.sensorRatesHz.map(Number).slice(0, 40) } : {}),
      });
      const texto = JSON.stringify(r);
      const ref = `calc://sampling#sha256=${sha(texto)}`;
      return {
        text: JSON.stringify({ ...r, evidenceRef: ref }), evidenceRefs: [ref], kind: 'computation',
        summary: `Muestreo para fmax ${r.entrada.fmaxHz} Hz: Nyquist > ${r.minimaNyquistHz.valor} Hz, FFT ≥ ${r.minimaFftHz.valor} Hz, recomendada ≈ ${r.recomendadaHz.valor} Hz.`,
      };
    },
  };

  const estructural = herramientaCalculo(root, runner, 'structural.calculate', 'structural_calculate',
    'Cálculo estructural y de señales SHM con embedlib, la biblioteca de cálculo del proyecto. Úsalo para TODO resultado numérico: no calcules de memoria.',
    FUNCIONES_ESTRUCTURALES, ['structural_engineer']);

  const electronica = herramientaCalculo(root, runner, 'electronics.calculate', 'electronics_calculate',
    'Cálculos electrónicos con embedlib (ley de Ohm, divisores, pull-up I2C, ADC, RC, baterías, galgas). Úsalo para todo resultado numérico.',
    FUNCIONES_ELECTRONICAS, ['mechatronics_engineer']);

  const componentes: DomainTool = {
    id: 'components.lookup',
    allowedAgents: ['mechatronics_engineer'],
    schema: {
      type: 'function',
      function: {
        name: 'components_lookup',
        description: 'Consulta el catálogo de componentes del proyecto (src/domain/catalog.ts): fabricante, referencia, función, tensión de operación, interfaces, pines y placas compatibles. Sin argumentos lista todos. Es la fuente para afirmar qué mide o hace un componente.',
        parameters: {
          type: 'object', required: [], additionalProperties: false,
          properties: {
            query: { type: 'string', description: 'Nombre, referencia o id (p. ej. MPU6050, DHT22, esp32).' },
            category: { type: 'string', description: 'Opcional: microcontrollers, inertial, environmental, distance, actuators, displays, acquisition.' },
          },
        },
      },
    },
    async execute(args) {
      soloClaves(args, ['query', 'category']);
      const { componentes: todos, ref } = await cargarCatalogo(root);
      const consulta = textoArg(args, 'query', 80, true);
      const categoria = textoArg(args, 'category', 40, true);
      let lista = categoria ? todos.filter((c) => c.category === categoria) : todos;
      if (consulta) {
        const exacto = buscarComponente(lista, consulta);
        const q = norm(consulta);
        lista = exacto ? [exacto] : lista.filter((c) => norm(`${c.name} ${c.reference} ${c.description} ${c.id}`).includes(q));
      }
      if (!lista.length) {
        const texto = JSON.stringify({ consulta, categoria, encontrados: 0, nota: 'El catálogo del proyecto no tiene ese componente. No lo describas de memoria: indica que hay que verificarlo en su hoja de datos.', disponibles: todos.map((c) => `${c.id} (${c.name})`) });
        return { text: texto, evidenceRefs: [ref], summary: `Catálogo: sin coincidencias para «${consulta ?? categoria}».`, kind: 'source' };
      }
      const fichas = lista.length <= 3 ? lista.map(fichaCompleta) : lista.map((c) => ({ id: c.id, nombre: c.name, referencia: c.reference, categoria: c.category, funcion: c.description, tensionOperacionV: c.operatingVoltage, interfaces: c.interfaces, fuente: refComponente(c) }));
      return {
        text: recortar(JSON.stringify({ fuente: 'src/domain/catalog.ts', encontrados: lista.length, componentes: fichas, aviso: 'Datos del catálogo del proyecto; la fidelidad «visual» significa que no hay modelo eléctrico simulado.' })),
        evidenceRefs: [ref, ...lista.slice(0, 8).map(refComponente)],
        summary: `Catálogo: ${lista.length} componente(s) (${lista.slice(0, 4).map((c) => c.name).join(', ')}).`,
        kind: 'source',
      };
    },
  };

  const compatibilidad: DomainTool = {
    id: 'electrical.check_compatibility',
    allowedAgents: ['mechatronics_engineer'],
    schema: {
      type: 'function',
      function: {
        name: 'electrical_check_compatibility',
        description: 'Comprueba con los datos del catálogo si unos componentes son compatibles con una placa: rango de alimentación, niveles lógicos e interfaces. Devuelve COMPATIBLE, REVISAR o INCOMPATIBLE con el motivo.',
        parameters: {
          type: 'object', required: ['board', 'components'], additionalProperties: false,
          properties: {
            board: { type: 'string', description: 'Placa del catálogo (p. ej. «Arduino Uno R3», «esp32», board-arduino-uno-r3).' },
            components: { type: 'array', description: 'Componentes del catálogo (nombres o ids, p. ej. ["MPU6050", "DHT22"]).' },
            supplyVoltage: { type: 'number', description: 'Opcional: tensión con la que se alimentan los componentes, en V (por omisión la tensión lógica de la placa).' },
          },
        },
      },
    },
    async execute(args) {
      soloClaves(args, ['board', 'components', 'supplyVoltage']);
      const { componentes: todos } = await cargarCatalogo(root);
      const placa = buscarComponente(todos.filter((c) => c.category === 'microcontrollers' || /board|mcu/.test(c.id)), textoArg(args, 'board', 80)!);
      if (!placa) throw new DomainToolError(`La placa no está en el catálogo. Placas: ${todos.filter((c) => c.category === 'microcontrollers').map((c) => c.name).join(', ')}.`);
      const pedidos = Array.isArray(args.components) ? args.components.map(String).slice(0, 10) : typeof args.components === 'string' ? [args.components] : [];
      if (!pedidos.length) throw new DomainToolError('components debe listar al menos un componente.');
      const hallados: Componente[] = [];
      const faltan: string[] = [];
      for (const p of pedidos) { const c = buscarComponente(todos, p); if (c) hallados.push(c); else faltan.push(p); }
      const rail = args.supplyVoltage === undefined ? undefined : Number(args.supplyVoltage);
      if (rail !== undefined && (!Number.isFinite(rail) || rail <= 0 || rail > 60)) throw new DomainToolError('supplyVoltage debe estar entre 0 y 60 V.');
      const r = evaluarCompatibilidad(placa, hallados, rail);
      const texto = JSON.stringify({ ...r, noEncontrados: faltan.length ? faltan.map((f) => `${f}: no está en el catálogo; verificar con su hoja de datos`) : undefined });
      const ref = `check://electrical/${placa.id}#sha256=${sha(texto)}`;
      return {
        text: recortar(JSON.stringify({ ...JSON.parse(texto), evidenceRef: ref })),
        evidenceRefs: [ref, refComponente(placa), ...hallados.map(refComponente)],
        summary: `Compatibilidad con ${placa.name}: ${r.resultados.map((x) => `${x.componente}=${x.veredicto}`).join(', ')}.`,
        kind: 'source',
      };
    },
  };

  const bibliotecas: DomainTool = {
    id: 'firmware.library_lookup',
    allowedAgents: ['mechatronics_engineer', 'software_engineer'],
    schema: {
      type: 'function',
      function: {
        name: 'firmware_library_lookup',
        description: 'Busca una biblioteca de firmware en las listas del proyecto (server/bibliotecas.lock.json y bibliotecas-verificadas.json): versión fijada, licencia y su fuente, repositorio, arquitecturas, cabeceras y estado.',
        parameters: {
          type: 'object', required: ['name'], additionalProperties: false,
          properties: { name: { type: 'string', description: 'Nombre o parte del nombre (p. ej. «SHT31», «MPU6050», «FastLED»).' } },
        },
      },
    },
    async execute(args) {
      soloClaves(args, ['name']);
      const consulta = textoArg(args, 'name', 80)!;
      const { salida, refs } = buscarBiblioteca(root, consulta);
      const texto = salida.length
        ? JSON.stringify({ consulta, encontradas: salida.length, bibliotecas: salida })
        : JSON.stringify({ consulta, encontradas: 0, nota: 'No figura en las listas del proyecto. No afirmes versión ni licencia sin verificarlas.' });
      return { text: recortar(texto), evidenceRefs: refs, summary: `Bibliotecas: ${salida.length} coincidencia(s) para «${consulta}».`, kind: 'source' };
    },
  };

  const tipos: DomainTool = {
    id: 'software.typecheck',
    allowedAgents: ['software_engineer'],
    schema: {
      type: 'function',
      function: {
        name: 'software_typecheck',
        description: 'Ejecuta el compilador de TypeScript (tsc --noEmit) sobre un tsconfig del repositorio y devuelve los errores de tipos con archivo, línea, código y mensaje. No modifica archivos.',
        parameters: {
          type: 'object', required: [], additionalProperties: false,
          properties: { project: { type: 'string', description: 'Ruta relativa a un tsconfig*.json concreto (por omisión tsconfig.agent-team.json). El tsconfig.json raíz solo agrupa referencias: usa tsconfig.app.json o tsconfig.agent-team.json.' } },
        },
      },
    },
    async execute(args) {
      soloClaves(args, ['project']);
      const project = textoArg(args, 'project', 200, true) ?? 'tsconfig.agent-team.json';
      const { abs, rel } = rutaRelativa(root, project);
      if (!/(^|\/)tsconfig[^/]*\.json$/.test(rel) || !statSync(abs).isFile()) throw new DomainToolError('project debe ser un archivo tsconfig*.json.');
      const config = JSON.parse(readFileSync(abs, 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')) as { files?: unknown[]; include?: unknown[]; references?: unknown[] };
      if (config.references && Array.isArray(config.files) && !config.files.length && !config.include) {
        throw new DomainToolError(`${rel} solo agrupa referencias y con --noEmit no comprueba nada. Elige uno concreto: ${tsconfigs(root).filter((f) => f !== 'tsconfig.json').join(', ')}.`);
      }
      const r = await runner(process.execPath, [nodeBin(root, 'typescript/bin/tsc'), '-p', rel, '--noEmit', '--pretty', 'false'], { cwd: root, timeoutMs: 240_000 });
      if (r.timedOut) throw new DomainToolError('tsc superó 240 s.');
      const errores = parseTscOutput(r.stdout + r.stderr);
      const texto = JSON.stringify({ comando: `tsc -p ${rel} --noEmit`, codigoSalida: r.code, errores: errores.length, detalle: errores.slice(0, 40), duracionMs: r.durationMs, ...(r.code !== 0 && !errores.length ? { salida: recortar(r.stdout + r.stderr, 1_500) } : {}) });
      const ref = `check://tsc/${rel}#sha256=${sha(texto)}`;
      return { text: recortar(JSON.stringify({ ...JSON.parse(texto), evidenceRef: ref })), evidenceRefs: [ref], summary: `tsc ${rel}: ${errores.length} error(es), salida ${r.code}.`, kind: 'verification' };
    },
  };

  const pruebas: DomainTool = {
    id: 'software.run_tests',
    allowedAgents: ['software_engineer'],
    schema: {
      type: 'function',
      function: {
        name: 'software_run_tests',
        description: 'Ejecuta pruebas automatizadas con vitest sobre un archivo *.test.* o una carpeta del repositorio y devuelve totales y fallos. No modifica el código.',
        parameters: {
          type: 'object', required: ['path'], additionalProperties: false,
          properties: { path: { type: 'string', description: 'Archivo de prueba o carpeta (p. ej. server/agentTeam/tools.test.ts o server/agentTeam).' } },
        },
      },
    },
    async execute(args) {
      soloClaves(args, ['path']);
      const { abs, rel } = rutaRelativa(root, textoArg(args, 'path', 200)!);
      if (statSync(abs).isFile() && !/\.test\.(?:ts|tsx|js|mjs)$/.test(rel)) throw new DomainToolError('path debe ser un archivo *.test.ts/tsx/js/mjs o una carpeta.');
      const tmp = mkdtempSync(path.join(tmpdir(), 'embedverse-vitest-'));
      const salida = path.join(tmp, 'resultado.json');
      try {
        const r = await runner(process.execPath, [nodeBin(root, 'vitest/vitest.mjs'), 'run', rel, '--reporter=json', `--outputFile=${salida}`], { cwd: root, timeoutMs: 300_000 });
        if (r.timedOut) throw new DomainToolError('Las pruebas superaron 300 s.');
        let resumen: Record<string, unknown>;
        if (existsSync(salida)) {
          const j = JSON.parse(readFileSync(salida, 'utf8')) as { numTotalTests: number; numPassedTests: number; numFailedTests: number; numPendingTests: number; testResults?: { name: string; assertionResults?: { fullName: string; status: string; failureMessages?: string[] }[] }[] };
          const fallos = (j.testResults ?? []).flatMap((f) => (f.assertionResults ?? []).filter((a) => a.status === 'failed')
            .map((a) => ({ archivo: path.relative(root, f.name).split(path.sep).join('/'), prueba: a.fullName, mensaje: (a.failureMessages ?? []).join(' ').slice(0, 300) })));
          resumen = { total: j.numTotalTests, aprobadas: j.numPassedTests, fallidas: j.numFailedTests, omitidas: j.numPendingTests, fallos: fallos.slice(0, 10) };
        } else {
          resumen = { sinInforme: true, codigoSalida: r.code, salida: recortar((r.stdout + r.stderr).split('\n').slice(-30).join('\n'), 1_800) };
        }
        const texto = JSON.stringify({ comando: `vitest run ${rel}`, codigoSalida: r.code, duracionMs: r.durationMs, ...resumen });
        const ref = `check://vitest/${rel}#sha256=${sha(texto)}`;
        return { text: recortar(JSON.stringify({ ...JSON.parse(texto), evidenceRef: ref })), evidenceRefs: [ref], summary: `vitest ${rel}: ${resumen.aprobadas ?? '?'} aprobadas, ${resumen.fallidas ?? '?'} fallidas.`, kind: 'verification' };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  };

  const lint: DomainTool = {
    id: 'software.lint',
    allowedAgents: ['software_engineer'],
    schema: {
      type: 'function',
      function: {
        name: 'software_lint',
        description: 'Análisis estático con oxlint sobre un archivo o carpeta del repositorio; devuelve los avisos con regla, archivo y línea. No corrige nada.',
        parameters: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string', description: 'Archivo o carpeta relativa.' } } },
      },
    },
    async execute(args) {
      soloClaves(args, ['path']);
      const { rel } = rutaRelativa(root, textoArg(args, 'path', 200)!);
      const r = await runner(process.execPath, [nodeBin(root, 'oxlint/bin/oxlint'), '-f', 'json', rel], { cwd: root, timeoutMs: 120_000 });
      let diags: { message?: string; code?: string; severity?: string; filename?: string; labels?: { span?: { line?: number } }[] }[] = [];
      try { diags = (JSON.parse(r.stdout) as { diagnostics?: typeof diags }).diagnostics ?? []; } catch { throw new DomainToolError(`oxlint no devolvió JSON: ${recortar(r.stdout + r.stderr, 500)}`); }
      const detalle = diags.slice(0, 30).map((d) => ({ regla: d.code, severidad: d.severity, archivo: d.filename, linea: d.labels?.[0]?.span?.line ?? null, mensaje: d.message?.slice(0, 200) }));
      const texto = JSON.stringify({ comando: `oxlint ${rel}`, avisos: diags.length, detalle });
      const ref = `check://oxlint/${rel}#sha256=${sha(texto)}`;
      return { text: recortar(JSON.stringify({ ...JSON.parse(texto), evidenceRef: ref })), evidenceRefs: [ref], summary: `oxlint ${rel}: ${diags.length} aviso(s).`, kind: 'verification' };
    },
  };

  const git: DomainTool = {
    id: 'software.git_inspect',
    allowedAgents: ['software_engineer'],
    schema: {
      type: 'function',
      function: {
        name: 'software_git_inspect',
        description: 'Consulta de solo lectura del control de versiones: status (cambios locales y rama), diff_stat, log (últimos 15 commits) o diff de una ruta.',
        parameters: {
          type: 'object', required: ['action'], additionalProperties: false,
          properties: {
            action: { type: 'string', enum: ['status', 'diff_stat', 'log', 'diff'], description: 'Consulta.' },
            path: { type: 'string', description: 'Solo para diff: archivo o carpeta relativa.' },
          },
        },
      },
    },
    async execute(args) {
      soloClaves(args, ['action', 'path']);
      const accion = textoArg(args, 'action', 20)!;
      const argv: Record<string, string[]> = {
        status: ['status', '--porcelain=v1', '-b'], diff_stat: ['diff', '--stat'], log: ['log', '--oneline', '-n', '15'], diff: ['diff', '--no-color', '--'],
      };
      if (!argv[accion]) throw new DomainToolError('action debe ser status, diff_stat, log o diff.');
      const extra = accion === 'diff' ? [rutaRelativa(root, textoArg(args, 'path', 200)!).rel] : [];
      const r = await runner('git', ['-c', 'core.quotepath=off', ...argv[accion], ...extra], { cwd: root, timeoutMs: 30_000 });
      if (r.code === -2) throw new DomainToolError('git no está instalado o no está en el PATH.');
      if (r.code !== 0) throw new DomainToolError(`git falló: ${recortar(r.stderr, 400)}`);
      const ref = `check://git/${accion}#sha256=${sha(r.stdout)}`;
      return { text: JSON.stringify({ comando: `git ${[...argv[accion], ...extra].join(' ')}`, salida: recortar(r.stdout || '(sin salida)'), evidenceRef: ref }), evidenceRefs: [ref], summary: `git ${accion}: ${r.stdout.split('\n').filter(Boolean).length} líneas.`, kind: 'source' };
    },
  };

  const dependencias: DomainTool = {
    id: 'software.dependencies',
    allowedAgents: ['software_engineer'],
    schema: {
      type: 'function',
      function: {
        name: 'software_dependencies',
        description: 'Compara las dependencias declaradas en package.json con las instaladas en node_modules (versión y licencia). Detecta faltantes. No instala nada.',
        parameters: { type: 'object', required: [], additionalProperties: false, properties: { name: { type: 'string', description: 'Opcional: filtra por nombre de paquete.' } } },
      },
    },
    async execute(args) {
      soloClaves(args, ['name']);
      const filtro = textoArg(args, 'name', 100, true);
      const pkgTexto = readFileSync(path.join(root, 'package.json'), 'utf8');
      const pkg = JSON.parse(pkgTexto) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; engines?: Record<string, string> };
      const filas = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
        .filter(([n]) => !filtro || n.includes(filtro))
        .map(([n, declarada]) => {
          const p = path.join(root, 'node_modules', ...n.split('/'), 'package.json');
          if (!existsSync(p)) return { paquete: n, declarada, instalada: null, licencia: null, estado: 'FALTA' };
          const i = JSON.parse(readFileSync(p, 'utf8')) as { version?: string; license?: string };
          return { paquete: n, declarada, instalada: i.version ?? null, licencia: i.license ?? null, desarrollo: Boolean(pkg.devDependencies?.[n]), estado: 'INSTALADA' };
        });
      const texto = JSON.stringify({ node: process.version, engines: pkg.engines ?? null, dependencias: filas, faltan: filas.filter((f) => f.estado === 'FALTA').map((f) => f.paquete) });
      const ref = `workspace://package.json#sha256=${sha(pkgTexto)}`;
      return { text: recortar(texto), evidenceRefs: [ref], summary: `Dependencias: ${filas.length} revisadas, ${filas.filter((f) => f.estado === 'FALTA').length} faltan.`, kind: 'source' };
    },
  };

  return [unidades, muestreo, estructural, electronica, componentes, compatibilidad, bibliotecas, tipos, pruebas, lint, git, dependencias];
}
