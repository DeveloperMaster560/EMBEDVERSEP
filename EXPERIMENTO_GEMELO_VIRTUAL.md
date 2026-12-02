# Puesta en servicio virtual del gemelo digital SHM — informe

**Resultado: GEMELO DIGITAL EXPERIMENTAL VALIDADO CON DATOS SINTÉTICOS.**
No es un gemelo calibrado de un puente real: no hay mediciones de campo ni
validación independiente. El vano es **virtual (VV-1)**, sus propiedades son
**supuestas** y **no representa el Viaducto de La Novena** (atirantado, continuo,
con tirantes y pilonos). El sistema **no diagnostica daños reales**.

Rama `codex/gemelo-virtual-novena` (desde `codex/agent-team-phase4`, que contiene
el trabajo SHM). `main` no se tocó. Fecha: 02/12/2026.

Estados: **[P]** implementado y probado · **[NP]** implementado, no probado ·
**[PR]** propuesto · **[PA]** pendiente de autorización · **[NV]** no viable.

---

## 1. Arquitectura de integración (entregable 1)

```mermaid
flowchart LR
  CFG[config/vv1.json<br/>vano, supuestos, semilla] --> MEF[modelo.py<br/>MEF de viga + analítica]
  MEF -->|frecuencias y formas| SIM[senales.py<br/>superposición modal<br/>ruido · temperatura]
  SIM -->|CSV x,y,z en g, 200 Hz<br/>uno por estación| FW[firmware real<br/>shm-sim por estación<br/>cuantización 20 bits · ventanas 10 s · CRC]
  FW -->|microSD simulada<br/>anillo SHMRING1| TAR[tarjeta.py + crudo.py<br/>de la plataforma]
  FW -->|registros JSON<br/>tema shm/v1/&lt;est&gt;/registro| ING[Ingestor de la plataforma<br/>contrato · huecos · avisos]
  TAR -->|ventanas SHMW alineadas<br/>por hora GNSS| OMA[oma.py<br/>FDD · SSI-COV]
  OMA --> EXP[experimento.py<br/>comparación · campaña térmica<br/>novedad estadística]
  MEF --> EXP
  EXP --> RES[(resultados/&lt;huella&gt;<br/>resultados.json · manifiesto.json)]
```

Qué reutiliza y qué es nuevo:

| Pieza | Origen | Estado |
|---|---|---|
| Firmware de la estación (`app.c`, `station.c`, `shmbin.c`, `sdring.c`) con la placa simulada | Existente; se compila una vez por estación (`-DSTATION_ID`) | [P] |
| Lectores `tarjeta.py` y `crudo.py`; núcleo `ingesta.py` | Existentes (plataforma) | [P] |
| `gemelo_virtual/` (modelo, señales, cadena, OMA, experimento) | Nuevo, `plataforma/servicios/gemelo_virtual/` | [P] |
| Broker MQTT real (Mosquitto en Docker) | Existente en el PC Windows; este Mac no tiene Docker | [NP] — ver §9 |
| Renode | No hace falta para esta prueba (ver §5) | — |
| Bridge Studio | No se usa todavía: la geometría del vano virtual es una viga; enlazarlos es trabajo pendiente | [PR] |

**Por qué el OMA lee la tarjeta y no MQTT.** La arquitectura de la plataforma
(`plataforma/ARQUITECTURA.md`) decide que por MQTT viajan resúmenes de cada
ventana de 10 s y que la señal cruda viaja como archivo SHMW. El OMA necesita
la señal cruda, así que se alimenta de las ventanas extraídas de la microSD,
validadas con su CRC.

## 2. Modelo estructural virtual (entregable 2)

`config/vv1.json`, todo **supuesto**:

