# Firmas de la API, lo que no permite y lo que el .prproj tiene

> Bitácora movida TAL CUAL desde `CLAUDE.md` el 2026-09-23, en el orden en que
> estaba. «Arriba» y «abajo» se refieren a aquel archivo único. Los títulos no se
> tocaron: el código que cita una sección «de CLAUDE.md» la encuentra acá con `grep`.

## Vigente (2026-09-23)

- **La referencia al día de las firmas está en `docs/api.md`**; acá queda cómo se midieron las que
  costaron caro. → «Las que costaron caro», «Tipos de retorno que NO son uniformes»
- **Los in/out sin marca devuelven el sentinel −400000**, y se puede reescribir. → «El sentinel de
  los in/out»
- **`editar salida` es un punto de FUENTE**, y `createSetInPointAction` además mueve el clip.
  → «`editar salida` es punto de FUENTE», «`createSetInPointAction` además MUEVE»
- **El socio vinculado es del OTRO tipo**, y se le pasa el delta, no el valor. → «Deducir el
  vínculo», «Los vinculados: el delta»
- **`copiarEfecto` COMPARTE la instancia; `clonar` sí copia**, y toma offsets. → «`copiarEfecto` NO
  es una copia», «Y `clonar` SÍ es una copia»
- **Copiar los componentes no copia el look**: Opacity y Blend Mode van aparte. → «Copiar los
  componentes NO es copiar el look»
- **Un medio se repunta a otro archivo, sin Cmd+Z.** → «Un medio se puede REPUNTAR»
- **Un cartel abierto bloquea el Cmd+Q y el panel sigue contestando.** → «El cartel de guardar
  BLOQUEA»
- **El `.prproj` tiene lo que la API no expone**, y un lector no informa "no hay" sin un control
  positivo. → «Lo que el `.prproj` tiene», «Tres falsos negativos»
- **A otra velocidad, la entrada de la API va en tiempo de clip**: fuente ÷ velocidad, al leer y al
  escribir (2026-10-20). → «A otra velocidad, la entrada de la API va en TIEMPO DE CLIP»
- **La API no escribe la velocidad de un clip** (2026-12-11): va por `herramientas/velocidad.js`, con Keyboard
  Maestro, por menú y con el plano entero seleccionado. → «La velocidad de un clip no se escribe por la API»
- **Un medio regenerado con el mismo nombre en la misma sesión de Premiere sale negro o con cuadros viejos**
  (2026-12-11): el .mov rebota en `importar`, el resto avisa. → «Un medio reescrito en la misma ruta»
- **El tamaño de la secuencia se fija con UNA forma, `RectF(0,0,w,h)`, y se reintenta**: las otras la dejan en
  0x0, y la buena a veces no aplica la primera vez tras abrir Premiere (2026-11-16). → «`resolucion` dejaba la
  secuencia en 0x0»
- **Time Interpolation y Scale to Frame Size por clip no se leen ni se fijan por API**; el uso de un medio tampoco,
  pero el uso se arma con `getProjectItem` y `getId`. → «`resolucion` dejaba», «Medios sin uso»
- **`insertar` con `sinAudio` saca el audio con la misma función que las capas**, que también empareja el de una
  capa recortada por su vecina (2026-11-19). → «`insertar` con `sinAudio`», «El audio de una capa `sinAudio` recortada»

# Firmas de la API, medidas y no deducidas

**Antes de adivinar una firma, reflejala.** El verbo `api` lee los nombres de métodos sin
llamar a ninguno. La aridad que reporta `fn.length` **sirve a veces**:
`createOverwriteItemAction` dice 4 y es correcto, `createRemoveItemsAction` dice 0 y son 3.

Cuando la firma igual no se deduce, **enumerá los valores reales y probalos**. La prueba de
cuál sirvió no es que la llamada no tire, sino **el efecto observable**.

**Y no enumeres ni llames getters a lo bruto**: una sonda que lo hizo crasheó Premiere.
- **El handle de `transicion` NO resta el timecode de arranque del medio**, y **Premiere TRUNCA cada lado del
  fundido por separado**: se pide un cuadro de más a medio cuadro, sólo con clip de los dos lados (2026-12-08).
  → «El handle y el timecode del medio», «Premiere trunca cada lado del fundido»
- **Premiere NO rechaza sacar un medio EN USO: le borra los clips del timeline**, callado. `premiere_sacar_medios`
  decide antes con la lectura de uso, y rebota entera (2026-12-08). → «Sacar medios del proyecto»

## Las que costaron caro

```
createOverwriteItemAction(medio, tick, pistaVideo, pistaAudio)
   El CUARTO argumento es la pista de AUDIO. Con -1 cae SIEMPRE en A1.
   Y el overwrite PISA: quince capas con -1 le comieron 2,4s cada una a A1.

createRemoveItemsAction(..., ..., Constants.MediaType.ANY)
   El tercero es un MediaType. No se dedujo: se enumeraron los valores y se probó.

exportSequence(secuencia, ExportType, salida, preset)
   El TIPO va SEGUNDO. Con (secuencia, salida, preset, tipo) NO TIRA y devuelve
   `false` sin escribir nada. La primera versión cortaba en la forma que no tiraba
   e informaba éxito sobre un export que no existió.

createSetInterpolationAtKeyframeAction(tick, modo)
   Vive en el PARAM, no en el keyframe, así que el tipo de keyframe no la limita.

performSceneEditDetectionOnSelection(operacionString, TrackItemSelection)
   La operación va PRIMERO. Con el objetivo primero, las 20 formas probadas
   contestan "Illegal Parameter type".

createSubClipAction(nombre, inicioTick, finTick, limitesDuros)
   CUATRO argumentos, no seis. Los tiempos van como TickTime, no en segundos.
```

