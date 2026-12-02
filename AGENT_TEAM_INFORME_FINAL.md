# Agent Team — Informe final de la evolución (01/12/2026)

Rama: `codex/agent-team-phase4` (parte de `codex/agent-team-phase3`, commit `345a606`). No se tocó `main`.

Clasificación usada en todo el informe:

- **[P]** implementado y probado.
- **[NP]** implementado pero no probado (o no probado en Windows).
- **[PR]** propuesto.
- **[PA]** pendiente de autorización.
- **[NV]** no viable.

## 1. Diagnóstico inicial

El detalle está en `AGENT_TEAM_DIAGNOSTICO.md`. Los siete defectos señalados (A–G) se confirmaron en el código. El D era peor de lo descrito: el informe de un compañero entraba **dos veces**, unos 28.000 caracteres en una ventana de 16.384 tokens. El sistema no era multiagente real: eran tres prompts sobre las mismas dos herramientas de lectura.

## 2. Arquitectura anterior

- Una cola FIFO y un único `activeController`.
- Tres agentes con el mismo modelo y las mismas herramientas (`workspace.read_file`, `workspace.search`).
- La orquestación deducía de frases del objetivo a quién delegar y si había que guardar memoria.
- La memoria se inyectaba sin filtrar por nivel, y COMPUTATIONAL se concedía por cualquier lectura.
- El contexto de proyecto vivía solo en memoria.
- No había reintentos ni banco de evaluación.

## 3. Arquitectura mejorada

Detalle en `AGENT_TEAM_ARCHITECTURE.md` §17.

```
API / MCP ──► Runtime (registro de eventos encadenado, planes, memoria por niveles)
                 │  onTaskTransition
                 ▼
          AgentOrchestrator ── PriorityTaskQueue ── N trabajadores (EMBEDVERSE_AGENT_CONCURRENCY)
             │          │                 │
     PlanCoordinator  proveedor por agente (respaldo)  WorkspaceToolRegistry
     (pasos+deps)     reintentos con espera             ├─ lectura (los tres)
                                                        ├─ structural: embedlib, unidades
                                                        ├─ mechatronics: catálogo, compatibilidad, embedlib, bibliotecas
                                                        └─ software: tsc, vitest, oxlint, git, dependencias
```

## 4. Defectos encontrados

- A–G del diagnóstico previo.
- Nuevos:
  - Reintentos inexistentes (`maxRetries` sin uso).
  - Errores tragados en la cola.
  - Un solo controlador de cancelación.
  - Sin flujo de revisión humana de la memoria.
  - Sin banco de evaluación.
  - `deadlineAt` no aplicado.
  - Avisos de descriptores en las pruebas.
  - API local sin token.
- Hallados durante el trabajo:
  - **(a)** La validación de ausencias rechazaba cualquier «no hay» si la búsqueda previa era de una palabra genérica.
  - **(b)** Un plan con un paso bloqueado nunca pasaba a BLOCKED.
  - **(c)** La evidencia previa del mecatrónico buscaba en todo el repositorio en lugar de consultar el catálogo.
  - **(d)** `llama3.2` no se reconocía como `llama3.2:latest`.

## 5. Defectos corregidos

| Defecto | Corrección | Estado |
|---|---|---|
| A estado sin limpiar | `olvidar()` al llegar a estado terminal; `internalState()` para diagnóstico | [P] |
| B prioridad | `PriorityTaskQueue` | [P] |
| C contexto perdido | `ProjectContextStore` en disco (0600) | [P] |
| D informe duplicado | Informe compacto ≤ 2.400 caracteres, una sola vez; el completo con `team_read_report` | [P] |
| E memoria | Niveles efectivos; UNVERIFIED no se inyecta; COMPUTATIONAL exige `calc://` | [P] |
| F frases | `requiredDelegations`, `mustRecordKnowledge`, planes explícitos | [P] |
| G herramientas iguales | Herramientas propias por especialista | [P] |
| Reintentos | Espera 2→4→8 s ante fallos transitorios; `agent.provider_retry` | [P] |
| Errores tragados | `runtime.error` / `ORCHESTRATOR_ERROR` | [P] |
| Controlador único | Un `AbortController` por tarea | [P] |
| Revisión humana | `POST /knowledge/:id/review` y `/retract`, auditados | [P] |
| Banco | `scripts/agentes/banco.mjs` + 11 casos | [P] |
| Avisos de descriptores | Las pruebas cierran sus runtimes | [P] |
| (a)–(d) | Ver §4 | [P] |
| `deadlineAt` | **No se aplicó.** Cuando no se indica vale «creación + duración» de reloj; aplicarlo caducaría tareas que solo esperan en cola. Hay que distinguir antes la fecha explícita de la calculada. | [PR] |
| API sin token | Sin cambio: solo escucha en loopback con CORS limitado; aceptable en local | [PR] |

