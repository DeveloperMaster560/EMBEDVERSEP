"""
Fase 8 — cadena del gemelo virtual VV-1 con un broker MQTT REAL (Mosquitto en Docker).

    python -m gemelo_virtual.fase8 [--corridas 3] [--python-mqtt RUTA] [--sin-latencia]

Cadena de cada corrida (los mismos datos y parámetros que VV-1, registro S0-control):

  generador sintético → firmware shm-sim (por estación) → microSD simulada
      └─ registros JSON → pasarela_sim (cola persistente, QoS 1) → Mosquitto
             → suscriptor con el usuario y los tópicos de la ingesta → Ingestor
  microSD → ventanas SHMW (CRC) → OMA (FDD y SSI-COV)

Por MQTT viajan los REGISTROS de cada ventana (≈1 KB: número de muestras,
CRC-32, hora, calidad), no las muestras: es la arquitectura de la plataforma
(ARQUITECTURA.md §2.5). La integridad de las muestras se comprueba
contrastando cada registro recibido por el broker con su ventana cruda.

Requisitos: Docker con Compose, un compilador de C, numpy y scipy en este
Python, y paho-mqtt en el Python de --python-mqtt (por omisión, este mismo).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import platform
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

import numpy as np
import scipy

from shm_plataforma import crudo, tarjeta
from shm_plataforma.ingesta import Ingestor, RepositorioMemoria

from . import AVISO, cadena, oma, senales
from .experimento import commit_git, sha256
from .modelo import Escenario

AQUI = Path(__file__).resolve().parent
SERVICIOS = AQUI.parent
PLATAFORMA = SERVICIOS.parent
FASE8 = PLATAFORMA / "fase8"
COMPOSE = ["-p", "embedverse-fase8", "-f", str(FASE8 / "docker-compose.yml")]
REGISTRO_VV1 = "S0-control"       # mismo registro que el experimento VV-1 (misma semilla, misma señal)
VENTANA_S = cadena.VENTANA_S


def docker() -> str:
    d = os.environ.get("DOCKER") or shutil.which("docker")
    if not d:
        raise SystemExit("No se encuentra «docker». En macOS: export PATH=$HOME/.docker/bin:$PATH")
    return d


def compose(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run([docker(), "compose", *COMPOSE, *args], check=check, capture_output=True, text=True)


def esperar_puerto(host: str, puerto: int, limite_s: float = 30) -> float:
    t0 = time.time()
    while time.time() - t0 < limite_s:
        try:
            with socket.create_connection((host, puerto), timeout=1):
                return time.time() - t0
        except OSError:
            time.sleep(0.3)
    raise RuntimeError(f"El broker no abrió {host}:{puerto} en {limite_s} s")


class Broker:
    def __init__(self, puerto: int, estaciones: List[str]):
        self.puerto = puerto
        self.usuarios = {u: secrets.token_urlsafe(18) for u in [*estaciones, "shm-ingesta"]}
        secretos = FASE8 / "secretos"
        secretos.mkdir(parents=True, exist_ok=True)
        archivo = secretos / "usuarios.txt"
        archivo.write_text("".join(f"{u}:{p}\n" for u, p in self.usuarios.items()), encoding="utf-8")
        try:
            os.chmod(archivo, 0o600)
        except OSError:
            pass

    def levantar(self) -> dict:
        os.environ["FASE8_PUERTO"] = str(self.puerto)
        compose("down", "-v", check=False)              # solo el proyecto embedverse-fase8
        t0 = time.time()
        compose("up", "-d", "--force-recreate")
        listo = esperar_puerto("127.0.0.1", self.puerto)
        imagen = subprocess.run([docker(), "image", "inspect", "eclipse-mosquitto:2.1.2-alpine", "--format",
                                 "{{index .RepoDigests 0}}"], capture_output=True, text=True).stdout.strip()
        return {"arranque_s": round(time.time() - t0, 2), "puerto_abierto_tras_s": round(listo, 2), "imagen": imagen}

    def reiniciar(self) -> float:
        t0 = time.time()
        compose("restart", "broker")
        esperar_puerto("127.0.0.1", self.puerto)
        return time.time() - t0

    def cortar(self, segundos: float) -> dict:
        """Detiene el broker «segundos» y lo vuelve a arrancar (corte de red/servidor)."""
        t0 = time.time()
        compose("stop", "broker")
        parado = time.time()
        time.sleep(segundos)
        compose("start", "broker")
        esperar_puerto("127.0.0.1", self.puerto)
        return {"parado_ns": int(parado * 1e9), "duracion_corte_s": round(time.time() - parado, 2),
                "detener_s": round(parado - t0, 2)}

    def bajar(self) -> None:
        compose("down", "-v", check=False)

    def registros(self) -> str:
        return compose("logs", "--no-color", "broker", check=False).stdout


class Procesos:
    """Lanza suscriptor y pasarelas con el Python que tiene paho-mqtt."""

    def __init__(self, python_mqtt: str, broker: Broker):
        self.py = python_mqtt
        self.broker = broker
        self.env_base = {**os.environ, "PYTHONPATH": str(SERVICIOS), "PYTHONUNBUFFERED": "1", "LOG_LEVEL": "INFO"}

    def suscriptor(self, salida: Path, client_id: str, fin: Path, limpia: bool = False) -> subprocess.Popen:
        env = {**self.env_base, "MQTT_PASSWORD": self.broker.usuarios["shm-ingesta"]}
        args = [self.py, "-m", "gemelo_virtual.suscriptor", "--salida", str(salida), "--host", "127.0.0.1",
                "--puerto", str(self.broker.puerto), "--id", client_id, "--fin", str(fin)]
        if limpia:
            args.append("--limpia")
        p = subprocess.Popen(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        linea = p.stdout.readline()
        if "LISTO" not in linea:
            raise RuntimeError(f"El suscriptor no se suscribió: {linea!r}")
        return p

    def pasarela(self, estacion: str, cola: Path, traza: Path, firmware: List[str], log: Path) -> subprocess.Popen:
        env = {**self.env_base, "MQTT_USER": estacion, "MQTT_PASSWORD": self.broker.usuarios[estacion]}
        args = [self.py, "-m", "shm_plataforma.pasarela_sim", "--estacion", estacion, "--cola", str(cola),
                "--host", "127.0.0.1", "--puerto", str(self.broker.puerto), "--",
                self.py, "-m", "gemelo_virtual.emisor", str(traza), "--", *firmware]
        return subprocess.Popen(args, env=env, stdout=open(log, "w"), stderr=subprocess.STDOUT)

    def publicar(self, usuario: str, topic: str, payload: str, retain: bool = False) -> str:
        """Publica un mensaje suelto (pruebas del broker) y devuelve el resultado."""
        codigo = (
            "import os,sys,paho.mqtt.client as m\n"
            "c=m.Client(m.CallbackAPIVersion.VERSION2,client_id='fase8-pub-'+os.urandom(3).hex(),protocol=m.MQTTv311)\n"
            "c.username_pw_set(sys.argv[1],os.environ['MQTT_PASSWORD'])\n"
            "rc=c.connect('127.0.0.1',int(sys.argv[2]));c.loop_start()\n"
            "i=c.publish(sys.argv[3],sys.argv[4],qos=1,retain=sys.argv[5]=='1');i.wait_for_publish(5)\n"
            "print('publicado' if i.is_published() else 'no-confirmado');c.loop_stop();c.disconnect()\n")
        env = {**self.env_base, "MQTT_PASSWORD": self.broker.usuarios.get(usuario, "clave-incorrecta")}
        r = subprocess.run([self.py, "-c", codigo, usuario, str(self.broker.puerto), topic, payload, "1" if retain else "0"],
                           env=env, capture_output=True, text=True, timeout=30)
        return (r.stdout.strip() or r.stderr.strip().splitlines()[-1] if (r.stdout or r.stderr) else "") or f"rc={r.returncode}"


def leer_recibidos(ruta: Path) -> List[dict]:
    if not ruta.exists():
        return []
    salida = []
    for l in ruta.read_text(encoding="utf-8").splitlines():
        m = json.loads(l)
        m["payload"] = base64.b64decode(m.pop("payload_b64")).decode("utf-8", "replace")
        salida.append(m)
    return salida


def terminar(fin: Path, procesos: List[subprocess.Popen]) -> None:
    fin.write_text("fin")
    for p in procesos:
        try:
            p.wait(timeout=20)
        except subprocess.TimeoutExpired:
            p.kill()


def pruebas_broker(proc: Procesos, broker: Broker, trabajo: Path, estacion: str, otra: str) -> dict:
    """Fase 2: publicación/suscripción, ACL, autenticación, QoS y persistencia."""
    r: Dict[str, dict] = {}
    trabajo.mkdir(parents=True, exist_ok=True)
    rec, fin = trabajo / "broker-recibidos.jsonl", trabajo / "broker-fin"
    sub = proc.suscriptor(rec, "fase8-pruebas-broker", fin)
    marca = secrets.token_hex(4)
    r["publicar_y_recibir"] = {"resultado_publicacion": proc.publicar(estacion, f"shm/v1/{estacion}/evento",
                                                                      json.dumps({"prueba": marca}))}
    r["acl_otra_estacion"] = {"resultado_publicacion": proc.publicar(estacion, f"shm/v1/{otra}/evento",
                                                                     json.dumps({"prueba-acl": marca}))}
    r["clave_incorrecta"] = {"resultado_publicacion": proc.publicar("intruso", f"shm/v1/{estacion}/evento", "x")}
    time.sleep(2)
    terminar(fin, [sub])
    recibidos = leer_recibidos(rec)
    r["publicar_y_recibir"]["recibido"] = any(marca in m["payload"] and m["topic"].endswith(f"{estacion}/evento") for m in recibidos)
    r["publicar_y_recibir"]["qos_entregado"] = next((m["qos"] for m in recibidos if marca in m["payload"]), None)
    r["acl_otra_estacion"]["recibido"] = any("prueba-acl" in m["payload"] for m in recibidos)
    conex = [json.loads(l) for l in (trabajo / "broker-recibidos.jsonl.conexiones").read_text().splitlines()]
    r["suscripcion_qos_concedido"] = next((e["qos"] for e in conex if e["evento"] == "suscrito"), None)

    # Persistencia: la sesión del suscriptor (no limpia) acumula un QoS 1 mientras está
    # desconectado; el broker se REINICIA; al volver, el mensaje debe llegar.
    marca2 = secrets.token_hex(4)
    proc.publicar(estacion, f"shm/v1/{estacion}/evento", json.dumps({"persistencia": marca2}))
    t_reinicio = broker.reiniciar()
    fin2 = trabajo / "broker-fin2"
    rec2 = trabajo / "broker-recibidos-2.jsonl"
    sub2 = proc.suscriptor(rec2, "fase8-pruebas-broker", fin2)
    time.sleep(2)
    terminar(fin2, [sub2])
    conex2 = [json.loads(l) for l in (trabajo / "broker-recibidos-2.jsonl.conexiones").read_text().splitlines()]
    r["persistencia_tras_reinicio"] = {
        "reinicio_s": round(t_reinicio, 2),
        "sesion_presente_al_volver": next((e.get("sesion_presente") for e in conex2 if e["evento"] == "conectado"), None),
        "mensaje_retenido_entregado": any(marca2 in m["payload"] for m in leer_recibidos(rec2)),
    }
    r["superadas"] = (r["publicar_y_recibir"]["recibido"] and not r["acl_otra_estacion"]["recibido"]
                      and r["clave_incorrecta"]["resultado_publicacion"] != "publicado"
                      and r["suscripcion_qos_concedido"] == [1, 1, 1]
                      and r["persistencia_tras_reinicio"]["mensaje_retenido_entregado"])
    return r


def analizar(cfg: dict, recibidos: List[dict], trazas: Dict[str, Path], imagenes: Dict[str, Path],
             feeds: Dict[str, Path], ventanas_pedidas: int) -> dict:
    """Fase 4: integridad, latencia, cuantización e Ingestor, por estación y en total."""
    registros_rx = [m for m in recibidos if m["topic"].endswith("/registro")]
    por_estacion = {}
    ventanas_ok: Dict[str, list] = {}
    for est, img in imagenes.items():
        emitidos = [json.loads(l) for l in trazas[est].read_text().splitlines()]
        rx = [m for m in registros_rx if m["topic"] == f"shm/v1/{est}/registro"]
        claves = [(json.loads(m["payload"])["timestamp_utc"], json.loads(m["payload"])["samples_crc32"]) for m in rx]
        unicos = set(claves)
        emit_claves = {(e["ts"], e["crc"]) for e in emitidos}
        latencias = []
        llegada = {}
        for m, k in zip(rx, claves):
            llegada.setdefault(k, m["llegada_ns"])
        for e in emitidos:
            k = (e["ts"], e["crc"])
            if k in llegada:
                latencias.append((llegada[k] - e["emitido_ns"]) / 1e6)
        with tempfile.TemporaryDirectory() as tmp:
            inf = tarjeta.extraer(img, Path(tmp))
            discrepancias, crc_malos, cuadran = [], 0, 0
            por_ts = {json.loads(m["payload"])["timestamp_utc"]: json.loads(m["payload"]) for m in rx}
            vert = []
            for _, ruta in inf.ventanas[:ventanas_pedidas]:
                contenido = ruta.read_bytes()
                try:
                    v = crudo.leer(contenido, con_datos=False)
                except crudo.CrudoInvalido as e:
                    crc_malos += 1
                    discrepancias.append(str(e))
                    continue
                reg = por_ts.get(v.inicio_rfc3339)
                if reg is None:
                    discrepancias.append(f"ventana {v.secuencia} sin registro recibido por MQTT")
                    continue
                d = crudo.contrastar(v, reg)
                if d:
                    discrepancias.extend(d)
                else:
                    cuadran += 1
                datos = np.frombuffer(contenido[len(contenido) - v.muestras * v.ejes * 4:], dtype="<f4").reshape(v.muestras, v.ejes)
                vert.append(datos[:, 2].astype(np.float64))
        ventanas_ok[est] = vert
        entrada = np.loadtxt(feeds[est], delimiter=",", comments="#")[: ventanas_pedidas * int(cfg["adquisicion"]["muestreo_hz"]) * VENTANA_S, 2]
        salida = np.concatenate(vert) / 9.80665 if vert else np.array([])
        n = min(len(entrada), len(salida))
        dif = np.abs(salida[:n] - entrada[:n]) if n else np.array([np.nan])
        lsb = 1 / 256000
        por_estacion[est] = {
            "registros_emitidos_por_firmware": len(emitidos),
            "registros_publicados_y_recibidos": len(rx),
            "registros_unicos_recibidos": len(unicos),
            "duplicados_recibidos": len(rx) - len(unicos),
            "perdidos": len(emit_claves - unicos),
            "muestras_generadas": int(len(entrada)),
            "muestras_declaradas_en_registros_recibidos": int(sum(json.loads(m["payload"])["samples"] for m in rx
                                                                  if json.loads(m["payload"])["timestamp_utc"] in {k[0] for k in emit_claves})),
            "ventanas_en_tarjeta": len(inf.ventanas), "ventanas_analizadas": len(vert),
            "ventanas_que_cuadran_con_su_registro_mqtt": cuadran, "errores_crc": crc_malos,
            "discrepancias": discrepancias[:10],
            "latencia_ms": None if not latencias else {
                "min": round(min(latencias), 2), "mediana": round(float(np.median(latencias)), 2),
                "p95": round(float(np.percentile(latencias, 95)), 2), "max": round(max(latencias), 2), "n": len(latencias),
                "por_registro": [round(x, 2) for x in latencias]},
            "cuantizacion": {"max_dif_g": float(np.max(dif)), "max_dif_lsb": round(float(np.max(dif)) / lsb, 3),
                             "rms_dif_lsb": round(float(np.sqrt(np.mean(dif ** 2))) / lsb, 3)},
        }
    # El núcleo de ingesta procesa los registros en el orden en que llegaron del broker.
    repo = RepositorioMemoria(list(imagenes))
    ing = Ingestor(repo)
    acciones: Dict[str, int] = {}
    ahora = datetime.now(timezone.utc)
    for m in registros_rx:
        res = ing.procesar(m["topic"], m["payload"].encode(), ahora)
        acciones[res.accion] = acciones.get(res.accion, 0) + 1
    return {"por_estacion": por_estacion, "ventanas": ventanas_ok,
            "ingesta": {"acciones": acciones, "avisos": sorted({a.codigo for a in repo.avisos}), "rechazos": len(repo.rechazos)}}


def corrida(cfg: dict, proc: Procesos, broker: Broker, binarios: Dict[str, Path], trabajo: Path, corrida_id: str,
            realtime: bool = False, duracion: Optional[int] = None, cortar_en_s: Optional[float] = None,
            corte_s: float = 25.0) -> dict:
    t_inicio = time.time()
    trabajo.mkdir(parents=True, exist_ok=True)
    dur = int(duracion or cfg["adquisicion"]["duracion_s"])
    ventanas_pedidas = dur // VENTANA_S
    reg = senales.simular(cfg, Escenario("S0", "Referencia, temperatura de referencia"), REGISTRO_VV1,
                          cfg["vano"]["temperatura_referencia_c"])
    feeds = senales.escribir_feeds(cfg, reg, trabajo / "feeds")
    rec, fin = trabajo / "recibidos.jsonl", trabajo / "fin"
    sub = proc.suscriptor(rec, f"fase8-ingesta-{corrida_id}", fin)
    pasarelas, trazas, imagenes = [], {}, {}
    for est in feeds:
        imagenes[est] = trabajo / f"{est}.img"
        trazas[est] = trabajo / f"{est}-emision.jsonl"
        fw = [str(binarios[est]), str(feeds[est]), "--seconds", str(dur + VENTANA_S),
              "--start-epoch", str(cfg["adquisicion"]["inicio_epoch_s"]), "--sd", str(imagenes[est])]
        if realtime:
            fw.append("--realtime")
        pasarelas.append(proc.pasarela(est, trabajo / f"{est}-cola.jsonl", trazas[est], fw, trabajo / f"{est}-pasarela.log"))
    corte = None
    if cortar_en_s is not None:
        time.sleep(cortar_en_s)
        corte = {"en_s": cortar_en_s, **broker.cortar(corte_s)}
    for p in pasarelas:
        p.wait(timeout=dur * 3 + 300)
    esperadas = sum(len(t.read_text().splitlines()) for t in trazas.values())
    t0 = time.time()
    while time.time() - t0 < 30 and len([m for m in leer_recibidos(rec) if m["topic"].endswith("/registro")]) < esperadas:
        time.sleep(0.5)
    terminar(fin, [sub])
    recibidos = leer_recibidos(rec)
    a = analizar(cfg, recibidos, trazas, imagenes, feeds, ventanas_pedidas)
    ventanas = a.pop("ventanas")
    oma_res = None
    if not realtime:
        n = min(sum(len(v) for v in vs) for vs in ventanas.values())
        y = np.stack([np.concatenate(ventanas[e])[:n] for e in feeds], axis=1)
        o = cfg["oma"]
        id_fdd = oma.fdd(y, 200.0, o["decimacion"], o["fdd_nperseg"], o["fdd_banda_hz"])
        id_ssi = oma.ssi_cov(y, 200.0, o["ssi_decimacion"], o["ssi_filas_bloque"], o["ssi_ordenes"], o["fdd_banda_hz"])
        formas = reg.modos.en([e["posicion_rel"] for e in cfg["estaciones"]], cfg["vano"]["luz_m"])
        oma_res = {"fdd": [e.__dict__ for e in oma.emparejar(reg.modos.frecuencias_hz, formas, id_fdd, [1, 2, 3])],
                   "ssi": [e.__dict__ for e in oma.emparejar(reg.modos.frecuencias_hz, formas, id_ssi, [1, 2, 3])]}
    logs_pasarela = {e: (trabajo / f"{e}-pasarela.log").read_text(encoding="utf-8", errors="replace")[-600:] for e in feeds}
    return {
        "corrida": corrida_id, "modo": "tiempo real" if realtime else "ráfaga", "duracion_simulada_s": dur,
        "corte_broker": corte,
        "registros_emitidos_durante_el_corte": None if not corte else {
            e: sum(1 for l in t.read_text().splitlines()
                   if corte["parado_ns"] <= json.loads(l)["emitido_ns"] <= corte["parado_ns"] + corte["duracion_corte_s"] * 1e9)
            for e, t in trazas.items()},
        "conexiones_suscriptor": [json.loads(l) for l in (trabajo / "recibidos.jsonl.conexiones").read_text().splitlines()], "duracion_real_s": round(time.time() - t_inicio, 1),
        "feeds_sha256": {e: sha256(f) for e, f in feeds.items()},
        "mensajes_estado_recibidos": len([m for m in recibidos if m["topic"].endswith("/estado")]),
        **a, "oma": oma_res, "codigos_salida_pasarelas": [p.returncode for p in pasarelas],
        "fin_de_log_pasarelas": logs_pasarela,
    }


def comparar_con_vv1(res_oma: dict) -> Optional[dict]:
    vv1 = next(iter(sorted((AQUI / "resultados").glob("*/resultados.json"))), None)
    if not vv1:
        return None
    d = json.loads(vv1.read_text(encoding="utf-8"))
    ref = next(r for r in d["registros"] if r["registro"] == REGISTRO_VV1)
    salida = {}
    for met in ("fdd", "ssi"):
        salida[met] = [{"modo": a["modo_ref"], "f_vv1_hz": a["f_id_hz"], "f_fase8_hz": b["f_id_hz"],
                        "identica": a["f_id_hz"] == b["f_id_hz"],
                        "dif_rel": None if not (a["f_id_hz"] and b["f_id_hz"]) else (b["f_id_hz"] - a["f_id_hz"]) / a["f_id_hz"]}
                       for a, b in zip(ref[met], res_oma[met])]
    return {"archivo": str(vv1.relative_to(SERVICIOS)), "datos_vv1_sha256": {k.split("/")[-1][:-4]: v for k, v in
            json.loads((vv1.parent / "manifiesto.json").read_text())["datos_sha256"].items() if k.startswith(REGISTRO_VV1 + "/")},
            "por_metodo": salida}


def principal(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--config", default=str(AQUI / "config" / "vv1.json"))
    ap.add_argument("--corridas", type=int, default=3)
    ap.add_argument("--puerto", type=int, default=int(os.environ.get("FASE8_PUERTO", "18883")))
    ap.add_argument("--python-mqtt", default=os.environ.get("FASE8_PYTHON_MQTT", sys.executable))
    ap.add_argument("--sin-latencia", action="store_true")
    ap.add_argument("--mantener-broker", action="store_true")
    a = ap.parse_args(argv)
    cfg = json.loads(Path(a.config).read_text(encoding="utf-8"))
    estaciones = [e["id"] for e in cfg["estaciones"]]
    lote = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    trabajo = FASE8 / "trabajo" / lote
    destino = FASE8 / "resultados" / lote
    destino.mkdir(parents=True, exist_ok=True)
    binarios = {e: cadena.compilar_firmware(e, AQUI / "datos" / "bin") for e in estaciones}
    broker = Broker(a.puerto, estaciones)
    proc = Procesos(a.python_mqtt, broker)
    errores: List[str] = []
    informe: Dict[str, object] = {"aviso": AVISO, "lote": lote}
    t0 = time.time()
    try:
        informe["broker"] = broker.levantar()
        print("Broker:", informe["broker"])
        informe["pruebas_broker"] = pruebas_broker(proc, broker, trabajo / "broker", estaciones[1], estaciones[0])
        print("Pruebas del broker superadas:", informe["pruebas_broker"]["superadas"])
        corridas = []
        for k in range(1, a.corridas + 1):
            r = corrida(cfg, proc, broker, binarios, trabajo / f"corrida-{k}", f"{lote}-{k}")
            r["comparacion_vv1"] = comparar_con_vv1(r["oma"])
            corridas.append(r)
            (destino / f"corrida-{k}.json").write_text(json.dumps(r, ensure_ascii=False, indent=1, default=float) + "\n", encoding="utf-8")
            print(f"Corrida {k}: {r['duracion_real_s']} s; ingesta {r['ingesta']['acciones']}; "
                  f"SSI {[round(e['f_id_hz'], 4) if e['f_id_hz'] else None for e in r['oma']['ssi']]}")
        informe["corridas"] = [c["corrida"] for c in corridas]
        if not a.sin_latencia:
            r = corrida(cfg, proc, broker, binarios, trabajo / "latencia", f"{lote}-latencia", realtime=True,
                        duracion=120, cortar_en_s=45, corte_s=25)
            (destino / "latencia-y-reconexion.json").write_text(json.dumps(r, ensure_ascii=False, indent=1, default=float) + "\n", encoding="utf-8")
            print("Latencia y reconexión:", {e: v["latencia_ms"] for e, v in r["por_estacion"].items()}, r["ingesta"]["acciones"])
        informe["log_broker_ultimas_lineas"] = broker.registros().splitlines()[-40:]
    except Exception as e:     # se registra el fallo con su causa: no se oculta
        errores.append(f"{type(e).__name__}: {e}")
        print("FALLO:", errores[-1], file=sys.stderr)
    finally:
        if not a.mantener_broker:
            broker.bajar()
    informe["errores"] = errores
    informe["manifiesto"] = {
        "commit": commit_git(), "fecha_utc": lote, "duracion_total_s": round(time.time() - t0, 1),
        "python_analisis": platform.python_version(), "numpy": np.__version__, "scipy": scipy.__version__,
        "python_mqtt": subprocess.run([a.python_mqtt, "-c", "import sys;from importlib.metadata import version;print(sys.version.split()[0],'paho-mqtt',version('paho-mqtt'))"],
                                      capture_output=True, text=True).stdout.strip(),
        "sistema": platform.platform(), "docker": subprocess.run([docker(), "version", "--format", "{{.Server.Version}}"],
                                                                 capture_output=True, text=True).stdout.strip(),
        "config_sha256": hashlib.sha256(Path(a.config).read_bytes()).hexdigest(),
        "huella_config": senales.huella_config(cfg),
    }
    (destino / "informe.json").write_text(json.dumps(informe, ensure_ascii=False, indent=1, default=float) + "\n", encoding="utf-8")
    print(f"Resultados en {destino}")
    return 1 if errores else 0


if __name__ == "__main__":
    sys.exit(principal())
