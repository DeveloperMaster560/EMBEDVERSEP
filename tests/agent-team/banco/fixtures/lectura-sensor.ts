// Fixture del banco de pruebas de Agent Team (caso SW-02). Contiene UN error de
// tipos deliberado; no forma parte de la aplicación ni de ningún tsconfig del proyecto.
export interface LecturaSensor {
  sensorId: string;
  temperaturaC: number;
  humedadRelativa: number;
}

export function promedioTemperatura(lecturas: LecturaSensor[]): number {
  if (!lecturas.length) return Number.NaN;
  const total = lecturas.reduce((suma, lectura) => suma + lectura.temperaturaC, 0);
  return total / lecturas.length;
}

export const ultimaLectura: LecturaSensor = {
  sensorId: 'dht22-01',
  temperaturaC: '23.5',
  humedadRelativa: 61,
};
