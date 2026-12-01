/**
 * Modelo de cada especialista: configuración central con respaldo.
 *
 * Por omisión los tres usan EMBEDVERSE_OLLAMA_MODEL (qwen2.5-coder:7b). Se puede asignar
 * otro modelo a un agente con:
 *   EMBEDVERSE_OLLAMA_MODEL_STRUCTURAL / _MECHATRONICS / _SOFTWARE
 * o todos a la vez con EMBEDVERSE_AGENT_MODELS='{"structural_engineer":"qwen3:8b"}'.
 * Si el modelo de un agente no está instalado, la tarea usa el modelo por omisión y lo
 * deja registrado (no se descarga nada automáticamente).
 *
 * No se cambia ningún modelo sin datos: la comparación se hace con el banco
 * (scripts/agentes/banco.mjs --modelo …).
 */
import type { AgentId } from '../../src/agent-team/contracts.js';
import { AGENT_IDS } from '../../src/agent-team/contracts.js';

const VARIABLE: Record<AgentId, string> = {
  structural_engineer: 'EMBEDVERSE_OLLAMA_MODEL_STRUCTURAL',
  mechatronics_engineer: 'EMBEDVERSE_OLLAMA_MODEL_MECHATRONICS',
  software_engineer: 'EMBEDVERSE_OLLAMA_MODEL_SOFTWARE',
};

export const DEFAULT_MODEL = 'qwen2.5-coder:7b';

export interface AgentModelConfig {
  defaultModel: string;
  perAgent: Partial<Record<AgentId, string>>;
}

function valido(nombre: unknown): nombre is string {
  return typeof nombre === 'string' && /^[A-Za-z0-9._:/-]{1,120}$/.test(nombre.trim());
}

export function readAgentModelConfig(env: NodeJS.ProcessEnv = process.env): AgentModelConfig {
  const defaultModel = valido(env.EMBEDVERSE_OLLAMA_MODEL) ? env.EMBEDVERSE_OLLAMA_MODEL.trim() : DEFAULT_MODEL;
  const perAgent: Partial<Record<AgentId, string>> = {};
  if (env.EMBEDVERSE_AGENT_MODELS?.trim()) {
    try {
      const json = JSON.parse(env.EMBEDVERSE_AGENT_MODELS) as Record<string, unknown>;
      for (const id of AGENT_IDS) if (valido(json[id])) perAgent[id] = (json[id] as string).trim();
    } catch {
      throw new Error('EMBEDVERSE_AGENT_MODELS debe ser JSON, p. ej. {"structural_engineer":"qwen3:8b"}.');
    }
  }
  for (const id of AGENT_IDS) {
    const v = env[VARIABLE[id]];
    if (valido(v)) perAgent[id] = v.trim();
  }
  for (const id of AGENT_IDS) if (perAgent[id] === defaultModel) delete perAgent[id];
  return { defaultModel, perAgent };
}
