/**
 * Archivos de proyecto adjuntos a una tarea (firmware seleccionado en la interfaz).
 *
 * Antes vivían solo en memoria: tras reiniciar el runtime, la tarea se reanudaba sin
 * ellos y ya no podía compilar ni proponer cambios. Ahora se guardan en la carpeta de
 * datos local del runtime (`contextos/<tarea>.json`, permisos 0600), NUNCA en el registro
 * de eventos ni en el repositorio, y se borran cuando la tarea termina.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ProjectContext {
  boardId: string;
  files: { path: string; content: string }[];
}

const UUID = /^[0-9a-f-]{36}$/i;

export class ProjectContextStore {
  private readonly directory: string;
  private readonly cache = new Map<string, ProjectContext>();

  constructor(dataDirectory: string) {
    this.directory = join(dataDirectory, 'contextos');
  }

  private ruta(taskId: string): string {
    if (!UUID.test(taskId)) throw new Error('Identificador de tarea inválido para el contexto.');
    return join(this.directory, `${taskId}.json`);
  }

  set(taskId: string, context: ProjectContext): void {
    const value = structuredClone(context);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    writeFileSync(this.ruta(taskId), JSON.stringify(value), { encoding: 'utf8', mode: 0o600 });
    this.cache.set(taskId, value);
  }

  get(taskId: string): ProjectContext | undefined {
    const hit = this.cache.get(taskId);
    if (hit) return hit;
    try {
      const value = JSON.parse(readFileSync(this.ruta(taskId), 'utf8')) as ProjectContext;
      if (!Array.isArray(value.files)) return undefined;
      this.cache.set(taskId, value);
      return value;
    } catch {
      return undefined;
    }
  }

  delete(taskId: string): void {
    this.cache.delete(taskId);
    try { rmSync(this.ruta(taskId), { force: true }); } catch { /* ya no existe */ }
  }

  /** Tareas con contexto guardado en disco. */
  list(): string[] {
    try {
      return readdirSync(this.directory).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter((id) => UUID.test(id));
    } catch {
      return [];
    }
  }

  /** Entradas en memoria (para pruebas de limpieza). */
  get cachedCount(): number {
    return this.cache.size;
  }
}
