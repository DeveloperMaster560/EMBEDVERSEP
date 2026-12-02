"""
Análisis modal operacional (OMA) con dos métodos independientes:

  - FDD (Brincker, Zhang y Andersen, 2001): matriz de densidades espectrales
    cruzadas, SVD por frecuencia y selección AUTOMÁTICA de picos del primer valor
    singular. No recibe las frecuencias esperadas.
  - SSI-COV (Peeters y De Roeck, 1999): Toeplitz de covarianzas, SVD, polos por
    orden y diagrama de estabilización. Da también amortiguamiento.

Implementación propia con numpy/scipy (BSD). pyOMA2 (MIT, verificado el
02/12/2026) exige Python 3.10–3.14 y queda como contraste opcional.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import List, Optional, Sequence

import numpy as np
from scipy.signal import csd, decimate, find_peaks

from .modelo import mac


@dataclass
class ModoIdentificado:
    frecuencia_hz: float
    forma: List[float]
    amortiguamiento: Optional[float] = None
    indicador: float = 0.0             # FDD: prominencia en dB; SSI: fracción de órdenes estables
    metodo: str = ""


def _diezmar(y: np.ndarray, q: int) -> np.ndarray:
    y = y - y.mean(axis=0)
    # Diezmado en etapas de ≤10 con FIR de fase cero (antialias antes de bajar la tasa).
    while q > 1:
        paso = 10 if q % 10 == 0 else 5 if q % 5 == 0 else 2 if q % 2 == 0 else q
        y = decimate(y, paso, ftype="fir", axis=0, zero_phase=True)
        q //= paso
    return y


def _forma_real(v: np.ndarray) -> np.ndarray:
    """Rota un vector complejo para hacerlo lo más real posible y normaliza a máximo 1 positivo."""
    k = int(np.argmax(np.abs(v)))
    r = (v * np.exp(-1j * np.angle(v[k]))).real
    return r / r[k]


def espectro_fdd(y: np.ndarray, fs: float, nperseg: int):
    """Frecuencias, valores singulares (f, canales) y primer vector singular (f, canales)."""
    canales = y.shape[1]
    nperseg = min(nperseg, y.shape[0])
    f, _ = csd(y[:, 0], y[:, 0], fs=fs, nperseg=nperseg, window="hann")
    G = np.zeros((len(f), canales, canales), dtype=complex)
    for a in range(canales):
        for b in range(a, canales):
            _, g = csd(y[:, a], y[:, b], fs=fs, nperseg=nperseg, window="hann")
            G[:, a, b] = g
            G[:, b, a] = np.conj(g)
    U, S, _ = np.linalg.svd(G)
    return f, S, U[:, :, 0]


def fdd(y: np.ndarray, fs: float, decimacion: int, nperseg: int, banda: Sequence[float],
        prominencia_db: float = 6.0, max_modos: int = 8, vecinos_coherencia: int = 2,
        umbral_coherencia: float = 0.95) -> List[ModoIdentificado]:
    yd = _diezmar(y, decimacion)
    fsd = fs / decimacion
    f, S, u1 = espectro_fdd(yd, fsd, nperseg)
    s1 = 10 * np.log10(S[:, 0] + 1e-30)
    en_banda = (f >= banda[0]) & (f <= banda[1])
    idx_banda = np.flatnonzero(en_banda)
    df = f[1] - f[0]
    picos, props = find_peaks(s1[en_banda], prominence=prominencia_db, distance=max(1, int(0.05 / df)))
    candidatos = []
    for p, prom in zip(picos, props["prominences"]):
        i = idx_banda[p]
        # Coherencia modal: alrededor de un modo, el primer vector singular apenas cambia
        # (MAC con los vecinos ≥ umbral). Los picos de varianza del estimador no la cumplen.
        vecinos = [j for j in range(i - vecinos_coherencia, i + vecinos_coherencia + 1) if j != i and 0 <= j < len(f)]
        coherencia = float(np.mean([mac(u1[i], u1[j]) for j in vecinos])) if vecinos else 0.0
        if coherencia < umbral_coherencia:
            continue
        candidatos.append((i, float(prom), coherencia))
    # Dominancia: se descarta un pico si otro más alto está a menos del 3 % de su frecuencia.
    candidatos = [c for c in candidatos
                  if not any(o is not c and abs(f[o[0]] - f[c[0]]) < 0.03 * f[c[0]] and s1[o[0]] > s1[c[0]] for o in candidatos)]
    candidatos.sort(key=lambda c: -c[1])
    modos = []
    for i, prom, coherencia in candidatos[:max_modos]:
        # Interpolación parabólica del pico (en dB) para afinar por debajo de la resolución.
        if 0 < i < len(f) - 1:
            a, b, c = s1[i - 1], s1[i], s1[i + 1]
            den = a - 2 * b + c
            delta = 0.5 * (a - c) / den if den != 0 else 0.0
        else:
            delta = 0.0
        modos.append(ModoIdentificado(float(f[i] + delta * df), _forma_real(u1[i]).tolist(), None, prom, "FDD"))
    return sorted(modos, key=lambda m: m.frecuencia_hz)


def _covarianzas(y: np.ndarray, kmax: int) -> List[np.ndarray]:
    n = y.shape[0]
    return [(y[k:].T @ y[:n - k]) / (n - k) for k in range(kmax + 1)]


def ssi_cov(y: np.ndarray, fs: float, decimacion: int, filas_bloque: int, ordenes: Sequence[int],
            banda: Sequence[float], tol_f: float = 0.01, tol_z: float = 0.05, tol_mac: float = 0.98,
            fraccion_min: float = 0.5) -> List[ModoIdentificado]:
    yd = _diezmar(y, decimacion)
    fsd = fs / decimacion
    yd = yd / yd.std(axis=0)                     # escala común; no afecta a f ni ζ
    l = yd.shape[1]
    i = filas_bloque
    R = _covarianzas(yd, 2 * i)
    T = np.zeros((i * l, i * l))
    for a in range(i):
        for b in range(i):
            T[a * l:(a + 1) * l, b * l:(b + 1) * l] = R[i + a - b]
    U, s, _ = np.linalg.svd(T)
    desde, hasta, paso = ordenes
    lista_ordenes = list(range(desde, hasta + 1, paso))
    por_orden = []
    for n in lista_ordenes:
        O = U[:, :n] * np.sqrt(s[:n])
        C = O[:l]
        A = np.linalg.pinv(O[:-l]) @ O[l:]
        lam, psi = np.linalg.eig(A)
        polos = []
        for k, z in enumerate(lam):
            if z.imag <= 0 or abs(z) >= 1:
                continue
            mu = np.log(z) * fsd
            fk = abs(mu) / (2 * math.pi)
            zk = -mu.real / abs(mu)
            if banda[0] <= fk <= banda[1] and 0 < zk < 0.2:
                polos.append((fk, zk, C @ psi[:, k]))
        por_orden.append(polos)
    # Estabilidad: el polo tiene un par en el orden anterior con f, ζ y forma parecidas.
    estables = []
    for j in range(1, len(por_orden)):
        for fk, zk, ph in por_orden[j]:
            for fp, zp, pp in por_orden[j - 1]:
                if abs(fk - fp) / fp < tol_f and abs(zk - zp) / zp < tol_z and mac(ph, pp) > tol_mac:
                    estables.append((fk, zk, ph))
                    break
    # Agrupar polos estables por frecuencia; se aceptan grupos presentes en suficientes órdenes.
    estables.sort(key=lambda p: p[0])
    grupos: List[list] = []
    for p in estables:
        if grupos and abs(p[0] - np.median([q[0] for q in grupos[-1]])) / p[0] < 0.02:
            grupos[-1].append(p)
        else:
            grupos.append([p])
    modos = []
    for g in grupos:
        frac = len(g) / (len(lista_ordenes) - 1)
        if frac < fraccion_min:
            continue
        fs_ = np.array([q[0] for q in g])
        zs = np.array([q[1] for q in g])
        k = int(np.argmin(np.abs(fs_ - np.median(fs_))))
        modos.append(ModoIdentificado(float(np.median(fs_)), _forma_real(g[k][2]).tolist(),
                                      float(np.median(zs)), float(frac), "SSI-COV"))
    return modos


@dataclass
class Emparejamiento:
    modo_ref: int
    f_ref_hz: float
    f_id_hz: Optional[float]
    error_rel: Optional[float]
    mac: Optional[float]
    amortiguamiento: Optional[float] = None


def emparejar(ref_f: Sequence[float], ref_formas: np.ndarray, identificados: List[ModoIdentificado],
              modos_ref: Sequence[int], tol_rel: float = 0.15) -> List[Emparejamiento]:
    """Asocia cada modo de referencia con el identificado más cercano (después de identificar)."""
    salida = []
    usados = set()
    for m in modos_ref:
        fr = float(ref_f[m - 1])
        cand = [(abs(x.frecuencia_hz - fr) / fr, j) for j, x in enumerate(identificados) if j not in usados]
        cand = [c for c in cand if c[0] <= tol_rel]
        if not cand:
            salida.append(Emparejamiento(m, fr, None, None, None))
            continue
        err, j = min(cand)
        usados.add(j)
        x = identificados[j]
        salida.append(Emparejamiento(m, fr, x.frecuencia_hz, (x.frecuencia_hz - fr) / fr,
                                     mac(np.array(x.forma), ref_formas[:, m - 1]), x.amortiguamiento))
    return salida