## Tipos de retorno que NO son uniformes

Suponer que esta API es uniforme costó una vuelta entera:

```
getFrameRate()        devuelve un NÚMERO pelado
getVideoFrameRate()   devuelve {value: fps}
getValueAtTime()      devuelve {value: n} envuelto, y createKeyframe lo RECHAZA
```

**Cuando un getter y un setter son de la misma propiedad, la forma que devuelve el getter es
la primera que hay que probar en el setter.**

## El sentinel de los in/out

Sin marca, los getters de in/out de una secuencia **no devuelven 0 y el final**: devuelven
**−400000**, un sentinel. Se había escrito lo contrario sin medirlo.

Y el sentinel **se puede reescribir**, así que el estado "sin marca" vuelve, siempre que se
lea ANTES y se reponga el valor leído.

**`exportSequence` respeta los in/out de la secuencia**, y esto se entrega solo: un out viejo
—puesto a mano hace días— fija el largo del archivo sin que nada lo mencione. Medido: un
export salió **94 segundos más largo que el contenido**, clavado en el out point. Y
**respetó el OUT e ignoró el IN**, así que un in suelto no recorta la cabeza pero un out
suelto sí estira la cola. Es la asimetría que hace que el defecto se entregue: un export más
corto se nota, uno más largo con negro al final no.

**El rango va en DOS transacciones, y el IN primero.** Con las dos acciones en una sola, el
in **no se aplica**: si Premiere aplica el out primero queda un rango invertido y descarta el
in **en silencio**.

## `editar salida` es punto de FUENTE, no una duración

Un Transparent Video entra con `entrada ≈ 3600` —los sintéticos son generadores de una hora
y el clip nace por el medio—, así que para dejarlo de 10s hay que pedir `salida: 3610`.
Pedir `salida: 10` cae **antes** del in-point: no recorta, no tira error, y el clip se queda
en su duración por defecto.

**No es sólo el Transparent Video: un PNG fijo hace lo mismo.** Nueve placas quedaron de 5
segundos —la duración por defecto de una imagen— porque el colocador pedía `entrada: 0`.

La forma correcta es **leer la `entrada` real del clip recién insertado** y sumarle la
duración. No se puede asumir 3600 para cualquier medio.

## `createSetInPointAction` además MUEVE el clip

Medido: pidiendo `entrada` y `desde` en la misma llamada, el in-point entró y el clip se fue
a donde decía la entrada. Van en DOS llamadas, primero la entrada y después la posición — el
mismo patrón que los in/out del export.

## Los vinculados: el delta, no el valor

`entrada` y `salida` son puntos adentro del MATERIAL, y el material de cada clip arranca
donde arranca. Copiarle al vinculado el mismo número absoluto le da una duración que no es
la suya. En el peor caso, cero:

```
V4  300–305s  entrada 5      ← se le pide salida 8  → 300–303s, 3s ✓
A1  300–305s  entrada 8      ← le llegaba salida 8  → 300–300s, CERO ✗
```

Y **Premiere acepta un clip de largo cero**. Ojo con la diferencia: si el pedido diera
duración **negativa**, Premiere lo ignora y el clip queda intacto. Exactamente **cero** sí lo
aplica.

Lo que comparten dos vinculados es **dónde terminan en el timeline**, no dónde terminan
adentro de su material. Así que se pasa el **delta**.

## Deducir el vínculo: exigí que el socio sea del OTRO tipo

La deducción era "mismo medio + mismo rango", sin mirar el tipo. Dos clips de VIDEO del
mismo medio en pistas distintas, con el mismo rango, eran un par vinculado — y eso no
existe: un grupo vinculado es siempre video + audio.

**El tipo se decide por la PISTA, no por `getMediaType()`**: los valores de
`Constants.MediaType` **no son primitivos** y comparados como texto dan `[object Object]`.

---

# Cosas que la API NO permite

Anotadas porque cada una se descubrió intentándola, y algunas tienen una vía alternativa.

**No hay razor.** Cortar es: leer el clip, achicar la cabeza con `createSetEndAction`, y
pegar la cola con un overwrite. Y **el overwrite no copia nada**, así que la cola nace con
Motion por defecto y **borra el escalado del clip original** si no se lo repone a mano.

**No hay verbo para agregar pistas de VIDEO** —`Sequence` sólo expone `getVideoTrack` y
`getVideoTrackCount`—, pero **CLONAR las crea**: un clon cuyo destino queda por encima de las
que hay hizo que una secuencia pasara de 6 a 8 pistas sin que nadie lo pidiera. Así que la
afirmación "la API no puede" es falsa; lo que no hay es una vía para pedirlo a propósito.
**Y tampoco hay para BORRARLAS**, así que las que aparecen quedan. Las de **audio** sí se
crean solas al pedir una fuera de rango.

**No hay `detachProxy`.** Se adjunta y no se suelta. Corolario: **no adjuntar nunca un proxy
que viva en una carpeta temporal.**

**No se pueden crear capas de ajuste**, ni cargar presets de Lumetri (`.prfpset`), ni aplicar
un `.cube` propio por ruta. Pero el efecto **sí se controla entero**: Lumetri expone 130
parámetros nombrados, y los looks de fábrica se aplican **por índice**.

**No se puede importar una transcripción por API.** `Transcript.importFromJSON` devuelve un
**cascarón**: un objeto sin propiedades propias y con el puntero interno en null. Probado con
el JSON que Premiere mismo exportó, así que el esquema es idéntico byte por byte. Las 16
combinaciones de segundo argumento contestan "Illegal Parameter type".

