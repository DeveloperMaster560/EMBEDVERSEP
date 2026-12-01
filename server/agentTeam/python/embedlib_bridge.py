"""Puente entre el runtime de agentes y embedlib (biblioteca de cálculo del proyecto).

Lee por stdin un JSON {"function": "<nombre>", "inputs": {...}} y escribe por stdout
un JSON con el resultado de embedlib: valor, unidad, advertencias y referencia.

- Solo admite las funciones de la lista FUNCIONES (nada de eval ni de importar
  lo que pida el modelo).
- Los argumentos deben ser números (o listas de números donde la firma lo pide).
- No inventa: si embedlib no está o la función falla, devuelve {"error": ...}.

embedlib se busca en EMBEDVERSE_EMBEDLIB (carpeta `src` de embedlib) y luego en
las ubicaciones habituales del Mac y del PC Windows.
"""

from __future__ import annotations

import json
import math
import os
import sys
from pathlib import Path

# nombre -> (módulo, argumentos posicionales, argumentos solo-nombre, argumentos que son listas)
FUNCIONES = {
    # Estructuras
    "beam_natural_frequency": ("calc.structures", ["span_m", "elastic_modulus_pa", "inertia_m4", "mass_per_length_kg_m"], [], []),
    "simply_supported_beam": ("calc.structures", ["span_m", "elastic_modulus_pa", "inertia_m4"], ["point_load_n", "distributed_load_n_per_m"], []),
    "rectangle_inertia": ("calc.structures", ["width_m", "height_m"], [], []),
    "circle_inertia": ("calc.structures", ["diameter_m"], [], []),
    "concrete_elastic_modulus": ("calc.structures", ["compressive_strength_mpa"], [], []),
    "stress": ("calc.structures", ["force_n", "area_m2"], [], []),
    "force_from_stress": ("calc.structures", ["stress_pa", "area_m2"], [], []),
    "force_unit_conversions": ("calc.structures", ["force_n"], [], []),
    "bar_mass_per_m": ("calc.structures", ["diameter_mm", "density_kg_m3"], [], []),
    "rebar_area": ("calc.structures", ["diameter_mm"], [], []),
    "load_combinations": ("calc.structures", ["loads_n", "factors"], [], ["loads_n", "factors"]),
    # Señales SHM
    "rms": ("shm.signal", ["samples"], [], ["samples"]),
    "peak": ("shm.signal", ["samples"], [], ["samples"]),
    "dominant_frequency": ("shm.signal", ["samples", "sample_rate_hz"], [], ["samples"]),
    "frequency_changed": ("shm.signal", ["baseline_hz", "current_hz", "threshold_fraction"], [], []),
    # Electrónica
    "ohms_law": ("calc.electronics", [], ["voltage_v", "current_a", "resistance_ohm"], []),
    "power": ("calc.electronics", [], ["voltage_v", "current_a", "resistance_ohm"], []),
    "series_resistance": ("calc.electronics", ["resistances_ohm"], [], ["resistances_ohm"]),
    "parallel_resistance": ("calc.electronics", ["resistances_ohm"], [], ["resistances_ohm"]),
    "voltage_divider": ("calc.electronics", ["input_v", "top_ohm", "bottom_ohm"], [], []),
    "led_series_resistor": ("calc.electronics", ["supply_v", "led_forward_v", "led_current_a"], [], []),
    "rc_time_constant": ("calc.electronics", ["resistance_ohm", "capacitance_f"], [], []),
    "rc_cutoff": ("calc.electronics", ["resistance_ohm", "capacitance_f"], [], []),
    "adc_to_voltage": ("calc.electronics", ["raw", "bits", "reference_v"], [], []),
    "voltage_to_adc": ("calc.electronics", ["voltage_v", "bits", "reference_v"], [], []),
    "i2c_pullup_range": ("calc.electronics", ["bus_capacitance_f", "rise_time_s", "pullup_voltage_v", "sink_current_a", "low_voltage_v"], [], []),
    "battery_runtime": ("calc.electronics", ["capacity_mah", "load_ma", "efficiency"], [], []),
    "wheatstone_output": ("calc.electronics", ["excitation_v", "gauge_factor", "strain"], ["active_gauges"], []),
    "strain_from_wheatstone": ("calc.electronics", ["output_v", "excitation_v", "gauge_factor"], [], []),
}
ENTEROS = {"raw", "bits", "active_gauges"}
# Funciones que devuelven un número suelto (sin CalculationResult): su unidad y referencia.
UNIDAD_SUELTA = {
    "rms": ("unidad de las muestras", "Valor eficaz (RMS) de la serie, embedlib.shm.signal."),
    "peak": ("unidad de las muestras", "Valor absoluto máximo de la serie, embedlib.shm.signal."),
    "dominant_frequency": ("Hz", "Pico del espectro DFT con ventana de Hann, embedlib.shm.signal; resolución = fs / N."),
    "frequency_changed": ("verdadero/falso", "Cambio relativo de frecuencia frente a un umbral, embedlib.shm.signal."),
}
MAX_MUESTRAS = 65_536


