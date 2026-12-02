# Fase 8 — Validación de la cadena experimental con broker MQTT real

**Estado: NO CERRADA.** La cadena con un Mosquitto real se ejecutó y es
reproducible **en macOS** (el equipo donde trabaja el asistente). **En el PC
Windows no se ha ejecutado**: el asistente no tiene acceso de ejecución a ese
equipo (no hay SSH hacia el PC; el enlace por Tailscale va del PC al Mac). Todo
lo necesario para hacerlo allí está preparado en `plataforma/fase8/ejecutar-fase8.ps1`;
§8 indica qué falta y §9 cómo ejecutarlo.

Datos **sintéticos** del vano virtual VV-1. No son mediciones del Viaducto de
La Novena; el puente real **no está calibrado**; el sistema no diagnostica daños.

Rama `codex/gemelo-virtual-novena` (commit del código: `522afbc`). `main` no se
tocó. El experimento VV-1 original no se modificó. Fecha: 02/12/2026.

Estados: **[P]** probado · **[NP]** implementado, sin probar · **[PR]** propuesto ·
**[PA]** pendiente de autorización.

---

## 0. Protección del entorno

| Comprobación | macOS | Windows |
|---|---|---|
| `git status` | Limpio salvo la carpeta ajena `C:\Users\PC\Downloads\Desarrolo\.tools\arduino-data/` (sin seguimiento; **no se tocó ni se añadió**) | El script se **detiene** si hay cualquier cambio y muestra opciones (rama de respaldo, `stash`, clon aparte) [NP] |
| Rama | `codex/gemelo-virtual-novena` | Solo cambia con `-CambiarRama` y árbol limpio [NP] |

## 1. Inspección

**macOS [P]:** macOS 15.8.1 (Intel Xeon, 32 GB), Docker 29.9.3, Compose 5.7.0,
imagen `eclipse-mosquitto:2.1.2-alpine` ya presente (no se descargó nada),
puerto 18883 libre, Python 3.9.6 + numpy 2.0.2 + scipy 1.13.1 (análisis) y
Python 3.15.2 + paho-mqtt 2.2.0 (MQTT), compilador `cc` (clang). No se ejecutó
`npm install`: la fase no usa Node.

**Windows [NP]:** `ejecutar-fase8.ps1` recoge versión de Windows, CPU, RAM,
disco, Node/npm, Docker/Compose, puertos 18883/1883/1884, Python, numpy/scipy/
paho-mqtt y compilador de C, y lo guarda en `inspeccion-windows.json`. Si falta
algo, se detiene y lo dice.

## 2. Broker MQTT (entregable 2)

`plataforma/fase8/docker-compose.yml`, proyecto **`embedverse-fase8`**:

- **Mismo** Mosquitto 2.1.2 y **mismos** `mosquitto.conf` y `acl` de la
  plataforma, montados en solo lectura. **No se cambió la arquitectura MQTT.**
- Puerto propio `127.0.0.1:18883` y volúmenes propios. No toca el broker de la
  plataforma que corre en el PC (1883/1884).
- Usuarios de prueba (las tres estaciones y `shm-ingesta`) con contraseñas
  aleatorias por ejecución en `plataforma/fase8/secretos/` (fuera del
  repositorio).
- Imagen: `eclipse-mosquitto@sha256:75d6662d…bc98`.

Pruebas del broker [P en macOS], en `informe.json → pruebas_broker`:

| Prueba | Resultado |
|---|---|
| Publicar en `shm/v1/SD-V1-M/evento` y recibir como `shm-ingesta` | Recibido, QoS 1 |
| Suscripción a `registro`, `estado` y `evento` | QoS concedido [1, 1, 1] |
| Estación que publica en el tópico de **otra** (ACL) | No entregado |
| Contraseña incorrecta | No confirmado (rechazado) |
| Persistencia: QoS 1 publicado con el suscriptor fuera, **reinicio del broker**, reconexión | Sesión presente; mensaje entregado |

## 3. Integración (entregable 3)

```mermaid
flowchart LR
  G[generador VV-1<br/>registro S0-control] -->|CSV por estación| E[emisor.py<br/>anota hora de emisión]
  E --> F[firmware shm-sim<br/>sin cambios]
  F -->|microSD simulada| SD[(ventanas SHMW)]
  F -->|registros JSON| P[pasarela_sim.py<br/>cola persistente · QoS 1]
  P -->|shm/v1/&lt;est&gt;/registro| B[Mosquitto 2.1.2<br/>Docker, aislado]
  B --> S[suscriptor como shm-ingesta<br/>sesión persistente]
  S --> I[Ingestor de la plataforma]
  SD -->|contraste registro ↔ ventana: CRC| V[validación]
  S --> V
  SD --> O[OMA: FDD · SSI-COV]
```