Pero **el pipeline SÍ cierra con UN import a mano**: JSON en el esquema de `Transcript` →
panel Text → Import → y el verbo de lectura devuelve los segmentos y las palabras con los
tiempos intactos. El único paso manual es **un** Import, no transcribir clip por clip.

**El modo de fusión (`Blend Mode`) SÍ se lee y se escribe**, y llega al render — 4 valores, 4
cuadros distintos, y al reponer vuelve el md5 exacto. Vive en el componente `Opacity`, cuyos
params son `["Opacity", "Blend Mode", "Blend Mode"]` —aparece dos veces— y es un índice
numérico.

## `copiarEfecto` NO es una copia: es la MISMA INSTANCIA

`createAppendComponentAction(comp)` con un componente de otro clip **no lo copia: lo
COMPARTE.** Medido entre dos secuencias distintas:

```
origen  Exposure      0,4
destino Exposure      0,4     (recién "copiado")
escribo 2,5 SOLO en el destino
origen  Exposure      2,5     <- cambió el ORIGEN
```

Eso **explica de golpe todo lo que parecía un éxito**: los valores "viajaron", las máscaras
internas "viajaron", los efectos de terceros "viajaron". Claro que sí — es el mismo objeto.

**Lo descubrió el usuario, no la verificación**: entró a la secuencia nueva, apagó un efecto,
y se le apagó también en la otra. **Ninguna de las pruebas lo podía encontrar**, porque todas
leían el destino después de escribir el origen, y eso da igual con una copia que con un
vínculo. La prueba que los distingue es la INVERSA —escribir en el destino y leer el
ORIGEN—.

Es una variante nueva de la verificación simétrica: no fue leer con la misma conversión con
que se escribió, fue **medir siempre en la misma dirección**. Un vínculo y una copia sólo se
distinguen mirando para el otro lado.

**Y el vínculo SOBREVIVE a cerrar y reabrir el proyecto**, así que no es un alias de sesión
sino una propiedad que Premiere guarda en el `.prproj`.

## Copiar los componentes NO es copiar el look

Ocho componentes llegaron con sus valores, el verbo informó que cada uno viajó, y el
resultado estaba **completamente roto**: naranja, borroso y oscuro.

Falta que **`Opacity` y `Blend Mode` viven en un componente que TODO clip ya tiene**, así que
no se pueden traer. Una sola capa mal compuesta destruye todo el cuadro: una capa que
funciona *al 25% y en otro modo*, copiada en Normal al 100%, simplemente tapa la imagen.

**Y la bisección es el método, no el ojo.** Apagar las cuatro y prenderlas de a una lo
encontró en una pasada, con un número por capa:

```
todas apagadas        142,6
+ base                158,8    plausible
+ la capa mala        112,5    <- -46 de un saque: es ésta
+ las otras dos       108,0
```

---

## Y `clonar` SÍ es una copia de verdad

La contracara de lo de arriba, y lo que lo vuelve utilizable.
`SequenceEditor.createCloneTrackItemAction` duplica un clip **con sus efectos, su Motion y su
recorte**, y el clon queda **independiente**. Probado por la inversa, que es la única prueba
que distingue una copia de un vínculo:

```
Scale        original 100  ->  100      clon 100  ->   42
Exposure     fuente  1,75  ->  1,75     clon 1,75 -> -3,25
```

Escribiendo en el clon, el original no se movió. Con un param intrínseco (`Motion`) y con un
efecto agregado (`Lumetri`), que también viaja.

**Lo que NO reemplaza:** clona el CLIP entero a otro lugar. Llevar un look a un clip que YA
existe sigue siendo copiar el componente, con su instancia compartida.

### La firma toma OFFSETS, no posiciones — y eso hay que esconderlo

```
origen arranca 2,52s · pedido "tick 40"   ->  el clon quedo en 42,52s
origen arranca 20s   · pedido "tick 40"   ->  el clon quedo en 60s
```

El argumento de pista **se suma** al índice de la pista de origen, así que un clon "a V4"
desde V3 aterriza en V6. Exponer eso crudo garantiza que el próximo lo ponga en otro lado.

**El verbo recibe el destino ABSOLUTO y hace la resta**, y además cuantiza al cuadro avisando
cuánto movió. Es la misma regla que otro verbo de este repo ya pagó dejando 121 de 139
marcadores entre frames: aplicarla al de al lado ANTES de que muerda es más barato que
descubrirla dos veces.

## Un medio se puede REPUNTAR a otro archivo, y el ciclo persiste

`ClipProjectItem.changeMediaFilePath` + `refreshMedia`. Medido de punta a punta sobre un
proyecto armado a propósito:

```
proyecto abierto con el medio AUSENTE   isOffline true
export en ese estado                    media 97,83
repuntado                               isOffline false
export despues                          IDENTICO al sano (media 124,338)
cerrar y reabrir                        sigue online: la reparacion PERSISTE
```

**Tres cosas que sólo aparecen midiéndolo:**

- **Un clip offline NO exporta NEGRO: exporta la placa "Media Offline"**, que dio media 97,83.
  Detectarlo preguntando "¿el cuadro es negro?" no funciona; lo dice `isOffline`.
- **Premiere relinkea SOLO** cuando el archivo se movió dentro del árbol del proyecto. Para
  conseguir un offline de verdad hubo que mandarlo afuera **y con otro nombre**. Los dos
  primeros intentos fallaron por eso y parecían un fallo del método.
- **El archivo destino tiene que existir, y eso lo comprueba el lado que ve el DISCO.** El
  panel no lo ve. Repuntar a una ruta ausente deja el medio offline y Premiere recién lo avisa
  al reproducir, que se lee como un problema del archivo original.