| Parámetro | Valor | Nota |
|---|---|---|
| Luz | 129,2 m | Solo escala: igual a la luz publicada del vano lateral de La Novena |
| E | 34 GPa | Orden de un hormigón de alta resistencia |
| I | 30 m⁴ | Orden de un tablero cajón ancho |
| Masa lineal | 55 000 kg/m | Incluye carga muerta superpuesta |
| Amortiguamiento | 1,5 % en todos los modos | Supuesto |
| Sensibilidad térmica | E(T) = E·(1 − 0,003·ΔT) ⇒ f ≈ −0,15 %/°C | Supuesto para el experimento |
| Estaciones | SD-V1-Q1, SD-V1-M, SD-V1-Q3 en L/4, L/2, 3L/4 | La regla del diseño SHM |

Hipótesis: Euler-Bernoulli en el plano vertical, sección constante, sin
cortante ni torsión; apoyos con desplazamiento impedido y giro libre o con
resorte. MEF de 120 elementos Hermite con masa consistente.

## 3. Frecuencias de referencia (entregable 3)

Tres métodos independientes, mismo resultado:

| Modo | Analítica f_n = n²·π/(2L²)·√(EI/m) | MEF | embedlib `beam_natural_frequency` |
|---|---|---|---|
| 1 | 0,4052 Hz | 0,4052 Hz | 0,4052 Hz |
| 2 | 1,6210 Hz | 1,6210 Hz | — (solo primer modo) |
| 3 | 3,6472 Hz | 3,6472 Hz | — |
| 4 | 6,4839 Hz | 6,4839 Hz | — |

Error MEF frente a la solución cerrada < 0,00004 % (biapoyada, 6 modos) y
< 0,00001 % (biempotrada, β·L de Blevins, 4 modos). Un resorte de giro
muy rígido converge a la biempotrada (0,91866 frente a 0,91864 Hz).

**Identificabilidad.** Con sensores en L/4, L/2 y 3L/4, el **modo 4 es
inobservable**: los tres sensores caen en sus nodos (amplitud relativa 2·10⁻¹⁰).
La regla de colocación del diseño nunca podrá identificar ese modo en un vano
biapoyado. Lo que sí deja ver: con daño asimétrico (D4) el modo 4 se desplaza
y aparece (6,13 Hz identificado).

## 4. Generador de señales (entregable 4)

`senales.py`. Superposición de 12 modos; cada modo es un oscilador
discretizado con retención de orden cero **exacta** (exponencial de matriz):
la prueba comprueba que el polo discreto reproduce f y ζ con 9 decimales.
Excitación: ruido blanco gaussiano estacionario en cada nudo (idealización
del ambiente). Escala: 0,5 mg rms en la estación más excitada (supuesto).
Ruido del sensor: **25 µg/√Hz ADOPTADO**, pendiente de cotejar con la hoja de
datos del ADXL355. El eje z lleva +1 g de gravedad. Cada registro tiene una
semilla derivada de la configuración y su identificador: misma configuración,
misma señal.

Temperatura: constante durante cada registro de 30 min; el Pt100 se representa
como la temperatura verdadera más un ruido de 0,1 °C. **El Pt100 / ADS1262 no
existe aún en el firmware**: la temperatura no recorre la cadena de
adquisición, va como dato del registro.

## 5. Cadena de adquisición virtual (entregable 5)

1. `senales.py` escribe un CSV por estación (el formato que ya lee
   `board_host.c`).
2. El **firmware real** compilado para el ordenador (`shm-sim`) muestrea a
   200 Hz, cuantiza a 20 bits (±2 g), arma ventanas de 10 s con hora GNSS y
   CRC-32 y las graba en una **microSD simulada** (anillo SHMRING1).
3. `tarjeta.py` extrae las ventanas; `crudo.py` valida firma y CRC; la cadena
   exige ventanas contiguas y el mismo instante de inicio en las tres
   estaciones.
4. Los registros JSON del puerto de servicio pasan por `Ingestor` con el tema
   `shm/v1/<estación>/registro`.

Resultado [P]: en cada registro de 30 min, 180 ventanas por estación, 0 huecos,
0 saturadas, 540 registros de ingesta «guardado», 0 rechazos. Una prueba
compara la señal que sale de la tarjeta con la de entrada: la diferencia
máxima es ≤ 1 LSB (3,9 µg). **La cadena no deforma la señal.**

