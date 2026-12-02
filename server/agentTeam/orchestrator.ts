import { createHash } from 'node:crypto';
import type {
  AgentDefinition, AgentId, AgentMessage, AgentPatchProposal, AgentPlan, AgentReport, AgentTask,
  CreatePlanInput, KnowledgeRecord, TaskState, VerificationLevel,
} from '../../src/agent-team/contracts.js';
import { AGENT_REGISTRY } from '../../src/agent-team/registry.js';
import type { AgentRuntime } from './runtime.js';
import { AgentInputError } from './runtime.js';
import {
  OllamaProvider,
  type AgentModelProvider,
  type ChatMessage,
  type ChatToolSchema,
  type ModelResponse,
  type ProviderStatus,
} from './providers/ollama.js';
import { WorkspaceToolRegistry } from './tools.js';
import type { ToolEvidence } from './tools.js';
import { catalogEntries, type CommandRunner, type EvidenceKind } from './domainTools.js';
import { LocalFirmwareCompiler, type FirmwareCompiler } from './firmwareCompiler.js';
import { assertNoCredentialMaterial } from '../../src/agent-team/security.js';
import { effectiveLevel } from './knowledgeStore.js';
import { ProjectContextStore, type ProjectContext } from './projectContextStore.js';
import { PriorityTaskQueue } from './taskQueue.js';
import { compactReport, reportChunk, structureReport } from './reports.js';
import { PlanCoordinator } from './planCoordinator.js';
import { readAgentModelConfig } from './modelConfig.js';

const MAX_TOOL_CALLS_PER_RESPONSE = 3;
const MAX_TOOL_RESULT_CHARS = 4_000;
const MAX_FINAL_TEXT_CHARS = 14_000;
/** Por turno: cabe una llamada a herramienta en JSON o un informe breve. Antes eran 128 y se cortaban. */
const MAX_OUTPUT_TOKENS_PER_TURN = 1_024;
/** Respuestas inválidas seguidas que se toleran antes de pasar la tarea a supervisión humana. */
const MAX_INVALID_FINAL_TURNS = 3;
const MAX_PROJECT_CONTEXT_CHARS = 20_000;
const MAX_DELEGATION_DEPTH = 2;
const MAX_CHILD_TASKS = 3;
/** Informes de tareas previas (task://) que se inyectan como contexto de una tarea. */
const MAX_PRIOR_REPORTS = 4;
const TERMINAL: readonly TaskState[] = ['COMPLETED', 'FAILED', 'CANCELLED'];
const REFERENCIA = /\b(?:workspace|project|task|calc|catalog|check):\/\//;

/**
 * Un informe final no puede ser una llamada a herramienta que no se ejecutó: el
 * modelo escribió el JSON de una acción (cortado, o de una herramienta que no
 * tiene) y el texto llegó aquí como si fuera el resultado.
 */
export function looksLikeUnexecutedAction(text: string): boolean {
  const t = text.trimStart();
  if (!t.startsWith('{') && !t.startsWith('```')) return false;
  return /"action"\s*:\s*"(?:tool_call|final)"|"name"\s*:\s*"[a-z_.]+"\s*,\s*"arguments"/.test(t.slice(0, 400));
}

/** Errores que pueden resolverse reintentando: Ollama caído, reiniciándose, ocupado o lento. */
export function isTransientProviderError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { name?: string; message?: string; code?: string; transient?: boolean; cause?: { code?: string } };
  if (e.transient === true) return true;
  if (e.transient === false) return false;
  if (e.name === 'TimeoutError') return true;
  const code = e.code ?? e.cause?.code;
  if (code && ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'].includes(code)) return true;
  return /fetch failed|socket hang up|ECONNREFUSED|ECONNRESET/i.test(e.message ?? '');
}

const DELEGATE_TOOL: ChatToolSchema = {
  type: 'function',
  function: {
    name: 'team_delegate_task',
    description: 'Solicita trabajo a otro agente EMBEDVERSE. La tarea actual esperará la respuesta; úsalo solo si la especialidad del otro agente es necesaria.',
    parameters: {
      type: 'object', required: ['agentId', 'goal', 'expectedResult'], additionalProperties: false,
      properties: {
        agentId: { type: 'string', description: 'Identificador del agente especialista receptor.', enum: ['structural_engineer', 'software_engineer', 'mechatronics_engineer'] },
        goal: { type: 'string', description: 'Solicitud concreta, acotada y con contexto suficiente (incluye los datos que ya conoces).' },
        expectedResult: { type: 'string', description: 'Formato o evidencia que debe devolver.' },
      },
    },
  },
};
const READ_REPORT_TOOL: ChatToolSchema = {
  type: 'function',
  function: {
    name: 'team_read_report',
    description: 'Lee el informe COMPLETO de otra tarea del mismo proyecto (task://…), por tramos. Úsalo si el resumen recibido no basta.',
    parameters: {
      type: 'object', required: ['taskId'], additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: 'Identificador de la tarea (el uuid de task://<uuid>).' },
        startChar: { type: 'integer', description: 'Opcional: carácter desde el que leer.' },
      },
    },
  },
};
const KNOWLEDGE_SEARCH_TOOL: ChatToolSchema = {
  type: 'function',
  function: {
    name: 'team_knowledge_search',
    description: 'Consulta la memoria compartida del equipo: decisiones, componentes, bibliotecas, compatibilidades, errores y soluciones. Cada registro trae su nivel de verificación: UNVERIFIED es una hipótesis, no un hecho.',
    parameters: {
      type: 'object', required: ['query'], additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Palabras clave (p. ej. «SHT31 licencia», «DHT22 ESP32»).' },
        category: { type: 'string', description: 'Opcional: filtra por categoría.', enum: ['project', 'technical', 'component', 'error', 'solution', 'decision'] },
        includeUnverified: { type: 'boolean', description: 'Opcional: incluir también hipótesis UNVERIFIED (por omisión no).' },
      },
    },
  },
};
const KNOWLEDGE_RECORD_TOOL: ChatToolSchema = {
  type: 'function',
  function: {
    name: 'team_knowledge_record',
    description: 'Guarda en la memoria compartida algo que el equipo debe poder reutilizar. Nivel: COMPUTATIONAL solo citando un cálculo calc:// de esta tarea; SOURCE_VERIFIED solo citando una fuente (workspace://, catalog://, check://) de esta tarea; si no, UNVERIFIED. Para corregir un registro usa supersedes.',
    parameters: {
      type: 'object', required: ['category', 'subject', 'content', 'sourceRefs'], additionalProperties: false,
      properties: {
        category: { type: 'string', description: 'Tipo de conocimiento.', enum: ['project', 'technical', 'component', 'error', 'solution', 'decision'] },
        subject: { type: 'string', description: 'Asunto corto y buscable.' },
        content: { type: 'string', description: 'Lo aprendido, con datos concretos y sus límites.' },
        sourceRefs: { type: 'array', description: 'Referencias de origen devueltas por las herramientas (calc://, catalog://, workspace://, check://, task://).' },
        verificationLevel: { type: 'string', description: 'UNVERIFIED, COMPUTATIONAL o SOURCE_VERIFIED.', enum: ['UNVERIFIED', 'COMPUTATIONAL', 'SOURCE_VERIFIED'] },
        supersedes: { type: 'string', description: 'Opcional: id del registro que esta versión corrige.' },
      },
    },
  },
};
const FIRMWARE_COMPILE_TOOL: ChatToolSchema = {
  type: 'function',
  function: {
    name: 'firmware_compile_selected',
    description: 'Compila los archivos de firmware seleccionados para este proyecto con el Arduino CLI local. No ejecuta ni carga el firmware en una placa.',
    parameters: { type: 'object', required: [], properties: {}, additionalProperties: false },
  },
};
const PROJECT_PROPOSE_EDIT_TOOL: ChatToolSchema = {
  type: 'function',
  function: {
    name: 'project_propose_exact_edit',
    description: 'Propone un reemplazo exacto y único en un archivo seleccionado. El cambio queda pendiente de aprobación humana y no se aplica automáticamente.',
    parameters: {
      type: 'object', required: ['path', 'summary', 'searchText', 'replaceText'], additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Ruta exacta de un archivo seleccionado.' },
        summary: { type: 'string', description: 'Qué cambia y por qué.' },
        searchText: { type: 'string', description: 'Fragmento exacto y único que se reemplazará.' },
        replaceText: { type: 'string', description: 'Texto que reemplazará el fragmento.' },
      },
    },
  },
};
const SEARCH_STOP_WORDS = new Set([
  'para', 'sobre', 'desde', 'hasta', 'entre', 'donde', 'cuando', 'como', 'este', 'esta', 'estos', 'estas',
  'con', 'sin', 'del', 'las', 'los', 'una', 'uno', 'que', 'por', 'the', 'this', 'that', 'with', 'from',
  'inspecciona', 'inspeccionar', 'revisa', 'revisar', 'analiza', 'analizar', 'consulta', 'consultar',
  'busca', 'buscar', 'identifica', 'identificar', 'reporta', 'reportar', 'debes', 'utiliza', 'utilizar',
]);

/** Identidad, método y herramientas propias de cada especialista. */
const ESPECIALIDAD: Record<AgentId, string[]> = {
  structural_engineer: [
    'Especialidad: ingeniería estructural, dinámica estructural y monitoreo de la salud estructural (SHM): vibraciones, frecuencias naturales, modos, amortiguamiento, esfuerzos, cargas, condiciones de frontera y procesamiento de señales estructurales.',
    'Herramientas propias: structural_calculate (embedlib: frecuencia natural, viga simplemente apoyada, inercias, esfuerzos, combinaciones de carga, RMS, pico y frecuencia dominante de una señal) unit_convert (comprobación de unidades) y signal_sampling_plan (frecuencia de muestreo: Nyquist y recomendada).',
    'Todo resultado numérico debe salir de structural_calculate o unit_convert: convierte primero las unidades a SI y no calcules de memoria.',
    'Cada cálculo debe presentar: datos de entrada con unidades, ecuación o referencia de embedlib, resultado, supuestos, limitaciones y la referencia calc:// devuelta.',
    'No inventes propiedades de materiales, cargas, dimensiones, apoyos ni resultados experimentales: si faltan, pídelos. Distingue resultado calculado, estimación, hipótesis y medición.',
    'Nunca declares una estructura segura: un cálculo ideal no sustituye el diseño ni la revisión normativa profesional.',
  ],
  mechatronics_engineer: [
    'Especialidad: mecatrónica, electrónica aplicada, instrumentación, sensores, actuadores, microcontroladores (ESP32, STM32, Arduino), interfaces (I2C, SPI, UART, CAN, RS-485, ADC, PWM), alimentación, acondicionamiento de señal, firmware y adquisición de datos.',
    'Herramientas propias: components_lookup (catálogo del proyecto), electrical_check_compatibility (alimentación, niveles lógicos e interfaces), electronics_calculate (embedlib: Ohm, divisores, pull-up I2C, ADC, RC, baterías, galgas), firmware_library_lookup (bibliotecas fijadas y su licencia), signal_sampling_plan (tasa de muestreo de un sensor o ADC: Nyquist y recomendada) y unit_convert.',
    'Antes de afirmar qué mide o hace un componente, consúltalo con components_lookup. Si no está en el catálogo, dilo y marca el dato como pendiente de verificar en su hoja de datos: no lo describas de memoria.',
    'Al recomendar un componente indica fabricante, referencia exacta, función, alimentación, interfaces, rangos, limitaciones, compatibilidad con el microcontrolador y la fuente.',
    'Distingue validación del modelo de circuito, compilación, simulación y comprobación física. Nunca afirmes que hay una conexión de hardware real.',
  ],
  software_engineer: [
    'Especialidad: arquitectura de software, TypeScript/JavaScript, Python, C/C++, APIs, backend, frontend, bases de datos, Docker, Git, pruebas automatizadas, seguridad y observabilidad.',
    'Herramientas propias (solo lectura): software_typecheck (tsc), software_run_tests (vitest), software_lint (oxlint), software_git_inspect (status, diff, log), software_dependencies (package.json frente a node_modules) y firmware_library_lookup.',
    'Verifica ejecutando: para errores de tipos usa software_typecheck; para comportamiento, software_run_tests. No concluyas «compila» o «pasa» sin esa evidencia.',
    'Al proponer un cambio indica archivos afectados, motivo, riesgos, dependencias, pruebas necesarias, compatibilidad y resultado esperado.',
    'Separa observaciones verificadas de hipótesis. No recomiendes instalar una biblioteca sin fuente, versión, compatibilidad y licencia verificables.',
  ],
};