Y **no pasa por una transacción, así que no hay Cmd+Z**: se desanda repuntando a la ruta
anterior, que por eso el verbo informa.

## El cartel de guardar BLOQUEA el Cmd+Q — y el panel sigue contestando

Esto es un modo de fallo del ENTORNO, no de la API, y es de los que más caro salen porque no
se nota.

Cerrar Premiere con un macro es lo que hace automatizable recargar el plugin. Con **dos
proyectos abiertos**, el Cmd+Q le pide guardar al que NO tiene foco, sale su cartel, y el
cartel traba el cierre. Hasta ahí es un cuelgue.

**Lo grave es que EL PANEL SIGUE LATIENDO Y CONTESTANDO con el modal en pantalla.** Medido: el
verbo de estado respondió normal, con su resumen completo. Así que desde el otro lado no se
nota nada y se sigue trabajando sobre un Premiere a medio cerrar, con el proyecto en el limbo.
Esa sesión terminó borrando la carpeta de un proyecto que todavía estaba abierto.

**Y el cartel puede estar en OTRO MONITOR.** `screencapture -x` captura UNA pantalla; para
verlas todas hay que darle un nombre por pantalla.

### Informar no alcanza: hay que TRABAR

La primera versión del arreglo guardaba todos los proyectos antes de cerrar y, si igual
fallaba, lo informaba. **El informe se lee y se sigue**, que es literalmente lo que había
pasado. Así que ahora un cierre que no termina **deja una marca y el transporte REBOTA TODA
LLAMADA** hasta que alguien mire la pantalla y la levante a mano.

Va en el **transporte** —no en la herramienta— porque es el único punto por el que pasan los
dos caminos: las herramientas del repo llaman directo y saltean la capa MCP.

### Y el arreglo produjo el modal que existía para evitar

Pedía "guardá todos" y **después** cerraba los proyectos huérfanos. Pero **un proyecto cuyo
archivo fue borrado sigue teniendo RUTA**, así que entraba en el guardado y Premiere abrió:

```
Project Modified — The project file has been modified since last save. Do you wish to continue?
```

El chequeo miraba si la ruta estaba **vacía**, no si el archivo **existía**. Peor: el
comentario de esa misma función decía que el veredicto lo daba el lado que ve el disco, y no
estaba implementado — **un comentario que describe la intención en vez del código**.

El arreglo es el ORDEN, y la firma lo hace cumplir: el parámetro dejó de ser un booleano y
pasó a ser **la lista de rutas** que arma el lado que ve el disco. El panel ya no puede
decidirlo, así que tampoco puede equivocarse.

# Lo que el `.prproj` tiene y la API no expone

Es XML gzippeado. Dos cosas se leyeron de ahí porque no hay verbo:

**Los marcadores del MEDIO** (los que pone la detección de escenas) — el verbo de marcadores
lee los de la SECUENCIA e informaba "no tiene marcadores" con 145 puestos:

```xml
<Marker><DVAMarker>{"DVAMarker":{"mStartTime":{"ticks":877066444800000},...
```

Ticks divididos por 254.016.000.000 y quedan los segundos. Cotejados contra los detectados
por ffmpeg: **los mismos 145, diferencia 0 ms** — dos métodos independientes, que es la única
confirmación que vale.

**Las transiciones**, que por API se pueden ver pero no hay verbo (`clips` pide sólo
`TrackItemType.CLIP`, clavado). **Y en el XML NO cuelgan de la pista**: cuelgan de cada clip,
como `HeadTransition` / `TailTransition`. Recorrer los `TrackItems` de cada pista devuelve
**cero** en una secuencia que tiene 39. Una transición es cola de un clip y cabeza del
siguiente, así que **hay que deduplicar por `ObjectID`**.

**El punto de corte es `Start + Alignment`, y la alineación NO se puede asumir.** En una sola
secuencia aparecieron las tres: centradas, una que arranca 6 cuadros antes del corte y una
que **termina** en el corte. Suponer "centrado" habría dejado dos de seis corridas ~1,7s.

## Tres falsos negativos el mismo día, todos por adivinar el nombre del campo

Es lo que más vale de esta sección, porque el modo de fallo es el mismo las tres veces:
**escribí un lector, no encontró nada, y estuve a punto de informar que el trabajo del editor
no estaba.**

```
transiciones   busqué en TrackItems      -> "0 transiciones" con 39 puestas
clip muteado   busqué <Disabled>         -> "ninguno apagado", el campo es <IsMuted>
efectos del    resolví un nivel de menos -> "SIN EFECTOS" en los 8, con el compresor
master                                      puesto
```

Los tres se veían igual desde afuera: un lector nuevo devolviendo vacío. Y **un vacío se lee
como "no está" cuando en realidad es "no lo encontré"**.

**Lo que los separó fue un CONTROL, no mirar mejor el código.** Leer el mismo campo donde se
SABE que el efecto no está: las secuencias intactas dieron **2 componentes** y las tocadas
**3**. Recién ahí el tercero significa algo.

**La regla operativa: un lector nuevo sobre el `.prproj` no informa "no hay" hasta haber
pasado un control positivo.** El daño de equivocarse acá no es un número mal: es decirle al
editor que su trabajo no entró.

---

## A otra velocidad, la entrada de la API va en TIEMPO DE CLIP: fuente ÷ velocidad (2026-10-20)

No se sabía si `getInPoint`, a otra velocidad que 1x, devuelve el punto de fuente o uno escalado, y dos partes del
bridge suponían cosas distintas. Se midió con el editor, que puso la velocidad a mano —la API no la escribe—, y con
la verdad de AFUERA: un material de prueba con el timecode y el número de cuadro quemados, y un `frame` que dice qué
segundo de la fuente se ve.