**Qué viaja por MQTT y qué no.** El firmware no publica por MQTT: aún no tiene
Ethernet. La adaptación mínima **ya existía**, `pasarela_sim.py`, y se usa sin
cambios. Por arquitectura (`plataforma/ARQUITECTURA.md` §2.5), por MQTT viaja
un **registro por ventana de 10 s** (≈1 KB con número de muestras, CRC-32 de las
muestras, hora y calidad), **no las muestras**. La señal cruda va como archivo
SHMW. Por eso:

- «Muestras publicadas/recibidas» = muestras **declaradas** en los registros
  que cruzaron el broker.
- La integridad de las muestras se demuestra contrastando cada registro
  recibido por el broker con su ventana cruda (`crudo.contrastar`: CRC-32,
  número de muestras, hora, calidad, rango, firmware, filtro).
- **El OMA lee las ventanas crudas, no MQTT**: MQTT certifica que lo que se
  analiza es exactamente lo que la estación declaró.

Componentes que **sí** intervinieron: firmware real (placa simulada), microSD
simulada, `pasarela_sim`, Mosquitto real, núcleo `Ingestor`, lectores
`tarjeta`/`crudo`, OMA. Componentes que **no** intervinieron: el servicio
`servicio_ingesta` con TimescaleDB (se usó su núcleo con el mismo usuario,
tópicos y QoS), la API, Grafana, Renode y TLS (el broker de la plataforma
tampoco lo activa todavía).

## 4. Integridad y latencia (entregable 4)

Lote `plataforma/fase8/resultados/20261202T162557Z/` (macOS). Tres corridas en
ráfaga (1800 s simulados, 3 estaciones):

| Por corrida | Valor |
|---|---|
| Muestras generadas | 360 000 por estación (1 080 000 en total) |
| Registros emitidos por el firmware | 180 por estación |
| Registros publicados y recibidos | 180 por estación (540) |
| Muestras declaradas en registros recibidos | 360 000 por estación |
| Perdidos / duplicados | **0 / 0** |
| Errores CRC | **0** |
| Ventanas que cuadran con su registro MQTT | **540 / 540** |
| Ingestor | 540 «guardado», 0 rechazos, 0 avisos |
| Cuantización (salida − entrada) | máx. 0,528 LSB; rms 0,288 LSB (1 LSB = 3,9 µg) |

La rms de 0,288 LSB es la teórica de un redondeo uniforme (1/√12 = 0,2887), y el
máximo es ≤ 0,5 LSB más el redondeo a float32. **La cadena no altera la señal
más allá de la cuantización del sensor.**

**Latencia** (emisión del registro por el firmware → llegada al suscriptor):

| Modo | Mediana | p95 | Máx. | Lectura |
|---|---|---|---|---|
| Tiempo real (1 registro/10 s), sin corte | ≈ 207 ms | ≈ 212 ms | ≈ 222 ms | ≈ 200 ms los pone la pasarela: espera 0,2 s a que lleguen más líneas antes de publicar. El tránsito por el broker es de **2–20 ms** |
| Ráfaga (180 registros de golpe) | ≈ 18,7 s | ≈ 35,4 s | ≈ 37,3 s | **Límite de `pasarela_sim`**: ≈ 5 registros/s por estación (uno por vuelta de bucle de 0,2 s) |

**Corte del broker [P en macOS].** En la corrida en tiempo real (120 s) el broker
se **detuvo 25,9 s** (a los 45 s). Durante el corte cada estación emitió 3
registros: la pasarela los guardó en su cola en disco y los entregó al volver,
con 25,8 s, 15,9 s y 6,2 s de retraso. Resultado: 36/36 recibidos, 0 perdidos,
0 duplicados, 0 errores CRC, 36 «guardado». El suscriptor se reconectó con la
sesión presente (`session present`).

**Hallazgo.** A ≈ 5 registros/s, vaciar la cola tras un corte largo es lento:
7 días de ventanas (≈ 60 480 por estación) tardarían ≈ 3,4 h. No importa con una
ventana cada 10 s, pero la pasarela real debería publicar en lote o sin esperar
entre mensajes [PR]. No se modificó `pasarela_sim`.

## 5. Resultados OMA (entregable 5)

Idénticos en las tres corridas:

