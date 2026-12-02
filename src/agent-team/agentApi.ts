import type { AgentDefinition } from './contracts.js';

export const AGENT_API = 'http://127.0.0.1:5175/api/agent-team';

export const AGENT_NAMES: Record<AgentDefinition['id'], string> = {
  structural_engineer: 'Ingeniería estructural',
  software_engineer: 'Ingeniería de software',
  mechatronics_engineer: 'Mecatrónica',
};

export async function agentRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${AGENT_API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  });
  const body = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `El runtime respondió ${response.status}.`);
  return body;
}

export const errorText = (reason: unknown, fallback: string) => (reason instanceof Error ? reason.message : fallback);