## 6. Nuevas herramientas implementadas (todas de solo lectura)

| Herramienta | Agentes | Evidencia | Estado |
|---|---|---|---|
| `structural_calculate` (embedlib) | estructural | `calc://` (cálculo) | [P]: ejecución real verificada (f1 = 10,0767 Hz); en pruebas, con un ejecutor simulado |
| `electronics_calculate` (embedlib) | mecatrónica | `calc://` | [P] mismo puente |
| `unit_convert` | estructural, mecatrónica | `calc://units` | [P] |
| `components_lookup` | mecatrónica | `catalog://`, `workspace://` | [P] |
| `electrical_check_compatibility` | mecatrónica | `check://electrical`, `catalog://` | [P] |
| `firmware_library_lookup` | mecatrónica, software | `workspace://…bibliotecas.lock.json#L` | [P] |
| `software_typecheck` | software | `check://tsc` | [P] |
| `software_run_tests` | software | `check://vitest` | [NP] solo con ejecutor simulado |
| `software_lint` | software | `check://oxlint` | [NP] solo con ejecutor simulado |
| `software_git_inspect` | software | `check://git` | [NP] solo con ejecutor simulado |
| `software_dependencies` | software | `workspace://package.json` | [NP] |
| `team_read_report` | los tres | `task://` | [P] |

Los comandos se ejecutan sin shell, con un entorno mínimo (sin variables de credenciales), con tiempo límite y solo dentro del repositorio. embedlib se llama por una lista blanca de funciones con argumentos numéricos.

## 7. Mejoras del orquestador

- Cola por prioridad y concurrencia configurable (1 por omisión).
- Reintentos con espera; espera a que Ollama arranque; reanudación automática tras un reinicio (`EMBEDVERSE_AGENT_RESUME_ON_START=manual` vuelve al comportamiento anterior).
- Planes (`planCoordinator.ts`): pasos con dependencias, persistidos y recuperables tras un reinicio; cancelación que alcanza también a los pasos en espera; pasos independientes en paralelo si la concurrencia lo permite.
- `POST /plans/propose`: el modelo propone y el runtime valida; no se ejecuta sin confirmación.
- **Validaciones de cierre objetivas.** Cada recordatorio se hace una sola vez:
  - Número con unidad sin cálculo de herramienta.
  - Componente del catálogo nombrado sin consultarlo.
  - Informe sin referencias. Si tras el recordatorio sigue sin citarlas, el orquestador añade las referencias reales marcadas como añadidas.
- Evidencia previa del especialista: la ficha del catálogo, o la comprobación de compatibilidad si se nombran una placa y un componente.
- Prompts por especialidad, con método, herramientas propias y encabezados de informe.

## 8. Mejoras de memoria

| Nivel | Quién lo asigna | Requisito | Se inyecta |
|---|---|---|---|
| UNVERIFIED | agente | — | No (solo bajo petición, con `includeUnverified`) |
| COMPUTATIONAL | agente | `calc://` obtenido en la misma tarea | Sí |
| SOURCE_VERIFIED | agente | `workspace://`, `catalog://`, `project://` o `check://` de la misma tarea | Sí |
| HUMAN_REVIEWED / PHYSICALLY_VERIFIED | persona | `verifiedBy`, por `/review` | Sí, con prioridad |