Hallazgos de la cadena:
- El firmware **rechaza una tarjeta de 64 MB** (no cabe el anillo de 7 días) y
  declara `STORAGE_FAULT`: comportamiento correcto, detectado al probar.
- La ventana que se cierra en el último segundo aún se está grabando (un
  bloque por tick) cuando la simulación termina. Es un artefacto del final de
  la simulación; la cadena simula una ventana de más y la descarta.

**Renode.** No necesita un periférico nuevo: el modelo `ADXL355_SHM.cs` y la
placa simulada ya leen la señal de un CSV (interfaz de inyección existente).
Renode emula el chip; la placa simulada ejecuta el mismo código C sin emular
el chip. Para esta prueba basta la placa simulada (180 ventanas en < 1 s).
Pasar los mismos CSV por Renode queda propuesto [PR]. **Renode no simula
sensores físicos**: reproduce la señal que se le inyecta.

## 6. Integración OMA (entregable 6)

`oma.py`, implementación propia con numpy 2.0.2 / scipy 1.13.1 (BSD):

- **FDD**: densidades espectrales cruzadas (Welch, Hann, 8192 muestras a 40 Hz,
  Δf = 0,0049 Hz), SVD por frecuencia, picos del primer valor singular
  **sin conocer las frecuencias esperadas**, filtro de coherencia modal
  (MAC con vecinos ≥ 0,95) y dominancia. El filtro se añadió porque sin él
  aparecían picos de varianza (2,22; 2,39; 5,26 Hz…).
- **SSI-COV**: Toeplitz de covarianzas (80 bloques a 20 Hz), órdenes 6–40,
  diagrama de estabilización (Δf < 1 %, Δζ < 5 %, MAC > 0,98) y agrupación.

Pruebas: ruido blanco sin estructura no produce modos en ninguno de los dos
métodos.

**pyOMA2.** Licencia **MIT verificada** en el repositorio oficial
(github.com/dagghe/pyOMA2, archivo LICENSE y API de GitHub, 02/12/2026),
versión 1.4.3, último cambio 22/09/2026, 7 incidencias abiertas. Exige
**Python 3.10–3.14** y depende de pandas, pydantic y openpyxl. Este Mac tiene
3.9.6 (con numpy) y 3.15.2 (sin numpy): **no se instaló**. Queda como contraste
opcional en el PC Windows [PA].

## 7. Resultados y comparación de frecuencias (entregable 7)

Corrida completa: 31 registros de 30 min (salvo los de duración reducida),
≈ 3 min en este Mac. Resultados en `gemelo_virtual/resultados/920fa77f8bbeb96f/`.

### Condiciones controladas (T = 20 °C, ruido nominal)

| Modo | Referencia | SSI-COV (error · MAC · ζ) | FDD (error · MAC) |
|---|---|---|---|
| 1 | 0,4052 Hz | −0,12 % · 0,998 · 1,62 % | −0,52 % · 1,000 |
| 2 | 1,6210 Hz | +0,26 % · 1,000 · 1,36 % | +0,58 % · 1,000 |
| 3 | 3,6472 Hz | −0,12 % · 0,998 · 1,32 % | +0,11 % · 1,000 |

**Criterio del 5 %: cumplido** (máximo 0,25 % SSI-COV, 0,58 % FDD).
Identificación de los modos 1–3 en los 16 registros de referencia a ruido
nominal: 16/16 con ambos métodos.

### Sensibilidad al ruido y a la duración

| Registro | SSI-COV | FDD |
|---|---|---|
| Ruido ×4 (100 µg/√Hz) | 3/3 modos, error ≤ 0,39 % | 3/3, ≤ 0,37 % |
| Ruido ×10 (250 µg/√Hz) | solo el modo 3 | ninguno |
| Ruido ×30 | ninguno | ninguno |
| 300 s | 3/3, ≤ 0,49 % | 3/3, ≤ 0,80 % |
| 600 s | 3/3, ≤ 0,34 % | 3/3, ≤ 1,70 % |

