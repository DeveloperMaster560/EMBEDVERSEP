"""
Suscriptor de la Fase 8: entra como el servicio de ingesta (usuario shm-ingesta,
mismos tópicos y QoS 1 que servicio_ingesta.SUSCRIPCIONES, sesión persistente)
y anota cada mensaje con su hora de llegada. Solo necesita paho-mqtt.

    MQTT_PASSWORD=… python -m gemelo_virtual.suscriptor --salida recibidos.jsonl \
        --host 127.0.0.1 --puerto 18883 --id fase8-1 [--fin fin.txt]

Termina cuando aparece el archivo --fin. Escribe una línea por mensaje y la
vacía al disco en cada mensaje (no se pierde nada si el proceso muere).
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import time
from pathlib import Path

TOPICOS = [("shm/v1/+/registro", 1), ("shm/v1/+/estado", 1), ("shm/v1/+/evento", 1)]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--salida", required=True)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--puerto", type=int, default=18883)
    ap.add_argument("--id", required=True, help="client_id: la sesión persistente va ligada a él")
    ap.add_argument("--usuario", default="shm-ingesta")
    ap.add_argument("--fin", help="archivo cuya aparición termina el proceso")
    ap.add_argument("--limpia", action="store_true", help="sesión limpia (por omisión, persistente)")
    a = ap.parse_args(argv)

    import paho.mqtt.client as mqtt

    Path(a.salida).parent.mkdir(parents=True, exist_ok=True)
    salida = open(a.salida, "a", encoding="utf-8")
    eventos = open(a.salida + ".conexiones", "a", encoding="utf-8")

    def anotar_evento(tipo, **kw):
        eventos.write(json.dumps({"t_ns": time.time_ns(), "evento": tipo, **kw}) + "\n")
        eventos.flush()

    c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=a.id, protocol=mqtt.MQTTv311,
                    clean_session=a.limpia)
    c.username_pw_set(a.usuario, os.environ["MQTT_PASSWORD"])
    c.reconnect_delay_set(1, 5)

    def on_connect(cl, _u, flags, rc, _p):
        anotar_evento("conectado", rc=str(rc), sesion_presente=bool(getattr(flags, "session_present", False)))
        if not rc.is_failure:
            cl.subscribe(TOPICOS)

    def on_subscribe(_cl, _u, _mid, rcs, _p):
        anotar_evento("suscrito", qos=[getattr(r, "value", r) for r in rcs])
        print("LISTO", flush=True)

    def on_disconnect(_cl, _u, _f, rc, _p):
        anotar_evento("desconectado", rc=str(rc))

    def on_message(_cl, _u, msg):
        salida.write(json.dumps({
            "llegada_ns": time.time_ns(), "topic": msg.topic, "qos": msg.qos, "dup": bool(msg.dup),
            "retain": bool(msg.retain), "payload_b64": base64.b64encode(msg.payload).decode("ascii"),
        }) + "\n")
        salida.flush()

    c.on_connect = on_connect
    c.on_subscribe = on_subscribe
    c.on_disconnect = on_disconnect
    c.on_message = on_message
    c.connect_async(a.host, a.puerto, keepalive=10)
    c.loop_start()
    try:
        while not (a.fin and Path(a.fin).exists()):
            time.sleep(0.2)
    finally:
        c.loop_stop()
        c.disconnect()
        salida.close()
        eventos.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