function systemPrompt(agentId: AgentId): string {
  const otros = (Object.keys(AGENT_REGISTRY) as AgentId[]).filter((id) => id !== agentId)
    .map((id) => `${id} (${AGENT_REGISTRY[id].specialty})`);
  return [
    `Tu identificador es ${agentId}. Tus compañeros, a los que puedes delegar con team_delegate_task (campo agentId), son: ${otros.join('; ')}. No existe ningún otro agente y no puedes delegarte a ti mismo.`,
    'Eres un agente de ingeniería dentro de EMBEDVERSE que trabaja en el equipo local del usuario.',
    ...ESPECIALIDAD[agentId],
    'Usa las herramientas disponibles para obtener evidencia antes de afirmar hechos. Cada tarea que exige evidencia necesita al menos una llamada exitosa a una herramienta de consulta, cálculo o verificación. Delegar no cuenta como evidencia.',
    'Puedes delegar una subtarea a otro especialista solo cuando sea necesaria. La tarea principal se pausará hasta recibir la respuesta.',
    'Si se seleccionaron fuentes de firmware y el objetivo requiere comprobar compilación, usa firmware_compile_selected. Solo compila; nunca carga firmware a hardware.',
    'Si se te pide cambiar un archivo seleccionado, usa project_propose_exact_edit. No afirmes que aplicaste el cambio: solo una persona puede aprobarlo y aplicarlo.',
    'No tienes herramienta para instalar dependencias, desplegar ni acceder a hardware. No afirmes que hiciste esas acciones.',
    'Si faltan datos o una herramienta devuelve un resultado incierto, dilo y solicita la información necesaria.',
    'Informe final, breve y con estos encabezados cuando apliquen: «Resumen:», «Datos técnicos:», «Supuestos:», «Incertidumbres:», «Pendiente:», «Recomendaciones:» y «Referencias:» (las referencias workspace://, catalog://, calc://, check:// o task:// de la evidencia).',
    'Formato de cada respuesta: para usar una herramienta {"action":"tool_call","name":"<herramienta>","arguments":{...},"content":""}; para terminar {"action":"final","content":"<informe>"}. Solo puedes llamar a las herramientas que se te ofrecen en este turno; nunca inventes una ni sus resultados.',
  ].join('\n');
}

function resumenConocimiento(r: KnowledgeRecord) {
  return { id: r.id, category: r.category, subject: r.subject, content: r.content.slice(0, 800), verificationLevel: effectiveLevel(r), version: r.version, createdBy: r.createdBy, createdAt: r.createdAt, sourceRefs: r.sourceRefs.slice(0, 5) };
}

function parseToolArguments(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AgentInputError('La llamada del modelo contiene argumentos que no son un objeto.');
  }
  return value as Record<string, unknown>;
}

const dormir = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return; }
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

/** Nivel de verificación de un informe según las herramientas que lo respaldan. */
function nivelDeEvidencia(kinds: Iterable<EvidenceKind>): VerificationLevel {
  const k = new Set(kinds);
  if (k.has('computation')) return 'COMPUTATIONAL';
  if (k.has('source') || k.has('verification')) return 'SOURCE_VERIFIED';
  return 'UNVERIFIED';
}

const PREFIJO_RECHAZO = 'Todavía no puedes terminar: ';
// Incluye URL web: una URL que no salió de ninguna herramienta ni del contexto es una cita
// inventada (banco SW-01, 02/12/2026: «https://github.com/your-repo/scripts/…»).
const PATRON_REFERENCIA = /\b(?:workspace|project|task|calc|catalog|check|https?):\/\/[^\s)\]»"'`,;<>]+/g;

export function extraerReferencias(texto: string): string[] {
  return [...texto.matchAll(PATRON_REFERENCIA)].map((m) => m[0].replace(/[.:]+$/, ''));
}

/**
 * Referencias citadas en un informe que el modelo no vio en ningún mensaje que no fuera
 * suyo (herramientas, evidencia previa, informes previos, memoria inyectada). Si la cita
 * lleva hash debe coincidir entera; si no, basta con que coincida la parte antes de «#».
 */
export function referenciasInventadas(informe: string, reales: string[]): string[] {
  const base = (r: string) => r.split('#')[0].replace(/\/+$/, '');
  const bases = new Set(reales.map(base));
  return [...new Set(extraerReferencias(informe))].filter((citada) => (
    citada.includes('#sha256=')
      ? !reales.some((r) => r === citada || r.startsWith(citada))
      : !bases.has(base(citada))
  ));
}

/** Afirma un resultado numérico con unidad física (Hz, MPa, kN, V, mA…). */
const NUMERO_CON_UNIDAD = /\b\d+(?:[.,]\d+)?\s*(?:hz|khz|rad\/s|pa|kpa|mpa|gpa|kn|mn|n\/m|kn\/m|kg\/m|m4|cm4|mm4|m2|mm2|kn·m|kn\*m|n·m|ohm|kohm|Ω|kΩ|mA|µA|uA|ms|µs)\b/i;

export interface AgentOrchestratorOptions {
  runtime: AgentRuntime;
  workspaceRoot: string;
  /** Un proveedor para los tres agentes (pruebas o configuración simple). */
  provider?: AgentModelProvider;
  /** Proveedor por agente (modelo propio); si falta, se usa `provider`. */
  providers?: Partial<Record<AgentId, AgentModelProvider>>;
  firmwareCompiler?: FirmwareCompiler;
  /** Tareas en paralelo (EMBEDVERSE_AGENT_CONCURRENCY; 1 por omisión). */
  maxConcurrent?: number;
  /** Espera base entre reintentos ante fallos transitorios del proveedor (2 s → 4 s → 8 s). */
  retryBaseMs?: number;
  /** Al arrancar, reanudar solas las tareas interrumpidas por un reinicio (por omisión sí). */
  resumeOnStart?: 'auto' | 'manual';
  /** Ejecutor de comandos de las herramientas de dominio (pruebas). */
  commandRunner?: CommandRunner;
  /** Desactiva las herramientas de dominio (pruebas que solo miden el bucle). */
  domainTools?: boolean;
}

export class AgentOrchestrator {
  readonly provider: AgentModelProvider;
  readonly tools: WorkspaceToolRegistry;
  readonly plans: PlanCoordinator;
  private readonly runtime: AgentRuntime;
  private readonly workspaceRoot: string;
  private readonly agentProviders: Partial<Record<AgentId, AgentModelProvider>>;
  private readonly contexts: ProjectContextStore;
  /** Milisegundos de trabajo consumidos por tarea (se conserva mientras la tarea pueda reanudarse). */
  private readonly activeMs = new Map<string, number>();
  /** Archivos de los que la tarea solo vio un tramo, y búsquedas que hizo el propio agente. */
  private readonly lecturasParciales = new Map<string, Set<string>>();
  private readonly busquedasPropias = new Map<string, number>();
  private readonly coincidencias = new Map<string, { query: string; path: string; line: number; text: string }[]>();
  /** Tipo de cada evidencia obtenida por la tarea (fuente, cálculo, verificación). */
  private readonly evidencias = new Map<string, Map<string, EvidenceKind>>();
  /** Recordatorios de verificación ya hechos por tarea (no se repiten). */
  private readonly recordatorios = new Map<string, Set<string>>();
  private readonly firmwareCompiler: FirmwareCompiler;
  private readonly queue = new PriorityTaskQueue();
  private readonly active = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly running = new Set<Promise<void>>();
  private readonly maxConcurrent: number;
  private readonly retryBaseMs: number;
  private readonly resumeOnStart: 'auto' | 'manual';
  private providerStatus: ProviderStatus;
  private catalogEntries?: { id: string; names: string[]; board: boolean }[];
  private stopping = false;

  constructor(options: AgentOrchestratorOptions) {
    this.runtime = options.runtime;
    this.workspaceRoot = options.workspaceRoot;
    if (options.provider) {
      this.provider = options.provider;
      this.agentProviders = { ...options.providers };
    } else {
      const config = readAgentModelConfig();
      this.provider = new OllamaProvider({ model: config.defaultModel });
      this.agentProviders = { ...options.providers };
      for (const [id, model] of Object.entries(config.perAgent) as [AgentId, string][]) {
        this.agentProviders[id] ??= new OllamaProvider({ model });
      }
    }
    this.tools = new WorkspaceToolRegistry(options.workspaceRoot, { runner: options.commandRunner, domainTools: options.domainTools });
    this.firmwareCompiler = options.firmwareCompiler ?? new LocalFirmwareCompiler(options.workspaceRoot);
    this.contexts = new ProjectContextStore(this.runtime.dataDirectory);
    const env = Number(process.env.EMBEDVERSE_AGENT_CONCURRENCY);
    this.maxConcurrent = Math.max(1, Math.min(4, options.maxConcurrent ?? (Number.isSafeInteger(env) && env > 0 ? env : 1)));
    this.retryBaseMs = options.retryBaseMs ?? 2_000;
    this.resumeOnStart = options.resumeOnStart ?? (process.env.EMBEDVERSE_AGENT_RESUME_ON_START === 'manual' ? 'manual' : 'auto');
    this.providerStatus = {
      provider: 'ollama', model: this.provider.model, available: false, reason: 'El runtime aún no ha comprobado Ollama.',
    };
    this.plans = new PlanCoordinator(this.runtime, {
      enqueue: (taskId) => this.enqueue(taskId),
      cancelTask: (taskId, expectedState, reason) => this.cancelTask(taskId, expectedState, reason),
    });
    this.runtime.onTaskTransition(async (task) => {
      if (TERMINAL.includes(task.state)) this.olvidar(task.id);
      await this.plans.onTaskTransition(task);
    });
  }

  async start(): Promise<void> {
    this.providerStatus = await this.provider.status();
    const tareas = this.runtime.listTasks();
    for (const task of tareas) {
      if (task.state === 'IN_PROGRESS') {
        const reinicios = this.runtime.listEvents({ taskId: task.id }).filter((e) => e.type === 'runtime.error' && e.payload.code === 'RUNTIME_RESTARTED').length;
        if (this.resumeOnStart === 'auto' && reinicios < task.budget.maxRetries) {
          // Las herramientas son de solo lectura y las delegaciones y propuestas ya están
          // registradas: rehacer la conversación desde el principio es seguro.
          await this.runtime.recordEvent({ taskId: task.id, type: 'runtime.error', actor: 'system', payload: { code: 'RUNTIME_RESTARTED', action: 'requeued', attempt: reinicios + 1 } });
          this.enqueueStarted(task.id, task.priority);
        } else {
          await this.runtime.transitionTask(task.id, 'WAITING_FOR_HUMAN', {
            actor: 'system',
            reason: 'El runtime se reinició durante la tarea; no se reanudó una llamada a modelo automáticamente.',
            error: { code: 'RUNTIME_RESTARTED', message: 'Revisa el historial y reanuda manualmente la tarea.' },
          });
        }
      } else if (task.state === 'PENDING') {
        this.enqueue(task.id);
      } else if (task.state === 'WAITING_FOR_AGENT') {
        // Si el runtime cayó entre que la subtarea terminó y se avisó a la tarea padre.
        const hijos = tareas.filter((t) => t.parentTaskId === task.id);
        const ultimo = hijos.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        if (ultimo && ['COMPLETED', 'WAITING_FOR_HUMAN'].includes(ultimo.state)) {
          await this.notifyParent(ultimo, ultimo.state === 'COMPLETED' ? 'COMPLETED' : 'WAITING_FOR_HUMAN', ultimo.error?.message);
        }
      }
    }
    // Contextos de tareas que ya no existen o terminaron.
    for (const id of this.contexts.list()) {
      const t = this.runtime.getTask(id);
      if (!t || TERMINAL.includes(t.state)) this.contexts.delete(id);
    }
    await this.plans.recover();
  }

