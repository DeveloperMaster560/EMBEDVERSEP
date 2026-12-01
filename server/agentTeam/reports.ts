/**
 * Informes entre agentes.
 *
 * El informe completo de una tarea se guarda íntegro en su resultado (registro de
 * eventos). A otro agente se le pasa una versión COMPACTA y estructurada; si necesita
 * más, la consulta con team_read_report. Antes el informe entero entraba dos veces en
 * el prompt del agente que lo pidió (hasta ~28 000 caracteres en una ventana de 16 k).
 *
 * La compactación no corta por la mitad: conserva primero el resumen, los datos
 * técnicos, las incertidumbres, los supuestos y lo pendiente (lo que el siguiente
 * agente necesita para no equivocarse), y avisa de lo que omitió.
 */
import type { AgentId, AgentReport, VerificationLevel } from '../../src/agent-team/contracts.js';

/** Límite de caracteres del informe compacto que se pasa a otro agente. */
export const MAX_COMPACT_REPORT_CHARS = 2_400;

type Campo = 'summary' | 'findings' | 'technicalData' | 'assumptions' | 'uncertainties' | 'pending' | 'recommendations' | 'files';

/** Encabezados reconocidos (sin tildes, en minúsculas) → campo del informe. */
const ENCABEZADOS: [RegExp, Campo][] = [
  [/^(resumen( ejecutivo)?|conclusion(es)?|resultado( final)?|veredicto)\b/, 'summary'],
  [/^(hallazgos?|observaciones|analisis)\b/, 'findings'],
  [/^(datos( tecnicos)?|calculos?|procedimiento|ecuacion(es)?|valores|especificaciones)\b/, 'technicalData'],
  [/^(supuestos?|hipotesis)\b/, 'assumptions'],
  [/^(incertidumbres?|limitaciones|advertencias|riesgos)\b/, 'uncertainties'],
  [/^(pendientes?|problemas pendientes|siguientes pasos|falta)\b/, 'pending'],
  [/^(recomendaciones?|propuestas?)\b/, 'recommendations'],
  [/^(archivos( relacionados)?|referencias|evidencias?|fuentes?)\b/, 'files'],
];

function sinTildes(texto: string): string {
  return texto.toLocaleLowerCase('es').normalize('NFD').replace(/\p{M}/gu, '');
}