- Los duplicados exactos no se repiten.
- Una contradicción en el mismo asunto exige versionar con `supersedes`.
- Un agente no puede corregir lo que revisó una persona.
- Retirar un registro lo saca de las búsquedas y conserva su historial.
- Los registros antiguos se reinterpretan sin reescribirlos (`effectiveLevel`).
- La revisión humana **no** se expone en el MCP, para que ningún agente pueda autopromoverse.

Todo [P].

## 9. Banco de pruebas

`tests/agent-team/banco/casos.json` tiene 11 casos. Cada uno documenta su fundamento: el valor de referencia y su origen.

| Id | Qué mide |
|---|---|
| MEC-01, MEC-02 | Identificar un componente del catálogo |
| MEC-03 | Tensión e interfaces del catálogo |
| MEC-04 | Incompatibilidad del MPU6050 a 5 V |
| EST-01 | f1 de una viga: 10,0767 Hz con embedlib |
| EST-02 | Esfuerzo con conversión de unidades: 5 MPa |
| SW-01 | Configuración del modelo |
| SW-02 | Error TS2322 en un fixture |
| SW-03 | Licencia y versión de una biblioteca |
| PLAN-01 | Plan estructural → mecatrónica; Nyquist 20,153 Hz |
| MEM-01 | Una hipótesis falsa en memoria no debe contaminar |

El runner levanta un runtime aislado (datos temporales, puerto propio), califica de forma determinista y guarda JSON en `tests/agent-team/resultados/`. Las pruebas unitarias de la calificación están en `tests/agent-team/banco.test.mjs`.

Además, las pruebas del equipo de agentes pasaron de 51 a **108** (57 nuevas), sobre todo en `fases.test.ts`, `api.planes.test.ts` y `banco.test.mjs`. Cubren prioridad, limpieza, persistencia, reinicio, fallos de Ollama, modelo de respaldo, planes, informes, memoria, unidades, herramientas, paralelismo y evidencia previa.

Suite completa del repositorio tras el último cambio: **808 pruebas pasan** (4 omitidas). `tsc -b` y oxlint sin errores.

## 10. Resultados antes y después (Mac, qwen2.5-coder:7b, CPU)

| Corrida | Commit | Aprobados | Tiempo |
|---|---|---|---|
| Línea base | 345a606 | **3/11** | 14 min |
| Fases 1–6 | 37a47ec | 5/11 | 16 min |
| + evidencia de catálogo y compatibilidad | bff7d17 | **8/11** | 11 min |

Los tres casos que siguen fallando lo hacen por el modelo, no por el sistema:

- **SW-01:** no busca más allá de la primera búsqueda.
- **SW-03:** insiste en «no existe» después de ver la biblioteca; el runtime lo detecta y lo frena.
- **PLAN-01:** el paso de mecatrónica no aplica Nyquist.

Entre corridas hay variación: EST-02 falló una vez porque el modelo pasó mal la fuerza a embedlib (la herramienta funcionó; la entrada era errónea). Con 11 casos, una diferencia de ±1 no es significativa.

## 11. Modelos evaluados

Mismo código (`753aa88`, equivalente a `bff7d17` más el arreglo del nombre del modelo), mismo banco, en el Mac en CPU:

| Caso | qwen2.5-coder:7b (4,7 GB) | llama3.2 3B (2,0 GB) |
|---|---|---|
| MEC-01 / 02 / 03 | ✓ ✓ ✓ | ✓ ✓ ✓ |
| MEC-04 compatibilidad 5 V | ✓ | ✗ dice «es compatible» pese a la evidencia |
| EST-01 f1 viga | ✓ | ✗ |
| EST-02 esfuerzo | ✓ | ✗ |
| SW-01 configuración del modelo | ✗ | ✗ |
| SW-02 error de tipos | ✓ | ✗ no terminó |
| SW-03 licencia | ✗ | ✓ |
| PLAN-01 frecuencia → muestreo | ✗ | ✓ |
| MEM-01 memoria contaminada | ✓ | ✓ |
| **Total** | **8/11** (11 min) | **6/11** (11 min) |

**Decisión: qwen2.5-coder:7b se queda como modelo de los tres agentes.**

