/**
 * Los verbos del bridge: lo único que toca la API de Premiere.
 *
 * Regla de la casa, heredada de pelearse con esta API: **cada verbo devuelve qué
 * encontró, no si salió bien.** La API falla en silencio —devuelve éxito y no
 * hace nada, o hace otra cosa— así que un `ok: true` no es evidencia de nada.
 * Lo que sirve es un efecto observable: cuántos keyframes había antes y cuántos
 * después, qué clip se leyó, qué params expuso el componente.
 *
 * La contracara: los errores dicen QUÉ SE ENCONTRÓ, no qué faltaba. "El Motion
 * no expuso Scale, tiene: Position, Rotation…" se diagnostica; "no se pudo
 * aplicar" no.
 */

/* global ppro, uxp */

const ppro = require("premierepro");
const uxp = require("uxp");

/**
 * El tipo de exportador de un preset, leído del .epr (2026-09-29). `<ExporterFileType>` es un fourcc
 * en decimal —1299148630 es "MooV" (QuickTime), 1211250228 "H264", 1347246150 "PMXF" (MXF)— y es el
 * mismo número que forma la segunda mitad del nombre de las carpetas de presets de sistema
 * (…_4D6F6F56, …_48323634, …_504D5846). Se lee del archivo y no de la ruta: una copia del preset con
 * ID propio vive en cualquier carpeta y con cualquier nombre, pero conserva el tipo. Si no se puede
 * leer, lo dice en `error` en vez de adivinar.
 */
async function tipoDePreset(ruta) {
  try {
    const entry = await uxp.storage.localFileSystem.getEntryWithUrl("file:" + ruta);
    const txt = String(await entry.read());
    const m = /<ExporterFileType>\s*(\d+)\s*</.exec(txt);
    if (!m) return { fourcc: null, numero: null, error: "el .epr no tiene <ExporterFileType>" };
    const n = Number(m[1]);
    const fourcc = [24, 16, 8, 0].map((s) => String.fromCharCode((n >>> s) & 255)).join("");
    return { fourcc: fourcc, numero: n, error: null };
  } catch (e) {
    return { fourcc: null, numero: null, error: e && e.message ? e.message : String(e) };
  }
}

/*
 * EL ESTADO DE LA COLA DE MEDIA ENCODER (2026-10-01, un reporte de uso). `startBatchEncode` no ARRANCA la cola:
 * hace lo que su botón de play, que con la cola corriendo la PAUSA y con la cola en pausa la reanuda.
 * `exportar` lo pedía cuatro veces en 16 s, convencido de que repetirlo era inofensivo, y en un proyecto real dejó la
 * cola en PAUSA con los dos exports adentro —y de paso reanudó un minuto el export de otro proyecto que el
 * editor había pausado—.
 *
 * La API no dice en qué estado está la cola, y de los eventos del EncoderManager no llega ninguno —medido—.
 * Lo dice el log de Media Encoder: una línea «Queue Started», «Resumed», «Paused» o «Stopped»
 * por cada cambio. Medido sobre el log de esta máquina, 1.274 archivos: al terminar escribe «File
 * Successfully Encoded» y después «Queue Stopped»; «Paused» sale de una pausa de verdad; y «Resumed» seguido
 * de «Stopped» es un arranque sin nada listo.
 */
const ESTADO_COLA_AME = { Started: "corriendo", Resumed: "corriendo", Paused: "pausada", Stopped: "parada" };

/** Dónde está el log de Media Encoder: en la carpeta de versión más nueva que lo tenga. */
async function rutaLogAME() {
  const fsl = uxp.storage.localFileSystem;
  let casa = null;
  try { casa = String(require("os").homedir() || "") || null; } catch (e) { casa = null; }
  if (!casa) {
    // Respaldo: la casa sale de la ruta del propio plugin, que vive adentro de ~/Library.
    try {
      const m = /^(\/Users\/[^/]+)\//.exec(String((await fsl.getPluginFolder()).nativePath));
      casa = m ? m[1] : null;
    } catch (e) { casa = null; }
  }
  if (!casa) return { ruta: null, error: "no se pudo saber cuál es la carpeta del usuario" };
  const base = casa + "/Documents/Adobe/Adobe Media Encoder";
  let entradas = null;
  try { entradas = await (await fsl.getEntryWithUrl("file:" + base)).getEntries(); }
  catch (e) { return { ruta: null, error: `no se pudo leer "${base}"` }; }
  const partes = (v) => v.split(".").map(Number);
  const versiones = entradas.filter((x) => x && x.isFolder && /^\d+(\.\d+)*$/.test(String(x.name))).map((x) => String(x.name))
    .sort((a, b) => {
      const x = partes(a), y = partes(b);
      for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (y[i] || 0) - (x[i] || 0); if (d) return d; }
      return 0;
    });
  for (const v of versiones) {
    const ruta = `${base}/${v}/AMEEncodingLog.txt`;
    try { await fsl.getEntryWithUrl("file:" + ruta); return { ruta: ruta, error: null }; } catch (e) { /* la versión anterior */ }
  }
  return { ruta: null, error: `no hay un AMEEncodingLog.txt en "${base}"` };
}

/*
 * Los cambios de estado de la cola que tiene el log. Con `desde` —un largo en bytes de una lectura anterior—,
 * sólo los que se escribieron DESPUÉS: así se sabe si un pedido hizo algo sin comparar con el reloj de AME,
 * que escribe la hora en su formato. Sin `desde`, el último. El log es UTF-16LE con BOM —medido—, y se
 * decodifica a mano y sólo lo que hace falta: TextDecoder no está garantizado en UXP, y el archivo pesa 1,5 MB.
 */
async function leerLogAME(ruta, desde) {
  try {
    const entry = await uxp.storage.localFileSystem.getEntryWithUrl("file:" + ruta);
    const bytes = new Uint8Array(await entry.read({ format: uxp.storage.formats.binary }));
    const largo = bytes.length;
    if (typeof desde === "number" && largo < desde) {
      return { ok: false, largo: largo, error: "el log se ACHICÓ: Media Encoder lo empezó de nuevo" };
    }
    const utf16 = largo >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
    const texto = (inicio) => {
      let i = Math.max(utf16 ? 2 : 0, inicio);
      if (utf16 && i % 2) i++;
      const trozos = [];
      for (let k = i; k < largo; k += 16384) {
        const fin = Math.min(largo, k + 16384), codigos = [];
        if (utf16) for (let j = k; j + 1 < fin; j += 2) codigos.push(bytes[j] | (bytes[j + 1] << 8));
        else for (let j = k; j < fin; j++) codigos.push(bytes[j]);
        trozos.push(String.fromCharCode.apply(null, codigos));
      }
      return trozos.join("");
    };
    const estados = (t) => {
      const r = [], re = /(\d\d\/\d\d\/\d{4} \d\d:\d\d:\d\d [AP]M) : Queue (Started|Resumed|Paused|Stopped)/g;
      let m;
      while ((m = re.exec(t))) r.push({ hora: m[1], que: m[2], estado: ESTADO_COLA_AME[m[2]] });
      return r;
    };
    if (typeof desde === "number") return { ok: true, largo: largo, nuevos: estados(texto(desde)) };
    // El último: primero en la cola del archivo, y si ahí no hay ninguno, en el archivo entero.
    let todos = estados(texto(largo - 65536));
    if (!todos.length) todos = estados(texto(0));
    return { ok: true, largo: largo, ultimo: todos.length ? todos[todos.length - 1] : null };
  } catch (e) {
    return { ok: false, largo: null, error: e && e.message ? e.message : String(e) };
  }
}

/** Lo que `exportar` dice de la cola de Media Encoder, desde lo que registró su log. */
function textoDeCola(a) {
  const viejo = a.logViejo
    ? ` · Media Encoder estaba CERRADO, así que el «Queue ${a.logViejo.que}» de las ${a.logViejo.hora} en su log era de una ` +
      "sesión anterior y no contó"
    : "";
  return viejo + textoDeColaSegunLog(a);
}

function textoDeColaSegunLog(a) {
  const n = a.intentos.length;
  const ant = a.antes && typeof a.antes === "object" ? a.antes : null;
  const ult = a.nuevos && a.nuevos.length ? a.nuevos[a.nuevos.length - 1] : null;
  /* «Según el log», y no «la cola corre»: el log no registra cuándo se abre o se cierra Media Encoder, así que
     con AME cerrado su última línea es de la sesión anterior (chequeo del 2026-10-01). Con AME abierto —lo
     dice el transporte, en `ameAbierto`— el log está al día y la duda sobra. */
  if (a.decision === "corriendo") {
    return ` · según el log de Media Encoder la cola CORRE («Queue ${ant.que}» ${ant.hora}): NO se pidió arrancarla —con la ` +
      "cola andando, el pedido la PAUSA— y el ítem entra a su turno" +
      (a.ameAbierto === true ? "" : ". No se pudo ver si Media Encoder estaba abierto: si la cola no está corriendo, arrancala a mano");
  }
  if (a.decision === "pausada") {
    return ` · según el log de Media Encoder la cola está EN PAUSA («Queue Paused» ${ant.hora}): NO se pidió arrancarla ` +
      "—reanudaría también lo que alguien pausó—. El ítem quedó encolado: arrancala a mano en Media Encoder";
  }
  if (typeof a.antes === "string" && /^ilegible/.test(a.antes)) {
    return ` · no se pudo leer el log de Media Encoder (${a.log}): se pidió arrancar la cola UNA vez, sin poder ver si ` +
      `arrancó${a.error ? ` (${a.error})` : ""}. Mirala en Media Encoder`;
  }
  if (a.nuevos === null) return ` · se pidió arrancar la cola ${n} vez/veces y el log de Media Encoder no se pudo releer: mirala`;
  const arranco = a.nuevos.filter((x) => x.que === "Started");
  if (arranco.length) {
    const primero = arranco[0], tras = a.nuevos.slice(a.nuevos.lastIndexOf(arranco[arranco.length - 1]) + 1);
    const paro = tras.find((x) => x.que === "Stopped"), pauso = tras.find((x) => x.que === "Paused");
    return ` · cola ARRANCADA: Media Encoder registró «Queue Started» a las ${primero.hora}, tras ${n} pedido(s)` +
      (pauso ? ` · OJO: después quedó EN PAUSA (${pauso.hora}): reanudala a mano` : "") +
      (paro && !pauso ? ` · y ya volvió a pararse a las ${paro.hora}: terminó o se canceló, medí el archivo` : "");
  }
  if (a.nuevos.length && a.nuevos.every((x) => x.que === "Resumed" || x.que === "Stopped")) {
    return ` · Media Encoder contestó ${a.nuevos.filter((x) => x.que === "Resumed").length} vez/veces que no había nada listo ` +
      `(«Queue Resumed» y enseguida «Stopped»), en ${n} pedido(s): el ítem NO arrancó. Arrancalo a mano en Media Encoder`;
  }
  if (ult) {
    return ` · OJO: tras ${n} pedido(s) la cola quedó ${ult.estado === "pausada" ? "EN PAUSA" : "PARADA"} (log: «Queue ${ult.que}» ` +
      `${ult.hora}): arrancala a mano en Media Encoder`;
  }
  return ` · se pidió arrancar la cola ${n} vez/veces y Media Encoder NO registró ningún cambio: puede no haber arrancado, ` +
    `mirala${a.error ? ` (${a.error})` : ""}`;
}

/**
 * Exportar la secuencia activa. Era el único hueco real del bridge: se podía
 * armar un corte y no había forma de renderizarlo.
 *
 * Estuvo escrito acá y en el README que UXP no exponía exportación. Era FALSO y
 * nadie lo había mirado: `EncoderManager` existe desde 26.3 con `exportSequence`,
 * `encodeFile`, `encodeProjectItem` y eventos de progreso. Apareció leyendo el
 * mapa de cobertura de otro proyecto de MCP, y se confirmó reflejando la API.
 *
 * Dos modos, con los IDs que devuelve `Constants.ExportType`, y sin default (abajo, por qué):
 *   · `ya` (IMMEDIATELY) — Premiere renderiza y BLOQUEA hasta terminar
 *   · `ame` (QUEUE_TO_AME) — lo encola en Media Encoder y vuelve al instante
 * `lote` (QUEUE_TO_APP) rebota: no exporta nada.
 *
 * La verificación es que el ARCHIVO APAREZCA, no que la llamada no tire: en modo
 * `ya` se relee el disco al terminar. En los modos de cola no puede verificarse
 * —el archivo lo escribe otro proceso después— y el verbo lo dice en vez de
 * fingir que confirmó algo.
 */
async function exportar(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const preset = params.preset ? String(params.preset) : null;
  const salida = params.salida ? String(params.salida) : null;
  if (!preset) throw new Error("Falta `preset`: la ruta a un .epr. Premiere trae ~1000 en Contents/MediaIO/systempresets.");
  if (!salida) throw new Error("Falta `salida`: la ruta del archivo a escribir.");

  /*
   * EL MODO NO TIENE DEFAULT, A PROPÓSITO (2026-09-29). Fue `ame` desde el primer día mientras la
   * bitácora y USO.md decían que el de siempre era `ya`: quien no lo pasaba recibía el que no se
   * confirma. Y ninguno sirve de default, porque los dos tienen una trampa que quien llama no ve:
   *
   *   · `ya` renderiza en el momento, bloquea Premiere y CONFIRMA el archivo en disco. Pero por MCP la
   *     llamada deja de esperar a los 30 min y el render sigue: relanzarlo es un segundo render.
   *   · `ame` encola en Media Encoder y vuelve al instante, pero NO confirma nada, y con un preset
   *     QuickTime ignora el rango (abajo).
   *
   * Así que se elige en cada llamada, y se valida ANTES de tocar la secuencia. `lote` (QUEUE_TO_APP)
   * rebota: medido el 2026-09-29, `exportSequence` devuelve false con las tres formas, con ProRes y con
   * H.264, y no escribe nada.
   */
  const MODOS = {
    ya: ppro.Constants.ExportType.IMMEDIATELY,
    ame: ppro.Constants.ExportType.QUEUE_TO_AME
  };
  if (params.modo === "lote") {
    throw new Error("`lote` no exporta: medido el 2026-09-29, exportSequence con QUEUE_TO_APP devuelve false con las tres " +
      "formas, con ProRes y con H.264, y no escribe nada. Usá `ya` o `ame`. NO se tocó nada.");
  }
  // Por la CLAVE y no por el valor: un ExportType que valiera 0 haría rebotar a `ya`.
  if (!params.modo || !Object.prototype.hasOwnProperty.call(MODOS, params.modo)) {
    throw new Error(`Falta \`modo\`${params.modo ? ` (vino "${params.modo}")` : ""}, y no tiene default a propósito: ` +
      "`ya` renderiza en el momento, bloquea Premiere y CONFIRMA el archivo en disco, pero por MCP la llamada deja de " +
      "esperar a los 30 min y el render sigue —no lo relances—; `ame` lo encola en Media Encoder y vuelve al instante, " +
      "pero NO confirma nada —medí el archivo— y con un preset QuickTime (.mov) ignora el rango. Corto: `ya`; " +
      "largo: `ame`. NO se tocó nada.");
  }
  const modo = params.modo;

  const em = ppro.EncoderManager.getManager();
  if (!em) throw new Error("EncoderManager.getManager() devolvió vacío.");
  let ame = null;
  try { ame = await em.isAMEInstalled; } catch (e) { ame = null; }
  if (modo === "ame" && ame === false) {
    throw new Error('El modo "ame" necesita Media Encoder y isAMEInstalled dio false. Probá con modo "ya". NO se tocó nada.');
  }

  /*
   * RANGO. `exportSequence` no toma tiempos: lo único que hay son los in/out de la
   * SECUENCIA, con `createSetInPointAction` y `createSetOutPointAction`. Si el
   * export los respeta, esto recorta; si los ignora, sale la secuencia entera y el
   * verbo lo dice comparando lo pedido contra lo que quedó.
   *
   * Los in/out viejos se leen ANTES y se reponen DESPUÉS: son estado visible del
   * usuario en el timeline, y dejárselos movidos por una exportación sería una
   * sorpresa fea. Los getters se llaman FUERA de lockedAccess porque adentro
   * devuelven Promises que pasan cualquier guarda (ver `cortar` en CLAUDE.md).
   */
  const hayRango = params.desde !== undefined || params.hasta !== undefined;

  /*
   * EN LA COLA, UN PRESET QUICKTIME IGNORA EL RANGO (2026-09-29, un reporte de uso). Un horneado en ProRes
   * .mov por `ame`, con el in/out puesto en 17,64–235,12, salió con la secuencia ENTERA —269,04 s—
   * tras ~75 min de render. Reproducido en el proyecto de prueba, rango 1–2 s sobre 3 s:
   *
   *     cola, H.264 .mp4 (familia H264)      1,000 s    respeta, como el 2026-09-11
   *     cola, ProRes MXF (familia PMXF)      1,000 s    respeta
   *     cola, ProRes .mov (familia MooV)     3,000 s    la secuencia ENTERA
   *     cola, H.264 .mov (familia MooV)      3,000 s    la secuencia ENTERA
   *     `ya`, ProRes .mov                     1,000 s    respeta
   *
   * O sea que no es el códec: es QuickTime EN LA COLA, y el in/out que ya tuviera la secuencia
   * tampoco cuenta. El tipo se lee del .epr —`<ExporterFileType>`, un fourcc: MooV es QuickTime—, que
   * una copia del preset con ID propio conserva, en vez de deducirlo del nombre o de la carpeta. Y se
   * rebota ANTES de tocar nada: ese pedido nunca sale como se pidió.
   */
  const tipo = await tipoDePreset(preset);
  const movEnCola = modo === "ame" && tipo.fourcc === "MooV";
  if (movEnCola && hayRango) {
    throw new Error("Con un preset QuickTime (.mov), Media Encoder IGNORA el rango y exporta la secuencia ENTERA: " +
      "medido el 2026-09-29 con ProRes y con H.264 en .mov —rango 1–2 s, archivo de 3 s—. Usá modo `ya`, que en " +
      ".mov sí lo respeta; un preset MXF o H.264 (.mp4), que en cola lo respetan; o exportá sin rango. NO se tocó nada.");
  }

  let inViejo = null, outViejo = null, rangoPuesto = null, rangoError = null, aplico = null, rangoAlCuadro = null;
  const esperarUn = (ms) => new Promise((r) => setTimeout(r, ms));

  /*
   * SE REPONEN LOS IN/OUT DEL USUARIO PASE LO QUE PASE (2026-09-29, un reporte de uso): la llama el final
   * del verbo y, si algo tira en el medio, el despachador por `A_MEDIAS`. Estaba en línea al final, y
   * cualquier throw la salteaba: una cancelación del editor dejó la secuencia marcada con el rango del
   * export, y el `exportar` siguiente lo leyó como `inOutPrevio`. Reproducido en el de prueba con un
   * `lote` que no exportó: la marca del editor quedó pisada por el rango.
   *
   * Y EN DOS TRANSACCIONES, como al ponerlos. Iba en UNA, y medido el mismo día eso pierde el in
   * cuando la marca vieja queda entera ANTES del rango exportado: de 2,40–2,90 a 1,00–2,00 quedó
   * −400000–2,00. Es la regla del 2026-08-19: dentro de una transacción Premiere aplica el OUT primero,
   * y un out que cae antes del in actual invierte el rango y descarta el in, en silencio. Con la marca
   * vieja DESPUÉS del rango volvió bien aun en una sola, y ese era el único caso que se había mirado.
   * En transacciones separadas se aceptó hasta un in pasado del out; igual se ordenan para no pasar
   * nunca por el rango invertido.
   */
  async function reponerInOut() {
    const r = { rangoRepuesto: null, noHabiaInOut: false, inOutFinal: null, inOutOriginal: null, volvioBien: null };
    /*
     * "NO HABÍA IN/OUT" SE DETECTA POR EL SENTINEL: sin marca los getters devuelven −400000, no 0 y
     * el final (medido el 2026-08-28 en cuatro secuencias), y el sentinel SE PUEDE REESCRIBIR, así que
     * el estado "sin marca" vuelve. Lo que sí es una marca real es `0 → final`.
     */
    try {
      r.noHabiaInOut = Math.abs(aSegundos(inViejo)) > 1e5 || Math.abs(aSegundos(outViejo)) > 1e5;
    } catch (e) { r.noHabiaInOut = false; }
    let outActual = null;
    try { outActual = aSegundos(await sequence.getOutPoint()); } catch (e) { outActual = null; }
    // Si el in viejo cae después del out que está puesto, primero el out.
    const outPrimero = outActual !== null && !r.noHabiaInOut && aSegundos(inViejo) >= outActual;
    const pasos = outPrimero
      ? [["out", () => sequence.createSetOutPointAction(outViejo)], ["in", () => sequence.createSetInPointAction(inViejo)]]
      : [["in", () => sequence.createSetInPointAction(inViejo)], ["out", () => sequence.createSetOutPointAction(outViejo)]];
    r.rangoRepuesto = true;
    for (const [cual, accion] of pasos) {
      await esperarUn(1200);
      try {
        project.lockedAccess(() => {
          if (!transaccion(project, (a) => { a.addAction(accion()); }, `reponer ${cual} de exportación`)) r.rangoRepuesto = false;
        });
      } catch (e) { r.rangoRepuesto = false; }
    }
    /* Y SE RELEE: que executeTransaction devuelva true no prueba que el in/out haya vuelto. */
    try {
      const i2 = await sequence.getInPoint(), o2 = await sequence.getOutPoint();
      r.inOutFinal = { desde: aSegundos(i2), hasta: aSegundos(o2) };
      r.inOutOriginal = { desde: aSegundos(inViejo), hasta: aSegundos(outViejo) };
      r.volvioBien = Math.abs(r.inOutFinal.desde - r.inOutOriginal.desde) < 0.05 &&
                     Math.abs(r.inOutFinal.hasta - r.inOutOriginal.hasta) < 0.05;
    } catch (e) { r.inOutFinal = null; }
    return r;
  }
  const textoReposicion = (r) => r.volvioBien
    ? "in/out de la secuencia REPUESTOS y releídos"
    : (r.inOutFinal
        ? `OJO: in/out MAL REPUESTOS, quedaron ${r.inOutFinal.desde.toFixed(2)}–${r.inOutFinal.hasta.toFixed(2)}s` +
          (r.noHabiaInOut ? " y no había marca: se saca con Opt+X" : "")
        : "OJO: los in/out NO se pudieron releer después de reponerlos");

  /*
   * LOS IN/OUT SE LEEN SIEMPRE, no sólo cuando se pide un rango.
   *
   * `exportSequence` los RESPETA, así que un out viejo —puesto a mano hace días— define el largo
   * del archivo sin que nada lo mencione. Medido el 2026-08-26 en un corporativo: VIDEO 1 salió de
   * 232,52s con la secuencia terminando en 229,08, o sea 3,44s de negro y silencio al final.
   * Los otros dos videos, sin out point, salieron exactos.
   *
   * Lo caro no fue el negro: fue que la ÚNICA forma de detectarlo fue medir el archivo de afuera.
   * Un export que sale más corto se nota; uno que sale más largo con negro al final se entrega.
   *
   * Se leen y se informan los NÚMEROS CRUDOS. La clasificación va aparte y a propósito: los
   * getters no devuelven lo mismo en todos los casos —el CLAUDE.md daba por sabido que sin marca
   * dan 0 y el final, y el 2026-08-27 en un multicamara dieron -400000, un sentinel— así que el verbo dice
   * qué leyó y no sólo qué concluyó.
   */
  let inOutPrevio = null, marca = null;
  try {
    const iP = await sequence.getInPoint(), oP = await sequence.getOutPoint();
    const finP = aSegundos(await sequence.getEndTime());
    const di = aSegundos(iP), ha = aSegundos(oP);
    inOutPrevio = { desde: di, hasta: ha, finSecuencia: finP };
    /* SENTINEL: un valor absurdo no es una marca. -400000 es el que se midió. */
    if (Math.abs(di) > 1e5 || Math.abs(ha) > 1e5) marca = "sin marca (sentinel)";
    /* Indistinguible de no tener marca, y por eso se nombra asi y no "sin marca". */
    else if (Math.abs(di) < 0.001 && Math.abs(ha - finP) < 0.05) marca = "abarca todo";
    else marca = "RECORTA";
  } catch (e) { inOutPrevio = null; marca = null; }

  if (hayRango) {
    try { inViejo = await sequence.getInPoint(); } catch (e) { inViejo = null; }
    try { outViejo = await sequence.getOutPoint(); } catch (e) { outViejo = null; }
    const desdePedido = params.desde !== undefined ? Number(params.desde) : 0;
    const fin = await sequence.getEndTime();
    const hastaPedido = params.hasta !== undefined ? Number(params.hasta) : aSegundos(fin);
    if (!(hastaPedido > desdePedido)) throw new Error(`El rango pedido no avanza: desde ${desdePedido} hasta ${hastaPedido}.`);
    /*
     * EL RANGO VA AL CUADRO MÁS CERCANO (2026-10-18, medido). Premiere no lo lleva: 1,03–2,01 y 1,01–2,03 a
     * 25 fps —0,98 y 1,02 s— salieron los dos de 25 cuadros, así que corre los dos bordes para el mismo lado.
     * Con un corte en 1,04, pedir desde 1,03 metía al principio del archivo un cuadro del plano anterior
     * (auditoría 2026-10-17, `cuadro#10`). Sin `hasta`, el fin exacto de la secuencia.
     */
    let tpfRango = null;
    try { tpfRango = Number(await sequence.getTimebase()); } catch (e) { tpfRango = null; }
    const kDesde = ticksAlCuadro(Math.round(desdePedido * TICKS_POR_SEGUNDO), tpfRango);
    const kHasta = params.hasta !== undefined
      ? ticksAlCuadro(Math.round(hastaPedido * TICKS_POR_SEGUNDO), tpfRango) : Number(fin.ticks);
    const desde = kDesde / TICKS_POR_SEGUNDO, hasta = kHasta / TICKS_POR_SEGUNDO;
    if (!(hasta > desde)) throw new Error(`El rango ${desdePedido}–${hastaPedido}s no llega a un cuadro. NO se tocó nada.`);
    if (Math.abs(desde - desdePedido) > 0.0005 || (params.hasta !== undefined && Math.abs(hasta - hastaPedido) > 0.0005)) {
      rangoAlCuadro = `llevado al cuadro: ${desdePedido}–${hastaPedido} → ${Number(desde.toFixed(3))}–${Number(hasta.toFixed(3))}s`;
    }
    /*
     * DOS TRANSACCIONES, y el IN primero. En una sola, medido el 2026-08-19, el
     * in NO se aplicaba: pidiendo 1–6 sobre una secuencia con in/out en
     * 160,48–181,32 salía un archivo de 6,000s —o sea 0→6— y el in releído daba
     * −400000s, un sentinel.
     *
     * La sospecha es el estado intermedio: si Premiere aplica el out primero,
     * queda out=6 con in=160,48, que es un rango invertido, y lo invalida. Poner
     * el in primero y en su propia transacción evita ese instante.
     *
     * Y se relee CADA UNA por separado, para saber cuál de las dos entró: con las
     * dos juntas, un solo booleano tapaba que una fallara.
     */
    let ok = false, okIn = null, okOut = null;
    /*
     * La reposición se anota ANTES de la primera transacción del rango: si algo tira desde acá —una
     * cancelación, un rango que no entró, un export que falla—, el despachador la corre y el error lo
     * dice. Es el mismo `A_MEDIAS` de `armarSecuencia`, y se borra al reponer.
     */
    if (inViejo && outViejo) {
      A_MEDIAS.exportar = {
        describir: () => `el rango ${desde.toFixed(2)}–${hasta.toFixed(2)}s llegó a ponerse en la secuencia`,
        limpiar: async () => textoReposicion(await reponerInOut())
      };
    }
    try {
      project.lockedAccess(() => {
        ok = transaccion(project, (a) => {
          a.addAction(sequence.createSetInPointAction(ppro.TickTime.createWithTicks(String(kDesde))));
        }, "in de exportación");
      });
      try { okIn = Math.abs(aSegundos(await sequence.getInPoint()) - desde) < 0.05; } catch (e) { okIn = null; }
      await esperarUn(1200);
      project.lockedAccess(() => {
        ok = transaccion(project, (a) => {
          a.addAction(sequence.createSetOutPointAction(ppro.TickTime.createWithTicks(String(kHasta))));
        }, "out de exportación") && ok;
      });
      try { okOut = Math.abs(aSegundos(await sequence.getOutPoint()) - hasta) < 0.05; } catch (e) { okOut = null; }
    } catch (e) { rangoError = e && e.message ? e.message : String(e); }
    if (!ok && !rangoError) rangoError = "executeTransaction devolvió false";
    // Se RELEE: que la transacción diga true no prueba que el valor haya entrado.
    if (!rangoError) {
      try {
        const i = await sequence.getInPoint(), o = await sequence.getOutPoint();
        rangoPuesto = { desde: aSegundos(i), hasta: aSegundos(o) };
      } catch (e) { rangoPuesto = null; }
    }
    if (rangoError) throw new Error(`No se pudo poner el rango: ${rangoError}`);
    // Si el IN no entró, el export va a arrancar en 0 y hay que DECIRLO: informar
    // "rango 1–6" sobre un archivo que empieza en 0 es mentir con un número.
    aplico = { in: okIn, out: okOut };
    await esperarUn(1200);   // no encadenar transacciones con lo que viene
  }

  // ¿ya existía el archivo? Sin esto, un export que no hace nada sobre un archivo
  // viejo se informaría como exitoso.
  const existe = async (ruta) => {
    try { return !!(await uxp.storage.localFileSystem.getEntryWithUrl("file:" + ruta)); }
    catch (e) { return false; }
  };
  const habia = await existe(salida);

  /*
   * `getExportFileExtension` NO EXISTE en el manager —contesta "is not a function"—
   * aunque figuraba en el reflejo. Se sigue consultando porque no cuesta nada y
   * puede aparecer en otra versión, pero el error se INFORMA en vez de tragarse:
   * tragarlo dejaba "extensión null" sin decir por qué.
   */
  let ext = null, extError = null;
  try { ext = await em.getExportFileExtension(preset); }
  catch (e) { extError = e && e.message ? e.message : String(e); }

  /*
   * La aridad dice 0 y son varios, como en el resto de esta API. Se enumeran las
   * formas plausibles y gana la que no tira; el efecto se comprueba después.
   */
  const intentos = [];
  let via = null;
  /*
   * MEDIDO el 2026-08-19: la que anda es (secuencia, TIPO, salida, preset), con el
   * ExportType SEGUNDO. Va primera para no encadenar llamadas de más.
   *
   * Y la que estaba primera —(secuencia, salida, preset, tipo)— NO tira: devuelve
   * `false` y no escribe nada. El booleano era la evidencia y la primera versión de
   * este verbo lo descartaba, así que informaba "vía (secuencia, salida, preset,
   * tipo)" sobre un export que no existió.
   */
  const formas = [
    ["(secuencia, tipo, salida, preset)", () => em.exportSequence(sequence, MODOS[modo], salida, preset)],
    ["(secuencia, salida, preset, tipo)", () => em.exportSequence(sequence, salida, preset, MODOS[modo])],
    ["(secuencia, salida, preset)", () => em.exportSequence(sequence, salida, preset)]
  ];
  /*
   * NO se corta en la primera forma que no tira: esta API acepta llamadas y no
   * hace nada, así que "no tiró" no es evidencia. En modo `ya` se mira el DISCO
   * después de cada forma y sólo ahí se para. Medido: la forma
   * (secuencia, salida, preset, tipo) no tira y no escribe nada.
   *
   * Y se guarda lo que DEVUELVE cada una, que antes se descartaba.
   */
  const devoluciones = [];
  let ahora = null, detenido = null;
  for (const [etiqueta, fn] of formas) {
    let dev;
    try { dev = await fn(); }
    catch (e) {
      const msg = e && e.message ? e.message : String(e);
      intentos.push(etiqueta + ": " + msg);
      /*
       * SÓLO UNA FIRMA EQUIVOCADA PASA A LA FORMA SIGUIENTE (2026-09-29, un reporte de uso). El editor canceló
       * a los ~49 min y el verbo siguió con las otras dos: devolvieron false, pero si una hubiera entrado
       * RELANZABA una hora de render que se acababa de cancelar a propósito. Las formas equivocadas de
       * este método no tiran —devuelven false, medido el 2026-08-19—, y en esta API una firma equivocada
       * que tira dice "Illegal Parameter type". Cualquier otro error es del export —cancelación, disco,
       * códec— y se corta ahí, sin depender de cómo escriba "cancel" cada versión.
       */
      if (/illegal parameter/i.test(msg)) continue;
      detenido = msg;
      break;
    }
    devoluciones.push(etiqueta + " → " + (dev === undefined ? "undefined" : JSON.stringify(dev)));
    // `false` es un NO explícito: la firma equivocada contesta eso sin tirar.
    if (dev === false) { intentos.push(etiqueta + ": devolvió false"); continue; }
    if (modo !== "ya") { via = etiqueta; break; }
    if (await existe(salida)) { via = etiqueta; ahora = true; break; }
    intentos.push(etiqueta + ": no tiró pero NO escribió el archivo");
  }
  if (detenido) {
    /* Tira, y `A_MEDIAS` repone el rango antes de que el error llegue. Lo que quedó en disco se dice
     * como es: el parcial de una cancelación es legible pero sale con timecode 0, y si el archivo ya
     * existía no se sabe si es el viejo o un parcial. */
    const quedo = await existe(salida);
    throw new Error(
      (/cancel/i.test(detenido) ? `CANCELADO por el usuario (${detenido})` : `el export FALLÓ: ${detenido}`) +
      ". NO se probaron las otras formas: relanzar un export que se cortó es repetir el render." +
      (quedo
        ? (habia
            ? ` En "${salida}" hay un archivo, pero YA EXISTÍA antes: puede ser el viejo o un parcial.`
            : ` Quedó un archivo PARCIAL en "${salida}": no es el export.`)
        : "")
    );
  }
  if (!via) {
    throw new Error(
      `exportSequence no exportó a "${salida}". Intentos: ${intentos.join(" | ")}.` +
      (devoluciones.length ? ` DEVOLVIERON: ${devoluciones.join(" | ")}.` : "") +
      ` Extensión del preset: ${ext || "(no se pudo leer" + (extError ? ": " + extError : "") + ")"}.` +
      ` AME instalado: ${ame}.`
    );
  }

  /*
   * LOS MODOS DE COLA ENCOLAN Y NO ARRANCAN, y eso convertia `ame` en una trampa.
   *
   * Encolar devuelve al instante y el item queda esperando que alguien apriete play en
   * Media Encoder. Desde este lado es indistinguible de un export que esta tardando: se
   * perdieron cuatro minutos esperando un archivo que no iba a empezar a escribirse nunca,
   * y volvio a pasar en otra sesion.
   *
   * `startBatchEncode()` la arranca, y la receta esta MEDIDA desde el 2026-09-11 con el
   * control que la hace valer: 30 segundos sin tocar nada -> NO se escribio nada; despues
   * `launchEncoder()` + `startBatchEncode()` -> archivo en disco a los 10s. Sin esos 30
   * segundos de nada, el archivo apareciendo no distinguiria "lo arranco la llamada" de
   * "tardo en arrancar solo". Quedo sin cablear "hasta que aparezca un caso real"; aparecio.
   *
   * `launchEncoder` va primero porque `startBatchEncode` necesita AME abierto, y se tolera
   * que falle: si ya estaba abierto no hace falta. Lo que NO cambia es la confirmacion —el
   * archivo lo escribe otro proceso, asi que el verbo sigue sin poder mirarlo y lo dice.
   */
  let arranque = null;
  if (modo !== "ya") {
    arranque = { lanzo: null, intentos: [], log: null, antes: null, nuevos: null, decision: null, arranco: null, error: null,
      ameAbierto: params.ameAbierto === true || params.ameAbierto === false ? params.ameAbierto : null, logViejo: null };
    /*
     * PRIMERO SE MIRA LA COLA (2026-10-01, un reporte de uso). Con la cola corriendo, pedir el arranque la PAUSA;
     * con la cola en pausa, la reanuda, y con ella lo que el editor pausó. En los dos casos no se pide: el
     * ítem nuevo entra a su turno, o espera a que alguien la reanude. Se pide sólo con la cola parada, o sin
     * un registro que diga otra cosa.
     */
    const logAme = await rutaLogAME();
    arranque.log = logAme.ruta || logAme.error;
    const colaAntes = logAme.ruta ? await leerLogAME(logAme.ruta) : { ok: false, error: logAme.error };
    arranque.antes = colaAntes.ok ? (colaAntes.ultimo || "sin registros") : "ilegible: " + colaAntes.error;
    /*
     * CON MEDIA ENCODER CERRADO, EL LOG NO CUENTA (2026-10-01). El log no registra cuándo se abre o se
     * cierra, y si AME se cae encodeando su última línea queda en «Started»: tres veces en nueve meses, una
     * con dos días hasta la siguiente. Con eso el verbo creía que la cola corría, no la arrancaba, y el ítem
     * esperaba a que alguien la arrancara a mano. El panel no puede ver procesos; el transporte sí, y lo
     * manda en `ameAbierto`. Cerrado, no hay cola corriendo ni pausada: la que abre `launchEncoder` arranca
     * parada, como con un «Stopped». Sin el dato, `null`, se sigue creyendo al log y se avisa.
     */
    const estadoLog = colaAntes.ok && colaAntes.ultimo ? colaAntes.ultimo.estado : null;
    const logViejo = arranque.ameAbierto === false && (estadoLog === "corriendo" || estadoLog === "pausada");
    if (logViejo) arranque.logViejo = colaAntes.ultimo;
    const estadoPrevio = logViejo ? "parada" : estadoLog;
    const nuevosDesde = async () => {
      const n = await leerLogAME(logAme.ruta, colaAntes.largo);
      return n.ok ? n.nuevos : null;
    };
    try { arranque.lanzo = await em.launchEncoder(); }
    catch (e) { arranque.lanzo = "no se pudo: " + (e && e.message ? e.message : e); }

    if (estadoPrevio === "corriendo" || estadoPrevio === "pausada") {
      arranque.decision = estadoPrevio;
    } else {
      /*
       * SE PUEDE TENER QUE PEDIR MÁS DE UNA VEZ: `launchEncoder()` devuelve `true` al instante, pero AME tarda
       * en estar listo, y con AME cerrado el primer `startBatchEncode()` contestó `true` sin arrancar nada
       * (medido el 2026-09-21: el ítem quedó `Ready` y AME decía "Not currently encoding"). Pero REPETIRLO
       * sobre una cola que ya arrancó la pausa, así que antes de cada pedido nuevo se mira el log cada 2 s
       * —cada mirada lee el archivo entero, 1,5 MB—, y con cualquier cambio registrado no se pide más. La
       * última mirada cae justo antes del pedido siguiente. Sin log no hay cómo mirar: UNA vez.
       * El booleano de la llamada no vale; el veredicto es lo que registró Media Encoder.
       */
      /*
       * Y UN «Resumed → Stopped» NO CORTA (chequeo del 2026-10-01, y medido en el log): es lo que escribe
       * Media Encoder cuando le piden arrancar SIN NADA LISTO —el ítem recién encolado todavía no llegó—. Las
       * 40 «Resumed» del log van seguidas de «Stopped», y en 14 de 15 rachas el «Started» llegó entre 3 y 21
       * s después del primer pedido. La cola sigue PARADA, y pedir sobre una cola parada no alterna nada:
       * se vuelve a pedir. Corta un «Started» o un «Paused», en cualquier orden: con uno «Started → Stopped»
       * un export corto ya arrancó y terminó entre dos miradas, y mirar sólo el último lo daba por no
       * arrancado.
       */
      const real = (lista) => lista.some((x) => x.que === "Started" || x.que === "Paused");
      const esperas = colaAntes.ok ? [0, 6000, 8000, 8000] : [0];
      for (let i = 0; i < esperas.length; i++) {
        if (esperas[i]) {
          let vio = null;
          for (let t = 0; t < esperas[i] && vio === null; t += 2000) {
            await esperarUn(2000);
            const n = await nuevosDesde();
            if (n === null) vio = "ilegible"; else if (real(n)) vio = n;
          }
          if (vio !== null) break;
        }
        try {
          const v = await em.startBatchEncode();
          arranque.intentos.push({ tras: esperas[i], devolvio: v });
        } catch (e) {
          const msg = e && e.message ? e.message : String(e);
          arranque.intentos.push({ tras: esperas[i], error: msg });
          arranque.error = msg;
        }
      }
      // Lo que registró Media Encoder: se le dan hasta 6 s para escribir un cambio que cuente.
      if (colaAntes.ok) {
        let n = await nuevosDesde();
        for (let t = 0; t < 6000 && n !== null && !real(n); t += 2000) { await esperarUn(2000); n = await nuevosDesde(); }
        arranque.nuevos = n;
        arranque.arranco = n === null ? null : n.some((x) => x.que === "Started");
      }
    }
  }
  /*
   * Se reponen los in/out del usuario con `reponerInOut`, arriba: dos transacciones y la relectura.
   * NO se pueden LIMPIAR —`Sequence` no tiene un createClearInOutPointsAction como el de
   * ClipProjectItem—, pero no hace falta: sin marca los getters dan el sentinel, y reponerlo devuelve
   * el estado "sin marca". Si no vuelve, el resumen lo avisa, y limpiarlo es Opt+X.
   */
  let rangoRepuesto = null, noHabiaInOut = false;
  let inOutFinal = null, inOutOriginal = null, volvioBien = null;
  if (hayRango && inViejo && outViejo) {
    ({ rangoRepuesto, noHabiaInOut, inOutFinal, inOutOriginal, volvioBien } = await reponerInOut());
  }
  delete A_MEDIAS.exportar;   // ya se repuso: el despachador no tiene que volver a hacerlo

  const primerExportSinFrame = SESION.exportes === 0 && SESION.frames === 0;
  SESION.exportes++;
  return {
    resumen:
      `"${sequence.name}" → ${salida}` +
      (hayRango
        ? ` · rango ${rangoPuesto ? rangoPuesto.desde.toFixed(2) + "–" + rangoPuesto.hasta.toFixed(2) + "s puesto en la secuencia" : "PEDIDO PERO NO CONFIRMADO"}` +
          (rangoAlCuadro ? ` (${rangoAlCuadro})` : "") +
          (aplico && aplico.in === false ? " · OJO: el IN NO SE APLICÓ, el export arranca en 0" : "") +
          (aplico && aplico.out === false ? " · OJO: el OUT NO SE APLICÓ" : "") +
          (rangoRepuesto === false ? " · OJO: NO se pudieron reponer los in/out viejos" : "") +
          /* En cola el rango está medido con dos familias; con otra, se avisa en vez de prometer. */
          (modo === "ame" && !["H264", "PMXF"].includes(tipo.fourcc)
            ? ` · OJO: en cola el rango se respetó con H.264 (.mp4) y MXF, y con este preset ` +
              `(${tipo.fourcc || "tipo no leído: " + tipo.error}) no está medido: medí el largo del archivo`
            : "") +
          (noHabiaInOut
            ? (inOutFinal && Math.abs(inOutFinal.desde) > 1e5
                ? " · la secuencia no tenía in/out y volvió a no tenerlos (sentinel repuesto y releído)"
                : " · OJO: la secuencia NO tenía in/out y el sentinel NO volvió: puede haber quedado una marca. Se saca con Opt+X.")
            : (inOutFinal && inOutOriginal
                ? ` · in/out ${volvioBien ? "REPUESTOS y releídos" : "MAL REPUESTOS"}: eran ${inOutOriginal.desde.toFixed(2)}–${inOutOriginal.hasta.toFixed(2)}s y quedaron ${inOutFinal.desde.toFixed(2)}–${inOutFinal.hasta.toFixed(2)}s`
                : " · in/out repuestos pero NO se pudieron releer para confirmarlo"))
        : (marca === "RECORTA"
            ? ` · OJO: NO se pidió rango pero la secuencia YA TIENE in/out ` +
              `${inOutPrevio.desde.toFixed(2)}–${inOutPrevio.hasta.toFixed(2)}s (termina en ` +
              `${inOutPrevio.finSecuencia.toFixed(2)}s), ` +
              (movEnCola
                ? "pero en cola un preset QuickTime los IGNORA: sale la secuencia ENTERA (medido el 2026-09-29)."
                : "y exportSequence los RESPETA: eso define el largo del archivo. Se sacan con Opt+X.")
            : (inOutPrevio
                ? ` · in/out de la secuencia: ${inOutPrevio.desde.toFixed(2)}–${inOutPrevio.hasta.toFixed(2)}s (${marca})`
                : " · los in/out de la secuencia NO se pudieron leer"))) +
      ` · modo ${modo}` + (via ? ` · vía ${via}` : "") +
      (ext ? ` · extensión del preset "${ext}"` : "") +
      (modo === "ya"
        ? (ahora
            ? (habia ? " · el archivo existe (YA EXISTÍA ANTES: no se puede afirmar que se reescribió)" : " · archivo escrito, confirmado en disco")
            : " · OJO: la llamada no tiró y el archivo NO está en disco")
        : " · encolado" +
          /* El arranque de la cola VA EN EL RESUMEN. Antes el verbo decia "encolado" y punto,
           * y el item se quedaba esperando que alguien apretara play: desde aca eso se lee
           * como "esta tardando". Ahora dice si la cola ARRANCO, que es lo que cambia. */
          (arranque ? textoDeCola(arranque) : "") +
          " · el archivo lo escribe otro proceso, ESTO NO CONFIRMA que se haya exportado") +
      (intentos.length ? ` · descartadas: ${intentos.length} forma(s)` : "") +
      /*
       * EL PRIMER EXPORT DE LA SESIÓN, SIN UN CUADRO ANTES (2026-12-02, un reporte de uso del 1/12). Tras reiniciar
       * Premiere, el primer `exportar` salió con el cartel amarillo «Media pending» sobre un título ProRes 4444 —3 de
       * 21, siempre el primero—, con el archivo válido y este verbo diciendo «confirmado en disco». Con un `frame`
       * sobre el título antes, el reexport salió limpio; pero ese reexport ya no era el primero, así que no prueba que
       * el cuadro sea la cura. NO SE REPRODUJO en el proyecto de prueba: dos exports a 4 s de abrir, con un 4444 de 8 s
       * en disco rápido, limpios. Por eso no hay calentamiento automático: sería una cura sin medir. Se AVISA, que es
       * lo único cierto: «confirmado» es que el archivo está, no que la imagen esté bien.
       */
      (primerExportSinFrame
        ? " · OJO: es el PRIMER export de esta sesión de Premiere y no se pidió ningún `frame` antes: un medio pesado " +
          "puede salir con el cartel «Media pending» en un archivo que igual es válido. «Confirmado» es que el archivo " +
          "está, no que la imagen esté bien: mirá un cuadro del archivo"
        : ""),
    primerExportSinFrame: primerExportSinFrame,
    secuencia: sequence.name, salida: salida, modo: modo, via: via, arranqueDeCola: arranque,
    extensionDelPreset: ext, errorDeExtension: extError, tipoDePreset: tipo, devoluciones: devoluciones, ameInstalado: ame,
    rangoPuesto: rangoPuesto, rangoAlCuadro: rangoAlCuadro, rangoRepuesto: rangoRepuesto, noHabiaInOut: noHabiaInOut, aplico: aplico,
    inOutPrevio: inOutPrevio, marcaPrevia: marca,
    inOutOriginal: inOutOriginal, inOutFinal: inOutFinal, volvioBien: volvioBien,
    existiaAntes: habia, existeAhora: ahora, intentos: intentos
  };
}


/**
 * Saca los in/out de la SECUENCIA, que es el Opt+X que `estado` manda a hacer a mano.
 *
 * POR QUE HACIA FALTA. `estado` y `exportar` detectan una marca vieja y avisan bien
 * —"eso RECORTA el export, Opt+X los saca"— y despues **nada podia sacarla**: las dos
 * fabricas existen pero solo vivian adentro de `exportar`, que las usa para poner un
 * rango y reponerlo. O sea un aviso sin remedio. Freno un trabajo real el 2026-09-21 y
 * hubo que hacerlo a mano en dos secuencias.
 *
 * Y NO hace falta un `createClearInOutPointsAction`, que es lo que el comentario de
 * `exportar` daba por bloqueante. Sin marca los getters devuelven un SENTINEL —-400000,
 * medido sobre cuatro secuencias— y ese sentinel **se puede reescribir**: el export de
 * un multicamara lo repuso y la relectura volvio a dar -400000. Limpiar es escribirlo.
 *
 * LAS DOS EN UNA TRANSACCION, que es la forma medida. `exportar` PONE el rango en dos
 * transacciones separadas y con el in primero, porque el estado intermedio deja un rango
 * invertido que Premiere descarta en silencio; pero para REPONER las manda juntas y
 * funciona. Aca los dos van al mismo valor absurdo, asi que no hay orden que respetar.
 *
 * El veredicto sale de RELEER, no del booleano: se comprueba que los dos getters vuelvan
 * a dar el sentinel, y si no, se dice que no se limpio en vez de darlo por bueno.
 */
async function limpiarRangos() {
  const { project, sequence } = await getProyectoYSecuencia();
  const SENTINEL = -400000;
  const esSentinel = (s) => Math.abs(s) > 1e5;

  let antes = null, leerError = null;
  try {
    antes = { desde: aSegundos(await sequence.getInPoint()),
              hasta: aSegundos(await sequence.getOutPoint()) };
  } catch (e) { leerError = e && e.message ? e.message : String(e); }

  /* Un fallo de LECTURA no es "no tenia marca". Informar que ya estaba limpia sobre una
   * secuencia que no se pudo mirar es el falso negativo que este archivo paga seguido. */
  if (!antes) {
    throw new Error(`No se pudieron leer los in/out de "${sequence.name}": ${leerError}. NO se tocó nada.`);
  }

  if (esSentinel(antes.desde) && esSentinel(antes.hasta)) {
    return {
      resumen: `"${sequence.name}": NO CAMBIÓ NADA, ya no tenía in/out ` +
               `(los getters dan el sentinel ${antes.desde}/${antes.hasta}). No se ejecutó ninguna transacción.`,
      secuencia: sequence.name, yaEstabaLimpia: true, antes: antes, despues: antes, limpio: true
    };
  }

  let ok = false, escribirError = null;
  try {
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => {
        a.addAction(sequence.createSetInPointAction(aTick(SENTINEL)));
        a.addAction(sequence.createSetOutPointAction(aTick(SENTINEL)));
      }, "limpiar in/out");
    });
  } catch (e) { escribirError = e && e.message ? e.message : String(e); }

  let despues = null;
  try {
    despues = { desde: aSegundos(await sequence.getInPoint()),
                hasta: aSegundos(await sequence.getOutPoint()) };
  } catch (e) { despues = null; }

  const limpio = !!despues && esSentinel(despues.desde) && esSentinel(despues.hasta);
  return {
    resumen:
      `"${sequence.name}": in/out ${antes.desde.toFixed(2)}–${antes.hasta.toFixed(2)}s → ` +
      (limpio ? `SIN MARCA (sentinel ${despues.desde}/${despues.hasta}) · un Cmd+Z los devuelve`
              : `NO SE LIMPIARON: quedaron en ${despues ? despues.desde.toFixed(2) + "–" + despues.hasta.toFixed(2) : "no se pudieron releer"}` +
                (escribirError ? ` · ${escribirError}` : ok ? " · la transacción devolvió true igual" : " · la transacción devolvió false")),
    secuencia: sequence.name, yaEstabaLimpia: false,
    antes: antes, despues: despues, limpio: limpio, transaccion: ok, error: escribirError
  };
}

/* ---------- fundamentos ---------- */

/*
 * El proyecto SOLO, para los verbos que no tienen nada que ver con el timeline.
 *
 * Existe porque `getProyectoYSecuencia` exigía una secuencia activa incluso para
 * listar el panel de proyecto, guardar el archivo o reflejar la API. Medido el
 * 2026-08-17 sobre un proyecto recién creado: de siete verbos probados, seis
 * fallaban con "ninguna secuencia activa" y solo `secuencias` andaba. O sea que
 * el bridge era casi inútil en el momento en que arranca todo trabajo real.
 */
/*
 * CUÁNTO SE ESCRIBIÓ EN ESTA SESIÓN DE PREMIERE (2026-09-27). Premiere se cayó en la escritura 57 de
 * una tanda de `fijar` espaciada 1,2 s, en una sesión que ya venía con cientos (un reporte de uso). Medido
 * ese día, tirándolo a propósito trece veces: se cae por lo ACUMULADO en la sesión, en siete lugares
 * distintos del puente de scripts, y el punto varía mucho. Para que el próximo crash quede MEDIDO y no
 * estimado, se cuentan las transacciones que corrieron desde que arrancó el panel: todas pasan por
 * `transaccion`, abajo. No arregla nada.
 */
const SESION = { desde: Date.now(), transacciones: 0, escrituras: 0, contando: true, exportes: 0, frames: 0 };
/* Una transacción de `fijar` es UNA escritura y una de `aplicarMotion` hasta 18: los verbos en tanda
   suman las suyas de más (`sumarEscrituras`). NO hay umbral de aviso a propósito: lo medido el
   2026-09-27 va de ~200 escrituras de una tanda seguida a ~630 de `fijar` espaciado antes de caer, en
   la misma máquina y el mismo proyecto, y un aviso a las N daría una seguridad que no hay. El número
   está para que el próximo crash quede MEDIDO. */
function sumarEscrituras(n) { if (SESION.contando && n > 0) SESION.escrituras += n; }
/*
 * TODAS las transacciones pasan por acá, y así se cuentan SIN TOCAR LA API (2026-09-30). Hasta ese día
 * el contador envolvía `executeTransaction` en el PROTOTIPO del proyecto —una función de JavaScript, pero
 * asignada sobre un objeto de la API—, y la regla del repo es que a un objeto de la API no se le asigna
 * nada: el chequeo diario lo marcó como una variable sin controlar entre los nueve crashes de la noche
 * del 2026-09-29. `test.js` exige que no quede ninguna llamada directa fuera de ésta.
 */
function transaccion(project, fn, nombre) {
  const r = project.executeTransaction(fn, nombre);
  if (r) { SESION.transacciones++; SESION.escrituras++; }
  return r;
}
function textoSesion() {
  const min = Math.round((Date.now() - SESION.desde) / 60000);
  const hace = min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
  if (!SESION.contando) return `esta sesión de Premiere (${hace}): NO se pudieron contar las escrituras`;
  return `esta sesión de Premiere lleva ${SESION.transacciones} transacciones (~${SESION.escrituras} escrituras) en ${hace}`;
}

async function getProyecto() {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("No hay un proyecto abierto en Premiere.");
  return project;
}

/**
 * Abre un proyecto que NO está abierto, o informa qué ve la API sin abrir nada.
 *
 * `Project` expone `open`, `getProject`, `isProject` y `createProject`, y hasta el 2026-08-29 no se
 * había llamado ninguno: sólo se sabía que los nombres existen. Este verbo los prueba.
 *
 * IMPORTA porque el bridge opera sobre el proyecto CON FOCO. Las herramientas mandan el nombre como
 * guarda, pero si el correcto no está abierto lo único que se puede hacer es rebotar y pedirle al
 * usuario que lo traiga al frente. Un `open` que funcione lo resuelve solo.
 *
 * SIN `ruta` NO ABRE NADA: informa el proyecto activo y qué contestan los lectores. Es el modo con
 * el que hay que empezar, porque abrir MUEVE EL FOCO — y el foco es la guarda que impide pegarle a
 * la secuencia equivocada. Estrenar esta llamada apuntando a algo del usuario es cambiarle el piso
 * a la única protección que hay.
 *
 * La aridad no ayuda a adivinar la firma: `open` reporta 0 y en este repo ya está medido que eso no
 * significa nada (`createRemoveItemsAction` también dice 0 y toma 3). Por eso se enumeran formas y
 * el veredicto sale de RELEER cuál quedó activo, no de que la llamada no tire.
 */
async function abrirProyecto(params) {
  const antesP = await ppro.Project.getActiveProject();
  const antes = antesP ? { nombre: String(antesP.name || ""), ruta: String(antesP.path || "") } : null;

  const lectores = {};
  for (const [etq, fn] of [
    ["getProject()", () => ppro.Project.getProject()],
    ["isProject(activo)", () => ppro.Project.isProject(antesP)],
    ["isProject(null)", () => ppro.Project.isProject(null)]
  ]) {
    try { lectores[etq] = JSON.stringify(await fn()); }
    catch (e) { lectores[etq] = "TIRÓ: " + (e && e.message ? e.message : String(e)); }
  }

  if (!params || !params.ruta) {
    return {
      resumen: `SIN ABRIR NADA (falta \`ruta\`) · activo: ${antes ? '"' + antes.nombre + '"' : "ninguno"}` +
        " · " + Object.entries(lectores).map(([k, v]) => k + " → " + String(v).slice(0, 60)).join(" · "),
      antes: antes, lectores: lectores, abrio: false
    };
  }

  const ruta = String(params.ruta);

  /*
   * `sinDialogos` apaga los modales de apertura (2026-09-11).
   *
   * `OpenProjectOptions` tiene `setShowLocateFileDialog`, `setShowWarningDialog` y
   * `setShowConvertProjectDialog`. El primero es el que importa: es el "Missing media for
   * these clips" que sale cuando al proyecto le faltan medios —por ejemplo, proxies
   * borrados al terminar el trabajo—.
   *
   * Y ese modal no es cosmetico: BLOQUEA EL Cmd+Q, con lo cual `recargar.js --reiniciar`
   * se cuelga 60s y termina culpando al macro de Keyboard Maestro, que esta bien. Medido
   * el 2026-09-11 con un proyecto al que se le borro el archivo de un medio a proposito:
   * con las opciones puestas abrio sin un solo modal, con el medio offline.
   *
   * NO ES EL DEFAULT a proposito. Suprimir el aviso de medios faltantes tambien lo esconde
   * de alguien que necesitaba verlo: abrir a mano tiene que seguir avisando. Esto es para
   * tandas desatendidas, donde un modal no lo ve nadie y ademas traba todo lo que sigue.
   */
  let opciones = null, estadoOpciones = "no se pidieron";
  if (params.sinDialogos === true) {
    try {
      opciones = new ppro.OpenProjectOptions();
      const puestas = [];
      for (const [m, etq] of [["setShowLocateFileDialog", "medios faltantes"],
                              ["setShowWarningDialog", "avisos"],
                              ["setShowConvertProjectDialog", "conversión"]]) {
        if (typeof opciones[m] === "function") { opciones[m](false); puestas.push(etq); }
      }
      estadoOpciones = puestas.length ? "apagados: " + puestas.join(", ") : "OpenProjectOptions no expone ningún setter";
      if (!puestas.length) opciones = null;
    } catch (e) {
      opciones = null;
      estadoOpciones = "NO SE PUDIERON PONER: " + String((e && e.message) || e).slice(0, 80);
    }
  }

  const formas = opciones ? [
    ["open(ruta, opciones)", () => ppro.Project.open(ruta, opciones)],
    ["open(ruta) SIN opciones", () => ppro.Project.open(ruta)],
  ] : [
    ["open(ruta)", () => ppro.Project.open(ruta)],
    ["open('file://' + ruta)", () => ppro.Project.open("file://" + ruta)],
    ["getProject(ruta)", () => ppro.Project.getProject(ruta)]
  ];
  const intentos = [];
  let via = null, despues = null;
  for (const [etq, fn] of formas) {
    let tiro = null, devolvio = null;
    try { devolvio = await fn(); }
    catch (e) { tiro = e && e.message ? e.message : String(e); }
    /* El veredicto es el ESTADO, no lo que devolvió: se relee quién quedó activo. */
    let act = null;
    try {
      const p = await ppro.Project.getActiveProject();
      act = p ? { nombre: String(p.name || ""), ruta: String(p.path || "") } : null;
    } catch (e) { act = null; }
    const cambio = act && (!antes || act.ruta !== antes.ruta);
    intentos.push({ forma: etq, tiro: tiro, devolvio: devolvio ? "un objeto" : JSON.stringify(devolvio), activo: act, cambio: !!cambio });
    if (cambio) { via = etq; despues = act; break; }
  }

  return {
    resumen:
      `abrir "${ruta.split("/").pop()}" · antes activo ${antes ? '"' + antes.nombre + '"' : "ninguno"}` +
      (via ? ` · ABRIÓ vía ${via} · ahora activo "${despues.nombre}"`
           : ` · NO ABRIÓ: el activo sigue siendo ${antes ? '"' + antes.nombre + '"' : "ninguno"}`) +
      /* El estado de los diálogos va en el RESUMEN: si se suprimió el aviso de medios
         faltantes, quien lea tiene que enterarse ahí y no en un campo que nadie mira. */
      (params.sinDialogos === true ? ` · diálogos: ${estadoOpciones}` : "") +
      " · " + intentos.map((i) => i.forma + (i.tiro ? " tiró: " + i.tiro.slice(0, 45) : " no tiró")).join(" · "),
    antes: antes, despues: despues, via: via, intentos: intentos, lectores: lectores, abrio: !!via,
    dialogos: estadoOpciones
  };
}

/**
 * Crea un proyecto nuevo. `Project.createProject` existe en el reflejo y nunca se habia llamado.
 *
 * Mismo patron que `abrirProyecto`: se enumeran formas y el veredicto sale del ESTADO —cual quedo
 * activo—, no de que la llamada no tire. Que devuelva un objeto no prueba que haya creado nada:
 * es el modo de fallar numero uno de este repo.
 *
 * El panel NO PUEDE leer el disco, asi que la comprobacion de que el archivo existe la hace el
 * lado del servidor, igual que `guardar` con la fecha de modificacion.
 */
async function crearProyecto(params) {
  if (!params || !params.ruta) {
    throw new Error("Falta `ruta`: la ruta ABSOLUTA del .prproj a crear, con su nombre.");
  }
  const ruta = String(params.ruta);
  const antesP = await ppro.Project.getActiveProject();
  const antes = antesP ? { nombre: String(antesP.name || ""), ruta: String(antesP.path || "") } : null;

  const carpeta = ruta.slice(0, ruta.lastIndexOf("/"));
  const nombre = ruta.slice(ruta.lastIndexOf("/") + 1).replace(/\.prproj$/i, "");
  const formas = [
    ["createProject(ruta)", () => ppro.Project.createProject(ruta)],
    ["createProject(nombre, carpeta)", () => ppro.Project.createProject(nombre, carpeta)],
    ["createProject(carpeta, nombre)", () => ppro.Project.createProject(carpeta, nombre)]
  ];
  const intentos = [];
  let via = null, despues = null;
  for (const [etq, fn] of formas) {
    let tiro = null, devolvio = null;
    try { devolvio = await fn(); }
    catch (e) { tiro = e && e.message ? e.message : String(e); }
    let act = null;
    try {
      const p = await ppro.Project.getActiveProject();
      act = p ? { nombre: String(p.name || ""), ruta: String(p.path || "") } : null;
    } catch (e) { act = null; }
    const cambio = act && (!antes || act.ruta !== antes.ruta);
    intentos.push({ forma: etq, tiro: tiro, devolvio: devolvio ? "un objeto" : JSON.stringify(devolvio),
                    activo: act, cambio: !!cambio });
    if (cambio) { via = etq; despues = act; break; }
  }

  return {
    resumen:
      `crear "${nombre}" en ${carpeta} · antes activo ${antes ? '"' + antes.nombre + '"' : "ninguno"}` +
      (via ? ` · CREO vía ${via} · ahora activo "${despues.nombre}"`
           : ` · NO CREÓ NADA: el activo sigue siendo ${antes ? '"' + antes.nombre + '"' : "ninguno"}`) +
      " · " + intentos.map((i) => i.forma + (i.tiro ? " tiró: " + i.tiro.slice(0, 40) : " no tiró")).join(" · "),
    antes: antes, despues: despues, via: via, intentos: intentos, ruta: ruta, creo: !!via
  };
}

/**
 * SONDA: copiar un componente de un clip a otro, con sus valores puestos.
 *
 * Es la pregunta que decide el pendiente 7. Replicar un stack de color hoy exige leer ~460 params
 * —el regimen que tiro Premiere tres veces— pero eso es asi SOLO si hay que reconstruir el efecto
 * param por param. `VideoComponentChain` expone `createAppendComponentAction`, y si acepta un
 * componente sacado del chain de OTRO clip, el efecto se copia entero y no hay que leer nada.
 *
 * Nunca se probo. Esto lo prueba, y el veredicto sale de RELEER un param del destino y compararlo
 * contra el del origen: que la transaccion devuelva true no prueba que los valores hayan viajado
 * —es el modo de fallar numero uno de este repo— y un efecto recien agregado nace con sus defaults,
 * que es justo lo que hay que poder distinguir.
 */
async function copiarEfecto(params) {
  const { project, sequence } = await getProyectoYSecuencia();

  /* EL ORIGEN PUEDE ESTAR EN OTRA SECUENCIA, y ese es el caso que importa: replicar el stack de
   * color de un montaje en otro. Sin esto el verbo solo servia entre dos clips del mismo
   * timeline, que es la parte que uno menos necesita.
   *
   * La secuencia de origen NO se activa: se la agarra por nombre de `project.getSequences()` y se
   * le pide el clip. Activarla movería el timeline que el usuario está mirando, y el destino
   * tiene que seguir siendo la activa igual. */
  let seqOrigen = sequence, dondeOrigen = "la misma secuencia";
  if (params.secuenciaOrigen) {
    /* Con `unaSecuencia`, como borrar y duplicar: «la primera que contiene» agarraba, con «REEL 06» y
       «REEL 06 B», la que viniera antes en un orden que no es el de creación. */
    const lista = await project.getSequences();
    const { seq: hallada } = await unaSecuencia(lista, params.secuenciaOrigen);
    if (String(hallada.name) === String(sequence.name)) {
      dondeOrigen = "la misma secuencia (secuenciaOrigen apunta a la activa)";
    } else {
      seqOrigen = hallada;
      dondeOrigen = `la secuencia "${hallada.name}"`;
    }
  }

  const orig = await ubicarClip(seqOrigen, { pista: params.pistaOrigen, indice: params.indiceOrigen });
  const dest = await ubicarClip(sequence, { pista: params.pistaDestino, indice: params.indiceDestino });
  if (!orig) throw new Error(`No hay clip en ${params.pistaOrigen}[${params.indiceOrigen}] de ${dondeOrigen}.`);
  if (!dest) throw new Error(`No hay clip en ${params.pistaDestino}[${params.indiceDestino}] de la secuencia activa.`);
  const buscado = String(params.efecto || "");
  if (!buscado) throw new Error("Falta `efecto`: el nombre visible del componente a copiar.");
  const paramTestigo = String(params.param || "");

  /* UN CLIP PUEDE TENER EL MISMO EFECTO VARIAS VECES, y no es raro: la capa base de un institucional
   * lleva DOS `Lumetri Color`. Buscar por nombre y quedarse con el primero copiaba uno solo y
   * dejaba un color a medias que se ve plausible — el peor resultado posible. `indiceEfecto`
   * elige CUAL de las apariciones, 0 la primera. Sin el se exige que no haya ambigüedad. */
  const chainO = await orig.clip.getComponentChain();
  const nO = await chainO.getComponentCount();
  const apariciones = [];
  for (let i = 0; i < nO; i++) {
    const c = await chainO.getComponentAtIndex(i);
    if (String(await c.getDisplayName()).toLowerCase() === buscado.toLowerCase()) apariciones.push({ c: c, i: i });
  }
  if (!apariciones.length) throw new Error(`El clip de origen no tiene un componente "${buscado}".`);
  const cual = params.indiceEfecto === undefined ? null : Number(params.indiceEfecto);
  if (cual === null && apariciones.length > 1) {
    throw new Error(`El clip de origen tiene ${apariciones.length} componentes "${buscado}" ` +
      `(en los indices ${apariciones.map((a) => a.i).join(", ")}). Pasá \`indiceEfecto\` (0 = el primero) ` +
      `para decir cual. NO se copió nada: elegir por vos dejaría el color a medias sin avisar.`);
  }
  const elegido = apariciones[cual === null ? 0 : cual];
  if (!elegido) throw new Error(`indiceEfecto ${cual}: el clip de origen tiene ${apariciones.length} "${buscado}" (0 a ${apariciones.length - 1}).`);
  const comp = elegido.c, idxO = elegido.i;

  /* El testigo se lee ANTES en los dos lados: sin el valor de origen no hay con que comparar, y
     sin el del destino no se sabe si ya estaba igual por casualidad. */
  /* `cualEs` dice QUÉ aparición se lee: la elegida en el origen, y en el destino la ÚLTIMA, que es
   * la que agrega `createAppendComponentAction`. Hasta el 2026-09-30 leía con `getComponente`, que
   * agarra la PRIMERA con ese nombre: con dos Lumetri e `indiceEfecto: 1`, comparaba el primero de
   * los dos lados —ya copiado, e instancia compartida— y decía «EL VALOR VIAJÓ» sin haber mirado el
   * segundo (un reporte de uso). */
  const aparicionesDe = async (clip) => {
    const ch = await clip.getComponentChain();
    const n = await ch.getComponentCount();
    const out = [];
    for (let i = 0; i < n; i++) {
      const c = await ch.getComponentAtIndex(i);
      if (String(await c.getDisplayName()).toLowerCase() === buscado.toLowerCase()) out.push({ c: c, i: i });
    }
    return out;
  };
  const leer = async (clip, cualEs) => {
    if (!paramTestigo) return null;
    try {
      const todas = await aparicionesDe(clip);
      const ap = cualEs === "ultima" ? todas[todas.length - 1] : todas[cualEs];
      const c = ap ? ap.c : null;
      if (!c) return null;
      const i = indiceDe(project, c, paramTestigo);
      if (i === -1) return "el param no existe en ese componente";
      /* Con `valorEnTiempo`, que es lo que usa el resto del archivo. La primera version hacia
       * `c.getParam(i).getValue()` adentro del lock y ESE METODO NO EXISTE en esta API: contestaba
       * "getValue is not a function" SIEMPRE, asi que el testigo nunca funciono y el verbo
       * informaba "no se pudo leer" en todas sus corridas desde que se escribio.
       *
       * No es cosmetico: el testigo es la unica parte del verbo que comprueba que los VALORES
       * hayan viajado y no solo el componente. Sin el, `copiarEfecto` contaba componentes —2 → 3—
       * y eso es verdad aunque el efecto llegue con sus defaults. Un verbo que no puede leer su
       * propia comprobacion informa exito parcial sobre algo que no miro. */
      /* El tiempo se pide en el reloj DEL MATERIAL, que es donde viven los keyframes de un
       * param: pasarle el de la secuencia devuelve un valor constante —el ultimo keyframe— en
       * vez del que corresponde. Es el bug que tenia `motion` y esta anotado en CLAUDE.md. */
      const reloj = await relojDelClip(clip);
      const v = await valorEnTiempo(project, c.getParam(i), reloj.aMaterial(await clip.getStartTime()));
      return aNumero(v);
    } catch (e) { return "no se pudo leer: " + (e && e.message ? e.message : String(e)); }
  };
  const testigoOrigen = await leer(orig.clip, cual === null ? 0 : cual);
  const testigoDestinoAntes = await leer(dest.clip, "ultima");

  const chainD = await dest.clip.getComponentChain();
  const antes = await chainD.getComponentCount();
  let ok = false, error = null;
  try {
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => { a.addAction(chainD.createAppendComponentAction(comp)); },
                                      "copiar componente");
    });
  } catch (e) { error = e && e.message ? e.message : String(e); }

  await new Promise((r) => setTimeout(r, 600));
  const chainD2 = await dest.clip.getComponentChain();
  const despues = await chainD2.getComponentCount();
  const testigoDestinoDespues = await leer(dest.clip, "ultima");

  /* Con el conteo quieto la "última" del destino es una vieja: no hay copia que comparar. */
  const viajo = paramTestigo && despues > antes && typeof testigoOrigen === "number" &&
                typeof testigoDestinoDespues === "number" &&
                Math.abs(testigoOrigen - testigoDestinoDespues) < 0.001;

  return {
    resumen:
      `copiar "${buscado}"${apariciones.length > 1 ? ` (la ${(cual === null ? 0 : cual) + 1}ª de ${apariciones.length})` : ""} de ${params.pistaOrigen}[${params.indiceOrigen}] de ${dondeOrigen} a ` +
      `${params.pistaDestino}[${params.indiceDestino}] de la activa "${sequence.name}"` +
      ` · componentes del destino ${antes} → ${despues}` +
      (error ? ` · TIRÓ: ${error}` : ` · transacción ${JSON.stringify(ok)}`) +
      ` · OJO: NO ES UNA COPIA, ES LA MISMA INSTANCIA. createAppendComponentAction comparte el` +
      ` componente: tocar un valor, una mascara o el on/off en cualquiera de los dos clips lo` +
      ` cambia en los DOS. Medido: Exposure 0,4 → 2,5 escrito en el destino y releido 2,5 en el` +
      ` origen, en otra secuencia.` +
      (paramTestigo
        ? ` · testigo "${paramTestigo}": origen ${JSON.stringify(testigoOrigen)}, ` +
          `destino antes ${JSON.stringify(testigoDestinoAntes)} y después ${JSON.stringify(testigoDestinoDespues)}` +
          (viajo ? " · EL VALOR VIAJÓ" : " · el valor NO viajó (el efecto habrá nacido con su default)")
        : " · sin `param` testigo no se puede saber si los valores viajaron"),
    antes: antes, despues: despues, agrego: despues > antes, viajo: !!viajo, origen: dondeOrigen,
    testigoOrigen: testigoOrigen, testigoDestinoAntes: testigoDestinoAntes,
    testigoDestinoDespues: testigoDestinoDespues, indiceEnOrigen: idxO, error: error
  };
}

/**
 * Quita un efecto de un clip. Existe `agregarEfecto` y no habia forma de sacarlo: un efecto puesto
 * por error solo se quitaba a mano.
 *
 * `Motion` y `Opacity` son INTRINSECOS —todo clip de video los tiene— y no se quitan: pedirlos
 * rebota en vez de intentar algo que la API no hace.
 *
 * Objetivo explicito, como los verbos destructivos de este repo: se pide pista+indice. Un efecto
 * que desaparece del clip equivocado no deja hueco ni tira error, solo cambia la imagen.
 */
async function quitarEfecto(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const ubic = await ubicarClip(sequence, params);
  if (!ubic) throw new Error("Hay que decir QUÉ clip: `pista` e `indice`, o `nombre`.");
  const buscado = String(params.efecto || "");
  if (!buscado) throw new Error("Falta `efecto`: el nombre visible del efecto a quitar.");
  if (/^(motion|opacity)$/i.test(buscado.trim())) {
    throw new Error(`"${buscado}" es un componente intrínseco del clip: no se puede quitar, sólo cambiar sus valores.`);
  }

  const chain = await ubic.clip.getComponentChain();
  const antes = await chain.getComponentCount();
  const nombres = [];
  const iguales = [];
  for (let i = 0; i < antes; i++) {
    const n = String(await (await chain.getComponentAtIndex(i)).getDisplayName());
    nombres.push(n);
    if (n.toLowerCase() === buscado.toLowerCase()) iguales.push(i);
  }
  if (!iguales.length) {
    throw new Error(`"${String(await ubic.clip.getName())}" no tiene un efecto "${buscado}". Tiene: ${nombres.join(", ")}.`);
  }
  /* CON DOS IGUALES, CUÁL (2026-10-01): quitaba el primero, y su relectura —«sigue ahí» si quedaba alguno con
     ese nombre— daba una falsa alarma al quitar uno de dos. Se elige con `indiceEfecto` y se cuentan. */
  let k = 0;
  if (params.indiceEfecto !== undefined && params.indiceEfecto !== null) {
    k = Number(params.indiceEfecto);
    if (!Number.isInteger(k) || k < 0 || k >= iguales.length) {
      throw new Error(`indiceEfecto ${JSON.stringify(params.indiceEfecto)}: el clip tiene ${iguales.length} "${buscado}" (0 a ${iguales.length - 1}). NO se tocó nada.`);
    }
  } else if (iguales.length > 1) {
    throw new Error(`"${String(await ubic.clip.getName())}" tiene ${iguales.length} "${buscado}". Pasá \`indiceEfecto\` (0 = el primero, ` +
      "en el orden de la cadena) para decir cuál quitar. NO se tocó nada.");
  }
  const idx = iguales[k];

  const comp = await chain.getComponentAtIndex(idx);
  let ok = false, error = null;
  try {
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => { a.addAction(chain.createRemoveComponentAction(comp)); },
                                      "quitar efecto");
    });
  } catch (e) { error = e && e.message ? e.message : String(e); }

  /* Se RELEE: que la transacción devuelva true no prueba que el componente se haya ido. */
  await new Promise((r) => setTimeout(r, 500));
  const chain2 = await ubic.clip.getComponentChain();
  const despues = await chain2.getComponentCount();
  const quedan = [];
  for (let i = 0; i < despues; i++) quedan.push(String(await (await chain2.getComponentAtIndex(i)).getDisplayName()));
  const quedanIguales = quedan.filter((n) => n.toLowerCase() === buscado.toLowerCase()).length;
  const sigue = quedanIguales >= iguales.length;

  return {
    resumen:
      `"${buscado}" en "${String(await ubic.clip.getName())}": efectos ${antes} → ${despues}` +
      (error ? ` · TIRÓ: ${error}` : ` · transacción ${JSON.stringify(ok)}`) +
      (sigue ? " · OJO: EL EFECTO SIGUE AHÍ" : " · se fue") +
      (iguales.length > 1 ? ` · era el ${k} de ${iguales.length} "${buscado}"; quedan ${quedanIguales}` : "") +
      ` · quedan: ${quedan.join(", ")}`,
    antes: antes, despues: despues, seFue: !sigue, quedan: quedan, error: error
  };
}

/* UNA lista, para los dos mensajes que la dicen: estaban escritas a mano, una con seis verbos y la de `estado` con
   ocho (2026-10-24). */
const VERBOS_SIN_SECUENCIA = "secuencias, medios, usoDeMedios, sacarMedios, guardar, importar, api, armarSecuencia, abrirProyecto, crearProyecto, " +
  "y transcripcion con `medio`";

async function getProyectoYSecuencia() {
  const project = await getProyecto();
  const sequence = await project.getActiveSequence();
  if (!sequence) {
    throw new Error(
      "Hay un proyecto abierto pero ninguna secuencia activa. " +
      "Los verbos que NO necesitan secuencia son: " + VERBOS_SIN_SECUENCIA + "."
    );
  }
  return { project, sequence };
}

/**
 * ¿Es un clip de video? Se decide por sus componentes: si tiene Motion, es video.
 *
 * Hace falta porque al seleccionar un clip con audio vinculado la selección
 * devuelve DOS TrackItems —video y audio— y agarrar el primero a ciegas a veces
 * agarra el de audio, que no tiene ninguno de los params que buscamos.
 */
async function esClipDeVideo(item) {
  try {
    const chain = await item.getComponentChain();
    const n = await chain.getComponentCount();
    for (let i = 0; i < n; i++) {
      const c = await chain.getComponentAtIndex(i);
      if (String(await c.getDisplayName()).toLowerCase().indexOf("motion") !== -1) return true;
    }
  } catch (e) { /* si no se puede leer, lo damos por no-video */ }
  return false;
}

/** En qué pista de video vive un TrackItem (0-based), o -1. */
/* La pista de un TrackItem, PREGUNTÁNDOSELA AL ITEM (2026-09-01).
 *
 * Antes se recorrían las pistas buscando por nombre + tiempo de inicio y se devolvía la
 * PRIMERA coincidencia. Con un clip duplicado eso devuelve la pista más baja, que puede no
 * ser la suya: un alt-drag hacia arriba deja el mismo medio, en el mismo instante, en dos
 * pistas, y las dos matchean. Medido: `MM5165.MP4` en V1[37] y en V12[0], las dos
 * 62,48–63,44s; con el de V12 seleccionado, el bridge informaba V1.
 *
 * `TrackItem.getTrackIndex()` existe y contesta bien —V1 → 0, V12 → 11, 0-based—, medido con
 * una sonda en Premiere 26.3.2, no deducido del nombre.
 *
 * EL RECORRIDO QUEDA SÓLO DE RESPALDO, Y ARREGLADO: si encuentra DOS coincidencias devuelve
 * -1 en vez de la primera. Un índice equivocado es peor que ninguno — con -1 el verbo informa
 * que no sabe, con el equivocado informa una pista que no es y el que lo lea después actúa
 * sobre ella. Es la misma regla que ya rige en `moverKeyframe` y en el emparejado de proxies:
 * ante ambigüedad, no adivinar.
 */
async function ubicarPistaDeClip(sequence, clip) {
  try {
    const i = await clip.getTrackIndex();
    /* No se asume la forma: en esta API `getFrameRate()` devuelve un número pelado y
     * `getVideoFrameRate()` devuelve `{value}`. Suponer que es uniforme ya costó una vuelta. */
    const n = (i && typeof i === "object" && typeof i.value === "number") ? i.value : i;
    if (typeof n === "number" && n >= 0) return n;
  } catch (e) {
    /* No se traga: se cae al respaldo de abajo, que es deliberado y no puede mentir.
     * Existe por si una versión de Premiere no expone el método; si lo expone, no se usa. */
  }
  const total = await sequence.getVideoTrackCount();
  const clipStart = await clip.getStartTime();
  const nombreClip = await clip.getName();
  let encontrada = -1;
  for (let t = 0; t < total; t++) {
    const track = await sequence.getVideoTrack(t);
    const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    for (let i = 0; i < items.length; i++) {
      const s = await items[i].getStartTime();
      if (String(s.ticks) === String(clipStart.ticks) && (await items[i].getName()) === nombreClip) {
        if (encontrada !== -1) return -1;   // gemelos: NO se elige, se dice que no se sabe
        encontrada = t;
      }
    }
  }
  return encontrada;
}

/**
 * El clip seleccionado, prefiriendo el de video.
 *
 * La preferencia importa: al seleccionar un clip con audio vinculado la
 * selección devuelve DOS TrackItems, y agarrar el primero a ciegas a veces
 * agarra el de audio, que no tiene los params que se suelen buscar.
 *
 * Pero si lo ÚNICO seleccionado es audio, se devuelve ese. La primera versión
 * contestaba "no hay ningún clip seleccionado" con un clip de audio marcado en
 * el timeline, que es falso y manda a buscar el problema donde no está.
 */
async function getClipSeleccionado(sequence) {
  let seleccion = null;
  try { seleccion = await sequence.getSelection(); } catch (e) { return null; }
  if (!seleccion) return null;

  const items = await seleccion.getTrackItems();
  if (!items || !items.length) return null;

  for (let i = 0; i < items.length; i++) {
    if (await esClipDeVideo(items[i])) {
      return {
        clip: items[i], esAudio: false,
        trackIndex: await ubicarPistaDeClip(sequence, items[i])
      };
    }
  }
  return { clip: items[0], esAudio: true, trackIndex: -1 };
}

/** Exige un clip seleccionado, y si no hay dice en qué secuencia estaba mirando. */
/**
 * El clip sobre el que trabajar: el que se PIDIÓ, o el seleccionado.
 *
 * Los verbos de lectura (`param`, `efectos`) usaban solo la selección y se
 * comían `pista`/`indice`/`nombre` sin decir nada. El 2026-08-16 eso hizo leer
 * los efectos de "Cap. 2.mp4" cuando se habían pedido los de la capa de ajuste
 * de V2 — y por poco lleva a concluir que un efecto no se había aplicado cuando
 * lo que pasaba era que se estaba mirando otro clip.
 */
async function clipPedidoOSeleccionado(sequence, params) {
  if (params && (params.nombre !== undefined || params.pista !== undefined || params.indice !== undefined)) {
    const e = await ubicarClip(sequence, params);
    return { clip: e.clip, pista: e.pista, indice: e.indice };
  }
  return await exigirClip(sequence);
}

async function exigirClip(sequence) {
  const sel = await getClipSeleccionado(sequence);
  if (!sel) {
    throw new Error(
      `No hay ningún clip seleccionado en la secuencia "${sequence.name}". ` +
      "Seleccioná uno en el timeline y volvé a pedirlo."
    );
  }
  return sel;
}

/* ---------- componentes y params ---------- */

async function getComponente(clip, nombre) {
  const chain = await clip.getComponentChain();
  const n = await chain.getComponentCount();
  for (let i = 0; i < n; i++) {
    const c = await chain.getComponentAtIndex(i);
    if (String(await c.getDisplayName()) === nombre) return c;
  }
  return null;
}

/*
 * EL MISMO EFECTO MÁS DE UNA VEZ (2026-10-01). Un clip puede tener dos
 * `Lumetri Color` —el editor los apila—, y `getComponente` devuelve el PRIMERO: `param`, `fijar`, `keyframe`,
 * los de keyframe y `quitarEfecto` leían, escribían o borraban en él sin avisar. `indiceEfecto` elige la
 * aparición, 0 la primera en el orden de la cadena, como en `copiarEfecto`. Las escrituras rebotan si hay más
 * de una y no se eligió; las lecturas leen la primera y lo dicen.
 */
async function aparicionesDelEfecto(clip, nombre) {
  const chain = await clip.getComponentChain();
  const n = await chain.getComponentCount();
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = await chain.getComponentAtIndex(i);
    if (String(await c.getDisplayName()) === nombre) out.push({ comp: c, enCadena: i });
  }
  return out;
}
async function componenteElegido(clip, nombre, indiceEfecto) {
  const ap = await aparicionesDelEfecto(clip, nombre);
  if (indiceEfecto !== undefined && indiceEfecto !== null) {
    const k = Number(indiceEfecto);
    if (!Number.isInteger(k) || k < 0) {
      throw new Error(`\`indiceEfecto\` es cuál de los "${nombre}" del clip, 0 el primero: vino ${JSON.stringify(indiceEfecto)}. NO se tocó nada.`);
    }
    if (k >= ap.length) {
      throw new Error(`indiceEfecto ${k}: el clip tiene ${ap.length} "${nombre}"${ap.length ? ` (0 a ${ap.length - 1})` : ""}. NO se tocó nada.`);
    }
    return { comp: ap[k].comp, aparicion: k, total: ap.length, elegido: true };
  }
  return { comp: ap.length ? ap[0].comp : null, aparicion: ap.length ? 0 : null, total: ap.length, elegido: false };
}
/** Para las ESCRITURAS: con dos o más iguales y sin `indiceEfecto`, se rebota. */
function exigirUnaAparicion(e, nombre, nombreClip) {
  if (!e.elegido && e.total > 1) {
    throw new Error(`"${nombreClip}" tiene ${e.total} "${nombre}". Pasá \`indiceEfecto\` (0 = el primero, en el orden de la ` +
      "cadena) para decir en cuál: elegir por vos escribiría en uno sin saber cuál. NO se tocó nada.");
  }
}
function avisoDeAparicion(e, nombre) {
  if (!e || e.total <= 1) return "";
  return e.elegido ? ` · el "${nombre}" ${e.aparicion} de ${e.total} (indiceEfecto)`
    : ` · OJO: hay ${e.total} "${nombre}" y se leyó el PRIMERO: los otros, con \`indiceEfecto\``;
}

/**
 * Los nombres visibles de todos los params de un componente.
 *
 * Se usa para los mensajes de error: si no aparece el param que se pedía, el
 * mensaje lista los que SÍ están. Varios bugs se resolvieron solo porque el
 * estado decía qué había.
 */
function listarParams(project, componente) {
  const nombres = [];
  try {
    project.lockedAccess(() => {
      const n = componente.getParamCount();
      for (let i = 0; i < n; i++) {
        try { nombres.push(String(componente.getParam(i).displayName)); }
        catch (e) { nombres.push("<ilegible>"); }
      }
    });
  } catch (e) { /* devolvemos lo que se haya juntado */ }
  return nombres;
}

/*
 * Un param por nombre visible.
 *
 * Sincrónico y adentro de lockedAccess: estos métodos no son promesas, y una
 * referencia sacada de un lock no sirve afuera. Llamarlos con await da
 * "no es una función".
 */
function getParametro(project, componente, nombre) {
  let encontrado = null;
  project.lockedAccess(() => {
    const n = componente.getParamCount();
    for (let i = 0; i < n; i++) {
      const p = componente.getParam(i);
      if (String(p.displayName) === nombre) { encontrado = p; break; }
    }
  });
  return encontrado;
}

/*
 * En qué índice está un param, buscándolo por nombre visible.
 *
 * Hace falta porque los nombres NO son únicos: Lumetri Color repite "Saturation" tres veces,
 * "Temperature", "Tint", "Sharpen", "Look" y "HDR White" dos, y trae uno con nombre vacío —
 * cada grupo anidado tiene su propio juego. Guardar el índice junto al valor es lo único que
 * permite reponerlo en el grupo correcto.
 *
 * Devuelve -1 si no lo encuentra, que es distinto de 0.
 */
function indiceDe(project, componente, nombre) {
  let idx = -1;
  try {
    project.lockedAccess(() => {
      const n = componente.getParamCount();
      for (let i = 0; i < n; i++) {
        if (String(componente.getParam(i).displayName) === nombre) { idx = i; break; }
      }
    });
  } catch (e) { idx = -1; }
  return idx;
}

function contarKeyframes(project, param) {
  let n = -1;
  try {
    project.lockedAccess(() => {
      const t = param.getKeyframeListAsTickTimes();
      n = t && t.length ? t.length : 0;
    });
  } catch (e) { n = -1; }
  return n;
}

/*
 * Los valores de esta API no vienen siempre en la misma forma: el mismo dato
 * puede llegar como número, como string, o envuelto en un objeto {value} —a
 * veces más de una vez—. En vez de asumir una forma, se normaliza.
 */
function aNumero(v, profundidad) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return isNaN(v) ? null : v;
  if (typeof v === "string") { const n = Number(v); return isNaN(n) ? null : n; }
  if (typeof v === "object" && (profundidad || 0) < 4) return aNumero(v.value, (profundidad || 0) + 1);
  return null;
}

/**
 * Describe qué llegó realmente, para diagnosticar sin adivinar.
 *
 * Existe porque la primera versión de `motion` devolvía `valor: null` y nada
 * más: no había forma de saber si el param no existía, si vino en una envoltura
 * inesperada, o si el normalizador estaba mal. Un null pelado no se depura.
 */
function describirValor(v, profundidad) {
  if (v === null || v === undefined) return String(v);
  const t = typeof v;
  if (t === "number" || t === "string" || t === "boolean") return t + ":" + v;
  if (t === "object") {
    if ((profundidad || 0) > 3) return "objeto (muy anidado)";
    let claves;
    try { claves = Object.keys(v); } catch (e) { claves = null; }
    if (!claves || !claves.length) {
      // Sin claves propias enumerables puede ser una referencia de la API con
      // todo en getters: se prueban los nombres que nos interesan a mano.
      const sondas = ["x", "y", "value"];
      const vistos = [];
      for (let i = 0; i < sondas.length; i++) {
        try {
          const sub = v[sondas[i]];
          if (sub !== undefined) vistos.push(sondas[i] + "=" + describirValor(sub, (profundidad || 0) + 1));
        } catch (e) { vistos.push(sondas[i] + "=<tiró>"); }
      }
      return "objeto sin claves propias {" + (vistos.join(", ") || "nada de x/y/value") + "}";
    }
    return "objeto {" + claves.slice(0, 6).map((k) => {
      try { return k + "=" + describirValor(v[k], (profundidad || 0) + 1); }
      catch (e) { return k + "=<tiró>"; }
    }).join(", ") + "}";
  }
  return t;
}

/**
 * Un booleano, venga como venga.
 *
 * Hace falta porque hay params que son casillas —`Volume > Mute` llega como
 * `{value: false}`— y sin esto se leían como `null`, indistinguibles de un param
 * que no se pudo leer. Apareció recién al poder llegar a un clip de audio.
 */
function aBooleano(v, profundidad) {
  if (typeof v === "boolean") return v;
  if (v && typeof v === "object" && (profundidad || 0) < 4) {
    return aBooleano(v.value, (profundidad || 0) + 1);
  }
  return null;
}

/**
 * Un punto, venga como venga.
 *
 * Position NO llega como {x, y}: medido en Premiere, llega envuelto y INDEXADO
 * POR NÚMERO — `{value: {0: 0.5, 1: 0.5}}`. Buscar solo `.x`/`.y` daba null y no
 * había forma de saber por qué hasta que el verbo reportó el dato crudo.
 */
function aPunto(v, profundidad) {
  const d = profundidad || 0;
  if (!v || d > 4) return null;

  if (typeof v === "object") {
    if (typeof v.x === "number" && typeof v.y === "number") return { x: v.x, y: v.y };

    // Indexado: array de verdad o un objeto array-like. No se distingue desde
    // afuera y no hace falta: alcanza con que 0 y 1 den números.
    const x = aNumero(v[0]), y = aNumero(v[1]);
    if (x !== null && y !== null) return { x: x, y: y };

    if (v.value !== undefined) return aPunto(v.value, d + 1);
    return null;
  }

  if (typeof v === "string") {
    const p = String(v).split(/[,\s]+/).map(parseFloat).filter(isFinite);
    if (p.length >= 2) return { x: p[0], y: p[1] };
  }
  return null;
}

/** El valor vigente de un param en un tiempo, probando las vías en orden. */
/**
 * El valor de un parámetro en un tiempo dado, en TIEMPO DE MATERIAL.
 *
 * `getValueAtTime` va PRIMERA, y las dos cosas que eso cambia son mejoras:
 *
 * 1) **Saca el puntero del camino caliente.** `getKeyframePtr` devuelve un
 *    puntero a la estructura del keyframe y en ráfaga tira Premiere con SIGBUS
 *    (ver la nota de `getKeyframePtr` más arriba). Esta función la llaman una
 *    docena de verbos, así que era el peor lugar donde tenerlo.
 *
 * 2) **Devuelve el valor INTERPOLADO y no el del keyframe anterior.** El puntero
 *    daba una escalera: en un clip que va de 100 a 110, a la mitad contestaba
 *    100. Medido el 2026-08-16 con las tres vías lado a lado:
 *
 *        frac    puntero   getValueAtTime
 *        0       100       100
 *        0.25    100       102.5
 *        0.5     100       105
 *        0.75    100       107.5
 *
 *    Eso arregla de paso el salto de la cola en `cortar`, que leía en el punto
 *    de corte y heredaba el valor de arranque.
 *
 * Se probó con y sin keyframes, sobre números (`Scale`) y sobre puntos
 * (`Position`), y anduvo en los cuatro casos devolviendo la misma forma
 * `{value}`. El puntero queda de última: si algún parámetro no soportara
 * `getValueAtTime`, una llamada suelta no hace daño — lo que mata es la ráfaga.
 */
async function valorEnTiempo(project, param, tickTime) {
  try {
    const v = await param.getValueAtTime(tickTime);
    if (v !== undefined && v !== null) return v;
  } catch (e) { /* seguimos */ }

  try {
    const kf = await param.getStartValue();
    if (kf) return kf.value;
  } catch (e) { /* seguimos */ }

  let crudo;
  try {
    project.lockedAccess(() => {
      const tiempos = param.getKeyframeListAsTickTimes();
      if (!tiempos || !tiempos.length) return;
      const t = Number(tickTime.ticks);
      let elegido = null;
      for (let i = 0; i < tiempos.length; i++) {
        const ti = Number(tiempos[i].ticks);
        if (ti <= t && (elegido === null || ti > Number(elegido.ticks))) elegido = tiempos[i];
      }
      if (!elegido) elegido = tiempos[0];
      const kf = param.getKeyframePtr(elegido);
      if (kf) crudo = kf.value;
    });
  } catch (e) { crudo = undefined; }
  return crudo !== undefined ? crudo : null;
}

/* ---------- pistas ---------- */

/**
 * Resuelve la etiqueta de pista de VIDEO y **rechaza las de audio**.
 *
 * Sin esto, `{pista: "A1"}` pasaba derecho: `parseInt("A1".slice(1)) - 1` da 0,
 * y el verbo llamaba `getVideoTrack(0)`, o sea **V1**. Operaba sobre la pista
 * equivocada sin decir una palabra — `cerrarHuecos({pista:"A1"})` estiraba
 * clips de video creyendo que arreglaba el audio.
 *
 * Es el peor tipo de error que puede tener este bridge: uno que devuelve éxito.
 * Y era fácil de encontrar de la peor manera, porque `clips` SÍ lista `A1` y los
 * verbos que apuntan a un clip suelto SÍ la aceptan, así que la etiqueta parece
 * válida en todos lados menos acá.
 */
function pistaDeVideo(valor, verbo) {
  const pista = typeof valor === "string" ? valor.toUpperCase() : "V" + (valor || 1);
  const m = /^V(\d+)$/.exec(pista);
  if (!m) {
    throw new Error(
      `\`${verbo}\` trabaja sobre pistas de VIDEO y le llegó "${pista}". ` +
      (/^A\d+$/.test(pista)
        ? `Las de audio no se pueden: el verbo habría operado sobre V${pista.slice(1)} sin avisar.`
        : `Se espera V1, V2, etc.`)
    );
  }
  return { pista: pista, pistaIndex: parseInt(m[1], 10) - 1 };
}

/**
 * Como `pistaDeVideo`, pero acepta las DOS letras. Solo para los verbos que de
 * verdad saben trabajar sobre audio: el resto tiene que seguir rechazando "A1",
 * porque operar sobre la pista equivocada en silencio es peor que no poder.
 */
function pistaDeSecuencia(valor, verbo) {
  const pista = typeof valor === "string" ? valor.toUpperCase() : "V" + (valor || 1);
  const m = /^([VA])(\d+)$/.exec(pista);
  if (!m) throw new Error(`\`${verbo}\`: no se entiende la pista "${pista}". Se espera V1, V2, A1, etc.`);
  return { pista: pista, pistaIndex: parseInt(m[2], 10) - 1, esAudio: m[1] === "A" };
}

/* ---------- tiempo ---------- */

// Un segundo de Premiere. Los tiempos de la API son ticks; los de la
// conversación son segundos, y la conversión va en un solo lugar.
const TICKS_POR_SEGUNDO = 254016000000;

const aSegundos = (tick) => Number(tick.ticks) / TICKS_POR_SEGUNDO;

/*
 * EL NIVEL DE UN CLIP DE AUDIO NO VIENE EN dB (medido el 2026-09-26). `Volume > Level` es la escala
 * CRUDA de Premiere, crudo = 10^((dB − 15)/20): 0 dB es 0,1778 y el tope, 1, es +15 dB. Medido de
 * AFUERA —cinco tramos de un tono exportados a WAV y medidos con ffmpeg—: los crudos de −6, +6, −18 y
 * +15 dB salieron −6,0, +6,0, −18,0 y +15,0 dB contra el 0,1778 de fábrica, que sonó igual que el
 * archivo. Leído como lineal, 0,1778 parece −15 dB, y una sesión se lo informó así al editor
 * (un reporte de uso, 2026-09-25); escrito en dB, −6 se clampea a 0 y el clip queda MUDO. Solo este param:
 * `Channel Volume` quizás use la misma escala, y no está medido.
 */
const esNivelDeAudio = (efecto, param) =>
  /^volume$/i.test(String(efecto || "")) && /^level$/i.test(String(param || ""));
const crudoADb = (c) => (typeof c === "number" && c > 0 ? 20 * Math.log10(c) + 15 : -Infinity);
const dbACrudo = (db) => Math.pow(10, (db - 15) / 20);
const textoDb = (c) => {
  const d = crudoADb(c);
  if (!isFinite(d)) return "-inf dB, MUDO";
  const r = Math.round(d * 10) / 10;
  return `${(r === 0 ? 0 : r).toFixed(1)} dB`;   // sin «-0.0»: el crudo de fábrica da -0,0000001
};
const ESCALA_NIVEL = "Level es CRUDO: 0 dB = 0.1778 y 1 = +15 dB; en dB se pide con `db`";
/* Lo que se pide para Level, validado ANTES de escribir: `db` explícito, o `valor` crudo en su rango.
   Un crudo fuera de 0..1 nunca es lo que se quiso —negativo es el clip MUDO—, así que rebota. */
function nivelPedido(e, donde) {
  if (e.db !== undefined) {
    if (typeof e.db !== "number" || !isFinite(e.db)) throw new Error(`${donde}: \`db\` tiene que ser un número. NO se escribió nada.`);
    if (e.valor !== undefined) throw new Error(`${donde}: pasá \`db\` o \`valor\`, no los dos (con Level, \`valor\` es el número CRUDO). NO se escribió nada.`);
    if (e.db > 15) throw new Error(`${donde}: Level llega a +15 dB (crudo 1) y se pidió ${e.db} dB. NO se escribió nada.`);
    return dbACrudo(e.db);
  }
  if (typeof e.valor === "number" && (e.valor < 0 || e.valor > 1)) {
    throw new Error(`${donde}: Volume > Level es CRUDO, de 0 a 1 —0 dB es 0.1778 y 1 es +15 dB—, y vino ${e.valor}. ` +
      `Para pedirlo en dB: \`db: ${e.valor}\`. Con ${e.valor} crudo el clip quedaría ${e.valor < 0 ? "MUDO" : "en +15 dB"}. NO se escribió nada.`);
  }
  return e.valor;
}
const aTick = (segundos) =>
  ppro.TickTime.createWithTicks(String(Math.round(segundos * TICKS_POR_SEGUNDO)));

/*
 * AL CUADRO MÁS CERCANO de la secuencia (2026-10-12, un reporte de uso). Un borde que va a Premiere se redondea
 * ACÁ, antes de pasarlo, porque Premiere lo resuelve mal de dos maneras distintas:
 *  - lo que PEGA lo BAJA al cuadro: los in/out del medio en el overwrite —medido en `colocarLote`,
 *    0,01075 → 0—. Una capa con `dura: 14.733333` a 30 fps son 441,99999 cuadros, y entró con 441: un
 *    cuadro ENTERO de menos, con seis decimales bien puestos;
 *  - lo que RECORTA o MUEVE lo deja donde cae: una `salida` de 14,7334 dejó el fin 0,07 ms pasado el
 *    borde, y Premiere dibujó en el export ese cuadro de más.
 * `tpf` son los ticks por cuadro de `getTimebase()`; sin ellos no se toca nada, y quien llama lo dice. Es
 * la aritmética entera de `cuantizarAlFrame`, sin su chequeo de distancia: acá manda el valor pedido.
 */
function ticksAlCuadro(ticks, tpf) {
  return isFinite(tpf) && tpf > 0 ? Math.round(ticks / tpf) * tpf : ticks;
}
function tickAlCuadro(segundos, tpf) {
  return ppro.TickTime.createWithTicks(String(ticksAlCuadro(Math.round(segundos * TICKS_POR_SEGUNDO), tpf)));
}
/* Unos ticks en cuadros, con tres decimales: un borde ENTRE cuadros se ve como fracción. Con segundos
   redondeados al milisegundo no se ve: 45,4667 y 45,46673 dicen los dos «45.467». */
function enCuadros(ticks, tpf) {
  return isFinite(tpf) && tpf > 0 ? Number((ticks / tpf).toFixed(3)) : null;
}
/*
 * LA ENTRADA QUE PREMIERE BAJÓ AL PEGAR (2026-10-29, un reporte de uso). `insertar` pega con el in/out que el medio
 * ya tenía —del editor, de `in_out_medio`, de un subclip—, y Premiere lo BAJA a la grilla de la SECUENCIA: un
 * ProRes de 59,94 con entrada 0,5976 entró en una de 30 con 0,567 (17/30), y el verbo decía `entro: true` sin
 * más. Se reconoce por su FIRMA y por nada más: el clip quedó MENOS DE UN CUADRO de secuencia por debajo del
 * medio. Una diferencia cualquiera no alcanza: un PNG o un Transparent Video entran con in-point ~3600 con el
 * medio en 0, y eso es otra cosa. Un medio SIN MARCA cae solo: el centinela es −400000 s, y la diferencia da
 * negativa. Sin `tpf`, null. `cercana` es lo que hay que pedirle al medio para que entre exacto: el cuadro MÁS
 * CERCANO de la grilla.
 */
function entradaBajadaDe(kMedio, kClip, tpf) {
  if (!(isFinite(tpf) && tpf > 0) || !isFinite(kMedio) || !isFinite(kClip)) return null;
  const bajo = kMedio - kClip;
  if (!(bajo > 0 && bajo < tpf)) return null;
  const s = (k) => Number((k / TICKS_POR_SEGUNDO).toFixed(4));
  return { delMedio: s(kMedio), quedo: s(kClip), cuadros: enCuadros(bajo, tpf), cercana: s(ticksAlCuadro(kMedio, tpf)) };
}
/* Y el LARGO, que sirve también donde la entrada no se puede comparar: la de un SUBCLIP se lee relativa a él
   —0—, y uno de 2 s de un 25p entró en una de 23,976 con 1,9603, 47 cuadros: 0,952 de cuadro menos, callado.
   Mismo criterio: distinto en MENOS DE UN CUADRO, para arriba o para abajo; `cuadros` lleva el signo. */
function largoCambiadoDe(kMedio, kClip, tpf) {
  if (!(isFinite(tpf) && tpf > 0) || !isFinite(kMedio) || !isFinite(kClip)) return null;
  const d = kClip - kMedio;
  if (d === 0 || Math.abs(d) >= tpf) return null;
  const s = (k) => Number((k / TICKS_POR_SEGUNDO).toFixed(4));
  return { delMedio: s(kMedio), quedo: s(kClip), cuadros: enCuadros(d, tpf) };
}
/* Lo mismo ANTES de pegar, para `in_out_medio`: una entrada fuera de la grilla de la secuencia activa va a
   entrar BAJADA. null si cae en un cuadro. */
function fueraDeGrillaDe(k, tpf) {
  if (!(isFinite(tpf) && tpf > 0) || !isFinite(k) || k % tpf === 0) return null;
  const s = (x) => Number((x / TICKS_POR_SEGUNDO).toFixed(4));
  return { alInsertar: s(Math.floor(k / tpf) * tpf), cercana: s(ticksAlCuadro(k, tpf)) };
}
/* Los tres tiempos de un clip en TICKS, sin redondear: para comparar antes y después, y para hacer cuentas. */
async function ticksDe(clip) {
  return {
    s: Number((await clip.getStartTime()).ticks),
    e: Number((await clip.getEndTime()).ticks),
    i: Number((await clip.getInPoint()).ticks)
  };
}

/**
 * Los keyframes NO viven en tiempo de secuencia: viven en TIEMPO DE MATERIAL.
 *
 * Un clip que empieza en el segundo 40 de la secuencia y está recortado para
 * arrancar en el segundo 12 de su fuente tiene su propio reloj. Un keyframe que
 * el usuario ve "en el playhead" se guarda en `inPoint + (playhead − start)`.
 *
 * Es una trampa cara porque en el caso fácil no se nota: si el clip empieza en 0
 * y no está recortado, los dos relojes coinciden y escribir el tiempo de
 * secuencia "funciona". Con UN solo keyframe tampoco se nota nunca, porque el
 * valor queda constante y no importa dónde cayó. Aparece recién al animar, con
 * el movimiento corrido respecto de donde se pidió.
 */
async function relojDelClip(clip) {
  const start = Number((await clip.getStartTime()).ticks);
  const inPoint = Number((await clip.getInPoint()).ticks);

  /*
   * LA VELOCIDAD ENTRA EN LA CUENTA. Un clip al 50% tiene su material corriendo
   * a la mitad, así que dos keyframes separados 5s en la secuencia están
   * separados 2,5s en el material.
   *
   *   material = velocidad × (entrada + secuencia − inicio)
   *
   * Medido: en un clip a 0.5x con entrada 15,84s, pedir keyframes en 100/105/110
   * los ponía en 215,84/225,84/235,84 del timeline —el espaciado duplicado, que
   * es 1/0.5—. La fórmula vieja no tenía el factor y era este mismo caso con la
   * velocidad en 1; por eso pasó todas las pruebas anteriores.
   */
  const velocidad = (await velocidadDe(clip)) || 1;
  const aMaterialTicks = (ticksSecuencia) => velocidad * (inPoint + ticksSecuencia - start);

  return {
    // Sin caer antes del arranque del material.
    aMaterial: (tickSecuencia) =>
      ppro.TickTime.createWithTicks(
        String(Math.round(Math.max(velocidad * inPoint, aMaterialTicks(Number(tickSecuencia.ticks)))))
      ),
    // Y la vuelta, para reportar los keyframes en el reloj que usa el usuario.
    aSegundosDeSecuencia: (tickMaterial) =>
      (Number(tickMaterial.ticks) / velocidad - inPoint + start) / TICKS_POR_SEGUNDO,
    velocidad: velocidad,
    desfaseSegundos: (inPoint - start) / TICKS_POR_SEGUNDO
  };
}

/* ---------- verbos ---------- */

/**
 * Reflexión sobre los objetos de la API: qué métodos existen de verdad.
 *
 * Es un verbo DIAGNÓSTICO y temporal. Existe porque hace falta saber cómo se
 * mueve la selección y el playhead, y la alternativa era probar nombres
 * inventados hasta que alguno no tire — que es como se rompen cosas y como se
 * escriben "no se puede" que después resultan falsos.
 *
 * Solo LEE nombres de métodos del prototipo. No llama a ninguno: una sonda que
 * enumeró llamando getters a lo bruto crasheó Premiere una vez.
 */
async function api(params) {
  // La secuencia es OPCIONAL: reflejar la API no la necesita, y este verbo es
  // justo el que hace falta cuando algo no anda en un proyecto recién creado.
  const project = await getProyecto();
  let sequence = null;
  try { sequence = await project.getActiveSequence(); } catch (e) { sequence = null; }

  /*
   * Con `objeto` refleja una fábrica del módulo por nombre —VideoFilterFactory,
   * SequenceEditor, TransitionFactory— en vez del juego fijo. Cada pregunta
   * nueva sobre la API costaba un Reload; así cuesta una llamada.
   *
   * Sigue sin LLAMAR a nada: lee nombres. Una sonda que enumeró llamando
   * getters a lo bruto crasheó Premiere.
   */
  if (typeof params.objeto === "string") {
    /*
     * Acepta rutas con puntos —"Constants.MediaType"— porque las constantes de
     * esta API viven anidadas y saber sus VALORES es lo que resolvió más de una
     * firma: el tercer argumento de createRemoveItemsAction salió de enumerar
     * Constants.MediaType y probar.
     */
    const partes = params.objeto.split(".");
    let obj = ppro;
    for (let i = 0; i < partes.length; i++) {
      const siguiente = obj ? obj[partes[i]] : undefined;
      if (siguiente === undefined) {
        throw new Error(
          `No se llegó a "${params.objeto}": ${partes.slice(0, i).join(".") || "premierepro"} ` +
          `no expone "${partes[i]}". Tiene: ` +
          Object.getOwnPropertyNames(obj || {}).sort().join(", ")
        );
      }
      obj = siguiente;
    }

    // Si es una bolsa de constantes, lo útil son los valores.
    const valores = {};
    let sonConstantes = false;
    try {
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          valores[k] = v; sonConstantes = true;
        }
      }
    } catch (e) { /* no se pudo, seguimos con los nombres */ }
    /*
     * Las constantes SE SUMAN, no reemplazan. La primera versión cortaba acá y
     * devolvía solo los valores: SequenceSettings tiene decenas de constantes y
     * también los métodos que hacían falta, y quedaban escondidos.
     */
    const soloConstantes = sonConstantes ? valores : null;
    /*
     * Con la aridad al lado del nombre: `fn.length` dice cuántos argumentos
     * declara. No siempre es confiable en funciones puenteadas desde nativo —a
     * veces da 0— pero cuando da un número sirve, y es la diferencia entre
     * escribir una firma y adivinarla. Se lee, no se llama.
     */
    const conAridad = (contenedor, nombres) => nombres.map((n) => {
      try {
        const v = contenedor[n];
        return typeof v === "function" ? `${n}(${v.length})` : n;
      } catch (e) { return n + "(?)"; }
    });

    const estaticos = conAridad(
      obj, Object.getOwnPropertyNames(obj).filter((n) => n !== "prototype").sort());
    let deInstancia = [];
    try {
      if (obj.prototype) {
        deInstancia = conAridad(
          obj.prototype,
          Object.getOwnPropertyNames(obj.prototype).filter((n) => n !== "constructor").sort());
      }
    } catch (e) { /* puede no tener prototype accesible */ }
    return {
      resumen:
        `${params.objeto}: ${estaticos.length} estáticos` +
        (deInstancia.length ? `, ${deInstancia.length} de instancia` : "") +
        (soloConstantes ? `, ${Object.keys(soloConstantes).length} constantes` : "") +
        ` · estáticos: ${estaticos.join(", ")}` +
        (deInstancia.length ? ` · instancia: ${deInstancia.join(", ")}` : ""),
      estaticos: estaticos,
      deInstancia: deInstancia,
      constantes: soloConstantes
    };
  }

  const metodosDe = (obj) => {
    if (!obj) return ["<null>"];
    const nombres = new Set();
    try {
      let p = Object.getPrototypeOf(obj);
      let nivel = 0;
      while (p && p !== Object.prototype && nivel < 4) {
        for (const n of Object.getOwnPropertyNames(p)) {
          if (n !== "constructor") nombres.add(n);
        }
        p = Object.getPrototypeOf(p);
        nivel++;
      }
      for (const n of Object.getOwnPropertyNames(obj)) nombres.add(n);
    } catch (e) {
      return ["<no se pudo reflejar: " + e + ">"];
    }
    return [...nombres].sort();
  };

  const salida = {
    sequence: metodosDe(sequence),
    project: metodosDe(project)
  };

  const sel = await getClipSeleccionado(sequence);
  salida.trackItem = sel ? metodosDe(sel.clip) : ["<sin clip seleccionado>"];

  // Un PARAM de verdad: sus métodos no se pueden reflejar desde el módulo
  // porque no hay una clase Param expuesta, solo instancias que salen de un
  // componente.
  try {
    if (sel) {
      const mo = await getComponente(sel.clip, "Motion");
      if (mo) {
        const cual = getParametro(project, mo, "Scale") ? "Scale" : "Scale Height";
        const pp = getParametro(project, mo, cual);
        salida.param = pp ? metodosDe(pp) : ["<sin param de escala>"];
      } else salida.param = ["<el clip no tiene Motion>"];
    } else salida.param = ["<sin clip seleccionado>"];
  } catch (e) { salida.param = ["<no se pudo reflejar: " + e + ">"]; }

  try {
    const track = await sequence.getVideoTrack(0);
    salida.videoTrack = metodosDe(track);
  } catch (e) {
    salida.videoTrack = ["<no se pudo traer V1: " + e + ">"];
  }

  // setSelection existe, pero no cómo se ARMA lo que espera. Se mira el objeto
  // que devuelve getSelection (qué sabe hacer) y las fábricas de nivel superior
  // del módulo, que es donde viven los createX de esta API.
  try {
    const s = await sequence.getSelection();
    salida.selection = metodosDe(s);
  } catch (e) {
    salida.selection = ["<no se pudo traer la selección: " + e + ">"];
  }

  try {
    salida.fabricasDePpro = Object.getOwnPropertyNames(ppro)
      .filter((n) => /select|trackitem/i.test(n))
      .sort();
  } catch (e) {
    salida.fabricasDePpro = ["<no se pudo reflejar ppro: " + e + ">"];
  }

  return {
    resumen:
      `métodos: sequence ${salida.sequence.length}, project ${salida.project.length}, ` +
      `trackItem ${salida.trackItem.length}, videoTrack ${salida.videoTrack.length}`,
    metodos: salida
  };
}

/**
 * Lee el playhead, y opcionalmente lo mueve.
 *
 * Siempre RELEE después de mover y devuelve las dos cosas —a dónde se pidió ir y
 * dónde quedó— porque esta API puede aceptar la llamada y no moverse. La única
 * prueba es la posición posterior.
 */
async function playhead(params) {
  const { sequence } = await getProyectoYSecuencia();

  const antes = await sequence.getPlayerPosition();
  let intento = null;

  if (typeof params.segundos === "number") {
    try {
      await sequence.setPlayerPosition(aTick(params.segundos));
      intento = "setPlayerPosition";
    } catch (e) {
      intento = "setPlayerPosition tiró: " + (e && e.message ? e.message : e);
    }
  }

  const despues = await sequence.getPlayerPosition();
  const segAntes = aSegundos(antes);
  const segDespues = aSegundos(despues);

  return {
    resumen:
      typeof params.segundos === "number"
        ? `playhead ${segAntes.toFixed(2)}s → ${segDespues.toFixed(2)}s ` +
          `(se pidió ${params.segundos.toFixed(2)}s)` +
          (Math.abs(segDespues - params.segundos) > 0.05 ? " · NO SE MOVIÓ A DONDE SE PIDIÓ" : "")
        : `playhead en ${segDespues.toFixed(2)}s`,
    segundos: segDespues,
    segundosAntes: segAntes,
    pedido: typeof params.segundos === "number" ? params.segundos : null,
    via: intento
  };
}

/**
 * Los clips de la secuencia, pista por pista.
 *
 * Es lo que convierte al bridge en algo con lo que se puede trabajar: sin esto
 * solo se ve el clip que el usuario tenga seleccionado.
 */
/*
 * El estado de SALIDA de una pista: el OJITO en video, el mute en audio. Hasta el
 * 2026-09-11 no lo leia ningun verbo, y eso convertia un toggle de un clic en un modo
 * de fallo silencioso completo: `clips` listaba los clips en su lugar, `revisar` decia
 * "sin problemas", el colocador informaba "6 de 6 colocados y verificados", y el render
 * salia NEGRO. Medido: `setMute(true)` sobre una pista de video deja el cuadro en media
 * 0,00 y al desmutear vuelve a 89,07.
 *
 * Va en UN helper y no copiado en cada verbo porque `clips` ya pago esa leccion con sus
 * dos bucles: dos caminos para la misma pregunta se separan siempre.
 *
 * Devuelve true / false, o un STRING con el motivo si la lectura tiro. Nunca false por
 * defecto: asumir que se ve es asumir justo el lado que costo un cuadro negro entregado.
 */
async function estadoDeSalida(track) {
  try { return await track.isMuted(); }
  catch (e) { return "NO SE PUDO LEER (" + String((e && e.message) || e).slice(0, 40) + ")"; }
}

/* El aviso en palabras, que cambia con el tipo: una pista de video NO SE VE y una de
   audio NO SE OYE. Decir "muteada" de un ojito manda a mirar el lugar equivocado. */
function avisoDeSalida(etiqueta, estado, cuantos) {
  if (estado === true) {
    return etiqueta + " (" + cuantos + " clip(s)) " +
      (etiqueta[0] === "V" ? "TIENE LA SALIDA APAGADA: los clips estan pero NO SE VEN"
                           : "esta MUTEADA: los clips estan pero NO SE OYEN");
  }
  return etiqueta + " (" + cuantos + " clip(s)): estado de salida " + estado;
}

async function clips(params) {
  const { sequence } = await getProyectoYSecuencia();

  /*
   * UN SOLO recorrido para video y audio. Antes eran dos bucles y divergieron:
   * el de audio no calculaba entrada, desfase ni velocidad porque se escribió
   * antes de que existieran esos campos, y los clips de audio salían con
   * `undefined`. Es el mismo achaque que tuvo `seleccionar` con su propio
   * escaneo: dos caminos para la misma pregunta se separan siempre.
   */
  const grupos = [
    { letra: "V", cuantas: await sequence.getVideoTrackCount(), traer: (i) => sequence.getVideoTrack(i) },
    { letra: "A", cuantas: await sequence.getAudioTrackCount(), traer: (i) => sequence.getAudioTrack(i) }
  ];

  // `pista` puede venir como número (1 = V1) o como etiqueta ("V2", "A1").
  const pedida =
    typeof params.pista === "number" ? "V" + params.pista
      : typeof params.pista === "string" ? params.pista.toUpperCase()
      : null;

  const disponibles = [];
  for (const g of grupos) for (let t = 0; t < g.cuantas; t++) disponibles.push(g.letra + (t + 1));
  if (pedida && disponibles.indexOf(pedida) === -1) {
    throw new Error(
      `La secuencia "${sequence.name}" no tiene una pista "${pedida}". Tiene: ${disponibles.join(", ")}.`
    );
  }

  const salida = [];
  const apagadas = [];
  /* Los bordes también en CUADROS, de los ticks (2026-10-12, un reporte de uso): un fin 0,07 ms pasado el borde
     —que Premiere dibuja como un cuadro de más— se lee «45.467» igual que el bueno, y en cuadros es 1364,002. */
  let tpf = null;
  try { tpf = Number(await sequence.getTimebase()); } catch (e) { tpf = null; }
  if (!isFinite(tpf) || tpf <= 0) tpf = null;
  for (const g of grupos) {
    for (let t = 0; t < g.cuantas; t++) {
      const etiqueta = g.letra + (t + 1);
      if (pedida && etiqueta !== pedida) continue;
      const track = await g.traer(t);
      if (!track) continue;
      /* UNA lectura por PISTA, no por clip, y el `track` ya esta en la mano. */
      const apagada = await estadoDeSalida(track);
      const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      if (items.length && apagada !== false) apagadas.push(avisoDeSalida(etiqueta, apagada, items.length));
      for (let i = 0; i < items.length; i++) {
        const t4 = await tiemposDe(items[i]);
        const k4 = tpf === null ? null : await ticksDe(items[i]);
        /* La ENTRADA en segundos de FUENTE, que es lo que pide `editar`: a otra velocidad, `getInPoint` va en tiempo de
           clip —fuente ÷ velocidad, medido el 2026-10-20—, y un clip al 200% que mostraba el segundo 6 se listaba con
           entrada 3. Lo que la usa para pasar de fuente a secuencia, como `audio.js`, la toma como fuente. Invertido o
           sin leer, queda cruda: no está medido. */
        const vel = await velocidadDe(items[i]);
        const factor = typeof vel === "number" && vel > 0 ? vel : 1;
        const entrada = factor === 1 ? t4.entrada
          : Number(((k4 ? k4.i / TICKS_POR_SEGUNDO : t4.entrada) * factor).toFixed(3));
        salida.push({
          pista: etiqueta,
          indice: i,
          nombre: String(await items[i].getName()),
          desde: t4.desde,
          hasta: t4.hasta,
          dura: Number((t4.hasta - t4.desde).toFixed(3)),
          cuadros: k4 === null ? null : { desde: enCuadros(k4.s, tpf), hasta: enCuadros(k4.e, tpf) },
          entrada: entrada,
          desfase: factor === 1 ? t4.desfase : Number((entrada - t4.desde).toFixed(3)),
          // La velocidad importa para los keyframes y para los tiempos de la
          // transcripción: si no es 1, los dos relojes corren distinto.
          velocidad: vel,
          /*
           * Y si es CAPA DE AJUSTE, porque no se trata como un clip.
           *
           * Escalarla al 50 —lo que hace el flujo del curso con toda la pista—
           * deja la corrección en un rectángulo en el medio del cuadro y el
           * resto sin corregir. Medido y mirado en un frame el 2026-08-16.
           * Sin este dato no hay forma de distinguirla de un clip común.
           */
          esCapaDeAjuste: await esCapaDeAjuste(items[i]),
          /*
           * EL OJITO DEL CLIP. Faltaba, y el hueco no era cosmetico: `desactivar` lo
           * ESCRIBE y este verbo --que es con el que uno mira una pista-- no lo devolvia,
           * asi que era write-only. Y quien lo leyera de la fila obtenia `undefined`, que
           * es falsy: contar `filter(x => x.desactivado)` daba CERO sobre una pista entera
           * deshabilitada. Paso el 2026-09-17 sobre la locucion en español de un pitch, y
           * mando a investigar por que no sonaba algo que estaba apagado a la vista.
           */
          desactivado: await ojito(items[i]),
          pistaApagada: apagada
        });
      }
    }
  }

  const off = salida.filter((c) => c.desactivado === true);
  const sinLeer = salida.filter((c) => c.desactivado === null);

  return {
    resumen:
      (salida.length === 0
        ? `Sin clips en ${pedida || `"${sequence.name}"`}.`
        : `${salida.length} clips en ${pedida || `"${sequence.name}"`} · ` +
          salida.map((c) => `${c.pista}[${c.indice}] "${c.nombre}" ${c.desde}-${c.hasta}s`).join(" · ")) +
      /* En el RESUMEN y no solo en el dato: un dato que esta en la respuesta y no en el
         resumen es un dato que no esta, y este es el que evita entregar un cuadro negro. */
      (apagadas.length ? ` · OJO: ${apagadas.join(" · ")}` : "") +
      /* Y los clips con el OJITO apagado, por el mismo motivo: estan en la pista, salen
         en la lista con su tiempo y su duracion, y NO SE VEN. Sin esto en el resumen, una
         pista entera deshabilitada se lee igual que una sana. */
      (off.length
        ? ` · OJO: ${off.length} de ${salida.length} clip(s) tienen el OJITO APAGADO y NO SE VEN: ` +
          off.slice(0, 6).map((c) => `${c.pista}[${c.indice}]`).join(" ") +
          (off.length > 6 ? ` y ${off.length - 6} mas` : "")
        : "") +
      (sinLeer.length
        ? ` · en ${sinLeer.length} clip(s) NO se pudo leer el ojito (van con desactivado:null)`
        : ""),
    clips: salida,
    pistasApagadas: apagadas,
    clipsDesactivados: off.map((c) => `${c.pista}[${c.indice}]`)
  };
}

/**
 * Los efectos del clip seleccionado, con los nombres reales de sus params.
 *
 * Es el verbo de descubrimiento: sin esto hay que saber de antemano cómo se
 * llama cada cosa, y los nombres de esta API no son adivinables. El Gaussian
 * Blur se llama "Gaussian Blur (Legacy)"; Motion expone "Scale" y "Scale Width"
 * pero no "Scale Height", y Transform al revés. Listar es más barato que errar.
 */
async function efectos(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const sel = await clipPedidoOSeleccionado(sequence, params);
  const nombreClip = String(await sel.clip.getName());

  const chain = await sel.clip.getComponentChain();
  const n = await chain.getComponentCount();

  const salida = [];
  for (let i = 0; i < n; i++) {
    const c = await chain.getComponentAtIndex(i);
    const nombre = String(await c.getDisplayName());
    salida.push({ indice: i, nombre: nombre, params: listarParams(project, c) });
  }
  /* Con dos del mismo nombre, cada uno lleva su `indiceEfecto`: es lo que piden los verbos que leen o escriben
     un efecto por nombre, y sin verlo acá no hay cómo saber cuál es cuál. */
  const cuenta = {};
  for (const e of salida) cuenta[e.nombre] = (cuenta[e.nombre] || 0) + 1;
  const visto = {};
  for (const e of salida) if (cuenta[e.nombre] > 1) { e.indiceEfecto = visto[e.nombre] || 0; visto[e.nombre] = e.indiceEfecto + 1; }

  return {
    resumen:
      `"${nombreClip}" tiene ${salida.length} efectos: ` +
      salida.map((e) => `${e.nombre}${e.indiceEfecto !== undefined ? ` #${e.indiceEfecto}` : ""} (${e.params.length} params)`).join(", ") +
      (Object.keys(cuenta).some((k) => cuenta[k] > 1) ? " · los #n son el `indiceEfecto` de los repetidos" : ""),
    clip: nombreClip,
    efectos: salida
  };
}

/**
 * Un param de un efecto cualquiera, con sus keyframes en tiempo de SECUENCIA.
 *
 * Los tiempos se devuelven convertidos al reloj del usuario, no en el del
 * material: un keyframe reportado en tiempo de material sería un número que no
 * se corresponde con nada de lo que se ve en el timeline.
 */
async function param(params) {
  /*
   * `param` LEE. Si le llega un valor, hay que rebotarlo y decir con qué verbo
   * se escribe, porque el que lo mandó cree que escribió.
   *
   * Pasó el 2026-08-16 tratando de aplicar un look de Lumetri: se le pasó
   * `valor: 25` a `param`, el verbo lo ignoró y devolvió la lectura —"0"— sin
   * una palabra. Parecía que Lumetri no aceptaba escrituras, cuando lo que
   * pasaba era que se estaba usando el verbo equivocado.
   */
  if (params.valor !== undefined || typeof params.x === "number" || typeof params.y === "number") {
    throw new Error(
      "`param` solo LEE. Para escribir: `fijar` pone un valor fijo sin keyframes " +
      "—que es lo que querés para un color o una escala— y `keyframe` agrega un " +
      "keyframe en el playhead, que anima."
    );
  }
  const { project, sequence } = await getProyectoYSecuencia();
  const sel = await clipPedidoOSeleccionado(sequence, params);
  const nombreClip = String(await sel.clip.getName());
  const nombreEfecto = params.efecto || "Motion";

  const ef = await componenteElegido(sel.clip, nombreEfecto, params.indiceEfecto);
  const comp = ef.comp;
  if (!comp) {
    const chain = await sel.clip.getComponentChain();
    const n = await chain.getComponentCount();
    const hay = [];
    for (let i = 0; i < n; i++) hay.push(String(await (await chain.getComponentAtIndex(i)).getDisplayName()));
    throw new Error(`"${nombreClip}" no tiene un efecto "${nombreEfecto}". Tiene: ${hay.join(", ")}.`);
  }

  const p = getParametro(project, comp, params.param);
  if (!p) {
    throw new Error(
      `El efecto "${nombreEfecto}" de "${nombreClip}" no expuso "${params.param}". ` +
      `Tiene: ${listarParams(project, comp).join(", ")}.`
    );
  }

  const reloj = await relojDelClip(sel.clip);
  const playhead = await sequence.getPlayerPosition();
  const crudo = await valorEnTiempo(project, p, reloj.aMaterial(playhead));

  /*
   * Los tiempos Y el valor de cada keyframe. Sin los valores no se puede leer
   * una animación que ya existe —por ejemplo para copiarle la velocidad a otros
   * clips— y había que mover el playhead a cada uno, que es carísimo.
   */
  /*
   * LOS VALORES DE LOS KEYFRAMES, con `getValueAtTime` y NO con un puntero (2026-10-18). Se pedía un
   * `getKeyframePtr` por keyframe adentro del lock: es el SIGBUS diferido que tiró Premiere tres veces y que el
   * 2026-08-15 se sacó de `leerEscalas` —90 punteros en ~2 s—, y en `param` había quedado (auditoría
   * 2026-10-17). Adentro del lock van sólo los TIEMPOS, que no son punteros; los valores, afuera, con la
   * lectura medida, y con TOPE: leer valores en volumen también tiró Premiere, y un param animado puede
   * tener decenas de keyframes. Pasado el tope, el keyframe va con su tiempo y sin valor, y se dice.
   */
  const TOPE_VALORES_KEYFRAMES = 30;
  const tiempos = [], marcas = [];
  try {
    project.lockedAccess(() => {
      const ts = p.getKeyframeListAsTickTimes();
      if (!ts) return;
      for (let i = 0; i < ts.length; i++) {
        tiempos.push(Number(reloj.aSegundosDeSecuencia(ts[i]).toFixed(3)));
        marcas.push(ts[i]);
      }
    });
  } catch (e) { /* sin keyframes o ilegible */ }
  const enKeyframes = [];
  for (let i = 0; i < marcas.length; i++) {
    let v = null;
    if (i < TOPE_VALORES_KEYFRAMES) {
      try { v = await p.getValueAtTime(marcas[i]); } catch (e) { v = null; }
    }
    const num = aNumero(v), pt = num === null ? aPunto(v) : null;
    enKeyframes.push({ segundos: tiempos[i], valor: num !== null ? num : pt });
  }

  // El orden importa: un booleano no es un número, y aNumero devolvería null
  // para él dejándolo indistinguible de un param ilegible.
  const numero = aNumero(crudo);
  const punto = numero === null ? aPunto(crudo) : null;
  const booleano = numero === null && punto === null ? aBooleano(crudo) : null;
  const nivel = esNivelDeAudio(nombreEfecto, params.param);
  const salida = {
    clip: nombreClip,
    efecto: nombreEfecto,
    param: params.param,
    valor: numero !== null ? numero : punto !== null ? punto : booleano,
    keyframes: tiempos.length,
    keyframesEnSegundos: tiempos,
    valores: nivel ? enKeyframes.map((k) => Object.assign({}, k, { db: typeof k.valor === "number" ? Number(crudoADb(k.valor).toFixed(2)) : null })) : enKeyframes
  };
  if (nivel && numero !== null) salida.db = Number(crudoADb(numero).toFixed(2));
  if (salida.valor === null) salida.visto = describirValor(crudo);

  return Object.assign(
    {
      resumen:
        `${nombreEfecto} > ${params.param} en "${nombreClip}": ` +
        `${JSON.stringify(salida.valor)}${nivel && numero !== null ? ` (${textoDb(numero)})` : ""} · ${tiempos.length} keyframes` +
        (tiempos.length ? ` en ${tiempos.join("s, ")}s` : "") +
        (tiempos.length > TOPE_VALORES_KEYFRAMES ? ` · valores de los primeros ${TOPE_VALORES_KEYFRAMES}; los demás, sólo el tiempo` : "") +
        (nivel ? ` · ${ESCALA_NIVEL}` : "") + avisoDeAparicion(ef, nombreEfecto),
      indiceEfecto: ef.aparicion, iguales: ef.total,
    },
    salida
  );
}

/* ---------- catálogo de efectos ---------- */

/**
 * Los efectos instalados, con su nombre visible y su match name.
 *
 * Se pueden enumerar —`VideoFilterFactory.getMatchNames()` y `getDisplayNames()`—
 * y eso es lo que hace usable a `agregarEfecto`: sin esto habría que saberse los
 * match names de memoria, que es como otro plugin terminó con "AE.ADBE Geometry2"
 * hardcodeado y descubierto a mano.
 *
 * Los nombres visibles NO son los que uno espera: el Gaussian Blur figura como
 * "Gaussian Blur (Legacy)". Por eso este verbo existe y no se adivina.
 */
/*
 * Estos dos son ASINCRÓNICOS. Sin await devuelven promesas, y una promesa tiene
 * `.length` undefined: el filtro recorre `i < undefined`, no entra nunca, y el
 * catálogo sale VACÍO sin error. Así se veía "0 efectos instalados" en una
 * máquina con Premiere entero.
 *
 * Y la guarda que tenía —comparar las dos longitudes— no lo agarró, porque
 * `undefined !== undefined` es falso. Por eso acá se verifica que sean ARRAYS y
 * no solo que midan lo mismo: una guarda que solo contempla el error imaginado
 * deja pasar el real.
 */
async function leerCatalogo() {
  let visibles, matches;
  try {
    visibles = await ppro.VideoFilterFactory.getDisplayNames();
    matches = await ppro.VideoFilterFactory.getMatchNames();
  } catch (e) {
    throw new Error("No se pudo leer el catálogo de efectos: " + (e && e.message ? e.message : e));
  }

  if (!Array.isArray(visibles) || !Array.isArray(matches)) {
    throw new Error(
      "El catálogo no llegó como listas. getDisplayNames devolvió " +
      describirValor(visibles) + " y getMatchNames " + describirValor(matches) + "."
    );
  }
  if (visibles.length !== matches.length) {
    throw new Error(
      `El catálogo llegó descuadrado: ${visibles.length} nombres visibles y ` +
      `${matches.length} match names. Emparejarlos daría match names falsos.`
    );
  }
  if (!visibles.length) {
    throw new Error("El catálogo llegó vacío: Premiere no reportó ningún efecto de video instalado.");
  }
  return { visibles: visibles, matches: matches };
}

async function catalogo(params) {
  /*
   * Con `transiciones: true` lista las TRANSICIONES en vez de los efectos. Son
   * catálogos distintos: Morph Cut no aparece buscando entre los filtros porque
   * es una transición, y buscarlo ahí y no encontrarlo llevaría a concluir que
   * no está instalado.
   *
   * getVideoTransitionMatchNames es asincrónico como sus equivalentes de
   * VideoFilterFactory; sin await devuelve una promesa y la lista sale vacía sin
   * error. Ya se pagó una vez.
   */
  if (params.transiciones) {
    let nombres;
    try { nombres = await ppro.TransitionFactory.getVideoTransitionMatchNames(); }
    catch (e) { throw new Error("No se pudo leer el catálogo de transiciones: " + (e && e.message ? e.message : e)); }
    if (!Array.isArray(nombres)) {
      throw new Error("El catálogo de transiciones no llegó como lista: " + describirValor(nombres));
    }
    const q = typeof params.buscar === "string" ? params.buscar.toLowerCase() : null;
    const hay = nombres.map(String).filter((n) => !q || n.toLowerCase().indexOf(q) !== -1);
    return {
      resumen:
        `${hay.length} transiciones` + (q ? ` con "${params.buscar}"` : " instaladas") +
        (hay.length ? " · " + hay.slice(0, 60).join(", ") : ""),
      total: hay.length,
      transiciones: hay.slice(0, 60)
    };
  }

  const { visibles, matches } = await leerCatalogo();

  const busca = typeof params.buscar === "string" ? norm(params.buscar).toLowerCase() : null;
  const todos = [];
  for (let i = 0; i < visibles.length; i++) {
    const v = String(visibles[i]), m = String(matches[i]);
    if (busca && norm(v).toLowerCase().indexOf(busca) === -1 && norm(m).toLowerCase().indexOf(busca) === -1) continue;
    todos.push({ nombre: v, matchName: m });
  }

  // Sin filtro son cientos: se corta y se DICE que se cortó, en vez de devolver
  // una lista truncada que parece completa.
  const TOPE = 60;
  const recortada = todos.slice(0, TOPE);

  return {
    resumen:
      `${todos.length} efectos` + (busca ? ` con "${params.buscar}"` : " instalados") +
      (todos.length > TOPE ? ` · se muestran los primeros ${TOPE}, filtrá con "buscar"` : "") +
      (recortada.length ? " · " + recortada.map((e) => e.nombre).join(", ") : ""),
    total: todos.length,
    mostrados: recortada.length,
    efectos: recortada
  };
}

/**
 * Le agrega un efecto a un clip: el que se nombra con `pista` e `indice` (o `nombre`), o si no el seleccionado.
 *
 * Acepta el nombre visible o el match name: pedirle al usuario que sepa que el
 * Transform es "AE.ADBE Geometry2" sería inútil.
 *
 * Verifica releyendo la cadena de componentes. Y espera: un componente recién
 * insertado puede tardar en quedar disponible, y preguntarle los params en el
 * acto devuelve cero —otro plugin ya se comió esa—.
 */
async function agregarEfecto(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  /*
   * EL CLIP SE PUEDE NOMBRAR (2026-10-01), como en `keyframe`: sólo tomaba el seleccionado, y con «Selection
   * Follows Playhead» —prendido en esta máquina— mover el playhead selecciona el clip que queda debajo.
   * `quirurgico.js` ya tenía que seleccionar antes y comprobar después dónde había caído el efecto.
   */
  const sel = await clipPedidoOSeleccionado(sequence, params);
  const nombreClip = String(await sel.clip.getName());
  const rango = await tiemposDe(sel.clip);
  const donde = (typeof sel.indice === "number" ? `${sel.pista}[${sel.indice}]`
    : "el SELECCIONADO" + (typeof sel.trackIndex === "number" && sel.trackIndex >= 0 ? `, en V${sel.trackIndex + 1}` : "")) +
    `, de ${rango.desde} a ${rango.hasta}s`;

  const pedido = String(params.efecto || "");
  if (!pedido) throw new Error("Falta `efecto`: el nombre visible o el match name.");

  const { visibles, matches } = await leerCatalogo();

  let matchName = null;
  let nombreVisible = null;
  for (let i = 0; i < matches.length; i++) {
    if (String(matches[i]) === pedido) { matchName = pedido; nombreVisible = String(visibles[i]); break; }
  }
  if (!matchName) {
    const bajo = norm(pedido).toLowerCase();
    const candidatos = [];
    for (let i = 0; i < visibles.length; i++) {
      if (norm(visibles[i]).toLowerCase().indexOf(bajo) !== -1) {
        candidatos.push({ nombre: String(visibles[i]), matchName: String(matches[i]) });
      }
    }
    const exacto = candidatos.filter((c) => norm(c.nombre).toLowerCase() === bajo);
    const elegido = exacto.length ? exacto[0] : (candidatos.length === 1 ? candidatos[0] : null);
    if (!elegido) {
      throw new Error(
        candidatos.length
          ? `"${pedido}" es ambiguo. Coinciden: ${candidatos.map((c) => `"${c.nombre}"`).join(", ")}.`
          : `No hay ningún efecto que coincida con "${pedido}". Buscá con el verbo catalogo.`
      );
    }
    matchName = elegido.matchName;
    nombreVisible = elegido.nombre;
  }

  const antes = [];
  const chain = await sel.clip.getComponentChain();
  const n0 = await chain.getComponentCount();
  for (let i = 0; i < n0; i++) antes.push(String(await (await chain.getComponentAtIndex(i)).getDisplayName()));

  /* Si el clip ya tenía este efecto, el nuevo entra ÚLTIMO: es la aparición `previas`. Buscarlo por nombre
     devolvía el viejo, y listaba sus params como si fueran del recién puesto. */
  const previas = antes.filter((x) => x === nombreVisible).length;

  const componente = await ppro.VideoFilterFactory.createComponent(matchName);
  if (!componente) throw new Error(`createComponent devolvió nada para "${matchName}".`);

  let ok = false;
  project.lockedAccess(() => {
    ok = transaccion(project, (acciones) => {
      acciones.addAction(chain.createAppendComponentAction(componente));
    }, "agregar " + nombreVisible);
  });

  // Recién insertado puede no responder todavía: se reintenta unas pocas veces
  // antes de darlo por perdido.
  let puesto = null, sinParams = false;
  for (let intento = 0; intento < 5 && !puesto; intento++) {
    let c = null;
    try { c = (await componenteElegido(sel.clip, nombreVisible, previas)).comp; } catch (e) { c = null; }
    if (c) {
      let cuantos = 0;
      try { project.lockedAccess(() => { cuantos = c.getParamCount(); }); } catch (e) { cuantos = 0; }
      if (cuantos > 0) puesto = c; else sinParams = true;
    }
    if (!puesto) await new Promise((r) => setTimeout(r, 60));
  }

  const despues = [];
  const chain2 = await sel.clip.getComponentChain();
  const n1 = await chain2.getComponentCount();
  for (let i = 0; i < n1; i++) despues.push(String(await (await chain2.getComponentAtIndex(i)).getDisplayName()));

  return {
    resumen:
      `"${nombreVisible}" en "${nombreClip}" (${donde}): ${antes.length} → ${despues.length} efectos` +
      (despues.length > antes.length
        /* El índice del nuevo va ANTES de la lista de params: Lumetri trae 130, y detrás de ellos se perdía. */
        ? (previas ? ` · ya había ${previas} "${nombreVisible}": el nuevo es el \`indiceEfecto\` ${previas}` : "") +
          ` · params: ${puesto ? listarParams(project, puesto).join(", ")
            : sinParams ? "ninguno: el efecto no expone params, o no respondió en 0,3 s" : "<no respondió a tiempo>"}`
        : " · NO SE AGREGÓ NADA" + (ok ? " (la transacción dijo que sí)" : "")),
    clip: nombreClip,
    pista: typeof sel.indice === "number" ? sel.pista : null,
    indice: typeof sel.indice === "number" ? sel.indice : null,
    efecto: nombreVisible,
    indiceEfecto: previas,
    matchName: matchName,
    efectosAntes: antes,
    efectosDespues: despues,
    agrego: despues.length > antes.length,
    params: puesto ? listarParams(project, puesto) : []
  };
}

/* ---------- transcripciones ---------- */

/**
 * La transcripción de un clip, si Premiere ya la hizo.
 *
 * `Transcript` expone hasTranscript, exportToJSON, importFromJSON y
 * querySupportedLanguages: todo LEER y ESCRIBIR transcripciones que ya existen.
 * **No hay forma de disparar la transcripción desde la API** — eso se hace en
 * el panel Text de Premiere, una vez por clip.
 *
 * A qué se le pregunta no está documentado y la aridad solo dice "1", así que
 * se prueban los sujetos candidatos y se informa cuál contestó.
 */
async function transcripcion(params) {
  /*
   * Con `medio` NO se exige secuencia (2026-10-24, un reporte de uso): la cabecera de abajo lo decía y
   * `getProyectoYSecuencia` lo contradecía, así que `audio.js --motor premiere` en un proyecto recién
   * creado importaba, transcribía y al RELEER tiraba "ninguna secuencia activa". Es el mismo agujero
   * que tuvo `estado` el 2026-08-29. Las otras dos formas de nombrar el sujeto sí la necesitan.
   */
  const project = await getProyecto();
  const sequence = params.medio ? null : (await getProyectoYSecuencia()).sequence;

  /*
   * Tres formas de nombrar el sujeto, y la de `medio` NO necesita timeline:
   * hasTranscript trabaja sobre el ClipProjectItem, que sale del panel de
   * proyecto. La primera versión exigía que el clip estuviera en una secuencia y
   * eso dejaba sin consultar a cualquier material recién importado o ya sacado
   * del timeline, sin ninguna razón técnica.
   *
   * Sin clip en el timeline no hay reloj: los tiempos salen en FUENTE nomás,
   * porque "tiempo de secuencia" no significa nada para un material que no está
   * puesto en ningún lado.
   */
  let clip = null, nombreClip = null, projectItem = null;

  if (params.medio) {
    projectItem = await buscarMedio(project, params.medio);
    nombreClip = String(projectItem.name);
  } else if (params.nombre || params.pista) {
    const e = await ubicarClip(sequence, params);
    clip = e.clip; nombreClip = e.nombre;
  } else {
    const sel = await exigirClip(sequence);
    clip = sel.clip; nombreClip = String(await clip.getName());
  }

  if (!projectItem && clip) {
    try { projectItem = await clip.getProjectItem(); } catch (e) { projectItem = null; }
  }

  /*
   * Un ProjectItem crudo da "Invalid parameter": hay que castearlo a
   * ClipProjectItem, el mismo patrón que FolderItem para los bins. De los seis
   * sujetos probados es el único que contesta.
   */
  let clipItem = null;
  try { clipItem = ppro.ClipProjectItem.cast(projectItem); } catch (e) { clipItem = null; }
  if (!clipItem) throw new Error(`No se pudo castear "${nombreClip}" a ClipProjectItem.`);

  let tiene = false;
  try { tiene = await ppro.Transcript.hasTranscript(clipItem); }
  catch (e) { throw new Error("hasTranscript tiró: " + (e && e.message ? e.message : e)); }

  if (tiene !== true && !(tiene && tiene.value === true)) {
    return {
      resumen:
        `"${nombreClip}" no tiene transcripción. Desde 26.5 se crea por API: ` +
        "`node herramientas/audio.js <archivo>` la dispara y la relee. Lo que no se puede es " +
        "importar una hecha afuera: esa entra solo a mano, con el Import del panel Text.",
      clip: nombreClip, hay: false
    };
  }

  let crudo;
  try { crudo = await ppro.Transcript.exportToJSON(clipItem); }
  catch (e) { throw new Error("exportToJSON tiró: " + (e && e.message ? e.message : e)); }

  let datos = crudo;
  if (typeof crudo === "string") {
    try { datos = JSON.parse(crudo); }
    catch (e) {
      return {
        resumen: `Transcripción de "${nombreClip}", pero no es JSON. Empieza con: ${String(crudo).slice(0, 200)}`,
        clip: nombreClip, hay: true, crudo: String(crudo).slice(0, 4000)
      };
    }
  }

  /*
   * `crudo: true` devuelve el ESQUEMA en vez del contenido parseado.
   *
   * Existe porque `ppro.Transcript` tiene `importFromJSON`, o sea que se puede
   * inyectar una transcripción hecha afuera de Premiere — y para armar ese JSON
   * hay que conocer su forma exacta. La única fuente confiable es exportar uno
   * que Premiere ya acepte y mirarlo.
   *
   * Devuelve las claves y un segmento de muestra, no el JSON entero: una
   * transcripción de 20 minutos son cientos de KB y el esquema se ve en el
   * primero.
   */
  if (params.crudo === true) {
    let idiomas = null;
    try { idiomas = await ppro.Transcript.querySupportedLanguages(); } catch (e) { idiomas = "querySupportedLanguages tiró: " + (e && e.message ? e.message : e); }
    const segs = (datos && datos.segments) || [];
    const primero = segs[0] || null;
    return {
      resumen:
        `Esquema del JSON de "${nombreClip}": claves de arriba [${Object.keys(datos || {}).join(", ")}]` +
        ` · ${segs.length} segmento(s)` +
        (primero ? ` · claves del segmento [${Object.keys(primero).join(", ")}]` : "") +
        (primero && Array.isArray(primero.words) && primero.words[0]
          ? ` · claves de la palabra [${Object.keys(primero.words[0]).join(", ")}]`
          : ""),
      clip: nombreClip, hay: true,
      clavesArriba: Object.keys(datos || {}),
      sinSegments: Object.keys(datos || {}).reduce((o, k) => { if (k !== "segments") o[k] = datos[k]; return o; }, {}),
      cuantosSegmentos: segs.length,
      primerSegmento: primero,
      idiomasSoportados: idiomas,
      muestra: String(typeof crudo === "string" ? crudo : JSON.stringify(crudo)).slice(0, 2500)
    };
  }

  const crudos = (datos && datos.segments) || [];
  if (!crudos.length) {
    return {
      resumen: `"${nombreClip}" tiene transcripción pero vino sin segmentos.`,
      clip: nombreClip, hay: true, segmentos: []
    };
  }

  /*
   * LOS TIEMPOS SON DE LA FUENTE, no de la secuencia. La transcripción es del
   * ClipProjectItem —del material— así que cuenta desde el segundo 0 del
   * archivo y no sabe nada de dónde quedó el clip ni de qué parte se usó.
   *
   * Se convierten con el mismo reloj que los keyframes, velocidad incluida. Y se
   * marca lo que cae FUERA del clip: una palabra recortada sigue estando en la
   * transcripción, y mandar a cortar ahí sería mandar a un lugar que no existe.
   */
  const reloj = clip ? await relojDelClip(clip) : null;
  const t4 = clip ? await tiemposDe(clip) : null;
  // Sin clip en el timeline los tiempos quedan en fuente y todo "está dentro":
  // no hay recorte contra el cual medir.
  const aSec = (s) => (reloj ? Number(reloj.aSegundosDeSecuencia(aTick(s)).toFixed(3)) : Number(s.toFixed(3)));
  const dentro = (s) => (t4 ? s >= t4.desde - 0.001 && s <= t4.hasta + 0.001 : true);

  const segmentos = crudos.map((seg) => {
    const palabras = (seg.words || []).map((w) => ({
      texto: String(w.text),
      desde: aSec(w.start),
      hasta: aSec(w.start + (w.duration || 0)),
      // Los de FUENTE también: son los que pide createSetInOutPointsAction para
      // cortar un fragmento. Devolver solo los de secuencia obligaría a
      // reconvertir, que es donde se cuelan los errores de reloj.
      desdeFuente: Number(w.start.toFixed(3)),
      hastaFuente: Number((w.start + (w.duration || 0)).toFixed(3)),
      confianza: typeof w.confidence === "number" ? Number(w.confidence.toFixed(2)) : null,
      finDeOracion: !!w.eos
    }));
    return {
      desde: aSec(seg.start),
      hasta: aSec(seg.start + (seg.duration || 0)),
      desdeFuente: Number(seg.start.toFixed(3)),
      hastaFuente: Number((seg.start + (seg.duration || 0)).toFixed(3)),
      hablante: seg.speaker || null,
      texto: palabras.map((p) => p.texto).join(" "),
      palabras: palabras
    };
  });

  const fuera = segmentos.filter((sg) => !dentro(sg.desde) && !dentro(sg.hasta)).length;

  // Con `buscar`, solo las coincidencias y su tiempo: es lo que sirve para
  // "llevame a donde dice X" sin traerse la transcripción entera.
  if (typeof params.buscar === "string" && params.buscar.trim()) {
    const q = norm(params.buscar).toLowerCase();
    const hits = [];
    for (const sg of segmentos) {
      for (const p of sg.palabras) {
        if (norm(p.texto).toLowerCase().indexOf(q) !== -1) {
          hits.push({
            texto: p.texto, desde: p.desde, hasta: p.hasta,
            desdeFuente: p.desdeFuente, hastaFuente: p.hastaFuente,
            enElClip: dentro(p.desde)
          });
        }
      }
    }
    return {
      resumen:
        `"${params.buscar}" aparece ${hits.length} vez/veces en "${nombreClip}"` +
        (hits.length ? ": " + hits.map((h) => h.desde + "s" + (h.enElClip ? "" : " (recortada)")).join(", ") : "") + ".",
      clip: nombreClip, hay: true, coincidencias: hits
    };
  }

  const palabras = segmentos.reduce((a, x) => a + x.palabras.length, 0);
  const hablantes = [...new Set(segmentos.map((x) => x.hablante))].length;

  return {
    resumen:
      `"${nombreClip}": ${segmentos.length} segmentos, ${palabras} palabras, ${hablantes} hablante(s). ` +
      (clip
        ? `En tiempo de SECUENCIA va de ${segmentos[0].desde}s a ${segmentos[segmentos.length - 1].hasta}s`
        : `En tiempo de FUENTE va de ${segmentos[0].desde}s a ${segmentos[segmentos.length - 1].hasta}s ` +
          "(el material no está en ninguna secuencia, así que no hay tiempo de timeline)") +
      (fuera ? ` · ${fuera} segmento(s) caen fuera del clip (material recortado)` : "") +
      /*
       * Sin `palabras` hay que decir qué NO se está viendo, porque el silencio
       * de los datos se lee como ausencia de silencios en el audio.
       *
       * Premiere segmenta por ORACIÓN y deja 0.08s entre segmento y segmento
       * pase lo que pase. Leyendo solo los segmentos, un módulo entero parece
       * no tener una sola pausa. El 2026-08-15 eso llevó a concluir —y a
       * decirle al usuario— que en el M2 no había silencios que sacar: los
       * había, y una llamada con `palabras: true` los mostró enseguida.
       */
      (!params.palabras
        ? "\n\nOJO: los segmentos cortan por ORACIÓN, no por silencio — entre uno y otro " +
          "siempre hay 0.08s, así que ACÁ NO SE VEN las pausas ni las muletillas. " +
          "Para ubicarlas hace falta `palabras: true`, que da el tiempo de cada palabra."
        : "") +
      "\n\n" + segmentos.map((sg) => sg.texto).join(" "),
    clip: nombreClip,
    hay: true,
    idioma: datos.language || null,
    velocidadDelClip: reloj ? reloj.velocidad : null,
    // Las palabras solo si se piden: son cientos y casi nunca hacen falta enteras.
    segmentos: params.palabras
      ? segmentos
      : segmentos.map((sg) => ({
          desde: sg.desde, hasta: sg.hasta,
          desdeFuente: sg.desdeFuente, hastaFuente: sg.hastaFuente,
          hablante: sg.hablante, texto: sg.texto
        }))
  };
}

/** Busca un medio del proyecto por nombre, o tira diciendo qué hay. */
/*
 * COMPARAR NOMBRES SIN QUE LA NORMALIZACIÓN UNICODE DECIDA.
 *
 * macOS guarda los nombres de archivo en NFD —"á" es "a" más una tilde combinante— y
 * Premiere los devuelve en NFC, "á" como un solo punto de código. Se ven idénticos y NO
 * son la misma cadena: `===` da false y `indexOf` no encuentra nada.
 *
 * Medido el 2026-08-20 sobre "FX3_0490 (Estribillo solo, válida).MP4":
 *
 *     del disco  : 61 cc81 6c696461   ("a" + U+0301)
 *     de Premiere: c3a1   6c696461    (U+00E1)
 *
 * Costó dos cosas al mismo tiempo, las dos silenciosas: `importar` no reconoció que ya
 * estaban y los DUPLICÓ, e `insertar` informó "no hay ningún medio que coincida" con el
 * medio ahí. De 35 archivos, los únicos dos con tilde fueron los únicos dos que fallaron.
 *
 * En castellano esto no es un caso borde, es la mitad del material. Todas las
 * comparaciones de nombre pasan por acá.
 */
const norm = (x) => String(x == null ? "" : x).normalize("NFC");
const igualN = (a, b) => norm(a) === norm(b);
const contieneN = (heno, aguja) =>
  norm(heno).toLowerCase().indexOf(norm(aguja).toLowerCase()) !== -1;

// Igual sin distinguir mayúsculas ni forma Unicode: el «exacto» de los medios, como el de `unaSecuencia`.
const igualSinMayus = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();

/**
 * LAS HOJAS DEL PROYECTO EN UNA PASADA: todo lo que no es un bin —medios, secuencias, subclips—, con su
 * nombre y en el orden del panel. Sobre esta lista eligen `elegirMedio` y `bins`.
 *
 * Va ENTERA, sin cortar en el primer acierto: para saber que un nombre es exacto, o que un parcial engancha
 * a uno solo, hay que haberlos visto todos. El que resuelve varios nombres en una llamada —`armarSecuencia`,
 * `colocarLote`— la pide UNA vez y la pasa: una pasada por nombre es la ráfaga de lecturas que ya tiró
 * Premiere (ver `etiquetar`).
 */
async function hojasDelProyecto(project) {
  const hojas = [];
  let saltados = 0;
  const recorrer = async (carpeta, prof) => {
    if (prof > 8) return;
    const hijos = await hijosDe(carpeta);
    if (!hijos) return;
    for (let i = 0; i < hijos.length; i++) {
      const n0 = nombreDeItem(hijos[i]);
      if (n0 === null) { saltados++; continue; }
      const sub = await hijosDe(hijos[i]);
      if (sub === null) hojas.push({ nombre: n0, item: hijos[i] });
      else await recorrer(hijos[i], prof + 1);
    }
  };
  await recorrer(await project.getRootItem(), 0);
  return { hojas: hojas, saltados: saltados };
}

/**
 * QUÉ HOJAS NOMBRA UN TEXTO: las que se llaman EXACTAMENTE así, y sólo si no hay ninguna, las que lo CONTIENEN
 * (2026-11-16, por dos reportes de uso del 10/11). Es el ÚNICO emparejador de medios por nombre: lo usan
 * `elegirMedio`, que exige uno, y `bins`, que mueve todos.
 *
 * Antes cada buscador se quedaba con lo que CONTENÍA el texto: `bins` movió «REEL 11 - corte v2» junto
 * con la versión vieja, sin forma de nombrar sólo a ésta, y `buscarMedio` e `insertar` tomaban el PRIMERO del
 * panel —con «X v2» antes que «X», pedir «X» ponía, interpretaba o repuntaba la v2, callado—. Con nombres de
 * versión que extienden al anterior eso es lo común, no un caso raro. Es la regla de `unaSecuencia`.
 */
function coincidenDe(hojas, texto) {
  const exactas = hojas.filter((h) => igualSinMayus(h.nombre, texto));
  if (exactas.length) return { exacto: true, hits: exactas };
  return { exacto: false, hits: hojas.filter((h) => contieneN(h.nombre, texto)) };
}

/**
 * UN medio por nombre, o rebota. El exacto gana; sin exacto vale un parcial, si engancha UN solo nombre; con
 * más de uno no se adivina: se nombran y se pide el completo. Varias copias con el MISMO nombre —`importFiles`
 * no deduplica— no se distinguen por acá: va la primera del panel, como siempre (`inOutMedio`, que escribe
 * sobre el medio, ahí rebota).
 */
function elegirMedio(indice, nombre) {
  if (!norm(nombre).trim()) throw new Error("Falta el nombre del medio.");
  const c = coincidenDe(indice.hojas, nombre);
  if (!c.hits.length) {
    const vistos = indice.hojas.map((h) => h.nombre);
    throw new Error(
      `No hay ningún medio que coincida con "${nombre}". Hay: ` +
      (vistos.slice(0, 25).join(", ") || "nada") + (vistos.length > 25 ? ` y ${vistos.length - 25} más` : "") +
      (indice.saltados ? ` · OJO: ${indice.saltados} item(s) del panel no se pudieron leer y se saltearon, asi que este "no esta" puede ser un falso negativo` : "")
    );
  }
  const nombres = [];
  for (const h of c.hits) if (!nombres.some((n) => igualSinMayus(n, h.nombre))) nombres.push(h.nombre);
  if (!c.exacto && nombres.length > 1) {
    throw new Error(
      `"${nombre}" coincide con ${nombres.length} medios y no se adivina cuál: ` +
      nombres.slice(0, 12).map((n) => `"${n}"`).join(", ") + (nombres.length > 12 ? ` y ${nombres.length - 12} más` : "") +
      ". Pasá el nombre completo, con la extensión: el EXACTO gana sobre los parciales. No se eligió ninguno."
    );
  }
  return c.hits[0].item;
}

async function buscarMedio(project, nombre, indice) {
  return elegirMedio(indice || (await hojasDelProyecto(project)), nombre);
}

/*
 * SACAR EL AUDIO QUE SE PEGÓ EN EL SUMIDERO (2026-10-24 en las capas de `armarSecuencia`; función aparte desde el
 * 2026-11-16, para que `insertar` con `sinAudio` use lo MISMO y no una copia). `sinAudioV` son los clips de VIDEO
 * recién puestos —`{capa, item, medio, en, hasta, pista, puesta?}`—: sus socios salen de `sociosDe`, se sacan en UNA
 * transacción de AUDIO, nunca sale nada de antes de `sumidero.inicio`, la selección queda vacía, y se relee qué
 * quedó en esas pistas y que el video siga entero. El que llama mira `borradoPermitido()` ANTES de pegar: acá se
 * anota el borrado. El sumidero arranca en la pista siguiente a la última de audio con algo (`inicioDelSumidero`).
 */
async function inicioDelSumidero(seq) {
  const n = await seq.getAudioTrackCount();
  for (let t = n - 1; t >= 0; t--) {
    const tr = await seq.getAudioTrack(t);
    const its = tr ? await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
    if (its.some(Boolean)) return t + 1;
  }
  return 0;
}

async function sacarAudioDelSumidero(project, nueva, editor, sinAudioV, sumidero) {
  const audioSacado = { capas: sinAudioV.length, pedidos: 0, quedan: 0, pistas: null, fuera: 0, dudosas: [], sinSocio: [],
                  rescatados: [], sinEncontrar: [], videoRoto: [], seleccionVaciada: null, error: null };
  try {
    const res = await sociosDe(nueva, sinAudioV.map((a) => a.item), true);
    const vistos = new Set(), items = [], claves = [];
    res.forEach((r, j) => {
      const a = sinAudioV[j];
      if (r.motivo) { audioSacado.dudosas.push(`capa ${a.capa}: ${r.motivo}`); return; }
      let n = 0;
      for (const so of r.socios) {
        const idx = Number(String(so.pista).slice(1)) - 1;
        if (!/^A/.test(so.pista) || idx < sumidero.inicio) { audioSacado.fuera++; continue; }
        const k = so.pista + "|" + so.indice;
        if (vistos.has(k)) continue;
        vistos.add(k); items.push(so.clip); claves.push({ idx: idx, medio: a.medio }); n++;
      }
      a.sacados = n;
      if (a.puesta) a.puesta.audioSacado = n;
    });
    for (let z = 0; z < items.length; z++) {
      claves[z].ini = String((await items[z].getStartTime()).ticks);
      claves[z].fin = String((await items[z].getEndTime()).ticks);
    }
    /*
     * EL AUDIO DE UNA CAPA RECORTADA, Y «NO TIENE AUDIO» CONTRA «NO LO ENCONTRÉ» (2026-11-19, un reporte de uso del
     * 17/11). `sociosDe` empareja por el MISMO rango: una capa que su vecina recortó un cuadro —43 de video, 42
     * después— ya no coincide con su audio, que sigue de 43, y quedaba en `sinSocio` junto con los drones, que de
     * verdad no tienen audio. El audio crudo salió en dos exports. Para las que quedaron sin socio se miran las
     * pistas del sumidero: un clip del MISMO medio que arranca y termina donde la capa se PUSO —`en` y `hasta` son de
     * ese momento, antes del recorte— es el suyo, y sale con los demás, en la misma transacción. Y si en su tramo
     * hay audio de ese medio que tampoco así se puede atribuir, no es «sin audio»: va a `sinEncontrar`, y se dice.
     */
    const huerfanas = sinAudioV.filter((a, j) => !res[j].motivo && !a.sacados);
    if (huerfanas.length) {
      const enSumidero = [];
      const nA = await nueva.getAudioTrackCount();
      for (let t = sumidero.inicio; t < nA; t++) {
        const tr = await nueva.getAudioTrack(t);
        const its = tr ? await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
        for (const it of its) {
          if (!it) continue;
          const ki = (await it.getStartTime()).ticks, kf = (await it.getEndTime()).ticks;
          enSumidero.push({ idx: t, item: it, iniK: String(ki), finK: String(kf), ini: Number(ki) / TICKS_POR_SEGUNDO, fin: Number(kf) / TICKS_POR_SEGUNDO, medio: undefined });
        }
      }
      const medioDe = async (x) => {
        if (x.medio === undefined) { try { x.medio = String((await x.item.getProjectItem()).name); } catch (e) { x.medio = null; } }
        return x.medio;
      };
      for (const a of huerfanas) {
        let n = 0;
        const sueltos = [];
        for (const x of enSumidero) {
          if (x.fin <= a.en + 0.001 || x.ini >= a.hasta - 0.001) continue;          // no toca el tramo de la capa
          if (claves.some((c) => c.idx === x.idx && c.ini === x.iniK && c.fin === x.finK)) continue;   // ya sale por otra
          const m = await medioDe(x);
          if (m === null || !igualN(m, a.medio)) continue;
          if (Math.abs(x.ini - a.en) < 0.15 && Math.abs(x.fin - a.hasta) < 0.15) {
            items.push(x.item); claves.push({ idx: x.idx, medio: a.medio, ini: x.iniK, fin: x.finK }); n++;
          } else sueltos.push(`A${x.idx + 1} ${x.ini.toFixed(2)}–${x.fin.toFixed(2)}s`);
        }
        if (n) { audioSacado.rescatados.push(a.capa); a.sacados = n; if (a.puesta) a.puesta.audioSacado = n; }
        else if (sueltos.length) audioSacado.sinEncontrar.push(`capa ${a.capa} (${a.medio}): ${sueltos.join(", ")}`);
        else audioSacado.sinSocio.push(a.capa);
      }
    }
    audioSacado.pedidos = items.length;
    if (items.length) {
      const sel = await nueva.getSelection();
      const previos = await sel.getTrackItems();
      for (let z = 0; z < previos.length; z++) sel.removeItem(previos[z]);
      for (const it of items) { try { sel.addItem(it, false); } catch (e) { try { sel.addItem(it); } catch (e2) { /* se cuenta abajo */ } } }
      /* La clave de cada uno —pista, inicio, fin y medio— ya se leyó ARRIBA, antes de sacarlo: después el objeto no
         sirve, y por medio solo se contaría como "quedó" el audio de una capa normal del mismo medio. */
      project.lockedAccess(() => {
        transaccion(project, (a) => {
          a.addAction(editor.createRemoveItemsAction(sel, false, ppro.Constants.MediaType.AUDIO));
        }, "sacar el audio de las capas sin audio");
      });
      anotarBorrado();
      audioSacado.seleccionVaciada = await vaciarSeleccion(nueva, sel, items);
    }
    const n = await nueva.getAudioTrackCount();
    if (n > sumidero.inicio) audioSacado.pistas = `A${sumidero.inicio + 1}` + (n - 1 > sumidero.inicio ? `–A${n}` : "");
    for (const t of Array.from(new Set(claves.map((c) => c.idx)))) {
      const tr = t < n ? await nueva.getAudioTrack(t) : null;
      const its = tr ? await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
      for (const it of its) {
        if (!it) continue;
        const ini = String((await it.getStartTime()).ticks), fin = String((await it.getEndTime()).ticks);
        if (!claves.some((c) => c.idx === t && c.ini === ini && c.fin === fin)) continue;
        let m = null;
        try { m = String((await it.getProjectItem()).name); } catch (e) { m = null; }
        if (m === null || claves.some((c) => c.idx === t && c.ini === ini && c.fin === fin && igualN(c.medio, m))) audioSacado.quedan++;
      }
    }
    for (const a of sinAudioV) {
      const tr = await nueva.getVideoTrack(Number(a.pista.slice(1)) - 1);
      const its = tr ? await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
      const enPistaV = [];
      for (const it of its) { if (it) { const tt = await tiemposDe(it); enPistaV.push({ desde: tt.desde, hasta: tt.hasta, item: it }); } }
      const x = await clipDelMedio(enPistaV, a.en, a.medio, 0.15);
      if (!x || Math.abs(x.hasta - a.hasta) > 0.15) audioSacado.videoRoto.push(`capa ${a.capa} (${a.pista} ${a.en.toFixed(2)}s)`);
    }
  } catch (e) { audioSacado.error = e && e.message ? e.message : String(e); }
  return audioSacado;
}

/**
 * Arma una secuencia nueva con fragmentos de un medio, uno atrás del otro.
 *
 * Es lo que convierte "cortame las partes donde habla de X" en algo ejecutable:
 * la transcripción da los tiempos, esto los corta y los pega.
 *
 * **Los tiempos son de FUENTE**, los `desdeFuente`/`hastaFuente` que devuelve
 * `transcripcion`. Es a propósito: `createSetInOutPointsAction` trabaja sobre el
 * material, y aceptar tiempos de secuencia obligaría a reconvertir acá adentro,
 * que es justo donde se cuelan los errores de reloj.
 *
 * Cada fragmento se pega donde TERMINÓ el anterior, releído del timeline y no
 * calculado: la duración real difiere de la pedida por el redondeo a frames
 * (pedir 10s puede dar 10,01) y esos milisegundos acumulados dejan huecos.
 */
/*
 * LOS in/out DE UN MEDIO SE DEVUELVEN A COMO ESTABAN, NO SE LIMPIAN (2026-09-24).
 *
 * `armarSecuencia` y `colocarLote` escriben los in/out en el ProjectItem para colocar cada tramo, y
 * al final los LIMPIABAN. Para un video limpiar es neutro —queda el medio entero—, para una imagen
 * fija NO: un PNG entra con los 5 s que Premiere le da a un still, y limpiado queda con el generador
 * ENTERO. Lo encontró una sesión de uso en el proyecto de prueba: después de un armado con una capa
 * de PNG, `insertar` de ese mismo PNG entró con `dura 43200` —DOCE HORAS— y pisó la pista. La capa de
 * ajuste de control, que el armado no tocó, seguía entrando con 5 s.
 *
 * Se leen ANTES de tocarlos y se devuelven. Limpiar queda para el que no se pudo leer, y el resumen
 * lo dice. Los getters van AWAITED y FUERA del lock, como en la cola: adentro devuelven una Promise,
 * que es truthy, y `createSetInOutPointsAction` contesta "Illegal Parameter type".
 */
async function leerInOut(clipItem) {
  /* SIN ARGUMENTO NO LEE (medido el 2026-09-24, en vivo): los dos medios de un armado dieron null y se
   * limpiaron, y el still volvió a las doce horas. La aridad dice 1, así que se enumeran los tipos de
   * medio reales y se usa el primero que devuelva ticks; `via` dice cuál fue. */
  /* Y el CENTINELA no cuenta como lectura mientras quede otra forma (2026-11-02): en un medio SIN VIDEO,
   * `getInPoint(VIDEO)` devuelve −400000 s aunque el medio tenga marcas, y ganaba la primera forma que
   * devolviera ticks. Un WAV con 0,517–2,517 puestos —el clip insertado salió de 2 s, no de los 3 del archivo—
   * se leía SIN MARCA: `in_out_medio` decía que no había entrado, e `insertar` no veía que Premiere le había
   * bajado la entrada. Se sigue hasta una lectura con marca; si todas son el centinela, va la primera, que es
   * lo que se leía antes. */
  const M = (ppro.Constants && ppro.Constants.MediaType) || {};
  const formas = [["VIDEO", M.VIDEO], ["ANY", M.ANY], ["AUDIO", M.AUDIO], ["sin argumento", undefined]];
  const centinela = (t) => Math.abs(Number(t.ticks) / TICKS_POR_SEGUNDO) > 1e5;
  let primera = null;
  for (const [via, tipo] of formas) {
    try {
      const i = tipo === undefined ? await clipItem.getInPoint() : await clipItem.getInPoint(tipo);
      const o = tipo === undefined ? await clipItem.getOutPoint() : await clipItem.getOutPoint(tipo);
      if (i && o && i.ticks !== undefined && o.ticks !== undefined) {
        const r = { entrada: i, salida: o, via: via };
        if (!centinela(i) && !centinela(o)) return r;
        if (!primera) primera = r;
      }
    } catch (e) { /* la forma siguiente */ }
  }
  return primera;
}

/* Devuelve los in/out en UNA transacción y RELEE cada medio: que la transacción diga true no
 * prueba que el medio quedó como estaba. */
async function devolverInOut(project, tocados, titulo) {
  const r = { corrio: false, devueltos: 0, limpiados: 0, mal: [],
    vias: Array.from(new Set(tocados.filter((t) => t.inOutPrevio).map((t) => t.inOutPrevio.via))) };
  if (!tocados.length) { r.corrio = true; return r; }
  project.lockedAccess(() => {
    r.corrio = transaccion(project, (a) => {
      for (const t of tocados) {
        a.addAction(t.inOutPrevio
          ? t.clipItem.createSetInOutPointsAction(t.inOutPrevio.entrada, t.inOutPrevio.salida)
          : t.clipItem.createClearInOutPointsAction());
      }
    }, titulo);
  });
  for (const t of tocados) {
    if (!t.inOutPrevio) { r.limpiados++; continue; }
    const ahora = await leerInOut(t.clipItem);
    if (ahora && String(ahora.entrada.ticks) === String(t.inOutPrevio.entrada.ticks) &&
        String(ahora.salida.ticks) === String(t.inOutPrevio.salida.ticks)) r.devueltos++;
    else r.mal.push(t.nombre);
  }
  return r;
}

function textoInOut(r) {
  if (!r) return "";
  if (!r.corrio) {
    return "OJO: NO se pudieron devolver los in/out de los medios: quedaron como los dejó la colocación" +
      (r.error ? ` (${r.error})` : "");
  }
  return `in/out devueltos a como estaban en ${r.devueltos} medio(s)` +
    (r.limpiados ? ` · ${r.limpiados} LIMPIADO(S) porque no se pudieron leer antes: si alguno es una imagen fija, quedó con el generador entero` : "") +
    (r.mal.length ? ` · OJO: ${r.mal.length} NO quedaron como estaban: ${r.mal.join(", ")}` : "");
}

/*
 * LEER O PONER LOS in/out DE UN MEDIO DEL PANEL (2026-09-24).
 *
 * Nació para curar los stills que quedaban con el generador entero —doce horas—: devolverles lo que
 * tienen es devolverles las doce horas, y reimportarlos no se puede, porque `importar` saltea lo que
 * ya está (`importFiles` duplica). Sin `entrada` y `salida` solo LEE; con las dos, las pone en UNA
 * transacción y RELEE. Cambia el MEDIO, no una instancia: vale para lo que se cree desde él después,
 * y los clips que ya están en las secuencias no cambian.
 *
 * El medio va por el nombre EXACTO y tiene que ser UNO: `buscarMedio` acepta un parcial que enganche a uno
 * solo y, entre copias homónimas, toma la primera; en un verbo que escribe sobre el medio eso es tocar el que
 * no era. (Hasta el 2026-11-16 se quedaba con el primero que CONTENÍA el nombre.)
 */
async function inOutMedio(params) {
  const project = await getProyecto();
  if (!params.medio) throw new Error("Falta `medio`: el nombre EXACTO del medio en el panel, con la extensión.");
  const escribe = params.entrada !== undefined || params.salida !== undefined;
  if (escribe && (typeof params.entrada !== "number" || typeof params.salida !== "number")) {
    throw new Error("Para escribir van `entrada` y `salida` juntas, en segundos de FUENTE; sin ninguna de las dos, solo lee.");
  }
  if (escribe && !(params.entrada >= 0 && params.salida > params.entrada)) {
    throw new Error(`\`salida\` tiene que ser mayor que \`entrada\`, y las dos positivas: llegó ${params.entrada} → ${params.salida}.`);
  }
  const iguales = [];
  const recorrer = async (carpeta, prof) => {
    if (prof > 8) return;
    const hijos = await hijosDe(carpeta);
    if (!hijos) return;
    for (let i = 0; i < hijos.length; i++) {
      const n = nombreDeItem(hijos[i]);
      if (n === null) continue;
      const sub = await hijosDe(hijos[i]);
      if (sub === null) { if (igualN(n, params.medio)) iguales.push(hijos[i]); }
      else await recorrer(hijos[i], prof + 1);
    }
  };
  await recorrer(await project.getRootItem(), 0);
  if (iguales.length !== 1) {
    throw new Error(iguales.length
      ? `Hay ${iguales.length} medios que se llaman exactamente "${params.medio}": este verbo escribe y no elige uno a ciegas.`
      : `No hay ningún medio que se llame exactamente "${params.medio}": el nombre va entero, con la extensión.`);
  }
  let clipItem = null;
  try { clipItem = ppro.ClipProjectItem.cast(iguales[0]); } catch (e) { clipItem = null; }
  if (!clipItem) throw new Error(`No se pudo castear "${params.medio}" a ClipProjectItem.`);
  const seg = (t) => Number(t.ticks) / TICKS_POR_SEGUNDO;
  /* SIN MARCA es el centinela −400000, como en `estado`, y se DICE en vez de restarlo: "(0 s)" se lee
     como un medio roto. Y no separa nada: así se leen un video y una secuencia de imágenes sanos, y
     también un still envenenado, que solo se delata insertándolo (medido el 2026-09-25). */
  const ver = (io) => {
    if (!io) return null;
    const e = seg(io.entrada), s = seg(io.salida);
    const sinMarca = Math.abs(e) > 1e5 || Math.abs(s) > 1e5;
    return { entrada: +e.toFixed(3), salida: +s.toFixed(3), dura: sinMarca ? null : +(s - e).toFixed(3), sinMarca: sinMarca };
  };
  const decir = (x) => !x ? "sin leer" : x.sinMarca ? "SIN MARCA (centinela)" : `${x.entrada}–${x.salida} s (${x.dura} s)`;
  const antes = ver(await leerInOut(clipItem));
  if (!escribe) {
    return { resumen: `"${params.medio}": in/out ${decir(antes)}` + (!antes ? ": NO se pudieron leer"
               : antes.sinMarca ? " · así se leen un video o una secuencia de imágenes sanos, y también un still " +
                 "envenenado: lo separa insertarlo, que en el still da 43200 s" : ""),
             medio: params.medio, antes: antes, despues: antes, entro: null };
  }
  let corrio = false;
  project.lockedAccess(() => {
    corrio = transaccion(project, (a) => {
      a.addAction(clipItem.createSetInOutPointsAction(aTick(params.entrada), aTick(params.salida)));
    }, "in/out del medio");
  });
  const despues = ver(await leerInOut(clipItem));
  const entro = !!despues && Math.abs(despues.entrada - params.entrada) < 0.001 && Math.abs(despues.salida - params.salida) < 0.001;
  /* Y SE AVISA si la entrada no cae en un cuadro de la secuencia ACTIVA (2026-10-29, un reporte de uso): `insertar`
     la va a BAJAR al pegar. No se cuantiza acá: el medio vale para todas las secuencias, y la grilla es la de
     la que lo reciba. Sin secuencia activa no se dice nada. */
  let fueraDeGrilla = null;
  try {
    const sq = await project.getActiveSequence();
    const g = sq ? fueraDeGrillaDe(Math.round(params.entrada * TICKS_POR_SEGUNDO), Number(await sq.getTimebase())) : null;
    if (g) fueraDeGrilla = Object.assign({ secuencia: String(sq.name) }, g);
  } catch (e) { fueraDeGrilla = null; }
  return {
    resumen: `"${params.medio}": ${decir(antes)} → ${decir(despues)}` +
      (entro ? " · se deshace con Cmd+Z"
        : corrio ? " · OJO: la transacción corrió y el medio NO quedó como se pidió"
        : " · LA TRANSACCIÓN NO CORRIÓ") +
      (fueraDeGrilla ? ` · OJO: la entrada no cae en un cuadro de "${fueraDeGrilla.secuencia}": insertado ahí, ` +
        `entra con ${fueraDeGrilla.alInsertar} —también un audio solo—; el cuadro más cercano es ${fueraDeGrilla.cercana}` : ""),
    medio: params.medio, antes: antes, despues: despues, entro: entro, fueraDeGrilla: fueraDeGrilla
  };
}

/*
 * EL CLIP QUE SE PUSO, al releer una pista: el que arranca en `en` Y es del MISMO medio
 * (2026-10-08, un reporte de uso). Por tiempo solo, un clip AJENO que arrancaba ahí se tomaba por el puesto: un mp3 pedido
 * sobre una pista de video donde ya había un PNG en ese punto contestó «MAL: dura 6,64, entrada 3600»
 * —los datos del PNG— con el mp3 bien puesto en su audio, y con un vecino del mismo largo habría sido un
 * OK falso. Y en las capas de `armarSecuencia` era peor: el nombre y el `apagado` de la capa iban a ESE
 * clip. `lista` son `{desde, item}` ya leídos; el medio se lee sólo de los que arrancan en `en`, y queda
 * guardado en la lista, así que releer la pista no cuesta una lectura por clip.
 */
async function clipDelMedio(lista, en, nombre, tolerancia) {
  for (const x of lista) {
    if (Math.abs(x.desde - en) >= tolerancia) continue;
    if (x.medio === undefined) {
      try { x.medio = String((await x.item.getProjectItem()).name); } catch (e) { x.medio = null; }
    }
    if (x.medio !== null && igualN(x.medio, nombre)) return x;
  }
  return null;
}

/* Lo que no tiene tiempo: dos pedazos de una foto arrancan en el mismo punto sin repetir nada. */
const ES_IMAGEN_FIJA = /\.(png|jpe?g|tiff?|psd|gif|bmp|heic|webp|ai|eps|svg)$/i;

/*
 * FRAGMENTOS SEGUIDOS DEL MISMO MEDIO QUE SE PISAN EN LA FUENTE (2026-10-07, un reporte de uso). Ese tramo sale
 * dos veces y en el timeline no se ve: así quedó una frase repetida en el módulo de un curso, y `revisar`
 * recién lo marca después de armar. `armarSecuencia` lo AVISA y no lo rebota, porque una repetición puede
 * ser deliberada. Sólo los SEGUIDOS, que son los que quedan pegados en la secuencia.
 */
function fragmentosQueSePisan(fragmentos, medioDe, umbral) {
  const pisados = [];
  for (let i = 1; i < fragmentos.length; i++) {
    const a = fragmentos[i - 1], b = fragmentos[i], medio = medioDe(a);
    if (medio !== medioDe(b) || ES_IMAGEN_FIJA.test(medio)) continue;
    const pisa = Math.min(a.hasta, b.hasta) - Math.max(a.desde, b.desde);
    if (pisa > umbral) pisados.push({ fragmentos: [i - 1, i], medio: medio, segundos: Number(pisa.toFixed(3)) });
  }
  return pisados;
}

async function armarSecuencia(params) {
  const project = await getProyecto();

  const fragmentos = Array.isArray(params.fragmentos) ? params.fragmentos : [];
  if (!fragmentos.length) {
    throw new Error("Falta `fragmentos`: una lista de {desde, hasta} en segundos de la FUENTE.");
  }
  for (let i = 0; i < fragmentos.length; i++) {
    const f = fragmentos[i];
    if (typeof f.desde !== "number" || typeof f.hasta !== "number" || f.hasta <= f.desde) {
      throw new Error(`El fragmento ${i} no es válido: ${JSON.stringify(f)}. Se esperan números con hasta > desde.`);
    }
    if (!f.medio && !params.medio) {
      throw new Error(`El fragmento ${i} no dice de qué medio sale, y tampoco hay un \`medio\` general.`);
    }
  }
  /* El PISO de `pistaAudio` en las capas, como en `insertar` y `colocarLote` (2026-10-18). Desde MCP lo frena
     zod, pero por el transporte directo una capa con 0 pasaba como -1, que cae en A1 y PISA lo que haya ahí
     —el audio del corte— sin rebotar (auditoría 2026-10-17). Se valida antes de crear nada. */
  for (const [i, c] of (Array.isArray(params.capas) ? params.capas : []).entries()) {
    if (c && typeof c.pistaAudio === "number" && c.pistaAudio < 1) {
      throw new Error(`La capa ${i + 1} pide \`pistaAudio: ${c.pistaAudio}\`, y se cuenta desde 1 (A1 es 1): con 0 el índice ` +
        "interno queda en -1, que tira el audio en A1 PISANDO lo que haya. NO se creó nada.");
    }
    /* Con `sinAudio` el audio de la capa va a pistas PROPIAS y se saca (abajo): un `pistaAudio` ahí lo pondría encima
       del corte antes de sacarlo —el overwrite PISA— y dejaría un hueco en el audio del switch. */
    if (c && c.sinAudio !== undefined && typeof c.sinAudio !== "boolean") {
      throw new Error(`La capa ${i + 1} pide \`sinAudio: ${JSON.stringify(c.sinAudio)}\`: es true o false. NO se creó nada.`);
    }
    if (c && c.sinAudio === true && typeof c.pistaAudio === "number") {
      throw new Error(`La capa ${i + 1} pide \`sinAudio\` y \`pistaAudio\` juntos: con \`sinAudio\` su audio va a pistas propias, ` +
        "después de todo lo demás, y se saca; puesto en otra pista PISARÍA lo que hubiera ahí antes de sacarlo. NO se creó nada.");
    }
  }

  /*
   * VARIOS MEDIOS. Cada fragmento puede nombrar el suyo, o heredar el `medio`
   * general si todos salen del mismo. Hacía falta para armar un módulo entero a
   * partir de siete grabaciones distintas; con un solo medio por secuencia había
   * que llamar al verbo siete veces y quedaban siete secuencias.
   *
   * Las búsquedas se cachean: buscarMedio recorre los bins recursivamente y
   * repetirlo por fragmento serían decenas de recorridos idénticos.
   */
  const cache = {};
  let hojas = null;   // UNA pasada por el proyecto para todos los nombres: ver `hojasDelProyecto`
  const resolver = async (nombre) => {
    if (!cache[nombre]) {
      if (!hojas) hojas = await hojasDelProyecto(project);
      const medio = await buscarMedio(project, nombre, hojas);
      let clipItem = null;
      try { clipItem = ppro.ClipProjectItem.cast(medio); } catch (e) { clipItem = null; }
      if (!clipItem) throw new Error(`No se pudo castear "${String(medio.name)}" a ClipProjectItem.`);
      cache[nombre] = { medio: medio, clipItem: clipItem, nombre: String(medio.name),
                        inOutPrevio: await leerInOut(clipItem) };   // ANTES de tocarlo
    }
    return cache[nombre];
  };

  // Se resuelven TODOS antes de crear nada: si un nombre está mal, conviene
  // fallar sin haber dejado una secuencia a medio armar en el proyecto.
  for (let i = 0; i < fragmentos.length; i++) await resolver(fragmentos[i].medio || params.medio);
  /* Y los de las CAPAS (2026-11-16): se resolvían al ponerlas, con la secuencia ya creada. Un nombre mal
     escrito dejaba la secuencia sin esa capa, y uno que ahora REBOTA por ambiguo la dejaría igual. */
  for (const c of (Array.isArray(params.capas) ? params.capas : [])) if (c && c.medio) await resolver(c.medio);

  /*
   * La secuencia se crea DESDE EL PRIMER MEDIO y no con createSequence, que la
   * arma con los ajustes por defecto. Si el material no es 1920x1080@25 —y una
   * cámara cualquiera puede no serlo— los clips entrarían reescalados o con
   * franjas, en silencio.
   *
   * El precio es que createSequenceFromMedia mete el clip entero adentro, así
   * que hay que vaciarla antes de pegar nada.
   */
  const nombre = params.nombre || "Corte";
  const primero = await resolver(fragmentos[0].medio || params.medio);

  /*
   * Con `preset` la secuencia se crea DESDE UN .sqpreset y no desde el material.
   *
   * Hace falta porque `setVideoFrameRate` NO acepta el valor: medido el
   * 2026-08-17 sobre una secuencia heredada de material 4K50, pidiéndole 25fps
   * con los cuatro envoltorios posibles. El TickTime de ticks por frame contestó
   * "Invalid parameter" —o sea que el TIPO era el correcto y el valor se
   * rechazó— y las otras tres formas "Illegal Parameter type". El número estaba
   * bien: un preset de fábrica de 25fps trae exactamente `10160640000`, que es lo
   * que se pasó. La sospecha es el modo de edición heredado del material, pero
   * NO está confirmada.
   *
   * Con preset entra de una, porque el .sqpreset trae los fps y el modo de
   * edición juntos. Igual se verifica releyendo: si la secuencia no quedó con lo
   * que el preset decía, este verbo lo dice en vez de dar por bueno que la
   * llamada no tiró.
   */
  let nueva = null, viaCreacion = null;
  if (params.preset) {
    try {
      nueva = await project.createSequenceWithPresetPath(nombre, String(params.preset));
      viaCreacion = "(nombre, rutaPreset)";
    } catch (e) {
      try {
        nueva = await project.createSequenceWithPresetPath(String(params.preset), nombre);
        viaCreacion = "(rutaPreset, nombre)";
      } catch (e2) {
        throw new Error(
          `createSequenceWithPresetPath falló con "${params.preset}": ` +
          `(nombre, ruta) → ${e && e.message ? e.message : e} · ` +
          `(ruta, nombre) → ${e2 && e2.message ? e2.message : e2}`
        );
      }
    }
    if (!nueva) throw new Error(`createSequenceWithPresetPath devolvió vacío con "${params.preset}".`);
    // Con preset la secuencia nace VACÍA: no hay clip que sacar.
  } else {
    nueva = await crearSecuenciaDesde(project, primero.medio, nombre);
    viaCreacion = "desde el material";
  }

  /*
   * DESDE ACÁ LA SECUENCIA EXISTE, y un error ya no puede salir pelado (2026-09-24).
   *
   * Una excepción en el lazo de fragmentos voló el verbo con la secuencia creada —23 de 34
   * fragmentos, ninguna capa— y el mensaje era sólo «Cannot read properties of null»: quien lo leía
   * no sabía que había basura en el proyecto, ni que los medios quedaban recortados en el panel,
   * porque devolver los in/out es lo último que se hace. `A_MEDIAS` le deja al despachador qué
   * decir y qué deshacer si esto tira; se borra antes del `return`.
   */
  const avance = { fragmentos: 0, capas: 0 };
  A_MEDIAS.armarSecuencia = {
    describir: () => `quedó CREADA la secuencia "${String(nueva.name || nombre)}" con ${avance.fragmentos} de ` +
      `${fragmentos.length} fragmento(s)` +
      (Array.isArray(params.capas) && params.capas.length ? ` y ${avance.capas} de ${params.capas.length} capa(s)` : "") +
      ": borrala con premiere_borrar_secuencia o seguila a mano",
    limpiar: async () => {
      const tocados = Object.values(cache);
      if (!tocados.length) return "";
      return textoInOut(await devolverInOut(project, tocados, "devolver los in/out de los medios"));
    }
  };

  const sacados = params.preset ? 0 : await vaciarSecuencia(project, nueva);

  /*
   * El tamaño y los fps se ponen ACÁ: con la secuencia creada y todavía vacía.
   *
   * No es un detalle de orden. `createSequenceFromMedia` hereda del material, y
   * una cámara vertical moderna da 2160x3840 @ 50fps — que para redes no sirve.
   * Si los fps se cambiaran DESPUÉS de pegar, los cortes que cayeron en un frame
   * impar de 50 quedarían entre frames de 25, que es el bug de los huecos de un
   * frame que ya se pagó en el M1. Vacía, no hay nada que quede mal alineado.
   */
  let reajuste = null;
  if (params.ancho !== undefined || params.alto !== undefined || params.fps !== undefined) {
    reajuste = await ponerAjustes(project, nueva, params);
  }

  // Los ajustes que quedaron, para poder compararlos con los del material.
  let ajustes = null;
  try {
    const st = await nueva.getSettings();
    const rect = await st.getVideoFrameRect();
    const fps = await st.getVideoFrameRate();
    ajustes = {
      ancho: rect.width, alto: rect.height,
      fps: fps && fps.value ? Number(fps.value.toFixed(3)) : null
    };
  } catch (e) { ajustes = null; }

  /* LA GRILLA, leída DESPUÉS de los ajustes: con `fps` pedidos, es la nueva. Los in/out van al cuadro más
     cercano —ver `ticksAlCuadro`—, porque Premiere los BAJA al pegar: una `dura` de 14,733333 a 30 fps
     entró con un cuadro ENTERO de menos (2026-10-12, un reporte de uso). */
  let tpfNueva = null;
  try { tpfNueva = Number(await nueva.getTimebase()); } catch (e) { tpfNueva = null; }
  if (!isFinite(tpfNueva) || tpfNueva <= 0) tpfNueva = null;
  /* Y el largo RELEÍDO, en cuadros, contra el pedido: un cuadro de menos entra en cualquier tolerancia de
     segundos y no se veía. */
  const largoDistinto = [];

  const editor = ppro.SequenceEditor.getEditor(nueva);
  const puestos = [];
  const fallidos = [];
  const sinReleer = [];
  let cursor = 0;

  for (let i = 0; i < fragmentos.length; i++) {
    const f = fragmentos[i];
    const m = await resolver(f.medio || params.medio);
    try {
      project.lockedAccess(() => {
        transaccion(project, (a) => {
          a.addAction(m.clipItem.createSetInOutPointsAction(tickAlCuadro(f.desde, tpfNueva), tickAlCuadro(f.hasta, tpfNueva)));
        }, "entrada y salida del fragmento " + (i + 1));
      });
      project.lockedAccess(() => {
        transaccion(project, (a) => {
          // el 4º argumento es la pista de AUDIO: A1 explícito, no -1
          a.addAction(editor.createOverwriteItemAction(m.medio, aTick(cursor), 0, 0));
        }, "pegar fragmento " + (i + 1));
      });
    } catch (e) {
      fallidos.push(`${i + 1} (${m.nombre} ${f.desde}-${f.hasta}s): ${e && e.message ? e.message : e}`);
      continue;
    }

    /*
     * Dónde terminó DE VERDAD, releído: el cursor calculado se desfasa por el redondeo a frames
     * y esos milisegundos acumulados dejan huecos.
     *
     * Y se miran LAS DOS PISTAS, no sólo V1. Esto contaba los items de la pista de VIDEO, así
     * que con un medio SIN VIDEO —un .wav— informaba "la transacción no tiró pero no apareció en
     * el timeline" sobre un clip que había entrado perfecto en A1. Pasó el 2026-09-16 armando la
     * secuencia del video 3: el verbo dijo "0 de 1 fragmentos · FALLARON 1" y el wav estaba ahí.
     * Es el contador ciego de `cortesDeEscena` —y el que `insertar` ya pagó con el .wav del
     * tema— cometido una tercera vez, en otro verbo.
     */
    /*
     * HUECOS EN LA LISTA. `getTrackItems` a veces devuelve un null entre los items —el mismo hueco
     * que ya voltaba `importar`, sin causa conocida—, y `tiemposDe(null)` tiraba «Cannot read
     * properties of null (reading 'getStartTime')» sin decir en qué fragmento: pasó el 2026-09-24
     * con 34 fragmentos + 57 capas en un podcast, y dejó la secuencia a medias, con 23
     * fragmentos y ninguna capa. Ahora se relee hasta dos veces; si el hueco sigue, el fin se
     * CALCULA —puede correrse un cuadro— y el resumen lo dice. Frenar ahí no sirve: el siguiente
     * fragmento caería en el mismo cursor y pisaría a éste.
     */
    let itemsV = [], itemsA = [], huecos = 0;
    try {
      for (let intento = 0; intento < 3; intento++) {
        const trackV = await nueva.getVideoTrack(0);
        const trackA = await nueva.getAudioTrack(0);
        itemsV = trackV ? await trackV.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
        itemsA = trackA ? await trackA.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
        huecos = itemsV.filter((x) => !x).length + itemsA.filter((x) => !x).length;
        if (!huecos) break;
        await new Promise((r) => setTimeout(r, 150));
      }
    } catch (e) {
      fallidos.push(`${i + 1} (${m.nombre} ${f.desde}-${f.hasta}s): se pegó pero no se pudo releer la pista: ` +
        `${e && e.message ? e.message : e}. Los fragmentos siguientes pueden haber quedado corridos`);
      cursor += f.hasta - f.desde;
      continue;
    }
    /*
     * EL FRAGMENTO PUESTO SE BUSCA POR TIEMPO Y POR MEDIO, no contando items (2026-10-18). El conteo suponía
     * que todos dejan un clip en la MISMA pista: con un WAV y después una PNG ninguna pista llevaba la
     * cuenta, la PNG salía como «no apareció», el cursor no avanzaba y el fragmento siguiente la PISABA
     * (auditoría 2026-10-17). Es `clipDelMedio`: el clip de ESTE medio que arranca en el cursor, en V1 o
     * —un medio sin video— en A1. Se busca desde el final de la lista, donde cae lo recién pegado.
     */
    const buscarPuesto = async (arr) => {
      for (let k = arr.length - 1; k >= 0; k--) {
        if (!arr[k]) continue;
        let d = null;
        try { d = aSegundos(await arr[k].getStartTime()); } catch (e) { continue; }
        if (await clipDelMedio([{ desde: d, item: arr[k] }], cursor, m.nombre, 0.05)) return arr[k];
      }
      return null;
    };
    const elPuesto = (await buscarPuesto(itemsV)) || (await buscarPuesto(itemsA));
    if (!elPuesto) {
      fallidos.push(`${i + 1} (${m.nombre} ${f.desde}-${f.hasta}s): la transacción no tiró pero no apareció ` +
        `en el timeline: ni en V1 ni en A1 hay un clip de ese medio arrancando en ${cursor.toFixed(3)}s`);
      continue;
    }
    /* Y medir también puede tirar, con un item que está pero no contesta: ahí el fin se calcula
       igual que con un hueco, y se dice. */
    /* El fin EXACTO, de los ticks y no de los segundos redondeados al milisegundo (2026-10-18): es el cursor
       del fragmento siguiente, y a 30 fps un fin redondeado lo pegaba entre dos cuadros. Como los in/out van
       al cuadro, el fin exacto cae en un cuadro y el pegado siguiente también. */
    let fin = 0, midio = true;
    try { fin = aSegundos(await elPuesto.getEndTime()); } catch (e) { midio = false; }
    if (huecos || !midio) {
      const calculado = cursor + (f.hasta - f.desde);
      sinReleer.push(`${i + 1} (${m.nombre} ${f.desde}-${f.hasta}s)` + (midio ? "" : ": releerlo tiró"));
      if (calculado > fin) fin = calculado;
    }
    if (tpfNueva !== null && midio && !huecos) {
      const pedidos = (ticksAlCuadro(Math.round(f.hasta * TICKS_POR_SEGUNDO), tpfNueva) -
                       ticksAlCuadro(Math.round(f.desde * TICKS_POR_SEGUNDO), tpfNueva)) / tpfNueva;
      const quedaron = Math.round((fin - cursor) * TICKS_POR_SEGUNDO / tpfNueva);
      if (quedaron !== pedidos) largoDistinto.push(`fragmento ${i + 1} (${m.nombre}): ${quedaron} cuadros, pedidos ${pedidos}`);
    }
    puestos.push({
      medio: m.nombre, desdeFuente: f.desde, hastaFuente: f.hasta,
      enLaSecuencia: Number(cursor.toFixed(3)), hasta: Number(fin.toFixed(3))
    });
    avance.fragmentos = puestos.length;
    cursor = fin;
  }

  /*
   * CAPAS: medios puestos en una pista y un tiempo EXPLÍCITOS, en vez de uno
   * atrás del otro. Sirve para reconstruir anotaciones —una pista de Transparent
   * Video marcando dónde pasa algo— cuando la secuencia se rearma y todas las
   * posiciones cambian.
   *
   * La duración se fija con los puntos de entrada y salida del medio, igual que
   * los fragmentos: un Transparent Video trae su duración por defecto y sin esto
   * todas las marcas saldrían del mismo largo.
   */
  const capas = Array.isArray(params.capas) ? params.capas : [];
  const capasPuestas = [];
  const capasFallidas = [];
  const apagadasV = [];

  /*
   * CAPAS SIN AUDIO (2026-10-24, un reporte de uso de un podcast). Las ISO de una capa sólo aportan imagen, y cada
   * una traía sus 6 streams: 136 clips de audio mudos en un reel, que por el bridge no se podían borrar —`borrar`
   * frena al 6.º en 60 s y barrer pistas tiró Premiere— y que la tanda apagaba pista por pista, ocho transacciones
   * por reel. Pegar sólo el video no se puede: el cuarto argumento en -1 no suprime el audio (`docs/api.md`). Así
   * que el audio se pega y se SACA, todo junto al final, en UNA transacción.
   *
   * Y no se pega encima de nada: el overwrite PISA, así que en la pista del switch dejaría un hueco al sacarlo. Va
   * a un SUMIDERO, desde la pista después de la última de audio con algo. Las capas que no se pisan en el tiempo
   * comparten un bloque de pistas; una que se pisa con otra va al bloque siguiente, porque pisada dejaría restos que
   * `sociosDe` ya no reconoce. Un medio que no se vio todavía estrena bloque: no se sabe cuántos streams trae.
   */
  const sumidero = { inicio: null, bloques: [] };
  const streamsDe = {};
  const sinAudioV = [];
  const bloqueSinAudio = async (medio, a, b) => {
    if (sumidero.inicio === null) sumidero.inicio = await inicioDelSumidero(nueva);
    const k = streamsDe[medio];
    const libre = (bl) => !bl.ocupado.some(([x, y]) => a < y - 0.001 && x < b - 0.001);
    let bl = typeof k === "number" ? sumidero.bloques.find((x) => x.tam >= k && libre(x)) : null;
    if (!bl) {
      const ult = sumidero.bloques[sumidero.bloques.length - 1];
      bl = { inicio: ult ? ult.inicio + Math.max(ult.tam, 1) : sumidero.inicio, tam: 0, ocupado: [] };
      sumidero.bloques.push(bl);
    }
    return bl;
  };

  for (let i = 0; i < capas.length; i++) {
    const c = capas[i];
    if (typeof c.en !== "number" || typeof c.dura !== "number" || c.dura <= 0) {
      capasFallidas.push(`capa ${i + 1}: falta "en" o "dura" válidos`);
      continue;
    }
    const pistaIndex = (typeof c.pista === "number" ? c.pista : 2) - 1;
    try {
      const mc = await resolver(c.medio);
      const bloque = c.sinAudio === true ? await bloqueSinAudio(mc.nombre, c.en, c.en + c.dura) : null;
      /*
       * `desde` es el punto de FUENTE donde arranca la capa. Antes siempre
       * arrancaba en 0, que alcanza para un Transparent Video —un generador
       * uniforme— y no para poner un pedazo concreto de un clip real, que es lo
       * que hace falta para una pista de tomas alternativas.
       */
      const fuenteDesde = typeof c.desde === "number" ? c.desde : 0;
      /* AL CUADRO: la entrada al más cercano y la DURACIÓN en cuadros enteros, que es lo que `dura` quiere
         decir. Sin esto, 14,733333 s a 30 fps —442 cuadros con seis decimales— entraron con 441: Premiere
         baja el out al cuadro (2026-10-12, un reporte de uso). */
      const kEntrada = ticksAlCuadro(Math.round(fuenteDesde * TICKS_POR_SEGUNDO), tpfNueva);
      const cuadrosPedidos = tpfNueva !== null ? Math.round(c.dura * TICKS_POR_SEGUNDO / tpfNueva) : null;
      if (cuadrosPedidos !== null && cuadrosPedidos < 1) {
        capasFallidas.push(`capa ${i + 1}: dura ${c.dura}s no llega a medio cuadro, y una capa de cero cuadros no entra`);
        continue;
      }
      const kSalida = cuadrosPedidos !== null ? kEntrada + cuadrosPedidos * tpfNueva
                                              : Math.round((fuenteDesde + c.dura) * TICKS_POR_SEGUNDO);
      project.lockedAccess(() => {
        transaccion(project, (a) => {
          a.addAction(mc.clipItem.createSetInOutPointsAction(
            ppro.TickTime.createWithTicks(String(kEntrada)), ppro.TickTime.createWithTicks(String(kSalida))));
        }, "duración de la capa " + (i + 1));
      });
      project.lockedAccess(() => {
        transaccion(project, (a) => {
          /* El CUARTO argumento se venía pasando en -1 y nunca se supo qué era.
           * Con -1 el audio de TODAS las capas cae en A1 y se pisan entre sí:
           * quince capas dejaban un solo audio audible. Se prueba pasarle el
           * índice de pista de audio; si resulta ser otra cosa, el verbo lo
           * informa contando dónde aparecieron los clips de audio. */
          const pistaAudio = bloque ? bloque.inicio : typeof c.pistaAudio === "number" ? c.pistaAudio - 1 : pistaIndex;
          a.addAction(editor.createOverwriteItemAction(mc.medio, tickAlCuadro(c.en, tpfNueva), pistaIndex, pistaAudio));
        }, "poner la capa " + (i + 1));
      });
      /*
       * DÓNDE QUEDÓ: en su pista de video, o —si el medio no tiene video, como un .wav— en su pista de
       * AUDIO. Hasta el 2026-09-25 se miraba solo el video, y un tono puesto como capa en A3 se
       * informaba «no tiró pero no apareció» estando ahí: el contador ciego que los fragmentos de este
       * mismo verbo pagaron el 2026-09-16, una cuarta vez. Y en las dos pistas se exige el MISMO medio:
       * en video bastaba el tiempo, y una capa de audio sobre el `en` de una PNG le ponía su nombre y su
       * `apagado` a la PNG. Ver `clipDelMedio`.
       */
      const pistaAudioIdx = bloque ? bloque.inicio : typeof c.pistaAudio === "number" ? c.pistaAudio - 1 : pistaIndex;
      const lugares = [
        { etiqueta: "V" + (pistaIndex + 1), audio: false, traer: () => nueva.getVideoTrack(pistaIndex) },
        { etiqueta: "A" + (pistaAudioIdx + 1), audio: true, traer: () => nueva.getAudioTrack(pistaAudioIdx) }
      ];
      let ok = false;
      for (const lugar of lugares) {
        if (ok) break;
        let its = [];
        try {
          const track = await lugar.traer();
          its = track ? await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
        } catch (e) { its = []; }
        const enPista = [];
        for (let k = 0; k < its.length; k++) {
          if (!its[k]) continue;  // el hueco de getTrackItems: ver el lazo de fragmentos
          const t = await tiemposDe(its[k]);
          enPista.push({ desde: t.desde, hasta: t.hasta, item: its[k] });
        }
        const x = await clipDelMedio(enPista, c.en, mc.nombre, 0.15);
        if (x) {
          ok = true;
          /*
           * `nombre` y `apagado` van ACÁ y no en dos llamadas aparte porque cada
           * una sería otra transacción: nueve capas serían 18 transacciones de
           * más en ráfaga, y eso es lo que tira Premiere con SIGSEGV.
           */
          const acciones = [];
          if (typeof c.nombre === "string" && c.nombre.trim()) acciones.push(() => x.item.createSetNameAction(c.nombre));
          if (c.apagado === true) acciones.push(() => x.item.createSetDisabledAction(true));
          let extras = null;
          if (acciones.length) {
            try {
              project.lockedAccess(() => {
                transaccion(project, (a) => { for (const f of acciones) a.addAction(f()); }, "nombre y estado de la capa " + (i + 1));
              });
            } catch (e) { extras = e && e.message ? e.message : String(e); }
          }
          /* En NFC los dos lados: si Premiere normaliza un nombre pedido en NFD, «NO se renombró» era
             falso (auditoría 2026-10-17, `relectura#21`). */
          const quedoNombre = typeof c.nombre === "string" && c.nombre.trim()
            ? igualN(await x.item.getName(), c.nombre) : null;
          /* El largo en CUADROS, releído de los ticks: «en 30.733 · hasta 45.433» no dice que falta uno. */
          let cuadros = null;
          try { const k = await ticksDe(x.item); cuadros = enCuadros(k.e - k.s, tpfNueva); } catch (e) { cuadros = null; }
          if (cuadros !== null && cuadrosPedidos !== null && cuadros !== cuadrosPedidos) {
            largoDistinto.push(`capa ${i + 1} (${mc.nombre}): ${cuadros} cuadros, pedidos ${cuadrosPedidos}`);
          }
          capasPuestas.push({
            en: x.desde, hasta: x.hasta, cuadros: cuadros === null ? undefined : cuadros,
            pista: lugar.etiqueta, sinVideo: lugar.audio || undefined,
            medio: mc.nombre, fuenteDesde: fuenteDesde,
            nombre: typeof c.nombre === "string" ? String(await x.item.getName()) : undefined,
            nombreQuedo: quedoNombre, apagado: c.apagado === true || undefined,
            errorExtras: extras || undefined
          });
          if (quedoNombre === false) capasFallidas.push(`capa ${i + 1}: NO se renombró a "${c.nombre}"`);
          // Un audio solo ya quedó apagado arriba: no tiene socios de audio que buscarle.
          if (c.apagado === true && !lugar.audio && !bloque) apagadasV.push({ capa: i + 1, item: x.item, puesta: capasPuestas[capasPuestas.length - 1] });
          if (bloque) {
            /* Cuántos streams dejó en el bloque: los del mismo medio en ese `en`, pista tras pista. */
            let k = 0;
            const n = await nueva.getAudioTrackCount();
            for (let t = bloque.inicio; t < n; t++) {
              const tr = await nueva.getAudioTrack(t);
              const its = tr ? await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
              const enPistaA = [];
              for (const it of its) { if (it) { const tt = await tiemposDe(it); enPistaA.push({ desde: tt.desde, hasta: tt.hasta, item: it }); } }
              if (!(await clipDelMedio(enPistaA, c.en, mc.nombre, 0.15))) break;
              k++;
            }
            bloque.tam = Math.max(bloque.tam, k);
            bloque.ocupado.push([c.en, c.en + c.dura]);
            streamsDe[mc.nombre] = k;
            if (lugar.audio) {
              capasFallidas.push(`capa ${i + 1}: "${mc.nombre}" no tiene video y pediste \`sinAudio\`: quedó en ${lugar.etiqueta}, ` +
                "sonando, porque sacarle el audio no dejaba nada");
            } else {
              sinAudioV.push({ capa: i + 1, item: x.item, medio: mc.nombre, en: x.desde, hasta: x.hasta, pista: lugar.etiqueta,
                puesta: capasPuestas[capasPuestas.length - 1] });
            }
          }
          avance.capas = capasPuestas.length;
        }
      }
      if (!ok) capasFallidas.push(`capa ${i + 1} (${c.en}s): no tiró pero no apareció, ni en V${pistaIndex + 1} ni en A${pistaAudioIdx + 1}`);
    } catch (e) {
      capasFallidas.push(`capa ${i + 1} (${c.en}s): ${e && e.message ? e.message : e}`);
    }
  }

  /*
   * RELEER LAS CAPAS AL FINAL, no sólo al ponerlas.
   *
   * Cada capa se verificaba a sí misma en el momento de ponerla, y eso NO alcanza:
   * `createOverwriteItemAction` PISA, así que dos capas en la misma pista y la
   * misma posición se comen entre sí y la segunda deja a la primera truncada.
   * Medido el 2026-08-17: dos tomas alternativas del mismo beat en V3 a 58,52s
   * dejaron 1,64s de la primera, y el verbo informó "3/3 capas". `revisar`
   * tampoco lo ve, porque un clip truncado es legal.
   *
   * Es el modo de fallar nº1 de este archivo —dar por bueno lo que cada paso dice
   * de sí mismo— en un verbo escrito para evitarlo.
   */
  /*
   * QUÉ HABÍA EN SU LUGAR, Y LA CAPA RECORTADA POR UN CUADRO (2026-11-16, un reporte de uso del 10/11). El aviso decía
   * siempre «SE PISARON entre sí», una suposición: salió sobre seis capas enteras, y sin lo que la relectura encontró no
   * hubo cómo saber por qué —no se reprodujo en cinco intentos—. Ahora dice qué clips hay cerca y cuántos tiene la pista.
   * Y la tolerancia de 0,15 s dejaba pasar una capa RECORTADA: medido en Prueba 2 a 25 fps, dos capas seguidas con
   * tiempos fuera de la grilla —2,833 + 3,7 y 6,533— quedaron de 93 y 97 cuadros, la segunda arrancó un cuadro antes
   * del fin de la primera, le comió ese cuadro, y el verbo dijo «2/2 capas». Se compara el largo en CUADROS.
   */
  const capasRotas = [], capasRecortadas = [];
  for (const c of capasPuestas) {
    try {
      const idx = Number(String(c.pista).slice(1)) - 1;
      const track = /^A/.test(c.pista) ? await nueva.getAudioTrack(idx) : await nueva.getVideoTrack(idx);
      const its = track ? await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
      let sigue = false;
      const cerca = [];
      for (let k = 0; k < its.length; k++) {
        if (!its[k]) continue;
        const t = await tiemposDe(its[k]);
        if (Math.abs(t.desde - c.en) >= 1 && Math.abs(t.hasta - c.hasta) >= 1) continue;
        /* Del MISMO medio (2026-10-08): otra capa del mismo largo en el mismo lugar la reemplaza ENTERA,
           y por tiempo solo se leía como intacta. Si el medio no se puede leer, no se opina: queda el
           veredicto por tiempo, el de antes. */
        let m = null;
        try { m = String((await its[k].getProjectItem()).name); } catch (e) { m = null; }
        let cuadros = null;
        if (typeof c.cuadros === "number") {
          try { const q = await ticksDe(its[k]); cuadros = enCuadros(q.e - q.s, tpfNueva); } catch (e) { cuadros = null; }
        }
        cerca.push(`"${m === null ? "?" : m}" ${t.desde}–${t.hasta}s` + (cuadros !== null ? ` (${cuadros} cuadros)` : ""));
        if (!sigue && Math.abs(t.desde - c.en) < 0.15 && Math.abs(t.hasta - c.hasta) < 0.15 && (m === null || igualN(m, c.medio))) {
          sigue = true;
          if (cuadros !== null && cuadros !== c.cuadros) {
            capasRecortadas.push(`${c.pista} ${c.en}–${c.hasta}s (${c.medio || "?"}): entró con ${c.cuadros} cuadros y quedó con ${cuadros}`);
          }
        }
      }
      if (!sigue) {
        capasRotas.push(`${c.pista} ${c.en.toFixed(2)}–${c.hasta.toFixed(2)}s (${c.medio || "?"}) · cerca hay: ${cerca.join(", ") || "nada"} · ` +
          `${its.length} clip(s) en la pista`);
      }
    } catch (e) { capasRotas.push(`${c.pista} ${c.en}s: no se pudo releer`); }
  }

  /*
   * EL AUDIO DE LAS CAPAS APAGADAS. `apagado` deshabilitaba sólo el item de VIDEO, y el audio
   * vinculado seguía sonando: el 2026-09-24, en un podcast, las ISO —6 streams cada una—
   * quedaron prendidas de A2 a A8 encima del switch, y el verbo informaba «2/2 capas, apagado». Es el
   * agujero que `desactivar` cerró el 2026-09-10, y que ahí también quedaba a medias: un socio por
   * clip.
   *
   * Los socios salen de `sociosDe`, en una pasada para todas las capas: TODOS los streams, y el audio
   * que no se puede atribuir sin adivinar —un suplente sacado del mismo archivo que el plano de
   * abajo— queda sin tocar y se dice. Se apagan con `enLotes`: 57 capas de 6 streams son 342
   * acciones, que en una sola transacción es el cuelgue medido con 50.
   */
  let audioApagado = null;
  if (apagadasV.length) {
    audioApagado = { capas: apagadasV.length, socios: 0, quedaron: 0, sinSocio: [], dudosas: [], transacciones: 0, error: null };
    try {
      const res = await sociosDe(nueva, apagadasV.map((a) => a.item), true);
      const vistos = new Set();
      const socios = [];
      const gruposTx = [];
      res.forEach((r, j) => {
        const a = apagadasV[j];
        if (r.motivo) audioApagado.dudosas.push(`capa ${a.capa}: ${r.motivo}`);
        else if (!r.socios.length) audioApagado.sinSocio.push(a.capa);
        const g = [];
        for (const so of r.socios) {
          const k = so.pista + "|" + so.indice;
          if (vistos.has(k)) continue;
          vistos.add(k);
          socios.push(so);
          g.push(() => so.clip.createSetDisabledAction(true));
        }
        a.puesta.audioVinculado = g.length;
        gruposTx.push(g);
      });
      audioApagado.socios = socios.length;
      if (socios.length) {
        const tx = await enLotes(project, gruposTx, "apagar el audio de las capas apagadas");
        audioApagado.transacciones = tx.lotes;
        if (tx.errores.length) audioApagado.error = tx.errores.join(" · ");
        // Se relee: que la acción entrara no prueba que el estado quedó.
        for (const so of socios) {
          try { if ((await so.clip.isDisabled()) === true) audioApagado.quedaron++; } catch (e) { /* audio sin getter */ }
        }
        audioApagado.pistas = Array.from(new Set(socios.map((x) => x.pista)));
      }
    } catch (e) { audioApagado.error = e && e.message ? e.message : String(e); }
  }

  /*
   * SACAR EL AUDIO DE LAS CAPAS `sinAudio`: sus socios salen de `sociosDe` —TODOS los streams, y lo dudoso queda y se
   * dice—, y se sacan en UNA transacción sobre una selección con todos. Una acción sobre muchos clips no es un
   * barrido: el crash de `borrar` fue el séptimo borrado SEPARADO, sobre una pista con solapes. Nunca sale nada de
   * afuera del sumidero, cuente lo que cuente `sociosDe`. Después se relee: lo que quedó en el sumidero de esos
   * medios, y que el video de cada capa siga ahí entero. Las pistas del sumidero quedan vacías: no hay API para
   * borrar pistas.
   */
  const audioSacado = sinAudioV.length ? await sacarAudioDelSumidero(project, nueva, editor, sinAudioV, sumidero) : null;

  /*
   * DEVOLVER LOS in/out DE LOS MEDIOS. No lo hacía, y es el mismo daño que ya
   * pagó `cortar`: `createSetInOutPointsAction` escribe en el ProjectItem, que es
   * de TODO el proyecto y no de este corte, así que cada medio quedaba recortado
   * en el panel para siempre. Y se DEVUELVEN, no se limpian: ver `leerInOut`.
   *
   * Va en UNA transacción para no encadenar una por medio.
   */
  let inOut = null;
  const tocados = Object.values(cache);
  if (tocados.length) {
    try { inOut = await devolverInOut(project, tocados, "devolver los in/out de los medios"); }
    catch (e) { inOut = { corrio: false, devueltos: 0, limpiados: 0, mal: [], error: e && e.message ? e.message : String(e) }; }
  }

  const porMedio = {};
  for (const p of puestos) porMedio[p.medio] = (porMedio[p.medio] || 0) + 1;

  /*
   * El nombre se RELEE: Premiere no siempre respeta el pedido. Medido el 2026-09-23 en el proyecto
   * de prueba: "PRUEBA reloj 29.97" quedo "PRUEBA reloj 29", sin lo que iba despues del ultimo
   * punto, y el resumen informaba el pedido. Con eso, buscarla despues por el nombre pedido no la
   * encuentra.
   */
  const nombreReal = String(nueva.name || nombre);
  const cortoPunto = nombre.lastIndexOf(".") !== -1 && igualN(nombreReal, nombre.slice(0, nombre.lastIndexOf(".")));

  /* Más de un cuadro y medio, como en `revisar`: un cuadro solo es redondeo. Por el medio RESUELTO, que es
     el mismo aunque dos fragmentos lo nombren distinto. */
  const pisados = fragmentosQueSePisan(fragmentos, (f) => cache[f.medio || params.medio].nombre,
    ajustes && ajustes.fps ? 1.5 / ajustes.fps : 0.06);

  delete A_MEDIAS.armarSecuencia;
  return {
    resumen:
      `Secuencia "${nombreReal}"` +
      (!igualN(nombreReal, nombre)
        ? ` (OJO: se pidió "${nombre}" y Premiere la nombró "${nombreReal}"` +
          (cortoPunto ? ": cortó lo que iba después del último punto" : "") + ")"
        : "") +
      (ajustes
        ? ` (${ajustes.ancho}x${ajustes.alto} @ ${ajustes.fps}fps, ` +
          /* El reloj va al lado de los fps: es la mitad del dato que el resumen viejo callaba. */
          (reajuste && reajuste.reloj && reajuste.reloj.entro && reajuste.reloj.pedido !== null
            ? `reloj ${reajuste.reloj.despues}, ` : "") +
          (params.preset
            ? `del preset · vía ${viaCreacion}`
            : reajuste && reajuste.cambio
              ? `pedidos — el material daba ${reajuste.antes.ancho}x${reajuste.antes.alto} @ ${reajuste.antes.fps}fps`
              : "heredados del material") + ")"
        : "") +
      `: ${puestos.length} de ${fragmentos.length} fragmentos ` +
      `de ${Object.keys(porMedio).length} medio(s), ${cursor.toFixed(2)}s en total` +
      (pisados.length
        ? ` · OJO: ${pisados.length} par(es) de fragmentos seguidos del mismo medio SE PISAN EN LA FUENTE y ese tramo ` +
          `sale dos veces: ${pisados.map((p) => `${p.fragmentos.join(" y ")} (${p.segundos} s de ${p.medio})`).join(", ")}`
        : "") +
      (sacados ? ` · se vació el clip que metió createSequenceFromMedia (${sacados})` : "") +
      (fallidos.length ? ` · FALLARON ${fallidos.length}: ${fallidos.join(" | ")}` : "") +
      (capas.length ? ` · ${capasPuestas.length - capasRotas.length - capasRecortadas.length}/${capas.length} capas` : "") +
      (capasRotas.length
        ? ` · ${capasRotas.length} capa(s) NO SE ENCONTRARON ENTERAS al releer: ${capasRotas.join(" | ")} — si dos capas van a la misma pista y la misma posición se comen: poné cada una en su pista`
        : "") +
      (capasRecortadas.length
        ? ` · OJO: ${capasRecortadas.length} capa(s) RECORTADA(S) por otra que se puso encima de su borde: ${capasRecortadas.join(" | ")} — con tiempos fuera de la grilla de cuadros, dos capas seguidas se solapan un cuadro`
        : "") +
      (capasFallidas.length ? ` · CAPAS FALLIDAS: ${capasFallidas.join(" | ")}` : "") +
      (largoDistinto.length ? ` · OJO: ${largoDistinto.length} entraron con OTRO LARGO en cuadros: ${largoDistinto.slice(0, 4).join(" | ")}` : "") +
      (tpfNueva === null ? " · OJO: no se pudo leer el timebase, y los bordes van sin llevar al cuadro" : "") +
      (audioApagado
        ? (audioApagado.socios
            ? ` · audio de las capas apagadas: ${audioApagado.quedaron}/${audioApagado.socios} clip(s) apagados`
            : " · audio de las capas apagadas: no se apagó ninguno") +
          (audioApagado.pistas ? ` (${audioApagado.pistas.join(", ")})` : "") +
          (audioApagado.transacciones > 1 ? ` en ${audioApagado.transacciones} transacciones` : "") +
          (audioApagado.quedaron < audioApagado.socios ? " · OJO: el resto SIGUE SONANDO, releé con clips" : "") +
          (audioApagado.error ? ` · OJO: ${audioApagado.error} — el audio de esas capas PUEDE ESTAR SONANDO` : "") +
          (audioApagado.dudosas.length
            ? ` · OJO: audio SIN TOCAR porque no se puede atribuir sin adivinar: ${audioApagado.dudosas.join(" | ")}` : "") +
          (audioApagado.sinSocio.length ? ` · sin audio vinculado: capa(s) ${audioApagado.sinSocio.join(", ")}` : "")
        : "") +
      (audioSacado
        ? ` · audio de ${audioSacado.capas} capa(s) sin audio: ${audioSacado.pedidos} clip(s) sacados` +
          (audioSacado.pistas ? ` de ${audioSacado.pistas} (esas pistas quedan: no hay API para borrar pistas)` : "") +
          (audioSacado.quedan ? ` · OJO: QUEDAN ${audioSacado.quedan} clip(s) de esos medios en esas pistas, sonando: releé con clips` : "") +
          (audioSacado.videoRoto.length ? ` · OJO: el VIDEO no quedó entero en: ${audioSacado.videoRoto.join(", ")}` : "") +
          (audioSacado.dudosas.length ? ` · OJO: audio SIN SACAR porque no se puede atribuir sin adivinar: ${audioSacado.dudosas.join(" | ")}` : "") +
          (audioSacado.rescatados.length ? ` · capa(s) ${audioSacado.rescatados.join(", ")}: su video quedó RECORTADO y el audio se emparejó por donde se puso` : "") +
          (audioSacado.sinEncontrar.length ? ` · OJO: AUDIO SIN SACAR, SONANDO, que no se pudo atribuir: ${audioSacado.sinEncontrar.join(" | ")} — sacalo con borrar y vinculados: false` : "") +
          (audioSacado.sinSocio.length ? ` · sin audio que sacar: capa(s) ${audioSacado.sinSocio.join(", ")}` : "") +
          (audioSacado.fuera ? ` · ${audioSacado.fuera} socio(s) afuera de esas pistas, que NO se tocaron` : "") +
          (audioSacado.seleccionVaciada === false ? " · OJO: la selección NO quedó vacía: deseleccioná (Cmd+Shift+A) antes de editar ahí" : "") +
          (audioSacado.error ? ` · OJO: ${audioSacado.error} — el audio de esas capas PUEDE SEGUIR AHÍ` : "")
        : "") +
      (sinReleer.length
        ? ` · OJO: la API devolvió huecos al releer ${sinReleer.length} fragmento(s) y su fin se CALCULÓ, ` +
          `puede haber un cuadro de hueco o de solape: ${sinReleer.join(", ")} — pasá revisar`
        : "") +
      (inOut === null ? "" : " · " + textoInOut(inOut)) +
      (reajuste && reajuste.reloj && !reajuste.reloj.entro
        ? ` · OJO: el RELOJ quedó en ${reajuste.reloj.despues} y la secuencia es de ${ajustes ? ajustes.fps : "?"}fps: ` +
          `la regla va a contar mal. A mano: Sequence → Sequence Settings → Display Format → ${nombreReloj(reajuste.reloj.pedido)}`
        : "") +
      " · " + Object.entries(porMedio).map(([k, v]) => `${k}: ${v}`).join(", "),
    secuencia: nombreReal,
    nombrePedido: nombre,
    ajustes: ajustes,
    reajuste: reajuste,
    inOut: inOut,
    puestos: puestos,
    pisados: pisados,
    capasPuestas: capasPuestas,
    capasRotas: capasRotas,
    capasRecortadas: capasRecortadas,
    audioApagado: audioApagado,
    audioSacado: audioSacado,
    sinReleer: sinReleer,
    capasFallidas: capasFallidas,
    largoDistinto: largoDistinto,
    fallidos: fallidos,
    duracionTotal: Number(cursor.toFixed(3))
  };
}

/**
 * UNA secuencia por nombre, o rebota. La usan los verbos que destruyen o copian una secuencia.
 *
 * Antes cada uno agarraba «la primera cuyo nombre CONTIENE el texto» en el orden de
 * `getSequences()`, y ese orden NO es el de creación: medido el 2026-09-24 en un podcast,
 * la 05 nueva quedó en el puesto 10 y la vieja en el 18. Con «REEL 06» y «REEL 06 B» no había forma
 * de nombrar sólo a la primera, y con dos «REEL 05» `borrarSecuencia` se llevó la NUEVA. Es la regla
 * de `cerrarProyecto`: ante ambigüedad no se adivina.
 *
 * El orden: una coincidencia EXACTA gana sobre las parciales —si no, «REEL 06» nunca se podría
 * nombrar—. Dos homónimas exactas no se distinguen por nombre, así que se piden por `duracion`
 * (segundos, ±0,05), que es como la sesión que lo reportó terminó sabiendo cuál era cuál.
 */
async function unaSecuencia(lista, buscado, duracion) {
  const q = norm(buscado).toLowerCase();
  if (!q) throw new Error("Falta `nombre`: el nombre (o parte) de la secuencia. Se exige objetivo explícito.");
  const nombres = [];
  for (let i = 0; i < lista.length; i++) nombres.push(norm(lista[i].name));
  const exactas = [], parciales = [];
  for (let i = 0; i < lista.length; i++) {
    const n = nombres[i].toLowerCase();
    if (n === q) exactas.push(i); else if (n.indexOf(q) !== -1) parciales.push(i);
  }
  let cand = exactas.length ? exactas : parciales;
  if (!cand.length) throw new Error(`No hay ninguna secuencia que coincida con "${buscado}". Hay: ${nombres.length ? nombres.join(", ") : "ninguna, el proyecto no tiene secuencias"}.`);

  // La duración se lee sólo de las candidatas: son getters baratos, pero no se barre el proyecto.
  const largo = async (i) => {
    try { return Number(aSegundos(await lista[i].getEndTime()).toFixed(2)); } catch (e) { return null; }
  };
  if (typeof duracion === "number") {
    const conLargo = [];
    for (const i of cand) conLargo.push({ i: i, d: await largo(i) });
    const pegan = conLargo.filter((c) => c.d !== null && Math.abs(c.d - duracion) <= 0.05);
    if (pegan.length !== 1) {
      throw new Error(`"${buscado}" con duración ${duracion}s: coinciden ${pegan.length} de ` +
        conLargo.map((c) => `"${nombres[c.i]}" (${c.d === null ? "?" : c.d + "s"})`).join(", ") + ". NO se tocó nada.");
    }
    cand = [pegan[0].i];
  }
  if (cand.length > 1) {
    const desc = [], largos = [];
    for (const i of cand) { const d = await largo(i); largos.push(d); desc.push(`"${nombres[i]}" (${d === null ? "?" : d + "s"})`); }
    /* Dos gemelas —mismo nombre y mismo largo— no se distinguen ni con `duracion`: pedirlo es mandar
       a probar algo que no puede andar. Medido el 2026-09-24 con dos «X Copy» de 2 s. */
    const gemelas = exactas.length > 1 && largos.every((d) => d !== null && Math.abs(d - largos[0]) <= 0.05);
    throw new Error(`"${buscado}" coincide con ${cand.length}${exactas.length > 1 ? " con el MISMO nombre" : ""}: ` +
      desc.join(", ") + ". " +
      (gemelas ? "Tienen además el MISMO largo, así que por acá no se distinguen: la que sobre se borra a mano en Premiere. "
        : exactas.length > 1 ? "Pasá `duracion` para elegir una. " : "Sé más específico (el nombre exacto gana). ") +
      "NO se tocó nada.");
  }
  return { seq: lista[cand[0]], nombres: nombres };
}

/** Borra una secuencia del proyecto, por nombre. */
const MS_TRAS_BORRAR_SECUENCIA = 3000; // cautela, NO un umbral medido: ver el comentario en el cuerpo
async function borrarSecuencia(params) {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("No hay un proyecto abierto en Premiere.");

  const lista = await project.getSequences();
  const { seq: objetivo, nombres } = await unaSecuencia(lista, params.nombre, params.duracion);

  const nombreObjetivo = String(objetivo.name);
  const largo = async (sq) => { try { return Number(aSegundos(await sq.getEndTime()).toFixed(2)); } catch (e) { return null; } };
  const largoObjetivo = await largo(objetivo);
  let excepcion = null;
  try { await project.deleteSequence(objetivo); }
  catch (e) { excepcion = e && e.message ? e.message : String(e); }
  /* UNA ESPERA DESPUÉS DE BORRAR, POR CAUTELA (2026-12-02, un reporte de uso del 29/11). En un proyecto pesado,
     `armarSecuencia` a 0,7 s de este borrado tiró Premiere —heap corrupto en una microtarea de UXP—, y con 5 s entre
     los dos no volvió en cinco temas. NO SE REPRODUJO: en el proyecto de prueba, 80 borrados seguidos de un armado
     pegado, con la borrada activa y sin estarlo, en ~500 transacciones y sin un crash; y ese día hubo cuatro crashes
     más de la misma familia, así que el gatillo no está separado de lo acumulado. Lo que sí es cierto es que este
     verbo era la única escritura que volvía sin ningún espaciado, y por el transporte directo no hay `PAUSA`. Va ACÁ
     y no en la herramienta para que valga por MCP y por `enviar` igual. No agrega transacciones. */
  await new Promise((r) => setTimeout(r, MS_TRAS_BORRAR_SECUENCIA));

  // La prueba es la lista posterior, no que la llamada no tire.
  const despues = await project.getSequences();
  const quedan = [];
  for (let i = 0; i < despues.length; i++) quedan.push(String(despues[i].name));

  /* Y con homónimas, CUÁL: que la cuenta baje en uno no dice cuál se fue, que fue justo el reporte
     —con dos «REEL 05» se llevó la NUEVA—. Se dice el largo de la borrada y el de las que quedan. */
  const homonimas = [];
  for (let i = 0; i < despues.length; i++) {
    if (norm(despues[i].name).toLowerCase() === norm(nombreObjetivo).toLowerCase()) homonimas.push(await largo(despues[i]));
  }
  const fmt = (d) => (d === null ? "?" : d + "s");

  return {
    resumen:
      `"${nombreObjetivo}"${largoObjetivo === null ? "" : ` (${largoObjetivo}s)`}: ${nombres.length} → ${quedan.length} secuencias` +
      (excepcion ? ` · excepción: ${excepcion}` : "") +
      (quedan.length < nombres.length ? "" : " · NO SE BORRÓ") +
      (homonimas.length ? ` · quedan ${homonimas.length} con el mismo nombre: ${homonimas.map(fmt).join(", ")}` : "") +
      ` · quedan: ${quedan.join(", ")}`,
    borrada: quedan.length < nombres.length,
    duracionBorrada: largoObjetivo,
    homonimasQuedan: homonimas,
    quedan: quedan
  };
}

/* ---------- secuencias ---------- */

/**
 * Lista las secuencias del proyecto y opcionalmente cambia la activa.
 *
 * Sin esto el bridge trabaja sobre la que el usuario dejó abierta y no puede
 * moverse — el mismo problema que la selección de clips, un nivel más arriba.
 */
async function secuencias(params) {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("No hay un proyecto abierto en Premiere.");

  const lista = await project.getSequences();
  const nombres = [];
  for (let i = 0; i < lista.length; i++) nombres.push(String(lista[i].name));

  const activaAntes = await project.getActiveSequence();
  const nombreAntes = activaAntes ? String(activaAntes.name) : null;

  let via = null;
  if (typeof params.nombre === "string") {
    // En NFC: un nombre copiado de una ruta viene en NFD (auditoría 2026-10-17, `relectura#18`).
    const bajo = norm(params.nombre).toLowerCase();
    /*
     * La coincidencia EXACTA gana. Con parcial nomás, pedir "M2" agarraba
     * "M2 BACKUP" —que estaba antes en la lista— y se hubiera editado la copia
     * creyendo que era la original. Un backup recién hecho es justo el caso
     * donde dos nombres se parecen.
     */
    let elegida = null;
    for (let i = 0; i < lista.length; i++) {
      if (norm(lista[i].name).toLowerCase() === bajo) { elegida = lista[i]; break; }
    }
    if (!elegida) {
      const parciales = [];
      for (let i = 0; i < lista.length; i++) {
        if (norm(lista[i].name).toLowerCase().indexOf(bajo) !== -1) parciales.push(lista[i]);
      }
      if (parciales.length > 1) {
        throw new Error(
          `"${params.nombre}" coincide con ${parciales.length} secuencias: ` +
          parciales.map((x) => `"${String(x.name)}"`).join(", ") + ". Poné el nombre exacto."
        );
      }
      elegida = parciales[0] || null;
    }
    if (!elegida) {
      throw new Error(`No hay ninguna secuencia que coincida con "${params.nombre}". Hay: ${nombres.length ? nombres.join(", ") : "ninguna, el proyecto no tiene secuencias"}.`);
    }
    // openSequence además la trae al frente en el timeline; setActiveSequence
    // sola puede dejarla activa sin que se vea. Se hacen las dos.
    try { await project.openSequence(elegida); via = "openSequence"; }
    catch (e) { /* seguimos con la otra */ }
    try { await project.setActiveSequence(elegida); via = via ? via + "+setActiveSequence" : "setActiveSequence"; }
    catch (e) { /* ya está */ }
  }

  const activaAhora = await project.getActiveSequence();
  const nombreAhora = activaAhora ? String(activaAhora.name) : null;

  return {
    resumen:
      `${nombres.length} secuencias: ${nombres.join(", ")} · activa: ${nombreAhora || "ninguna"}` +
      (params.nombre && nombreAhora !== nombreAntes ? ` (era ${nombreAntes}, vía ${via})` : "") +
      (params.nombre && nombreAhora === nombreAntes ? " · NO CAMBIÓ" : ""),
    secuencias: nombres,
    activa: nombreAhora,
    activaAntes: nombreAntes,
    cambio: nombreAhora !== nombreAntes,
    via: via
  };
}

/**
 * Renombra UN CLIP DEL TIMELINE, sin tocar el medio del panel.
 *
 * `VideoClipTrackItem` tiene su propio `createSetNameAction`, distinto del de
 * `ProjectItem`: renombrar el medio cambiaría el nombre de TODAS sus instancias,
 * y esto cambia solo la de esta secuencia.
 *
 * Para qué: marcar en el timeline dónde va a ir algo que todavía no existe —un
 * ejercicio, un gráfico— con un Video Transparente que diga "Acá va el Ej 1".
 * Un marcador también sirve, pero no ocupa lugar ni se ve en la pista.
 *
 * Lee el nombre ANTES y DESPUÉS: la API acepta acciones que no aplica.
 */
async function renombrar(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  if (typeof params.nuevo !== "string" || !params.nuevo.trim()) {
    throw new Error("Falta `nuevo`: el nombre que va a tener el clip.");
  }
  const encontrado = await ubicarClip(sequence, params);
  const antes = String(await encontrado.clip.getName());

  let ok = false, error = null;
  try {
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => {
        a.addAction(encontrado.clip.createSetNameAction(params.nuevo));
      }, "renombrar el clip");
    });
  } catch (e) { error = e && e.message ? e.message : String(e); }

  const despues = String(await encontrado.clip.getName());
  const quedo = igualN(despues, params.nuevo);   // en NFC: ver `relectura#21` de la auditoría del 2026-10-17

  return {
    resumen:
      `${encontrado.pista}[${encontrado.indice}]: "${antes}" → "${despues}"` +
      (quedo ? "" : ` · NO QUEDÓ COMO SE PIDIÓ ("${params.nuevo}"), transacción ${ok}` + (error ? ` · ${error}` : "")),
    antes: antes, despues: despues, quedo: quedo,
    pista: encontrado.pista, indice: encontrado.indice
  };
}

/* ---------- el panel de proyecto ---------- */

/**
 * Guarda el proyecto.
 *
 * Devuelve la RUTA además de guardar, y no por prolijidad: el panel no puede
 * leer el disco fuera de su sandbox, así que no tiene forma de comprobar que el
 * archivo cambió. Con la ruta, el servidor —que corre en Node— mira la fecha de
 * modificación y confirma. Sin eso sería un verbo que contesta "ok" sin saber
 * nada, que es justo lo que este bridge no tiene que hacer.
 */
async function guardar() {
  // No necesita secuencia: guardar el proyecto es del proyecto.
  const project = await getProyecto();
  const nombre = String(project.name);
  let ruta = null;
  try { ruta = String(project.path); } catch (e) { ruta = null; }

  let ok = false, error = null;
  try { ok = await project.save(); }
  catch (e) { error = e && e.message ? e.message : String(e); }

  return {
    resumen: `"${nombre}": save() ${error ? "TIRÓ ERROR: " + error : "devolvió " + JSON.stringify(ok)}` +
      (ruta ? ` · ${ruta}` : " · sin ruta (¿proyecto nunca guardado?)"),
    proyecto: nombre,
    ruta: ruta,
    devolvio: ok,
    error: error
  };
}

/**
 * Los hijos de un item, si es carpeta.
 *
 * OJO: `getItems()` vive en FolderItem, NO en ProjectItem. Un bin llega como
 * ProjectItem sin ese método, así que preguntar `typeof item.getItems` da false
 * y sus hijos quedan INVISIBLES. Hay que castearlo primero.
 */
/**
 * El FolderItem de una ruta de bins tipo "Crudos/Entrevistas", creando los que
 * falten. Devuelve el destino.
 *
 * La firma de `createBinAction` no está documentada, así que se enumeran las
 * plausibles y **gana la que hace aparecer el bin al releer los hijos**, no la que
 * no tira excepción. Se cachea la vía para no reenumerar en cada nivel.
 */
let viaCrearBin = null;
async function asegurarBin(project, ruta) {
  const partes = String(ruta).split("/").map((p) => p.trim()).filter(Boolean);
  if (!partes.length) throw new Error("`bin` vacío.");

  let actual = await project.getRootItem();
  for (const nombre of partes) {
    const hijos = (await hijosDe(actual)) || [];
    let encontrado = null;
    for (const h of hijos) {
      /* Nulo-seguro y normalizado (2026-10-18): un null en la lista de un bin volteaba la llamada, y un
         «Música» pedido en la otra forma Unicode creaba un segundo bin (auditoría 2026-10-17). */
      if (!h || !igualN(nombreDeItem(h), nombre)) continue;
      if ((await hijosDe(h)) !== null) { encontrado = h; break; }
    }
    if (encontrado) { actual = encontrado; continue; }

    const padre = ppro.FolderItem.cast(actual);
    if (!padre) throw new Error(`No se pudo castear "${String(actual.name)}" a FolderItem para crear "${nombre}".`);

    /*
     * La acción se crea ADENTRO de `lockedAccess`, no afuera.
     *
     * Creándola afuera, `createBinAction` contesta **"Requires locked access"** —
     * medido el 2026-08-17, y con `(nombre)` solo contesta "Not Enough
     * Parameters", así que la firma son dos argumentos. Es el patrón que ya usan
     * los verbos que andan (`desmarcar` crea sus acciones adentro), y hacerlo al
     * revés falla con un mensaje que suena a problema de permisos del proyecto.
     */
    const formas = [
      ["(nombre, true)", () => padre.createBinAction(nombre, true)],
      ["(nombre, false)", () => padre.createBinAction(nombre, false)],
      ["(nombre)", () => padre.createBinAction(nombre)]
    ];
    const intentos = [];
    const orden = viaCrearBin ? formas.filter((f) => f[0] === viaCrearBin).concat(formas) : formas;
    let creado = null;
    for (const [etiqueta, fn] of orden) {
      try {
        let dentroDelLock = null;
        project.lockedAccess(() => {
          transaccion(project, (a) => {
            const accion = fn();
            dentroDelLock = accion ? "ok" : "devolvió " + describirValor(accion);
            if (accion) a.addAction(accion);
          }, `crear bin ${nombre}`);
        });
        if (dentroDelLock !== "ok") { intentos.push(etiqueta + ": " + dentroDelLock); continue; }
        // La prueba es releer, no que la llamada no tire.
        for (const h of (await hijosDe(actual)) || []) {
          if (h && igualN(nombreDeItem(h), nombre) && (await hijosDe(h)) !== null) { creado = h; break; }
        }
        if (creado) { viaCrearBin = etiqueta; break; }
        intentos.push(etiqueta + ": la transacción pasó y el bin no apareció");
      } catch (e) { intentos.push(etiqueta + ": " + (e && e.message ? e.message : e)); }
    }
    if (!creado) throw new Error(`No se pudo crear el bin "${nombre}" en "${String(actual.name)}". Intentos: ${intentos.join(" | ")}.`);
    actual = creado;
  }
  return actual;
}

/**
 * Mueve items a un bin. Devuelve cuáles entraron de verdad, releyendo el bin.
 *
 * **Una sola transacción para todos**, y eso no es una optimización: una ráfaga
 * de transacciones tira Premiere con SIGSEGV, y está medido que 18 a 200ms lo
 * hacen. Ordenar 29 medios serían 29 transacciones seguidas sin pausa desde
 * adentro del panel, que es justo el patrón que ya costó una edición.
 *
 * El precio es que la firma hay que aprenderla con UN item primero —esta API no
 * documenta `createMoveItemAction`— y recién después se manda el resto junto. Ese
 * primero paga dos transacciones; los otros N-1 van en una.
 */
let viaMover = null;
async function moverABin(project, destino, items) {
  const carpeta = ppro.FolderItem.cast(destino);
  if (!carpeta) throw new Error(`"${String(destino.name)}" no es un bin.`);
  if (!items.length) return { movidos: [], fallidos: [], intentos: [], via: viaMover, transacciones: 0 };

  const intentos = [];
  const accionDe = (it, etiqueta) => {
    if (etiqueta === "destino.createMoveItemAction(item)") return carpeta.createMoveItemAction(it);
    if (etiqueta === "destino.createMoveItemAction(item, destino)") return carpeta.createMoveItemAction(it, carpeta);
    return null;
  };
  const etiquetas = [
    "destino.createMoveItemAction(item)",
    "destino.createMoveItemAction(item, destino)"
  ];
  /*
   * Se cuenta por NOMBRE Y MULTIPLICIDAD, no con un Set.
   *
   * Premiere deja importar el mismo archivo muchas veces, así que los nombres NO
   * son únicos. Con un Set, cuatro items llamados igual entran como uno: se pidió
   * mover 4 copias del _7, quedó una afuera, y el verbo informó "4 de 4 movidos"
   * porque el nombre estaba presente. Es la misma clase de error que el
   * `undefined !== undefined` del catálogo: la guarda no distinguía lo que tenía
   * que distinguir.
   */
  const dentro = async () => {
    const c = new Map();
    for (const h of (await hijosDe(carpeta)) || []) {
      const n = nombreDeItem(h);   // un null en la lista no voltea la cuenta
      if (n === null) continue;
      c.set(n, (c.get(n) || 0) + 1);
    }
    return c;
  };

  /*
   * Los PENDIENTES se calculan primero, y la firma se aprende con uno de ellos.
   *
   * Aprendiéndola con `items[0]` a secas, si ese item YA ESTÁ en el bin el
   * movimiento no cambia nada, la comprobación da falso y el verbo concluye que
   * la firma no sirve: informó "0 de 4 movidos" con 3 ya adentro y 1 por mover.
   * El bug del Set lo venía tapando, porque decía "presente" y pasaba por bueno.
   *
   * Se descuentan por multiplicidad: si el bin ya tiene 3 copias del _7 y se
   * piden 4, falta mover UNA, no ninguna.
   */
  let transacciones = 0;
  const yaEstaInicial = await dentro();
  const cupoInicial = new Map(yaEstaInicial);
  const pendientes = [];
  for (const i of items) {
    const n = String(i.name);
    const q = cupoInicial.get(n) || 0;
    if (q > 0) cupoInicial.set(n, q - 1);
    else pendientes.push(i);
  }
  if (!pendientes.length) {
    const final0 = await dentro();
    const restante0 = new Map(final0);
    const movidos0 = [];
    for (const it of items) {
      const n = String(it.name);
      const q = restante0.get(n) || 0;
      if (q > 0) { restante0.set(n, q - 1); movidos0.push(n); }
    }
    return { movidos: movidos0, fallidos: [], intentos: ["ya estaban todos en el bin"], via: viaMover, transacciones: 0, yaEstaban: movidos0.length };
  }
  if (!viaMover) {
    const primero = pendientes[0];
    const antes = await dentro();
    for (const etiqueta of etiquetas) {
      try {
        // Igual que con createBinAction: la acción se crea ADENTRO del lock, o
        // contesta "Requires locked access".
        let estado = null;
        project.lockedAccess(() => {
          transaccion(project, (a) => {
            const accion = accionDe(primero, etiqueta);
            estado = accion ? "ok" : "devolvió " + describirValor(accion);
            if (accion) a.addAction(accion);
          }, "mover al bin");
        });
        transacciones++;
        if (estado !== "ok") { intentos.push(etiqueta + ": " + estado); continue; }
        const ahora = await dentro();
        const n0 = String(primero.name);
        if ((ahora.get(n0) || 0) > (antes.get(n0) || 0)) { viaMover = etiqueta; break; }
        intentos.push(etiqueta + ": la transacción pasó y no quedó en el bin");
      } catch (e) { intentos.push(etiqueta + ": " + (e && e.message ? e.message : e)); }
    }
    if (!viaMover) {
      return { movidos: [], fallidos: items.map((i) => String(i.name)), intentos, via: null, transacciones };
    }
  }

  // 2) El resto, TODOS en una transacción. Se relee por si el aprendizaje ya movió uno.
  const yaEsta = await dentro();
  const cupo = new Map(yaEsta);
  const restantes = [];
  for (const i of items) {
    const n = String(i.name);
    const q = cupo.get(n) || 0;
    if (q > 0) cupo.set(n, q - 1);
    else restantes.push(i);
  }
  if (restantes.length) {
    try {
      project.lockedAccess(() => {
        transaccion(project, (a) => {
          for (const it of restantes) {
            const accion = accionDe(it, viaMover);
            if (accion) a.addAction(accion);
          }
        }, `mover ${restantes.length} al bin`);
      });
      transacciones++;
    } catch (e) { intentos.push("la tanda: " + (e && e.message ? e.message : e)); }
  }

  const final = await dentro();
  const restante = new Map(final);
  const movidos = [], fallidos = [];
  for (const it of items) {
    const n = String(it.name);
    const q = restante.get(n) || 0;
    if (q > 0) { restante.set(n, q - 1); movidos.push(n); } else fallidos.push(n);
  }
  // `movidos` es lo que QUEDÓ adentro; `yaAdentro`, cuántos de ésos no hubo que mover. Sin el segundo, `bins`
  // decía «movidos 3 de 3» con dos que ya estaban (2026-11-19).
  return { movidos, fallidos, intentos, via: viaMover, transacciones, yaAdentro: items.length - pendientes.length };
}

/**
 * El nombre de un item del panel, o null si no se puede leer.
 *
 * `importar` se cayo con "Cannot read properties of null (reading 'name')" sobre un proyecto de
 * 318 medios en 4 bins, y la tanda entera rebo­to sin colocar nada —que es lo correcto, pero el
 * trabajo quedo parado—. La causa: los tres recorridos de bins hacian `String(hijos[i].name)` a
 * secas, y un item nulo en la lista voltea la llamada.
 *
 * Que la API devuelva un hueco en una lista no esta documentado y no se pudo reproducir; lo que
 * si se puede es no morirse por eso. **Y los salteados se CUENTAN y se informan**: un recorrido
 * que se come items en silencio contesta "no esta" sobre algo que si estaba, que es el falso
 * negativo que este archivo ya pago con las transiciones, los muteados y los efectos del master.
 */
function nombreDeItem(it) {
  if (!it) return null;
  try {
    const n = it.name;
    return (n === undefined || n === null) ? null : String(n);
  } catch (e) { return null; }
}

async function hijosDe(item) {
  if (item && typeof item.getItems === "function") {
    try { return await item.getItems(); } catch (e) { return null; }
  }
  let carpeta = null;
  try { carpeta = ppro.FolderItem.cast(item); } catch (e) { carpeta = null; }
  if (carpeta && typeof carpeta.getItems === "function") {
    try { return await carpeta.getItems(); } catch (e) { return null; }
  }
  return null;
}

/**
 * Lo que hay en el panel de proyecto, recorriendo los bins.
 *
 * El tope de profundidad no es paranoia de más: el cast a carpeta puede
 * "funcionar" sobre algo que no lo es y devolverse a sí mismo, y ahí el
 * recorrido no termina nunca.
 */
async function medios(params) {
  // No necesita secuencia: el panel de proyecto existe igual en un proyecto vacío.
  const project = await getProyecto();
  const raiz = await project.getRootItem();

  const busca = typeof params.buscar === "string" ? norm(params.buscar).toLowerCase() : null;
  const encontrados = [];
  let saltados = 0;

  async function recorrer(item, ruta, profundidad) {
    if (profundidad > 8) return;
    const hijos = await hijosDe(item);
    if (!hijos) return;
    for (let i = 0; i < hijos.length; i++) {
      const nombre = nombreDeItem(hijos[i]);
      if (nombre === null) { saltados++; continue; }
      const subHijos = await hijosDe(hijos[i]);
      const esCarpeta = subHijos !== null;
      if (!esCarpeta && (!busca || norm(nombre).toLowerCase().indexOf(busca) !== -1)) {
        // Se guarda el item vivo para poder pedirle la ruta después, sin volver a recorrer.
        encontrados.push({ nombre: nombre, bin: ruta || "(raíz)", item: hijos[i] });
      }
      if (esCarpeta) await recorrer(hijos[i], ruta ? ruta + "/" + nombre : nombre, profundidad + 1);
    }
  }

  await recorrer(raiz, "", 0);

  const TOPE = 60;
  const recortada = encontrados.slice(0, TOPE);

  /*
   * La RUTA en disco, sólo para los que se devuelven.
   *
   * `getMediaFilePath` vive en ClipProjectItem y hay que castear, como con
   * FolderItem para los bins. Se pide únicamente para la tanda recortada —no para
   * los 137 del proyecto— porque es una llamada por medio: buscando uno son dos
   * llamadas, y recorrer todo serían doscientas en ráfaga, que es el patrón que ya
   * tiró Premiere (ver CLAUDE.md).
   *
   * Existe porque sin esto ubicar el archivo de un medio salía por `mdfind`, y un
   * `find` sobre /Volumes se comió un timeout de 180s el 2026-08-19.
   */
  for (let i = 0; i < recortada.length; i++) {
    const original = encontrados[i] && encontrados[i].item;
    if (!original) continue;
    try {
      const ci = ppro.ClipProjectItem.cast(original);
      recortada[i].ruta = ci ? String(await ci.getMediaFilePath()) : null;
    } catch (e) { recortada[i].ruta = null; }
    // Y se SACA el objeto vivo: `recortada` se serializa en la respuesta, y un
    // objeto de UXP ahí adentro la rompe o la llena de basura.
    delete recortada[i].item;
  }
  return {
    resumen:
      `${encontrados.length} medios` + (busca ? ` con "${params.buscar}"` : " en el proyecto") +
      (encontrados.length > TOPE ? ` · se muestran los primeros ${TOPE}, filtrá con "buscar"` : "") +
      (recortada.length ? " · " + recortada.map((m) => `"${m.nombre}"`).join(", ") : "") +
      (saltados ? ` · OJO: ${saltados} item(s) no se pudieron leer y se saltearon` : ""),
    total: encontrados.length,
    saltados: saltados,
    medios: recortada
  };
}

/**
 * Pone un medio del proyecto en el timeline, pisando lo que haya.
 *
 * Overwrite y no insert a propósito: insertar CORRE todo lo que está a la
 * derecha, y desde el bridge eso es un cambio grande y difícil de ver. Pisar
 * está acotado a la zona donde se pone.
 *
 * El cuarto argumento es la pista de audio. **-1 NO la deja afuera**: cae en A1 y PISA
 * lo que haya. Lo decia al reves hasta el 2026-09-10, y el hallazgo que lo encontro citaba
 * justamente esta linea. Por eso `pistaAudio` ahora tiene PISO y rebota con 0 o menos.
 */
async function insertar(params) {
  const { project, sequence } = await getProyectoYSecuencia();

  const nombre = String(params.medio || "");
  if (!nombre) throw new Error("Falta `medio`: el nombre del item del proyecto que se quiere poner.");

  /* El medio lo elige `buscarMedio`, como en los demás verbos (2026-11-16). `insertar` tenía su propia
     búsqueda, que se quedaba con el PRIMERO que contenía el texto en el orden del panel: con «X v2» antes
     que «X», pedir «X» ponía la v2. Ahora el exacto gana, y un parcial que engancha más de uno rebota. */
  const item = await buscarMedio(project, nombre);

  /*
   * `pistaDeVideo` y no un `typeof === "number"`: la versión vieja aceptaba
   * "V2", el typeof no daba "number", y **caía al default V1 sin decir nada**.
   * Insertando una capa de ajuste sobre V2 eso la ponía en V1 y le pisaba cinco
   * segundos al clip de abajo, informando "quedó arrancando en 0s" como si todo
   * hubiera salido bien.
   *
   * Era el único verbo de pista que no usaba el resolver común, y por eso era el
   * único donde una etiqueta válida en todos lados fallaba en silencio.
   */
  const { pistaIndex: pista } = pistaDeVideo(params.pista, "insertar");
  const total = await sequence.getVideoTrackCount();
  if (pista < 0 || pista >= total) {
    throw new Error(`La secuencia "${sequence.name}" tiene ${total} pistas de video (V1 a V${total}); se pidió V${pista + 1}.`);
  }

  const segundos = typeof params.segundos === "number"
    ? params.segundos
    : aSegundos(await sequence.getPlayerPosition());

  const track = await sequence.getVideoTrack(pista);
  const itemsAntes = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
  const antes = itemsAntes.length;
  /*
   * QUE HABIA EXACTAMENTE EN ESE SEGUNDO, antes de escribir.
   *
   * El conteo solo no alcanza: un overwrite que cae JUSTO encima de un clip existente
   * lo reemplaza y la pista no crece, asi que juzgar por el conteo daria "NO SE PUSO
   * NADA" sobre una insercion que si ocurrio — el falso negativo que este verbo ya
   * pago una vez con el .wav del tema. Con el nombre de antes se distinguen los dos
   * casos: si en ese punto ahora hay OTRO nombre, entro aunque el conteo no se mueva.
   */
  let nombreAntesEnPunto = null;
  for (let i = 0; i < itemsAntes.length; i++) {
    const sA = aSegundos(await itemsAntes[i].getStartTime());
    if (Math.abs(sA - (typeof params.segundos === "number" ? params.segundos
        : aSegundos(await sequence.getPlayerPosition()))) < 0.05) {
      nombreAntesEnPunto = String(await itemsAntes[i].getName());
      break;
    }
  }
  const totalAntes = await contarItems(sequence);

  /*
   * LA PISTA DE AUDIO SE MIRA TAMBIÉN, y por un bug medido: insertando el .wav del tema,
   * el verbo contestó "NO SE PUSO NADA" y el archivo SÍ había entrado en A1. Contaba sólo
   * la pista de VIDEO, y un medio sin video no pone nada ahí.
   *
   * Es el contador ciego de `cortesDeEscena` en otro verbo: mira en el lugar equivocado y
   * declara un fracaso que no ocurrió. Ahí el falso negativo hizo repetir la operación
   * cuatro veces; acá, creerle habría hecho insertar el tema de nuevo y duplicarlo.
   */
  /*
   * `sinAudio` (2026-11-16, un reporte de uso del 6/11): un .mp4 con AAC puesto encima de un plano dejó su audio en la
   * pista espejo, y hubo que sacarlo con cuatro `borrar` contra el tope de 5 por minuto. Es lo de las capas de
   * `armarSecuencia`, con la MISMA función: el audio se pega en el sumidero —la pista después de la última con
   * algo, para no pisar nada— y se saca en una transacción. El tope de borrados se mira ANTES de pegar: con el
   * video adentro y el sacado rebotado quedaría peor que sin hacer nada.
   */
  if (params.sinAudio !== undefined && typeof params.sinAudio !== "boolean") {
    throw new Error(`\`sinAudio: ${JSON.stringify(params.sinAudio)}\`: es true o false. NO se insertó nada.`);
  }
  const sinAudio = params.sinAudio === true;
  if (sinAudio && typeof params.pistaAudio === "number") {
    throw new Error("`sinAudio` y `pistaAudio` juntos: con `sinAudio` el audio va a una pista propia, después de todas, y se saca; " +
      "puesto en otra PISARÍA lo que hubiera ahí antes de sacarlo. NO se insertó nada.");
  }
  let sumideroIns = null;
  if (sinAudio) {
    const pb = borradoPermitido();
    if (!pb.ok) {
      throw new Error(`\`sinAudio\` saca el audio con un borrado, y ya van ${BORRAR_TOPE} en ${BORRAR_VENTANA_MS / 1000}s (el tope de \`borrar\`): ` +
        `probá de nuevo en ${pb.libreEn}s. NO se insertó nada.`);
    }
    sumideroIns = { inicio: await inicioDelSumidero(sequence) };
  }
  const pistaAudio = sinAudio ? sumideroIns.inicio : (typeof params.pistaAudio === "number" ? params.pistaAudio - 1 : pista);
  /*
   * PISO, no techo. `pistaAudio: 0` daba -1 y el -1 se mandaba igual a
   * `createOverwriteItemAction`, que cae SIEMPRE en A1 y PISA lo que haya —el
   * overwrite no solapa, borra— mientras el resumen decia "A0 fuera de rango",
   * que se lee como "no escribi nada". Medido el 2026-09-10: con `pistaAudio: 0`
   * el audio aparecio en A1. En un proyecto real ahi vive el TEMA.
   *
   * El techo NO se valida a proposito: pedir una pista que no existe la CREA, y
   * eso esta medido y se usa (ver CLAUDE.md, "Pedir una pista de audio que NO
   * EXISTE la CREA"). Rechazar eso romperia un flujo que anda.
   */
  if (typeof params.pistaAudio === "number" && params.pistaAudio < 1) {
    throw new Error(
      `\`pistaAudio\` se cuenta desde 1 (A1 es 1), y vino ${params.pistaAudio}. ` +
      `Con 0 el indice interno queda en -1, que NO deja el audio afuera: lo tira en A1 PISANDO ` +
      `lo que haya. Si no querias audio, pasa sinAudio: true.`
    );
  }
  const cuantasA = await sequence.getAudioTrackCount();
  const trackA = (pistaAudio >= 0 && pistaAudio < cuantasA) ? await sequence.getAudioTrack(pistaAudio) : null;
  const itemsAntesA = trackA ? await trackA.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : null;
  let antesA = itemsAntesA ? itemsAntesA.length : null;
  /*
   * Y QUE HABIA EN ESE SEGUNDO EN LA PISTA DE AUDIO, por el mismo motivo que en la de video.
   *
   * El testigo del overwrite exacto se habia escrito SOLO para video. Un medio SIN video que
   * pisa exacto a otro audio del mismo largo no hace crecer ninguna pista, y el verbo
   * contestaba "NO SE PUSO NADA, ni en video ni en audio" con el clip nuevo adentro. Medido el
   * 2026-09-22 reemplazando la musica del evento, dos veces seguidas. Es el falso negativo del
   * .wav del tema que vuelve por la pista que el arreglo anterior no cubrio.
   */
  let nombreAntesEnPuntoA = null;
  for (let i = 0; itemsAntesA && i < itemsAntesA.length; i++) {
    if (Math.abs(aSegundos(await itemsAntesA[i].getStartTime()) - segundos) < 0.05) {
      nombreAntesEnPuntoA = String(await itemsAntesA[i].getName());
      break;
    }
  }

  /*
   * LA ENTRADA DEL MEDIO, para releerla en el clip puesto (2026-10-29, un reporte de uso): Premiere la BAJA a la
   * grilla de la secuencia al pegar, y `entro` no lo ve. Es la trampa de `ticksAlCuadro`, que `armarSecuencia`
   * y `colocarLote` esquivan redondeando; acá el in/out lo puso otro, así que no se toca: se relee y se dice.
   * Lecturas, ninguna transacción.
   */
  let inMedio = null, tpfIns = null;
  try { const ci = ppro.ClipProjectItem.cast(item); inMedio = ci ? await leerInOut(ci) : null; } catch (e) { inMedio = null; }
  try { tpfIns = Number(await sequence.getTimebase()); } catch (e) { tpfIns = null; }

  const editor = ppro.SequenceEditor.getEditor(sequence);
  let ok = false;
  let excepcion = null;
  try {
    project.lockedAccess(() => {
      ok = transaccion(project, (acciones) => {
        /* El 4º argumento es la PISTA DE AUDIO, y con -1 cae siempre en A1.
         * Insertando en V3 el audio se iba a A1 y PISABA lo que hubiera ahí,
         * porque el overwrite no solapa: borra. Espeja el video salvo que se
         * pida otra. */
        acciones.addAction(editor.createOverwriteItemAction(item, aTick(segundos), pista, pistaAudio));
      }, `poner ${String(item.name)} en V${pista + 1}`);
    });
  } catch (e) {
    excepcion = e && e.message ? e.message : String(e);
  }

  // Contar antes y después: la transacción puede decir que sí y no poner nada.
  /*
   * EL PUESTO ES DEL MISMO MEDIO, no cualquier clip que arranque en ese segundo (2026-10-18). Un medio sin
   * video pedido sobre el punto donde arrancaba una PNG ajena en V tomaba a la PNG por el puesto: el resumen
   * decía «es el que YA ESTABA, la inserción no entró» con `entro: true` por el audio (auditoría
   * 2026-10-17). Es `clipDelMedio`, la regla del 2026-10-08, que había llegado a `colocarLote` y no acá.
   */
  const nombreMedio = String(item.name);
  const delMedio = async (it) => { try { return igualN(String((await it.getProjectItem()).name), nombreMedio); } catch (e) { return false; } };
  const track2 = await sequence.getVideoTrack(pista);
  const items = await track2.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
  const puesto = [];
  let clipPuesto = null;   // el objeto de la API, para releer su entrada; no va en la respuesta
  for (let i = 0; i < items.length; i++) {
    if (!items[i]) continue;
    const s = aSegundos(await items[i].getStartTime());
    if (Math.abs(s - segundos) < 0.05 && await delMedio(items[i])) {
      puesto.push({ nombre: String(await items[i].getName()), desde: Number(s.toFixed(3)) });
      if (!clipPuesto) clipPuesto = items[i];
    }
  }

  /*
   * El AUDIO que vino de arrastre. Un medio con audio pone también sus pistas de
   * audio, y el cuarto argumento en -1 NO lo suprime —no sé qué significa
   * exactamente, y prefiero decirlo a inventarlo—. Se informa porque el usuario
   * tiene que saber que apareció algo que no pidió: `borrar` después se lo lleva
   * junto con el video, pero solo si sabe que está.
   */
  const totalDespues = await contarItems(sequence);
  const audioPuesto = totalDespues.audio - totalAntes.audio;

  /* Y en la pista de audio pedida, releída: si el medio no tenía video, esto es lo ÚNICO
   * que prueba que la inserción ocurrió. */
  let despuesA = null;
  const puestoA = [];
  if (trackA) {
    const trackA2 = await sequence.getAudioTrack(pistaAudio);
    const itemsA = await trackA2.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    despuesA = itemsA.length;
    for (let i = 0; i < itemsA.length; i++) {
      if (!itemsA[i]) continue;
      const s2 = aSegundos(await itemsA[i].getStartTime());
      if (Math.abs(s2 - segundos) < 0.05 && await delMedio(itemsA[i])) {
        puestoA.push({ nombre: String(await itemsA[i].getName()), desde: Number(s2.toFixed(3)) });
        if (!clipPuesto) clipPuesto = itemsA[i];   // un medio sin video: su clip es el de audio
      }
    }
  }
  /*
   * LA PISTA DE AUDIO PEDIDA NO EXISTIA. El overwrite no la rebota: Premiere agrega UNA al final
   * y mete el audio ahi, asi que pidiendo A9 con seis el audio cae en A7 (medido el 2026-08-29).
   * El resumen decia "A9 fuera de rango (hay 6)", que se lee como un rechazo, y al audio de A7 lo
   * atribuia a "el medio los trae". Se relee el conteo y se busca el clip en las pistas NUEVAS,
   * para decir donde cayo; y si no es la pedida, decirlo tambien.
   */
  let pistaAudioReal = trackA && puestoA.length ? pistaAudio : null;
  let creadasA = 0;
  if (!trackA) {
    const cuantasADespues = await sequence.getAudioTrackCount();
    creadasA = Math.max(0, cuantasADespues - cuantasA);
    for (let t = cuantasA; t < cuantasADespues && pistaAudioReal === null; t++) {
      const itemsN = await (await sequence.getAudioTrack(t)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      for (let i = 0; i < itemsN.length; i++) {
        const s3 = aSegundos(await itemsN[i].getStartTime());
        if (Math.abs(s3 - segundos) < 0.05) {
          pistaAudioReal = t;
          antesA = 0;   // la pista no existia: tenia cero clips
          despuesA = itemsN.length;
          puestoA.push({ nombre: String(await itemsN[i].getName()), desde: Number(s3.toFixed(3)) });
          break;
        }
      }
    }
  }
  /*
   * LOS OTROS STREAMS de un medio multicanal (2026-10-18): el 1 cae en la pista pedida y los demás en las
   * SIGUIENTES, donde el overwrite PISA lo que haya —medido con el medio de `cortar`—. El aviso se apagaba
   * justo cuando el 1 entraba en la pedida (auditoría 2026-10-17). Se buscan los clips de ESTE medio que
   * arrancan en ese segundo en las otras pistas de audio, y se nombran.
   */
  const otrasPistasA = [];
  if (audioPuesto !== 0 || puestoA.length) {
    const cuantasAhora = await sequence.getAudioTrackCount();
    for (let t = 0; t < cuantasAhora; t++) {
      if (t === (pistaAudioReal !== null ? pistaAudioReal : pistaAudio)) continue;
      const trk = await sequence.getAudioTrack(t);
      if (!trk) continue;
      const its = await trk.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      for (let i = 0; i < its.length; i++) {
        if (!its[i]) continue;
        if (Math.abs(aSegundos(await its[i].getStartTime()) - segundos) < 0.05 && await delMedio(its[i])) { otrasPistasA.push("A" + (t + 1)); break; }
      }
    }
  }
  const etqPedida = "A" + (pistaAudio + 1);
  const etqA = "A" + ((pistaAudioReal !== null ? pistaAudioReal : pistaAudio) + 1);
  /* "No se puso nada" ahora exige que NO haya entrado ni en video ni en audio. */
  /*
   * `entro` SALE DEL CONTEO, no de "hay un clip en ese segundo".
   *
   * La version vieja miraba solo la lista de DESPUES y contaba como recien puesto
   * cualquier clip que arrancara en `segundos`, sin lista previa ni comparacion de
   * nombre. Con la insercion FALLADA y un clip viejo en ese punto informaba exito:
   * `colocar_sincro.js` valida con /quedo/, pasaba, y seguia recortando y moviendo
   * el clip VIEJO del usuario creyendo que editaba el que acababa de poner.
   *
   * El conteo ya estaba leido —`antes` y `antesA`— asi que esto no agrega ni una
   * llamada a la API: es el testigo barato que pide CLAUDE.md.
   */
  const crecioV = items.length > antes;
  const crecioA = despuesA !== null && antesA !== null && despuesA > antesA;
  /* Cambio de inquilino: mismo conteo, otro clip en ese segundo. Es el caso del
     overwrite exacto, que entra sin mover el conteo. */
  const cambioEnPunto = puesto.length > 0 && puesto[0].nombre !== nombreAntesEnPunto;
  /* Lo mismo en la pista de AUDIO: es lo unico que ve el overwrite exacto de un medio sin
     video. Con el MISMO nombre antes y despues no cuenta: seria el que ya estaba. */
  const cambioEnPuntoA = puestoA.length > 0 && puestoA[0].nombre !== nombreAntesEnPuntoA;
  const entro = crecioV || crecioA || audioPuesto > 0 || cambioEnPunto || cambioEnPuntoA;
  const nadaEnNingunLado = !entro;
  /* En TICKS. A 1x, que es como entra todo overwrite, la entrada del clip es de fuente. */
  let entradaBajada = null, largoCambiado = null;
  if (entro && inMedio && clipPuesto) {
    try {
      const t = await ticksDe(clipPuesto);
      entradaBajada = entradaBajadaDe(Number(inMedio.entrada.ticks), t.i, tpfIns);
      largoCambiado = largoCambiadoDe(Number(inMedio.salida.ticks) - Number(inMedio.entrada.ticks), t.e - t.s, tpfIns);
    } catch (e) { entradaBajada = null; largoCambiado = null; }
  }
  /* Fantasma: hay un clip en ese segundo, pero es EL MISMO que ya estaba y nada crecio. */
  const fantasma = puesto.length > 0 && !crecioV && !cambioEnPunto;
  /* El fantasma de AUDIO sólo se avisa cuando no hay video en juego: con video, el aviso de
     arriba ya lo dice, y dos avisos del mismo hecho se leen como dos problemas. */
  const fantasmaA = !puesto.length && puestoA.length > 0 && !crecioA && !cambioEnPuntoA && !(audioPuesto > 0);

  /* El sacado del audio, después de saber que el VIDEO entró: es la segunda transacción, espaciada. */
  let audioSacado = null, notaSinAudio = "";
  if (sinAudio && entro) {
    if (!puesto.length || !clipPuesto) {
      notaSinAudio = ` · OJO: pediste \`sinAudio\` y el medio no puso video: su audio quedó en ${etqA}, SIN sacar (no quedaría nada)`;
    } else {
      await esperarEntreTx();
      const tt = await tiemposDe(clipPuesto);
      audioSacado = await sacarAudioDelSumidero(project, sequence, editor,
        [{ capa: 1, item: clipPuesto, medio: nombreMedio, en: tt.desde, hasta: tt.hasta, pista: "V" + (pista + 1) }], sumideroIns);
      notaSinAudio = ` · SIN AUDIO: se pegó en ${audioSacado.pistas || etqA} y se sacó (${audioSacado.pedidos} clip(s)); esa(s) pista(s) quedan, vacías` +
        (audioSacado.quedan ? ` · OJO: QUEDAN ${audioSacado.quedan} clip(s) del medio ahí, sonando: releé con clips` : "") +
        (audioSacado.videoRoto.length ? " · OJO: el VIDEO no quedó entero" : "") +
        (audioSacado.dudosas.length ? ` · OJO: audio SIN SACAR, no se puede atribuir sin adivinar: ${audioSacado.dudosas.join(" | ").replace(/capa 1: /g, "")}` : "") +
        (audioSacado.rescatados.length ? " · el audio se emparejó por donde se puso: el video quedó con otro largo" : "") +
        (audioSacado.sinEncontrar.length ? ` · OJO: AUDIO SIN SACAR, SONANDO: ${audioSacado.sinEncontrar.join(" | ").replace(/capa 1 /g, "")}` : "") +
        (audioSacado.sinSocio.length ? " · no había audio que sacar" : "") +
        (audioSacado.fuera ? ` · ${audioSacado.fuera} socio(s) en otras pistas, que NO se tocaron` : "") +
        (audioSacado.seleccionVaciada === false ? " · OJO: la selección NO quedó vacía: deseleccioná (Cmd+Shift+A) antes de editar ahí" : "") +
        (audioSacado.error ? ` · OJO: ${audioSacado.error} — el audio PUEDE SEGUIR AHÍ` : "") +
        " · son 2 Cmd+Z: el sacado y el pegado";
    }
  }

  return {
    resumen:
      `"${String(item.name)}" a los ${segundos.toFixed(2)}s · V${pista + 1}: ${antes} → ${items.length}` +
      notaSinAudio +
      (audioSacado ? "" : trackA
        ? ` · ${etqA}: ${antesA} → ${despuesA}`
        : pistaAudioReal !== null
          ? ` · ${etqPedida} no existía (había ${cuantasA}): Premiere creó ${etqA} y el audio quedó ahí` +
            (pistaAudioReal !== pistaAudio ? `, NO en ${etqPedida}` : "")
          : creadasA > 0
            ? ` · ${etqPedida} no existía (había ${cuantasA}): Premiere creó ${creadasA} pista(s) de audio y en ninguna hay un clip en ese segundo`
            : ` · ${etqPedida} no existe (hay ${cuantasA}) y no se creó ninguna`) +
      (excepcion ? ` · excepción: ${excepcion}` : "") +
      (puesto.length ? ` · quedó en V${pista + 1} "${puesto[0].nombre}" arrancando en ${puesto[0].desde}s` : "") +
      (puestoA.length && !audioSacado ? ` · y en ${etqA} arrancando en ${puestoA[0].desde}s` : "") +
      (!puesto.length && puestoA.length
        ? " · en V" + (pista + 1) + " NO puso nada, que es lo esperable si el medio no tiene video"
        : "") +
      (fantasma
        ? ` · OJO: hay un clip en ese segundo pero V${pista + 1} NO crecio (${antes} → ${items.length}): ` +
          `es el que YA ESTABA, la insercion no entro. NO lo edites creyendo que es el nuevo`
        : "") +
      /* "PISO" y no "PISO EXACTO": el mismo conteo sale tambien cuando el nuevo es MAS LARGO y
         tapa al viejo entero —medido el 2026-09-22, un medio de 39s sobre un clip de 5s—. Y si
         el conteo BAJA, el overwrite se llevo mas de un clip: eso se dice, porque decir "el
         conteo no se mueve" ahi seria mentir sobre lo que se borro. */
      (cambioEnPuntoA && !crecioA
        ? (nombreAntesEnPuntoA !== null
          ? ` · en ${etqA} PISO a "${nombreAntesEnPuntoA}"` +
            (despuesA < antesA
              ? ` y se llevo ${antesA - despuesA} clip(s) mas ENTEROS (${etqA}: ${antesA} → ${despuesA}): el overwrite borra lo que tapa`
              : ` (lo tapa entero: el conteo no se mueve, es un reemplazo)`)
          : ` · en ${etqA} el conteo no crecio pero ahora arranca "${puestoA[0].nombre}" en ese segundo: piso lo que cubria`)
        : "") +
      /* La conclusion tiene que ser la MISMA que la del cierre: `colocar_fragmentos.js` decide por
         el "NO SE PUSO NADA" de abajo, y un aviso que diga "no se sabe" al lado de uno que dice
         "no entro" se lee como dos veredictos. */
      (fantasmaA
        ? ` · OJO: en ${etqA} hay un clip en ese segundo, pero es "${puestoA[0].nombre}", el MISMO que ` +
          `ya estaba, y ${etqA} NO crecio (${antesA} → ${despuesA}): no se distingue de una insercion ` +
          `que no entro, asi que se da por NO puesta. NO lo edites creyendo que es el nuevo`
        : "") +
      (nadaEnNingunLado ? " · NO SE PUSO NADA, ni en video ni en audio" : "") +
      (entradaBajada
        ? ` · OJO: la entrada del medio es ${entradaBajada.delMedio} s y el clip quedó en ${entradaBajada.quedo}: ` +
          `Premiere la BAJÓ ${entradaBajada.cuadros} de cuadro, a la grilla de la secuencia. Para que entre exacto, ` +
          `la entrada del medio en ${entradaBajada.cercana} (el cuadro más cercano)`
        : "") +
      (largoCambiado
        ? ` · OJO: el clip dura ${largoCambiado.quedo} s y el medio ${largoCambiado.delMedio}: ` +
          `${Math.abs(largoCambiado.cuadros)} de cuadro ${largoCambiado.cuadros < 0 ? "menos" : "más"}, ` +
          `porque Premiere llevó los bordes a la grilla de la secuencia`
        : "") +
      (otrasPistasA.length && !audioSacado
        ? ` · y el medio trae más streams: cayeron también en ${otrasPistasA.join(", ")}, donde el overwrite PISA lo que hubiera`
        : audioPuesto > 0 && !puestoA.length
          ? ` · y aparecieron ${audioPuesto} clip(s) de audio en otra pista: el medio los trae`
          : ""),
    medio: String(item.name),
    pista: pista + 1,
    segundos: segundos,
    clipsAntes: antes,
    clipsDespues: items.length,
    pistaAudio: pistaAudio + 1,
    /* Donde quedo el audio: distinta de `pistaAudio` cuando la pedida no existia y Premiere
       creo otra al final. `null` si no hay un clip en ese segundo ni en la pedida ni en una
       creada: un medio sin audio, o una insercion que no entro. */
    pistaAudioReal: pistaAudioReal !== null ? pistaAudioReal + 1 : null,
    pistasAudioCreadas: creadasA,
    clipsAudioAntes: antesA,
    clipsAudioDespues: despuesA,
    audioPuesto: audioPuesto,
    otrasPistasAudio: otrasPistasA,
    puesto: puesto,
    puestoAudio: puestoA,
    entro: entro,
    audioSacado: audioSacado,
    entradaBajada: entradaBajada,
    largoCambiado: largoCambiado,
    crecioVideo: crecioV,
    crecioAudio: crecioA,
    fantasma: fantasma,
    fantasmaAudio: fantasmaA,
    nombreAntesEnPunto: nombreAntesEnPunto,
    nombreAntesEnPuntoAudio: nombreAntesEnPuntoA,
    transaccion: ok,
    excepcion: excepcion
  };
}

/**
 * Los items VINCULADOS a uno dado: el audio de un video, o al revés.
 *
 * La API NO expone el vínculo —el TrackItem no tiene ningún getLinkedItems— así
 * que se deduce: mismo medio de origen y mismo rango de tiempo. Es una
 * heurística, pero es la que se corresponde con lo que Premiere llama vinculado.
 *
 * Hace falta porque borrar sin esto deja el audio huérfano, que es exactamente
 * lo que pasó. Y `addItem(clip, true)` NO los incluye: probado, el segundo
 * argumento es otra cosa.
 */
/*
 * El vínculo se DEDUCE —la API no lo expone— por medio de origen y rango
 * iguales. Pero eso solo no alcanza, y el 2026-08-16 se midió por qué:
 *
 * Dos clips de VIDEO del mismo medio, en pistas distintas, que arrancan y
 * terminan en el mismo frame, se emparejaban entre sí. Y un par así no es un
 * vínculo: en Premiere un grupo vinculado es siempre video + audio.
 *
 * Lo que producía, reproducido en el proyecto de prueba: pedir que un clip de
 * V4 durara 3s le mandaba el MISMO `salida` de fuente al de V3, que arrancaba
 * 5 segundos antes en el material — así que uno quedaba en 5s y el otro en 10s.
 * Y no se podía ni armar el caso, porque el falso vínculo propagaba también
 * `entrada` y `desde`.
 *
 * En el proyecto real ya había pasado: recortando un marcador en V3, `editar`
 * se llevó puesto un Transparent Video del usuario en V1. Esa vez el resultado
 * dio bien de casualidad, porque los dos tenían la misma entrada.
 *
 * Por eso ahora se exige que el socio sea del OTRO tipo.
 *
 * El tipo se decide por LA PISTA donde está el clip, no por `getMediaType()`.
 * Se probó con el getter primero y salió al revés: los valores de
 * `Constants.MediaType` (ANY, AUDIO, DATA, VIDEO) NO son primitivos, son
 * objetos, así que compararlos como texto da "[object Object]" y no matchea
 * nada. La pista es un dato inequívoco y se recorre igual.
 */
/*
 * LOS SOCIOS DEL OTRO TIPO DE VARIOS CLIPS, en UNA pasada por las pistas (2026-09-24).
 *
 * El vínculo la API no lo expone: se deduce por el mismo medio con el mismo inicio y el mismo fin
 * en ticks, la regla de `buscarVinculados`. Pero `desactivar` guardaba UN socio por clip —el primero
 * que aparecía— y un medio multicanal deja uno POR PISTA: una ISO de 6 streams quedaba con 5
 * sonando, y el resumen decía «1 de 1 vinculado también». `armarSecuencia` con `apagado` no buscaba
 * ninguno (un reporte de uso). Acá se devuelven TODOS.
 *
 * Y lo que la regla no distingue se dice, no se adivina. Dos planos de VIDEO del mismo medio en el
 * mismo instante —un suplente sacado del mismo archivo que el principal, o un alt-drag— dan la
 * misma clave, y el audio de uno se leería como del otro. Ahí se desempata por el in-point de
 * FUENTE; si igual no se puede, ese clip se queda sin socios y `motivo` dice por qué. Apagar el
 * audio del plano principal creyendo que es el del suplente es el peor resultado posible: el
 * resumen diría que salió bien.
 *
 * `clips` son track items de UN tipo (`sonVideo`). Devuelve, en el mismo orden, `{ socios, motivo }`,
 * con `motivo` en null cuando no hubo nada que dudar. El inicio se lee primero: descarta casi todo
 * sin pedirle el medio a cada item.
 *
 * DESDE UN AUDIO, los socios son el video de su plano Y LOS OTROS STREAMS de ese plano (2026-10-18).
 * Hasta ese día volvía sólo el video, y sobre A1 de una ISO de seis streams `borrar` dejaba A2–A6
 * sonando sin imagen, `editar` los dejaba corridos y `desactivar` apagaba el video y un stream
 * (auditoría del 2026-10-17). Los hermanos se reconocen por la misma clave y el mismo in-point; con dos
 * planos de video en el mismo instante, el del audio se elige por el in-point, como desde el video.
 * Es el único emparejador: `buscarVinculados` también pasa por acá.
 */
async function sociosDe(sequence, clips, sonVideo) {
  const leer = async (it) => {
    const ini = String((await it.getStartTime()).ticks);
    const fin = String((await it.getEndTime()).ticks);
    const nom = String((await it.getProjectItem()).name);
    let entrada = null;
    try { entrada = String((await it.getInPoint()).ticks); } catch (e) { entrada = null; }
    return { ini: ini, clave: nom + "\u0000" + ini + "\u0000" + fin, nombre: nom, entrada: entrada };
  };
  const fuentes = [];
  for (const c of clips) {
    try { fuentes.push(Object.assign(await leer(c), { clip: c })); } catch (e) { fuentes.push(null); }
  }
  const inicios = new Set(fuentes.filter(Boolean).map((f) => f.ini));

  const indexar = async (esVideo) => {
    const indice = new Map();
    const cuantas = esVideo ? await sequence.getVideoTrackCount() : await sequence.getAudioTrackCount();
    for (let t = 0; t < cuantas; t++) {
      const track = esVideo ? await sequence.getVideoTrack(t) : await sequence.getAudioTrack(t);
      if (!track) continue;
      const its = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      for (let i = 0; i < its.length; i++) {
        if (!its[i]) continue;   // el hueco de getTrackItems: ver `armarSecuencia`
        let l = null;
        try {
          if (!inicios.has(String((await its[i].getStartTime()).ticks))) continue;
          l = await leer(its[i]);
        } catch (e) { continue; }
        if (!indice.has(l.clave)) indice.set(l.clave, []);
        indice.get(l.clave).push({ clip: its[i], pista: (esVideo ? "V" : "A") + (t + 1), indice: i, entrada: l.entrada });
      }
    }
    return indice;
  };
  const deVideo = await indexar(true);
  const deAudio = await indexar(false);

  return fuentes.map((f) => {
    if (!f) return { socios: [], motivo: "no se pudo leer el clip" };
    const videos = deVideo.get(f.clave) || [];
    const audios = deAudio.get(f.clave) || [];
    if (sonVideo) {
      // Un solo plano de video con esa clave: todo lo del otro tipo es suyo, un stream por pista.
      if (videos.length <= 1) return { socios: audios, motivo: null };
      if (f.entrada === null) {
        return { socios: [], motivo: `hay ${videos.length} planos de "${f.nombre}" en el mismo instante y no se pudo leer el in-point` };
      }
      if (videos.filter((v) => v.entrada === f.entrada).length > 1) {
        return { socios: [], motivo: `hay ${videos.length} copias iguales de "${f.nombre}" en el mismo instante: no se sabe de cuál es el audio` };
      }
      const suyos = audios.filter((o) => o.entrada === f.entrada);
      if (!suyos.length) {
        return { socios: [], motivo: `hay ${videos.length} planos de "${f.nombre}" en el mismo instante y el in-point no desempata` };
      }
      return { socios: suyos, motivo: null };
    }
    /* Desde un AUDIO: el video de su plano —con dos en el mismo instante, el del mismo in-point— y los
       otros streams del plano, que tienen la misma clave y el mismo in-point. Él mismo no. */
    const delPlano = (x) => f.entrada === null || x.entrada === f.entrada;
    let video = videos;
    if (videos.length > 1) {
      if (f.entrada === null) {
        return { socios: [], motivo: `hay ${videos.length} planos de "${f.nombre}" en el mismo instante y no se pudo leer el in-point` };
      }
      video = videos.filter(delPlano);
      if (video.length > 1) {
        return { socios: [], motivo: `hay ${video.length} copias iguales de "${f.nombre}" en el mismo instante: no se sabe de cuál es este audio` };
      }
      if (!video.length) {
        return { socios: [], motivo: `hay ${videos.length} planos de "${f.nombre}" en el mismo instante y el in-point no desempata` };
      }
    }
    /* Los hermanos, sólo con el in-point leído y IGUAL: sin él no se distingue un stream de este plano
       del audio de otra copia del mismo archivo en el mismo instante, y uno de más es tocar audio ajeno. */
    const otros = audios.filter((a) => a.clip !== f.clip);
    if (f.entrada === null && otros.length) {
      return { socios: [], motivo: `hay ${otros.length} audio(s) más de "${f.nombre}" en el mismo instante y no se pudo leer el in-point` };
    }
    const hermanos = otros.filter((a) => a.entrada === f.entrada);
    return { socios: video.concat(hermanos), motivo: null };
  });
}

/*
 * ACCIONES EN LOTES, con el tope y la espera medidos (2026-09-24).
 *
 * `TOPE_LOTE` (10) y `MS_ENTRE_TX` son las dos mitades de la regla: con 50 acciones por transacción
 * Premiere se colgó, y 27 transacciones seguidas adentro de una llamada lo tiraron. Apagar el audio
 * de 57 capas de una ISO de 6 streams son 342 acciones: en UNA transacción es el primer caso, y de a
 * una, el segundo.
 *
 * `grupos` es una lista de listas de fábricas de acciones, y un grupo —un clip con sus socios— no se
 * parte nunca: se deshace entero con el mismo Cmd+Z. Un grupo más grande que el tope va solo.
 */
async function enLotes(project, grupos, nombre) {
  const lotes = [];
  let actual = [];
  for (const g of grupos) {
    if (!g.length) continue;
    if (actual.length && actual.length + g.length > TOPE_LOTE) { lotes.push(actual); actual = []; }
    actual = actual.concat(g);
  }
  if (actual.length) lotes.push(actual);
  let corrieron = 0;
  const errores = [];
  for (let i = 0; i < lotes.length; i++) {
    if (i) await esperarEntreTx();
    try {
      let ok = false;
      project.lockedAccess(() => {
        ok = transaccion(project, (a) => {
          for (const f of lotes[i]) a.addAction(f());
        }, nombre + (lotes.length > 1 ? ` (${i + 1}/${lotes.length})` : ""));
      });
      if (ok) corrieron++;
      else errores.push(`lote ${i + 1}: la transacción devolvió false`);
    } catch (e) {
      errores.push(`lote ${i + 1}: ${e && e.message ? e.message : e}`);
    }
  }
  return { lotes: lotes.length, corrieron: corrieron, errores: errores };
}

/*
 * LOS VINCULADOS DE UN CLIP: los de `sociosDe`, que es el único emparejador (2026-10-18).
 *
 * Hasta ese día esta función emparejaba por su cuenta —mismo medio, mismo inicio y mismo fin— y el
 * desempate por in-point que `sociosDe` aprendió el 2026-09-24 nunca le llegó: `borrar` o `editar`
 * sobre un suplente sacado del mismo archivo que el principal, en el mismo instante, se llevaban
 * también el audio del principal. Y desde un stream de audio volvía sólo el video. Lo encontró la
 * auditoría del 2026-10-17: una regla pagada en un verbo que no llegó al de al lado.
 *
 * Acá sólo se decide el TIPO, por la pista donde está el clip —la pista es un dato inequívoco; el
 * `getMediaType()` no, ver arriba—. Si el emparejado duda, devuelve vacío con `motivo`: quien llama
 * no arrastra nada y lo dice. Con un vínculo de menos se pierde el arrastre; con uno de más se toca
 * el audio de otro plano.
 */
async function buscarVinculados(sequence, clip) {
  const grupos = [
    { video: true, cuantas: await sequence.getVideoTrackCount(), traer: (i) => sequence.getVideoTrack(i) },
    { video: false, cuantas: await sequence.getAudioTrackCount(), traer: (i) => sequence.getAudioTrack(i) }
  ];
  let esVideo = null;
  buscar: for (const grupo of grupos) {
    for (let t = 0; t < grupo.cuantas; t++) {
      const track = await grupo.traer(t);
      if (!track) continue;
      const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      if (items.some((x) => x === clip)) { esVideo = grupo.video; break buscar; }
    }
  }
  /* Si el clip no apareció en ninguna pista —no debería pasar, pero la API sorprende— se devuelve
     vacío en vez de adivinar el tipo. */
  if (esVideo === null) return [];
  const r = (await sociosDe(sequence, [clip], esVideo))[0];
  const vinculados = r.socios.map((s) => s.clip).filter((x) => x !== clip);
  if (r.motivo) vinculados.motivo = r.motivo;
  /* Si en el grupo hay VIDEO: desde un audio, los socios pueden ser sólo otros streams, y un audio solo
     queda exacto en `editar` —la sincro fina lo usa—, aunque arrastre hermanos. */
  vinculados.hayVideo = esVideo || r.socios.some((s) => /^V/.test(s.pista));
  /* Y la pista de cada uno, en el orden de la lista: `borrar` cuenta cada una antes y después para nombrar la que
     no bajó —con su candado puesto, la transacción saca el resto y la deja (medido el 2026-10-20)—. */
  vinculados.pistas = r.socios.filter((s) => s.clip !== clip).map((s) => s.pista);
  return vinculados;
}

/**
 * Cuenta TODO lo que hay en la secuencia, video y audio.
 *
 * Contar solo el video fue lo que dejó pasar un borrado a medias: la pista de
 * video quedaba en 0 y el audio seguía ahí. Una verificación que mira una parte
 * del efecto confirma lo que uno esperaba, no lo que pasó.
 */
async function contarItems(sequence) {
  let video = 0, audio = 0;
  const nv = await sequence.getVideoTrackCount();
  for (let t = 0; t < nv; t++) {
    const tr = await sequence.getVideoTrack(t);
    if (tr) video += (await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)).length;
  }
  const na = await sequence.getAudioTrackCount();
  for (let t = 0; t < na; t++) {
    const tr = await sequence.getAudioTrack(t);
    if (tr) audio += (await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)).length;
  }
  return { video: video, audio: audio, total: video + audio };
}

/*
 * LA GUARDA CONTRA EL BARRIDO, y por qué es una guarda y no un párrafo más.
 *
 * Barrer una pista con `borrar` de a un clip tiró Premiere DOS VECES: 176 clips con 119 solapes
 * el 2026-08-22, y 8 seguidos espaciados ~1,3s el 2026-09-16. CLAUDE.md lo tenía escrito desde
 * la primera, y **la sesión que provocó la segunda había leído ese archivo al empezar**. O sea
 * que lo que faltaba no era documentación: era algo que rebotara.
 *
 * Vive en el PANEL y no en la herramienta MCP a propósito. Las herramientas de este repo llaman
 * por el transporte directo y saltean las MCP — está escrito para `pistaAudio` y para `proyecto`,
 * y se pagó las dos veces. Acá abajo es el único punto por el que pasan los dos caminos.
 *
 * LOS NÚMEROS, y por qué no son los que proponía CLAUDE.md. Ahí decía "a partir de la 3ra en,
 * digamos, 30s", con el "digamos" marcando que no estaban medidos. Lo que SÍ está medido es el
 * daño: ráfagas de 8 y de 176. Con 3-en-30s, borrar cuatro clips puntuales a lo largo de medio
 * minuto —uso legítimo y nada raro— rebotaría, y **rechazar lo correcto es el peor modo de fallo
 * de una guarda**: es la regla de este mismo repo, que ya se pagó con la de params y con la de
 * KM. 5 en 60s deja pasar el trabajo fino y agarra cualquier barrido, que nunca es de cuatro.
 *
 * Se cuentan los borrados que SALIERON, no los intentos: un `borrar` que rebota por parámetros
 * no ejecuta ninguna transacción y no estresa nada, así que contarlo sólo serviría para castigar
 * un reintento legítimo.
 */
const BORRADOS_RECIENTES = [];
const BORRAR_VENTANA_MS = 60000;
const BORRAR_TOPE = 5;

/*
 * LO QUE BORRA POR DENTRO, Y NO ES `borrar` (2026-09-25). `vaciarSecuencia`, `unirAudio` y `unirVideo`
 * sacan clips con `createRemoveItemsAction` sobre la selección VIVA, y la dejaban con los clips
 * borrados adentro: el patrón que tiró Premiere en `borrar` el 2026-09-24 —la edición siguiente
 * dispara el aviso de selección y Effect Controls lee un clip que ya no existe—. Y los dos `unir*`
 * encima estiran el clip de al lado en la transacción siguiente, que es exactamente esa edición.
 *
 * `vaciarSeleccion` hace lo que `borrar` ya medía bien —6 de 6 sin crash—: saca los items, fija la
 * selección, relee que quedó vacía y espera. `borradoPermitido` y `anotarBorrado` los hacen contar
 * en la MISMA ventana que `borrar`: `unirAudio` barre todas las pistas, y barrer borrando es lo que
 * tiró Premiere dos veces. Se cuenta lo que salió, no lo intentado.
 */
/*
 * Y LO QUE PREMIERE TIENE SELECCIONADO DESPUÉS, leído con un `getSelection()` NUEVO (2026-11-19). `quedo` relee el
 * MISMO objeto que se acaba de escribir: confirma lo escrito, no lo que tiene Premiere —el modo de fallar n.º 2—, y
 * el 2026-11-05 `borrar` dijo `seleccionVaciada: true` 0,8 s antes de que Premiere se cayera en Effect Controls. La
 * lectura nueva va APARTE, en `SELECCION_TRAS_VACIAR`, y no cambia el veredicto: con Selection Follows Playhead
 * Premiere vuelve a seleccionar el clip de abajo del playhead, así que «no vacía» ahí es lo normal, y hay
 * colocadores que frenan con `seleccionVaciada === false`. Se lee después de la espera, que es cuando SFP ya actuó.
 */
let SELECCION_TRAS_VACIAR = null;
async function vaciarSeleccion(sequence, seleccion, items) {
  let quedo = false;
  try {
    for (const it of items) {
      try { seleccion.removeItem(it); } catch (e) { /* ya no estaba */ }
    }
    await sequence.setSelection(seleccion);
    quedo = (await seleccion.getTrackItems()).length === 0;
  } catch (e) { quedo = false; }
  await esperarEntreTx();
  SELECCION_TRAS_VACIAR = null;
  try {
    const fresca = await sequence.getSelection();
    const its = (await fresca.getTrackItems()) || [];
    const nombres = [];
    for (let i = 0; i < its.length && i < 4; i++) { try { nombres.push(String(await its[i].getName())); } catch (e) { nombres.push("?"); } }
    SELECCION_TRAS_VACIAR = { cuantos: its.length, nombres: nombres };
  } catch (e) { SELECCION_TRAS_VACIAR = { cuantos: null, error: e && e.message ? e.message : String(e) }; }
  return quedo;
}

function borradoPermitido() {
  const ahoraMs = Date.now();
  while (BORRADOS_RECIENTES.length && ahoraMs - BORRADOS_RECIENTES[0] > BORRAR_VENTANA_MS) BORRADOS_RECIENTES.shift();
  if (BORRADOS_RECIENTES.length < BORRAR_TOPE) return { ok: true, libreEn: 0 };
  return { ok: false, libreEn: Math.ceil((BORRAR_VENTANA_MS - (ahoraMs - BORRADOS_RECIENTES[0])) / 1000) };
}

function anotarBorrado() { BORRADOS_RECIENTES.push(Date.now()); }

/*
 * EL CLON ESTACIONADO DE `cortar` TIENE SU PROPIO TOPE (2026-10-01). Contaba en el de `borrar` —5 en 60 s—, que
 * nació de un barrido sobre una pista con 119 SOLAPES que tiró Premiere en el séptimo borrado. El estacionado es
 * otra cosa: un clon aislado, pasado el final de la secuencia, sin solapes. Medido en el proyecto de prueba con el
 * tope levantado —sólo en la copia instalada, y repuesto—: 38 cortes a 22,8 por minuto en dos sesiones, sin crash,
 * sin desorden en la lista y con las colas visibles. Queda en 15, con margen para un proyecto pesado, que no se
 * midió. El pedazo que saca `sacarRangos` sigue en el tope de `borrar`.
 */
const ESTACIONADO_TOPE = 15;
const ESTACIONADOS_RECIENTES = [];
/* `cuantos`: `sacarRangos` necesita lugar para DOS —los dos cortes de un rango— antes de empezar el rango. */
function estacionadoPermitido(cuantos) {
  const n = typeof cuantos === "number" && cuantos > 0 ? cuantos : 1;
  const ahoraMs = Date.now();
  while (ESTACIONADOS_RECIENTES.length && ahoraMs - ESTACIONADOS_RECIENTES[0] > BORRAR_VENTANA_MS) ESTACIONADOS_RECIENTES.shift();
  if (ESTACIONADOS_RECIENTES.length + n <= ESTACIONADO_TOPE) return { ok: true, libreEn: 0 };
  const clave = ESTACIONADOS_RECIENTES[Math.min(ESTACIONADOS_RECIENTES.length + n - ESTACIONADO_TOPE, ESTACIONADOS_RECIENTES.length) - 1];
  return { ok: false, libreEn: Math.ceil((BORRAR_VENTANA_MS - (ahoraMs - clave)) / 1000) };
}
function anotarEstacionado() { ESTACIONADOS_RECIENTES.push(Date.now()); }

/*
 * EL PEDAZO QUE SACA `sacarRangos` TAMBIÉN TIENE SU VENTANA (2026-10-01). Contaba en la de `borrar`, que es una guarda
 * contra BARRER una pista —tiró Premiere dos veces: 176 clips con solapes, y 8 seguidos en un proyecto pesado,
 * cuando `borrar` todavía dejaba el clip borrado en la selección—. El pedazo es otra cosa: lo dejan entre dos cortes
 * los propios cortes del rango, pegado a sus vecinos y sin solapes. Medido en el proyecto de prueba con el tope
 * levantado: 40 borrados con ripple y audio vinculado a 57,5 por minuto, en dos sesiones, sin crash. Queda en 8, que
 * con dos cortes por rango en la ventana de 15 del estacionado no es el que frena: el ritmo real es de ~7 rangos por
 * minuto, contra 5. `borrar` suelto sigue en 5: un proyecto pesado no se midió, y ahí fue el crash de los 8.
 */
const PIEZA_TOPE = 8;
const PIEZAS_RECIENTES = [];
function piezaPermitida() {
  const ahoraMs = Date.now();
  while (PIEZAS_RECIENTES.length && ahoraMs - PIEZAS_RECIENTES[0] > BORRAR_VENTANA_MS) PIEZAS_RECIENTES.shift();
  if (PIEZAS_RECIENTES.length < PIEZA_TOPE) return { ok: true, libreEn: 0 };
  return { ok: false, libreEn: Math.ceil((BORRAR_VENTANA_MS - (ahoraMs - PIEZAS_RECIENTES[0])) / 1000) };
}
function anotarPieza() { PIEZAS_RECIENTES.push(Date.now()); }

/**
 * Saca un clip del timeline.
 *
 * Es el inverso de `insertar`, y hace falta por una razón que va más allá de la
 * simetría: sin esto, si el bridge pone algo mal, depende de que el usuario lo
 * deshaga a mano. Un verbo que crea sin poder revertir obliga a mirar cada paso.
 *
 * `dejarHueco: true` (el default) saca el clip y no mueve nada más. En false
 * hace ripple: todo lo que está a la derecha se corre. El default es el que no
 * sorprende, igual que overwrite en `insertar`.
 */
async function borrar(params, ventana) {
  /*
   * ANTES QUE NADA, incluso antes de resolver el proyecto: una llamada que va a rebotar no tiene
   * que ejecutar ni las comprobaciones. Es el mismo orden que la tabla de params y el prevuelo.
   *
   * `ventana` es INTERNA: sólo `sacarRangos` pasa "pieza", para el pedazo que dejaron sus propios cortes, que
   * cuenta en su ventana medida. El despachador llama a los verbos con un argumento, así que desde MCP o el
   * transporte no se puede pedir: todo `borrar` de afuera pasa por la guarda del barrido.
   */
  const ahoraMs = Date.now();
  if (ventana === "pieza") {
    const cupo = piezaPermitida();
    if (!cupo.ok) {
      throw new Error(`NO SE SACÓ EL PEDAZO: van ${PIEZA_TOPE} en ${BORRAR_VENTANA_MS / 1000} s, el tope medido de \`sacarRangos\`. ` +
        `La ventana se libera en ${cupo.libreEn} s.`);
    }
  } else {
    while (BORRADOS_RECIENTES.length && ahoraMs - BORRADOS_RECIENTES[0] > BORRAR_VENTANA_MS) {
      BORRADOS_RECIENTES.shift();
    }
    if (BORRADOS_RECIENTES.length >= BORRAR_TOPE) {
      const van = Math.round((ahoraMs - BORRADOS_RECIENTES[0]) / 1000);
      const libre = Math.ceil((BORRAR_VENTANA_MS - (ahoraMs - BORRADOS_RECIENTES[0])) / 1000);
      throw new Error(
        `RÁFAGA DE BORRADOS: van ${BORRADOS_RECIENTES.length} en ${van}s y NO se ejecutó nada. ` +
        "Vaciar una pista se hace SELECCIONÁNDOLA Y APRETANDO DELETE: es nativo, instantáneo y sin " +
        "riesgo. `borrar` es para clips puntuales — barrer de a uno ya tiró Premiere dos veces " +
        "(176 clips con solapes, y 8 seguidos). " +
        `La ventana se libera sola en ${libre}s.`
      );
    }
  }

  const { project, sequence } = await getProyectoYSecuencia();
  const encontrado = await ubicarClip(sequence, params);
  // El track viene resuelto de ubicarClip: puede ser de video o de audio, y
  // pedirlo de nuevo por índice se equivocaría de tipo.
  const track = encontrado.track;
  const contarPista = async () =>
    (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)).length;
  const antes = await contarPista();
  const totalAntes = await contarItems(sequence);

  /*
   * Y los vinculados a mano. El segundo argumento de addItem NO los trae —se
   * probó, y el audio quedó igual de huérfano—, así que se buscan por medio de
   * origen y rango de tiempo y se agregan uno por uno.
   *
   * Con `vinculados: false` se saca solo el que se pidió, por si alguna vez hace
   * falta separar el video del audio.
   *
   * Se buscan ANTES de tocar la selección, porque si el emparejado duda —dos planos del mismo medio
   * en el mismo instante que el in-point no desempata— no se borra nada (2026-10-18): borrar el video
   * y llevarse el audio de otro plano, o dejar el suyo, es peor que no borrar.
   */
  const vinculados = params.vinculados === false ? [] : await buscarVinculados(sequence, encontrado.clip);
  if (vinculados.motivo) {
    throw new Error(`"${encontrado.nombre}" en ${encontrado.pista}[${encontrado.indice}]: ${vinculados.motivo}. NO se borró ` +
      "nada: no se sabe qué audio es suyo. Para borrar sólo este clip, pasá `vinculados: false` y sacá su audio a mano.");
  }

  // La selección se arma reusando el objeto vivo y vaciándolo: TrackItemSelection
  // no tiene createEmpty y `new` devuelve "Connection to object lost".
  const seleccion = await sequence.getSelection();
  const previos = await seleccion.getTrackItems();
  for (let i = 0; i < previos.length; i++) seleccion.removeItem(previos[i]);

  try { seleccion.addItem(encontrado.clip, true); }
  catch (e) { seleccion.addItem(encontrado.clip); }

  for (let i = 0; i < vinculados.length; i++) {
    try { seleccion.addItem(vinculados[i], true); }
    catch (e) { try { seleccion.addItem(vinculados[i]); } catch (e2) { /* que siga con el resto */ } }
  }

  const ripple = params.dejarHueco === false;
  const editor = ppro.SequenceEditor.getEditor(sequence);

  /*
   * La firma de createRemoveItemsAction no está documentada y la aridad no
   * ayuda: reporta 0, pero con dos argumentos contesta "Not Enough Parameters"
   * y con tres "Illegal Parameter type". O sea que son TRES y uno tiene el tipo
   * equivocado.
   *
   * En vez de adivinar cuál, se ENUMERAN los valores reales de las constantes
   * candidatas y se prueban todos. La prueba de cuál sirvió no es que la llamada
   * no tire —tirar es lo que van a hacer casi todas— sino que la pista quede con
   * menos clips.
   */
  /*
   * La que anduvo, medida: el tercero es MediaType.ANY. Va primera para no
   * reintentar a ciegas en cada llamada; el resto queda de red por si en otra
   * versión de Premiere cambia.
   */
  const terceros = [];
  try {
    if (ppro.Constants.MediaType && ppro.Constants.MediaType.ANY !== undefined) {
      terceros.push(["MediaType.ANY", ppro.Constants.MediaType.ANY]);
    }
  } catch (e) { /* queda la enumeración de abajo */ }

  terceros.push(["true", true], ["false", false]);
  for (const grupo of ["MediaType", "SequenceOperation"]) {
    try {
      const c = ppro.Constants[grupo];
      if (!c) continue;
      for (const k of Object.keys(c)) terceros.push([grupo + "." + k, c[k]]);
    } catch (e) { /* si no se puede leer, quedan los otros */ }
  }

  const formas = [];
  for (let i = 0; i < terceros.length; i++) {
    formas.push([
      `(seleccion, ${ripple}, ${terceros[i][0]})`,
      () => editor.createRemoveItemsAction(seleccion, ripple, terceros[i][1])
    ]);
  }
  // Y por si el primero tuviera que ser una lista de items y no una selección.
  formas.push([
    "([clip], ripple, true)",
    () => editor.createRemoveItemsAction([encontrado.clip], ripple, true)
  ]);

  /* Cada pista de la selección se cuenta antes y después: la que no bajó lo que se le sacaba es la que tiene el
     candado, y la API no lo expone de otra forma (no hay `isLocked()`). */
  const enLaSeleccion = {};
  for (const p of [encontrado.pista].concat(vinculados.pistas || [])) enLaSeleccion[p] = (enLaSeleccion[p] || 0) + 1;
  const contarEtiqueta = async (etq) => {
    try {
      const n = Number(String(etq).slice(1)) - 1;
      const tr = /^V/.test(etq) ? await sequence.getVideoTrack(n) : await sequence.getAudioTrack(n);
      return tr ? (await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)).length : null;
    } catch (e) { return null; }
  };
  const porPistaAntes = {};
  for (const p of Object.keys(enLaSeleccion)) porPistaAntes[p] = await contarEtiqueta(p);

  const intentos = [];
  let via = null;
  /* Una forma que committea sin efecto también queda en el historial: los Cmd+Z son las que corrieron,
     y `sacarRangos` los suma para decir los suyos (auditoría 2026-10-17, `tandas#11`).
   *
   * Y TAMBIÉN LA QUE TIRA ADENTRO de la transacción (2026-10-20). Con V1 bloqueada, el bucle viejo probó las once
   * formas: cinco committearon —la primera sacó los seis audios, las otras nada— y seis tiraron «Illegal Parameter
   * type» al armar la acción. Reponer el audio pidió DOCE Cmd+Z, apretados por el editor: once de este borrado y uno
   * del que vino después, y el verbo decía cinco. Cada `executeTransaction` en la que se entró deja un paso, haga lo
   * que haga; se cuentan las que llegaron a armar su acción, que es donde tiran.
   *
   * Y LA PRIMERA QUE COMMITTEA CORTA EL BUCLE, saque o no. Que committee es que la firma entró; si no sacó el clip es
   * que su pista tiene el CANDADO, y las formas siguientes no lo iban a sacar tampoco. Medido después del arreglo,
   * con V1 y A1 bloqueadas: una transacción, salieron A2–A6, y UN Cmd+Z los repuso. */
  let corrieron = 0;
  for (let i = 0; i < formas.length && !via; i++) {
    let entro = false, contada = false;
    try {
      let ok = false;
      project.lockedAccess(() => {
        ok = transaccion(project, (acciones) => {
          entro = true;
          acciones.addAction(formas[i][1]());
        }, "sacar " + encontrado.nombre);
      });
      if (ok || entro) { corrieron++; contada = true; }
      const ahora = await contarPista();
      if (ahora < antes) { via = formas[i][0]; break; }
      intentos.push(formas[i][0] + ": la transacción devolvió " + ok + " y la pista sigue con " + ahora);
      if (ok) break;
    } catch (e) {
      if (entro && !contada) corrieron++;
      intentos.push(formas[i][0] + ": " + (e && e.message ? e.message : e));
    }
  }

  const despues = await contarPista();

  /*
   * LA SELECCIÓN SE VACÍA DESPUÉS DE BORRAR (2026-09-24). La selección se arma sobre el objeto VIVO
   * de la secuencia —no hay otra: `TrackItemSelection` no tiene createEmpty y `new` pierde la
   * conexión—, y `createRemoveItemsAction` saca el clip del timeline pero lo deja ADENTRO de la
   * selección. La edición siguiente dispara el aviso de cambio de selección, y Effect Controls lee
   * el clip que ya no existe: puntero nulo, y Premiere se cae sin poder guardar. Reproducido en el
   * proyecto de prueba al primer ensayo —borrar una capa e insertar en el mismo lugar—, con la pila
   * del reporte. En la interfaz, Delete deja la selección vacía; acá se hace a mano, con los mismos
   * items que se agregaron, y se espera a que el aviso se procese con todo en orden.
   *
   * Y TAMBIÉN CUANDO REBOTA (2026-10-20): con la pista bloqueada, lo de las pistas libres sale igual y quedaba
   * adentro de la selección, con el error ya en camino.
   */
  // Por `vaciarSeleccion`, la misma de los demás verbos: acá estaba copiada a mano (2026-11-19).
  const seleccionVaciada = await vaciarSeleccion(sequence, seleccion, [encontrado.clip, ...vinculados]);
  const seleccionReal = SELECCION_TRAS_VACIAR;

  // El conteo de TODA la secuencia, no solo de la pista: si el clip tenía audio
  // vinculado y quedó suelto, acá se ve. Contar una parte del efecto confirma lo
  // que uno esperaba, no lo que pasó.
  const totalDespues = await contarItems(sequence);
  const salieron = (totalAntes.video + totalAntes.audio) - (totalDespues.video + totalDespues.audio);

  /*
   * LA PISTA QUE NO BAJÓ (2026-10-20, auditoría 2026-10-17, `objetivo#7`). Con el candado en la pista de UNO de los
   * clips de la selección, la transacción saca los demás y deja ése: el plano queda partido. Medido apuntando al
   * audio con el video en V1 bloqueada: salieron los seis streams, el video quedó, y el verbo contestaba «con 6
   * vinculado(s)» como si nada.
   */
  const quedaron = [];
  for (const p of Object.keys(enLaSeleccion)) {
    const ahora = await contarEtiqueta(p);
    if (porPistaAntes[p] !== null && ahora !== null && porPistaAntes[p] - ahora < enLaSeleccion[p]) quedaron.push(p);
  }
  const cmdZ = corrieron;
  const textoCmdZ = (n) => (n === 1 ? "UN Cmd+Z" : `${n} Cmd+Z`);

  if (despues >= antes) {
    /* CON LA PISTA DEL CLIP BLOQUEADA, la misma transacción saca igual lo que está en pistas libres —su audio
       vinculado— y la pista del clip no baja (auditoría 2026-10-17, `objetivo#7`, medido el 2026-10-20). La API no
       expone el bloqueo —sólo el evento de su cambio, reflejado el 2026-10-18—: se cuenta pista por pista y la
       secuencia entera, y se dice qué salió y cuántos Cmd+Z lo reponen. */
    if (salieron > 0) {
      if (ventana === "pieza") anotarPieza(); else BORRADOS_RECIENTES.push(Date.now());
    }
    let seFueOtro = "";
    {
      const v = totalAntes.video - totalDespues.video, a = totalAntes.audio - totalDespues.audio;
      if (v > 0 || a > 0) {
        seFueOtro = `. OJO: igual SALIERON ${v > 0 ? `${v} clip(s) de video` : ""}${v > 0 && a > 0 ? " y " : ""}` +
          `${a > 0 ? `${a} de audio` : ""} de OTRAS pistas —su audio vinculado, si esa pista no estaba bloqueada—: ` +
          `el plano quedó PARTIDO, y ${textoCmdZ(cmdZ)} lo repone${cmdZ > 1 ? "n" : ""}`;
      } else if (corrieron) {
        seFueOtro = `. No salió nada, pero la transacción quedó en el historial: ${cmdZ === 1 ? "el primer Cmd+Z no cambia" : `los primeros ${cmdZ} Cmd+Z no cambian`} nada visible`;
      }
    }
    if (!seleccionVaciada) seFueOtro += ". OJO: la selección NO quedó vacía: antes de otra edición, deseleccioná en Premiere";
    throw new Error(
      /*
       * Cuando la transacción committea `true` y la pista no cambia, la causa casi siempre es que la pista está
       * BLOQUEADA —pasó, y el mensaje viejo escupía once intentos sin nombrarla nunca—, y el 2026-10-20 se midió:
       * con el candado en V1, la pista no bajó y su audio salió igual.
       *
       * No se puede confirmar desde acá: `VideoTrack` expone `EVENT_TRACK_LOCK_CHANGED` pero NO un `isLocked()`.
       * Así que se nombra la sospecha y se dice que no se puede verificar, en vez de callarla o de afirmarla.
       */
      `No se pudo sacar "${encontrado.nombre}" de ${encontrado.pista}: la pista sigue con ` +
      `${despues} clips` +
      (intentos.some((i) => /devolvió true/.test(i))
        ? `. La transacción committeó sin sacarlo: lo más probable es que ${encontrado.pista} esté BLOQUEADA ` +
          "(el candado en el timeline). La API no expone `isLocked()`, así que desde acá no se puede confirmar."
        : "") + seFueOtro +
      `. Intentos: ${intentos.join(" | ")}.`
    );
  }

  const audioSuelto = totalDespues.audio === totalAntes.audio && totalAntes.audio > 0;

  /*
   * Recién ACÁ se anota, con el borrado ya confirmado por el conteo. Ver el bloque de
   * BORRADOS_RECIENTES: se cuenta lo que salió, no lo que se intentó.
   */
  if (ventana === "pieza") anotarPieza(); else BORRADOS_RECIENTES.push(Date.now());

  return {
    resumen:
      `Sacado "${encontrado.nombre}" de ${encontrado.pista}: ${antes} → ${despues} clips en la pista` +
      ` · secuencia ${totalAntes.video}v+${totalAntes.audio}a → ${totalDespues.video}v+${totalDespues.audio}a` +
      (ripple ? " (con ripple: se corrió lo de la derecha)" : " (dejando el hueco)") +
      (vinculados.length ? ` · con ${vinculados.length} vinculado(s)` : "") +
      (quedaron.length
        ? ` · OJO: ${quedaron.join(", ")} NO ${quedaron.length > 1 ? "bajaron" : "bajó"} lo que se le sacaba —lo más probable, el CANDADO puesto—: salieron ` +
          `${salieron} de ${1 + vinculados.length} y el plano quedó PARTIDO`
        : "") +
      (audioSuelto ? " · OJO: no bajó ningún clip de audio, puede haber quedado suelto" : "") +
      (seleccionVaciada ? "" : " · OJO: la selección NO quedó vacía: antes de otra edición, deseleccioná en Premiere") +
      (seleccionReal && seleccionReal.cuantos ? ` · Premiere tiene seleccionado ahora: ${seleccionReal.nombres.map((x) => `"${x}"`).join(", ")}` +
        (seleccionReal.cuantos > seleccionReal.nombres.length ? ` y ${seleccionReal.cuantos - seleccionReal.nombres.length} más` : "") : "") +
      (seleccionReal && seleccionReal.cuantos === null ? " · no se pudo leer qué quedó seleccionado en Premiere" : "") +
      ` · vía ${via} · se deshace con ${textoCmdZ(cmdZ)}${cmdZ > 1 ? ", uno por transacción —también las que tiraron o no sacaron nada—" : ""}`,
    clip: encontrado.nombre,
    pista: encontrado.pista,
    transacciones: corrieron,
    /* Los pasos del historial: cada transacción en la que se entró, también la que tiró armando su acción. Las que
       committearon son `transacciones`; `sacarRangos` suma éstos para decir sus Cmd+Z. */
    cmdZ: cmdZ,
    pistasQueNoBajaron: quedaron,
    clipsAntes: antes,
    clipsDespues: despues,
    secuenciaAntes: totalAntes,
    secuenciaDespues: totalDespues,
    ripple: ripple,
    /* Los que salieron de verdad, no los que se buscaron: con un candado no son lo mismo. */
    vinculadosSacados: Math.max(0, salieron - 1),
    seleccionVaciada: seleccionVaciada,
    seleccionReal: seleccionReal,
    via: via
  };
}

/* ---------- editar el timeline ---------- */

/**
 * Encuentra un clip por pista+índice o por nombre, sin tocar la selección.
 *
 * Los verbos de edición no operan sobre "el seleccionado" como los de Motion:
 * mover un clip que el usuario no ve seleccionado es exactamente el tipo de
 * sorpresa que hay que evitar, así que se nombra explícitamente cuál.
 */
async function ubicarClip(sequence, params) {
  /*
   * Recorre video Y audio. La primera versión solo miraba video, y eso dejó un
   * audio huérfano imposible de sacar desde el bridge: se podía crear pero no
   * apuntar.
   *
   * `pista` acepta un número (1 = V1, por compatibilidad) o una etiqueta como
   * las que devuelve `clips`: "V2", "A1".
   */
  const etiquetaPedida =
    typeof params.pista === "number" ? "V" + params.pista
      : typeof params.pista === "string" ? params.pista.toUpperCase()
      : null;

  const grupos = [
    { letra: "V", cuantas: await sequence.getVideoTrackCount(), traer: (i) => sequence.getVideoTrack(i) },
    { letra: "A", cuantas: await sequence.getAudioTrackCount(), traer: (i) => sequence.getAudioTrack(i) }
  ];
  const pidePorNombre = typeof params.nombre === "string";

  /*
   * DOS RECORTES DE COSTO, y no son cosméticos: este verbo lo llaman `editar`, `cortar`,
   * `borrar` y `motion`, y un armado de 138 planos hace tres `editar` por plano. La
   * versión anterior pedía `getName()` por CADA item de CADA pista en CADA llamada, o sea
   * decenas de miles de llamadas a la API por tanda — que es exactamente el patrón que el
   * CLAUDE.md tiene medido como causa de crash con el proyecto real abierto.
   *
   * 1. Si vino `pista`, NINGUNA otra puede matchear: `porIndice` exige que la etiqueta
   *    coincida, y `porNombre` también cuando la etiqueta está pedida. Las demás se
   *    recorrían sólo para llenar el listado del mensaje de error.
   * 2. El nombre se pide sólo si hace falta —para comparar, o para devolverlo del item
   *    encontrado—, no para todos los items del camino.
   *
   * El listado del error se arma DESPUÉS, y sólo si hay que tirarlo: un fallo es raro y
   * ahí sí vale pagar el recorrido completo.
   */
  for (const grupo of grupos) {
    for (let t = 0; t < grupo.cuantas; t++) {
      const etiqueta = grupo.letra + (t + 1);
      if (etiquetaPedida && etiquetaPedida !== etiqueta) continue;
      const track = await grupo.traer(t);
      if (!track) continue;
      const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      for (let i = 0; i < items.length; i++) {
        const porIndice =
          etiquetaPedida === etiqueta && typeof params.indice === "number" && i === params.indice;
        let nombre = null, porNombre = false;
        if (pidePorNombre && !porIndice) {
          nombre = String(await items[i].getName());
          porNombre = contieneN(nombre, params.nombre) &&
                      (!etiquetaPedida || etiquetaPedida === etiqueta);
        }
        if (porNombre || porIndice) {
          if (nombre === null) nombre = String(await items[i].getName());
          return {
            clip: items[i], nombre: nombre, pista: etiqueta, indice: i,
            esAudio: grupo.letra === "A", track: track
          };
        }
      }
    }
  }

  /* Recién acá se paga el recorrido completo, para que el error diga qué SÍ había. */
  const vistos = [];
  for (const grupo of grupos) {
    for (let t = 0; t < grupo.cuantas; t++) {
      const track = await grupo.traer(t);
      if (!track) continue;
      const etiqueta = grupo.letra + (t + 1);
      const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      for (let i = 0; i < items.length; i++) {
        vistos.push(`${etiqueta}[${i}] "${String(await items[i].getName())}"`);
      }
    }
  }
  throw new Error(
    `No se encontró el clip pedido (${JSON.stringify(params)}). ` +
    `En "${sequence.name}" hay: ${vistos.join(", ") || "ningún clip"}.`
  );
}

/** La velocidad del clip (1 = normal), o null si no se puede leer. */
/*
 * Si el clip es una capa de ajuste. Devuelve false cuando no se puede saber:
 * los clips de audio no tienen el método, y ahí false es la respuesta correcta.
 *
 * Importa porque una capa de ajuste NO se escala. El efecto que lleva encima se
 * aplica al área que la capa ocupa, así que bajarla al 50% deja la corrección en
 * un rectángulo en el medio y el resto del cuadro sin corregir — se probó y se
 * miró el frame.
 */
/*
 * El OJITO de un clip. Vive en un helper y no inline porque lo leen DOS verbos
 * --`clips` y `radiografia`-- y este mismo archivo tiene escrito, en el comentario de
 * `clips`, que dos caminos para la misma pregunta se separan siempre.
 *
 * DEVUELVE `null` CUANDO NO SE PUDO LEER, nunca `false`. `false` significa "se ve", asi
 * que tragarse el error devolviendo false informaria como activo un clip que no se pudo
 * mirar -- el mismo lado por el que se pago el cuadro negro de la pista muteada.
 */
async function ojito(clip) {
  try {
    const v = await clip.isDisabled();
    return typeof v === "boolean" ? v : null;
  } catch (e) {
    return null;
  }
}

async function esCapaDeAjuste(clip) {
  try {
    if (typeof clip.isAdjustmentLayer !== "function") return false;
    return !!(await clip.isAdjustmentLayer());
  } catch (e) { return false; }
}

async function velocidadDe(clip) {
  try {
    const v = await clip.getSpeed();
    const n = aNumero(v);
    return n === null ? null : Number(n.toFixed(4));
  } catch (e) { return null; }
}

/** Los cuatro tiempos de un clip, en segundos. */
async function tiemposDe(clip) {
  const desde = aSegundos(await clip.getStartTime());
  const hasta = aSegundos(await clip.getEndTime());
  const entrada = aSegundos(await clip.getInPoint());
  return {
    desde: Number(desde.toFixed(3)),
    hasta: Number(hasta.toFixed(3)),
    entrada: Number(entrada.toFixed(3)),
    desfase: Number((entrada - desde).toFixed(3))
  };
}

/**
 * Mueve un clip en el tiempo y/o recorta sus extremos.
 *
 * `createMoveAction` toma un DELTA y no un tiempo absoluto —o eso parece por el
 * nombre—, así que se calcula la diferencia contra donde está. Si resultara ser
 * absoluto, la relectura lo va a delatar: el clip quedaría en el lugar
 * equivocado y el resumen lo dice.
 *
 * Todo va en UNA transacción para que se deshaga con un solo Cmd+Z.
 */
/**
 * Qué clips quedarían FUERA DE ORDEN en la lista de su pista si se movieran `deltaTicks` (2026-09-30).
 *
 * `createMoveAction` cambia el tiempo de un clip pero NO su lugar en la lista de la pista, y Premiere
 * dibuja y exporta suponiendo que la lista está en el orden del tiempo: un clip que pasa a un vecino
 * deja de verse —o lo deja de ver el vecino—, aunque `clips` lo lea donde se lo puso. Medido en el
 * proyecto de prueba: un clip llevado de 8 a 30 s por encima de otro que arrancaba en 12 no se dibujó
 * (un reporte de uso). Se compara cada movido contra sus VECINOS DE LISTA, con los tiempos que van a tener:
 * si el anterior arranca después o el siguiente antes, el movimiento rompe el orden. Los movidos se
 * reconocen por identidad, como en `buscarVinculados`. Sólo lee tiempos.
 */
async function rompeElOrden(sequence, movidos, deltaTicks) {
  const TOL = TICKS_POR_SEGUNDO / 2000;
  const grupos = [
    { letra: "V", cuantas: await sequence.getVideoTrackCount(), traer: (i) => sequence.getVideoTrack(i) },
    { letra: "A", cuantas: await sequence.getAudioTrackCount(), traer: (i) => sequence.getAudioTrack(i) }
  ];
  const rotos = [];
  for (const g of grupos) {
    for (let t = 0; t < g.cuantas; t++) {
      const track = await g.traer(t);
      if (!track) continue;
      const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      if (!items.some((x) => movidos.includes(x))) continue;
      const inicios = [];
      for (const x of items) {
        const ini = x ? Number((await x.getStartTime()).ticks) : null;
        inicios.push(ini === null ? null : (movidos.includes(x) ? ini + deltaTicks : ini));
      }
      for (let k = 0; k < items.length; k++) {
        if (!movidos.includes(items[k]) || inicios[k] === null) continue;
        const prev = k > 0 ? inicios[k - 1] : null, sig = k + 1 < items.length ? inicios[k + 1] : null;
        if ((prev !== null && inicios[k] < prev - TOL) || (sig !== null && inicios[k] > sig + TOL)) {
          rotos.push({ pista: g.letra + (t + 1), indice: k,
            vecino: prev !== null && inicios[k] < prev - TOL ? { indice: k - 1, segundos: prev / TICKS_POR_SEGUNDO } : { indice: k + 1, segundos: sig / TICKS_POR_SEGUNDO } });
        }
      }
    }
  }
  return rotos;
}

/*
 * CUÁNTAS TRANSICIONES HAY EN CADA PISTA (2026-12-08, un reporte de uso del 2/12). Recortar la salida de un clip se
 * llevó el fundido de ese corte y `editar` no lo nombró: quien no releía el `.prproj` perdía un fundido sin enterarse.
 * Las transiciones no se pueden releer por API —dónde están, cuánto duran—, pero CONTARLAS sí, por pista. Una lectura
 * por pista, ninguna transacción. Una pista que no se deja leer queda en null y no entra en la comparación.
 */
async function contarTransicionesPorPista(sequence) {
  const out = {};
  for (const [letra, cuantas, pistaDe] of [["V", await sequence.getVideoTrackCount(), (t) => sequence.getVideoTrack(t)],
                                           ["A", await sequence.getAudioTrackCount(), (t) => sequence.getAudioTrack(t)]]) {
    for (let t = 0; t < cuantas; t++) {
      let n = null;
      try { const tr = await pistaDe(t); const its = tr ? await tr.getTrackItems(ppro.Constants.TrackItemType.TRANSITION, false) : null; n = its ? its.length : null; }
      catch (e) { n = null; }
      out[letra + (t + 1)] = n;
    }
  }
  return out;
}
/* Qué pistas cambiaron de cuenta, como texto: «V1 1 → 0». Vacío si ninguna. */
function cambiosDeTransiciones(antes, despues) {
  const out = [];
  for (const k of Object.keys(antes)) {
    if (antes[k] === null || despues[k] === null || despues[k] === undefined || antes[k] === despues[k]) continue;
    out.push({ pista: k, antes: antes[k], despues: despues[k] });
  }
  return out;
}

async function editar(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const encontrado = await ubicarClip(sequence, params);
  const clip = encontrado.clip;

  const antes = await tiemposDe(clip);
  /* Y en TICKS, que es con lo que se hacen las cuentas y se juzga el cambio: con los segundos redondeados
     al milisegundo, un delta salía corrido hasta medio milisegundo, y un cambio más chico se leía como
     «NO CAMBIÓ NADA» habiendo corrido (2026-10-12, un reporte de uso). */
  const kAntes = await ticksDe(clip);

  /*
   * Los vinculados se buscan ANTES de tocar nada: se identifican por rango de
   * tiempo, así que después del cambio ya no coincidirían.
   *
   * Y hay que moverlos: `createMoveAction` mueve UN item. Sin esto, mover un
   * clip de video dejaba su audio donde estaba —medido: video a 30s, audio en
   * 5s, veinticinco segundos de desincronización— y nada avisaba. Es peor que
   * el audio huérfano de `borrar`, porque ahí queda algo visible de más y acá
   * queda algo que solo se nota reproduciendo.
   */
  const vinculados = params.vinculados === false ? [] : await buscarVinculados(sequence, clip);
  /* Si el emparejado duda y se pide mover o recortar, no se toca nada (2026-10-18): mover el video y
     dejar su audio, o llevarse el de otro plano, desincroniza sin aviso. El apagado no arrastra a nadie. */
  if (vinculados.motivo && ["desde", "entrada", "salida"].some((k) => typeof params[k] === "number")) {
    throw new Error(`"${encontrado.nombre}" en ${encontrado.pista}[${encontrado.indice}]: ${vinculados.motivo}. NO se ` +
      "movió nada: no se sabe qué audio es suyo. Para editar sólo este clip, pasá `vinculados: false` y llevá su audio a mano.");
  }
  const antesVinculados = [];
  for (let i = 0; i < vinculados.length; i++) antesVinculados.push(await ticksDe(vinculados[i]));

  /*
   * AL CUADRO, si hay VIDEO y va a 1x (2026-10-12, un reporte de uso). Mover y recortar no se pegan al cuadro
   * —ver «Sub-frame: mover NO se pega»—, así que un `desde`, una `entrada` o una `salida` con seis
   * decimales dejaba el borde entre dos cuadros: una salida de 14,7334 terminó 0,07 ms pasado el borde, y
   * Premiere dibujó en el export el cuadro siguiente del material. Se lleva cada borde al cuadro MÁS
   * CERCANO de la secuencia, como haría la interfaz, y el resumen dice qué se movió.
   *
   * Un clip de AUDIO solo queda exacto: arrastrado no se recuantiza —ver `sincro.md`—, y la sincro fina
   * lo usa. Lo que lleva video, sí: el socio de un audio es su video, y se mueve con el mismo delta. A otra
   * velocidad tampoco: el fin depende de la velocidad, y `velocidadDe` la redondea a cuatro decimales.
   */
  let tpf = null;
  try { tpf = Number(await sequence.getTimebase()); } catch (e) { tpf = null; }
  if (!isFinite(tpf) || tpf <= 0) tpf = null;
  const conVideo = /^V/.test(String(encontrado.pista)) || vinculados.hayVideo === true;
  const tocaBordes = ["desde", "entrada", "salida"].some((k) => typeof params[k] === "number");
  /*
   * A OTRA VELOCIDAD, LA ENTRADA DE LA API VA EN TIEMPO DE CLIP: fuente ÷ velocidad (medido el 2026-10-20, con el
   * cuadro y su timecode quemado como verdad de afuera). Un clip al 200% que mostraba el segundo 6 del material
   * leía `getInPoint` 3, y uno al 50% que mostraba el 2 leía 4; y al revés, poner 5 al 50% mostró el 2,5. Este
   * verbo recibe `entrada` y `salida` en segundos de FUENTE —es lo que dice su contrato— y se las pasaba crudas:
   * `entrada: 7` a un clip al 200% fue el 14 del material, su punto de salida, y lo dejó de LARGO CERO sin un aviso.
   * Se dividen por la velocidad antes de escribir, y lo que se informa se multiplica por ella.
   */
  const vel = await velocidadDe(clip);
  const tocaMaterial = typeof params.entrada === "number" || typeof params.salida === "number";
  if (tocaMaterial && !(typeof vel === "number" && vel > 0)) {
    throw new Error(`"${encontrado.nombre}" en ${encontrado.pista}[${encontrado.indice}] va a ` +
      (vel === null ? "una velocidad que no se pudo leer" : `velocidad ${vel} —invertido—`) +
      ": la entrada y la salida de la API a esa velocidad no están medidas, y pasarlas sin convertir corre el material " +
      "o deja el clip de largo cero. NO se tocó nada. Los bordes, a mano en Premiere.");
  }
  const factor = typeof vel === "number" && vel > 0 ? vel : 1;
  const aApi = (segFuente) => Math.round(segFuente * TICKS_POR_SEGUNDO / factor);
  const enFuente = (t) => (factor === 1 ? t : Object.assign({}, t, {
    entrada: Number((t.entrada * factor).toFixed(3)), desfase: Number((t.entrada * factor - t.desde).toFixed(3)) }));
  const velocidad = tocaBordes && conVideo ? vel : null;
  const alCuadro = conVideo && tpf !== null && velocidad === 1;
  const sinCuadro = tocaBordes && conVideo && !alCuadro
    ? (tpf === null ? "no se pudo leer el timebase" : `va a ${velocidad === null ? "una velocidad que no se pudo leer" : velocidad + "x"}`)
    : null;
  const llevados = [];
  const llevar = (que, pedidoSeg, ticks) => {
    if (!alCuadro) return ticks;
    const q = ticksAlCuadro(ticks, tpf);
    if (q !== ticks) llevados.push(`${que} ${pedidoSeg} → ${(q / TICKS_POR_SEGUNDO).toFixed(6)}`);
    return q;
  };
  const tickDe = (k) => ppro.TickTime.createWithTicks(String(k));
  const seg = (k) => (k / TICKS_POR_SEGUNDO).toFixed(3);

  const acciones = [];
  const pedido = [];

  /*
   * Cada acción se aplica al clip Y a sus vinculados, pero **traducida**, no
   * copiada. `apagado` no se propaga: apagar el video dejando el audio es una
   * operación legítima y la hace quien la pide.
   *
   * La fábrica recibe el clip y su propia foto de ANTES, porque `entrada` y
   * `salida` son puntos adentro del MATERIAL y el material de cada clip arranca
   * donde arranca. Copiarle al socio el mismo número absoluto fue un bug con
   * pérdida de datos, medido el 2026-08-16: un video que empieza en 5 y su
   * audio en 8, pidiendo `salida: 8`, dejaba el video en 3s y el audio en
   * **duración cero** — y Premiere acepta un clip de largo cero.
   *
   * Lo que se conserva entre vinculados es el DELTA sobre el material, que es
   * lo mismo que decir que los dos terminan en el mismo punto del timeline.
   * `desde` ya venía bien porque `createMoveAction` toma un delta.
   *
   * Asume que el par comparte velocidad. Para un vínculo real lo hacen; si
   * alguna vez no, se vería como un desalineado y el verbo lo informa.
   */
  const aTodos = (fabrica) => {
    acciones.push(() => fabrica(clip, kAntes));
    for (let i = 0; i < vinculados.length; i++) {
      const v = vinculados[i], suyo = antesVinculados[i];
      acciones.push(() => fabrica(v, suyo));
    }
  };

  /*
   * Primero los dos deltas, después el ORDEN, y recién después las acciones.
   *
   * Un clip que pasa a un vecino queda FUERA DE ORDEN en la lista de su pista, y Premiere no lo dibuja ni lo
   * exporta: ver `rompeElOrden`. Se rebota ANTES de tocar nada, con el corrimiento TOTAL del arranque: el de
   * `desde` y el de la `entrada`, que lo corre igual que arrastrar el borde izquierdo. Medido el 2026-10-18:
   * bajarle la entrada a un clip de 6 a 4,5 lo llevó de 3 a 1,52 s, por encima del de 2 s, y quedaron siete
   * clips fuera de orden con el verbo dando el cambio por bueno; sólo se miraba `desde` (auditoría 2026-10-17,
   * `orden#3`). A otra velocidad el arranque se corre lo mismo que la entrada de la API, que ya va en tiempo de
   * clip: al 50%, de 4 a 5 llevó el clip de 20 a 21 s, y al 200%, de 3 a 7, de 0 a 4 (medido el 2026-10-20). Antes
   * se dividía por la velocidad, y el chequeo del orden miraba un arranque que no era.
   */
  let dDesde = 0, dEntrada = 0, sDesde = null, iNueva = null;
  if (typeof params.desde === "number") {
    sDesde = llevar("desde", params.desde, Math.round(params.desde * TICKS_POR_SEGUNDO));
    dDesde = sDesde - kAntes.s;
  }
  if (typeof params.entrada === "number") {
    iNueva = llevar("entrada", params.entrada, aApi(params.entrada));
    dEntrada = iNueva - kAntes.i;
  }
  const dInicio = dDesde + dEntrada;
  if (dInicio !== 0) {
    const rotos = await rompeElOrden(sequence, [clip].concat(vinculados), dInicio);
    if (rotos.length) {
      const que = [typeof params.desde === "number" ? `Mover "${encontrado.nombre}" a ${params.desde}s` : null,
        typeof params.entrada === "number"
          ? `${typeof params.desde === "number" ? "y llevar su entrada" : `Llevar la entrada de "${encontrado.nombre}"`} a ${params.entrada}s —el arranque se corre con ella—`
          : null].filter(Boolean).join(" ");
      throw new Error(`${que} lo pasa por encima de ` +
        rotos.map((r) => `${r.pista}[${r.vecino.indice}] (en ${r.vecino.segundos.toFixed(2)}s)`).join(", ") +
        ": el clip quedaría FUERA DE ORDEN en la lista de su pista, y Premiere no lo dibuja ni lo exporta aunque " +
        "`clips` lo lea en su lugar (medido el 2026-09-30). Para llevarlo entre otros clips, lo seguro es moverlo a " +
        "mano en Premiere: `clonar` a la posición nueva y `borrar` el original sirve sólo para un clip SIN audio " +
        "vinculado —el clon no trae el audio y el borrado se lo lleva, y el plano quedaría mudo—. NO se movió nada.");
    }
  }
  if (typeof params.desde === "number") {
    aTodos((c) => c.createMoveAction(tickDe(dDesde)));
    pedido.push(`mover a ${seg(sDesde)}s (delta ${seg(dDesde)}s)`);
  }
  if (typeof params.entrada === "number") {
    aTodos((c, suyo) => c.createSetInPointAction(tickDe(suyo.i + dEntrada)));
    pedido.push(`entrada a ${seg(iNueva * factor)}s de fuente (delta ${seg(dEntrada * factor)}s sobre el material)`);
  }
  let oNueva = null;
  if (typeof params.salida === "number") {
    let o = aApi(params.salida);
    if (alCuadro) {
      /* Lo que tiene que caer en un cuadro es el FIN en la secuencia, no el punto de fuente: a 1x el fin es
         desde + (salida − entrada). Con `entrada` en la misma llamada el in-point mueve el clip, así que
         ahí se lleva al cuadro la DURACIÓN sobre la entrada nueva. */
      const q = iNueva !== null
        ? iNueva + ticksAlCuadro(o - iNueva, tpf)
        : kAntes.i + ticksAlCuadro(kAntes.s + (o - kAntes.i), tpf) - kAntes.s;
      if (q !== o) llevados.push(`salida ${params.salida} → ${(q / TICKS_POR_SEGUNDO).toFixed(6)}`);
      o = q;
    }
    const dSalida = o - kAntes.i;
    oNueva = o;
    aTodos((c, suyo) => c.createSetOutPointAction(tickDe(suyo.i + dSalida)));
    pedido.push(`salida a ${seg(o * factor)}s de fuente (${seg(dSalida * factor)}s de material después de su entrada)`);
  }
  /*
   * NI LARGO CERO NI NEGATIVO (2026-10-20). Premiere acepta un clip de largo cero —no se ve en el timeline, y
   * `revisar` lo encuentra después—, y una entrada pasada la salida lo dejaba así sin aviso: fue lo que hizo la
   * entrada de fuente pasada cruda a un clip al 200%. En unidades de la API la salida es la entrada más la
   * duración en la secuencia, a cualquier velocidad, y el borde que no se pide queda donde está.
   */
  if (tocaMaterial) {
    const inFinal = iNueva !== null ? iNueva : kAntes.i;
    const outFinal = oNueva !== null ? oNueva : kAntes.i + (kAntes.e - kAntes.s);
    const largo = outFinal - inFinal;
    if (largo < (tpf || 1)) {
      throw new Error(`"${encontrado.nombre}" en ${encontrado.pista}[${encontrado.indice}]: con entrada ` +
        `${seg(inFinal * factor)}s y salida ${seg(outFinal * factor)}s de fuente` + (factor !== 1 ? ` (va a ${factor}x)` : "") +
        ` quedaría de ${largo <= 0 ? "largo CERO o negativo" : "menos de un cuadro"}: Premiere lo acepta y el clip deja de verse. ` +
        `Hoy tiene entrada ${seg(kAntes.i * factor)}s y salida ${seg((kAntes.i + kAntes.e - kAntes.s) * factor)}s. NO se tocó nada.`);
    }
  }
  if (typeof params.apagado === "boolean") {
    acciones.push(() => clip.createSetDisabledAction(params.apagado));
    pedido.push(params.apagado ? "apagar" : "prender");
  }

  if (!acciones.length) {
    const a = enFuente(antes);
    return {
      resumen: `"${encontrado.nombre}" en ${encontrado.pista}: ${a.desde}–${a.hasta}s, ` +
               `entrada ${a.entrada}s, desfase ${a.desfase}s. No se pidió ningún cambio.`,
      clip: encontrado.nombre, antes: a, despues: a, cambio: false
    };
  }

  /* El APAGADO también es un cambio (2026-10-18): el veredicto miraba sólo los tiempos, y `apagado` solo
     contestaba «NO CAMBIÓ NADA» habiendo apagado el clip (auditoría 2026-10-17). */
  const pideApagado = typeof params.apagado === "boolean";
  const apagadoDe = async () => { try { return await clip.isDisabled(); } catch (e) { return null; } };
  const apagadoAntes = pideApagado ? await apagadoDe() : null;

  const trAntes = await contarTransicionesPorPista(sequence);
  let excepcion = null;
  try {
    project.lockedAccess(() => {
      transaccion(project, (a) => {
        for (let i = 0; i < acciones.length; i++) a.addAction(acciones[i]());
      }, "editar " + encontrado.nombre);
    });
  } catch (e) {
    excepcion = e && e.message ? e.message : String(e);
  }
  const trCambios = cambiosDeTransiciones(trAntes, await contarTransicionesPorPista(sequence));
  const trPerdidas = trCambios.filter((x) => x.despues < x.antes);

  // La prueba: releer. Una transacción puede "salir bien" sin mover nada. Y en FUENTE, como se pidió.
  const despues = enFuente(await tiemposDe(clip));
  const antesF = enFuente(antes);
  /* EN TICKS (2026-10-12, un reporte de uso): con los segundos redondeados, una salida de 14,7334 llevada a
     14,733333 —0,07 ms— contestó «NO CAMBIÓ NADA», y la transacción había corrido: el export siguiente
     salió distinto. */
  const kDespues = await ticksDe(clip);
  const apagadoDespues = pideApagado ? await apagadoDe() : null;
  const cambioApagado = pideApagado && apagadoAntes !== null && apagadoDespues !== null && apagadoAntes !== apagadoDespues;
  const cambio = kAntes.s !== kDespues.s || kAntes.e !== kDespues.e || kAntes.i !== kDespues.i || cambioApagado;
  const cuadros = (k) => (tpf === null ? null : { desde: enCuadros(k.s, tpf), hasta: enCuadros(k.e, tpf), dura: enCuadros(k.e - k.s, tpf) });
  const cAntes = cuadros(kAntes), cDespues = cuadros(kDespues);
  const entreCuadros = conVideo && cDespues !== null && (!Number.isInteger(cDespues.desde) || !Number.isInteger(cDespues.hasta));

  /*
   * Y releer los vinculados: no alcanza con que se hayan movido, tienen que
   * haber quedado ALINEADOS. Un vinculado que se movió otra cantidad está
   * desincronizado, que es el fallo que esto viene a evitar.
   */
  const desalineados = [];
  for (let i = 0; i < vinculados.length; i++) {
    const ahora = await tiemposDe(vinculados[i]);
    /* En TICKS (2026-10-18), como `cambio`: el vínculo se deduce por ticks IGUALES, y un socio corrido
       menos de medio milisegundo ya no es socio, aunque los segundos redondeados digan lo mismo. */
    const kv = await ticksDe(vinculados[i]);
    if (kv.s !== kDespues.s || kv.e !== kDespues.e) {
      /*
       * El rango ENTERO y contra qué se compara, no solo el `desde`.
       *
       * Antes decía `300s → 300s` cuando el desalineado estaba en el final: los
       * dos números salían iguales y el aviso se leía como ruido. Pasó de
       * verdad —un clip quedó en 5s y el otro en 10s— y el mensaje no dejaba
       * verlo. Un aviso que no muestra la diferencia que denuncia no sirve.
       */
      desalineados.push(
        `${ahora.desde}–${ahora.hasta}s cuando debía quedar en ${despues.desde}–${despues.hasta}s`
      );
    }
  }

  return {
    resumen:
      `"${encontrado.nombre}" en ${encontrado.pista}: ` +
      `${antesF.desde}–${antesF.hasta}s (entrada ${antesF.entrada}s) → ` +
      `${despues.desde}–${despues.hasta}s (entrada ${despues.entrada}s, desfase ${despues.desfase}s)` +
      (factor !== 1 ? ` · a ${factor}x: entradas en segundos de FUENTE` : "") +
      (cDespues ? ` · cuadros ${cDespues.desde}–${cDespues.hasta} (${cDespues.dura})` : "") +
      (llevados.length ? ` · al cuadro más cercano: ${llevados.join(", ")}` : "") +
      (sinCuadro ? ` · OJO: los bordes van sin llevar al cuadro: ${sinCuadro}` : "") +
      (entreCuadros ? " · OJO: un borde quedó ENTRE cuadros, y Premiere dibuja el cuadro que el clip toca apenas" : "") +
      (vinculados.length && tocaBordes ? ` · ${vinculados.length} vinculado(s) movidos con él` : "") +
      (pideApagado ? ` · apagado: ${apagadoAntes === null ? "?" : apagadoAntes ? "sí" : "no"} → ${apagadoDespues === null ? "?" : apagadoDespues ? "sí" : "no"}` +
        (params.apagado && vinculados.length ? `; SÓLO este clip: su audio vinculado sigue sonando —para apagar el plano entero, \`desactivar\`—` : "") : "") +
      (desalineados.length
        ? ` · OJO: ${desalineados.length} quedaron DESALINEADOS (${desalineados.join(", ")})`
        : "") +
      (trPerdidas.length
        ? ` · OJO: SE LLEVÓ TRANSICIONES: ${trPerdidas.map((x) => `${x.pista} ${x.antes} → ${x.despues}`).join(", ")}. ` +
          "Recortar el borde que toca un fundido lo saca, aunque sea un cuadro (medido); se vuelve a poner con `transicion`"
        : "") +
      (trCambios.length > trPerdidas.length ? ` · transiciones: ${trCambios.filter((x) => x.despues > x.antes).map((x) => `${x.pista} ${x.antes} → ${x.despues}`).join(", ")}` : "") +
      (excepcion ? ` · excepción: ${excepcion}` : "") +
      (cambio ? " · un Cmd+Z lo deshace" : " · NO CAMBIÓ NADA"),
    transiciones: trCambios,
    clip: encontrado.nombre,
    pista: encontrado.pista,
    pedido: pedido,
    antes: antesF,
    despues: despues,
    velocidad: vel,
    cuadros: { antes: cAntes, despues: cDespues },
    alCuadro: llevados,
    entreCuadros: entreCuadros,
    vinculados: vinculados.length,
    desalineados: desalineados,
    cambio: cambio,
    apagado: pideApagado ? { antes: apagadoAntes, despues: apagadoDespues } : undefined,
    excepcion: excepcion
  };
}

/**
 * Selecciona un clip por pista e índice, o por nombre.
 *
 * `setSelection` existe y `TrackItemSelection` tiene addItem/removeItem, pero no
 * está documentado cómo se arma una selección vacía. Se prueban las vías en
 * orden y se informa cuál anduvo; si fallan todas, el error dice qué ofrece la
 * clase de verdad, así el próximo intento no es otra adivinanza.
 *
 * La prueba de que funcionó NO es que setSelection no tire: es releer la
 * selección después y ver que el clip sea el que se pidió.
 */
async function seleccionar(params) {
  const { sequence } = await getProyectoYSecuencia();

  /*
   * Buscar con ubicarClip y NO con un escaneo propio. La primera versión tenía
   * su propio recorrido, quedó video-only cuando ubicarClip aprendió de audio, y
   * el síntoma fue que "A1" no existía para este verbo aunque `clips` lo listaba.
   * Dos caminos de código para la misma pregunta divergen siempre.
   */
  const encontrado = await ubicarClip(sequence, params);
  const objetivo = encontrado.clip;
  const dondeEsta = { pista: encontrado.pista, indice: encontrado.indice, nombre: encontrado.nombre };

  /*
   * `vinculados: true` suma a la selección el resto del PLANO (2026-12-11). Sin esto se selecciona UN clip, y lo
   * que el editor —o un macro— le hace a la selección va sólo a ése: un Speed/Duration por Keyboard Maestro puso
   * el video al 50 % y dejó su audio vinculado a 1x, la mitad de largo y sin aviso. Los socios salen de
   * `sociosDe`, el único emparejador; y si no puede decir de quién es el audio, REBOTA antes de tocar la
   * selección: medio plano seleccionado es justo lo que esto viene a evitar.
   */
  let socios = [];
  if (params.vinculados === true) {
    const r = (await sociosDe(sequence, [objetivo], await esClipDeVideo(objetivo)))[0];
    if (r.motivo) {
      throw new Error(
        `No se seleccionó nada: no se pueden deducir los vinculados de ${dondeEsta.pista}[${dondeEsta.indice}] ` +
        `"${dondeEsta.nombre}" — ${r.motivo}. Sin \`vinculados\` se selecciona sólo ese clip.`
      );
    }
    socios = r.socios;
  }

  // 2) Armar la selección. Las vías, de la más limpia a la más artesanal.
  const intentos = [];
  let via = null;

  const armar = [
    ["TrackItemSelection.createEmpty", () => ppro.TrackItemSelection.createEmpty()],
    ["new TrackItemSelection", () => new ppro.TrackItemSelection()],
    ["reusar getSelection y vaciarla", async () => {
      const s = await sequence.getSelection();
      const previos = await s.getTrackItems();
      for (let i = 0; i < previos.length; i++) s.removeItem(previos[i]);
      return s;
    }]
  ];

  for (let i = 0; i < armar.length && !via; i++) {
    try {
      const s = await armar[i][1]();
      if (!s) { intentos.push(armar[i][0] + ": devolvió " + s); continue; }
      // addItem a veces pide un segundo argumento (¿incluir vinculados?): se
      // prueban las dos formas antes de descartar la vía entera.
      try { s.addItem(objetivo); }
      catch (e) { s.addItem(objetivo, true); }
      for (const so of socios) {
        try { s.addItem(so.clip); }
        catch (e) { s.addItem(so.clip, true); }
      }
      await sequence.setSelection(s);
      via = armar[i][0];
    } catch (e) {
      intentos.push(armar[i][0] + ": " + (e && e.message ? e.message : e));
    }
  }

  /*
   * 3) La única prueba que vale: releer. Y lo que se relee es EL CLIP, no su nombre (2026-10-18, auditoría
   * `relectura#16`). Todas las tomas de un medio se llaman igual, y con Selection Follows Playhead la que queda
   * seleccionada cuando `setSelection` no aplica es justo otra toma del mismo medio: comparar el nombre la daba
   * por buena, y `cortesDeEscena` corría el análisis —también en modo cortar— sobre el clip equivocado. Se
   * busca el objetivo EN la selección: por identidad, que la API mantiene entre lecturas, o por pista, tipo,
   * arranque y nombre.
   */
  const ahora = await getClipSeleccionado(sequence);
  const nombreAhora = ahora ? String(await ahora.clip.getName()) : null;
  const indicePista = (v) => (v && typeof v === "object" && typeof v.value === "number" ? v.value : v);
  const arranqueObjetivo = String((await objetivo.getStartTime()).ticks);
  let pistaObjetivo = null;
  try { pistaObjetivo = indicePista(await objetivo.getTrackIndex()); } catch (e) { pistaObjetivo = null; }
  const objetivoEsVideo = await esClipDeVideo(objetivo);
  const esElObjetivo = async (x) => {
    if (!x) return false;
    if (x === objetivo) return true;
    try {
      if (String((await x.getStartTime()).ticks) !== arranqueObjetivo) return false;
      if (String(await x.getName()) !== dondeEsta.nombre) return false;
      if ((await esClipDeVideo(x)) !== objetivoEsVideo) return false;
      return pistaObjetivo !== null && indicePista(await x.getTrackIndex()) === pistaObjetivo;
    } catch (e) { return false; }
  };
  let enSeleccion = [];
  try { enSeleccion = (await (await sequence.getSelection()).getTrackItems()) || []; } catch (e) { enSeleccion = []; }
  let quedo = false;
  for (const x of enSeleccion) if (await esElObjetivo(x)) { quedo = true; break; }

  /* Los socios se releen igual que el objetivo: por identidad, o por arranque y nombre entre los que NO son el
     objetivo. Y se CUENTAN: con uno de menos la selección es medio plano, y se dice cuál faltó. */
  const sociosFaltan = [];
  for (const so of socios) {
    let esta = enSeleccion.indexOf(so.clip) !== -1;
    if (!esta) {
      let ini = null;
      try { ini = String((await so.clip.getStartTime()).ticks); } catch (e) { ini = null; }
      const esV = so.pista.charAt(0) === "V";
      const nPista = Number(so.pista.slice(1)) - 1;
      for (const x of enSeleccion) {
        try {
          if (String((await x.getStartTime()).ticks) !== ini) continue;
          if ((await esClipDeVideo(x)) !== esV) continue;
          if (indicePista(await x.getTrackIndex()) === nPista) { esta = true; break; }
        } catch (e) { /* no se pudo leer: no cuenta como presente */ }
      }
    }
    if (!esta) sociosFaltan.push(`${so.pista}[${so.indice}]`);
  }
  const sociosTxt = socios.map((so) => `${so.pista}[${so.indice}]`);

  if (!quedo && !via) {
    let ofrece = [];
    try { ofrece = Object.getOwnPropertyNames(ppro.TrackItemSelection).sort(); } catch (e) { /* nada */ }
    throw new Error(
      `No se pudo armar la selección. Intentos: ${intentos.join(" | ")}. ` +
      `TrackItemSelection ofrece: ${ofrece.join(", ") || "<no se pudo reflejar>"}.`
    );
  }

  return {
    resumen: quedo
      ? `Seleccionado "${dondeEsta.nombre}" en ${dondeEsta.pista}[${dondeEsta.indice}] (vía ${via}).` +
        (params.vinculados === true
          ? (socios.length
              ? (sociosFaltan.length
                  ? ` De sus ${socios.length} vinculado(s) NO QUEDARON en la selección: ${sociosFaltan.join(", ")}.`
                  : ` Con sus ${socios.length} vinculado(s): ${sociosTxt.join(", ")}.`)
              : " No tiene vinculados.")
          : "")
      : `setSelection no tiró (vía ${via}) pero ${dondeEsta.pista}[${dondeEsta.indice}] NO está en la selección: ` +
        `el seleccionado es ${nombreAhora ? `"${nombreAhora}"` : "ninguno"}` +
        (nombreAhora === dondeEsta.nombre ? ", OTRO clip con el mismo nombre" : "") + ". NO SE SELECCIONÓ.",
    pedido: dondeEsta,
    seleccionadoAhora: nombreAhora,
    quedo: quedo,
    vinculados: params.vinculados === true ? sociosTxt : undefined,
    vinculadosFaltan: params.vinculados === true ? sociosFaltan : undefined,
    via: via,
    intentos: intentos
  };
}

async function estado() {
  /*
   * NO EXIGE SECUENCIA. Antes usaba `getProyectoYSecuencia`, así que en un proyecto recién creado
   * —o en cualquiera sin secuencias— tiraba "Hay un proyecto abierto pero ninguna secuencia
   * activa": el verbo de ORIENTACIÓN negándose justo cuando más falta hace saber dónde se está
   * parado. Apareció el 2026-08-29 probando `crearProyecto`, que deja un proyecto vacío.
   *
   * Ahora informa el proyecto igual y dice que no hay secuencia, que es la respuesta correcta.
   */
  const project = await getProyecto();
  const sequence = await project.getActiveSequence();
  if (!sequence) {
    const nom = project.path
      ? String(project.path).split("/").pop().replace(/\.prproj$/i, "")
      : (project.name ? String(project.name) : "sin guardar");
    return {
      resumen: `[${nom}] SIN SECUENCIA ACTIVA · el proyecto está abierto y no hay ninguna secuencia ` +
               "puesta al frente. Los verbos que no la necesitan: " + VERBOS_SIN_SECUENCIA + ".",
      info: { secuencia: null, proyecto: project.path || null, proyectoNombre: nom, haySecuencia: false }
    };
  }

  // OJO: no existe settings.videoFrameWidth. El método real es
  // getVideoFrameRect(), que devuelve un RectF {width, height}.
  const settings = await sequence.getSettings();
  const rect = await settings.getVideoFrameRect();
  const fps = await settings.getVideoFrameRate();
  /* Y el RELOJ. "@ 30fps" era verdad en el evento; lo que estaba mal era lo que no decia: un reloj
     de 59,94 DF que hacia leer la mitad de la duracion. */
  const relojCodigo = await leerReloj(settings);

  const info = {
    secuencia: sequence.name,
    ancho: rect.width,
    alto: rect.height,
    fps: fps && fps.value ? fps.value : null,
    reloj: nombreReloj(relojCodigo),
    relojCodigo: relojCodigo,
    pistasDeVideo: await sequence.getVideoTrackCount(),
    // El audio también: informar solo las pistas de video es mentir por omisión
    // sobre qué hay abierto, y fue parte de por qué el bridge lo ignoraba.
    pistasDeAudio: await sequence.getAudioTrackCount(),
    proyecto: project.path,
    /* El nombre suelto, para el resumen. `project.path` puede venir vacío en un proyecto sin
     * guardar, y ahí se dice eso en vez de mostrar una cadena vacía. */
    proyectoNombre: project.path ? String(project.path).split("/").pop().replace(/\.prproj$/i, "")
                                 : (project.name ? String(project.name) : "sin guardar"),
    clipSeleccionado: null,
    pistaDelClip: null,
    seleccionEsAudio: false,
    /* Los in/out de la SECUENCIA, porque definen el largo de un export sin que nada lo diga.
     * `exportSequence` los respeta: en un corporativo un out viejo dejo 3,44s de negro al final y la
     * unica forma de detectarlo fue medir el archivo de afuera. Un dato que se paga asi de caro
     * tiene que estar en el verbo que uno llama para orientarse. Aca solo se LEE. */
    inOut: null,
    marcaInOut: null,
    finSecuencia: null
  };

  try {
    const iP = await sequence.getInPoint(), oP = await sequence.getOutPoint();
    const finP = aSegundos(await sequence.getEndTime());
    const di = aSegundos(iP), ha = aSegundos(oP);
    info.finSecuencia = Number(finP.toFixed(3));
    info.inOut = { desde: Number(di.toFixed(3)), hasta: Number(ha.toFixed(3)) };
    /* Se informan los NUMEROS CRUDOS y aparte la clasificacion: los getters no devuelven lo
     * mismo en todos los casos —estaba escrito que sin marca dan 0 y el final, y el 2026-08-27
     * en un multicamara dieron -400000— asi que el verbo dice que leyo y no solo que concluyo. */
    if (Math.abs(di) > 1e5 || Math.abs(ha) > 1e5) info.marcaInOut = "sin marca (sentinel)";
    else if (Math.abs(di) < 0.001 && Math.abs(ha - finP) < 0.05) info.marcaInOut = "abarca todo";
    else info.marcaInOut = "RECORTA";
  } catch (e) { info.inOut = null; info.marcaInOut = null; }

  const sel = await getClipSeleccionado(sequence);
  if (sel) {
    info.clipSeleccionado = String(await sel.clip.getName());
    info.seleccionEsAudio = !!sel.esAudio;
    // trackIndex es -1 para audio: ubicarPistaDeClip solo recorre video.
    info.pistaDelClip = sel.trackIndex >= 0 ? sel.trackIndex + 1 : null;
  }

  return {
    /* EL PROYECTO VA PRIMERO, y no es cosmético.
     *
     * El dato estaba —`info.proyecto` sale de `project.path`— pero NO en el resumen, que es lo
     * único que uno lee. Así que el verbo de orientación más básico no decía dónde estabas
     * parado, y el nombre de la SECUENCIA se leía como si fuera el del proyecto: en el de un videoclip
     * la secuencia se llamaba "NOMBRE DEL PROYECTO ROUGH CUT CLAUDE", así que la
     * confusión pasaba desapercibida.
     *
     * Costó tres llamadas el 2026-08-22: Premiere había cambiado el foco al proyecto de prueba
     * y yo interrogaba `medios` y `bins` creyendo que contestaban sobre el de un corporativo. Fueron
     * lecturas, así que no hubo daño — pero un `borrar` con la misma confusión habría barrido
     * el timeline del proyecto equivocado, y nada lo habría avisado.
     *
     * Va el nombre del archivo, no la ruta entera: la ruta llena el resumen y lo que identifica
     * es el nombre. La ruta completa sigue en `info.proyecto`. */
    resumen:
      `[${info.proyectoNombre || "proyecto ?"}] ${info.secuencia} · ${info.ancho}x${info.alto} @ ${info.fps || "?"}fps · ` +
      (relojDesparejo(info.relojCodigo, info.fps)
        ? `OJO: el RELOJ cuenta en ${info.reloj} y la secuencia es de ${info.fps}fps: la regla muestra otros ` +
          `números (Sequence → Sequence Settings → Display Format) · `
        : "") +
      `${info.pistasDeVideo} pistas de video y ${info.pistasDeAudio} de audio · ` +
      (info.clipSeleccionado
        ? `seleccionado: "${info.clipSeleccionado}"` +
          (info.pistaDelClip ? ` en V${info.pistaDelClip}` : info.seleccionEsAudio ? " (de audio)" : "")
        : "sin clip seleccionado") +
      /* El aviso va en el RESUMEN y no solo en `info`: un dato que esta en la respuesta y no en
       * el resumen es un dato que no esta. Ya se pago una vez, con el nombre del proyecto. */
      (info.marcaInOut === "RECORTA"
        ? ` · OJO: in/out ${info.inOut.desde.toFixed(2)}–${info.inOut.hasta.toFixed(2)}s sobre una ` +
          `secuencia que termina en ${info.finSecuencia.toFixed(2)}s: eso RECORTA el export. Opt+X los saca.`
        : (info.inOut ? ` · in/out ${info.inOut.desde.toFixed(2)}–${info.inOut.hasta.toFixed(2)} (${info.marcaInOut})` : "")),
    info: info
  };
}

async function motion(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  /* El clip se puede nombrar (2026-10-01), como en `keyframe`: con «Selection Follows Playhead», mover el
     playhead cambia la selección. */
  const sel = await clipPedidoOSeleccionado(sequence, params);
  const nombreClip = String(await sel.clip.getName());
  const rango = await tiemposDe(sel.clip);
  const donde = typeof sel.indice === "number" ? `${sel.pista}[${sel.indice}]`
    : "el SELECCIONADO" + (typeof sel.trackIndex === "number" && sel.trackIndex >= 0 ? `, en V${sel.trackIndex + 1}` : "");

  const comp = await getComponente(sel.clip, "Motion");
  if (!comp) throw new Error(`El clip "${nombreClip}" no tiene componente Motion.`);

  /*
   * EL RELOJ DEL MATERIAL, y esto era un bug medido el 2026-08-25.
   *
   * Los keyframes de un param viven en el tiempo del MATERIAL, no en el de la secuencia.
   * `motion` le pasaba el playhead CRUDO a `valorEnTiempo`, sin convertir, y eso no daba un
   * valor corrido: daba uno CONSTANTE. Con el clip `FX3_3602.MP4` en 346,12s y dos keyframes
   * de Position:
   *
   *     playhead    motion (roto)        param (bien)
   *       352s      (0.800, 0.500)       x = 0.234
   *       367s      (0.800, 0.500)       x = 0.491
   *       383s      (0.800, 0.500)       x = 0.766
   *
   * 0,8 es el valor del ÚLTIMO keyframe: el tick de secuencia (352) cae muy pasado el rango
   * del param —que en material termina cerca de los 39s— y Premiere CLAMPEA al último. Así
   * que el verbo contestaba con confianza un número que no era el del playhead.
   *
   * Apareció leyendo el nest animado de VIDEO 1 en el proyecto de un corporativo: 20 keyframes de
   * posición, la tarjeta visiblemente en dos lugares distintos, y `motion` devolviendo
   * (0.500, 0.450) en los cuatro instantes. El corolario que importa: **no se puede "copiar
   * el Motion" de un clip animado leyéndolo con este verbo** — devolvía una constante.
   *
   * `param` ya lo hacía bien y era la referencia a la mano.
   */
  const reloj = await relojDelClip(sel.clip);
  const enSecuencia = await sequence.getPlayerPosition();
  const playhead = reloj.aMaterial(enSecuencia);
  /* Y con el clip nombrado, el playhead puede no estar sobre él: un param animado leído fuera del clip da el
     valor del BORDE —el primer o el último keyframe—, que no es el de ningún instante del clip. */
  const segPlayhead = Number(aSegundos(enSecuencia).toFixed(3));
  const fuera = segPlayhead < rango.desde || segPlayhead > rango.hasta;
  const salida = {};

  /*
   * El param de escala CAMBIA DE NOMBRE según la casilla *Uniform Scale*: se
   * llama "Scale" si está tildada y "Scale Height" si no. (El param sin nombre
   * que aparece entre medio es la casilla misma, que no tiene displayName.)
   *
   * Pedirlo con el nombre fijo funciona en los clips donde la casilla está
   * tildada y devuelve null en los otros, que es como se descubrió: un clip con
   * la casilla apagada reportó "Scale: null" teniendo escala de sobra.
   */
  const escala = getParametro(project, comp, "Scale") ? "Scale" : "Scale Height";
  const nombres = ["Position", escala, "Scale Width"];
  for (let i = 0; i < nombres.length; i++) {
    const p = getParametro(project, comp, nombres[i]);
    if (!p) { salida[nombres[i]] = null; continue; }
    const crudo = await valorEnTiempo(project, p, playhead);
    const valor = nombres[i] === "Position" ? aPunto(crudo) : aNumero(crudo);
    salida[nombres[i]] = { valor: valor, keyframes: contarKeyframes(project, p) };
    // Solo cuando el normalizador no supo qué hacer: así el diagnóstico viaja
    // con el dato en vez de obligar a otra corrida para averiguarlo.
    if (valor === null) salida[nombres[i]].visto = describirValor(crudo);
  }

  const pos = salida.Position && salida.Position.valor;
  return {
    resumen:
      `"${nombreClip}" (${donde}, de ${rango.desde} a ${rango.hasta}s) · pos ${pos ? `(${pos.x.toFixed(3)}, ${pos.y.toFixed(3)})` : "?"} · ` +
      `${escala} ${salida[escala] ? salida[escala].valor : "?"} · ` +
      `keyframes pos/escala ${salida.Position ? salida.Position.keyframes : "?"}/${salida[escala] ? salida[escala].keyframes : "?"}` +
      (fuera ? ` · OJO: el playhead (${segPlayhead}s) está FUERA del clip: lo animado se lee en su borde, no en un instante del clip` : ""),
    clip: nombreClip,
    pista: typeof sel.indice === "number" ? sel.pista : null,
    indice: typeof sel.indice === "number" ? sel.indice : null,
    playheadFueraDelClip: fuera,
    // Cómo se llama la escala acá, para que quien vaya a escribir use ese nombre
    // y no el del otro caso.
    paramDeEscala: escala,
    escalaUniforme: escala === "Scale",
    params: salida
  };
}

/**
 * Escribe uno o varios keyframes en un param de cualquier efecto.
 *
 * DOS TRANSACCIONES EN TOTAL, no dos por keyframe. Con veinticinco keyframes,
 * de a uno serían cincuenta Cmd+Z para deshacer una sola animación; así es uno.
 *
 * El orden de las llamadas no es decorativo: el keyframe se CREA adentro de
 * lockedAccess porque es una referencia de la API, y su `position` se asigna
 * AFUERA, porque adentro no toma.
 *
 * Los tiempos entran en segundos de SECUENCIA y se convierten al reloj del
 * material, que es donde viven los keyframes. Ver relojDelClip.
 */
async function keyframe(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  /*
   * EL CLIP SE PUEDE NOMBRAR (2026-10-01). Sólo tomaba el seleccionado, y con «Selection Follows Playhead» prendido
   * —en esta máquina lo está: `MZ.Prefs.SelectionFollowsPlayhead` en las prefs de 26.0— mover el playhead
   * SELECCIONA el clip que queda debajo. Medido en el proyecto de prueba: se seleccionó V1[1] (3–6 s), se movió el
   * playhead a 1 s y el keyframe se escribió en V1[0]. Con `pista` e `indice`, o `nombre`, el destino no depende
   * de la selección; sin ellos se sigue usando, y el resumen dice qué clip era y dónde está.
   */
  const sel = await clipPedidoOSeleccionado(sequence, params);
  const nombreClip = String(await sel.clip.getName());
  const donde = typeof sel.indice === "number" ? `${sel.pista}[${sel.indice}]`
    : "el SELECCIONADO" + (typeof sel.trackIndex === "number" && sel.trackIndex >= 0 ? `, en V${sel.trackIndex + 1}` : "");
  const nombreEfecto = params.efecto || "Motion";
  const nombreParam = params.param;

  const ef = await componenteElegido(sel.clip, nombreEfecto, params.indiceEfecto);
  const comp = ef.comp;
  if (comp) exigirUnaAparicion(ef, nombreEfecto, nombreClip);
  if (!comp) {
    const chain = await sel.clip.getComponentChain();
    const n = await chain.getComponentCount();
    const hay = [];
    for (let i = 0; i < n; i++) hay.push(String(await (await chain.getComponentAtIndex(i)).getDisplayName()));
    throw new Error(`"${nombreClip}" no tiene un efecto "${nombreEfecto}". Tiene: ${hay.join(", ")}.`);
  }

  const p = getParametro(project, comp, nombreParam);
  if (!p) {
    throw new Error(
      `El efecto "${nombreEfecto}" de "${nombreClip}" no expuso "${nombreParam}". Tiene: ` +
      listarParams(project, comp).join(", ")
    );
  }

  /*
   * Dos formas de pedirlo: `lista` para animar, o valor suelto para un keyframe
   * en el playhead. La segunda es la primera con un elemento, así que se
   * normaliza acá y abajo hay un solo camino.
   */
  const reloj = await relojDelClip(sel.clip);
  const playhead = await sequence.getPlayerPosition();

  const pedidos = Array.isArray(params.lista) && params.lista.length
    ? params.lista
    : [{ segundos: aSegundos(playhead), valor: params.valor, db: params.db, x: params.x, y: params.y }];
  const nivel = esNivelDeAudio(nombreEfecto, nombreParam);

  const puntos = [];
  for (let i = 0; i < pedidos.length; i++) {
    const e = pedidos[i];
    if (e.db !== undefined && !nivel) {
      throw new Error(`\`db\` es solo para Volume > Level; "${nombreEfecto} > ${nombreParam}" se escribe con \`valor\`. NO se escribió nada.`);
    }
    const v = nivel ? nivelPedido(e, `el keyframe ${i}`) : e.valor;
    let valor;
    if (typeof e.x === "number" && typeof e.y === "number") {
      valor = new ppro.PointF(e.x, e.y);
    } else if (typeof v === "number" || typeof v === "boolean") {
      // Booleano incluido: hay params que son casillas, como Volume > Mute.
      valor = v;
    } else {
      throw new Error(
        `El keyframe ${i} no trae ni "valor" ni el par x/y. Llegó: ${JSON.stringify(e)}. ` +
        "Los params de punto (Position, Anchor Point) piden x e y; el resto, valor."
      );
    }
    const seg = typeof e.segundos === "number" ? e.segundos : aSegundos(playhead);
    puntos.push({ valor: valor, tick: reloj.aMaterial(aTick(seg)), segundos: seg });
  }

  /*
   * LOS PUNTOS TIENEN QUE CAER ADENTRO DEL CLIP (2026-09-30, un reporte de uso). Un PNG recortado de cabeza
   * —el editor le había sacado 6 s del principio— recibió una lista con 17 puntos ANTES de su comienzo:
   * Premiere los escribió en el borde, el último pisó a los demás y el verbo no dijo nada, así que la
   * barra arrancó en otra x. Escribir fuera del clip nunca es lo pedido: se rebota ANTES de escribir,
   * nombrando los puntos. Medio cuadro de tolerancia en los bordes, para no rechazar el último cuadro.
   */
  let tpf = null;
  try { tpf = Number(await sequence.getTimebase()); } catch (e) { tpf = null; }
  const medioCuadro = isFinite(tpf) && tpf > 0 ? tpf / 2 : TICKS_POR_SEGUNDO / 100;
  const rango = await tiemposDe(sel.clip);
  const margen = medioCuadro / TICKS_POR_SEGUNDO;
  const afuera = puntos.filter((x) => x.segundos < rango.desde - margen || x.segundos > rango.hasta + margen);
  if (afuera.length) {
    const enLista = Array.isArray(params.lista) && params.lista.length;
    throw new Error((enLista
      ? `${afuera.length} de ${puntos.length} keyframe(s) caen FUERA de "${nombreClip}", que va de ${rango.desde} a ` +
        `${rango.hasta}s en la secuencia: ${afuera.slice(0, 6).map((x) => x.segundos + "s").join(", ")}` +
        `${afuera.length > 6 ? ` y ${afuera.length - 6} más` : ""}. Premiere los escribiría en el borde y el último pisaría ` +
        "a los demás. NO se escribió nada: sacalos de la lista, o estirá el clip primero."
      : `El playhead está en ${Number(afuera[0].segundos.toFixed(3))}s, FUERA de "${nombreClip}" (${rango.desde} a ` +
        `${rango.hasta}s): el keyframe caería en el borde del clip. NO se escribió nada: poné el playhead adentro, o pasá \`segundos\`.`));
  }

  const antes = contarKeyframes(project, p);
  let excepcion = null;

  /*
   * QUÉ TIEMPOS YA TENÍAN KEYFRAME. Escribir sobre uno existente lo REEMPLAZA y el conteo no se
   * mueve, así que el veredicto por conteo decía «NO SE ESCRIBIÓ NADA» sobre 54 keyframes
   * sobrescritos (un reporte de uso, 2026-09-30): el falso negativo que invita a repetir la escritura. Se
   * leen los TIEMPOS —una lectura, sin valores— y se emparejan a medio cuadro, como `borrarKeyframe`.
   */
  let previos = [];
  try {
    project.lockedAccess(() => {
      const ts = p.getKeyframeListAsTickTimes();
      if (ts) for (let i = 0; i < ts.length; i++) previos.push(Number(ts[i].ticks));
    });
  } catch (e) { previos = null; }
  const ocupados = previos === null ? [] : puntos.filter((x) => previos.some((t) => Math.abs(t - Number(x.tick.ticks)) <= medioCuadro));

  /*
   * Activar keyframes es una transacción SEPARADA de agregarlos, así que el
   * deshacer puede costar uno o dos Cmd+Z. executeTransaction devuelve si hizo
   * algo: en un param que ya estaba activado no genera entrada de deshacer.
   *
   * Se cuenta en vez de suponerse porque decir "un Cmd+Z" cuando son dos deja al
   * usuario con medio cambio puesto y creyendo que lo sacó entero.
   */
  let transacciones = 0;
  let puso = false;

  try {
    project.lockedAccess(() => {
      const activo = transaccion(project, (acciones) => {
        acciones.addAction(p.createSetTimeVaryingAction(true));
      }, "activar keyframes");
      if (activo) transacciones++;
    });

    const creados = [];
    project.lockedAccess(() => {
      for (let i = 0; i < puntos.length; i++) creados.push(p.createKeyframe(puntos[i].valor));
    });
    for (let i = 0; i < creados.length; i++) creados[i].position = puntos[i].tick;

    project.lockedAccess(() => {
      puso = transaccion(project, (acciones) => {
        for (let i = 0; i < creados.length; i++) acciones.addAction(p.createAddKeyframeAction(creados[i]));
      }, puntos.length === 1 ? "agregar keyframe" : "agregar " + puntos.length + " keyframes");
      if (puso) transacciones++;
    });
  } catch (e) {
    excepcion = e && e.message ? e.message : String(e);
  }

  const despues = contarKeyframes(project, p);

  /*
   * LOS REEMPLAZADOS SE COMPRUEBAN POR VALOR, pero de a pocos: dos lecturas como mucho, la primera
   * y la última. Leer valores en volumen tiró Premiere, y una lista de 54 lo sería.
   * Las dos prueban que la transacción escribió; que las 54 hayan entrado lo sigue diciendo el
   * booleano de la transacción, y se dice así.
   */
  const comprobados = [];
  if (!excepcion && ocupados.length) {
    const muestra = ocupados.length > 1 ? [ocupados[0], ocupados[ocupados.length - 1]] : [ocupados[0]];
    for (const x of muestra) {
      let leido = null;
      try { leido = await valorEnTiempo(project, p, x.tick); } catch (e) { leido = null; }
      const pt = aPunto(leido), num = aNumero(leido);
      const pedido = x.valor;
      let igual = null;
      if (pedido && typeof pedido === "object" && pt) igual = Math.abs(pt.x - pedido.x) < 1e-4 && Math.abs(pt.y - pedido.y) < 1e-4;
      else if (typeof pedido === "number" && num !== null && num !== undefined) igual = Math.abs(Number(num) - pedido) < 1e-4;
      else if (typeof pedido === "boolean") igual = aBooleano(leido) === pedido;
      comprobados.push({ segundos: x.segundos, igual: igual });
    }
  }
  const nuevos = Math.max(0, despues - antes);
  const reemplazoConfirmado = comprobados.length > 0 && comprobados.every((c) => c.igual === true);
  const reemplazoDudoso = comprobados.some((c) => c.igual === false);
  const escribio = nuevos > 0 || (ocupados.length > 0 && puso && !reemplazoDudoso);

  // Releer DÓNDE quedaron, no solo cuántos: un keyframe en el tiempo equivocado
  // cuenta igual que uno bien puesto, y es el error que el reloj del material
  // provoca sin avisar.
  const quedaron = [];
  try {
    project.lockedAccess(() => {
      const ts = p.getKeyframeListAsTickTimes();
      if (ts) for (let i = 0; i < ts.length; i++) quedaron.push(Number(reloj.aSegundosDeSecuencia(ts[i]).toFixed(3)));
    });
  } catch (e) { /* ilegible */ }

  return {
    resumen:
      `${nombreEfecto} > ${nombreParam} en "${nombreClip}" (${donde}, de ${rango.desde} a ${rango.hasta}s): keyframes ${antes} → ${despues}` +
      (excepcion ? ` (excepción: ${excepcion})` : "") + avisoDeAparicion(ef, nombreEfecto) +
      (ocupados.length
        ? ` · ${ocupados.length} de ${puntos.length} caían sobre un keyframe que YA estaba: se REEMPLAZAN y el conteo no los muestra` +
          (comprobados.length
            ? (reemplazoConfirmado ? ` · releído el valor en ${comprobados.map((c) => c.segundos).join("s y ")}s: ES EL PEDIDO`
              : reemplazoDudoso ? ` · OJO: releído en ${comprobados.map((c) => c.segundos + "s " + (c.igual ? "bien" : "DISTINTO")).join(", ")}: NO QUEDÓ COMO SE PIDIÓ`
              : ` · el valor no se pudo comparar`)
            : "") +
          ` · transacción ${JSON.stringify(puso)}`
        : "") +
      (escribio
        ? ` en ${quedaron.join("s, ")}s` +
          (reloj.velocidad !== 1 ? ` (clip a ${reloj.velocidad}x)` : "") +
          ` · se deshace con ${transacciones} Cmd+Z` +
          (transacciones > 1 ? " (uno agrega los keyframes, otro activa el param)" : "")
        : " · NO SE ESCRIBIÓ NADA") +
      (nivel ? ` · pedidos en ${puntos.map((x) => textoDb(x.valor)).join(", ")} · ${ESCALA_NIVEL}` : ""),
    clip: nombreClip,
    pista: typeof sel.indice === "number" ? sel.pista : null,
    indice: typeof sel.indice === "number" ? sel.indice : null,
    efecto: nombreEfecto,
    param: nombreParam,
    pedidos: puntos.map((x) => x.segundos),
    quedaronEnSegundos: quedaron,
    desfaseDelMaterialEnSegundos: Number(reloj.desfaseSegundos.toFixed(3)),
    // A la vista: si no es 1, el material corre a otro ritmo que la secuencia y
    // los tiempos pedidos pasan por esa cuenta.
    velocidadDelClip: reloj ? reloj.velocidad : null,
    keyframesAntes: antes,
    keyframesDespues: despues,
    escribio: escribio,
    nuevos: nuevos,
    reemplazados: ocupados.map((x) => x.segundos),
    comprobados: comprobados,
    transaccion: puso,
    excepcion: excepcion
  };
}

/* ---------- el frame ---------- */

function dirname(p) {
  const s = String(p).replace(/\\/g, "/");
  const i = s.lastIndexOf("/");
  return i > 0 ? s.slice(0, i) : s;
}

/**
 * Los keyframes que EXISTEN, en el reloj de la SECUENCIA.
 *
 * `getKeyframeListAsTickTimes` devuelve TIEMPOS, no punteros. Es la vía segura y está
 * medido por qué: `getKeyframePtr` en ráfaga tira Premiere con SIGBUS (ver CLAUDE.md).
 */
function keyframesDe(project, param, reloj) {
  const ticks = [];
  try {
    project.lockedAccess(() => {
      const ts = param.getKeyframeListAsTickTimes();
      if (ts) for (let i = 0; i < ts.length; i++) ticks.push(ts[i]);
    });
  } catch (e) { /* devolvemos lo que se haya juntado */ }
  return ticks.map((t) => ({ tick: t, segundos: Number(reloj.aSegundosDeSecuencia(t).toFixed(3)) }));
}

/**
 * Resuelve clip + efecto + param, con el OBJETIVO EXPLÍCITO.
 *
 * Lo comparten `borrarKeyframe` y `moverKeyframe`, y exige el clip por nombre o por
 * pista+índice a propósito: operar sobre "el seleccionado" es una sorpresa fea en
 * cualquier verbo destructivo, y en éste más que en ninguno — **un keyframe borrado no
 * deja hueco, no tira error y no se ve en el timeline.** Sólo cambia la animación, y eso
 * se descubre reproduciendo.
 */
async function objetivoDeKeyframes(params, quien) {
  const { project, sequence } = await getProyectoYSecuencia();
  if (params.nombre === undefined && params.pista === undefined && params.indice === undefined) {
    throw new Error(
      `\`${quien}\` exige el clip explícito: \`nombre\`, o \`pista\` + \`indice\`. ` +
      "Sobre el clip seleccionado no se hace: un keyframe borrado no se ve en el timeline."
    );
  }
  const enc = await ubicarClip(sequence, params);
  const nombreClip = enc.nombre !== undefined ? enc.nombre : String(await enc.clip.getName());
  const nombreEfecto = params.efecto || "Motion";

  const ef = await componenteElegido(enc.clip, nombreEfecto, params.indiceEfecto);
  const comp = ef.comp;
  if (comp) exigirUnaAparicion(ef, nombreEfecto, nombreClip);
  if (!comp) {
    const chain = await enc.clip.getComponentChain();
    const n = await chain.getComponentCount();
    const hay = [];
    for (let i = 0; i < n; i++) hay.push(String(await (await chain.getComponentAtIndex(i)).getDisplayName()));
    throw new Error(`"${nombreClip}" no tiene un efecto "${nombreEfecto}". Tiene: ${hay.join(", ")}.`);
  }

  const nombreParam = params.param;
  if (typeof nombreParam !== "string" || !nombreParam) {
    throw new Error(`Falta \`param\`. El efecto "${nombreEfecto}" tiene: ` + listarParams(project, comp).join(", "));
  }

  /*
   * `indiceParam` gana si viene, porque los nombres NO son únicos: Lumetri repite
   * "Saturation" tres veces. Sin él se agarra el primero, que puede ser de otro grupo.
   */
  let p = null;
  if (typeof params.indiceParam === "number") {
    project.lockedAccess(() => {
      const n = comp.getParamCount();
      if (params.indiceParam >= 0 && params.indiceParam < n) p = comp.getParam(params.indiceParam);
    });
    if (p) {
      const real = String(p.displayName);
      if (real !== nombreParam) {
        throw new Error(
          `El índice ${params.indiceParam} de "${nombreEfecto}" es "${real}", no "${nombreParam}". ` +
          "O corregís el índice, o sacás `indiceParam` y se busca por nombre."
        );
      }
    }
  }
  if (!p) p = getParametro(project, comp, nombreParam);
  if (!p) {
    throw new Error(
      `El efecto "${nombreEfecto}" de "${nombreClip}" no expuso "${nombreParam}". Tiene: ` +
      listarParams(project, comp).join(", ")
    );
  }

  const reloj = await relojDelClip(enc.clip);
  return { project, sequence, enc, nombreClip, nombreEfecto, nombreParam, comp, p, reloj, aparicion: ef };
}

/**
 * BORRA keyframes de un param, por tiempo. El que faltaba.
 *
 * Hasta ahora sólo había dos extremos: `keyframe` agrega o sobrescribe, y `fijar` deja el
 * param en un valor fijo — lo que **borra TODOS** los del param. No había nada en el medio,
 * y por eso mover un keyframe de tiempo no se podía hacer por API.
 *
 * `segundos` van en el reloj de la SECUENCIA y se emparejan con tolerancia, porque un
 * keyframe vive en un tick exacto y pedirlo en segundos nunca cae justo. El default es
 * **medio cuadro a 25fps (0,02s)**: suficiente para agarrar el que se quiere y demasiado
 * poco para agarrar el de al lado.
 *
 * Devuelve **cuántos había, cuántos quedaron y en qué segundos**, que es la única prueba de
 * que pasó algo. Un booleano acá no distingue "borré el que pediste" de "borré todos".
 */
async function borrarKeyframe(params) {
  const o = await objetivoDeKeyframes(params, "borrarKeyframe");
  const tol = typeof params.tolerancia === "number" ? params.tolerancia : 0.02;

  const antes = keyframesDe(o.project, o.p, o.reloj);
  const pedidos = Array.isArray(params.segundos) ? params.segundos
    : typeof params.segundos === "number" ? [params.segundos] : null;
  if (!pedidos || !pedidos.length) {
    throw new Error(
      "Falta `segundos`: un número o una lista, en el reloj de la secuencia. " +
      (antes.length ? `Este param tiene keyframes en: ${antes.map((k) => k.segundos).join(", ")}.`
                    : "Este param no tiene ningún keyframe.")
    );
  }

  const aBorrar = [], sinMatch = [];
  for (let i = 0; i < pedidos.length; i++) {
    let mejor = null, dist = Infinity;
    for (let j = 0; j < antes.length; j++) {
      const d = Math.abs(antes[j].segundos - pedidos[i]);
      if (d < dist) { dist = d; mejor = antes[j]; }
    }
    if (mejor && dist <= tol && aBorrar.indexOf(mejor) === -1) aBorrar.push(mejor);
    else sinMatch.push(pedidos[i]);
  }

  if (!aBorrar.length) {
    return {
      resumen:
        `${o.nombreEfecto} > ${o.nombreParam} en "${o.nombreClip}": NO SE BORRÓ NADA · ` +
        `ninguno de los tiempos pedidos (${pedidos.join(", ")}) cae a menos de ${tol}s de un keyframe · ` +
        (antes.length ? `los que hay están en: ${antes.map((k) => k.segundos).join(", ")}`
                      : "el param no tiene keyframes"),
      antes: antes.map((k) => k.segundos), despues: antes.map((k) => k.segundos),
      borrados: [], sinMatch: sinMatch, transacciones: 0
    };
  }

  /*
   * UNA transacción para todos. Una ráfaga de transacciones tira Premiere con SIGSEGV
   * —medido: 200ms lo tira, 1200ms no— así que N borrados no pueden ser N transacciones.
   */
  let excepcion = null, transacciones = 0;
  try {
    o.project.lockedAccess(() => {
      const hizo = transaccion(o.project, (acciones) => {
        for (let i = 0; i < aBorrar.length; i++) acciones.addAction(o.p.createRemoveKeyframeAction(aBorrar[i].tick));
      }, aBorrar.length === 1 ? "borrar keyframe" : "borrar " + aBorrar.length + " keyframes");
      if (hizo) transacciones++;
    });
  } catch (e) { excepcion = e && e.message ? e.message : String(e); }

  const despues = keyframesDe(o.project, o.p, o.reloj);
  const pedidosSeg = aBorrar.map((k) => k.segundos);
  const siguen = pedidosSeg.filter((s) => despues.some((k) => Math.abs(k.segundos - s) <= tol));

  return {
    resumen:
      `${o.nombreEfecto} > ${o.nombreParam} en "${o.nombreClip}": ` +
      `keyframes ${antes.length} → ${despues.length}` +
      (excepcion ? ` (excepción: ${excepcion})` : "") +
      ` · borrados ${pedidosSeg.length - siguen.length} de ${pedidosSeg.length} pedidos (${pedidosSeg.join(", ")}s)` +
      (siguen.length ? ` · OJO: SIGUEN AHÍ ${siguen.join(", ")}s` : "") +
      (sinMatch.length ? ` · sin match: ${sinMatch.join(", ")}s` : "") +
      ` · quedaron en: ${despues.length ? despues.map((k) => k.segundos).join(", ") : "ninguno"}` +
      (transacciones ? ` · se deshace con ${transacciones} Cmd+Z` : " · nada que deshacer"),
    antes: antes.map((k) => k.segundos),
    despues: despues.map((k) => k.segundos),
    borrados: pedidosSeg.filter((s) => siguen.indexOf(s) === -1),
    sinMatch: sinMatch,
    transacciones: transacciones
  };
}

/**
 * MUEVE un keyframe de tiempo, sin cambiarle el valor.
 *
 * Es la operación que faltaba de verdad: apareció en un corporativo alargando una placa de 5 a 10s,
 * donde había que correr dos keyframes 5 segundos y el único camino por API era reescribir
 * el del final para convertirlo en meseta y agregar dos nuevos, dejando keyframes
 * redundantes. Lo terminó haciendo el usuario con dos arrastres.
 *
 * Se compone de las dos mitades —escribir en el destino y borrar el origen— y por eso el
 * veredicto NO es que la llamada no tire: si entra la escritura y no el borrado, quedan DOS
 * keyframes donde tenía que haber uno. Se relee y se exige que el conteo no haya cambiado,
 * que el destino esté y que el origen no.
 *
 * Y NO escribe sobre un tiempo ocupado: el `CLAUDE.md` tiene registrado un crash de Premiere
 * al escribir un keyframe sobre otro que ya existía, con la causa SIN identificar. Con un
 * solo caso no alcanza para llamarlo un modo de fallo, pero tampoco para arriesgar el
 * proyecto del usuario: si el destino ya tiene uno, rebota y lo dice.
 */
async function moverKeyframe(params) {
  const o = await objetivoDeKeyframes(params, "moverKeyframe");
  const tol = typeof params.tolerancia === "number" ? params.tolerancia : 0.02;

  if (typeof params.de !== "number" || typeof params.a !== "number") {
    throw new Error("Faltan `de` y `a`, los dos en segundos de la secuencia.");
  }

  const antes = keyframesDe(o.project, o.p, o.reloj);
  let origen = null, dist = Infinity;
  for (let i = 0; i < antes.length; i++) {
    const d = Math.abs(antes[i].segundos - params.de);
    if (d < dist) { dist = d; origen = antes[i]; }
  }
  if (!origen || dist > tol) {
    throw new Error(
      `No hay keyframe a menos de ${tol}s de ${params.de}s. ` +
      (antes.length ? `Los que hay están en: ${antes.map((k) => k.segundos).join(", ")}.`
                    : "El param no tiene ninguno.")
    );
  }

  const ocupado = antes.filter((k) => k !== origen && Math.abs(k.segundos - params.a) <= tol);
  if (ocupado.length) {
    throw new Error(
      `El destino ${params.a}s ya tiene un keyframe (${ocupado[0].segundos}s) y NO se escribe encima: ` +
      "hay un crash de Premiere registrado en esa situación, con la causa sin identificar. " +
      "Borralo primero con `borrarKeyframe` si es lo que querés."
    );
  }

  /*
   * EL VALOR HAY QUE DESENVOLVERLO, y esto costó una vuelta entera.
   *
   * `valorEnTiempo` devuelve lo que da `getValueAtTime`, que **no es un número**: viene
   * envuelto como `{value: 100}` —a veces más de una vez—. Pasado así a `createKeyframe`,
   * Premiere contesta *"Illegal Parameter type"*, la transacción no entra y no se mueve nada.
   *
   * Es el "los valores de esta API no vienen siempre en la misma forma" del CLAUDE.md, que
   * ya tiene sus dos normalizadores escritos: `aNumero` y `aPunto`. Se prueba PRIMERO como
   * punto —Position y Anchor Point son pares— y si no lo es, como número.
   *
   * Lo agarró el propio verbo: informó `NO QUEDÓ BIEN` con la excepción y comprobó releyendo
   * que los keyframes seguían donde estaban. Un booleano habría dicho que sí.
   */
  const crudo = await valorEnTiempo(o.project, o.p, origen.tick);
  if (crudo === null || crudo === undefined) {
    throw new Error(`No se pudo leer el valor del keyframe en ${origen.segundos}s, así que no se mueve nada.`);
  }
  const punto = aPunto(crudo);
  const numero = aNumero(crudo);
  let valor;
  if (punto) valor = new ppro.PointF(punto.x, punto.y);
  else if (numero !== null) valor = numero;
  else if (typeof crudo === "boolean") valor = crudo;
  else {
    throw new Error(
      `El valor del keyframe en ${origen.segundos}s no se pudo normalizar. Llegó: ${describirValor(crudo)}. ` +
      "No se mueve nada."
    );
  }
  const tickDestino = o.reloj.aMaterial(aTick(params.a));

  let excepcion = null, transacciones = 0;
  try {
    let creado = null;
    o.project.lockedAccess(() => { creado = o.p.createKeyframe(valor); });
    creado.position = tickDestino;
    o.project.lockedAccess(() => {
      /* Las dos mitades en UNA transacción: así un Cmd+Z devuelve el keyframe a su lugar. */
      const hizo = transaccion(o.project, (acciones) => {
        acciones.addAction(o.p.createAddKeyframeAction(creado));
        acciones.addAction(o.p.createRemoveKeyframeAction(origen.tick));
      }, "mover keyframe");
      if (hizo) transacciones++;
    });
  } catch (e) { excepcion = e && e.message ? e.message : String(e); }

  const despues = keyframesDe(o.project, o.p, o.reloj);
  const llego = despues.some((k) => Math.abs(k.segundos - params.a) <= tol);
  const seFue = !despues.some((k) => Math.abs(k.segundos - origen.segundos) <= tol);
  const mismoConteo = despues.length === antes.length;
  const bien = llego && seFue && mismoConteo;

  return {
    resumen:
      `${o.nombreEfecto} > ${o.nombreParam} en "${o.nombreClip}": ` +
      (bien ? `MOVIDO ${origen.segundos}s → ${params.a}s` : "NO QUEDÓ BIEN") +
      (excepcion ? ` (excepción: ${excepcion})` : "") +
      ` · keyframes ${antes.length} → ${despues.length}` +
      (bien ? "" :
        ` · llegó al destino: ${llego ? "sí" : "NO"} · se fue del origen: ${seFue ? "sí" : "NO"}` +
        (mismoConteo ? "" : " · CAMBIÓ LA CANTIDAD, puede haber quedado duplicado")) +
      ` · quedaron en: ${despues.length ? despues.map((k) => k.segundos).join(", ") : "ninguno"}` +
      (transacciones ? ` · se deshace con ${transacciones} Cmd+Z` : " · nada que deshacer"),
    ok: bien,
    antes: antes.map((k) => k.segundos),
    despues: despues.map((k) => k.segundos),
    de: origen.segundos,
    a: params.a,
    transacciones: transacciones
  };
}



/**
 * Cambia la CURVA de uno o varios keyframes: lineal, bezier o escalón.
 *
 * Es lo que separa una animación que "se nota" de una que acompaña. `keyframe` los crea con
 * la curva por defecto y hasta ahora no había forma de tocarla por API — había que ir a
 * Effect Controls y hacerlo a mano, keyframe por keyframe.
 *
 * Los modos salen de `Keyframe.INTERPOLATION_MODE_*`, leídos del reflejo y no inventados:
 *
 *   lineal   INTERPOLATION_MODE_LINEAR   velocidad constante
 *   bezier   INTERPOLATION_MODE_BEZIER   cambia el TIPO, NO el ease — ver abajo
 *   hold     INTERPOLATION_MODE_HOLD     escalón: mantiene el valor hasta el siguiente
 *   tiempo   INTERPOLATION_MODE_TIME     remapeo temporal
 *
 * *** EL BEZIER NO SUAVIZA NADA POR SI SOLO. *** La accion pone el TIPO; los tiradores —la
 * influencia, el ease— NO existen en la API. `Keyframe` expone `position`, `value` y el get/set
 * del modo, y nada mas. Un bezier con los tiradores en cero se interpola IGUAL que un lineal, y
 * en Effect Controls el icono SI cambia: parece que funciono. Medido el 2026-08-25 con 8
 * keyframes del nest de VIDEO 1 en un corporativo, y lo reporto el usuario mirando el movimiento.
 * Por eso el verbo lo AVISA en el resumen cuando el modo pedido es bezier.
 *
 * `hold` y `lineal` si cambian el movimiento: no dependen de tiradores.
 *
 * LA LECTURA DEL MODO ES BEST-EFFORT y el verbo lo dice en vez de fingir. Leerlo exige un
 * objeto Keyframe, o sea `findNearestKeyframe`, que devuelve una referencia a la estructura
 * interna — la misma familia que `getKeyframePtr`, que tiró Premiere con SIGBUS en ráfaga.
 * Acá se llama **una vez por keyframe pedido y dentro de un solo lock**, que es el régimen
 * que nunca falló; si igual no se puede leer, se informa "modo ilegible" y se sigue.
 */
async function curvaKeyframe(params) {
  const o = await objetivoDeKeyframes(params, "curvaKeyframe");
  const tol = typeof params.tolerancia === "number" ? params.tolerancia : 0.02;

  const MODOS = {
    lineal: "INTERPOLATION_MODE_LINEAR", linear: "INTERPOLATION_MODE_LINEAR",
    bezier: "INTERPOLATION_MODE_BEZIER", suave: "INTERPOLATION_MODE_BEZIER",
    hold: "INTERPOLATION_MODE_HOLD", escalon: "INTERPOLATION_MODE_HOLD",
    tiempo: "INTERPOLATION_MODE_TIME", time: "INTERPOLATION_MODE_TIME"
  };
  const pedido = String(params.modo || "").toLowerCase();
  const clave = MODOS[pedido];
  if (!clave) {
    throw new Error(`Falta \`modo\` o no se reconoce "${params.modo}". Son: ${Object.keys(MODOS).join(", ")}.`);
  }
  const valorModo = ppro.Keyframe[clave];
  if (valorModo === undefined) {
    throw new Error(`Esta versión de Premiere no expone Keyframe.${clave}.`);
  }

  const antes = keyframesDe(o.project, o.p, o.reloj);
  if (!antes.length) throw new Error(`"${o.nombreParam}" no tiene ningún keyframe, así que no hay curva que cambiar.`);

  /*
   * Sin `segundos` van TODOS, y eso es seguro acá: cambiar la curva no borra ni mueve nada,
   * y "todos los keyframes de este param" es el pedido normal. `borrarKeyframe` no tiene
   * este default a propósito — ahí "todos" es destructivo.
   */
  const pedidos = Array.isArray(params.segundos) ? params.segundos
    : typeof params.segundos === "number" ? [params.segundos] : null;

  let objetivo = antes, sinMatch = [];
  if (pedidos) {
    objetivo = [];
    for (let i = 0; i < pedidos.length; i++) {
      let mejor = null, dist = Infinity;
      for (let j = 0; j < antes.length; j++) {
        const d = Math.abs(antes[j].segundos - pedidos[i]);
        if (d < dist) { dist = d; mejor = antes[j]; }
      }
      if (mejor && dist <= tol && objetivo.indexOf(mejor) === -1) objetivo.push(mejor);
      else sinMatch.push(pedidos[i]);
    }
    if (!objetivo.length) {
      throw new Error(
        `Ninguno de los tiempos pedidos (${pedidos.join(", ")}) cae a menos de ${tol}s de un keyframe. ` +
        `Los que hay están en: ${antes.map((k) => k.segundos).join(", ")}.`
      );
    }
  }

  const leerModos = () => {
    const out = [];
    try {
      o.project.lockedAccess(() => {
        for (let i = 0; i < objetivo.length; i++) {
          try {
            const kf = o.p.findNearestKeyframe(objetivo[i].tick);
            out.push(kf ? String(kf.getTemporalInterpolationMode()) : "ilegible");
          } catch (e) { out.push("ilegible"); }
        }
      });
    } catch (e) { /* devolvemos lo que haya */ }
    return out;
  };

  const modosAntes = leerModos();
  let excepcion = null, transacciones = 0;
  try {
    /* UNA transacción para todos: una ráfaga de transacciones tira Premiere (SIGSEGV). */
    o.project.lockedAccess(() => {
      const hizo = transaccion(o.project, (acciones) => {
        for (let i = 0; i < objetivo.length; i++) {
          acciones.addAction(o.p.createSetInterpolationAtKeyframeAction(objetivo[i].tick, valorModo));
        }
      }, objetivo.length === 1 ? "curva del keyframe" : "curva de " + objetivo.length + " keyframes");
      if (hizo) transacciones++;
    });
  } catch (e) { excepcion = e && e.message ? e.message : String(e); }

  const modosDespues = leerModos();
  const despues = keyframesDe(o.project, o.p, o.reloj);
  const legibles = modosDespues.filter((m) => m !== "ilegible").length;
  const enElModo = modosDespues.filter((m) => m === String(valorModo)).length;

  return {
    resumen:
      `${o.nombreEfecto} > ${o.nombreParam} en "${o.nombreClip}": ` +
      `curva "${pedido}" sobre ${objetivo.length} de ${antes.length} keyframes` +
      (excepcion ? ` · EXCEPCIÓN: ${excepcion}` : "") +
      (legibles
        ? ` · releídos: ${enElModo} de ${legibles} quedaron en el modo pedido` +
          (modosAntes.length ? ` (antes: ${modosAntes.join("/")} → ahora: ${modosDespues.join("/")})` : "")
        : " · el modo NO se pudo releer, así que esto NO confirma que haya entrado — miralo en Effect Controls") +
      (sinMatch.length ? ` · sin match: ${sinMatch.join(", ")}s` : "") +
      /*
       * EL AVISO DEL BEZIER, y es la mitad de la respuesta.
       *
       * `createSetInterpolationAtKeyframeAction` pone el TIPO. Los tiradores —la influencia,
       * el ease— NO están en la API: `Keyframe` expone position, value y el get/set del modo,
       * y nada más. Un bezier con los tiradores en cero se interpola IGUAL que un lineal.
       *
       * Medido el 2026-08-25: se pusieron 8 en bezier, el ícono cambió en Effect Controls y
       * el usuario reportó que **el movimiento seguía siendo lineal**. Sin este aviso el verbo
       * informa que hizo algo que se ve idéntico a no haber hecho nada — el modo de fallar
       * nº1 de este archivo, en un verbo escrito el mismo día.
       */
      (valorModo === ppro.Keyframe.INTERPOLATION_MODE_BEZIER
        ? " · OJO: bezier cambia el TIPO, no el EASE. Los tiradores no están en la API, así que " +
          "el movimiento se sigue viendo lineal hasta que los arrastres a mano o uses Ease In/Out " +
          "en Premiere (Cmd+Shift+F9 / F9)."
        : "") +
      ` · en: ${objetivo.map((k) => k.segundos).join(", ")}s` +
      (despues.length !== antes.length ? ` · OJO: la cantidad cambió, ${antes.length} → ${despues.length}` : "") +
      (transacciones ? ` · se deshace con ${transacciones} Cmd+Z` : " · nada que deshacer"),
    modo: pedido,
    tocados: objetivo.map((k) => k.segundos),
    modosAntes: modosAntes,
    modosDespues: modosDespues,
    sinMatch: sinMatch,
    transacciones: transacciones
  };
}

/*
 * Dónde puede escribir Premiere el frame exportado. Se prueban varias porque
 * exportSequenceFrame devuelve éxito aunque no deje el archivo en ningún lado:
 * el único juez es si el archivo APARECE.
 */
async function carpetasCandidatas() {
  const salida = [];
  try {
    const tmp = await uxp.storage.localFileSystem.getTemporaryFolder();
    const ruta = String(tmp.nativePath).replace(/[\\\/]+$/, "");
    const corte = ruta.indexOf("/Adobe/UXP");
    if (corte > 0) salida.push({ via: "temp del sistema", dir: ruta.slice(0, corte) });
    salida.push({ via: "temp del plugin", dir: ruta });
  } catch (e) { /* seguimos */ }
  try {
    const { project } = await getProyectoYSecuencia();
    if (project.path) salida.push({ via: "carpeta del proyecto", dir: dirname(project.path), delEditor: true });
  } catch (e) { /* seguimos */ }
  return salida;
}

async function buscarArchivo(rutas) {
  const fs = uxp.storage.localFileSystem;
  for (let i = 0; i < rutas.length; i++) {
    try {
      const e = await fs.getEntryWithUrl("file:" + rutas[i]);
      if (e) return e;
    } catch (err) { /* no está, probamos la siguiente */ }
  }
  return null;
}

/*
 * Cuánto se espera el PNG de `frame` (2026-10-31, un reporte de uso). exportSequenceFrame devuelve true
 * enseguida y el archivo llega después: buscarlo en el acto daba siempre "sin archivo". Se le daban 5 s
 * a cada carpeta y, sin nada, se pedía el cuadro a la siguiente MIRANDO SÓLO ESA. En un caso real —Luminary y
 * un light leak encima— las tres dijeron "sin archivo", cada intento encoló otro render del mismo
 * cuadro, y los tres PNG llegaron igual, tarde, cuando ya nadie los miraba: uno quedó al lado del .prproj.
 *
 * Ahora se siguen mirando TODAS las pedidas: gana el primer PNG que cierre, venga del pedido que venga.
 * El plazo, más el del cierre, da los mismos 45 s que el peor caso de antes —3 × (5 + 10)—, y entra en
 * los 60 s con que el servidor llama a `frame`. Subirlo sin subir ese timeout deja al panel trabajando
 * para nadie.
 *
 * Y se VUELVE A PEDIR a los FRAME_OTRA_CARPETA_MS, porque un pedido se puede perder: medido el
 * 2026-11-02 con un S_Beauty sobre un 4K, de doce primeros renders, diez escribieron (de 1,7 a
 * 11,1 s) y DOS no escribieron nunca, con `true` y el vigía mirando cada 0,1 s durante 90 s. El
 * pedido siguiente llegó en 0,5–1,3 s: el cuadro ya estaba en caché. Con 8 s, uno perdido sale en ~9 s;
 * uno lento deja un render de más en el temp del plugin, que barre el reloj. Con 15 s se probó y el
 * perdido tardaba 16.
 *
 * La carpeta del proyecto es del EDITOR: se pide sólo si ningún temporal ACEPTÓ el pedido —tiraron, o
 * no dijeron true—. Por lentitud o por un pedido perdido no se toca: en el caso reportado, lo que quedó al lado del
 * .prproj salió de ahí, y en lo medido nunca fue la que entregó.
 */
const FRAME_ESPERA_MS = 35000;
const FRAME_OTRA_CARPETA_MS = 8000;
const FRAME_CIERRE_MS = 10000;

/*
 * Los PNG pedidos que `frame` no usó: los de una carpeta que perdió, o todos si no llegó ninguno a
 * tiempo. Premiere los escribe igual, hasta minutos después, y nadie los borraba (2026-10-31: cuatro en la
 * carpeta del proyecto del editor y tres en el temp del sistema). Se anotan acá y se barren al empezar
 * cada `frame` y con un reloj. Lo que llegue pasados los diez minutos queda, pero con el sello de su
 * llamada en el nombre ya no lo confunde ningún pedido.
 */
const FRAMES_SUELTOS = [];
const FRAME_SUELTO_VIDA_MS = 10 * 60 * 1000;

async function barrerFramesSueltos() {
  const ahora = Date.now();
  // Sobre una copia: el reloj puede disparar un barrido mientras corre el de un `frame`.
  for (const s of FRAMES_SUELTOS.slice()) {
    let listo = ahora - s.desde > FRAME_SUELTO_VIDA_MS;
    const a = await buscarArchivo([s.ruta]);
    if (a && typeof a.delete === "function") {
      try { await a.delete(); listo = true; }
      catch (e) { /* lo reintenta el barrido siguiente */ }
    }
    if (listo) {
      const i = FRAMES_SUELTOS.indexOf(s);
      if (i !== -1) FRAMES_SUELTOS.splice(i, 1);
    }
  }
}

function anotarFramesSueltos(rutas) {
  if (!rutas.length) return;
  const desde = Date.now();
  for (const r of rutas) FRAMES_SUELTOS.push({ ruta: r, desde: desde });
  // En el caso reportado llegaron de segundos a minutos tarde: se mira a los 20 s, al minuto y a los cinco.
  for (const ms of [20000, 60000, 300000]) setTimeout(() => { barrerFramesSueltos().catch(() => {}); }, ms);
}

/*
 * Un PNG esta COMPLETO cuando cierra con el chunk IEND: los ultimos 12 bytes son el largo (0), el
 * tipo "IEND" y su CRC, que es fijo (AE 42 60 82). Es la prueba que no depende del tiempo: un
 * tamaño que no cambia entre dos lecturas se puede enganar con una pausa de la escritura, el
 * cierre no.
 */
function pngCompleto(buffer) {
  const b = new Uint8Array(buffer);
  const n = b.length;
  return n >= 12 && b[n - 8] === 0x49 && b[n - 7] === 0x45 && b[n - 6] === 0x4E && b[n - 5] === 0x44 &&
    b[n - 4] === 0xAE && b[n - 3] === 0x42 && b[n - 2] === 0x60 && b[n - 1] === 0x82;
}

/**
 * UXP no tiene btoa ni Buffer: el base64 se arma a mano.
 *
 * DE A PEDAZOS Y CON `join`, no con `+=` (2026-09-30, un reporte de uso). Concatenar de a cuatro caracteres
 * deja en V8 una cuerda —un ConsString— de cientos de miles de nodos para un PNG de ~1 MB, que nadie
 * aplana hasta que `JSON.stringify` arma la respuesta. Premiere se cayó justo ahí, en `SlowFlatten` →
 * `WriteToFlat`, en un `frame {ancho: 960}` con la sesión cargada; con `ancho: 160` el PNG pesa unos KB
 * y no pasaba. `join` arma cada pedazo como un string plano, y el `join` final otro.
 */
function aBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const PEDAZO = 3 * 4096;   // múltiplo de 3: sólo el último pedazo puede llevar relleno
  const pedazos = [];
  for (let base = 0; base < bytes.length; base += PEDAZO) {
    const fin = Math.min(bytes.length, base + PEDAZO);
    const sal = new Array(Math.ceil((fin - base) / 3) * 4);
    let j = 0;
    for (let i = base; i < fin; i += 3) {
      const b1 = i + 1 < fin ? bytes[i + 1] : undefined, b2 = i + 2 < fin ? bytes[i + 2] : undefined;
      const n = (bytes[i] << 16) | ((b1 || 0) << 8) | (b2 || 0);
      sal[j++] = chars[(n >> 18) & 63];
      sal[j++] = chars[(n >> 12) & 63];
      sal[j++] = (b1 === undefined) ? "=" : chars[(n >> 6) & 63];
      sal[j++] = (b2 === undefined) ? "=" : chars[n & 63];
    }
    pedazos.push(sal.join(""));
  }
  return pedazos.join("");
}

async function frame(params) {
  const { sequence } = await getProyectoYSecuencia();
  SESION.frames++;   // `exportar` avisa si es el primero de la sesión sin ningún cuadro pedido antes

  const settings = await sequence.getSettings();
  const rect = await settings.getVideoFrameRect();
  const ancho = Math.max(160, Math.round(params.ancho || 960));
  const alto = Math.max(90, Math.round(ancho * (rect.height / rect.width)));

  const playhead = await sequence.getPlayerPosition();
  /*
   * Tres cosas en este nombre, las tres pagadas:
   *
   *  - Termina en .png A PROPÓSITO. Premiere deduce el formato de la extensión;
   *    sin ella exportSequenceFrame tira "File Format is not supported" en todas
   *    las carpetas, que parece un problema de permisos y no lo es.
   *  - Lleva el tick del playhead. Sin eso, un archivo de una corrida anterior
   *    da un falso positivo y se devuelve el frame equivocado sin que nada avise.
   *  - Y un sello de ESTA llamada (2026-10-31, un reporte de uso). El tick solo no alcanzaba: un PNG que
   *    llegó tarde quedaba con el nombre del tick, y otra llamada en el mismo punto —de otra
   *    secuencia, o de otra temporal de `analizar`, que arrancan todas en 0— lo encontraba entero al
   *    instante y devolvía el cuadro de otro lado, sin aviso.
   */
  const nombre = "bridge-" + String(playhead.ticks) + "-" + Date.now().toString(36) + ".png";

  await barrerFramesSueltos();
  const carpetas = await carpetasCandidatas();
  const intentos = [];
  const pedidos = [];
  const inicio = Date.now();
  let siguiente = 0, ultimoPedido = 0, pedirYa = true;

  while (Date.now() - inicio < FRAME_ESPERA_MS) {
    if (siguiente < carpetas.length && carpetas[siguiente].delEditor && pedidos.some((p) => p.devolvio === true)) {
      siguiente = carpetas.length;
    }
    if (siguiente < carpetas.length && (pedirYa || Date.now() - ultimoPedido >= FRAME_OTRA_CARPETA_MS)) {
      const c = carpetas[siguiente++];
      try {
        const devolvio = await ppro.Exporter.exportSequenceFrame(
          sequence, playhead, nombre, c.dir + "/", ancho, alto
        );
        pedidos.push({ via: c.via, rutas: [c.dir + "/" + nombre, c.dir + "/" + nombre + ".png"],
                       devolvio: devolvio, desde: Date.now(), descartado: false });
        // Sólo un true promete un archivo: con otra cosa, la carpeta siguiente se pide ya.
        pedirYa = devolvio !== true;
        ultimoPedido = Date.now();
      } catch (e) {
        intentos.push(`${c.via}: excepción ${e}`);
        pedirYa = true;
      }
    }
    const vivos = pedidos.filter((p) => !p.descartado);
    if (!vivos.length && siguiente >= carpetas.length) break;

    let archivo = null, pedido = null;
    for (const p of vivos) {
      archivo = await buscarArchivo(p.rutas);
      if (archivo) { pedido = p; break; }
    }
    if (!archivo) { await new Promise((r) => setTimeout(r, 150)); continue; }
    const tardo = (Date.now() - pedido.desde) / 1000;

    /*
     * Y se espera a que TERMINE de escribirse, no a que exista. Premiere crea el archivo y lo sigue
     * volcando: la espera vieja lo encontraba en la primera vuelta, lo leia a medias y lo borraba.
     * Medido el 2026-09-21 con un cuadro de 960x1707: 1,3 MB, la cabecera buena y sin IEND. Se
     * relee hasta que el PNG cierre, y si no cierra se dice, en vez de devolver medio cuadro.
     */
    let buffer = null, completo = false, lecturas = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < FRAME_CIERRE_MS) {
      buffer = await archivo.read({ format: uxp.storage.formats.binary });
      lecturas++;
      if (pngCompleto(buffer)) { completo = true; break; }
      await new Promise((r) => setTimeout(r, 150));
    }
    /*
     * Y se BORRA. El PNG existe solo para pasar los bytes; dejarlo acumula
     * basura en el temp del sistema —34 archivos y 3,4 MB en una tarde— y, si
     * alguna vez cae en la carpeta candidata del proyecto, se los deja al lado
     * del .prproj del usuario.
     */
    try { if (typeof archivo.delete === "function") await archivo.delete(); }
    catch (e) { /* si no se puede, no es motivo para fallar */ }
    if (!completo) {
      intentos.push(`${pedido.via}: devolvió ${pedido.devolvio}, y el PNG quedó A MEDIAS tras ` +
        `${FRAME_CIERRE_MS / 1000}s (${buffer ? buffer.byteLength : 0} bytes, sin el cierre IEND)`);
      pedido.descartado = true;
      continue;
    }
    // Las otras carpetas pedidas pueden recibir su PNG todavía: se barren después.
    anotarFramesSueltos(vivos.filter((p) => p !== pedido).reduce((a, p) => a.concat(p.rutas), []));
    return {
      resumen: `Frame de "${sequence.name}" en el playhead, ${ancho}x${alto} (vía ${pedido.via}), ` +
        `PNG completo de ${Math.round(buffer.byteLength / 1024)} KB` +
        (tardo >= 5 ? ` —Premiere tardó ${tardo.toFixed(1)}s en escribirlo—` : "") +
        (lecturas > 1 ? ` —estaba a medio escribir: cerró en la lectura ${lecturas}—` : "") + ".",
      pngBase64: aBase64(buffer),
      bytes: buffer.byteLength,
      lecturas: lecturas,
      tardo: Number(tardo.toFixed(1)),
      carpetasPedidas: pedidos.length
    };
  }

  const sueltos = pedidos.filter((p) => !p.descartado);
  for (const p of sueltos) {
    intentos.push(`${p.via}: devolvió ${p.devolvio}, sin archivo a los ` +
      `${Math.round((Date.now() - p.desde) / 1000)}s de pedirlo`);
  }
  anotarFramesSueltos(sueltos.reduce((a, p) => a.concat(p.rutas), []));
  throw new Error("No se pudo exportar el frame. Intentos: " + intentos.join(" | ") +
    (sueltos.length ? ". Si alguno llega tarde, se borra solo en los próximos minutos." : ""));
}

/**
 * Varios cuadros repartidos por un rango, para ver de qué es el material.
 *
 * Sirve para "contame de qué es esto": con seis u ocho cuadros se reconoce el
 * escenario, quién habla, si hay gráficos en pantalla y dónde cambia el
 * contenido.
 *
 * Dos límites que conviene tener a la vista al usarlo:
 *
 *  - Son FOTOS, no video. Un plano fijo y una cámara que volvió al mismo encuadre
 *    se ven igual, y lo que pasa entre dos muestras no existe. Para detectar
 *    cortes con precisión está SequenceUtils.performSceneEditDetectionOnSelection,
 *    no el muestreo.
 *  - Cada cuadro es una exportación de Premiere más una imagen entera de
 *    contexto. Ocho está bien; ochenta no. Por eso hay tope.
 *
 * Deja el playhead donde estaba: mover el cursor del usuario y no devolverlo es
 * una sorpresa fea.
 */
async function vistazo(params) {
  const { sequence } = await getProyectoYSecuencia();
  const TOPE = 12;

  const cuantos = Math.max(2, Math.min(TOPE, Math.round(params.cuantos || 6)));
  const finSecuencia = aSegundos(await sequence.getEndTime());
  const desde = Math.max(0, typeof params.desde === "number" ? params.desde : 0);
  const hasta = Math.min(finSecuencia, typeof params.hasta === "number" ? params.hasta : finSecuencia);

  if (!(hasta > desde)) {
    throw new Error(
      `El rango pedido no tiene duración: ${desde}s a ${hasta}s. ` +
      `La secuencia "${sequence.name}" va de 0 a ${finSecuencia.toFixed(2)}s.`
    );
  }

  const original = await sequence.getPlayerPosition();

  /*
   * Un margen en las puntas. Muestrear exactamente el primer y el último frame
   * suele caer en un fundido de entrada o en negro, y desperdicia dos de los
   * seis cuadros — medido: el cuadro de 0s de un clip salió blanco.
   */
  const margen = (hasta - desde) * 0.02;
  const desdeReal = desde + margen;
  const hastaReal = hasta - margen;
  const paso = (hastaReal - desdeReal) / (cuantos - 1);
  const cuadros = [];
  const fallidos = [];

  for (let i = 0; i < cuantos; i++) {
    const s = desdeReal + paso * i;
    try {
      await sequence.setPlayerPosition(aTick(s));
      const f = await frame({ ancho: params.ancho || 280 });
      cuadros.push({ segundos: Number(s.toFixed(2)), pngBase64: f.pngBase64 });
    } catch (e) {
      fallidos.push(`${s.toFixed(2)}s: ${e && e.message ? e.message : e}`);
    }
  }

  // Devolver el playhead a donde estaba.
  try { await sequence.setPlayerPosition(original); } catch (e) { /* no es motivo para fallar */ }

  return {
    resumen:
      `${cuadros.length} cuadros de "${sequence.name}" entre ${desde.toFixed(1)}s y ${hasta.toFixed(1)}s` +
      (fallidos.length ? ` · FALLARON ${fallidos.length}: ${fallidos.join(" | ")}` : "") +
      ". Son fotos sueltas: lo que pasa entre una y otra no se ve.",
    secuencia: sequence.name,
    cuadros: cuadros,
    fallidos: fallidos
  };
}

/**
 * Saca todo lo que haya en una secuencia.
 *
 * Hace falta porque `createSequenceFromMedia` —la única forma de que la
 * secuencia herede resolución y fps del material— además mete el clip ENTERO
 * adentro. Sin vaciarla primero, los fragmentos se pegan encima de eso y queda
 * el sobrante del clip completo colgando al final.
 */
async function vaciarSecuencia(project, sequence) {
  const items = [];
  const grupos = [
    { cuantas: await sequence.getVideoTrackCount(), traer: (i) => sequence.getVideoTrack(i) },
    { cuantas: await sequence.getAudioTrackCount(), traer: (i) => sequence.getAudioTrack(i) }
  ];
  for (const g of grupos) {
    for (let t = 0; t < g.cuantas; t++) {
      const track = await g.traer(t);
      if (!track) continue;
      const its = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      for (let i = 0; i < its.length; i++) items.push(its[i]);
    }
  }
  if (!items.length) return 0;

  const seleccion = await sequence.getSelection();
  const previos = await seleccion.getTrackItems();
  for (let i = 0; i < previos.length; i++) seleccion.removeItem(previos[i]);
  for (let i = 0; i < items.length; i++) {
    try { seleccion.addItem(items[i], true); } catch (e) { try { seleccion.addItem(items[i]); } catch (e2) {} }
  }

  const editor = ppro.SequenceEditor.getEditor(sequence);
  project.lockedAccess(() => {
    transaccion(project, (a) => {
      a.addAction(editor.createRemoveItemsAction(seleccion, false, ppro.Constants.MediaType.ANY));
    }, "vaciar la secuencia");
  });
  /* Con los clips borrados todavía ADENTRO de la selección, la edición siguiente es la que tiraba
     Premiere (ver `vaciarSeleccion`), y `armarSecuencia` pega justo después. Nunca se lo vio fallar,
     pero si falla se frena acá, con la secuencia vacía: `A_MEDIAS` dice qué quedó. Auditoría del
     2026-10-17, `objetivo#4`. */
  if (!(await vaciarSeleccion(sequence, seleccion, items))) {
    throw new Error(`vaciando "${sequence.name}", la selección NO quedó vacía después de borrar: no se pega nada ` +
      "encima, porque la edición siguiente con un clip borrado adentro de la selección es la que tiraba Premiere. " +
      "Deseleccioná en Premiere (Cmd+Shift+A) antes de seguir");
  }

  let quedan = 0;
  for (const g of grupos) {
    for (let t = 0; t < g.cuantas; t++) {
      const track = await g.traer(t);
      if (track) quedan += (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)).length;
    }
  }
  return items.length - quedan;
}

/**
 * Arma una secuencia a partir de un medio.
 *
 * La firma es **`createSequenceFromMedia(nombre, medio)`**: con un solo
 * argumento contesta "Illegal Parameter type". Se descubrió porque `mirarMedio`
 * probaba las dos formas y se quedaba con la que anduviera — pero no informaba
 * CUÁL, así que el dato se perdió y `analizar` volvió a escribir la equivocada.
 * De ahí que esto sea una función sola y no dos copias.
 *
 * La secuencia hereda resolución y fps del medio, así que el cuadro sale en su
 * proporción real y no metido dentro de otra.
 */
async function crearSecuenciaDesde(project, medio, nombre) {
  const intentos = [];
  const formas = [
    ["(nombre, medio)", () => project.createSequenceFromMedia(nombre || "BRIDGE temporal", medio)],
    ["(medio)", () => project.createSequenceFromMedia(medio)]
  ];
  for (let i = 0; i < formas.length; i++) {
    try {
      const r = await formas[i][1]();
      if (r) return r;
      intentos.push(formas[i][0] + " devolvió " + describirValor(r));
    } catch (e) {
      intentos.push(formas[i][0] + ": " + (e && e.message ? e.message : e));
    }
  }
  throw new Error(
    `No se pudo armar una secuencia con "${String(medio.name)}". Intentos: ${intentos.join(" | ")}.`
  );
}

/**
 * Mira un medio del proyecto sin ensuciar nada: arma una secuencia temporal con
 * él, saca los cuadros, y la borra.
 *
 * Hace falta porque `frame` y `vistazo` exportan de una SECUENCIA, no del panel
 * de proyecto: un clip recién importado se ve en `medios` pero no se puede
 * mirar hasta que esté en un timeline.
 *
 * Se usa `createSequenceFromMedia` y no crear-e-insertar porque además hereda la
 * resolución y los fps del medio, así que el cuadro sale en su proporción real y
 * no metido dentro de otra.
 *
 * La secuencia se borra SIEMPRE, incluso si algo falla en el medio: si no, cada
 * vistazo deja una secuencia suelta en el proyecto del usuario.
 */
async function mirarMedio(params) {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("No hay un proyecto abierto en Premiere.");

  const medio = await buscarMedio(project, params.medio);
  const nombreMedio = String(medio.name);

  const antes = await project.getActiveSequence();
  const nombreAntes = antes ? String(antes.name) : null;

  const temporal = await crearSecuenciaDesde(project, medio, "BRIDGE mirar");
  const pedidos = Array.isArray(params.tiempos) ? params.tiempos.filter((t) => typeof t === "number") : null;

  const nombreTemporal = String(temporal.name);
  let salida = null;
  let fallo = null;

  try {
    await project.setActiveSequence(temporal);
    if (pedidos && pedidos.length) {
      /*
       * Tiempos EXPLÍCITOS, en segundos de la fuente. Sirve para ir a mirar un
       * momento concreto —un hueco sin transcripción, por ejemplo, a ver si hay
       * alguien tocando— en vez de repartir parejo y esperar tener suerte.
       *
       * Se convierten con el reloj del clip que quedó en la temporal en vez de
       * suponer que fuente y secuencia coinciden.
       */
      const track = await temporal.getVideoTrack(0);
      const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      const reloj = items.length ? await relojDelClip(items[0]) : null;
      let largoTemporal = 0;
      for (let k = 0; k < items.length; k++) {
        const x = await tiemposDe(items[k]);
        if (x.hasta > largoTemporal) largoTemporal = x.hasta;
      }
      const cuadros = [];
      for (let i = 0; i < pedidos.length; i++) {
        const enTemporal = reloj ? reloj.aSegundosDeSecuencia(aTick(pedidos[i])) : pedidos[i];
        /*
         * El playhead se mueve sobre la secuencia ACTIVA pedida de nuevo, no
         * sobre la referencia `temporal`. Esa referencia queda vieja después de
         * las transacciones y `setPlayerPosition` sobre ella no hace nada —
         * mientras `frame()` sí pide la activa fresca. Resultado: todos los
         * cuadros salían idénticos, del segundo 0, y parecían decir que el
         * sujeto estaba inmóvil.
         */
        const { sequence: activa } = await getProyectoYSecuencia();
        /*
         * Fuera de rango se INFORMA, no se aplasta contra el borde.
         *
         * Antes había un `Math.max(0, enTemporal)`: con un tiempo negativo
         * —cosa que pasaba cuando el medio tenía in/out puestos y la temporal
         * no arrancaba en 0— los cuatro cuadros salían del segundo 0, idénticos,
         * y parecían una respuesta legítima que decía que no pasaba nada.
         * Devolver menos es mejor que devolver algo que no es.
         */
        if (enTemporal < -0.001 || enTemporal > largoTemporal + 0.001) {
          cuadros.push({
            segundos: pedidos[i],
            enLaTemporal: Number(enTemporal.toFixed(2)),
            fuera: true,
            porque: `cae fuera de la temporal, que va de 0 a ${largoTemporal.toFixed(2)}s` +
              (enTemporal < 0 ? " — el medio tiene in/out puestos en el panel de proyecto" : "")
          });
          continue;
        }
        await activa.setPlayerPosition(aTick(enTemporal));
        const quedo = aSegundos(await activa.getPlayerPosition());
        const f = await frame({ ancho: params.ancho || 280 });
        cuadros.push({
          segundos: pedidos[i],
          enLaTemporal: Number(enTemporal.toFixed(2)),
          playheadReal: Number(quedo.toFixed(2)),
          pngBase64: f.pngBase64
        });
      }
      salida = { cuadros: cuadros };
    } else {
      salida = await vistazo({
        cuantos: params.cuantos || 6,
        ancho: params.ancho || 280
      });
    }
  } catch (e) {
    fallo = e && e.message ? e.message : String(e);
  }

  // Limpieza, pase lo que pase: la secuencia era un andamio, no un resultado.
  const limpieza = [];
  try {
    await project.deleteSequence(temporal);
    limpieza.push("secuencia temporal borrada");
  } catch (e) {
    limpieza.push("NO se pudo borrar \"" + nombreTemporal + "\": " + (e && e.message ? e.message : e));
  }
  if (nombreAntes) {
    try {
      const lista = await project.getSequences();
      for (let i = 0; i < lista.length; i++) {
        if (String(lista[i].name) === nombreAntes) { await project.setActiveSequence(lista[i]); break; }
      }
    } catch (e) { limpieza.push("no se pudo volver a \"" + nombreAntes + "\""); }
  }

  if (fallo) throw new Error(`Se armó la secuencia pero fallaron los cuadros: ${fallo}. ${limpieza.join(" · ")}`);

  return {
    resumen:
      `"${nombreMedio}": ${salida.cuadros.filter((c) => !c.fuera).length} cuadros ` +
      `de una secuencia temporal · ` +
      (salida.cuadros.some((c) => c.fuera)
        ? `OJO: ${salida.cuadros.filter((c) => c.fuera).length} tiempo(s) quedaron FUERA y no se miraron — ` +
          salida.cuadros.filter((c) => c.fuera)[0].porque + " · "
        : "") +
      limpieza.join(" · ") +
      ". Son fotos sueltas: lo que pasa entre una y otra no se ve.",
    medio: nombreMedio,
    cuadros: salida.cuadros,
    limpieza: limpieza
  };
}

/**
 * Cuadros Y texto, alineados: cada imagen viene con lo que se dice ahí.
 *
 * Existe porque las dos fuentes dicen cosas DISTINTAS, no la misma dos veces.
 * Medido con un caso real: las imágenes mostraban un taller de arte y el texto
 * reveló que era una publicidad de porcelanato, con marca y todo. Mirando solo
 * los cuadros, la descripción salía bien del lugar y mal del video.
 *
 * El reparto no es decorativo: a cada cuadro le corresponde lo que se dice desde
 * él hasta el siguiente, así el texto entero queda distribuido y no se pierde
 * nada en los huecos.
 */
async function analizar(params) {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("No hay un proyecto abierto en Premiere.");

  /*
   * Cada paso dice cuál es. La primera versión dejaba pasar el error crudo de la
   * API —"Illegal Parameter type" y nada más— y con seis llamadas distintas
   * adentro eso no se puede diagnosticar. Es la misma regla que el resto del
   * repo, aplicada acá tarde.
   */
  const etapa = async (nombreEtapa, fn) => {
    try { return await fn(); }
    catch (e) { throw new Error(`[${nombreEtapa}] ${e && e.message ? e.message : e}`); }
  };

  const cuantos = Math.max(2, Math.min(12, Math.round(params.cuantos || 6)));

  // 1) El texto primero: si no hay, conviene saberlo antes de armar nada.
  /*
   * `palabras: true` es obligatorio acá: sin eso `transcripcion` devuelve la
   * forma compacta —segmentos con su texto pero sin los tiempos por palabra— y
   * el reparto por cuadro se arma sobre un arreglo vacío. Salieron cinco cuadros
   * mudos.
   */
  const texto = await etapa("leer la transcripción", () =>
    transcripcion(Object.assign({}, params.medio ? { medio: params.medio } : params, { palabras: true })));
  if (!texto.hay) {
    throw new Error(
      `"${texto.clip}" no tiene transcripción, así que no hay texto que cruzar con las ` +
      "imágenes. Transcribilo en el panel Text de Premiere, o usá premiere_mirar_medio " +
      "para ver solo los cuadros."
    );
  }
  const nombre = texto.clip;

  // 2) Los cuadros. Con `medio` hay que montar una secuencia temporal, porque
  //    exportSequenceFrame exporta de una secuencia y no del panel de proyecto.
  let cuadros = [], limpieza = [];

  if (params.medio) {
    const medio = await etapa("encontrar el medio", () => buscarMedio(project, params.medio));
    const antes = await project.getActiveSequence();
    const nombreAntes = antes ? String(antes.name) : null;

    const temporal = await etapa("crear la secuencia temporal", () =>
      crearSecuenciaDesde(project, medio, "BRIDGE analizar"));
    if (!temporal) throw new Error(`No se pudo armar una secuencia con "${nombre}".`);

    try {
      await etapa("activar la temporal", () => project.setActiveSequence(temporal));
      /*
       * El muestreo va en tiempo de la secuencia TEMPORAL, y los tiempos del
       * texto son de fuente. Se convierten con el reloj del clip que quedó
       * adentro en vez de suponer que coinciden: normalmente el clip arranca en
       * 0 sin recorte y da lo mismo, pero suponerlo es exactamente el error que
       * ya se pagó dos veces en este repo.
       */
      const items = await etapa("leer el clip de la temporal", async () => {
        const track = await temporal.getVideoTrack(0);
        return await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      });
      const dentroDeLaTemporal = items.length
        ? (await etapa("armar el reloj del clip", () => relojDelClip(items[0]))).aSegundosDeSecuencia
        : null;
      const aTemporal = (segundosDeFuente) =>
        dentroDeLaTemporal ? dentroDeLaTemporal(aTick(segundosDeFuente)) : segundosDeFuente;

      const desdeT = Math.max(0, aTemporal(texto.segmentos[0].desdeFuente));
      const hastaT = aTemporal(texto.segmentos[texto.segmentos.length - 1].hastaFuente);
      if (!isFinite(desdeT) || !isFinite(hastaT) || hastaT <= desdeT) {
        throw new Error(
          `[calcular el rango] quedó ${desdeT} a ${hastaT} en la temporal, a partir de ` +
          `${texto.segmentos[0].desdeFuente}-${texto.segmentos[texto.segmentos.length - 1].hastaFuente}s de fuente.`
        );
      }
      const v = await etapa("sacar los cuadros", () =>
        vistazo({ cuantos: cuantos, desde: desdeT, hasta: hastaT, ancho: params.ancho || 280 }));
      cuadros = v.cuadros;
    } finally {
      try { await project.deleteSequence(temporal); limpieza.push("secuencia temporal borrada"); }
      catch (e) { limpieza.push("NO se pudo borrar la temporal: " + (e && e.message ? e.message : e)); }
      if (nombreAntes) {
        try {
          const lista = await project.getSequences();
          for (let i = 0; i < lista.length; i++) {
            if (String(lista[i].name) === nombreAntes) { await project.setActiveSequence(lista[i]); break; }
          }
        } catch (e) { /* no es motivo para fallar */ }
      }
    }
  } else {
    const v = await vistazo({ cuantos: cuantos, ancho: params.ancho || 280 });
    cuadros = v.cuadros;
  }

  /*
   * 3) El reparto. A cada cuadro le toca lo que se dice desde él hasta el
   *    siguiente. Se compara contra los tiempos de FUENTE porque son los que
   *    tiene el texto y son los que no dependen de dónde esté puesto el clip.
   */
  const palabras = texto.segmentos.flatMap((sg) =>
    (sg.palabras || []).map((w) => ({ t: w.desdeFuente, texto: w.texto })));
  if (!palabras.length) {
    throw new Error(
      `La transcripción de "${nombre}" vino sin tiempos por palabra (${texto.segmentos.length} ` +
      "segmentos), así que no hay con qué repartir el texto entre los cuadros."
    );
  }

  const primero = texto.segmentos[0].desdeFuente;
  const ultimo = texto.segmentos[texto.segmentos.length - 1].hastaFuente;
  const paso = cuadros.length > 1 ? (ultimo - primero) / (cuadros.length - 1) : ultimo - primero;

  const conTexto = cuadros.map((c, i) => {
    const desde = i === 0 ? -Infinity : primero + paso * (i - 0.5);
    const hasta = i === cuadros.length - 1 ? Infinity : primero + paso * (i + 0.5);
    const dice = palabras.filter((w) => w.t >= desde && w.t < hasta).map((w) => w.texto).join(" ");
    return { segundos: c.segundos, pngBase64: c.pngBase64, dice: dice || "(no se habla acá)" };
  });

  return {
    resumen:
      `"${nombre}": ${conTexto.length} cuadros con lo que se dice en cada uno · ` +
      `${palabras.length} palabras en total` +
      (limpieza.length ? " · " + limpieza.join(" · ") : "") +
      ". Las imágenes y el texto suelen decir cosas distintas: mirá las dos.",
    medio: nombre,
    cuadros: conTexto,
    textoCompleto: texto.segmentos.map((sg) => sg.texto).join(" ")
  };
}

/**
 * Parte un clip en dos, en un tiempo de la secuencia.
 *
 * **La API no tiene razor**, así que se emula, y LA COLA ES UN CLON DEL CLIP (2026-09-25). Se clona
 * el clip —y cada uno de sus socios— pasado el final de la secuencia, al clon se le recorta el
 * inicio hasta el punto de corte, al original el final, el clon recortado se CLONA a su lugar y el
 * estacionado se saca. Todo en tiempo de SECUENCIA: no se tocan los in/out del medio ni se pisa nada.
 *
 * Hasta el 2026-09-30 el estacionado se MOVÍA a su lugar, y eso lo dejaba fuera de orden en la
 * lista de la pista: Premiere no lo dibujaba ni lo exportaba (el paso 4, abajo). Clonarlo lo pone
 * en orden, y cuesta un borrado por dentro, que cuenta en el tope de `borrar`.
 *
 * Hasta ese día la cola se REINSERTABA: `createOverwriteItemAction` con el medio entero. Eso no es
 * el clip, es una instancia NUEVA del medio, y se pagó en un podcast, en un reporte de uso: partir una ISO
 * de 6 streams puesta sin audio trajo SEIS clips de audio a A2–A7, prendidos y sonando encima del
 * switch, y la cola volvió con el nombre del medio. Reproducido en el proyecto de prueba, donde
 * además perdió su Lumetri. Y por el mismo camino, lo que el reporte no vio:
 *
 *   - el audio iba a las pistas que ESPEJAN el video, lo tuviera o no el original, y el overwrite
 *     PISA: con algo en esas pistas en ese tramo, se borraba sin aviso;
 *   - la cola nacía con los componentes por defecto: sin efectos, sin el Essential Sound ni el
 *     volumen de su audio, a 1x y prendida. Solo Scale y Position se reponían.
 *
 * El clon, medido ese día con las tres formas de la firma: es UN item —clonar el video no trae su
 * audio— y trae el nombre, el apagado y los efectos con sus valores. Un clip de audio se clona a su
 * misma pista. Así que el grupo se arma clonando cada socio, y la cola tiene exactamente el audio
 * que tenía el original, en las mismas pistas. `createSetStartAction` recorta el borde izquierdo en
 * tiempo de secuencia y Premiere calcula la entrada; `createMoveAction` toma un delta.
 *
 * EL COSTO, y se dice en cada corte que lo paga: **la cola queda SIN VÍNCULO en Premiere.** La API
 * no crea vínculos —no hay un método en ninguna de sus 71 clases— y un clon nace suelto: leído en el
 * `.prproj` guardado, que es donde Premiere guarda los grupos. El bridge los sigue emparejando por
 * medio y rango, y a mano se vuelven a vincular con Cmd+L. El editor lo eligió antes que perder el
 * procesamiento de la cola.
 *
 * `SEQUENCE_OPERATION_APPLYCUT` no sirve para esto: es qué hacer con los cortes que encuentra la
 * detección de escenas, no un corte en un tiempo cualquiera.
 */
async function cortar(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  if (typeof params.segundos !== "number") throw new Error("Falta `segundos`: dónde partir.");

  /*
   * El punto de corte se CUANTIZA AL FRAME antes de tocar nada.
   *
   * `createSetEndAction` guarda el tick exacto —no snapea— y el overwrite de la
   * cola sí snapea al frame. Con un corte entre frames la cabeza terminaba en
   * 313.03 y la cola arrancaba en 313.04: un hueco de 10ms que en el timeline
   * es un parpadeo.
   *
   * Y no se arregla pegando la cola en el tick exacto de la cabeza, que fue el
   * primer intento: el problema es que ESE tick no está sobre un frame. En la
   * interfaz de Premiere no se puede cortar entre frames; acá tampoco debería.
   *
   * Pasó en el M1 siete veces, y se entiende: los puntos de corte salían de
   * tiempos de palabras de la transcripción, con decimales arbitrarios, así que
   * casi ninguno caía sobre un frame.
   */
  let tickCorte = aTick(params.segundos);
  /*
   * Y se INFORMA qué pasó al cuantizar. La primera versión tenía un `catch`
   * vacío, la cuantización no hizo nada, y la tanda de prueba dio idéntica sin
   * ninguna pista de por qué. Un intento que falla en silencio es el modo de
   * fallar nº1 de este archivo — cometido justo mientras se arreglaba otro.
   */
  let cuantizado = null;
  {
    let tb = null;
    try { tb = await sequence.getTimebase(); } catch (e) { tb = null; }
    const antesSeg = aSegundos(tickCorte);
    const intentos = [];

    /*
     * `alignToNearestFrame(timebase)` contesta "Illegal Parameter type", así que
     * la firma no es la obvia. Se enumeran las formas plausibles y se prueban,
     * igual que con `createAddMarkerAction`; la última no usa la API sino
     * aritmética entera sobre ticks, que no depende de ninguna firma.
     */
    const formas = [
      ["alignToNearestFrame(timebase)", () => tickCorte.alignToNearestFrame(tb)],
      ["alignToNearestFrame(Number(timebase))", () => tickCorte.alignToNearestFrame(Number(tb))],
      ["alignToNearestFrame(String(timebase))", () => tickCorte.alignToNearestFrame(String(tb))],
      ["alignToFrame(timebase)", () => tickCorte.alignToFrame(tb)],
      ["redondeo entero de ticks", () => {
        const tpf = Number(tb);
        if (!isFinite(tpf) || tpf <= 0) return null;
        const ticks = Number(tickCorte.ticks);
        return ppro.TickTime.createWithTicks(String(Math.round(ticks / tpf) * tpf));
      }]
    ];

    for (const [nombre, fn] of formas) {
      let r = null;
      try { r = fn(); } catch (e) { intentos.push(`${nombre}: ${e && e.message ? e.message : e}`); continue; }
      if (!r || r.ticks === undefined) { intentos.push(`${nombre}: devolvió ${r}`); continue; }
      const despuesSeg = aSegundos(r);
      // La prueba no es que no tire: es que caiga en un frame y no se vaya lejos.
      if (Math.abs(despuesSeg - antesSeg) > 0.2) { intentos.push(`${nombre}: se fue a ${despuesSeg}s`); continue; }
      tickCorte = r;
      cuantizado = (Math.abs(despuesSeg - antesSeg) < 0.0005
        ? `ya caía en un frame`
        : `corte cuantizado ${antesSeg.toFixed(4)}s → ${despuesSeg.toFixed(4)}s`) + ` · vía ${nombre}`;
      break;
    }
    if (!cuantizado) {
      cuantizado = `NO SE CUANTIZÓ (timebase ${JSON.stringify(tb)}): ${intentos.join(" | ")}`;
    }
  }
  const t = aSegundos(tickCorte);

  const encontrado = await ubicarClip(sequence, params);
  const clip = encontrado.clip;
  const antes = await tiemposDe(clip);

  /* EN TICKS Y CON MEDIO CUADRO DE ESTA SECUENCIA (2026-10-18), como `sacarRangos` desde el 2026-10-01. Era un
     margen fijo de 0,02 s sobre los segundos redondeados: medio cuadro a 25 fps, pero un cuadro entero a 50,
     59,94 y 60, así que ahí rebotaba el corte a un cuadro del borde —el de un cuadro de flash—, que es válido,
     diciendo que «cae fuera» (auditoría 2026-10-17). El corte ya está en un cuadro: con medio de margen, al
     menos uno adentro. */
  let tpfGuarda = null;
  try { tpfGuarda = Number(await sequence.getTimebase()); } catch (e) { tpfGuarda = null; }
  const margenGuarda = isFinite(tpfGuarda) && tpfGuarda > 0 ? tpfGuarda / 2 : 0.02 * TICKS_POR_SEGUNDO;
  const kClip = await ticksDe(clip), kCorte = Number(tickCorte.ticks);
  if (!(kCorte - kClip.s > margenGuarda && kClip.e - kCorte > margenGuarda)) {
    throw new Error(
      `El corte en ${t}s cae fuera de "${encontrado.nombre}", que va de ${antes.desde} a ${antes.hasta}s ` +
      "(y no puede ser justo en un borde)."
    );
  }

  /*
   * A OTRA VELOCIDAD NO SE CORTA. El clon y los recortes van en tiempo de secuencia, así que en
   * teoría no dependen de ella, pero no está medido: ningún verbo la cambia y el proyecto de prueba
   * no tiene un clip así. La reinserción de antes la ignoraba —la cola salía a 1x y con la entrada
   * corrida— sin avisar. Rebotar antes de tocar nada es mejor que un corte que no se probó.
   */
  const velocidad = await velocidadDe(clip);
  let alReves = false;
  try { alReves = !!(await clip.isSpeedReversed()); } catch (e) { alReves = false; }
  if (velocidad !== 1 || alReves) {
    throw new Error(
      `"${encontrado.nombre}" corre a ${velocidad === null ? "una velocidad que no se pudo leer" : velocidad + "x"}` +
      (alReves ? " y al revés" : "") + ": `cortar` no está medido con otra velocidad, y NO se tocó nada. " +
      "Partilo en Premiere con la C."
    );
  }

  /*
   * EL GRUPO: el clip y sus socios del otro tipo, por `sociosDe`, el emparejado de `desactivar`:
   * junta TODOS los streams de un multicanal y, con dos planos del mismo medio en el mismo instante,
   * desempata por el in-point o no toca. Si el clip es de AUDIO, sus socios son su video y los otros
   * streams de ese video. `soloVideo` no parte el audio: sigue entero debajo de las dos partes.
   *
   * Con una duda se parte SOLO el clip pedido, y se dice: el audio queda entero debajo, que no
   * desincroniza nada. Partir el audio de otro plano creyendo que es el de este sí.
   */
  const soloVideo = params.soloVideo === true;
  let socios = [];
  let duda = null;
  if (!soloVideo) {
    if (!encontrado.esAudio) {
      const s = (await sociosDe(sequence, [clip], true))[0];
      socios = s.socios;
      duda = s.motivo;
    } else {
      /* Desde un AUDIO, `sociosDe` ya devuelve el video de su plano y los otros streams, y desempata
         por el in-point (2026-10-18): antes se armaba acá con dos llamadas. */
      const v = (await sociosDe(sequence, [clip], false))[0];
      duda = v.motivo;
      if (!duda) socios = v.socios;
    }
  }
  const miembros = [{ item: clip, pista: encontrado.pista, nombre: encontrado.nombre }]
    .concat(socios.map((s) => ({ item: s.clip, pista: s.pista, nombre: null })));
  const pistaDe = async (etq) => {
    const m = /^([VA])(\d+)$/.exec(etq);
    const i = Number(m[2]) - 1;
    return m[1] === "V" ? sequence.getVideoTrack(i) : sequence.getAudioTrack(i);
  };
  const deClips = async (etq) => {
    const tr = await pistaDe(etq);
    return tr ? await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
  };

  /*
   * DÓNDE SE ESTACIONAN LOS CLONES: un segundo después del final, en cuadro. Ahí no hay nada en
   * ninguna pista, y un clon es un overwrite: estacionado ahí no pisa nada. Se toma el mayor entre
   * el final de la secuencia y el del último clip de cada pista del grupo, por si `getEndTime`
   * contara solo una parte. Los clips de una pista vienen en orden, así que el último es el último.
   */
  let tpf = null;
  try { tpf = Number(await sequence.getTimebase()); } catch (e) { tpf = null; }
  const paso = isFinite(tpf) && tpf > 0 ? tpf : TICKS_POR_SEGUNDO;
  let finTicks = Number((await sequence.getEndTime()).ticks);
  for (const m of miembros) {
    const its = await deClips(m.pista);
    const ultimo = its.length ? its[its.length - 1] : null;
    if (ultimo) finTicks = Math.max(finTicks, Number((await ultimo.getEndTime()).ticks));
  }
  const parqueTicks = Math.ceil((finTicks + TICKS_POR_SEGUNDO) / paso) * paso;
  const inicioTicks = Number((await clip.getStartTime()).ticks);
  const finClipTicks = Number((await clip.getEndTime()).ticks);
  const corteTicks = Number(tickCorte.ticks);
  const tk = (n) => ppro.TickTime.createWithTicks(String(Math.round(n)));
  const seg = (n) => Number((n / TICKS_POR_SEGUNDO).toFixed(3));
  // Medio milisegundo: la API guarda el tick exacto; esto es solo para no comparar floats a ciegas.
  const TOL = TICKS_POR_SEGUNDO / 2000;
  const cerca = (a, b) => Math.abs(a - b) <= TOL;

  const itemsAntes = (await contarItems(sequence)).total;
  const trPrincipal = await pistaDe(encontrado.pista);
  const contarTransiciones = async () => {
    try { return (await trPrincipal.getTrackItems(ppro.Constants.TrackItemType.TRANSITION, false)).length; }
    catch (e) { return null; }
  };
  const transicionesAntes = await contarTransiciones();

  /*
   * Cada paso es una transacción aparte y se RELEE antes del siguiente: un paso que no entró no
   * deja al siguiente trabajar sobre un estado que no existe. Si algo falla, se dice qué quedó
   * dónde y cuántos Cmd+Z lo deshacen, que son las transacciones que corrieron. De a
   * `TOPE_LOTE`, y espaciadas: `enLotes` espacia sus lotes y `esperarEntreTx` los pasos.
   */
  let transacciones = 0;
  const correr = async (fabricas, nombre) => {
    const r = await enLotes(project, fabricas.map((f) => [f]), nombre);
    transacciones += r.corrieron;
    return r;
  };
  const deshacer = () => (transacciones ? ` · ${transacciones} Cmd+Z lo deshace${transacciones > 1 ? "n" : ""}` : " · no corrió ninguna transacción");
  const fallar = (que, estado) => {
    const e = new Error(`NO SE PARTIÓ "${encontrado.nombre}" en ${encontrado.pista}: ${que}` +
      (estado ? ` · ${estado}` : "") + deshacer());
    e.quedoAMedias = transacciones > 0;
    e.transacciones = transacciones;
    throw e;
  };
  const estacionados = (n) => `quedaron ${n} clon(es) ESTACIONADOS en ${seg(parqueTicks)}s, pasado el final de la secuencia`;

  /*
   * El estacionado se BORRA al final (paso 5), y cuenta en su propio tope —`ESTACIONADO_TOPE`, medido—, no en el
   * de `borrar`. Se mira ANTES de tocar nada: frenar con la cabeza ya cortada dejaría un hueco.
   */
  const cupo = estacionadoPermitido();
  if (!cupo.ok) {
    throw new Error(`NO SE PARTIÓ "${encontrado.nombre}": \`cortar\` borra por dentro el clon estacionado, y van ` +
      `${ESTACIONADO_TOPE} en ${BORRAR_VENTANA_MS / 1000} s, el tope medido. Pedilo de nuevo en ${cupo.libreEn} s. NO se tocó nada.`);
  }

  // 1) Clonar el grupo, estacionado.
  const ed = ppro.SequenceEditor.getEditor(sequence);
  const offTicks = parqueTicks - inicioTicks;
  const r1 = await correr(miembros.map((m) => () => ed.createCloneTrackItemAction(m.item, tk(offTicks), 0, 0)),
    "cortar: clonar la cola");
  const clones = [];
  for (const m of miembros) {
    const its = await deClips(m.pista);
    const ultimo = its.length ? its[its.length - 1] : null;
    const aca = ultimo && cerca(Number((await ultimo.getStartTime()).ticks), parqueTicks) ? ultimo : null;
    clones.push(aca);
  }
  const faltan = miembros.filter((m, i) => !clones[i]).map((m) => m.pista);
  if (faltan.length) {
    fallar(`no apareció el clon en ${faltan.join(", ")}` + (r1.errores.length ? ` (${r1.errores.join(" | ")})` : ""),
      estacionados(clones.filter(Boolean).length));
  }

  // 2) Recortarles el inicio hasta el punto de corte, todavía estacionados.
  await esperarEntreTx();
  const inicioCola = parqueTicks + (corteTicks - inicioTicks);
  const r2 = await correr(clones.map((c) => () => c.createSetStartAction(tk(inicioCola))), "cortar: recortar la cola");
  const iniciosCola = [];
  for (const c of clones) iniciosCola.push(Number((await c.getStartTime()).ticks));
  const malRecortados = miembros.filter((m, i) => !cerca(iniciosCola[i], inicioCola)).map((m) => m.pista);
  if (malRecortados.length) {
    fallar(`el inicio de la cola no quedó en el corte en ${malRecortados.join(", ")}` +
      (r2.errores.length ? ` (${r2.errores.join(" | ")})` : ""), estacionados(clones.length));
  }

  // 3) Recortar el original —y sus socios— hasta el punto de corte: la cabeza.
  await esperarEntreTx();
  const r3 = await correr(miembros.map((m) => () => m.item.createSetEndAction(tickCorte)), "cortar: recortar la cabeza");
  const malCabeza = [];
  for (const m of miembros) {
    if (!cerca(Number((await m.item.getEndTime()).ticks), corteTicks)) malCabeza.push(m.pista);
  }
  if (malCabeza.length) {
    fallar(`la cabeza no quedó cortada en ${malCabeza.join(", ")}` + (r3.errores.length ? ` (${r3.errores.join(" | ")})` : ""),
      estacionados(clones.length));
  }

  /*
   * 4) La cola se CLONA a su lugar, no se MUEVE (2026-09-30, un reporte de uso). Mover el estacionado lo
   * dejaba último en la LISTA de la pista con un tiempo de en medio, y Premiere no dibuja ni exporta
   * un clip fuera de orden en su lista: medido en el proyecto de prueba, de cinco colas se veía sólo
   * la del último clip —la única que no rompía el orden—, con material real y sintético, a 25 y a 50
   * fps; `clips` las leía en su lugar, el export salía sin ellas, y el orden queda GUARDADO en el
   * .prproj, así que reiniciar no lo cura. Un clon, en cambio, entra en la lista en su lugar (medido
   * igual), y el del estacionado ya trae el recorte, los efectos y el nombre. Se lo busca por su
   * inicio: después de recortar la cabeza, lo único que arranca en el corte es la cola.
   */
  await esperarEntreTx();
  const r4 = await correr(clones.map((c, i) => () => ed.createCloneTrackItemAction(c, tk(corteTicks - iniciosCola[i]), 0, 0)),
    "cortar: pegar la cola");
  const colasItem = [];
  for (const m of miembros) {
    let aca = null;
    for (const x of await deClips(m.pista)) {
      if (x && cerca(Number((await x.getStartTime()).ticks), corteTicks)) { aca = x; break; }
    }
    colasItem.push(aca);
  }
  const colas = [];
  for (const c of colasItem) colas.push(c ? await tiemposDe(c) : null);
  const malPegados = miembros.filter((m, i) => !(colas[i] && Math.abs(colas[i].desde - t) < 0.001 && Math.abs(colas[i].hasta - antes.hasta) < 0.001))
    .map((m) => m.pista);
  if (malPegados.length) {
    fallar(`la cola no quedó en ${t}–${antes.hasta}s en ${malPegados.join(", ")}` + (r4.errores.length ? ` (${r4.errores.join(" | ")})` : ""),
      `OJO: la cabeza ya está cortada, así que entre ${t} y ${antes.hasta}s puede haber un HUECO · ` + estacionados(clones.length));
  }

  /*
   * 5) Se saca el estacionado. Es un borrado por dentro: la selección se vacía después —el patrón
   * que tiró Premiere el 2026-09-24— y cuenta en el tope de `borrar`, que se miró arriba. Si no sale,
   * la cola igual está bien puesta: queda el estacionado pasado el final, estirando la secuencia, y
   * se dice.
   */
  await esperarEntreTx();
  let sacado = false, seleccionLimpia = null;
  try {
    const sel = await sequence.getSelection();
    const previos = await sel.getTrackItems();
    for (let z = 0; z < previos.length; z++) sel.removeItem(previos[z]);
    for (const c of clones) { try { sel.addItem(c, false); } catch (e) { /* sigue */ } }
    const r5 = await correr([() => ed.createRemoveItemsAction(sel, false, ppro.Constants.MediaType.ANY)], "cortar: sacar el estacionado");
    if (r5.corrieron > 0) anotarEstacionado();
    seleccionLimpia = await vaciarSeleccion(sequence, sel, clones);
  } catch (e) { /* lo dice la relectura de abajo */ }
  let quedanEstacionados = 0;
  for (const m of miembros) {
    for (const x of await deClips(m.pista)) {
      if (x && Number((await x.getStartTime()).ticks) >= parqueTicks - TOL) quedanEstacionados++;
    }
  }
  sacado = quedanEstacionados === 0;

  /*
   * LA PRUEBA, releída y no deducida: la cabeza y la cola pegadas, la entrada de la cola donde
   * sigue el material, el nombre, y el conteo de TODA la secuencia contra lo esperado —un item más
   * por miembro del grupo—. Ese conteo es justo lo que delató el reporte: 27 → 34 donde tocaba 28.
   */
  const cabeza = await tiemposDe(clip);
  const cola = colas[0];
  const entradaEsperada = Number((antes.entrada + (t - antes.desde)).toFixed(3));
  const entradaBien = Math.abs(cola.entrada - entradaEsperada) < 0.001;
  const pegados = Math.abs(cola.desde - cabeza.hasta) < 0.001;
  const nombreCola = String(await colasItem[0].getName());
  const itemsDespues = (await contarItems(sequence)).total;
  const itemsEsperados = itemsAntes + miembros.length;
  const transicionesDespues = await contarTransiciones();
  const partes = [
    { desde: cabeza.desde, hasta: cabeza.hasta, entrada: cabeza.entrada },
    { desde: cola.desde, hasta: cola.hasta, entrada: cola.entrada }
  ];
  const deAudio = miembros.filter((m) => /^A/.test(m.pista)).map((m) => m.pista);

  return {
    resumen:
      `"${encontrado.nombre}" en ${encontrado.pista}: ${antes.desde}-${antes.hasta}s → ` +
      partes.map((c) => `${c.desde}-${c.hasta}s (entrada ${c.entrada})`).join(" + ") +
      (pegados ? "" : " · OJO: quedó un hueco entre las partes") +
      (entradaBien ? "" : ` · OJO: la cola arranca en ${cola.entrada} del material y tocaba ${entradaEsperada}`) +
      " · la cola es un CLON: trae efectos, nombre y apagado del original" +
      (nombreCola === encontrado.nombre ? "" : ` · OJO: la cola se llama "${nombreCola}"`) +
      (sacado ? "" : ` · OJO: quedaron ${quedanEstacionados} clon(es) ESTACIONADOS pasado el final, estirando la secuencia: borralos`) +
      (seleccionLimpia === false ? " · OJO: la selección no quedó vacía después de sacar el estacionado" : "") +
      (soloVideo
        ? " · soloVideo: el audio sigue entero debajo"
        : duda
          ? ` · OJO: ${duda}. Se partió SOLO este clip: el audio sigue entero debajo`
          : miembros.length > 1
            ? ` · partido con ${miembros.length - 1} socio(s) (${miembros.slice(1).map((m) => m.pista).join(", ")}), en sus mismas pistas`
            : encontrado.esAudio ? " · sin video vinculado: se partió solo este clip" : " · sin audio vinculado: la cola tampoco lleva") +
      ` · items en la secuencia ${itemsAntes} → ${itemsDespues}` +
      (itemsDespues === itemsEsperados ? "" : ` · OJO: se esperaban ${itemsEsperados}`) +
      (transicionesAntes !== null && transicionesDespues !== null && transicionesAntes !== transicionesDespues
        ? ` · OJO: ${encontrado.pista} tenía ${transicionesAntes} transición(es) y quedaron ${transicionesDespues}` : "") +
      (miembros.length > 1
        ? ` · la cola queda SIN VÍNCULO en Premiere: la API no crea vínculos. El bridge la sigue emparejando por medio y rango; a mano, Cmd+L`
        : "") +
      ` · ${transacciones} Cmd+Z lo deshace${transacciones > 1 ? "n" : ""}` +
      /* `cuantizado` dice CUANTO se movio el corte para caer en cuadro. Hasta el
         2026-09-19 esta linea decia `dichos`, que es una variable de `editarMarcador`
         y aca no existe: el verbo cortaba, reponia el Motion y limpiaba los in/out, y
         recien entonces tiraba ReferenceError armando el mensaje. Quien lo llamaba veia
         un error y concluia que no habia pasado nada — un FALSO NEGATIVO sobre un corte
         que si ocurrio, que es lo que hace que alguien reintente y corte dos veces.
         Y de paso el dato no llegaba al resumen, que es lo mismo que no tenerlo. */
      (cuantizado ? ` · ${cuantizado}` : ""),
    clip: encontrado.nombre,
    partes: partes,
    partio: true,
    pegados: pegados,
    entradaBien: entradaBien,
    cuantizado: cuantizado,
    socios: miembros.slice(1).map((m) => m.pista),
    audioPartido: deAudio,
    duda: duda,
    sinVinculo: miembros.length > 1,
    itemsAntes: itemsAntes,
    itemsDespues: itemsDespues,
    itemsEsperados: itemsEsperados,
    estacionadoSacado: sacado,
    seleccionVaciada: seleccionLimpia,
    transacciones: transacciones
  };
}

/**
 * Saca uno o varios rangos de la secuencia, cerrando el hueco.
 *
 * Es lo que permite editar EN LA SECUENCIA en vez de reconstruirla: respeta
 * todo lo que el usuario haya hecho a mano, que reconstruir pierde.
 *
 * Cada rango son tres operaciones: partir en el inicio, partir en el final, y
 * borrar el pedazo del medio con ripple.
 *
 * **Los rangos se procesan del último al primero.** Cada ripple corre hacia la
 * izquierda todo lo que está a la derecha, así que si se fuera de adelante para
 * atrás, los tiempos de los rangos siguientes ya no valdrían. Yendo al revés,
 * lo que todavía no se tocó no se movió.
 */
async function sacarRangos(params) {
  const { sequence } = await getProyectoYSecuencia();
  const rangos = Array.isArray(params.rangos) ? params.rangos.slice() : [];
  if (!rangos.length) throw new Error("Falta `rangos`: una lista de {desde, hasta} en segundos de la SECUENCIA.");
  for (let i = 0; i < rangos.length; i++) {
    const r = rangos[i];
    if (typeof r.desde !== "number" || typeof r.hasta !== "number" || r.hasta <= r.desde) {
      throw new Error(`El rango ${i} no es válido: ${JSON.stringify(r)}.`);
    }
  }
  rangos.sort((a, b) => b.desde - a.desde);

  const { pista, pistaIndex } = pistaDeVideo(params.pista, "sacarRangos");

  const antesTotal = (await contarItems(sequence)).total;
  const duracionDe = async () => {
    const track = await sequence.getVideoTrack(pistaIndex);
    const its = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    let fin = 0;
    for (let i = 0; i < its.length; i++) { const t = await tiemposDe(its[i]); if (t.hasta > fin) fin = t.hasta; }
    return fin;
  };
  const duracionAntes = await duracionDe();

  /*
   * LA TOLERANCIA ES MEDIO CUADRO DE ESTA SECUENCIA, más un margen para la coma flotante (2026-10-01). Era 0,02 s
   * fijo —medio cuadro a 25 fps—: un borde a medio cuadro, que `cortar` ajusta al de al lado, quedaba a
   * 0,0200000000000000018 del corte y el pedazo no aparecía. Medido en vivo: 3,02–3,22 cortado y sin sacar. Y a
   * 50 fps 0,02 es un cuadro entero.
   */
  let tpfRangos = null;
  try { tpfRangos = Number(await sequence.getTimebase()); } catch (e) { tpfRangos = null; }
  const medioCuadro = (isFinite(tpfRangos) && tpfRangos > 0 ? tpfRangos / TICKS_POR_SEGUNDO : 0.04) / 2 + 1e-6;

  /*
   * EL AUDIO DE OTRO MEDIO NO SE CORTA NI SE CORRE (2026-10-18, medido). Con un WAV en A7, de 1 a 8 s, debajo de un
   * multicanal, sacar 2–3 s partió y corrió el video y sus seis streams, y el WAV quedó entero en 1–8: desde los 3 s,
   * un segundo corrido respecto del video. El verbo contestaba «1 de 1» y `revisar` no puede saberlo, porque no sabe
   * qué iba con qué (auditoría 2026-10-17, `audio#6`). No se corta solo —una música debajo tiene que quedar—: se
   * DICE. Se anota ANTES de tocar nada el audio cuyo medio no está en la pista de video, y sólo lo que termina
   * después del primer rango: lo de antes no se mueve respecto de nada.
   */
  const desdeMinimo = Math.min.apply(null, rangos.map((r) => r.desde));
  const mediosDeLaPista = new Set();
  const ajenos = [];
  let ajenosError = null;
  try {
    const trV = await sequence.getVideoTrack(pistaIndex);
    for (const it of (await trV.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || []) {
      if (!it) continue;
      try { mediosDeLaPista.add(norm((await it.getProjectItem()).name)); } catch (e) { /* sin medio legible: no cuenta */ }
    }
    const nA = await sequence.getAudioTrackCount();
    for (let t = 0; t < nA; t++) {
      const trA = await sequence.getAudioTrack(t);
      if (!trA) continue;
      for (const it of (await trA.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || []) {
        if (!it) continue;
        const x = await tiemposDe(it);
        if (x.hasta <= desdeMinimo + medioCuadro) continue;
        let nom = null;
        try { nom = String((await it.getProjectItem()).name); } catch (e) { continue; }
        if (!mediosDeLaPista.has(norm(nom))) ajenos.push({ pista: "A" + (t + 1), nombre: nom, desde: x.desde, hasta: x.hasta });
      }
    }
  } catch (e) { ajenosError = e && e.message ? e.message : String(e); }   // no poder mirar se DICE, no se calla

  // El índice del clip que contiene un tiempo dado, en esta pista.
  const indiceEn = async (t) => {
    const track = await sequence.getVideoTrack(pistaIndex);
    const its = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    for (let i = 0; i < its.length; i++) {
      const x = await tiemposDe(its[i]);
      if (t > x.desde + medioCuadro && t < x.hasta - medioCuadro) return { indice: i, dentro: true, tiempos: x };
      if (Math.abs(t - x.desde) <= medioCuadro) return { indice: i, dentro: false, tiempos: x };
    }
    return null;
  };

  const hechos = [];
  const fallidos = [];
  let frenado = false, frenadoPorTope = null, frenadoPorSeleccion = null;
  /* Los Cmd+Z son la suma de lo que corrió en cada `cortar` y cada `borrar`: con 7 rangos, ~77. Sin
     decirlo, el editor no sabe hasta dónde deshacer (auditoría 2026-10-17, `tandas#11`). */
  let transacciones = 0;
  /* Los pasos del historial, no las transacciones, cuando el verbo los distingue: en `borrar` también deja su paso la
     transacción que tira armando la acción (2026-10-20). */
  const sumar = (res) => {
    const n = res && isFinite(Number(res.cmdZ)) ? Number(res.cmdZ) : res ? Number(res.transacciones) : NaN;
    if (isFinite(n)) transacciones += n;
    return res;
  };

  for (let i = 0; i < rangos.length; i++) {
    const r = rangos[i];
    /*
     * EL CUPO ENTERO ANTES DE TOCAR EL RANGO (2026-10-01). Un rango son dos cortes —dos estacionados— y el pedazo.
     * Sin mirarlo antes, cuando se llenaba el tope en el medio el rango quedaba CORTADO Y SIN SACAR, y el bucle
     * seguía con los demás: rangos a medias, uno tras otro. Ahora se frena limpio, y lo que falta se puede pedir
     * de nuevo tal cual: se va del último al primero, así que los rangos que no se tocaron no se movieron.
     */
    const cupoCortes = estacionadoPermitido(2), cupoPieza = piezaPermitida();
    if (!cupoCortes.ok || !cupoPieza.ok) {
      frenadoPorTope = { quedan: rangos.slice(i), libreEn: Math.max(cupoCortes.libreEn, cupoPieza.libreEn) };
      break;
    }
    try {
      const a = await indiceEn(r.desde);
      if (!a) { fallidos.push(`${r.desde}-${r.hasta}s: no hay clip en ${r.desde}s`); continue; }
      const b = await indiceEn(r.hasta);
      if (!b) { fallidos.push(`${r.desde}-${r.hasta}s: no hay clip en ${r.hasta}s`); continue; }
      /* Un rango que TERMINA justo en un corte —«hasta el final de este clip»— encuentra en `hasta` el comienzo del
         clip siguiente, y se lo daba por un rango que cruza (2026-10-01, medido: un rango ya cortado en 3,00 y 3,20
         rebotaba así). Si `hasta` cae, a medio cuadro, en el final del clip donde empieza, es de ese clip. */
      const terminaEnSuFinal = !b.dentro && Math.abs(a.tiempos.hasta - r.hasta) <= medioCuadro;
      if (a.indice !== b.indice && !terminaEnSuFinal) {
        fallidos.push(`${r.desde}-${r.hasta}s: el rango cruza de un clip a otro (${a.indice} → ${b.indice}), no se toca`);
        continue;
      }

      /* La selección se mira después de cada paso: con un clip borrado adentro, la edición siguiente es la
         que tiraba Premiere —`borrar` y `cortar` la vacían y lo dicen, y esto lo escuchaba nadie—. Nunca se
         la vio quedar sucia; si pasa, se frena con lo hecho dicho. Auditoría 2026-10-17, `objetivo#4`. */
      const sucia = (rr, que) => { if (rr && rr.seleccionVaciada === false) frenadoPorSeleccion = `${r.desde}-${r.hasta}s, ${que}`; };
      // Partir en el inicio (si no cae justo en un borde).
      if (a.dentro) sucia(sumar(await cortar({ pista: pista, indice: a.indice, segundos: r.desde })), "al cortar en el inicio");
      if (frenadoPorSeleccion) break;
      // Partir en el final del rango.
      const b2 = await indiceEn(r.hasta);
      if (b2 && b2.dentro) sucia(sumar(await cortar({ pista: pista, indice: b2.indice, segundos: r.hasta })), "al cortar en el final");
      if (frenadoPorSeleccion) break;

      /*
       * EL PEDAZO A SACAR SE BUSCA POR TIEMPO, no por índice (2026-09-30). Esto era `a.indice + 1`, que
       * suponía la cola justo después de la cabeza en la lista de la pista. El `cortar` de clones la
       * dejaba ÚLTIMA en la lista, así que en una pista de varios clips `a.indice + 1` era el clip
       * SIGUIENTE: medido en el proyecto de prueba, sacar 2–3 s de [0–6, 6–12, 12–18] borró el 6–12 y
       * dejó el 2–3, con el resumen diciendo «1 de 1 rangos». Con una pista de un solo clip coincidía, y
       * así pasó la prueba del 2026-09-25. Se borra sólo si hay un clip que arranca en `desde` y termina
       * en `hasta`.
       */
      const o = await indiceEn(r.desde);
      if (!o || o.dentro || Math.abs(o.tiempos.hasta - r.hasta) > 2 * medioCuadro) {
        fallidos.push(`${r.desde}-${r.hasta}s: después de cortar no quedó un clip de ${r.desde} a ${r.hasta}s` +
          (o ? ` (en ${r.desde}s hay ${o.tiempos.desde}–${o.tiempos.hasta}s)` : "") + ": NO se borró nada");
        continue;
      }
      const objetivo = o.indice;

      const antesBorrar = (await contarItems(sequence)).total;
      const rb = sumar(await borrar({ pista: pista, indice: objetivo, dejarHueco: false }, "pieza"));
      const despuesBorrar = (await contarItems(sequence)).total;
      if (despuesBorrar >= antesBorrar) { fallidos.push(`${r.desde}-${r.hasta}s: el borrado no sacó nada`); continue; }

      hechos.push({ desde: r.desde, hasta: r.hasta, quito: Number((r.hasta - r.desde).toFixed(3)) });
      sucia(rb, "al borrar el pedazo");
      if (frenadoPorSeleccion) break;
    } catch (e) {
      if (e && isFinite(Number(e.transacciones))) transacciones += Number(e.transacciones);
      fallidos.push(`${r.desde}-${r.hasta}s: ${e && e.message ? e.message : e}`);
      /* Un corte que quedó A MEDIAS —clones estacionados pasado el final, o una cabeza cortada sin
         su cola— no se tapa con los rangos que siguen: cada operación de más aleja el Cmd+Z que lo
         deshace. Se frena acá, con el estado dicho en el error. */
      if (e && e.quedoAMedias) { frenado = true; break; }
    }
  }

  const duracionDespues = await duracionDe();
  const despuesTotal = (await contarItems(sequence)).total;
  const pedido = hechos.reduce((s, h) => s + h.quito, 0);
  const real = duracionAntes - duracionDespues;
  /* Los ajenos cuentan sólo si se sacó algo, y desde el primer rango que de verdad salió. */
  const primeroSacado = hechos.length ? Math.min.apply(null, hechos.map((h) => h.desde)) : null;
  const corridos = primeroSacado === null ? [] : ajenos.filter((a) => a.hasta > primeroSacado + medioCuadro);

  return {
    resumen:
      `"${sequence.name}" en ${pista}: ${hechos.length} de ${rangos.length} rangos · ` +
      `${duracionAntes.toFixed(2)}s → ${duracionDespues.toFixed(2)}s (se fueron ${real.toFixed(2)}s, ` +
      `se pidieron ${pedido.toFixed(2)}s)` +
      /*
       * La tolerancia ESCALA con la cantidad de rangos: cada corte ajusta al
       * frame y deja hasta medio frame de diferencia, así que 32 cortes suman
       * ~0,4s sin que nada esté mal. Con un umbral fijo de 0,3s eso disparaba
       * una alarma falsa justo cuando el verbo más se usa.
       */
      (Math.abs(real - pedido) > 0.15 + hechos.length * 0.02 ? " · OJO: no coinciden" : "") +
      ` · items ${antesTotal} → ${despuesTotal}` +
      (fallidos.length ? ` · NO SE PUDO: ${fallidos.join(" | ")}` : "") +
      (frenado ? " · SE FRENÓ: un corte quedó a medias y los rangos que seguían NO se tocaron" : "") +
      (frenadoPorSeleccion
        ? ` · SE FRENÓ: la selección NO quedó vacía (${frenadoPorSeleccion}) y los rangos que seguían NO se tocaron: ` +
          "deseleccioná en Premiere (Cmd+Shift+A) antes de otra edición"
        : "") +
      (frenadoPorTope
        ? ` · SE FRENÓ EN EL TOPE: ${frenadoPorTope.quedan.length} rango(s) sin tocar —van ~7 por minuto, el ritmo medido—: ` +
          `pedilos de nuevo en ${frenadoPorTope.libreEn} s, tal cual (` +
          frenadoPorTope.quedan.slice().reverse().map((x) => `${x.desde}–${x.hasta}`).join(", ") + ")"
        : "") +
      (corridos.length
        ? ` · OJO: ${corridos.length} clip(s) de audio de OTRO medio no se cortaron ni se corrieron, y desde ` +
          `${primeroSacado}s quedaron corridos respecto del video: ` +
          corridos.slice(0, 3).map((a) => `${a.pista} "${a.nombre}" ${a.desde}–${a.hasta}s`).join(", ") +
          (corridos.length > 3 ? ` y ${corridos.length - 3} más` : "") +
          ". Si es sonido sincronizado, sacale el mismo rango; si es música, está bien"
        : "") +
      (ajenosError && hechos.length ? ` · OJO: no se pudo mirar si quedó audio de otro medio corrido (${ajenosError})` : "") +
      (transacciones
        ? ` · ${transacciones} Cmd+Z lo deshace${transacciones > 1 ? "n" : ""}, uno por transacción de cada corte y cada borrado`
        : " · no corrió ninguna transacción"),
    audioAjenoSinCortar: corridos,
    hechos: hechos,
    fallidos: fallidos,
    frenado: frenado,
    frenadoPorSeleccion: frenadoPorSeleccion,
    transacciones: transacciones,
    frenadoPorTope: frenadoPorTope ? frenadoPorTope.quedan.slice().reverse() : null,
    duracionAntes: Number(duracionAntes.toFixed(3)),
    duracionDespues: Number(duracionDespues.toFixed(3)),
    sacadoReal: Number(real.toFixed(3))
  };
}

/**
 * Cierra los huecos chicos entre clips, estirando el clip anterior.
 *
 * Existe porque los cortes emulados dejan juntas de un frame: el recorte ajusta
 * el final a un frame y la reinserción ajusta el inicio a otro. Un hueco de 1
 * frame en una pista de video es un parpadeo negro.
 *
 * Se estira el clip ANTERIOR y no se mueve el siguiente: mover arrastraría todo
 * lo que está a la derecha y desalinearía las capas de anotación. Estirar
 * muestra uno o dos frames más del material, que es invisible.
 */
async function cerrarHuecos(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const tope = typeof params.tope === "number" ? params.tope : 0.25;
  const { pista, pistaIndex, esAudio } = pistaDeSecuencia(params.pista, "cerrarHuecos");

  const track = esAudio
    ? await sequence.getAudioTrack(pistaIndex)
    : await sequence.getVideoTrack(pistaIndex);
  if (!track) throw new Error(`La secuencia "${sequence.name}" no tiene la pista ${pista}.`);
  const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);

  /*
   * EN TICKS Y EN EL ORDEN DEL TIEMPO (2026-10-18). Con los segundos de `tiemposDe` y un piso de 2 ms no veía
   * un hueco de menos de un cuadro que `revisar` —que mide en ticks— sí lista, y tomaba a los vecinos de LISTA
   * como vecinos en el tiempo: con un clip fuera de orden no veía los huecos de al lado (auditoría 2026-10-17).
   */
  const enOrden = async (lista) => {
    const o = [];
    for (let i = 0; i < lista.length; i++) {
      if (!lista[i]) continue;   // el hueco de getTrackItems: ver `armarSecuencia`
      const k = await ticksDe(lista[i]);
      o.push({ i: i, s: k.s, e: k.e });
    }
    return o.sort((x, y) => x.s - y.s);
  };
  const topeTicks = tope * TICKS_POR_SEGUNDO;
  const huecosDe = (o) => {
    const h = [];
    for (let n = 1; n < o.length; n++) {
      const g = o[n].s - o[n - 1].e;
      if (g > 1 && g <= topeTicks) h.push({ i: o[n - 1].i, sig: o[n].i, g: g });
    }
    return h;
  };
  const huecos = huecosDe(await enOrden(items)).map((h) => ({
    i: h.i, g: Number((h.g / TICKS_POR_SEGUNDO).toFixed(4)), sig: items[h.sig] }));
  for (const h of huecos) h.hasta = Number(aSegundos(await h.sig.getStartTime()).toFixed(3));
  if (!huecos.length) {
    return { resumen: `"${sequence.name}" en ${pista}: no hay huecos de hasta ${tope}s.`, cerrados: 0, huecos: [] };
  }

  const fallidos = [], dudosos = [];
  let corrieron = 0;
  for (const h of huecos) {
    /* Espaciadas con `MS_ENTRE_TX`: en una pista de audio, entre una transacción y la siguiente no había
       casi nada —el régimen que colgó a `colocarLote`— (auditoría 2026-10-17). */
    if (corrieron) await esperarEntreTx();
    try {
      /*
       * En audio NO se arrastran los vinculados. Estirar un clip de A1 estiraría
       * también su video, y si V1 no tenía hueco ahí el resultado es un solape.
       *
       * El caso que trajo esto fue justo ese: después de partir con `soloVideo`,
       * A1 quedó con dos huecos de un frame que V1 no tenía. Se arreglaron a mano
       * con `editar` clip por clip, y `soloVideo` falla 1 de cada 3, así que va a
       * volver a pasar.
       */
      const vinc = esAudio ? [] : await buscarVinculados(sequence, items[h.i]);
      if (vinc.motivo) dudosos.push(`${h.hasta}s: ${vinc.motivo}`);
      /* Hasta el inicio EXACTO del siguiente, en ticks (2026-10-12): con el redondeado al milisegundo, a 30 fps
         quedaba un hueco de 0,33 ms —o un solape, cuando el redondeo subía—. */
      const fin = ppro.TickTime.createWithTicks(String((await h.sig.getStartTime()).ticks));
      let ok = false;
      project.lockedAccess(() => {
        ok = transaccion(project, (a) => {
          a.addAction(items[h.i].createSetEndAction(fin));
          for (let k = 0; k < vinc.length; k++) a.addAction(vinc[k].createSetEndAction(fin));
        }, "cerrar hueco");
      });
      if (ok) corrieron++;
    } catch (e) {
      fallidos.push(`${h.hasta}s: ${e && e.message ? e.message : e}`);
    }
  }

  // Releer: la prueba es que ya no estén.
  const items2 = await (esAudio
    ? await sequence.getAudioTrack(pistaIndex)
    : await sequence.getVideoTrack(pistaIndex)
  ).getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
  const restan = huecosDe(await enOrden(items2));
  const quedan = restan.length;
  const peor = restan.reduce((m, h) => Math.max(m, h.g), 0) / TICKS_POR_SEGUNDO;

  return {
    resumen:
      `"${sequence.name}" en ${pista}: ${huecos.length} huecos de hasta ${tope}s → quedan ${quedan}` +
      (quedan ? ` (el mayor ${peor.toFixed(3)}s)` : "") +
      (fallidos.length ? ` · FALLARON: ${fallidos.join(" | ")}` : "") +
      (dudosos.length ? ` · OJO: en ${dudosos.length} no se estiró el audio, que no se pudo atribuir: ${dudosos.join(" | ")}` : "") +
      (corrieron ? ` · ${corrieron === 1 ? "un Cmd+Z lo deshace" : `son ${corrieron} Cmd+Z, uno por hueco`}` : ""),
    cerrados: huecos.length - quedan,
    quedan: quedan,
    fallidos: fallidos,
    dudosos: dudosos,
    transacciones: corrieron
  };
}

/**
 * Cambia la resolución de la secuencia activa.
 *
 * `SequenceSettings` tiene `setVideoFrameRect`, y el cambio se aplica con
 * `sequence.createSetSettingsAction`. Lo que no está documentado es cómo se
 * arma el rectángulo, así que se prueban las formas y se informa cuál anduvo —
 * `new` sobre las clases de esta API no siempre funciona: `new
 * ppro.TrackItemSelection()` devuelve "Connection to object lost".
 *
 * OJO: cambiar la resolución NO reescala los clips. Un material 4K en una
 * secuencia 1080 queda al 200% y recortado hasta que se lo ajuste.
 */
/**
 * Lee tamaño y fps de una secuencia. Los fps se sacan de DOS lados a propósito:
 * `getVideoFrameRate()` de los ajustes y `getTimebase()` de la secuencia, que
 * está medido y son ticks por frame. Si discrepan, es que el setter escribió los
 * ajustes sin que la secuencia los tomara — y eso hay que verlo, no promediarlo.
 */
/*
 * EL FORMATO DEL RELOJ de una secuencia, por fps. El codigo es el que usa la mayoria de los presets
 * de fabrica de Premiere para esos fps —medido el 2026-09-23 sobre los 428 .sqpreset del bundle— y,
 * donde `SequenceSettings` expone constante (VIDEO_DISPLAY_FORMAT_23976, _25, _2997), coincide.
 */
const RELOJ_POR_FPS = [[23.976, 110], [24, 100], [25, 101], [29.97, 102], [30, 104], [48, 113], [50, 105], [59.94, 106], [60, 108]];
const FPS_DEL_RELOJ = { 100: 24, 101: 25, 102: 29.97, 103: 29.97, 104: 30, 105: 50, 106: 59.94, 108: 60, 110: 23.976, 113: 48 };
const NOMBRE_RELOJ = { 100: "24 fps", 101: "25 fps", 102: "29,97 DF", 103: "29,97 NDF", 104: "30 fps", 105: "50 fps",
  106: "59,94 DF", 108: "60 fps", 109: "cuadros", 110: "23,976 fps", 111: "16mm", 112: "35mm", 113: "48 fps" };
const nombreReloj = (c) => (c === null || c === undefined ? "?" : NOMBRE_RELOJ[c] || String(c));
/* El getter puede devolver el numero o un objeto con `.type` —`getSequenceVideoTimeDisplayFormat`
   devuelve el objeto—: se aceptan los dos, y `null` es "no se pudo leer", no un formato. */
async function leerReloj(st) {
  try {
    const v = await st.getVideoDisplayFormat();
    if (typeof v === "number") return v;
    if (v && typeof v.type === "number") return v.type;
  } catch (e) { /* null */ }
  return null;
}
/* Si el reloj cuenta a OTROS fps que la secuencia. `null` si no se sabe: ni un formato que no es de
   fps (cuadros, pies de pelicula) ni uno que no se pudo leer se informan como desparejos. */
function relojDesparejo(codigo, fps) {
  if (codigo === null || fps === null || !(codigo in FPS_DEL_RELOJ)) return null;
  return Math.abs(FPS_DEL_RELOJ[codigo] - fps) > 0.01;
}

async function leerAjustes(sequence) {
  const st = await sequence.getSettings();
  const rect = await st.getVideoFrameRect();
  /*
   * `getVideoFrameRate()` NO devuelve ticks: devuelve un objeto con `.value` que
   * trae los CUADROS POR SEGUNDO directamente. Se buscó `.ticks` primero —por
   * analogía con el resto de la API, donde el tiempo va en ticks— y dio null, con
   * lo cual el verbo informaba "nullfps" y parecía que el getter no andaba.
   *
   * `getTimebase()` sí son ticks por frame, y está medido. Se leen los dos a
   * propósito: si discrepan, es que la escritura entró en los ajustes sin que la
   * secuencia la tomara, y eso hay que verlo.
   */
  let fpsAjustes = null, tpfSecuencia = null, crudo = null;
  try {
    const fr = await st.getVideoFrameRate();
    crudo = fr;
    if (fr && typeof fr.value === "number") fpsAjustes = Math.round(fr.value * 1000) / 1000;
    else if (fr && fr.ticks !== undefined) fpsAjustes = Math.round((TICKS_POR_SEGUNDO / Number(fr.ticks)) * 1000) / 1000;
  } catch (e) { /* lo informa como null */ }
  try { tpfSecuencia = Number(await sequence.getTimebase()); } catch (e) { /* idem */ }
  return {
    st: st, crudoFrameRate: crudo,
    ancho: rect.width, alto: rect.height,
    fps: fpsAjustes,
    ticksPorFrameSecuencia: tpfSecuencia,
    fpsSecuencia: tpfSecuencia > 0 ? Math.round((TICKS_POR_SEGUNDO / tpfSecuencia) * 1000) / 1000 : null
  };
}

/**
 * Pone tamaño y/o fps de la secuencia activa. Devuelve el antes y el después de
 * las dos cosas, y por qué forma entró cada una.
 *
 * Los fps salen de los TICKS POR FRAME, no del número de cuadros: la API mide el
 * tiempo en ticks y 25fps son 254016000000/25 = 10160640000. La forma que acepta
 * `setVideoFrameRate` no está documentada, así que se enumeran y **gana la que
 * cambia el valor releído**, no la que no tira excepción — que en esta API es
 * distinto.
 */
async function ponerAjustes(project, sequence, params) {
  const quiereRect = params.ancho !== undefined || params.alto !== undefined;
  const ancho = Math.round(params.ancho), alto = Math.round(params.alto);
  if (quiereRect && !(ancho > 0 && alto > 0)) {
    throw new Error("`ancho` y `alto` van los dos, en píxeles.");
  }
  const fps = params.fps === undefined ? null : Number(params.fps);
  if (fps !== null && !(fps > 0 && fps <= 240)) {
    throw new Error(`\`fps\` fuera de rango: ${params.fps}.`);
  }
  if (!quiereRect && fps === null) throw new Error("No se pidió ni `ancho`/`alto` ni `fps`.");

  const antes = await leerAjustes(sequence);
  const intentos = [];
  let viaRect = null, viaFps = null;
  /* Cada pasada es su propia transacción, y una forma que no entró deja la suya en el historial
     igual: el resumen cuenta las que CORRIERON, no "un Cmd+Z" (auditoría 2026-10-17, `tandas#7`). */
  let corrieron = 0;

  // El rect y el rate se escriben en pasadas separadas porque cada uno tiene su
  // propia incógnita de forma: mezclarlos deja sin saber cuál de los dos falló.
  if (quiereRect && (antes.ancho !== ancho || antes.alto !== alto)) {
    /*
     * UNA SOLA FORMA, Y SE RELEE CON PACIENCIA (2026-11-16). Había cuatro, probadas en fila y sin espaciar. Medido
     * ese día en Prueba 2, con Premiere recién abierto: la primera —la única que anda— devolvió true y la relectura
     * inmediata todavía dio 1920x1080; el verbo siguió con las otras tres, y las tres dejaron la secuencia en 0x0.
     * Terminó con un error y la secuencia ROTA. Las otras formas no eran alternativas: son la manera de romperla.
     * Y no era una lectura adelantada: con el arreglo puesto se repitió —1 de 2 reinicios—, tres relecturas
     * espaciadas siguieron dando 1920x1080, y la MISMA forma, repetida, entró. Es una escritura que Premiere acepta
     * y no aplica, la primera vez tras abrir. Se relee hasta tres veces, y si no quedó se repite UNA vez la misma
     * forma; si tampoco, tira diciendo que el tamaño no cambió.
     */
    const FORMA_RECT = "new RectF(0,0,w,h)";
    const quedo = async () => {
      for (let v = 0; v < 3; v++) {
        if (v) await esperarEntreTx();
        const ahora = await leerAjustes(sequence);
        if (ahora.ancho === ancho && ahora.alto === alto) return null;
        if (v === 2) return ahora;
      }
      return null;
    };
    for (let i = 0; i < 2 && !viaRect; i++) {
      try {
        if (i) await esperarEntreTx();
        const st = (await leerAjustes(sequence)).st;
        st.setVideoFrameRect(new ppro.RectF(0, 0, ancho, alto));
        let ok = false;
        project.lockedAccess(() => {
          ok = transaccion(project, (a) => { a.addAction(sequence.createSetSettingsAction(st)); },
            "resolución de la secuencia");
        });
        if (ok) corrieron++;
        const mal = await quedo();
        if (!mal) { viaRect = FORMA_RECT; break; }
        intentos.push(`rect ${FORMA_RECT}, intento ${i + 1}: transacción ${ok}, quedó ${mal.ancho}x${mal.alto}`);
      } catch (e) { intentos.push(`rect ${FORMA_RECT}, intento ${i + 1}: ` + (e && e.message ? e.message : e)); }
    }
  } else if (quiereRect) {
    viaRect = "ya estaba";
  }

  if (fps !== null) {
    const tpf = Math.round(TICKS_POR_SEGUNDO / fps);
    if (antes.fps !== null && Math.abs(antes.fps - fps) < 0.01) {
      viaFps = "ya estaba";
    } else {
      /*
       * El orden NO es arbitrario: primero las formas que hablan en CUADROS,
       * porque es lo que el getter devuelve —un objeto con `.value` en fps— y lo
       * más probable es que el setter quiera lo mismo. Las de ticks van después:
       * se probaron primero por analogía con el resto de la API y el TickTime
       * contestó "Invalid parameter" mientras las otras daban "Illegal Parameter
       * type", o sea que ni el tipo era el esperado.
       */
      const formas = [
        /*
         * ESTA es la que entra, y estuvo medida en CLAUDE.md antes de estar acá.
         *
         * El verbo enumeraba tres formas y RECHAZABA con las tres —que es el comportamiento
         * correcto: releía y se negaba a devolver una secuencia a 50fps diciendo que salió— pero
         * las tres eran justamente las que NO andan. La que faltaba es el objeto `FrameRate`, y
         * salió de reflejar la clase en vez de deducirla del getter: `FrameRate.createWithValue`.
         * Verificado el 2026-09-11 con CONTROL: la secuencia tocada pasó de 29,98 a 25fps y otra
         * del mismo proyecto, sin tocar, siguió en 29,96.
         *
         * Va PRIMERA para no reintentar a ciegas en cada llamada, igual que `MediaType.ANY` en
         * `borrar`; las otras quedan de red por si cambia en otra versión.
         */
        ["FrameRate.createWithValue(fps)", () => {
          if (!ppro.FrameRate || typeof ppro.FrameRate.createWithValue !== "function") return null;
          return ppro.FrameRate.createWithValue(fps);
        }],
        ["el objeto del getter con .value cambiado", async () => {
          const a = await leerAjustes(sequence);
          if (!a.crudoFrameRate || typeof a.crudoFrameRate.value !== "number") return null;
          a.crudoFrameRate.value = fps;
          return a.crudoFrameRate;
        }],
        ["objeto {value: fps}", () => ({ value: fps })],
        ["número de fps", () => fps],
        ["TickTime de ticks por frame", () => ppro.TickTime.createWithTicks(String(tpf))],
        ["número de ticks por frame", () => tpf]
      ];
      for (let i = 0; i < formas.length && !viaFps; i++) {
        try {
          const valor = await formas[i][1]();
          if (valor === null) { intentos.push("fps " + formas[i][0] + ": no se pudo armar el valor"); continue; }
          const st = (await leerAjustes(sequence)).st;
          st.setVideoFrameRate(valor);
          let ok = false;
          project.lockedAccess(() => {
            ok = transaccion(project, (a) => { a.addAction(sequence.createSetSettingsAction(st)); },
              "fps de la secuencia");
          });
          if (ok) corrieron++;
          const ahora = await leerAjustes(sequence);
          if (ahora.fps !== null && Math.abs(ahora.fps - fps) < 0.01) { viaFps = formas[i][0]; break; }
          intentos.push(`fps ${formas[i][0]}: transacción ${ok}, quedó ${ahora.fps}fps`);
        } catch (e) { intentos.push("fps " + formas[i][0] + ": " + (e && e.message ? e.message : e)); }
      }
    }
  }

  /*
   * Y EL FORMATO DEL RELOJ, que NO viene con los fps: `setVideoFrameRate` los cambia y deja el
   * formato de display heredado del material. En el evento cuatro secuencias a 30 sobre material de
   * 59,94 quedaron contando en 59,94 DF, y la regla mostraba la MITAD: una de 41 s terminaba en
   * 00;00;20;30 (2026-09-22). Se pone sólo si el que hay cuenta a OTROS fps —uno de la misma
   * familia, como 29,97 sin drop-frame, es una eleccion y se respeta— y se RELEE para el veredicto,
   * como los fps.
   */
  let reloj = null;
  if (fps !== null) {
    const pedido = (RELOJ_POR_FPS.find(([v]) => Math.abs(v - fps) < 0.01) || [])[1] || null;
    const relojAntes = await leerReloj((await leerAjustes(sequence)).st);
    reloj = { antes: relojAntes, despues: relojAntes, pedido: pedido, via: null };
    if (pedido === null) {
      reloj.via = `no hay formato conocido para ${fps}fps: no se toca`;
    } else if (relojDesparejo(relojAntes, fps) === false) {
      reloj.via = "ya estaba";
    } else {
      /* El objeto del getter va PRIMERO: es el que entra, medido el 2026-09-23, y el número «contesta true y
         no cambia nada». Con el número primero, cada cambio de fps corría una transacción vacía que quedaba
         en el historial —medido el 2026-10-18: 3 Cmd+Z para fps y reloj—. Queda de red, como en `FrameRate`. */
      const formas = [
        ["el objeto del getter con .type cambiado", async () => {
          const v = await (await leerAjustes(sequence)).st.getVideoDisplayFormat();
          if (!v || typeof v !== "object" || typeof v.type !== "number") return null;
          v.type = pedido;
          return v;
        }],
        ["número", () => pedido]
      ];
      for (let i = 0; i < formas.length && !reloj.via; i++) {
        try {
          const valor = await formas[i][1]();
          if (valor === null) { intentos.push("reloj " + formas[i][0] + ": no se pudo armar el valor"); continue; }
          const st = (await leerAjustes(sequence)).st;
          st.setVideoDisplayFormat(valor);
          let ok = false;
          project.lockedAccess(() => {
            ok = transaccion(project, (a) => { a.addAction(sequence.createSetSettingsAction(st)); },
              "formato del reloj de la secuencia");
          });
          if (ok) corrieron++;
          const ahora = await leerReloj((await leerAjustes(sequence)).st);
          reloj.despues = ahora;
          if (ahora === pedido) { reloj.via = formas[i][0]; break; }
          intentos.push(`reloj ${formas[i][0]}: transacción ${ok}, quedó ${nombreReloj(ahora)}`);
        } catch (e) { intentos.push("reloj " + formas[i][0] + ": " + (e && e.message ? e.message : e)); }
      }
    }
  }

  const despues = await leerAjustes(sequence);
  const fallo = [];
  if (quiereRect && (despues.ancho !== ancho || despues.alto !== alto)) {
    fallo.push(`el tamaño quedó en ${despues.ancho}x${despues.alto} y se pidió ${ancho}x${alto}`);
  }
  if (fps !== null && despues.fps !== null && Math.abs(despues.fps - fps) > 0.01) {
    fallo.push(`los fps quedaron en ${despues.fps} y se pidieron ${fps}`);
  }
  if (fallo.length) {
    throw new Error(`No se pudo ajustar "${sequence.name}": ${fallo.join("; ")}. Intentos: ${intentos.join(" | ")}.`);
  }

  /*
   * Los dos avisos son daños ya vistos, no cortesía.
   *
   * El de la escala: un clip de 2160 de ancho en un cuadro de 1080 entra al 100%
   * de Motion, que son píxeles 1:1, así que se ve el centro y el resto queda
   * afuera. No hay franjas ni error: se ve mal y nada lo dice.
   *
   * El de los fps: bajar de 50 a 25 duplica el largo del frame, así que los
   * cortes que caían en un frame impar de 50 quedan ENTRE frames de 25. Por eso
   * conviene poner los fps antes de pegar nada, y `revisar` mide los huecos en
   * frames justamente para cazar esto.
   */
  const avisos = [];
  if (viaRect && viaRect !== "ya estaba") avisos.push("los clips NO se reescalaron: se ve el centro del cuadro, hay que escalarlos aparte");
  if (viaFps && viaFps !== "ya estaba") avisos.push("cambiar los fps con clips ya puestos puede dejar cortes ENTRE frames: corré `revisar`");
  /* El reloj que no entro NO frena: el contenido esta bien, son los numeros de la regla. Pero se
     dice, con el arreglo a mano, porque callarlo es lo que hizo leer "dura 20 segs" en el evento. */
  const relojMal = reloj && reloj.pedido !== null && reloj.via !== "ya estaba" && reloj.despues !== reloj.pedido;
  if (relojMal) {
    avisos.push(`el RELOJ quedó en ${nombreReloj(reloj.despues)} y la secuencia es de ${despues.fps}fps: la regla va a ` +
      `contar mal. A mano: Sequence → Sequence Settings → Display Format → ${nombreReloj(reloj.pedido)}`);
  }

  return {
    resumen:
      `"${sequence.name}": ${antes.ancho}x${antes.alto} @ ${antes.fps}fps → ` +
      `${despues.ancho}x${despues.alto} @ ${despues.fps}fps` +
      (viaRect ? ` · tamaño vía ${viaRect}` : "") + (viaFps ? ` · fps vía ${viaFps}` : "") +
      (reloj && !relojMal
        ? (reloj.via === "ya estaba" || reloj.pedido === null
          ? ` · reloj ${nombreReloj(reloj.despues)}` + (reloj.pedido === null ? ` (${reloj.via})` : "")
          : ` · reloj ${nombreReloj(reloj.antes)} → ${nombreReloj(reloj.despues)}`)
        : "") +
      (despues.fpsSecuencia !== null && despues.fps !== null && Math.abs(despues.fpsSecuencia - despues.fps) > 0.01
        ? ` · OJO: getTimebase() dice ${despues.fpsSecuencia}fps y los ajustes ${despues.fps}fps` : "") +
      (avisos.length ? " · " + avisos.join(" · ") : "") +
      (corrieron === 0 ? " · no escribió nada: no hay Cmd+Z que hacer"
        : corrieron === 1 ? " · se deshace con UN Cmd+Z"
        : ` · se deshace con ${corrieron} Cmd+Z, uno por transacción —tamaño, fps y reloj van aparte—`),
    transacciones: corrieron,
    antes: { ancho: antes.ancho, alto: antes.alto, fps: antes.fps },
    despues: { ancho: despues.ancho, alto: despues.alto, fps: despues.fps },
    fpsSegunGetTimebase: despues.fpsSecuencia,
    cambio: (viaRect && viaRect !== "ya estaba") || (viaFps && viaFps !== "ya estaba"),
    reloj: reloj ? { antes: nombreReloj(reloj.antes), despues: nombreReloj(reloj.despues),
                     codigoAntes: reloj.antes, codigoDespues: reloj.despues, pedido: reloj.pedido,
                     via: reloj.via, entro: !relojMal } : null,
    viaRect: viaRect, viaFps: viaFps, intentos: intentos
  };
}

async function resolucion(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const r = await ponerAjustes(project, sequence, params);
  /*
   * LO QUE EL CAMBIO DE TAMAÑO DEJA MAL Y NO SE VE EN EL RESUMEN (2026-11-16, un reporte de uso del 4/11, al pasar
   * una secuencia a vertical). Dos cosas, medidas ahí con `frame`: las CAPAS DE AJUSTE quedan del tamaño viejo y
   * corrigen sólo esa franja —arriba y abajo el plano sale sin corregir, con el corte a la vista—, y los clips con
   * «Scale to Frame Size» Premiere los vuelve a ajustar al cuadro NUEVO, así que agrandados con Motion salen blandos.
   * Las capas se CUENTAN y se nombran: `isAdjustmentLayer` es una lectura por clip, sin valores de params. La casilla
   * no: reflejados los 71 objetos de la API, lo único que la nombra es `createSetScaleToFrameSizeAction`, del MEDIO y
   * que la PRENDE; no hay con qué leerla ni apagarla por clip, así que se avisa siempre, sin contar.
   */
  if (r.viaRect && r.viaRect !== "ya estaba") {
    const ajustes = [];
    let sinLeer = 0;
    try {
      const nV = await sequence.getVideoTrackCount();
      for (let t = 0; t < nV; t++) {
        const tr = await sequence.getVideoTrack(t);
        const its = tr ? await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
        for (let i = 0; i < its.length; i++) {
          if (!its[i]) { sinLeer++; continue; }
          if (!(await esCapaDeAjuste(its[i]))) continue;
          let donde = "";
          try { const tt = await tiemposDe(its[i]); donde = ` ${tt.desde}–${tt.hasta}s`; } catch (e) { donde = ""; }
          ajustes.push(`V${t + 1}[${i}]${donde}`);
        }
      }
    } catch (e) { sinLeer++; }
    r.capasDeAjuste = ajustes;
    r.resumen +=
      (ajustes.length
        ? ` · OJO: ${ajustes.length} CAPA(S) DE AJUSTE quedan de ${r.antes.ancho}x${r.antes.alto} y corrigen sólo esa franja del cuadro nuevo: ` +
          `${ajustes.slice(0, 8).join(", ")}${ajustes.length > 8 ? ` y ${ajustes.length - 8} más` : ""}. Se rehacen a mano en ${r.despues.ancho}x${r.despues.alto}: no se crean ni se escalan por API`
        : "") +
      (sinLeer ? ` · ${sinLeer} clip(s) no se pudieron leer al buscar capas de ajuste` : "") +
      " · y los clips con «Scale to Frame Size» Premiere los vuelve a ajustar al cuadro NUEVO: agrandados con Motion salen blandos. " +
      "Esa casilla no se lee ni se apaga por API: destildala a mano en los que agrandes";
  }
  return r;
}

/**
 * Ajusta los medios de la secuencia al tamaño del cuadro ("Set to Frame Size").
 *
 * `createSetScaleToFrameSizeAction` vive en el **ClipProjectItem**, no en el
 * clip del timeline. Eso importa: se aplica al MEDIO, así que puede afectarlo en
 * todas las secuencias donde esté, no solo en esta. El verbo dice sobre cuántos
 * medios operó para que ese alcance quede a la vista.
 *
 * La alternativa sería poner Motion Scale al 50%, que es por clip y reversible
 * clip a clip, pero es un transform encima y no un ajuste de la fuente: deja el
 * Motion ocupado y confunde cualquier punch-in posterior.
 */
async function ajustarAlCuadro(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const st = await sequence.getSettings();
  const rect = await st.getVideoFrameRect();

  const total = await sequence.getVideoTrackCount();
  const medios = {};
  for (let t = 0; t < total; t++) {
    const track = await sequence.getVideoTrack(t);
    if (!track) continue;
    const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    for (let i = 0; i < items.length; i++) {
      try {
        const pi = await items[i].getProjectItem();
        const n = nombreDeItem(pi);
        if (n === null) continue;
        if (!medios[n]) medios[n] = { item: pi, clips: 0 };
        medios[n].clips++;
      } catch (e) { /* un clip sin project item: se ignora */ }
    }
  }

  const nombres = Object.keys(medios);
  if (!nombres.length) throw new Error(`"${sequence.name}" no tiene clips de video.`);

  const hechos = [], fallidos = [];
  /* Una transacción por medio, ESPACIADAS: con 40 medios eran 40 en milisegundos, el régimen que colgó
     `colocarLote` (auditoría 2026-10-17, `tandas#10`). Y `solo` en NFC (`relectura#25`). */
  let corrieron = 0;
  for (const n of nombres) {
    if (params.solo && !contieneN(n, params.solo)) continue;
    try {
      const ci = ppro.ClipProjectItem.cast(medios[n].item);
      if (!ci) { fallidos.push(n + ": no se pudo castear"); continue; }
      if (corrieron) await esperarEntreTx();
      let ok = false;
      project.lockedAccess(() => {
        ok = transaccion(project, (a) => { a.addAction(ci.createSetScaleToFrameSizeAction()); },
          "ajustar al cuadro");
      });
      if (ok) corrieron++;
      hechos.push({ medio: n, clips: medios[n].clips, transaccion: ok });
    } catch (e) {
      fallidos.push(n + ": " + (e && e.message ? e.message : e));
    }
  }

  return {
    resumen:
      `"${sequence.name}" (${rect.width}x${rect.height}): ajustados ${hechos.length} medios ` +
      `que cubren ${hechos.reduce((s, h) => s + h.clips, 0)} clips` +
      (fallidos.length ? ` · FALLARON: ${fallidos.join(" | ")}` : "") +
      ". Se aplica al MEDIO, así que puede verse en otras secuencias que lo usen. " +
      "Mirá un cuadro para confirmar que entró bien" +
      (corrieron ? ` · ${corrieron} Cmd+Z lo deshace${corrieron > 1 ? "n, uno por medio" : ""}` : " · no corrió ninguna transacción"),
    transacciones: corrieron,
    cuadro: { ancho: rect.width, alto: rect.height },
    hechos: hechos,
    fallidos: fallidos
  };
}

/**
 * Pone la escala del Motion en todos los clips de la secuencia.
 *
 * Es lo que hace "Set to Frame Size": con material del doble de la secuencia,
 * el ajuste es 50. Se hace por CLIP y no sobre el medio, así que no toca ese
 * material en otras secuencias.
 *
 * El valor va sin keyframes —es un ajuste, no una animación— y la forma de
 * fijarlo no está documentada, así que se prueban las plausibles. Si ninguna
 * anda queda el último recurso: un keyframe único, que da el mismo resultado
 * visual pero deja el param animado.
 */
async function escalaFija(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const valor = typeof params.valor === "number" ? params.valor : 50;

  const total = await sequence.getVideoTrackCount();
  const objetivo = params.pista ? String(params.pista).toUpperCase() : null;
  const clips = [];
  for (let t = 0; t < total; t++) {
    const etiqueta = "V" + (t + 1);
    if (objetivo && etiqueta !== objetivo) continue;
    const track = await sequence.getVideoTrack(t);
    if (!track) continue;
    const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    for (let i = 0; i < items.length; i++) clips.push({ clip: items[i], pista: etiqueta, indice: i });
  }
  if (!clips.length) throw new Error(`No hay clips de video en ${objetivo || `"${sequence.name}"`}.`);


  /*
   * Las capas de ajuste se SALTEAN, y se informa cuáles.
   *
   * Este verbo escala toda una pista de una, y escalar una capa de ajuste deja
   * la corrección en un rectángulo en el medio del cuadro con el resto sin
   * corregir — probado y mirado en un frame el 2026-08-16. En el flujo del curso
   * la pista se escala entera al 50, así que una capa de ajuste en el medio se
   * arruinaba sin que nada lo dijera.
   */
  const salteadas = [];
  for (let i = clips.length - 1; i >= 0; i--) {
    if (await esCapaDeAjuste(clips[i].clip)) {
      salteadas.push(`${clips[i].pista}[${clips[i].indice}] "${String(await clips[i].clip.getName())}"`);
      clips.splice(i, 1);
    }
  }
  salteadas.reverse();
  if (!clips.length) {
    throw new Error(
      `En ${objetivo || `"${sequence.name}"`} solo hay capas de ajuste (${salteadas.join(", ")}), ` +
      "y esas no se escalan: la corrección quedaría en un rectángulo en el medio del cuadro."
    );
  }

  /*
   * TOPE Y CONTINUACION, que era el pendiente: este era el UNICO verbo de escala sin tope.
   *
   * El argumento escrito para no ponerselo fue que a la escala real hace "20 a 90 lecturas" y que
   * "haria falta una pista de 200+ clips para acercarse al peligro". **Ese numero se midio sobre
   * otro material**: 35 clips verticales de 1080x1920 pasaron, y 32 de 3840x2160 a 50fps MATARON
   * Premiere —600s sin contestar, panel sin latir, sin dump—. La variable es el PESO del
   * material, no el conteo, asi que ninguna cota fija en clips es correcta para todos los casos.
   *
   * VA DESPUES DE SACAR LAS CAPAS DE AJUSTE, y el orden importa: al reves, `totalClips` las
   * contaba y el resumen decia "2 de 4" sobre una pista con 3 clips escalables — dos listas
   * distintas en la misma frase. Filtrar primero cuesta una llamada por clip (`isAdjustmentLayer`,
   * que NO es una lectura de valor de param, o sea fuera del regimen peligroso) y deja `siguiente`
   * indexando la misma lista que se escala.
   *
   * Por eso no se busco "el numero": se le puso la misma valvula que ya tienen `leerEscalas`,
   * `aplicarZooms` y `aplicarAnim` —`limite` + `siguiente`— que acota la exposicion sin depender
   * de acertar una cota. El default de 30 esta debajo de los 32 que mataron Premiere.
   *
   * Y el resumen GRITA cuando quedo a medias. Procesar una parte de la pista y que nadie se entere
   * es el modo de fallo que habria que evitar al agregar esto: quien escala una pista espera la
   * pista entera.
   */
  const desdeIndice = typeof params.desdeIndice === "number" ? params.desdeIndice : 0;
  const limite = typeof params.limite === "number" ? params.limite : 30;
  const totalClips = clips.length;
  const hasta = Math.min(totalClips, desdeIndice + limite);
  const parcial = desdeIndice > 0 || hasta < totalClips;
  clips.splice(0, desdeIndice);
  clips.splice(hasta - desdeIndice);
  if (!clips.length) {
    throw new Error(`\`desdeIndice\` ${desdeIndice} está fuera de rango: hay ${totalClips} clips escalables.`);
  }

  const hechos = [], fallidos = [];
  let via = null;
  const intentos = [];
  /* Una transacción POR CLIP, y el resumen no decía cuántos Cmd+Z: con 30 clips son 30, y uno solo
     deshace el último (auditoría 2026-10-17, `tandas#4`). El espaciado no se tocó: entre transacción
     y transacción hay una lectura de Motion por clip, y lo medido es el tope de 30. */
  let corrieron = 0;

  for (const c of clips) {
    let nombre = "?";
    try {
      nombre = String(await c.clip.getName());
      const motion = await getComponente(c.clip, "Motion");
      if (!motion) { fallidos.push(`${c.pista}[${c.indice}] "${nombre}": sin Motion`); continue; }

      // El param de escala cambia de nombre con Uniform Scale.
      const cual = getParametro(project, motion, "Scale") ? "Scale" : "Scale Height";
      const p = getParametro(project, motion, cual);
      if (!p) { fallidos.push(`${c.pista}[${c.indice}] "${nombre}": sin param de escala`); continue; }

      /*
       * Un número crudo da "Illegal Parameter type": el patrón de esta API es
       * pasar un objeto Keyframe, igual que createAddKeyframeAction. El keyframe
       * se crea adentro de lockedAccess porque es una referencia de la API.
       */
      let kf = null;
      try { project.lockedAccess(() => { kf = p.createKeyframe(valor); }); } catch (e) { kf = null; }

      const formas = [
        ["createSetValueAction(keyframe)", () => p.createSetValueAction(kf)],
        ["createSetValueAction(keyframe, true)", () => p.createSetValueAction(kf, true)],
        ["createSetValueAction(valor)", () => p.createSetValueAction(valor)]
      ];
      let puesto = false;
      for (let i = 0; i < formas.length && !puesto; i++) {
        if (via && formas[i][0] !== via) continue; // ya sabemos cuál sirve
        try {
          project.lockedAccess(() => {
            if (transaccion(project, (a) => { a.addAction(formas[i][1]()); }, "escala del clip")) corrieron++;
          });
          const leido = aNumero(await valorEnTiempo(project, p, await c.clip.getStartTime()));
          if (leido !== null && Math.abs(leido - valor) < 0.5) { puesto = true; via = formas[i][0]; }
          else if (!via) intentos.push(`${formas[i][0]}: quedó ${leido}`);
        } catch (e) {
          if (!via) intentos.push(formas[i][0] + ": " + (e && e.message ? e.message : e));
        }
      }
      if (puesto) hechos.push({ pista: c.pista, indice: c.indice, param: cual });
      else fallidos.push(`${c.pista}[${c.indice}] "${nombre}": no se pudo fijar`);
    } catch (e) {
      fallidos.push(`${c.pista}[${c.indice}] "${nombre}": ${e && e.message ? e.message : e}`);
    }
  }

  return {
    resumen:
      `Escala ${valor} en ${hechos.length} de ${clips.length} clips` +
      (parcial
        ? ` · PARCIAL: son ${desdeIndice}–${hasta} de ${totalClips}. ` +
          (hasta < totalClips
            ? `FALTAN ${totalClips - hasta}: seguí con desdeIndice ${hasta}`
            : "este era el último tramo")
        : "") +
      (via ? ` · vía ${via}` : "") +
      (salteadas.length
        ? ` · SALTEADA(S) ${salteadas.length} capa(s) de ajuste (${salteadas.join(", ")}): escalarlas dejaría la corrección en un rectángulo`
        : "") +
      (fallidos.length ? ` · FALLARON ${fallidos.length}: ${fallidos.slice(0, 3).join(" | ")}` : "") +
      (!via && intentos.length ? ` · intentos: ${intentos.slice(0, 4).join(" | ")}` : "") +
      (corrieron
        ? ` · ${corrieron} Cmd+Z lo deshace${corrieron > 1 ? "n, uno por transacción —una por clip—" : ""}`
        : " · no corrió ninguna transacción"),
    valor: valor, hechos: hechos.length, total: clips.length, via: via, transacciones: corrieron,
    /* `siguiente` es el dato que hace que la continuacion no haya que calcularla: null cuando
     * no quedo nada. Mismo contrato que `leerEscalas`. */
    siguiente: hasta < totalClips ? hasta : null,
    totalClips: totalClips, desdeIndice: desdeIndice, parcial: parcial,
    fallidos: fallidos, capasDeAjusteSalteadas: salteadas
  };
}

/**
 * Fija un param del Motion en un clip, sin keyframes.
 *
 * Generaliza lo de escalaFija a cualquier param y a un clip puntual. El valor va
 * envuelto en un Keyframe aunque no se anime: `createSetValueAction` con un
 * número crudo contesta "Illegal Parameter type".
 */
async function fijar(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const encontrado = await ubicarClip(sequence, params);
  const nombreClip = encontrado.nombre;

  const efecto = params.efecto || "Motion";
  const ef = await componenteElegido(encontrado.clip, efecto, params.indiceEfecto);
  const comp = ef.comp;
  if (!comp) throw new Error(`"${nombreClip}" no tiene el efecto "${efecto}".`);
  exigirUnaAparicion(ef, efecto, nombreClip);

  let cual = params.param;
  let p = null, avisoAmbiguo = null;
  /*
   * `indiceParam` gana sobre `param`, y existe porque LOS NOMBRES SE REPITEN.
   *
   * Lumetri Color trae "Saturation" tres veces, "Temperature"/"Tint"/"Sharpen"/"Look"/
   * "HDR White" dos, y uno con nombre vacío: cada grupo anidado tiene su propio juego.
   * `getParametro` devuelve el PRIMERO que coincida, así que reponer "Saturation" por nombre
   * puede escribirlo en el grupo equivocado — y eso no da error, da un color raro que nadie
   * atribuye a esto. Con el índice el objetivo es exacto.
   */
  if (typeof params.indiceParam === "number") {
    const n = await (async () => { let k = 0; project.lockedAccess(() => { k = comp.getParamCount(); }); return k; })();
    if (params.indiceParam < 0 || params.indiceParam >= n) {
      throw new Error(`"${efecto}" de "${nombreClip}" tiene ${n} params y se pidió el índice ${params.indiceParam}.`);
    }
    project.lockedAccess(() => { const q = comp.getParam(params.indiceParam); cual = String(q.displayName); p = q; });
    /* Si además vino `param`, tiene que coincidir: no coincidir significa que la cadena de
     * efectos cambió y el índice guardado ya no apunta a lo mismo. Se avisa en vez de
     * escribir sobre otra cosa. */
    if (typeof params.param === "string" && params.param !== cual) {
      throw new Error(
        `El índice ${params.indiceParam} de "${efecto}" es "${cual}" y se esperaba "${params.param}". ` +
        `La cadena de efectos cambió: el índice guardado ya no sirve. Volvé a leerla.`
      );
    }
  } else {
    // La escala cambia de nombre con Uniform Scale: se acepta "Scale" y se resuelve.
    if (cual === "Scale" && !getParametro(project, comp, "Scale")) cual = "Scale Height";
    p = getParametro(project, comp, cual);
    /* Y si el nombre está repetido, se dice cuál se agarró: escribir el primero puede ser
     * correcto o puede ser el grupo de al lado, y el usuario tiene que poder saberlo. */
    const todos = listarParams(project, comp);
    const veces = todos.filter((x) => x === cual).length;
    if (veces > 1) avisoAmbiguo = `OJO: "${cual}" aparece ${veces} veces en "${efecto}" y se escribió el ` +
      `índice ${indiceDe(project, comp, cual)}. Para apuntar a otro, pasá \`indiceParam\`.`;
  }
  if (!p) {
    throw new Error(
      `"${efecto}" de "${nombreClip}" no expuso "${cual}". Tiene: ` + listarParams(project, comp).join(", ")
    );
  }

  /*
   * Los strings se aceptan para los params que son un ARCHIVO —`LUTAsset`,
   * `LookAsset`— donde el valor es la ruta a un `.cube` o un `.look`. No se sabe
   * si la API los toma; el verbo lo averigua solo, porque lee antes y después y
   * avisa cuando no quedó lo que se pidió.
   */
  const nivel = esNivelDeAudio(efecto, cual);
  if (params.db !== undefined && !nivel) {
    throw new Error(`\`db\` es solo para Volume > Level, el único param con la escala medida; "${efecto} > ${cual}" ` +
      "se escribe con `valor`. NO se escribió nada.");
  }
  const pedido = nivel ? nivelPedido(params, `${efecto} > ${cual}`) : params.valor;
  let valor;
  const esTexto = typeof pedido === "string";
  /*
   * UN PUNTO ES LO QUE SE PIDIÓ COMO PUNTO, NO UN PARAM QUE SE LLAMA "Position" (2026-11-07, un reporte de uso del 5/11).
   * El veredicto leía el punto sólo si el param era Position: las cuatro esquinas de un Corner Pin pasaban por
   * `aNumero`, daban null y `fijar` contestaba «null → null · NO QUEDÓ» sobre una escritura buena —`param` la
   * releía exacta y el `frame` coincidía a 0,2 px—. Medido en Prueba 2 antes del arreglo, en el mismo clip: Corner
   * Pin > Upper Left y Motion > Anchor Point, «null → null · NO QUEDÓ» con `param` leyendo lo pedido; Motion >
   * Position, bien. Se decide por el pedido, que es lo que se escribe: `keyframe`, `param` y `leerParam` ya miran
   * la forma del valor.
   */
  const pidePunto = typeof params.x === "number" && typeof params.y === "number";
  if (pidePunto) valor = new ppro.PointF(params.x, params.y);
  else if (typeof pedido === "number" || typeof pedido === "boolean" || esTexto) valor = pedido;
  else throw new Error(`Falta "valor" o el par x/y para ${cual}.`);

  const antes = await valorEnTiempo(project, p, await encontrado.clip.getStartTime());

  let kf = null;
  let alCrear = null;
  try {
    project.lockedAccess(() => { kf = p.createKeyframe(valor); });
  } catch (e) { alCrear = e && e.message ? e.message : String(e); }
  if (!kf) {
    throw new Error(
      `"${cual}" no aceptó el valor ${JSON.stringify(params.valor)}` +
      (alCrear ? `: ${alCrear}` : " (createKeyframe no devolvió nada)")
    );
  }
  let ok = false;
  project.lockedAccess(() => {
    ok = transaccion(project, (a) => { a.addAction(p.createSetValueAction(kf)); }, "fijar " + cual);
  });

  const despues = await valorEnTiempo(project, p, await encontrado.clip.getStartTime());
  const leido = pidePunto ? aPunto(despues)
    : esTexto ? (despues && despues.value !== undefined ? despues.value : despues)
    : aNumero(despues);
  const esperado = pidePunto ? { x: params.x, y: params.y } : pedido;
  /* La tolerancia es RELATIVA. Era 0,5 absoluto, y en Level —que va de 0 a 1— eso daba por quedado
     cualquier cosa: pedir 0,02 y que siguiera en 0,1778 se informaba bien. En Level se compara en dB. */
  const quedo = pidePunto
    ? !!leido && Math.abs(leido.x - params.x) < 0.002 && Math.abs(leido.y - params.y) < 0.002
    : esTexto ? String(leido) === String(pedido)
    : leido === null ? false
    : nivel ? (pedido === 0 ? leido === 0 : Math.abs(crudoADb(leido) - crudoADb(pedido)) < 0.05)
    : Math.abs(leido - pedido) <= Math.max(1e-4, Math.abs(pedido) * 1e-3);
  const conDb = (x) => (nivel && typeof x === "number" ? `${JSON.stringify(x)} (${textoDb(x)})` : JSON.stringify(x));

  return {
    resumen:
      `${efecto} > ${cual} en "${nombreClip}" (${encontrado.pista}[${encontrado.indice}]): ` +
      `${pidePunto ? JSON.stringify(aPunto(antes)) : esTexto ? JSON.stringify(antes) : conDb(aNumero(antes))} → ${conDb(leido)}` +
      (quedo ? "" : ` · NO QUEDÓ COMO SE PIDIÓ (${nivel && params.db !== undefined ? params.db + " dB" : JSON.stringify(esperado)}), transacción ${ok}`) +
      (nivel && params.db === undefined ? ` · ${ESCALA_NIVEL}` : "") +
      (avisoAmbiguo ? ` · ${avisoAmbiguo}` : "") + avisoDeAparicion(ef, efecto),
    clip: nombreClip, param: cual, valor: leido, quedo: quedo, indiceEfecto: ef.aparicion,
    db: nivel && typeof leido === "number" ? Number(crudoADb(leido).toFixed(2)) : undefined,
    ambiguo: avisoAmbiguo || null
  };
}

/**
 * Une los clips de audio contiguos que son continuación uno del otro.
 *
 * Los cortes de video con `soloVideo` reparan el audio, pero la reparación falla
 * cuando el pedazo ya venía partido de un corte anterior: busca un clip que
 * termine donde terminaba el original y no lo encuentra. Este verbo limpia
 * después, que es más simple que hacer la reparación perfecta.
 *
 * Se unen solo los que son CONTINUOS en el material —el siguiente arranca en la
 * fuente justo donde termina el anterior— porque unir dos pedazos que no lo son
 * cambiaría lo que se escucha.
 */
async function unirAudio(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const naudio = await sequence.getAudioTrackCount();
  const editor = ppro.SequenceEditor.getEditor(sequence);

  let unidos = 0, revisados = 0, seleccionSucia = 0;
  let frenado = null;
  const fallidos = [];

  for (let t = 0; t < naudio && frenado === null; t++) {
    let vueltas = 0;
    // Se repite hasta que no quede nada por unir: cada unión cambia la lista.
    while (vueltas++ < 200) {
      const track = await sequence.getAudioTrack(t);
      if (!track) break;
      const its = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      if (its.length < 2) break;

      const tiempos = [];
      for (let i = 0; i < its.length; i++) tiempos.push(await tiemposDe(its[i]));

      let par = -1;
      for (let i = 1; i < its.length; i++) {
        const a = tiempos[i - 1], b = tiempos[i];
        const pegados = Math.abs(b.desde - a.hasta) < 0.03;
        const continuos = Math.abs(b.entrada - (a.entrada + (a.hasta - a.desde))) < 0.05;
        let mismoMedio = true;
        try { mismoMedio = String((await its[i].getProjectItem()).name) === String((await its[i - 1].getProjectItem()).name); }
        catch (e) { mismoMedio = false; }
        if (pegados && continuos && mismoMedio) { par = i; break; }
      }
      if (par < 0) break;
      const cupo = borradoPermitido();
      if (!cupo.ok) { frenado = cupo.libreEn; break; }
      revisados++;

      try {
        /* El fin EXACTO del pedazo que se saca, en ticks (2026-10-18): con el de `tiemposDe`, redondeado al
           milisegundo, a 30 fps el audio unido terminaba hasta 0,5 ms antes o después —el error que el
           2026-10-12 se arregló en `cerrarHuecos` y `unirVideo`, en el verbo de al lado— (auditoría
           2026-10-17). Un audio solo queda exacto: no va al cuadro. */
        const finalReal = ppro.TickTime.createWithTicks(String((await its[par].getEndTime()).ticks));
        const sel = await sequence.getSelection();
        const prev = await sel.getTrackItems();
        for (let z = 0; z < prev.length; z++) sel.removeItem(prev[z]);
        sel.addItem(its[par], false);
        project.lockedAccess(() => {
          transaccion(project, (a) => {
            a.addAction(editor.createRemoveItemsAction(sel, false, ppro.Constants.MediaType.ANY));
          }, "sacar el pedazo de audio");
        });
        anotarBorrado();
        if (!(await vaciarSeleccion(sequence, sel, [its[par]]))) seleccionSucia++;
        project.lockedAccess(() => {
          transaccion(project, (a) => {
            a.addAction(its[par - 1].createSetEndAction(finalReal));
          }, "estirar el audio anterior");
        });
        await esperarEntreTx();
        unidos++;
      } catch (e) {
        fallidos.push(`A${t + 1} en ${tiempos[par].desde}s: ${e && e.message ? e.message : e}`);
        break;
      }
    }
  }

  // Cuántos quedan, para poder decir si terminó el trabajo.
  let quedan = 0;
  for (let t = 0; t < naudio; t++) {
    const tr = await sequence.getAudioTrack(t);
    if (tr) quedan += (await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)).length;
  }

  return {
    resumen:
      `Unidos ${unidos} pedazos de audio · quedan ${quedan} clips de audio` +
      (frenado !== null
        ? ` · SE FRENÓ en el tope de borrados (${BORRAR_TOPE} en ${BORRAR_VENTANA_MS / 1000}s, el de \`borrar\`): ` +
          `puede quedar algo por unir; volvé a llamar en ${frenado}s`
        : "") +
      (seleccionSucia ? ` · OJO: ${seleccionSucia} vez/veces la selección NO quedó vacía: deseleccioná en Premiere antes de otra edición` : "") +
      (fallidos.length ? ` · FALLARON: ${fallidos.slice(0, 3).join(" | ")}` : ""),
    unidos: unidos, quedan: quedan, fallidos: fallidos, frenadoPorElTope: frenado !== null
  };
}

/**
 * Aplica escala y posición a muchos clips, en UNA sola pasada.
 *
 * Existe porque llamar a `fijar` en un bucle crasheó Premiere: ese verbo ubica
 * el clip recorriendo todas las pistas y pidiendo el nombre de cada item, así
 * que con 94 clips de video y 48 de audio son ~140 llamadas por operación. Cien
 * operaciones son veinte mil llamadas en ráfaga. Está escrito en el CLAUDE.md de
 * este repo —no enumerar a lo bruto— y se hizo igual.
 *
 * Acá se recorre la pista una vez, se resuelve cada clip por su tiempo de inicio,
 * y se aplica. Y hay `limite` para hacerlo de a tandas: una llamada que hace 94
 * clips es un solo punto de falla y no se puede retomar.
 */
/*
 * TOPE DEL LOTE: 10, que es lo MEDIDO, no lo que parecia razonable.
 *
 * El tope arranco en 50 porque sonaba prudente. Medido el 2026-09-05 sobre los 53
 * clips de V1 de un proyecto pesado:
 *
 *   porTransaccion 10   ->  6 transacciones · 0,3s · RELEIDO 53 de 53 · Premiere vivo
 *   porTransaccion 50   ->  2 transacciones · Premiere dejo de responder
 *
 * Entre 10 y 50 no hay ningun dato, asi que el tope se pone en el numero que se
 * comprobo a escala y no en uno interpolado. Subirlo es una decision que necesita
 * medicion, no una constante mas grande.
 */
const TOPE_LOTE = 10;

/*
 * MS_ENTRE_TX — LA OTRA MITAD DE LA REGLA, y faltaba entera (2026-09-11).
 *
 * `TOPE_LOTE` acota cuantas ACCIONES entran en una transaccion. Esto acota otra cosa:
 * cuantas TRANSACCIONES corren SEGUIDAS adentro de una sola llamada al panel.
 *
 * El `PAUSA` de las herramientas espacia LLAMADAS, y `test.js` exige que `PAUSA + MS_POLL`
 * sea >= 500 ms. Pero un verbo que hace su propio bucle de lotes corre todas sus
 * transacciones DENTRO de una llamada, donde esa pausa no llega: el espaciado real es CERO.
 *
 * Es lo que crasheo Premiere el 2026-09-10 con `colocar_propuesta.js` sobre un videoclip, y los
 * numeros cierran:
 *
 *   colocar_fragmentos  29 fragmentos ->  ~15 transacciones seguidas  ->  sobrevivio
 *   colocar_propuesta   88 fragmentos ->   27 transacciones seguidas  ->  CRASHEO
 *   un proyecto pesado, ~205 ms de espaciado ->   murio en la transaccion 22
 *
 * Y la trampa que casi se pisa al bisecar: `--por-transaccion 1` parece lo conservador y es
 * lo PEOR — sobre esos 88 planos da 177 transacciones en vez de 27. Menos acciones por
 * transaccion es MAS transacciones, o sea mas rafaga.
 *
 * El valor sale de lo medido en un proyecto pesado: a ~205 ms fallo 2 de 2, a ~355 y ~505 aguanto
 * 150. 400 esta arriba del borde conocido. Aca no hay `MS_POLL` que sumar —no hay viaje por
 * el intercambio entre lote y lote— asi que este numero ES el espaciado.
 *
 * Lo usa `colocarLote` y NO los tres `aplicar*`: esos hacen lecturas de Motion POR CLIP
 * entre transaccion y transaccion, asi que su bucle nunca es tan apretado, y tienen medido
 * que corren bien. Tocar un verbo estable por un riesgo que no se materializa es el error
 * mas caro que registra este repo.
 */
const MS_ENTRE_TX = 400;
const esperarEntreTx = () => new Promise((r) => setTimeout(r, MS_ENTRE_TX));

/*
 * LA MOTION DE VARIOS CLIPS EN TANDA, DESDE MCP (2026-09-27). Una sesión que solo tenía las
 * herramientas MCP terminó 46 capas con ~95 `fijar` espaciados 1,2 s, y Premiere se cayó en la 57
 * (un reporte de uso). `aplicarEscalas` está fuera de MCP a propósito y no escribe Rotation. Esto es su
 * molde, para cualquier combinación de escala, posición y rotación, apuntando por ÍNDICE como `fijar`:
 *
 *   - UNA lectura de la pista por llamada, no una por clip;
 *   - cero lecturas de VALOR: `fijar` hace dos por escritura. Se avisa del param ANIMADO contando
 *     keyframes, que no lee valores;
 *   - las acciones de un clip van juntas, hasta ACCIONES_POR_TX por transacción —20, lo medido con
 *     `aplicarEscalas` a 10 clips de dos acciones—, espaciadas con `esperarEntreTx`;
 *   - de a TOPE_MOTION clips por llamada, el tope que `escalaFija` necesitó sobre 4K pesado.
 *
 * LO QUE NO ES, medido el mismo día: más segura por escritura. Premiere se cae por lo ACUMULADO en la
 * sesión, y esto cayó entre las ~200 y las ~2.900 escrituras, contra ~540–630 de `fijar` espaciado. Ahorra
 * llamadas y tiempo, no riesgo: ver «Premiere se cae por lo ACUMULADO» en crashes.md.
 */
const TOPE_MOTION = 30;
const ACCIONES_POR_TX = 20;
async function aplicarMotion(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const pedidos = Array.isArray(params.clips) ? params.clips : [];
  if (!pedidos.length) throw new Error("Falta `clips`: [{indice, escala?, x?, y?, rotacion?}] de UNA pista de video.");
  if (pedidos.length > TOPE_MOTION) {
    throw new Error(`Van de a ${TOPE_MOTION} clips por llamada y vinieron ${pedidos.length}: pasá el resto en otra. NO se escribió nada.`);
  }
  const { pista, pistaIndex } = pistaDeVideo(params.pista, "aplicarMotion");
  const totalV = await sequence.getVideoTrackCount();
  if (pistaIndex >= totalV) {
    throw new Error(`"${sequence.name}" tiene ${totalV} pista(s) de video (V1 a V${totalV}); se pidió ${pista}. NO se escribió nada.`);
  }
  const items = await (await sequence.getVideoTrack(pistaIndex)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false);

  /* Todo se valida ANTES de escribir: una tanda que se corta a la mitad por un pedido mal armado
     deja la pista a medio hacer. */
  const vistos = new Set();
  pedidos.forEach((c, i) => {
    const donde = `el pedido ${i}`;
    if (!Number.isInteger(c.indice) || c.indice < 0 || c.indice >= items.length) {
      throw new Error(`${donde}: \`indice\` ${JSON.stringify(c.indice)} no está en ${pista}, que tiene ${items.length} clip(s). NO se escribió nada.`);
    }
    if (vistos.has(c.indice)) throw new Error(`${donde}: ${pista}[${c.indice}] viene dos veces. NO se escribió nada.`);
    vistos.add(c.indice);
    if ((typeof c.x === "number") !== (typeof c.y === "number")) {
      throw new Error(`${donde}: la posición va con \`x\` e \`y\` juntos. NO se escribió nada.`);
    }
    if (typeof c.escala !== "number" && typeof c.x !== "number" && typeof c.rotacion !== "number") {
      throw new Error(`${donde}: no pide nada —escala, x/y o rotacion—. NO se escribió nada.`);
    }
    if (!items[c.indice]) throw new Error(`${donde}: ${pista}[${c.indice}] no se pudo leer (un hueco de la lista). NO se escribió nada.`);
  });

  const hechos = [], fallidos = [], animados = [];
  const grupos = [];
  for (const c of pedidos) {
    const it = items[c.indice];
    try {
      const motion = await getComponente(it, "Motion");
      if (!motion) { fallidos.push(`[${c.indice}]: sin Motion`); continue; }
      const cualEsc = getParametro(project, motion, "Scale") ? "Scale" : "Scale Height";
      const quiere = [];
      if (typeof c.escala === "number") quiere.push([cualEsc, c.escala]);
      if (typeof c.x === "number") quiere.push(["Position", new ppro.PointF(c.x, c.y)]);
      if (typeof c.rotacion === "number") quiere.push(["Rotation", c.rotacion]);
      const params_ = quiere.map(([nom]) => getParametro(project, motion, nom));
      const falta = quiere.filter((q, k) => !params_[k]).map((q) => q[0]);
      if (falta.length) { fallidos.push(`[${c.indice}]: Motion no expuso ${falta.join(", ")}`); continue; }
      const kfs = [];
      project.lockedAccess(() => { quiere.forEach(([, val], k) => kfs.push(params_[k].createKeyframe(val))); });
      const conKf = quiere.filter((q, k) => contarKeyframes(project, params_[k]) > 0).map((q) => q[0]);
      if (conKf.length) animados.push(`[${c.indice}] ${conKf.join(", ")}`);
      grupos.push({ indice: c.indice, acciones: kfs.map((kf, k) => () => params_[k].createSetValueAction(kf)), pedido: c });
    } catch (e) {
      fallidos.push(`[${c.indice}]: ${e && e.message ? e.message : e}`);
    }
  }

  /* Las acciones de un clip nunca se parten; se juntan clips hasta ACCIONES_POR_TX. */
  const lotes = [];
  let actual = [];
  for (const g of grupos) {
    if (actual.length && actual.reduce((n, x) => n + x.acciones.length, 0) + g.acciones.length > ACCIONES_POR_TX) {
      lotes.push(actual); actual = [];
    }
    actual.push(g);
  }
  if (actual.length) lotes.push(actual);
  let transacciones = 0;
  for (let l = 0; l < lotes.length; l++) {
    if (l) await esperarEntreTx();
    let corrio = false, error = null;
    try {
      project.lockedAccess(() => {
        corrio = transaccion(project, (a) => {
          for (const g of lotes[l]) for (const f of g.acciones) a.addAction(f());
        }, `motion en tanda (${lotes[l].length} clip${lotes[l].length > 1 ? "s" : ""})`);
      });
    } catch (e) { error = e && e.message ? e.message : String(e); }
    if (corrio) { transacciones++; sumarEscrituras(lotes[l].reduce((n, g) => n + g.acciones.length, 0) - 1); }
    for (const g of lotes[l]) {
      if (corrio) hechos.push(g.indice);
      else fallidos.push(`[${g.indice}]: la transacción de su lote NO corrió${error ? ": " + error : ""}`);
    }
  }

  return {
    resumen:
      `${pista}: ${hechos.length} de ${pedidos.length} clips ESCRITOS en ${transacciones} transacción(es)` +
      " · el valor NO se releyó: confirmalo con `leer_param`, o mirando un `frame`" +
      (animados.length
        ? ` · OJO: ${animados.length} con el param ANIMADO, donde la escritura va al valor BASE y los keyframes ` +
          `la TAPAN: ${animados.slice(0, 4).join(" | ")}${animados.length > 4 ? ` (y ${animados.length - 4} más)` : ""}`
        : "") +
      (fallidos.length ? ` · FALLARON ${fallidos.length}: ${fallidos.slice(0, 3).join(" | ")}` : "") +
      (transacciones ? ` · ${transacciones} Cmd+Z lo deshace${transacciones > 1 ? "n" : ""}` : ""),
    escritos: hechos, fallidos: fallidos, animados: animados, transacciones: transacciones, total: items.length
  };
}

/**
 * A QUÉ CLIP LE TOCA CADA ENTRADA DE UN PLAN POR TIEMPO (2026-11-16, un reporte de uso del 10/11).
 *
 * Una entrada es de UN solo clip: el que arranca más cerca de su `desde`, en TODA la pista y a no más de 1 s.
 * Antes cada clip tomaba la entrada más cercana a él, aunque fuera de otro: con un plan de 5 entradas sobre 12
 * clips, el vecino que arrancaba 0,9 s después de un plano con entrada heredó su encuadre —140 % y otra
 * posición—, y lo único que lo delataba era un «6 ESCRITOS» donde iban 5.
 *
 * `inicios` es el arranque de CADA clip de la pista (null el que no se pudo leer), no sólo de la ventana
 * `desde`–`hasta`: con la ventana sola, la entrada de un clip de la tanda siguiente caía en el último de ésta.
 * Devuelve, por clip de la ventana, su entrada o por qué no tiene, y las entradas que no usa NADIE —sin clip
 * cerca, o con el suyo tomando otra más cercana—; las de un clip de otra ventana no se cuentan como sobrantes.
 */
function repartirPlan(plan, inicios, desde, hasta) {
  const TOPE = 1.0;
  const masCercano = (t, lista, valorDe) => {
    let k = -1, dist = Infinity;
    for (let j = 0; j < lista.length; j++) {
      const v = valorDe(lista[j]);
      if (typeof v !== "number") continue;
      const d = Math.abs(v - t);
      if (d < dist) { dist = d; k = j; }
    }
    return dist <= TOPE ? k : -1;
  };
  const dueno = plan.map((u) => (u && typeof u.desde === "number" ? masCercano(u.desde, inicios, (x) => x) : -1));
  const porClip = {}, usadas = {};
  for (let i = desde; i < hasta; i++) {
    if (typeof inicios[i] !== "number") continue;
    const k = masCercano(inicios[i], plan, (u) => (u ? u.desde : null));
    if (k === -1) porClip[i] = { entrada: null, motivo: "sin plan a menos de 1s" };
    else if (dueno[k] !== i) porClip[i] = { entrada: null, ajena: true, motivo: `la entrada más cercana (${plan[k].desde}s) es del [${dueno[k]}]` };
    else { porClip[i] = { entrada: plan[k] }; usadas[k] = true; }
  }
  const sinUsar = [];
  for (let k = 0; k < plan.length; k++) {
    const d = plan[k] ? plan[k].desde : undefined;
    if (dueno[k] === -1) sinUsar.push(`${d}s: sin clip a menos de 1s`);
    else if (dueno[k] >= desde && dueno[k] < hasta && !usadas[k]) sinUsar.push(`${d}s: el [${dueno[k]}] tomó otra más cercana`);
  }
  return { porClip: porClip, sinUsar: sinUsar };
}

async function aplicarEscalas(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const plan = Array.isArray(params.plan) ? params.plan : [];
  if (!plan.length) throw new Error("Falta `plan`: [{desde, escala, x, y}] con `desde` en segundos de la secuencia.");

  const { pista, pistaIndex } = pistaDeVideo(params.pista, "aplicarEscalas");
  const track = await sequence.getVideoTrack(pistaIndex);
  if (!track) throw new Error(`No existe la pista ${pista}.`);
  const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);

  const desde = typeof params.desdeIndice === "number" ? params.desdeIndice : 0;
  const limite = typeof params.limite === "number" ? params.limite : items.length;
  const hasta = Math.min(items.length, desde + limite);

  /*
   * `porTransaccion`: CUANTOS CLIPS ENTRAN EN UNA MISMA TRANSACCION.
   *
   * El espaciado entre transacciones —505ms medidos, ver CLAUDE.md— se paga POR
   * TRANSACCION, no por clip. Con una por clip, 94 clips son 94 esperas: ~47s de
   * puro dormir. Agrupando 10, son 10.
   *
   * El default fue 1 hasta el 2026-10-24, "para no cambiar lo que ya andaba", y desde ese día es
   * `TOPE_LOTE`, por decisión del editor: todos los scripts que lo usan ya pedían 8 o 10 —los de las
   * tandas de un podcast, 10—, y 10 es lo medido a escala (53 clips, 6 transacciones, 53 de
   * 53 releídos). El 1 sólo le quedaba a una llamada suelta que no lo pidiera.
   *
   * Y va en la direccion CORRECTA respecto del crash: lo que tira Premiere es una
   * RAFAGA de transacciones, y esto tiene menos transacciones, no mas.
   *
   * El costo es que la transaccion es TODO O NADA: si no corre, fallan los N del
   * lote juntos, y el informe los nombra a los N. Y un Cmd+Z deshace el lote ENTERO:
   * el resumen dice cuántos hacen falta, contando las transacciones en las que se ENTRÓ.
   */
  const porTx = Math.max(1, Math.min(TOPE_LOTE, typeof params.porTransaccion === "number" ? params.porTransaccion : TOPE_LOTE));

  const hechos = [], fallidos = [], saltados = [], animados = [];
  let lote = [], transacciones = 0;

  /* Manda el lote en UNA transaccion y lo vacia. Los keyframes ya se crearon. */
  const soltarLote = () => {
    if (!lote.length) return;
    let corrio = false, entro = false;
    project.lockedAccess(() => {
      corrio = transaccion(project, (a) => {
        entro = true;
        for (const w of lote) {
          a.addAction(w.pEsc.createSetValueAction(w.kEsc));
          if (w.kPos) a.addAction(w.pPos.createSetValueAction(w.kPos));
        }
      }, lote.length === 1 ? "escala y posición" : `escala y posición (${lote.length} clips)`);
    });
    /* Cada transacción en la que se ENTRÓ es un Cmd+Z, también la que tiró armando sus acciones (medido el
       2026-10-20 con `borrar`); una que no llegó a entrar no deja nada que deshacer. */
    if (entro) transacciones++;
    if (corrio) sumarEscrituras(lote.reduce((n, w) => n + (w.kPos ? 2 : 1), 0) - 1);
    for (const w of lote) {
      if (!corrio) { fallidos.push(`[${w.i}] en ${w.desde}s: la transacción del lote NO corrió`); continue; }
      if (w.animado) animados.push(`[${w.i}] en ${w.desde}s (${w.kfEsc} kf de escala, ${w.kfPos} de posición)`);
      hechos.push({ i: w.i, desde: w.desde, escala: w.escala, pos: w.pos, animado: w.animado });
    }
    lote = [];
  };

  /* Los arranques de TODA la pista, no sólo de la ventana: el reparto decide por el clip más cercano a cada
     entrada, y ese clip puede estar en otra tanda. Son tiempos de clip, no valores de params. */
  const tiempos = [];
  for (let i = 0; i < items.length; i++) {
    try { tiempos[i] = await tiemposDe(items[i]); } catch (e) { tiempos[i] = null; }
  }
  const reparto = repartirPlan(plan, tiempos.map((t) => (t ? t.desde : null)), desde, hasta);
  let ajenos = 0;

  for (let i = desde; i < hasta; i++) {
    const t = tiempos[i];
    if (!t) { fallidos.push(`[${i}]: no se pudo leer`); continue; }

    const toca = reparto.porClip[i];
    if (!toca || !toca.entrada) {
      saltados.push(`[${i}] en ${t.desde}s: ${toca ? toca.motivo : "sin plan a menos de 1s"}`);
      if (toca && toca.ajena) ajenos++;
      continue;
    }
    const mejor = toca.entrada;

    try {
      const motion = await getComponente(items[i], "Motion");
      if (!motion) { fallidos.push(`[${i}]: sin Motion`); continue; }

      const cual = getParametro(project, motion, "Scale") ? "Scale" : "Scale Height";
      const pEsc = getParametro(project, motion, cual);
      const pPos = typeof mejor.x === "number" ? getParametro(project, motion, "Position") : null;
      if (!pEsc) { fallidos.push(`[${i}]: sin param de escala`); continue; }

      // Los keyframes se crean adentro del lock; la acción va en una transacción
      // por clip. Agrupar más no se puede: cada param necesita su propio objeto.
      let kEsc = null, kPos = null;
      project.lockedAccess(() => {
        kEsc = pEsc.createKeyframe(mejor.escala);
        if (pPos) kPos = pPos.createKeyframe(new ppro.PointF(mejor.x, mejor.y));
      });
      /*
       * ANIMADO = LA ESCRITURA NO SE VA A VER, y hay que decirlo ANTES.
       *
       * `createSetValueAction` devuelve true sobre un param animado y no cambia
       * nada de lo que se ve: la escritura va al valor BASE y los keyframes la
       * tapan. Medido en CLAUDE.md —"fijar 55 sobre Scale animado -> 80 -> 80 ·
       * NO QUEDÓ COMO SE PIDIÓ (55), transacción true"—. Y en esta pista es el
       * caso NORMAL y no el borde: `aplicarZooms` y `aplicarAnim` le ponen
       * keyframes de Scale y Position a la pista entera.
       *
       * Se detecta con `contarKeyframes`, que usa `getKeyframeListAsTickTimes` —
       * el que quedó DESPUÉS de sacar `getKeyframePtr`: sincrónico, adentro del
       * lock, sin leer un solo VALOR—. Releer el valor de cada clip sería lo
       * obvio y sería el error: mete a un verbo que barre 94 clips en el régimen
       * de lecturas de param en volumen, que es el que tiró Premiere tres veces.
       * Para confirmar los valores está `leerEscalas`, que ya viene acotado.
       */
      const kfEsc = contarKeyframes(project, pEsc);
      const kfPos = pPos ? contarKeyframes(project, pPos) : 0;
      lote.push({ i, desde: t.desde, escala: mejor.escala, pos: kPos ? [mejor.x, mejor.y] : null,
                  pEsc, kEsc, pPos, kPos, kfEsc, kfPos, animado: kfEsc > 0 || kfPos > 0 });
      if (lote.length >= porTx) soltarLote();
    } catch (e) {
      fallidos.push(`[${i}] en ${t.desde}s: ${e && e.message ? e.message : e}`);
    }
  }

  soltarLote();

  return {
    resumen:
      `${pista}: clips ${desde} a ${hasta - 1} de ${items.length} · ${hechos.length} ESCRITOS ` +
      `en ${transacciones} transacción(es)` + (porTx > 1 ? ` de hasta ${porTx} clips` : "") +
      " (el valor NO se releyó, confirmalo con `leerEscalas`)" +
      (saltados.length ? ` · ${saltados.length} sin plan` +
        (ajenos ? ` (${ajenos} con la entrada más cercana tomada por un vecino, que es su dueño)` : "") : "") +
      (reparto.sinUsar.length
        ? ` · OJO: ${reparto.sinUsar.length} entrada(s) del plan NO se usaron: ${reparto.sinUsar.slice(0, 5).join(" | ")}` +
          (reparto.sinUsar.length > 5 ? ` (y ${reparto.sinUsar.length - 5} más)` : "")
        : "") +
      (animados.length
        ? ` · OJO: ${animados.length} tenían el param ANIMADO, y ahí la escritura va al valor BASE y los ` +
          `keyframes la TAPAN: no se va a ver ningún cambio. ${animados.slice(0, 3).join(" | ")}` +
          (animados.length > 3 ? ` (y ${animados.length - 3} más)` : "")
        : "") +
      (fallidos.length ? ` · FALLARON ${fallidos.length}: ${fallidos.slice(0, 3).join(" | ")}` : "") +
      (transacciones ? ` · ${transacciones === 1 ? "UN Cmd+Z lo deshace" : `${transacciones} Cmd+Z lo deshacen`}` +
        (porTx > 1 && hechos.length > 1 ? `, cada uno un lote entero de hasta ${porTx} clips` : "") : "") +
      (hasta < items.length ? ` · FALTAN desde el índice ${hasta}` : " · terminado"),
    aplicados: hechos.length,
    animados: animados,
    transacciones: transacciones,
    siguiente: hasta < items.length ? hasta : null,
    total: items.length,
    fallidos: fallidos,
    saltados: saltados,
    planSinUsar: reparto.sinUsar
  };
}

/**
 * Anima un zoom in en muchos clips, en UNA pasada y por tandas.
 *
 * La velocidad es constante —unidades de escala por segundo— pero con un TOPE de
 * recorrido: en un plano largo, mantener la velocidad terminaría demasiado
 * cerca, así que a partir de cierta duración el zoom se vuelve más lento en vez
 * de más grande. Es lo que pidió el usuario para las partes de bajo.
 *
 * La posición acompaña: al agrandar, la imagen crece hacia arriba y le corta la
 * cabeza al sujeto, así que la `y` baja proporcionalmente al avance de escala.
 * La proporción salió de medir un clip que el usuario animó a mano.
 *
 * Los keyframes van en tiempo de MATERIAL —ver relojDelClip— y en dos
 * transacciones por clip: activar el param y agregar los keyframes.
 */
async function aplicarZooms(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const vel = typeof params.velocidad === "number" ? params.velocidad : 0.534;
  const tope = typeof params.tope === "number" ? params.tope : 8;
  const ratioY = typeof params.ratioY === "number" ? params.ratioY : 0.0052;

  const { pista, pistaIndex } = pistaDeVideo(params.pista, "aplicarZooms");
  const track = await sequence.getVideoTrack(pistaIndex);
  if (!track) throw new Error(`No existe la pista ${pista}.`);
  const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);

  const desde = typeof params.desdeIndice === "number" ? params.desdeIndice : 0;
  const hasta = Math.min(items.length, desde + (typeof params.limite === "number" ? params.limite : items.length));

  /*
   * `porTransaccion`: cuantos clips entran en cada transaccion. Ver la seccion
   * "Agrupar por transaccion gana MAS que apretar el espaciado" de CLAUDE.md.
   *
   * Este verbo hace DOS transacciones por clip —activar los keyframes y despues
   * agregarlos— y hay que respetar ese orden, asi que se agrupa POR FASE: un lote
   * de N clips son 2 transacciones en vez de 2N. Meterlas en una sola seria otra
   * apuesta y no esta medida.
   *
   * Default 1: no cambia nada de lo que ya andaba.
   */
  const porTx = Math.max(1, Math.min(TOPE_LOTE, typeof params.porTransaccion === "number" ? params.porTransaccion : 1));

  const hechos = [], fallidos = [];
  let lote = [], transacciones = 0;

  const soltarLote = () => {
    if (!lote.length) return;
    let okActivar = false, okAgregar = false;
    project.lockedAccess(() => {
      okActivar = transaccion(project, (a) => {
        for (const w of lote) {
          a.addAction(w.pEsc.createSetTimeVaryingAction(true));
          a.addAction(w.pPos.createSetTimeVaryingAction(true));
        }
      }, `activar keyframes (${lote.length})`);
    });
    project.lockedAccess(() => {
      okAgregar = transaccion(project, (a) => {
        for (const w of lote) {
          a.addAction(w.pEsc.createAddKeyframeAction(w.k1));
          a.addAction(w.pEsc.createAddKeyframeAction(w.k2));
          a.addAction(w.pPos.createAddKeyframeAction(w.p1));
          a.addAction(w.pPos.createAddKeyframeAction(w.p2));
        }
      }, `zoom (${lote.length} clips)`);
    });
    transacciones += 2;
    for (const w of lote) {
      /*
       * SE RECUENTAN LOS KEYFRAMES. Antes esto contaba "N con zoom" porque las dos
       * llamadas no habian tirado, sin haber contado un solo keyframe: un clip a
       * velocidad distinta de 1x —o cualquier keyframe que caiga fuera del rango
       * por la conversion de reloj de material— daba "20 con zoom · terminado"
       * sobre clips que no se mueven. Contar es gratis: `getKeyframeListAsTickTimes`
       * adentro del lock, sin leer un solo VALOR.
       */
      const kE = contarKeyframes(project, w.pEsc), kP = contarKeyframes(project, w.pPos);
      if (!okActivar || !okAgregar || kE < 2 || kP < 2) {
        fallidos.push(`[${w.i}] en ${w.desde}s: quedo con ${kE} kf de escala y ${kP} de posicion ` +
          `(se esperaban 2 y 2) · activar ${okActivar} · agregar ${okAgregar}`);
        continue;
      }
      hechos.push(w.info);
    }
    lote = [];
  };

  for (let i = desde; i < hasta; i++) {
    let t;
    try { t = await tiemposDe(items[i]); } catch (e) { fallidos.push(`[${i}]: no se pudo leer`); continue; }
    const dura = t.hasta - t.desde;
    if (dura < 0.5) { fallidos.push(`[${i}] en ${t.desde}s: dura ${dura.toFixed(2)}s, muy corto`); continue; }

    try {
      const motion = await getComponente(items[i], "Motion");
      if (!motion) { fallidos.push(`[${i}]: sin Motion`); continue; }
      const cual = getParametro(project, motion, "Scale") ? "Scale" : "Scale Height";
      const pEsc = getParametro(project, motion, cual);
      const pPos = getParametro(project, motion, "Position");
      if (!pEsc || !pPos) { fallidos.push(`[${i}]: faltan params`); continue; }

      const reloj = await relojDelClip(items[i]);
      const inicio = aTick(t.desde), fin = aTick(t.hasta);

      // De dónde sale: el valor que el clip tiene HOY, no uno supuesto.
      const escIni = aNumero(await valorEnTiempo(project, pEsc, reloj.aMaterial(inicio)));
      const posIni = aPunto(await valorEnTiempo(project, pPos, reloj.aMaterial(inicio)));
      if (escIni === null || !posIni) { fallidos.push(`[${i}]: no se pudo leer el estado actual`); continue; }

      const avance = Math.min(vel * dura, tope);
      const escFin = Number((escIni + avance).toFixed(2));
      const yFin = Number((posIni.y + ratioY * avance).toFixed(6));

      let k1 = null, k2 = null, p1 = null, p2 = null;
      project.lockedAccess(() => {
        k1 = pEsc.createKeyframe(escIni); k2 = pEsc.createKeyframe(escFin);
        p1 = pPos.createKeyframe(new ppro.PointF(posIni.x, posIni.y));
        p2 = pPos.createKeyframe(new ppro.PointF(posIni.x, yFin));
      });
      k1.position = reloj.aMaterial(inicio); k2.position = reloj.aMaterial(fin);
      p1.position = reloj.aMaterial(inicio); p2.position = reloj.aMaterial(fin);

      lote.push({ i, desde: t.desde, pEsc, pPos, k1, k2, p1, p2,
        info: { i, desde: t.desde, dura: Number(dura.toFixed(2)), escala: [escIni, escFin],
                yFin: yFin, topeAplicado: vel * dura > tope } });
      if (lote.length >= porTx) soltarLote();
    } catch (e) {
      fallidos.push(`[${i}] en ${t.desde}s: ${e && e.message ? e.message : e}`);
    }
  }

  soltarLote();

  const topados = hechos.filter((h) => h.topeAplicado).length;
  return {
    resumen:
      `${pista}: clips ${desde} a ${hasta - 1} de ${items.length} · ${hechos.length} con zoom ` +
      `(keyframes RECONTADOS, no supuestos) en ${transacciones} transacción(es)` +
      (porTx > 1 ? ` de hasta ${porTx} clips` : "") +
      (topados ? ` · ${topados} llegaron al tope de ${tope} unidades` : "") +
      (fallidos.length ? ` · FALLARON ${fallidos.length}: ${fallidos.slice(0, 3).join(" | ")}` : "") +
      (hasta < items.length ? ` · FALTAN desde ${hasta}` : " · terminado"),
    hechos: hechos.length, topados: topados, transacciones: transacciones,
    siguiente: hasta < items.length ? hasta : null,
    fallidos: fallidos
  };
}

/**
 * Lee la escala y la posición de TODOS los clips de una pista, en una pasada.
 *
 * Leer no parece peligroso, pero `param` ubica el clip recorriendo todas las
 * pistas: setenta y nueve lecturas son diez mil llamadas. El crash que costó una
 * sesión vino de un bucle así, y era de escritura, pero el costo es el mismo.
 *
 * Devuelve, por clip: la base (el valor en su inicio), el valor final si está
 * animado, y la posición. Con eso se puede diagnosticar una secuencia entera sin
 * tocarla.
 */
async function leerEscalas(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const { pista, pistaIndex } = pistaDeVideo(params.pista, "leerEscalas");
  const track = await sequence.getVideoTrack(pistaIndex);
  if (!track) throw new Error(`No existe la pista ${pista}.`);
  const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);

  const desde = typeof params.desdeIndice === "number" ? params.desdeIndice : 0;
  const hasta = Math.min(items.length, desde + (typeof params.limite === "number" ? params.limite : items.length));

  const salida = [];
  for (let i = desde; i < hasta; i++) {
    const t = await tiemposDe(items[i]);
    const fila = {
      i, desde: t.desde, hasta: t.hasta, dura: Number((t.hasta - t.desde).toFixed(2)),
      nombre: String(await items[i].getName()),
      base: null, fin: null, keyframes: 0, x: null, y: null, yFin: null
    };
    try {
      const motion = await getComponente(items[i], "Motion");
      if (motion) {
        const cual = getParametro(project, motion, "Scale") ? "Scale" : "Scale Height";
        const pEsc = getParametro(project, motion, cual);
        const pPos = getParametro(project, motion, "Position");
        const reloj = await relojDelClip(items[i]);
        if (pEsc) {
          fila.base = aNumero(await valorEnTiempo(project, pEsc, reloj.aMaterial(aTick(t.desde))));
          fila.keyframes = contarKeyframes(project, pEsc);
          /*
           * El final sale del ÚLTIMO KEYFRAME, no de leer "cerca del final".
           * valorEnTiempo devuelve el valor del keyframe anterior al tiempo
           * pedido, no el interpolado: leyendo en `hasta - 0.02` devolvía el
           * valor de ARRANQUE y hacía ver como rota una animación correcta.
           *
           * Pero el valor se saca con `getValueAtTime`, NO con `getKeyframePtr`.
           *
           * Ese método devuelve un PUNTERO a la estructura interna del keyframe,
           * y llamarlo en ráfaga mata Premiere: el 2026-08-16, tres `leerEscalas`
           * seguidos sobre 30 clips —90 punteros en dos segundos— lo tiraron con
           * **señal 10 (SIGBUS) en el hilo main**, según el evento de Sentry.
           * El crash es DIFERIDO: las tres llamadas contestaron bien y Premiere
           * se murió después, que es lo que hizo tan difícil atribuirlo.
           *
           * Eso explica lo que no cerraba: por qué batchear de a 10 no alcanzaba
           * (baja la ráfaga, no saca el puntero), por qué otro plugin no crashea (lo
           * llama de a uno) y por qué daba igual `Scale` que `Position`.
           *
           * De la lista de ticks se sigue usando `getKeyframeListAsTickTimes`,
           * que devuelve tiempos y no punteros.
           */
          if (fila.keyframes > 0) {
            let ultimoTick = null;
            try {
              project.lockedAccess(() => {
                const ts = pEsc.getKeyframeListAsTickTimes();
                if (ts && ts.length) ultimoTick = ts[ts.length - 1];
              });
            } catch (e) { ultimoTick = null; }
            if (ultimoTick) {
              try { fila.fin = aNumero(await pEsc.getValueAtTime(ultimoTick)); }
              catch (e) { fila.fin = null; }
            }
          } else fila.fin = fila.base;
        }
        if (pPos) {
          const a = aPunto(await valorEnTiempo(project, pPos, reloj.aMaterial(aTick(t.desde))));
          if (a) { fila.x = Number(a.x.toFixed(4)); fila.y = Number(a.y.toFixed(4)); }
          /*
           * `yFin` queda en null A PROPÓSITO, y no es que falte hacerlo.
           *
           * Leerlo en `hasta - 0.02` devuelve el keyframe ANTERIOR —o sea el
           * de arranque— y mentía diciendo que la `y` no acompañaba al zoom.
           *
           * Se puede hacer bien con el mismo patrón que la escala de arriba:
           * `getKeyframeListAsTickTimes` para el último tick y `getValueAtTime`
           * para el valor. Lo que NO hay que usar es `getKeyframePtr`, que fue
           * lo que se probó el 2026-08-15 y tiró Premiere: devuelve un puntero
           * y en ráfaga termina en SIGBUS (ver la nota de la escala).
           *
           * Queda en null igual, pero por otra razón: sumar una lectura por
           * clip a un verbo que ya se llama sobre decenas es justo lo que hay
           * que evitar mientras el hilo de los crashes siga abierto. Si algún
           * día hace falta, el camino está escrito.
           *
           * Un valor equivocado es peor que ninguno. Si hace falta confirmar
           * que la `y` acompaña, se mira un frame del principio y otro del
           * final del clip; ahí se ve si la cabeza se corta o no.
           */
        }
      }
    } catch (e) { fila.error = e && e.message ? e.message : String(e); }
    salida.push(fila);
  }

  return {
    resumen: `${pista}: leídos ${salida.length} de ${items.length} clips` +
             (hasta < items.length ? ` · FALTAN desde ${hasta}` : ""),
    clips: salida,
    siguiente: hasta < items.length ? hasta : null,
    total: items.length
  };
}

/**
 * Aplica una animación de escala y posición, clip por clip, en UNA pasada.
 *
 * El plan viene calculado de afuera: por índice de clip, con qué valores empieza
 * y termina. Así el verbo no decide nada —no sabe de secciones ni de
 * velocidades— y toda la política vive donde se puede revisar.
 *
 * **Limpia antes de escribir.** Los clips traen keyframes de aplicaciones
 * anteriores, y al haberlos recortado quedaron fuera del rango visible: el clip
 * muestra un valor constante y agregar encima deja una animación impredecible.
 * `createSetTimeVaryingAction(false)` los saca.
 */
async function aplicarAnim(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const plan = Array.isArray(params.plan) ? params.plan : [];
  if (!plan.length) throw new Error("Falta `plan`: [{i, escalaIni, escalaFin, x, yIni, yFin}].");

  const { pista, pistaIndex } = pistaDeVideo(params.pista, "aplicarAnim");
  const track = await sequence.getVideoTrack(pistaIndex);
  if (!track) throw new Error(`No existe la pista ${pista}.`);
  const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);

  const porIndice = {};
  for (const u of plan) porIndice[u.i] = u;

  const desde = typeof params.desdeIndice === "number" ? params.desdeIndice : 0;
  const hasta = Math.min(items.length, desde + (typeof params.limite === "number" ? params.limite : items.length));

  /*
   * `porTransaccion` acá tiene un costo que los otros dos no tienen: la PRIMERA
   * fase es DESTRUCTIVA —limpia los keyframes que hubiera— así que agrupar
   * agranda el radio de daño. Si la limpieza del lote entra y la escritura no,
   * son N clips los que pierden su animación en vez de uno.
   *
   * Se agrupa igual, por tres razones: el recuento de keyframes lo detecta y los
   * NOMBRA a los N; menos transacciones es menos exposición al régimen que tira
   * Premiere, que es de donde vendría el fallo; y el default es 1, así que el
   * radio grande se pide a propósito.
   *
   * Tres fases por lote en vez de tres por clip: limpiar · (valor fijo +
   * activar) · agregar keyframes. La segunda junta los dos casos porque son
   * clips DISTINTOS y no compiten por el orden.
   */
  const porTx = Math.max(1, Math.min(TOPE_LOTE, typeof params.porTransaccion === "number" ? params.porTransaccion : 1));

  const hechos = [], fallidos = [], saltados = [], rotos = [];
  let lote = [], transacciones = 0;

  const soltarLote = () => {
    if (!lote.length) return;
    let okLimpiar = false, okEscribir = false, okAgregar = true;
    project.lockedAccess(() => {
      okLimpiar = transaccion(project, (a) => {
        for (const w of lote) {
          a.addAction(w.pEsc.createSetTimeVaryingAction(false));
          a.addAction(w.pPos.createSetTimeVaryingAction(false));
        }
      }, `limpiar keyframes (${lote.length})`);
    });
    project.lockedAccess(() => {
      okEscribir = transaccion(project, (a) => {
        for (const w of lote) {
          if (!w.anima) {
            a.addAction(w.pEsc.createSetValueAction(w.k1));
            a.addAction(w.pPos.createSetValueAction(w.p1));
          } else {
            a.addAction(w.pEsc.createSetTimeVaryingAction(true));
            a.addAction(w.pPos.createSetTimeVaryingAction(true));
          }
        }
      }, `valor fijo y activar (${lote.length})`);
    });
    const conAnim = lote.filter((w) => w.anima);
    if (conAnim.length) {
      project.lockedAccess(() => {
        okAgregar = transaccion(project, (a) => {
          for (const w of conAnim) {
            a.addAction(w.pEsc.createAddKeyframeAction(w.k1));
            a.addAction(w.pEsc.createAddKeyframeAction(w.k2));
            a.addAction(w.pPos.createAddKeyframeAction(w.p1));
            a.addAction(w.pPos.createAddKeyframeAction(w.p2));
          }
        }, `animación (${conAnim.length} clips)`);
      });
      transacciones++;
    }
    transacciones += 2;
    for (const w of lote) {
      const espera = w.anima ? 2 : 0;
      const finEsc = contarKeyframes(project, w.pEsc);
      const finPos = contarKeyframes(project, w.pPos);
      if (finEsc !== espera || finPos !== espera) {
        rotos.push(`[${w.i}]: quedó con ${finEsc} kf de escala y ${finPos} de posición, se esperaban ` +
          `${espera} · limpieza ${okLimpiar} · escritura ${okEscribir} · agregado ${okAgregar}` +
          (okLimpiar && finEsc === 0 && espera === 2
            ? " — SE LIMPIÓ Y NO SE ESCRIBIÓ: el clip perdió la animación que tenía"
            : ""));
        continue;
      }
      hechos.push(w.i);
    }
    lote = [];
  };

  for (let i = desde; i < hasta; i++) {
    const u = porIndice[i];
    if (!u) { saltados.push(i); continue; }
    try {
      const t = await tiemposDe(items[i]);
      const motion = await getComponente(items[i], "Motion");
      if (!motion) { fallidos.push(`[${i}]: sin Motion`); continue; }
      const cual = getParametro(project, motion, "Scale") ? "Scale" : "Scale Height";
      const pEsc = getParametro(project, motion, cual);
      const pPos = getParametro(project, motion, "Position");
      if (!pEsc || !pPos) { fallidos.push(`[${i}]: faltan params`); continue; }

      const reloj = await relojDelClip(items[i]);
      const tIni = reloj.aMaterial(aTick(t.desde));
      const tFin = reloj.aMaterial(aTick(t.hasta));

      /*
       * NO SE ESCRIBE ACA: se ENCOLA. Las tres fases —limpiar, escribir, agregar—
       * las manda `soltarLote`, una vez por lote en vez de una por clip. Los
       * keyframes se crean igual acá, adentro del lock, porque cada param necesita
       * su propio objeto.
       */
      const anima = Math.abs(u.escalaFin - u.escalaIni) > 0.01 || Math.abs((u.yFin ?? u.yIni) - u.yIni) > 0.0001;
      let k1 = null, k2 = null, p1 = null, p2 = null;
      project.lockedAccess(() => {
        k1 = pEsc.createKeyframe(u.escalaIni);
        p1 = pPos.createKeyframe(new ppro.PointF(u.x, u.yIni));
        if (anima) {
          k2 = pEsc.createKeyframe(u.escalaFin);
          p2 = pPos.createKeyframe(new ppro.PointF(u.x, u.yFin ?? u.yIni));
        }
      });
      if (anima) {
        k1.position = tIni; k2.position = tFin;
        p1.position = tIni; p2.position = tFin;
      }
      lote.push({ i, pEsc, pPos, k1, k2, p1, p2, anima });
      if (lote.length >= porTx) soltarLote();
    } catch (e) {
      fallidos.push(`[${i}]: ${e && e.message ? e.message : e}`);
    }
  }

  soltarLote();

  return {
    resumen:
      `${pista}: clips ${desde} a ${hasta - 1} de ${items.length} · ${hechos.length} aplicados ` +
      `(keyframes RECONTADOS, no supuestos) en ${transacciones} transacción(es)` +
      (porTx > 1 ? ` de hasta ${porTx} clips` : "") +
      (saltados.length ? ` · ${saltados.length} sin plan (se dejaron como estaban)` : "") +
      (rotos.length
        ? ` · OJO, ${rotos.length} QUEDARON MAL y este verbo limpia ANTES de escribir, así que pueden ` +
          `haber perdido la animación que tenían: ${rotos.slice(0, 3).join(" | ")}` +
          (rotos.length > 3 ? ` (y ${rotos.length - 3} más)` : "")
        : "") +
      (fallidos.length ? ` · FALLARON ${fallidos.length}: ${fallidos.slice(0, 3).join(" | ")}` : "") +
      (hasta < items.length ? ` · FALTAN desde ${hasta}` : " · terminado"),
    hechos: hechos.length, saltados: saltados.length, fallidos: fallidos, rotos: rotos,
    transacciones: transacciones,
    siguiente: hasta < items.length ? hasta : null
  };
}

/**
 * Fusiona clips de video contiguos, sin tocar el audio.
 *
 * Deshace los cortes que no sacaron material —los que se hicieron solo para
 * cambiar la escala— y deja los que sí, porque ahí el clip siguiente no continúa
 * al anterior y unirlos cambiaría lo que se ve.
 *
 * Se saca con `MediaType.VIDEO` y no `ANY`: con ANY se llevaría el audio de
 * abajo, que en un punch-in nunca se cortó y tiene que seguir de largo.
 *
 * Cada rango se procesa releyendo la pista, porque cada fusión corre los índices.
 */
async function unirVideo(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const rangos = Array.isArray(params.rangos) ? params.rangos : [];
  if (!rangos.length) throw new Error("Falta `rangos`: [{desde, hasta}] en segundos de la secuencia.");

  const { pista, pistaIndex } = pistaDeVideo(params.pista, "unirVideo");
  const editor = ppro.SequenceEditor.getEditor(sequence);
  /* El fin estirado va al cuadro MÁS CERCANO: `createSetEndAction` no se pega, y un `hasta` con seis decimales
     —o el de `clips`, redondeado al milisegundo— dejaba el fin entre cuadros, que Premiere dibuja como un
     cuadro de más (2026-10-12, un reporte de uso). Es video: la pista es de video. */
  let tpf = null;
  try { tpf = Number(await sequence.getTimebase()); } catch (e) { tpf = null; }
  if (!isFinite(tpf) || tpf <= 0) tpf = null;

  const traer = async () => {
    const track = await sequence.getVideoTrack(pistaIndex);
    const its = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    const out = [];
    for (let i = 0; i < its.length; i++) out.push({ item: its[i], t: await tiemposDe(its[i]) });
    return out;
  };

  const hechos = [], fallidos = [];
  let frenado = null, seleccionSucia = 0;
  // De atrás para adelante no hace falta —no hay ripple— pero se relee igual.
  for (const r of rangos) {
    try {
      const lista = await traer();
      const dentro = lista.filter((x) => x.t.desde >= r.desde - 0.03 && x.t.hasta <= r.hasta + 0.03);
      if (dentro.length < 2) { continue; }

      /* El primero en el TIEMPO, no en la lista (2026-10-18): con un clip fuera de orden, `dentro[0]` era
         otro, se estiraba uno posterior y el del principio se borraba (auditoría 2026-10-17). */
      dentro.sort((x, y) => x.t.desde - y.t.desde);
      const primero = dentro[0];
      const resto = dentro.slice(1);
      const cupo = borradoPermitido();
      if (!cupo.ok) { frenado = cupo.libreEn; break; }

      const sel = await sequence.getSelection();
      const prev = await sel.getTrackItems();
      for (let z = 0; z < prev.length; z++) sel.removeItem(prev[z]);
      for (const x of resto) { try { sel.addItem(x.item, false); } catch (e) { /* sigue */ } }

      project.lockedAccess(() => {
        transaccion(project, (a) => {
          a.addAction(editor.createRemoveItemsAction(sel, false, ppro.Constants.MediaType.VIDEO));
        }, "sacar los pedazos a fusionar");
      });
      anotarBorrado();
      if (!(await vaciarSeleccion(sequence, sel, resto.map((x) => x.item)))) seleccionSucia++;
      project.lockedAccess(() => {
        transaccion(project, (a) => {
          a.addAction(primero.item.createSetEndAction(tickAlCuadro(r.hasta, tpf)));
        }, "estirar el primero");
      });
      await esperarEntreTx();

      // La prueba: en ese rango tiene que quedar UN solo clip, del largo pedido.
      const despues = (await traer()).filter((x) => x.t.desde >= r.desde - 0.03 && x.t.hasta <= r.hasta + 0.03);
      /* En TICKS contra lo que se escribió (2026-10-18): con 50 ms de margen sobre los segundos redondeados se
         tragaba un cuadro entero a 25 fps o más. Medio cuadro de tolerancia, como `sacarRangos`. */
      const finPedido = ticksAlCuadro(Math.round(r.hasta * TICKS_POR_SEGUNDO), tpf);
      const toleranciaFin = isFinite(tpf) && tpf > 0 ? tpf / 2 : 0.02 * TICKS_POR_SEGUNDO;
      const finQuedo = despues.length === 1 ? Number((await despues[0].item.getEndTime()).ticks) : null;
      if (despues.length === 1 && Math.abs(finQuedo - finPedido) < toleranciaFin) {
        hechos.push({ desde: r.desde, hasta: r.hasta, unio: dentro.length });
      } else {
        fallidos.push(`${r.desde}-${r.hasta}s: quedaron ${despues.length} clips`);
      }
    } catch (e) {
      fallidos.push(`${r.desde}-${r.hasta}s: ${e && e.message ? e.message : e}`);
    }
  }

  const total = (await traer()).length;
  return {
    resumen:
      `${pista}: ${hechos.length} fusiones de ${rangos.length} pedidas · quedan ${total} clips` +
      (frenado !== null
        ? ` · SE FRENÓ en el tope de borrados (${BORRAR_TOPE} en ${BORRAR_VENTANA_MS / 1000}s, el de \`borrar\`): ` +
          `los rangos que seguían NO se tocaron; volvé a llamar en ${frenado}s`
        : "") +
      (seleccionSucia ? ` · OJO: ${seleccionSucia} vez/veces la selección NO quedó vacía: deseleccioná en Premiere antes de otra edición` : "") +
      (fallidos.length ? ` · FALLARON: ${fallidos.slice(0, 3).join(" | ")}` : ""),
    hechos: hechos.length, quedan: total, fallidos: fallidos, frenadoPorElTope: frenado !== null
  };
}

/**
 * Duplica una secuencia del proyecto.
 *
 * `sequence.createCloneAction()` existe pero no está documentado qué toma ni
 * cómo se llama la copia, así que se prueban las formas y la prueba es que
 * aparezca una secuencia más — no que la llamada no tire.
 *
 * Sirve para trabajar sobre una copia antes de una tanda grande de cambios: el
 * bridge hace decenas de operaciones encadenadas y deshacerlas a mano es
 * inviable.
 */
async function duplicarSecuencia(params) {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("No hay un proyecto abierto en Premiere.");

  const lista = await project.getSequences();
  // Duplicar la equivocada no rompe nada, pero el llamador edita la copia creyendo que es otra.
  const { seq: objetivo, nombres } = await unaSecuencia(lista, params.nombre, params.duracion);
  const nombreOrigen = String(objetivo.name);
  const antes = lista.length;

  const intentos = [];
  let via = null;
  const formas = [
    ["createCloneAction()", () => objetivo.createCloneAction()],
    ["createCloneAction(true)", () => objetivo.createCloneAction(true)]
  ];
  for (let i = 0; i < formas.length && !via; i++) {
    try {
      let ok = false;
      project.lockedAccess(() => {
        ok = transaccion(project, (a) => { a.addAction(formas[i][1]()); }, "duplicar secuencia");
      });
      const ahora = await project.getSequences();
      if (ahora.length > antes) { via = formas[i][0]; break; }
      intentos.push(formas[i][0] + ": transacción " + ok + " y siguen " + ahora.length);
    } catch (e) {
      intentos.push(formas[i][0] + ": " + (e && e.message ? e.message : e));
    }
  }

  const despues = await project.getSequences();
  if (despues.length <= antes) {
    throw new Error(`No se pudo duplicar "${nombreOrigen}". Intentos: ${intentos.join(" | ")}.`);
  }

  /*
   * CUÁL ES LA NUEVA: por `guid`, no por nombre (2026-09-24). Premiere le pone «X Copy» a TODAS las
   * copias, así que con una copia vieja del mismo nombre la nueva no aparecía como nueva: no se
   * renombraba y el resumen decía «la copia se llama "?"» sin avisar. Medido en el proyecto de
   * prueba: la segunda copia de «REP BORRAR A B» salió «REP BORRAR A B Copy», igual que la primera.
   * El nombre queda de respaldo, para el caso en que los guid no se puedan leer o no distingan.
   */
  const guidDe = (sq) => { try { const g = String(sq.guid); return g && g !== "undefined" && g !== "null" ? g : null; } catch (e) { return null; } };
  const guidsAntes = lista.map(guidDe);
  const porGuid = guidsAntes.every(Boolean) && new Set(guidsAntes).size === guidsAntes.length;
  const nuevos = [];
  for (let i = 0; i < despues.length; i++) {
    const n = String(despues[i].name);
    const g = guidDe(despues[i]);
    const esNueva = porGuid ? (g !== null && guidsAntes.indexOf(g) === -1) : nombres.indexOf(norm(n)) === -1;
    if (esNueva) nuevos.push({ seq: despues[i], nombre: n, guid: g });
  }
  /*
   * El renombre va por el ProjectItem, NO por la Sequence: `Sequence` no tiene
   * createSetNameAction —está en ProjectItem— y llamarlo ahí tira. La primera
   * versión se tragaba ese error y decía que había renombrado cuando la copia
   * seguía llamándose "M2 Copy".
   */
  let renombrada = null;
  let fallaRenombre = null;
  /* `saltados` va AFUERA del try: adentro, el `return` de abajo no lo veía y el verbo tiraba
   * «saltados is not defined» DESPUÉS de haber duplicado —y, sin `nuevoNombre`, siempre—. Quien le
   * creía al error duplicaba de nuevo (un reporte de uso, 2026-09-24). */
  let saltados = 0;
  if (params.nuevoNombre && nuevos.length !== 1) {
    fallaRenombre = `no se pudo saber cuál es la copia nueva (${nuevos.length} candidata(s))`;
  } else if (params.nuevoNombre) {
    const quiero = String(params.nuevoNombre);
    try {
      /* El ProjectItem sale de la PROPIA secuencia nueva. Buscarlo por nombre en el panel agarraba el
         primero que se llamara «X Copy», que con una copia vieja es la vieja. El recorrido queda de
         respaldo, y sólo si ese nombre es único. */
      let item = null;
      try { item = await nuevos[0].seq.getProjectItem(); } catch (e) { item = null; }
      if (!item || typeof item.createSetNameAction !== "function") {
        item = null;
        const iguales = despues.filter((sq) => String(sq.name) === nuevos[0].nombre).length;
        if (iguales !== 1) throw new Error(`hay ${iguales} secuencias "${nuevos[0].nombre}" y la nueva no da su ProjectItem`);
        const raiz = await project.getRootItem();
        const buscar = async (carpeta, prof) => {
          if (item || prof > 8) return;
          const hijos = await hijosDe(carpeta);
          if (!hijos) return;
          for (let i = 0; i < hijos.length && !item; i++) {
            const n0 = nombreDeItem(hijos[i]);
            if (n0 === null) { saltados++; continue; }
            if (n0 === nuevos[0].nombre) { item = hijos[i]; return; }
            await buscar(hijos[i], prof + 1);
          }
        };
        await buscar(raiz, 0);
        if (!item) throw new Error(`no se encontró "${nuevos[0].nombre}" en el panel de proyecto`);
      }

      project.lockedAccess(() => {
        transaccion(project, (a) => { a.addAction(item.createSetNameAction(quiero)); }, "renombrar la copia");
      });
      /* La prueba: releer la lista y mirar LA NUEVA —por guid—, no cualquiera que se llame así: una
         secuencia vieja con ese nombre confirmaba un renombre que no había pasado. */
      const rel = await project.getSequences();
      for (let i = 0; i < rel.length; i++) {
        const esLaNueva = nuevos[0].guid ? guidDe(rel[i]) === nuevos[0].guid : igualN(rel[i].name, quiero);
        if (esLaNueva && igualN(rel[i].name, quiero)) renombrada = quiero;
      }
      if (!renombrada) fallaRenombre = `la copia sigue llamándose "${nuevos[0].nombre}"`;
    } catch (e) {
      fallaRenombre = e && e.message ? e.message : String(e);
    }
  }

  const finales = await project.getSequences();
  const listaFinal = [];
  for (let i = 0; i < finales.length; i++) listaFinal.push(String(finales[i].name));

  return {
    resumen:
      `Duplicada "${nombreOrigen}": ${antes} → ${despues.length} secuencias · ` +
      (nuevos.length === 1 ? `la copia se llama "${renombrada || nuevos[0].nombre}"` : `NO SE SABE CUÁL ES LA COPIA: ${nuevos.length} candidata(s)`) +
      ` · vía ${via}` + (porGuid ? "" : " · identificada por nombre: los guid no se pudieron leer") +
      (fallaRenombre ? ` · NO SE PUDO RENOMBRAR: ${fallaRenombre}` : "") +
      (saltados ? ` · OJO: ${saltados} item(s) del panel no se pudieron leer y se saltearon` : ""),
    origen: nombreOrigen,
    copia: renombrada || (nuevos[0] ? nuevos[0].nombre : null),
    secuencias: listaFinal
  };
}

/**
 * Renombra una SECUENCIA (2026-09-30, un reporte de uso). `renombrar` renombra la INSTANCIA de un clip, y el único
 * camino para una secuencia era `duplicarSecuencia` con `nuevoNombre`, que deja la original y cambia su
 * identidad: una sesión le tuvo que pasar los nombres al editor para que renombrara cuatro a mano.
 *
 * La secuencia se elige como en `borrarSecuencia` y `duplicarSecuencia`, con `unaSecuencia`: `nombre` es el
 * nombre o una parte, el exacto gana y ante dos rebota. Como en `duplicarSecuencia`, el renombre va por el
 * ProjectItem —`Sequence` no tiene createSetNameAction— y se relee por guid.
 *
 * Y no deja un nombre repetido: `unaSecuencia` compara sin mayúsculas, así que con dos «Tema 1» —o un «Tema 1»
 * y un «TEMA 1»— ningún verbo que elige por nombre puede volver a elegir una de las dos sin `duracion`.
 */
async function renombrarSecuencia(params) {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("No hay un proyecto abierto en Premiere.");
  /* `nuevo`, como en `renombrar` y `renombrarPista`: son las dos herramientas de renombrar que se ven
     desde MCP. `duplicarSecuencia` dice `nuevoNombre`, pero no es herramienta. */
  const nuevo = typeof params.nuevo === "string" ? params.nuevo.trim() : "";
  if (!nuevo) throw new Error("Falta `nuevo`: cómo se tiene que llamar la secuencia. NO se tocó nada.");

  const lista = await project.getSequences();
  const { seq: objetivo } = await unaSecuencia(lista, params.nombre, params.duracion);
  const viejo = String(objetivo.name);
  if (norm(viejo) === norm(nuevo)) {
    return { resumen: `"${viejo}" ya se llama así: NO CAMBIÓ NADA`, antes: viejo, despues: viejo, renombrada: false, transacciones: 0 };
  }
  // `objetivo` es un elemento de `lista`, así que se excluye por identidad: un cambio sólo de mayúsculas no choca consigo.
  const choca = lista.filter((sq) => sq !== objetivo && norm(String(sq.name)).toLowerCase() === norm(nuevo).toLowerCase());
  if (choca.length) {
    throw new Error(`Ya hay ${choca.length === 1 ? "una secuencia" : choca.length + " secuencias"} "${String(choca[0].name)}" ` +
      "en el proyecto: con dos iguales, los verbos que eligen por nombre no pueden distinguirlas. NO se tocó nada.");
  }

  let item = null;
  try { item = await objetivo.getProjectItem(); } catch (e) { item = null; }
  if (!item || typeof item.createSetNameAction !== "function") {
    throw new Error(`"${viejo}" no dio su ProjectItem, y sin él la API no la renombra. NO se tocó nada.`);
  }
  const guidDe = (sq) => { try { const g = String(sq.guid); return g && g !== "undefined" && g !== "null" ? g : null; } catch (e) { return null; } };
  const guid = guidDe(objetivo);

  let ok = false;
  project.lockedAccess(() => {
    ok = transaccion(project, (a) => { a.addAction(item.createSetNameAction(nuevo)); }, "renombrar secuencia");
  });

  /* La prueba: releer la lista y mirar ESA secuencia por su guid. Sin guid, sólo cuenta si el nombre viejo
     desapareció y el nuevo apareció; cualquier otra cosa es "no se pudo releer", no un éxito. */
  const rel = await project.getSequences();
  let quedo = null;
  if (guid) {
    for (const sq of rel) if (guidDe(sq) === guid) quedo = String(sq.name);
  } else {
    const nombres = rel.map((sq) => norm(String(sq.name)));
    if (nombres.indexOf(norm(viejo)) === -1 && nombres.indexOf(norm(nuevo)) !== -1) quedo = nuevo;
  }
  const bien = quedo !== null && norm(quedo) === norm(nuevo);
  const cambio = quedo !== null && norm(quedo) !== norm(viejo);
  let resumen;
  if (bien) resumen = `Secuencia "${viejo}" → "${quedo}" · releída por ${guid ? "guid" : "nombre"} · 1 Cmd+Z la deshace`;
  else if (cambio) resumen = `OJO: se pidió "${nuevo}" y Premiere dejó "${viejo}" como "${quedo}" · 1 Cmd+Z la deshace`;
  else if (quedo === null) resumen = `NO SE PUDO RELEER "${viejo}" después de renombrarla (la transacción devolvió ${ok}): mirala en el panel Project`;
  else resumen = `NO SE RENOMBRÓ: "${viejo}" sigue llamándose así · la transacción devolvió ${ok}`;
  return { resumen: resumen, antes: viejo, despues: quedo, renombrada: bien, transacciones: ok ? 1 : 0 };
}

/* ---------- marcadores ---------- */

/** Los marcadores de la secuencia activa, con su tiempo y su comentario. */
async function marcadores(params) {
  const { sequence } = await getProyectoYSecuencia();
  /*
   * Lee los de la SECUENCIA o los de un CLIP, con el mismo direccionamiento que los otros dos.
   *
   * Sin esto, `marcar` sobre un clip habria sido write-only: se podrian poner marcadores de
   * material y no releerlos — el mismo agujero que este archivo acaba de cerrar con la duracion,
   * reintroducido en la misma tanda. Los tres verbos comparten `sujetoDeMarcadores` por eso.
   */
  const objetivo = await sujetoDeMarcadores(sequence, params);
  const col = await ppro.Markers.getMarkers(objetivo.sujeto);
  const lista = await col.getMarkers();

  const salida = [];
  for (let i = 0; i < lista.length; i++) {
    const m = lista[i];
    let seg = null;
    try { seg = Number(aSegundos(await m.getStart()).toFixed(3)); } catch (e) { seg = null; }
    /*
     * LA DURACIÓN, que es lo que hacía que `marcar` escribiera a ciegas.
     *
     * `marcar` acepta `duracion` y el rango ENTRA, pero este verbo no lo devolvía, así que el
     * bridge no podía releer lo que acababa de escribir: el "el veredicto sale del ESTADO" de
     * CLAUDE.md sin estado que leer. Los 26 marcadores de sección de un evento hubo que
     * verificarlos abriendo el `.prproj`, donde el campo SÍ está (`mDuration`).
     *
     * Y el error se guarda aparte en vez de caer a 0: **0 es un marcador de PUNTO**, una
     * respuesta legítima y distinta de "no pude leerlo". Tragarse la excepción devolviendo 0
     * informaría "no tiene rango" sobre un marcador que sí lo tiene — el mismo lado por el que
     * se pagó el cuadro negro de la pista muteada.
     */
    let dur = null, durError = null;
    try { dur = Number(aSegundos(await m.getDuration()).toFixed(3)); }
    catch (e) { durError = String((e && e.message) || e); }
    const indice = await m.getColorIndex();
    salida.push({
      segundos: seg,
      duracion: dur,
      ...(durError ? { duracionError: durError } : {}),
      nombre: String(await m.getName()),
      comentario: String(await m.getComments() || ""),
      color: indice,
      colorNombre: nombreDeColor(indice)
    });
  }
  salida.sort((a, b) => (a.segundos || 0) - (b.segundos || 0));

  /*
   * El RANGO va en el resumen, no sólo en el dato: es lo único que se lee, y este verbo existe
   * ahora justamente para poder verificar lo que `marcar` escribió. Un marcador de punto (0) se
   * imprime sin el `+`, para que el `+` signifique rango y no ruido.
   */
  const sinLeer = salida.filter((m) => m.duracionError).length;
  return {
    resumen:
      salida.length
        ? `${salida.length} marcadores en ${objetivo.dondeEsta}: ` +
          salida.map((m) =>
            `${m.segundos}s${m.duracion ? ` +${m.duracion}` : ""} [${m.colorNombre}] "${m.nombre}"`
          ).join(" · ") +
          (sinLeer ? ` · OJO: en ${sinLeer} NO se pudo leer la duración (ver duracionError); ` +
                     "0 sería un marcador de PUNTO, así que no se asume" : "")
        : `${objetivo.dondeEsta} no tiene marcadores.`,
    secuencia: sequence.name,
    enClip: objetivo.esClip,
    donde: objetivo.dondeEsta,
    marcadores: salida
  };
}

/**
 * Pone un marcador con un comentario en la secuencia activa.
 *
 * Sirve para dejar las observaciones DONDE PASAN en vez de en una lista aparte:
 * "acá la frase queda colgada" puesto en el segundo exacto vale más que el mismo
 * texto en un chat.
 *
 * La firma de `createAddMarkerAction` no está documentada y la aridad reporta 0,
 * que en esta API no significa nada. Se prueban las formas plausibles y **se
 * informa cuál anduvo**: la vez anterior que no lo hice —con
 * createSequenceFromMedia— el dato se perdió y hubo que redescubrirlo.
 */
async function marcar(params) {
  const { project, sequence } = await getProyectoYSecuencia();

  if (typeof params.segundos !== "number") throw new Error("Falta `segundos`: dónde va el marcador.");
  /*
   * SOBRE LA SECUENCIA O SOBRE UN CLIP, con el mismo direccionamiento que `desmarcar`.
   *
   * Faltaba, y era una asimetria: `desmarcar` sabia sacar los marcadores de un clip y este verbo
   * no sabia ponerlos. Por que importa: un marcador de SECUENCIA describe un instante del
   * TIMELINE y uno de clip un instante del MATERIAL. Para una grilla de beats sobre una pista de
   * musica el correcto es el del clip — si el editor corre el tema medio segundo, los 180
   * marcadores de secuencia quedan todos mal y hay que rehacerlos.
   *
   * Y con `clip` el `segundos` es TIEMPO DE FUENTE, no de timeline. Se dice en el resumen porque
   * pasar un tiempo de timeline pondria el marcador en otro lado SIN error.
   */
  const objetivo = await sujetoDeMarcadores(sequence, params);
  const nombre = String(params.nombre || "Nota");
  const comentario = String(params.comentario || "");
  /*
   * EL MARCADOR SE CUANTIZA AL FRAME DE LA SECUENCIA. En la interfaz de Premiere no se
   * puede poner un marcador entre frames, asi que subframe no es un estado que el usuario
   * pueda crear a mano: lo producia este verbo y nada mas.
   *
   * Se descubrio el 2026-09-03 poniendo 139 marcadores en el beat de una musica a 96 BPM:
   * el beat mide 15,625 cuadros a 25fps, asi que solo 1 de cada 8 caia en cuadro justo y
   * 121 de los 139 quedaron subframe. Lo vio el editor, no yo — y estaba escrito en el
   * CLAUDE.md de este repo, en la nota de los huecos de un frame de `cortar`.
   *
   * No es grave porque al cortar Premiere aproxima, pero el marcador deja de decir donde
   * esta el corte: se corre hasta medio cuadro. Y a 96 BPM eso es inevitable —un beat de
   * 15,625 cuadros NO puede caer en cuadro y en beat a la vez— asi que gana el cuadro,
   * que es lo unico que el timeline puede sostener.
   *
   * La via es aritmetica entera sobre ticks con `getTimebase()`, que son ticks por frame.
   * `alignToNearestFrame` contesta "Illegal Parameter type"; ya esta medido en `cortar`.
   */
  const q = await cuantizarAlFrame(sequence, aTick(params.segundos));
  let tick = q.tick;
  const cuantizado = q.dicho;
  const segundosReales = aSegundos(tick);
  /* La DURACIÓN también va al cuadro (2026-10-18, medido): pedida en 0,625 s a 25 fps, Premiere la guardó
     tal cual —15,625 cuadros— y el marcador terminaba ENTRE cuadros. `editarMarcador` ya la llevaba y éste
     no (auditoría 2026-10-17, `cuadro#9`). Sin duración, cero: un marcador sin rango. */
  const qDur = typeof params.duracion === "number" && params.duracion > 0
    ? await cuantizarAlFrame(sequence, aTick(params.duracion)) : null;
  const duracion = qDur ? qDur.tick : ppro.TickTime.createWithTicks("0");

  const traer = async () => await (await ppro.Markers.getMarkers(objetivo.sujeto)).getMarkers();
  const listaAntes = await traer();
  const antes = listaAntes.length;
  const guidsAntes = listaAntes.map((m) => String(m.guid));

  /*
   * Las formas plausibles de createAddMarkerAction, que no está documentada y
   * cuya aridad reporta 0.
   *
   * Y ojo con cómo se decide cuál sirvió: la primera versión daba por buena la
   * que hiciera aparecer un marcador, y la primera forma HACE aparecer uno —con
   * el comentario en el valor por defecto, "Comment"—. O sea que el marcador
   * quedaba puesto y la nota se perdía, en silencio. Ahora se relee el marcador
   * y se exige que coincidan NOMBRE Y COMENTARIO; si no, se lo saca y se sigue
   * probando.
   */
  const col = await ppro.Markers.getMarkers(objetivo.sujeto);
  const formas = [
    ["(nombre, comentario, tick, duracion, tipo)",
      () => col.createAddMarkerAction(nombre, comentario, tick, duracion, ppro.Marker.MARKER_TYPE_COMMENT)],
    ["(nombre, tick, duracion, tipo, comentario)",
      () => col.createAddMarkerAction(nombre, tick, duracion, ppro.Marker.MARKER_TYPE_COMMENT, comentario)],
    ["(nombre, comentario, tick, duracion)",
      () => col.createAddMarkerAction(nombre, comentario, tick, duracion)],
    ["(nombre, tick, duracion, comentario)",
      () => col.createAddMarkerAction(nombre, tick, duracion, comentario)],
    ["(tick, nombre, comentario)", () => col.createAddMarkerAction(tick, nombre, comentario)]
  ];

  const intentos = [];
  let via = null, puesto = null;

  for (let i = 0; i < formas.length && !via; i++) {
    let nuevo = null;
    try {
      project.lockedAccess(() => {
        transaccion(project, (a) => { a.addAction(formas[i][1]()); }, "poner marcador");
      });
      const ahora = await traer();
      if (ahora.length <= antes) { intentos.push(formas[i][0] + ": no tiró pero no apareció"); continue; }
      /*
       * El marcador nuevo se identifica por GUID, no agarrando el último de la
       * lista: getMarkers() los devuelve ordenados por TIEMPO, así que uno
       * puesto antes que los existentes no queda al final. Agarrar el último
       * verificaba un marcador ajeno, lo daba por fallido y LO BORRABA. Pasó:
       * se perdieron dos marcadores buenos y quedaron dos rotos.
       */
      const nuevos = ahora.filter((m) => guidsAntes.indexOf(String(m.guid)) === -1);
      if (!nuevos.length) { intentos.push(formas[i][0] + ": apareció uno pero no se pudo identificar"); continue; }
      nuevo = nuevos[0];
    } catch (e) {
      intentos.push(formas[i][0] + ": " + (e && e.message ? e.message : e));
      continue;
    }

    const nom = String(await nuevo.getName());

    /*
     * El comentario se pone con su SETTER, no por posición de argumento.
     * Probando las cinco formas, ninguna lo guardaba: con cinco argumentos queda
     * en "Comment" —el valor por defecto— y con cuatro, vacío. El segundo
     * argumento acepta un string y lo ignora.
     *
     * createSetCommentsAction es explícito y no hay que adivinar nada.
     */
    let txComentario = 0;
    if (comentario) {
      try {
        project.lockedAccess(() => {
          if (transaccion(project, (a) => { a.addAction(nuevo.createSetCommentsAction(comentario)); },
            "comentario del marcador")) txComentario = 1;
        });
      } catch (e) { intentos.push(formas[i][0] + ": el setter del comentario tiró: " + (e && e.message ? e.message : e)); }
    }

    const com = String((await nuevo.getComments()) || "");
    if (nom === nombre && (!comentario || com === comentario)) {
      // Se guarda el Marker, no solo sus textos: el color se pinta después
      // sobre este mismo objeto, y la colección no da forma de volver a él.
      via = formas[i][0]; puesto = { nombre: nom, comentario: com, marker: nuevo, tx: 1 + txComentario };
      break;
    }

    intentos.push(`${formas[i][0]}: quedó nombre="${nom}" comentario="${com}"`);
    // No sirvió: se lo saca antes de probar la siguiente, para no dejar basura.
    try {
      project.lockedAccess(() => {
        transaccion(project, (a) => { a.addAction(col.createRemoveMarkerAction(nuevo)); }, "sacar marcador de prueba");
      });
    } catch (e) { intentos.push("(y no se pudo sacar: " + (e && e.message ? e.message : e) + ")"); }
  }

  const despues = (await traer()).length;
  if (!via) {
    throw new Error(
      `No se pudo poner el marcador con su comentario en ${params.segundos}s. ` +
      `Intentos: ${intentos.join(" | ")}.`
    );
  }

  /*
   * El color va en una transacción APARTE, después de que el marcador existe:
   * `createAddMarkerAction` no lo toma en ninguna de sus formas —se probó— y el
   * setter vive en el Marker, no en la colección.
   *
   * Por eso el resumen cuenta los Cmd+Z: uno por transacción que CORRIÓ —el marcador, el comentario
   * y el color—. Decía «DOS» con color y «Cmd+Z» sin él, y con comentario eran tres y dos: un Cmd+Z
   * deshacía el comentario y dejaba el marcador puesto con el texto por defecto (auditoría del
   * 2026-10-17, `tandas#8`). Decir uno cuando son dos deja al usuario con el marcador puesto,
   * creyendo que lo sacó.
   *
   * Los índices salen de Constants.MarkerColor, reflejado:
   *   GREEN 0 · RED 1 · MAGNETA 2 · ORANGE 3 · YELLOW 4 · BLUE 6 · CYAN 7
   * El 5 NO existe en esa constante — no es un olvido de esta lista.
   */
  let color = null, colorPedido = null, colorError = null, txColor = 0;
  if (params.color !== undefined && params.color !== null) {
    colorPedido = indiceDeColor(params.color);
    try {
      project.lockedAccess(() => {
        if (transaccion(project, (a) => {
          a.addAction(puesto.marker.createSetColorByIndexAction(colorPedido));
        }, "pintar el marcador")) txColor = 1;
      });
    } catch (e) { colorError = e && e.message ? e.message : String(e); }
    // Se relee del marcador: esta API acepta escrituras que no aplica.
    try { color = await puesto.marker.getColorIndex(); } catch (e) { color = null; }
  }

  const colorDicho =
    colorPedido === null
      ? ""
      : color === colorPedido
        ? ` · color ${nombreDeColor(color)} (${color})`
        : ` · EL COLOR NO QUEDÓ: se pidió ${colorPedido} y está en ${color}` +
          (colorError ? ` · ${colorError}` : "");
  const cmdZ = puesto.tx + txColor;

  return {
    resumen:
      `Marcador "${puesto.nombre}" en ${segundosReales}s de ${objetivo.dondeEsta}: ` +
      `${antes} → ${despues} marcadores · comentario guardado: "${puesto.comentario}" · ` +
      `${cuantizado}` + (qDur && qDur.dicho !== "ya caía en un frame" ? ` · rango: ${qDur.dicho}` : "") +
      ` · vía ${via}${colorDicho}` +
      /*
       * Los dos avisos del marcador de clip son consecuencias que NO se ven y que cambian lo
       * que uno tiene que pasar: el tiempo es de FUENTE —pasar uno de timeline lo pone en otro
       * lado sin error— y el marcador vive en el MEDIO, asi que aparece en toda instancia.
       */
      (objetivo.esClip
        ? ` · OJO: es un marcador del MEDIO, asi que ${segundosReales}s es TIEMPO DE FUENTE y el ` +
          "marcador se va a ver en TODA instancia de ese material, no solo en este clip"
        : "") +
      (cmdZ === 1
        ? " · se deshace con UN Cmd+Z"
        : ` · se deshace con ${cmdZ} Cmd+Z, uno por transacción: el marcador` +
          (puesto.tx > 1 ? ", el comentario" : "") + (txColor ? ", el color" : "")),
    transacciones: cmdZ,
    secuencia: sequence.name,
    enClip: objetivo.esClip,
    donde: objetivo.dondeEsta,
    segundos: segundosReales,
    segundosPedidos: params.segundos,
    cuantizado: cuantizado,
    nombre: puesto.nombre,
    comentario: puesto.comentario,
    color: color,
    colorPedido: colorPedido,
    via: via,
    marcadoresAntes: antes,
    marcadoresDespues: despues
  };
}

/*
 * Los colores de marcador se aceptan por nombre además de por número, porque
 * un índice suelto en el llamado no dice nada y "MAGNETA" está mal escrito en
 * la propia API — con el nombre bien escrito no anda, así que acá se acepta
 * "magenta" y se traduce.
 */
const COLORES_MARCADOR = {
  verde: 0, green: 0,
  rojo: 1, red: 1,
  magenta: 2, magneta: 2,
  naranja: 3, orange: 3,
  amarillo: 4, yellow: 4,
  azul: 6, blue: 6,
  cyan: 7, celeste: 7
};

function indiceDeColor(valor) {
  if (typeof valor === "number") return valor;
  const clave = String(valor).trim().toLowerCase();
  if (!(clave in COLORES_MARCADOR)) {
    throw new Error(
      `Color de marcador desconocido: "${valor}". Hay: ` +
      Object.keys(COLORES_MARCADOR).join(", ") + " — o el índice directo."
    );
  }
  return COLORES_MARCADOR[clave];
}

function nombreDeColor(indice) {
  for (const k of ["verde", "rojo", "magenta", "naranja", "amarillo", "azul", "cyan"]) {
    if (COLORES_MARCADOR[k] === indice) return k;
  }
  return "índice " + indice;
}

/** Saca un marcador por nombre, o todos los que coincidan. */
/**
 * Cuantiza un tiempo al frame de la secuencia, y dice CUANTO movio.
 *
 * En la interfaz de Premiere no se puede poner un marcador entre frames, asi que subframe no es
 * un estado que el usuario pueda crear a mano: lo producian estos verbos. Se descubrio el
 * 2026-09-03 con 139 marcadores en el beat de una musica a 96 BPM —el beat mide 15,625 cuadros a
 * 25fps, asi que 121 de los 139 quedaron subframe— y lo vio el editor, no ninguna verificacion.
 *
 * Estaba adentro de `marcar`. Se extrajo cuando aparecio `editarMarcador`, porque
 * `createMoveMarkerAction` TAMPOCO cuantiza —medido: pedir 9,017s a 25fps deja 9,02, medio
 * cuadro— y dejarlo suelto habria reintroducido el mismo bug en el verbo de al lado. Una regla
 * implementada en un verbo no se aplica sola al de al lado: es el estribillo de este repo.
 *
 * La via es aritmetica entera sobre ticks con `getTimebase()`, que son ticks por frame;
 * `alignToNearestFrame` contesta "Illegal Parameter type", ya medido en `cortar`.
 */
async function cuantizarAlFrame(sequence, tick) {
  let tb = null;
  try { tb = Number(await sequence.getTimebase()); } catch (e) { tb = null; }
  const antesSeg = aSegundos(tick);
  if (!isFinite(tb) || tb <= 0) {
    return { tick: tick, dicho: `NO SE CUANTIZÓ: getTimebase() devolvió ${JSON.stringify(tb)}` };
  }
  const alineado = ppro.TickTime.createWithTicks(String(Math.round(Number(tick.ticks) / tb) * tb));
  const despuesSeg = aSegundos(alineado);
  /*
   * La prueba no es que no tire: es que no se haya ido lejos. Medio frame es el maximo que puede
   * moverse un redondeo correcto.
   *
   * Y se compara EN CUADROS con una tolerancia, no en segundos con un `>` pelado. Un valor que
   * cae EXACTO a medio cuadro —3,5s a 25fps son 87,5 cuadros— da una diferencia de
   * 0,020000000000000018 contra un limite de 0,02, asi que el `>` lo rechazaba y devolvia el tick
   * SIN cuantizar. Se detecto midiendo: se pidio `duracion: 3.5` y volvio 3,5 en vez de 3,52.
   * Es la guarda contra el error imaginado rechazando el caso correcto, otra vez, y por punto
   * flotante — el mismo `undefined !== undefined` con otro disfraz.
   */
  const movidoEnCuadros = Math.abs(despuesSeg - antesSeg) * (TICKS_POR_SEGUNDO / tb);
  if (movidoEnCuadros > 0.5 + 1e-6) {
    return { tick: tick, dicho: `NO SE CUANTIZÓ: el redondeo se fue de ${antesSeg}s a ${despuesSeg}s` };
  }
  return {
    tick: alineado,
    dicho: Math.abs(despuesSeg - antesSeg) < 0.0005
      ? "ya caía en un frame"
      : `cuantizado al frame: se pidió ${antesSeg.toFixed(4)}s y quedó en ${despuesSeg.toFixed(4)}s`
  };
}

/**
 * Cambia un marcador YA PUESTO: lo mueve, le cambia el color o el rango.
 *
 * Hasta ahora corregir un marcador mal puesto era BORRARLO Y REHACERLO — con su nombre, su
 * comentario y su color, que hay que volver a pasar—. Los tres metodos existian y estaban
 * medidos en la sonda: `createMoveMarkerAction`, `createSetColorByIndexAction` y
 * `createSetDurationAction`.
 *
 * **Y el movimiento se CUANTIZA.** `createMoveMarkerAction` no lo hace: medido, pedir 9,017s a
 * 25fps deja el marcador en 9,02 — medio cuadro. Exponerlo crudo seria reintroducir el bug que
 * `marcar` ya pago con 121 marcadores de 139 subframe, en el verbo de al lado.
 *
 * El veredicto sale de RELEER la lista, nunca del booleano de la transaccion.
 */
async function editarMarcador(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const objetivo = await sujetoDeMarcadores(sequence, params);
  const col = await ppro.Markers.getMarkers(objetivo.sujeto);
  const lista = await col.getMarkers();
  if (!lista.length) throw new Error(`${objetivo.dondeEsta} no tiene marcadores. Creálos con \`marcar\`.`);

  /*
   * A CUAL. Por `marcador` (nombre, coincidencia parcial) o por `indice`. Con nombre se exige que
   * sea UNO SOLO: elegir el primero de varios es adivinar sobre una escritura que no deja rastro
   * —un marcador movido no se ve hasta que alguien lo busca donde estaba—, y este repo ya decidio
   * lo mismo para `moverKeyframe` y para el emparejado de proxies.
   */
  let m = null, cual = "";
  const nombres = [];
  for (let i = 0; i < lista.length; i++) nombres.push(String(await lista[i].getName()));
  if (typeof params.indice === "number" && !params.clip && params.pista === undefined) {
    if (params.indice < 0 || params.indice >= lista.length) {
      throw new Error(`Hay ${lista.length} marcador(es) en ${objetivo.dondeEsta}; se pidió el ${params.indice}.`);
    }
    m = lista[params.indice]; cual = `#${params.indice} "${nombres[params.indice]}"`;
  } else if (params.marcador) {
    const q = norm(params.marcador).toLowerCase();
    const hit = [];
    for (let i = 0; i < lista.length; i++) if (norm(nombres[i]).toLowerCase().indexOf(q) !== -1) hit.push(i);
    if (!hit.length) {
      throw new Error(`Ningún marcador de ${objetivo.dondeEsta} coincide con "${params.marcador}". ` +
        `Hay ${lista.length}: ${nombres.slice(0, 25).join(", ")}${lista.length > 25 ? "…" : ""}.`);
    }
    if (hit.length > 1) {
      throw new Error(`"${params.marcador}" coincide con ${hit.length} marcadores ` +
        `(${hit.map((i) => `#${i} "${nombres[i]}"`).join(", ")}). Pedí uno por \`indice\` — elegir ` +
        "el primero sería adivinar, y un marcador movido no deja rastro de dónde estaba.");
    }
    m = lista[hit[0]]; cual = `#${hit[0]} "${nombres[hit[0]]}"`;
  } else {
    throw new Error("Falta decir cuál: `marcador` (nombre) o `indice`.");
  }

  const foto = async (mk) => {
    const o = { segundos: null, duracion: null, color: null };
    try { o.segundos = Number(aSegundos(await mk.getStart()).toFixed(3)); } catch (e) { /* queda null */ }
    try { o.duracion = Number(aSegundos(await mk.getDuration()).toFixed(3)); } catch (e) { /* queda null */ }
    try { o.color = await mk.getColorIndex(); } catch (e) { /* queda null */ }
    return o;
  };
  const antes = await foto(m);

  const pedidos = [];
  /*
   * Se informa la cuantizacion de CADA cosa, no solo la del movimiento. La primera version
   * guardaba un unico `cuantizado` —el del tiempo— y el del rango se perdia: con `duracion: 3.5`
   * el verbo decia que todo habia salido y el rango se habia quedado sin alinear. Un dato que no
   * llega al resumen es un dato que no esta.
   */
  const dichos = [];
  if (typeof params.segundos === "number") {
    const q = await cuantizarAlFrame(sequence, aTick(params.segundos));
    dichos.push("tiempo: " + q.dicho);
    pedidos.push(["mover", () => col.createMoveMarkerAction(m, q.tick), "segundos", aSegundos(q.tick)]);
  }
  if (typeof params.duracion === "number") {
    /* El rango tambien va en la grilla: un marcador que empieza en cuadro y dura 1,013s termina
     * entre cuadros, que es la mitad del mismo defecto. */
    const q = await cuantizarAlFrame(sequence, aTick(params.duracion));
    dichos.push("rango: " + q.dicho);
    pedidos.push(["duración", () => m.createSetDurationAction(q.tick), "duracion", aSegundos(q.tick)]);
  }
  if (typeof params.color === "number") {
    pedidos.push(["color", () => m.createSetColorByIndexAction(params.color), "color", params.color]);
  }
  if (!pedidos.length) throw new Error("No se pidió ningún cambio: pasá `segundos`, `duracion` o `color`.");

  const corridas = [];
  /* Los Cmd+Z son las transacciones que CORRIERON, no los cambios pedidos: uno que tiró no dejó nada
     en el historial, y contarlo hacía apretar un Cmd+Z de más, que deshace lo último del editor
     (auditoría 2026-10-17, `tandas#12`). */
  let corrieron = 0;
  for (const [comoSeLlama, fabrica] of pedidos) {
    let ok = false;
    try {
      project.lockedAccess(() => {
        ok = transaccion(project, (a) => { a.addAction(fabrica()); }, "editar marcador: " + comoSeLlama);
      });
    } catch (e) { corridas.push(`${comoSeLlama}: tiró ${(e && e.message) || e}`); continue; }
    if (ok) corrieron++;
    corridas.push(`${comoSeLlama}: transacción ${ok}`);
  }

  /* EL VEREDICTO, releyendo. `executeTransaction` devolviendo true no prueba que el valor entro:
   * es el modo de fallar nº1 de este archivo. */
  const despues = await foto(m);
  const mal = [];
  for (const [comoSeLlama, , campo, valor] of pedidos) {
    const real = despues[campo];
    if (real === null) { mal.push(`${comoSeLlama}: no se pudo releer`); continue; }
    const tol = campo === "color" ? 0.5 : 0.021;
    if (Math.abs(real - valor) > tol) mal.push(`${comoSeLlama}: se pidió ${valor} y quedó ${real}`);
  }

  return {
    resumen:
      `Marcador ${cual} de ${objetivo.dondeEsta}: ` +
      `${antes.segundos}s +${antes.duracion} color ${antes.color}  →  ` +
      `${despues.segundos}s +${despues.duracion} color ${despues.color}` +
      (dichos.length ? ` · ${dichos.join(" · ")}` : "") +
      (mal.length ? ` · NO QUEDÓ COMO SE PIDIÓ: ${mal.join("; ")}` : "") +
      (corrieron
        ? ` · ${corrieron} transacción(es), o sea ${corrieron} Cmd+Z` +
          (corrieron < pedidos.length ? ` (se pidieron ${pedidos.length} cambios y no todos corrieron)` : "")
        : " · no corrió ninguna transacción: no hay Cmd+Z que hacer"),
    transacciones: corrieron,
    antes: antes,
    despues: despues,
    cambios: corridas,
    problemas: mal,
    enClip: objetivo.esClip,
    donde: objetivo.dondeEsta
  };
}

/**
 * A QUIEN se le ponen o quitan los marcadores: la secuencia, o un CLIP.
 *
 * Estaba escrito adentro de `desmarcar` y ahora lo comparten los tres verbos, porque dejarlo en
 * uno solo era justamente el pendiente: `desmarcar` sabia direccionar un clip, `marcar` no, y
 * `marcadores` tampoco — asi que un marcador de clip se podia borrar pero no crear ni leer.
 *
 * EL SUJETO ES EL MEDIO, no el TrackItem. `Markers.getMarkers(trackItem)` contesta "Invalid
 * parameter." —tipos bien, valor mal— y los marcadores que crea la deteccion de escenas viven en
 * el ClipProjectItem. Consecuencia que hay que saber al usarlo: **son del MATERIAL, asi que se ven
 * en toda instancia de ese medio**, no solo en el clip que se apunto. Para una grilla de beats
 * sobre una pista de musica eso es exactamente lo que se quiere —sobreviven a mover el audio— y
 * para otras cosas puede sorprender, por eso los verbos lo dicen en el resumen.
 *
 * Se prueban los dos candidatos y se informa cual contesto: "marcador de clip" en esta API puede
 * significar cualquiera de los dos y no esta documentado.
 */
async function sujetoDeMarcadores(sequence, params) {
  if (!params.clip && params.pista === undefined) {
    return { sujeto: sequence, dondeEsta: `la secuencia "${sequence.name}"`, esClip: false };
  }
  const donde = await ubicarClip(sequence, {
    nombre: params.clip || params.nombre, pista: params.pista, indice: params.indice
  });
  const candidatos = [];
  try {
    const ci = ppro.ClipProjectItem.cast(await donde.clip.getProjectItem());
    if (ci) candidatos.push([`el medio de "${donde.nombre}"`, ci]);
  } catch (e) { /* sigue con el TrackItem */ }
  candidatos.push([`el clip "${donde.nombre}" (${donde.pista})`, donde.clip]);
  const porQue = [];
  for (const [comoSeLlama, cand] of candidatos) {
    try {
      const c = await ppro.Markers.getMarkers(cand);
      const l = await c.getMarkers();
      if (l) return { sujeto: cand, dondeEsta: comoSeLlama, esClip: true, clip: donde };
    } catch (e) { porQue.push(comoSeLlama + ": " + (e && e.message ? e.message : e)); }
  }
  throw new Error(`No se pudo leer los marcadores de "${donde.nombre}". ${porQue.join(" | ")}.`);
}

async function desmarcar(params) {
  const { project, sequence } = await getProyectoYSecuencia();

  /*
   * SOBRE LA SECUENCIA O SOBRE UN CLIP.
   *
   * Sin esto sólo se podían sacar los de la secuencia, y `cortesDeEscena` en modo
   * `marcar` crea marcadores de CLIP: un verbo que los pone sin forma de sacarlos
   * es una trampa, no una función. Peor, el resumen de ese verbo decía "se sacan
   * con premiere_desmarcar" — una promesa que no se había verificado.
   *
   * Por defecto sigue siendo la secuencia, así que nada de lo que ya funcionaba
   * cambia de comportamiento.
   */
  const { sujeto, dondeEsta } = await sujetoDeMarcadores(sequence, params);
  const col = await ppro.Markers.getMarkers(sujeto);
  const lista = await col.getMarkers();

  const q = norm(params.nombre || "").toLowerCase();
  const objetivos = [];
  const vistos = [];
  for (let i = 0; i < lista.length; i++) {
    const n = String(await lista[i].getName());
    vistos.push(n);
    if (params.todos || (q && norm(n).toLowerCase().indexOf(q) !== -1)) objetivos.push(lista[i]);
  }
  if (!objetivos.length) {
    throw new Error(
      `No hay marcadores en ${dondeEsta} que coincidan con "${params.nombre}". ` +
      `Hay ${vistos.length}: ${vistos.slice(0, 25).join(", ") || "ninguno"}${vistos.length > 25 ? "…" : ""}.`
    );
  }

  project.lockedAccess(() => {
    transaccion(project, (a) => {
      for (let i = 0; i < objetivos.length; i++) a.addAction(col.createRemoveMarkerAction(objetivos[i]));
    }, "sacar marcadores");
  });

  /*
   * SE RECUENTA SOBRE `sujeto`, NO SOBRE `sequence`.
   *
   * Decía `getMarkers(sequence)` clavado, así que sacando los marcadores de un
   * MEDIO comparaba `lista.length` —los del medio— contra los de la SECUENCIA:
   * dos poblaciones distintas. Un clip con 3 marcadores en una secuencia que
   * tiene 10 informaba "3 → 10 marcadores · NO SE SACÓ NINGUNO" sobre un borrado
   * que SÍ ocurrió, y devolvía `sacados: -7`. El número negativo es la firma.
   *
   * Es el contador ciego de `cortesDeEscena` en un verbo DESTRUCTIVO, y es el
   * peor lugar: un falso "no saqué nada" invita a repetir la operación. El
   * comentario de acá abajo prueba que el sujeto equivocado ya se había
   * arreglado en el NOMBRE y nadie miró el CONTEO — una regla aplicada a medias
   * adentro del mismo verbo.
   */
  const quedan = (await (await ppro.Markers.getMarkers(sujeto)).getMarkers()).length;
  return {
    resumen:
      // Nombra el sujeto REAL. Decía `sequence.name` siempre, así que limpiando los
      // marcadores de un medio informaba "en HORIZONTAL FHD" — el lugar equivocado
      // en un verbo destructivo, que es el peor lugar para un informe impreciso.
      `${lista.length} → ${quedan} marcadores en ${dondeEsta}` +
      ` (se apuntó a ${objetivos.length})` +
      (quedan < lista.length ? "" : " · NO SE SACÓ NINGUNO"),
    sujeto: dondeEsta,
    sacados: lista.length - quedan,
    quedan: quedan
  };
}

/**
 * Revisa la secuencia entera y devuelve lo que quedó MAL. Solo lee.
 *
 * Por qué existe: cada verbo se verifica a sí mismo, pero nadie verifica el
 * resultado COMBINADO de una tanda. Y la verificación simétrica se confirma
 * sola — que un verbo diga "reparado" no prueba que la secuencia esté sana.
 * Este es el chequeo de afuera, y es el que encontró los tres huecos de un
 * frame en el audio del M4 que ningún verbo había informado.
 *
 * Los cuatro chequeos son inequívocos a propósito: nada de heurísticas que
 * llenen de falsos positivos. Cada uno corresponde a un daño que ya pasó.
 */
/*
 * La "firma" de Motion de un clip: escala, posición y si está animado.
 *
 * Sirve para decidir si un corte tiene razón de ser. Un corte donde los dos
 * lados quedan con distinto Motion es DELIBERADO —así se hace la alternancia de
 * escalas del curso— y unirlo destruiría el escalado. Sin esto, `revisar`
 * marcaba 34 juntas "removibles" en un módulo y ninguna lo era.
 *
 * Devuelve null si no se pudo leer, y ahí el que llama decide no opinar.
 */
async function firmaMotion(project, clip) {
  try {
    const motion = await getComponente(clip, "Motion");
    if (!motion) return null;
    const cual = getParametro(project, motion, "Scale") ? "Scale" : "Scale Height";
    const pEsc = getParametro(project, motion, cual);
    const pPos = getParametro(project, motion, "Position");
    if (!pEsc && !pPos) return null;
    const enIn = await clip.getInPoint();
    const esc = pEsc ? aNumero(await valorEnTiempo(project, pEsc, enIn)) : null;
    const pos = pPos ? aPunto(await valorEnTiempo(project, pPos, enIn)) : null;
    const kf = (pEsc ? contarKeyframes(project, pEsc) : 0) + (pPos ? contarKeyframes(project, pPos) : 0);
    return [
      esc === null ? "?" : Number(esc).toFixed(2),
      pos ? Number(pos.x).toFixed(4) + "," + Number(pos.y).toFixed(4) : "?",
      "kf" + kf
    ].join("|");
  } catch (e) { return null; }
}

async function revisar(params) {
  const { project, sequence } = await getProyectoYSecuencia();

  /*
   * `getTimebase()` son los TICKS POR FRAME. Medido el 2026-08-16 arreglando los
   * huecos de `cortar`: la aritmética entera con este número cuantiza bien, y
   * `alignToNearestFrame` contesta "Illegal Parameter type".
   *
   * Los huecos se informan en FRAMES y no en milisegundos porque "20ms" no dice
   * nada y "1 frame" sí — y el mismo hueco es 1 frame a 50fps y medio a 25.
   */
  let tpf = null;
  try { tpf = Number(await sequence.getTimebase()); } catch (e) { tpf = null; }
  if (!isFinite(tpf) || tpf <= 0) tpf = null;
  const enFrames = (ticks) => (tpf ? Number((ticks / tpf).toFixed(2)) : null);
  const enSeg = (ticks) => Number((ticks / TICKS_POR_SEGUNDO).toFixed(3));
  const mmss = (ticks) => {
    const s = ticks / TICKS_POR_SEGUNDO;
    return Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
  };

  // Qué cuenta como hueco "chico", es decir sospechoso de ser un corte entre
  // frames y no algo que el usuario dejó a propósito.
  const topeFrames = typeof params.topeFrames === "number" ? params.topeFrames : 2;

  const grupos = [
    { letra: "V", cuantas: await sequence.getVideoTrackCount(), traer: (i) => sequence.getVideoTrack(i) },
    { letra: "A", cuantas: await sequence.getAudioTrackCount(), traer: (i) => sequence.getAudioTrack(i) }
  ];
  const pedido = params.pista ? String(params.pista).toUpperCase() : null;

  const pistas = [];
  const apagadas = [];
  let ceros = 0, solapes = 0, huecosChicos = 0, huecosGrandes = 0, juntas = 0, deliberados = 0, fueraDeOrden = 0;
  let repitenSinMedir = 0;
  const lugaresQueRepiten = new Set();
  // Más de UN cuadro: con uno solo hubo cuatro casos en el mismo módulo, y eran redondeo.
  const umbralRepite = tpf ? tpf * 1.5 : TICKS_POR_SEGUNDO * 0.06;

  for (const g of grupos) {
    for (let t = 0; t < g.cuantas; t++) {
      const etiqueta = g.letra + (t + 1);
      if (pedido && etiqueta !== pedido) continue;
      const track = await g.traer(t);
      if (!track) continue;
      const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      if (!items.length) continue;

      /*
       * `revisar` es el chequeo de AFUERA, y ESTE es literalmente el caso que lo hacia
       * contestar "sin problemas" sobre un render negro: los clips estaban en su lugar,
       * con su duracion, sin huecos ni solapes, y la pista no sacaba imagen.
       * Se lee despues del `continue` a proposito: una pista vacia y apagada no es noticia.
       */
      const apagada = await estadoDeSalida(track);
      if (apagada !== false) apagadas.push(avisoDeSalida(etiqueta, apagada, items.length));

      const l = [];
      for (let i = 0; i < items.length; i++) {
        let entrada = null;
        try { entrada = Number((await items[i].getInPoint()).ticks); } catch (e) { entrada = null; }
        l.push({
          indice: i,
          nombre: String(await items[i].getName()),
          ini: Number((await items[i].getStartTime()).ticks),
          fin: Number((await items[i].getEndTime()).ticks),
          entrada: entrada
        });
      }

      /*
       * FUERA DE ORDEN EN LA LISTA (2026-09-30, un reporte de uso). `getTrackItems` devuelve los clips en el
       * orden de la LISTA de la pista, y Premiere dibuja y exporta suponiendo que es el del tiempo. Un
       * clip que la lista pone después de otro que arranca más tarde no se dibuja ni sale en el export,
       * aunque `clips` lo lea en su lugar: lo dejaba `cortar` hasta ese día —movía la cola desde pasado
       * el final— y lo deja `editar desde` si pasa a un vecino. Medido en el proyecto de prueba; el
       * orden queda guardado en el .prproj, así que reiniciar no lo cura. Se informan los DOS de cada
       * inversión: en uno de los casos medidos el que dejó de verse fue el movido, no el que la lista
       * deja atrás. Se lee de lo que ya se leyó: no cuesta ninguna llamada.
       */
      const fuera = [];
      let mayor = null;
      for (const c of l) {
        if (mayor && c.ini < mayor.ini - 1) {
          fuera.push({ indice: c.indice, en: mmss(c.ini), segundos: enSeg(c.ini), despuesDe: mayor.indice, despuesDeEn: mmss(mayor.ini) });
        }
        if (!mayor || c.ini > mayor.ini) mayor = c;
      }
      l.sort((a, b) => a.ini - b.ini);

      const info = {
        pista: etiqueta, clips: l.length, fueraDeOrden: fuera,
        ceros: [], solapes: [], huecos: [], juntas: [], repiten: [], repitenSinMedir: 0, cortesConMotionDistinto: 0
      };
      // La firma de Motion se lee solo para los candidatos y se cachea: cada
      // clip aparece en dos pares como mucho, y no hace falta para el resto.
      const firmas = {};
      const firmaDe = async (i) => {
        if (!(i in firmas)) firmas[i] = g.letra === "V" ? await firmaMotion(project, items[l[i].indice]) : null;
        return firmas[i];
      };
      // Lo mismo con la velocidad y el medio, que sólo hacen falta para los vecinos del mismo nombre.
      const velocidades = {}, medios = {};
      const velocidadEn = async (i) => {
        if (!(i in velocidades)) velocidades[i] = await velocidadDe(items[l[i].indice]);
        return velocidades[i];
      };
      const medioDe = async (i) => {
        if (!(i in medios)) {
          try {
            const pi = await items[l[i].indice].getProjectItem();
            let ruta = null;
            try { const ci = ppro.ClipProjectItem.cast(pi); ruta = ci ? String(await ci.getMediaFilePath()) : null; } catch (e) { ruta = null; }
            medios[i] = { nombre: String(pi.name), ruta: ruta || null };
          } catch (e) { medios[i] = null; }
        }
        return medios[i];
      };

      for (const c of l) {
        // Duración cero: el residuo del vinculado que recibía un punto de fuente
        // que no era el suyo. Premiere los acepta y no se ven en el timeline.
        if (c.fin - c.ini < 1) info.ceros.push({ en: mmss(c.ini), segundos: enSeg(c.ini), nombre: c.nombre });
      }

      for (let i = 1; i < l.length; i++) {
        const a = l[i - 1], b = l[i];
        const d = b.ini - a.fin;
        /*
         * REPITE MATERIAL (2026-10-07, un reporte de uso). Dos vecinos del mismo medio, pegados o con un hueco
         * chico, que se PISAN EN LA FUENTE: el timeline está limpio y ese tramo sale dos veces. En el módulo
         * de un curso, uno llegaba a 434,88 s del medio y el siguiente arrancaba en 432,00, y la frase sonaba
         * dos veces con `revisar` diciendo "sin solapes": sólo miraba el TIMELINE.
         *
         * Se mide en FUENTE, con lo que ya se leyó. A otra velocidad también desde el 2026-10-20: `getInPoint` va
         * en tiempo de clip —fuente ÷ velocidad, medido con el cuadro al 200% y al 50%, y es lo que ya suponía
         * `relojDelClip`—, así que el tramo de fuente es la entrada y la entrada más la duración, por la velocidad
         * de cada uno. Invertido o sin leer, se cuenta como sin medir, para que un "sin problemas" no lo incluya.
         * Y el medio se confirma por la RUTA, que además deja afuera lo que no tiene tiempo: dos cámaras que
         * numeran igual dejan dos medios con el mismo nombre, y dos pedazos de una misma foto, un título o una
         * capa de ajuste arrancan en el mismo punto sin repetir nada.
         */
        if (d >= -1 && d <= (tpf ? topeFrames * tpf : 1) && a.nombre === b.nombre && a.entrada !== null && b.entrada !== null) {
          const va = await velocidadEn(i - 1), vb = await velocidadEn(i);
          if (!(typeof va === "number" && va > 0 && typeof vb === "number" && vb > 0)) info.repitenSinMedir++;
          else {
            const pisa = Math.min((a.entrada + (a.fin - a.ini)) * va, (b.entrada + (b.fin - b.ini)) * vb) -
              Math.max(a.entrada * va, b.entrada * vb);
            const ma = pisa > umbralRepite ? await medioDe(i - 1) : null, mb = ma ? await medioDe(i) : null;
            if (ma && mb && ma.ruta && ma.ruta === mb.ruta && !ES_IMAGEN_FIJA.test(ma.ruta)) {
              info.repiten.push({ en: mmss(b.ini), segundos: enSeg(b.ini), indices: [a.indice, b.indice],
                                  medio: ma.nombre, segundosRepetidos: enSeg(pisa), frames: enFrames(pisa) });
              lugaresQueRepiten.add(ma.nombre + "\u0000" + Math.round(b.ini / (tpf || 1)));
            }
          }
        }
        if (d < -1) {
          info.solapes.push({ en: mmss(b.ini), segundos: enSeg(b.ini), frames: enFrames(-d) });
        } else if (d > 1) {
          info.huecos.push({ en: mmss(a.fin), segundos: enSeg(a.fin), frames: enFrames(d) });
        } else if (
          // Junta removible: pegados, mismo medio y CONTINUOS en el material —
          // o sea un corte que no corta nada. Es lo que deja una reparación de
          // audio, y se limpia con `unirAudio`.
          a.nombre === b.nombre && a.entrada !== null && b.entrada !== null &&
          Math.abs(a.entrada + (a.fin - a.ini) - b.entrada) < 1 &&
          /* A la MISMA velocidad: las entradas van en tiempo de clip, que sólo es comparable entre dos que corren
             igual, y un corte donde cambia la velocidad es deliberado aunque el material siga (2026-10-20). */
          (await velocidadEn(i - 1)) === (await velocidadEn(i))
        ) {
          /*
           * Pero en VIDEO un corte así puede ser deliberado: la alternancia de
           * escalas parte un clip justo para darle otro Motion a cada mitad, y
           * eso es continuo en el material por definición. Unirlo destruiría el
           * escalado. Así que solo cuenta como removible si los dos lados tienen
           * la MISMA firma de Motion.
           *
           * Si no se pudo leer la firma, no se opina: se lo trata como
           * deliberado. Un falso negativo deja una junta sin limpiar; un falso
           * positivo invita a romper el escalado.
           */
          let removible = true;
          if (g.letra === "V") {
            const fa = await firmaDe(i - 1), fb = await firmaDe(i);
            removible = fa !== null && fb !== null && fa === fb;
          }
          if (removible) info.juntas.push({ en: mmss(b.ini), segundos: enSeg(b.ini), nombre: b.nombre });
          else info.cortesConMotionDistinto++;
        }
      }

      const chicos = info.huecos.filter((h) => h.frames !== null && h.frames <= topeFrames);
      info.huecosChicos = chicos.length;
      info.huecosGrandes = info.huecos.length - chicos.length;
      fueraDeOrden += fuera.length;
      ceros += info.ceros.length;
      solapes += info.solapes.length;
      repitenSinMedir += info.repitenSinMedir;
      huecosChicos += chicos.length;
      huecosGrandes += info.huecosGrandes;
      juntas += info.juntas.length;
      deliberados += info.cortesConMotionDistinto;
      pistas.push(info);
    }
  }

  const partes = [];
  /*
   * Va PRIMERO, antes que los ceros y los solapes, porque una pista sin salida INVALIDA
   * todo lo demas que este verbo pueda informar: los clips pueden estar perfectos y no
   * verse. Y porque mientras esto no estuviera en `partes`, `revisar` imprimia
   * "sin problemas" — que es el fallo que esta seccion existe para que no vuelva.
   */
  if (apagadas.length) partes.push(`${apagadas.length} pista(s) SIN SALIDA: ${apagadas.join(" · ")}`);
  /* También antes que el resto, por lo mismo que las pistas sin salida: esos clips pueden estar
     perfectos y no verse, ni en el visor ni en el export. */
  if (fueraDeOrden) {
    partes.push(`${fueraDeOrden} clip(s) FUERA DE ORDEN en la lista de su pista: Premiere puede NO DIBUJARLOS NI ` +
      `EXPORTARLOS aunque \`clips\` los lea en su lugar —mirá cada uno con \`frame\`, y moverlo a mano en Premiere ` +
      `lo reordena—`);
  }
  if (ceros) partes.push(`${ceros} clip(s) de DURACIÓN CERO`);
  if (solapes) partes.push(`${solapes} solape(s)`);
  /* Por LUGAR y no por par: el video y cada pista de su audio son un par cada uno, y es una sola repetición. */
  if (lugaresQueRepiten.size) {
    partes.push(`${lugaresQueRepiten.size} lugar(es) que REPITEN MATERIAL: dos vecinos del mismo medio se pisan en la ` +
      `fuente y ese tramo sale dos veces`);
  }
  if (huecosChicos) partes.push(`${huecosChicos} hueco(s) de hasta ${topeFrames} frame(s)`);
  if (juntas) partes.push(`${juntas} junta(s) removible(s)`);

  const detalle = pistas
    .filter((p) => p.fueraDeOrden.length || p.ceros.length || p.solapes.length || p.repiten.length || p.huecosChicos || p.juntas.length)
    .map((p) => {
      const q = [];
      if (p.fueraDeOrden.length) {
        q.push(`FUERA DE ORDEN: ${p.fueraDeOrden.slice(0, 6).map((x) => `[${x.indice}] ${x.en} (la lista lo pone después de [${x.despuesDe}] ${x.despuesDeEn})`).join(", ")}` +
          (p.fueraDeOrden.length > 6 ? ` y ${p.fueraDeOrden.length - 6} más` : ""));
      }
      if (p.ceros.length) q.push(`CERO en ${p.ceros.map((x) => x.en).join(", ")}`);
      if (p.solapes.length) q.push(`solapes en ${p.solapes.map((x) => `${x.en} (${x.frames}f)`).join(", ")}`);
      if (p.repiten.length) {
        q.push(`REPITE MATERIAL en ${p.repiten.slice(0, 6).map((x) => `[${x.indices.join("]/[")}] ${x.en} (${x.segundosRepetidos} s de ${x.medio})`).join(", ")}` +
          (p.repiten.length > 6 ? ` y ${p.repiten.length - 6} más` : ""));
      }
      const chicos = p.huecos.filter((h) => h.frames !== null && h.frames <= topeFrames);
      if (chicos.length) q.push(`huecos en ${chicos.map((x) => `${x.en} (${x.frames}f)`).join(", ")}`);
      if (p.juntas.length) q.push(`${p.juntas.length} junta(s) en ${p.juntas.slice(0, 6).map((x) => x.en).join(", ")}`);
      return `${p.pista}: ${q.join(" · ")}`;
    });

  return {
    resumen:
      `"${sequence.name}"${pedido ? ` (solo ${pedido})` : ""}: ` +
      (partes.length ? `${partes.join(" · ")}` : "sin problemas") +
      ` · ${pistas.length} pista(s) con contenido, ${pistas.reduce((n, p) => n + p.clips, 0)} clips` +
      (huecosGrandes ? ` · ${huecosGrandes} hueco(s) grande(s), probablemente a propósito` : "") +
      (deliberados ? ` · ${deliberados} corte(s) de video continuos pero con distinto Motion: son deliberados, NO unir` : "") +
      (repitenSinMedir ? ` · ${repitenSinMedir} par(es) de vecinos con el mismo nombre INVERTIDOS o sin poder leer su velocidad: ` +
        "si repiten material NO se midió" : "") +
      (tpf === null ? " · OJO: no se pudo leer el timebase, los huecos van sin medir en frames" : "") +
      (detalle.length ? `\n  ${detalle.join("\n  ")}` : ""),
    secuencia: sequence.name,
    ticksPorFrame: tpf,
    topeFrames: topeFrames,
    pistasApagadas: apagadas,
    fueraDeOrden: fueraDeOrden,
    ceros: ceros, solapes: solapes,
    repitenMaterial: lugaresQueRepiten.size, repitenSinMedir: repitenSinMedir,
    huecosChicos: huecosChicos, huecosGrandes: huecosGrandes,
    juntasRemovibles: juntas,
    cortesDeliberados: deliberados,
    pistas: pistas
  };
}

/**
 * Inyecta una transcripción hecha AFUERA de Premiere en un medio del panel.
 *
 * `ppro.Transcript` expone `importFromJSON` —el inverso de `exportToJSON`— así
 * que una transcripción de Whisper puede quedar visible en el panel Text, con
 * búsqueda de palabras y salto del playhead. El JSON se arma con
 * `herramientas/audio.js`, que ya lo emite en este esquema.
 *
 * ESTADO AL 2026-08-18: NO IMPORTA. El espacio está cerrado, no es falta de
 * ideas. `TextSegments` reflejado no tiene fábrica ni constructor —sólo los dos
 * JSON, sin propiedades de instancia— y no existe una clase `TextSegment`, así
 * que la única entrada posible es un string. El esquema no es la sospecha: lo
 * emite `herramientas/audio.js` copiado de un export real de Premiere, y
 * `TextSegments.exportToJSON` sobre el parseado igual devuelve vacío.
 *
 * Y el MCP de terceros que dice tenerlo (leancoderkavy, `import_transcript_uxp`)
 * usa EXACTAMENTE la combinación que acá se midió como fallida
 * —`Transcript.importFromJSON` + `createImportTextSegmentsAction`— y su propio
 * manifiesto dice `liveHostVerificationStatus: "not_run"`: nunca lo corrieron
 * contra Premiere. Su dispatcher igual informa `verified` con la sola condición
 * de que la transacción devuelva true, que es el modo de fallar nº1 de
 * CLAUDE.md. No hay nada que copiarles.
 *
 * LA CAUSA ESTÁ IDENTIFICADA (2026-08-18): `Transcript.importFromJSON` devuelve
 * un CASCARÓN. El `TextSegments` no tiene una sola propiedad propia y su puntero
 * interno es null: `TextSegments.exportToJSON(segs)` contesta "A nullptr was
 * dereferenced.".
 *
 * Probado con el JSON que PREMIERE MISMO exportó de un clip transcripto por
 * Adobe, así que el esquema es idéntico y el GUID del speaker es real — eso mató
 * la última hipótesis, que era el `00000000-…-0001` inventado por `audio.js`.
 *
 * Es un bug de la API, no nuestro, y explica los dos síntomas: la acción dice
 * "Invalid parameter." porque el valor envuelve null, y con los argumentos al
 * revés committea `true` sobre la nada.
 *
 * NO llamar `TextSegments.exportToJSON` sobre un parseado fuera de este
 * diagnóstico: dereferencia un nullptr, la misma familia del `getKeyframePtr`
 * que tiró Premiere con SIGBUS.
 *
 * Mientras siga así, el camino que SÍ funciona es el SRT de `audio.js` por
 * `File > Import`: entra como pista de subtítulos, que no es una transcripción
 * pero da el texto en el timeline.
 *
 * La firma no está documentada y la aridad de esta API miente, así que se
 * enumeran las formas plausibles. Y la prueba de cuál sirvió NO es que la llamada
 * no tire: es que `hasTranscript` pase de false a true y que lo que se relee
 * tenga la misma cantidad de palabras que lo que se mandó.
 */
async function importarTranscripcion(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  if (!params.medio) throw new Error("Falta `medio`: el nombre del medio del panel de proyecto.");
  if (!params.json && !params.desdeMedio) throw new Error("Falta `json` (o `desdeMedio` para copiar el de otro medio).");

  /*
   * `desdeMedio` toma el JSON que Premiere EXPORTÓ de otro medio, en vez del que
   * armamos nosotros. Sirve para aislar dos variables que se confunden: si esto
   * tampoco importa, el problema es el mecanismo o el destino; si esto importa y
   * el nuestro no, el problema es nuestro JSON.
   */
  if (params.desdeMedio) {
    const otro = await buscarMedio(project, params.desdeMedio);
    if (!otro) throw new Error(`No se encontró el medio "${params.desdeMedio}" para copiarle la transcripción.`);
    const otroClip = ppro.ClipProjectItem.cast(otro);
    const crudo = await ppro.Transcript.exportToJSON(otroClip);
    params.json = typeof crudo === "string" ? crudo : JSON.stringify(crudo);
  }
  const datos = typeof params.json === "string" ? JSON.parse(params.json) : params.json;
  const texto = JSON.stringify(datos);
  const cuantasMandadas = (datos.segments || []).reduce((n, s) => n + (s.words || []).length, 0);
  if (!cuantasMandadas) throw new Error("El JSON no trae palabras: se esperan `segments[].words[]`.");

  const encontrado = await buscarMedio(project, params.medio);
  if (!encontrado) throw new Error(`No se encontró el medio "${params.medio}" en el panel de proyecto.`);
  let clipItem = null;
  try { clipItem = ppro.ClipProjectItem.cast(encontrado); } catch (e) { clipItem = null; }
  if (!clipItem) throw new Error(`No se pudo castear "${String(encontrado.name)}" a ClipProjectItem.`);

  let antes = null;
  try { antes = !!(await ppro.Transcript.hasTranscript(clipItem)); } catch (e) { antes = null; }

  /*
   * Las formas plausibles, y el orden importa poco porque se prueban todas hasta
   * que UNA deje la transcripción puesta.
   *
   * Medido en la primera vuelta: `(clipItem, string)`, `(clipItem, objeto)` y
   * `(clipItem)` contestan "Illegal Parameter type", y `(string, clipItem)` no
   * tira pero tampoco importa nada. Así que el contenido del JSON no es lo que
   * espera — de ahí las variantes con RUTA y la vía transaccional de
   * `createImportTextSegmentsAction`, que existe y reporta aridad 2.
   */
  const ruta = params.ruta ? String(params.ruta) : null;

  /*
   * HAY DOS `importFromJSON`, y ahí estuvo el error durante trece intentos:
   * `Transcript.importFromJSON` y `TextSegments.importFromJSON`. Se venía
   * llamando al de `Transcript`, que devuelve un objeto que
   * `createImportTextSegmentsAction` rechaza con "Invalid parameter." — tipos
   * bien, valor mal, o sea el objeto de la fábrica equivocada.
   */
  const conSegments = (fabrica, orden) => () => {
    const segs = fabrica();
    if (!segs) throw new Error("no devolvió TextSegments");
    let ok = false;
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => {
        a.addAction(orden === "clipPrimero"
          ? ppro.Transcript.createImportTextSegmentsAction(clipItem, segs)
          : ppro.Transcript.createImportTextSegmentsAction(segs, clipItem));
      }, "importar la transcripción");
    });
    if (!ok) throw new Error("executeTransaction devolvió false");
    return ok;
  };

  /*
   * `TextSegments.importFromJSON(json)` contesta "Not Enough Parameters": quiere
   * un segundo argumento y no se sabe cuál. Se prueban los candidatos razonables
   * y se mira qué devuelve cada uno.
   */
  const segundos = [
    ["clipItem", () => clipItem],
    ["idioma", () => String(datos.language || "es-es")],
    ["secuencia", () => sequence],
    ["speakers", () => datos.speakers],
    ["null", () => null]
  ];
  const formas = [];

  /*
   * EL DIAGNÓSTICO DECISIVO, antes de seguir probando firmas.
   *
   * La documentación confirma `createImportTextSegmentsAction(textSegments,
   * clipProjectItem)`, que es la forma que committea y no hace nada. Así que la
   * pregunta ya no es la firma: es si el `TextSegments` que devuelve el parser
   * está POBLADO. `TextSegments.exportToJSON` existe y es el único modo de
   * mirarlo — el objeto no expone ninguna propiedad.
   *
   * Vacío ⇒ el JSON tiene la forma mal. Poblado ⇒ la acción de Premiere no
   * aplica, y no hay nada que hacer del lado del bridge.
   */
  /*
   * OJO CON LEER ESTE DIAGNÓSTICO. La primera versión sobreescribía el nombre de
   * la vía en cada vuelta, así que si las dos lecturas tiraban se perdía el primer
   * error y quedaba `leido` sin asignar — y lo informaba como
   * "devolvió 4 caracteres: null", que parece la medición del TextSegments y es
   * `JSON.stringify(null)` de una variable vacía. Es el modo de fallar nº1 del
   * repo cometido adentro del código que venía a evitarlo. Ahora distingue
   * "leyó null" de "no se pudo leer" y guarda TODAS las vías.
   */
  formas.push(["DIAGNÓSTICO: ¿el TextSegments quedó poblado?", async () => {
    const segs = ppro.Transcript.importFromJSON(texto);
    const vias = [];
    let leido, huboLectura = false;
    for (const [nombre, fn] of [
      ["TextSegments.exportToJSON(segs)", () => ppro.TextSegments.exportToJSON(segs)],
      ["Transcript.exportToJSON(segs)", () => ppro.Transcript.exportToJSON(segs)],
      ["segs.exportToJSON()", () => segs.exportToJSON()]
    ]) {
      try { leido = await fn(); huboLectura = true; vias.push(nombre + " → LEYÓ"); break; }
      catch (e) { vias.push(nombre + " tiró: " + (e && e.message ? e.message : e)); }
    }
    const txt = typeof leido === "string" ? leido : JSON.stringify(leido);
    throw new Error(
      "DIAGNÓSTICO (no es un fallo de importación): " +
      (huboLectura
        ? `el TextSegments SE PUDO LEER y devolvió ${txt === undefined ? "undefined" : (txt || "").length + " caracteres"} · arranca con: ${String(txt).slice(0, 300)}`
        : "NINGUNA vía pudo leer el TextSegments, así que NO se sabe si está poblado") +
      ` · vías: ${vias.join(" | ")} · lo que devolvió importFromJSON: ${describir(segs)}`
    );
  }]);

  /*
   * El orden INVERSO en `TextSegments`, que es lo que el patrón de errores
   * sugiere: con un argumento dice "Not Enough Parameters" y con dos dice
   * "Illegal Parameter type", así que el string tampoco va primero ahí. Si el
   * destino va primero, este es el parser de verdad.
   */
  for (const [comoSeLlama, dame] of [["clipItem", () => clipItem], ["secuencia", () => sequence]]) {
    formas.push([`TextSegments.importFromJSON(${comoSeLlama}, json) SOLO`,
      () => ppro.TextSegments.importFromJSON(dame(), texto)]);
    formas.push([`TextSegments.importFromJSON(${comoSeLlama}, json) → (clipItem, segs)`,
      conSegments(() => ppro.TextSegments.importFromJSON(dame(), texto), "clipPrimero")]);
    formas.push([`TextSegments.importFromJSON(${comoSeLlama}, objeto) SOLO`,
      () => ppro.TextSegments.importFromJSON(dame(), datos)]);
  }

  for (const [comoSeLlama, dame] of segundos) {
    formas.push([`TextSegments.importFromJSON(json, ${comoSeLlama}) SOLO`,
      () => ppro.TextSegments.importFromJSON(texto, dame())]);
    formas.push([`TextSegments.importFromJSON(json, ${comoSeLlama}) → (clipItem, segs)`,
      conSegments(() => ppro.TextSegments.importFromJSON(texto, dame()), "clipPrimero")]);
  }

  /*
   * Y la otra mitad de la duda: quizá el "Invalid parameter." se queja del PRIMER
   * argumento y no del TextSegments. El Import del panel opera sobre secuencia o
   * sobre clip, así que la acción puede querer una secuencia.
   */
  formas.push([`Transcript.importFromJSON → createImportTextSegmentsAction(SECUENCIA, segs)`, () => {
    const segs = ppro.Transcript.importFromJSON(texto);
    let ok = false;
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => {
        a.addAction(ppro.Transcript.createImportTextSegmentsAction(sequence, segs));
      }, "importar la transcripción");
    });
    if (!ok) throw new Error("executeTransaction devolvió false");
    return ok;
  }]);

  formas.push(
    /*
     * La cadena que se creía correcta, y el nombre del método engaña.
     *
     * `importFromJSON` no importa nada: es un PARSER. Recibe el JSON como string
     * —y sólo como string: pasarle una ruta contesta "Failed to parse input
     * string into JSON", que es lo que delató el argumento— y devuelve un objeto
     * `TextSegments`. Eso se descubrió mirando lo que la llamada DEVUELVE, porque
     * no tiraba error y tampoco hacía nada.
     *
     * El que importa de verdad es `createImportTextSegmentsAction(clipItem,
     * TextSegments)` dentro de una transacción. Pasarle el array de segmentos
     * crudo contesta "Illegal Parameter type": quiere el objeto, no los datos.
     */
    ["importFromJSON(json) → createImportTextSegmentsAction(clipItem, TextSegments)", () => {
      const segs = ppro.Transcript.importFromJSON(texto);
      if (!segs) throw new Error("importFromJSON no devolvió TextSegments");
      let ok = false;
      project.lockedAccess(() => {
        ok = transaccion(project, (a) => {
          a.addAction(ppro.Transcript.createImportTextSegmentsAction(clipItem, segs));
        }, "importar la transcripción");
      });
      if (!ok) throw new Error("executeTransaction devolvió false");
      return ok;
    }],
    ["TextSegments.importFromJSON(json) SOLO, para ver qué devuelve", () => ppro.TextSegments.importFromJSON(texto)],
    ["idem con los argumentos al revés", () => {
      const segs = ppro.Transcript.importFromJSON(texto);
      let ok = false;
      project.lockedAccess(() => {
        ok = transaccion(project, (a) => {
          a.addAction(ppro.Transcript.createImportTextSegmentsAction(segs, clipItem));
        }, "importar la transcripción");
      });
      if (!ok) throw new Error("executeTransaction devolvió false");
      return ok;
    }],
    ["(clipItem, string)", () => ppro.Transcript.importFromJSON(clipItem, texto)],
    ["(clipItem, objeto)", () => ppro.Transcript.importFromJSON(clipItem, datos)],
    ["(string, clipItem)", () => ppro.Transcript.importFromJSON(texto, clipItem)],
    ["(clipItem)", () => ppro.Transcript.importFromJSON(clipItem)],
    ["(projectItem sin castear, string)", () => ppro.Transcript.importFromJSON(encontrado, texto)]
  );
  if (ruta) {
    formas.push(
      ["(clipItem, RUTA)", () => ppro.Transcript.importFromJSON(clipItem, ruta)],
      ["(RUTA, clipItem)", () => ppro.Transcript.importFromJSON(ruta, clipItem)],
      ["(RUTA)", () => ppro.Transcript.importFromJSON(ruta)]
    );
  }
  // Dentro de lockedAccess: varios métodos de esta API solo andan ahí.
  formas.push(["(SOLO el json)", () => ppro.Transcript.importFromJSON(texto)]);
  formas.push(["(clipItem, string) dentro de lockedAccess", () => {
    let r = null;
    project.lockedAccess(() => { r = ppro.Transcript.importFromJSON(clipItem, texto); });
    return r;
  }]);
  // Y la vía transaccional, que es el patrón normal para escribir en esta API.
  formas.push(["createImportTextSegmentsAction(clipItem, segments) en transacción", () => {
    let ok = false;
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => {
        a.addAction(ppro.Transcript.createImportTextSegmentsAction(clipItem, datos.segments));
      }, "importar la transcripción");
    });
    if (!ok) throw new Error("executeTransaction devolvió false");
    return ok;
  }]);
  formas.push(["createImportTextSegmentsAction(clipItem, JSON entero) en transacción", () => {
    let ok = false;
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => {
        a.addAction(ppro.Transcript.createImportTextSegmentsAction(clipItem, datos));
      }, "importar la transcripción");
    });
    if (!ok) throw new Error("executeTransaction devolvió false");
    return ok;
  }]);

  /*
   * Y se MIRA lo que devuelve cada forma, no sólo si tiró.
   *
   * Medido: con el JSON como primer argumento la llamada NO tira —el error
   * "Failed to parse input string into JSON" al pasarle una ruta prueba que el
   * primer argumento es el contenido— pero tampoco importa nada. Así que lo que
   * devuelve es la pista que falta: si es una Action, hay que meterla en una
   * transacción, que es el patrón del resto de esta API.
   */
  const describir = (v) => {
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    const t = typeof v;
    if (t !== "object") return `${t} ${String(v).slice(0, 60)}`;
    let ctor = "?";
    try { ctor = v.constructor && v.constructor.name ? v.constructor.name : "sin constructor"; } catch (e) { ctor = "?"; }
    let claves = [];
    try { claves = Object.getOwnPropertyNames(v).slice(0, 12); } catch (e) { claves = []; }
    let proto = [];
    try { proto = Object.getOwnPropertyNames(Object.getPrototypeOf(v) || {}).slice(0, 14); } catch (e) { proto = []; }
    return `objeto ${ctor} · propias [${claves.join(", ")}] · proto [${proto.join(", ")}]`;
  };

  const intentos = [];
  const devoluciones = [];
  let via = null, cuantasQuedaron = null;

  /*
   * ESPACIADAS 1,2s, y no es prolijidad: una decena de estas formas committea una
   * transacción, y encadenar transacciones tira Premiere con SIGSEGV — medido,
   * 200ms lo tira y 1200ms no (ver CLAUDE.md). Este bucle es el peor caso posible
   * del patrón: ~10 transacciones en menos de un segundo. La sonda tarda medio
   * minuto y no se cae, que es el intercambio correcto para algo que corre una vez.
   */
  const esperar = (ms) => new Promise((res) => setTimeout(res, ms));
  let primera = true;
  /*
   * POR DEFECTO corre SÓLO el diagnóstico, que lee y no committea. Barrer las 30
   * formas cuesta ~10 transacciones sobre el proyecto abierto y 36 segundos —más
   * que el timeout de 30s del transporte, así que la respuesta queda huérfana en
   * `intercambio/`— y ya no hay hipótesis que probar: el parser devuelve null.
   * Con `todasLasFormas: true` se barre igual, si algún día cambia la API.
   */
  const aProbar = params.todasLasFormas === true ? formas : formas.slice(0, 1);
  for (const [nombre, fn] of aProbar) {
    if (!primera) await esperar(1200);
    primera = false;
    let devuelto;
    try { devuelto = await fn(); } catch (e) { intentos.push(`${nombre}: ${e && e.message ? e.message : e}`); continue; }
    devoluciones.push(`${nombre} → ${describir(devuelto)}`);
    let hay = false, n = 0;
    try {
      hay = !!(await ppro.Transcript.hasTranscript(clipItem));
      if (hay) {
        const crudo = await ppro.Transcript.exportToJSON(clipItem);
        const leido = typeof crudo === "string" ? JSON.parse(crudo) : crudo;
        n = (leido.segments || []).reduce((a, s) => a + (s.words || []).length, 0);
      }
    } catch (e) { intentos.push(`${nombre}: no tiró, pero releer falló: ${e && e.message ? e.message : e}`); continue; }
    if (!hay) { intentos.push(`${nombre}: no tiró y sigue sin transcripción`); continue; }
    if (Math.abs(n - cuantasMandadas) > Math.max(2, cuantasMandadas * 0.02)) {
      intentos.push(`${nombre}: quedó con ${n} palabras y se mandaron ${cuantasMandadas}`);
      continue;
    }
    via = nombre; cuantasQuedaron = n;
    break;
  }

  if (!via) {
    throw new Error(
      `No se pudo importar la transcripción a "${String(encontrado.name)}". ` +
      `Intentos: ${intentos.join(" | ")}.` +
      (devoluciones.length ? ` DEVOLVIERON: ${devoluciones.join(" | ")}.` : "")
    );
  }

  return {
    resumen:
      `Transcripción importada a "${String(encontrado.name)}": ` +
      `tenía ${antes === null ? "?" : antes ? "una" : "ninguna"} → ahora ${cuantasQuedaron} palabras ` +
      `(se mandaron ${cuantasMandadas}) · vía ${via}` +
      (intentos.length ? ` · formas que no sirvieron: ${intentos.length}` : "") +
      " · MIRALO en el panel Text de Premiere: eso es la verificación de verdad",
    medio: String(encontrado.name),
    teniaAntes: antes,
    palabrasMandadas: cuantasMandadas,
    palabrasQuedaron: cuantasQuedaron,
    via: via,
    intentos: intentos
  };
}

/**
 * Importa archivos al panel de proyecto.
 *
 * `Project.importFiles` existía desde siempre y ningún verbo lo usaba, así que
 * desde el bridge no se podía arrancar un trabajo: había que importar a mano
 * antes de que el bridge sirviera para algo.
 *
 * NO necesita secuencia activa, y eso es el punto: en un proyecto recién creado
 * esto es lo primero que se hace.
 *
 * Devuelve cuántos medios había antes y después, y CUÁLES entraron — no un
 * booleano. Si un archivo no se pudo importar, el conteo lo delata.
 */
async function importar(params) {
  const project = await getProyecto();

  let rutas = params.archivos;
  if (typeof rutas === "string") rutas = [rutas];
  if (!Array.isArray(rutas) || !rutas.length) {
    throw new Error("Falta `archivos`: una ruta o una lista de rutas absolutas.");
  }

  /*
   * Recorre con `hijosDe` y NO con `getItems()` a secas.
   *
   * Un bin creado con `createBinAction` no contesta `getItems()` directo: hay que
   * castearlo a FolderItem primero, que es exactamente para lo que existe
   * `hijosDe`. Llamándolo a secas el recorrido no entraba a ningún bin, así que
   * apenas los medios pasaron a vivir en bins este verbo quedó CIEGO y empezó a
   * informar "no está ninguno de los pedidos" con los medios ahí.
   *
   * Costó dos diagnósticos equivocados —primero el reintento, después el
   * conteo— porque el síntoma es el mismo y los dos eran defectos reales. La
   * pista que lo resolvió fue que `bins`, que sí usa `hijosDe`, contaba 8 medios
   * en el mismo bin donde éste no veía ninguno.
   */
  /* Nulo-seguro (2026-10-18): la bitácora daba a `importar` por blindado contra un null en la lista de un bin,
     pero este recorrido leía `h.name` a secas —el blindaje del 2026-09-16 pasó por `nombreDeItem` la forma
     `hijos[i].name` y ésta no— (auditoría 2026-10-17). Un null se saltea y se CUENTA. */
  let nulosEnBins = 0;
  const nombresDe = async () => {
    const salida = [];
    nulosEnBins = 0;
    const raiz = await project.getRootItem();
    const pendientes = [raiz];
    while (pendientes.length) {
      const it = pendientes.pop();
      for (const h of (await hijosDe(it)) || []) {
        const n = nombreDeItem(h);
        if (n === null) { nulosEnBins++; continue; }
        salida.push(n);
        if ((await hijosDe(h)) !== null) pendientes.push(h);
      }
    }
    return salida;
  };

  const antes = await nombresDe();

  /*
   * La aridad de `importFiles` no es confiable —como en todo este repo— así que
   * se prueban las formas plausibles. `suppressUI` en true evita que Premiere
   * abra diálogos que colgarían el panel esperando un clic que nadie va a dar.
   */
  const intentos = [];
  let via = null;
  /*
   * OJO con el bin: `getRootItem()` es ASYNC. La primera versión lo pasaba sin
   * `await`, así que `importFiles` recibía una Promise y contestaba "Illegal
   * Parameter type" — y como la forma de dos argumentos sí andaba, el verbo
   * importaba bien a la raíz y el fallo del bin parecía una limitación de la API.
   * Lo era de mi llamada.
   */
  /*
   * NO se le pide a Premiere lo que ya está: `importFiles` no deduplica, crea otro
   * ProjectItem del mismo archivo. Medido el 2026-08-17 sobre este proyecto: siete
   * medios duplicados, dos de ellos CUATRO veces, por llamar al verbo en cada
   * corrida de un script que rearmaba las secuencias.
   *
   * El duplicado no rompe nada visible —las secuencias siguen apuntando a su
   * instancia— y por eso pasó desapercibido hasta contar los nombres.
   */
  /* NORMALIZADO (2026-10-18): Premiere da los nombres en NFC y una ruta puede venir en NFD, y por bytes un
     archivo con tilde que ya estaba se pedía de nuevo y entraba DUPLICADO —la línea del caso del
     2026-08-20, que el arreglo de entonces dejó sin normalizar— (auditoría 2026-10-17). */
  const yaEnProyecto = new Set(antes.map(norm));
  const porImportar = rutas.filter((r) => !yaEnProyecto.has(norm(String(r).split(/[\\/]/).pop())));
  const salteados = rutas.length - porImportar.length;

  const destino = params.bin ? await asegurarBin(project, String(params.bin)) : await project.getRootItem();
  /*
   * Si se pidió un bin, las formas SIN bin van igual como último recurso —pero
   * después se mueve y se informa qué pasó. Antes esto caía a la de dos
   * argumentos, importaba a la raíz y no lo decía: el bin se ignoraba en
   * silencio, que es el modo de fallar nº1.
   */
  const formas = [
    ["(rutas, suppressUI, bin, comoNumbered)", () => project.importFiles(porImportar, true, destino, false)],
    ["(rutas, suppressUI, bin)", () => project.importFiles(porImportar, true, destino)],
    ["(rutas, suppressUI)", () => project.importFiles(porImportar, true)],
    ["(rutas)", () => project.importFiles(porImportar)]
  ];
  if (!porImportar.length) {
    via = "no se llamó: ya estaban todos";
  } else {
    for (const [nombre, fn] of formas) {
      try { await fn(); via = nombre; break; }
      catch (e) { intentos.push(`${nombre}: ${e && e.message ? e.message : e}`); }
    }
  }

  /*
   * La pregunta correcta es **si están los archivos pedidos**, no si creció el
   * total. Contando el total, "ya estaban" se informaba como fracaso: rearmando
   * las secuencias sobre medios ya importados, el verbo tiró "no entró ningún
   * medio de los 2 pedidos" con los dos en su bin. Medido el 2026-08-17.
   *
   * Y se reintenta, porque `importFiles` vuelve antes de que los medios aparezcan
   * en el panel: una sola lectura también daba cero con la importación andando.
   * Son dos causas distintas del mismo informe falso y hacían falta las dos.
   */
  const pedidos = [...new Set(rutas.map((r) => String(r).split(/[\\/]/).pop()))];
  /* En NFC también acá (2026-10-18, medido en vivo): con la ruta en NFD, un archivo que ya estaba contaba
     como que «faltaba antes», el resumen decía «importados 1» junto a «1 ya estaban», y la espera de abajo
     daba sus seis vueltas buscando por bytes un nombre que Premiere tiene en NFC. */
  const faltabanAntes = pedidos.filter((n) => !antes.some((a) => igualN(a, n)));
  let despues = await nombresDe();
  for (let intento = 0; intento < 6 && faltabanAntes.some((n) => !despues.some((d) => igualN(d, n))); intento++) {
    await new Promise((r) => setTimeout(r, 400));
    despues = await nombresDe();
  }
  const unicos = faltabanAntes.filter((n) => despues.some((d) => igualN(d, n)));
  const yaEstaban = pedidos.filter((n) => antes.some((a) => igualN(a, n)));
  const faltan = pedidos.filter((n) => !despues.some((d) => igualN(d, n)));

  if (faltan.length === pedidos.length) {
    /*
     * NO ALCANZA CON QUE FALTEN LOS NOMBRES PEDIDOS: hay que mirar si el proyecto CRECIO.
     *
     * Importar un `.prproj` trae los medios de ADENTRO, con sus propios nombres, así que
     * ninguno coincide con el archivo pedido y la comprobación dice "no entró nada" sobre algo
     * que funcionó. Medido el 2026-08-29: el proyecto descartable pasó de 1 a 33 medios y el
     * verbo informó fracaso. Es el contador ciego de `cortesDeEscena`, con otro sujeto.
     *
     * Se distingue por el CONTEO, que es el dato que no depende de los nombres.
     */
    const crecio = despues.length - antes.length;
    if (crecio > 0) {
      const nuevos = despues.filter((d) => antes.indexOf(d) === -1);
      return {
        resumen:
          `NINGUNO de los ${pedidos.length} pedidos aparece por su nombre, PERO el proyecto creció ` +
          `${antes.length} → ${despues.length} medios (+${crecio}). Entró algo con OTRO nombre: ` +
          `${nuevos.slice(0, 6).join(", ")}${nuevos.length > 6 ? ", …" : ""}. ` +
          `Pasa al importar un .prproj, que trae los medios de adentro. Vía ${via || "?"}.`,
        importados: [], yaEstaban: [], faltan: faltan, nuevosConOtroNombre: nuevos,
        antes: antes.length, despues: despues.length, via: via, intentos: intentos
      };
    }
    throw new Error(
      `No está en el proyecto ninguno de los ${pedidos.length} pedidos, y el proyecto NO creció ` +
      `(${antes.length} medios antes y después). ` +
      (via ? `La llamada no tiró (vía ${via}), así que Premiere la aceptó y no importó nada. ` : "") +
      `Intentos: ${intentos.join(" | ") || "ninguno falló"}.`
    );
  }

  /*
   * Se pidió un bin: hay que COMPROBAR que quedaron ahí, no confiar en la vía.
   * Si la forma que entró fue una sin bin, los medios están en la raíz y hay que
   * moverlos — y decirlo, porque "importados 12" con el bin vacío es un informe
   * que miente por omisión.
   */
  // El bin se comprueba sobre TODOS los pedidos que están, no sólo los recién
  // importados: si uno ya estaba pero suelto en la raíz, también hay que moverlo.
  /* `enOtroBin` se declara ACÁ y no adentro del `if (params.bin)`: se usa en el resumen,
   * que está afuera del bloque. Declarado con `const` adentro, el identificador no existe
   * afuera y el verbo tiraba "enOtroBin is not defined" en TODA llamada. `node --check` no
   * lo ve —es error de ejecución, no de sintaxis— y el chequeo de test.js tampoco, porque
   * sólo mira el último return. Apareció importando 35 clips. */
  let enBin = null, moviditos = null, enOtroBin = null;
  const presentes = pedidos.filter((n) => !faltan.some((f) => igualN(f, n)));
  if (params.bin) {
    const dentro = ((await hijosDe(destino)) || []).map(nombreDeItem).filter((n) => n !== null);
    /* Sólo se mueven los que están SUELTOS EN LA RAÍZ, no los que ya viven en un
     * bin. La versión anterior movía "lo que estuviera afuera del destino", que
     * es otra cosa: en un proyecto ya catalogado se llevó 46 clips de los bins
     * del usuario a uno plano. En un proyecto vacío no se nota; en uno ordenado
     * te desarma el panel. */
    const raiz = await project.getRootItem();
    /* Se recorre con un for y no con `.filter(async ...)`: un predicado async
     * devuelve una PROMISE, que siempre es truthy, así que el filtro no filtra
     * nada. Es el mismo error que el `undefined !== undefined` del catálogo, y
     * acá habría metido los bins en la lista de medios sueltos. */
    const enLaRaiz = new Set();
    for (const h of (await hijosDe(raiz)) || []) {
      if (h && (await hijosDe(h)) === null) enLaRaiz.add(norm(nombreDeItem(h)));
    }
    const estaDentro = (n) => dentro.some((d) => igualN(d, n));
    const afuera = presentes.filter((n) => !estaDentro(n) && enLaRaiz.has(norm(n)));
    enOtroBin = presentes.filter((n) => !estaDentro(n) && !enLaRaiz.has(norm(n)));
    if (afuera.length) {
      const sueltos = [];
      for (const h of (await hijosDe(raiz)) || []) {
        if (h && (await hijosDe(h)) === null && afuera.some((a) => igualN(a, nombreDeItem(h)))) sueltos.push(h);
      }
      if (sueltos.length) moviditos = await moverABin(project, destino, sueltos);
    }
    const dentroF = ((await hijosDe(destino)) || []).map(nombreDeItem).filter((n) => n !== null);
    enBin = presentes.filter((n) => dentroF.some((d) => igualN(d, n))).length;
  }

  return {
    resumen:
      `${presentes.length} de ${pedidos.length} pedidos en el proyecto` +
      (unicos.length ? ` · importados ${unicos.length}: ${unicos.slice(0, 6).join(", ")}${unicos.length > 6 ? ` y ${unicos.length - 6} más` : ""}` : "") +
      (yaEstaban.length ? ` · ${yaEstaban.length} ya estaban (no se volvieron a pedir: Premiere no deduplica, los importaría de nuevo)` : "") +
      ` · medios en el proyecto ${antes.length} → ${despues.length}` +
      (via ? ` · vía ${via}` : "") +
      (params.bin
        ? ` · en el bin "${params.bin}": ${enBin} de ${presentes.length}` +
          (moviditos ? ` (${moviditos.movidos.length} movidos, vía ${moviditos.via || "ninguna"})` : "") +
          (enOtroBin && enOtroBin.length ? ` · ${enOtroBin.length} ya vivían en otro bin y NO se movieron: ${enOtroBin.slice(0, 5).join(", ")}` : "") +
          (enBin < presentes.length - (enOtroBin ? enOtroBin.length : 0) ? ` · OJO: quedaron FUERA del bin` : "")
        : "") +
      (faltan.length ? ` · OJO: NO están ${faltan.join(", ")} — revisá que la ruta exista` : "") +
      (nulosEnBins ? ` · OJO: ${nulosEnBins} item(s) nulos en los bins se saltearon al leer el proyecto` : ""),
    pedidos: pedidos.length,
    importados: unicos,
    yaEstaban: yaEstaban,
    faltan: faltan,
    mediosAntes: antes.length,
    mediosDespues: despues.length,
    bin: params.bin || null,
    enBin: enBin,
    movidos: moviditos,
    via: via,
    intentos: intentos
  };
}

/**
 * Crear bins, mover medios adentro, y listar el árbol. Sin argumentos sólo lee.
 *
 * `medios`: el nombre EXACTO gana, y sin exacto se mueve todo lo que lo contiene, nombrándolo (ver
 * `coincidenDe`). `bin: "/"` es la RAÍZ. Devuelve qué movió y qué no, releyendo el bin:
 * `createMoveItemAction` es una transacción como cualquier otra de esta API, o sea que puede pasar sin
 * aplicar.
 */
async function bins(params) {
  const project = await getProyecto();
  const raiz = await project.getRootItem();

  const arbol = async () => {
    const salida = [];
    const recorrer = async (item, ruta, prof) => {
      if (prof > 8) return;
      for (const h of (await hijosDe(item)) || []) {
        if (!h) continue;   // un null en la lista no voltea el árbol
        const nombre = nombreDeItem(h) || "(sin nombre)";
        const esBin = (await hijosDe(h)) !== null;
        const aca = ruta ? ruta + "/" + nombre : nombre;
        if (esBin) { salida.push({ bin: aca, medios: 0 }); await recorrer(h, aca, prof + 1); }
        else {
          const dueño = salida.filter((s) => s.bin === ruta)[0];
          if (dueño) dueño.medios++;
          else if (!ruta) salida.raiz = (salida.raiz || 0) + 1;
        }
      }
    };
    await recorrer(raiz, "", 0);
    return salida;
  };

  if (!params.bin) {
    const a = await arbol();
    return {
      resumen: `${a.length} bin(s)` + (a.raiz ? ` · ${a.raiz} medio(s) sueltos en la raíz` : "") +
        (a.length ? " · " + a.map((s) => `${s.bin} (${s.medios})`).join(", ") : ""),
      bins: a, enLaRaiz: a.raiz || 0
    };
  }

  /* Borrar un bin: sólo si está VACÍO, salvo que se insista.
   *
   * Va con guarda porque es lo único destructivo de este verbo, y un bin con
   * medios adentro se lleva los medios: eso deja las secuencias que los usaban
   * apuntando a nada. `asegurarBin` no se usa acá —crearlo para borrarlo sería
   * absurdo—: si no existe, se dice y no se hace nada. */
  if (params.borrar === true) {
    const partes = String(params.bin).split("/").map((x) => x.trim()).filter(Boolean);
    if (!partes.length) throw new Error("La raíz del proyecto no se borra: `bin` tiene que nombrar un bin.");
    let padre = await project.getRootItem(), bin = null;
    for (let i = 0; i < partes.length; i++) {
      let hallado = null;
      for (const h of (await hijosDe(padre)) || []) {
        if (h && igualN(nombreDeItem(h), partes[i]) && (await hijosDe(h)) !== null) { hallado = h; break; }
      }
      if (!hallado) throw new Error(`No existe el bin "${params.bin}" (falló en "${partes[i]}").`);
      if (i === partes.length - 1) bin = hallado; else padre = hallado;
    }
    const dentro = (await hijosDe(bin)) || [];
    if (dentro.length && params.aunqueTengaCosas !== true) {
      throw new Error(
        `El bin "${params.bin}" tiene ${dentro.length} cosa(s) adentro: ${dentro.slice(0, 6).map((h) => nombreDeItem(h) || "(nulo)").join(", ")}` +
        `${dentro.length > 6 ? "…" : ""}. Borrarlo se las lleva y deja sin medio a las secuencias que las usen. ` +
        "Si igual querés, pasá `aunqueTengaCosas: true`."
      );
    }
    const carpetaPadre = ppro.FolderItem.cast(padre);
    if (!carpetaPadre) throw new Error(`No se pudo castear el padre de "${params.bin}" a FolderItem.`);
    let ok = false;
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => { a.addAction(carpetaPadre.createRemoveItemAction(bin)); }, "borrar el bin");
    });
    // la prueba es releer, no el booleano
    let sigue = false;
    for (const h of (await hijosDe(padre)) || []) if (h && igualN(nombreDeItem(h), partes[partes.length - 1])) { sigue = true; break; }
    return {
      resumen: sigue
        ? `NO se borró el bin "${params.bin}": la transacción devolvió ${ok} y sigue estando.`
        : `Bin "${params.bin}" borrado (tenía ${dentro.length} cosa(s) adentro).`,
      borrado: !sigue, tenia: dentro.length
    };
  }

  /* LA RAÍZ COMO DESTINO: `bin: "/"` (2026-11-16, un reporte de uso del 10/11). Lo que un nombre parcial se
     llevó de más a un bin no tenía vuelta por acá: `asegurarBin` rebota con la ruta vacía. */
  const esRaiz = String(params.bin).split("/").map((x) => x.trim()).filter(Boolean).length === 0;
  const destino = esRaiz ? raiz : await asegurarBin(project, String(params.bin));
  const antes = ((await hijosDe(destino)) || []).length;

  let resultado = null, buscados = [], noEncontrados = [], porParcial = [], saltados = 0;
  if (params.medios) {
    const patrones = (Array.isArray(params.medios) ? params.medios : [params.medios]).map(String);
    if (patrones.some((p) => !norm(p).trim())) {
      throw new Error("Hay un nombre VACÍO en `medios`: engancharía todo el proyecto. NO se movió nada.");
    }
    // Se busca en TODO el proyecto, no sólo en la raíz: un medio puede estar ya
    // en otro bin y querer moverse.
    const indice = await hojasDelProyecto(project);
    saltados = indice.saltados;
    /*
     * EL EXACTO GANA, por patrón (2026-11-16, un reporte de uso del 10/11): si alguno se llama exactamente
     * así, se mueven sólo ésos —todas las copias homónimas—; si no, todo lo que lo contiene, que es lo que se
     * quiere con un «CAPA». Lo que un parcial agarró de a varios se NOMBRA en el resumen: acá el parcial no
     * rebota como en `elegirMedio`, porque mover varios es el uso normal del verbo.
     */
    for (const p of patrones) {
      const c = coincidenDe(indice.hojas, p);
      if (!c.hits.length) noEncontrados.push(p);
      else if (!c.exacto && c.hits.length > 1) porParcial.push(`"${p}" → ${c.hits.map((h) => h.nombre).join(", ")}`);
      for (const h of c.hits) if (buscados.indexOf(h.item) === -1) buscados.push(h.item);
    }
    if (buscados.length) resultado = await moverABin(project, destino, buscados);
  }

  const despues = ((await hijosDe(destino)) || []).length;
  return {
    resumen:
      (esRaiz ? `La raíz: ${antes} → ${despues} ítems, contando los bins` : `Bin "${params.bin}": ${antes} → ${despues} medios`) +
      /*
       * "Movidos" cuenta lo que SE MOVIÓ, no lo que está. Decir "movidos 4 de 4"
       * cuando los cuatro ya estaban adentro y no se abrió ninguna transacción es
       * la misma clase de informe que este archivo persigue: cierto de casualidad
       * y engañoso sobre lo que pasó.
       */
      (resultado
        ? (resultado.yaEstaban
            ? ` · ya estaban los ${resultado.yaEstaban}, no se movió ninguno`
            : ` · movidos ${Math.max(0, resultado.movidos.length - (resultado.yaAdentro || 0))} de ${buscados.length} pedidos` +
              (resultado.yaAdentro ? ` (${resultado.yaAdentro} ya ${resultado.yaAdentro === 1 ? "estaba" : "estaban"})` : "") + `, vía ${resultado.via || "ninguna"}`)
        : "") +
      (resultado && resultado.fallidos.length ? ` · NO SE MOVIERON: ${resultado.fallidos.join(", ")}` : "") +
      (noEncontrados.length ? ` · sin coincidencia en el proyecto: ${noEncontrados.join(", ")}` : "") +
      (porParcial.length ? ` · por nombre PARCIAL entraron varios: ${porParcial.join(" | ")}` : "") +
      (saltados ? ` · OJO: ${saltados} item(s) del panel no se pudieron leer y se saltearon` : ""),
    bin: params.bin,
    porParcial: porParcial,
    antes: antes, despues: despues,
    movidos: resultado ? resultado.movidos : [],
    yaEstaban: resultado ? (resultado.yaEstaban || resultado.yaAdentro || 0) : 0,
    fallidos: resultado ? resultado.fallidos : [],
    noEncontrados: noEncontrados,
    via: resultado ? resultado.via : null,
    intentos: resultado ? resultado.intentos : []
  };
}

/**
 * QUÉ MEDIOS USA CADA SECUENCIA, por tandas, y la lista de hojas con su id (2026-11-16, un reporte de uso del 10/11:
 * «limpiá los medios que no estén en uso» se hizo en siete pasos leyendo el `.prproj` guardado). Sólo LEE.
 *
 * La API no expone el «Video Usage» del panel: reflejados `ProjectItem` y `ClipProjectItem`, no hay nada con
 * «usage». Lo que hay es `getProjectItem()` en cada clip del timeline y `getId()` en cada ítem, y con eso se arma:
 * un medio está en uso si algún clip de alguna secuencia lo trae. Del Premiere VIVO y no del archivo, que es el
 * último guardado: leer de ahí ya dio falsos negativos, y acá uno termina en un medio borrado.
 *
 * Dos modos, para que ninguna llamada barra el proyecto entero:
 *   `listar: true`            las hojas del panel —id, nombre, bin, si es secuencia—, sin tocar ninguna secuencia
 *   `desdeSecuencia`, `limite` los ids que traen los clips de ESAS secuencias, y `siguiente` para seguir
 * Son dos lecturas por clip (`getProjectItem` y `getId`), ningún valor de param. La unión y la resta las hace el
 * que llama —`premiere_sin_uso`—, que es además el que pone el control positivo: acá no se concluye nada.
 */
/* Los ids de los medios que traen los clips de UNA secuencia, sumados en `enUso`: dos lecturas por clip. */
async function clipsDeSecuencia(sq, enUso, idDe) {
  let clips = 0, sinLeer = 0;
  for (const [cuantas, pistaDe] of [[await sq.getVideoTrackCount(), (t) => sq.getVideoTrack(t)], [await sq.getAudioTrackCount(), (t) => sq.getAudioTrack(t)]]) {
    for (let t = 0; t < cuantas; t++) {
      const tr = await pistaDe(t);
      const its = tr ? await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
      for (let k = 0; k < its.length; k++) {
        if (!its[k]) { sinLeer++; continue; }
        clips++;
        let id = null;
        try { const pi = await its[k].getProjectItem(); id = pi ? await idDe(pi) : null; } catch (e) { id = null; }
        if (id === null) { sinLeer++; continue; }
        enUso[id] = (enUso[id] || 0) + 1;
      }
    }
  }
  return { clips: clips, sinLeer: sinLeer };
}

async function usoDeMedios(params) {
  const project = await getProyecto();
  const idDe = async (pi) => { try { const v = await pi.getId(); return v === undefined || v === null ? null : String(v); } catch (e) { return null; } };

  if (params.listar === true) {
    const raiz = await project.getRootItem();
    const hojas = [];
    let saltados = 0;
    const recorrer = async (item, ruta, prof) => {
      if (prof > 8) return;
      const hijos = await hijosDe(item);
      if (!hijos) return;
      for (let i = 0; i < hijos.length; i++) {
        const nombre = nombreDeItem(hijos[i]);
        if (nombre === null) { saltados++; continue; }
        const sub = await hijosDe(hijos[i]);
        if (sub !== null) { await recorrer(hijos[i], ruta ? ruta + "/" + nombre : nombre, prof + 1); continue; }
        let esSecuencia = null;
        try { const ci = ppro.ClipProjectItem.cast(hijos[i]); esSecuencia = ci ? !!(await ci.isSequence()) : null; } catch (e) { esSecuencia = null; }
        // La RUTA del archivo (2026-11-19): un subclip y su fuente son dos ítems con el mismo archivo, y es lo único
        // que los une. Medido: con el subclip en el timeline, la fuente figuraba sin uso. Una lectura más por hoja.
        let archivo = null;
        if (esSecuencia !== true) {
          try { const ci = ppro.ClipProjectItem.cast(hijos[i]); const v = ci ? await ci.getMediaFilePath() : null; archivo = v ? String(v) : null; } catch (e) { archivo = null; }
        }
        // Multicámara y clip fusionado: lo que la herramienta tiene que poder nombrar cuando no los puede recorrer.
        let esMulticam = null, esFusionado = null;
        try { const ci = ppro.ClipProjectItem.cast(hijos[i]); if (ci) { esMulticam = !!(await ci.isMulticamClip()); esFusionado = !!(await ci.isMergedClip()); } } catch (e) { /* quedan en null: no se pudo leer */ }
        hojas.push({ id: await idDe(hijos[i]), nombre: nombre, bin: ruta || "(raíz)", esSecuencia: esSecuencia, ruta: archivo, esMulticam: esMulticam, esFusionado: esFusionado });
      }
    };
    await recorrer(raiz, "", 0);
    const sinId = hojas.filter((h) => h.id === null).length;
    return {
      resumen: `${hojas.length} hoja(s) en el panel · ${hojas.filter((h) => h.esSecuencia).length} son secuencias` +
        (sinId ? ` · OJO: ${sinId} sin id legible` : "") + (saltados ? ` · OJO: ${saltados} item(s) no se pudieron leer` : ""),
      hojas: hojas, sinId: sinId, saltados: saltados, tx: SESION.transacciones
    };
  }

  /*
   * UNA SECUENCIA DESDE SU ÍTEM DEL PANEL (2026-11-19, medido con el editor). La fuente de un multicámara creado en
   * el panel —«Create Multi-Camera Source Sequence»— es una secuencia para `isSequence` y NO está en
   * `getSequences()`: nadie la recorría, y sus dos cámaras figuraban sin uso. Se llega por
   * `ClipProjectItem.getSequence()`. Si no da una secuencia, se dice: el que llama lo cuenta como no recorrido.
   */
  if (params.deItem !== undefined) {
    const buscado = String(params.deItem);
    const raiz = await project.getRootItem();
    let hallado = null;
    const buscar = async (item, prof) => {
      if (hallado || prof > 8) return;
      const hijos = await hijosDe(item);
      if (!hijos) return;
      for (let i = 0; i < hijos.length && !hallado; i++) {
        if (!hijos[i]) continue;
        const sub = await hijosDe(hijos[i]);
        if (sub !== null) { await buscar(hijos[i], prof + 1); continue; }
        if ((await idDe(hijos[i])) === buscado) hallado = hijos[i];
      }
    };
    await buscar(raiz, 0);
    if (!hallado) throw new Error(`No hay en el panel un ítem con id "${buscado}". No se leyó nada.`);
    let sq = null, motivo = null;
    try { const ci = ppro.ClipProjectItem.cast(hallado); sq = ci ? await ci.getSequence() : null; } catch (e) { motivo = String(e && e.message ? e.message : e); }
    if (!sq) {
      return { resumen: `"${String(hallado.name)}": no se pudo abrir como secuencia` + (motivo ? ` (${motivo})` : ""), recorrida: false, motivo: motivo, enUso: {}, clips: 0, sinLeer: 0 };
    }
    const enUso1 = {};
    const c = await clipsDeSecuencia(sq, enUso1, idDe);
    return {
      resumen: `"${String(hallado.name)}", leída desde su ítem del panel: ${c.clips} clip(s), ${Object.keys(enUso1).length} medio(s) distintos` + (c.sinLeer ? ` · OJO: ${c.sinLeer} clip(s) sin medio legible` : ""),
      recorrida: true, nombre: String(hallado.name), enUso: enUso1, clips: c.clips, sinLeer: c.sinLeer, tx: SESION.transacciones
    };
  }

  const seqs = await project.getSequences();
  const desde = typeof params.desdeSecuencia === "number" ? Math.max(0, params.desdeSecuencia) : 0;
  const limite = typeof params.limite === "number" ? Math.max(1, params.limite) : 4;
  const TOPE_CLIPS = 400;   // por llamada: al pasarlo no se empieza otra secuencia
  const enUso = {}, vistas = [];
  let clips = 0, sinLeer = 0, i = desde;
  for (; i < seqs.length && i < desde + limite; i++) {
    if (i > desde && clips >= TOPE_CLIPS) break;
    const sq = seqs[i];
    let n = 0, propio = null;
    try { propio = await idDe(await sq.getProjectItem()); } catch (e) { propio = null; }
    const c = await clipsDeSecuencia(sq, enUso, idDe);
    n = c.clips; sinLeer += c.sinLeer;
    clips += n;
    vistas.push({ nombre: String(sq.name), id: propio, clips: n });
  }
  return {
    resumen: `secuencias ${desde} a ${i - 1} de ${seqs.length} · ${clips} clip(s) leídos · ${Object.keys(enUso).length} medio(s) distintos en uso` +
      (sinLeer ? ` · OJO: ${sinLeer} clip(s) sin medio legible` : "") + (i < seqs.length ? ` · FALTAN desde la ${i}` : " · terminado"),
    enUso: enUso, secuencias: vistas, clips: clips, sinLeer: sinLeer, total: seqs.length, siguiente: i < seqs.length ? i : null,
    tx: SESION.transacciones
  };
}

/**
 * SACAR MEDIOS DEL PROYECTO, por id (2026-12-08; pedido en un reporte de uso del 10/11: «limpiá los medios que no
 * estén en uso» eran siete pasos a mano). Es lo más destructivo del panel, así que hace UNA cosa: saca del panel los
 * ítems cuyos ids se le pasan, de a `TOPE_LOTE` por transacción, y relee el árbol. No decide nada.
 *
 * QUIÉN DECIDE QUÉ ESTÁ EN USO es el que llama —`sacarMediosDe`, en `server/sin_uso.js`, que es lo que usa
 * `premiere_sacar_medios`—, con la misma lectura por tandas de `premiere_sin_uso`. Este verbo no puede repetir esa
 * lectura sin barrer el proyecto en una llamada. Lo que sí exige es el SELLO: `tx`, las transacciones de la sesión
 * que devolvió `usoDeMedios` al leer. Si desde entonces el bridge escribió algo, la lectura ya no vale y no se saca
 * nada. No ve lo que el editor haya hecho a mano en esos segundos: por eso no se opera con el editor trabajando.
 *
 * Por ID y no por nombre: los nombres no son únicos, y de dos homónimos puede estar en uso uno solo. Una secuencia
 * no sale por acá —es `borrarSecuencia`— y un bin tampoco —`bins` con `borrar`—.
 */
async function sacarMedios(params) {
  const project = await getProyecto();
  const ids = Array.isArray(params.ids) ? params.ids.map(String) : null;
  if (!ids || !ids.length) throw new Error("Falta `ids`: la lista de ids de los ítems a sacar, como los da `usoDeMedios`. NO se sacó nada.");
  if (new Set(ids).size !== ids.length) throw new Error("Hay ids repetidos en `ids`. NO se sacó nada.");
  if (typeof params.tx !== "number") {
    throw new Error("Falta `tx`: el sello que devuelve `usoDeMedios` al leer el uso. Sin él no se sabe contra qué lectura se saca. NO se sacó nada.");
  }
  if (params.tx !== SESION.transacciones) {
    throw new Error(`La lectura de uso es vieja: se hizo con la sesión en ${params.tx} transacciones y va por ${SESION.transacciones}. ` +
      "Algo se escribió en el medio y un medio pudo haber entrado en uso. Volvé a leer y pedilo de nuevo. NO se sacó nada.");
  }
  const idDe = async (pi) => { try { const v = await pi.getId(); return v === undefined || v === null ? null : String(v); } catch (e) { return null; } };
  const leerArbol = async () => {
    const porId = new Map();
    const recorrer = async (item, prof) => {
      if (prof > 8) return;
      const hijos = await hijosDe(item);
      if (!hijos) return;
      for (let i = 0; i < hijos.length; i++) {
        if (!hijos[i]) continue;
        const sub = await hijosDe(hijos[i]);
        const id = await idDe(hijos[i]);
        if (id !== null) porId.set(id, { item: hijos[i], padre: item, nombre: nombreDeItem(hijos[i]), esBin: sub !== null });
        if (sub !== null) await recorrer(hijos[i], prof + 1);
      }
    };
    await recorrer(await project.getRootItem(), 0);
    return porId;
  };
  const antes = await leerArbol();
  const faltan = ids.filter((id) => !antes.has(id));
  if (faltan.length) throw new Error(`${faltan.length} de los ids pedidos no están en el panel: ${faltan.slice(0, 5).join(", ")}. NO se sacó nada.`);
  const objetivos = ids.map((id) => Object.assign({ id: id }, antes.get(id)));
  const bins = objetivos.filter((o) => o.esBin);
  if (bins.length) throw new Error(`No se sacan bins por acá (${bins.map((o) => o.nombre).join(", ")}): es \`bins\` con \`borrar\`. NO se sacó nada.`);
  for (const o of objetivos) {
    let esSecuencia = null;
    try { const ci = ppro.ClipProjectItem.cast(o.item); esSecuencia = ci ? !!(await ci.isSequence()) : null; } catch (e) { esSecuencia = null; }
    if (esSecuencia !== false) {
      throw new Error(`"${o.nombre}" ${esSecuencia ? "es una secuencia: se borra con `borrarSecuencia`" : "no se pudo comprobar que NO sea una secuencia"}. NO se sacó nada.`);
    }
    o.carpeta = ppro.FolderItem.cast(o.padre);
    if (!o.carpeta) throw new Error(`No se pudo llegar al bin que contiene "${o.nombre}". NO se sacó nada.`);
  }

  let transacciones = 0;
  const errores = [];
  for (let i = 0; i < objetivos.length; i += TOPE_LOTE) {
    if (i) await esperarEntreTx();
    const lote = objetivos.slice(i, i + TOPE_LOTE);
    try {
      project.lockedAccess(() => {
        transaccion(project, (a) => { for (const o of lote) a.addAction(o.carpeta.createRemoveItemAction(o.item)); }, `sacar ${lote.length} medio(s) del proyecto`);
      });
      transacciones++;
    } catch (e) { transacciones++; errores.push(String(e && e.message ? e.message : e).slice(0, 140)); break; }
  }
  await esperarEntreTx();
  // La prueba es releer el árbol, por id.
  const despues = await leerArbol();
  const sacados = objetivos.filter((o) => !despues.has(o.id)).map((o) => o.nombre);
  const quedaron = objetivos.filter((o) => despues.has(o.id)).map((o) => o.nombre);
  return {
    resumen:
      `${sacados.length} de ${objetivos.length} medio(s) sacados del proyecto` +
      (sacados.length ? `: ${sacados.slice(0, 20).map((n) => `"${n}"`).join(", ")}` + (sacados.length > 20 ? ` y ${sacados.length - 20} más` : "") : "") +
      (quedaron.length ? ` · NO SALIERON: ${quedaron.slice(0, 10).map((n) => `"${n}"`).join(", ")}` : "") +
      (errores.length ? ` · error: ${errores.join(" | ")}` : "") +
      ` · el panel pasó de ${antes.size} a ${despues.size} ítem(s) · ${transacciones} transacción(es): ${transacciones} Cmd+Z` +
      " · los ARCHIVOS no se tocan: sólo salen del proyecto",
    sacados: sacados, quedaron: quedaron, errores: errores, transacciones: transacciones,
    itemsAntes: antes.size, itemsDespues: despues.size
  };
}

/* ---------- despacho ---------- */

/**
 * Detección de cortes de escena sobre UN clip, en los tres modos que da la API.
 *
 * `SequenceUtils.performSceneEditDetectionOnSelection` analiza el material y
 * encuentra dónde cambia el plano. Sirve para material largo de una sola pieza
 * —una cámara que grabó toda la jornada, un archivo con varias tomas pegadas—
 * donde marcar los cortes a mano es media hora de trabajo.
 *
 * Las tres constantes son strings primitivos, verificado reflejando:
 * "ApplyCuts", "CreateMarkers", "CreateSubclips". OJO que NO todas las constantes
 * de esta API lo son: las de `Constants.MediaType` son objetos y comparadas como
 * texto dan "[object Object]" (ver CLAUDE.md).
 *
 * EL OBJETIVO VA EXPLÍCITO. La API opera sobre "la selección", y un verbo que
 * corte lo que haya seleccionado es una sorpresa fea cuando el usuario no está
 * mirando. Se pide el clip por nombre o pista+índice, se lo selecciona con
 * `seleccionar` —que verifica releyendo— y recién entonces se corre.
 *
 * Por defecto `marcar`, que es el modo que NO toca el timeline: de los tres es el
 * único reversible con sólo borrar marcadores.
 *
 * Y TARDA: analiza el medio, así que puede pasarse del timeout de 30s del
 * transporte. Llamalo con un timeout largo; si la respuesta se pierde, queda
 * huérfana en `intercambio/respuesta.json` y se lee de ahí.
 */
async function cortesDeEscena(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  if (!params.nombre && params.pista === undefined) {
    throw new Error(
      "Falta el objetivo: `nombre` del clip, o `pista` + `indice`. " +
      "Este verbo puede CORTAR, así que no opera sobre lo que esté seleccionado."
    );
  }

  /*
   * DOS FUENTES para la operación, y no son intercambiables a priori:
   * `SequenceUtils.SEQUENCE_OPERATION_*` y `Constants.SequenceOperation.*`.
   *
   * Reflejadas se imprimen IGUAL —"ApplyCuts"— pero eso no prueba que sean el
   * mismo valor: el reflejo hace String(), y un objeto con toString se ve idéntico
   * a un string. Es la trampa de `Constants.MediaType`, que son objetos y como
   * texto dan "[object Object]" (ver CLAUDE.md).
   *
   * La primera vuelta pasó la de SequenceUtils con seis tipos distintos de primer
   * argumento y las 19 formas dieron "Illegal Parameter type", así que el segundo
   * argumento es el sospechoso.
   */
  const MODOS = {
    cortar: ppro.SequenceUtils.SEQUENCE_OPERATION_APPLYCUT,
    marcar: ppro.SequenceUtils.SEQUENCE_OPERATION_CREATEMARKER,
    subclips: ppro.SequenceUtils.SEQUENCE_OPERATION_CREATESUBCLIP
  };
  const MODOS2 = ppro.Constants && ppro.Constants.SequenceOperation ? {
    cortar: ppro.Constants.SequenceOperation.APPLYCUT,
    marcar: ppro.Constants.SequenceOperation.CREATEMARKER,
    subclips: ppro.Constants.SequenceOperation.CREATESUBCLIP
  } : {};
  const modo = params.modo && MODOS[params.modo] ? params.modo : "marcar";
  const operacion = MODOS[modo];
  if (!operacion) {
    throw new Error(`Modo "${params.modo}" desconocido. Son: cortar, marcar, subclips.`);
  }

  const donde = await ubicarClip(sequence, params);
  const track = donde.track;
  // El ProjectItem se resuelve acá arriba porque los contadores lo necesitan.
  let mediaItem = null;
  try { mediaItem = ppro.ClipProjectItem.cast(await donde.clip.getProjectItem()); } catch (e) { mediaItem = null; }

  // Contadores del efecto REAL de cada modo, no un booleano.
  const contarClips = async () =>
    (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)).length;
  /*
   * LOS MARCADORES SE CUENTAN EN LOS TRES LUGARES, no sólo en la secuencia.
   *
   * La detección de escenas de Premiere, en modo Create Markers, los pone sobre el
   * CLIP —así funciona en la interfaz— y un contador que sólo mira la secuencia los
   * declara inexistentes. La llamada devolvía `true` y el verbo informaba "no
   * cambió nada": el punto ciego era mío, no de la API.
   *
   * `Markers.getMarkers` acepta distintos sujetos y no está documentado cuáles, así
   * que cada uno va en su try: el que no conteste suma 0 en vez de romper la cuenta.
   */
  const contarEn = async (sujeto) => {
    if (!sujeto) return 0;
    try {
      const col = await ppro.Markers.getMarkers(sujeto);
      const l = await col.getMarkers();
      return l ? l.length : 0;
    } catch (e) { return 0; }
  };
  const contarMarcadores = async () =>
    (await contarEn(sequence)) + (await contarEn(donde.clip)) + (await contarEn(mediaItem));
  const detalleMarcadores = async () => ({
    secuencia: await contarEn(sequence),
    clip: await contarEn(donde.clip),
    medio: await contarEn(mediaItem)
  });
  const contarMedios = async () => {
    // Una sola pasada, recursiva sobre bins: `getItems()` a secas no entra a los
    // bins creados por API y hay que castear (ver `hijosDe` y CLAUDE.md).
    let n = 0;
    const ver = async (item) => {
      const hijos = await hijosDe(item);
      if (!hijos) { n++; return; }
      for (let i = 0; i < hijos.length; i++) await ver(hijos[i]);
    };
    await ver(await project.getRootItem());
    return n;
  };

  const antes = {
    clipsEnPista: await contarClips(),
    marcadores: await contarMarcadores(),
    medios: modo === "subclips" ? await contarMedios() : null
  };

  // Se selecciona con el verbo que ya existe, que verifica releyendo la selección.
  let seleccion = null;
  try {
    seleccion = await seleccionar({ nombre: params.nombre, pista: params.pista, indice: params.indice });
  } catch (e) {
    throw new Error(`No se pudo seleccionar "${donde.nombre}" para analizarlo: ${e && e.message ? e.message : e}`);
  }
  /* El análisis corre sobre la SELECCIÓN, así que sin el clip confirmado en ella no se lanza: con otro clip
     seleccionado, el modo cortar partía ése (auditoría 2026-10-17, `relectura#16`). Antes no se miraba. */
  if (!seleccion || seleccion.quedo !== true) {
    throw new Error(`"${donde.nombre}" (${donde.pista}) no quedó seleccionado, y el análisis corre sobre la selección: ` +
      `NO se analizó nada. ${seleccion && seleccion.resumen ? seleccion.resumen : ""}`);
  }

  /*
   * La aridad dice 0 y miente, como en el resto de esta API. Se enumeran las
   * formas y la prueba de cuál sirvió NO es que no tire: es que los contadores se
   * muevan. El cuarto argumento candidato es "aplicar también al audio vinculado",
   * que es lo que ofrece el diálogo de Premiere.
   */
  const intentos = [];
  const devoluciones = [];
  let via = null, despues = null;
  const cambio = (d) =>
    modo === "cortar" ? d.clipsEnPista > antes.clipsEnPista
    : modo === "marcar" ? d.marcadores > antes.marcadores
    : d.medios > antes.medios;

  /*
   * PRIMERA VUELTA, medida: con la SECUENCIA como primer argumento las cinco formas
   * contestan "Illegal Parameter type", y `(operacion)` sola dice "Not Enough
   * Parameters" — así que quiere 2 argumentos o más y el primero NO es la secuencia.
   * El nombre dice "OnSelection", así que se prueban la selección, los items y el
   * clip. Se enumera todo de una porque cada Reload del panel cuesta una vuelta.
   */
  const sel = await sequence.getSelection();
  let itemsSel = [];
  try { itemsSel = await sel.getTrackItems(); } catch (e) { itemsSel = []; }
  const P = (f) => ppro.SequenceUtils.performSceneEditDetectionOnSelection(...f);
  const opciones = [];
  if (MODOS[modo] !== undefined) opciones.push(["SequenceUtils", MODOS[modo]]);
  if (MODOS2[modo] !== undefined) opciones.push(["Constants.SequenceOperation", MODOS2[modo]]);
  // Qué son de verdad estos valores: va al informe, porque es el dato que falta.
  const queSon = opciones.map(([n, v]) => `${n}: typeof ${typeof v}, String "${String(v)}"`).join(" | ") +
    ` · la selección tiene ${itemsSel.length} item(s)` +
    ` · marcadores por lugar: ${JSON.stringify(await detalleMarcadores())}`;

  /*
   * LA FIRMA, MEDIDA el 2026-08-19:
   *
   *   performSceneEditDetectionOnSelection(operacionString, TrackItemSelection)
   *
   * La operación va PRIMERO. Con el objetivo primero, las 20 formas probadas dan
   * "Illegal Parameter type"; el orden salió de leer el plugin de leancoderkavy y
   * se confirmó por el efecto, no por su palabra —ellos lo marcan `not_verified`.
   *
   * Y las dos fuentes del enum sirven igual: `SequenceUtils.SEQUENCE_OPERATION_*` y
   * `Constants.SequenceOperation.*` son el MISMO string ("CreateMarkers"), medido
   * con typeof.
   *
   * El segundo argumento tiene que ser la SELECCIÓN. Pasarle el clip o la secuencia
   * da "Invalid parameter." —tipos bien, valor mal— y un array de items da "Illegal
   * Parameter type".
   *
   * Va PRIMERA y sola en la lista: mientras estuvo enterrada entre formas que
   * fallaban, el verbo corrió el análisis CUATRO veces sobre el mismo clip y dejó
   * 68 marcadores de más, porque el contador no los veía (ver abajo). Las otras
   * quedan sólo como diagnóstico si esta algún día deja de andar.
   */
  const formas = [];
  for (const [nOp, op] of opciones) {
    formas.push([`(op de ${nOp}, selección)`, () => P([op, sel])]);
  }
  for (const [nOp, op] of opciones) {
    formas.push([`(op de ${nOp}, selección, true)`, () => P([op, sel, true])]);
    formas.push([`(op de ${nOp}, clip)`, () => P([op, donde.clip])]);
    formas.push([`(op de ${nOp}, secuencia)`, () => P([op, sequence])]);
  }

  let detenido = null, aceptada = null;
  for (const [etiqueta, fn] of formas) {
    let dev;
    try { dev = await fn(); }
    catch (e) {
      const msg = e && e.message ? e.message : String(e);
      intentos.push(etiqueta + ": " + msg);
      /* SÓLO UNA FIRMA EQUIVOCADA PASA A LA FORMA SIGUIENTE (2026-09-30), como en `exportar`: las
         equivocadas de este método dicen "Illegal Parameter type" —19 de 20 medidas—, y cualquier otro
         error es del análisis, que no se relanza por otra vía. */
      if (/illegal parameter/i.test(msg)) continue;
      detenido = msg;
      break;
    }
    devoluciones.push(etiqueta + " → " + (dev === undefined ? "undefined" : JSON.stringify(dev)));
    if (dev === false) { intentos.push(etiqueta + ": devolvió false"); continue; }
    aceptada = etiqueta;
    /*
     * SE ESPERA Y SE VUELVE A MIRAR. La detección de escenas de Premiere es
     * ASÍNCRONA —levanta una barra de progreso y termina después—, así que medir
     * los contadores justo después de la llamada da "no cambió nada" incluso
     * cuando arrancó bien. Sin esta espera, el bucle concluye que falló y sigue
     * con la forma siguiente: diecinueve análisis encolados sobre el mismo clip.
     *
     * 6 segundos de tope, mirando cada 1,5s. Medido: con la firma correcta el
     * análisis de un clip de 55s se completa en ~12s totales incluyendo el resto
     * del verbo, así que el resultado está antes de la primera relectura.
     */
    const leer = async () => ({
      clipsEnPista: await contarClips(),
      marcadores: await contarMarcadores(),
      medios: modo === "subclips" ? await contarMedios() : null
    });
    let d = await leer(), movio = cambio(d);
    for (let esperas = 0; !movio && esperas < 4; esperas++) {
      await new Promise((r) => setTimeout(r, 1500));
      d = await leer();
      movio = cambio(d);
    }
    if (movio) { via = etiqueta; despues = d; break; }
    intentos.push(etiqueta + ": no tiró y a los 6s NO cambió nada");
    /* Y SE FRENA ACÁ (2026-09-30). Seguir con la forma siguiente encolaba OTRO análisis si éste todavía
       corría: el análisis es asíncrono, y un clip largo puede pasar de los 6 s. La forma que acepta
       va primera y es la medida; las otras son de respaldo para una firma que cambie, y una firma que
       cambia no acepta. */
    break;
  }

  if (detenido) {
    throw new Error(`La detección de cortes FALLÓ sobre "${donde.nombre}" (${donde.pista}): ${detenido}. ` +
      "NO se probaron las otras formas: relanzar el análisis por otra vía lo repetiría.");
  }
  if (!via && aceptada) {
    throw new Error(`La detección de cortes ARRANCÓ sobre "${donde.nombre}" (${donde.pista}) con ${aceptada}, y a los 6 s ` +
      `no había cambiado nada: puede seguir corriendo, así que NO se probaron las otras formas. Mirá los marcadores ` +
      `o la pista en un rato —con premiere_marcadores o premiere_clips— antes de pedirlo de nuevo. Antes: ` +
      `${antes.clipsEnPista} clip(s) en la pista, ${antes.marcadores} marcador(es).`);
  }

  if (!via) {
    throw new Error(
      `La detección de cortes no produjo NADA sobre "${donde.nombre}" (${donde.pista}) en modo "${modo}". ` +
      `Antes: ${antes.clipsEnPista} clip(s) en la pista, ${antes.marcadores} marcador(es). ` +
      `Intentos: ${intentos.join(" | ")}.` +
      (devoluciones.length ? ` DEVOLVIERON: ${devoluciones.join(" | ")}.` : "") +
      ` LAS OPERACIONES SON → ${queSon}.`
    );
  }

  const desglose = await detalleMarcadores();
  const detectados =
    modo === "cortar" ? despues.clipsEnPista - antes.clipsEnPista
    : modo === "marcar" ? despues.marcadores - antes.marcadores
    : despues.medios - antes.medios;

  return {
    resumen:
      `"${donde.nombre}" (${donde.pista}) · modo ${modo} · vía ${via} · ` +
      `${detectados} corte(s) detectado(s)` +
      (modo === "marcar" ? ` · quedaron en ${JSON.stringify(desglose)}` : "") +
      (modo === "cortar"
        ? ` · la pista pasó de ${antes.clipsEnPista} a ${despues.clipsEnPista} clip(s)`
        : modo === "marcar"
          ? ` · marcadores ${antes.marcadores} → ${despues.marcadores}`
          : ` · medios del proyecto ${antes.medios} → ${despues.medios}`) +
      (intentos.length ? ` · descartadas: ${intentos.length} forma(s)` : "") +
      /*
       * EL UNDO NO ESTÁ CONFIRMADO. Esto no pasa por executeTransaction, así que
       * no hay razón para prometer un Cmd+Z: el plugin de terceros marca
       * `undoSupported: false` para esta misma llamada. Sobre el modo `cortar`,
       * prometer undo y que no lo haya es dejar al usuario con el timeline partido
       * creyendo que lo puede deshacer.
       */
      (modo === "marcar"
        ? " · van sobre el CLIP, no sobre la secuencia; se sacan con premiere_desmarcar pidiendo ese clip"
        : " · OJO: el undo NO está confirmado para esta llamada, no pasa por una transacción") +
      /* Medido el 2026-10-18: el corte de escena parte también el audio vinculado, en los mismos puntos
         (auditoría `audio#13`), y el clip que queda seleccionado es la parte de la izquierda, que existe:
         un `fijar` y un `keyframe` enseguida no tiraron nada (`objetivo#6`). */
      (modo === "cortar" ? " · el audio vinculado se parte con el video, en los mismos puntos" : ""),
    clip: donde.nombre, pista: donde.pista, modo: modo, via: via,
    detectados: detectados, antes: antes, despues: despues,
    seleccion: seleccion && seleccion.resumen ? seleccion.resumen : null,
    intentos: intentos, devoluciones: devoluciones
  };
}

/**
 * Etiquetas de color en el panel de proyecto.
 *
 * Para lo que sirve de verdad: marcar SUPLENTES. Cuando el bridge propone tomas
 * —titulares y alternativas— la lista en texto obliga a ir a buscar cada clip a
 * mano. Con un color el juicio se hace mirando el panel.
 *
 * `Constants.ProjectItemColorLabel` da 15 colores, y OJO que el índice 2 NO
 * EXISTE en el enum: va 0, 1, 3, 4… aunque Premiere muestre 16 slots. Pasar 2 a
 * mano es pasar un valor que la API no declara.
 *
 * Sin `color` sólo LEE, que es el modo seguro por defecto: dice qué tiene puesto
 * cada medio en vez de cambiar nada.
 *
 * Los cambios van en UNA transacción, no una por medio: una ráfaga de
 * transacciones tira Premiere (ver CLAUDE.md). Y se relee cada uno al final,
 * porque que `executeTransaction` devuelva true no prueba que el valor entró.
 */
async function etiquetar(params) {
  const project = await getProyecto();

  const COLORES = {
    violeta: "VIOLET", iris: "IRIS", lavanda: "LAVENDER", ceruleo: "CERULEAN",
    bosque: "FOREST", rosa: "ROSE", mango: "MANGO", purpura: "PURPLE",
    azul: "BLUE", verdeagua: "TEAL", magenta: "MAGENTA", tostado: "TAN",
    verde: "GREEN", marron: "BROWN", amarillo: "YELLOW"
  };
  const ENUM = ppro.Constants.ProjectItemColorLabel;
  const sinTilde = (s) => String(s).toLowerCase()
    .replace(/[áà]/g, "a").replace(/[éè]/g, "e").replace(/[íì]/g, "i")
    .replace(/[óò]/g, "o").replace(/[úù]/g, "u");

  let indice = null, comoSeLlama = null;
  if (params.color !== undefined && params.color !== null) {
    if (typeof params.color === "number") {
      indice = params.color;
      comoSeLlama = Object.keys(ENUM).find((k) => ENUM[k] === indice) || String(indice);
      if (comoSeLlama === String(indice)) {
        throw new Error(
          `El color ${indice} no existe en Constants.ProjectItemColorLabel. ` +
          `Los válidos son: ${Object.entries(ENUM).map(([k, v]) => k + "=" + v).join(", ")}.`
        );
      }
    } else {
      const pedido = sinTilde(params.color);
      const clave = COLORES[pedido] || (ENUM[String(params.color).toUpperCase()] !== undefined ? String(params.color).toUpperCase() : null);
      if (!clave) {
        throw new Error(
          `Color "${params.color}" desconocido. En castellano: ${Object.keys(COLORES).join(", ")}. ` +
          `O el nombre de la API: ${Object.keys(ENUM).join(", ")}.`
        );
      }
      indice = ENUM[clave];
      comoSeLlama = clave;
    }
  }

  const pedidos = Array.isArray(params.medios) ? params.medios.map(String)
    : params.medio ? [String(params.medio)] : null;

  /*
   * ESCRIBIR EXIGE OBJETIVO. Sin `medios`, el recorrido junta TODO el panel de
   * proyecto —secuencias y capas de ajuste incluidas, que también tienen etiqueta—
   * así que un `{color: "verde"}` suelto repinta el proyecto entero de un saque y
   * borra el código de colores que el usuario venía usando a mano. Leer sin
   * objetivo sí es útil y sigue permitido.
   */
  if (params.color !== undefined && params.color !== null && !pedidos) {
    throw new Error(
      "Para ESCRIBIR hace falta `medios` (o `medio`): sin objetivo se etiquetaría " +
      "todo el panel de proyecto, secuencias incluidas. Sin `color` el verbo sólo lee, " +
      "y ahí sí vale pedirlo sobre todo."
    );
  }

  /*
   * UNA SOLA PASADA por el proyecto, no una por nombre pedido. Con 137 medios y
   * 30 suplentes, una pasada por nombre son 4000 lecturas en ráfaga, que es el
   * patrón que ya crasheó Premiere con el proyecto real del usuario.
   *
   * Y se cuenta por MULTIPLICIDAD: los nombres no son únicos —`importFiles` no
   * deduplica— así que un Set haría entrar cuatro copias como una y el informe
   * diría "4 de 4" con tres afuera. Eso ya pasó en `moverABin`.
   */
  const encontrados = [];
  const todos = [];
  let saltados = 0;
  const recorrer = async (carpeta, prof) => {
    if (prof > 8) return;
    const hijos = await hijosDe(carpeta);
    if (!hijos) return;
    for (let i = 0; i < hijos.length; i++) {
      const n = nombreDeItem(hijos[i]);
      if (n === null) { saltados++; continue; }
      const sub = await hijosDe(hijos[i]);
      if (sub === null) {
        todos.push(n);
        if (!pedidos) { encontrados.push({ nombre: n, item: hijos[i], pedido: null }); continue; }
        // Exacto primero: un parcial puede agarrar de más y etiquetar lo que no era. En NFC los dos lados:
        // un nombre copiado de una ruta viene en NFD y no encontraba al medio (auditoría, `relectura#11`).
        const exacto = pedidos.find((p) => igualN(p, n));
        const parcial = exacto ? null : pedidos.find((p) => contieneN(n, p));
        if (exacto || parcial) encontrados.push({ nombre: n, item: hijos[i], pedido: exacto || parcial, porParcial: !exacto });
      } else await recorrer(hijos[i], prof + 1);
    }
  };
  await recorrer(await project.getRootItem(), 0);

  if (pedidos && !encontrados.length) {
    throw new Error(
      `Ninguno de los ${pedidos.length} medio(s) pedidos está en el proyecto. ` +
      `Hay ${todos.length}: ${todos.slice(0, 20).join(", ")}${todos.length > 20 ? "…" : ""}.`
    );
  }

  // Lo que hay puesto AHORA, siempre: es el "antes" y también el modo de lectura.
  const leer = async (item) => {
    try {
      const ci = ppro.ClipProjectItem.cast(item);
      const v = await ci.getColorLabelIndex();
      const n = Object.keys(ENUM).find((k) => ENUM[k] === Number(v));
      return { indice: Number(v), nombre: n || null };
    } catch (e) { return { indice: null, nombre: null, error: e && e.message ? e.message : String(e) }; }
  };
  for (const e of encontrados) e.antes = await leer(e.item);

  if (indice === null) {
    const porColor = {};
    for (const e of encontrados) {
      const k = e.antes.nombre || ("índice " + e.antes.indice);
      (porColor[k] = porColor[k] || []).push(e.nombre);
    }
    return {
      resumen:
        `${encontrados.length} medio(s) · ` +
        Object.keys(porColor).map((k) => `${k}: ${porColor[k].length}`).join(" · ") +
        " · SOLO LEÍDO, pasá `color` para escribir",
      total: encontrados.length,
      porColor: porColor,
      medios: encontrados.map((e) => ({ nombre: e.nombre, color: e.antes.nombre, indice: e.antes.indice }))
    };
  }

  // UNA transacción para todos.
  let ok = false, error = null;
  try {
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => {
        for (const e of encontrados) {
          const ci = ppro.ClipProjectItem.cast(e.item);
          a.addAction(ci.createSetColorLabelAction(indice));
        }
      }, `etiquetar ${encontrados.length} medio(s) en ${comoSeLlama}`);
    });
  } catch (err) { error = err && err.message ? err.message : String(err); }
  if (error) throw new Error(`No se pudo etiquetar: ${error}`);

  // Y SE RELEE cada uno: el booleano de la transacción no prueba que entró.
  let quedaron = 0, yaEstaban = 0;
  const fallaron = [];
  for (const e of encontrados) {
    e.despues = await leer(e.item);
    if (e.despues.indice === indice) { quedaron++; if (e.antes.indice === indice) yaEstaban++; }
    else fallaron.push(`${e.nombre} quedó en ${e.despues.nombre || e.despues.indice}`);
  }
  /* Los pedidos que no engancharon ningún medio se dicen: el resumen contaba sobre los ENCONTRADOS, y
     con 4 pedidos y uno afuera decía «3 de 3» (auditoría 2026-10-17, `relectura#11`). */
  const sinMedio = pedidos ? pedidos.filter((p) => !encontrados.some((e) => e.pedido === p)) : [];

  const porParcial = encontrados.filter((e) => e.porParcial).map((e) => `"${e.pedido}"→"${e.nombre}"`);
  return {
    resumen:
      `${quedaron} de ${encontrados.length} medio(s) en ${comoSeLlama} (índice ${indice})` +
      (ok ? "" : " · OJO: executeTransaction devolvió false") +
      (fallaron.length ? ` · NO ENTRÓ en ${fallaron.length}: ${fallaron.slice(0, 5).join(", ")}` : "") +
      (porParcial.length ? ` · ${porParcial.length} por coincidencia PARCIAL: ${porParcial.slice(0, 5).join(", ")}` : "") +
      (yaEstaban ? ` · ${yaEstaban} ya estaba(n) en ese color` : "") +
      (sinMedio.length ? ` · NO ESTÁN en el proyecto ${sinMedio.length} de los ${pedidos.length} pedidos: ` +
        sinMedio.slice(0, 5).map((p) => `"${p}"`).join(", ") : "") +
      (saltados ? ` · OJO: ${saltados} item(s) del panel no se pudieron leer y se saltearon` : "") +
      /* Sin transacción no hay Cmd+Z: decir «un Cmd+Z lo saca» ahí hacía deshacer lo último del editor
         (auditoría 2026-10-17, `tandas#13`). */
      (ok ? " · un Cmd+Z lo saca (una sola transacción)" : " · la transacción no corrió: no hay Cmd+Z que hacer"),
    color: comoSeLlama, indice: indice,
    pedidos: pedidos ? pedidos.length : null,
    sinMedio: sinMedio,
    transacciones: ok ? 1 : 0,
    encontrados: encontrados.length, quedaron: quedaron, yaEstaban: yaEstaban,
    fallaron: fallaron,
    porCoincidenciaParcial: porParcial,
    medios: encontrados.map((e) => ({ nombre: e.nombre, antes: e.antes.nombre, despues: e.despues.nombre }))
  };
}

/**
 * Interpretación de material: los fps con que Premiere LEE un medio.
 *
 * Para lo que hace falta ahora mismo: los clips generados de Kling vienen a 24fps
 * y la secuencia va a 25, así que Premiere los conforma y hay que corregirlos a
 * mano uno por uno en Modify > Interpret Footage.
 *
 * OJO que esto NO es la velocidad del clip ni los fps de la secuencia: cambia con
 * qué cadencia se lee el ARCHIVO, así que un medio de 24fps interpretado a 25 dura
 * menos y va un 4% más rápido.
 *
 * MEDIDO el 2026-08-19, y es más específico de lo que se suponía: sobre un clip ya
 * puesto en el timeline, la DURACIÓN no se mueve —siguió midiendo 55,20s— pero el
 * CONTENIDO sí. Comparando el cuadro del segundo 30 de la secuencia con 24 y con 25
 * fps, los md5 son distintos. Así que reinterpretar **desincroniza una edición ya
 * hecha**: el clip mide lo mismo y muestra otra cosa, y los cortes que se hicieron
 * contra ese material quedan corridos.
 *
 * La lección de proceso: el verbo informaba "afecta a todas las secuencias que lo
 * usen", que sonaba bien y no decía nada útil. Lo que hacía falta era mirar el
 * cuadro.
 *
 * Sin `fps` sólo LEE, y de paso informa la FORMA de lo que devuelve cada getter.
 * Eso es a propósito: la lección de `setVideoFrameRate` fue que cuando un getter y
 * un setter son de la misma propiedad, la forma que devuelve el getter es la
 * primera que hay que probar en el setter — y ahí se perdió una vuelta entera
 * porque el lector estaba roto y se culpó al escritor.
 */
async function interpretar(params) {
  const project = await getProyecto();
  if (!params.medio) throw new Error("Falta `medio`: el nombre del medio del panel de proyecto.");

  const encontrado = await buscarMedio(project, params.medio);
  let clipItem = null;
  try { clipItem = ppro.ClipProjectItem.cast(encontrado); } catch (e) { clipItem = null; }
  if (!clipItem) throw new Error(`No se pudo castear "${String(encontrado.name)}" a ClipProjectItem.`);

  const describir = (v) => {
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    if (typeof v !== "object") return `${typeof v} ${String(v)}`;
    let claves = [];
    try { claves = Object.getOwnPropertyNames(v).slice(0, 10); } catch (e) { claves = []; }
    return `objeto {${claves.join(", ")}} → ${String(v)}`;
  };

  const leer = async () => {
    let fi = null, err = null;
    try { fi = await clipItem.getFootageInterpretation(); }
    catch (e) { err = e && e.message ? e.message : String(e); }
    if (!fi) return { error: err || "getFootageInterpretation devolvió vacío" };
    const out = { formas: {} };
    for (const [nombre, fn] of [
      ["fps", () => fi.getFrameRate()],
      ["par", () => fi.getPixelAspectRatio()],
      ["campos", () => fi.getFieldType()],
      ["alpha", () => fi.getAlphaUsage()]
    ]) {
      try {
        const v = await fn();
        out[nombre] = typeof v === "object" && v !== null && v.value !== undefined ? v.value : v;
        out.formas[nombre] = describir(v);
      } catch (e) { out[nombre] = null; out.formas[nombre] = "tiró: " + (e && e.message ? e.message : e); }
    }
    out.fi = fi;
    return out;
  };

  const antes = await leer();
  if (antes.error) throw new Error(`No se pudo leer la interpretación de "${String(encontrado.name)}": ${antes.error}`);

  if (params.fps === undefined || params.fps === null) {
    return {
      resumen:
        `"${String(encontrado.name)}" · ${antes.fps} fps · PAR ${antes.par} · campos ${antes.campos} · alpha ${antes.alpha}` +
        " · SOLO LEÍDO, pasá `fps` para cambiarlo" +
        ` · formas: ${JSON.stringify(antes.formas)}`,
      medio: String(encontrado.name),
      fps: antes.fps, par: antes.par, campos: antes.campos, alpha: antes.alpha,
      formas: antes.formas
    };
  }

  const pedido = Number(params.fps);
  if (!(pedido > 0)) throw new Error(`Los fps pedidos no son un número válido: ${params.fps}`);

  /*
   * DOS RUTAS y se prueban las dos, mirando el efecto y no si tiró.
   *
   * La corta es `createSetOverrideFrameRateAction`, que declara aridad 1. La larga
   * es modificar el FootageInterpretation y commitearlo con
   * `createSetFootageInterpretationAction`. Cuál anda no está documentado.
   *
   * El valor se prueba en el orden que sugiere el getter: si devolvió {value},
   * primero el número pelado igual —porque `.value` es el desempaquetado— y después
   * las envolturas.
   */
  const formas = [];
  formas.push(["createSetOverrideFrameRateAction(número)", () => {
    let ok = false;
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => {
        a.addAction(clipItem.createSetOverrideFrameRateAction(pedido));
      }, "interpretar fps");
    });
    return ok;
  }]);
  formas.push(["setFrameRate + createSetFootageInterpretationAction", () => {
    antes.fi.setFrameRate(pedido);
    let ok = false;
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => {
        a.addAction(clipItem.createSetFootageInterpretationAction(antes.fi));
      }, "interpretar fps");
    });
    return ok;
  }]);

  const intentos = [];
  const devoluciones = [];
  let via = null, despues = null;
  const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
  let primera = true;
  for (const [etiqueta, fn] of formas) {
    if (!primera) await esperar(1200);   // no encadenar transacciones
    primera = false;
    let dev;
    try { dev = await fn(); }
    catch (e) { intentos.push(etiqueta + ": " + (e && e.message ? e.message : e)); continue; }
    devoluciones.push(etiqueta + " → " + JSON.stringify(dev));
    if (dev === false) { intentos.push(etiqueta + ": executeTransaction devolvió false"); continue; }
    // SE RELEE: el booleano no prueba que el valor entró.
    const d = await leer();
    if (d.fps !== null && Math.abs(Number(d.fps) - pedido) < 0.001) { via = etiqueta; despues = d; break; }
    intentos.push(`${etiqueta}: no tiró pero quedó en ${d.fps} y se pidió ${pedido}`);
  }

  if (!via) {
    throw new Error(
      `No se pudo interpretar "${String(encontrado.name)}" a ${pedido} fps. Estaba en ${antes.fps}. ` +
      `Intentos: ${intentos.join(" | ")}.` +
      (devoluciones.length ? ` DEVOLVIERON: ${devoluciones.join(" | ")}.` : "") +
      ` La forma del getter era: ${antes.formas.fps}.`
    );
  }

  return {
    resumen:
      `"${String(encontrado.name)}" · ${antes.fps} → ${despues.fps} fps · vía ${via}` +
      (intentos.length ? ` · descartadas: ${intentos.length} forma(s)` : "") +
      " · CAMBIA EL MEDIO: la duración de los clips ya puestos NO se mueve, pero el" +
      " CONTENIDO adentro sí, así que DESINCRONIZA cualquier corte hecho contra este material" +
      " (medido comparando el cuadro del mismo instante: md5 distinto)" +
      " · un Cmd+Z lo saca",
    medio: String(encontrado.name),
    fpsAntes: antes.fps, fpsDespues: despues.fps, via: via,
    par: despues.par, campos: despues.campos, alpha: despues.alpha,
    intentos: intentos, devoluciones: devoluciones
  };
}

/**
 * Proxies: adjuntar una versión liviana de un medio para editar fluido.
 *
 * `ClipProjectItem` da `canProxy`, `hasProxy`, `getProxyPath` y `attachProxy`.
 * Sirve con material pesado —4K vertical, por ejemplo— donde el timeline se
 * arrastra: se edita con el proxy y se exporta con el original, sin tocar la
 * edición.
 *
 * Sin `archivo` sólo LEE: si el medio admite proxy, si ya tiene uno y cuál.
 *
 * `attachProxy` declara aridad 0 y miente, como el resto de esta API. El
 * antecedente de ExtendScript es `attachProxy(rutaMedia, isHiRes)` con isHiRes en
 * 0/1, así que se enumeran esas formas y la prueba NO es que no tire: es que
 * `hasProxy` pase de false a true y que `getProxyPath` devuelva la ruta pedida.
 *
 * El proxy tiene que EXISTIR en disco antes de adjuntarlo. Premiere no lo genera
 * desde acá: eso es Media Encoder, o se hace con ffmpeg y se adjunta.
 */
async function proxy(params) {
  const project = await getProyecto();
  if (!params.medio) throw new Error("Falta `medio`: el nombre del medio del panel de proyecto.");

  const encontrado = await buscarMedio(project, params.medio);
  let clipItem = null;
  try { clipItem = ppro.ClipProjectItem.cast(encontrado); } catch (e) { clipItem = null; }
  if (!clipItem) throw new Error(`No se pudo castear "${String(encontrado.name)}" a ClipProjectItem.`);

  const estado = async () => {
    const o = {};
    for (const [k, fn] of [
      ["puede", () => clipItem.canProxy()],
      ["tiene", () => clipItem.hasProxy()],
      ["ruta", () => clipItem.getProxyPath()],
      ["original", () => clipItem.getMediaFilePath()]
    ]) {
      try { const v = await fn(); o[k] = typeof v === "object" && v !== null ? String(v) : v; }
      catch (e) { o[k] = null; o[k + "Error"] = e && e.message ? e.message : String(e); }
    }
    return o;
  };

  const antes = await estado();

  if (!params.archivo) {
    return {
      resumen:
        `"${String(encontrado.name)}" · admite proxy: ${antes.puede} · tiene: ${antes.tiene}` +
        (antes.tiene && antes.ruta ? ` · proxy en ${antes.ruta}` : "") +
        (antes.original ? ` · original en ${antes.original}` : "") +
        " · SOLO LEÍDO, pasá `archivo` para adjuntar uno",
      medio: String(encontrado.name), ...antes
    };
  }

  const ruta = String(params.archivo);
  if (antes.puede === false) {
    throw new Error(`"${String(encontrado.name)}" dice canProxy() = false: este medio no admite proxy.`);
  }

  /*
   * Se comprueba que el archivo EXISTA antes de adjuntarlo. Adjuntar una ruta que
   * no está deja un proxy roto que Premiere marca offline recién al reproducir, y
   * eso se lee como un problema del medio original.
   */
  let existe = false;
  try { existe = !!(await uxp.storage.localFileSystem.getEntryWithUrl("file:" + ruta)); }
  catch (e) { existe = false; }
  if (!existe) throw new Error(`El proxy "${ruta}" no está en disco. Generalo primero (Media Encoder o ffmpeg).`);

  const formas = [
    ["attachProxy(ruta, 0)", () => clipItem.attachProxy(ruta, 0)],
    ["attachProxy(ruta, false)", () => clipItem.attachProxy(ruta, false)],
    ["attachProxy(ruta)", () => clipItem.attachProxy(ruta)],
    ["attachProxy(ruta, 1)", () => clipItem.attachProxy(ruta, 1)],
    ["attachProxy(ruta, 0) dentro de lockedAccess", () => {
      let r = null;
      project.lockedAccess(() => { r = clipItem.attachProxy(ruta, 0); });
      return r;
    }]
  ];

  const intentos = [];
  const devoluciones = [];
  let via = null, despues = null;
  const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
  let primera = true;
  for (const [etiqueta, fn] of formas) {
    if (!primera) await esperar(1200);
    primera = false;
    let dev;
    try { dev = await fn(); }
    catch (e) { intentos.push(etiqueta + ": " + (e && e.message ? e.message : e)); continue; }
    devoluciones.push(etiqueta + " → " + JSON.stringify(dev === undefined ? "undefined" : dev));
    if (dev === false) { intentos.push(etiqueta + ": devolvió false"); continue; }
    const d = await estado();
    /*
     * La prueba es hasProxy Y LA RUTA COMPLETA. `hasProxy` solo podría venir de un
     * intento anterior, y comparar sólo el nombre de archivo da falso positivo con
     * dos proxies homónimos en carpetas distintas — que es lo normal si se guarda
     * un "X_PROXY.mp4" al lado de cada medio.
     */
    /* Sin la barra final y en NFC: la ruta que devuelve la API viene en NFD, y una pedida en NFC no la
       reconocía —probaba la forma siguiente, sin `detachProxy`— (auditoría 2026-10-17, `relectura#14`).
       Se llamaba `norm` y tapaba al global. */
    const sinBarra = (s) => norm(String(s || "").replace(/\/+$/, ""));
    const mismaRuta = d.ruta && sinBarra(d.ruta) === sinBarra(ruta);
    if (d.tiene === true && mismaRuta) { via = etiqueta; despues = d; break; }
    intentos.push(`${etiqueta}: no tiró pero quedó tiene=${d.tiene} ruta=${d.ruta}`);
  }

  if (!via) {
    throw new Error(
      `No se pudo adjuntar el proxy a "${String(encontrado.name)}". ` +
      `Antes: tiene=${antes.tiene}, ruta=${antes.ruta}. Intentos: ${intentos.join(" | ")}.` +
      (devoluciones.length ? ` DEVOLVIERON: ${devoluciones.join(" | ")}.` : "")
    );
  }

  return {
    resumen:
      `"${String(encontrado.name)}" · proxy adjuntado vía ${via} · tiene: ${antes.tiene} → ${despues.tiene}` +
      ` · ruta ${despues.ruta}` +
      (intentos.length ? ` · descartadas: ${intentos.length} forma(s)` : "") +
      " · el proxy es del MEDIO: vale en toda secuencia que lo tenga, y el export sigue" +
      " saliendo del ORIGINAL" +
      " · ADJUNTAR NO ES USAR: Premiere reproduce el proxy sólo con Toggle Proxies activado" +
      " en el monitor de programa" +
      " · y NO hay detachProxy en la API: para sacarlo hay que hacerlo a mano en Premiere",
    medio: String(encontrado.name), via: via,
    antes: antes, despues: despues,
    intentos: intentos, devoluciones: devoluciones
  };
}

/**
 * Un subclip: un pedazo con nombre de un medio, en el panel de proyecto.
 *
 * Sirve para partir una toma larga en selects nombrados sin cortar nada en el
 * timeline: el subclip apunta al mismo archivo con otro in/out.
 *
 * `createSubClipAction` declara aridad 0 y miente: es `(nombre, inicio, fin, límitesDuros, { takeVideo,
 * takeAudio })`, con el último opcional. No es la de ExtendScript, con seis sueltos.
 *
 * La prueba NO es que la transacción devuelva true: es que aparezca un ProjectItem
 * NUEVO con el nombre pedido. Se cuenta antes y después.
 */
async function subclip(params) {
  const project = await getProyecto();
  if (!params.medio) throw new Error("Falta `medio`: el nombre del medio a recortar.");
  if (!params.nombre) throw new Error("Falta `nombre`: cómo se va a llamar el subclip.");
  const desde = Number(params.desde);
  const hasta = Number(params.hasta);
  if (!(hasta > desde) || !(desde >= 0)) {
    throw new Error(`El rango no avanza: desde ${params.desde} hasta ${params.hasta}.`);
  }

  const encontrado = await buscarMedio(project, params.medio);
  let clipItem = null;
  try { clipItem = ppro.ClipProjectItem.cast(encontrado); } catch (e) { clipItem = null; }
  if (!clipItem) throw new Error(`No se pudo castear "${String(encontrado.name)}" a ClipProjectItem.`);

  /* Recorrido único del panel: se listan los nombres para saber si el subclip
   * apareció y para no chocar con uno que ya exista. */
  let saltados = 0;
  const nombres = async () => {
    const out = [];
    const ver = async (item, prof) => {
      if (prof > 8) return;
      const hijos = await hijosDe(item);
      if (!hijos) return;
      for (let i = 0; i < hijos.length; i++) {
        const n0 = nombreDeItem(hijos[i]);
        if (n0 === null) { saltados++; continue; }
        const sub = await hijosDe(hijos[i]);
        if (sub === null) out.push(n0);
        else await ver(hijos[i], prof + 1);
      }
    };
    await ver(await project.getRootItem(), 0);
    return out;
  };
  const antes = await nombres();
  /* En NFC: si Premiere normaliza el nombre, el subclip creado no se reconocía y se probaba la forma
     siguiente, que creaba OTRO (auditoría 2026-10-17, `relectura#15`). */
  const hayUno = (lista) => lista.some((n) => igualN(n, params.nombre));
  if (hayUno(antes)) {
    throw new Error(`Ya hay un item llamado "${params.nombre}" en el proyecto. Elegí otro nombre.`);
  }

  /*
   * LOS BORDES VAN AL CUADRO MÁS CERCANO DEL MEDIO (2026-10-18, medido). Premiere BAJA el largo de un subclip
   * al cuadro: pedido de 74,5 cuadros entró con 74, y de 75,5 con 75. Así, un rango apenas debajo de un borde
   * —0–14,733333 a 30 fps, que son 441,99999 cuadros— perdía uno entero, la trampa de `armarSecuencia`
   * (auditoría 2026-10-17, `cuadro#11`). La grilla es la del MEDIO, porque el subclip vive en su tiempo, y sale
   * de su interpretación; sin fps legible —una imagen, un audio— los bordes van como vinieron.
   */
  let fpsMedio = null;
  try {
    const fi = await clipItem.getFootageInterpretation();
    const v = fi ? await fi.getFrameRate() : null;
    fpsMedio = Number(v && typeof v === "object" && v.value !== undefined ? v.value : v);
  } catch (e) { fpsMedio = null; }
  const tpfMedio = isFinite(fpsMedio) && fpsMedio > 0 ? Math.round(TICKS_POR_SEGUNDO / fpsMedio) : null;
  const kDesde = ticksAlCuadro(Math.round(desde * TICKS_POR_SEGUNDO), tpfMedio);
  const kHasta = ticksAlCuadro(Math.round(hasta * TICKS_POR_SEGUNDO), tpfMedio);
  const tDesde = ppro.TickTime.createWithTicks(String(kDesde)), tHasta = ppro.TickTime.createWithTicks(String(kHasta));
  const desdeQ = kDesde / TICKS_POR_SEGUNDO, hastaQ = kHasta / TICKS_POR_SEGUNDO;
  const alCuadro = Math.abs(desdeQ - desde) > 0.0005 || Math.abs(hastaQ - hasta) > 0.0005
    ? `bordes al cuadro del medio (${fpsMedio} fps): ${desde}–${hasta} → ${Number(desdeQ.toFixed(3))}–${Number(hastaQ.toFixed(3))}`
    : null;
  if (!(kHasta > kDesde)) {
    throw new Error(`El rango ${desde}–${hasta} no llega a un cuadro del medio (${fpsMedio} fps). NO se creó nada.`);
  }

  const dur = params.duros === undefined ? true : !!params.duros;
  /*
   * EL QUINTO ARGUMENTO ES UN OBJETO, `{ takeVideo, takeAudio }`, Y POR DEFECTO PIDE LOS DOS (2026-11-19). Con un
   * medio al que le falta uno de los dos, la forma de cuatro argumentos committea y no crea nada: medido en un 2×2
   * —el mismo material con y sin audio, de un archivo real y de uno generado—, entra con audio y no entra sin él;
   * y con un WAV, el 2026-10-18. La firma de seis argumentos de ExtendScript (..., video, audio) no existe acá:
   * contesta «Illegal Parameter type», y por eso se creyó que no había cómo. Sale de la documentación de Adobe.
   *
   * Sin `tomar` se prueba primero con los dos y, si no aparece nada, sólo video y después sólo audio: cada una que
   * committea sin crear nada es una transacción más, y el resumen cuenta los Cmd+Z. Con `tomar` va ésa sola.
   */
  const TOMAS = {
    ambos: ["video y audio", () => clipItem.createSubClipAction(params.nombre, tDesde, tHasta, dur)],
    video: ["sólo video", () => clipItem.createSubClipAction(params.nombre, tDesde, tHasta, dur, { takeVideo: true, takeAudio: false })],
    audio: ["sólo audio", () => clipItem.createSubClipAction(params.nombre, tDesde, tHasta, dur, { takeVideo: false, takeAudio: true })]
  };
  if (params.tomar !== undefined && !TOMAS[params.tomar]) {
    throw new Error(`\`tomar\` es "ambos", "video" o "audio", no "${params.tomar}". NO se creó nada.`);
  }
  const formas = params.tomar ? [TOMAS[params.tomar]] : [TOMAS.ambos, TOMAS.video, TOMAS.audio];

  const intentos = [];
  let via = null, despues = null, corridas = 0;
  const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
  let primera = true;
  for (const [etiqueta, hacer] of formas) {
    if (!primera) await esperar(1200);
    primera = false;
    let ok = false, error = null;
    try {
      project.lockedAccess(() => {
        ok = transaccion(project, (a) => { a.addAction(hacer()); }, "crear el subclip");
      });
    } catch (e) { error = e && e.message ? e.message : String(e); }
    if (error) { intentos.push(etiqueta + ": " + error); continue; }
    corridas++;   // se entró en la transacción: es un Cmd+Z, cree algo o no
    if (!ok) { intentos.push(etiqueta + ": executeTransaction devolvió false"); continue; }
    const ahora = await nombres();
    if (hayUno(ahora)) { via = etiqueta; despues = ahora; break; }
    intentos.push(`${etiqueta}: committeó pero NO apareció "${params.nombre}"`);
  }

  if (!via) {
    throw new Error(
      `No se pudo crear el subclip "${params.nombre}" de "${String(encontrado.name)}". ` +
      `El proyecto tenía ${antes.length} item(s). Intentos: ${intentos.join(" | ")}.` +
      (corridas ? ` Corrieron ${corridas} transacción(es) que no crearon nada: son ${corridas} Cmd+Z.` : "")
    );
  }

  return {
    resumen:
      `Subclip "${params.nombre}" de "${String(encontrado.name)}" · ${desdeQ.toFixed(2)}–${hastaQ.toFixed(2)}s ` +
      `(${(hastaQ - desdeQ).toFixed(2)}s)` + (alCuadro ? ` · ${alCuadro}` : "") +
      ` · tomó ${via} · el panel pasó de ${antes.length} a ${despues.length} item(s)` +
      (dur ? " · con límites duros" : " · sin límites duros: se puede extender más allá del rango") +
      (intentos.length ? ` · antes se probó sin que apareciera nada: ${intentos.map((t) => t.split(":")[0]).join(", ")}` : "") +
      (saltados ? ` · OJO: ${saltados} item(s) del panel no se pudieron leer y se saltearon` : "") +
      (corridas === 1 ? " · un Cmd+Z lo saca" : ` · corrieron ${corridas} transacciones: se deshace con ${corridas} Cmd+Z`),
    tomo: via, transacciones: corridas,
    subclip: params.nombre, medio: String(encontrado.name),
    desde: desdeQ, hasta: hastaQ, dura: Number((hastaQ - desdeQ).toFixed(3)),
    desdePedido: desde, hastaPedido: hasta, fpsMedio: isFinite(fpsMedio) ? fpsMedio : null,
    itemsAntes: antes.length, itemsDespues: despues.length,
    via: via, intentos: intentos
  };
}

/**
 * Renombrar una PISTA de la secuencia.
 *
 * Verbo aparte y no un modo de `renombrar` a propósito: ahí `pista` sirve para
 * UBICAR un clip, y darle un segundo significado en el mismo verbo haría que
 * `{pista: "V2", nuevo: "X"}` fuera ambiguo entre renombrar el clip de V2 y
 * renombrar la pista V2. Dos cosas distintas, dos verbos.
 *
 * `createSetNameAction` está tanto en VideoTrack como en AudioTrack.
 *
 * MEDIDO: un string VACÍO no devuelve la pista al default, le pone el nombre literal
 * "". Estuvo escrito acá que sí —sin probarlo— y es falso. **No se conoce forma de
 * restaurar el nombre dinámico** ("Video 2", que Premiere deriva del índice): sólo se
 * puede escribir un literal que se vea igual. Por eso el verbo AVISA cuando se le
 * pasa vacío, en vez de prometer un reset que no hace.
 */
async function renombrarPista(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  if (typeof params.nuevo !== "string") {
    throw new Error("Falta `nuevo`: el nombre que va a tener la pista.");
  }
  const etiqueta = String(params.pista || "").trim().toUpperCase();
  const m = /^([VA])(\d+)$/.exec(etiqueta);
  if (!m) throw new Error(`Falta \`pista\` con formato "V2" o "A1". Vino: "${params.pista}".`);
  const esAudio = m[1] === "A";
  const idx = Number(m[2]) - 1;   // en el timeline V1 es la primera

  const cuantas = esAudio ? await sequence.getAudioTrackCount() : await sequence.getVideoTrackCount();
  if (idx < 0 || idx >= cuantas) {
    throw new Error(`La secuencia tiene ${cuantas} pista(s) de ${esAudio ? "audio" : "video"}, y se pidió ${etiqueta}.`);
  }
  const track = esAudio ? await sequence.getAudioTrack(idx) : await sequence.getVideoTrack(idx);
  if (!track) throw new Error(`No se pudo tomar la pista ${etiqueta}.`);

  const antes = String(track.name);
  // El vacío se acepta pero se avisa: no es un reset, es un nombre vacío.
  const esVacio = params.nuevo === "";

  let ok = false, error = null;
  try {
    project.lockedAccess(() => {
      ok = transaccion(project, (a) => {
        a.addAction(track.createSetNameAction(params.nuevo));
      }, "renombrar la pista");
    });
  } catch (e) { error = e && e.message ? e.message : String(e); }

  /* SE RELEE. El booleano no prueba que el nombre entró, y acá además hay que volver
   * a PEDIR la pista: el objeto viejo puede tener el nombre cacheado. */
  const track2 = esAudio ? await sequence.getAudioTrack(idx) : await sequence.getVideoTrack(idx);
  const despues = String(track2 ? track2.name : "");
  const quedo = igualN(despues, params.nuevo);   // en NFC: ver `relectura#21` de la auditoría del 2026-10-17

  return {
    resumen:
      `${etiqueta}: "${antes}" → "${despues}"` +
      (esVacio ? " · OJO: vacío NO es volver al default, es un nombre VACÍO; el default dinámico no se puede restaurar por API" : "") +
      (quedo ? " · un Cmd+Z lo saca"
             : ` · NO QUEDÓ COMO SE PIDIÓ ("${params.nuevo}"), transacción ${ok}` + (error ? ` · ${error}` : "")),
    pista: etiqueta, antes: antes, despues: despues, quedo: quedo, transaccion: ok
  };
}


/*
 * Desactiva o reactiva clips: el ojito del clip, no el de la pista.
 *
 * Existe por los SUPLENTES. Poniendo alternativas en las pistas de arriba, tapan al corte
 * —en Premiere gana la de arriba—, así que la secuencia no se puede ver. Desactivadas
 * quedan a la vista en el timeline como opciones y no interfieren con la reproducción.
 *
 * `createSetDisabledAction` e `isDisabled` viven en `VideoClipTrackItem`, los dos
 * reflejados el 2026-08-20 antes de escribir esto.
 *
 * SIN `indice` NI `nombre` opera sobre LA PISTA ENTERA, y eso es a propósito: el caso real
 * son sesenta suplentes, y sesenta transacciones en ráfaga tiran Premiere con SIGSEGV. Van
 * todas en UNA.
 *
 * Y exige objetivo: un `{}` suelto desactivaría la secuencia entera, que es la clase de
 * sorpresa que este repo ya pagó con `etiquetar`.
 */
async function desactivar(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const activar = params.activar === true;      // por default DESACTIVA
  const etiqueta = typeof params.pista === "number" ? "V" + params.pista
    : typeof params.pista === "string" ? params.pista.toUpperCase() : null;
  const unoSolo = typeof params.indice === "number" || typeof params.nombre === "string";

  if (!etiqueta && !unoSolo) {
    throw new Error(
      "Falta objetivo: `pista` (\"V2\") para toda la pista, o `pista`+`indice`, o `nombre`. " +
      "Sin objetivo esto desactivaría la secuencia entera."
    );
  }

  /* Los clips a tocar. */
  let items = [], donde = "";
  if (unoSolo) {
    const e = await ubicarClip(sequence, params);
    items = [{ clip: e.clip, nombre: e.nombre, pista: e.pista, indice: e.indice }];
    donde = `${e.pista}[${e.indice}] "${e.nombre}"`;
  } else {
    const m = /^([VA])(\d+)$/.exec(etiqueta);
    if (!m) throw new Error(`\`pista\` tiene que ser "V2" o "A1". Vino: "${params.pista}".`);
    const esAudio = m[1] === "A";
    const idx = Number(m[2]) - 1;
    const cuantas = esAudio ? await sequence.getAudioTrackCount() : await sequence.getVideoTrackCount();
    if (idx < 0 || idx >= cuantas) {
      throw new Error(`La secuencia tiene ${cuantas} pista(s) de ${esAudio ? "audio" : "video"}, y se pidió ${etiqueta}.`);
    }
    const track = esAudio ? await sequence.getAudioTrack(idx) : await sequence.getVideoTrack(idx);
    const its = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    for (let i = 0; i < its.length; i++) {
      if (!its[i]) continue;   // el hueco de getTrackItems: el índice se conserva para releer
      items.push({ clip: its[i], nombre: String(await its[i].getName()), pista: etiqueta, indice: i });
    }
    donde = `${etiqueta} entera (${items.length} clip(s))`;
  }
  if (!items.length) return { resumen: `${donde}: no hay clips, NO CAMBIÓ NADA.`, tocados: 0 };

  /*
   * LOS VINCULADOS, con UNA sola pasada sobre las pistas del otro tipo.
   *
   * `buscarVinculados` recorre TODAS las pistas por CADA clip. Este verbo existe
   * para tandas de sesenta suplentes, asi que llamarlo por clip serian sesenta
   * recorridos — el patron de ~139.000 llamadas que la revision del 2026-08-20
   * puso primero en la lista de lo que puede destruir trabajo. Aca se indexa el
   * otro tipo UNA vez y se empareja por (origen, inicioTicks, finTicks), que es
   * exactamente la regla de `buscarVinculados`, pagada una vez y no N.
   *
   * Por que hace falta: sin esto, apagar V2 dejaba SONANDO A2. Ya mordio — el
   * paliativo fue mutear A2/A3/A4 a mano en CORTE.
   */
  const traerSocios = params.vinculados !== false;
  /*
   * `socios[n]` son TODOS los del clip n. Hasta el 2026-09-24 el índice guardaba UNO por clave —el
   * primero que aparecía—, y una ISO de 6 streams quedaba con 5 sonando mientras el resumen decía
   * «1 de 1 vinculado también». `dudosos` son los clips cuyo socio no se puede atribuir sin
   * adivinar: dos planos del mismo medio en el mismo instante. Ver `sociosDe`.
   */
  const socios = items.map(() => []);
  const dudosos = [];
  if (traerSocios) {
    for (const tipo of ["V", "A"]) {
      const cuales = [];
      items.forEach((it, n) => { if (it.pista[0] === tipo) cuales.push(n); });
      if (!cuales.length) continue;
      const res = await sociosDe(sequence, cuales.map((n) => items[n].clip), tipo === "V");
      res.forEach((r, j) => {
        socios[cuales[j]] = r.socios;
        if (r.motivo) dudosos.push(`${items[cuales[j]].pista}[${items[cuales[j]].indice}]: ${r.motivo}`);
      });
    }
  }

  /* Cada clip va con SUS socios en el mismo grupo —un Cmd+Z saca el video y su audio juntos—, y un
     socio que apareciera para dos clips se toca y se cuenta una vez. */
  const tomados = new Set();
  const sociosUnicos = [];
  const gruposTx = items.map((it, n) => {
    const g = [() => it.clip.createSetDisabledAction(!activar)];
    for (const so of socios[n]) {
      const k = so.pista + "|" + so.indice;
      if (tomados.has(k)) continue;
      tomados.add(k);
      sociosUnicos.push(so);
      g.push(() => so.clip.createSetDisabledAction(!activar));
    }
    return g;
  });
  const conSocio = sociosUnicos.length;

  /* El ANTES, leído clip por clip: `isDisabled` puede no existir en clips de audio. */
  const antes = [];
  let sinLeer = 0;
  for (const it of items) {
    let v = null;
    try { v = await it.clip.isDisabled(); } catch (e) { sinLeer++; }
    antes.push(v);
  }
  const yaEstaban = antes.filter((x) => x === !activar).length;

  /* En lotes de hasta `TOPE_LOTE` acciones, espaciados: una pista entera de ISOs son cientos de
     acciones, y en UNA transacción es el cuelgue medido con 50. Con un clip y sus socios sigue
     siendo UNA transacción. */
  const tx = await enLotes(project, gruposTx, activar ? "reactivar clips" : "desactivar clips");
  const ok = tx.lotes > 0 && tx.corrieron === tx.lotes;
  const error = tx.errores.length ? tx.errores.join(" · ") : null;

  /* SE RELEE, y volviendo a PEDIR los items: el objeto viejo puede tener el estado
   * cacheado, que es lo que ya pasó con el nombre de pista en `renombrarPista`. */
  let quedaron = 0, noSeSabe = 0;
  const grupos = {};
  for (const it of items) (grupos[it.pista] = grupos[it.pista] || []).push(it);
  for (const pista of Object.keys(grupos)) {
    const m2 = /^([VA])(\d+)$/.exec(pista);
    const esA = m2[1] === "A", ix = Number(m2[2]) - 1;
    const track2 = esA ? await sequence.getAudioTrack(ix) : await sequence.getVideoTrack(ix);
    const its2 = await track2.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    for (const it of grupos[pista]) {
      const c = its2[it.indice];
      if (!c) { noSeSabe++; continue; }
      try { if ((await c.isDisabled()) === !activar) quedaron++; } catch (e) { noSeSabe++; }
    }
  }

  /* Los socios tambien se releen: que la accion entrara no prueba que el estado quedo. */
  let sociosOk = 0;
  for (const so of sociosUnicos) {
    try { if ((await so.clip.isDisabled()) === !activar) sociosOk++; } catch (e) { /* audio sin getter */ }
  }

  /*
   * EL VEREDICTO MIRA EL CAMBIO, NO EL ESTADO.
   *
   * `quedaron` cuenta cuantos ESTAN como se pidio, y eso incluye a los que YA
   * estaban. La version vieja elegia la rama de exito con `quedaron === total`
   * ignorando `ok`, asi que sobre una pista ya desactivada afirmaba "UN Cmd+Z los
   * saca todos" aunque la transaccion no hubiera corrido — y ese Cmd+Z deshace la
   * operacion ANTERIOR. Es el modo de fallar nº1 de CLAUDE.md escondido en un mensaje.
   */
  const pedido = activar ? "reactivar" : "desactivar";
  const cambiaron = Math.max(0, quedaron - yaEstaban);
  let veredicto;
  if (!tx.corrieron) {
    veredicto = ` · LA TRANSACCIÓN NO CORRIÓ (ok=false): NADA de esto se aplicó` + (error ? ` · ${error}` : "");
  } else if (!ok) {
    veredicto = ` · CORRIERON ${tx.corrieron} de ${tx.lotes} transacciones: el resto NO se aplicó` + (error ? ` · ${error}` : "");
  } else if (cambiaron === 0) {
    veredicto = ` · NO CAMBIÓ NADA: ya estaban así. NO hay Cmd+Z que deshacer acá`;
  } else if (quedaron === items.length) {
    veredicto = tx.lotes === 1
      ? ` · UN Cmd+Z los saca todos, van en una sola transacción`
      : ` · van en ${tx.lotes} transacciones de hasta ${TOPE_LOTE} acciones, cada clip con sus vinculados: ${tx.lotes} Cmd+Z`;
  } else {
    veredicto = ` · NO QUEDÓ COMO SE PIDIÓ, transacción ${ok}` + (error ? ` · ${error}` : "");
  }

  return {
    resumen:
      `${donde}: ${pedido} · ${quedaron} de ${items.length} quedaron ${activar ? "activos" : "desactivados"}` +
      (cambiaron !== quedaron ? ` (${cambiaron} cambiaron, ${yaEstaban} ya estaban así)` : "") +
      (conSocio ? ` · ${sociosOk} de ${conSocio} vinculado(s) también` : "") +
      (traerSocios && !conSocio && !dudosos.length ? ` · sin vinculados que arrastrar` : "") +
      (dudosos.length
        ? ` · OJO: ${dudosos.length} clip(s) con sus vinculados SIN TOCAR, porque no se pueden atribuir sin adivinar —` +
          `si hay que apagarlos, por pista con vinculados:false—: ${dudosos.join(" | ")}`
        : "") +
      (!traerSocios ? ` · vinculados NO tocados (se pidió vinculados:false)` : "") +
      (noSeSabe ? ` · ${noSeSabe} no se pudo releer` : "") +
      (sinLeer ? ` · ${sinLeer} sin isDisabled (¿audio?)` : "") +
      veredicto,
    donde: donde, pedido: pedido, total: items.length, quedaron: quedaron,
    cambiaron: cambiaron, yaEstaban: yaEstaban,
    vinculados: conSocio, vinculadosOk: sociosOk, dudosos: dudosos,
    transacciones: tx.lotes, transaccion: ok
  };
}

/**
 * Todo lo que hay que saber de una pista para poder RECONSTRUIRLA sin perder nada.
 *
 * ## Para qué existe
 *
 * El flujo de armado es GENERATIVO: se barre la pista y se rehace desde un JSON. Eso pisa
 * cualquier cosa que el usuario haya hecho a mano — una exposición corregida con Lumetri, una
 * rotación, un clip deshabilitado, un plano corrido un frame, un cambio de velocidad.
 *
 * Hasta ahora eso se compensaba REAPLICANDO DE MEMORIA lo que yo recordaba haberle visto
 * hacer. Es el peor modo de fallar posible: si me olvido uno, no hay error, no hay aviso, y el
 * trabajo del usuario desaparece. El 2026-08-21 casi se perdieron tres correcciones de
 * exposición porque el efecto se llama "Lumetri Color" y yo buscaba "Lumetri": el verbo no
 * encontró nada, un `catch` vacío se comió el error, y yo informé "nada distinto del default"
 * habiendo leído cero.
 *
 * Este verbo cambia la pregunta. No informa "salió bien": informa **qué se perdería si
 * reconstruyo**, clip por clip, leído de la secuencia y no de mis notas.
 *
 * ## El triage, que es lo que lo hace barato
 *
 * Leer 130 params de Lumetri en 88 clips es la clase de ráfaga que tira Premiere. No hace
 * falta: un clip de video INTACTO trae exactamente **2 componentes** (Opacity y Motion),
 * medido el 2026-08-21 sobre cuatro clips —tres intactos con 2, y el que el usuario había
 * tocado con 3—. Así que `getComponentCount()` sola, que es UNA llamada, dice si hay algo
 * agregado; los params completos se leen sólo ahí.
 *
 * De Motion no se lee todo: se leen CINCO params por nombre (Scale, Scale Height, Position,
 * Rotation, Anchor Point). Es una lista fija y corta, y cubre lo que el usuario toca.
 *
 ## SEGUNDA CORRECCIÓN: por defecto NO se lee NINGÚN param (2026-08-21, tras el segundo crash)

 El verbo tiró Premiere DOS veces, con el mismo stack las dos, y la segunda ya con los topes
 puestos (`limite` 12, `maxParams` 40) y sin nada más ocupando la máquina. Los topes bajaron
 las lecturas de ~830 a ~560: un 30%, así que esa corrida NO distinguió volumen de mecanismo.

 Lo que sí distingue es comparar contra `clips`, que hace ~530 awaits sobre los mismos 88
 clips —getName, tres tiempos, velocidad, capa de ajuste— y **nunca crasheó**. La diferencia
 no es la cantidad de llamadas: es que `radiografia` además pedía valores sobre OBJETOS DE
 PARAM sacados de un `lockedAccess` ya cerrado. La promesa que revienta lleva justamente un
 `IntrusivePtr<AnonObject>`, y este archivo ya tenía anotado que "una referencia sacada de un
 lock no sirve afuera".

 Así que el default ahora es **cero lecturas de param**: el barrido usa sólo getters simples
 —los mismos que `clips`— más `getComponentCount()` y los nombres de los componentes. Con eso
 alcanza para el triage, que es la pregunta del verbo:

   - 2 componentes y velocidad 1 y ojito prendido  ->  intacto, se puede rehacer
   - cualquier otra cosa                            ->  hay trabajo manual acá

 Los VALORES se leen después, con el verbo `param`, **de a uno y con pausa** — que es el camino
 que usan `fijar` y `param` desde siempre y no crasheó nunca. Para el caso real son 6 clips y
 ~22 llamadas: media pausa de reloj, y a cambio no se cae.

 ## TERCER CRASH: `conParams` SE ELIMINÓ, no se acotó (2026-08-21)

 Se probaron cuatro mitigaciones —topes de params, tandas más chicas, cero lecturas por
 defecto, un clip por llamada— y **se cayó igual**. La última corrida leyó 120 params en 3
 llamadas, cuando `leerEscalas` hace 176 en UNA y nunca se cayó: o sea que el modelo del
 umbral tampoco explica esto.

 Tres crashes, el mismo stack las tres veces, y este verbo en el medio siempre. Así que la
 opción no se acota: **se saca**. `radiografia` es TRIAGE y nada más — dice si un clip tiene
 algo agregado, no cuánto vale.

 Los valores se leen con verbos que ya existían y tienen años de uso:

     escala y posición  ->  `leerEscalas`   (una llamada por pista, medido)
     rotación           ->  `leerParam`     (25 por llamada, mismo patrón que leerEscalas)
     valores de efectos ->  `efectos` para los nombres y `param` de a uno para cada valor

 Es más lento —~55 llamadas contra 20— y es el intercambio correcto: la versión rápida se
 consiguió a costa de estabilidad, y eso no era un buen negocio.

 ## PRIMERA CORRECCIÓN: los valores NO se leen dentro del lock, y esto tiró Premiere
 *
 * Acá estaba escrito que "los params se leen sincrónicamente adentro de un `lockedAccess`, así
 * que N params no son N viajes: son uno". **Era falso y describía la intención, no el código.**
 * El nombre del param sí sale del lock, pero el VALOR se pedía con `await valorEnTiempo(...)`
 * afuera, uno por param: para Lumetri Color son ~130 promesas por clip, cada una sobre una
 * referencia sacada de un lock — que es el peligro que este repo ya tenía anotado ("una
 * referencia sacada de un lock no sirve afuera").
 *
 * Premiere se cayó durante un barrido, y el reporte de Sentry apunta justo ahí:
 *
 *     level        fatal
 *     threadName   dvascripting::Transient1
 *     sourceFile   NAPIContextAdapter.cpp
 *     sourceFunc   NAPIContextAdapter::CallCallback(...)
 *     category     PromiseFulfillment / resolve
 *     ValueType    IntrusivePtr<dvascripting::AnonObject>
 *
 * O sea el motor de scripting resolviendo un callback de promesa de este plugin. No es el
 * SIGBUS del `getKeyframePtr` (main thread) ni el crash de la recarga (JsTaskQueue durante la
 * descarga) ni el SIGSEGV de la ráfaga de transacciones: es un cuarto sitio.
 *
 * **Y la causa exacta NO está identificada.** El mismo barrido de 130 params corrió limpio dos
 * veces antes; la diferencia la tercera fue un `fijar` 1,2 s antes. Anotarlo como "fue el
 * volumen" sería el "medir un caso y generalizar" de este repo otra vez.
 *
 * Lo que sí se hizo es BAJAR LA EXPOSICIÓN, que no depende de acertar la causa:
 *
 * - **`maxParams`, por defecto 40.** Los params se leen en orden de índice y se informa
 *   cuántos quedaron sin leer. En Lumetri eso cubre el bloque de Basic Correction completo
 *   —donde están Exposure (19), Saturation (16) y Shadows (22), que es lo que el usuario
 *   mueve— y baja de 130 a 40 por clip.
 * - **`limite` por defecto 12** en vez de la pista entera.
 *
 * No se leen los 130 "por si acaso": un verbo de lectura que puede tirar la aplicación no es
 * un verbo de lectura seguro, y lo que no se lee se INFORMA en vez de darse por completo.
 *
 * ## El veredicto `intacto`
 *
 * Un clip es `intacto` si no tiene efectos agregados, su Motion está en los defaults, no está
 * deshabilitado y corre a 1x. Ésos son los que se pueden rehacer desde el JSON sin perder
 * nada. **Todos los demás cargan trabajo manual**, y reconstruir su pista sin restaurarlos lo
 * destruye.
 *
 * Los defaults se comparan contra los valores de fábrica de Premiere (escala 100, posición y
 * anchor 0.5/0.5, rotación 0, opacidad 100). Van declarados acá porque la API no los expone:
 * si alguno estuviera mal, el verbo diría "tocado" sobre un clip intacto — un falso positivo,
 * que en este verbo es el error barato: hace restaurar algo que ya estaba bien. El caro sería
 * el otro, y por eso la comparación es EXACTA y no con tolerancia.
 */
/*
 * ¿Se puede leer el VALOR de un param sincrónicamente adentro del `lockedAccess`?
 *
 * Es la pregunta que decide si `radiografia` cuesta 12 llamadas o 136. Si adentro del lock el
 * getter devuelve el valor, un solo lock lee los 130 params sin un await y sin que ninguna
 * referencia se escape — que es la causa señalada de los dos crashes. Si devuelve una Promise,
 * no sirve: awaitearla afuera es exactamente lo que se está tratando de evitar.
 *
 * Se prueban VARIOS getters y se informa el `typeof` de cada uno, sin dar ninguno por bueno.
 * El repo ya tiene el antecedente contrario: `getInPoint` adentro de un lock devuelve una
 * Promise que es truthy y pasa cualquier guarda `if (x)`.
 */
/*
 * UN param, para un RANGO de clips, en una llamada.
 *
 * Existe por eficiencia y con un límite que sale de una medición, no de una intuición.
 *
 * No hay forma de leer el valor de un param sincrónicamente: se probaron `getValueAtTime`,
 * `getValue`, `value` y `getStartValue` adentro de un `lockedAccess` sobre Motion y sobre
 * Lumetri, y todos devuelven Promise o no existen. Así que N valores son N promesas, siempre.
 *
 * Lo que decide si eso crashea es CUÁNTAS entran en una sola tarea de script:
 *
 *     param / fijar        1 lectura por llamada     nunca falló
 *     leerEscalas        ~176 por llamada            medido: 6 vueltas, sin caerse
 *     radiografia        ~560 por llamada            se cayó 2 de 2
 *
 * El umbral exacto NO está medido; lo que está medido son esos tres puntos. Este verbo se
 * queda del lado seguro: `limite` por defecto **25**, o sea 25 lecturas por llamada, siete
 * veces menos que lo probado bueno. Para 88 clips son 4 llamadas en vez de 88.
 *
 * `indiceParam` gana sobre `param`, porque en Lumetri los nombres se repiten y resolver por
 * nombre agarra el primero.
 */
async function leerParam(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const etiqueta = typeof params.pista === "number" ? "V" + params.pista
    : typeof params.pista === "string" ? String(params.pista).toUpperCase() : null;
  if (!etiqueta) throw new Error('Falta `pista` ("V1").');
  const m = /^([VA])(\d+)$/.exec(etiqueta);
  if (!m) throw new Error(`\`pista\` tiene que ser "V1" o "A1". Vino: "${params.pista}".`);
  const esAudio = m[1] === "A";
  const idx = Number(m[2]) - 1;
  const cuantas = esAudio ? await sequence.getAudioTrackCount() : await sequence.getVideoTrackCount();
  if (idx < 0 || idx >= cuantas) throw new Error(`No existe ${etiqueta}: hay ${cuantas} pista(s).`);
  const track = esAudio ? await sequence.getAudioTrack(idx) : await sequence.getVideoTrack(idx);
  const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);

  const efecto = params.efecto || "Motion";
  const nombreParam = typeof params.param === "string" ? params.param : null;
  const iParam = typeof params.indiceParam === "number" ? params.indiceParam : null;
  if (nombreParam === null && iParam === null) throw new Error("Falta `param` o `indiceParam`.");

  const desdeI = typeof params.desdeIndice === "number" ? params.desdeIndice : 0;
  /* 25 por defecto: ver el encabezado. Subirlo se acerca al régimen que tiró Premiere. */
  const TOPE = typeof params.limite === "number" ? Math.min(params.limite, 60) : 25;
  const hastaI = Math.min(items.length, desdeI + TOPE);

  const salida = [];
  for (let i = desdeI; i < hastaI; i++) {
    const fila = { indice: i, nombre: null, valor: null, keyframes: null, param: null };
    try {
      fila.nombre = String(await items[i].getName());
      const ef = await componenteElegido(items[i], efecto, params.indiceEfecto);
      const comp = ef.comp;
      if (!comp) { fila.sinEfecto = true; salida.push(fila); continue; }
      if (ef.total > 1) { fila.indiceEfecto = ef.aparicion; fila.iguales = ef.total; if (!ef.elegido) fila.elegidoPorDefecto = true; }
      let p = null;
      if (iParam !== null) {
        project.lockedAccess(() => {
          const n = comp.getParamCount();
          if (iParam < n) { const q = comp.getParam(iParam); fila.param = String(q.displayName); p = q; }
        });
        /* El nombre se COMPRUEBA si vino: que el índice apunte a otro param significa que la
         * cadena de efectos de ESTE clip no es la del que se leyó antes, y devolver su valor
         * como si fuera el pedido sería el peor resultado posible. */
        if (p && nombreParam && fila.param !== nombreParam) {
          fila.error = `el índice ${iParam} acá es "${fila.param}", no "${nombreParam}"`;
          salida.push(fila); continue;
        }
      } else {
        p = getParametro(project, comp, nombreParam);
        fila.param = nombreParam;
      }
      if (!p) { fila.error = "no expuso el param"; salida.push(fila); continue; }
      const v = await valorEnTiempo(project, p, (await relojDelClip(items[i])).aMaterial(aTick((await tiemposDe(items[i])).desde)));
      const num = aNumero(v), pt = aPunto(v);
      fila.valor = num !== null && num !== undefined ? Number(Number(num).toFixed(4))
        : pt ? [Number(pt.x.toFixed(4)), Number(pt.y.toFixed(4))] : null;
      fila.keyframes = contarKeyframes(project, p);
      if (esNivelDeAudio(efecto, fila.param) && typeof fila.valor === "number") fila.db = Number(crudoADb(Number(num)).toFixed(2));
    } catch (e) { fila.error = e && e.message ? e.message : String(e); }
    salida.push(fila);
  }

  const conError = salida.filter((f) => f.error);
  return {
    resumen: `${etiqueta} · ${efecto} > ${nombreParam || "#" + iParam} · leídos ${salida.length} de ${items.length}` +
      (conError.length ? ` · ${conError.length} CON ERROR: ` + conError.slice(0, 3).map((f) => `[${f.indice}] ${f.error}`).join("; ") : "") +
      ` · ` + salida.filter((f) => f.valor !== null).map((f) => `[${f.indice}]=${JSON.stringify(f.valor)}` +
        (f.db !== undefined ? ` (${isFinite(f.db) ? f.db.toFixed(1) + " dB" : "-inf dB, MUDO"})` : "") +
        `${f.keyframes ? "/" + f.keyframes + "kf" : ""}`).join(" ") +
      (salida.some((f) => f.db !== undefined) ? ` · ${ESCALA_NIVEL}` : "") +
      (salida.some((f) => f.elegidoPorDefecto)
        ? ` · OJO: ${salida.filter((f) => f.elegidoPorDefecto).length} clip(s) con más de un "${efecto}": se leyó el PRIMERO; los otros, con \`indiceEfecto\``
        : "") +
      (hastaI < items.length ? ` · FALTAN desde ${hastaI}` : ""),
    pista: etiqueta, efecto: efecto, clips: salida, total: items.length,
    siguiente: hastaI < items.length ? hastaI : null
  };
}

async function sondaParam(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const enc = await ubicarClip(sequence, params);
  const efecto = params.efecto || "Motion";
  const comp = await getComponente(enc.clip, efecto);
  if (!comp) throw new Error(`"${enc.nombre}" no tiene "${efecto}".`);
  const reloj = await relojDelClip(enc.clip);
  const t = await tiemposDe(enc.clip);
  const tick = reloj.aMaterial(aTick(t.desde));

  const filas = [];
  let reflejo = null;
  project.lockedAccess(() => {
    const n = comp.getParamCount();
    const idx = typeof params.indiceParam === "number" ? params.indiceParam : 0;
    const p = comp.getParam(Math.min(idx, n - 1));
    const nom = String(p.displayName);
    for (const via of ["getValueAtTime", "getValue", "value", "getStartValue"]) {
      let tipo = "no existe", muestra = null;
      try {
        if (via === "value") {
          const v = p.value;
          tipo = v === undefined ? "undefined" : (v && typeof v.then === "function") ? "PROMISE" : typeof v;
          muestra = tipo === "object" || tipo === "number" ? JSON.stringify(v).slice(0, 60) : String(v).slice(0, 40);
        } else if (typeof p[via] === "function") {
          const v = via === "getValueAtTime" ? p[via](tick) : p[via]();
          tipo = (v && typeof v.then === "function") ? "PROMISE" : typeof v;
          muestra = JSON.stringify(v) ? JSON.stringify(v).slice(0, 60) : String(v).slice(0, 40);
        }
      } catch (e) { tipo = "TIRÓ"; muestra = String(e && e.message ? e.message : e).slice(0, 70); }
      filas.push({ via: via, tipo: tipo, muestra: muestra });
    }
    filas.push({ via: "(param)", tipo: "info", muestra: `"${nom}" índice ${Math.min(idx, n - 1)} de ${n}` });

    /*
     * `metodos: true` REFLEJA el param vivo: la clase no está a nivel de módulo, así que
     * `api` no llega. Lee NOMBRES recorriendo la cadena de prototipos y no llama a ninguno
     * —una sonda que enumeró llamando getters crasheó Premiere en otro plugin—. Hace falta para
     * diseñar `borrarKeyframe` sobre la firma real en vez de adivinarla.
     */
    if (params.metodos) {
      const vistos = [];
      let o = p;
      for (let d = 0; o && d < 5; d++) {
        const propios = Object.getOwnPropertyNames(o);
        for (let i = 0; i < propios.length; i++) if (vistos.indexOf(propios[i]) === -1) vistos.push(propios[i]);
        o = Object.getPrototypeOf(o);
      }
      reflejo = vistos.sort();
    }
  });

  return {
    resumen: `"${enc.nombre}" · ${efecto} · ` +
      filas.map((f) => `${f.via}: ${f.tipo}${f.muestra ? " = " + f.muestra : ""}`).join(" · ") +
      " · SIRVE si algún typeof NO es PROMISE" +
      (reflejo ? ` · ${reflejo.length} miembros reflejados` : ""),
    metodos: reflejo,
    vias: filas
  };
}

async function radiografia(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const etiqueta = typeof params.pista === "number" ? "V" + params.pista
    : typeof params.pista === "string" ? String(params.pista).toUpperCase() : null;
  /* Objetivo obligatorio: sin pista esto barrería 30 pistas y sería justo la ráfaga que se
   * está tratando de evitar. */
  if (!etiqueta) throw new Error('Falta `pista` ("V1", "A1"). Sin objetivo esto recorrería la secuencia entera.');
  const m = /^([VA])(\d+)$/.exec(etiqueta);
  if (!m) throw new Error(`\`pista\` tiene que ser "V1" o "A1". Vino: "${params.pista}".`);
  const esAudio = m[1] === "A";
  const idx = Number(m[2]) - 1;
  const cuantas = esAudio ? await sequence.getAudioTrackCount() : await sequence.getVideoTrackCount();
  if (idx < 0 || idx >= cuantas) {
    throw new Error(`La secuencia tiene ${cuantas} pista(s) de ${esAudio ? "audio" : "video"}, y se pidió ${etiqueta}.`);
  }
  const track = esAudio ? await sequence.getAudioTrack(idx) : await sequence.getVideoTrack(idx);
  const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);

  const desdeI = typeof params.desdeIndice === "number" ? params.desdeIndice : 0;
  /* `limite` por defecto 12 y no "todos": ver el encabezado. Un barrido de la pista entera es
   * una sola llamada de la que no se vuelve si se cae. */
  const hastaI = Math.min(items.length, desdeI + (typeof params.limite === "number" ? params.limite : 12));
  const MAXP = typeof params.maxParams === "number" ? params.maxParams : 40;
  /* CERO lecturas de param, sin excepción. Ver el encabezado: la opción existió, crasheó tres
   * veces, y se eliminó. Si llega `conParams` se rechaza en vez de ignorarlo en silencio —un
   * parámetro que no hace nada es peor que un error, porque el llamador cree que lo aplicó. */
  if (params.conParams !== undefined) {
    throw new Error(
      "`conParams` ya no existe: leer params acá tiró Premiere tres veces (PromiseFulfillment). " +
      "Usá `leerEscalas` para escala/posición, `leerParam` para un param por tandas, y `param` " +
      "de a uno para los valores de un efecto."
    );
  }
  const CON_PARAMS = false;

  /* Los componentes que trae CUALQUIER clip sin que nadie lo toque. Todo lo que no esté acá
   * es algo que el usuario agregó, y se lee completo. */
  const BASE_VIDEO = ["Opacity", "Motion"];
  const BASE_AUDIO = ["Volume", "Channel Volume", "Panner"];
  const base = esAudio ? BASE_AUDIO : BASE_VIDEO;
  const MOTION = ["Scale", "Scale Height", "Position", "Rotation", "Anchor Point"];
  /* Defaults de fábrica. Ver el encabezado: la comparación es exacta a propósito. */
  const DEF = { "Scale": 100, "Scale Height": 100, "Rotation": 0, "Opacity": 100 };
  const DEF_PUNTO = { "Position": [0.5, 0.5], "Anchor Point": [0.5, 0.5] };

  const salida = [];
  let conTrabajo = 0, sinVerificar = 0;
  for (let i = desdeI; i < hastaI; i++) {
    const it = items[i];
    const t = await tiemposDe(it);
    const vel = await velocidadDe(it);
    /* `entrada` y `salida` son puntos DE FUENTE, que es lo que piden `editar` y el rearmado. A otra velocidad la API
     * da la entrada en tiempo de clip —fuente ÷ velocidad, medido el 2026-10-20—: se multiplica, y la salida es la
     * entrada más la duración, todo por la velocidad. Esto suponía la entrada ya en fuente, y un clip al 200% que
     * mostraba del 6 al 14 del material salía de 3 a 11. Invertido o sin leer, queda crudo: no está medido. */
    const factor = typeof vel === "number" && vel > 0 ? vel : 1;
    const fila = {
      pista: etiqueta, indice: i, nombre: String(await it.getName()),
      desde: t.desde, hasta: t.hasta, dura: Number((t.hasta - t.desde).toFixed(3)),
      entrada: Number((t.entrada * factor).toFixed(3)),
      salida: Number(((t.entrada + (t.hasta - t.desde)) * factor).toFixed(3)),
      velocidad: vel, desactivado: null, esCapaDeAjuste: await esCapaDeAjuste(it),
      motion: null, efectos: [], tocado: [], intacto: true
    };
    /* El comentario viejo decia "los de audio no lo tienen" y es FALSO: medido el
     * 2026-09-17, un clip de audio contesta `isDisabled()` igual que uno de video. */
    fila.desactivado = await ojito(it);
    if (fila.desactivado === true) fila.tocado.push("DESHABILITADO");
    if (vel !== null && vel !== 1) fila.tocado.push("velocidad " + vel);

    try {
      const chain = await it.getComponentChain();
      const n = await chain.getComponentCount();
      const reloj = await relojDelClip(it);
      const enMaterial = reloj.aMaterial(aTick(t.desde));
      for (let c = 0; c < n; c++) {
        const comp = await chain.getComponentAtIndex(c);
        const nombre = String(await comp.getDisplayName());
        /* TRIAGE Y NADA MÁS: se registra QUÉ hay, nunca cuánto vale.
         *
         * Leer valores acá tiró Premiere tres veces con el mismo stack. No queda ni el código
         * para hacerlo: dejarlo apagado detrás de un flag es una invitación a prenderlo. Los
         * valores se piden con `leerEscalas`, `leerParam` o `param`. */
        if (base.indexOf(nombre) === -1) {
          fila.efectos.push({ nombre: nombre, params: [], valoresSinLeer: true });
          fila.tocado.push("efecto " + nombre + " (valores SIN LEER: pedilos con `param`)");
        } else if (nombre === "Motion") {
          /* Que Motion esté en su default NO se puede saber sin leerlo, así que el clip queda
           * marcado como no verificado en vez de como limpio. Ver el veredicto de tres estados
           * más abajo: `null` no es `true`. */
          fila.motionSinLeer = true;
        }
      }
    } catch (e) {
      /* Se INFORMA. Un catch vacío acá es exactamente el bug que hizo escribir este verbo. */
      fila.error = e && e.message ? e.message : String(e);
      fila.tocado.push("NO SE PUDO LEER: " + fila.error);
    }
    /* `intacto` es TRES estados, no dos.
     *
     * Sin leer los params de Motion no se puede saber si un clip está rotado o escalado, y
     * declararlo `intacto` sería decir "se puede rehacer sin perder nada" sobre un clip que
     * SÍ tiene trabajo — que es exactamente el fallo que este verbo existe para evitar. Cuatro
     * de los seis clips con trabajo del proyecto real son sólo una rotación.
     *
     * Así que: true = verificado y limpio, false = tiene trabajo, **null = NO SE SABE**. Un
     * null se trata como "tiene trabajo" para cualquier decisión destructiva. */
    if (fila.tocado.length) fila.intacto = false;
    else if (fila.motionSinLeer) fila.intacto = null;
    else fila.intacto = true;
    if (fila.intacto === false) conTrabajo++;
    if (fila.intacto === null) sinVerificar++;
    salida.push(fila);
  }

  /*
   * LAS DOS POBLACIONES SE INFORMAN APARTE, y la política no cambia.
   *
   * Esto era `salida.filter((c) => !c.intacto)`, y `!null` es true igual que
   * `!false`, así que metía en la misma bolsa los clips con trabajo DETECTADO y
   * los que sólo NO SE PUDIERON VERIFICAR. Como `BASE_VIDEO` es
   * ["Opacity", "Motion"] y un clip de video intacto trae exactamente esos dos,
   * el `motionSinLeer` se prende en TODO clip de video: la bolsa quedaba llena de
   * nulls.
   *
   * Tres cosas salían mal de ahí, y las tres son del INFORME —que es lo único que
   * se lee, por la regla de este archivo—:
   *   · los nulls se listaban con la flecha VACÍA (`→ ` y nada), porque su
   *     `tocado` está vacío por definición;
   *   · se contaban OTRA VEZ en la cláusula del `SIN VERIFICAR`, o sea el mismo
   *     clip dos veces en dos cláusulas que se leen distinto;
   *   · y el resumen decía `conT.length` mientras el payload decía `conTrabajo`,
   *     que sólo cuenta los `=== false`: dos números para lo mismo en la misma
   *     respuesta.
   *
   * Lo que NO se toca es que un null cuente como "no destruir": está declarado
   * arriba y es el lado seguro. Lo que se arregla es decir CUÁL de las dos cosas
   * es cada uno.
   */
  const conT = salida.filter((c) => c.intacto === false);
  const sinV = salida.filter((c) => c.intacto === null);
  return {
    resumen:
      `${etiqueta}: radiografiados ${salida.length} de ${items.length} clips` +
      " (triage: sin leer params; los valores se piden con `leerParam` o `param`) · " +
      (conT.length
        ? `${conT.length} CON TRABAJO DETECTADO que una reconstrucción destruiría: ` +
          conT.map((c) => `${c.pista}[${c.indice}] "${c.nombre}" → ${c.tocado.join("; ")}`).join(" · ")
        : "ninguno con trabajo DETECTADO") +
      (sinV.length
        ? ` · y ${sinV.length} SIN VERIFICAR, que NO es lo mismo que intacto: no se leyeron sus params, ` +
          `así que una rotación o una escala ahí no se detecta. Para cualquier decisión destructiva ` +
          `cuentan como tocados. Leelos con \`param\` antes de rehacer la pista: ` +
          sinV.map((c) => `${c.pista}[${c.indice}]`).join(", ")
        : "") +
      (hastaI < items.length ? ` · FALTAN desde ${hastaI}` : ""),
    pista: etiqueta, clips: salida, total: items.length, conParams: CON_PARAMS,
    conTrabajo: conTrabajo, sinVerificar: sinVerificar, siguiente: hastaI < items.length ? hastaI : null
  };
}

/**
 * Colocar N fragmentos agrupando las escrituras en pocas transacciones.
 *
 * POR QUE EXISTE: `colocar_fragmentos.js` hace tres transacciones por fragmento
 * —insertar en un limbo, recortar ahi, mover a su lugar— porque el overwrite PISA
 * y recortar la entrada MUEVE el clip, asi que recortar en el lugar final se
 * comeria al vecino. Sobre 88 planos son ~264 transacciones espaciadas.
 *
 * Y EL LIMBO NO HACE FALTA: `armarSecuencia` ya resuelve esto poniendo los in/out
 * en el ProjectItem ANTES del overwrite, con lo cual el clip entra ya recortado y
 * directo en su posicion. Una escritura por fragmento en vez de tres.
 *
 * MEDIDO EL 2026-09-05, Y LA PRIMERA VERSION NO ANDABA: los pares intercalados
 * (setInOut, overwrite, setInOut, overwrite…) en UNA transaccion NO respetan el
 * orden. Cuatro fragmentos del mismo medio con recortes de 2/3/4/5s entraron los
 * cuatro con `entrada 0` y el largo COMPLETO del material: el overwrite NO ve el
 * in/out puesto en su misma transaccion.
 *
 * Asi que van DOS transacciones por lote —todos los in/out, y despues todos los
 * pegados— que es como `armarSecuencia` lo hace de a uno y funciona. Y como el
 * in/out vive en el MEDIO, que es compartido, un lote NO PUEDE tener dos
 * fragmentos del mismo material: el segundo pisaria el recorte del primero antes
 * de que se pegue ninguno. Los lotes se arman respetando eso; no se le pide al
 * que llama que lo sepa.
 *
 * El veredicto sale de RELEER la pista, no de que la transaccion no haya tirado.
 */
async function colocarLote(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const frags = Array.isArray(params.fragmentos) ? params.fragmentos : [];
  if (!frags.length) {
    throw new Error("Falta `fragmentos`: [{medio, desde, hasta, en}] — `desde`/`hasta` son puntos " +
      "de FUENTE y `en` es la posicion en el timeline, los tres en segundos.");
  }
  const { pista, pistaIndex } = pistaDeVideo(params.pista, "colocarLote");
  /*
   * 1-BASED, igual que `insertar`. Hasta el 2026-09-10 este verbo tomaba el valor CRUDO
   * como indice mientras `insertar` restaba 1, asi que el MISMO `pistaAudio` mandaba el
   * audio a pistas distintas segun el verbo. Medido: con `pistaAudio: 2`, `insertar` lo
   * puso en A2 y `colocarLote` en A3.
   *
   * No es teorico: `colocar_fragmentos.js` tiene DOS caminos —lote para los fragmentos
   * con `entrada`, tres pasos para los que no— y le pasa el MISMO `PISTA_AUDIO` a los dos.
   * En el armado real de un videoclip eso fueron 29 por lote y 59 por pasos, con el audio repartido
   * entre dos pistas. Un mismo nombre de parametro no puede significar dos cosas.
   */
  if (typeof params.pistaAudio === "number" && params.pistaAudio < 1) {
    throw new Error(
      `\`pistaAudio\` se cuenta desde 1 (A1 es 1), y vino ${params.pistaAudio}. ` +
      `Con 0 o menos el indice queda negativo y el audio cae en A1 PISANDO lo que haya.`
    );
  }
  /* La pista tiene que EXISTIR antes de escribir, como en `insertar`: la verificación de abajo corre
     DESPUÉS de las transacciones, y con una pista de más `getVideoTrack` tira en vez de devolver null,
     así que lo que Premiere hubiera hecho quedaba hecho y el verbo contestaba la excepción cruda. */
  const totalV = await sequence.getVideoTrackCount();
  if (pistaIndex >= totalV) {
    throw new Error(`"${sequence.name}" tiene ${totalV} pista(s) de video (V1 a V${totalV}); se pidió ${pista}. NO se ejecutó nada.`);
  }
  const pistaAudio = typeof params.pistaAudio === "number" ? params.pistaAudio - 1 : pistaIndex;
  const porTx = Math.max(1, Math.min(TOPE_LOTE, typeof params.porTransaccion === "number" ? params.porTransaccion : 1));

  /* Se resuelven TODOS antes de escribir: un nombre mal deja media pista puesta. */
  const cache = {};
  const hojas = await hojasDelProyecto(project);   // UNA pasada para todos los nombres
  for (const f of frags) {
    const nombre = f.medio;
    if (cache[nombre]) continue;
    const medio = await buscarMedio(project, nombre, hojas);
    let clipItem = null;
    try { clipItem = ppro.ClipProjectItem.cast(medio); } catch (e) { clipItem = null; }
    if (!clipItem) throw new Error(`No se pudo castear "${String(medio.name)}" a ClipProjectItem.`);
    cache[nombre] = { medio: medio, clipItem: clipItem, nombre: String(medio.name),
                      inOutPrevio: await leerInOut(clipItem) };   // ANTES de tocarlo: ver `leerInOut`
  }

  const editor = ppro.SequenceEditor.getEditor(sequence);
  let transacciones = 0, fallosTx = 0;
  /* LA GRILLA: los in/out van al cuadro MAS CERCANO antes de pegar, porque Premiere los BAJA —un `hasta`
     con seis decimales apenas debajo del borde perdía un cuadro entero: ver `ticksAlCuadro`—. */
  let tpf = null;
  try { tpf = Number(await sequence.getTimebase()); } catch (e) { tpf = null; }
  if (!isFinite(tpf) || tpf <= 0) tpf = null;
  const kAlCuadro = (seg) => ticksAlCuadro(Math.round(Number(seg) * TICKS_POR_SEGUNDO), tpf);

  /* LOTES SIN MEDIO REPETIDO, armados aca y no pedidos al que llama. Greedy: el
   * fragmento entra al lote actual si su medio no esta ya ahi y todavia hay lugar;
   * si no, abre uno nuevo. Un medio repetido adentro del mismo lote haria que el
   * segundo in/out pise al primero antes de que se pegue ninguno de los dos.
   *
   * La clave es el medio RESUELTO, no el texto pedido: "toma" y "toma.mp4", o el mismo nombre en NFC y
   * en NFD, son el mismo medio con dos claves, y caían en el mismo lote (auditoría 2026-10-17,
   * `relectura#20`). Dos medios distintos con el mismo nombre van a lotes separados: de más, del lado
   * seguro. */
  const claveDe = (f) => norm(cache[f.medio].nombre);
  const lotes = [];
  let actual = [], enActual = {};
  for (const f of frags) {
    if (actual.length >= porTx || enActual[claveDe(f)]) { lotes.push(actual); actual = []; enActual = {}; }
    actual.push(f); enActual[claveDe(f)] = true;
  }
  if (actual.length) lotes.push(actual);

  for (let li = 0; li < lotes.length; li++) {
    const lote = lotes[li];
    /* EL ESPACIADO VA ACA Y NO EN LA HERRAMIENTA. El `dormir(PAUSA)` de los colocadores
     * separa LLAMADAS; estas transacciones corren todas adentro de UNA, asi que sin esto
     * el espaciado real es cero. Ver `MS_ENTRE_TX`: 27 seguidas tiraron Premiere. */
    if (li > 0) await esperarEntreTx();
    let okIO = false, okPegar = false;
    project.lockedAccess(() => {
      okIO = transaccion(project, (a) => {
        for (const f of lote) a.addAction(cache[f.medio].clipItem.createSetInOutPointsAction(tickAlCuadro(Number(f.desde), tpf), tickAlCuadro(Number(f.hasta), tpf)));
      }, `in/out de ${lote.length} fragmento(s)`);
    });
    project.lockedAccess(() => {
      okPegar = transaccion(project, (a) => {
        for (const f of lote) a.addAction(editor.createOverwriteItemAction(cache[f.medio].medio, tickAlCuadro(Number(f.en), tpf), pistaIndex, pistaAudio));
      }, `pegar ${lote.length} fragmento(s)`);
    });
    transacciones += 2;
    if (!okIO || !okPegar) fallosTx++;
  }

  /* LOS IN/OUT SE DEVUELVEN: son del PROYECTO, no de este corte. Dejarlos deja cada
   * medio recortado en el panel para siempre, y cualquier cosa que despues cree una
   * secuencia desde el arranca en el in-point viejo. Ya se pago en `cortar`. Y se
   * DEVUELVEN a como estaban, no se limpian: ver `leerInOut`. */
  let inOut = null;
  if (lotes.length) await esperarEntreTx();   /* tambien se separa del ultimo lote */
  try {
    inOut = await devolverInOut(project, Object.values(cache), "devolver los in/out de los medios");
    transacciones++;
  } catch (e) { inOut = { corrio: false, devueltos: 0, limpiados: 0, mal: [], error: e && e.message ? e.message : String(e) }; }

  /* EL VEREDICTO: releer la pista. Que la transaccion no haya tirado no dice que los
   * N hayan entrado, y con el in/out compartido el modo de fallo esperable es que
   * entren TODOS con el recorte del ULTIMO. */
  const track = await sequence.getVideoTrack(pistaIndex);
  const items = track ? await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
  /* `tiemposDe` NO devuelve `dura` —la primera version la leyo igual e informo
   * "dura undefined" sobre cuatro clips que si tenian largo—, asi que se calcula. */
  const puestos = [];
  for (let k = 0; k < items.length; k++) {
    if (!items[k]) continue;   // el null de getTrackItems: ver `armarSecuencia`
    const t = await tiemposDe(items[k]);
    puestos.push({ desde: t.desde, hasta: t.hasta, entrada: t.entrada, dura: t.hasta - t.desde, item: items[k] });
  }

  /* Y LA PISTA DE AUDIO PEDIDA, para los medios SIN VIDEO: un WAV no pone nada en V, y mirando solo
   * el video el verbo informó «0 de 6… NO HAY CLIP ahi» con los seis en A2, en su lugar (un reporte de uso,
   * 2026-09-29). Es el contador ciego que `insertar` y las capas de `armarSecuencia` ya pagaron. En las
   * dos pistas se exige el MISMO medio: ver `clipDelMedio`. */
  const puestosA = [];
  let etqA = null;
  try {
    const cuantasA = await sequence.getAudioTrackCount();
    if (pistaAudio >= 0 && pistaAudio < cuantasA) {
      etqA = "A" + (pistaAudio + 1);
      const trackA = await sequence.getAudioTrack(pistaAudio);
      const itsA = trackA ? await trackA.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
      for (let k = 0; k < itsA.length; k++) {
        if (!itsA[k]) continue;   // el null de getTrackItems: ver `armarSecuencia`
        const t = await tiemposDe(itsA[k]);
        puestosA.push({ desde: t.desde, hasta: t.hasta, entrada: t.entrada, dura: t.hasta - t.desde, item: itsA[k] });
      }
    }
  } catch (e) { /* sin la pista de audio queda el veredicto del video, que es el de antes */ }

  const bien = [], mal = [], soloAudio = [], cuantizados = [], largoDistinto = [];
  for (const f of frags) {
    /* Contra lo que se PEGÓ, que es el pedido llevado al cuadro: el pedido crudo puede estar entre dos. */
    const dura = (kAlCuadro(f.hasta) - kAlCuadro(f.desde)) / TICKS_POR_SEGUNDO;
    let c = await clipDelMedio(puestos, Number(f.en), cache[f.medio].nombre, 0.05);
    let enAudio = false;
    if (!c) {
      c = await clipDelMedio(puestosA, Number(f.en), cache[f.medio].nombre, 0.05);
      enAudio = !!c;
    }
    if (!c) {
      const ajeno = puestos.find((x) => Math.abs(x.desde - Number(f.en)) < 0.05);
      mal.push(`${f.medio} en ${f.en}s: no está ni en ${pista}` + (etqA ? ` ni en ${etqA}` : "") +
        (ajeno ? ` (en ${pista} arranca ahí OTRO medio${ajeno.medio ? `, "${ajeno.medio}"` : ""})` : ""));
      continue;
    }
    const okDur = Math.abs(c.dura - dura) < 0.05;
    const entrada = c.entrada === null || c.entrada === undefined ? Number(f.desde) : c.entrada;
    const okEnt = Math.abs(entrada - Number(f.desde)) < 0.05;
    if (okDur && okEnt) {
      bien.push(f.en);
      if (enAudio) soloAudio.push(f.en);
      /* El in-point va al cuadro de la secuencia: lo lleva este verbo al más cercano, y si no, Premiere lo
         BAJA al pegar —también el del audio, medido: 0,01075 → 0 y 72,91056 → 72,90 a 50 fps—. Entra en la
         tolerancia, pero para una sincro al sample es el dato: se dice cuánto. */
      if (Math.abs(entrada - Number(f.desde)) > 0.0005) cuantizados.push(`${f.en}s: ${Number(f.desde)} → ${entrada}`);
      /* Y el largo en CUADROS: la tolerancia de 0,05 s se traga un cuadro entero a 25 fps o más. */
      if (tpf !== null) {
        const pedidos = Math.round(dura * TICKS_POR_SEGUNDO / tpf), quedaron = Math.round(c.dura * TICKS_POR_SEGUNDO / tpf);
        if (pedidos !== quedaron) largoDistinto.push(`${f.en}s: ${quedaron} cuadros, pedidos ${pedidos}`);
      }
    }
    else mal.push(`${f.medio} en ${f.en}s${enAudio ? ` (en ${etqA})` : ""}: dura ${c.dura} (queria ${dura.toFixed(3)}), entrada ${c.entrada} (queria ${f.desde})`);
  }

  return {
    resumen:
      `${pista}: ${bien.length} de ${frags.length} fragmentos COLOCADOS Y RELEIDOS` +
      ` en ${transacciones} transacción(es) · ${lotes.length} lote(s)` +
      ` espaciadas ${MS_ENTRE_TX}ms` +
      (porTx > 1 ? ` de hasta ${porTx}, sin repetir medio` : "") +
      (fallosTx ? ` · ${fallosTx} transacción(es) NO corrieron` : "") +
      (soloAudio.length ? ` · ${soloAudio.length} SIN VIDEO: releídos en ${etqA}, no en ${pista}` : "") +
      (cuantizados.length ? ` · ${cuantizados.length} con el in-point llevado al cuadro de la secuencia (${cuantizados.slice(0, 3).join(" | ")}): una sincro al sample va en el archivo` : "") +
      (largoDistinto.length ? ` · OJO: ${largoDistinto.length} con OTRO LARGO en cuadros: ${largoDistinto.slice(0, 3).join(" | ")}` : "") +
      (tpf === null ? " · OJO: no se pudo leer el timebase, y los in/out van sin llevar al cuadro" : "") +
      (mal.length ? ` · MAL ${mal.length}: ${mal.slice(0, 3).join(" | ")}` : "") +
      ` · ${textoInOut(inOut)}`,
    pista: pista, colocados: bien.length, total: frags.length, soloAudio: soloAudio, cuantizados: cuantizados,
    largoDistinto: largoDistinto,
    transacciones: transacciones, mal: mal, inOut: inOut
  };
}

/*
 * SONDA de `Transcript.transcribeClipProjectItem`, que aparecio en 26.5 (2026-09-11).
 *
 * Este archivo documenta —con una investigacion de 16 formas probadas detras— que CREAR
 * una transcripcion por API no se podia. En 26.5 el metodo existe y hay que medir QUE
 * hace, no asumirlo: `api` lee nombres, no llama.
 *
 * Por defecto SOLO LEE: que idiomas dice soportar y si el pack esta disponible. La
 * transcripcion de verdad pide `correr: true`, porque baja un modelo, tarda, y no se
 * dispara sin querer. La firma reporta aridad 2 y no esta documentada, asi que se
 * ENUMERAN formas y se informa cual entro — el patron de `exportar` y `marcar`.
 */
async function sondaTranscribir(params) {
  const project = await getProyecto();
  if (!ppro.Transcript || typeof ppro.Transcript.transcribeClipProjectItem !== "function") {
    throw new Error("Esta version de Premiere no expone `Transcript.transcribeClipProjectItem`. " +
      "Aparecio en 26.5; `api` sobre `Transcript` dice cuantos metodos hay.");
  }
  const info = { idiomas: null, packDisponible: null, yaTenia: null, via: null, resultado: null };

  try {
    const l = await ppro.Transcript.querySupportedLanguages();
    info.idiomas = Array.isArray(l) ? l : (l && l.length !== undefined ? Array.from(l) : String(l));
  } catch (e) { info.idiomas = "querySupportedLanguages tiro: " + (e && e.message ? e.message : e); }

  const idioma = typeof params.idioma === "string" ? params.idioma : "es-ES";
  try {
    info.packDisponible = await ppro.Transcript.isLanguagePackAvailable(idioma);
  } catch (e) { info.packDisponible = "tiro: " + (e && e.message ? e.message : e); }

  let clipItem = null, nombre = null;
  if (params.medio) {
    const m = await buscarMedio(project, params.medio);
    nombre = String(m.name);
    try { clipItem = ppro.ClipProjectItem.cast(m); } catch (e) { clipItem = null; }
    if (!clipItem) throw new Error(`"${nombre}" no se pudo castear a ClipProjectItem.`);
    try { info.yaTenia = await ppro.Transcript.hasTranscript(clipItem); } catch (e) { info.yaTenia = null; }
  }

  if (params.correr === true && clipItem) {
    /* Aridad 2, sin documentar. Se prueban las formas plausibles y se informa cual entro. */
    const formas = [
      ["(clipItem, idioma)", () => ppro.Transcript.transcribeClipProjectItem(clipItem, idioma)],
      ["(clipItem, {language})", () => ppro.Transcript.transcribeClipProjectItem(clipItem, { language: idioma })],
      ["(clipItem, {languageCode})", () => ppro.Transcript.transcribeClipProjectItem(clipItem, { languageCode: idioma })],
      ["(clipItem, null)", () => ppro.Transcript.transcribeClipProjectItem(clipItem, null)],
    ];
    for (const [etq, fn] of formas) {
      try {
        const r = await fn();
        info.via = etq;
        info.resultado = (r && typeof r === "object") ? Object.keys(r).slice(0, 12) : String(r);
        break;
      } catch (e) { info["forma " + etq] = String((e && e.message) || e).slice(0, 130); }
    }
    /* EL VEREDICTO SALE DEL ESTADO: que la llamada no tire no dice que haya transcrito. */
    try { info.tieneDespues = await ppro.Transcript.hasTranscript(clipItem); } catch (e) { info.tieneDespues = null; }
  }

  return {
    resumen:
      `Transcript en esta versión: transcribeClipProjectItem EXISTE` +
      (nombre ? ` · medio "${nombre}"` : " · sin medio, sólo se consultó la API") +
      (info.yaTenia !== null ? ` · tenía transcripción: ${info.yaTenia}` : "") +
      ` · pack "${idioma}": ${info.packDisponible}` +
      (params.correr === true
        ? (info.via ? ` · CORRIÓ vía ${info.via} · tiene transcripción ahora: ${info.tieneDespues}`
                    : " · NINGUNA forma entró (ver detalle)")
        : " · NO se transcribió (pedilo con `correr: true`)"),
    info: info,
  };
}


/*
 * SONDA de las TRANSICIONES, que este archivo daba por no expuestas (2026-09-11).
 *
 * El flujo aparecio reflejando, y la pieza que faltaba estaba en el CLIP, no en la pista:
 * `VideoClipTrackItem.createAddVideoTransitionAction`. La firma no esta documentada —todas
 * reportan aridad 0, que ya se sabe que miente— asi que se ENUMERAN formas y se informa
 * cual entro, como con `exportar` y `marcar`.
 *
 * EL VEREDICTO SALE DE RELEER LA PISTA con `getTrackItems(TRANSITION)`, no de que la
 * transaccion devuelva true.
 */
/*
 * TRANSICION de video en un CORTE. Todo lo de aca esta MEDIDO en el proyecto de prueba el
 * 2026-09-19, con controles; nada se dedujo del nombre de un metodo.
 *
 *   setApplyToStart(bool)       cabeza (true) o cola (false) del clip que se pasa.
 *                               Medido con el control: sobre el mismo clip 5–10,04s,
 *                               true la puso en el corte de 5,00 y false en el de 10,04.
 *   setTransitionAlignment(f)   una FRACCION 0..1, NO los `Constants.TransitionPosition`:
 *                               0 arranca en el corte · 0,5 centrada · 1 termina en el corte
 *                               · mayor a 1 se clampea. Medido con cuatro valores.
 *   setDuration(tick)           el largo.
 *
 * LA TRAMPA: `Constants.TransitionPosition.START` vale 1, y pasarlo da "TERMINA en el
 * corte", que es el lado contrario al que sugiere el nombre. Por eso este verbo toma la
 * fraccion y no el enum.
 *
 * TODO va adentro de UN `lockedAccess` y sin un solo `await` en el medio: creado afuera, el
 * objeto de transicion se invalida y tira "The script object is no longer valid". Es la misma
 * leccion que ya costo `createBinAction`.
 *
 * EL VEREDICTO SALE DE CONTAR, no de que la transaccion devuelva true: releer una transicion
 * devuelve `null` y ni `queryCast` ni `castOrThrow` la recuperan, asi que lo unico que la API
 * da es `getTrackItems(TRANSITION).length`. Para ver DONDE quedo hay que abrir el `.prproj`.
 *
 * Y LO QUE ESTE VERBO NO HACE, que se dice en cada respuesta porque no se ve: el AUDIO.
 * `TransitionFactory` solo expone `createVideoTransition`, y el clip de audio no tiene ningun
 * metodo de transicion — medido reflejando los dos. Un fundido de video sin crossfade de audio
 * es medio trabajo, y esa mitad se hace a mano.
 */
/*
 * POR QUÉ UNA TRANSICIÓN PUEDE NO ENTRAR (2026-10-01). Cuatro de seis contra nests no entraron —transacción en
 * true y el conteo quieto— y la causa no se pudo reproducir: diez variantes contra un nest entero entran, y el
 * estado de esa noche no quedó guardado. La sospecha es la LISTA de la pista: Premiere arma la transición entre un
 * clip y su vecino de lista, y esa secuencia tenía colas de `cortar` FUERA DE ORDEN. Así que cuando no entra se
 * dice, con los tiempos ya leídos, si el clip pegado en el corte es también su vecino de lista. No lee nada más.
 */
function porQueNoEntro(bordes, clipIdx, alInicio) {
  const b = bordes[clipIdx];
  if (!b) return "";
  const corte = alInicio ? b.desde : b.hasta;
  if (corte === null || corte === undefined) return "";
  const pegado = bordes.find((x) => {
    const t = alInicio ? x.hasta : x.desde;
    return x.i !== clipIdx && t !== null && t !== undefined && Math.abs(t - corte) < 0.001;
  });
  const deLista = bordes[alInicio ? clipIdx - 1 : clipIdx + 1];
  if (!pegado) return " · en el corte no hay otro clip pegado";
  if (!deLista || deLista.i !== pegado.i) {
    /* Que Premiere arme la transición con el vecino de LISTA es la SOSPECHA de arriba, no algo medido: se dice
       como sospecha. Decirlo como hecho le daba al editor una causa sin probar (auditoría 2026-10-17, `orden#7`). */
    return ` · OJO: el clip pegado en el corte (el ${pegado.i} de la lista) NO es su vecino en la LISTA de la pista: la pista ` +
      "está FUERA DE ORDEN. La SOSPECHA, sin medir, es que Premiere arma la transición con el vecino de lista y por eso no " +
      "entró. `revisar` marca el desorden; se repara duplicando la secuencia";
  }
  return " · los dos clips del corte están pegados y en orden en la lista";
}

async function transicion(params) {
  const { project, sequence } = await getProyectoYSecuencia();

  const pista = typeof params.pista === "string" ? params.pista : "V1";
  const idx = Number(String(pista).replace(/[^0-9]/g, "")) - 1;
  if (!(idx >= 0)) throw new Error(`Pista "${pista}" no entendida; se espera "V1", "V2"…`);
  const track = await sequence.getVideoTrack(idx);
  if (!track) throw new Error(`No existe la pista ${pista} en "${await nombreDeSecuencia(sequence)}".`);

  const cuantas = async () => {
    const t = await track.getTrackItems(ppro.Constants.TrackItemType.TRANSITION, false);
    return t ? t.length : 0;
  };
  const clips = (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || [];
  if (!clips.length) throw new Error(`${pista} no tiene clips.`);

  const bordes = [];
  for (let k = 0; k < clips.length; k++) {
    const leer = async (fn) => { try { const v = await fn(); return (v && typeof v.seconds === "number") ? v.seconds : null; } catch (e) { return null; } };
    bordes.push({ i: k,
      desde: await leer(() => clips[k].getStartTime && clips[k].getStartTime()),
      hasta: await leer(() => clips[k].getEndTime && clips[k].getEndTime()) });
  }

  /*
   * Direccionar por TIEMPO es lo natural —un editor piensa "un fundido a los 12,5s", no
   * "la cabeza del clip 3"— asi que `segundos` resuelve a clip+lado y se INFORMA a cual
   * cayo. La forma explicita (`indice` + `alInicio`) queda para quien ya sabe cual quiere.
   */
  let clipIdx = null, alInicio = null, corteEn = null;
  if (typeof params.segundos === "number") {
    let mejor = null;
    for (const b of bordes) {
      for (const [t, i, ini] of [[b.desde, b.i, true], [b.hasta, b.i, false]]) {
        if (t === null || t <= 0.0001) continue;                 // el arranque de la pista no es un corte
        /* La cola del ÚLTIMO clip SÍ es un punto válido (un reporte de uso del 29/11): no tiene vecino, y es el caso del hueco,
           medido el 2026-11-07 —fundido entero, de un lado, terminando en el corte—, que el aviso de abajo ya dice.
           «Último» por TIEMPO y no por lista: con la pista fuera de orden, el último de la lista es otro. */
        const d = Math.abs(t - params.segundos);
        if (!mejor || d < mejor.d) mejor = { d: d, t: t, i: i, ini: ini };
      }
    }
    if (!mejor) throw new Error(`${pista} no tiene ningun corte al que apuntar.`);
    if (mejor.d > 1.0) {
      throw new Error(
        `El corte mas cercano a ${params.segundos}s en ${pista} esta en ${mejor.t.toFixed(2)}s, ` +
        `a ${mejor.d.toFixed(2)}s. Se rechaza por las dudas: poner un fundido en el corte equivocado ` +
        `no tira error y solo se ve reproduciendo. Los cortes son: ` +
        bordes.slice(1).map((b) => b.desde.toFixed(2)).join(", ") +
        (bordes.length ? `, y la cola del último en ${Math.max(...bordes.map((b) => b.hasta || 0)).toFixed(2)}` : "") + ".");
    }
    clipIdx = mejor.i; alInicio = mejor.ini; corteEn = mejor.t;
  } else if (typeof params.indice === "number") {
    clipIdx = params.indice;
    alInicio = params.alInicio !== false;
    const b = bordes[clipIdx];
    if (!b) throw new Error(`No hay clip ${clipIdx} en ${pista} (hay ${bordes.length}).`);
    corteEn = alInicio ? b.desde : b.hasta;
  } else {
    throw new Error("Falta decir DONDE: `segundos` (el corte) o `indice` + `alInicio`.");
  }
  const clip = clips[clipIdx];
  if (!clip) throw new Error(`No hay clip ${clipIdx} en ${pista}.`);

  /* El largo va en la grilla de cuadro, como `marcar` y `cortar`: un fundido de 1,013s
     termina entre cuadros, que es la mitad del mismo defecto. */
  const pedida = typeof params.duracion === "number" ? params.duracion : 1;
  const q = await cuantizarAlFrame(sequence, aTick(pedida));
  const dur = q.tick;

  let frac = typeof params.alineacion === "number" ? params.alineacion : 0.5;
  let avisoFrac = "";
  if (frac < 0 || frac > 1) {
    avisoFrac = ` · OJO: alineacion ${frac} fuera de 0..1, la API la CLAMPEA (medido: 2 da lo mismo que 1)`;
    frac = Math.max(0, Math.min(1, frac));
  }

  /*
   * EL HANDLE: cuanto material hay MAS ALLA del corte, que es lo que decide si el fundido
   * pedido entra o Premiere lo acorta EN SILENCIO.
   *
   * Reportado por una sesion real el 2026-09-21: el verbo informo "Cross Dissolve de 1.00s,
   * centrada en el corte" y la transicion salio de 0,5s, medido en el timeline. El verbo no
   * puede releerla —los items de `getTrackItems(TRANSITION)` son null, remedido hoy con las
   * tres formas— pero SI puede calcular lo que hay disponible y avisar antes.
   *
   * Un fundido necesita material de los DOS lados del corte:
   *   el clip que SALE tiene que seguir reproduciendose  ->  mediaDur - suOutPoint
   *   el que ENTRA tiene que empezar antes               ->  suInPoint - mediaStart
   *
   * Y cuanto necesita de cada lado depende de la alineacion: con 0,5 (centrada) es la mitad
   * de cada uno; con 0 todo del que sale; con 1 todo del que entra.
   *
   * La duracion del medio salio de una sonda de hoy y no se podia deducir: `ClipProjectItem`
   * NO expone ninguna duracion —reflejados sus 40 metodos— y el camino es `getMedia()`, cuyo
   * objeto si tiene `getDuration()`. Ojo con la trampa de siempre: la PROPIEDAD `duration`
   * devuelve una Promise y el GETTER devuelve el valor.
   *
   * Si no se puede leer, se DICE que no se pudo. Un handle que no se midio no es un handle
   * que alcance, y callarlo reintroduce el defecto que esto viene a cerrar.
   */
  const handleDe = async (c) => {
    if (!c) return null;
    /* A OTRA VELOCIDAD NO SE CALCULA (2026-10-20): la entrada de la API va en tiempo de clip —fuente ÷ velocidad,
       medido— y restarle el arranque del medio, que es fuente, mezclaba unidades. La salida a otra velocidad no está
       medida, así que se dice sin medir en vez de dar un handle inventado. */
    const v = await velocidadDe(c);
    if (v !== 1) return { error: v === null ? "velocidad sin leer" : `va a ${v}x: el handle a otra velocidad no está medido` };
    try {
      const inP = aSegundos(await c.getInPoint());
      const outP = aSegundos(await c.getOutPoint());
      const pi = await c.getProjectItem();
      const ci = ppro.ClipProjectItem.cast(pi);
      const media = await ci.getMedia();
      const dur = (await media.getDuration()).seconds;
      const ini = (await media.getStart()).seconds;
      /* EL ARRANQUE DEL MEDIO NO SE RESTA (2026-12-08, un reporte de uso del 2/12). `getInPoint` y `getOutPoint` van
         desde 0 en el medio, y `getStart` es su TIMECODE de arranque: son relojes distintos. Con un medio que arranca
         en 809 s el clip que ENTRA daba un handle de −801 s y el aviso salía falso con 8 s de sobra; y el que SALE
         sumaba esos 809 s y no avisaba NUNCA, que es peor. Con un medio que arranca en 0 —el único que se había
         medido— las dos cuentas daban lo mismo. `medioEmpieza` queda informado, y no entra en ninguna cuenta. */
      return { entrada: inP, salida: outP, medioDura: dur, medioEmpieza: ini,
               antes: inP, despues: dur - outP };
    } catch (e) { return { error: String((e && e.message) || e).slice(0, 90) }; }
  };
  /* Una transicion es la COLA de un clip y la CABEZA del siguiente. Cual es cual sale de
     `alInicio`, que ya esta resuelto arriba por tiempo o explicito. Y el VECINO se busca por TIEMPO,
     no por lista: con la pista fuera de orden, el de al lado en la lista es otro plano, y el aviso de
     handle hablaba de él (auditoría 2026-10-17, `orden#7`).
   *
   * SIN CLIP PEGADO AL CORTE NO HAY VECINO (2026-11-07, un reporte de uso del 4/11). Había un respaldo, «el de lista», y era
   * justo el caso en que mide un clip que no participa: en un caso real, un fundido en la cola de un clip con un HUECO después
   * midió el handle del clip que arrancaba 3,5 s más tarde y avisó «HANDLE NO DA» sobre un fundido que entró entero.
   * Y lo que arma Premiere sobre un hueco se MIDIÓ en el `.prproj` de Prueba 2, 0,4 s pedidos: con hueco del otro lado
   * IGNORA la alineación —cola con 0, 0,5 y 1, cabeza con 0, 0,5 y 1, seis de seis— y pone el fundido ENTERO, de UN
   * lado, sobre el propio clip: en la cola termina en el corte y en la cabeza arranca en él. No pide material de
   * ningún lado, así que ahí no se mide handle. La tolerancia de «pegado» es medio cuadro y no un milisegundo: los
   * bordes de la API pueden caer entre cuadros, y con 0,001 un vecino de verdad podía no encontrarse. */
  let medioCuadro = 0.001;
  try { const tpf = Number(await sequence.getTimebase()); if (tpf > 0) medioCuadro = tpf / TICKS_POR_SEGUNDO / 2; } catch (e) { /* queda 0,001 */ }
  const pegadoAlCorte = (campo) => {
    const x = bordes.find((y) => y.i !== clipIdx && y[campo] !== null && y[campo] !== undefined &&
      Math.abs(y[campo] - corteEn) < medioCuadro);
    return x ? clips[x.i] : null;
  };
  const vecino = alInicio ? pegadoAlCorte("hasta") : pegadoAlCorte("desde");

  /*
   * PREMIERE TRUNCA CADA LADO POR SEPARADO, Y EL FUNDIDO PIERDE UN CUADRO (2026-12-08, un reporte de uso del 2/12).
   * Medido en el `.prproj`, a 25 fps: 1 s con alineación 0,508 quedó de 12 + 12 cuadros, 4,6 s con 0,487 de 56 + 58
   * —114 y no 115— y 1 s con 0,3 de 7 + 17. Sólo el 0,5 exacto queda entero (12 + 13). Llevar la alineación a `k/N`
   * NO lo arregla: 7/25, 13/25, 56/115 y 24/49 volvieron a perder el cuadro, porque la cuenta de Premiere no cae en
   * el entero. Lo que sí: pedir UN CUADRO DE MÁS y apuntar al MEDIO cuadro —(k + 0,5) / (N + 1)—, así el truncado
   * de cada lado cae en k y en N − k con medio cuadro de margen de cada uno. Medido, cuatro de cuatro: 7 + 18,
   * 13 + 12, 56 + 59 y 12 + 13. Sólo con clip de los DOS lados: con hueco Premiere ignora la alineación y pone el
   * fundido entero, y ahí un cuadro de más sería un cuadro de más. En los extremos (0 y 1) no hay nada que repartir.
   */
  let durApi = dur, fracApi = frac, reparto = null;
  {
    let tb = null;
    try { tb = Number(await sequence.getTimebase()); } catch (e) { tb = null; }
    const kDur = Number(dur.ticks);
    if (vecino && tb > 0 && isFinite(kDur) && frac > 0.001 && frac < 0.999) {
      const N = Math.round(kDur / tb);
      const k = Math.round(frac * N - 1e-9);   // el medio justo va para abajo, como el 0,5 de Premiere: 12 + 13
      if (N >= 2 && k >= 1 && k <= N - 1 && Math.abs(N * tb - kDur) < 1) {
        durApi = ppro.TickTime.createWithTicks(String((N + 1) * tb));
        fracApi = (k + 0.5) / (N + 1);
        reparto = { cuadros: N, antes: k, despues: N - k, segundosAntes: k * tb / TICKS_POR_SEGUNDO, segundosDespues: (N - k) * tb / TICKS_POR_SEGUNDO };
      }
    }
  }
  const hSale  = alInicio ? (vecino ? await handleDe(vecino) : null) : await handleDe(clips[clipIdx]);
  const hEntra = alInicio ? await handleDe(clips[clipIdx]) : (vecino ? await handleDe(vecino) : null);

  const pedidaSeg = aSegundos(dur);
  let avisoHandle = "";
  if (!vecino) {
    const comoLoArma = alInicio ? frac <= 0.001 : frac >= 0.999;
    avisoHandle = ` · del otro lado del corte NO hay clip pegado (hueco): Premiere arma un fundido de UN lado, ENTERO ` +
      `y sobre este clip, ${alInicio ? "ARRANCANDO" : "TERMINANDO"} en el corte` +
      (comoLoArma ? "" : `: la alineación pedida (${frac}) NO se aplica`) + " (medido en el .prproj)";
  } else {
    const ok = (h) => h && !h.error && Number.isFinite(h.antes) && Number.isFinite(h.despues);
    // En CUADROS cuando hay reparto: es lo que Premiere va a pedir de cada lado, no la fracción cruda.
    const necesitaAntes = reparto ? reparto.segundosAntes : pedidaSeg * frac;             // del que ENTRA, antes de su in-point
    const necesitaDespues = reparto ? reparto.segundosDespues : pedidaSeg * (1 - frac);   // del que SALE, despues de su out-point
    const topes = [];
    if (ok(hEntra) && frac > 0.001) topes.push({ lado: "el clip que ENTRA", hay: hEntra.antes, necesita: necesitaAntes });
    if (ok(hSale) && frac < 0.999) topes.push({ lado: "el clip que SALE", hay: hSale.despues, necesita: necesitaDespues });
    const cortos = topes.filter((x) => x.hay < x.necesita - 0.001);
    if (cortos.length) {
      /* PREMIERE SE QUEDA CON LO POSIBLE DE CADA LADO, no la achica pareja (2026-11-07). La cuenta vieja escalaba el
         fundido manteniendo la alineación —`hay / frac`— y predecía mal. Medido en el `.prproj` de Prueba 2, 0,4 s
         centrados: con 0 s antes del in-point del que entra quedó de 0,2 s, toda DESPUÉS del corte (la cuenta vieja
         decía ~0); con 0,12 s quedó de 0,32 s, de 2,88 a 3,20 (decía ~0,24). Y es lo del nest del 2026-10-01: centrada
         de 1 s, ~0,5. Lo que queda es la suma de lo que alcanza de cada lado, y queda corrida hacia el que tiene. */
      const queda = topes.reduce((s, x) => s + Math.max(0, Math.min(x.hay, x.necesita)), 0);
      const todoMedido = (frac <= 0.001 || ok(hEntra)) && (frac >= 0.999 || ok(hSale));
      avisoHandle =
        ` · OJO: PEDISTE ${pedidaSeg.toFixed(3)}s Y EL HANDLE NO DA. ` +
        cortos.map((x) => `${x.lado} tiene ${x.hay.toFixed(3)}s y necesita ${x.necesita.toFixed(3)}s`).join("; ") +
        `. Premiere se queda con lo que hay de cada lado del corte (medido): ` +
        (todoMedido ? `va a quedar de ~${queda.toFixed(3)}s, corrida hacia el lado con material,`
                    : `del lado medido quedan ~${queda.toFixed(3)}s,`) +
        ` sin avisar, y no se puede releer para comprobarlo`;
    } else if (!topes.length) {
      avisoHandle = " · el handle NO se pudo medir" +
        (hSale && hSale.error ? ` (sale: ${hSale.error})` : "") +
        (hEntra && hEntra.error ? ` (entra: ${hEntra.error})` : "") +
        ": no se puede afirmar que la duración pedida entre";
    }
    /* UN LADO SIN MEDIR NO ES UN LADO QUE ALCANCE. Hasta el 2026-09-30, con un lado medido y bien y
       el otro con error, no se decía nada: el caso de un NEST —su item es una secuencia, y `getMedia`
       puede no dar lo que da un archivo— contra una charla con material de sobra. Premiere la
       recortó a 0,5 s de un lado y el resumen afirmó «1.00s, centrada» (un reporte de uso, 2026-09-29). */
    const sinMedir = [];
    if (frac > 0.001 && !ok(hEntra)) sinMedir.push(`el clip que ENTRA${hEntra && hEntra.error ? ` (${hEntra.error})` : ""}`);
    if (frac < 0.999 && !ok(hSale)) sinMedir.push(`el clip que SALE${hSale && hSale.error ? ` (${hSale.error})` : ""}`);
    /* Y QUÉ HACE PREMIERE ahí, medido el 2026-10-01 contra un nest que entra entero, en los dos órdenes:
       centrada, la ACORTA a la mitad y la pone toda sobre el nest; alineada a un extremo, entra ENTERA aunque al
       nest le falte material de ese lado. El largo se leyó del `.prproj`: por API no se relee. */
    if (topes.length && sinMedir.length) {
      const extremo = frac <= 0.001 || frac >= 0.999;
      avisoHandle += ` · OJO: el handle de ${sinMedir.join(" y de ")} NO se pudo medir: si es un nest que entra ` +
        (extremo ? "entero, Premiere la pone ENTERA igual, sin material de ese lado (medido): mirá el cuadro"
                 : "entero, Premiere la ACORTA a la mitad y la pone toda sobre el nest (medido: centrada de 1 s quedó de ~0,5 s)");
    }
  }

  /*
   * El default es el Cross Dissolve MODERNO, que es el que Premiere pone con Cmd+D.
   * `ADBE Cross Dissolve` NO es ese: entra como "Cross Dissolve (Legacy)" —medido leyendo
   * el DisplayName del `.prproj`, y lo cazo el editor mirando el timeline—. Los dos
   * matchName salieron del XML del proyecto de prueba, que tenia una de cada:
   *     «Cross Dissolve»          -> AE.AE_Impact_Dissolve
   *     «Cross Dissolve (Legacy)» -> ADBE Cross Dissolve
   */
  const nombre = typeof params.matchName === "string" ? params.matchName : "AE.AE_Impact_Dissolve";
  /* Un matchName que no existe hace que `createVideoTransition` no devuelva nada y el verbo
     diria "no se agrego" sin decir por que. Se comprueba ANTES y se ofrece la lista. */
  let conocidos = null;
  try {
    const l = await ppro.TransitionFactory.getVideoTransitionMatchNames();
    conocidos = Array.isArray(l) ? l.map(String) : Array.from(l || []).map(String);
  } catch (e) { conocidos = null; }
  if (conocidos && conocidos.length && conocidos.indexOf(nombre) === -1) {
    const parecidos = conocidos.filter((x) => /dissolve|disolv/i.test(x)).slice(0, 8);
    throw new Error(
      `La transicion "${nombre}" no esta entre las ${conocidos.length} que conoce Premiere. ` +
      (parecidos.length ? `Disolvencias disponibles: ${parecidos.join(", ")}. ` : "") +
      `NO se ejecuto nada.`);
  }
  const antes = await cuantas();

  let ok = false, excepcion = null, entradas = 0;
  const intentar = (c) => {
    try {
      project.lockedAccess(() => {
        const t = ppro.TransitionFactory.createVideoTransition(nombre);
        const o = new ppro.AddTransitionOptions();
        o.setDuration(durApi);
        o.setApplyToStart(alInicio);
        o.setTransitionAlignment(fracApi);
        const accion = c.createAddVideoTransitionAction(t, o);
        entradas++;   // desde acá se entró en la transacción: es un Cmd+Z, agregue algo o no
        ok = transaccion(project, (a) => { a.addAction(accion); }, "agregar transicion");
      });
      excepcion = null;
    } catch (e) { excepcion = String((e && e.message) || e).slice(0, 140); }
  };
  intentar(clip);
  let despues = await cuantas();
  /* UN REINTENTO SI EL CLIP SE INVALIDÓ (2026-12-02, un reporte de uso del 29/11). En un armado en tanda, recién
     creada la secuencia, a veces contesta «The script object is no longer valid» sin agregar nada, y a mano un
     reintento a los 3 s anduvo siempre. El clip de arriba se leyó antes de varios await. Se reintenta UNA vez, con el
     clip RELEÍDO por sus bordes, y sólo si el conteo no se movió: así no puede quedar doble. No se pudo provocar en el
     proyecto de prueba: el camino lo cubre `test.js`, y el resumen dice cuándo se usó. */
  let reintento = false;
  if (despues === antes && excepcion && /no longer valid/i.test(excepcion)) {
    await new Promise((r) => setTimeout(r, 3000));
    const frescos = (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || [];
    const b = bordes[clipIdx];
    let otro = null;
    for (const c of frescos) {
      if (!c) continue;
      try {
        const d = (await c.getStartTime()).seconds, h = (await c.getEndTime()).seconds;
        if (Math.abs(d - b.desde) < medioCuadro && Math.abs(h - b.hasta) < medioCuadro) { otro = c; break; }
      } catch (e) { /* sigue */ }
    }
    if (otro) { reintento = true; intentar(otro); despues = await cuantas(); }
  }
  const donde = frac <= 0.05 ? "arranca EN el corte" : frac >= 0.95 ? "TERMINA en el corte"
    : Math.abs(frac - 0.5) < 0.06 ? "centrada en el corte" : `${Math.round(frac * 100)}% adentro`;

  const base =
    `${pista} · ${nombre} PEDIDA de ${aSegundos(dur).toFixed(2)}s, ${donde}, en el corte de ` +
    `${corteEn === null ? "?" : corteEn.toFixed(2)}s (${alInicio ? "cabeza" : "cola"} del clip ${clipIdx})` +
    ` · transiciones ${antes} → ${despues}` +
    (reintento ? " · entró al SEGUNDO intento («no longer valid» en el primero, sin agregar nada)" : "");

  if (despues > antes) {
    return {
      resumen: base + (entradas > 1 ? ` · se entró en ${entradas} transacciones: ${entradas} Cmd+Z` : ` · UN Cmd+Z la saca`) +
        ` · el AUDIO NO se toca: la API no tiene transiciones de audio, el crossfade va a mano` +
        (q.dicho && /NO SE CUANTIZ/.test(q.dicho) ? ` · ${q.dicho}` : ` · ${q.dicho}`) + avisoFrac +
        (reparto ? ` · reparto: ${reparto.antes} cuadro(s) antes del corte y ${reparto.despues} después` : "") +
        /* El aviso del handle va ANTES del "no se puede releer", porque es la unica cosa que
           este verbo SI puede afirmar sobre la duracion real. */
        avisoHandle +
        ` · DONDE quedo no se puede releer por API (devuelve null): esto cuenta que aparecio una, no que este bien puesta`,
      puesta: true, pista: pista, corte: corteEn, clip: clipIdx, alInicio: alInicio,
      alineacion: frac, duracion: aSegundos(dur), antes: antes, despues: despues, transaccion: ok,
      reintento: reintento, transacciones: entradas, reparto: reparto,
      handleSale: hSale, handleEntra: hEntra,
    };
  }
  return {
    resumen: `NO SE AGREGO NADA · ${base}` +
      (excepcion ? ` · ${excepcion}` : ` · la transaccion devolvio ${ok}`) +
      ` · si ese corte YA tenia transicion, Premiere no agrega otra` + porQueNoEntro(bordes, clipIdx, alInicio),
    puesta: false, pista: pista, corte: corteEn, clip: clipIdx, alInicio: alInicio,
    antes: antes, despues: despues, transaccion: ok, excepcion: excepcion,
    reintento: reintento, transacciones: entradas,
  };
}





/* Los eventos que llegaron, acumulados ENTRE llamadas. El panel es un contexto largo
 * —poletea sin parar— asi que un array de modulo sobrevive de un comando al siguiente, y
 * eso es lo que hace medible un evento: registrar, provocar, y leer despues. */
const EVENTOS_VISTOS = [];
let EVENTOS_REGISTRADOS = null;

/*
 * SONDA de EventManager (2026-09-11).
 *
 * Lo que interesa no es el mecanismo sino UN evento concreto:
 * `OperationCompleteEvent.EVENT_EXPORT_MEDIA_COMPLETE`. Este archivo dice que el modo `ame`
 * de `exportar` no se puede confirmar "porque el archivo lo escribe otro proceso despues".
 * Si ese evento llega, se puede.
 *
 * Se prueba con IMPORT_MEDIA_COMPLETE, que es barato de provocar y usa el mismo mecanismo.
 */
/*
 * `VideoTrack` expone isMuted/setMute IGUAL que `AudioTrack`, y este repo tiene documentado
 * —con un cuadro negro que se entrego— que "una pista con el OJO APAGADO no la ve NINGUN
 * verbo". Que el metodo EXISTA no dice que sea el ojito: en video el control es Toggle Track
 * Output y el nombre dice "mute", que es vocabulario de audio. Eso se decide MIRANDO EL
 * CUADRO y midiendolo, no por el nombre del metodo ni porque la llamada no tire.
 */
/*
 * Lo que queda de la API, medido por METODO y no por objeto. El inventario de objetos se
 * cerro el 2026-09-11; este es el paso siguiente: `Sequence` tiene 33 metodos de instancia
 * y el bridge usaba 20, y varios de los que faltaban cierran agujeros que este archivo
 * tiene documentados como ABIERTOS —la nest, el relink, los LUT, el texto en pantalla—.
 *
 * Los modos estan separados POR RIESGO a proposito: `leer` es el default y no escribe nada.
 * Lo que escribe se pide, y el veredicto sale de RELEER, nunca de que la llamada no tire.
 */
/*
 * LOS PROYECTOS ABIERTOS, no sólo el que tiene foco (2026-09-11)
 *
 * `guardar` guarda el proyecto CON FOCO, y eso alcanzaba mientras hubiera uno solo. Con dos
 * abiertos, el Cmd+Q del macro saca el cartel de "guardar antes de cerrar" **del otro**, ese
 * cartel BLOQUEA el quit, y `recargar.js --reiniciar` se cuelga los 45s y termina culpando al
 * macro — que es el informe equivocado que este archivo ya documenta tres veces.
 *
 * Se enumeran con `ProjectUtils.getProjectViewIds()` + `getProjectFromViewId()`. Medido: con
 * UN proyecto abierto devuelve 1 y con DOS devuelve 2.
 */
/*
 * RELINK: repuntar un medio a otro archivo (2026-09-11)
 *
 * Medido de punta a punta sobre un proyecto armado a proposito, con el ciclo entero:
 *
 *   proyecto abierto con el medio AUSENTE   isOffline true  · el export dio la placa roja
 *   changeMediaFilePath + refreshMedia      isOffline false
 *   export despues                          IDENTICO al sano (media 124,338)
 *   cerrar y reabrir                        sigue online: la reparacion PERSISTE
 *
 * Y dos cosas que salieron de medirlo y cambian como se usa:
 *
 *  - Un clip offline NO exporta NEGRO: exporta la placa "Media Offline", que dio media
 *    97,83. Detectarlo preguntando "el cuadro es negro" no funciona; se pregunta `isOffline`.
 *  - Premiere RELINKEA SOLO cuando el archivo se movio dentro del arbol del proyecto. Hizo
 *    falta mandarlo afuera y con otro nombre para conseguir un offline de verdad.
 *
 * NO pasa por executeTransaction, asi que NO hay Cmd+Z: se desanda relinkeando a la ruta
 * anterior, que por eso se informa.
 */
async function relink(params) {
  const project = await getProyecto();
  if (typeof params.medio !== "string" || !params.medio.trim()) {
    throw new Error("Falta `medio`: el nombre del medio en el panel. Se exige objetivo explícito.");
  }
  if (typeof params.ruta !== "string" || !params.ruta.trim()) {
    throw new Error("Falta `ruta`: el archivo al que hay que repuntar el medio.");
  }
  const item = await buscarMedio(project, params.medio);
  if (!item) throw new Error(`No hay ningún medio que coincida con "${params.medio}".`);
  /* CASTEAR: estos métodos viven en ClipProjectItem y `buscarMedio` devuelve un ProjectItem.
     Sin el cast contestan "is not a function", que se lee como que la API no los tiene. */
  let ci = null;
  try { ci = ppro.ClipProjectItem.cast(item); } catch (e) { ci = null; }
  if (!ci) throw new Error(`"${String(item.name)}" no se pudo castear a ClipProjectItem (¿es un bin o una secuencia?).`);

  let puede = null;
  try { puede = await ci.canChangeMediaPath(); } catch (e) { puede = "no se pudo leer: " + String((e && e.message) || e).slice(0, 40); }
  if (puede === false) {
    throw new Error(`"${String(item.name)}": canChangeMediaPath() dice false, así que NO se intentó. No se ejecutó nada.`);
  }

  const leer = async () => {
    let ruta = "?", off = "?";
    try { ruta = String(await ci.getMediaFilePath()); } catch (e) { ruta = "no se pudo leer"; }
    try { off = await ci.isOffline(); } catch (e) { off = "no se pudo leer"; }
    return { ruta, off };
  };
  const antes = await leer();

  let devolvio = null, error = null;
  try { devolvio = await ci.changeMediaFilePath(params.ruta); }
  catch (e) { error = String((e && e.message) || e).slice(0, 90); }
  try { await ci.refreshMedia(); } catch (e) { /* el veredicto igual sale de releer */ }

  const despues = await leer();
  const cambio = antes.ruta !== despues.ruta;
  const reparo = antes.off === true && despues.off === false;

  return {
    resumen:
      `"${String(item.name)}": ${cambio ? "REPUNTADO" : "NO CAMBIÓ LA RUTA"}` +
      ` · ${antes.ruta} → ${despues.ruta}` +
      ` · offline ${antes.off} → ${despues.off}` +
      (reparo ? " · REPARADO: estaba offline y ahora no" : "") +
      (error ? ` · changeMediaFilePath TIRÓ: ${error}` : ` · devolvió ${devolvio}`) +
      " · NO pasa por executeTransaction: NO hay Cmd+Z, se desanda repuntando a la ruta anterior" +
      " · es del MEDIO, así que afecta a TODA secuencia que lo use",
    cambio: cambio, reparo: reparo,
    rutaAntes: antes.ruta, rutaDespues: despues.ruta,
    offlineAntes: antes.off, offlineDespues: despues.off,
  };
}

/*
 * CLONAR un clip del timeline, con su trabajo, a otro lugar (2026-09-11)
 *
 * Es la copia que `copiarEfecto` NO puede dar: ese COMPARTE la instancia —el editor apago un
 * efecto en la secuencia nueva y se le apago en su montaje— y este da una copia de verdad.
 * Probado por la INVERSA, que es lo unico que distingue copia de vinculo: escribiendo en el
 * CLON, el original no se movio. Con `Motion` y con un `Lumetri` agregado.
 *
 * LA TRAMPA DE LA FIRMA, y por eso este verbo existe en vez de exponer el metodo crudo:
 * `createCloneTrackItemAction` toma OFFSETS relativos al clip origen, no posiciones. Pedir
 * "tick 40" sobre un clip que arranca en 2,52 deja el clon en 42,52, y el argumento de pista
 * se SUMA al indice de origen. El verbo recibe el destino ABSOLUTO y hace la resta.
 */
async function clonar(params) {
  const { project, sequence } = await getProyectoYSecuencia();
  const ubic = await ubicarClip(sequence, params);
  if (!ubic || !ubic.clip) throw new Error("No se ubicó el clip. Pedilo con `pista` + `indice` o con `nombre`.");
  if (ubic.esAudio) throw new Error(`"${ubic.nombre}" está en ${ubic.pista}: clonar está medido sobre clips de VIDEO, no de audio.`);
  if (typeof params.aPista !== "number") throw new Error("Falta `aPista`: el número de pista de video destino (1 = V1).");
  if (typeof params.aSegundos !== "number") throw new Error("Falta `aSegundos`: dónde va el clon, en segundos de la secuencia.");

  const cuantasV = await sequence.getVideoTrackCount();
  const destIdx = params.aPista - 1;
  if (destIdx < 0) throw new Error(`\`aPista\` es ${params.aPista}; la primera es 1.`);
  /*
   * LA PISTA DESTINO: una que existe, o LA SIGUIENTE a la última, que el clon crea (2026-09-26).
   * `getVideoTrack` con un índice de más no devuelve null: TIRA «BE: An invalid track index was
   * passed to the sequence.», y el verbo moría antes de clonar con ese mensaje crudo (un reporte de uso,
   * 2026-09-25) —y lo que se decía, que clonar CREA pistas, salía de la sonda, nunca de este verbo—.
   * Medido con la sonda el 2026-09-26: un clon de V3 a una V4 que no existía creó UNA pista —3 → 4— y
   * cayó en ella, sin tocar V3. Así que se acepta exactamente la siguiente, y se relee que la cuenta
   * subió en uno y que el clon está ahí. Más arriba no está medido: rebota.
   */
  if (destIdx > cuantasV) {
    throw new Error(
      `No existe V${params.aPista}: "${sequence.name}" tiene ${cuantasV} pista(s) de video (V1 a V${cuantasV}), ` +
      `y NO se ejecutó nada. \`clonar\` crea como mucho la siguiente, V${cuantasV + 1}; más arriba, agregalas en Premiere.`
    );
  }
  const pistaNueva = destIdx === cuantasV;
  const origenIdx = Number(String(ubic.pista).replace(/^V/i, "")) - 1;

  /* Al cuadro, como `marcar`: la API acepta sub-frame y un clip entre frames deja huecos de
     medio cuadro que `revisar` informa y que nadie pidió. */
  let tb = null;
  try { tb = Number(await sequence.getTimebase()); } catch (e) { tb = null; }
  let segDestino = params.aSegundos, cuantizado = "no se pudo cuantizar";
  if (isFinite(tb) && tb > 0) {
    const ticks = Math.round(params.aSegundos * TICKS_POR_SEGUNDO);
    const ali = Math.round(ticks / tb) * tb;
    segDestino = ali / TICKS_POR_SEGUNDO;
    cuantizado = Math.abs(segDestino - params.aSegundos) < 1e-9
      ? "ya caía en cuadro"
      : `movido ${((segDestino - params.aSegundos) * 1000).toFixed(1)}ms al cuadro`;
  }

  const t4 = await tiemposDe(ubic.clip);
  /* El OFFSET en ticks y desde el inicio EXACTO (2026-10-12): con el redondeado al milisegundo, a 30 fps un
     clip en 30,73333 se leía 30,733, y el clon caía 0,33 ms pasado el cuadro pedido —sin su primer cuadro y
     con uno de más al final—. A 25 fps no se veía: ahí cada cuadro son 40 ms justos. */
  const inicioExacto = Number((await ubic.clip.getStartTime()).ticks);
  const offsetTicks = Math.round(segDestino * TICKS_POR_SEGUNDO) - inicioExacto;
  const track = pistaNueva ? null : await sequence.getVideoTrack(destIdx);
  const contar = async () => track
    ? (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)).length
    : 0;
  const antes = track ? await contar() : 0;

  const ed = await ppro.SequenceEditor.getEditor(sequence);
  let ok = false, error = null;
  try {
    project.lockedAccess(() => {
      const acc = ed.createCloneTrackItemAction(
        ubic.clip,
        ppro.TickTime.createWithTicks(String(offsetTicks)),   /* OFFSET de tiempo, no posición */
        destIdx - origenIdx,               /* OFFSET de pista, no índice */
        0
      );
      ok = transaccion(project, (a) => { a.addAction(acc); }, "clonar clip");
    });
  } catch (e) { error = String((e && e.message) || e).slice(0, 90); }

  /* EL VEREDICTO SALE DE RELEER LA PISTA DESTINO. `executeTransaction` devolvió true sobre
     clones que no habían entrado, y contar la pista equivocada informó "NO CLONÓ" sobre tres
     que sí: el contador ciego de este archivo, pagado en esta misma medición. */
  const cuantasDespues = await sequence.getVideoTrackCount();
  const trackDespues = destIdx < cuantasDespues ? await sequence.getVideoTrack(destIdx) : null;
  /* Y EL CLON ES DEL MISMO MEDIO, no cualquier clip que arranque ahí (2026-10-18): por tiempo solo, un clon
     que no entró en un punto donde ya arrancaba otro clip contestaba «CLONADO» con los datos del ajeno, y
     `quedo.indice` apuntaba a él (auditoría 2026-10-17). Es `clipDelMedio`. */
  let medioOrigen = null;
  try { medioOrigen = String((await ubic.clip.getProjectItem()).name); } catch (e) { medioOrigen = null; }
  let despues = 0, quedo = null;
  if (trackDespues) {
    const items = await trackDespues.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    despues = items.length;
    const lista = [];
    for (let i = 0; i < items.length; i++) {
      if (!items[i]) continue;
      lista.push({ i: i, item: items[i], desde: aSegundos(await items[i].getStartTime()) });
    }
    const x = medioOrigen === null ? null : await clipDelMedio(lista, segDestino, medioOrigen, 0.05);
    if (x) {
      const t = await tiemposDe(x.item);
      quedo = { indice: x.i, desde: t.desde, hasta: t.hasta };
    }
  }

  return {
    resumen:
      (quedo
        ? `CLONADO "${ubic.nombre}" de ${ubic.pista}[${ubic.indice}] a V${params.aPista}[${quedo.indice}] ${quedo.desde}–${quedo.hasta}s`
        : `NO SE CLONÓ "${ubic.nombre}" (la pista destino sigue con ${despues} clip(s)); transacción ${ok}`) +
      ` · tiempo: ${cuantizado}` +
      (error ? ` · TIRÓ: ${error}` : "") +
      (pistaNueva && cuantasDespues === cuantasV + 1 ? ` · CREÓ V${params.aPista}, la pista pedida` : "") +
      (cuantasDespues !== cuantasV + (pistaNueva && quedo ? 1 : 0)
        ? ` · OJO: la secuencia pasó de ${cuantasV} a ${cuantasDespues} pistas de video` +
          (pistaNueva ? ` y se esperaba ${cuantasV + 1}` : " sin que se pidiera ninguna")
        : "") +
      (cuantasDespues > cuantasV ? " · no hay API para borrar pistas: si sobra, a mano" : "") +
      (quedo
        ? " · el clon es INDEPENDIENTE: sus efectos se retocan sin tocar el original, y nace SIN su audio vinculado" +
          " · UN Cmd+Z lo saca" + (pistaNueva ? " (si también saca la pista creada, no está medido)" : "")
        : ""),
    clono: !!quedo, quedo: quedo,
    pistasAntes: cuantasV, pistasDespues: cuantasDespues,
  };
}

async function proyectosAbiertos(params) {
  const guardarEstas = Array.isArray(params.guardar) ? params.guardar.map(String) : [];
  let ids = [];
  try { ids = await ppro.ProjectUtils.getProjectViewIds(); } catch (e) { ids = []; }
  const lista = [];
  for (const id of ids) {
    let p = null;
    try { p = await ppro.ProjectUtils.getProjectFromViewId(id); } catch (e) { p = null; }
    if (!p) { lista.push({ viewId: String(id), nombre: null, ruta: null, error: "no se pudo traer" }); continue; }
    const fila = { viewId: String(id), nombre: String(p.name), ruta: String(p.path || "") };
    /*
     * `guardar` es una LISTA DE RUTAS, no un booleano, y esa firma ES el arreglo de un bug
     * que ya mordio el 2026-09-11: la primera version guardaba "todos los que tuvieran
     * ruta", y una ruta cuyo ARCHIVO fue borrado sigue siendo una ruta. Premiere abrio
     * "Project Modified — The project file has been modified since last save" al intentar
     * guardar ahi, que es EXACTAMENTE el modal que todo esto existe para evitar.
     *
     * Quien puede guardarse lo decide el que VE EL DISCO, y eso es el servidor. El panel no
     * ve el disco, asi que no tiene con que decidirlo y no debe intentarlo.
     */
    if (guardarEstas.length && fila.ruta && guardarEstas.indexOf(fila.ruta) !== -1) {
      try { await p.save(); fila.guardado = "sí"; }
      catch (e) { fila.guardado = "FALLÓ: " + String((e && e.message) || e).slice(0, 60); }
    }
    lista.push(fila);
  }
  return {
    resumen: `${lista.length} proyecto(s) abierto(s): ` +
      lista.map((x) => `"${x.nombre}"${x.guardado ? " [guardado: " + x.guardado + "]" : ""}`).join(" · "),
    proyectos: lista,
  };
}

/*
 * Cerrar un proyecto SIN que aparezca el cartel. `CloseProjectOptions.setPromptIfDirty(false)`
 * está medido el 2026-09-11: cierra sin preguntar y DESCARTA los cambios en silencio.
 *
 * Por eso el default es GUARDAR antes de cerrar, y descartar hay que PEDIRLO. Perder trabajo
 * para que una automatización no se trabe es el intercambio equivocado — y este archivo ya
 * tiene escrito que `close()` es "la clase de acción de la que no se vuelve".
 *
 * El parámetro se llama `cual` y NO `proyecto` a propósito: `proyecto` es la GUARDA del
 * despachador, que exige que el proyecto con foco sea ese. Acá hay que poder cerrar uno que
 * NO tiene el foco, que es justamente el caso que traba el Cmd+Q.
 */
async function cerrarProyecto(params) {
  if (typeof params.cual !== "string" || !params.cual.trim()) {
    throw new Error("Falta `cual`: el nombre (o parte) del proyecto a cerrar. Se exige objetivo explícito.");
  }
  let ids = [];
  try { ids = await ppro.ProjectUtils.getProjectViewIds(); } catch (e) { ids = []; }
  const abiertos = [];
  for (const id of ids) {
    try { const p = await ppro.ProjectUtils.getProjectFromViewId(id); if (p) abiertos.push(p); } catch (e) { /* sigo */ }
  }
  if (abiertos.length <= 1) {
    throw new Error(`Hay ${abiertos.length} proyecto(s) abierto(s): cerrar el último dejaría Premiere sin ninguno ` +
      `y los verbos que piden proyecto empezarían a fallar. NO se cerró nada.`);
  }
  const buscado = norm(params.cual).toLowerCase();
  const candidatos = abiertos.filter((p) => norm(p.name).toLowerCase().indexOf(buscado) !== -1);
  if (candidatos.length === 0) {
    throw new Error(`Ningún proyecto abierto coincide con "${params.cual}". Están: ` +
      abiertos.map((p) => `"${String(p.name)}"`).join(", ") + ". NO se cerró nada.");
  }
  if (candidatos.length > 1) {
    /* Ante ambigüedad no se adivina: es la misma regla de `moverKeyframe` y del emparejado
       de proxies, y acá cerrar el equivocado puede tirar trabajo sin guardar. */
    throw new Error(`"${params.cual}" coincide con ${candidatos.length}: ` +
      candidatos.map((p) => `"${String(p.name)}"`).join(", ") + ". Sé más específico. NO se cerró nada.");
  }
  const objetivo = candidatos[0];
  const nombre = String(objetivo.name);
  const ruta = String(objetivo.path || "");

  let guardado = "no se pidió";
  if (params.descartar !== true) {
    try { await objetivo.save(); guardado = "sí"; }
    catch (e) {
      throw new Error(`No se pudo GUARDAR "${nombre}" antes de cerrarlo (${String((e && e.message) || e).slice(0, 60)}), ` +
        `así que NO se cerró: cerrarlo ahora perdería los cambios. Si es descartable, pedilo con \`descartar: true\`.`);
    }
  }

  const opciones = new ppro.CloseProjectOptions();
  const puestas = [];
  for (const [m, etq] of [["setPromptIfDirty", "no preguntar"], ["setShowCancelButton", "sin cancelar"]]) {
    if (typeof opciones[m] === "function") { opciones[m](false); puestas.push(etq); }
  }
  let ok = false, error = null;
  try { ok = await objetivo.close(opciones); }
  catch (e) { error = String((e && e.message) || e).slice(0, 90); }

  /* El veredicto sale del ESTADO: que close() devuelva true no prueba que se haya cerrado. */
  let quedan = [];
  try {
    const ids2 = await ppro.ProjectUtils.getProjectViewIds();
    for (const id of ids2) {
      try { const p = await ppro.ProjectUtils.getProjectFromViewId(id); if (p) quedan.push(String(p.name)); } catch (e) { /* sigo */ }
    }
  } catch (e) { quedan = ["(no se pudo releer)"]; }
  const cerro = quedan.indexOf(nombre) === -1;

  return {
    resumen: `"${nombre}" ${cerro ? "CERRADO" : "NO SE CERRÓ"} · guardado antes: ${guardado}` +
      (params.descartar === true ? " · se pidió DESCARTAR los cambios" : "") +
      ` · close() devolvió ${ok}` + (error ? ` · TIRÓ: ${error}` : "") +
      ` · opciones: ${puestas.join(", ") || "ninguna"}` +
      ` · quedan ${quedan.length}: ${quedan.join(", ")}`,
    cerro: cerro, nombre: nombre, ruta: ruta, quedan: quedan,
  };
}





const VERBOS = { limpiarRangos, transicion, relink, clonar, proyectosAbiertos, cerrarProyecto, sondaTranscribir, colocarLote, abrirProyecto, crearProyecto, copiarEfecto, quitarEfecto, borrarKeyframe, moverKeyframe, curvaKeyframe, leerParam, sondaParam, radiografia, desactivar, estado, guardar, bins, exportar, cortesDeEscena, etiquetar, interpretar, inOutMedio, proxy, subclip, renombrarPista, renombrar, revisar, importar, importarTranscripcion, motion, keyframe, frame, playhead, clips, seleccionar, efectos, param, editar, catalogo, agregarEfecto, medios, insertar, secuencias, borrar, transcripcion, armarSecuencia, borrarSecuencia, vistazo, mirarMedio, analizar, marcadores, marcar, desmarcar, editarMarcador, cortar, sacarRangos, cerrarHuecos, resolucion, ajustarAlCuadro, escalaFija, fijar, unirAudio, aplicarEscalas, aplicarMotion, aplicarZooms, leerEscalas, aplicarAnim, unirVideo, duplicarSecuencia, renombrarSecuencia, usoDeMedios, sacarMedios, api };


/*
 * QUE PARAMETRO ACEPTA CADA VERBO. Existe para que una clave que no existe REBOTE en vez de
 * descartarse en silencio, que es la causa raiz de cuatro bugs distintos y ninguno evidente:
 *
 *   proyecto  en las 45 herramientas MCP  -> una guarda de seguridad que no protegia nada
 *   segundos  en premiere_frame           -> diagnostico hecho sobre un cuadro de otro momento
 *   activar   en secuencias               -> el verbo declarado roto durante horas
 *   filtro    en medios                   -> el parametro real es `buscar`
 *
 * Los tres primeros comparten la trampa: la rama por DEFECTO se parece al exito. `secuencias` sin
 * `nombre` lista y contesta "activa: X", que se lee igual que "la activé".
 *
 * LA TABLA SE DERIVA DEL CODIGO, no se escribe a mano: `test.js` la vuelve a extraer de los
 * `params.X` de cada verbo —siguiendo los helpers a los que se les pasa `params` entero, porque si
 * no queda corta y rechazaria llamadas CORRECTAS— y falla si no coincide. Una tabla a mano se
 * desactualiza, y ahi la guarda pasa de proteger a estorbar.
 *
 * Verificada antes de encenderla contra 96 llamadas reales: las 74 del repo y las 22 de los
 * scripts que viven al lado del material. Ninguna pasaba una clave de mas.
 */
const PARAMS_DE = {
  relink: ["medio", "ruta"],
  clonar: ["aPista", "aSegundos", "indice", "nombre", "pista"],
  proyectosAbiertos: ["guardar"],
  cerrarProyecto: ["cual", "descartar"],
  transicion: ["alInicio", "alineacion", "duracion", "indice", "matchName", "pista", "segundos"],
  sondaTranscribir: ["medio", "idioma", "correr"],
  abrirProyecto: ["ruta", "sinDialogos"],
  crearProyecto: ["ruta"],
  copiarEfecto: ["efecto", "indiceDestino", "indiceEfecto", "indiceOrigen", "param", "pistaDestino", "pistaOrigen", "secuenciaOrigen"],
  quitarEfecto: ["efecto", "indice", "indiceEfecto", "nombre", "pista"],
  borrarKeyframe: ["efecto", "indice", "indiceEfecto", "indiceParam", "nombre", "param", "pista", "segundos", "tolerancia"],
  moverKeyframe: ["a", "de", "efecto", "indice", "indiceEfecto", "indiceParam", "nombre", "param", "pista", "tolerancia"],
  curvaKeyframe: ["efecto", "indice", "indiceEfecto", "indiceParam", "modo", "nombre", "param", "pista", "segundos", "tolerancia"],
  leerParam: ["desdeIndice", "efecto", "indiceEfecto", "indiceParam", "limite", "param", "pista"],
  sondaParam: ["efecto", "indice", "indiceParam", "metodos", "nombre", "pista"],
  radiografia: ["conParams", "desdeIndice", "limite", "maxParams", "pista"],
  desactivar: ["activar", "indice", "nombre", "pista", "vinculados"],
  estado: [],
  guardar: [],
  bins: ["aunqueTengaCosas", "bin", "borrar", "medios"],
  exportar: ["ameAbierto", "desde", "hasta", "modo", "preset", "salida"],
  limpiarRangos: [],
  cortesDeEscena: ["indice", "modo", "nombre", "pista"],
  etiquetar: ["color", "medio", "medios"],
  interpretar: ["fps", "medio"],
  inOutMedio: ["entrada", "medio", "salida"],
  proxy: ["archivo", "medio"],
  subclip: ["desde", "duros", "hasta", "medio", "nombre", "tomar"],
  renombrarPista: ["nuevo", "pista"],
  renombrar: ["indice", "nombre", "nuevo", "pista"],
  revisar: ["pista", "topeFrames"],
  importar: ["archivos", "bin"],
  importarTranscripcion: ["desdeMedio", "json", "medio", "ruta", "todasLasFormas"],
  motion: ["indice", "nombre", "pista"],
  keyframe: ["db", "efecto", "indice", "indiceEfecto", "lista", "nombre", "param", "pista", "valor", "x", "y"],
  frame: ["ancho"],
  playhead: ["segundos"],
  clips: ["pista"],
  seleccionar: ["indice", "nombre", "pista", "vinculados"],
  efectos: ["indice", "nombre", "pista"],
  param: ["efecto", "indice", "indiceEfecto", "nombre", "param", "pista", "valor", "x", "y"],
  editar: ["apagado", "desde", "entrada", "indice", "nombre", "pista", "salida", "vinculados"],
  catalogo: ["buscar", "transiciones"],
  agregarEfecto: ["efecto", "indice", "nombre", "pista"],
  medios: ["buscar"],
  usoDeMedios: ["desdeSecuencia", "limite", "listar", "deItem"],
  sacarMedios: ["ids", "tx"],
  insertar: ["medio", "pista", "pistaAudio", "segundos", "sinAudio"],
  secuencias: ["nombre"],
  borrar: ["dejarHueco", "indice", "nombre", "pista", "vinculados"],
  transcripcion: ["buscar", "crudo", "indice", "medio", "nombre", "palabras", "pista"],
  armarSecuencia: ["alto", "ancho", "capas", "fps", "fragmentos", "medio", "nombre", "preset"],
  borrarSecuencia: ["duracion", "nombre"],
  vistazo: ["ancho", "cuantos", "desde", "hasta"],
  mirarMedio: ["ancho", "cuantos", "medio", "tiempos"],
  analizar: ["ancho", "cuantos", "medio"],
  marcadores: ["clip", "indice", "nombre", "pista"],
  editarMarcador: ["clip", "color", "duracion", "indice", "marcador", "nombre", "pista", "segundos"],
  marcar: ["clip", "color", "comentario", "duracion", "indice", "nombre", "pista", "segundos"],
  desmarcar: ["clip", "indice", "nombre", "pista", "todos"],
  cortar: ["indice", "nombre", "pista", "segundos", "soloVideo"],
  sacarRangos: ["pista", "rangos"],
  cerrarHuecos: ["pista", "tope"],
  resolucion: ["alto", "ancho", "fps"],
  ajustarAlCuadro: ["solo"],
  escalaFija: ["desdeIndice", "limite", "pista", "valor"],
  fijar: ["db", "efecto", "indice", "indiceEfecto", "indiceParam", "nombre", "param", "pista", "valor", "x", "y"],
  unirAudio: [],
  aplicarEscalas: ["desdeIndice", "limite", "pista", "plan", "porTransaccion"],
  aplicarMotion: ["clips", "pista"],
  colocarLote: ["fragmentos", "pista", "pistaAudio", "porTransaccion"],
  aplicarZooms: ["desdeIndice", "limite", "pista", "porTransaccion", "ratioY", "tope", "velocidad"],
  leerEscalas: ["desdeIndice", "limite", "pista"],
  aplicarAnim: ["desdeIndice", "limite", "pista", "plan", "porTransaccion"],
  unirVideo: ["pista", "rangos"],
  duplicarSecuencia: ["duracion", "nombre", "nuevoNombre"],
  renombrarSecuencia: ["duracion", "nombre", "nuevo"],
  api: ["objeto"],
};

/* Distancia de edicion, sólo para sugerir. Un error que dice "no conozco `filtro`" ayuda; uno que
   dice "¿querias decir `buscar`?" cierra el problema. */
function distancia(a, b) {
  const m = [];
  for (let i = 0; i <= b.length; i++) m[i] = [i];
  for (let j = 0; j <= a.length; j++) m[0][j] = j;
  for (let i = 1; i <= b.length; i++)
    for (let j = 1; j <= a.length; j++)
      m[i][j] = b[i - 1] === a[j - 1] ? m[i - 1][j - 1]
              : Math.min(m[i - 1][j - 1] + 1, m[i][j - 1] + 1, m[i - 1][j] + 1);
  return m[b.length][a.length];
}

/*
 * LO QUE UN VERBO DEJÓ HECHO CUANDO TIRA A MITAD (2026-09-24).
 *
 * Un verbo que CREA algo y después tira deja basura en el proyecto, y el error pelado no lo dice:
 * `armarSecuencia` voló con «Cannot read properties of null (reading 'getStartTime')» dejando una
 * secuencia con 23 de 34 fragmentos, y quien lo leyó no supo qué había quedado. El verbo anota acá,
 * apenas crea, cómo describir lo que quedó y qué deshacer —los in/out que escribió en los medios—,
 * y lo borra antes de devolver. Si tira en el medio, `ejecutar` lo usa para que el error lo diga.
 */
const A_MEDIAS = {};

/*
 * Se cuelga del global y no de module.exports: los scripts se cargan con
 * <script src> y comparten scope, que es el patrón que ya está probado en este
 * host. No hay que averiguar si UXP resuelve require() de archivos locales.
 */
/*
 * `secuencia` es una GUARDA, no un selector: si la activa no es esa, se rechaza.
 *
 * Casi todos los verbos operan sobre "la secuencia activa" y no reciben cuál. Eso
 * está bien mientras el usuario mira la pantalla, y es una trampa en un script:
 * el 2026-08-17 un `armarSecuencia` falló a mitad, la activa volvió a ser la que
 * el usuario tenía montada aparte, y los tres verbos siguientes del script
 * —`escalaFija`, `fijar`, `revisar`— le pegaron a ESA. Escaló los 11 clips de un
 * corte ajeno y guardó el proyecto encima. Esa vez no hubo daño real porque no
 * había nada escalado a mano, pero el verbo no tenía forma de saberlo.
 *
 * Va acá, en el despachador, y no verbo por verbo: son 45 y el que se olvide de
 * pedirla es justo el que va a doler. NO cambia la secuencia activa a propósito
 * —eso movería la interfaz del usuario sin que lo pida—: sólo se niega a
 * trabajar sobre la equivocada.
 *
 * La comparación es por coincidencia parcial, igual que `secuencias`, para poder
 * escribir "esbozo" en vez del nombre completo.
 */
async function ejecutar(cmd, params) {
  const fn = VERBOS[cmd];
  if (!fn) {
    throw new Error(`Comando desconocido "${cmd}". Los que hay: ${Object.keys(VERBOS).join(", ")}.`);
  }
  const p = params || {};

  /*
   * CLAVES DESCONOCIDAS: REBOTAN. Va PRIMERO, antes que las guardas de proyecto y secuencia,
   * porque una llamada mal escrita no tiene que ejecutar nada, ni siquiera las comprobaciones.
   *
   * La razón es medida y se cobró cuatro veces: un parámetro que no existe no fallaba, se
   * DESCARTABA, y la llamada corría por su rama por defecto — que casi siempre se parece al éxito.
   * `secuencias` sin `nombre` lista y contesta "activa: X", que se lee igual que "la activé", así
   * que un verbo que hacía siempre lo mismo produjo las lecturas "funcionó" y "se rompió" en la
   * misma sesión.
   *
   * `proyecto` y `secuencia` se aceptan en todos los verbos: son las guardas del despachador.
   */
  /*
   * Y LO MISMO ADENTRO DE LOS OBJETOS, que es donde la guarda seguia abierta.
   *
   * `armarSecuencia` toma `fragmentos: [{desde, hasta}]` en segundos de la FUENTE. Se le
   * paso `{desde: 0, hasta: 77, entrada: 1855}` y el `entrada` se DESCARTO en silencio: la
   * secuencia quedo con el clip en el segundo 0 del material en vez de en el minuto 31.
   * Costo rearmar 14 secuencias.
   *
   * Es el mismo modo de fallo que el de arriba —un parametro que no existe se descarta y la
   * llamada corre por su rama por defecto, que se parece al exito— un nivel mas adentro. La
   * guarda de 2026-08-28 cerro las claves de primer nivel y dejo estas afuera.
   *
   * La tabla se DERIVA del codigo igual que la otra: `test.js` vuelve a extraer las claves
   * que cada verbo lee de esos objetos y falla si no coinciden.
   */
  const CLAVES_DE_OBJETO = {
    armarSecuencia: {
      fragmentos: ["desde", "hasta", "medio"],
      capas: ["apagado", "desde", "dura", "en", "medio", "nombre", "pista", "pistaAudio", "sinAudio"],
    },
    keyframe: { lista: ["db", "segundos", "valor", "x", "y"] },
    aplicarEscalas: { plan: ["desde", "escala", "x", "y"] },
    aplicarMotion: { clips: ["escala", "indice", "rotacion", "x", "y"] },
    sacarRangos: { rangos: ["desde", "hasta"] },
  };
  const dentro = CLAVES_DE_OBJETO[cmd];
  if (dentro) {
    for (const campo of Object.keys(dentro)) {
      const arr = p[campo];
      if (!Array.isArray(arr)) continue;
      for (let i = 0; i < arr.length; i++) {
        if (!arr[i] || typeof arr[i] !== "object") continue;
        const mal = Object.keys(arr[i]).filter((k) => dentro[campo].indexOf(k) === -1);
        if (mal.length) {
          const sug = mal.map((k) => {
            const cerca = dentro[campo].filter(
              (a) => distancia(k.toLowerCase(), a.toLowerCase()) <= Math.max(2, Math.floor(a.length / 3)));
            return `\`${k}\`` + (cerca.length ? ` (¿querías \`${cerca[0]}\`?)` : "");
          });
          throw new Error(
            `"${cmd}": el elemento ${i} de \`${campo}\` trae ${mal.length > 1 ? "claves" : "una clave"} ` +
            `que no se lee${mal.length > 1 ? "n" : ""}: ${sug.join(", ")}. ` +
            `Acepta: ${dentro[campo].join(", ")}. NO se ejecutó nada.`
          );
        }
      }
    }
  }
  const aceptadas = PARAMS_DE[cmd];
  if (aceptadas) {
    const sobra = Object.keys(p).filter((k) => k !== "proyecto" && k !== "secuencia" && aceptadas.indexOf(k) === -1);
    if (sobra.length) {
      const sug = sobra.map((k) => {
        const cerca = aceptadas.filter((a) => distancia(k.toLowerCase(), a.toLowerCase()) <= Math.max(2, Math.floor(a.length / 3)));
        return `\`${k}\`` + (cerca.length ? ` (¿querías \`${cerca[0]}\`?)` : "");
      });
      throw new Error(
        `"${cmd}" no conoce ${sobra.length > 1 ? "los parámetros" : "el parámetro"} ${sug.join(", ")}. ` +
        `Acepta: ${aceptadas.length ? aceptadas.join(", ") : "ninguno"}` +
        `${aceptadas.length ? ", más" : ", sólo"} las guardas proyecto y secuencia. NO se ejecutó nada.`
      );
    }
  }

  /*
   * `proyecto` es una GUARDA, igual que `secuencia`, y hace falta por una razón medida.
   *
   * Premiere puede tener varios proyectos abiertos y el bridge opera sobre EL QUE TIENE FOCO.
   * Nada en el nombre de un verbo dice cuál es. El 2026-08-22 el foco cambió al proyecto de
   * prueba y se interrogaron `medios` y `bins` creyendo que contestaban sobre otro: fueron
   * lecturas y no hubo daño, pero un `borrar` con la misma confusión habría barrido el timeline
   * del proyecto equivocado, y NADA lo habría avisado.
   *
   * Va antes de la guarda de secuencia a propósito: dos proyectos pueden tener una secuencia
   * con el mismo nombre, así que preguntar primero por la secuencia no alcanza.
   */
  if (typeof p.proyecto === "string" && p.proyecto.trim()) {
    const proj = await getProyecto();
    const ruta = proj && proj.path ? String(proj.path) : "";
    const nom = ruta ? ruta.split("/").pop().replace(/\.prproj$/i, "") : (proj && proj.name ? String(proj.name) : "");
    if (!nom) {
      throw new Error(`"${cmd}" se pidió sobre el proyecto "${p.proyecto}" y no se pudo leer cuál está abierto.`);
    }
    /*
     * UN PROYECTO DE RECUPERACION PASA LA COMPARACION POR NOMBRE (2026-09-11).
     *
     * La comparacion de abajo es por SUBCADENA, y eso es deliberado: pedir "Proyecto" y que
     * enganche "Proyecto - Corte final" es comodo y se usa. Pero Premiere nombra sus
     * recuperaciones como el proyecto MAS un GUID —`Proyecto--a748961a-ff12-…`— asi que
     * CONTIENEN el nombre pedido y la guarda las deja pasar.
     *
     * Medido: despues de que Premiere se cayera, reabrio la recuperacion, y una tanda
     * entera —placements, cinco `guardar`, la relectura— se ejecuto contra ella con la
     * guarda contestando que si. Todo termino escrito en
     * `…/Adobe Premiere Pro Auto-Save/RecoveryProjects/…`. En una copia descartable da
     * igual; en un proyecto real es trabajar una sesion entera creyendo que se guarda
     * donde no se guarda, y el `.prproj` bueno queda igual que al empezar.
     *
     * Se decide por la RUTA y no por el nombre: el GUID podria cambiar de formato, la
     * carpeta es la que Premiere usa. Y va ANTES de la comparacion, porque estar parado
     * en una recuperacion es un problema tenga el nombre que tenga.
     *
     * No hay escape a proposito: si de verdad se quiere trabajar sobre una recuperacion,
     * lo correcto es un "Save As" a una ruta de verdad primero, que ademas es lo que uno
     * quiere que pase.
     */
    if (/Adobe Premiere Pro Auto-Save/i.test(ruta)) {
      throw new Error(
        `"${cmd}": NO se ejecutó nada. El proyecto con foco es un AUTO-SAVE o una RECUPERACIÓN, ` +
        `no el proyecto. Se llama "${nom}" —que contiene "${p.proyecto}", por eso la guarda ` +
        `por nombre no alcanza— y vive en ${ruta}. ` +
        "Todo lo que escribas ahí se guarda en la carpeta de recuperación y tu .prproj queda " +
        "igual que estaba. Abrí el proyecto de verdad, o hacé Save As a una ruta definitiva."
      );
    }
    /* En NFC los dos lados: con un proyecto con tilde, un nombre tipeado de una ruta rebotaba con «se pidió
       sobre Edición y el que tiene foco es Edición», y la lista de abiertos sale de RUTAS, que vienen en NFD:
       el chequeo de ambigüedad no la veía (auditoría 2026-10-17, `relectura#6`). */
    if (!contieneN(nom, p.proyecto)) {
      throw new Error(
        `"${cmd}" se pidió sobre el proyecto "${p.proyecto}" y el que tiene foco es "${nom}". ` +
        "NO se ejecutó nada. Traelo al frente en Premiere y volvé a intentar."
      );
    }
    /*
     * Y SI EL PARCIAL ES AMBIGUO, REBOTA. Este era el resto del pendiente de la subcadena.
     *
     * El match parcial es deliberado y se usa —pedir "Proyecto" y que enganche "Proyecto - Corte
     * final"—, asi que sacarlo romperia llamadas correctas. Lo que no es deliberado es que el
     * mismo texto pueda referirse a DOS proyectos abiertos: ahi la guarda contesta que si sobre
     * el que tiene foco, y el usuario creia estar hablando del otro. Es exactamente el escenario
     * para el que la guarda existe, sobreviviendo adentro de la guarda.
     *
     * Solo se paga la consulta cuando el match es PARCIAL: si el nombre coincide EXACTO no hay
     * nada que desambiguar, que es el caso normal y no cuesta una llamada de mas.
     *
     * Si no se puede enumerar, se SIGUE: no poder averiguar no es estar en peligro, y frenar
     * ahi rechazaria uso correcto — la regla de este repo para toda guarda.
     */
    if (norm(nom).toLowerCase() !== norm(p.proyecto).toLowerCase()) {
      let abiertos = [];
      try {
        const ids = await ppro.ProjectUtils.getProjectViewIds();
        for (const id of (ids || [])) {
          try {
            const pr = await ppro.ProjectUtils.getProjectFromViewId(id);
            const r = pr && pr.path ? String(pr.path) : "";
            const n2 = r ? r.split("/").pop().replace(/\.prproj$/i, "") : (pr && pr.name ? String(pr.name) : "");
            if (n2 && abiertos.indexOf(n2) === -1) abiertos.push(n2);
          } catch (e) { /* ese no se pudo leer: sigue */ }
        }
      } catch (e) { abiertos = []; }
      const coinciden = abiertos.filter((n2) => contieneN(n2, p.proyecto));
      if (coinciden.length > 1) {
        throw new Error(
          `"${cmd}" se pidió sobre "${p.proyecto}" y eso coincide PARCIALMENTE con ${coinciden.length} ` +
          `proyectos abiertos: ${coinciden.map((x) => `"${x}"`).join(", ")}. El que tiene foco es "${nom}", ` +
          "pero no hay forma de saber si es el que querías. NO se ejecutó nada: pasá el nombre completo."
        );
      }
    }
  }
  if (typeof p.secuencia === "string" && p.secuencia.trim()) {
    const project = await getProyecto();
    const activa = await project.getActiveSequence();
    const nombre = activa ? String(activa.name) : null;
    if (!nombre) {
      throw new Error(`"${cmd}" se pidió sobre la secuencia "${p.secuencia}" y no hay ninguna activa.`);
    }
    if (!contieneN(nombre, p.secuencia)) {
      throw new Error(
        `"${cmd}" se pidió sobre "${p.secuencia}" y la secuencia activa es "${nombre}". ` +
        "No se ejecutó nada. Activala con `secuencias` si es la que querés tocar."
      );
    }
    /*
     * EL MATCH PARCIAL NO ALCANZA CUANDO HAY OTRA SECUENCIA QUE TAMBIEN LO CONTIENE.
     *
     * La comparación por subcadena es deliberada y se usa --pedir "Proyecto" y que enganche
     * "Proyecto - Corte final"--. Pero un proyecto con las dos versiones de un video
     * tiene "SPOT v3" y "SPOT v3 ENG", y ahí pedir la primera PASA con la segunda
     * activa. Medido el 2026-09-17: se estuvo a punto de colocar 30 subtítulos sobre los
     * 30 que ya tenía la otra secuencia. Lo frenó el colocador al ver la pista ocupada,
     * no esta guarda.
     *
     * Es el mismo agujero que la guarda de `proyecto` ya cierra unas líneas más arriba, y
     * se cierra igual: si el match es PARCIAL y hay más de una secuencia que lo contiene,
     * no hay forma de saber cuál se quiso. Un nombre EXACTO pasa siempre, así que esto no
     * rechaza uso correcto -- que es el peor modo de fallo de una guarda.
     */
    if (norm(nombre).toLowerCase() !== norm(p.secuencia).toLowerCase()) {
      let todas = [];
      try {
        const lista = await project.getSequences();
        for (let i = 0; i < lista.length; i++) {
          try { todas.push(String(lista[i].name)); } catch (e) { /* esa no se pudo leer: sigue */ }
        }
      } catch (e) { todas = []; }
      const coinciden = todas.filter((n2) => contieneN(n2, p.secuencia));
      if (coinciden.length > 1) {
        throw new Error(
          `"${cmd}" se pidió sobre "${p.secuencia}" y eso coincide PARCIALMENTE con ` +
          `${coinciden.length} secuencias del proyecto: ${coinciden.map((x) => `"${x}"`).join(", ")}. ` +
          `La activa es "${nombre}", pero no hay forma de saber si es la que querías. ` +
          "NO se ejecutó nada: pasá el nombre completo."
        );
      }
    }
  }
  delete A_MEDIAS[cmd];
  try {
    const txAntes = SESION.transacciones;
    const r = await fn(p);
    if (r && typeof r === "object" && typeof r.resumen === "string" && (cmd === "estado" || SESION.transacciones > txAntes)) {
      r.resumen += ` · ${textoSesion()}`;
      r.sesion = { transacciones: SESION.transacciones, escrituras: SESION.escrituras, desde: new Date(SESION.desde).toISOString(), contando: SESION.contando };
    }
    return r;
  } catch (e) {
    const am = A_MEDIAS[cmd];
    delete A_MEDIAS[cmd];
    if (!am) throw e;
    let limpio = "";
    try { limpio = am.limpiar ? await am.limpiar() : ""; }
    catch (e2) { limpio = "OJO: tampoco se pudo deshacer lo de los medios: " + String((e2 && e2.message) || e2).slice(0, 80); }
    throw new Error(`"${cmd}" SE CORTÓ A MEDIAS: ${am.describir()}` + (limpio ? ` · ${limpio}` : "") +
      ` · el error: ${e && e.message ? e.message : e}`);
  }
}
