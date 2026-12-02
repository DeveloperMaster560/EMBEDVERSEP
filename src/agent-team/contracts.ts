export const AGENT_IDS = [
  'structural_engineer',
  'software_engineer',
  'mechatronics_engineer',
] as const;

export type AgentId = (typeof AGENT_IDS)[number];
export type TaskState =
  | 'PENDING'
  | 'IN_PROGRESS'
  | 'WAITING_FOR_AGENT'
  | 'WAITING_FOR_HUMAN'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';
export type TaskPriority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
export type ApprovalState = 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';
/**
 * Nivel de verificación de un conocimiento, de menor a mayor confianza:
 * - UNVERIFIED: hipótesis o afirmación sin comprobar (no se inyecta como hecho).
 * - COMPUTATIONAL: resultado de un cálculo reproducible hecho con una herramienta (calc://).
 * - SOURCE_VERIFIED: contrastado con documentación o datos identificables del proyecto.
 * - HUMAN_REVIEWED / PHYSICALLY_VERIFIED: solo los asigna una persona.
 */
export type VerificationLevel = 'UNVERIFIED' | 'COMPUTATIONAL' | 'SOURCE_VERIFIED' | 'HUMAN_REVIEWED' | 'PHYSICALLY_VERIFIED';

export interface AgentBudget {
  maxTurns: number;
  maxToolCalls: number;
  maxRetries: number;
  maxDurationMs: number;
  maxTokens?: number;
}