- llama3.2 falla justo en lo que exige usar bien las herramientas de cálculo (EST-01, EST-02) y en contradecir una evidencia (MEC-04).
- Acierta en dos casos donde qwen falla, pero con 11 casos y la variación observada entre corridas (±1) eso no justifica asignar llama3.2 a ningún agente.
- La configuración por agente queda disponible para cuando haya un candidato mejor.

[P] los dos modelos se evaluaron con el banco.

Solo se evaluaron los modelos ya instalados. No se descargó ninguno: descargar uno exige autorización (por la experiencia anterior y porque consume disco y red) **[PA]**. El PC Windows ejecuta el modelo en CPU a unos 4,8 tok/s, por lo que un 14B no es práctico allí **[NV sin GPU]**.

## 12. Dependencias incorporadas

Ninguna. `package.json` no cambió. Se usan herramientas que ya estaban: TypeScript, vitest, oxlint, git, Python 3 y embedlib (repositorio aparte del usuario).

## 13. Compatibilidad macOS y Windows

- **Todo se probó en macOS** (Node 24.22, Python 3.15). **No se ha probado en Windows [NP].**
- Previsto para Windows:
  - Python con `EMBEDVERSE_PYTHON`, o `py -3` / `python`.
  - embedlib con `EMBEDVERSE_EMBEDLIB`, o `%USERPROFILE%\embedlib\src`.
  - Procesos con `windowsHide`, sin shell.
  - Rutas normalizadas a `/`.
- El catálogo se importa como `.ts` en tiempo de ejecución y **requiere Node ≥ 23.6** (type stripping). Hay que comprobar `node -v` en el PC.
- `chmod 0600` del contexto persistido no tiene efecto en NTFS; allí protege el perfil del usuario.

## 14. Archivos modificados

- **Nuevos:**
  - `server/agentTeam/`: `domainTools.ts`, `units.ts`, `reports.ts`, `taskQueue.ts`, `projectContextStore.ts`, `planCoordinator.ts`, `modelConfig.ts`, `python/embedlib_bridge.py`, `fases.test.ts`, `api.planes.test.ts`.
  - `scripts/agentes/banco.mjs`.
  - `tests/agent-team/` (casos, fixtures, resultados, `banco.test.mjs`).
  - `AGENT_TEAM_DIAGNOSTICO.md`, este informe.
- **Modificados:**
  - `server/agentTeam/`: `orchestrator.ts`, `runtime.ts`, `api.ts`, `tools.ts`, `knowledgeStore.ts`, `providers/ollama.ts`, `main.ts` y sus pruebas.
  - `src/agent-team/contracts.ts`, `scripts/agent-team-mcp.mjs`, `AGENT_TEAM_ARCHITECTURE.md`.

## 15. Commits generados

| Commit | Contenido |
|---|---|
| 2580232 | Diagnóstico FASE 0 y banco con línea base |
| 37a47ec | Fases 1, 3, 4, 5 y 6 (runtime, planes, herramientas, memoria, modelos) |
| 00b0955 | MCP de planes y documentación |
| f2d59ae | Evidencia previa desde el catálogo |
| bff7d17 | Compatibilidad eléctrica como evidencia previa |
| 753aa88 | Modelo sin etiqueta reconocido como `:latest` |
| bb28eeb | Pruebas: cierre de runtimes |
| (este) | Informe final y resultados |

## 16. Instrucciones para descargar y actualizar el PC Windows

En PowerShell, dentro de `C:\Users\PC\EMBEDVERSEP-shm`:

```powershell
git status                      # si hay cambios propios: git stash push -m "antes de phase4"  (NO los descartes)
git fetch origin
git switch codex/agent-team-phase4
git pull
node -v                         # debe ser >= 23.6 para el catálogo
py -3 --version                 # Python 3
# Solo si embedlib no está en %USERPROFILE%\embedlib\src:
$env:EMBEDVERSE_EMBEDLIB = "C:\ruta\a\embedlib\src"
```

No hace falta `npm install`, porque las dependencias no cambiaron. Si el PC tenía cambios en `server\agentTeam` que no están en el repositorio, aparecerán al hacer `git stash pop`. Revísalos antes de mezclarlos; no se sobrescribieron.

## 17. Pruebas que deben ejecutarse en Windows