```
el mismo medio dos veces, 25 fps
  al 200%, 0–4 s      el cuadro muestra la fuente 6      getInPoint 3      → fuente = API × 2
  al 50%, 20–28 s     el cuadro muestra la fuente 2      getInPoint 4      → fuente = API × 0,5
  al 50%: entrada 5 a la API        el cuadro muestra 2,48 (5 × 0,5, al cuadro) y el clip pasó de 20 a 21 s
  al 200%: entrada 7 a la API       el clip quedó de LARGO CERO: la fuente 14 era su salida
```

**La entrada de la API va en tiempo de clip**, y el arranque se corre lo mismo que ella, sin dividir por la
velocidad. Lo demás del bridge la tomaba como fuente: `editar` pasaba la fuente cruda y dejó un clip de largo cero
sin un aviso —Premiere lo acepta y el clip deja de verse—; `clips` y `radiografia` daban la entrada de la API como
fuente; `revisar` contaba esos pares como sin medir, a propósito; y `transicion` restaba una fuente a una entrada en
tiempo de clip.

Ahora `editar` divide `entrada` y `salida` por la velocidad antes de escribir, informa en fuente, mira el orden con
el corrimiento real y rebota un largo cero o de menos de un cuadro, a cualquier velocidad. Invertido o sin poder leer
la velocidad, rebota: no está medido. `clips` y `radiografia` informan en fuente, `revisar` mide las repeticiones en
fuente con la velocidad de cada clip, y `transicion` no calcula el handle de un clip a otra velocidad. Verificado con
el cuadro: una entrada de 7 a un clip al 200% muestra 6,96 en su primer cuadro, y un clon pegado se marca como
material repetido, que es lo cierto. `test.js` ejecuta `editar` con una API de mentira que recorta en tiempo de clip.

Lo que queda sin medir: la SALIDA de la API a otra velocidad —se supone igual, y la salida de `editar` verificada con
el cuadro lo respalda, pero `getOutPoint` no se leyó—, los clips invertidos y la velocidad variable, que la API no
expone.

## `resolucion` dejaba la secuencia en 0x0, y lo que el cambio de tamaño no decía (2026-11-16)

El cambio de tamaño probaba cuatro formas del rectángulo en fila. Con Premiere recién abierto, la primera —la
única que anda— devolvió true y la relectura dio el tamaño viejo; siguió con las otras tres, y las tres dejaron
la secuencia en **0x0**, con un error. Ahora hay una sola forma, se relee hasta tres veces, espaciado, y si no
quedó se repite UNA vez la misma. Medido tras dos reinicios: el fallo se repitió —tres relecturas con el tamaño
viejo— y el segundo intento entró. No era una lectura adelantada: es una escritura que Premiere acepta y no
aplica, 2 de 3 veces en esa condición.

Y `resolucion`, cuando el tamaño cambia, cuenta y nombra las capas de ajuste, que quedan del tamaño viejo y
corrigen sólo esa franja, y avisa de los clips con «Scale to Frame Size», que Premiere reajusta al cuadro nuevo.
Esa casilla y la interpolación de tiempo (Optical Flow) no se leen ni se fijan por clip: reflejados los 71
objetos del módulo, lo único con «interpolation» es lo de los keyframes, y de la casilla sólo hay una acción del
MEDIO que la prende. En el `.prproj`, `<TimeInterpolationType>2</…>` adentro del `<VideoClip>` es Optical Flow.

## `insertar` con `sinAudio`: la misma función que las capas (2026-11-16)

Un video con audio puesto encima de un plano dejaba su audio en la pista espejo, y había que sacarlo con `borrar`
contra su tope. El sacado de las capas de `armarSecuencia` pasó tal cual a `sacarAudioDelSumidero`, y lo llaman
los dos. En `insertar`, `sinAudio: true` rebota con `pistaAudio`, mira el tope de borrados ANTES de pegar, pega el
audio en la pista después de la última con algo, y lo saca sólo si el video entró: dos Cmd+Z. Medido con un video
con audio, uno sin, un multicanal de seis streams, los dos rebotes y un audio solo, que queda sin sacar y lo dice.

## Medios sin uso: se leen de Premiere, por tandas (2026-11-16)

La API no expone el uso de un medio, pero sí `getProjectItem()` en cada clip y `getId()` en cada ítem, y los ids
coinciden —medido, 36 de 36—. `usoDeMedios` sólo lee y contesta por tandas; `premiere_sin_uso` une las tandas y
resta, y rebota si no puede comparar los ids: un falso «sin uso» termina en un medio borrado. No ve lo que sólo
es fuente de un clip fusionado, y lo avisa siempre. No se midió en un proyecto pesado, y el verbo que SACA medios
no se construyó: es destructivo y falta medir qué hace con uno en uso.

**Con subclips (2026-11-19).** Un subclip en el timeline se reconoce como en uso, pero su FUENTE seguía figurando
sin uso: son dos ítems del panel y lo único que los une es la ruta del archivo. Sacar ese ítem del proyecto no
rompe el subclip; borrar el archivo sí. `usoDeMedios` trae ahora la ruta de cada hoja y `premiere_sin_uso` aparta
en `comparteArchivo` lo que no está en ninguna secuencia pero comparte archivo con algo que sí, nombrando con
quién; cubre también un archivo importado dos veces. Las rutas se comparan en NFC. La primera versión emparejó dos
capas de ajuste distintas: un sintético no trae ruta sino un código, el mismo en todas, así que sólo cuenta lo que
es una ruta de verdad.