**Lectura.** La identificación depende de la relación entre la vibración
ambiente y el ruido del sensor. Con la amplitud supuesta (0,5 mg rms), un
sensor diez veces más ruidoso ya no ve los modos bajos. La amplitud ambiente
real del puente es el dato que más condiciona el diseño y **no se conoce**.

### Temperatura

Regresión f(T) con 12 registros de referencia entre 11,9 y 28,2 °C (Pt100):

| Modo | Pendiente SSI-COV | Pendiente FDD | Supuesta |
|---|---|---|---|
| 1 | −0,131 %/°C | −0,126 %/°C | −0,15 %/°C |
| 2 | −0,159 %/°C | −0,152 %/°C | −0,15 %/°C |
| 3 | −0,134 %/°C | −0,134 %/°C | −0,15 %/°C |

El efecto térmico se recupera con el signo y el orden correctos. Entre 12 y
28 °C mueve las frecuencias ≈ 2,4 %, lo mismo que una pérdida global de
rigidez del 5 % (D1): **sin compensar la temperatura, D1 sería indistinguible
de un día caluroso.**

## 8. Escenarios de cambio estructural simulado (entregable 8)

Cada escenario se simuló a una temperatura aleatoria entre 12 y 32 °C. La
novedad se mide con el residuo frente a la recta f(T) de la referencia,
normalizado con el **error estándar de predicción** (t de Student, ν = 10,
corrección de Bonferroni para 3 modos, α global = 1 %; umbral |t| > 3,83).
**Es un criterio estadístico de novedad, no un umbral estructural**; no tiene
respaldo normativo ni aprobación profesional.

| Escenario | Cambio del MEF (m1 · m2 · m3) | Residuo SSI-COV compensado | ¿Novedad? |
|---|---|---|---|
| CTRL-0/1/2 (sin cambio) | 0 | ≤ 0,23 %, \|t\| ≤ 1,1 | **No** (0/3 falsas alarmas) |
| D1 EI −5 % global | −2,53 · −2,53 · −2,53 % | −2,45 · −2,31 · −2,34 % | Sí |
| D2 EI −10 % global | −5,13 · −5,13 · −5,13 % | −5,11 · −4,98 · −5,30 % | Sí |
| D3 −40 % en el centro | −6,03 · −0,21 · −5,13 % | −6,12 · −0,55 · −4,97 % | Sí |
| D4 −40 % junto al apoyo | −0,68 · −2,32 · −3,94 % | −0,84 · −2,40 · −4,08 % | Sí |
| B1 resorte de giro 2·EI/L | +29,6 · +8,6 · +4,0 % | +29,6 · +8,7 · +4,0 % | Sí |

**Coherencia física [P]:** en los 15 pares escenario-modo, la variación
identificada tiene el signo del modelo y su tamaño difiere menos de 0,4 puntos.
El patrón por modo distingue la ubicación: D3 (centro) apenas mueve el modo 2,
que tiene un nodo en el centro; D4 (junto al apoyo) afecta más a los modos
altos. Con FDD los cinco cambios también superan el umbral, con márgenes
menores (D4: solo el modo 3).

Advertencias: CTRL-0, CTRL-2, D2 y B1 están ligeramente fuera del rango
térmico de la referencia (extrapolación, marcada en los resultados). Tres
controles no bastan para estimar la tasa real de falsas alarmas.

### Reproducibilidad [P]

Dos corridas completas en carpetas distintas dan el mismo `resultados.json`
byte a byte (SHA-256 `c35fcc76b5907ba6…`). El manifiesto guarda commit,
versiones de Python/numpy/scipy, sistema y la huella SHA-256 de cada CSV.
Los CSV e imágenes de tarjeta (voluminosos) no se versionan; se regeneran
con `python -m gemelo_virtual.experimento`.

## 9. Limitaciones, licencias y pendiente (entregable 9)

### Limitaciones
- **Vano virtual**: viga biapoyada; no modela tirantes, continuidad, pilonos,
  torsión ni interacción con el terreno. Las frecuencias de un atirantado de
  292 m de vano principal son otras.
- **Excitación idealizada** (ruido blanco estacionario). El tráfico real es
  no estacionario y con armónicos; el viento, de banda baja.
