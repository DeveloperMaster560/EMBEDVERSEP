# Agent Team — Diagnóstico técnico (FASE 0)

Fecha: 2026-12-01 · Rama auditada: `codex/agent-team-phase3` @ `345a606` (igual que `origin`)
Rama de trabajo nueva: `codex/agent-team-phase4` · Punto de recuperación: etiqueta local `respaldo/antes-fase4`.

Lo que se haya cambiado en el PC Windows después del 20/11 **no está en el remoto** y por tanto no
se ha auditado ni se sobrescribe: el trabajo va en una rama aparte.

## Estado verificado

| Elemento | Estado |
|---|---|
| Pruebas `server/agentTeam` + `src/agent-team` | 48 pasan, 3 omitidas (requieren Ollama real) |
| `tsc -p tsconfig.agent-team.json --noEmit` | sin errores |
| Proveedor | Ollama `qwen2.5-coder:7b`, `num_ctx` 16 384, temperatura 0, 1 024 tokens/turno |
| Ejecución | una tarea a la vez (cola en memoria), presupuesto 12 turnos / 20 herramientas / 10 min de trabajo |
| Persistencia | registro de eventos append-only con huella encadenada (`events.jsonl`) + memoria `knowledge.jsonl` |
| Archivos | `server/agentTeam/{orchestrator,runtime,tools,knowledgeStore,eventStore,api,firmwareCompiler}.ts`, `providers/ollama.ts`, `src/agent-team/*` |

## Defectos señalados antes: comprobación en el código

| Id | Defecto | ¿Sigue? | Evidencia |
|---|---|---|---|
| A | Estado temporal que no se limpia | **Sí** | `coincidencias`, `lecturasParciales`, `busquedasPropias`, `activeMs`: no hay ningún `.delete` en `orchestrator.ts`. Crecen con cada tarea mientras el runtime vive. |
| B | Prioridad sin efecto | **Sí** | `enqueue` hace `queue.push` y `drain` hace `queue.shift`: FIFO puro. `priority` solo se copia a subtareas y mensajes. |
| C | `projectContexts` se pierde al reiniciar | **Sí** | Es un `Map` en memoria; `start()` no lo reconstruye. Tras reiniciar, una tarea con firmware adjunto se reanuda sin archivos: ni compila ni puede proponer parches. |
| D | Informes de compañeros enormes en el contexto | **Sí, y peor de lo descrito** | `notifyParent` pone el informe (hasta 14 000 caracteres) en `description` **y otra vez** dentro de `technicalContext.result.summary`; `incomingMessages` inyecta ambos (`Datos: JSON.stringify(technicalContext)`). Un informe largo entra dos veces: unos 28 000 caracteres (≈8 000 tokens) en una ventana de 16 384. |
| E | Memoria UNVERIFIED como conocimiento | **Sí** | `memoriaRelevante` inyecta los 5 registros más parecidos sin filtrar por nivel. Además `COMPUTATIONAL` se concede con citar *cualquier* referencia de herramienta, incluida la lectura de un archivo: leer no es calcular. |
| F | Orquestador que interpreta frases y nombres | **Sí** | `faltaParaTerminar`, `estadoAlReanudar` parten `goal` por `.`/`;` y buscan los identificadores de agente en el texto. Una redacción distinta rompe la cadena. |
| G | Mismas herramientas para los tres | **Sí** | `tools.ts` registra `workspace.read_file` y `workspace.search` con `allowedAgents` = los tres. La única diferencia es que `structural_engineer` no puede compilar firmware. |

## Defectos nuevos encontrados