**Con multicámara (2026-11-19), por los dos caminos.** Anidando una secuencia y habilitando Multi-Camera no hay
nada especial: es una secuencia común. Con «Create Multi-Camera Source Sequence» sobre dos medios del bin, Premiere
crea un ítem que para `isSequence` es una secuencia y NO está en `getSequences()`: nadie lo recorría y sus cámaras
figuraban sin uso. Se llega por `ClipProjectItem.getSequence()`: `usoDeMedios` tiene un modo `deItem` que recorre
una secuencia desde su ítem del panel, y `premiere_sin_uso` lo pide para cada secuencia del panel que las tandas
no trajeron. La que no se deja recorrer se nombra (`sinRecorrer`) y vuelve dudoso el resultado.

## `bins` contaba como movidos los que ya estaban (2026-11-19)

Pidiendo varios medios con algunos ya en el bin decía «movidos 3 de 3»: `moverABin` devuelve lo que QUEDÓ adentro
y el resumen lo leía como lo que se movió. Ahora dice cuántos no hubo que mover y los descuenta: «movidos 1 de 2
pedidos (1 ya estaba)».

## El audio de una capa `sinAudio` recortada quedaba sonando (2026-11-19)

Lo reportó una sesión de uso: capas seguidas con `sinAudio`, una con el arranque fuera de la grilla. Entró con un
cuadro de más, la siguiente la recortó, y su audio —en OTRA pista de las propias— siguió entero. El emparejador
compara el mismo rango: 42 cuadros de video contra 43 de audio no coinciden, y la capa se contó como «sin audio
que sacar», igual que las que de verdad no lo traen. El audio crudo salió en el export.

Reproducirlo pidió el caso justo: con tiempos pedidos que no se solapan, los dos audios comparten pista, el
overwrite los recorta igual que al video y siguen coincidiendo. Hace falta que los tiempos PEDIDOS se pisen —2,70 +
1,02 contra 3,70—: ahí cada audio va a su pista y el de la primera queda sin tocar.

El arreglo, para las capas y para `insertar`: lo que queda sin socio se busca en las pistas propias, por el MISMO
medio y por el arranque y el fin donde la capa se PUSO, antes del recorte; sale con los demás, en la misma
transacción. Lo que hay en su tramo y no se puede atribuir se dice —«AUDIO SIN SACAR, SONANDO»— en vez de contarlo
como sin audio. Medido antes y después: de 7 clips sacados con uno sonando, a 8 y las pistas vacías; sin recorte
no cambia nada. El aviso de lo no atribuido no se pudo provocar en vivo: lo cubre sólo `test.js`.

## El subclip de un medio sin audio, o sin video (2026-11-19)

Estaba escrito que `createSubClipAction` toma cuatro argumentos y que el subclip de un WAV no entra. Las dos cosas
eran la misma: se había probado la firma de ExtendScript, con `takeVideo` y `takeAudio` como argumentos SUELTOS,
dio «Illegal Parameter type», y se concluyó que no había cómo elegir streams.

Un 2×2 con el mismo material —con y sin audio, de un archivo real y de uno generado— separó la causa: con audio
entra, sin audio no. Y la documentación de Adobe da la firma: el quinto argumento es un OBJETO,
`{ takeVideo?, takeAudio? }`, con los dos en `true` por defecto. Pedir los dos a un medio al que le falta uno
committea y no crea nada, sin error.

`subclip` acepta `tomar` (`ambos`, `video`, `audio`). Sin él prueba con los dos y después con el que haya, y cuenta
los Cmd+Z de cada intento; con `tomar` va esa forma sola. Medido en cinco casos y de afuera: puestos en una
secuencia, los de sólo video ocupan la pista de video y nada en audio, y los de sólo audio al revés.

Una firma que da «Illegal Parameter type» no prueba que la capacidad no exista: antes de escribir «no se puede»,
la documentación.

## `transicion`: la cola del último clip, y el reintento (2026-12-02)

**Por `segundos`, la cola del último clip no era un corte**: rebotaba, y por `indice` + `alInicio: false` andaba. Una
línea la excluía de antes de que se midiera qué arma Premiere sin vecino —un fundido de UN lado, ENTERO, terminando
en el corte—. Se sacó la exclusión y el error nombra la cola junto con los cortes. Medido de afuera: un fundido de
1 s pedido en la cola, y el alfa del cuadro da entero un segundo y medio antes, la mitad a mitad de camino y cero al
final. El arranque de la pista sigue afuera: un fundido desde 0 no se midió.

**«The script object is no longer valid» sin agregar nada**, a veces, recién creada la secuencia. Si tira eso y el
conteo de transiciones NO se movió, espera 3 s, relee el clip por sus bordes y reintenta UNA vez: con el conteo como
condición no puede quedar doble. Cuenta las transacciones en las que entró y el resumen dice los Cmd+Z. No se pudo
provocar a pedido: el camino lo cubre `test.js`.

## El primer export de la sesión y el cartel de Media pending (2026-12-02)

Tras reiniciar Premiere, el primer `exportar` en modo `ya` salió con el cartel amarillo de Media pending sobre un
título ProRes 4444 —3 de 21 exports, siempre el primero—, con el archivo válido y el verbo diciendo «confirmado en
disco». Con un `frame` sobre el título antes, el reexport salió limpio.

**No se reprodujo**: con un ProRes 4444 de 8 s con alfa, dos reinicios y export a los 4 s de abrir, los dos limpios.
Y el `frame` previo no está probado como cura: el reexport limpio ya no era el primero de la sesión. Por eso NO hay
calentamiento automático: sería una cura sin medir. El verbo AVISA: el primer export de la sesión sin ningún `frame`
antes lo dice (`primerExportSinFrame`), y aclara que confirmar el archivo no es confirmar la imagen.

