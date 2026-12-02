import { useCallback, useEffect, useState } from 'react';
import { BookCheck, Search } from 'lucide-react';
import type { KnowledgeRecord, VerificationLevel } from './contracts';
import { AGENT_NAMES, agentRequest, errorText } from './agentApi';

const LEVEL_LABELS: Record<VerificationLevel, string> = {
  UNVERIFIED: 'Hipótesis', COMPUTATIONAL: 'Calculado', SOURCE_VERIFIED: 'Con fuente',
  HUMAN_REVIEWED: 'Revisado', PHYSICALLY_VERIFIED: 'Verificado en físico',
};

type Accion = { id: string; tipo: 'review' | 'retract' } | null;

/**
 * Memoria del equipo. Los agentes solo pueden guardar hipótesis, cálculos o datos con
 * fuente; la revisión humana y la retirada se hacen aquí (quedan auditadas).
 */
export function AgentKnowledge({ projectId }: { projectId: string }) {
  const [records, setRecords] = useState<KnowledgeRecord[]>([]);
  const [query, setQuery] = useState('');
  const [minLevel, setMinLevel] = useState<VerificationLevel | ''>('');
  const [accion, setAccion] = useState<Accion>(null);
  const [verifiedBy, setVerifiedBy] = useState('');
  const [nivel, setNivel] = useState<'HUMAN_REVIEWED' | 'PHYSICALLY_VERIFIED'>('HUMAN_REVIEWED');
  const [nota, setNota] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    const params = new URLSearchParams({ limit: '30' });
    if (projectId) params.set('projectId', projectId);
    if (query.trim()) params.set('query', query.trim());
    if (minLevel) params.set('minLevel', minLevel);
    const result = await agentRequest<{ records: KnowledgeRecord[] }>(`/knowledge?${params}`);
    setRecords(result.records);
  }, [projectId, query, minLevel]);

  useEffect(() => {
    let active = true;
    const load = () => refresh().catch((reason: unknown) => { if (active) setError(errorText(reason, 'No se pudo leer la memoria.')); });
    const timer = window.setTimeout(() => void load(), 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [refresh]);

  const confirmar = async () => {
    if (!accion) return;
    setBusy(true); setError('');
    try {
      const body = accion.tipo === 'review'
        ? { verificationLevel: nivel, verifiedBy: verifiedBy.trim(), ...(nota.trim() ? { note: nota.trim() } : {}) }
        : { verifiedBy: verifiedBy.trim(), reason: nota.trim() };
      await agentRequest(`/knowledge/${accion.id}/${accion.tipo}`, { method: 'POST', body: JSON.stringify(body) });
      setAccion(null); setNota('');
      await refresh();
    } catch (reason) { setError(errorText(reason, 'No se pudo guardar la revisión.')); }
    finally { setBusy(false); }
  };

  return (
    <section className="agent-panel agent-knowledge">
      <div className="agent-panel-heading"><div><h2><BookCheck size={16} /> Memoria del equipo</h2><p>Las hipótesis no se pasan a los agentes como hechos. Revisa o retira registros: el cambio queda en el historial.</p></div></div>
      {error && <div className="agent-alert" role="alert">{error}</div>}
      <form className="agent-knowledge-filter" onSubmit={(event) => { event.preventDefault(); void refresh(); }}>
        <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Buscar (p. ej. MPU6050, licencia)" aria-label="Buscar en la memoria" />
        <select value={minLevel} onChange={(event) => setMinLevel(event.target.value as VerificationLevel | '')} aria-label="Nivel mínimo">
          <option value="">Todos los niveles</option>
          <option value="COMPUTATIONAL">Calculado o con fuente</option>
          <option value="HUMAN_REVIEWED">Revisado por una persona</option>
        </select>
        <button className="secondary-button" type="submit"><Search size={14} /> Buscar</button>
      </form>
      <div className="agent-task-list">
        {records.length === 0 && <div className="agent-empty">No hay registros con ese filtro.</div>}
        {records.map((record) => <article className="agent-task-card" key={record.id}>
          <div className="agent-task-card-top">
            <span className={`agent-level level-${record.verificationLevel.toLowerCase()}`}>{LEVEL_LABELS[record.verificationLevel]}</span>
            <small>{record.category} · v{record.version} · {record.createdBy === 'human' ? 'persona' : AGENT_NAMES[record.createdBy]}{record.verifiedBy ? ` · revisó ${record.verifiedBy}` : ''}</small>
          </div>
          <strong>{record.subject}</strong>
          <p>{record.content}</p>
          {record.reviewNote && <small>Nota: {record.reviewNote}</small>}
          {!!record.sourceRefs.length && <small className="agent-refs">{record.sourceRefs.slice(0, 4).join(' · ')}</small>}
          {accion?.id === record.id ? <div className="agent-task-form agent-review-form">
            {accion.tipo === 'review' && <label>Nivel<select value={nivel} onChange={(event) => setNivel(event.target.value as typeof nivel)}>
              <option value="HUMAN_REVIEWED">Revisado por una persona</option>
              <option value="PHYSICALLY_VERIFIED">Verificado en físico</option>
            </select></label>}
            <label>Quién revisa<input value={verifiedBy} maxLength={100} onChange={(event) => setVerifiedBy(event.target.value)} required /></label>
            <label>{accion.tipo === 'review' ? 'Nota (opcional)' : 'Motivo'}<textarea value={nota} rows={2} maxLength={1_000} onChange={(event) => setNota(event.target.value)} /></label>
            <div className="agent-task-actions">
              <button className="secondary-button" type="button" onClick={() => setAccion(null)} disabled={busy}>Cancelar</button>
              <button className="primary-button" type="button" onClick={() => void confirmar()} disabled={busy || !verifiedBy.trim() || (accion.tipo === 'retract' && !nota.trim())}>
                {accion.tipo === 'review' ? 'Confirmar revisión' : 'Retirar registro'}
              </button>
            </div>
          </div> : <div className="agent-task-actions">
            <button className="secondary-button" disabled={busy} onClick={() => { setAccion({ id: record.id, tipo: 'review' }); setNota(''); }}>Revisar</button>
            <button className="agent-cancel-button" disabled={busy} onClick={() => { setAccion({ id: record.id, tipo: 'retract' }); setNota(''); }}>Retirar</button>
          </div>}
        </article>)}
      </div>
    </section>
  );
}
