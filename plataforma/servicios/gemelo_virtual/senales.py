"""
Aceleraciones SINTÉTICAS del vano virtual por superposición modal.

Cada modo se integra como un oscilador de un grado de libertad discretizado con
retención de orden cero exacta (expm), de modo que las frecuencias y el
amortiguamiento discretos son exactamente los del modelo. La excitación es ruido
blanco gaussiano estacionario en cada nudo (idealización del ambiente).

La salida es, por estación, un CSV «x,y,z» en g a 200 Hz, el formato que lee la
placa simulada del firmware (firmware/shm-station/src/board_host.c). El eje z
incluye +1 g de gravedad, como lo mediría el sensor real.
"""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List

import numpy as np
from scipy.linalg import expm
from scipy.signal import lfilter, ss2tf

from .modelo import Escenario, Modos, modos_escenario

G = 9.80665


def semilla(cfg: dict, registro_id: str) -> int:
    """Semilla determinista por registro: misma configuración + mismo id = misma señal."""
    h = hashlib.sha256(f"{cfg['semilla']}:{registro_id}".encode()).digest()
    return int.from_bytes(h[:8], "little")


def filtro_modal(fn_hz: float, zeta: float, fs: float):
    """(b, a) de la aceleración del modo ante una fuerza modal (ZOH exacta)."""
    w = 2 * math.pi * fn_hz
    A = np.array([[0.0, 1.0], [-w * w, -2 * zeta * w]])
    B = np.array([[0.0], [1.0]])
    C = np.array([[-w * w, -2 * zeta * w]])
    D = np.array([[1.0]])
    T = 1.0 / fs
    # Discretización exacta por exponencial de la matriz aumentada.
    aum = np.zeros((3, 3))
    aum[:2, :2] = A
    aum[:2, 2:] = B
    E = expm(aum * T)
    Ad, Bd = E[:2, :2], E[:2, 2:]
    b, a = ss2tf(Ad, Bd, C, D)
    return b.ravel(), a


@dataclass
class Registro:
    id: str
    escenario: Escenario
    temperatura_c: float
    temperatura_pt100_c: float
    semilla: int
    aceleraciones_g: np.ndarray       # (muestras, estaciones) vertical, sin gravedad ni ruido
    modos: Modos
    escala_fuerza: float


def simular(cfg: dict, esc: Escenario, registro_id: str, temperatura_c: float,
            duracion_s: float | None = None, escala_fuerza: float | None = None) -> Registro:
    adq = cfg["adquisicion"]
    fs = float(adq["muestreo_hz"])
    dur = float(duracion_s or adq["duracion_s"])
    n = int(round(dur * fs))
    esc_t = Escenario(**{**esc.__dict__, "temperatura_c": temperatura_c})
    modos = modos_escenario(cfg, esc_t)
    rng = np.random.default_rng(semilla(cfg, registro_id))
    luz = cfg["vano"]["luz_m"]
    pos = [e["posicion_rel"] for e in cfg["estaciones"]]
    phi_s = modos.en(pos, luz)                          # (estaciones, modos)
    # Fuerzas nodales independientes (nudos interiores) → fuerzas modales.
    nudos = modos.formas_nudos.shape[0]
    fuerza = rng.standard_normal((n, nudos))
    fuerza[:, 0] = fuerza[:, -1] = 0.0                  # los apoyos no se mueven
    modal = fuerza @ modos.formas_nudos                 # (n, modos)
    zeta = cfg["amortiguamiento"]["razon_modal"]
    acel = np.zeros((n, len(pos)))
    for k, fk in enumerate(modos.frecuencias_hz):
        if fk >= fs / 2:
            continue
        b, a = filtro_modal(float(fk), zeta, fs)
        qdd = lfilter(b, a, modal[:, k])
        acel += np.outer(qdd, phi_s[:, k])
    acel /= G
    # Escala: la estación central (o la de mayor respuesta) alcanza la amplitud objetivo.
    if escala_fuerza is None:
        rms = float(np.sqrt(np.mean(acel ** 2, axis=0)).max())
        escala_fuerza = adq["aceleracion_rms_objetivo_g"] / rms if rms > 0 else 1.0
    acel *= escala_fuerza
    ruido_pt = cfg["temperatura"]["ruido_pt100_c"]
    return Registro(registro_id, esc_t, temperatura_c, float(temperatura_c + rng.normal(0, ruido_pt)),
                    semilla(cfg, registro_id), acel, modos, float(escala_fuerza))


def escribir_feeds(cfg: dict, reg: Registro, carpeta: Path, factor_ruido: float = 1.0) -> Dict[str, Path]:
    """Un CSV por estación (x,y,z en g) con ruido del sensor y gravedad en z."""
    adq = cfg["adquisicion"]
    fs = float(adq["muestreo_hz"])
    sigma = adq["ruido_densidad_g_rthz"] * math.sqrt(fs / 2) * factor_ruido
    rng = np.random.default_rng(reg.semilla ^ 0x5EED)
    carpeta.mkdir(parents=True, exist_ok=True)
    rutas = {}
    for j, est in enumerate(cfg["estaciones"]):
        n = reg.aceleraciones_g.shape[0]
        xyz = rng.normal(0.0, sigma, (n, 3))
        xyz[:, 2] += 1.0 + reg.aceleraciones_g[:, j]
        ruta = carpeta / f"{est['id']}.csv"
        with ruta.open("w", encoding="utf-8") as f:
            f.write(f"# Señal SINTÉTICA del vano virtual {cfg['id']} (registro {reg.id}, escenario {reg.escenario.id}).\n")
            f.write("# No es una medida de ninguna obra. Columnas: x,y,z en g; "
                    f"{int(fs)} muestras por segundo; semilla {reg.semilla}.\n")
            np.savetxt(f, xyz, fmt="%.7f", delimiter=",")
        rutas[est["id"]] = ruta
    return rutas


def huella_config(cfg: dict) -> str:
    return hashlib.sha256(json.dumps(cfg, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:16]


def frecuencias_esperadas(reg: Registro) -> List[float]:
    return [float(f) for f in reg.modos.frecuencias_hz]