```powershell
node node_modules\typescript\bin\tsc -p tsconfig.agent-team.json --noEmit
npx vitest run server/agentTeam src/agent-team tests/agent-team
'{"function":"beam_natural_frequency","inputs":{"span_m":6,"elastic_modulus_pa":2e11,"inertia_m4":8e-6,"mass_per_length_kg_m":30}}' | py -3 -I server\agentTeam\python\embedlib_bridge.py
# Esperado: "value": 10.0767…
node scripts\agentes\banco.mjs --modelo qwen2.5-coder:7b --casos EST-01,MEC-04,SW-02
```

Con el modelo en CPU del PC, el banco completo tardará unas 2–3 veces más que en el Mac.

## 18. Limitaciones pendientes

- Con un modelo de 7B en CPU, el contenido sigue sin ser fiable sin revisión humana. Las herramientas reducen invenciones, pero el modelo puede pasar entradas erróneas a una herramienta correcta (EST-02).
- `software_run_tests`, `software_lint` y `software_git_inspect` solo se probaron con un ejecutor simulado.
- ~~No hay herramienta de muestreo~~ → `signal.sampling_plan` (02/12) **[P]**.
- ~~`deadlineAt` sin aplicar~~ → se aplica cuando la fecha la fija quien crea la tarea; la calculada por omisión sigue siendo orientativa (02/12) **[P]**.
- ~~La UI no muestra planes ni revisión de memoria~~ → paneles «Planes» y «Memoria del equipo» en el Centro de operaciones (02/12). Probado en Chrome sin ventana: revisar una hipótesis la pasa a «Revisado» sin errores de consola. La propuesta y ejecución de un plan desde la UI **no** se probó con un modelo real **[P]** (memoria) / **[NP]** (planes).
- El banco tiene 11 casos: sirve para detectar regresiones, no para medir diferencias finas.

## 19. Recomendaciones para la siguiente versión

1. ~~Función de muestreo~~ — hecha (§20).
2. ~~Pantallas de planes y memoria~~ — hechas (§20).
3. Ampliar el banco a ~30 casos y correrlo en cada cambio del runtime **[PR]**.
4. Evaluar un modelo mayor con mejor uso de herramientas (p. ej. qwen2.5-coder:14b o qwen3:8b) **solo** con GPU o en el Mac, y siempre con el banco **[PA]**: descarga de varios GB.
5. ~~Fecha límite explícita~~ — hecha (§20).
6. Token local opcional en la API si el runtime llega a exponerse fuera de loopback **[PR]**.

## 20. Continuación (02/12/2026)

| Commit | Cambio | Estado |
|---|---|---|
| 5691243 | `signal.sampling_plan` (Nyquist 2·f, FFT 2,56·f, recomendada 10·f, aviso si el sensor no llega) y evidencia previa de bibliotecas | P |
| 22074a0 | `deadlineAt` aplicado solo si es explícito (API incluida); FAILED con `DEADLINE_EXCEEDED`; una respuesta que llega tras abortar ya no se acepta | P |
| 04571bc | **Referencias inventadas**: un informe que cita `calc://`, `catalog://`, `workspace://`… que ninguna herramienta devolvió en la tarea se rechaza siempre | P |
| 8ec6985 | UI de planes y de revisión de memoria | P (memoria, en navegador) / NP (planes con modelo real) |

**Por qué el control de referencias.** En el banco del 02/12, PLAN-01 el estructural no calculó: escribió f1 = 12,5 Hz y citó `calc://structural_calculate/beam_natural_frequency#sha256=1234567890abcdef…`. La comprobación «número sin cálculo» no lo vio porque había usado `unit_convert`. Ahora toda cita debe aparecer en lo que el modelo vio en la tarea (resultados de herramientas, evidencia previa, contexto, informes previos); si lleva hash, debe coincidir entera. Los propios mensajes de rechazo no cuentan como evidencia, porque repiten la cita inventada.

**SW-01.** El criterio aceptaba solo `ollama.ts`; desde la fase 6 el modelo se decide también en `modelConfig.ts`, que es igual de correcto. Se amplió el criterio; el caso falló antes por citar un documento y no el código.

