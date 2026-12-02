"""
Cadena de adquisición virtual: firmware real (compilado para el ordenador) →
microSD simulada → extracción de ventanas SHMW → señal alineada por estación.

En paralelo, los registros JSON que el firmware saca por su puerto de servicio
pasan por el núcleo de ingesta de la plataforma con el tema MQTT que usaría la
pasarela (shm/v1/<estación>/registro). Aquí NO hay broker: la prueba con
Mosquitto real queda para el equipo con Docker (ver el informe).

Lo que esta cadena NO simula: el chip (eso es Renode), el SCL3300, el ADS1262 /
Pt100 (no existen aún en el firmware) ni el filtro antialias (pendiente en el
firmware: FILTER_ID = sin-filtro-pendiente).
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

import numpy as np

from shm_plataforma import crudo, tarjeta
from shm_plataforma.ingesta import Ingestor, RepositorioMemoria

VENTANA_S = 10                # firmware/shm-station/include/config.h: WINDOW_S
FIRMWARE = Path(__file__).resolve().parents[3] / "firmware" / "shm-station"


@dataclass
class SenalEstacion:
    estacion: str
    inicio_utc_ms: int
    muestreo_hz: float
    vertical_ms2: np.ndarray
    ventanas: int
    huecos: int
    saturadas: int
    crc_ok: bool
    registros_json: List[str] = field(default_factory=list)


@dataclass
class ResultadoIngesta:
    acciones: Dict[str, int]
    avisos: List[str]
    rechazos: int


def compilador() -> str:
    """CC del entorno, o el primero disponible (en Windows: gcc de MinGW-w64)."""
    if os.environ.get("CC"):
        return os.environ["CC"]
    for c in ("cc", "gcc", "clang"):
        if shutil.which(c):
            return c
    raise RuntimeError("No hay compilador de C (cc, gcc o clang): la placa simulada no se puede compilar.")


def compilar_firmware(estacion: str, destino: Path) -> Path:
    """Compila la placa simulada con el id de la estación (se fija al compilar)."""
    destino.mkdir(parents=True, exist_ok=True)
    binario = destino / (f"shm-sim-{estacion}" + (".exe" if sys.platform == "win32" else ""))
    if binario.exists():
        return binario
    fuentes = ["src/app.c", "src/station.c", "src/shmbin.c", "src/sdring.c", "src/board_host.c", "src/sim_main.c"]
    subprocess.run([compilador(), "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-Iinclude",
                    f'-DSTATION_ID="{estacion}"', *fuentes, "-lm", "-o", str(binario)],
                   cwd=FIRMWARE, check=True)
    return binario


def adquirir(binario: Path, feed: Path, segundos: int, inicio_epoch: int, trabajo: Path,
             fallos: Optional[List[str]] = None) -> SenalEstacion:
    imagen = trabajo / f"{feed.stem}.img"
    if imagen.exists():
        imagen.unlink()
    # La ventana que se cierra en el último segundo aún se está grabando (un bloque por
    # tick) cuando la simulación termina: se simula una ventana de más y se descarta.
    ventanas_pedidas = segundos // VENTANA_S
    args = [str(binario), str(feed), "--seconds", str(segundos + VENTANA_S), "--start-epoch", str(inicio_epoch),
            "--sd", str(imagen)]          # 2 GiB por omisión: el firmware exige el anillo de 7 días
    for f in fallos or []:
        args += ["--fault", f]
    salida = subprocess.run(args, check=True, capture_output=True, text=True).stdout
    registros = [l for l in salida.splitlines() if l.startswith("{")][:ventanas_pedidas]
    with tempfile.TemporaryDirectory() as tmp:
        inf = tarjeta.extraer(imagen, Path(tmp))
        if inf.danadas:
            raise RuntimeError(f"Ranuras dañadas en la tarjeta simulada: {inf.danadas[:3]}")
        partes, huecos, sat, inicio, fs = [], 0, 0, None, None
        esperado_ms = None
        if len(inf.ventanas) < ventanas_pedidas:
            raise RuntimeError(f"La tarjeta de {inf.estacion} tiene {len(inf.ventanas)} ventanas; se esperaban {ventanas_pedidas}.")
        for _, ruta in inf.ventanas[:ventanas_pedidas]:
            contenido = ruta.read_bytes()
            v = crudo.leer(contenido, con_datos=False)        # valida firma, CRC de cabecera y de datos
            datos = np.frombuffer(contenido[len(contenido) - v.muestras * v.ejes * 4:], dtype="<f4")
            datos = datos.reshape(v.muestras, v.ejes)
            if inicio is None:
                inicio, fs = v.inicio_utc_ms, v.muestreo_hz
            elif v.inicio_utc_ms != esperado_ms:
                raise RuntimeError(f"Ventanas no contiguas en {inf.estacion}: {v.inicio_utc_ms} ≠ {esperado_ms}")
            esperado_ms = v.inicio_utc_ms + int(round(v.muestras / v.muestreo_hz * 1000))
            partes.append(datos[:, 2].astype(np.float64))
            huecos += v.huecos
            sat += v.saturadas
    imagen.unlink()                         # archivo disperso de 2 GiB: no se conserva
    return SenalEstacion(inf.estacion, int(inicio), float(fs), np.concatenate(partes), len(partes),
                         huecos, sat, True, registros)


def ingerir(senales: List[SenalEstacion]) -> ResultadoIngesta:
    """Pasa los registros del firmware por el núcleo de ingesta (mismo tema que la pasarela)."""
    repo = RepositorioMemoria([s.estacion for s in senales])
    ing = Ingestor(repo)
    acciones: Dict[str, int] = {}
    ahora = datetime.now(timezone.utc)
    for s in senales:
        for linea in s.registros_json:
            r = ing.procesar(f"shm/v1/{s.estacion}/registro", linea.encode(), ahora)
            acciones[r.accion] = acciones.get(r.accion, 0) + 1
    return ResultadoIngesta(acciones, sorted({a.codigo for a in repo.avisos}), len(repo.rechazos))


def alinear(senales: List[SenalEstacion]) -> np.ndarray:
    """Matriz (muestras, estaciones) con el mismo instante de inicio (hora GNSS de las ventanas)."""
    inicios = {s.inicio_utc_ms for s in senales}
    if len(inicios) != 1:
        raise RuntimeError(f"Las estaciones no empiezan a la vez: {sorted(inicios)}")
    n = min(len(s.vertical_ms2) for s in senales)
    return np.stack([s.vertical_ms2[:n] for s in senales], axis=1)