El primer fixture de la prueba salió transparente entero —`drawbox` sin `replace=1` no escribe el alfa—, y un export
sin título se pudo leer como el bug en otra forma: se midió el alfa del archivo antes de concluir.

## El handle y el timecode del medio (2026-12-08)

`transicion` avisó «EL HANDLE NO DA, el clip que ENTRA tiene −655 s» sobre un fundido que entró entero, con material
de cámara. La cuenta restaba `media.getStart()` a `getInPoint()`, y son dos relojes: el in-point va desde 0 en el
medio, y `getStart` es el TIMECODE de arranque del archivo. Con un medio que arranca en 0 —el único con el que se
había medido— las dos cuentas coinciden.

Fallaba en las dos direcciones, y la callada era la peor: el clip que ENTRA daba un handle negativo y avisaba siempre;
el que SALE sumaba el timecode y no avisaba NUNCA. Reproducido con un video común al que se le puso
`-timecode 00:13:29:09` con ffmpeg: entrada 2 s, arranque 809,36 s, y −801 s de «handle» con 8 s de sobra. Ahora el
timecode se informa y no entra en ninguna cuenta. Medido contra el `.prproj`: con sobra no avisa, y con 0,2 s de un
lado avisa de ese lado, de los dos. `test.js` ejecuta la cuenta con un medio de mentira que arranca en 809 s.

## Premiere trunca cada lado del fundido (2026-12-08)

4,60 s con alineación 0,487 quedaban de 4,58 s. Medido en el `.prproj`, a 25 fps, con la fracción cruda:

```
1 s    0,5      12 + 13   25 cuadros    el único que queda entero
1 s    0,508    12 + 12   24
4,6 s  0,487    56 + 58   114 y no 115
1 s    0,3       7 + 17   24
```

Premiere trunca al cuadro lo de antes del corte y lo de después por separado. Llevar la alineación a `k/N` NO lo
arregla —7/25, 13/25, 56/115 y 24/49 volvieron a perder el cuadro—: su cuenta no cae en el entero. Lo que sí: pedir
UN CUADRO DE MÁS y apuntar al MEDIO cuadro, `(k + 0,5) / (N + 1)`, que deja `k` antes y `N − k` después con medio
cuadro de margen. Medido con el verbo: 13 + 12, 56 + 59, 7 + 18 y 12 + 13.

Sólo con clip de los dos lados: con hueco Premiere ignora la alineación y pone el fundido entero, y ahí el cuadro de
más quedaría de más. El resumen dice el reparto. Está medido en 26.5 y a 25 fps: si una versión deja de truncar, un
fundido con vecino sale un cuadro más largo, y es lo primero a medir de nuevo al cambiar de versión.

## `editar` se llevaba un fundido sin decirlo (2026-12-08)

Recortar la salida del clip que sale se lleva la transición de ese corte, y `editar` no la nombraba. Ahora cuenta
las transiciones de cada pista antes y después de su transacción y lo dice. Medido con un fundido de 1 s: recortar
el borde que TOCA el fundido lo saca aunque sea un cuadro; el otro borde, alejar el clip vecino y apagar no cambian
la cuenta. Si el Cmd+Z del recorte lo repone no se midió.

Y del banco de pruebas: un cartel de Link Media traba el cierre de Premiere, y el panel sigue contestando con el
cartel puesto. Salió por medios de otro trabajo importados al proyecto de prueba, que después se archivó. Se saca
con Offline All y guardando.

## Sacar medios del proyecto (2026-12-08)

**Lo que hace la API**, medido con `FolderItem.createRemoveItemAction(item)`:

```
un medio suelto, sin uso         sale del panel; el archivo queda en el disco
un medio EN USO                  SALE IGUAL, y Premiere le BORRA los clips del timeline, sin avisar:
                                 la secuencia pasó de 4 clips a 2, con un hueco de 0 a 3 s
el Cmd+Z de cada uno             repone el ítem en su bin y, si los había borrado, los clips en su lugar
subclips, medios OFFLINE         salen como cualquiera
16 ítems                         dos transacciones (10 + 6), dos Cmd+Z
```

Premiere no protege nada: lo único entre un nombre mal escrito y un timeline con huecos es la decisión de qué está
en uso. `revisar` sobre la secuencia rota contestó «sin problemas»: un hueco al principio no es un error para él.

**Cómo está repartido.** El verbo del panel, `sacarMedios`, saca IDS y no decide nada: de a `TOPE_LOTE` por
transacción, rebota bins y secuencias, y relee el árbol por id. La decisión vive en `sacarMediosDe`
(`server/sin_uso.js`), que es lo que llama `premiere_sacar_medios`: corre la lectura de `premiere_sin_uso` y rebota
ENTERA, sin sacar ninguno, si un medio está en uso —aunque sea una de varias copias con ese nombre—, si un nombre
no existe o es parcial, si la lectura quedó dudosa, o si el proyecto tiene clips fusionados. Los nombres son
EXACTOS, con mayúsculas y extensión.

**El sello.** El panel no puede repetir la lectura de uso sin barrer el proyecto en una llamada, así que exige
`tx`: las transacciones de la sesión que devolvió `usoDeMedios` al leer. Si el bridge escribió algo en el medio,
rebota. Lo que NO ve es lo que el editor haga a mano en esos segundos: no se opera con el editor trabajando.

**Sin medir**: un proyecto pesado, y los clips fusionados, que hacen rebotar la llamada entera.

## La velocidad de un clip no se escribe por la API (2026-12-11)

