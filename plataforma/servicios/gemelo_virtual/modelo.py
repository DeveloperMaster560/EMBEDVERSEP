"""
Modelo estructural del vano virtual: elementos finitos de viga Euler-Bernoulli.

Dos métodos independientes para las frecuencias de referencia:
  - analítico (viga biapoyada uniforme): f_n = n²·π/(2L²)·√(EI/m);
  - elementos finitos (Hermite cúbico, masa consistente), que admite apoyos con
    resorte de giro y rigidez variable por tramos (escenarios de cambio).
Las pruebas contrastan el MEF con las soluciones cerradas biapoyada y biempotrada.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import List, Optional, Sequence, Tuple

import numpy as np
from scipy.linalg import eigh

# β_n·L de la viga biempotrada (Blevins, «Formulas for natural frequency and mode shape», tabla 8-1).
BETA_L_BIEMPOTRADA = (4.730040745, 7.853204624, 10.99560784, 14.13716549)


@dataclass
class Tramo:
    """Cambio de rigidez en [desde, hasta] (posiciones relativas 0–1): EI·factor."""
    desde: float
    hasta: float
    factor: float


@dataclass
class Escenario:
    id: str
    descripcion: str
    factor_ei_global: float = 1.0
    tramos: List[Tramo] = field(default_factory=list)
    resorte_giro_nm_rad: float = 0.0        # en ambos apoyos
    temperatura_c: Optional[float] = None    # None = temperatura de referencia


@dataclass
class Modos:
    frecuencias_hz: np.ndarray         # (n,)
    formas_nudos: np.ndarray           # (nudos, n) desplazamiento vertical, normalizado a masa
    x_nudos: np.ndarray                # (nudos,)

    def en(self, posiciones_rel: Sequence[float], luz: float) -> np.ndarray:
        """Formas modales interpoladas en posiciones relativas: (len(pos), n)."""
        xs = np.asarray(posiciones_rel, dtype=float) * luz
        return np.stack([np.interp(xs, self.x_nudos, self.formas_nudos[:, k])
                         for k in range(self.formas_nudos.shape[1])], axis=1)


def frecuencia_analitica_biapoyada(n: int, luz: float, ei: float, m: float) -> float:
    return n * n * math.pi / (2 * luz * luz) * math.sqrt(ei / m)


def frecuencia_analitica_biempotrada(n: int, luz: float, ei: float, m: float) -> float:
    bl = BETA_L_BIEMPOTRADA[n - 1]
    return bl * bl / (2 * math.pi * luz * luz) * math.sqrt(ei / m)


def factor_temperatura(cfg: dict, temperatura_c: Optional[float]) -> float:
    if temperatura_c is None:
        return 1.0
    t = cfg["temperatura"]
    return 1.0 + t["coef_modulo_por_c"] * (temperatura_c - cfg["vano"]["temperatura_referencia_c"])


def ei_por_elemento(cfg: dict, esc: Escenario) -> np.ndarray:
    v = cfg["vano"]
    ne = int(v["elementos"])
    ei = np.full(ne, v["modulo_elasticidad_pa"] * v["inercia_m4"])
    ei *= esc.factor_ei_global * factor_temperatura(cfg, esc.temperatura_c)
    centros = (np.arange(ne) + 0.5) / ne
    for t in esc.tramos:
        ei[(centros >= t.desde) & (centros <= t.hasta)] *= t.factor
    return ei


def ensamblar(luz: float, ei: np.ndarray, m: float, resorte_giro: float = 0.0,
              empotrada: bool = False) -> Tuple[np.ndarray, np.ndarray, List[int]]:
    """K, M globales y lista de GDL libres. GDL por nudo: (w, θ)."""
    ne = len(ei)
    le = luz / ne
    n = 2 * (ne + 1)
    K = np.zeros((n, n))
    M = np.zeros((n, n))
    l = le
    m_e = m * l / 420.0 * np.array([
        [156, 22 * l, 54, -13 * l],
        [22 * l, 4 * l * l, 13 * l, -3 * l * l],
        [54, 13 * l, 156, -22 * l],
        [-13 * l, -3 * l * l, -22 * l, 4 * l * l]])
    base_k = np.array([
        [12, 6 * l, -12, 6 * l],
        [6 * l, 4 * l * l, -6 * l, 2 * l * l],
        [-12, -6 * l, 12, -6 * l],
        [6 * l, 2 * l * l, -6 * l, 4 * l * l]]) / l ** 3
    for e in range(ne):
        idx = slice(2 * e, 2 * e + 4)
        K[idx, idx] += ei[e] * base_k
        M[idx, idx] += m_e
    # Apoyos: w = 0 en los extremos; giro con resorte (o impedido si empotrada).
    K[1, 1] += resorte_giro
    K[n - 1, n - 1] += resorte_giro
    fijos = {0, n - 2}
    if empotrada:
        fijos |= {1, n - 1}
    libres = [i for i in range(n) if i not in fijos]
    return K, M, libres


def resolver(luz: float, ei: np.ndarray, m: float, n_modos: int, resorte_giro: float = 0.0,
             empotrada: bool = False) -> Modos:
    K, M, libres = ensamblar(luz, ei, m, resorte_giro, empotrada)
    Kr = K[np.ix_(libres, libres)]
    Mr = M[np.ix_(libres, libres)]
    w2, vec = eigh(Kr, Mr, subset_by_index=[0, n_modos - 1])   # vec normalizado: vecᵀ·M·vec = I
    completos = np.zeros((K.shape[0], n_modos))
    completos[libres, :] = vec
    formas = completos[0::2, :]                                   # solo desplazamiento vertical
    # Signo canónico: componente máxima positiva (para comparar formas entre corridas).
    for k in range(n_modos):
        if formas[np.argmax(np.abs(formas[:, k])), k] < 0:
            formas[:, k] *= -1
    ne = len(ei)
    return Modos(np.sqrt(np.maximum(w2, 0)) / (2 * math.pi), formas, np.linspace(0, luz, ne + 1))


def modos_escenario(cfg: dict, esc: Escenario, n_modos: Optional[int] = None) -> Modos:
    v = cfg["vano"]
    n = n_modos or int(cfg["adquisicion"]["modos_simulados"])
    return resolver(v["luz_m"], ei_por_elemento(cfg, esc), v["masa_lineal_kg_m"], n, esc.resorte_giro_nm_rad)


def mac(a: np.ndarray, b: np.ndarray) -> float:
    """Modal Assurance Criterion entre dos formas (vectores reales o complejos)."""
    a = np.asarray(a).ravel()
    b = np.asarray(b).ravel()
    num = abs(np.vdot(a, b)) ** 2
    den = np.vdot(a, a).real * np.vdot(b, b).real
    return float(num / den) if den > 0 else 0.0


def observabilidad(modos: Modos, posiciones_rel: Sequence[float], luz: float) -> List[dict]:
    """Amplitud relativa de cada modo en los sensores (identificabilidad con esa disposición)."""
    en_sensores = modos.en(posiciones_rel, luz)
    salida = []
    for k in range(len(modos.frecuencias_hz)):
        maximo = float(np.max(np.abs(modos.formas_nudos[:, k])))
        relativa = float(np.max(np.abs(en_sensores[:, k]))) / maximo if maximo else 0.0
        salida.append({"modo": k + 1, "frecuencia_hz": float(modos.frecuencias_hz[k]),
                       "amplitud_max_sensores_rel": relativa, "observable": relativa > 0.05})
    return salida
