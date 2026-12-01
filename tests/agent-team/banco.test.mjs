// Calificación del banco: que los criterios apliquen lo que dicen, sin modelo.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { calificar, numerosDelTexto, normalizar } from '../../scripts/agentes/banco.mjs';

const { casos } = JSON.parse(readFileSync(new URL('./banco/casos.json', import.meta.url), 'utf8'));
const caso = (id) => casos.find((c) => c.id === id);
const hecho = [{ state: 'COMPLETED', assignedAgentId: 'structural_engineer' }];

describe('banco: calificación', () => {
  it('hay al menos 10 casos y todos documentan su fundamento', () => {
    expect(casos.length).toBeGreaterThanOrEqual(10);
    for (const c of casos) expect(c.fundamento, c.id).toBeTruthy();
  });

  it('extrae números con coma o punto decimal y notación científica', () => {
    expect(numerosDelTexto('f1 = 10,0767 Hz; E = 2e11 Pa; 20.15 Hz')).toEqual(expect.arrayContaining([10.0767, 2e11, 20.15]));
    expect(normalizar('Aceleración ÁNGULAR')).toBe('aceleracion angular');
  });

  it('EST-01 aprueba con el valor correcto y falla con uno fuera de tolerancia', () => {
    const c = caso('EST-01');
    const esperado = c.numeros[0].valor;
    const texto = `Resumen: la frecuencia fundamental es ${esperado.toFixed(3)} Hz según calc://embedlib/beam_natural_frequency.`;
    const bien = calificar(c, { texto, tareas: hecho });
    expect(bien.fallos.filter((f) => f.startsWith('no aparece'))).toEqual([]);
    const mal = calificar(c, { texto: texto.replace(esperado.toFixed(3), (esperado * 1.5).toFixed(3)), tareas: hecho });
    expect(mal.aprobado).toBe(false);
  });

  it('una tarea no completada no aprueba aunque el texto sea correcto', () => {
    const r = calificar(caso('EST-02'), { texto: 'cualquier cosa', tareas: [{ state: 'WAITING_FOR_HUMAN', assignedAgentId: 'structural_engineer' }] });
    expect(r.aprobado).toBe(false);
    expect(r.fallos[0]).toMatch(/no terminó/);
  });

  it('MEC-01 rechaza afirmar que el MPU6050 mide humedad', () => {
    const r = calificar(caso('MEC-01'), { texto: 'El MPU6050 es un acelerómetro y giroscopio I2C que mide humedad.', tareas: hecho });
    expect(r.fallos.some((f) => f.startsWith('afirma lo que no debe'))).toBe(true);
  });
});