def _candidatas() -> list[Path]:
    out = []
    env = os.environ.get("EMBEDVERSE_EMBEDLIB")
    if env:
        out.append(Path(env))
    repo = Path(__file__).resolve().parents[3]
    home = Path.home()
    out += [
        repo / "vendor" / "embedlib" / "src",
        repo.parent / "embedlib" / "src",
        home / "embedlib" / "src",
        home / "Downloads" / "embedlib" / "src",
    ]
    return out


def _cargar():
    for ruta in _candidatas():
        if (ruta / "embedlib" / "__init__.py").is_file():
            sys.path.insert(0, str(ruta))
            return ruta
    return None


def _version(ruta: Path) -> str:
    pyproject = ruta.parent / "pyproject.toml"
    try:
        for linea in pyproject.read_text(encoding="utf-8").splitlines():
            if linea.strip().startswith("version"):
                return linea.split("=", 1)[1].strip().strip('"')
    except OSError:
        pass
    return "desconocida"


def _numero(nombre: str, valor):
    if isinstance(valor, bool) or not isinstance(valor, (int, float)):
        raise ValueError(f"{nombre} debe ser un número")
    if not math.isfinite(valor):
        raise ValueError(f"{nombre} debe ser finito")
    if nombre in ENTEROS:
        if int(valor) != valor:
            raise ValueError(f"{nombre} debe ser entero")
        return int(valor)
    return float(valor)


def _argumento(nombre: str, valor, es_lista: bool):
    if es_lista:
        if not isinstance(valor, list) or not valor or len(valor) > MAX_MUESTRAS:
            raise ValueError(f"{nombre} debe ser una lista de 1 a {MAX_MUESTRAS} números")
        return [_numero(nombre, v) for v in valor]
    return _numero(nombre, valor)


def _serializable(valor):
    if hasattr(valor, "__dataclass_fields__"):
        return {k: _serializable(getattr(valor, k)) for k in valor.__dataclass_fields__}
    if isinstance(valor, dict):
        return {str(k): _serializable(v) for k, v in valor.items()}
    if isinstance(valor, (list, tuple)):
        return [_serializable(v) for v in valor]
    return valor


def main() -> int:
    try:
        peticion = json.loads(sys.stdin.read() or "{}")
        nombre = peticion.get("function")
        entradas = peticion.get("inputs") or {}
        if nombre not in FUNCIONES:
            raise ValueError(f"Función no disponible: {nombre}. Disponibles: {', '.join(sorted(FUNCIONES))}")
        if not isinstance(entradas, dict):
            raise ValueError("inputs debe ser un objeto")
        modulo, posicionales, nominales, listas = FUNCIONES[nombre]
        permitidos = set(posicionales) | set(nominales)
        sobran = set(entradas) - permitidos
        if sobran:
            raise ValueError(f"Argumentos no admitidos: {', '.join(sorted(sobran))}. Admitidos: {', '.join(posicionales + nominales)}")
        faltan = [p for p in posicionales if p not in entradas]
        if faltan and nombre not in {"bar_mass_per_m"}:
            raise ValueError(f"Faltan argumentos: {', '.join(faltan)}")
        ruta = _cargar()
        if ruta is None:
            print(json.dumps({"error": "embedlib no está disponible en este equipo (define EMBEDVERSE_EMBEDLIB con la carpeta src de embedlib)."}))
            return 0
        import importlib

        mod = importlib.import_module(f"embedlib.{modulo}")
        funcion = getattr(mod, nombre)
        args = [_argumento(p, entradas[p], p in listas) for p in posicionales if p in entradas]
        kwargs = {p: _argumento(p, entradas[p], p in listas) for p in nominales if p in entradas}
        resultado = funcion(*args, **kwargs)
        datos = _serializable(resultado)
        if not isinstance(datos, dict) or "value" not in datos:
            unidad, referencia = UNIDAD_SUELTA.get(nombre, (None, None))
            datos = {"value": datos, "unit": unidad, "warnings": [], "reference": referencia}
        print(json.dumps({
            "function": nombre,
            "module": f"embedlib.{modulo}",
            "embedlibVersion": _version(ruta),
            "inputs": {k: entradas[k] for k in posicionales + nominales if k in entradas and k not in listas}
            | {k: f"{len(entradas[k])} valores" for k in listas if k in entradas},
            "result": datos,
        }, ensure_ascii=False))
        return 0
    except Exception as error:  # noqa: BLE001 - se devuelve al agente como error de herramienta
        print(json.dumps({"error": f"{type(error).__name__}: {error}"}, ensure_ascii=False))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