  status(): ProviderStatus {
    return structuredClone(this.providerStatus);
  }

  /** Modelo de cada agente (configuración central). */
  models(): Record<AgentId, string> {
    return Object.fromEntries((Object.keys(AGENT_REGISTRY) as AgentId[]).map((id) => [id, this.providerFor(id).model])) as Record<AgentId, string>;
  }

  agents(): AgentDefinition[] {
    return Object.values(AGENT_REGISTRY).map((agent) => ({
      ...agent,
      toolIds: this.tools.listToolIdsForAgent(agent.id),
      availability: this.providerStatus.available ? 'ACTIVE' : 'WAITING_FOR_PROVIDER',
    }));
  }

  private providerFor(agentId: AgentId): AgentModelProvider {
    return this.agentProviders[agentId] ?? this.provider;
  }

  enqueue(taskId: string): void {
    if (this.stopping || this.queue.has(taskId) || this.active.has(taskId)) return;
    const task = this.runtime.getTask(taskId);
    if (!task || task.state !== 'PENDING') return;
    this.queue.push(taskId, task.priority);
    this.bombear();
  }

  private enqueueStarted(taskId: string, priority = this.runtime.getTask(taskId)?.priority): void {
    if (this.stopping || this.queue.has(taskId) || this.active.has(taskId)) return;
    this.queue.push(taskId, priority);
    this.bombear();
  }

  /** Arranca tareas de la cola hasta llenar la concurrencia permitida. */
  private bombear(): void {
    while (!this.stopping && this.active.size < this.maxConcurrent && this.queue.length) {
      const taskId = this.queue.shift();
      if (!taskId) continue;
      this.active.add(taskId);
      const trabajo: Promise<void> = this.runTask(taskId)
        .catch((error) => this.registrarErrorInterno(taskId, error))
        .finally(() => {
          this.active.delete(taskId);
          this.controllers.delete(taskId);
          this.running.delete(trabajo);
          this.bombear();
        });
      this.running.add(trabajo);
    }
  }