**Reflejado en 26.5 sin llamar a nada.** `VideoClipTrackItem` (31 nombres) y `AudioClipTrackItem` (29) sólo tienen
`getSpeed` e `isSpeedReversed`; `SequenceEditor` (16), nada; en los 71 nombres del módulo ninguno dice speed, remap,
stretch ni retime. Y Time Remapping no está en la cadena de componentes: un video trae Opacity y Motion, su audio
Volume y Channel Volume, a 1x y también al 50 % —dos casos—. **Sin medir:** un clip con keyframes de Time Remapping
puestos a mano.

Lo único que la cambia es el diálogo Clip > Speed/Duration, que es interfaz: `herramientas/velocidad.js` lo maneja
con Keyboard Maestro. Una primera versión, con el atajo del diálogo y Shift+3 para enfocar, tenía dos agujeros
medidos:

- **Dejaba el audio vinculado afuera.** `seleccionar` tomaba UN clip, así que el diálogo puso el video al 50 %
  (0–16 s) y dejó su audio a 1x (0–8 s), y el resultado se informaba como bueno. `seleccionar` acepta ahora
  `vinculados: true`, que suma los socios de `sociosDe` y rebota sin seleccionar si no se pueden deducir; la
  herramienta exige que TODO el plano quede a la velocidad pedida.
- **Shift+3 no enfoca, alterna.** Con el Timeline ya enfocado pasa a la secuencia siguiente, y con dos proyectos
  abiertos saltó de proyecto: el porcentaje cayó en un clip de otro trabajo. El foco va por menú
  —Window > Timelines > la secuencia— y el diálogo también, con la acción de menú de Keyboard Maestro dirigida a
  Premiere. Y no se tipea nada si la ventana del diálogo no apareció.

**Medido** releyendo `clips` —la escritura es de la interfaz y la lectura de la API, así que no se confirma sola—:
desde el video al 50 %, desde el audio al 200 % con el Timeline ya enfocado, y de vuelta al 100 %. `--solo-clip` sobre un
clip con audio lo dejó afuera, que es lo que promete.

**Las guardas, por mutación.** `cambiarVelocidad` recibe por parámetro todo lo que toca el mundo, y `test.js` la corre
con uno de mentira mirando QUÉ SALIÓ, no si tiró: diez guardas rotas a propósito, las diez mordieron. En vivo siguen
sin dispararse la de dos proyectos y la del diálogo ausente: lo probado es que, si se dan, no sale ninguna tecla.

**Un cartel que acepta Escape se cierra sin macro**: una encuesta de Adobe trabó el arranque en «Initialization…»
—el panel latía, sin proyecto—. Se vio capturando sólo las ventanas de Premiere y se cerró con una tecla Escape
dirigida a Premiere por `do script` de Keyboard Maestro, sin traerlo al frente.

**`--reiniciar` exige que el PROYECTO haya vuelto, no sólo el panel** (2026-12-11). El panel carga con Premiere, no con
el proyecto: con esa encuesta latía sin ninguno abierto, y el chequeo del cartel mira la ventana del FRENTE, que con
otra app adelante no se puede mirar. `recargar.js` le pregunta al panel hasta 180 s —corta apenas aparece— y compara
las rutas normalizadas. En vivo se midió el caso bueno; el malo no se provoca a pedido, y lo cubren tres mutaciones.

## Un medio reescrito en la misma ruta, en la misma sesión de Premiere (2026-12-11)

De dos reportes de uso: un `exportar` `ya` que no volvía, con Premiere en 74 GB y el panel Events sustituyendo
cuadros e insertando negro, después de regenerar una capa ProRes 4444 con el MISMO nombre y reimportarla; y 105 GB
en una máquina de 32 a mitad de una tanda de exports, también con capas reescritas.

**Medido con la verdad de afuera** —el cuadro del MP4 exportado, medido con ffmpeg contra el de la fuente—. El
ciclo: generar un .mov, `importar`, `armarSecuencia`, `exportar`; `borrarSecuencia`, `sacar_medios`; regenerarlo en
la misma ruta; `importar`, `armarSecuencia`, `exportar`. Todo sin reiniciar Premiere.

```
ProRes 4444, v2 con OTRO largo               NEGRO entero; `frame` también negro
los MISMOS bytes de v2, con otro nombre      bien
la misma secuencia, tras reiniciar Premiere  bien
ProRes 4444 y 422, con el MISMO largo        MEZCLA: un cuadro del archivo nuevo y los demás del VIEJO
ProRes 4444, mismo largo, otra corrida       bien
.mov H.264, .mp4 H.264, .png                 bien, UNA corrida cada uno
```

En todos, los tres verbos contestaron bien, con «confirmado en disco». Es intermitente —3 de 4 con ProRes— y una
corrida buena de los otros formatos no los da por seguros. La memoria acompaña: el export de 4 s con el medio
reescrito llevó a Premiere de 3,1 a 7,2 GB; el control con nombre nuevo no la movió. No se reprodujo el export
trabado: salió rápido y mal, que es peor porque no avisa.

**Lo que hace el transporte**, que es el que ve el disco y los procesos: anota cada ruta importada, con fecha y
tamaño, atada a la sesión de Premiere —su pid y su hora de arranque—. Un .mov que vuelve cambiado en la misma
sesión REBOTA; otros formatos AVISAN y piden mirar un `frame`. Lo que Premiere leyó al ABRIR el proyecto no pasó por
`importar`: se sospecha si el archivo nació antes de que arrancara Premiere y cambió después, y sólo se avisa. Y
`estado` y `exportar` dicen cuántos GB ocupa Premiere (`footprint`, tope de 3 s), sin umbral.

**Sin medir:** `relink` y `proxy` apuntando a un archivo reescrito, un archivo reemplazado en disco SIN
reimportarlo, cuánto tarda `footprint` con decenas de GB, y por qué a veces sale bien.