| Severidad | Defecto | Evidencia / efecto |
|---|---|---|
| **Crítico** | D (duplicado del informe) | Ver arriba: puede saturar la ventana y el modelo pierde sus instrucciones (`contextSaturated`). |
| **Alto** | Sin reintentos ante fallos transitorios de Ollama | `budget.maxRetries` y `task.attempt` existen pero nunca se usan. Un timeout o un Ollama caído manda la tarea a `WAITING_FOR_HUMAN` al primer fallo. |
| **Alto** | E (`COMPUTATIONAL` mal concedido) | Registros etiquetados como cálculo que solo son lecturas. |
| **Alto** | F + G | El sistema no es multiagente real: tres prompts sobre las mismas capacidades. |
| **Medio** | Errores tragados en la cola | `drain` hace `runTask(...).catch(() => undefined)`: un fallo fuera del `try` interno (p. ej. en una transición) desaparece sin evento. |
| **Medio** | Un solo `activeController` | Funciona porque la cola es serie; impide cualquier ejecución concurrente segura. |
| **Medio** | Revisión humana de la memoria sin flujo propio | Solo se puede vía `POST /knowledge` con `supersedes` y `verifiedBy`; no hay acción «revisar», ni «retirar», ni control de duplicados o contradicciones (dos registros con el mismo asunto y distinto contenido conviven). |
| **Medio** | Sin banco de evaluación | Los guiones de prueba del 20/11 vivían en un temporal y se perdieron. No hay forma de comparar versiones. |
| **Bajo** | `deadlineAt` no se aplica | Se calcula y se guarda; solo cuenta `maxDurationMs` de trabajo. |
| **Bajo** | Avisos `Closing file descriptor … on garbage collection` en las pruebas | Algún descriptor no se cierra explícitamente (pruebas o `eventStore`). |
| **Bajo** | API local sin token | Solo loopback y CORS limitado; cualquier proceso local puede crear tareas. Aceptable para uso local. |

## Recursos de dominio disponibles para especializar (comprobados)

- **embedlib** (`~/Downloads/embedlib` en el Mac, `C:\Users\PC\embedlib` en Windows; repo aparte): ~50 cálculos
  que devuelven `CalculationResult(value, unit, warnings, reference)`: vigas (`simply_supported_beam`,
  `beam_natural_frequency`), secciones, esfuerzo, combinaciones de carga, conversión de fuerzas, señales SHM
  (`rms`, `peak`, `dominant_frequency`, `frequency_changed`), electrónica (divisor, pull-up I2C, ADC, RC, LED,
  Wheatstone…). Su catálogo de 25 573 fichas tiene **0 verificadas y 0 con pines**: sirve como índice, no
  como especificación.
- **Catálogo tipado** `src/domain/catalog.ts` (fabricante, referencia, tensión, interfaces, pines, placas).
- **Placas** `server/placas.json`, **bibliotecas** `server/bibliotecas.lock.json` (licencia, versión, checksum)
  y `server/bibliotecas-verificadas.json`.
- **Verificación de software**: `tsc` (TypeScript 7), `vitest`, `oxlint`, `git`, ya en `node_modules`.

## Plan de cambios (fases)

1. **Estabilidad**: limpieza de estado, cola por prioridad, contexto de proyecto persistido, informes
   compactos (sin duplicar), reintentos con espera ante fallos transitorios del proveedor, errores de cola
   registrados.
2. **Banco** `tests/agent-team/banco/`: casos con fundamento documentado + corredor que levanta un runtime
   aislado y califica con criterios deterministas. Línea base sobre `345a606`.
3. **Planes estructurados**: entidad `plan` en el mismo registro de eventos, pasos con `dependsOn`, paso de
   resultados, reanudación tras reinicio, cancelación, concurrencia configurable.
4. **Herramientas propias**: estructural → embedlib (cálculo + señales + unidades); mecatrónica → catálogo,
   compatibilidad eléctrica, bibliotecas, cálculos electrónicos de embedlib; software → `tsc`, `vitest`,
   `oxlint`, `git` (solo lectura, argumentos cerrados).
5. **Memoria**: niveles `UNVERIFIED / COMPUTATIONAL / SOURCE_VERIFIED / HUMAN_REVIEWED` (+ el existente
   `PHYSICALLY_VERIFIED`), filtro por nivel al inyectar, revisión y retirada humanas, duplicados y
   contradicciones.
6. **Modelos**: modelo por agente con configuración central y respaldo; comparación medida con el banco.
7. **Validación integral** e informe.