- **Amplitud ambiente y ruido del sensor supuestos**: son los dos números que
  más deciden si se identifican los modos (§7).
- **Temperatura uniforme y constante** por registro; sin gradientes ni
  histéresis; dependencia lineal supuesta.
- **Sin filtro antialias** en el firmware (`sin-filtro-pendiente`): la señal
  sintética no tiene energía por encima de 100 Hz, así que el aliasing no se
  pone a prueba.
- **SCL3300 y Pt100/ADS1262 no están en el firmware**; la temperatura no
  recorre la cadena.
- **MQTT sin broker**: se probó el núcleo de ingesta con el tema y la carga
  reales, no el transporte. La prueba con Mosquitto queda para el PC Windows
  (`python -m shm_plataforma.pasarela_sim --estacion SD-V1-M -- <shm-sim> <csv>`
  contra el broker de Docker) [NP].
- **Detección**: 12 registros de referencia y 3 de control; el umbral es
  estadístico. Una tasa de falsas alarmas fiable exige meses de datos.
- La densidad de ruido del ADXL355 y el mapa de registros del firmware siguen
  **sin cotejar** con la hoja de datos.

### Licencias y dependencias
| Dependencia | Licencia | Uso |
|---|---|---|
| numpy 2.0.2, scipy 1.13.1 | BSD-3 | Ya en `tools/venv`; no se instaló nada |
| pyOMA2 1.4.3 | MIT (verificada en el repositorio) | No instalada (Python 3.10–3.14) [PA] |
| OpenSees | Uso comercial requiere licencia de UC | **No se usa**; el MEF es propio |

No se descargó ningún modelo de lenguaje ni motor de elementos finitos.

### Pendiente / propuesto
1. Prueba con Mosquitto real en el PC Windows [NP].
2. Contraste con pyOMA2 en Python 3.12 (Windows) [PA].
3. Pasar los mismos CSV por Renode con el chip emulado [PR].
4. Modelo del atirantado (tirantes, continuidad) para acercar las frecuencias
   a las de la obra; requiere planos conforme a obra [PR].
5. Medir la vibración ambiente real (aunque sea con una campaña corta) para
   fijar la amplitud y el ruido admisible [PR].
6. Mostrar el espectro y los modos identificados en la app (vista SHM) [PR].
7. Umbrales: solo con respaldo técnico y aprobación de ingenierías [PA].

## 10. Contraste con el equipo de agentes (qwen2.5-coder:7b)

El encargo asigna responsabilidades a `structural_engineer`,
`mechatronics_engineer` y `software_engineer`. Se lanzó un plan de dos pasos en
un runtime aislado: el estructural debía calcular f1–f3 del VV-1 con su
herramienta de embedlib y el mecatrónico verificar el muestreo con
`signal_sampling_plan`. **El contraste falló:**

- El estructural respondió que «no se han proporcionado» la masa y la inercia,
  aunque estaban en el objetivo (y él mismo las repite en «Supuestos»). No
  calculó.
- El mecatrónico, sin el dato anterior, tomó 3 Hz en vez de 3,65 Hz; su
  cálculo es real (`calc://sampling#sha256=8271fdca…`), pero recomendó
  **bajar** el muestreo a 30 Hz, lo que no tiene sentido para una estación que
  guarda señal cruda.

Conclusión: con un modelo de 7B los agentes **no** son fiables para esta
ingeniería; por eso toda la prueba se hizo con código determinista y
verificable. Hallazgo para el runtime [PR]: rechazar un cierre que declara
«faltan datos» cuando esos datos aparecen en el propio objetivo, y añadir este
caso al banco de agentes.

## 11. Cómo reproducir

```sh
cd plataforma/servicios
../../tools/venv/bin/python -m gemelo_virtual.experimento            # ~3 min
../../tools/venv/bin/python -m unittest pruebas.test_gemelo_virtual  # 11 pruebas
```

En Windows: cualquier Python 3.9–3.12 con numpy y scipy, y un compilador de C
(`cc`) para la placa simulada.