/** Si la línea es un encabezado reconocido, devuelve su campo y el texto que siga en la misma línea. */
function encabezado(linea: string): { campo: Campo; resto: string } | null {
  const limpia = linea.replace(/^\s*(?:#{1,6}\s*|\*\*|__)?/, '').replace(/(\*\*|__)/g, '');
  const m = limpia.match(/^([^:]{2,40}):\s*(.*)$/) ?? limpia.match(/^([^:]{2,40})\s*$/);
  if (!m) return null;
  const clave = sinTildes(m[1].trim());
  for (const [re, campo] of ENCABEZADOS) if (re.test(clave)) return { campo, resto: (m[2] ?? '').trim() };
  return null;
}

function vineta(linea: string): string {
  return linea.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
}

/**
 * Estructura el texto final de un agente. Los encabezados son los que pide el prompt
 * de sistema; si el modelo no los usó, todo el texto cuenta como resumen.
 */
export function structureReport(input: {
  taskId: string; agentId: AgentId; specialty: string; text: string;
  evidenceRefs: string[]; verification: VerificationLevel;
}): AgentReport {
  const campos: Record<Campo, string[]> = {
    summary: [], findings: [], technicalData: [], assumptions: [], uncertainties: [], pending: [], recommendations: [], files: [],
  };
  let actual: Campo = 'summary';
  for (const bruta of input.text.split(/\r?\n/)) {
    const linea = bruta.trimEnd();
    if (!linea.trim()) continue;
    const h = encabezado(linea);
    if (h) {
      actual = h.campo;
      if (h.resto) campos[actual].push(vineta(h.resto));
      continue;
    }
    campos[actual].push(vineta(linea));
  }
  const refsEnTexto = [...input.text.matchAll(/\b(?:workspace|project|task|calc|catalog|check):\/\/[^\s)\]»"'`,;]+/g)].map((m) => m[0]);
  return {
    taskId: input.taskId,
    agentId: input.agentId,
    specialty: input.specialty,
    summary: campos.summary.join(' ').trim(),
    findings: campos.findings,
    technicalData: campos.technicalData,
    assumptions: campos.assumptions,
    uncertainties: campos.uncertainties,
    pending: campos.pending,
    recommendations: campos.recommendations,
    files: [...new Set([...campos.files, ...refsEnTexto])].slice(0, 20),
    evidenceRefs: [...new Set(input.evidenceRefs)].slice(0, 20),
    verification: input.verification,
    fullLength: input.text.length,
  };
}

/** Una línea es «crítica» si lleva cifras, unidades, advertencias o conclusiones. */
function critica(linea: string): boolean {
  const t = sinTildes(linea);
  return /\d/.test(t) || /(conclu|resultado|advert|limitac|supuesto|riesgo|incertid|no verificad|incompatib|error|falla|pendiente|recomend|precaucion|atencion|importante)/.test(t);
}

/**
 * Versión compacta para pasar a otro agente. Orden de prioridad: resumen, datos
 * técnicos, incertidumbres, supuestos, pendientes, hallazgos, recomendaciones.
 * Dentro de las secciones largas se conservan antes las líneas críticas.
 */
export function compactReport(report: AgentReport, limit = MAX_COMPACT_REPORT_CHARS): string {
  const cabecera = `Informe de ${report.agentId} (tarea task://${report.taskId}; verificación ${report.verification}).`;
  const secciones: [string, string[]][] = [
    ['Resumen', report.summary ? [report.summary] : []],
    ['Datos técnicos', report.technicalData],
    ['Incertidumbres y limitaciones', report.uncertainties],
    ['Supuestos', report.assumptions],
    ['Pendiente', report.pending],
    ['Hallazgos', report.findings],
    ['Recomendaciones', report.recommendations],
  ];
  const partes: string[] = [cabecera];
  let usado = cabecera.length;
  let omitidas = 0;
  const pie = (n: number) => `[Se omitieron ${n} líneas del informe (${report.fullLength} caracteres). Para leerlo completo: team_read_report con taskId=${report.taskId}.]`;
  const reserva = pie(999).length + 2;
  for (const [titulo, lineas] of secciones) {
    if (!lineas.length) continue;
    // Las críticas primero, sin cambiar el orden relativo dentro de cada grupo.
    const indices = lineas.map((_, i) => i);
    const ordenados = [...indices.filter((i) => critica(lineas[i])), ...indices.filter((i) => !critica(lineas[i]))];
    const textos = lineas.map((l) => (titulo === 'Resumen' && l.length > 900 ? `${l.slice(0, 900)}…` : l));
    const aceptados = new Set<number>();
    for (const i of ordenados) {
      const coste = textos[i].length + 3 + (aceptados.size ? 0 : titulo.length + 2);
      if (usado + coste > limit - reserva) { omitidas += 1; continue; }
      aceptados.add(i);
      usado += coste;
    }
    if (aceptados.size) {
      // Se devuelven en su orden original.
      const enOrden = indices.filter((i) => aceptados.has(i)).map((i) => textos[i]);
      partes.push(titulo === 'Resumen' ? `${titulo}: ${enOrden.join(' ')}` : `${titulo}:\n${enOrden.map((l) => `- ${l}`).join('\n')}`);
    }
  }
  if (report.evidenceRefs.length) {
    const refs = `Evidencias: ${report.evidenceRefs.slice(0, 6).join(', ')}`;
    if (usado + refs.length < limit - reserva) partes.push(refs);
  }
  if (omitidas) partes.push(pie(omitidas));
  return partes.join('\n');
}

/** Tramo del informe completo, para team_read_report. */
export function reportChunk(text: string, startChar = 0, size = 3_500): { content: string; from: number; to: number; total: number; more: boolean } {
  const from = Math.max(0, Math.min(Math.trunc(startChar) || 0, text.length));
  const to = Math.min(text.length, from + size);
  return { content: text.slice(from, to), from, to, total: text.length, more: to < text.length };
}
