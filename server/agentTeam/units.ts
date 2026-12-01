/**
 * Conversión y comprobación de unidades (determinista, sin modelo).
 * Solo convierte entre unidades de la MISMA magnitud; si no coinciden, lo dice.
 */

interface Unidad { magnitud: string; factor: number; desplazamiento?: number }

const G0 = 9.80665;
const TABLA: Record<string, Unidad> = {};
function def(magnitud: string, unidades: Record<string, number>): void {
  for (const [nombre, factor] of Object.entries(unidades)) TABLA[nombre] = { magnitud, factor };
}

def('longitud', { m: 1, cm: 1e-2, mm: 1e-3, um: 1e-6, km: 1e3, in: 0.0254, ft: 0.3048 });
def('área', { m2: 1, cm2: 1e-4, mm2: 1e-6, in2: 0.0254 ** 2 });
def('volumen', { m3: 1, cm3: 1e-6, mm3: 1e-9, l: 1e-3 });
def('inercia de sección (longitud⁴)', { m4: 1, cm4: 1e-8, mm4: 1e-12, in4: 0.0254 ** 4 });
def('fuerza', { N: 1, kN: 1e3, MN: 1e6, kgf: G0, tf: 1e3 * G0, lbf: 4.4482216152605, kip: 4448.2216152605 });
def('presión / esfuerzo', { Pa: 1, kPa: 1e3, MPa: 1e6, GPa: 1e9, 'N/mm2': 1e6, 'N/m2': 1, 'kN/m2': 1e3, bar: 1e5, psi: 6894.757293168, ksi: 6894757.293168, 'kgf/cm2': G0 * 1e4 });
def('momento', { 'N*m': 1, 'kN*m': 1e3, 'MN*m': 1e6, 'kgf*m': G0, 'tf*m': 1e3 * G0 });
def('masa', { kg: 1, g: 1e-3, mg: 1e-6, t: 1e3, lb: 0.45359237 });
def('masa por longitud', { 'kg/m': 1, 'g/m': 1e-3, 't/m': 1e3 });
def('carga distribuida', { 'N/m': 1, 'kN/m': 1e3, 'kgf/m': G0 });
def('densidad', { 'kg/m3': 1, 'g/cm3': 1e3, 't/m3': 1e3 });
def('frecuencia', { Hz: 1, kHz: 1e3, MHz: 1e6, 'rad/s': 1 / (2 * Math.PI), rpm: 1 / 60 });
def('tiempo', { s: 1, ms: 1e-3, us: 1e-6, ns: 1e-9, min: 60, h: 3600 });
def('velocidad', { 'm/s': 1, 'mm/s': 1e-3, 'km/h': 1 / 3.6 });
def('aceleración', { 'm/s2': 1, 'mm/s2': 1e-3, g: G0, 'milli-g': G0 * 1e-3 });
def('tensión eléctrica', { V: 1, mV: 1e-3, uV: 1e-6, kV: 1e3 });
def('corriente', { A: 1, mA: 1e-3, uA: 1e-6 });
def('resistencia', { ohm: 1, kohm: 1e3, Mohm: 1e6 });
def('capacidad', { F: 1, mF: 1e-3, uF: 1e-6, nF: 1e-9, pF: 1e-12 });
def('potencia', { W: 1, mW: 1e-3, kW: 1e3 });
def('energía', { J: 1, kJ: 1e3, Wh: 3600, kWh: 3.6e6, mAh_3V3: 3.6 * 3.3 });
def('deformación unitaria', { 'm/m': 1, microstrain: 1e-6, '%': 1e-2 });
TABLA.degC = { magnitud: 'temperatura', factor: 1, desplazamiento: 273.15 };
TABLA.K = { magnitud: 'temperatura', factor: 1, desplazamiento: 0 };
TABLA.degF = { magnitud: 'temperatura', factor: 5 / 9, desplazamiento: 273.15 - 32 * 5 / 9 };

const ALIAS: Record<string, string> = {
  'kn·m': 'kN*m', knm: 'kN*m', 'kn-m': 'kN*m', 'n·m': 'N*m', 'kgf·m': 'kgf*m',
  'n/mm²': 'N/mm2', 'n/m²': 'N/m2', 'kn/m²': 'kN/m2', 'kgf/cm²': 'kgf/cm2',
  'm²': 'm2', 'cm²': 'cm2', 'mm²': 'mm2', 'm³': 'm3', 'cm³': 'cm3', 'mm³': 'mm3', 'm⁴': 'm4', 'cm⁴': 'cm4', 'mm⁴': 'mm4',
  'kg/m³': 'kg/m3', 'g/cm³': 'g/cm3', 'm/s²': 'm/s2', 'mm/s²': 'mm/s2',
  'ω': 'ohm', 'Ω': 'ohm', 'kω': 'kohm', 'kΩ': 'kohm', 'MΩ': 'Mohm',
  'µF': 'uF', 'μF': 'uF', 'µA': 'uA', 'μA': 'uA', 'µV': 'uV', 'µs': 'us', 'μs': 'us', 'µm': 'um', 'µε': 'microstrain', 'με': 'microstrain', ue: 'microstrain',
  '°c': 'degC', '°C': 'degC', '°f': 'degF', '°F': 'degF', hz: 'Hz', khz: 'kHz',
  ton: 't', tonne: 't', seg: 's', lbs: 'lb', litro: 'l', L: 'l',
};

export function resolveUnit(texto: string): { nombre: string; unidad: Unidad } | null {
  const t = texto.trim().replace(/\s+/g, '');
  const candidatos = [t, ALIAS[t], ALIAS[t.toLowerCase()], t.replace(/\^/g, '')].filter(Boolean) as string[];
  for (const c of candidatos) if (TABLA[c]) return { nombre: c, unidad: TABLA[c] };
  // Coincidencia sin distinguir mayúsculas solo si no es ambigua (mA ≠ MA, mF ≠ MF).
  const iguales = Object.keys(TABLA).filter((k) => k.toLowerCase() === t.toLowerCase());
  return iguales.length === 1 ? { nombre: iguales[0], unidad: TABLA[iguales[0]] } : null;
}

export function convertUnits(valor: number, desde: string, hacia: string): { value: number; from: string; to: string; quantity: string } {
  if (!Number.isFinite(valor)) throw new Error('El valor debe ser un número finito.');
  const a = resolveUnit(desde);
  const b = resolveUnit(hacia);
  if (!a) throw new Error(`Unidad no reconocida: «${desde}». Disponibles: ${Object.keys(TABLA).join(', ')}.`);
  if (!b) throw new Error(`Unidad no reconocida: «${hacia}». Disponibles: ${Object.keys(TABLA).join(', ')}.`);
  if (a.unidad.magnitud !== b.unidad.magnitud) {
    throw new Error(`Unidades incompatibles: «${a.nombre}» es ${a.unidad.magnitud} y «${b.nombre}» es ${b.unidad.magnitud}.`);
  }
  const si = valor * a.unidad.factor + (a.unidad.desplazamiento ?? 0);
  const value = (si - (b.unidad.desplazamiento ?? 0)) / b.unidad.factor;
  return { value, from: a.nombre, to: b.nombre, quantity: a.unidad.magnitud };
}

export function knownUnits(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [nombre, u] of Object.entries(TABLA)) (out[u.magnitud] ??= []).push(nombre);
  return out;
}
