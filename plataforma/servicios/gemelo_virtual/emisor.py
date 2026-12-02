"""
Envoltura del firmware para medir latencia: ejecuta la placa simulada, reenvía
cada línea a su salida estándar SIN búfer (la lee la pasarela) y anota en un
archivo aparte, para cada registro JSON, el instante de emisión y su CRC.

    python -m gemelo_virtual.emisor <traza.jsonl> -- <shm-sim> <args…>

No cambia ninguna línea del firmware: solo observa cuándo sale cada una.
"""

from __future__ import annotations

import json
import subprocess
import sys
import time


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    i = argv.index("--")
    traza, comando = argv[0], argv[i + 1:]
    proc = subprocess.Popen(comando, stdout=subprocess.PIPE, text=True, bufsize=1)
    with open(traza, "w", encoding="utf-8") as t:
        for linea in proc.stdout:
            ahora = time.time_ns()
            sys.stdout.write(linea)
            sys.stdout.flush()
            if linea.startswith("{"):
                try:
                    r = json.loads(linea)
                except json.JSONDecodeError:
                    continue
                t.write(json.dumps({"emitido_ns": ahora, "crc": r.get("samples_crc32"),
                                    "ts": r.get("timestamp_utc")}) + "\n")
                t.flush()
    return proc.wait()


if __name__ == "__main__":
    sys.exit(main())
