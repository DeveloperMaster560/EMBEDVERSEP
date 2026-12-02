"""
Pruebas del gemelo virtual (datos SINTÉTICOS). Necesitan numpy y scipy; la de la
cadena necesita además un compilador de C. Se omiten si faltan.
"""

import json
import math
import shutil
import tempfile
import unittest
from pathlib import Path

try:
    import numpy as np
    from gemelo_virtual import cadena, modelo, oma, senales
    from gemelo_virtual.modelo import Escenario, Tramo
    HAY_NUMPY = True
except ImportError:          # el entorno de la plataforma no trae numpy
    HAY_NUMPY = False

CONFIG = Path(__file__).resolve().parents[1] / "gemelo_virtual" / "config" / "vv1.json"


@unittest.skipUnless(HAY_NUMPY, "sin numpy/scipy")
class ModeloEstructural(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
        v = cls.cfg["vano"]
        cls.L, cls.EI, cls.m = v["luz_m"], v["modulo_elasticidad_pa"] * v["inercia_m4"], v["masa_lineal_kg_m"]
        cls.ei = np.full(v["elementos"], cls.EI)

    def test_mef_coincide_con_la_viga_biapoyada(self):
        mod = modelo.resolver(self.L, self.ei, self.m, 6)
        for n in range(1, 7):
            ana = modelo.frecuencia_analitica_biapoyada(n, self.L, self.EI, self.m)
            self.assertLess(abs(mod.frecuencias_hz[n - 1] / ana - 1), 1e-5, n)

    def test_mef_coincide_con_la_viga_biempotrada(self):
        mod = modelo.resolver(self.L, self.ei, self.m, 4, empotrada=True)
        for n in range(1, 5):
            ana = modelo.frecuencia_analitica_biempotrada(n, self.L, self.EI, self.m)
            self.assertLess(abs(mod.frecuencias_hz[n - 1] / ana - 1), 1e-5, n)

    def test_resorte_de_giro_queda_entre_biapoyada_y_biempotrada(self):
        f_ss = modelo.resolver(self.L, self.ei, self.m, 1).frecuencias_hz[0]
        f_cc = modelo.resolver(self.L, self.ei, self.m, 1, empotrada=True).frecuencias_hz[0]
        f_k = modelo.resolver(self.L, self.ei, self.m, 1, resorte_giro=2 * self.EI / self.L).frecuencias_hz[0]
        self.assertLess(f_ss, f_k)
        self.assertLess(f_k, f_cc)

    def test_el_modo_4_no_se_ve_con_sensores_en_cuartos_de_luz(self):
        mod = modelo.resolver(self.L, self.ei, self.m, 6)
        obs = {o["modo"]: o["observable"] for o in modelo.observabilidad(mod, [0.25, 0.5, 0.75], self.L)}
        self.assertEqual(obs, {1: True, 2: True, 3: True, 4: False, 5: True, 6: True})

    def test_dano_central_no_mueve_el_modo_2(self):
        base = modelo.modos_escenario(self.cfg, Escenario("S0", ""), 3).frecuencias_hz
        d3 = modelo.modos_escenario(self.cfg, Escenario("D3", "", tramos=[Tramo(0.45, 0.55, 0.6)]), 3).frecuencias_hz
        cambio = d3 / base - 1
        self.assertLess(cambio[0], -0.02)
        self.assertLess(abs(cambio[1]), 0.005)      # nodo del modo 2 en el centro
        self.assertLess(cambio[2], -0.02)

    def test_temperatura_cambia_f_con_la_raiz_del_modulo(self):
        f20 = modelo.modos_escenario(self.cfg, Escenario("S0", "", temperatura_c=20.0), 1).frecuencias_hz[0]
        f30 = modelo.modos_escenario(self.cfg, Escenario("S0", "", temperatura_c=30.0), 1).frecuencias_hz[0]
        beta = self.cfg["temperatura"]["coef_modulo_por_c"]
        self.assertAlmostEqual(f30 / f20, math.sqrt(1 + 10 * beta), places=7)


@unittest.skipUnless(HAY_NUMPY, "sin numpy/scipy")
class SenalesYOma(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cfg = json.loads(CONFIG.read_text(encoding="utf-8"))

    def test_el_filtro_modal_discreto_conserva_frecuencia_y_amortiguamiento(self):
        fs = 200.0
        for fn, z in ((0.4052, 0.015), (3.647, 0.02)):
            _, a = senales.filtro_modal(fn, z, fs)
            polo = [p for p in np.roots(a) if p.imag > 0][0]
            mu = np.log(polo) * fs
            self.assertAlmostEqual(abs(mu) / (2 * math.pi), fn, places=9)
            self.assertAlmostEqual(-mu.real / abs(mu), z, places=9)

    def test_misma_configuracion_y_registro_dan_la_misma_senal(self):
        esc = Escenario("S0", "")
        a = senales.simular(self.cfg, esc, "repetible", 20.0, duracion_s=60)
        b = senales.simular(self.cfg, esc, "repetible", 20.0, duracion_s=60)
        c = senales.simular(self.cfg, esc, "otro", 20.0, duracion_s=60)
        self.assertTrue(np.array_equal(a.aceleraciones_g, b.aceleraciones_g))
        self.assertFalse(np.array_equal(a.aceleraciones_g, c.aceleraciones_g))

    def test_ssi_y_fdd_recuperan_los_tres_modos_observables(self):
        reg = senales.simular(self.cfg, Escenario("S0", ""), "oma-directo", 20.0, duracion_s=1200)
        y = reg.aceleraciones_g * senales.G
        o = self.cfg["oma"]
        ref = reg.modos.frecuencias_hz
        for ident in (oma.ssi_cov(y, 200, o["ssi_decimacion"], o["ssi_filas_bloque"], o["ssi_ordenes"], o["fdd_banda_hz"]),
                      oma.fdd(y, 200, o["decimacion"], o["fdd_nperseg"], o["fdd_banda_hz"])):
            emp = oma.emparejar(ref, reg.modos.en([0.25, 0.5, 0.75], 129.2), ident, [1, 2, 3])
            for e in emp:
                self.assertIsNotNone(e.f_id_hz, e)
                self.assertLess(abs(e.error_rel), 0.02, e)
                self.assertGreater(e.mac, 0.9, e)

    def test_ruido_blanco_sin_estructura_no_da_modos(self):
        y = np.random.default_rng(7).standard_normal((200 * 600, 3))
        o = self.cfg["oma"]
        self.assertEqual(oma.ssi_cov(y, 200, o["ssi_decimacion"], o["ssi_filas_bloque"], o["ssi_ordenes"], o["fdd_banda_hz"]), [])
        self.assertEqual(oma.fdd(y, 200, o["decimacion"], o["fdd_nperseg"], o["fdd_banda_hz"]), [])


@unittest.skipUnless(HAY_NUMPY and shutil.which("cc"), "sin numpy o sin compilador de C")
class CadenaConFirmware(unittest.TestCase):
    def test_la_tarjeta_devuelve_la_senal_salvo_la_cuantizacion(self):
        cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
        cfg = {**cfg, "estaciones": cfg["estaciones"][1:2]}
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            reg = senales.simular(cfg, Escenario("S0", ""), "cadena", 20.0, duracion_s=120)
            feeds = senales.escribir_feeds(cfg, reg, tmp / "feeds")
            est = cfg["estaciones"][0]["id"]
            binario = cadena.compilar_firmware(est, tmp / "bin")
            sen = cadena.adquirir(binario, feeds[est], 120, cfg["adquisicion"]["inicio_epoch_s"], tmp)
            self.assertEqual(sen.ventanas, 12)
            self.assertEqual((sen.huecos, sen.saturadas), (0, 0))
            entrada_g = np.loadtxt(feeds[est], delimiter=",", comments="#")[:, 2]
            salida_g = sen.vertical_ms2 / 9.80665
            lsb = 1 / 256000                       # ±2 g, 20 bits
            self.assertLessEqual(np.max(np.abs(salida_g - entrada_g)), lsb, "la cadena deforma la señal")
            ing = cadena.ingerir([sen])
            self.assertEqual(ing.acciones, {"guardado": 12})
            self.assertEqual(ing.rechazos, 0)


if __name__ == "__main__":
    unittest.main()