export interface AgentTask {
  schemaVersion: 2;
  id: string;
  projectId: string;
  goal: string;
  requestedBy: 'human' | AgentId;
  assignedAgentId: AgentId;
  state: TaskState;
  priority: TaskPriority;
  contextRefs: string[];
  expectedResult: string;
  requiresEvidence: boolean;
  createdAt: string;
  updatedAt: string;
  deadlineAt: string;
  /** La fecha límite la fijó quien creó la tarea (se aplica); si no, es orientativa. */
  deadlineExplicit?: boolean;
  budget: AgentBudget;
  attempt: number;
  parentTaskId?: string;
  cycleKey?: string;
  /** Plan y paso al que pertenece la tarea (orquestación estructurada). */
  planId?: string;
  planStepId?: string;
  /** Especialistas a los que la tarea DEBE delegar antes de cerrar (explícito; no se deduce del texto). */
  requiredDelegations?: AgentId[];
  /** La tarea no se cierra sin guardar al menos un registro en la memoria del equipo. */
  mustRecordKnowledge?: boolean;
  approvalIds: string[];
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

export interface AgentMessage {
  schemaVersion: 1;
  id: string;
  projectId: string;
  taskId: string;
  senderAgentId: AgentId | 'human' | 'system';
  recipientAgentId: AgentId | 'human';
  requestType: string;
  description: string;
  technicalContext: Record<string, unknown>;
  resourceRefs: string[];
  priority: TaskPriority;
  state: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  expectedResult: string;
  createdAt: string;
  correlationId: string;
  causationId?: string;
}

export type AgentPatchState = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'APPLIED' | 'STALE' | 'CANCELLED';

export interface AgentPatchProposal {
  schemaVersion: 1;
  id: string;
  projectId: string;
  taskId: string;
  agentId: AgentId;
  path: string;
  summary: string;
  searchText: string;
  replaceText: string;
  originalSha256: string;
  proposedSha256: string;
  state: AgentPatchState;
  decisionReason?: string;
  appliedSha256?: string;
  createdAt: string;
  updatedAt: string;
}

export type AgentEventType =
  | 'task.created'
  | 'task.state_changed'
  | 'agent.turn_started'
  | 'agent.turn_completed'
  | 'agent.invalid_response'
  | 'agent.message_sent'
  | 'agent.message_updated'
  | 'patch.proposed'
  | 'patch.state_changed'
  | 'approval.requested'
  | 'approval.decided'
  | 'tool.requested'
  | 'tool.started'
  | 'tool.completed'
  | 'tool.failed'
  | 'knowledge.recorded'
  | 'knowledge.reviewed'
  | 'agent.provider_retry'
  | 'runtime.error'
  | 'plan.created'
  | 'plan.state_changed'
  | 'plan.step_changed';

export interface AgentEvent {
  schemaVersion: 1;
  id: string;
  sequence: number;
  projectId: string;
  taskId: string;
  type: AgentEventType;
  actor: AgentId | 'human' | 'system';
  timestamp: string;
  payload: Record<string, unknown>;
  evidenceRefs: string[];
  correlationId: string;
  previousHash: string | null;
  hash: string;
}

export interface KnowledgeRecord {
  schemaVersion: 1;
  id: string;
  projectId?: string;
  category: 'project' | 'technical' | 'component' | 'error' | 'solution' | 'decision';
  subject: string;
  content: string;
  sourceRefs: string[];
  createdBy: AgentId | 'human';
  createdAt: string;
  version: number;
  verificationLevel: VerificationLevel;
  verifiedBy?: string;
  supersedes?: string;
  /** Retirado por una persona: deja de aparecer en búsquedas (se conserva en el historial). */
  retracted?: boolean;
  /** Nota de la revisión humana o motivo de la retirada. */
  reviewNote?: string;
}

export interface AgentDefinition {
  id: AgentId;
  name: string;
  specialty: string;
  capabilities: readonly string[];
  toolIds: readonly string[];
  budget: AgentBudget;
  availability: 'WAITING_FOR_PROVIDER' | 'ACTIVE' | 'ERROR';
}

export interface CreateTaskInput {
  projectId: string;
  goal: string;
  requestedBy?: 'human' | AgentId;
  assignedAgentId: AgentId;
  priority?: TaskPriority;
  contextRefs?: string[];
  expectedResult: string;
  requiresEvidence?: boolean;
  deadlineAt?: string;
  budget?: Partial<AgentBudget>;
  parentTaskId?: string;
  cycleKey?: string;
  planId?: string;
  planStepId?: string;
  requiredDelegations?: AgentId[];
  mustRecordKnowledge?: boolean;
}

/** Informe estructurado que un agente entrega al terminar y que se pasa (compacto) a otros agentes. */
export interface AgentReport {
  taskId: string;
  agentId: AgentId;
  specialty: string;
  /** Resumen ejecutivo (compacto). */
  summary: string;
  findings: string[];
  technicalData: string[];
  assumptions: string[];
  uncertainties: string[];
  pending: string[];
  recommendations: string[];
  files: string[];
  evidenceRefs: string[];
  /** Nivel de verificación del informe, deducido de las herramientas que usó la tarea. */
  verification: VerificationLevel;
  /** Caracteres del informe completo (consultable con team_read_report). */
  fullLength: number;
}

export type PlanState = 'RUNNING' | 'BLOCKED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
export type PlanStepState = 'WAITING' | 'READY' | 'RUNNING' | 'BLOCKED' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'SKIPPED';

export interface AgentPlanStep {
  /** Identificador corto y único dentro del plan (p. ej. «frecuencia»). */
  id: string;
  agentId: AgentId;
  goal: string;
  expectedResult: string;
  /** Pasos que deben completarse antes; sus informes se pasan a este paso. */
  dependsOn: string[];
  requiresEvidence: boolean;
  mustRecordKnowledge: boolean;
  contextRefs: string[];
  state: PlanStepState;
  taskId?: string;
  /** Intentos de ejecución creados para este paso (reintento manual tras un fallo). */
  attempts: number;
}

export interface AgentPlan {
  schemaVersion: 1;
  id: string;
  projectId: string;
  title: string;
  priority: TaskPriority;
  requestedBy: 'human' | AgentId;
  state: PlanState;
  steps: AgentPlanStep[];
  createdAt: string;
  updatedAt: string;
  reason?: string;
}

export interface CreatePlanInput {
  projectId: string;
  title: string;
  priority?: TaskPriority;
  steps: {
    id: string;
    agentId: AgentId;
    goal: string;
    expectedResult: string;
    dependsOn?: string[];
    requiresEvidence?: boolean;
    mustRecordKnowledge?: boolean;
    contextRefs?: string[];
  }[];
}

export const TASK_STATES: readonly TaskState[] = [
  'PENDING',
  'IN_PROGRESS',
  'WAITING_FOR_AGENT',
  'WAITING_FOR_HUMAN',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
];