| Modo | Referencia (MEF) | SSI-COV | Error | FDD | Error |
|---|---|---|---|---|---|
| 1 | 0,40524 Hz | 0,40475 Hz | −0,12 % | 0,40313 Hz | −0,52 % |
| 2 | 1,62096 Hz | 1,62509 Hz | +0,26 % | 1,63035 Hz | +0,58 % |
| 3 | 3,64717 Hz | 3,64266 Hz | −0,12 % | 3,65130 Hz | +0,11 % |

MAC con las formas del modelo ≥ 0,997. Criterio inicial del 5 %: cumplido.

## 6. Comparación con VV-1 (entregable 6)

- **Mismos datos:** el SHA-256 de los tres CSV de la fase 8 coincide con el
  manifiesto de VV-1 (`S0-control`: `49c997c8…`, `c996c325…`, `8e8d0d89…`).
- **Mismos parámetros:** `config/vv1.json` sin cambios (huella `920fa77f8bbeb96f`).
- **Mismo resultado:** las seis frecuencias (FDD y SSI-COV) son **idénticas bit
  a bit** a las de VV-1 (`dif_rel = 0`). El paso por el broker no cambia nada de
  lo que se analiza.

## 7. Reproducibilidad

Tres corridas: la parte que no depende del reloj (integridad, ingesta, OMA,
comparación) es idéntica (huella `874d04edbcdc425a`). Las latencias varían en
milisegundos, como es de esperar. Cada lote guarda:

- `informe.json`: manifiesto (commit, versiones de Python/numpy/scipy/
  paho-mqtt/Docker, sistema, SHA-256 de la configuración), pruebas del broker,
  errores y log del broker.
- `corrida-N.json`: identificador, duración, SHA-256 de los datos, integridad,
  latencias por registro, ingesta, OMA y comparación con VV-1.
- `latencia-y-reconexion.json`.

## 8. Limitaciones detectadas (entregable 7)

1. **Windows sin ejecutar.** Riesgos que solo allí se verán:
   - el firmware de la placa simulada usa `unistd.h`, `nanosleep` y `fseeko`:
     compila con gcc de MinGW-w64, **no con MSVC**; no hay compilador instalado
     confirmado en el PC;
   - con otra versión de numpy/scipy, los últimos decimales del OMA pueden
     cambiar: la comparación con VV-1 informa `dif_rel` y no solo «idéntica»;
   - el script PowerShell no se ha podido ejecutar (no hay PowerShell en el Mac).
2. Sin TLS (el broker de la plataforma tampoco lo tiene activado aún).
3. No interviene TimescaleDB ni el servicio de ingesta en contenedor: se usó su
   núcleo con el mismo usuario, tópicos y QoS.
4. Docker Desktop abre el puerto publicado antes de que Mosquitto esté listo
   (0,01 s): la disponibilidad real la confirman las reconexiones de los
   clientes, no la prueba de puerto.
5. Latencia medida en el mismo equipo (sin red real entre estación y servidor).
6. Datos sintéticos; sin filtro antialias en el firmware; SCL3300 y Pt100 fuera
   de la cadena (ver `EXPERIMENTO_GEMELO_VIRTUAL.md` §9).

## 9. Cómo completar la fase en Windows

En el PC, desde la carpeta del repositorio (`C:\Users\PC\EMBEDVERSEP-shm`):

```powershell
powershell -ExecutionPolicy Bypass -File plataforma\fase8\ejecutar-fase8.ps1 -SoloInspeccion
# si la rama no es la del gemelo y el árbol está limpio:
powershell -ExecutionPolicy Bypass -File plataforma\fase8\ejecutar-fase8.ps1 -CambiarRama -SoloInspeccion
# si faltan numpy/scipy/paho-mqtt (crea .tools\venv-gemelo; no toca otros entornos):
powershell -ExecutionPolicy Bypass -File plataforma\fase8\ejecutar-fase8.ps1 -PrepararEntorno
```

Requisitos: Docker Desktop en marcha, gcc (MinGW-w64: MSYS2 o w64devkit) y
Python 3.10–3.12. Instalar el compilador es decisión del usuario [PA]. Los
resultados quedan en `plataforma\fase8\resultados\<lote>\`. Con ellos se
completa este informe y, si cuadran, se cierra la fase.

## 10. Pruebas automatizadas (entregable 8)

`plataforma/servicios/pruebas/test_fase8.py`:

- La envoltura de emisión no altera ninguna línea del firmware (siempre) [P].
- Cadena completa con Mosquitto en Docker: una corrida sin pérdidas, CRC
  correctos, todas las ventanas cuadran con su registro MQTT, cuantización ≤ 1
  LSB y OMA con error < 5 %. Se activa con `EMBEDVERSE_PRUEBA_DOCKER=1` [P en
  macOS, 63 s].
