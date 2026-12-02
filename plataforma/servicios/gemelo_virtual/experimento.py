"""
Experimento reproducible de puesta en servicio virtual (etapas 2–6).

    python -m gemelo_virtual.experimento [--config gemelo_virtual/config/vv1.json] [--rapido]

Cada registro sintético recorre la cadena completa: señal → firmware real en el
ordenador → microSD simulada → ventanas SHMW → OMA (FDD y SSI-COV). Los
registros JSON del firmware pasan por el núcleo de ingesta de la plataforma.

Salida en gemelo_virtual/resultados/<huella>/: resultados.json (sin marcas de
tiempo, para poder comparar corridas byte a byte), resumen.md y manifiesto.json
(versiones, commit, semillas, huellas SHA-256). Los datos voluminosos (CSV e
imágenes de tarjeta) van a gemelo_virtual/datos/, fuera del control de versiones,
y se regeneran con la misma configuración.

El criterio de detección es ESTADÍSTICO (novedad respecto de la referencia, con
una χ² al 99 %), no un umbral estructural. No diagnostica daños.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import platform
import subprocess
import sys
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

import numpy as np
import scipy
from scipy.stats import t as t_student

from . import AVISO
from . import cadena, modelo, oma, senales
from .modelo import Escenario, Tramo

AQUI = Path(__file__).resolve().parent
ERROR_OBJETIVO = 0.05          # criterio experimental inicial del encargo, no normativo


def escenarios_cambio(cfg: dict) -> List[Escenario]:
    v = cfg["vano"]
    ei = v["modulo_elasticidad_pa"] * v["inercia_m4"]
    return [
        Escenario("D1", "Rigidez a flexión −5 % en todo el vano", factor_ei_global=0.95),
        Escenario("D2", "Rigidez a flexión −10 % en todo el vano", factor_ei_global=0.90),
        Escenario("D3", "Rigidez −40 % en el 10 % central del vano (0,45L–0,55L)", tramos=[Tramo(0.45, 0.55, 0.60)]),
        Escenario("D4", "Rigidez −40 % cerca del apoyo (0,05L–0,15L)", tramos=[Tramo(0.05, 0.15, 0.60)]),
        Escenario("B1", "Apoyos con resorte de giro k = 2·EI/L (restricción parcial)", resorte_giro_nm_rad=2 * ei / v["luz_m"]),
    ]


def commit_git() -> str:
    try:
        return subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=AQUI, capture_output=True,
                              text=True, check=True).stdout.strip()
    except Exception:
        return "desconocido"


def sha256(ruta: Path) -> str:
    h = hashlib.sha256()
    with ruta.open("rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


class Experimento:
    def __init__(self, cfg: dict, datos: Path, binarios: Path):
        self.cfg = cfg
        self.datos = datos
        self.binarios = {e["id"]: cadena.compilar_firmware(e["id"], binarios) for e in cfg["estaciones"]}
        self.luz = cfg["vano"]["luz_m"]
        self.pos = [e["posicion_rel"] for e in cfg["estaciones"]]
        self.huellas_datos: Dict[str, str] = {}

    def correr(self, registro_id: str, esc: Escenario, temperatura: float, duracion: Optional[int] = None,
               factor_ruido: float = 1.0) -> dict:
        cfg = self.cfg
        dur = int(duracion or cfg["adquisicion"]["duracion_s"])
        reg = senales.simular(cfg, esc, registro_id, temperatura, duracion_s=dur)
        carpeta = self.datos / registro_id
        feeds = senales.escribir_feeds(cfg, reg, carpeta, factor_ruido)
        for est, ruta in feeds.items():
            self.huellas_datos[f"{registro_id}/{est}.csv"] = sha256(ruta)
        sen = [cadena.adquirir(self.binarios[e], feeds[e], dur, cfg["adquisicion"]["inicio_epoch_s"], carpeta)
               for e in feeds]
        ingesta = cadena.ingerir(sen)
        y = cadena.alinear(sen)
        fs = sen[0].muestreo_hz
        o = cfg["oma"]
        id_fdd = oma.fdd(y, fs, o["decimacion"], o["fdd_nperseg"], o["fdd_banda_hz"])
        id_ssi = oma.ssi_cov(y, fs, o["ssi_decimacion"], o["ssi_filas_bloque"], o["ssi_ordenes"], o["fdd_banda_hz"])
        ref_f = reg.modos.frecuencias_hz
        ref_formas = reg.modos.en(self.pos, self.luz)
        observables = [m["modo"] for m in modelo.observabilidad(reg.modos, self.pos, self.luz)
                       if m["observable"] and o["fdd_banda_hz"][0] <= m["frecuencia_hz"] <= o["fdd_banda_hz"][1]]
        return {
            "registro": registro_id, "escenario": esc.id, "descripcion": esc.descripcion,
            "temperatura_c": temperatura, "temperatura_pt100_c": round(reg.temperatura_pt100_c, 4),
            "duracion_s": dur, "factor_ruido": factor_ruido, "semilla": reg.semilla,
            "cadena": {
                "ventanas_por_estacion": {s.estacion: s.ventanas for s in sen},
                "huecos": sum(s.huecos for s in sen), "saturadas": sum(s.saturadas for s in sen),
                "ingesta": {"acciones": ingesta.acciones, "avisos": ingesta.avisos, "rechazos": ingesta.rechazos},
            },
            "frecuencias_modelo_hz": [round(float(f), 6) for f in ref_f[:6]],
            "modos_observables": observables,
            "fdd": [asdict(e) for e in oma.emparejar(ref_f, ref_formas, id_fdd, observables)],
            "ssi": [asdict(e) for e in oma.emparejar(ref_f, ref_formas, id_ssi, observables)],
            "fdd_picos_hz": [round(m.frecuencia_hz, 5) for m in id_fdd],
            "ssi_polos_hz": [round(m.frecuencia_hz, 5) for m in id_ssi],
        }


def ajustar_temperatura(base: List[dict], metodo: str, modos: List[int]) -> dict:
    """Regresión lineal f_k = a + b·T (T del Pt100) y dispersión residual, por modo."""
    salida = {}
    for m in modos:
        T, f = [], []
        for r in base:
            e = next((x for x in r[metodo] if x["modo_ref"] == m and x["f_id_hz"] is not None), None)
            if e:
                T.append(r["temperatura_pt100_c"])
                f.append(e["f_id_hz"])
        if len(T) < 4:
            continue
        b, a = np.polyfit(T, f, 1)
        Ta = np.array(T)
        res = np.array(f) - (a + b * Ta)
        salida[m] = {"a_hz": float(a), "b_hz_por_c": float(b), "sigma_hz": float(res.std(ddof=2)),
                     "n": len(T), "pendiente_rel_por_c": float(b / a), "t_media_c": float(Ta.mean()),
                     "sxx": float(((Ta - Ta.mean()) ** 2).sum()), "t_min_c": float(Ta.min()), "t_max_c": float(Ta.max())}
    return salida


ALFA = 0.01


def indice_novedad(r: dict, metodo: str, ajuste: dict) -> dict:
    """
    Residuo de cada modo frente a la recta f(T) de la referencia, normalizado con el
    error estándar de PREDICCIÓN (incluye la incertidumbre de la recta y la distancia
    a la temperatura media) y comparado con una t de Student de n−2 grados de libertad.
    Varios modos: corrección de Bonferroni (α global = 1 %). Criterio estadístico de
    novedad, no un umbral estructural.
    """
    T = r["temperatura_pt100_c"]
    por_modo = {}
    for m, aj in ajuste.items():
        e = next((x for x in r[metodo] if x["modo_ref"] == m and x["f_id_hz"] is not None), None)
        if e is None:
            continue
        pred = aj["a_hz"] + aj["b_hz_por_c"] * T
        ep = aj["sigma_hz"] * math.sqrt(1 + 1 / aj["n"] + (T - aj["t_media_c"]) ** 2 / aj["sxx"])
        por_modo[m] = {"residuo_rel": (e["f_id_hz"] - pred) / pred, "t": (e["f_id_hz"] - pred) / ep, "gl": aj["n"] - 2}
    k = len(por_modo)
    umbrales = {m: float(t_student.ppf(1 - ALFA / (2 * k), v["gl"])) for m, v in por_modo.items()} if k else {}
    novedad = any(abs(v["t"]) > umbrales[m] for m, v in por_modo.items())
    fuera = any(not (aj["t_min_c"] <= T <= aj["t_max_c"]) for aj in ajuste.values())
    return {"por_modo": por_modo, "umbral_t_por_modo": umbrales, "alfa_global": ALFA, "novedad": novedad,
            "modos_evaluados": k, "extrapola_temperatura": fuera}


def principal(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--config", default=str(AQUI / "config" / "vv1.json"))
    ap.add_argument("--rapido", action="store_true", help="menos registros (para pruebas)")
    ap.add_argument("--salida", default=str(AQUI / "resultados"))
    a = ap.parse_args(argv)
    cfg = json.loads(Path(a.config).read_text(encoding="utf-8"))
    huella = senales.huella_config(cfg) + ("-rapido" if a.rapido else "")
    datos = AQUI / "datos" / huella
    exp = Experimento(cfg, datos, AQUI / "datos" / "bin")
    v = cfg["vano"]
    ei = v["modulo_elasticidad_pa"] * v["inercia_m4"]
    tref = v["temperatura_referencia_c"]
    rng = np.random.default_rng(cfg["semilla"])

    # Etapa 2: referencia del modelo (tres métodos) y observabilidad con la disposición de sensores.
    base_modos = modelo.modos_escenario(cfg, Escenario("S0", "referencia"), 8)
    referencia = {
        "analitica_biapoyada_hz": [modelo.frecuencia_analitica_biapoyada(n, v["luz_m"], ei, v["masa_lineal_kg_m"]) for n in range(1, 7)],
        "mef_hz": [float(f) for f in base_modos.frecuencias_hz[:6]],
        "observabilidad": modelo.observabilidad(base_modos, exp.pos, exp.luz),
        "escenarios_mef_hz": {e.id: [float(f) for f in modelo.modos_escenario(cfg, e, 6).frecuencias_hz]
                              for e in escenarios_cambio(cfg)},
    }
    print(f"f modelo (Hz): {[round(f, 4) for f in referencia['mef_hz']]}")

    registros: List[dict] = []

    def correr(*args, **kw):
        r = exp.correr(*args, **kw)
        ssi = ", ".join(f"m{e['modo_ref']} {e['f_id_hz']:.4f}" if e["f_id_hz"] else f"m{e['modo_ref']} —" for e in r["ssi"])
        print(f"  {r['registro']:<14} T={r['temperatura_c']:5.1f} °C  SSI: {ssi}")
        registros.append(r)
        return r

    print("Controlado y sensibilidad al ruido / duración:")
    controlado = correr("S0-control", Escenario("S0", "Referencia, temperatura de referencia"), tref)
    ruidos = [4.0, 10.0] if a.rapido else [4.0, 10.0, 30.0]
    for fr in ruidos:
        correr(f"S0-ruido-x{fr:g}", Escenario("S0", f"Referencia, ruido ×{fr:g}"), tref, factor_ruido=fr)
    for d in ([600] if a.rapido else [300, 600]):
        correr(f"S0-dur-{d}", Escenario("S0", f"Referencia, registro de {d} s"), tref, duracion=d)

    print("Campaña de referencia (temperatura variable):")
    n_base = 6 if a.rapido else 12
    temps = np.round(rng.uniform(12, 32, n_base + 3), 2)
    base = [correr(f"BASE-{i:02d}", Escenario("S0", "Referencia (campaña térmica)"), float(temps[i])) for i in range(n_base)]
    control = [correr(f"CTRL-{i}", Escenario("S0", "Referencia de control (no usada en el ajuste)"), float(temps[n_base + i]))
               for i in range(3)]

    print("Escenarios de cambio estructural simulado:")
    t_cambio = np.round(rng.uniform(12, 32, len(escenarios_cambio(cfg))), 2)
    cambios = [correr(f"{e.id}", e, float(t)) for e, t in zip(escenarios_cambio(cfg), t_cambio)]

    observables = controlado["modos_observables"]
    evaluacion = {}
    for metodo in ("ssi", "fdd"):
        aj = ajustar_temperatura(base, metodo, observables)
        evaluacion[metodo] = {
            "ajuste_temperatura": aj,
            "control": {r["registro"]: indice_novedad(r, metodo, aj) for r in control},
            "cambios": {r["registro"]: indice_novedad(r, metodo, aj) for r in cambios},
        }

    # Coherencia física: signo de la variación identificada frente a la del modelo (sin temperatura).
    coherencia = {}
    for r in cambios:
        mef = referencia["escenarios_mef_hz"][r["escenario"]]
        nov = evaluacion["ssi"]["cambios"][r["registro"]]["por_modo"]
        coherencia[r["registro"]] = {
            m: {"cambio_mef_rel": mef[m - 1] / referencia["mef_hz"][m - 1] - 1,
                "residuo_identificado_rel": nov[m]["residuo_rel"],
                "mismo_signo": (mef[m - 1] / referencia["mef_hz"][m - 1] - 1) * nov[m]["residuo_rel"] > 0}
            for m in nov}

    errores_controlado = {met: [abs(e["error_rel"]) for e in controlado[met] if e["error_rel"] is not None]
                          for met in ("ssi", "fdd")}
    aceptacion = {
        "recupera_frecuencias_controlado": all(controlado[m] and all(e["f_id_hz"] for e in controlado[m])
                                               and max(errores_controlado[m]) <= ERROR_OBJETIVO for m in ("ssi", "fdd")),
        "error_max_controlado": {m: max(v) if v else None for m, v in errores_controlado.items()},
        "controles_sin_falsa_alarma": not any(x["novedad"] for x in evaluacion["ssi"]["control"].values()),
        "cambios_detectados_ssi": {k: v["novedad"] for k, v in evaluacion["ssi"]["cambios"].items()},
        "cadena_integra": all(r["cadena"]["huecos"] == 0 and r["cadena"]["ingesta"]["rechazos"] == 0
                              and set(r["cadena"]["ingesta"]["acciones"]) == {"guardado"} for r in registros),
    }

    resultados = {
        "denominacion": "GEMELO DIGITAL EXPERIMENTAL VALIDADO CON DATOS SINTÉTICOS (si se cumplen los criterios)",
        "aviso": AVISO, "config": cfg, "huella_config": senales.huella_config(cfg), "rapido": a.rapido,
        "referencia": referencia, "registros": registros, "evaluacion": evaluacion,
        "coherencia_fisica": coherencia, "aceptacion": aceptacion,
    }
    destino = Path(a.salida) / huella
    destino.mkdir(parents=True, exist_ok=True)
    texto = json.dumps(resultados, ensure_ascii=False, indent=1, sort_keys=True, default=float)
    (destino / "resultados.json").write_text(texto + "\n", encoding="utf-8")
    manifiesto = {
        "fecha_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "commit": commit_git(), "python": platform.python_version(), "numpy": np.__version__,
        "scipy": scipy.__version__, "sistema": platform.platform(),
        "resultados_sha256": hashlib.sha256(texto.encode()).hexdigest(),
        "datos_sha256": exp.huellas_datos,
    }
    (destino / "manifiesto.json").write_text(json.dumps(manifiesto, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(json.dumps(aceptacion, ensure_ascii=False, indent=1))
    print(f"resultados.json sha256 {manifiesto['resultados_sha256'][:16]} → {destino}")
    return 0


if __name__ == "__main__":
    sys.exit(principal())