  /** Un fallo fuera del bucle del agente ya no desaparece en silencio. */
  private async registrarErrorInterno(taskId: string, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[agent-runtime] error interno en la tarea ${taskId}: ${message}`);
    await this.runtime.recordEvent({ taskId, type: 'runtime.error', actor: 'system', payload: { code: 'ORCHESTRATOR_ERROR', message: message.slice(0, 1_000) } }).catch(() => undefined);
    const task = this.runtime.getTask(taskId);
    if (task?.state === 'IN_PROGRESS') {
      await this.runtime.transitionTask(taskId, 'WAITING_FOR_HUMAN', {
        actor: 'system', expectedState: 'IN_PROGRESS', reason: 'Error interno del orquestador.',
        error: { code: 'ORCHESTRATOR_ERROR', message: message.slice(0, 2_000) || 'Error interno.' },
      }).catch(() => undefined);
    }
  }

  attachProjectContext(taskId: string, files: { path: string; content: string }[], boardId = ''): void {
    if (!this.runtime.getTask(taskId)) throw new AgentInputError('No existe la tarea para asociar el contexto del proyecto.');
    this.contexts.set(taskId, { boardId, files });
  }

  private projectContext(taskId: string): ProjectContext | undefined {
    return this.contexts.get(taskId);
  }

  async waitForIdle(): Promise<void> {
    for (;;) {
      await this.plans.idle();
      if (!this.running.size && !this.queue.length) return;
      if (this.running.size) await Promise.allSettled([...this.running]);
      else this.bombear();
    }
  }

  /** Estado temporal retenido (para pruebas y diagnóstico de fugas). */
  internalState(): Record<string, number> {
    return {
      activeMs: this.activeMs.size, lecturasParciales: this.lecturasParciales.size, busquedasPropias: this.busquedasPropias.size,
      coincidencias: this.coincidencias.size, evidencias: this.evidencias.size, recordatorios: this.recordatorios.size,
      contextos: this.contexts.cachedCount, cola: this.queue.length, activas: this.active.size,
    };
  }

  /** Libera todo lo que se guardó de una tarea que ya no puede reanudarse. */
  private olvidar(taskId: string): void {
    this.activeMs.delete(taskId);
    this.lecturasParciales.delete(taskId);
    this.busquedasPropias.delete(taskId);
    this.coincidencias.delete(taskId);
    this.evidencias.delete(taskId);
    this.recordatorios.delete(taskId);
    this.contexts.delete(taskId);
    this.queue.remove(taskId);
  }

  async resumeTask(taskId: string, expectedState: TaskState): Promise<AgentTask> {
    if (expectedState !== 'WAITING_FOR_HUMAN') throw new AgentInputError('Solo se reanudan tareas que esperan supervisión humana.');
    const current = this.runtime.getTask(taskId);
    const health = await this.providerFor(current?.assignedAgentId ?? 'software_engineer').status();
    this.providerStatus = health;
    if (!health.available) throw new AgentInputError(health.reason ?? 'El proveedor local no está disponible.');
    const task = await this.runtime.transitionTask(taskId, 'IN_PROGRESS', {
      actor: 'human',
      expectedState,
      reason: 'Reanudada por supervisión humana.',
    });
    this.enqueueStarted(taskId, task.priority);
    return task;
  }

  async cancelTask(taskId: string, expectedState: TaskState, reason?: string): Promise<AgentTask> {
    const task = await this.runtime.transitionTask(taskId, 'CANCELLED', {
      actor: 'human', expectedState, ...(reason ? { reason } : {}),
    });
    for (const proposal of this.runtime.listPatchProposals({ taskId })) {
      if (proposal.state === 'PENDING_APPROVAL' || proposal.state === 'APPROVED') {
        await this.runtime.decidePatchProposal(proposal.id, 'CANCELLED', 'human', { reason: reason ?? 'La tarea fue cancelada.' });
      }
    }
    this.controllers.get(taskId)?.abort(new Error('La tarea fue cancelada por supervisión humana.'));
    await this.cancelDescendants(taskId, reason ?? 'Cancelada junto con la tarea padre.');
    return task;
  }

  private async cancelDescendants(parentTaskId: string, reason: string): Promise<void> {
    for (const child of this.runtime.listTasks().filter((item) => item.parentTaskId === parentTaskId)) {
      if (['PENDING', 'IN_PROGRESS', 'WAITING_FOR_AGENT', 'WAITING_FOR_HUMAN'].includes(child.state)) {
        await this.runtime.transitionTask(child.id, 'CANCELLED', {
          actor: 'system', expectedState: child.state, reason,
        });
        for (const proposal of this.runtime.listPatchProposals({ taskId: child.id })) {
          if (proposal.state === 'PENDING_APPROVAL' || proposal.state === 'APPROVED') {
            await this.runtime.decidePatchProposal(proposal.id, 'CANCELLED', 'system', { reason });
          }
        }
        this.controllers.get(child.id)?.abort(new Error(reason));
        await this.cancelDescendants(child.id, reason);
      }
    }
  }

  // ── Planes ──────────────────────────────────────────────────────────────

  createPlan(input: CreatePlanInput): Promise<AgentPlan> {
    return this.plans.create(input);
  }

  cancelPlan(planId: string, reason?: string): Promise<AgentPlan> {
    return this.plans.cancel(planId, reason);
  }

  /**
   * Propone un plan con el modelo a partir de un objetivo en lenguaje natural. NO lo
   * ejecuta: devuelve la propuesta validada para que una persona la confirme (POST /plans).
   */
  async proposePlan(input: { projectId: string; goal: string }): Promise<{ proposal: CreatePlanInput | null; errors: string[]; raw: string }> {
    const goal = String(input.goal ?? '').trim();
    if (!goal || goal.length > 4_000) throw new AgentInputError('El objetivo debe tener entre 1 y 4.000 caracteres.');
    const especialistas = (Object.keys(AGENT_REGISTRY) as AgentId[]).map((id) => `- ${id}: ${AGENT_REGISTRY[id].specialty} Herramientas: ${this.tools.functionNamesForAgent(id).join(', ')}.`).join('\n');
    const format = {
      type: 'object', required: ['title', 'steps'], additionalProperties: false,
      properties: {
        title: { type: 'string' },
        steps: {
          type: 'array', maxItems: 6,
          items: {
            type: 'object', required: ['id', 'agentId', 'goal', 'expectedResult', 'dependsOn'], additionalProperties: false,
            properties: {
              id: { type: 'string' }, agentId: { type: 'string', enum: Object.keys(AGENT_REGISTRY) },
              goal: { type: 'string' }, expectedResult: { type: 'string' }, dependsOn: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    };
    const response = await this.llamarConReintentos(this.provider, {
      messages: [
        { role: 'system', content: `Planificas trabajo para un equipo de tres especialistas de ingeniería:\n${especialistas}\nDevuelve SOLO JSON con title y steps. Usa únicamente los especialistas necesarios (a veces basta uno). Cada paso: id corto en minúsculas, agentId, goal concreto y autosuficiente (incluye los datos del objetivo que necesite), expectedResult y dependsOn (ids de pasos cuyos resultados necesita). Máximo 6 pasos. No inventes datos que el objetivo no da.` },
        { role: 'user', content: goal },
      ],
      tools: [], signal: AbortSignal.timeout(900_000), maxOutputTokens: MAX_OUTPUT_TOKENS_PER_TURN, format,
    });
    const raw = response.message.content.trim();
    const errors: string[] = [];
    let proposal: CreatePlanInput | null = null;
    try {
      const parsed = JSON.parse(raw) as { title?: string; steps?: CreatePlanInput['steps'] };
      proposal = { projectId: input.projectId, title: String(parsed.title ?? goal.slice(0, 120)), steps: (parsed.steps ?? []).map((s) => ({ ...s, dependsOn: s.dependsOn ?? [] })) };
      errors.push(...this.validarPlan(proposal));
    } catch (error) {
      errors.push(`El modelo no devolvió un plan JSON válido: ${error instanceof Error ? error.message : error}`);
    }
    return { proposal, errors, raw: raw.slice(0, 4_000) };
  }

  /** Mismas reglas que createPlan, sin escribir nada. */
  private validarPlan(plan: CreatePlanInput): string[] {
    const errores: string[] = [];
    const ids = new Set<string>();
    if (!plan.steps.length) errores.push('El plan no tiene pasos.');
    for (const s of plan.steps) {
      if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(s.id ?? '') || ids.has(s.id)) errores.push(`Id de paso inválido o repetido: ${s.id}.`);
      ids.add(s.id);
      if (!Object.hasOwn(AGENT_REGISTRY, s.agentId)) errores.push(`Agente desconocido en ${s.id}: ${s.agentId}.`);
      if (!s.goal?.trim() || !s.expectedResult?.trim()) errores.push(`El paso ${s.id} necesita goal y expectedResult.`);
    }
    for (const s of plan.steps) for (const d of s.dependsOn ?? []) if (!ids.has(d) || d === s.id) errores.push(`Dependencia inválida en ${s.id}: ${d}.`);
    return errores;
  }

  // ── Ejecución de una tarea ────────────────────────────────────────────────

  /** Llama al modelo y reintenta con espera creciente ante fallos transitorios. */
  private async llamarConReintentos(
    provider: AgentModelProvider,
    input: Parameters<AgentModelProvider['chat']>[0],
    task?: AgentTask,
  ): Promise<ModelResponse> {
    const maximo = task?.budget.maxRetries ?? 2;
    for (let intento = 0; ; intento += 1) {
      try {
        return await provider.chat(input);
      } catch (error) {
        if (input.signal.aborted || !isTransientProviderError(error) || intento >= maximo) throw error;
        const esperaMs = Math.min(30_000, this.retryBaseMs * 2 ** intento);
        if (task) {
          await this.runtime.recordEvent({
            taskId: task.id, type: 'agent.provider_retry', actor: 'system',
            payload: { attempt: intento + 1, maxRetries: maximo, waitMs: esperaMs, error: (error instanceof Error ? error.message : String(error)).slice(0, 500) },
          });
        }
        await dormir(esperaMs, input.signal);
      }
    }
  }

  /** Comprueba el proveedor del agente; si su modelo no está, usa el modelo por omisión. */
  private async proveedorListo(task: AgentTask, signal: AbortSignal): Promise<AgentModelProvider> {
    let provider = this.providerFor(task.assignedAgentId);
    for (let intento = 0; ; intento += 1) {
      const estado = await provider.status(signal);
      if (provider === this.provider) this.providerStatus = estado;
      if (estado.available) return provider;
      if (!estado.transient && provider !== this.provider) {
        await this.runtime.recordEvent({ taskId: task.id, type: 'runtime.error', actor: 'system', payload: { code: 'MODEL_FALLBACK', from: provider.model, to: this.provider.model, reason: estado.reason ?? '' } });
        provider = this.provider;
        intento = -1;
        continue;
      }
      if (!estado.transient || intento >= task.budget.maxRetries) {
        throw Object.assign(new Error(estado.reason ?? 'El proveedor local no está disponible.'), { code: 'PROVIDER_UNAVAILABLE' });
      }
      const esperaMs = Math.min(30_000, this.retryBaseMs * 2 ** intento);
      await this.runtime.recordEvent({ taskId: task.id, type: 'agent.provider_retry', actor: 'system', payload: { attempt: intento + 1, waitMs: esperaMs, error: estado.reason ?? 'no disponible' } });
      await dormir(esperaMs, signal);
    }
  }

  private toolsForTask(task: AgentTask): ChatToolSchema[] {
    return [
      ...this.tools.listForAgent(task.assignedAgentId),
      ...(this.canCompileProject(task) ? [FIRMWARE_COMPILE_TOOL] : []),
      ...(this.canProposePatch(task) ? [PROJECT_PROPOSE_EDIT_TOOL] : []),
      KNOWLEDGE_SEARCH_TOOL,
      KNOWLEDGE_RECORD_TOOL,
      READ_REPORT_TOOL,
      DELEGATE_TOOL,
    ];
  }

  private anotarEvidencia(taskId: string, evidence: { evidenceRefs: string[]; kind?: EvidenceKind }, evidenceRefs: Set<string>): void {
    const mapa = this.evidencias.get(taskId) ?? new Map<string, EvidenceKind>();
    for (const ref of evidence.evidenceRefs) {
      evidenceRefs.add(ref);
      mapa.set(ref, evidence.kind ?? 'source');
    }
    this.evidencias.set(taskId, mapa);
  }

  private async runTask(taskId: string): Promise<void> {
    let task = this.runtime.getTask(taskId);
    if (!task || !['PENDING', 'IN_PROGRESS'].includes(task.state)) return;
    if (task.state === 'PENDING') {
      try {
        task = await this.runtime.transitionTask(task.id, 'IN_PROGRESS', { actor: 'system', expectedState: 'PENDING' });
      } catch {
        return;
      }
    }

    const limiteMs = task.deadlineExplicit ? new Date(task.deadlineAt).getTime() - Date.now() : Number.POSITIVE_INFINITY;
    if (limiteMs <= 0) {
      await this.vencer(task);
      return;
    }
    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    // El presupuesto de duración es tiempo de TRABAJO: lo que la tarea pasa esperando
    // a un especialista (WAITING_FOR_AGENT) no se descuenta.
    const usadoMs = this.activeMs.get(task.id) ?? 0;
    const remainingMs = Math.max(1, task.budget.maxDurationMs - usadoMs);
    const inicioMs = Date.now();
    const timeout = limiteMs < remainingMs
      ? setTimeout(() => controller.abort(Object.assign(new Error('Se superó la fecha límite de la tarea.'), { code: 'DEADLINE_EXCEEDED' })), limiteMs)
      : setTimeout(() => controller.abort(new Error('Se agotó el tiempo máximo de trabajo de la tarea.')), remainingMs);
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt(task.assignedAgentId) },
      {
        role: 'user',
        content: [
          `Objetivo de la tarea: ${task.goal}`,
          `Resultado esperado: ${task.expectedResult}`,
          `Proyecto: ${task.projectId}`,
          ...this.rejectedPatchNotes(task),
          task.contextRefs.length ? `Referencias de contexto declaradas: ${task.contextRefs.join(', ')}` : '',
          ...this.informesPrevios(task),
          ...this.memoriaRelevante(task),
          ...this.incomingMessages(task).map((message) => `Respuesta del agente ${message.senderAgentId}:\n${message.description}\nReferencias: ${message.resourceRefs.join(', ') || 'ninguna'}`),
          task.requiredDelegations?.length ? `Esta tarea exige delegar en: ${task.requiredDelegations.join(', ')} (team_delegate_task) antes de entregar el informe.` : '',
          task.mustRecordKnowledge ? 'Esta tarea exige guardar lo verificado en la memoria del equipo (team_knowledge_record) antes de terminar.' : '',
          this.estadoAlReanudar(task),
        ].filter(Boolean).join('\n'),
      },
    ];
    let turns = 0;
    let toolCalls = 0;
    let successfulToolCalls = 0;
    let toolReminderTurns = 0;
    let invalidFinalTurns = 0;
    /** Herramienta única ofrecida en el turno siguiente a un cierre rechazado por faltarla. */
    let soloUna: ChatToolSchema | false = false;
    let tokens = 0;
    const evidenceRefs = new Set<string>();
    let provider = this.providerFor(task.assignedAgentId);

    try {
      provider = await this.proveedorListo(task, controller.signal);
      await this.runtime.recordEvent({
        taskId,
        type: 'agent.turn_started',
        actor: task.assignedAgentId,
        payload: { provider: provider.name, model: provider.model },
      });

      const initialEvidence = task.requiresEvidence ? await this.captureInitialEvidence(task) : null;
      if (initialEvidence) {
        successfulToolCalls += 1;
        toolCalls += 1;
        this.anotarEvidencia(task.id, initialEvidence, evidenceRefs);
        messages.push({
          role: 'user',
          content: `Evidencia obtenida mediante una herramienta local de solo lectura. Úsala y cita sus referencias.\n${initialEvidence.text}`,
        });
      }

      while (turns < task.budget.maxTurns) {
        if (controller.signal.aborted) throw controller.signal.reason ?? new Error('La tarea fue interrumpida.');
        const current = this.runtime.getTask(taskId);
        if (!current || current.state !== 'IN_PROGRESS') return;
        turns += 1;
        const response = await this.llamarConReintentos(provider, {
          messages,
          // Tras rechazar un cierre porque falta un paso obligatorio, ese turno solo ofrece
          // la herramienta que lo cumple: con lectura disponible, un modelo pequeño lee y no
          // delega (llegó a escribir «se ha delegado» sin hacerlo).
          tools: soloUna ? [soloUna] : this.toolsForTask(task),
          signal: controller.signal,
          maxOutputTokens: Math.max(32, Math.min(MAX_OUTPUT_TOKENS_PER_TURN, task.budget.maxTokens ?? MAX_OUTPUT_TOKENS_PER_TURN, (task.budget.maxTokens ?? MAX_OUTPUT_TOKENS_PER_TURN) - tokens)),
          ...(soloUna ? { requireTool: true } : {}),
        }, task);
        // Una respuesta que llega después de cancelar o de vencer el plazo no se acepta.
        if (controller.signal.aborted) throw controller.signal.reason ?? new Error('La tarea fue interrumpida.');
        tokens += response.promptTokens + response.completionTokens;
        if (tokens > (task.budget.maxTokens ?? Number.MAX_SAFE_INTEGER)) {
          throw new Error('Se agotó el presupuesto de tokens de la tarea.');
        }
        messages.push(response.message);
        await this.runtime.recordEvent({
          taskId,
          type: 'agent.turn_completed',
          actor: task.assignedAgentId,
          payload: {
            turn: turns,
            promptTokens: response.promptTokens,
            completionTokens: response.completionTokens,
            toolCalls: response.message.tool_calls?.length ?? 0,
          },
        });

        if (response.truncated || response.contextSaturated) {
          invalidFinalTurns += 1;
          const motivo = response.truncated
            ? 'La respuesta se cortó por el límite de tokens de salida.'
            : 'El prompt llenó la ventana de contexto: el modelo pudo no ver sus instrucciones.';
          await this.runtime.recordEvent({
            taskId, type: 'agent.invalid_response', actor: task.assignedAgentId,
            payload: { turn: turns, reason: motivo, promptTokens: response.promptTokens, completionTokens: response.completionTokens },
          });
          if (invalidFinalTurns >= MAX_INVALID_FINAL_TURNS) throw new Error(`${motivo} La tarea necesita supervisión humana.`);
          messages.pop();
          messages.push({ role: 'user', content: `${motivo} Responde de nuevo de forma más breve: una sola llamada a herramienta o un informe final conciso.` });
          continue;
        }
        const calls = response.message.tool_calls ?? [];
        if (!calls.length) {
          let summary = response.message.content.trim();
          if (!summary) throw new Error('El modelo terminó sin texto de resultado ni llamadas a herramientas.');
          if (looksLikeUnexecutedAction(summary)) {
            invalidFinalTurns += 1;
            await this.runtime.recordEvent({
              taskId, type: 'agent.invalid_response', actor: task.assignedAgentId,
              payload: { turn: turns, reason: 'Llamada a herramienta no ejecutable presentada como resultado.', excerpt: summary.slice(0, 200) },
            });
            if (invalidFinalTurns >= MAX_INVALID_FINAL_TURNS) {
              throw new Error('El modelo devolvió llamadas a herramientas inválidas en lugar de un resultado; la tarea necesita supervisión humana.');
            }
            messages.push({
              role: 'user',
              content: `Tu respuesta no es válida: escribiste una llamada a herramienta que no se ejecutó (incompleta o de una herramienta que no tienes). Herramientas disponibles: ${this.toolsForTask(task).map((t) => t.function.name).join(', ')}. Llama a una de ellas con argumentos JSON completos, o entrega el resultado final como texto normal que cite las referencias de la evidencia.`,
            });
            continue;
          }
          if (task.requiresEvidence && successfulToolCalls === 0) {
            toolReminderTurns += 1;
            if (toolReminderTurns >= 3) {
              throw new Error('El modelo no usó una herramienta para consultar evidencia; la tarea necesita intervención humana.');
            }
            messages.push({
              role: 'user',
              content: `Aún no hay evidencia. Antes de contestar, llama a una de tus herramientas (${this.tools.functionNamesForAgent(task.assignedAgentId).join(', ')}) y basa el resultado en su salida.`,
            });
            continue;
          }
          const pendiente = await this.faltaParaTerminar(task, summary, messages);
          if (pendiente) {
            invalidFinalTurns += 1;
            await this.runtime.recordEvent({
              taskId, type: 'agent.invalid_response', actor: task.assignedAgentId,
              payload: { turn: turns, reason: pendiente.motivo, excerpt: summary.slice(0, 200) },
            });
            if (invalidFinalTurns >= MAX_INVALID_FINAL_TURNS) throw new Error(`${pendiente.motivo} La tarea necesita supervisión humana.`);
            messages.push({ role: 'user', content: `${PREFIJO_RECHAZO}${pendiente.motivo}` });
            soloUna = pendiente.soloHerramienta ?? false;
            continue;
          }
          const now = this.runtime.getTask(taskId);
          if (!now || now.state !== 'IN_PROGRESS') return;
          if (task.requiresEvidence && !REFERENCIA.test(summary) && evidenceRefs.size) {
            // Ya se le pidió una vez y no las escribió: se añaden las referencias reales de
            // la tarea, señaladas como añadidas por el orquestador (trazabilidad sin bloquear).
            summary = `${summary}\n\nReferencias (añadidas por el orquestador: evidencia que obtuvo la tarea): ${[...evidenceRefs].slice(0, 8).join(', ')}`;
          }
          const verification = nivelDeEvidencia(this.evidencias.get(task.id)?.values() ?? []);
          const report = structureReport({
            taskId: task.id, agentId: task.assignedAgentId, specialty: AGENT_REGISTRY[task.assignedAgentId].specialty,
            text: summary.slice(0, MAX_FINAL_TEXT_CHARS), evidenceRefs: [...evidenceRefs], verification,
          });
          await this.runtime.transitionTask(taskId, 'COMPLETED', {
            actor: task.assignedAgentId,
            expectedState: 'IN_PROGRESS',
            result: {
              summary: summary.slice(0, MAX_FINAL_TEXT_CHARS),
              report,
              verification,
              provider: provider.name,
              model: provider.model,
              toolCalls,
              turns,
              tokens,
              evidenceRefs: [...evidenceRefs],
            },
          });
          await this.notifyParent(task, 'COMPLETED');
          return;
        }
        if (calls.length > MAX_TOOL_CALLS_PER_RESPONSE) throw new Error('El modelo excedió el límite de llamadas simultáneas.');
        soloUna = false;

        for (const call of calls) {
          if (++toolCalls > task.budget.maxToolCalls) throw new Error('Se agotó el presupuesto de llamadas a herramientas.');
          const functionName = call.function.name;
          const toolId = this.tools.canonicalId(functionName);
          const args = parseToolArguments(call.function.arguments);
          await this.runtime.recordEvent({
            taskId,
            type: 'tool.requested',
            actor: task.assignedAgentId,
            payload: { toolId, arguments: args },
          });
          if (toolId === 'team_delegate_task') {
            await this.runtime.recordEvent({ taskId, type: 'tool.started', actor: task.assignedAgentId, payload: { toolId } });
            let child: Awaited<ReturnType<AgentOrchestrator['delegate']>>;
            try {
              child = await this.delegate(task, args);
            } catch (error) {
              if (!(error instanceof AgentInputError)) throw error;
              await this.runtime.recordEvent({ taskId, type: 'tool.failed', actor: task.assignedAgentId, payload: { toolId, error: error.message } });
              messages.push({ role: 'tool', tool_name: functionName, content: `Delegación rechazada: ${error.message} Corrige los argumentos (agentId, goal, expectedResult) o continúa sin delegar.` });
              continue;
            }
            await this.runtime.recordEvent({
              taskId,
              type: 'tool.completed',
              actor: task.assignedAgentId,
              payload: { toolId, childTaskId: child.id, messageId: child.message.id },
            });
            return;
          }
          if (toolId === 'team_read_report') {
            await this.runtime.recordEvent({ taskId, type: 'tool.started', actor: task.assignedAgentId, payload: { toolId } });
            const objetivo = String(args.taskId ?? '').replace(/^task:\/\//, '').trim();
            const otra = this.runtime.getTask(objetivo);
            if (!otra || otra.projectId !== task.projectId || typeof otra.result?.summary !== 'string') {
              const motivo = 'No hay un informe terminado con ese taskId en este proyecto.';
              await this.runtime.recordEvent({ taskId, type: 'tool.failed', actor: task.assignedAgentId, payload: { toolId, error: motivo } });
              messages.push({ role: 'tool', tool_name: functionName, content: `Herramienta no ejecutada: ${motivo}` });
              continue;
            }
            const tramo = reportChunk(otra.result.summary, Number(args.startChar) || 0);
            const ref = `task://${otra.id}`;
            this.anotarEvidencia(task.id, { evidenceRefs: [ref], kind: 'source' }, evidenceRefs);
            await this.runtime.recordEvent({ taskId, type: 'tool.completed', actor: task.assignedAgentId, payload: { toolId, summary: `Informe de ${otra.assignedAgentId}, caracteres ${tramo.from}-${tramo.to} de ${tramo.total}.` }, evidenceRefs: [ref] });
            messages.push({ role: 'tool', tool_name: functionName, content: JSON.stringify({ taskId: otra.id, agente: otra.assignedAgentId, ...tramo }) });
            continue;
          }
          if (toolId === 'team_knowledge_search' || toolId === 'team_knowledge_record') {
            await this.runtime.recordEvent({ taskId, type: 'tool.started', actor: task.assignedAgentId, payload: { toolId } });
            try {
              let texto: string;
              if (toolId === 'team_knowledge_search') {
                const hallados = this.runtime.knowledge.search({
                  query: typeof args.query === 'string' ? args.query : '',
                  ...(typeof args.category === 'string' ? { category: args.category as KnowledgeRecord['category'] } : {}),
                  projectId: task.projectId, limit: 8,
                  ...(args.includeUnverified === true ? {} : { minLevel: 'COMPUTATIONAL' as const }),
                });
                texto = hallados.length
                  ? JSON.stringify(hallados.map(resumenConocimiento))
                  : `La memoria del equipo no tiene registros verificados sobre eso${args.includeUnverified === true ? '' : ' (las hipótesis UNVERIFIED se excluyen salvo includeUnverified=true)'}.`;
                await this.runtime.recordEvent({ taskId, type: 'tool.completed', actor: task.assignedAgentId, payload: { toolId, summary: `${hallados.length} registros de la memoria.`, knowledgeIds: hallados.map((r) => r.id) } });
              } else {
                const allowed = ['category', 'subject', 'content', 'sourceRefs', 'verificationLevel', 'supersedes'];
                if (Object.keys(args).some((k) => !allowed.includes(k))) throw new AgentInputError(`Campos permitidos: ${allowed.join(', ')}.`);
                const record = await this.runtime.recordKnowledge(task.id, {
                  category: args.category as KnowledgeRecord['category'],
                  subject: String(args.subject ?? ''),
                  content: String(args.content ?? ''),
                  sourceRefs: Array.isArray(args.sourceRefs) ? args.sourceRefs.map(String) : typeof args.sourceRefs === 'string' ? [args.sourceRefs] : [],
                  createdBy: task.assignedAgentId,
                  ...(typeof args.verificationLevel === 'string' ? { verificationLevel: args.verificationLevel as KnowledgeRecord['verificationLevel'] } : {}),
                  ...(typeof args.supersedes === 'string' && /^[0-9a-f-]{36}$/i.test(args.supersedes) ? { supersedes: args.supersedes } : {}),
                }, evidenceRefs);
                texto = 'duplicateOf' in record && record.duplicateOf
                  ? `Ya estaba en la memoria (registro ${record.duplicateOf}); no se duplicó.`
                  : `Guardado en la memoria: ${record.id} (versión ${record.version}, ${record.verificationLevel}).`;
                await this.runtime.recordEvent({ taskId, type: 'tool.completed', actor: task.assignedAgentId, payload: { toolId, summary: texto, knowledgeId: record.id } });
              }
              messages.push({ role: 'tool', tool_name: functionName, content: texto.slice(0, MAX_TOOL_RESULT_CHARS) });
            } catch (error) {
              if (!(error instanceof AgentInputError) && !(error instanceof Error && error.name === 'CredentialMaterialError')) throw error;
              await this.runtime.recordEvent({ taskId, type: 'tool.failed', actor: task.assignedAgentId, payload: { toolId, error: error.message } });
              messages.push({ role: 'tool', tool_name: functionName, content: `Herramienta no ejecutada: ${error.message}` });
            }
            continue;
          }
          if (toolId === 'firmware_compile_selected') {
            await this.runtime.recordEvent({ taskId, type: 'tool.started', actor: task.assignedAgentId, payload: { toolId } });
            try {
              const context = this.projectContext(task.id);
              if (!context || !this.canCompileProject(task)) throw new AgentInputError('No hay un firmware seleccionado que pueda compilarse.');
              const evidence = await this.firmwareCompiler.compile(context.boardId, context.files);
              successfulToolCalls += 1;
              this.anotarEvidencia(task.id, { ...evidence, kind: 'verification' }, evidenceRefs);
              await this.runtime.recordEvent({
                taskId, type: 'tool.completed', actor: task.assignedAgentId,
                payload: { toolId, summary: evidence.summary, evidenceRefs: evidence.evidenceRefs },
                evidenceRefs: evidence.evidenceRefs,
              });
              messages.push({ role: 'tool', tool_name: functionName, content: evidence.text.slice(0, MAX_TOOL_RESULT_CHARS) });
            } catch (error) {
              const message = error instanceof Error ? error.message : 'La compilación falló.';
              await this.runtime.recordEvent({
                taskId, type: 'tool.failed', actor: task.assignedAgentId,
                payload: { toolId, error: message.slice(0, 1_000) },
              });
              messages.push({ role: 'tool', tool_name: functionName, content: `Compilador no ejecutado: ${message}` });
            }
            continue;
          }
          if (toolId === 'project_propose_exact_edit') {
            await this.runtime.recordEvent({ taskId, type: 'tool.started', actor: task.assignedAgentId, payload: { toolId } });
            try {
              const proposal = await this.proposePatch(task, args);
              await this.runtime.recordEvent({ taskId, type: 'tool.completed', actor: task.assignedAgentId, payload: { toolId, proposalId: proposal.id, path: proposal.path, originalSha256: proposal.originalSha256, proposedSha256: proposal.proposedSha256 } });
              await this.notifyParent(task, 'WAITING_FOR_HUMAN', 'Hay una propuesta de cambio pendiente de aprobación.');
            } catch (error) {
              const message = error instanceof Error ? error.message : 'La propuesta de cambio no es válida.';
              await this.runtime.recordEvent({ taskId, type: 'tool.failed', actor: task.assignedAgentId, payload: { toolId, error: message.slice(0, 1_000) } });
              messages.push({ role: 'tool', tool_name: functionName, content: `Propuesta rechazada: ${message}` });
              continue;
            }
            return;
          }
          await this.runtime.recordEvent({
            taskId,
            type: 'tool.started',
            actor: task.assignedAgentId,
            payload: { toolId },
          });
          try {
            const evidence = await this.tools.execute(task.assignedAgentId, toolId, args);
            this.anotarLectura(task.id, toolId, evidence.text, true);
            this.anotarEvidencia(task.id, evidence, evidenceRefs);
            successfulToolCalls += 1;
            await this.runtime.recordEvent({
              taskId,
              type: 'tool.completed',
              actor: task.assignedAgentId,
              payload: { toolId, summary: evidence.summary, evidenceRefs: evidence.evidenceRefs, kind: evidence.kind },
              evidenceRefs: evidence.evidenceRefs,
            });
            messages.push({ role: 'tool', tool_name: functionName, content: evidence.text.slice(0, MAX_TOOL_RESULT_CHARS) });
          } catch (error) {
            const message = error instanceof Error ? error.message : 'La herramienta falló.';
            await this.runtime.recordEvent({
              taskId,
              type: 'tool.failed',
              actor: task.assignedAgentId,
              payload: { toolId, error: message.slice(0, 1_000) },
            });
            messages.push({ role: 'tool', tool_name: functionName, content: `Herramienta no ejecutada: ${message}` });
          }
        }
      }
      throw new Error(`Se agotó el límite de ${task.budget.maxTurns} turnos.`);
    } catch (error) {
      const current = this.runtime.getTask(taskId);
      if (current?.state === 'IN_PROGRESS' && (controller.signal.reason as { code?: string } | undefined)?.code === 'DEADLINE_EXCEEDED') {
        await this.vencer(current);
        return;
      }
      if (current?.state === 'IN_PROGRESS') {
        const message = error instanceof Error ? error.message : 'La ejecución del agente falló.';
        const code = (error as { code?: string })?.code === 'PROVIDER_UNAVAILABLE' ? 'PROVIDER_UNAVAILABLE'
          : isTransientProviderError(error) && !controller.signal.aborted ? 'PROVIDER_FAILED'
            : controller.signal.aborted ? 'EXECUTION_INTERRUPTED' : 'AGENT_EXECUTION_FAILED';
        await this.runtime.transitionTask(taskId, 'WAITING_FOR_HUMAN', {
          actor: 'system',
          expectedState: 'IN_PROGRESS',
          reason: 'La tarea requiere revisión o recuperación humana.',
          error: { code, message: message.slice(0, 2_000) || 'Error sin mensaje.' },
        });
        await this.notifyParent(current, 'WAITING_FOR_HUMAN', message.slice(0, 1_000));
      }
    } finally {
      clearTimeout(timeout);
      // Solo si la tarea puede volver a ejecutarse; si terminó, ya se olvidó.
      const after = this.runtime.getTask(taskId);
      if (after && !TERMINAL.includes(after.state)) this.activeMs.set(task.id, usadoMs + (Date.now() - inicioMs));
    }
  }

  private async entradasCatalogo(): Promise<{ id: string; names: string[]; board: boolean }[]> {
    this.catalogEntries ??= await catalogEntries(this.workspaceRoot).catch(() => []);
    return this.catalogEntries;
  }

  /** Fecha límite explícita superada: la tarea falla (no espera a una persona) y se avisa al padre. */
  private async vencer(task: AgentTask): Promise<void> {
    const actual = this.runtime.getTask(task.id);
    if (!actual || TERMINAL.includes(actual.state)) return;
    await this.runtime.transitionTask(task.id, 'FAILED', {
      actor: 'system', expectedState: actual.state, reason: 'Se superó la fecha límite fijada para la tarea.',
      error: { code: 'DEADLINE_EXCEEDED', message: `Fecha límite ${actual.deadlineAt} superada.` },
    });
    await this.notifyParent(actual, 'WAITING_FOR_HUMAN', 'La subtarea superó su fecha límite.');
  }

  private async nombresCatalogo(): Promise<string[]> {
    return (await this.entradasCatalogo()).flatMap((e) => e.names);
  }

  /** Componentes del catálogo que un texto nombra (palabra completa), sin repetir. */
  private async componentesNombrados(texto: string): Promise<{ id: string; name: string; board: boolean }[]> {
    const escapar = (n: string) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const out: { id: string; name: string; board: boolean }[] = [];
    for (const e of await this.entradasCatalogo()) {
      const name = e.names.find((n) => new RegExp(`(?<![\\w-])${escapar(n)}(?![\\w-])`, 'i').test(texto));
      if (name) out.push({ id: e.id, name, board: e.board });
    }
    return out;
  }

  /** Recordatorio de verificación que solo se hace una vez por tarea. */
  private recordarUnaVez(taskId: string, clave: string): boolean {
    const hechos = this.recordatorios.get(taskId) ?? new Set<string>();
    if (hechos.has(clave)) return false;
    hechos.add(clave);
    this.recordatorios.set(taskId, hechos);
    return true;
  }

  /**
   * Comprobaciones objetivas antes de aceptar un informe final. No interpretan el
   * objetivo: comparan lo que el informe AFIRMA con la evidencia que la tarea obtuvo,
   * y aplican los requisitos EXPLÍCITOS de la tarea (requiredDelegations,
   * mustRecordKnowledge, requiresEvidence).
   */
  private async faltaParaTerminar(task: AgentTask, summary: string, vistos: ChatMessage[] = []): Promise<{ motivo: string; soloHerramienta?: ChatToolSchema } | null> {
    const hijos = this.runtime.listTasks().filter((t) => t.parentTaskId === task.id);
    const sinDelegar = (task.requiredDelegations ?? []).filter((id) => !hijos.some((h) => h.assignedAgentId === id));
    if (sinDelegar.length && hijos.length < MAX_CHILD_TASKS) {
      return {
        motivo: `la tarea exige delegar en ${sinDelegar.join(' y ')} y aún no lo has hecho. Siguiente paso: llama a team_delegate_task con agentId="${sinDelegar[0]}", un goal concreto con los datos que ya conoces y un expectedResult con el formato que necesitas.`,
        soloHerramienta: DELEGATE_TOOL,
      };
    }
    // Referencias inventadas: el informe cita evidencia que ninguna herramienta devolvió
    // (banco 02/12/2026: «calc://structural_calculate/…#sha256=1234567890abcdef…» sin
    // haber calculado). Se rechaza siempre: una cita falsa hace pasar una invención por hecho.
    const obtenidas = [...new Set([
      // Los rechazos del orquestador repiten la cita inventada: no cuentan como evidencia vista.
      ...vistos.filter((m) => m.role !== 'assistant' && !m.content.startsWith(PREFIJO_RECHAZO)).flatMap((m) => extraerReferencias(m.content)),
      ...(this.evidencias.get(task.id)?.keys() ?? []),
      ...task.contextRefs,
    ])];
    const inventadas = referenciasInventadas(summary, obtenidas);
    if (inventadas.length) {
      const reales = obtenidas.filter((r) => r.includes('://')).slice(0, 6);
      return { motivo: `citas referencias que no devolvió ninguna herramienta en esta tarea: ${inventadas.slice(0, 3).join(', ')}. No inventes referencias ni resultados: obtén el dato con tus herramientas (${this.tools.functionNamesForAgent(task.assignedAgentId).join(', ')}) y cita solo lo que devuelvan${reales.length ? `; las referencias reales que tienes son: ${reales.join(', ')}` : ''}.` };
    }
    // Afirmar que algo NO está después de haber visto solo un tramo de un archivo
    // fue el error de la primera prueba («no hay biblioteca para el DHT22», y la había).
    const niega = /\bno\s+(?:se\s+)?(?:encontr|encuentr|exist|hay\b|aparec|figur|incluy|est[aá]\b|cuenta\b|tiene\b)|\bningun[ao]?\b|\bsin\s+resultados\b/i.test(summary);
    // Solo cuenta si el informe habla del término buscado: con una búsqueda de una palabra
    // genérica («usuario», «Calcular») cualquier «no hay» se rechazaba (línea base 01/12/2026).
    const minus = summary.toLocaleLowerCase('es');
    const hallado = (this.coincidencias.get(task.id) ?? []).filter((m) => minus.includes(m.query.toLocaleLowerCase('es')));
    if (niega && hallado.length) {
      return { motivo: `afirmas que algo no existe, pero la búsqueda «${hallado[0].query}» devolvió coincidencias, por ejemplo: ${hallado.slice(0, 3).map((m) => `${m.path}:${m.line} «${m.text.trim().slice(0, 80)}»`).join('; ')}. Lee ese tramo (workspace_read_file con path y startLine) y responde con lo que dice.` };
    }
    const parciales = this.lecturasParciales.get(task.id);
    if (parciales?.size && niega && !this.busquedasPropias.get(task.id)) {
      return { motivo: `afirmas que algo no existe, pero solo leíste tramos parciales de ${[...parciales].join(', ')}. Antes de concluirlo, confírmalo con workspace_search (query=el término exacto, path=el archivo) y cita el resultado.` };
    }
    // Copiar la respuesta de un compañero no es hacer la parte propia.
    const norm = (t: string) => t.toLocaleLowerCase('es').replace(/\s+/g, ' ').trim();
    const copiada = hijos.find((h) => {
      const r = typeof h.result?.summary === 'string' ? norm(h.result.summary) : '';
      return r.length > 80 && norm(summary).includes(r.slice(0, Math.floor(r.length * 0.8)));
    });
    if (copiada) {
      return { motivo: `tu informe repite la respuesta de ${copiada.assignedAgentId}. Úsala como dato y escribe TU parte del objetivo: ${task.goal.slice(0, 600)}` };
    }
    if (task.mustRecordKnowledge && !this.runtime.listEvents({ taskId: task.id }).some((e) => e.type === 'knowledge.recorded')) {
      return {
        motivo: 'la tarea exige guardar lo verificado en la memoria del equipo y no lo has hecho. Siguiente paso: llama a team_knowledge_record con category, subject, content (los datos verificados) y sourceRefs (las referencias que devolvieron tus herramientas).',
        soloHerramienta: KNOWLEDGE_RECORD_TOOL,
      };
    }
    const kinds = new Set(this.evidencias.get(task.id)?.values() ?? []);
    const herramientas = this.tools.functionNamesForAgent(task.assignedAgentId);
    // Un número con unidad física en el informe debe venir de un cálculo de herramienta.
    if (NUMERO_CON_UNIDAD.test(summary) && !kinds.has('computation')
      && herramientas.some((h) => /_calculate$/.test(h)) && this.recordarUnaVez(task.id, 'calculo')) {
      const calculo = herramientas.filter((h) => /_calculate$|^signal_sampling_plan$|^unit_convert$/.test(h));
      return { motivo: `tu informe da resultados numéricos pero ninguno sale de una herramienta de cálculo. Calcula con la que corresponda (${calculo.join(', ')}) y cita la referencia calc:// que devuelva. Si los datos de entrada faltan, dilo en lugar de suponerlos.` };
    }
    // Qué hace un componente se afirma con el catálogo, no de memoria.
    if (herramientas.includes('components_lookup') && ![...(this.evidencias.get(task.id)?.keys() ?? [])].some((r) => r.startsWith('catalog://'))) {
      const nombres = await this.nombresCatalogo();
      const citado = nombres.find((n) => minus.includes(n.toLocaleLowerCase('es')));
      if (citado && this.recordarUnaVez(task.id, 'catalogo')) {
        return { motivo: `hablas de ${citado}, que está en el catálogo del proyecto, pero no lo has consultado. Llama a components_lookup (query="${citado}") y basa la función, la tensión y las interfaces en su ficha.` };
      }
    }
    // Se pide una vez; si sigue sin citarlas, el orquestador añade la evidencia real al cerrar.
    if (task.requiresEvidence && !REFERENCIA.test(summary) && this.recordarUnaVez(task.id, 'referencias')) {
      return { motivo: 'el informe no cita ninguna referencia (workspace://, catalog://, calc://, check:// o task://) de la evidencia obtenida. Reescríbelo citándolas en una sección «Referencias:».' };
    }
    return null;
  }

  /**
   * Al volver de una subtarea, un modelo pequeño releía el objetivo y copiaba la
   * respuesta del compañero como informe propio. Se le recuerda qué ya está hecho, sin
   * interpretar el texto del objetivo.
   */
  private estadoAlReanudar(task: AgentTask): string {
    const hechos = this.runtime.listTasks().filter((t) => t.parentTaskId === task.id && t.state === 'COMPLETED');
    if (!hechos.length) return '';
    return [
      '',
      `ESTADO: ya delegaste a ${hechos.map((h) => h.assignedAgentId).join(' y ')} y su respuesta está arriba. No la copies ni vuelvas a delegar lo mismo: úsala como dato y completa tu propia parte del objetivo; después entrega el informe final.`,
    ].join('\n');
  }

  /** Informes compactos de tareas previas citadas como task:// (pasos anteriores de un plan). */
  private informesPrevios(task: AgentTask): string[] {
    const ids = task.contextRefs.filter((r) => r.startsWith('task://')).map((r) => r.slice('task://'.length)).slice(0, MAX_PRIOR_REPORTS);
    const out: string[] = [];
    for (const id of ids) {
      const previa = this.runtime.getTask(id);
      if (!previa || previa.projectId !== task.projectId || previa.state !== 'COMPLETED') continue;
      out.push(`Resultado del paso previo (${previa.assignedAgentId}):\n${this.informeCompacto(previa)}`);
    }
    return out;
  }

  private informeCompacto(t: AgentTask): string {
    const report = t.result?.report as AgentReport | undefined;
    if (report && typeof report.summary === 'string') return compactReport(report);
    const texto = typeof t.result?.summary === 'string' ? t.result.summary : '';
    return compactReport(structureReport({
      taskId: t.id, agentId: t.assignedAgentId, specialty: AGENT_REGISTRY[t.assignedAgentId].specialty, text: texto,
      evidenceRefs: Array.isArray(t.result?.evidenceRefs) ? t.result.evidenceRefs.map(String) : [], verification: 'UNVERIFIED',
    }));
  }

  private anotarLectura(taskId: string, toolId: string, texto: string, delAgente: boolean): void {
    if (toolId === 'workspace.search') {
      if (delAgente) this.busquedasPropias.set(taskId, (this.busquedasPropias.get(taskId) ?? 0) + 1);
      try {
        const r = JSON.parse(texto) as { query?: string; matches?: { path: string; line: number; text: string }[] };
        if (r.query && r.matches?.length) {
          this.coincidencias.set(taskId, [...(this.coincidencias.get(taskId) ?? []), ...r.matches.slice(0, 5).map((m) => ({ ...m, query: r.query! }))].slice(-20));
        }
      } catch { /* texto no JSON */ }
      return;
    }
    if (toolId !== 'workspace.read_file') return;
    try {
      const r = JSON.parse(texto) as { path?: string; truncated?: boolean };
      if (r.truncated && r.path) this.lecturasParciales.set(taskId, new Set([...(this.lecturasParciales.get(taskId) ?? []), r.path]));
    } catch { /* texto no JSON: nada que anotar */ }
  }

  /**
   * Lo que la memoria del equipo ya sabe sobre el objetivo. Solo se inyecta conocimiento
   * verificado (cálculo, fuente o revisión humana): una hipótesis UNVERIFIED no entra
   * como hecho; el agente puede pedirla explícitamente con team_knowledge_search.
   */
  private memoriaRelevante(task: AgentTask): string[] {
    const hallados = this.runtime.knowledge.search({ query: `${task.goal} ${task.expectedResult}`, projectId: task.projectId, limit: 5, minLevel: 'COMPUTATIONAL' });
    if (!hallados.length) return [];
    return [
      `Memoria verificada del equipo (consúltala antes de repetir trabajo; si contradice una fuente que consultes ahora, prevalece la fuente y dilo):\n${JSON.stringify(hallados.map(resumenConocimiento))}`,
    ];
  }

  private incomingMessages(task: AgentTask): AgentMessage[] {
    return this.runtime.listMessages({ taskId: task.id })
      .filter((message) => message.recipientAgentId === task.assignedAgentId
        && message.senderAgentId !== task.assignedAgentId
        && (message.state === 'COMPLETED' || message.state === 'FAILED'));
  }

  private rejectedPatchNotes(task: AgentTask): string[] {
    return this.runtime.listPatchProposals({ taskId: task.id })
      .filter((proposal) => proposal.state === 'REJECTED')
      .map((proposal) => `Una propuesta anterior para ${proposal.path} fue rechazada. Motivo: ${proposal.decisionReason ?? 'sin motivo indicado'}. Revisa el motivo antes de proponer otra.`);
  }

  private canProposePatch(task: AgentTask): boolean {
    return (this.projectContext(task.id)?.files.length ?? 0) > 0;
  }

  private async proposePatch(task: AgentTask, args: Record<string, unknown>): Promise<AgentPatchProposal> {
    const allowed = ['path', 'summary', 'searchText', 'replaceText'];
    if (Object.keys(args).some((key) => !allowed.includes(key))) throw new AgentInputError('La propuesta contiene campos no permitidos.');
    const path = typeof args.path === 'string' ? args.path : '';
    const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
    const searchText = typeof args.searchText === 'string' ? args.searchText : '';
    const replaceText = typeof args.replaceText === 'string' ? args.replaceText : '';
    const file = this.projectContext(task.id)?.files.find((item) => item.path === path);
    if (!file) throw new AgentInputError('La ruta no coincide con un archivo seleccionado para esta tarea.');
    if (!summary || summary.length > 500 || !searchText || searchText.length > 1_000 || replaceText.length > 2_500 || file.content.length > 14_000) {
      throw new AgentInputError('La propuesta excede los límites de texto permitidos.');
    }
    const index = file.content.indexOf(searchText);
    if (index < 0 || file.content.indexOf(searchText, index + searchText.length) >= 0) {
      throw new AgentInputError('El fragmento debe aparecer exactamente una vez en el archivo seleccionado.');
    }
    const proposed = file.content.slice(0, index) + replaceText + file.content.slice(index + searchText.length);
    if (proposed.length > 14_000) throw new AgentInputError('El resultado propuesto excede 14.000 caracteres.');
    assertNoCredentialMaterial(proposed);
    const proposal = await this.runtime.recordPatchProposal({
      taskId: task.id, agentId: task.assignedAgentId, path, summary, searchText, replaceText,
      originalSha256: createHash('sha256').update(file.content).digest('hex'),
      proposedSha256: createHash('sha256').update(proposed).digest('hex'),
    });
    await this.runtime.transitionTask(task.id, 'WAITING_FOR_HUMAN', {
      actor: task.assignedAgentId, expectedState: 'IN_PROGRESS', reason: 'Propuesta de cambio pendiente de aprobación humana.',
      error: { code: 'PATCH_REVIEW_REQUIRED', message: `Revisar propuesta ${proposal.id} para ${path}.` },
    });
    return proposal;
  }

  async approvePatchProposal(proposalId: string): Promise<AgentPatchProposal> {
    const proposal = this.runtime.getPatchProposal(proposalId);
    if (!proposal || proposal.state !== 'PENDING_APPROVAL') throw new AgentInputError('La propuesta ya no está pendiente de aprobación.');
    return this.runtime.decidePatchProposal(proposalId, 'APPROVED', 'human');
  }

  async rejectPatchProposal(proposalId: string, reason?: string): Promise<AgentPatchProposal> {
    const proposal = await this.runtime.decidePatchProposal(proposalId, 'REJECTED', 'human', { reason });
    const task = this.runtime.getTask(proposal.taskId);
    if (task?.state === 'WAITING_FOR_HUMAN') {
      try { await this.resumeTask(task.id, 'WAITING_FOR_HUMAN'); } catch { /* Remains available for manual resume when provider is ready. */ }
    }
    return proposal;
  }

  async markPatchApplied(proposalId: string, appliedSha256: string): Promise<AgentTask> {
    const proposal = this.runtime.getPatchProposal(proposalId);
    if (!proposal || proposal.state !== 'APPROVED' || appliedSha256 !== proposal.proposedSha256) throw new AgentInputError('El hash aplicado no coincide con una propuesta aprobada.');
    const task = this.runtime.getTask(proposal.taskId);
    if (!task || task.state !== 'WAITING_FOR_HUMAN') throw new AgentInputError('La tarea ya no espera la aplicación de esta propuesta.');
    await this.runtime.decidePatchProposal(proposalId, 'APPLIED', 'human', { appliedSha256 });
    const completed = await this.runtime.transitionTask(task.id, 'COMPLETED', {
      actor: 'human', expectedState: 'WAITING_FOR_HUMAN', reason: 'Propuesta aprobada y aplicada en el proyecto local.',
      result: { summary: proposal.summary, patchProposalId: proposal.id, path: proposal.path, appliedSha256, evidenceRefs: [`project://${proposal.projectId}/${proposal.path}#sha256=${appliedSha256}`] },
    });
    await this.notifyParent(task, 'COMPLETED');
    return completed;
  }

  private async delegate(task: AgentTask, args: Record<string, unknown>): Promise<{ id: string; assignedAgentId: AgentId; message: AgentMessage }> {
    const allowed = ['agentId', 'goal', 'expectedResult'];
    if (Object.keys(args).some((key) => !allowed.includes(key))) throw new AgentInputError('La delegación contiene campos no permitidos.');
    const recipient = args.agentId;
    const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
    const expectedResult = typeof args.expectedResult === 'string' ? args.expectedResult.trim() : '';
    if (typeof recipient !== 'string' || !Object.hasOwn(AGENT_REGISTRY, recipient)) throw new AgentInputError('La delegación debe seleccionar un agente registrado.');
    if (!goal || goal.length > 2_000 || !expectedResult || expectedResult.length > 1_000) throw new AgentInputError('La solicitud delegada requiere objetivo (máx. 2.000 caracteres) y resultado esperado (máx. 1.000).');
    if (recipient === task.assignedAgentId) throw new AgentInputError('Un agente no puede delegarse una tarea a sí mismo.');
    const contextRefs = task.contextRefs.slice(0, 10);
    let depth = 0;
    let ancestorId = task.parentTaskId;
    while (ancestorId) {
      depth += 1;
      const ancestor = this.runtime.getTask(ancestorId);
      ancestorId = ancestor?.parentTaskId;
      if (depth >= MAX_DELEGATION_DEPTH) throw new AgentInputError('Se alcanzó el máximo de profundidad de delegación.');
      if (ancestor?.assignedAgentId === recipient && ancestor.goal.trim().toLocaleLowerCase() === goal.toLocaleLowerCase()) {
        throw new AgentInputError('La delegación repetiría el mismo agente y objetivo de la cadena; se bloqueó el ciclo.');
      }
    }
    const children = this.runtime.listTasks().filter((item) => item.parentTaskId === task.id);
    if (children.length >= MAX_CHILD_TASKS) throw new AgentInputError(`Una tarea puede crear como máximo ${MAX_CHILD_TASKS} subtareas.`);
    const child = await this.runtime.createTask({
      projectId: task.projectId,
      goal,
      expectedResult,
      requestedBy: task.assignedAgentId,
      assignedAgentId: recipient as AgentId,
      priority: task.priority,
      contextRefs: contextRefs as string[],
      parentTaskId: task.id,
      cycleKey: `${recipient}:${goal.toLocaleLowerCase().replace(/\s+/g, ' ').slice(0, 180)}`,
      budget: { maxTurns: Math.min(6, task.budget.maxTurns), maxToolCalls: Math.min(6, task.budget.maxToolCalls), maxRetries: Math.min(2, task.budget.maxRetries) },
    });
    const message = await this.runtime.recordMessage({
      projectId: task.projectId,
      taskId: task.id,
      senderAgentId: task.assignedAgentId,
      recipientAgentId: recipient as AgentId,
      requestType: 'delegation.request',
      description: goal,
      expectedResult,
      technicalContext: { expectedResult, childTaskId: child.id },
      resourceRefs: contextRefs as string[],
      priority: task.priority,
      correlationId: task.id,
    });
    const projectContext = this.projectContext(task.id);
    if (projectContext) this.attachProjectContext(child.id, projectContext.files, projectContext.boardId);
    await this.runtime.updateMessageState(message.id, 'IN_PROGRESS', task.id, task.assignedAgentId);
    await this.runtime.transitionTask(task.id, 'WAITING_FOR_AGENT', {
      actor: task.assignedAgentId,
      expectedState: 'IN_PROGRESS',
      reason: `Esperando respuesta de ${recipient}.`,
    });
    this.enqueue(child.id);
    return { id: child.id, assignedAgentId: recipient as AgentId, message };
  }

  /**
   * Devuelve a la tarea padre el informe COMPACTO de la subtarea (una sola vez: antes iba
   * entero en la descripción y otra vez dentro de technicalContext). El completo sigue en
   * el resultado de la subtarea y se lee con team_read_report.
   */
  private async notifyParent(task: AgentTask, outcome: 'COMPLETED' | 'WAITING_FOR_HUMAN', reason?: string): Promise<void> {
    if (!task.parentTaskId) return;
    const parent = this.runtime.getTask(task.parentTaskId);
    if (!parent || parent.state !== 'WAITING_FOR_AGENT') return;
    const request = this.runtime.listMessages({ taskId: parent.id }).find((message) => (
      message.requestType === 'delegation.request'
      && message.technicalContext.childTaskId === task.id
      && message.recipientAgentId === task.assignedAgentId
    ));
    if (!request) return;
    const child = this.runtime.getTask(task.id);
    const result = child?.result;
    const replyState: AgentMessage['state'] = outcome === 'COMPLETED' ? 'COMPLETED' : 'FAILED';
    await this.runtime.updateMessageState(request.id, replyState, parent.id, task.assignedAgentId);
    const response = await this.runtime.recordMessage({
      projectId: parent.projectId,
      taskId: parent.id,
      senderAgentId: task.assignedAgentId,
      recipientAgentId: parent.assignedAgentId,
      requestType: 'delegation.response',
      description: outcome === 'COMPLETED' && child
        ? this.informeCompacto(child)
        : `La subtarea requiere intervención humana${reason ? `: ${reason}` : '.'}`,
      expectedResult: request.expectedResult,
      technicalContext: {
        childTaskId: task.id, childState: outcome,
        verification: typeof result?.verification === 'string' ? result.verification : null,
        fullReportChars: typeof result?.summary === 'string' ? result.summary.length : 0,
      },
      resourceRefs: Array.isArray(result?.evidenceRefs) ? result.evidenceRefs.filter((ref): ref is string => typeof ref === 'string').slice(0, 10) : [],
      priority: task.priority,
      correlationId: parent.id,
      causationId: request.id,
    });
    await this.runtime.updateMessageState(response.id, replyState, parent.id, task.assignedAgentId);
    await this.runtime.transitionTask(parent.id, 'IN_PROGRESS', {
      actor: 'system',
      expectedState: 'WAITING_FOR_AGENT',
      reason: `Respuesta recibida de ${task.assignedAgentId}.`,
    });
    this.enqueueStarted(parent.id, parent.priority);
  }

  private async captureInitialEvidence(task: AgentTask): Promise<ToolEvidence | null> {
    const projectFiles = this.projectContext(task.id)?.files;
    if (projectFiles?.length) {
      const evidenceRefs = projectFiles.map((file) => {
        const hash = createHash('sha256').update(file.content).digest('hex');
        return `project://${task.projectId}/${file.path}#sha256=${hash}`;
      });
      const text = JSON.stringify({
        source: 'selected_project_files',
        files: projectFiles.map((file) => ({ path: file.path, content: file.content })),
      }).slice(0, MAX_PROJECT_CONTEXT_CHARS);
      await this.runtime.recordEvent({
        taskId: task.id, type: 'tool.requested', actor: task.assignedAgentId,
        payload: { toolId: 'project.context_snapshot', fileCount: projectFiles.length },
      });
      await this.runtime.recordEvent({
        taskId: task.id, type: 'tool.started', actor: task.assignedAgentId,
        payload: { toolId: 'project.context_snapshot' },
      });
      await this.runtime.recordEvent({
        taskId: task.id, type: 'tool.completed', actor: task.assignedAgentId,
        payload: { toolId: 'project.context_snapshot', summary: `Recibidos ${projectFiles.length} archivos seleccionados desde el proyecto local; el contenido no se guarda en el registro.`, evidenceRefs },
        evidenceRefs,
      });
      return { text, evidenceRefs, summary: `Contexto de ${projectFiles.length} archivos seleccionados del proyecto local.`, kind: 'source' };
    }
    const goalPaths = [...task.goal.matchAll(/(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.(?:md|txt|tsx|ts|json|js|py|ino|cpp|h|yaml|yml|ps1)(?![A-Za-z0-9_])/gi)]
      .map((match) => match[0].replace(/\\/g, '/'));
    const referencedPaths = [...task.contextRefs, ...goalPaths]
      .filter((value) => /\.(?:md|txt|tsx|ts|json|js|py|ino|cpp|h|yaml|yml|ps1)$/i.test(value))
      .slice(0, 5);
    const queryWords = task.goal.match(/[\p{L}][\p{L}\p{N}_-]{3,}/gu) ?? [];
    // Lo que la persona escribe entre comillas («medida», "shm/v1") es lo que hay que buscar;
    // si no hay, la primera palabra con contenido.
    const quoted = [...task.goal.matchAll(/["“«']([^"”»'\n]{3,60})["”»']/gu)].map((m) => m[1].trim()).filter(Boolean);
    // Sin comillas, un identificador técnico (SHT31, DHT22, ELE-TAB-TG) dice más que la primera palabra.
    const tecnico = task.goal.match(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{3,}\b/)?.[0];
    // Después, un nombre propio a mitad de frase («Ollama», «Tailscale»): en SW-01 la primera
    // palabra con contenido era «usuario» y la búsqueda no servía (banco 01/12/2026).
    const propio = [...task.goal.matchAll(/(?<![.!?¿¡:]\s*)(?<=\S\s+)(\p{Lu}[\p{L}\p{N}_-]{3,})/gu)]
      .map((m) => m[1]).find((w) => !SEARCH_STOP_WORDS.has(w.toLocaleLowerCase()));
    const query = quoted[0] ?? tecnico ?? propio ?? queryWords.find((word) => !SEARCH_STOP_WORDS.has(word.toLocaleLowerCase()));
    const rutas = [...new Set(referencedPaths)];
    // Si el objetivo nombra un archivo y un término, primero se busca el término DENTRO de ese
    // archivo: en un archivo largo, la lectura solo muestra el principio y el modelo concluía
    // que el término no estaba (SHT31 en bibliotecas.lock.json, 20/11/2026).
    // Si el agente tiene el catálogo y el objetivo nombra un componente que está en él, la
    // fuente correcta es su ficha, no una búsqueda en todo el repositorio (banco 01/12/2026:
    // con la búsqueda previa, el modelo nunca llegó a consultar el catálogo).
    const nombrados = this.tools.functionNamesForAgent(task.assignedAgentId).includes('components_lookup')
      ? (await this.componentesNombrados(task.goal)).slice(0, 6)
      : [];
    const placa = nombrados.find((c) => c.board);
    const otros = nombrados.filter((c) => c !== placa);
    // Placa y componentes: la comprobación determinista de compatibilidad (trae también sus fichas).
    const catalogo = placa && otros.length
      ? [{ toolId: 'electrical.check_compatibility', args: { board: placa.id, components: otros.map((c) => c.id) } }]
      : nombrados.slice(0, 2).map((c) => ({ toolId: 'components.lookup', args: { query: c.id } }));
    const delCatalogo = catalogo.length > 0;
    // Si pregunta por una biblioteca de firmware, su entrada en las listas fijadas (versión,
    // licencia) es la fuente; en SW-03 el modelo leía un tramo del lock y concluía «no existe».
    const nombreBiblioteca = quoted[0] ?? tecnico;
    const biblioteca = this.tools.functionNamesForAgent(task.assignedAgentId).includes('firmware_library_lookup')
      && /\b(?:bibliotec|librer|library|libraries)/i.test(task.goal) && nombreBiblioteca
      ? [{ toolId: 'firmware.library_lookup', args: { name: nombreBiblioteca.slice(0, 80) } }]
      : [];
    const actions = [
      ...catalogo,
      ...biblioteca,
      ...(query && rutas[0] ? [{ toolId: 'workspace.search', args: { query, path: rutas[0] } }] : []),
      ...rutas.map((filePath) => ({ toolId: 'workspace.read_file', args: { path: filePath } })),
      ...(query && !rutas[0] && !delCatalogo ? [{ toolId: 'workspace.search', args: { query } }] : []),
    ].slice(0, 2);
    if (!actions.length) return null;

    const evidenceList: ToolEvidence[] = [];
    for (const action of actions) {
      await this.runtime.recordEvent({
        taskId: task.id,
        type: 'tool.requested',
        actor: task.assignedAgentId,
        payload: { toolId: action.toolId, arguments: action.args, source: 'evidence_preflight' },
      });
      await this.runtime.recordEvent({
        taskId: task.id,
        type: 'tool.started',
        actor: task.assignedAgentId,
        payload: { toolId: action.toolId, source: 'evidence_preflight' },
      });
      try {
        const evidence = await this.tools.execute(task.assignedAgentId, action.toolId, action.args);
        this.anotarLectura(task.id, action.toolId, evidence.text, false);
        await this.runtime.recordEvent({
          taskId: task.id,
          type: 'tool.completed',
          actor: task.assignedAgentId,
          payload: { toolId: action.toolId, summary: evidence.summary, source: 'evidence_preflight' },
          evidenceRefs: evidence.evidenceRefs,
        });
        if (evidence.evidenceRefs.length) evidenceList.push(evidence);
      } catch (error) {
        await this.runtime.recordEvent({
          taskId: task.id,
          type: 'tool.failed',
          actor: task.assignedAgentId,
          payload: {
            toolId: action.toolId,
            error: error instanceof Error ? error.message.slice(0, 1_000) : 'La herramienta falló.',
            source: 'evidence_preflight',
          },
        });
      }
    }
    if (!evidenceList.length) return null;
    return {
      text: evidenceList.map((item) => item.text).join('\n').slice(0, MAX_TOOL_RESULT_CHARS),
      evidenceRefs: evidenceList.flatMap((item) => item.evidenceRefs),
      summary: evidenceList.map((item) => item.summary).join(' '),
      kind: 'source',
    };
  }

  private canCompileProject(task: AgentTask): boolean {
    if (task.assignedAgentId === 'structural_engineer') return false;
    const context = this.projectContext(task.id);
    if (!context || !['arduino-uno', 'esp32-devkit'].includes(context.boardId) || !context.files.length) return false;
    const supported = /\.(?:ino|cpp|c|h|hpp|s)$/i;
    if (context.files.some((file) => !supported.test(file.path))) return false;
    const sketches = context.files.filter((file) => file.path.toLowerCase().endsWith('.ino'));
    return (sketches.length === 1 && !sketches[0].path.includes('/'))
      || (sketches.length === 0 && context.files.some((file) => file.path.split('/').at(-1)?.toLowerCase() === 'main.cpp'));
  }

  async close(): Promise<void> {
    this.stopping = true;
    for (const controller of this.controllers.values()) controller.abort(new Error('El runtime se está cerrando.'));
    await Promise.allSettled([...this.running]);
    await this.plans.idle();
  }
}
