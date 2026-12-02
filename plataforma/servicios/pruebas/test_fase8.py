"""
Pruebas de la Fase 8 (cadena con broker MQTT real).

- La envoltura de emisión no altera ninguna línea del firmware (siempre).
- La cadena completa con Mosquitto en Docker: solo con EMBEDVERSE_PRUEBA_DOCKER=1,
  porque arranca contenedores y tarda ~1 min.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SERVICIOS = Path(__file__).resolve().parents[1]


class Emisor(unittest.TestCase):
    def test_reenvia_las_lineas_sin_cambios_y_anota_cada_registro(self):
        lineas = ["# arrancando", '{"samples_crc32":"aa","timestamp_utc":"t0"}', "texto",
                  '{"samples_crc32":"bb","timestamp_utc":"t1"}']
        programa = "import sys\n" + "".join(f"print({l!r})\n" for l in lineas)
        with tempfile.TemporaryDirectory() as tmp:
            traza = Path(tmp) / "traza.jsonl"
            r = subprocess.run([sys.executable, "-m", "gemelo_virtual.emisor", str(traza), "--",
                                sys.executable, "-c", programa], cwd=SERVICIOS, capture_output=True, text=True, check=True)
            self.assertEqual(r.stdout.splitlines(), lineas)
            anotados = [json.loads(l) for l in traza.read_text().splitlines()]
            self.assertEqual([a["crc"] for a in anotados], ["aa", "bb"])
            self.assertTrue(all(isinstance(a["emitido_ns"], int) for a in anotados))


@unittest.skipUnless(os.environ.get("EMBEDVERSE_PRUEBA_DOCKER") == "1" and shutil.which("docker"),
                     "cadena con Docker: activar con EMBEDVERSE_PRUEBA_DOCKER=1")
class CadenaConMosquitto(unittest.TestCase):
    def test_una_corrida_sin_perdidas_y_con_el_mismo_oma_que_vv1(self):
        try:
            from gemelo_virtual import fase8
        except ImportError as e:
            self.skipTest(f"faltan dependencias: {e}")
        destino_antes = set((fase8.FASE8 / "resultados").glob("*")) if (fase8.FASE8 / "resultados").exists() else set()
        codigo = fase8.principal(["--corridas", "1", "--sin-latencia",
                                  "--python-mqtt", os.environ.get("FASE8_PYTHON_MQTT", sys.executable)])
        self.assertEqual(codigo, 0)
        nuevo = sorted(set((fase8.FASE8 / "resultados").glob("*")) - destino_antes)[-1]
        informe = json.loads((nuevo / "informe.json").read_text())
        self.assertTrue(informe["pruebas_broker"]["superadas"])
        c = json.loads((nuevo / "corrida-1.json").read_text())
        for est, v in c["por_estacion"].items():
            self.assertEqual(v["perdidos"], 0, est)
            self.assertEqual(v["errores_crc"], 0, est)
            self.assertEqual(v["ventanas_que_cuadran_con_su_registro_mqtt"], v["ventanas_analizadas"], est)
            self.assertLessEqual(v["cuantizacion"]["max_dif_lsb"], 1.0, est)
        self.assertEqual(set(c["ingesta"]["acciones"]), {"guardado"})
        for met in ("fdd", "ssi"):
            for e in c["oma"][met]:
                self.assertLess(abs(e["error_rel"]), 0.05, (met, e))


if __name__ == "__main__":
    unittest.main()
