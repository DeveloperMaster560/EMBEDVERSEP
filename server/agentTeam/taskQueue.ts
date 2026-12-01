import type { TaskPriority } from '../../src/agent-team/contracts.js';

const PESO: Record<TaskPriority, number> = { URGENT: 0, HIGH: 1, NORMAL: 2, LOW: 3 };

/**
 * Cola de tareas por prioridad (URGENT > HIGH > NORMAL > LOW) y, dentro de la misma
 * prioridad, por orden de llegada. Antes era FIFO puro: la prioridad se guardaba y no
 * cambiaba nada.
 */
export class PriorityTaskQueue {
  private readonly items: { taskId: string; peso: number; orden: number }[] = [];
  private contador = 0;

  push(taskId: string, priority: TaskPriority = 'NORMAL'): void {
    if (this.has(taskId)) return;
    const item = { taskId, peso: PESO[priority] ?? PESO.NORMAL, orden: this.contador++ };
    const i = this.items.findIndex((x) => x.peso > item.peso);
    if (i < 0) this.items.push(item);
    else this.items.splice(i, 0, item);
  }

  shift(): string | undefined {
    return this.items.shift()?.taskId;
  }

  has(taskId: string): boolean {
    return this.items.some((x) => x.taskId === taskId);
  }

  remove(taskId: string): void {
    const i = this.items.findIndex((x) => x.taskId === taskId);
    if (i >= 0) this.items.splice(i, 1);
  }

  get length(): number {
    return this.items.length;
  }

  snapshot(): string[] {
    return this.items.map((x) => x.taskId);
  }
}
