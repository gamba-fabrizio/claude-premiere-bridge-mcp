/**
 * Lo verificable sin Premiere. Corré `node test.js` antes de dar algo por hecho.
 *
 * No prueba que el bridge funcione —eso solo se sabe con Premiere abierto— sino
 * las cuentas que devuelven algo plausible cuando están mal. La colisión de
 * globales es el caso testigo: dos `const uxp` en dos <script> distintos es un
 * SyntaxError que mata el archivo entero, y el síntoma visible es un panel que
 * dibuja bien y no hace nada. Se pagó una vez; no se paga dos.
 */


const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const os = require("os");

const raiz = __dirname;
let fallos = 0;

function ok(msg, extra) {
  console.log("  ok     " + msg + (extra ? "  (" + extra + ")" : ""));
}
function mal(msg, detalle) {
  console.log("  FALLA  " + msg + (detalle ? "\n         " + detalle : ""));
  fallos++;
}
function titulo(t) { console.log("\n" + t + "\n"); }

/*
 * EL CUERPO DE UNA FUNCION, POR LLAVES BALANCEADAS. Usalo en vez de cortar N caracteres.
 *
 * Las ventanas de tamaño fijo son el error mas repetido de este archivo: 400 caracteres en la
 * guarda del ojito (se paso a la funcion de al lado y fallo sobre codigo correcto), 900 en la
 * de secuencia (un comentario nuevo empujo el mensaje afuera), 3000 en la de la traba, y 14000
 * en la del resumen de `exportar` — esta ultima rota el 2026-09-21 por agregarle a `exportar`
 * un bloque de 1.400 caracteres que no tenia nada que ver.
 *
 * Una ventana mide el LARGO del bloque y no su contenido, asi que documentar mejor una rama, o
 * agregar una funcion al lado, rompe la guarda. Y romper una guarda con codigo correcto es el
 * peor modo de fallo que puede tener.
 */
function cuerpoDeFuncion(src, firma) {
  const i = src.indexOf(firma);
  if (i === -1) return null;
  const abre = src.indexOf("{", i);
  if (abre === -1) return null;
  let n = 0;
  for (let k = abre; k < src.length; k++) {
    if (src[k] === "{") n++;
    else if (src[k] === "}" && --n === 0) return src.slice(i, k + 1);
  }
  return null;
}


/* ---------- sintaxis ---------- */

titulo("Sintaxis");

const archivos = [
  "server/index.js", "server/bridge.js",
  "plugin/index.js", "plugin/lib/comandos.js"
];
for (const rel of archivos) {
  try {
    execFileSync(process.execPath, ["--check", path.join(raiz, rel)], { stdio: "pipe" });
    ok(rel);
  } catch (e) {
    mal(rel, String(e.stderr || e.message).trim());
  }
}

/* ---------- globales del plugin ---------- */

titulo("El scope global del panel");

/*
 * Los <script> del panel NO son módulos: comparten un scope. Se listan las
 * declaraciones de nivel superior de cada archivo (las que no tienen sangría) y
 * se buscan repetidas.
 */
function declaracionesGlobales(rel) {
  const src = fs.readFileSync(path.join(raiz, rel), "utf8");
  const nombres = new Set();
  const re = /^(?:const|let|var|function|async function)\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = re.exec(src)) !== null) nombres.add(m[1]);
  return nombres;
}

const deComandos = declaracionesGlobales("plugin/lib/comandos.js");
const deIndex = declaracionesGlobales("plugin/index.js");
const choques = [...deComandos].filter((n) => deIndex.has(n));

if (choques.length) {
  mal("comandos.js e index.js declaran el mismo nombre", choques.join(", ") +
      " — un segundo `const` en el mismo scope es SyntaxError y mata el archivo entero");
} else {
  ok("sin nombres repetidos entre los dos scripts",
     deComandos.size + " + " + deIndex.size + " declaraciones");
}

// El panel usa `ejecutar`, que vive en comandos.js. Si se renombra allá y no acá,
// el panel late pero no ejecuta nunca — y el latido tapa el síntoma.
const srcIndex = fs.readFileSync(path.join(raiz, "plugin/index.js"), "utf8");
if (!deComandos.has("ejecutar")) {
  mal("comandos.js no declara `ejecutar`", "index.js la llama");
} else if (srcIndex.indexOf("ejecutar(") === -1) {
  mal("index.js no llama a `ejecutar`", "el panel latiría sin ejecutar nada");
} else {
  ok("index.js llama a `ejecutar`, que comandos.js declara");
}

/*
 * Que cada verbo de VERBOS esté realmente DECLARADO.
 *
 * Si falta uno, la línea `const VERBOS = {...}` tira ReferenceError, el script
 * muere ahí y VERBOS queda en zona muerta para siempre: el panel late pero
 * cualquier comando contesta "Cannot access 'VERBOS' before initialization",
 * que no se parece en nada a la causa.
 *
 * Se paga editando con scripts: un corte de `clips` hasta `estado` se llevó las
 * once funciones que había en el medio, y nada lo detectó hasta correrlo.
 */
const srcComandosDecl = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
const declaradas = new Set(
  [...srcComandosDecl.matchAll(/^(?:async function|function)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1])
);
const mVerbos = srcComandosDecl.match(/const VERBOS\s*=\s*\{([^}]*)\}/);
if (!mVerbos) {
  mal("no se encontró el objeto VERBOS en comandos.js");
} else {
  const listados = mVerbos[1].split(",").map((x) => x.trim()).filter(Boolean);
  const sinDeclarar = listados.filter((n) => !declaradas.has(n));
  if (sinDeclarar.length) {
    mal("VERBOS nombra funciones que no existen", sinDeclarar.join(", ") +
        " — la línea de VERBOS va a tirar y ningún comando va a poder ejecutarse");
  } else {
    ok("las " + listados.length + " funciones de VERBOS están declaradas");
  }
}

/* ---------- el manifest ---------- */

titulo("El manifest");

const manifest = JSON.parse(fs.readFileSync(path.join(raiz, "plugin/manifest.json"), "utf8"));

/* id y shortname identifican al plugin para Premiere: si coinciden con los de OTRO
   plugin UXP, Premiere los trata como el MISMO y uno pisa al otro. Por eso el `id` del
   manifest hay que cambiarlo por uno propio antes de instalar.

   Antes esto comparaba contra UN plugin concreto leido de una ruta del Desktop. Dos
   problemas: si ese archivo no estaba, el chequeo informaba "no se puede comparar" y
   pasaba —o sea no cubria nada— y no miraba ningun OTRO plugin instalado. Ahora recorre
   la carpeta de plugins externos, que es donde Premiere los busca de verdad. */
const EXTERNOS = path.join(require("os").homedir(),
  "Library/Application Support/Adobe/UXP/Plugins/External");
const choquesManifest = [];
if (fs.existsSync(EXTERNOS)) {
  for (const d of fs.readdirSync(EXTERNOS)) {
    const m = path.join(EXTERNOS, d, "manifest.json");
    if (!fs.existsSync(m)) continue;
    let otro; try { otro = JSON.parse(fs.readFileSync(m, "utf8")); } catch (e) { continue; }
    if (otro.id === manifest.id && otro.version === manifest.version) continue;  // es el nuestro
    if (otro.id === manifest.id || otro.shortname === manifest.shortname) choquesManifest.push(d);
  }
}
if (choquesManifest.length) {
  mal("el manifest colisiona con otro plugin UXP instalado: " + choquesManifest.join(", "),
      `este: ${manifest.id} / ${manifest.shortname}`);
} else {
  ok("id y shortname no colisionan con ningun plugin UXP instalado",
     manifest.id + " / " + manifest.shortname);
}

if (manifest.main !== "index.html") mal("el manifest no apunta a index.html", manifest.main);
else ok("main apunta a index.html");

/* ---------- las rutas de intercambio ---------- */

titulo("La carpeta de intercambio");

/*
 * El servidor la resuelve desde __dirname; el panel la tiene escrita a mano
 * porque corre adentro de Premiere. Que las dos apunten al mismo lado no lo
 * garantiza nada: hay que compararlas.
 */
const { CARPETA } = require("./server/bridge.js");
const m = srcIndex.match(/RUTA_BRIDGE\s*=\s*"([^"]+)"/);

if (!m) {
  mal("no se encontró RUTA_BRIDGE en plugin/index.js");
} else if (path.resolve(m[1]) !== path.resolve(CARPETA)) {
  mal("el panel y el servidor apuntan a carpetas distintas",
      "panel:    " + m[1] + "\n         servidor: " + CARPETA);
} else {
  ok("el panel y el servidor apuntan a la misma carpeta", CARPETA);
}

if (!fs.existsSync(CARPETA)) mal("la carpeta de intercambio no existe", CARPETA);
else ok("la carpeta de intercambio existe");

/* ---------- los verbos ---------- */

titulo("Los verbos");

// Que el servidor exponga un verbo que el panel no sabe hacer da un error recién
// en Premiere. Acá se compara la lista de los dos lados.
//
// La clase de caracteres va con mayúsculas a propósito: con `[a-z]+` los seis
// verbos camelCase (`agregarEfecto`, `armarSecuencia`, `borrarSecuencia`,
// `sacarRangos`, `cerrarHuecos`, `escalaFija`) no entraban en la comparación y
// el chequeo corría sobre 23 de 29 sin decirlo.
const srcServidor = fs.readFileSync(path.join(raiz, "server/index.js"), "utf8");
const delServidor = [...srcServidor.matchAll(/enviar\(\s*"([a-zA-Z]+)"/g)].map((x) => x[1]);
const srcComandos = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
const mv = srcComandos.match(/const VERBOS\s*=\s*\{([^}]*)\}/);
const delPanel = mv ? mv[1].split(",").map((s) => s.trim()).filter(Boolean) : [];

const huerfanos = delServidor.filter((v) => delPanel.indexOf(v) === -1);
if (huerfanos.length) {
  mal("el servidor manda verbos que el panel no conoce", huerfanos.join(", ") +
      " — el panel tiene: " + delPanel.join(", "));
} else {
  const unicos = [...new Set(delServidor)];
  ok("todos los verbos del servidor existen en el panel", unicos.length + ": " + unicos.join(", "));
}

/*
 * Y la dirección contraria, que es la que muerde de verdad.
 *
 * Un verbo que vive solo en `VERBOS` es INVISIBLE desde las herramientas MCP: no
 * falla, no avisa, se agarra la herramienta más parecida que sí existe y esa hace
 * otra cosa. Pasó con `fijar` —se usó `keyframe`, que escribe en el playhead, y
 * quedó una animación de color que nadie pidió— y con `renombrar`, que hizo ~90
 * renombrados por el transporte directo porque no había `premiere_renombrar`.
 *
 * No todo verbo TIENE que ser herramienta. Por eso esto no compara a secas: pide
 * que la decisión esté escrita. Si agregás un verbo, o le hacés su herramienta o
 * lo ponés acá, y en los dos casos lo decidiste. El default —no hacer nada— falla.
 *
 * Y la razón tiene que ser LA SUYA. `cerrarProyecto` y `proyectosAbiertos` vivieron dos
 * semanas en la línea de las sondas, con "lista fija de lecturas" como razón: uno cierra
 * proyectos y el otro los guarda. Esta lista los dejaba pasar igual —mira que el nombre
 * esté, no qué dice el comentario—, así que la decisión de no exponerlos nunca se había
 * tomado. Lo destapó una sesión de uso que necesitó cerrar un proyecto (2026-09-24).
 */
const SIN_HERRAMIENTA_A_PROPOSITO = [
  // Sonda de `Transcript.transcribeClipProjectItem`, que aparecio en 26.5. Mientras lo
  // que hace no este medido no se expone: un verbo que baja un modelo y tarda no se
  // ofrece antes de saber cuanto tarda ni que devuelve.
  "sondaTranscribir",
  // Piezas del flujo de edición del curso, que se manejan por tandas desde un
  // script con pausas: como herramienta suelta invitan a la ráfaga que tira
  // Premiere. Ver "Y una ráfaga de TRANSACCIONES también lo tira" en CLAUDE.md.
  "aplicarEscalas", "aplicarZooms", "leerEscalas", "aplicarAnim",
  "unirAudio", "unirVideo", "ajustarAlCuadro",
  // Operaciones sobre el proyecto entero, con las que un error cuesta caro.
  "duplicarSecuencia",
  // Lo usa `colocar_fragmentos.js` por el transporte directo, igual que los de arriba: como
  // herramienta suelta invita a colocar de a uno con la ceremonia de un lote. Y su modo de fallo
  // pide un llamador que lo entienda: el in/out vive en el MEDIO, compartido, asi que dos
  // fragmentos del mismo material NO pueden ir en el mismo lote —el verbo los reparte solo— y si
  // eso se rompiera, los N entrarian con el recorte del ULTIMO: se ve como que coloco todo.
  "colocarLote",
  // Nacio como sonda del pendiente 7 —si createAppendComponentAction acepta un componente de OTRO
  // clip— y la respuesta ya esta medida: lo acepta y NO COPIA, COMPARTE la instancia. Tocar el
  // destino cambia el origen, en otra secuencia y sin aviso (ver `copiarEfecto` en USO.md). Como herramienta
  // seria ofrecer una copia que no es una copia: el peor tipo de fallo, el que se ve bien.
  "copiarEfecto",
  // Sonda: importar transcripciones NO SE PUEDE, y la causa está identificada —
  // `Transcript.importFromJSON` devuelve un TextSegments con el puntero interno en
  // null, probado con el JSON que Premiere mismo exportó. No es algo que nos falte
  // encontrar: es un bug de la API. El verbo queda como diagnóstico, y exponerlo
  // como herramienta sería prometer algo que no hace.
  "importarTranscripcion",
  // Sonda de diagnóstico: contesta si el VALOR de un param se puede leer sincrónicamente
  // adentro de un `lockedAccess`. Es la pregunta que decide si `radiografia` cuesta 12
  // llamadas o 136, y si la respuesta es que sí, desaparece la causa señalada de los dos
  // crashes de 2026-08-21 (referencias de param awaiteadas fuera de su lock). No es una
  // herramienta: se corre una vez, se lee el typeof y se decide el diseño.
  "sondaParam",
  // Inspección: `mirarMedio` mira cuadros de un medio del panel, `api` refleja
  // firmas. Son para diagnosticar desde el transporte directo, no para el uso
  // normal.
  "mirarMedio", "api"
];

const sinExponer = delPanel.filter((v) => delServidor.indexOf(v) === -1);
const noDeclarados = sinExponer.filter((v) => SIN_HERRAMIENTA_A_PROPOSITO.indexOf(v) === -1);
const sobran = SIN_HERRAMIENTA_A_PROPOSITO.filter((v) => delPanel.indexOf(v) === -1 || delServidor.indexOf(v) !== -1);

if (noDeclarados.length) {
  mal("hay verbos del panel sin herramienta MCP y sin declarar",
      noDeclarados.join(", ") +
      " — o le hacés su server.registerTool, o lo agregás a SIN_HERRAMIENTA_A_PROPOSITO en test.js");
} else if (sobran.length) {
  mal("SIN_HERRAMIENTA_A_PROPOSITO tiene entradas que ya no corresponden",
      sobran.join(", ") + " — o el verbo se borró, o ya tiene herramienta: sacalo de la lista");
} else {
  ok("todo verbo del panel tiene herramienta o está declarado como interno",
     delPanel.length + " verbos · " + (delPanel.length - sinExponer.length) + " expuestos · " +
     sinExponer.length + " internos a propósito");

/*
 * Y que los números del encabezado del CLAUDE.md sean los de verdad. Escritos a
 * mano envejecen: decían 33 herramientas sobre 43 verbos cuando eran 35 sobre 46,
 * y un lector los cruzó con la realidad y concluyó que había verbos huérfanos.
 *
 * Las herramientas se cuentan por `registerTool`, no por `enviar`. Contaba las llamadas
 * al panel, y eso daba bien de casualidad mientras cada herramienta hacía UNA: la de
 * cerrar proyecto hace tres —la lista, el cierre y el foco— y habría declarado 59
 * herramientas donde había 57 (2026-09-24).
 */
const nHerramientas = new Set(
  [...srcServidor.matchAll(/registerTool\(\s*\n?\s*"(premiere_[a-z_]+)"/g)].map((x) => x[1])).size;
{
  const srcClaude = fs.readFileSync(path.join(raiz, "CLAUDE.md"), "utf8");
  const m2 = srcClaude.match(/\*\*(\d+) herramientas MCP sobre (\d+) verbos/);
  if (!m2) {
    mal("el encabezado de CLAUDE.md no declara cuántas herramientas y verbos hay");
  } else if (Number(m2[1]) !== nHerramientas || Number(m2[2]) !== delPanel.length) {
    mal("los números del encabezado de CLAUDE.md no son los reales",
        `dice ${m2[1]} herramientas sobre ${m2[2]} verbos · son ${nHerramientas} sobre ${delPanel.length}`);
  } else {
    ok("los números del encabezado de CLAUDE.md coinciden con la realidad");
  }

  /* Y los del README, si los declara. En el repo PUBLICO quedaron en 51 sobre 65 con el código
   * en 54 sobre 70, y nadie lo vio hasta que lo leyó alguien en GitHub: este chequeo miraba solo
   * el CLAUDE.md (2026-09-23). Un README que no los declara no tiene nada que envejecer. */
  const srcReadme = fs.readFileSync(path.join(raiz, "README.md"), "utf8");
  const m3 = srcReadme.match(/\*\*(\d+) herramientas MCP sobre (\d+) verbos/);
  if (!m3) ok("el README no declara cuántas herramientas y verbos hay");
  else if (Number(m3[1]) !== nHerramientas || Number(m3[2]) !== delPanel.length)
    mal("los números del README no son los reales",
        `dice ${m3[1]} herramientas sobre ${m3[2]} verbos · son ${nHerramientas} sobre ${delPanel.length}`);
  else ok("los números del README coinciden con la realidad");
}
}

/*
 * LA GUARDA `proyecto` TIENE QUE LLEGAR A TODAS LAS HERRAMIENTAS, Y NO ALCANZA CON DECLARARLA.
 *
 * El despachador del panel la implementa y este test ya exigía que existiera y que fuera antes
 * que la de secuencia. Las dos cosas eran verdad y la guarda no protegía nada: el 2026-08-25 se
 * midió que NINGUNA de las 45 `registerTool` declaraba `proyecto`, así que pasarla desde una
 * herramienta MCP la descartaba en silencio. `premiere_guardar` con `proyecto: "un corporativo"`
 * guardó el proyecto de una agencia. Guardar es inocuo; un `borrar` con la misma confusión no lo sería.
 *
 * Es el corolario de CLAUDE.md aplicado a este mismo archivo: **una guarda contra el error
 * imaginado deja pasar el real.** El test miraba el despachador y no el camino por el que se
 * llega a él.
 *
 * Se chequean LAS DOS MITADES, porque declarar y reenviar son cosas distintas y fallan aparte:
 *   1. el `inputSchema` declara `proyecto`
 *   2. el handler lo REENVÍA — o toma `args` entero, o lo destructura Y lo mete en el `enviar`
 */
{
  const bloques = [];
  const re = /registerTool\(\s*\n\s*"(premiere_[a-z_]+)"/g;
  let m;
  const marcas = [];
  while ((m = re.exec(srcServidor)) !== null) marcas.push({ pos: m.index, nombre: m[1] });
  for (let i = 0; i < marcas.length; i++) {
    const fin = i + 1 < marcas.length ? marcas[i + 1].pos : srcServidor.length;
    bloques.push({ nombre: marcas[i].nombre, cuerpo: srcServidor.slice(marcas[i].pos, fin) });
  }

  /*
   * LAS DOS GUARDAS DEL DESPACHADOR, con el mismo criterio.
   *
   * `proyecto` se completó el 2026-08-25 y `secuencia` quedó pendiente en el
   * mismo texto —"sigue declarada en sólo 16 de 45, ahí el mismo agujero sigue
   * abierto"—. Se cerró el 2026-09-05: las 51 declaran las dos. Confundir de
   * secuencia dentro del proyecto correcto se nota antes que confundir de
   * proyecto, pero el modo de fallo es idéntico: pasarla y que se descarte da
   * falsa sensación de estar protegido, que es peor que no tenerla.
   */
  for (const guarda of ["proyecto", "secuencia"]) {
    const reGuarda = new RegExp("\\b" + guarda + "\\s*:");
    const rePalabra = new RegExp("\\b" + guarda + "\\b");
    const sinDeclarar = [], sinReenviar = [];
    for (const b of bloques) {
      /* El schema se lee por LLAVES BALANCEADAS y tolerando un envoltorio.
       *
       * Antes anclaba en `inputSchema: {` y terminaba en el literal `\n    }`. El 2026-09-21 se
       * envolvieron los 55 schemas en `soloEstas({...})` —para que zod REBOTE una clave
       * inventada en vez de descartarla— y esta guarda, que es correcta, empezo a informar las
       * 55 como si no declararan nada. Rechazar codigo correcto es el peor modo de fallo, y la
       * causa fue medir por una forma fija en vez de por estructura. */
      const iSchema = b.cuerpo.indexOf("inputSchema:");
      let cuerpoSchema = null;
      if (iSchema !== -1) {
        const abre = b.cuerpo.indexOf("{", iSchema);
        if (abre !== -1) {
          let n = 0;
          for (let k = abre; k < b.cuerpo.length; k++) {
            if (b.cuerpo[k] === "{") n++;
            else if (b.cuerpo[k] === "}" && --n === 0) { cuerpoSchema = b.cuerpo.slice(abre + 1, k); break; }
          }
        }
      }
      if (!cuerpoSchema || !reGuarda.test(cuerpoSchema)) { sinDeclarar.push(b.nombre); continue; }

      const mh = b.cuerpo.match(/\n  async (\(\)|\(\{[^)]*\}\)|\(\w+\)) =>/);
      const forma = mh ? mh[1] : "";
      /*
       * LA FORMA `(args)` TAMBIEN SE CHEQUEA. Antes hacia `continue` diciendo "la
       * guarda viaja adentro de args", y eso es cierto SOLO si el handler pasa
       * `args` entero al `enviar`. Si elige campos —`enviar("borrar", {pista:
       * args.pista})`— la guarda se cae y no protege: es el defecto del
       * 2026-08-25 en su forma nueva, antes faltaba el schema y ahora podria
       * faltar el reenvio.
       *
       * Medido el 2026-09-05: las 38 de esta forma pasan `args` entero —10 como
       * `enviar(v, args)` y 28 como `enviar(v, args, timeout)`— asi que no habia
       * ninguna desprotegida. Lo que faltaba era lo que lo sostenga.
       */
      const mArgs = forma.match(/^\((\w+)\)$/);
      if (mArgs) {
        const v = mArgs[1];
        const llamadas = [...b.cuerpo.matchAll(/await enviar\(\s*"\w+"\s*,\s*([^,)]+)/g)].map((x) => x[1].trim());
        const entero = llamadas.some((a) => a === v || a === v + " || {}");
        if (!entero) sinReenviar.push(b.nombre + " (toma `" + v + "` y no lo pasa entero al enviar)");
        continue;
      }

      const destructura = rePalabra.test(forma);
      const mEnviar = b.cuerpo.match(/await enviar\("\w+"[\s\S]{0,200}?\)/);
      const reenvia = mEnviar ? rePalabra.test(mEnviar[0]) : false;
      if (!destructura || !reenvia) sinReenviar.push(b.nombre);
    }

    if (sinDeclarar.length) {
      mal("hay herramientas MCP que no declaran la guarda `" + guarda + "`",
          sinDeclarar.join(", ") + " — pasarla desde ahí la descarta en silencio y la guarda no protege");
    } else if (sinReenviar.length) {
      mal("hay herramientas que declaran `" + guarda + "` pero no lo REENVÍAN al panel",
          sinReenviar.join(", ") + " — falta destructurarlo o meterlo en el `enviar`; declararlo solo no hace nada");
    } else {
      ok("las " + bloques.length + " herramientas declaran la guarda `" + guarda + "` y la reenvían");
    }
  }
}

/*
 * Y que el README no anuncie herramientas que no existen.
 *
 * Es el mismo bug de arriba corrido a la documentación, y es peor: acá se lee la
 * tabla, se le cree, y se usa un nombre que Premiere nunca va a ver. El
 * 2026-08-15 el README listaba diez herramientas inexistentes —los verbos
 * internos documentados como si fueran herramientas— y se comía `guardar` y
 * `renombrar`, que sí lo eran.
 *
 * Por eso todo `premiere_loquesea` entre comillas invertidas en el README tiene
 * que estar registrado, y toda herramienta registrada tiene que estar nombrada.
 */
const srcReadme = fs.readFileSync(path.join(raiz, "README.md"), "utf8");
const enReadme = [...new Set([...srcReadme.matchAll(/`(premiere_[a-z_]+)`/g)].map((x) => x[1]))];
const registradas = [...new Set(
  [...srcServidor.matchAll(/registerTool\(\s*\n?\s*"(premiere_[a-z_]+)"/g)].map((x) => x[1])
)];

const inventadas = enReadme.filter((t) => registradas.indexOf(t) === -1);
const nombradas = registradas.filter((t) => enReadme.indexOf(t) === -1);
if (inventadas.length) {
  mal("el README nombra herramientas que no existen",
      inventadas.join(", ") + " — si son verbos internos, van sin el prefijo `premiere_`");
} else if (nombradas.length) {
  mal("hay herramientas registradas que el README no nombra", nombradas.join(", "));
} else {
  ok("el README y las herramientas registradas coinciden", registradas.length + " herramientas");
}

/*
 * Y la tabla de los verbos que NO son herramienta, contra SIN_HERRAMIENTA_A_PROPOSITO.
 *
 * El README decia que este test la cruzaba "en las dos direcciones", y no la miraba nadie: se
 * quedo en diez verbos con veinticuatro internos, sin `colocarLote`, `copiarEfecto` ni
 * `importarTranscripcion` (2026-09-24). Una frase que promete una guarda que no existe es el
 * comentario que describe la intencion en vez del codigo, escrito en la documentacion.
 *
 * Las sondas (`sonda…`) no van en la tabla: son para medir una vez, no para usar.
 */
{
  const iSec = srcReadme.indexOf("### Verbos que NO son herramienta");
  const resto = iSec === -1 ? "" : srcReadme.slice(iSec + 4);
  const iFin = resto.search(/\n#{2,3} /);
  const seccion = iFin === -1 ? resto : resto.slice(0, iFin);
  const enTabla = [...seccion.matchAll(/^\|\s*`([a-zA-Z]+)`\s*\|/gm)].map((x) => x[1]);
  const esperados = SIN_HERRAMIENTA_A_PROPOSITO.filter((v) => !/^sonda/.test(v));
  const faltan = esperados.filter((v) => enTabla.indexOf(v) === -1);
  const sobranT = enTabla.filter((v) => SIN_HERRAMIENTA_A_PROPOSITO.indexOf(v) === -1);
  if (iSec === -1 || !enTabla.length) {
    mal("el README no tiene la tabla de los verbos que NO son herramienta");
  } else if (faltan.length) {
    mal("hay verbos internos que la tabla del README no lista", faltan.join(", ") +
        " — cada uno con qué hace y por qué no está expuesto");
  } else if (sobranT.length) {
    mal("la tabla del README lista verbos que no son internos", sobranT.join(", ") +
        " — o tienen herramienta, o no existen: sacalos de la tabla");
  } else {
    ok("la tabla del README de verbos internos coincide con SIN_HERRAMIENTA_A_PROPOSITO",
       enTabla.filter((v) => !/^sonda/.test(v)).length + " verbos, sin contar las sondas");
  }
}

/*
 * `herramientas/audio.js` corre del lado del disco, y sus llamadas al panel —las
 * del motor `premiere`— ya las mira "nadie llama a un verbo con una clave que la
 * tabla no acepta". Lo mínimo acá: que cargue y que exporte sus dos piezas.
 *
 * No se chequea que whisper esté instalado: es opcional y en otra máquina puede
 * no estar todavía. La herramienta ya avisa con la ruta exacta si falta.
 */
titulo("Las herramientas de afuera");

const rutaAudio = path.join(raiz, "herramientas/audio.js");
if (!fs.existsSync(rutaAudio)) {
  mal("falta `herramientas/audio.js`");
} else {
  let mod = null;
  try { mod = require(rutaAudio); } catch (e) { mod = null; mal("`herramientas/audio.js` no carga", e && e.message ? e.message : String(e)); }
  if (mod) {
    const faltan = ["palabrasDe", "mapa"].filter((f) => typeof mod[f] !== "function");
    if (faltan.length) mal("`herramientas/audio.js` no exporta " + faltan.join(", "));
    else if (!/herramientas\/audio\.js/.test(srcReadme)) mal("`herramientas/audio.js` no está documentada en el README");
    else if (!/ggml-silero/.test(srcReadme)) mal("el README no dice cómo bajar el modelo de VAD", "sin eso la herramienta no corre en otra máquina");
    else ok("`herramientas/audio.js` carga y está documentada");
  }

  /*
   * Y NO PISA la transcripcion de OTRO motor: en el evento, correr Premiere con el mismo
   * `--destino` borro cinco de Scribe —pagas— sin aviso (2026-09-22). Por POSICION y sin
   * comentarios: el `motor` del `.audio.json` que ya esta se lee ANTES de la primera
   * transcripcion —despues, pisar ya costo creditos o minutos—, se compara contra el pedido, y
   * `--pisar` es la unica forma de saltearlo. Verificado por mutacion, las cuatro.
   */
  const limpioA = fs.readFileSync(rutaAudio, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const mainA = limpioA.slice(Math.max(0, limpioA.indexOf("async function main(")));
  const leePrevio = mainA.search(/JSON\.parse\(\s*fs\.readFileSync\(\s*destino\b[^)]*\)\s*\)\s*\.motor/);
  const transcribe = mainA.search(/await\s+palabras(Premiere|Scribe)\s*\(|\btranscribir(PorTrozos)?\s*\(/);
  if (leePrevio === -1) {
    mal("`audio.js` no lee el motor de la transcripción que ya está en el destino",
      "dos motores con el mismo --destino: el segundo borra al primero sin aviso");
  } else if (transcribe !== -1 && leePrevio > transcribe) {
    mal("`audio.js` lee el motor previo DESPUÉS de transcribir",
      "para entonces pisar ya costó: Scribe gasta créditos y Premiere minutos");
  /* La comparacion se busca ENTRE la lectura y el rebote, no en todo `main`: a secas la cumplia
     `cfg.motor !== "whisper"` del aviso del glosario, y la guarda pasaba sin comparar nada. Lo
     agarro la mutacion. Y `--pisar` tiene que estar ANTES de la lectura, en la condicion. */
  } else if (!/!==\s*cfg\.motor|cfg\.motor\s*!==/.test(mainA.slice(leePrevio, mainA.indexOf("process.exit(1)", leePrevio)))) {
    mal("`audio.js` no compara el motor previo contra el pedido",
      "rebotar siempre rechaza volver a correr el mismo motor, que es uso correcto");
  } else if (!/!\s*cfg\.pisar\b/.test(mainA.slice(0, leePrevio))) {
    mal("`audio.js` no deja forzar con `--pisar`");
  } else {
    ok("`audio.js` no pisa la transcripción de otro motor, y lo decide antes de transcribir");
  }

  /*
   * Y un medio SIN AUDIO no es un fallo (2026-10-19): ffmpeg caia sobre el wav temporal con
   * "Invalid argument", y una tanda lo contaba como FALLO. Se prueba CORRIENDOLA sobre un mp4 mudo
   * generado: sale con 0 y deja el `.audio.json` con `sinAudio`; uno vacio de OTRO motor se pisa
   * sin `--pisar`, y uno CON palabras de otro motor sigue rebotando sin tocarlo. Todo con
   * `--motor premiere`, que sobre un mudo sale antes de extraer el wav: si la guarda se rompe, cae
   * en ese ffmpeg y no llega a Premiere.
   */
  const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "audio-mudo-"));
  try {
    const mudo = path.join(tmpA, "mudo.mp4"), json = path.join(tmpA, "mudo.audio.json");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=0.4",
      "-pix_fmt", "yuv420p", mudo, "-y"], { stdio: "pipe" });
    const corre = () => require("child_process").spawnSync(process.execPath, [rutaAudio, mudo, "--motor", "premiere"],
      { encoding: "utf8", timeout: 30000 });
    const lee = () => { try { return JSON.parse(fs.readFileSync(json, "utf8")); } catch (e) { return null; } };
    const problemas = [];
    let r = corre(), j = lee();
    if (r.status !== 0 || !j || j.sinAudio !== true || !Array.isArray(j.palabras) || j.palabras.length) {
      problemas.push(`sobre un mp4 mudo salio con ${r.status} y ${j ? "un json sin `sinAudio`" : "sin json"}: ` +
        String(r.stderr || r.stdout).trim().split("\n").pop());
    }
    fs.writeFileSync(json, JSON.stringify({ motor: "whisper", sinAudio: true, palabras: [], tramos: [] }));
    r = corre(); j = lee();
    if (r.status !== 0 || !j || j.motor !== "premiere") {
      problemas.push("rebota sobre el `.audio.json` VACIO de otro motor: " + String(r.stderr).trim().split("\n").pop());
    }
    const ajeno = JSON.stringify({ motor: "whisper", palabras: [{ texto: "hola", desde: 0, dura: 0.3 }], tramos: [] });
    fs.writeFileSync(json, ajeno);
    r = corre();
    if (r.status === 0 || fs.readFileSync(json, "utf8") !== ajeno) {
      problemas.push("pisa una transcripcion CON palabras de otro motor porque el medio es mudo");
    }
    if (problemas.length) mal("`audio.js` no se porta bien con un medio sin audio", problemas.join("\n         "));
    else ok("`audio.js` sobre un medio sin audio sale limpio con un `.audio.json` vacio, y no pisa el de otro motor con palabras");
  } catch (e) {
    mal("no se pudo armar el mp4 mudo de prueba", String(e.stderr || e.message).trim().slice(0, 200));
  } finally {
    try { fs.rmSync(tmpA, { recursive: true, force: true }); } catch (e) { /* era temporal */ }
  }
}

/*
 * Las otras herramientas: que estén, que parseen, que el README las nombre,
 * y —lo que importa— que NO tengan la carpeta ni el prefijo escritos a mano.
 *
 * Los cuatro tropiezos de la segunda jornada fueron exactamente eso: valores
 * heredados del primer proyecto. Ninguno falla ruidosamente —dos leyeron el
 * proyecto equivocado y contestaron con confianza— así que el chequeo tiene que
 * ser estático.
 */
for (const h of ["leer.js", "armar.js", "verificar.js", "suplentes.js", "construir.js",
                 "comparar_corte.js", "exportar_dc.js", "revisar_medios.js",
                 "plancha_corte.js", "cotejar_export.js", "velocidad.js"]) {
  const ruta = path.join(raiz, "herramientas", h);
  if (!fs.existsSync(ruta)) { mal(`falta \`herramientas/${h}\``); continue; }
  // Se miran los COMENTARIOS aparte: las notas citan los prefijos de las dos
  // jornadas justamente para explicar por qué se deducen, y buscarlos en el
  // archivo entero marcaba como error la documentación del arreglo.
  const src = fs.readFileSync(ruta, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  if (/Desktop\/prueba de material/.test(src)) {
    mal(`\`herramientas/${h}\` tiene una carpeta de proyecto escrita a mano`,
        "un default que apunta a otro proyecto no falla: lee el equivocado y contesta con confianza");
  } else if (/Cliente_\d{2}-\d{2}-\d{2}_/.test(src)) {
    mal(`\`herramientas/${h}\` tiene el prefijo de una jornada escrito a mano`,
        "explota en la jornada siguiente, y recién al llegar al primer archivo");
  } else if (!new RegExp("`?" + h.replace(".", "\\.") + "`?").test(srcReadme)) {
    mal(`\`herramientas/${h}\` no está documentada en el README`);
  } else {
    ok(`\`herramientas/${h}\` sin rutas ni prefijos a mano, y documentada`);
  }
}

/*
 * Y la lista de beats NO puede vivir en el código: es criterio editorial de cada
 * jornada. `armar.js` tiene que leerla del proyecto, y tiene que haber un ejemplo.
 */
{
  const src = fs.readFileSync(path.join(raiz, "herramientas/armar.js"), "utf8");
  if (/^const VIDEOS = \[/m.test(src)) {
    mal("`herramientas/armar.js` tiene la lista de beats adentro",
        "es criterio editorial de una jornada, no herramienta: va con el material");
  } else if (!/require\(rutaBeats\)/.test(src) || !fs.existsSync(path.join(raiz, "herramientas/beats.ejemplo.js"))) {
    mal("`armar.js` no lee los beats del proyecto, o falta `beats.ejemplo.js`");
  } else {
    ok("`armar.js` lee los beats del proyecto y hay un ejemplo");
  }
}

/* ---------- las pistas ---------- */

titulo("Las pistas");

// Los verbos que trabajan sobre una pista de video tienen que resolverla con
// `pistaDeVideo`. El patrón viejo —parsear el número y llamar getVideoTrack—
// aceptaba "A1" en silencio: daba índice 0 y operaba sobre V1. No fallaba, que
// es lo peor que puede hacer.
const crudos = [...srcComandos.matchAll(/parseInt\(pista\.slice\(1\), 10\) - 1/g)].length;
if (crudos) {
  mal("hay verbos que parsean la pista a mano en vez de usar `pistaDeVideo`",
      crudos + " sitio(s) — con {pista:\"A1\"} operarían sobre V1 sin avisar");
} else {
  // Los dos resolvers valen: `pistaDeVideo` rechaza el audio, `pistaDeSecuencia`
  // lo acepta y es solo para los verbos que de verdad saben tratarlo. Lo que no
  // vale es parsear a mano, que es lo que chequea `crudos` arriba.
  const soloVideo = [...srcComandos.matchAll(/pistaDeVideo\(params\.pista, "(\w+)"\)/g)].map((x) => x[1]);
  const conAudio = [...srcComandos.matchAll(/pistaDeSecuencia\(params\.pista, "(\w+)"\)/g)].map((x) => x[1]);
  const usos = soloVideo.concat(conAudio);
  const mal2 = usos.filter((v) => delPanel.indexOf(v) === -1);
  if (mal2.length) {
    mal("un resolver de pista se llama con un nombre de verbo que no existe", mal2.join(", "));
  } else if (!usos.length) {
    mal("ningún verbo resuelve la pista con un resolver", "se perdieron los dos");
  } else {
    ok(`${usos.length} verbos resuelven la pista con un resolver`,
       "solo video: " + soloVideo.join(", ") + " · con audio: " + (conAudio.join(", ") || "ninguno"));
  }
}

/*
 * `cerrarHuecos` sobre audio NO tiene que arrastrar los vinculados: estirar un
 * clip de A1 estiraría su video y lo solaparía si V1 no tenía hueco ahí. Es una
 * línea fácil de perder en un refactor y el efecto no se ve hasta reproducir.
 */
const cuerpoCerrar = srcComandos.match(/async function cerrarHuecos[\s\S]*?\n\}/);
if (!cuerpoCerrar) {
  mal("no se encontró `cerrarHuecos` para revisarlo");
} else if (!/esAudio \? \[\] : await buscarVinculados/.test(cuerpoCerrar[0])) {
  mal("`cerrarHuecos` arrastra los vinculados también en audio",
      "estirar un clip de A1 estiraría su video y podría solaparlo en V1");
} else {
  ok("`cerrarHuecos` no arrastra vinculados en pistas de audio");
}

/*
 * `buscarVinculados` le pide los vinculados a `sociosDe`, el ÚNICO emparejador (2026-10-18).
 *
 * Emparejaba por su cuenta y el desempate por in-point de `sociosDe` (2026-09-24) no le llegó: `borrar` o
 * `editar` sobre un suplente del mismo archivo, en el mismo instante, se llevaban el audio del principal, y
 * desde un stream de audio volvía sólo el video (auditoría del 2026-10-17, `audio#1-4`). Antes de eso, el
 * 2026-08-16, emparejaba video con video y `editar` le mandaba al falso socio un punto de fuente ajeno.
 *
 * Se chequea que delegue y que NO vuelva `getMediaType()` —sus valores no son primitivos y comparados como
 * texto dan "[object Object]"—, y se EJECUTAN los dos contra una secuencia de mentira: un multicanal de seis
 * streams con un suplente del mismo archivo encima, desde el video y desde un stream; dos copias IGUALES, que
 * no se tocan; un WAV solo; y un audio sin in-point legible con otro igual al lado.
 */
const cuerpoVinc = srcComandos.match(/async function buscarVinculados[\s\S]*?\n\}/);
if (!cuerpoVinc) {
  mal("no se encontró `buscarVinculados` para revisarlo");
} else if (/getMediaType/.test(cuerpoVinc[0])) {
  mal("`buscarVinculados` volvió a decidir el tipo con `getMediaType()`",
      "los valores de Constants.MediaType no son primitivos: comparados como texto dan \"[object Object]\"");
} else if (!/sociosDe\(sequence, \[clip\], esVideo\)/.test(cuerpoVinc[0].replace(/\/\*[\s\S]*?\*\//g, ""))) {
  mal("`buscarVinculados` no le pide los vinculados a `sociosDe`",
      "emparejar por su cuenta es lo que dejó afuera el desempate por in-point: un suplente se llevaba el audio del principal");
} else {
  ok("`buscarVinculados` delega en `sociosDe`, el único emparejador");
}
{
  const fuentes = ["async function buscarVinculados(", "async function sociosDe("].map((f) => cuerpoDeFuncion(srcComandos, f));
  const casos = (() => {
    if (fuentes.some((f) => !f)) return { error: "falta buscarVinculados o sociosDe" };
    const guion = `
      const vm = require("vm"), fuentes = ${JSON.stringify(fuentes)};
      const mundo = (video, audio) => {
        const hacer = (x, et) => ({ et, getStartTime: async () => ({ ticks: String(x.s) }), getEndTime: async () => ({ ticks: String(x.e) }),
          getProjectItem: async () => ({ name: x.medio }),
          getInPoint: async () => { if (x.i === null) throw new Error("sin in-point"); return { ticks: String(x.i) }; } });
        const V = video.map((l, p) => l.map((x) => hacer(x, "V" + (p + 1)))), A = audio.map((l, p) => l.map((x) => hacer(x, "A" + (p + 1))));
        const pista = (l) => (l ? { getTrackItems: async () => l.slice() } : null);
        return { V, A, sequence: { getVideoTrackCount: async () => V.length, getAudioTrackCount: async () => A.length,
          getVideoTrack: async (i) => pista(V[i]), getAudioTrack: async (i) => pista(A[i]) } };
      };
      const ctx = { ppro: { Constants: { TrackItemType: { CLIP: "CLIP" } } } };
      vm.runInNewContext(fuentes.join("\\n") + "\\nthis.buscarVinculados = buscarVinculados;", ctx);
      const ver = async (w, clip) => { const r = await ctx.buscarVinculados(w.sequence, clip);
        return { et: r.map((x) => x.et).sort().join(","), motivo: r.motivo || null, hayVideo: r.hayVideo }; };
      const ISO = (i) => ({ medio: "ISO.mov", s: 0, e: 100, i });
      (async () => {
        /* V1 + A1–A6 es el principal (in 0); V2 + A7–A12, un suplente del MISMO archivo en el mismo instante (in 10). */
        const g = mundo([[ISO(0)], [ISO(10)]], [0, 0, 0, 0, 0, 0, 10, 10, 10, 10, 10, 10].map((i) => [ISO(i)]));
        const deV2 = await ver(g, g.V[1][0]), deA3 = await ver(g, g.A[2][0]), deA9 = await ver(g, g.A[8][0]);
        /* Dos copias IGUALES —mismo in-point—: no se sabe de cuál es el audio. */
        const c = mundo([[ISO(0)], [ISO(0)]], [[ISO(0)], [ISO(0)]]);
        const copias = await ver(c, c.V[1][0]), copiasA = await ver(c, c.A[0][0]);
        const w = mundo([[]], [[{ medio: "tono.wav", s: 0, e: 50, i: 0 }]]);
        const wav = await ver(w, w.A[0][0]);
        const n = mundo([[]], [[{ medio: "dos.wav", s: 0, e: 50, i: null }], [{ medio: "dos.wav", s: 0, e: 50, i: 30 }]]);
        const sinIn = await ver(n, n.A[0][0]);
        console.log(JSON.stringify({ deV2, deA3, deA9, copias, copiasA, wav, sinIn }));
      })().catch((e) => console.log(JSON.stringify({ error: String(e.message || e) })));`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  const { deV2, deA3, deA9, copias, copiasA, wav, sinIn } = casos;
  if (casos.error) mal("`buscarVinculados` no se pudo ejecutar contra una secuencia de mentira", casos.error);
  else if (deV2.et !== "A10,A11,A12,A7,A8,A9" || deV2.motivo) {
    mal("`buscarVinculados` sobre el suplente no devuelve SU audio, sólo el suyo",
        "se llevaba el del principal, del mismo archivo y en el mismo instante · " + JSON.stringify(deV2));
  } else if (deA3.et !== "A1,A2,A4,A5,A6,V1" || !deA3.hayVideo || deA9.et !== "A10,A11,A12,A7,A8,V2") {
    mal("`buscarVinculados` desde un stream de audio no devuelve el video y los otros streams de SU plano",
        "borrar o editar A1 de una ISO dejaba A2–A6 sueltos · " + JSON.stringify({ deA3, deA9 }));
  } else if (copias.et || !copias.motivo || copiasA.et || !copiasA.motivo) {
    mal("`buscarVinculados` arrastra algo con dos copias IGUALES en el mismo instante, o no dice por qué no",
        JSON.stringify({ copias, copiasA }));
  } else if (wav.et || wav.motivo || wav.hayVideo) {
    mal("`buscarVinculados` sobre un WAV solo devuelve algo, o una duda", JSON.stringify(wav));
  } else if (sinIn.et || !sinIn.motivo) {
    mal("`buscarVinculados` arrastra otro audio igual sin poder leer el in-point", JSON.stringify(sinIn));
  } else {
    ok("`buscarVinculados` desempata por in-point desde el video y desde el audio, y duda en voz alta con dos copias iguales");
  }
}

/*
 * `editar` tiene que TRADUCIR `entrada` y `salida` a cada vinculado, no
 * copiarles el número.
 *
 * Son puntos adentro del MATERIAL, y el material de cada clip arranca donde
 * arranca. Copiar el absoluto le daba al socio una duración que no era la suya:
 * medido el 2026-08-16, un video que empieza en 5 y su audio en 8, pidiendo
 * `salida: 8`, dejaba el video en 3s y el audio en DURACIÓN CERO — y Premiere
 * acepta un clip de largo cero, así que es pérdida de datos silenciosa.
 */
const cuerpoEditar = srcComandos.match(/async function editar[\s\S]*?\n  if \(!acciones\.length\)/);
if (!cuerpoEditar) {
  mal("no se encontró `editar` para revisarlo");
} else if (/createSetOutPointAction\(aTick\(params\.salida\)\)/.test(cuerpoEditar[0]) ||
           /createSetInPointAction\(aTick\(params\.entrada\)\)/.test(cuerpoEditar[0]) ||
           /createSetOutPointAction\(tickDe\(o\)\)/.test(cuerpoEditar[0]) ||
           /createSetInPointAction\(tickDe\(iNueva\)\)/.test(cuerpoEditar[0])) {
  mal("`editar` le copia a los vinculados el punto de fuente en vez de traducirlo",
      "un vinculado que arranca en otro lugar del material queda con otra duración, o en cero");
} else if (!/suyo\.i \+ dEntrada/.test(cuerpoEditar[0]) || !/suyo\.i \+ dSalida/.test(cuerpoEditar[0])) {
  mal("`editar` no traduce `entrada`/`salida` por el delta de material de cada clip");
} else {
  ok("`editar` traduce entrada y salida a cada vinculado");
}

/*
 * `editar` LLEVA LOS BORDES AL CUADRO y JUZGA EL CAMBIO EN TICKS (2026-10-12, un reporte de uso). Una salida de 14,7334
 * sobre una capa a 30 fps dejó el fin 0,07 ms pasado el borde —Premiere dibujó un cuadro de más en el export—, y
 * corregirla a 14,733333 contestó «NO CAMBIÓ NADA» habiendo corrido. Se EJECUTA el `editar` real contra una API de
 * mentira que recorta y mueve AL TICK, sin pegarse al cuadro, como la medida. Los casos: el del reporte; un audio
 * solo, que queda exacto —la sincro fina lo usa— y donde un cambio de 0,07 ms tiene que verse; un par vinculado con
 * in-points distintos, que tiene que terminar en el mismo cuadro; un `desde` con seis decimales; y uno a otra
 * velocidad, que va sin llevar al cuadro y lo dice.
 *
 * Y A OTRA VELOCIDAD, LAS UNIDADES MEDIDAS (2026-10-20): la entrada de la API va en tiempo de clip —fuente ÷
 * velocidad—, el arranque se corre lo mismo que ella, y la salida es la entrada más la duración en la secuencia.
 * Así recorta la API de mentira. A 2x, un clip del 6 al 14 de la fuente: `entrada: 7` lo deja en el 7 —pasada cruda
 * fue el 14, y largo cero—, `salida: 12` termina en 3 s, `entrada: 14` rebota por largo cero, bajarla a 3 lo pasa al
 * vecino —dividiendo el corrimiento por la velocidad no se veía— e invertido rebota.
 */
{
  const fuentes = ["async function editar(", "async function ubicarClip(", "async function buscarVinculados(", "async function sociosDe(",
    "async function rompeElOrden(", "async function tiemposDe(", "async function ticksDe(", "async function velocidadDe(",
    "function aNumero(", "function ticksAlCuadro(", "function enCuadros(",
    "async function contarTransicionesPorPista(", "function cambiosDeTransiciones("].map((f) => cuerpoDeFuncion(srcComandos, f));
  const casos = (() => {
    if (fuentes.some((f) => !f)) return { error: "falta una de: editar, ubicarClip, buscarVinculados, sociosDe, rompeElOrden, tiemposDe, ticksDe, velocidadDe, aNumero, ticksAlCuadro, enCuadros" };
    const guion = `
      const vm = require("vm"), fuentes = ${JSON.stringify(fuentes)};
      const TPS = 254016000000, TPF = TPS / 30;
      const mundo = (video, audio) => {
        let tx = 0;
        const hacer = (x) => {
          const it = { nombre: x.nombre, medio: x.medio || x.nombre, vel: x.vel || 1, s: x.s, e: x.e, i: x.i };
          it.getStartTime = async () => ({ ticks: String(it.s) });
          it.getEndTime = async () => ({ ticks: String(it.e) });
          it.getInPoint = async () => ({ ticks: String(it.i) });
          it.getName = async () => it.nombre;
          it.getProjectItem = async () => ({ name: it.medio });
          it.getSpeed = async () => it.vel;
          it.apagado = false;
          it.isDisabled = async () => it.apagado;
          it.createSetDisabledAction = (b) => () => { it.apagado = b; };
          /* AL TICK, sin pegarse al cuadro: es lo medido para recortar y mover. Y en TIEMPO DE CLIP a cualquier
             velocidad: la API da y toma fuente ÷ velocidad (medido el 2026-10-20). */
          it.createSetOutPointAction = (k) => () => { it.e = it.s + (Number(k.ticks) - it.i); };
          it.createMoveAction = (k) => () => { const d = Number(k.ticks); it.s += d; it.e += d; };
          /* Como arrastrar el borde izquierdo: el arranque se corre con la entrada (medido el 2026-10-18), lo mismo
             que ella a cualquier velocidad (2026-10-20: al 50%, de 4 a 5 llevó el clip de 20 a 21 s). */
          it.createSetInPointAction = (k) => () => { const d = Number(k.ticks) - it.i; it.s += d; it.i = Number(k.ticks); };
          return it;
        };
        const V = video.map((l) => l.map(hacer)), A = audio.map((l) => l.map(hacer));
        const pista = (l) => (l ? { getTrackItems: async () => l.slice() } : null);
        const sequence = { name: "PRUEBA", getVideoTrackCount: async () => V.length, getAudioTrackCount: async () => A.length,
          getVideoTrack: async (i) => pista(V[i]), getAudioTrack: async (i) => pista(A[i]), getTimebase: async () => String(TPF) };
        const project = { lockedAccess: (f) => f(),
          executeTransaction: (cb) => { const l = []; cb({ addAction: (x) => l.push(x) }); tx++; l.forEach((f) => f()); return true; } };
        return { V, A, sequence, project, tx: () => tx };
      };
      const correr = async (w, params) => {
        const ctx = { ppro: { TickTime: { createWithTicks: (x) => ({ ticks: String(x) }) }, Constants: { TrackItemType: { CLIP: "CLIP" } } },
          getProyectoYSecuencia: async () => ({ project: w.project, sequence: w.sequence }), TICKS_POR_SEGUNDO: TPS,
          contieneN: (a, b) => a.indexOf(b) !== -1, transaccion: (p, f) => p.executeTransaction(f),
          aSegundos: (k) => Number(k.ticks) / TPS, aTick: (x) => ({ ticks: String(Math.round(x * TPS)) }) };
        try {
          vm.runInNewContext(fuentes.join("\\n") + "\\nthis.editar = editar;", ctx);
          const r = await ctx.editar(params);
          return { cambio: r.cambio, cuadros: r.cuadros.despues, alCuadro: r.alCuadro.length, entre: r.entreCuadros, resumen: r.resumen,
                   entrada: r.despues.entrada,
                   apagado: r.apagado, audioApagado: w.A.flat().map((x) => x.apagado),
                   iniV: w.V.flat().map((x) => x.s / TPF), finV: w.V.flat().map((x) => x.e / TPF), finA: w.A.flat().map((x) => x.e / TPF) };
        } catch (e) { return { error: String(e.message || e).slice(0, 200) }; }
      };
      const f = (n) => Math.round(n * TPF);
      (async () => {
        const reporte = await correr(mundo([[], [{ nombre: "clip30.mp4", s: f(922), e: f(1363), i: 0 }]], []), { pista: "V2", indice: 0, salida: 14.7334 });
        const wa = mundo([], [[{ nombre: "tono.wav", s: f(922), e: f(1363), i: 0 }]]);
        const audio1 = await correr(wa, { pista: "A1", indice: 0, salida: 14.7334 });
        const audio2 = await correr(wa, { pista: "A1", indice: 0, salida: 442 / 30 });
        const vinc = await correr(mundo([[{ nombre: "cam.mp4", s: f(30), e: f(300), i: f(150) }]], [[{ nombre: "cam.mp4", s: f(30), e: f(300), i: f(240) }]]),
                                  { pista: "V1", indice: 0, salida: 10.123456 });
        const desde = await correr(mundo([[{ nombre: "cam.mp4", s: f(30), e: f(300), i: 0 }]], []), { pista: "V1", indice: 0, desde: 40.000333 });
        const lento = await correr(mundo([[{ nombre: "cam.mp4", s: f(30), e: f(300), i: 0, vel: 0.5 }]], []), { pista: "V1", indice: 0, salida: 5.0004 });
        /* Sólo \`apagado\`, sobre un plano con audio: es un cambio, y el audio sigue sonando a propósito (auditoría, \`audio#7\`). */
        const apagar = await correr(mundo([[{ nombre: "cam.mp4", s: f(30), e: f(300), i: 0 }]], [[{ nombre: "cam.mp4", s: f(30), e: f(300), i: 0 }]]),
                                    { pista: "V1", indice: 0, apagado: true });
        /* Bajar la ENTRADA también corre el arranque, a 30 fps acá: de 5 a 3,5 s el clip pasa al que arranca en
           1,667 s y tiene que rebotar; a 4,5 queda en 2,0 s, no lo pasa, y tiene que entrar (\`orden#3\`, 2026-10-18). */
        const dos = () => mundo([[{ nombre: "a.mp4", s: f(50), e: f(75), i: 0 }, { nombre: "b.mp4", s: f(75), e: f(175), i: f(150) }]], []);
        const entradaCruza = await correr(dos(), { pista: "V1", indice: 1, entrada: 3.5 });
        const entradaNoCruza = await correr(dos(), { pista: "V1", indice: 1, entrada: 4.5 });
        /* A 2x: del 6 al 14 de la fuente, con entrada 3 en la API, de 0 a 4 s; o de 2 a 6 s con un vecino de 1 a 2. */
        const rapido = (vel) => mundo([[{ nombre: "cam.mp4", s: 0, e: f(120), i: 3 * TPS, vel: vel || 2 }]], []);
        const conVecino = () => mundo([[{ nombre: "a.mp4", s: f(30), e: f(60), i: 0 }, { nombre: "cam.mp4", s: f(60), e: f(180), i: 3 * TPS, vel: 2 }]], []);
        const r2entrada = await correr(rapido(), { pista: "V1", indice: 0, entrada: 7 });
        const r2salida = await correr(rapido(), { pista: "V1", indice: 0, salida: 12 });
        const r2cero = await correr(rapido(), { pista: "V1", indice: 0, entrada: 14 });
        const r2cruza = await correr(conVecino(), { pista: "V1", indice: 1, entrada: 3 });
        const r2invertido = await correr(rapido(-1), { pista: "V1", indice: 0, entrada: 7 });
        console.log(JSON.stringify({ reporte, audio1, audio2, vinc, desde, lento, apagar, entradaCruza, entradaNoCruza,
                                     r2entrada, r2salida, r2cero, r2cruza, r2invertido }));
      })();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  const err = casos.error || ["reporte", "audio1", "audio2", "vinc", "desde", "lento", "apagar", "entradaNoCruza"].map((k) => casos[k] && casos[k].error).find(Boolean);
  const { reporte: r, audio1: a1, audio2: a2, vinc: v, desde: d, lento: l, apagar: ap, entradaCruza: ec, entradaNoCruza: en } = casos;
  const { r2entrada: v2e, r2salida: v2s, r2cero: v2c, r2cruza: v2x, r2invertido: v2i } = casos;
  const err2 = !err && ["r2entrada", "r2salida"].map((k) => casos[k] && casos[k].error).find(Boolean);
  if (err) mal("el `editar` de mentira no se pudo ejecutar", err);
  else if (r.finV[0] !== 1364 || !r.cambio || r.alCuadro !== 1 || !r.cuadros || r.cuadros.dura !== 442) {
    mal("`editar salida` no lleva el FIN al cuadro más cercano",
        "una salida con seis decimales deja el borde entre dos cuadros, y Premiere dibuja uno de más · " + JSON.stringify(r));
  } else if (a1.finA[0] === 1364 || a1.alCuadro !== 0) {
    mal("`editar` lleva al cuadro un AUDIO solo", "arrastrado no se recuantiza, y la sincro fina lo usa · " + JSON.stringify(a1));
  } else if (!a2.cambio || /NO CAMBIÓ NADA/.test(a2.resumen) || a2.finA[0] !== 1364) {
    mal("`editar` dice NO CAMBIÓ NADA ante un cambio de menos de un milisegundo",
        "juzga con los segundos redondeados, y la transacción corrió · " + JSON.stringify(a2));
  } else if (v.finV[0] !== 184 || v.finA[0] !== 184) {
    mal("`editar` no deja al vinculado en el mismo cuadro que el clip", JSON.stringify(v));
  } else if (d.iniV[0] !== 1200 || d.alCuadro !== 1) {
    mal("`editar desde` no lleva el inicio al cuadro más cercano", JSON.stringify(d));
  } else if (l.alCuadro !== 0 || !/sin llevar al cuadro/.test(l.resumen)) {
    mal("`editar` lleva al cuadro a otra velocidad, o no dice que no lo hizo", JSON.stringify(l));
  } else if (!ap.cambio || /NO CAMBIÓ NADA|movidos con él/.test(ap.resumen) || !ap.apagado || ap.apagado.despues !== true ||
             ap.audioApagado.some(Boolean) || !/SÓLO este clip/.test(ap.resumen)) {
    mal("`editar` con sólo `apagado` no lo cuenta como cambio, o no dice que el audio sigue sonando",
        "contestaba «N vinculado(s) movidos con él · NO CAMBIÓ NADA» habiendo apagado el video · " + JSON.stringify(ap));
  } else if (!ec || !/FUERA DE ORDEN/.test(ec.error || "") || !en || en.iniV[1] !== 60) {
    mal("`editar entrada` no mira el orden de la lista, o rebota una entrada que no cruza a nadie",
        "bajar la entrada corre el arranque: en vivo, de 6 a 4,5 s el clip pasó al de 2 s y quedó fuera de orden · " + JSON.stringify({ ec, en }));
  } else if (err2 || v2e.iniV[0] !== 15 || v2e.finV[0] !== 120 || v2e.entrada !== 7 || !/segundos de FUENTE/.test(v2e.resumen)) {
    mal("`editar entrada` a 2x no convierte la fuente a las unidades de la API, o no informa en fuente",
        "medido el 2026-10-20: `entrada: 7` pasada cruda a un clip al 200% fue el 14 de la fuente, y lo dejó de largo cero · " + JSON.stringify(err2 || v2e));
  } else if (v2s.finV[0] !== 90 || v2s.iniV[0] !== 0) {
    mal("`editar salida` a 2x no convierte la fuente a las unidades de la API", "del 6 al 12 de la fuente a 2x son 3 s · " + JSON.stringify(v2s));
  } else if (!/largo CERO/.test(v2c.error || "")) {
    mal("`editar` deja un clip de largo cero sin rebotar", "Premiere lo acepta y el clip deja de verse · " + JSON.stringify(v2c));
  } else if (!/FUERA DE ORDEN/.test(v2x.error || "")) {
    mal("`editar entrada` a 2x no ve que el arranque pasa al vecino",
        "el arranque se corre lo mismo que la entrada de la API, sin dividir por la velocidad · " + JSON.stringify(v2x));
  } else if (!/invertido/.test(v2i.error || "")) {
    mal("`editar` escribe la entrada de un clip INVERTIDO", "a esa velocidad no está medida · " + JSON.stringify(v2i));
  } else {
    ok("`editar` lleva los bordes de video al cuadro más cercano, deja exacto el audio solo, juzga el cambio en ticks, cuenta el apagado, " +
       "y a 2x convierte entrada y salida de fuente, mira el orden y rebota el largo cero y el invertido");
  }
}

/*
 * LOS IN/OUT QUE SE PEGAN VAN AL CUADRO (2026-10-12, un reporte de uso). Premiere los BAJA al pegar, y una `dura` con seis
 * decimales apenas debajo del borde —14,733333 s a 30 fps— entró con un cuadro ENTERO de menos. Por posición y sin
 * comentarios: en `armarSecuencia` y `colocarLote` ningún `createSetInOutPointsAction` recibe un `aTick` crudo, las
 * capas cuentan la duración en cuadros enteros, y el largo releído en cuadros llega al resumen de los dos.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const cArmar = sinCom(cuerpoDeFuncion(srcComandos, "async function armarSecuencia("));
  const cLote = sinCom(cuerpoDeFuncion(srcComandos, "async function colocarLote("));
  const crudo = /createSetInOutPointsAction\(\s*aTick\(/;
  if (!cArmar || !cLote) {
    mal("no se encontraron `armarSecuencia` o `colocarLote` para revisarlos");
  } else if (crudo.test(cArmar) || crudo.test(cLote)) {
    mal("`armarSecuencia` o `colocarLote` pegan in/out sin llevarlos al cuadro",
        "Premiere los BAJA al pegar: con seis decimales apenas debajo del borde, un cuadro entero de menos");
  } else if (!/cuadrosPedidos \* tpfNueva/.test(cArmar)) {
    mal("las capas de `armarSecuencia` no cuentan la duración en cuadros enteros");
  } else if (!/largoDistinto\.length \?/.test(cArmar) || !/largoDistinto\.length \?/.test(cLote)) {
    mal("el largo releído en cuadros no llega al resumen de `armarSecuencia` o de `colocarLote`",
        "un cuadro de menos entra en cualquier tolerancia de segundos");
  } else {
    ok("`armarSecuencia` y `colocarLote` pegan los in/out en el cuadro y avisan si el largo en cuadros no es el pedido");
  }
}

/*
 * NINGÚN BORDE SE ESCRIBE CON LOS SEGUNDOS REDONDEADOS (2026-10-12). `tiemposDe` redondea al milisegundo, y a 30 fps
 * un cuadro no cae en un milisegundo justo: 30,73333 se lee 30,733. `clonar` sacaba el offset de ahí y el clon caía
 * 0,33 ms pasado el cuadro; `cerrarHuecos` estiraba hasta el inicio redondeado del vecino y dejaba un hueco —o un
 * solape— de 0,33 ms; `unirVideo` ponía el fin tal cual se lo pedían. Por posición y sin comentarios.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const cClonar = sinCom(cuerpoDeFuncion(srcComandos, "async function clonar("));
  const cHuecos = sinCom(cuerpoDeFuncion(srcComandos, "async function cerrarHuecos("));
  const cUnir = sinCom(cuerpoDeFuncion(srcComandos, "async function unirVideo("));
  if (!cClonar || !cHuecos || !cUnir) {
    mal("no se encontraron `clonar`, `cerrarHuecos` o `unirVideo` para revisarlos");
  } else if (/aTick\(segDestino - t4\.desde\)/.test(cClonar) || !/getStartTime\(\)\)\.ticks\)[\s\S]*createCloneTrackItemAction\([\s\S]*offsetTicks/.test(cClonar)) {
    mal("`clonar` saca el offset del inicio redondeado al milisegundo", "a 30 fps el clon cae 0,33 ms pasado el cuadro: sin su primer cuadro y con uno de más");
  } else if (/createSetEndAction\(\s*aTick\(/.test(cHuecos) || !/h\.sig\.getStartTime\(\)/.test(cHuecos)) {
    mal("`cerrarHuecos` estira hasta el inicio redondeado del vecino", "a 30 fps deja un hueco o un solape de 0,33 ms");
  } else if (/createSetEndAction\(\s*aTick\(/.test(cUnir)) {
    mal("`unirVideo` pone el fin sin llevarlo al cuadro", "createSetEndAction no se pega, y un fin entre cuadros dibuja uno de más");
  } else {
    ok("`clonar`, `cerrarHuecos` y `unirVideo` escriben los bordes en ticks exactos o en el cuadro, no con los segundos redondeados");
  }
}

/*
 * `cortar` PARTE EL GRUPO QUE HABÍA, NI MÁS NI MENOS, y no pisa nada (2026-09-25).
 *
 * La cola se reinsertaba con el medio entero, y eso no es el clip: partir una ISO de 6 streams puesta
 * sin audio trajo SEIS clips de audio (un reporte de uso), el overwrite pisaba lo que hubiera
 * en las pistas espejo, y la cola perdía nombre y efectos. Ahora la cola es un CLON estacionado
 * pasado el final, recortado y corrido a su lugar.
 *
 * Se EJECUTA el `cortar` real contra una API de mentira que clona, recorta, mueve y PISA como la
 * medida —un clon es un overwrite—, en un node hijo porque es async. Los casos: el del reporte (un
 * video sin audio), uno vinculado de 7 items, uno con música en una pista espejo, soloVideo, uno
 * partido desde su AUDIO y uno a otra velocidad, que tiene que rebotar sin correr nada. Y por
 * posición, sin comentarios: el punto cuantizado aplicado, y el delta de la cola sacado del inicio
 * RELEÍDO, no del calculado.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const fuentes = ["async function cortar(", "async function sociosDe(", "async function enLotes(", "async function ticksDe(",
    "async function contarItems(", "async function tiemposDe(", "async function velocidadDe(",
    "async function ubicarClip(", "function aNumero(", "function borradoPermitido(", "function anotarBorrado(",
    "async function vaciarSeleccion(", "async function sacarRangos(", "function pistaDeVideo(",
    "function estacionadoPermitido(", "function anotarEstacionado(", "function piezaPermitida(", "function anotarPieza("].map((f) => cuerpoDeFuncion(srcComandos, f));
  const cCortar = sinCom(fuentes[0]);
  const cRangos = sinCom(cuerpoDeFuncion(srcComandos, "async function sacarRangos("));
  const casos = (() => {
    if (fuentes.some((f) => !f)) return { error: "falta una de: cortar, sociosDe, enLotes, contarItems, tiemposDe, velocidadDe, ubicarClip, aNumero, borradoPermitido, anotarBorrado, vaciarSeleccion, sacarRangos, pistaDeVideo" };
    const guion = `
      const vm = require("vm"), fuentes = ${JSON.stringify(fuentes)};
      const TPS = 254016000000;
      const mundo = (video, audio) => {
        const pisados = [], solapes = []; let tx = 0;
        const hacer = (tipo, p, x) => {
          const it = { tipo, p, nombre: x.nombre, medio: x.medio || x.nombre, vel: x.vel || 1,
            s: Math.round(x.desde * TPS), e: Math.round(x.hasta * TPS), i: Math.round((x.entrada || 0) * TPS) };
          it.getStartTime = async () => ({ ticks: String(it.s) });
          it.getEndTime = async () => ({ ticks: String(it.e) });
          it.getInPoint = async () => ({ ticks: String(it.i) });
          it.getName = async () => it.nombre;
          it.getProjectItem = async () => ({ name: it.medio });
          it.getSpeed = async () => it.vel;
          it.isSpeedReversed = async () => false;
          it.createSetEndAction = (k) => () => { it.e = Number(k.ticks); };
          it.createSetStartAction = (k) => () => { const n = Number(k.ticks); it.i += (n - it.s) * it.vel; it.s = n; };
          it.createMoveAction = (k) => () => {
            const d = Number(k.ticks), lista = (it.tipo === "V" ? V : A)[it.p];
            for (const o of lista) if (o !== it && o.s < it.e + d && o.e > it.s + d) solapes.push(o.nombre);
            it.s += d; it.e += d;
          };
          return it;
        };
        const V = video.map((l, p) => l.map((x) => hacer("V", p, x)));
        const A = audio.map((l, p) => l.map((x) => hacer("A", p, x)));
        /* LA PISTA DEVUELVE EL ORDEN DE SU LISTA, no el del tiempo (2026-09-30). Esto devolvía la lista
           ordenada por tiempo, y así ninguna cola podía quedar fuera de orden: el test pasaba con el bug
           que dejaba sin dibujar las colas. Lo medido: un clon ENTRA EN ORDEN en la lista, y mover NO la
           reordena. */
        const pista = (l) => l ? { getTrackItems: async (t) => (t === "TRANSITION" ? [] : l.slice()) } : null;
        /* Como la medida: offsets de tiempo y de pista RELATIVOS al origen, y un overwrite. */
        const clonar = (it, off, dv, da) => () => {
          const p = it.p + (it.tipo === "V" ? dv : da), lista = (it.tipo === "V" ? V : A)[p];
          if (!lista) throw new Error("el clon cae en una pista que no existe");
          const c = hacer(it.tipo, p, { nombre: it.nombre, medio: it.medio, vel: it.vel, desde: 0, hasta: 0 });
          c.s = it.s + Number(off.ticks); c.e = it.e + Number(off.ticks); c.i = it.i;
          for (const o of lista) if (o.s < c.e && o.e > c.s) pisados.push(o.nombre);
          let k = lista.findIndex((o) => o.s > c.s);
          lista.splice(k === -1 ? lista.length : k, 0, c);
        };
        const sacar = (sel) => () => {
          for (const x of sel.items) { const l = (x.tipo === "V" ? V : A)[x.p], k = l.indexOf(x); if (k !== -1) l.splice(k, 1); }
        };
        const seleccion = { items: [], getTrackItems: async () => seleccion.items.slice(),
          removeItem: (x) => { const k = seleccion.items.indexOf(x); if (k !== -1) seleccion.items.splice(k, 1); },
          addItem: (x) => { if (!seleccion.items.includes(x)) seleccion.items.push(x); } };
        const sequence = {
          name: "PRUEBA",
          getVideoTrackCount: async () => V.length, getAudioTrackCount: async () => A.length,
          getVideoTrack: async (i) => pista(V[i]), getAudioTrack: async (i) => pista(A[i]),
          getTimebase: async () => String(TPS / 25),
          getEndTime: async () => ({ ticks: String(Math.max(0, ...V.flat().concat(A.flat()).map((x) => x.e))) }),
          getSelection: async () => seleccion, setSelection: async () => {}
        };
        const project = {
          lockedAccess: (f) => f(),
          executeTransaction: (cb) => { const l = []; cb({ addAction: (x) => l.push(x) }); tx++; l.forEach((f) => f()); return true; }
        };
        const ppro = {
          TickTime: { createWithTicks: (x) => ({ ticks: String(x) }) },
          Constants: { TrackItemType: { CLIP: "CLIP", TRANSITION: "TRANSITION" }, MediaType: { ANY: "ANY", VIDEO: "VIDEO" } },
          SequenceEditor: { getEditor: () => ({ createCloneTrackItemAction: (it, off, dv, da) => clonar(it, off, dv, da),
                                                createRemoveItemsAction: (sel) => sacar(sel) }) }
        };
        const foto = (l) => l.map((p) => p.slice().sort((a, b) => a.s - b.s).map((x) =>
          [x.nombre, +(x.s / TPS).toFixed(3), +(x.e / TPS).toFixed(3), +(x.i / TPS).toFixed(3)]));
        const ordenado = () => V.concat(A).every((l) => l.every((x, k) => k === 0 || l[k - 1].s <= x.s));
        return { sequence, project, ppro, pisados, solapes, V, A, seleccion, tx: () => tx, ordenado,
                 foto: () => ({ V: foto(V), A: foto(A) }) };
      };
      const correr = async (w, params, verbo, pre) => {
        const ctx = { ppro: w.ppro, getProyectoYSecuencia: async () => ({ project: w.project, sequence: w.sequence }),
          TICKS_POR_SEGUNDO: TPS, TOPE_LOTE: 10, esperarEntreTx: async () => {}, contieneN: (a, b) => a.indexOf(b) !== -1,
          norm: (x) => String(x == null ? "" : x).normalize("NFC"),
          BORRADOS_RECIENTES: [], BORRAR_TOPE: 5, BORRAR_VENTANA_MS: 60000, transaccion: (p, f, n) => p.executeTransaction(f, n),
          ESTACIONADOS_RECIENTES: Array.from({ length: (pre && pre.estacionados) || 0 }, () => Date.now()), ESTACIONADO_TOPE: 15,
          PIEZAS_RECIENTES: Array.from({ length: (pre && pre.piezas) || 0 }, () => Date.now()), PIEZA_TOPE: 8,
          aSegundos: (k) => Number(k.ticks) / TPS,
          aTick: (x) => ({ ticks: String(Math.round(x * TPS)) }),
          /* \`borrar\` de mentira para \`sacarRangos\`: saca por ÍNDICE de la lista, como el real, y corre lo de después. */
          borrar: async ({ pista, indice, dejarHueco }) => {
            const l = V[Number(pista.slice(1)) - 1], x = l[indice]; l.splice(indice, 1);
            if (dejarHueco === false) for (const o of l) if (o.s >= x.e) { o.s -= x.e - x.s; o.e -= x.e - x.s; }
          } };
        const V = w.V;
        try {
          vm.runInNewContext(fuentes.join("\\n") + "\\nthis.cortar = cortar; this.sacarRangos = sacarRangos;", ctx);
          const r = await ctx[verbo || "cortar"](params);
          return { r: { socios: r.socios, sinVinculo: r.sinVinculo, esperados: r.itemsEsperados, despues: r.itemsDespues, pegados: r.pegados,
                        entradaBien: r.entradaBien, sacado: r.estacionadoSacado, hechos: r.hechos, fallidos: r.fallidos,
                        frenadoPorTope: r.frenadoPorTope, ajenos: r.audioAjenoSinCortar, resumen: r.resumen },
                   ...w.foto(), ordenado: w.ordenado(), seleccion: w.seleccion.items.length, pisados: w.pisados, solapes: w.solapes, tx: w.tx() };
        } catch (e) { return { error: String(e.message || e).slice(0, 200), tx: w.tx(), ...w.foto() }; }
      };
      const ISO = "ISO.mov", sinNada = [[], [], [], [], [], []];
      const tres = () => [{ nombre: "a.mp4", desde: 0, hasta: 6, entrada: 0 }, { nombre: "b.mp4", desde: 6, hasta: 12, entrada: 0 },
                          { nombre: "c.mp4", desde: 12, hasta: 18, entrada: 0 }];
      const seis = (d, h, e) => [0, 1, 2, 3, 4, 5].map(() => [{ nombre: ISO, desde: d, hasta: h, entrada: e }]);
      (async () => console.log(JSON.stringify({
        reporte: await correr(mundo([[{ nombre: "cam.mp4", desde: 0, hasta: 10, entrada: 10 }], [{ nombre: "ISO arriba", medio: ISO, desde: 4, hasta: 10, entrada: 6 }]],
                                     [[{ nombre: "cam.mp4", desde: 0, hasta: 10, entrada: 10 }]].concat(sinNada)), { pista: "V2", indice: 0, segundos: 7 }),
        vinculado: await correr(mundo([[], [{ nombre: ISO, desde: 0, hasta: 10, entrada: 2 }]], [[]].concat(seis(0, 10, 2))), { pista: "V2", indice: 0, segundos: 4 }),
        musica: await correr(mundo([[], [{ nombre: "ISO arriba", medio: ISO, desde: 4, hasta: 10, entrada: 6 }]],
                                   [[], [], [{ nombre: "musica.wav", desde: 5, hasta: 9, entrada: 0 }], [], [], [], []]), { pista: "V2", indice: 0, segundos: 7 }),
        soloVideo: await correr(mundo([[], [{ nombre: ISO, desde: 0, hasta: 10, entrada: 2 }]], [[]].concat(seis(0, 10, 2))), { pista: "V2", indice: 0, segundos: 4, soloVideo: true }),
        desdeAudio: await correr(mundo([[], [{ nombre: ISO, desde: 0, hasta: 10, entrada: 2 }]], [[]].concat(seis(0, 10, 2))), { pista: "A3", indice: 0, segundos: 4 }),
        lento: await correr(mundo([[{ nombre: "cam.mp4", desde: 0, hasta: 10, entrada: 0, vel: 0.5 }]], [[]]), { pista: "V1", indice: 0, segundos: 4 }),
        tresClips: await correr(mundo([tres()], [[]]), { pista: "V1", indice: 0, segundos: 3, soloVideo: true }),
        rangos: await correr(mundo([tres()], [[]]), { pista: "V1", rangos: [{ desde: 2, hasta: 3 }] }, "sacarRangos"),
        /* Con 13 cortes en la ventana del estacionado entra UN rango —sus dos cortes llegan a 15— y el siguiente no. */
        rangosTope: await correr(mundo([tres()], [[]]), { pista: "V1", rangos: [{ desde: 2, hasta: 3 }, { desde: 8, hasta: 9 }] }, "sacarRangos", { estacionados: 13 }),
        /* Un rango con los bordes a medio cuadro: el corte se ajusta al cuadro de al lado, y la tolerancia fija de
           0,02 no lo encontraba por la coma flotante (medido en vivo, 3,02–3,22). */
        rangosMedioCuadro: await correr(mundo([tres()], [[]]), { pista: "V1", rangos: [{ desde: 2.02, hasta: 2.22 }] }, "sacarRangos"),
        /* Un rango que termina justo en un corte —el final del clip— no cruza a otro clip. */
        rangosHastaElCorte: await correr(mundo([tres()], [[]]), { pista: "V1", rangos: [{ desde: 4, hasta: 6 }] }, "sacarRangos"),
        /* Y con la ventana de los pedazos llena no se toca ningún rango. */
        rangosPieza: await correr(mundo([tres()], [[]]), { pista: "V1", rangos: [{ desde: 2, hasta: 3 }, { desde: 8, hasta: 9 }] }, "sacarRangos", { piezas: 8 }),
        /* El audio de OTRO medio debajo no se corta ni se corre, y se DICE; el del mismo medio es socio y se parte
           (2026-10-18, medido con un WAV debajo de un multicanal). */
        rangosAjeno: await correr(mundo([tres()], [[{ nombre: "a.mp4", desde: 0, hasta: 6, entrada: 0 }], [{ nombre: "musica.wav", desde: 1, hasta: 10, entrada: 0 }]]),
                                  { pista: "V1", rangos: [{ desde: 2, hasta: 3 }] }, "sacarRangos")
      })))();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  const partido = (pista, d, t, h) => pista && pista.length === 2 && pista[0][1] === d && pista[0][2] === t && pista[1][1] === t && pista[1][2] === h;
  const entero = (pista, d, h) => pista && pista.length === 1 && pista[0][1] === d && pista[0][2] === h;
  const { reporte, vinculado, musica, soloVideo, desdeAudio, lento, tresClips, rangos, rangosTope, rangosPieza, rangosMedioCuadro, rangosHastaElCorte, rangosAjeno } = casos;
  const fallo = casos.error || [reporte, vinculado, musica, soloVideo, desdeAudio, tresClips, rangos, rangosTope, rangosPieza, rangosMedioCuadro, rangosHastaElCorte, rangosAjeno].map((c) => c && c.error).find(Boolean);
  if (fallo) {
    mal("`cortar` no se pudo ejecutar contra la API de mentira", fallo);
  } else if (!partido(reporte.V[1], 4, 7, 10) || reporte.A.slice(1).some((p) => p.length) || reporte.V[1][1][0] !== "ISO arriba" ||
             reporte.V[1][1][3] !== 9 || reporte.r.despues !== reporte.r.esperados || reporte.r.esperados !== 4 || reporte.r.sinVinculo) {
    mal("`cortar` sobre un video SIN audio no deja exactamente dos partes sin audio nuevo, con el nombre y la entrada",
        "el caso del reporte: la cola reinsertada trajo 6 clips de audio y el nombre del medio · " + JSON.stringify(reporte).slice(0, 220));
  } else if (![vinculado.V[1]].concat(vinculado.A.slice(1)).every((p) => partido(p, 0, 4, 10) && p[1][3] === 6) ||
             vinculado.r.despues !== 14 || vinculado.r.esperados !== 14 || !vinculado.r.sinVinculo || vinculado.r.socios.length !== 6) {
    mal("`cortar` no parte el grupo vinculado entero —video y los 6 streams, en sus pistas— o no avisa que la cola queda sin vínculo",
        JSON.stringify(vinculado).slice(0, 260));
  } else if (musica.pisados.length || !entero(musica.A[2], 5, 9) || musica.A.filter((p) => p.length).length !== 1) {
    mal("`cortar` PISA lo que hay en las pistas de audio", "una música en A3 no se toca al partir un video sin audio · " + JSON.stringify(musica).slice(0, 200));
  } else if ([reporte, vinculado, musica, soloVideo, desdeAudio].some((c) => c.pisados.length || c.solapes.length)) {
    mal("`cortar` pisa o solapa algo en el camino",
        "el clon es un overwrite: estacionado donde hay algo lo pisa, y correrlo antes de recortar la cabeza lo solapa");
  } else if (!partido(soloVideo.V[1], 0, 4, 10) || !soloVideo.A.slice(1).every((p) => entero(p, 0, 10))) {
    mal("`cortar` con `soloVideo` toca el audio", "el audio sigue entero debajo de las dos partes");
  } else if (![desdeAudio.V[1]].concat(desdeAudio.A.slice(1)).every((p) => partido(p, 0, 4, 10)) || desdeAudio.r.despues !== 14) {
    mal("`cortar` sobre un stream de AUDIO no parte su video y los otros streams", JSON.stringify(desdeAudio).slice(0, 200));
  } else if (!lento.error || lento.tx !== 0 || !entero(lento.V[0], 0, 10)) {
    mal("`cortar` corta un clip a otra velocidad, o toca algo antes de rebotar", "no está medido: rebota sin correr ninguna transacción");
  } else if ([reporte, vinculado, soloVideo, desdeAudio, tresClips].some((c) => !c.ordenado) ||
             JSON.stringify(tresClips.V[0].map((x) => [x[1], x[2], x[3]])) !== JSON.stringify([[0, 3, 0], [3, 6, 3], [6, 12, 0], [12, 18, 0]])) {
    mal("`cortar` deja la cola FUERA DE ORDEN en la lista de la pista",
        "medido el 2026-09-30: Premiere no dibuja ni exporta un clip fuera de orden, y de cinco colas se veía una · " + JSON.stringify(tresClips).slice(0, 220));
  } else if ([reporte, vinculado, soloVideo, desdeAudio, tresClips].some((c) => c.r.sacado !== true || c.seleccion !== 0)) {
    mal("`cortar` deja el clon ESTACIONADO pasado el final, o la selección con él adentro",
        "estira la secuencia, y un borrado con la selección sucia tiró Premiere el 2026-09-24");
  } else if (!rangos.r.hechos || rangos.r.hechos.length !== 1 ||
             JSON.stringify(rangos.V[0].map((x) => [x[0], x[1], x[2]])) !== JSON.stringify([["a.mp4", 0, 2], ["a.mp4", 2, 5], ["b.mp4", 5, 11], ["c.mp4", 11, 17]])) {
    mal("`sacarRangos` no saca el rango pedido, o saca otro clip",
        "medido el 2026-09-30: sacar 2–3 s de tres clips borró el SIGUIENTE, 6–12, y dejó el 2–3 · " + JSON.stringify(rangos).slice(0, 240));
  } else if (!rangosTope.r.hechos || rangosTope.r.hechos.length !== 1 || !/SE FRENÓ EN EL TOPE: 1 rango/.test(rangosTope.r.resumen || "") ||
             JSON.stringify(rangosTope.r.frenadoPorTope) !== JSON.stringify([{ desde: 2, hasta: 3 }]) ||
             JSON.stringify(rangosTope.V[0].map((x) => [x[0], x[1], x[2]])) !== JSON.stringify([["a.mp4", 0, 6], ["b.mp4", 6, 8], ["b.mp4", 8, 11], ["c.mp4", 11, 17]])) {
    mal("`sacarRangos` empieza un rango sin cupo para terminarlo",
        "con el tope lleno a mitad de rango quedaba cortado y sin sacar, y seguía con los demás · " + JSON.stringify(rangosTope).slice(0, 300));
  } else if (rangosPieza.r.hechos.length !== 0 || (rangosPieza.r.frenadoPorTope || []).length !== 2 || rangosPieza.tx !== 0 ||
             JSON.stringify(rangosPieza.V[0].map((x) => [x[0], x[1], x[2]])) !== JSON.stringify([["a.mp4", 0, 6], ["b.mp4", 6, 12], ["c.mp4", 12, 18]])) {
    mal("`sacarRangos` corta un rango con la ventana de los pedazos llena", JSON.stringify(rangosPieza).slice(0, 300));
  } else if (!rangosMedioCuadro.r.hechos || rangosMedioCuadro.r.hechos.length !== 1 || (rangosMedioCuadro.r.fallidos || []).length ||
             rangosMedioCuadro.V[0].length !== 4) {
    mal("`sacarRangos` no encuentra el pedazo de un rango con los bordes a medio cuadro",
        "el corte se ajusta al cuadro de al lado y la tolerancia fija de 0,02 lo perdía por la coma flotante: quedaba cortado y sin sacar · " +
        JSON.stringify(rangosMedioCuadro).slice(0, 300));
  } else if (!rangosHastaElCorte.r.hechos || rangosHastaElCorte.r.hechos.length !== 1 || (rangosHastaElCorte.r.fallidos || []).length ||
             JSON.stringify(rangosHastaElCorte.V[0].map((x) => [x[0], x[1], x[2]])) !== JSON.stringify([["a.mp4", 0, 4], ["b.mp4", 4, 10], ["c.mp4", 10, 16]])) {
    mal("`sacarRangos` rebota un rango que termina justo en un corte", "«hasta el final de este clip» no cruza a otro clip · " +
        JSON.stringify(rangosHastaElCorte).slice(0, 300));
  } else if (!rangosAjeno.r.hechos || rangosAjeno.r.hechos.length !== 1 || !Array.isArray(rangosAjeno.r.ajenos) ||
             rangosAjeno.r.ajenos.length !== 1 || rangosAjeno.r.ajenos[0].nombre !== "musica.wav" ||
             !/de OTRO medio no se cortaron/.test(rangosAjeno.r.resumen) ||
             JSON.stringify(rangosAjeno.A[1].map((x) => [x[0], x[1], x[2]])) !== JSON.stringify([["musica.wav", 1, 10]])) {
    mal("`sacarRangos` no avisa del audio de OTRO medio que queda corrido, o avisa del socio",
        "con un WAV debajo, el video y sus streams se corren y el WAV no: desde el rango quedan desincronizados · " +
        JSON.stringify(rangosAjeno).slice(0, 300));
  } else if (!/\btickCorte = r\b/.test(cCortar)) {
    mal("`cortar` no APLICA el punto de corte cuantizado",
        "falta `tickCorte = r`. Un chequeo por MENCION de la etiqueta pasaba con el bucle entero y sin la asignacion.\n         " +
        "Cortar entre frames deja un hueco — 7 veces en el M1");
  } else if (!/createCloneTrackItemAction\(c, tk\(corteTicks - iniciosCola\[i\]\), 0, 0\)/.test(cCortar)) {
    mal("`cortar` pega la cola con un delta calculado, no con el inicio RELEÍDO del clon", "si el recorte cayó en otro tick, la junta queda corrida");
  } else if (/createMoveAction\(/.test(cCortar)) {
    mal("`cortar` vuelve a MOVER la cola", "mover no reordena la lista de la pista, y Premiere no dibuja la cola fuera de orden (2026-09-30): se CLONA a su lugar");
  } else if (/createOverwriteItemAction\(|createSetInOutPointsAction\(|createClearInOutPointsAction\(/.test(cCortar)) {
    mal("`cortar` volvió a reinsertar el medio o a tocar sus in/out", "la cola es un clon: nada de eso hace falta, y cada uno ya costó material");
  } else if (!/estacionadoPermitido\(\)/.test(cCortar) || !/anotarEstacionado\(\)/.test(cCortar) ||
             cCortar.indexOf("estacionadoPermitido()") > cCortar.indexOf("createCloneTrackItemAction(") ||
             !(Number((/const ESTACIONADO_TOPE = (\d+);/.exec(srcComandos) || [])[1]) <= 20)) {
    mal("`cortar` saca el estacionado sin tope, lo mira tarde, o el tope pasó lo medido",
        "medido el 2026-10-01: 38 cortes a 22,8 por minuto sin crash en el proyecto liviano; el tope tiene que quedar por debajo");
  } else if (/objetivo = a\.indice \+ 1/.test(cRangos)) {
    mal("`sacarRangos` vuelve a buscar el pedazo por índice", "la lista de la pista no tiene por qué estar en orden: el 2026-09-30 borró el clip siguiente");
  } else if (!/if \(e && e\.quedoAMedias\) \{ frenado = true; break; \}/.test(cRangos)) {
    mal("`sacarRangos` sigue con los rangos después de un corte a medias", "cada operación de más aleja el Cmd+Z que lo deshace");
  } else {
    ok("`cortar` parte el grupo que había —ni un audio de más— sin pisar nada, con soloVideo y desde un stream, y rebota a otra velocidad",
       "8 casos contra una API que clona en orden, recorta, mueve sin reordenar, borra y pisa como la medida, con la pista en orden y sacarRangos sacando el rango");
  }
}

/*
 * VOLUME > LEVEL NO ES dB, y ahora se pide y se lee en dB (2026-09-26). El crudo es 10^((dB − 15)/20),
 * medido exportando: −6, +6, −18 y +15 dB salieron exactos contra el 0,1778 de fábrica. Una sesión leyó
 * 0,1778 como −15 dB y se lo dijo al editor (un reporte de uso), y un `fijar` de −6 crudo deja el clip MUDO.
 * Las conversiones se EJECUTAN; que `fijar` y `keyframe` validen antes de escribir, y que los lectores
 * den los dB, se mira por posición sobre el código sin comentarios. Y la tolerancia de `fijar` ya no
 * es 0,5 absoluta: en Level, que va de 0 a 1, daba por quedado cualquier cosa.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const trozo = (() => {
    const a = srcComandos.indexOf("const esNivelDeAudio = ");
    const b = srcComandos.indexOf("function nivelPedido(");
    const c = b === -1 ? "" : cuerpoDeFuncion(srcComandos, "function nivelPedido(");
    return a === -1 || !c ? null : srcComandos.slice(a, b) + c;
  })();
  let r = null, error = null;
  try {
    const ctx = {};
    require("vm").runInNewContext(trozo + `
      const tira = (e) => { try { nivelPedido(e, "t"); return false; } catch (x) { return true; } };
      this.r = { cero: dbACrudo(0), menos18: dbACrudo(-18), tope: crudoADb(1), fabrica: crudoADb(0.17782794),
        mudo: crudoADb(0), nivel: esNivelDeAudio("Volume", "Level"), otro: esNivelDeAudio("Motion", "Scale"),
        pideDb: nivelPedido({ db: -18 }, "t"), pideCrudo: nivelPedido({ valor: 0.5 }, "t"),
        negativo: tira({ valor: -6 }), grande: tira({ valor: 3 }), losDos: tira({ db: -6, valor: 0.1 }), pasado: tira({ db: 20 }) };`, ctx);
    r = ctx.r;
  } catch (e) { error = String(e.message || e).slice(0, 160); }
  const cFijar = sinCom(cuerpoDeFuncion(srcComandos, "async function fijar("));
  const cKf = sinCom(cuerpoDeFuncion(srcComandos, "async function keyframe("));
  const cLeer = sinCom(cuerpoDeFuncion(srcComandos, "async function leerParam("));
  const cParam = sinCom(cuerpoDeFuncion(srcComandos, "async function param("));
  const antesDe = (c, a, b) => c.indexOf(a) !== -1 && c.indexOf(b) !== -1 && c.indexOf(a) < c.indexOf(b);
  const cerca = (a, b) => Math.abs(a - b) < 1e-6;
  if (!trozo || error) {
    mal("no se pudieron ejecutar las conversiones de Level", error || "faltan esNivelDeAudio, crudoADb, dbACrudo o nivelPedido");
  } else if (!cerca(r.cero, 0.17782794) || !cerca(r.menos18, 0.02238721) || !cerca(r.tope, 15) || Math.abs(r.fabrica) > 1e-4 || r.mudo !== -Infinity) {
    mal("la escala de Level no es la medida", "crudo = 10^((dB − 15)/20): 0 dB es 0,1778 y 1 es +15 dB · " + JSON.stringify(r));
  } else if (!r.nivel || r.otro) {
    mal("`esNivelDeAudio` no reconoce Volume > Level, o reconoce otro param", "la escala solo está medida en Level");
  } else if (!cerca(r.pideDb, 0.02238721) || r.pideCrudo !== 0.5 || !r.negativo || !r.grande || !r.losDos || !r.pasado) {
    mal("`nivelPedido` no convierte `db` o deja pasar un crudo imposible", "un crudo negativo es el clip MUDO; `db` y `valor` juntos, ambiguo · " + JSON.stringify(r));
  } else if (!antesDe(cFijar, "nivelPedido(params", "p.createKeyframe(valor)") || !antesDe(cKf, "nivelPedido(e", "p.createKeyframe(")) {
    mal("`fijar` o `keyframe` escriben Level sin pasar por `nivelPedido`", "sin eso, `db` no se convierte y un −6 crudo deja el clip mudo");
  } else if (/Math\.abs\(leido - params\.valor\) < 0\.5/.test(cFijar) || !/crudoADb\(leido\) - crudoADb\(pedido\)/.test(cFijar)) {
    mal("`fijar` compara con tolerancia 0,5 absoluta, o no compara Level en dB", "en Level, 0,5 da por quedado cualquier cosa entre 0 y 1");
  } else if (!/fila\.db = /.test(cLeer) || !/salida\.db = /.test(cParam)) {
    mal("`leerParam` o `param` no dan los dB de Level", "leído como lineal, 0,1778 parece −15 dB: se lo informaron así al editor");
  } else {
    ok("Volume > Level se pide con `db` y se lee en dB, con la escala medida; un crudo imposible rebota antes de escribir");
  }
}

/*
 * `fijar` LEE EL PUNTO QUE SE PIDIÓ COMO PUNTO, no el param que se llama "Position" (2026-11-07, un reporte de uso del 5/11).
 * Las esquinas de un Corner Pin y el Anchor Point pasaban por `aNumero`, daban null y el veredicto decía «NO QUEDÓ»
 * sobre una escritura buena: medido en Prueba 2, con `param` leyendo lo pedido. El veredicto —lo leído, lo esperado
 * y la comparación— va por `pidePunto`, que sale de `x` e `y`, y en el cuerpo sin comentarios no queda ningún
 * `=== "Position"`. Por posición: la definición antes de las tres.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const c = sinCom(cuerpoDeFuncion(srcComandos, "async function fijar("));
  const def = c.search(/const pidePunto = typeof params\.x === "number" && typeof params\.y === "number"/);
  const usos = [/const leido = pidePunto \? aPunto\(despues\)/, /const esperado = pidePunto \?/, /const quedo = pidePunto\s*\?/]
    .map((re) => c.search(re));
  if (!c) {
    mal("no se encontró `fijar`", "el chequeo del veredicto de puntos no tiene qué mirar");
  } else if (/===?\s*"Position"/.test(c)) {
    mal("`fijar` decide si el valor es un punto por el NOMBRE del param", "Corner Pin y Anchor Point se leían como número: «null → null · NO QUEDÓ» sobre una escritura buena");
  } else if (def === -1 || usos.some((u) => u === -1 || u < def)) {
    mal("el veredicto de `fijar` no lee, espera y compara el punto por `pidePunto`", "posiciones: definición " + def + ", usos " + usos.join(", "));
  } else {
    ok("`fijar` lee y compara como punto lo que se pidió con `x` e `y`, sea cual sea el nombre del param");
  }
}

/*
 * `transicion` SIN CLIP PEGADO AL CORTE NO MIDE A NADIE (2026-11-07, un reporte de uso del 4/11). El respaldo «el de lista»
 * medía el handle de un clip que arrancaba después de un hueco y avisaba «HANDLE NO DA» sobre un fundido que entró
 * entero. Medido en el `.prproj`: con hueco, Premiere ignora la alineación y pone el fundido entero sobre el propio
 * clip. En el cuerpo sin comentarios: ningún `clips[clipIdx ± 1]`, el vecino sale SOLO de `pegadoAlCorte`, la
 * tolerancia de pegado sale de `getTimebase` y no es un milisegundo fijo, y el caso sin vecino se resuelve ANTES de
 * mirar los topes de handle.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const c = sinCom(cuerpoDeFuncion(srcComandos, "async function transicion("));
  const sinVecino = c.search(/if \(!vecino\)/);
  const topes = c.search(/const topes = \[\]/);
  if (!c) {
    mal("no se encontró `transicion`", "el chequeo del vecino no tiene qué mirar");
  } else if (/clips\[clipIdx\s*[-+]\s*1\]/.test(c)) {
    mal("`transicion` vuelve a tomar el vecino de LISTA", "con un hueco después, mide un clip que no toca el corte y avisa «HANDLE NO DA» en falso");
  } else if (!/const vecino = alInicio \? pegadoAlCorte\("hasta"\) : pegadoAlCorte\("desde"\);/.test(c)) {
    mal("el vecino de `transicion` no sale sólo de `pegadoAlCorte`", "sin clip pegado, no hay vecino que medir");
  } else if (!/getTimebase\(\)/.test(c) || /Math\.abs\(y\[campo\] - corteEn\) < 0\.001/.test(c)) {
    mal("la tolerancia de «pegado» de `transicion` es un milisegundo fijo", "los bordes pueden caer entre cuadros: medio cuadro, de `getTimebase`");
  } else if (sinVecino === -1 || topes === -1 || sinVecino > topes) {
    mal("`transicion` mira los topes de handle sin resolver antes el caso SIN vecino", "posiciones: sin vecino " + sinVecino + ", topes " + topes);
  } else if (/topes\.map\(\(x\) => x\.max\)/.test(c) || !/Math\.min\(x\.hay, x\.necesita\)/.test(c)) {
    mal("`transicion` predice el largo achicando el fundido parejo", "Premiere se queda con lo posible de cada lado: 0,4 centrados con 0,12 s quedaron de 0,32 s, y la cuenta vieja decía 0,24");
  } else {
    ok("`transicion` sólo mide el handle de un clip PEGADO al corte, con tolerancia de medio cuadro; con hueco dice lo que arma Premiere");
  }
}

/*
 * LO QUE BORRA POR DENTRO VACÍA LA SELECCIÓN (2026-09-25). `createRemoveItemsAction` deja los clips
 * borrados adentro de la selección viva, y la edición siguiente tiró Premiere en `borrar`. Cada
 * llamada fuera de `borrar` —que tiene su propia guarda, más abajo— tiene que ir seguida, en la misma
 * función, de `vaciarSeleccion`. Y `unirAudio` y `unirVideo`, que barren, cuentan en el tope de
 * `borrar`: consultan antes y anotan después. Por posición, sin comentarios.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const faltan = [];
  const re = /\n(?:async )?function (\w+)\(/g;
  let m;
  while ((m = re.exec(srcComandos))) {
    const nombre = m[1];
    if (nombre === "borrar") continue;
    const c = sinCom(cuerpoDeFuncion(srcComandos, m[0].slice(1)));
    let i = c.indexOf("createRemoveItemsAction(");
    while (i !== -1) {
      const j = c.indexOf("await vaciarSeleccion(", i);
      const k = c.indexOf("createRemoveItemsAction(", i + 1);
      if (j === -1 || (k !== -1 && k < j)) { faltan.push(nombre); break; }
      i = k;
    }
  }
  const cUA = sinCom(cuerpoDeFuncion(srcComandos, "async function unirAudio("));
  const cUV = sinCom(cuerpoDeFuncion(srcComandos, "async function unirVideo("));
  const conTope = (c) => c.indexOf("borradoPermitido()") !== -1 && c.indexOf("anotarBorrado()") !== -1 &&
    c.indexOf("borradoPermitido()") < c.indexOf("createRemoveItemsAction(") && c.indexOf("createRemoveItemsAction(") < c.indexOf("anotarBorrado()");
  const vac = sinCom(cuerpoDeFuncion(srcComandos, "async function vaciarSeleccion("));
  if (faltan.length) {
    mal("borran sin vaciar la selección después: " + Array.from(new Set(faltan)).join(", "),
        "el clip borrado queda en la selección, y la edición siguiente tira Premiere en Effect Controls");
  } else if (!/removeItem\(it\)/.test(vac) || !/await sequence\.setSelection\(seleccion\)/.test(vac) || !/getTrackItems\(\)\)\.length === 0/.test(vac)) {
    mal("`vaciarSeleccion` no saca los items, no fija la selección o no relee que quedó vacía");
  } else if (!conTope(cUA) || !conTope(cUV)) {
    mal("`unirAudio` o `unirVideo` borran sin contar en el tope de `borrar`", "barrer borrando tiró Premiere dos veces");
  } else {
    ok("todo lo que borra por dentro vacía la selección después, y los `unir*` cuentan en el tope de `borrar`");
  }
}

/*
 * UNA PISTA QUE NO EXISTE REBOTA ANTES DE ESCRIBIR (un reporte de uso, 2026-09-25). `getVideoTrack` con un
 * índice de más TIRA, así que `clonar` moría con «invalid track index» antes de clonar, y `colocarLote`
 * lo descubría DESPUÉS de sus transacciones. Y la capa de un medio sin video se busca en su pista de
 * AUDIO: `armarSecuencia` la daba por no puesta estando ahí. Por posición, sin comentarios.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const cClonar = sinCom(cuerpoDeFuncion(srcComandos, "async function clonar("));
  const cLote = sinCom(cuerpoDeFuncion(srcComandos, "async function colocarLote("));
  const cArmar = sinCom(cuerpoDeFuncion(srcComandos, "async function armarSecuencia("));
  const iRebote = cClonar.search(/if \(destIdx > cuantasV\) \{\s*throw/);
  const iPide = cClonar.indexOf("sequence.getVideoTrack(destIdx)");
  const pideSinMirar = cClonar.split("sequence.getVideoTrack(destIdx)").length - 1 !==
    (cClonar.match(/pistaNueva \? null : await sequence\.getVideoTrack\(destIdx\)/g) || []).length +
    (cClonar.match(/destIdx < cuantasDespues \? await sequence\.getVideoTrack\(destIdx\)/g) || []).length;
  const iLote = cLote.search(/if \(pistaIndex >= totalV\) \{\s*throw/);
  const iTx = cLote.indexOf("transaccion(");
  const iCapas = cArmar.indexOf("const capasPuestas = [];");
  const capas = iCapas === -1 ? "" : cArmar.slice(iCapas);
  if (iRebote === -1 || iPide === -1 || iRebote > iPide) {
    mal("`clonar` pide una pista que no existe antes de rebotar", "la API tira «invalid track index» y el mensaje sale crudo, sin decir cuántas hay");
  } else if (pideSinMirar || !/const pistaNueva = destIdx === cuantasV;/.test(cClonar)) {
    mal("`clonar` le pide a la API la pista NUEVA antes de que exista, o después sin contar",
        "la siguiente a la última se crea con el clon: pedirla antes tira «invalid track index»");
  } else if (iLote === -1 || iTx === -1 || iLote > iTx) {
    mal("`colocarLote` no valida la pista antes de escribir", "lo que Premiere hizo queda hecho y el verbo contesta la excepción cruda");
  } else if (!/nueva\.getAudioTrack\(pistaAudioIdx\)/.test(capas) || !/clipDelMedio\(enPista, c\.en, mc\.nombre/.test(capas) || !/\/\^A\/\.test\(c\.pista\)/.test(capas)) {
    mal("`armarSecuencia` no busca la capa de un medio sin video en su pista de audio, o no la relee ahí",
        "un .wav puesto como capa se informaba «no apareció» estando en A3");
  } else {
    ok("`clonar` crea como mucho la pista siguiente y rebota más arriba, `colocarLote` rebota antes de escribir, y la capa sin video se busca en su audio");
  }
}

/*
 * LA MOTION EN TANDA Y EL CONTADOR DE LA SESIÓN (2026-09-27). Premiere se cayó en la escritura 57 de
 * una tanda de `fijar` espaciada 1,2 s (un reporte de uso): desde MCP no había otra forma de escribir la
 * Motion de 46 capas. `aplicarMotion` se EJECUTA contra una Motion de mentira: lee la pista una vez,
 * valida TODO antes de escribir, no parte las acciones de un clip, no pasa de 20 por transacción y
 * avisa del animado. Y `contarEn` se ejecuta sobre un proyecto de mentira: cuenta, y dice que NO
 * cuenta cuando la envoltura no entra, en vez de devolver un cero que se leería como sesión limpia.
 */
{
  const fuentes = ["async function aplicarMotion(", "async function getComponente(", "function getParametro(",
    "function contarKeyframes(", "function pistaDeVideo("].map((f) => cuerpoDeFuncion(srcComandos, f));
  const consts = (srcComandos.match(/const TOPE_MOTION = \d+;\nconst ACCIONES_POR_TX = \d+;/) || [""])[0];
  const cont = (() => {
    const a = srcComandos.indexOf("const SESION = {");
    const b = srcComandos.indexOf("async function getProyecto()");
    return a === -1 || b === -1 ? "" : srcComandos.slice(a, b);
  })();
  const casos = (() => {
    if (fuentes.some((f) => !f) || !consts || !cont) return { error: "falta aplicarMotion, sus helpers, sus topes o el contador" };
    const guion = `
      const vm = require("vm"), fuentes = ${JSON.stringify(fuentes)}, consts = ${JSON.stringify(consts)}, cont = ${JSON.stringify(cont)};
      const mundo = (n, animado) => {
        const txs = [], lecturasPista = { n: 0 };
        const clip = (i) => {
          const val = { "Scale": 100, "Position": [0.5, 0.5], "Rotation": 0 };
          const param = (nom) => ({ displayName: nom,
            createKeyframe: (v) => ({ v }),
            createSetValueAction: (kf) => () => { val[nom] = kf.v && kf.v.x !== undefined ? [kf.v.x, kf.v.y] : kf.v; },
            getKeyframeListAsTickTimes: () => (animado && i === 1 && nom === "Rotation" ? [1, 2] : []) });
          const ps = ["Scale", "Position", "Rotation"].map(param);
          const motion = { getDisplayName: async () => "Motion", getParamCount: () => ps.length, getParam: (k) => ps[k] };
          return { val, getComponentChain: async () => ({ getComponentCount: async () => 1, getComponentAtIndex: async () => motion }) };
        };
        const items = Array.from({ length: n }, (_, i) => clip(i));
        const sequence = { name: "S", getVideoTrackCount: async () => 3,
          getVideoTrack: async () => ({ getTrackItems: async () => { lecturasPista.n++; return items; } }) };
        const project = { lockedAccess: (f) => f(),
          executeTransaction: (cb) => { const l = []; cb({ addAction: (x) => l.push(x) }); txs.push(l.length); l.forEach((f) => f()); return true; } };
        return { items, sequence, project, txs, lecturasPista };
      };
      const correr = async (w, params) => {
        const ctx = { ppro: { PointF: function (x, y) { this.x = x; this.y = y; }, Constants: { TrackItemType: { CLIP: "CLIP" } } },
          getProyectoYSecuencia: async () => ({ project: w.project, sequence: w.sequence }), esperarEntreTx: async () => {},
          sumarEscrituras: (n) => { w.extra = (w.extra || 0) + n; }, transaccion: (p, f, n) => p.executeTransaction(f, n) };
        try {
          vm.runInNewContext(consts + "\\n" + fuentes.join("\\n") + "\\nthis.f = aplicarMotion;", ctx);
          const r = await ctx.f(params);
          return { r: { escritos: r.escritos, animados: r.animados.length, transacciones: r.transacciones }, txs: w.txs, pista: w.lecturasPista.n,
                   vals: w.items.map((x) => x.val), extra: w.extra || 0 };
        } catch (e) { return { error: String(e.message || e).slice(0, 160), txs: w.txs }; }
      };
      const contar = () => {
        const project = { executeTransaction: (cb, nombre) => nombre === "si" };
        const ctx = { project };
        vm.runInNewContext(cont + "\\ntransaccion(project, () => {}, 'si'); transaccion(project, () => {}, 'no'); transaccion(project, () => {}, 'si');" +
          "\\nthis.r = { tx: SESION.transacciones, texto: textoSesion() };", ctx);
        return ctx.r;
      };
      const pedidos = (n) => Array.from({ length: n }, (_, i) => ({ indice: i, escala: 80, x: 0.4, y: 0.6, rotacion: 5 }));
      (async () => console.log(JSON.stringify({
        tanda: await correr(mundo(12, false), { pista: "V2", clips: pedidos(12) }),
        animado: await correr(mundo(3, true), { pista: "V2", clips: [{ indice: 1, rotacion: 9 }] }),
        repetido: await correr(mundo(3, false), { pista: "V2", clips: [{ indice: 1, escala: 90 }, { indice: 1, escala: 70 }] }),
        soloX: await correr(mundo(3, false), { pista: "V2", clips: [{ indice: 0, x: 0.3 }] }),
        vacio: await correr(mundo(3, false), { pista: "V2", clips: [{ indice: 0 }] }),
        fuera: await correr(mundo(3, false), { pista: "V2", clips: [{ indice: 7, escala: 50 }] }),
        muchos: await correr(mundo(40, false), { pista: "V2", clips: pedidos(31) }),
        cuenta: contar()
      })))();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  const { tanda, animado, repetido, soloX, vacio, fuera, muchos, cuenta } = casos;
  const rebotoSinEscribir = (c) => c && c.error && c.txs && c.txs.length === 0;
  const cDisp = cuerpoDeFuncion(srcComandos, "async function ejecutar(") || "";
  const sinComentarios = srcComandos.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  if (casos.error || (tanda && tanda.error)) {
    mal("`aplicarMotion` o el contador no se pudieron ejecutar", casos.error || tanda.error);
  } else if (tanda.txs.length + tanda.extra !== tanda.txs.reduce((a, n) => a + n, 0)) {
    mal("`aplicarMotion` no le suma al contador de la sesión las escrituras de más de cada transacción",
        "una de sus transacciones lleva hasta 18: contarla como una deja el aviso de sesión pesada ciego · " + JSON.stringify({ txs: tanda.txs, extra: tanda.extra }));
  } else if (tanda.pista !== 1 || tanda.r.escritos.length !== 12 || tanda.txs.some((n) => n > 20 || n % 3) ||
             !tanda.vals.every((v) => v.Scale === 80 && v.Position[0] === 0.4 && v.Position[1] === 0.6 && v.Rotation === 5)) {
    mal("`aplicarMotion` no escribe la tanda como se midió", "una lectura de pista, hasta 20 acciones por transacción, sin partir un clip · " + JSON.stringify(tanda).slice(0, 200));
  } else if (animado.error || animado.r.animados !== 1) {
    mal("`aplicarMotion` no avisa del param ANIMADO", "ahí la escritura va al valor base y los keyframes la tapan");
  } else if (![repetido, soloX, vacio, fuera, muchos].every(rebotoSinEscribir)) {
    mal("`aplicarMotion` escribe algo antes de rebotar un pedido mal armado", "un índice repetido, x sin y, un clip sin pedido, uno fuera de la pista, más de 30");
  } else if (!cuenta || cuenta.tx !== 2 || !/lleva 2 transacciones/.test(cuenta.texto)) {
    mal("el contador de la sesión no cuenta sólo las transacciones que corrieron", JSON.stringify(cuenta));
  } else if (/\.addAction\s*=(?!=)|\.executeTransaction\s*=(?!=)|\bproto\.\w+\s*=(?!=)|Object\.getPrototypeOf\([^)]*\)\s*\.\s*\w+\s*=(?!=)/.test(sinComentarios)) {
    mal("se le asigna una propiedad a un objeto de la API o a su prototipo",
        "a un objeto de la API no se le asigna nada: envolver `addAction` no entraba, y envolver `executeTransaction` en el prototipo era una variable sin controlar entre crashes de memoria");
  } else if ((sinComentarios.match(/\.executeTransaction\(/g) || []).length !== 1 ||
             !/function transaccion\(project, fn, nombre\) \{\s*const r = project\.executeTransaction\(fn, nombre\);/.test(sinComentarios)) {
    mal("hay transacciones que no pasan por `transaccion`", "no se cuentan, y el número de la sesión se leería como más limpio de lo que es");
  } else if (!/cmd === "estado" \|\| SESION\.transacciones > txAntes/.test(cDisp)) {
    mal("el despachador no pone el contador en `estado` y en los verbos que transaccionaron");
  } else {
    ok("`aplicarMotion` escribe la tanda con una lectura de pista y lotes de hasta 20 acciones, y todas las transacciones se cuentan en `transaccion`, sin tocar la API");
  }
}

/* ---------- marcar cuantiza al frame, como `cortar` ---------- */

titulo("marcar cuantiza al frame de la secuencia e informa cuanto movio el marcador");

/*
 * En la interfaz de Premiere NO se puede poner un marcador entre frames, asi que subframe no
 * es un estado que el usuario pueda crear a mano: lo producia este verbo y nada mas.
 *
 * Descubierto el 2026-09-03 poniendo 139 marcadores en el beat de una musica a 96 BPM. El beat
 * mide 15,625 cuadros a 25fps, asi que solo 1 de cada 8 cae en cuadro justo: 121 de los 139
 * quedaron subframe. Lo vio el EDITOR, no la verificacion — y la regla ya estaba escrita en
 * CLAUDE.md, en la nota de los huecos de un frame de `cortar`. Se pago dos veces la misma.
 *
 * No es grave porque al cortar Premiere aproxima, pero entonces el marcador deja de decir donde
 * esta el corte. Y a 96 BPM el conflicto es irreducible: un beat de 15,625 cuadros no puede caer
 * en cuadro y en beat a la vez, asi que gana el cuadro, que es lo unico que el timeline sostiene.
 *
 * Tres cosas, y la tercera es la que hace que el verbo no mienta: si informa el tiempo PEDIDO en
 * vez del real, el marcador se movio y el resumen dice que no.
 */
{
  const m = srcComandos.match(/async function marcar\(params\)[\s\S]*?\n}\n/);
  if (!m) {
    mal("no se encontro el cuerpo de `marcar`", "el chequeo de cuantizacion no puede correr");
  } else {
    /*
     * SIN COMENTARIOS: estos cuerpos explican la cuantizacion en prosa, y un
     * chequeo que matchea su propia explicacion no protege nada. Ya se pago tres
     * veces en este archivo.
     */
    const cuerpoMarcar = m[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    /*
     * EL CUANTIZADOR SE MUDO A UN HELPER, asi que el chequeo lo sigue — igual que `PARAMS_DE`
     * sigue a `ubicarClip`. Y de paso exige que lo usen LOS DOS verbos que mueven un marcador:
     * `createMoveMarkerAction` tampoco cuantiza (medido: 9,017s a 25fps queda en 9,02), asi que
     * `editarMarcador` sin esto reintroduce los 121 de 139 subframe en el verbo de al lado.
     */
    const mq = srcComandos.match(/async function cuantizarAlFrame[\s\S]*?\n\}/);
    const cuerpoQ = mq ? mq[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "";
    const cuerpo = cuerpoMarcar + "\n" + cuerpoQ;
    const me = srcComandos.match(/async function editarMarcador[\s\S]*?\n\}\n/);
    const usanElHelper = /cuantizarAlFrame\(/.test(cuerpoMarcar) &&
                         !!me && /cuantizarAlFrame\(/.test(me[0]);
    if (!usanElHelper) {
      mal("`marcar` y `editarMarcador` no comparten el cuantizador",
          "`createMoveMarkerAction` NO cuantiza: sin esto vuelven los marcadores subframe por el verbo nuevo");
    }
    const leeTimebase = /sequence\.getTimebase\(\)/.test(cuerpo);
    /* La via es aritmetica entera sobre ticks: `alignToNearestFrame` contesta
     * "Illegal Parameter type", ya medido en `cortar`. */
    const redondea = /Math\.round\(Number\(tick\.ticks\) \/ tb\) \* tb/.test(cuerpo);
    const informa = /\$\{cuantizado\}/.test(cuerpo);
    const tiempoReal = /en \$\{segundosReales\}s/.test(cuerpo) &&
                       /segundos: segundosReales/.test(cuerpo);
    /*
     * Y QUE EL ALINEADO SE APLIQUE, que era el agujero: los otros cuatro miran
     * que el frame se CALCULE. Sin `tick = alineado` el marcador queda subframe,
     * `segundos` informa el tick sin cuantizar, y el resumen igual dice
     * "cuantizado al frame: se pidio X y quedo en Y" —porque `cuantizado` se
     * arma con `despuesSeg`, que existe igual—. Miente de las dos puntas y los
     * cuatro chequeos viejos pasan.
     */
    const aplica = /tick:\s*alineado/.test(cuerpo);
    if (!leeTimebase) {
      mal("`marcar` no lee el timebase de la secuencia",
        "sin los ticks por frame no hay con que cuantizar, y un marcador subframe no dice donde " +
        "esta el corte: se corre hasta medio cuadro");
    } else if (!redondea) {
      mal("`marcar` no cuantiza el tick al frame por aritmetica entera",
        "`alignToNearestFrame` contesta \"Illegal Parameter type\" en todas sus formas — ya medido " +
        "en `cortar`— asi que la unica via es Math.round(ticks/tpf)*tpf");
    } else if (!informa) {
      mal("`marcar` cuantiza en silencio",
        "mover el marcador sin decirlo es cambiar lo que se pidio sin avisar; el resumen tiene que " +
        "traer cuanto se movio, igual que `cortar`");
    } else if (!aplica) {
      mal("`marcar` calcula el frame alineado y NO lo aplica",
        "falta `tick = alineado`: el marcador queda subframe, `segundos` informa el tick sin\n         " +
        "cuantizar, y el resumen igual dice que lo cuantizo. Vuelven los 121 de 139 subframe.");
    } else if (!tiempoReal) {
      mal("`marcar` informa el tiempo PEDIDO y no el real",
        "es el peor de los tres: el marcador se movio al frame y el resumen dice que quedo donde se " +
        "pidio. Un verbo que informa la intencion en vez del estado es el modo de fallar n1 de CLAUDE.md");
    } else {
      ok("lee el timebase, cuantiza por aritmetica entera, lo informa y devuelve el tiempo REAL");
    }
  }
}

/*
 * Una capa de ajuste NO se escala: el efecto se aplica al área que la capa
 * ocupa, así que bajarla al 50% deja la corrección en un rectángulo en el medio
 * del cuadro. Probado y mirado en un frame el 2026-08-16.
 *
 * `escalaFija` escala una pista entera de una, que es justo lo que hace el flujo
 * del curso, así que tiene que saltearlas — y `clips` tiene que decir cuáles
 * son, porque si no no hay forma de distinguirlas.
 */
const cuerpoEscala = srcComandos.match(/async function escalaFija[\s\S]*?\n\}/);
if (!cuerpoEscala) {
  mal("no se encontró `escalaFija` para revisarlo");
} else if (!/esCapaDeAjuste/.test(cuerpoEscala[0])) {
  mal("`escalaFija` escala también las capas de ajuste",
      "deja la corrección en un rectángulo en el medio del cuadro y el resto sin corregir");
} else if (!/clips\.splice\(i, 1\)/.test(cuerpoEscala[0])) {
  /*
   * NOMBRARLA NO ES SALTEARLA. Antes alcanzaba con que `esCapaDeAjuste` apareciera
   * en el cuerpo, y lo que de verdad la saca de la tanda es el `splice`. Perder el
   * splice y conservar el push —el refactor accidental probable— deja `escalaFija`
   * escalando las capas al 50 Y listándolas en `salteadas`: hace el daño e informa
   * que no lo hizo. Se descubre mirando un frame.
   */
  mal("`escalaFija` detecta la capa de ajuste y NO la saca de la tanda",
      "falta `clips.splice(i, 1)`: la escala igual y encima la informa como salteada");
} else if (!/esCapaDeAjuste: await esCapaDeAjuste/.test(
    (srcComandos.match(/async function clips\([\s\S]*?\n\}/) || [""])[0])) {
  /*
   * ACOTADO AL CUERPO DE `clips`. Antes buscaba en TODO comandos.js, así que si
   * `clips` perdía el campo pero otro verbo tenía la misma línea, el chequeo pasaba
   * verde — y `esCapaDeAjuste` es el único dato con el que se distingue una capa de
   * ajuste desde MCP.
   */
  mal("`clips` no informa cuáles son capas de ajuste",
      "sin ese dato no se las puede distinguir de un clip común desde las herramientas MCP");
} else {
  ok("las capas de ajuste se informan y no se escalan");
}

/* ---------- que el servidor CARGUE ---------- */

titulo("El servidor");

/*
 * `node --check` valida sintaxis y nada más. El 2026-08-16 se agregó una
 * herramienta con `servidor.tool(...)` —la variable es `server` y el método es
 * `registerTool`— y pasó el chequeo, pasó todo este test, y se commiteó: el
 * servidor MCP no habría arrancado. La única prueba real es cargarlo.
 */
try {
  const antes = Object.keys(require.cache).length;
  require("./server/index.js");
  ok("server/index.js carga sin romperse", Object.keys(require.cache).length - antes + " módulos");
} catch (e) {
  mal("server/index.js NO carga", e && e.message ? e.message : String(e));
}

// Y que todas las herramientas se registren de la misma forma: una sola llamada
// distinta basta para que el archivo cargue a medias o no cargue.
const formas = [...srcServidor.matchAll(/^\s*(\w+)\.(registerTool|tool)\(/gm)].map((m) => m[1] + "." + m[2]);
const unicas = [...new Set(formas)];
if (unicas.length > 1) {
  mal("las herramientas se registran de formas distintas", unicas.join(" y "));
} else if (!formas.length) {
  mal("no se encontró ninguna herramienta registrada en el servidor");
} else {
  ok(`las ${formas.length} herramientas usan la misma forma`, unicas[0]);
}

/*
 * LAS INSTRUCTIONS DEL SERVIDOR (2026-10-15) son lo único que le llega al modelo de CUALQUIER
 * instalación sin tocar su CLAUDE.md, y se rompen en silencio de tres formas: si se renombra la
 * sección de USO.md de donde salen, el servidor manda solo el aviso de que no la encontró; si la
 * sección crece, Claude Code corta el FINAL —lo ACUMULADO— sin decir nada; y si el servidor deja de
 * pasarlas, no llega nada. Por eso se mira lo que recibe un CLIENTE en un initialize de verdad, y la
 * guarda se prueba antes contra sus tres mutaciones.
 */
{
  const ins = require("./server/instrucciones.js");
  const uso = fs.existsSync(ins.RUTA_USO) ? fs.readFileSync(ins.RUTA_USO, "utf8") : "";
  const defectos = (texto, recibidas) => {
    const d = [];
    if (!ins.seccionDe(texto, ins.SECCION)) d.push(`USO.md no tiene la sección «${ins.SECCION.slice(3)}»`);
    if (typeof recibidas !== "string" || !recibidas) d.push("el servidor no manda instructions");
    else if (recibidas.length > ins.TOPE_INSTRUCCIONES)
      d.push(`${recibidas.length} caracteres, y Claude Code las corta a ${ins.TOPE_INSTRUCCIONES} por el final`);
    return d;
  };
  const sinSeccion = uso.replace(ins.SECCION, "## Otra cosa");
  // Inflada por encima del tope que rija, no de un número fijo: con 2.400 caracteres de relleno,
  // un tope que siguiera subiendo dejaría pasar la mutación y la guarda quedaría ciega sin avisar.
  const inflada = uso.replace(ins.SECCION, ins.SECCION + "\n\n- " + "relleno ".repeat(Math.ceil(ins.TOPE_INSTRUCCIONES / 8) + 1));
  const ciega = [
    ["sin la sección", defectos(sinSeccion, ins.instruccionesDe(sinSeccion, ins.RUTA_USO))],
    ["con la sección inflada", defectos(inflada, ins.instruccionesDe(inflada, ins.RUTA_USO))],
    ["con un servidor que no las pasa", defectos(uso, undefined)],
  ].filter(([, d]) => !d.length).map(([n]) => n);
  /* El initialize va en otro proceso y con `cwd` en server/, para que el SDK salga de donde lo saca
   * el servidor —en el público, de NODE_PATH—; conectado acá, dejaría handles abiertos en el test. */
  const guion = `
    const { server } = require(${JSON.stringify(path.join(raiz, "server/index.js"))});
    const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
    (async () => {
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      const cliente = new Client({ name: "test.js", version: "0" });
      await cliente.connect(b);
      process.stdout.write(JSON.stringify({ instructions: cliente.getInstructions() ?? null }));
      process.exit(0);
    })().catch((e) => { process.stdout.write(JSON.stringify({ error: String((e && e.message) || e) })); process.exit(0); });`;
  let r;
  try {
    r = JSON.parse(execFileSync(process.execPath, ["-e", guion], { cwd: path.join(raiz, "server"), encoding: "utf8", timeout: 30000 }));
  } catch (e) {
    r = { error: String((e && e.message) || e).split("\n")[0] };
  }
  if (ciega.length) mal("la guarda de las instructions no ve sus propias mutaciones: " + ciega.join(", "));
  else if (r.error) mal("no se pudo hacer un initialize contra el servidor para leer sus instructions", r.error);
  else {
    const d = defectos(uso, r.instructions);
    if (!d.length && r.instructions !== ins.instrucciones()) d.push("lo que recibe un cliente no es lo que sale de USO.md");
    if (d.length) mal("las instructions del servidor: " + d.join("; "));
    else ok(`un cliente recibe las instructions de USO.md: ${r.instructions.length} caracteres (tope ${ins.TOPE_INSTRUCCIONES})`);
  }
}

/*
 * LA SKILL `premiere` ES USO.md (2026-10-15), por symlink: dos textos se desactualizan sin que nada lo
 * vea. Y el archivo real es USO.md, no la skill, porque un editor que guarda REEMPLAZANDO el archivo
 * convierte en copia el symlink que edita: así lo que se edita nunca es el symlink. Se mira que resuelva
 * a USO.md, que USO.md arranque con el frontmatter de una skill y, si esta máquina la tiene instalada,
 * que `~/.claude/skills/premiere` apunte a ESTE repo y no a una copia vieja.
 */
{
  const usoReal = fs.realpathSync(path.join(raiz, "USO.md"));
  const fm = fs.readFileSync(usoReal, "utf8").match(/^---\n([\s\S]*?)\n---\n/);
  const entradas = fm ? fm[1].split(/\n(?=\S)/) : [];
  const campo = (nombre) => (entradas.find((e) => e.startsWith(nombre + ":")) || "")
    .slice(nombre.length + 1).replace(/^\s*[>|]?\s*/, "").replace(/^"|"$/g, "").replace(/\s+/g, " ").trim();
  const skill = path.join(raiz, "skills/premiere/SKILL.md");
  let esLink = false, real = null;
  try { esLink = fs.lstatSync(skill).isSymbolicLink(); real = fs.realpathSync(skill); } catch (e) { /* falta: lo dice abajo */ }
  if (!real) mal("falta la skill `premiere` en skills/premiere/", "es USO.md por symlink: `mkdir -p skills/premiere && ln -s ../../USO.md skills/premiere/SKILL.md`");
  else if (!esLink || real !== usoReal) mal("el archivo de la skill `premiere` no es un symlink a USO.md", "una copia se desactualiza sin aviso: `ln -sf ../../USO.md skills/premiere/SKILL.md`");
  else if (campo("name") !== "premiere" || !campo("description")) mal("USO.md no arranca con el frontmatter de la skill: `name: premiere` y una `description`");
  else if (campo("description").length > 1536)
    mal(`la description de la skill tiene ${campo("description").length} caracteres`, "Claude Code la corta a 1.536 en la lista de skills");
  else ok("la skill `premiere` es USO.md, por symlink, con su frontmatter", campo("description").length + " caracteres de description");

  const instalada = path.join(os.homedir(), ".claude/skills/premiere");
  let hay = false, destino = null, carpeta = null;
  try { hay = !!fs.lstatSync(instalada); destino = fs.realpathSync(instalada); } catch (e) { /* no está, o apunta a la nada */ }
  try { carpeta = fs.realpathSync(path.join(raiz, "skills/premiere")); } catch (e) { /* ya lo dijo el chequeo de arriba */ }
  if (!hay) ok("la skill `premiere` no está instalada en esta máquina", "se instala con un symlink: ver el README");
  else if (!destino) mal("~/.claude/skills/premiere apunta a algo que no existe", "¿se movió el repo? Rehacé el symlink: ver el README");
  else if (destino !== carpeta) mal("~/.claude/skills/premiere no apunta a este repo", "apunta a " + destino + ": se carga eso y no este USO.md");
  else ok("~/.claude/skills/premiere apunta a este repo");
}

/*
 * Los fps de la secuencia salen de los TICKS POR FRAME, no de un número de
 * cuadros suelto, y el valor tiene que derivarse de TICKS_POR_SEGUNDO.
 *
 * Hardcodear 10160640000 andaría sólo para 25fps y fallaría en silencio para
 * cualquier otro, que es el modo de fallar nº3: medir un caso y generalizar.
 */
const cuerpoPoner = srcComandos.match(/async function ponerAjustes[\s\S]*?\n\}/);
if (!cuerpoPoner) {
  mal("no se encontró `ponerAjustes` para revisarlo");
} else if (!/TICKS_POR_SEGUNDO\s*\/\s*fps/.test(cuerpoPoner[0])) {
  mal("`ponerAjustes` no deriva los ticks por frame de TICKS_POR_SEGUNDO / fps",
      "un valor hardcodeado anda para 25fps y falla callado para cualquier otro");
} else if (!/const ahora = await leerAjustes\(sequence\)[\s\S]*?ahora\.fps/.test(cuerpoPoner[0])) {
  mal("`ponerAjustes` no releé los fps para saber si la escritura entró",
      "esta API acepta escrituras que no aplica: que la llamada no tire no prueba nada");
} else {
  ok("`ponerAjustes` deriva los fps de los ticks y verifica releyendo");
}

/*
 * `leerAjustes` tiene que leer los fps de `.value`, que es donde están: el getter
 * devuelve CUADROS POR SEGUNDO, no ticks. Buscar `.ticks` primero —por analogía
 * con el resto de la API— daba null, y el verbo informaba "nullfps" como si el
 * getter estuviera roto. De ahí salió además el orden de las formas del setter.
 */
const cuerpoLeer = srcComandos.match(/async function leerAjustes[\s\S]*?\n\}/);
if (!cuerpoLeer) {
  mal("no se encontró `leerAjustes` para revisarlo");
} else if (!/crudoFrameRate/.test(cuerpoLeer[0]) || !/fr\.value === "number"/.test(cuerpoLeer[0])) {
  mal("`leerAjustes` no lee los fps de `.value` del getter",
      "getVideoFrameRate() devuelve {value: fps}, no ticks: buscar .ticks da null y parece que el getter falla");
} else {
  ok("`leerAjustes` lee los fps de `.value` y guarda el objeto crudo");
}

/*
 * Y el orden de las formas del setter: las que hablan en CUADROS van antes que
 * las de ticks. No es cosmético — es lo que el getter devuelve. Probando ticks
 * primero, el TickTime contestó "Invalid parameter" y las otras "Illegal
 * Parameter type", y de ahí se concluyó mal que el valor estaba equivocado.
 */
if (cuerpoPoner) {
  const iValue = cuerpoPoner[0].indexOf("objeto {value: fps}");
  const iTick = cuerpoPoner[0].indexOf("TickTime de ticks por frame");
  if (iValue === -1 || iTick === -1) {
    mal("`ponerAjustes` no enumera las formas esperadas del frame rate");
  } else if (iValue > iTick) {
    mal("`ponerAjustes` prueba los ticks antes que los cuadros",
        "el getter habla en fps: probar ticks primero fue lo que hizo concluir mal");
  } else {
    ok("`ponerAjustes` prueba primero las formas en cuadros, después las de ticks");
  }
}

/*
 * `armarSecuencia` tiene que aplicar tamaño y fps con la secuencia VACÍA.
 *
 * Si se aplicaran después de pegar los fragmentos, bajar de 50 a 25fps duplica el
 * largo del frame y los cortes que caían en un frame impar quedan ENTRE frames —
 * que es el bug de los huecos de un frame que ya se pagó en el M1.
 */
const cuerpoArmar = srcComandos.match(/async function armarSecuencia[\s\S]*?\n\}/);
if (!cuerpoArmar) {
  mal("no se encontró `armarSecuencia` para revisarlo");
} else {
  const iVaciar = cuerpoArmar[0].indexOf("vaciarSecuencia(project, nueva)");
  const iPoner = cuerpoArmar[0].indexOf("ponerAjustes(project, nueva");
  // El ancla del pegado es `createOverwriteItemAction`, NO un `for` sobre
  // fragmentos: hay dos bucles así antes —validar y resolver los medios— y
  // anclar ahí daba una falla donde el orden estaba bien.
  const iPegar = cuerpoArmar[0].indexOf("createOverwriteItemAction");
  if (iPoner === -1) {
    mal("`armarSecuencia` no aplica los ajustes pedidos", "la secuencia sale con los del material y nadie lo dice");
  } else if (!(iVaciar !== -1 && iVaciar < iPoner)) {
    mal("`armarSecuencia` ajusta antes de vaciar la secuencia");
  } else if (!(iPegar !== -1 && iPoner < iPegar)) {
    mal("`armarSecuencia` ajusta los fps DESPUÉS de pegar los fragmentos",
        "cambiar los fps con clips puestos deja cortes entre frames");
  } else {
    ok("`armarSecuencia` aplica tamaño y fps con la secuencia todavía vacía");
  }
}

/*
 * Y que los tres parámetros nuevos estén expuestos en las DOS herramientas: un
 * parámetro que sólo vive en el verbo es invisible desde MCP, que es lo que ya
 * pasó con `fijar` y con `renombrar`.
 */
for (const [tool, params] of [["premiere_resolucion", ["ancho", "alto", "fps"]], ["premiere_armar_secuencia", ["ancho", "alto", "fps"]]]) {
  const bloque = srcServidor.match(new RegExp('"' + tool + '"[\\s\\S]*?\\n\\);'));
  if (!bloque) { mal(`no se encontró la herramienta ${tool}`); continue; }
  const faltan = params.filter((p) => !new RegExp("^\\s*" + p + ":", "m").test(bloque[0]));
  if (faltan.length) mal(`${tool} no expone ${faltan.join(", ")}`, "desde MCP no se puede pedir");
  else ok(`${tool} expone ${params.join(", ")}`);
}

/*
 * `moverABin` tiene que mandar TODOS los movimientos en una sola transacción.
 *
 * Una transacción por medio es una ráfaga, y está medido que 18 a 200ms tiran
 * Premiere con SIGSEGV. Ordenar los medios de una jornada son decenas de
 * movimientos, o sea exactamente el patrón que ya costó una edición real. Se
 * chequea que el bucle sobre los pendientes esté ADENTRO del executeTransaction,
 * y no al revés.
 */
const cuerpoMover = srcComandos.match(/async function moverABin[\s\S]*?\n\}/);
if (!cuerpoMover) {
  mal("no se encontró `moverABin` para revisarlo");
} else {
  const iTx = cuerpoMover[0].indexOf("transaccion(project, (a) => {\n          for (const it of restantes)");
  if (iTx === -1) {
    mal("`moverABin` no mete el bucle de movimientos adentro de una sola transacción",
        "una transacción por medio es la ráfaga que tira Premiere con SIGSEGV");
  } else if (/new Set\(\(\(await hijosDe\(carpeta\)\)/.test(cuerpoMover[0]) || /final\.has\(String\(it\.name\)\)/.test(cuerpoMover[0])) {
    mal("`moverABin` verifica con un Set de nombres",
        "Premiere deja importar el mismo archivo muchas veces: cuatro items llamados igual entran como uno y el verbo informa 4 de 4 movidos habiendo quedado uno afuera");
  } else if (!/transacciones\+\+/.test(cuerpoMover[0])) {
    mal("`moverABin` no cuenta las transacciones que corrieron",
        "hay que poder decir cuántos Cmd+Z hacen falta");
  } else {
    ok("`moverABin` manda todos los movimientos en una sola transacción");
  }
}

/*
 * `bins` decía «movidos 3 de 3» con dos que ya estaban en el bin (2026-11-19): `movidos` es lo que QUEDÓ
 * adentro, y el resumen lo contaba como lo que se movió.
 */
{
  const sinCom = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const mov = cuerpoMover ? sinCom(cuerpoMover[0]) : "";
  const iBins = srcComandos.indexOf("async function bins(");
  const cuerpoBins = iBins === -1 ? "" : sinCom(srcComandos.slice(iBins, srcComandos.indexOf("\nasync function ", iBins + 10)));
  if (!/yaAdentro\s*:\s*items\.length\s*-\s*pendientes\.length/.test(mov)) {
    mal("`moverABin` no dice cuántos de los pedidos ya estaban en el bin (`yaAdentro`)",
        "sin eso `bins` cuenta como movidos los que no tocó");
  } else if (!/resultado\.movidos\.length\s*-\s*\(resultado\.yaAdentro/.test(cuerpoBins)) {
    mal("el resumen de `bins` no descuenta los que ya estaban adentro",
        "dice «movidos 3 de 3» habiendo movido uno");
  } else {
    ok("`bins` descuenta de los movidos los que ya estaban en el bin, y dice cuántos eran");
  }
}

/*
 * Las acciones de bins se CREAN adentro de `lockedAccess`, no afuera.
 *
 * Creándolas afuera, `createBinAction` y `createMoveItemAction` contestan
 * "Requires locked access" — medido el 2026-08-17. El mensaje suena a un problema
 * de permisos del proyecto y no a lo que es: la fábrica de la acción necesita el
 * lock tomado. Se chequea que la llamada a la fábrica quede DESPUÉS de abrir el
 * executeTransaction, en las dos funciones.
 */
for (const fn of ["asegurarBin", "moverABin"]) {
  const cuerpo = srcComandos.match(new RegExp("async function " + fn + "[\\s\\S]*?\\n\\}"));
  if (!cuerpo) { mal(`no se encontró \`${fn}\` para revisarlo`); continue; }
  /*
   * SE COMPARA LA POSICION, no se buscan literales.
   *
   * La version vieja exigia el literal `if (!accion)` para detectar el caso malo, y esa
   * cadena aparece CERO veces en comandos.js: `fuera` era siempre false. Y `dentro` solo
   * pedia `const accion = ` pegado al `executeTransaction`, que sigue estando cuando la
   * fabrica se sube afuera del lock. Verificado por mutacion el 2026-09-10: subiendo la
   * llamada y dejando `const accion = accionYa;` adentro, test.js daba "ok".
   *
   * La propiedad que importa es una sola: NINGUNA invocacion de la fabrica puede quedar
   * antes de `project.lockedAccess`. En `moverABin` hay que saltear la DEFINICION de
   * `accionDe`, que es un arrow y va antes del lock a proposito.
   */
  const limpio = cuerpo[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const iLock = limpio.indexOf("project.lockedAccess");
  const nombreFab = fn === "asegurarBin" ? "fn" : "accionDe";
  const patron = new RegExp("\\b" + nombreFab + "\\(", "g");
  /* Se saltea la DEFINICION —`const accionDe = (…) =>`— y no cualquier asignacion:
     `const accion = fn()` SI es una invocacion, y el filtro ingenuo la descartaba. */
  const invocaciones = [...limpio.matchAll(patron)].filter((m) =>
    !new RegExp("const\\s+" + nombreFab + "\\s*=\\s*$")
      .test(limpio.slice(Math.max(0, m.index - 30), m.index)));
  const fuera = iLock === -1 || invocaciones.some((m) => m.index < iLock);
  const dentro = invocaciones.length > 0 && !fuera;
  if (fuera || !dentro) {
    mal(`\`${fn}\` crea la acción FUERA de lockedAccess`,
        "createBinAction y createMoveItemAction contestan \"Requires locked access\" si la fábrica se llama sin el lock");
  } else {
    ok(`\`${fn}\` crea sus acciones adentro de lockedAccess`);
  }
}

/*
 * `armarSecuencia` y `colocarLote` tienen que DEVOLVER los in/out de los medios que tocaron, A COMO
 * ESTABAN.
 *
 * `createSetInOutPointsAction` escribe en el ProjectItem, que es de todo el
 * proyecto y no de ese corte, así que sin devolverlos cada medio queda recortado
 * en el panel para siempre y cualquier secuencia que se cree después desde él
 * arranca en el in-point viejo. Es el daño que ya pagó `cortar`; `armarSecuencia`
 * lo tenía igual y nadie lo había mirado.
 *
 * Y LIMPIARLOS NO ES DEVOLVERLOS (2026-09-24): una imagen fija limpiada queda con el generador entero
 * —doce horas, medido en el proyecto de prueba— y el próximo overwrite de ese medio pisa la pista.
 * Se leen ANTES de tocarlos, en la caché, y `devolverInOut` los repone en UNA transacción —una por
 * medio es la ráfaga que tira Premiere— y los RELEE. Y se leen CON el tipo de medio: sin argumento
 * `getInPoint` no lee, y la primera versión del arreglo limpió igual los dos medios de la prueba en
 * vivo. Se mira por posición y sin comentarios.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const leer = sinCom(cuerpoDeFuncion(srcComandos, "async function leerInOut("));
  const dev = sinCom(cuerpoDeFuncion(srcComandos, "async function devolverInOut("));
  const leeAntes = /cache\[nombre\] = \{[^}]*inOutPrevio: await leerInOut\(clipItem\)/;
  const tx = dev.indexOf("transaccion(");
  const verbos = [["armarSecuencia", "async function armarSecuencia("], ["colocarLote", "async function colocarLote("]]
    .map(([n, firma]) => [n, sinCom(cuerpoDeFuncion(srcComandos, firma))]);
  const sinLeer = verbos.filter(([, c]) => !leeAntes.test(c)).map(([n]) => n);
  const sinDevolver = verbos.filter(([, c]) => !/\bdevolverInOut\(project,/.test(c) || /createClearInOutPointsAction/.test(c)).map(([n]) => n);
  if (!leer || !/await clipItem\.getInPoint\(tipo\)/.test(leer) || !/await clipItem\.getOutPoint\(tipo\)/.test(leer) || /lockedAccess/.test(leer)) {
    mal("`leerInOut` no lee los in/out AWAITED, con el tipo de medio y fuera del lock",
        "sin argumento NO leen (medido en vivo: los dos medios dieron null y el still volvió a las doce horas), y adentro del lock devuelven una Promise");
  } else if (!/MediaType/.test(leer) || !/\bVIDEO\b/.test(leer)) {
    mal("`leerInOut` no prueba los tipos de medio de `Constants.MediaType`", "la forma que lee un still es con MediaType.VIDEO");
  } else if (!dev || tx === -1 || dev.indexOf("transaccion(", tx + 1) !== -1 ||
             !/transaccion\(project, \(a\) => \{\s*for \(const t of tocados\)/.test(dev)) {
    mal("`devolverInOut` no los devuelve en UNA transacción", "una por medio es la ráfaga que tira Premiere con SIGSEGV");
  } else if (!/createSetInOutPointsAction\(t\.inOutPrevio\.entrada, t\.inOutPrevio\.salida\)/.test(dev) ||
             !/:\s*t\.clipItem\.createClearInOutPointsAction\(\)/.test(dev)) {
    mal("`devolverInOut` no repone lo que había", "limpiar un still lo deja con el generador entero: doce horas");
  } else if (dev.indexOf("leerInOut(t.clipItem)") < tx) {
    mal("`devolverInOut` no RELEE los medios después de la transacción", "que la transacción diga true no prueba que el medio quedó como estaba");
  } else if (sinLeer.length) {
    mal("no se leen los in/out ANTES de tocar el medio en: " + sinLeer.join(", "), "sin eso no hay qué devolver, y queda limpiar");
  } else if (sinDevolver.length) {
    mal("no se devuelven con `devolverInOut` (o se limpian a mano) en: " + sinDevolver.join(", "), "un still limpiado queda con el generador entero");
  } else if (!/textoInOut\(inOut\)/.test(verbos[0][1]) || !/textoInOut\(inOut\)/.test(verbos[1][1])) {
    mal("`armarSecuencia` o `colocarLote` no informan cómo quedaron los in/out");
  } else {
    ok("`armarSecuencia` y `colocarLote` leen los in/out antes de tocar cada medio y los devuelven en una transacción, releídos");
  }
}

/*
 * TODA lectura de los in/out de un MEDIO pasa por `leerInOut` (2026-09-24). Sin argumento, `getInPoint`
 * no lee: la cola de `cortar` lo hacía así, caía siempre a limpiar, y un still cortado quedaba con el
 * generador entero —doce horas, medido en vivo—. Y `inOutMedio`, que los ESCRIBE, elige el medio por
 * el nombre EXACTO y único, valida el rango y RELEE. Sobre el código sin comentarios.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const cuerpoLeer = cuerpoDeFuncion(srcComandos, "async function leerInOut(") || "";
  const resto = sinCom(srcComandos.replace(cuerpoLeer, ""));
  const directas = (resto.match(/clipItem\.get(?:In|Out)Point\(/g) || []).length;
  const io = sinCom(cuerpoDeFuncion(srcComandos, "async function inOutMedio("));
  const tx = io.indexOf("transaccion(");
  if (directas) {
    mal(`hay ${directas} lectura(s) de los in/out de un medio por fuera de \`leerInOut\``,
        "sin argumento no leen, y el que cae a limpiar deja un still en doce horas");
  } else if (!io) {
    mal("no está `inOutMedio`, el verbo que cura un still envenenado");
  } else if (!/igualN\(n, params\.medio\)/.test(io) || !/iguales\.length !== 1/.test(io)) {
    mal("`inOutMedio` no elige el medio por el nombre EXACTO y único", "escribe: con el primero que contiene el nombre toca el que no era");
  } else if (!/params\.salida > params\.entrada/.test(io)) {
    mal("`inOutMedio` no valida que la salida sea mayor que la entrada");
  } else if (tx === -1 || io.indexOf("leerInOut(clipItem)", tx) === -1 || !/\bentro\b/.test(io.slice(tx))) {
    mal("`inOutMedio` no RELEE después de escribir, o no dice si entró", "que la transacción diga true no prueba que el medio quedó así");
  } else {
    ok("los in/out de un medio se leen solo con `leerInOut`, y `inOutMedio` escribe por nombre exacto y relee");
  }
}

/*
 * LA ENTRADA QUE PREMIERE BAJA AL PEGAR (2026-10-29, un reporte de uso). Un ProRes de 59,94 con la entrada del medio
 * en 0,5976, 3,2642 y 0,005 entró en una secuencia de 30 con 0,567, 3,233 y 0 —el piso de la grilla de la
 * SECUENCIA—, y `insertar` decía `entro: true` sin más. Las dos funciones se EJECUTAN con esos números y con
 * los que NO son esto: un PNG entra con 3600 con el medio en 0, sin marca es el centinela, y bajar un cuadro
 * entero o subir no es la firma del piso. Y `insertar` e `inOutMedio` las usan, por posición y sin comentarios:
 * sobre el clip PUESTO —el de audio si el medio no tiene video— y con la grilla de la secuencia.
 */
titulo("`insertar` dice cuándo Premiere bajó la entrada del medio a la grilla de la secuencia");
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const fuentes = ["function entradaBajadaDe(", "function fueraDeGrillaDe(", "function largoCambiadoDe(", "function ticksAlCuadro(",
    "function enCuadros("].map((f) => cuerpoDeFuncion(srcComandos, f));
  const T = 254016000000, Q30 = T / 30, Q2997 = 8475667200, Q25 = T / 25, Q23976 = 10594584000;
  const k = (s) => Math.round(s * T), piso = (x, q) => Math.floor(x / q) * q;
  let r = null;
  if (!fuentes.some((f) => !f)) {
    try {
      const ctx = { TICKS_POR_SEGUNDO: T };
      require("vm").runInNewContext(fuentes.join("\n") + "\nthis.b = entradaBajadaDe; this.g = fueraDeGrillaDe; this.l = largoCambiadoDe;", ctx);
      r = {
        a: ctx.b(k(0.5976), piso(k(0.5976), Q30), Q30), b: ctx.b(k(3.2642), piso(k(3.2642), Q30), Q30),
        c: ctx.b(k(0.005), 0, Q30), png: ctx.b(0, k(3600), Q30), igual: ctx.b(k(0.6), k(0.6), Q30),
        sinMarca: ctx.b(-400000 * T, 0, Q30), unCuadro: ctx.b(k(1), k(1) - Q30, Q30), subio: ctx.b(k(1), k(1) + 1000, Q30),
        sinTpf: ctx.b(k(0.5976), piso(k(0.5976), Q30), null),
        g30: ctx.g(k(0.5976), Q30), gEnGrilla: ctx.g(k(0.6), Q30), g2997: ctx.g(k(0.6), Q2997),
        // El subclip medido: 2 s de un 25p en una de 23,976 quedaron en 47 cuadros.
        lSub: ctx.l(k(2), 47 * Q23976, Q23976), lIgual: ctx.l(k(2), k(2), Q25),
        lMas: ctx.l(k(2), k(2) + Q25 / 2, Q25), lUnCuadro: ctx.l(k(2), k(2) - Q25, Q25)
      };
    } catch (e) { r = { error: String(e.message || e) }; }
  }
  const ins = sinCom(cuerpoDeFuncion(srcComandos, "async function insertar("));
  const io = sinCom(cuerpoDeFuncion(srcComandos, "async function inOutMedio("));
  const iOver = ins.indexOf("createOverwriteItemAction(");
  const iBaj = ins.indexOf("entradaBajadaDe(");
  if (!r) {
    mal("faltan `entradaBajadaDe`, `fueraDeGrillaDe`, `ticksAlCuadro` o `enCuadros`");
  } else if (r.error) {
    mal("no se pudieron ejecutar `entradaBajadaDe` y `fueraDeGrillaDe`", r.error);
  } else if (!r.a || r.a.quedo !== 0.5667 || r.a.cercana !== 0.6 || r.a.cuadros !== 0.928 ||
             !r.b || r.b.quedo !== 3.2333 || r.b.cercana !== 3.2667 || !r.c || r.c.quedo !== 0 || r.c.cercana !== 0) {
    mal("`entradaBajadaDe` no reconoce los tres casos del reporte, o sugiere otro cuadro que el más cercano",
      JSON.stringify({ a: r.a, b: r.b, c: r.c }) + " · se esperaba 0,5667 → 0,6, 3,2333 → 3,2667 y 0 → 0");
  } else if (r.png || r.igual || r.sinMarca || r.unCuadro || r.subio || r.sinTpf) {
    mal("`entradaBajadaDe` avisa algo que no es el piso de la grilla",
      JSON.stringify({ png: r.png, igual: r.igual, sinMarca: r.sinMarca, unCuadro: r.unCuadro, subio: r.subio, sinTpf: r.sinTpf }) +
      " · un PNG entra con 3600 con el medio en 0: avisarlo es un OJO falso en cada still");
  } else if (!r.g30 || r.g30.alInsertar !== 0.5667 || r.g30.cercana !== 0.6 || r.gEnGrilla ||
             !r.g2997 || r.g2997.alInsertar !== 0.5672 || r.g2997.cercana !== 0.6006) {
    mal("`fueraDeGrillaDe` no predice bien dónde entra una entrada fuera de la grilla",
      JSON.stringify({ g30: r.g30, gEnGrilla: r.gEnGrilla, g2997: r.g2997 }));
  } else if (!r.lSub || r.lSub.quedo !== 1.9603 || r.lSub.cuadros !== -0.952 || r.lIgual || r.lUnCuadro ||
             !r.lMas || r.lMas.cuadros !== 0.5) {
    mal("`largoCambiadoDe` no reconoce un largo distinto en menos de un cuadro, o avisa uno que no",
      JSON.stringify({ lSub: r.lSub, lIgual: r.lIgual, lMas: r.lMas, lUnCuadro: r.lUnCuadro }) +
      " · el subclip de 2 s quedó en 1,9603: 0,952 de cuadro menos");
  } else if (!ins || iOver === -1 || !/leerInOut\(\s*ci\s*\)/.test(ins) || !/tpfIns\s*=\s*Number\(await sequence\.getTimebase\(\)\)/.test(ins)) {
    mal("`insertar` no lee la entrada del MEDIO y la grilla de la secuencia", "sin eso no hay con qué comparar el clip puesto");
  } else if (iBaj === -1 || iBaj < iOver || !/ticksDe\(clipPuesto\)/.test(ins) || !/entradaBajadaDe\([^;]*\bt\.i,\s*tpfIns\)/.test(ins) ||
             !/largoCambiadoDe\([^;]*t\.e - t\.s,\s*tpfIns\)/.test(ins)) {
    mal("`insertar` no compara la entrada y el largo del clip PUESTO, después de pegar", "la del medio sola dice lo que se pidió, no lo que quedó");
  } else if (!/clipPuesto = items\[i\]/.test(ins) || !/clipPuesto = itemsA\[i\]/.test(ins)) {
    mal("`insertar` no toma el clip puesto en video Y en audio", "un medio sin video no pone nada en V: su clip es el de la pista de audio");
  } else if (!/\(entradaBajada\s*\?/.test(ins) || !/entradaBajada: entradaBajada/.test(ins) ||
             !/\(largoCambiado\s*\?/.test(ins) || !/largoCambiado: largoCambiado/.test(ins)) {
    mal("`insertar` calcula la entrada bajada o el largo cambiado y no lo dice", "un dato que está en una variable y no en la respuesta no está");
  } else if (!/fueraDeGrillaDe\(/.test(io) || !/\(fueraDeGrilla \?/.test(io)) {
    mal("`inOutMedio` no avisa una entrada fuera de la grilla de la secuencia activa");
  } else {
    ok("`insertar` dice la entrada que Premiere bajó a la grilla y el largo que cambió, sin avisar un PNG ni un sin marca; `inOutMedio` lo anticipa");
  }
}

/*
 * `leerInOut` NO SE QUEDA CON EL CENTINELA si otra forma trae marcas (2026-11-02). En un WAV, `getInPoint(VIDEO)`
 * da −400000 s aunque el medio tenga 0,517–2,517 puestos, y ganaba la primera forma con ticks: `in_out_medio` decía
 * «NO quedó como se pidió» sobre uno que había quedado. Se EJECUTA contra medios de mentira: un WAV con marcas
 * (VIDEO da el centinela, AUDIO las marcas), un video con marcas —se lee con VIDEO y no se pregunta más—, uno sin
 * marca —vuelve el centinela de VIDEO, lo de siempre— y uno donde VIDEO tira.
 */
titulo("`leerInOut` lee las marcas de un medio sin video, no el centinela de VIDEO");
{
  const fuente = cuerpoDeFuncion(srcComandos, "async function leerInOut(");
  let c = null, error = null;
  if (fuente) {
    try {
      c = JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", `
    const vm = require("vm"), T = 254016000000, SENT = -400000 * T;
    const M = { VIDEO: { n: "VIDEO" }, ANY: { n: "ANY" }, AUDIO: { n: "AUDIO" } };
    const medio = (porTipo) => {
      const llamadas = [];
      const leer = (cual) => async (tipo) => {
        const n = tipo ? tipo.n : "sin";
        llamadas.push(n);
        const v = porTipo[n];
        if (v === "tira") throw new Error("Illegal Parameter type");
        return v === undefined ? undefined : { ticks: String(v[cual]) };
      };
      return { item: { getInPoint: leer(0), getOutPoint: leer(1) }, llamadas };
    };
    const ctx = { ppro: { Constants: { MediaType: M } }, TICKS_POR_SEGUNDO: T };
    vm.runInNewContext(${JSON.stringify(fuente || "")} + "\\nthis.f = leerInOut;", ctx);
    const marcas = [0.517 * T, 2.517 * T], sent = [SENT, SENT];
    const p = async (m) => { const x = await ctx.f(m.item); return x && { e: Number(x.entrada.ticks) / T, via: x.via, llamadas: m.llamadas.length }; };
    (async () => console.log(JSON.stringify({
      wav: await p(medio({ VIDEO: sent, ANY: sent, AUDIO: marcas, sin: sent })),
      video: await p(medio({ VIDEO: [1.02 * T, 3.02 * T], ANY: [1.02 * T, 3.02 * T], AUDIO: [1.02 * T, 3.02 * T] })),
      sinMarca: await p(medio({ VIDEO: sent, ANY: sent, AUDIO: sent, sin: sent })),
      tira: await p(medio({ VIDEO: "tira", ANY: marcas }))
    })))();`], { encoding: "utf8" }));
    } catch (e) { error = String(e.message || e).slice(0, 300); }
  }
  if (!fuente) {
    mal("no está `leerInOut`");
  } else if (!c) {
    mal("no se pudo ejecutar `leerInOut` contra los medios de mentira", error);
  } else if (!c.wav || c.wav.via !== "AUDIO" || Math.abs(c.wav.e - 0.517) > 1e-9) {
    mal("`leerInOut` lee un WAV con marcas como SIN MARCA", JSON.stringify(c.wav) +
      " · `getInPoint(VIDEO)` da el centinela en un medio sin video: `in_out_medio` decía que no había entrado");
  } else if (!c.video || c.video.via !== "VIDEO" || c.video.llamadas !== 2) {
    mal("`leerInOut` no lee un video con marcas por VIDEO y de una", JSON.stringify(c.video));
  } else if (!c.sinMarca || c.sinMarca.via !== "VIDEO" || c.sinMarca.e !== -400000) {
    mal("`leerInOut` con un medio sin marca no devuelve el centinela de VIDEO, como siempre", JSON.stringify(c.sinMarca));
  } else if (!c.tira || c.tira.via !== "ANY") {
    mal("`leerInOut` no sigue con la forma siguiente cuando VIDEO tira", JSON.stringify(c.tira));
  } else {
    ok("`leerInOut` lee las marcas de un WAV por AUDIO, un video por VIDEO y de una, y sin marca devuelve el centinela de siempre");
  }
}

/*
 * Las capas se releen AL FINAL, no sólo al ponerlas.
 *
 * `createOverwriteItemAction` PISA: dos capas en la misma pista y la misma
 * posición se comen entre sí, y la segunda deja a la primera truncada. Medido el
 * 2026-08-17 — dos tomas alternativas del mismo beat en V3 a 58,52s dejaron 1,64s
 * de la primera y el verbo informó "3/3 capas", porque cada una se había
 * verificado en el momento de ponerla. `revisar` tampoco lo ve: un clip truncado
 * es legal.
 */
if (cuerpoArmar) {
  /*
   * SE EXIGE EL USO, NO LA MENCION. Antes alcanzaba con que `capasRotas` apareciera
   * en el cuerpo. Conservando la deteccion y perdiendo la resta y el aviso, la
   * variable queda calculada y sin usar: el resumen vuelve a informar "3/3 capas"
   * sobre dos capas que se comieron entre si, y el chequeo sigue verde. Es el caso
   * medido el 2026-08-17 —V3 a 58,52s, 1,64s de la primera— y `revisar` no lo ve,
   * porque un clip truncado es legal: no es hueco, ni solape, ni duracion cero.
   */
  const usaRotas = /capasPuestas\.length - capasRotas\.length/.test(cuerpoArmar[0]);
  /* Desde el 2026-11-16 el aviso dice QUÉ encontró en lugar de suponer que se pisaron, y una capa que perdió
     cuadros por la de al lado —la tolerancia de 0,15 s la dejaba pasar— se cuenta y se nombra. */
  const avisaRotas = /NO SE ENCONTRARON ENTERAS/.test(cuerpoArmar[0]) && /cerca hay: /.test(cuerpoArmar[0]) &&
    /cuadros !== c\.cuadros\) \{\s*capasRecortadas\.push\(/.test(cuerpoArmar[0]) &&
    /capasPuestas\.length - capasRotas\.length - capasRecortadas\.length/.test(cuerpoArmar[0]) && /RECORTADA\(S\)/.test(cuerpoArmar[0]);
  if (!/capasRotas/.test(cuerpoArmar[0])) {
    mal("`armarSecuencia` no relee las capas después de ponerlas todas",
        "dos capas en la misma pista y posición se pisan, y cada una se verifica sola");
  } else if (!/Math\.abs\(t\.hasta - c\.hasta\) < 0\.15/.test(cuerpoArmar[0])) {
    mal("`armarSecuencia` relee las capas pero no chequea que sigan ENTERAS",
        "una capa pisada conserva su arranque y pierde el final");
  } else if (!usaRotas) {
    mal("`armarSecuencia` detecta las capas pisadas y NO las descuenta del conteo",
        "falta `capasPuestas.length - capasRotas.length`: vuelve a informar \"3/3 capas\" sobre dos\n         " +
        "capas que se comieron entre si. Detectar y no usar el resultado es peor que no detectar.");
  } else if (!avisaRotas) {
    mal("`armarSecuencia` descuenta las capas pisadas pero no dice CUALES",
        "un \"2/3\" sin nombrar cual se piso ni por que obliga a buscarlo a mano en el timeline");
  } else {
    ok("`armarSecuencia` relee las capas al final y avisa si se pisaron");
  }
}

/*
 * Y `importar` tiene que REINTENTAR la cuenta: `importFiles` vuelve antes de que
 * los medios estén en el panel, así que una sola lectura da "no entró ninguno"
 * con la importación andando bien.
 */
// El ancla lleva `(params)`: `async function importar` matchea también
// `importarTranscripcion`, y el chequeo daba una falla donde el código estaba bien.
const cuerpoImportar = srcComandos.match(/async function importar\(params\)[\s\S]*?\n\}/);
if (!cuerpoImportar) {
  mal("no se encontró `importar` para revisarlo");
} else if (!/const pedidos = \[\.\.\.new Set\(rutas\.map/.test(cuerpoImportar[0]) || !/const faltan = pedidos\.filter/.test(cuerpoImportar[0])) {
  mal("`importar` decide por el CONTEO en vez de por los archivos pedidos",
      "\"ya estaban\" se informaba como fracaso: rearmando sobre medios ya importados tiraba \"no entró ninguno\" con los dos en su bin");
} else if (/await it\.getItems\(\)/.test(cuerpoImportar[0])) {
  mal("`importar` recorre el proyecto con `getItems()` a secas en vez de `hijosDe`",
      "un bin de createBinAction no contesta getItems() sin castear a FolderItem: el verbo queda CIEGO adentro de los bins");
} else if (!/for \(let intento = 0; intento < \d+ && faltabanAntes\.some/.test(cuerpoImportar[0])) {
  mal("`importar` lee una sola vez",
      "importFiles vuelve antes de que los medios aparezcan en el panel");
} else if (!/faltan\.length === pedidos\.length/.test(cuerpoImportar[0])) {
  mal("`importar` tira error aunque algunos pedidos SÍ estén",
      "sólo es un fallo cuando no está ninguno");
} else if (!/const porImportar = rutas\.filter/.test(cuerpoImportar[0]) || !/importFiles\(porImportar/.test(cuerpoImportar[0])) {
  mal("`importar` le pide a Premiere archivos que ya están en el proyecto",
      "importFiles NO deduplica: crea otro ProjectItem del mismo archivo, y no rompe nada visible así que pasa desapercibido");
} else {
  ok("`importar` decide por archivo, reintenta, y no repide lo que ya está");
}

/*
 * La guarda `secuencia` va en el DESPACHADOR, no verbo por verbo.
 *
 * Casi todos los verbos operan sobre "la activa" y no reciben cuál: en un script
 * eso es una trampa, porque la activa puede cambiar sola si algo falla a mitad.
 * Pasó el 2026-08-17 y tres verbos le escribieron a la secuencia equivocada.
 * Ponerla en cada verbo sería olvidarla justo en el que duele, así que se chequea
 * que esté en `ejecutar` y que RECHACE en vez de cambiar la activa —cambiarla
 * movería la interfaz del usuario sin que lo pida.
 */
const cuerpoEjec = srcComandos.match(/async function ejecutar[\s\S]*?\n\}/);
if (!cuerpoEjec) {
  mal("no se encontró `ejecutar` para revisarlo");
} else if (!/p\.secuencia/.test(cuerpoEjec[0])) {
  mal("el despachador no tiene la guarda `secuencia`",
      "sin ella un script no puede exigir sobre qué secuencia opera, y la activa puede cambiar sola");
} else if (/setActiveSequence/.test(cuerpoEjec[0])) {
  mal("la guarda `secuencia` CAMBIA la secuencia activa en vez de rechazar",
      "mover la interfaz del usuario sin que lo pida es otra sorpresa, no la solución");
} else if (!/No se ejecutó nada/.test(cuerpoEjec[0])) {
  mal("la guarda `secuencia` no deja claro que no se ejecutó nada");
} else {
  ok("el despachador rechaza si la secuencia activa no es la pedida");
}

/*
 * Ninguna llamada a `createOverwriteItemAction` puede pasar -1 como cuarto
 * argumento: ES LA PISTA DE AUDIO, y con -1 el audio cae siempre en A1 y PISA lo
 * que haya, porque el overwrite no solapa sino que borra. Insertando en V3 el
 * audio se comía A1 sin decirlo, y `revisar` no lo ve —a un clip acortado no le
 * queda hueco ni solape—. Se exige el índice explícito aunque sea 0.
 */
/*
 * PARENTESIS BALANCEADOS, no regex. La version vieja usaba `[^)]*?` para los
 * argumentos, y `[^)]` NO puede atravesar el parentesis de cierre de una llamada
 * anidada: `createOverwriteItemAction(item, aTick(...), pista, -1)` le quedaba
 * INVISIBLE. Verificado por mutacion el 2026-09-10: con el -1 puesto a mano en
 * `insertar`, test.js contestaba "ok ninguna llamada manda el audio a A1 con -1"
 * y "todo ok".
 *
 * O sea que la guarda protegia el unico sitio SIN anidados —`cortar`— y dejaba
 * libres `insertar` y `armarSecuencia`, que es donde CLAUDE.md registro que los
 * quince audios de las capas se comieron 2,4s de A1 cada uno. La guarda contra el
 * error imaginado dejando pasar el real, otra vez.
 */
{
  /* Argumentos de nivel superior de cada llamada, respetando anidados. */
  function argsDe(src, fn) {
    const out = [];
    let i = 0;
    while ((i = src.indexOf(fn + "(", i)) !== -1) {
      let j = i + fn.length + 1, prof = 1, arg = "", args = [];
      while (j < src.length && prof > 0) {
        const ch = src[j];
        if (ch === "(") prof++;
        else if (ch === ")") { prof--; if (!prof) break; }
        if (prof === 1 && ch === ",") { args.push(arg.trim()); arg = ""; }
        else arg += ch;
        j++;
      }
      args.push(arg.trim());
      out.push({ args: args, en: i });
      i = j;
    }
    return out;
  }
  const llamadas = argsDe(srcComandos, "createOverwriteItemAction");
  const malas = llamadas.filter((c) => /^-\s*1$/.test(c.args[3] || ""));
  if (!llamadas.length) {
    mal("no encuentro ninguna llamada a createOverwriteItemAction",
        "el lector de argumentos no esta viendo nada: el chequeo no cubre nada.");
  } else if (malas.length) {
    mal(`${malas.length} de ${llamadas.length} llamada(s) a createOverwriteItemAction pasan -1 como pista de audio`,
        "el audio cae en A1 y pisa lo que haya; poné el índice explícito");
  } else {
    ok(`ninguna de las ${llamadas.length} llamadas manda el audio a A1 con -1`);
  }
}

/*
 * `ubicarClip` NO puede pedir el nombre de todos los items en cada llamada.
 *
 * Lo llaman `editar`, `cortar`, `borrar` y `motion`, y un armado de 138 planos hace tres
 * `editar` por plano. Pidiendo `getName()` por cada item de cada pista, eso daba ~296
 * llamadas a la API por edición y más de 120.000 por tanda — el patrón que este repo tiene
 * medido como causa de crash con el proyecto real abierto.
 *
 * Dos cosas: si vino `pista`, las demás se saltean (ninguna puede matchear), y el nombre se
 * pide sólo cuando hace falta. Verificado reintroduciendo el bug.
 */
{
  const desde = srcComandos.indexOf("async function ubicarClip");
  const cuerpo = srcComandos.slice(desde, srcComandos.indexOf("\n/** La velocidad", desde));
  const salta = /if \(etiquetaPedida && etiquetaPedida !== etiqueta\) continue;/.test(cuerpo);
  // en el bucle de BÚSQUEDA el getName tiene que estar condicionado, no suelto
  const busqueda = cuerpo.slice(0, cuerpo.indexOf("Recién acá se paga"));
  const suelto = /^\s*const nombre = String\(await items\[i\]\.getName\(\)\);\s*$/m.test(busqueda);
  if (!salta) {
    mal("`ubicarClip` no saltea las pistas que no pueden matchear",
      "con `pista` dada recorre todas y pide getName de cada item: miles de llamadas por tanda");
  } else if (suelto) {
    mal("`ubicarClip` pide getName() de todos los items del camino",
      "sólo hace falta para comparar por nombre o para el item encontrado");
  } else {
    ok("`ubicarClip` saltea pistas imposibles y no pide el nombre de todos los items");
  }
}

/*
 * Las comparaciones de NOMBRE tienen que normalizar Unicode.
 *
 * macOS entrega los nombres de archivo en NFD y Premiere en NFC: "á" es "a"+U+0301 en uno
 * y U+00E1 en el otro. Se ven iguales y `===` da false. Medido con
 * "FX3_0490 (Estribillo solo, válida).MP4": `importar` no reconoció que ya estaba y lo
 * DUPLICÓ, e `insertar` dijo "no hay ningún medio que coincida" con el medio en el panel.
 * De 35 archivos, los dos únicos con tilde fueron los dos únicos que fallaron.
 *
 * Se exige que los tres buscadores por nombre usen los helpers y no comparación cruda.
 * Verificado reintroduciendo el bug en cada uno.
 */
{
  const faltan = [];
  /* Desde el 2026-11-16 los MEDIOS se comparan en un solo lugar, `coincidenDe`: `buscarMedio` e `insertar`
     ya no tienen búsqueda propia (lo mira el chequeo de abajo). */
  for (const [firma, quien] of [["function coincidenDe(", "coincidenDe"],
                                ["async function ubicarClip(", "ubicarClip"]]) {
    const cuerpo = cuerpoDeFuncion(srcComandos, firma);
    if (!cuerpo) { faltan.push(quien + " (no existe)"); continue; }
    const usaHelper = /\b(igualN|igualSinMayus|contieneN)\s*\(/.test(cuerpo);
    // comparación cruda de nombres: indexOf sobre toLowerCase, o === contra un nombre
    const cruda = /toLowerCase\(\)\.indexOf\(/.test(cuerpo) ||
                  /\bn === nombre\b/.test(cuerpo);
    if (!usaHelper || cruda) faltan.push(quien + (usaHelper ? " (mezcla cruda)" : " (sin helper)"));
  }
  if (!/const norm = /.test(srcComandos) || !/const contieneN = /.test(srcComandos)) {
    mal("no existen los helpers de normalización de nombres",
      "hacen falta `norm` y `contieneN`: sin ellos un nombre con tilde no matchea");
  } else if (faltan.length) {
    mal("hay buscadores por nombre que comparan sin normalizar: " + faltan.join(", "),
      "macOS da NFD y Premiere NFC; un archivo con tilde no se encuentra y se duplica");
  } else {
    ok("los buscadores por nombre —de medios y de clips— normalizan Unicode antes de comparar");
  }
}

/*
 * UN MEDIO POR NOMBRE: EL EXACTO GANA, Y UN PARCIAL QUE ENGANCHA MÁS DE UNO REBOTA (2026-11-16, dos reportes de uso
 * del 10/11). `bins` movió «REEL 11 - corte v2» junto con la versión vieja, y `buscarMedio` e `insertar` se
 * quedaban con el PRIMERO del panel que contenía el texto: con la v2 antes, pedir el nombre viejo ponía la nueva.
 * `coincidenDe` y `elegirMedio` se EJECUTAN con ese panel —la v2 PRIMERO, que es el orden que lo rompía—, y por
 * posición y sin comentarios se mira que nadie busque por su cuenta: `insertar` sin lazo propio, `bins` con el
 * mismo emparejador, y `armarSecuencia` y `colocarLote` con UNA pasada por el proyecto y antes de crear nada.
 */
titulo("Un medio por nombre: el exacto gana y el parcial ambiguo rebota, en todos los verbos");
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const fuentes = ["function coincidenDe(", "function elegirMedio("].map((f) => cuerpoDeFuncion(srcComandos, f));
  let r = null;
  if (!fuentes.some((f) => !f)) {
    try {
      const norm = (x) => String(x == null ? "" : x).normalize("NFC");
      const ctx = { norm: norm, igualN: (a, b) => norm(a) === norm(b),
        igualSinMayus: (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase(),
        contieneN: (h, a) => norm(h).toLowerCase().indexOf(norm(a).toLowerCase()) !== -1 };
      require("vm").runInNewContext(fuentes.join("\n") + "\nthis.c = coincidenDe; this.e = elegirMedio;", ctx);
      const h = (n) => ({ nombre: n, item: n });
      // La v2 va ANTES que la vieja, y el archivo con tilde llega del panel en NFC.
      const panel = { hojas: ["REEL 11 - corte v2", "REEL 11 - corte", "CAPA 11 v2.mov", "CAPA 11.mov",
        "TELON.mov", "Copia.mov", "Copia.mov", "Música.wav"].map(h), saltados: 0 };
      panel.hojas[5].item = "copia-1"; panel.hojas[6].item = "copia-2";
      const tira = (f) => { try { f(); return null; } catch (e) { return String(e.message || e); } };
      // Lo que NO tiene que tirar se evalúa de a uno: si tira, el fallo dice cuál y con qué mensaje.
      const val = (f) => { try { return f(); } catch (e) { return "TIRÓ: " + String(e.message || e); } };
      r = {
        exacto: val(() => ctx.e(panel, "REEL 11 - corte")), exactoMayus: val(() => ctx.e(panel, "reel 11 - CORTE")),
        exactoArchivo: val(() => ctx.e(panel, "CAPA 11.mov")), parcialUnico: val(() => ctx.e(panel, "TELON")),
        nfd: val(() => ctx.e(panel, "Música.wav".normalize("NFD"))), homonimos: val(() => ctx.e(panel, "Copia.mov")),
        homonimosParcial: val(() => ctx.e(panel, "Copia")),
        ambiguo: tira(() => ctx.e(panel, "CAPA 11")), noHay: tira(() => ctx.e(panel, "no está")),
        vacio: tira(() => ctx.e(panel, "  ")), sinNombre: tira(() => ctx.e(panel, undefined)),
        // Con UN solo medio en el proyecto, un nombre vacío no es ambiguo: sin su guarda, lo devolvía.
        vacioUnoSolo: tira(() => ctx.e({ hojas: [h("solo.mov")], saltados: 0 }, "")),
        binExacto: ctx.c(panel.hojas, "REEL 11 - corte"), binParcial: ctx.c(panel.hojas, "CAPA 1"),
        binCopias: ctx.c(panel.hojas, "Copia.mov")
      };
    } catch (e) { r = { error: String(e.message || e) }; }
  }
  const cuerpo = (f) => sinCom(cuerpoDeFuncion(srcComandos, f));
  const ins = cuerpo("async function insertar("), bus = cuerpo("async function buscarMedio("), bin = cuerpo("async function bins(");
  const arm = cuerpo("async function armarSecuencia("), lote = cuerpo("async function colocarLote(");
  /* Con `params.capas` y no con la constante `capas`, que se declara más abajo: usarla acá es un ReferenceError en
     CADA llamada, y este archivo no ejecuta `armarSecuencia` (pasó al escribirlo, el 2026-11-16). */
  const iCapas = arm.search(/for \(const c of \(Array\.isArray\(params\.capas\) \? params\.capas : \[\]\)\) if \(c && c\.medio\) await resolver\(c\.medio\);/), iCrea = arm.search(/createSequenceWithPresetPath\(|crearSecuenciaDesde\(/);
  if (!r) {
    mal("faltan `coincidenDe` o `elegirMedio`", "son el único emparejador de medios por nombre");
  } else if (r.error) {
    mal("no se pudieron ejecutar `coincidenDe` y `elegirMedio`", r.error);
  } else if (r.exacto !== "REEL 11 - corte" || r.exactoMayus !== "REEL 11 - corte" || r.exactoArchivo !== "CAPA 11.mov") {
    mal("`elegirMedio` no se queda con el nombre EXACTO cuando otro lo contiene",
      JSON.stringify({ exacto: r.exacto, exactoMayus: r.exactoMayus, exactoArchivo: r.exactoArchivo }) + " · con la v2 antes en el panel, pedir el nombre viejo ponía la nueva");
  } else if (r.parcialUnico !== "TELON.mov" || r.nfd !== "Música.wav") {
    mal("`elegirMedio` rechaza un uso correcto: un parcial que engancha a uno solo, o un nombre en la otra forma Unicode",
      JSON.stringify({ parcialUnico: r.parcialUnico, nfd: r.nfd }));
  } else if (!r.ambiguo || r.ambiguo.indexOf('"CAPA 11 v2.mov"') === -1 || r.ambiguo.indexOf('"CAPA 11.mov"') === -1) {
    mal("un parcial que engancha más de un medio NO rebota nombrándolos", "salió: " + r.ambiguo + " · adivinar es poner el que no era, callado");
  } else if (r.homonimos !== "copia-1" || r.homonimosParcial !== "copia-1") {
    mal("`elegirMedio` cambió lo que hace con copias del MISMO nombre", JSON.stringify({ homonimos: r.homonimos, homonimosParcial: r.homonimosParcial }) +
      " · va la primera del panel: rebotar ahí deja sin poder usar un medio importado dos veces");
  } else if (!r.noHay || r.noHay.indexOf("Hay: ") === -1 || !r.vacio || !r.sinNombre || !r.vacioUnoSolo) {
    mal("`elegirMedio` no rebota con un nombre que no está, vacío o ausente", JSON.stringify({ noHay: r.noHay, vacio: r.vacio, sinNombre: r.sinNombre, vacioUnoSolo: r.vacioUnoSolo }) +
      " · un nombre vacío lo CONTIENE todo: antes devolvía el primer medio del proyecto");
  } else if (!r.binExacto.exacto || r.binExacto.hits.length !== 1 || r.binParcial.exacto || r.binParcial.hits.length !== 2 ||
             !r.binCopias.exacto || r.binCopias.hits.length !== 2) {
    mal("`coincidenDe` no da el exacto solo, todas las copias homónimas, o todo lo que contiene un parcial",
      JSON.stringify({ exacto: r.binExacto.hits.length, parcial: r.binParcial.hits.length, copias: r.binCopias.hits.length }) + " · se esperaba 1, 2 y 2");
  } else if (!/return elegirMedio\(indice \|\| \(await hojasDelProyecto\(project\)\), nombre\);/.test(bus)) {
    mal("`buscarMedio` no elige con `elegirMedio` sobre las hojas del proyecto");
  } else if (!/const item = await buscarMedio\(project, nombre\);/.test(ins) || /contieneN\(n, nombre\)/.test(ins)) {
    mal("`insertar` busca el medio por su cuenta", "su lazo se quedaba con el primero que contenía el texto, en el orden del panel");
  } else if (!/coincidenDe\(indice\.hojas, p\)/.test(bin) || /contieneN\(/.test(bin)) {
    mal("`bins` no empareja con `coincidenDe`", "por parcial solo, pedir un nombre se llevaba también a su v2");
  } else if (!/esRaiz \? raiz : await asegurarBin\(/.test(bin) || !/if \(!partes\.length\) throw/.test(bin) ||
             !/patrones\.some\(\(p\) => !norm\(p\)\.trim\(\)\)/.test(bin)) {
    mal("`bins` no acepta la raíz como destino, deja borrarla, o acepta un nombre vacío en `medios`",
      "sin destino raíz, lo movido de más no tiene vuelta; un nombre vacío engancha todo el proyecto");
  } else if (!/buscarMedio\(project, nombre, hojas\)/.test(arm) || !/buscarMedio\(project, nombre, hojas\)/.test(lote) ||
             (arm.match(/hojasDelProyecto\(/g) || []).length !== 1 || (lote.match(/hojasDelProyecto\(/g) || []).length !== 1) {
    mal("`armarSecuencia` o `colocarLote` recorren el proyecto una vez por NOMBRE", "es la ráfaga de lecturas que ya tiró Premiere: la lista de hojas se pide una vez y se pasa");
  } else if (iCapas === -1 || iCrea === -1 || iCapas > iCrea) {
    mal("`armarSecuencia` no resuelve los medios de las CAPAS antes de crear la secuencia", "posiciones: capas " + iCapas + ", crear " + iCrea +
      " · un nombre ambiguo o mal escrito la dejaba a medio armar");
  } else {
    ok("un medio se elige en un solo lugar: exacto primero, parcial si es uno solo, y si no rebota nombrándolos; `bins` mueve por el mismo emparejador y acepta la raíz");
  }
}

/*
 * `insertar` tiene que contar la pista de AUDIO, no sólo la de video.
 *
 * Contaba sólo video, y con el .wav del tema contestó "NO SE PUSO NADA" mientras el archivo
 * entraba en A1 —un medio sin video no pone nada en la pista de video—. Es el contador ciego
 * de `cortesDeEscena` en otro verbo: declara un fracaso que no ocurrió, y creerle habría
 * hecho insertar el tema de nuevo y duplicarlo.
 *
 * Se chequea que el cuerpo lea la pista de audio y que el "no se puso nada" dependa de las
 * dos. Verificado reintroduciendo el bug: el chequeo falla.
 */
{
  const desde = srcComandos.indexOf("async function insertar");
  const cuerpo = srcComandos.slice(desde, srcComandos.indexOf("\nasync function ", desde + 10));
  const leeAudio = /getAudioTrack\s*\(\s*pistaAudio\s*\)/.test(cuerpo);
  /*
   * Se chequea la PROPIEDAD, no la expresion. La version vieja exigia el literal
   * `!puesto.length && !puestoA.length`, y cuando el veredicto se mejoro para salir
   * del CONTEO esta guarda fallo sobre codigo correcto — una guarda que codifica una
   * implementacion en vez de una propiedad rechaza justamente las mejoras.
   */
  const defEntro = (cuerpo.match(/const entro\s*=([^;]*);/) || [, ""])[1];
  const defNada = (cuerpo.match(/const nadaEnNingunLado\s*=([^;]*);/) || [, ""])[1];
  const junto = defEntro + " " + defNada;
  const miraAudio = /audioPuesto|crecioA|puestoA/.test(junto);
  const miraVideo = /crecioV|items\.length|puesto\b/.test(junto);
  /* Y que salga del CONTEO: "hay un clip en ese segundo" contaba como recien puesto
     un clip PREEXISTENTE, y el que lo leyera seguia editando el clip del usuario. */
  const porConteo = /crecioV|crecioA/.test(junto);

  if (!leeAudio) {
    mal("`insertar` no lee la pista de audio",
      "cuenta sólo la de video, y con un medio sin video informa \"NO SE PUSO NADA\" habiendo puesto");
  } else if (!(miraAudio && miraVideo)) {
    mal("el \"no se puso nada\" de `insertar` no mira las dos pistas",
      "tiene que exigir que no haya entrado ni en video ni en audio");
  } else if (!porConteo) {
    mal("`entro` de `insertar` no sale del CONTEO",
      "mirar solo si hay un clip en ese segundo cuenta como recien puesto uno que YA estaba, "
      + "y quien lo lea sigue recortando y moviendo el clip del usuario.");
  } else {
    ok("`insertar` mira las dos pistas y su veredicto sale del conteo, no del segundo");
  }

  /*
   * Y el testigo del OVERWRITE EXACTO tambien en la pista de AUDIO.
   *
   * Un medio sin video que pisa exacto a otro audio del mismo largo no hace crecer ninguna
   * pista: sin este testigo el verbo contestaba "NO SE PUSO NADA" con el clip nuevo adentro
   * (medido el 2026-09-22, dos veces). Se exige por ESTRUCTURA y sin comentarios, porque este
   * archivo ya tuvo cinco guardas que matchearon su propia prosa:
   *   - el nombre de ANTES se lee de la lista de audio de ANTES y antes del overwrite,
   *   - `cambioEnPuntoA` compara lo que quedo en ese segundo contra ESE nombre (no contra el
   *     de video, ni contra una constante),
   *   - y `entro` lo usa.
   */
  {
    const limpio = cuerpo.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const defCambioA = (limpio.match(/const cambioEnPuntoA\s*=([^;]*);/) || [, ""])[1];
    const lectura = limpio.search(/nombreAntesEnPuntoA\s*=\s*String\(\s*await\s+itemsAntesA\[/);
    const overwrite = limpio.search(/createOverwriteItemAction\s*\(/);
    const defEntroL = (limpio.match(/const entro\s*=([^;]*);/) || [, ""])[1];
    const comparaBien = /puestoA\[0\]\.nombre\s*!==\s*nombreAntesEnPuntoA\b/.test(defCambioA);
    if (lectura === -1 || overwrite === -1 || lectura > overwrite) {
      mal("`insertar` no lee ANTES del overwrite qué clip de audio había en ese segundo",
        "sin el nombre de antes, un audio que pisa exacto a otro no se distingue de uno que no entró");
    } else if (!comparaBien) {
      mal("`cambioEnPuntoA` de `insertar` no compara el clip de audio de ahora contra el de ANTES",
        "tiene que ser `puestoA[0].nombre !== nombreAntesEnPuntoA`: comparar contra el de video o contra una constante no distingue el reemplazo del fantasma");
    } else if (!/\bcambioEnPuntoA\b/.test(defEntroL)) {
      mal("el `entro` de `insertar` no usa el testigo de audio",
        "un .wav que pisa exacto a otro del mismo largo informa \"NO SE PUSO NADA\" habiendo entrado");
    } else {
      ok("`insertar` reconoce el overwrite exacto también en la pista de audio");
    }
  }

  /*
   * Y cuando la pista de audio pedida NO EXISTIA, `insertar` RELEE el conteo despues del
   * overwrite: Premiere crea UNA al final, y el resumen decia "A9 fuera de rango (hay 6)" con el
   * audio adentro de A7, atribuido a "el medio los trae". Medido el 2026-09-23 en el proyecto de
   * prueba: pidiendo A6 con tres, cayo en A4. Por POSICION y sin comentarios: el conteo se lee
   * otra vez DESPUES del overwrite, y el resultado dice donde quedo.
   */
  {
    const limpio = cuerpo.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const overwrite = limpio.search(/createOverwriteItemAction\s*\(/);
    const relee = overwrite !== -1 && /getAudioTrackCount\s*\(\s*\)/.test(limpio.slice(overwrite));
    if (!relee) {
      mal("`insertar` no relee el conteo de pistas de audio DESPUES del overwrite",
        "con la pista pedida inexistente, Premiere crea otra al final y el audio queda ahi: sin releer, el resumen dice \"fuera de rango\" y no dice donde quedo");
    /* Como PROPIEDAD, al principio de la linea: `\bpistaAudioReal\s*:` a secas matchea tambien el
       ternario `? pistaAudioReal : pistaAudio`, y la guarda pasaba sin el campo. Lo agarro la
       mutacion. */
    } else if (!/^\s*pistaAudioReal\s*:/m.test(limpio)) {
      mal("`insertar` no devuelve `pistaAudioReal`",
        "quien llama no tiene como saber que el audio cayo en otra pista que la pedida");
    } else {
      ok("`insertar` relee las pistas de audio después del overwrite y dice dónde cayó el audio");
    }
  }

  /*
   * Y QUIEN LLAMA a `insertar` tiene que leer su VEREDICTO, no una palabra del resumen.
   *
   * El fantasma —un clip del mismo medio que ya estaba en ese segundo, con la insercion sin
   * entrar— lo detecta el verbo desde el 2026-09-10, y `colocar_sincro.js` y
   * `colocar_propuesta.js` NUNCA lo leyeron: validaban con `/quedó/`, y el resumen dice
   * "quedó en V…" apenas hay un clip en ese segundo, fantasma incluido. O sea que el arreglo
   * que se habia escrito POR esas herramientas no las protegia. Medido el 2026-09-22.
   *
   * Por POSICION y sin comentarios: entre cada `enviar("insertar"` y el primer verbo que
   * edita un clip despues —antes del siguiente insertar— tiene que haber un
   * `if (X.entro !== true)` o `if (!X.entro)` sobre la variable de la respuesta. Los que
   * insertan y solo releen (locucion, musica, sonido) no editan nada: no hay clip viejo que
   * puedan pisar, y exigirles la guarda seria rechazar uso correcto.
   */
  {
    const EDITAN = /enviar\(\s*"(editar|borrar|cortar|fijar|desactivar|renombrar|keyframe|escalaFija)"/g;
    const faltan = [];
    let revisadas = 0;
    const dirH = path.join(raiz, "herramientas");
    for (const f of fs.readdirSync(dirH).filter((x) => x.endsWith(".js"))) {
      const src = fs.readFileSync(path.join(dirH, f), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      const ins = [...src.matchAll(/(\w+)\s*=\s*await\s+enviar\(\s*"insertar"/g)];
      for (let k = 0; k < ins.length; k++) {
        const p = ins[k].index, v = ins[k][1];
        const tope = k + 1 < ins.length ? ins[k + 1].index : src.length;
        EDITAN.lastIndex = p;
        const e = EDITAN.exec(src);
        if (!e || e.index > tope) continue;          // no edita un clip despues: nada que proteger
        revisadas++;
        const puerta = new RegExp(`if\\s*\\(\\s*(?:!\\s*${v}\\.entro|${v}\\.entro\\s*!==\\s*true)\\s*\\)`);
        if (!puerta.test(src.slice(p, e.index))) {
          faltan.push(`${f}: la respuesta \`${v}\` de insertar llega a \`${e[1]}\` sin mirar \`${v}.entro\``);
        }
      }
    }
    if (!revisadas) {
      mal("no encontré ninguna herramienta que inserte y después edite",
        "la guarda no está mirando nada: o se renombraron los verbos, o la regex dejó de ver las llamadas");
    } else if (faltan.length) {
      mal("hay herramientas que editan el clip recién insertado sin leer el veredicto de `insertar`",
        faltan.join(" | ") + " — el resumen dice \"quedó\" también en el FANTASMA, y los `editar` recortan el clip VIEJO");
    } else {
      ok(`las ${revisadas} llamadas a \`insertar\` seguidas de una edición deciden por \`entro\``);
    }
  }

  /*
   * Y el PISO de `pistaAudio`. La guarda vieja de "ninguna llamada manda el audio a A1
   * con -1" es una regex sobre el fuente: agarra el -1 literal que escribe un programador,
   * NO el -1 CALCULADO en runtime por `params.pistaAudio - 1` con 0. Es la guarda contra
   * el error imaginado dejando pasar el real, y el real esta medido: el 2026-09-10, con
   * `pistaAudio: 0`, el audio aparecio en A1 mientras el resumen decia "A0 fuera de rango".
   *
   * El TECHO no se exige a proposito: pedir una pista que no existe la CREA, y eso se usa.
   */
  if (!/params\.pistaAudio\s*<\s*1/.test(cuerpo) || !/throw new Error/.test(cuerpo.slice(cuerpo.search(/params\.pistaAudio\s*<\s*1/)))) {
    mal("`insertar` no tiene PISO en `pistaAudio`",
      "con 0 el indice queda en -1 y el audio cae en A1 PISANDO lo que haya, mientras el resumen "
      + "dice \"A0 fuera de rango\". En un proyecto real ahi vive el tema.");
  } else {
    ok("`pistaAudio` tiene piso: 0 o menos rebota en vez de tirar el audio en A1");
  }
}

/*
 * El bucle de sondeo de `importarTranscripcion` committea ~10 transacciones para
 * encontrar la firma, y encadenar transacciones tira Premiere con SIGSEGV: 200ms
 * lo tira, 1200ms no. Sin pausa esa sonda es el peor caso del patrón —diez en
 * menos de un segundo— sobre el proyecto real del usuario. Verificado sacando el
 * await: el chequeo falla.
 */
{
  const desde = srcComandos.indexOf("async function importarTranscripcion");
  const cuerpo = srcComandos.slice(desde, srcComandos.indexOf("\nasync function ", desde + 10));
  // El bucle se llama `aProbar` desde que existe `soloDiagnostico`: se busca el
  // `for` que recorre las formas, sin atarse al nombre de la lista.
  const loop = cuerpo.slice(/for \(const \[nombre, fn\] of \w+\)/.exec(cuerpo) ? cuerpo.search(/for \(const \[nombre, fn\] of \w+\)/) : cuerpo.length);
  const m = /await esperar\(\s*(\d+)/.exec(loop.slice(0, 500));
  if (!m) {
    mal("el bucle de importarTranscripcion no espacia las transacciones",
        "una ráfaga de ~10 transacciones tira Premiere (SIGSEGV); poné una pausa entre intentos");
  } else if (Number(m[1]) < 1200) {
    mal(`el bucle de importarTranscripcion espacia ${m[1]}ms`,
        "el mínimo medido que no crashea es 1200ms");
  } else {
    ok(`el bucle de importarTranscripcion espacia ${m[1]}ms entre transacciones`);
  }
}

/*
 * `etiquetar` no puede ESCRIBIR sin objetivo. Sin `medios`, el recorrido junta todo
 * el panel de proyecto —secuencias y capas de ajuste tienen etiqueta también— así que
 * un {color} suelto repinta el proyecto entero y borra el código de colores del
 * usuario. Verificado sacando la guarda.
 */
{
  const desde = srcComandos.indexOf("async function etiquetar");
  const cuerpo = srcComandos.slice(desde, srcComandos.indexOf("\nasync function ", desde + 10));
  if (!/params\.color !== undefined[\s\S]{0,80}!pedidos/.test(cuerpo)) {
    mal("etiquetar puede escribir sin objetivo",
        "sin `medios` etiquetaría todo el panel, secuencias incluidas");
  } else {
    ok("etiquetar exige objetivo para escribir");
  }
}

/*
 * Ningún verbo puede referenciar una variable que no declara.
 *
 * Existe porque un reemplazo de texto para `cortesDeEscena` matcheó también en
 * `renombrar` y le dejó un `marcadoresPorLugar: desglose` con `desglose` inexistente:
 * un ReferenceError en tiempo de ejecución que `node --check` NO agarra, en un verbo
 * que venía andando y que nadie iba a volver a probar. Se buscan los nombres del
 * objeto que devuelve cada verbo contra lo que ese verbo declara.
 */
{
  const nombres = [...srcComandos.matchAll(/^async function ([a-zA-Z]+)\(params\)/gm)].map((m) => m[1]);
  const sospechosos = [];
  for (const n of nombres) {
    const i = srcComandos.indexOf("async function " + n + "(params)");
    /* El corte va al PRÓXIMO `function` de cualquier tipo, no sólo `async`: cortando
     * sólo en async, el cuerpo se comía las funciones sync que vinieran después. */
    const candidatos = [srcComandos.indexOf("\nasync function ", i + 10), srcComandos.indexOf("\nfunction ", i + 10)]
      .filter((x) => x !== -1);
    const j = candidatos.length ? Math.min(...candidatos) : srcComandos.length;
    /* Y SE SACAN LOS COMENTARIOS. Sin esto la regex lee prosa: "NO los incluye:
     * probado," y "escala, posición" salieron como referencias inexistentes. */
    const cuerpo = srcComandos.slice(i, j)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");
    // Valores de shorthand en los return: `clave: valor` con valor identificador pelado.
    const LITERALES = ["true", "false", "null", "undefined"];
    /* Se lee el bloque `return {` COMPLETO, no línea por línea: la primera versión
     * pedía un par por línea y el bug real estaba en una línea con cuatro
     * --"antes: antes, despues: despues, marcadoresPorLugar: desglose, quedo: quedo"--
     * así que el chequeo pasaba en verde con el defecto puesto. */
    const ret = cuerpo.lastIndexOf("return {");
    const bloque = ret === -1 ? "" : cuerpo.slice(ret);
    const usados = new Set([...bloque.matchAll(/[a-zA-Z]+:\s*([a-z][a-zA-Z]*)\s*[,}]/g)]
      .map((m) => m[1]).filter((v) => LITERALES.indexOf(v) === -1));
    for (const v of usados) {
      const declarado = new RegExp("(const|let|var)\\s+(\\{[^}]*\\b" + v + "\\b[^}]*\\}|" + v + "\\b)").test(cuerpo)
        || new RegExp("\\b" + v + "\\s*=").test(cuerpo)
        || new RegExp("function\\s+" + v + "\\b").test(srcComandos)
        // COLUMNA CERO. Sin esto vale cualquier `const` declarado DENTRO de una función
        // anterior, y así el chequeo pasaba con el bug puesto: `desglose` existe en
        // `cortesDeEscena`, que está antes que `renombrar` en el archivo. La guarda contra
        // el error imaginado dejaba pasar el real, otra vez.
        || new RegExp("^const\\s+" + v + "\\b", "m").test(srcComandos);
      if (!declarado) sospechosos.push(n + " usa \"" + v + "\"");
    }
  }
  if (sospechosos.length) {
    mal(`${sospechosos.length} referencia(s) a variables que no existen`, sospechosos.slice(0, 6).join(" · "));
  } else {
    ok("ningún verbo referencia variables que no declara");
  }
}

/*
 * `radiografia` no puede tener un CATCH VACÍO, y tiene que exigir objetivo.
 *
 * El verbo existe por un catch vacío: buscando "Lumetri" cuando el efecto se llama
 * "Lumetri Color", 45 lecturas de param fallaron, el catch se comió los 45 errores, y yo
 * informé "nada distinto del default" habiendo leído CERO. Casi se perdieron tres
 * correcciones de exposición del usuario. Un verbo cuyo trabajo es decir qué hay no puede
 * tragarse el error que le impidió mirar.
 *
 * Y tiene que exigir `pista`: sin objetivo recorrería 30 pistas, que es justo la ráfaga de
 * lecturas que ya tiró Premiere con SIGBUS.
 *
 * Verificado haciendo fallar las dos ramas: vaciando el catch y sacando el throw.
 */
{
  const desde = srcComandos.indexOf("async function radiografia(");
  if (desde === -1) {
    mal("no existe `radiografia`", "es el verbo que lee qué trabajo manual se perdería al reconstruir");
  } else {
    const fin = srcComandos.indexOf("\nconst VERBOS", desde);
    const cuerpo = srcComandos.slice(desde, fin === -1 ? srcComandos.length : fin);
    const problemas = [];
    /* Un catch que no hace NADA con el error. El de `isDisabled` es a propósito y lleva
       comentario, así que se permite exactamente el que tiene un comentario adentro.

       OJO CON EL ALCANCE: el corte va de `radiografia` hasta `const VERBOS`, así que
       cubre TODOS los verbos definidos en el medio, no sólo `radiografia`. Eso es más
       de lo que el título dice y resultó útil —agarró un catch vacío en un verbo nuevo—
       pero el mensaje tiene que decir DÓNDE está, o manda a mirar el verbo equivocado. */
    const catches = cuerpo.match(/catch\s*\([^)]*\)\s*\{[^}]*\}/g) || [];
    for (const c of catches) {
      const adentro = c.slice(c.indexOf("{") + 1, -1).trim();
      if (adentro === "") {
        const pos = cuerpo.indexOf(c);
        const antes = cuerpo.slice(0, pos);
        const fn = [...antes.matchAll(/(?:async )?function (\w+)\(/g)].pop();
        problemas.push("hay un catch completamente vacío en `" + (fn ? fn[1] : "radiografia") + "`");
      }
    }
    // El error tiene que quedar registrado en la fila, no sólo no tirar.
    if (!/fila\.error\s*=/.test(cuerpo)) problemas.push("el error de lectura no se guarda en la fila");
    if (!/tocado\.push\("NO SE PUDO LEER/.test(cuerpo)) problemas.push("un clip ilegible no se marca como NO intacto");
    if (!/throw new Error\([^)]*Falta `pista`/.test(cuerpo)) problemas.push("no exige `pista`: barrería la secuencia entera");
    if (problemas.length) {
      mal("`radiografia` puede mentir: " + problemas.join(" · "),
        "un verbo que informa qué hay no puede tragarse el error que le impidió mirar");
    } else {
      ok("`radiografia` informa sus errores de lectura y exige objetivo");
    }
  }
}

/*
 * `radiografia` NO puede volver a leer params, y nadie puede pedírselo.
 *
 * La opción `conParams` existió, se acotó cuatro veces y tiró Premiere TRES, siempre con el
 * mismo stack: `AsyncScriptTaskQueue::ProcessPromise` -> `NAPIContextAdapter::CallCallback`,
 * categoría PromiseFulfillment, sobre un `IntrusivePtr<AnonObject>`. La última corrida leía
 * 120 params en 3 llamadas, cuando `leerEscalas` hace 176 en UNA y nunca se cayó — así que
 * ningún umbral lo explica y no hay una quinta mitigación que valga la pena probar.
 *
 * Se chequean las dos direcciones: que el verbo rechace el parámetro, y que las herramientas
 * de afuera no se lo manden. Verificado haciendo fallar las dos ramas.
 */
{
  const problemas = [];
  const desde = srcComandos.indexOf("async function radiografia(");
  if (desde === -1) problemas.push("no existe `radiografia`");
  else {
    const fin = srcComandos.indexOf("\nconst VERBOS", desde);
    const cuerpo = srcComandos.slice(desde, fin === -1 ? srcComandos.length : fin);
    if (!/params\.conParams !== undefined/.test(cuerpo) || !/throw new Error/.test(cuerpo)) {
      problemas.push("no rechaza `conParams` (ignorarlo en silencio es peor: el llamador cree que lo aplicó)");
    }
    if (/await\s+valorEnTiempo/.test(cuerpo)) problemas.push("volvió a leer valores de param con await");
  }
  const q = fs.readFileSync(path.join(__dirname, "herramientas", "quirurgico.js"), "utf8");
  // en el código, no en los comentarios que explican por qué no
  const lineasCodigo = q.split("\n").filter((l) => !/^\s*(\*|\/\*|\/\/)/.test(l));
  if (lineasCodigo.some((l) => /conParams/.test(l))) {
    problemas.push("`quirurgico.js` todavía le manda `conParams` a radiografia");
  }
  if (problemas.length) {
    mal("radiografia puede volver a leer params: " + problemas.join(" · "),
      "tres crashes con el mismo stack; los valores van por `leerEscalas`, `leerParam` o `param`");
  } else {
    ok("`radiografia` rechaza `conParams` y nadie se lo manda");
  }
}

/*
 * `agregarEfecto` OPERABA SÓLO SOBRE EL CLIP SELECCIONADO, e ignoraba `pista` e `indice`.
 * `quirurgico.js` lo llamaba con pista+indice, así que le habría puesto el efecto al clip que
 * estuviera seleccionado e informado éxito —el daño silencioso del peor tipo, en un verbo cuyo
 * trabajo es no perder el del usuario—. Encontrado en el proyecto de prueba (2026-08-21), y
 * esquivado seleccionando antes. Desde el 2026-10-01 el verbo acepta el clip nombrado, porque con
 * «Selection Follows Playhead» la selección se mueve sola, y `quirurgico.js` se lo pasa. Se exige
 * eso, y que igual compare el clip devuelto contra el pedido: que no tire no prueba nada.
 */
{
  const q = fs.readFileSync(path.join(__dirname, "herramientas", "quirurgico.js"), "utf8");
  const problemas = [];
  const i = q.indexOf('a.verbo === "agregarEfecto"');
  if (i === -1) problemas.push("no trata `agregarEfecto` aparte de los otros verbos");
  else {
    const bloque = q.slice(i, i + 1800).replace(/\/\*[\s\S]*?\*\//g, "");
    if (!/enviar\("agregarEfecto", g\(\{[^}]*pista: a\.params\.pista[^}]*indice: a\.params\.indice/.test(bloque)) {
      problemas.push("no le pasa `pista` e `indice` a `agregarEfecto`");
    }
    if (!/norm\(donde\)\s*!==\s*norm\(/.test(bloque)) problemas.push("no comprueba en qué clip cayó el efecto");
  }
  const ae = cuerpoDeFuncion(srcComandos, "async function agregarEfecto(") || "";
  if (!/clipPedidoOSeleccionado\(sequence, params\)/.test(ae.replace(/\/\*[\s\S]*?\*\//g, ""))) {
    problemas.push("`agregarEfecto` volvió a tomar sólo la selección");
  }
  if (problemas.length) {
    mal("quien llama a `agregarEfecto` puede pegarle al clip equivocado: " + problemas.join(" · "),
      "con «Selection Follows Playhead» la selección se mueve sola, y no tirar no prueba nada");
  } else {
    ok("`quirurgico.js` le pasa el clip a `agregarEfecto` y verifica dónde cayó");
  }
}

/*
 * EL MISMO EFECTO DOS VECES EN UN CLIP (2026-10-01). Con dos `Lumetri Color`, `getComponente` devolvía el
 * primero, y `param`, `fijar`, `keyframe`, los de keyframe y `quitarEfecto` operaban sobre él sin avisar. Se
 * EJECUTAN los helpers y los verbos que se dejan simular —`quitarEfecto`, `agregarEfecto`, `efectos`—
 * contra un clip con dos Lumetri, y por POSICIÓN se exige que las escrituras rebotan antes de cualquier
 * transacción y que las lecturas no rebotan: avisan.
 */
titulo("Con dos efectos del mismo nombre, las escrituras eligen o rebotan y las lecturas avisan");
{
  const nombres = ["async function aparicionesDelEfecto(", "async function componenteElegido(", "function exigirUnaAparicion(",
    "function avisoDeAparicion(", "async function quitarEfecto(", "async function agregarEfecto(", "async function efectos(",
    "async function clipPedidoOSeleccionado(", "async function tiemposDe("];
  const f = nombres.map((x) => cuerpoDeFuncion(srcComandos, x));
  const r = (() => {
    if (f.some((x) => !x)) return { error: "falta alguna de: " + nombres.filter((x, i) => !f[i]).join(", ") };
    const guion = `
      const vm = require("vm"), fuentes = ${JSON.stringify(f)}, T = 254016000000;
      const comp = (nombre, params) => ({ nombre, getDisplayName: async () => nombre, getParamCount: () => params.length, params });
      const clip = (lista) => {
        const comps = lista.slice();
        const chain = { getComponentCount: async () => comps.length, getComponentAtIndex: async (i) => comps[i],
          createRemoveComponentAction: (c) => ({ aplicar: () => comps.splice(comps.indexOf(c), 1) }),
          createAppendComponentAction: (c) => ({ aplicar: () => comps.push(c) }) };
        return { comps, getName: async () => "PLANO", getComponentChain: async () => chain,
          getStartTime: async () => ({ ticks: "0" }), getEndTime: async () => ({ ticks: String(3 * T) }), getInPoint: async () => ({ ticks: "0" }) };
      };
      const base = () => [comp("Opacity", ["Opacity"]), comp("Motion", ["Position"]), comp("Lumetri Color", ["A"]), comp("Lumetri Color", ["B"])];
      let elClip = clip(base());
      const project = { lockedAccess: (fn) => fn(),
        executeTransaction: (fn) => { const acc = []; fn({ addAction: (x) => acc.push(x) }); acc.forEach((x) => x.aplicar()); return true; } };
      const ctx = { TICKS_POR_SEGUNDO: T, aSegundos: (t) => Number(t.ticks) / T, setTimeout: (fn) => fn(),
        norm: (x) => String(x == null ? "" : x).normalize("NFC"),
        getProyectoYSecuencia: async () => ({ project, sequence: {} }),
        ubicarClip: async () => ({ clip: elClip, pista: "V1", indice: 0 }), exigirClip: async () => ({ clip: elClip, trackIndex: 0 }),
        transaccion: (p, fn, n) => p.executeTransaction(fn, n), listarParams: (pr, c) => c.params,
        leerCatalogo: async () => ({ visibles: ["Lumetri Color"], matches: ["AE.ADBE Lumetri"] }),
        ppro: { VideoFilterFactory: { createComponent: async () => comp("Lumetri Color", ["NUEVO"]) } } };
      vm.runInNewContext(fuentes.join("\\n") + "\\nthis.elegir = componenteElegido; this.exigir = exigirUnaAparicion; this.aviso = avisoDeAparicion;" +
        "this.quitar = quitarEfecto; this.agregar = agregarEfecto; this.efectos = efectos;", ctx);
      const intento = async (fn) => { try { return { ok: await fn() }; } catch (e) { return { error: String(e.message) }; } };
      (async () => {
        const out = {};
        const sin = await ctx.elegir(elClip, "Lumetri Color"), uno = await ctx.elegir(elClip, "Lumetri Color", 1);
        out.elegir = { sin: [sin.comp.params[0], sin.total, sin.elegido], uno: [uno.comp.params[0], uno.aparicion],
          fuera: (await intento(() => ctx.elegir(elClip, "Lumetri Color", 2))).error, motion: (await ctx.elegir(elClip, "Motion")).total };
        out.exigir = { sin: (await intento(async () => ctx.exigir(sin, "Lumetri Color", "PLANO"))).error || "NO REBOTÓ",
          uno: (await intento(async () => ctx.exigir(uno, "Lumetri Color", "PLANO"))).error || "pasa",
          solo: (await intento(async () => ctx.exigir(await ctx.elegir(elClip, "Motion"), "Motion", "PLANO"))).error || "pasa" };
        out.aviso = { sin: ctx.aviso(sin, "Lumetri Color"), uno: ctx.aviso(uno, "Lumetri Color") };
        const q0 = await intento(() => ctx.quitar({ pista: "V1", indice: 0, efecto: "Lumetri Color" }));
        out.quitarSin = { error: q0.error || null, quedan: elClip.comps.map((c) => c.params[0]).join(",") };
        const q1 = (await intento(() => ctx.quitar({ pista: "V1", indice: 0, efecto: "Lumetri Color", indiceEfecto: 1 }))).ok || {};
        out.quitarUno = { resumen: q1.resumen || "", seFue: q1.seFue, quedan: elClip.comps.map((c) => c.params[0]).join(",") };
        const ag = await ctx.agregar({ pista: "V1", indice: 0, efecto: "Lumetri Color" });
        out.agregar = { resumen: ag.resumen, indiceEfecto: ag.indiceEfecto, params: ag.params };
        const ef = await ctx.efectos({ pista: "V1", indice: 0 });
        out.efectos = ef.resumen;
        console.log(JSON.stringify(out));
      })().catch((e) => console.log(JSON.stringify({ error: String(e.message || e) })));`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  /* Por posición, sin comentarios: en las escrituras `exigirUnaAparicion` va después de `componenteElegido` y
     antes de la primera transacción; en las lecturas no está; y ninguna busca el efecto pedido con `getComponente`. */
  const limpio = (firma) => (cuerpoDeFuncion(srcComandos, firma) || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const escrituras = ["async function keyframe(", "async function fijar(", "async function objetivoDeKeyframes("];
  const malEscritas = escrituras.filter((fn) => {
    const c = limpio(fn), iE = c.indexOf("componenteElegido("), iX = c.indexOf("exigirUnaAparicion("), iT = c.indexOf("transaccion(");
    return iE === -1 || iX === -1 || iX < iE || (iT !== -1 && iT < iX) || /getComponente\([^)]*(nombreEfecto|efecto)\)/.test(c);
  });
  const lecturas = ["async function param(", "async function leerParam("];
  const malLeidas = lecturas.filter((fn) => { const c = limpio(fn); return c.indexOf("componenteElegido(") === -1 || c.indexOf("exigirUnaAparicion(") !== -1; });
  if (r.error) mal("los helpers de efectos repetidos no se pudieron ejecutar", r.error);
  else if (r.elegir.sin.join() !== "A,2,false" || r.elegir.uno.join() !== "B,1" || !/indiceEfecto 2: el clip tiene 2/.test(r.elegir.fuera || "") || r.elegir.motion !== 1) {
    mal("`componenteElegido` no elige la aparición pedida, o no rebota una que no existe", JSON.stringify(r.elegir));
  } else if (!/tiene 2 "Lumetri Color"[\s\S]*indiceEfecto/.test(r.exigir.sin) || r.exigir.uno !== "pasa" || r.exigir.solo !== "pasa") {
    mal("`exigirUnaAparicion` deja escribir en uno de dos sin elegir, o rebota lo elegido", JSON.stringify(r.exigir));
  } else if (!/se leyó el PRIMERO/.test(r.aviso.sin) || !/1 de 2/.test(r.aviso.uno)) {
    mal("las lecturas no avisan cuál de los efectos repetidos leyeron", JSON.stringify(r.aviso));
  } else if (!/tiene 2 "Lumetri Color"/.test(r.quitarSin.error || "") || r.quitarSin.quedan !== "Opacity,Position,A,B") {
    mal("`quitarEfecto` quita uno de dos sin que se le diga cuál", JSON.stringify(r.quitarSin));
  } else if (r.quitarUno.quedan !== "Opacity,Position,A" || r.quitarUno.seFue !== true || /SIGUE AHÍ/.test(r.quitarUno.resumen)) {
    mal("`quitarEfecto` con `indiceEfecto` quita otro, o da la falsa alarma de «sigue ahí» por el que quedó", JSON.stringify(r.quitarUno));
  } else if (r.agregar.indiceEfecto !== 1 || (r.agregar.params || []).join() !== "NUEVO" || !/el nuevo es el `indiceEfecto` 1/.test(r.agregar.resumen)) {
    mal("`agregarEfecto` sobre un clip que ya tenía el efecto lista los params del VIEJO, o no dice qué índice tiene el nuevo", JSON.stringify(r.agregar));
  } else if (!/Lumetri Color #0[\s\S]*Lumetri Color #1/.test(r.efectos)) {
    mal("`efectos` no marca con su `indiceEfecto` los efectos repetidos", r.efectos);
  } else if (malEscritas.length || malLeidas.length) {
    mal("hay verbos que eligen un efecto repetido sin la regla", "escrituras sin rebotar antes de la transacción: " + (malEscritas.join(", ") || "—") +
      " · lecturas que rebotan o no eligen: " + (malLeidas.join(", ") || "—"));
  } else {
    ok("con dos «Lumetri Color» se elige con `indiceEfecto`; sin elegir, las escrituras rebotan y las lecturas avisan; `quitarEfecto` y `agregarEfecto` saben cuál es cuál");
  }
}

/*
 * `quirurgico.js` CON DOS EFECTOS DEL MISMO NOMBRE (2026-10-01). Identificaba los efectos por nombre: con dos
 * Lumetri leía los valores de los dos del primero y los escribía en el primero. Ahora cada efecto lleva su
 * aparición —cuántos del mismo nombre vienen antes, contados sobre la lista ENTERA del clip— y la usan la
 * lectura, el plan y la escritura. Se EJECUTA `conAparicion`, y por posición se exige el resto.
 */
titulo("`quirurgico.js` distingue dos efectos del mismo nombre al leer, planear y reponer");
{
  const q = fs.readFileSync(path.join(__dirname, "herramientas", "quirurgico.js"), "utf8");
  const sinCom = q.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const fca = cuerpoDeFuncion(q, "function conAparicion(");
  let r = null;
  try {
    const ctx = {};
    require("vm").runInNewContext(fca + "\nthis.f = conAparicion;", ctx);
    const lista = [{ nombre: "Lumetri Color" }, { nombre: "Gaussian Blur" }, { nombre: "Lumetri Color" }];
    const viejo = [{ nombre: "Lumetri Color", aparicion: 1 }];
    r = { nuevo: ctx.f(lista).map((e) => e.nombre + "#" + e.aparicion).join(","), respeta: ctx.f(viejo)[0].aparicion,
          filtradaDespues: ctx.f(lista).filter((e) => e.nombre === "Lumetri Color").map((e) => e.aparicion).join(","),
          noToca: lista[0].aparicion === undefined };
  } catch (e) { r = { error: String(e.message || e) }; }
  const fEf = (cuerpoDeFuncion(sinCom, "async function efectosDeUnClip(") || "");
  const problemas = [];
  if (!/enviar\("param", g\(\{[^}]*indiceEfecto: ap \}\)/.test(fEf)) problemas.push("la lectura no pasa `indiceEfecto` a `param`");
  if (!/x\.indiceEfecto[^;]*=== ap/.test(fEf)) problemas.push("la lectura no busca en `efectos` la aparición que lee");
  if (!/const sinLeer = conAparicion\(c\.efectos\)\.filter\(/.test(sinCom)) problemas.push("la aparición se cuenta sobre la lista filtrada, no la entera");
  if (!/efectosAhora\.find\(\(e\) => e\.nombre === ef\.nombre && e\.aparicion === ef\.aparicion\)/.test(sinCom)) problemas.push("el plan empareja los efectos sólo por nombre");
  if (!/indiceEf = typeof r\.indiceEfecto === "number"/.test(sinCom) || !/if \(indiceEf !== null\) arg\.indiceEfecto = indiceEf;/.test(sinCom)) problemas.push("la escritura no le dice a `fijar` en cuál de los iguales escribe");
  if (r.error) mal("`conAparicion` no se pudo ejecutar", r.error);
  else if (r.nuevo !== "Lumetri Color#0,Gaussian Blur#0,Lumetri Color#1" || r.respeta !== 1 || r.filtradaDespues !== "0,1" || !r.noToca) {
    mal("`conAparicion` no numera los repetidos en el orden de la cadena, pisa la aparición que ya traen, o muta la lista", JSON.stringify(r));
  } else if (problemas.length) {
    mal("`quirurgico.js` vuelve a tratar dos efectos iguales como uno", problemas.join(" · "));
  } else {
    ok("`quirurgico.js` numera los efectos repetidos y los lee, planea y repone por nombre y aparición");
  }
}

/*
 * `agregarEfecto` Y `motion` ESCRIBEN Y LEEN EN EL CLIP NOMBRADO (2026-10-01). Se EJECUTAN contra un Premiere
 * de mentira con la selección en un clip y el pedido apuntando a otro: el efecto tiene que entrar en el
 * nombrado y no en el seleccionado, `motion` tiene que leer el nombrado, y avisar si el playhead no está
 * sobre él. Sin nombrar nada, el seleccionado, y el resumen lo dice.
 */
titulo("`agregarEfecto` y `motion` operan sobre el clip nombrado, no sobre el seleccionado");
{
  const f = ["async function agregarEfecto(", "async function motion(", "async function clipPedidoOSeleccionado(",
    "async function tiemposDe(", "async function getComponente(", "async function aparicionesDelEfecto(",
    "async function componenteElegido("].map((x) => cuerpoDeFuncion(srcComandos, x));
  const r = (() => {
    if (f.some((x) => !x)) return { error: "falta alguna de agregarEfecto, motion, clipPedidoOSeleccionado, tiemposDe o getComponente" };
    const guion = `
      const vm = require("vm"), fuentes = ${JSON.stringify(f)}, T = 254016000000;
      const clip = (n, d, h) => {
        const comps = ["Opacity", "Motion"];
        const chain = { getComponentCount: async () => comps.length,
          getComponentAtIndex: async (i) => ({ getDisplayName: async () => comps[i], getParamCount: () => 3 }),
          createAppendComponentAction: (c) => ({ aplicar: () => comps.push(c.nombre) }) };
        return { comps, getName: async () => n, getStartTime: async () => ({ ticks: String(d * T) }),
          getEndTime: async () => ({ ticks: String(h * T) }), getInPoint: async () => ({ ticks: "0" }),
          getComponentChain: async () => chain };
      };
      const sel = clip("SELECCIONADO", 0, 3), otro = clip("NOMBRADO", 3, 6);
      let playhead = 1;
      const project = { lockedAccess: (fn) => fn(),
        executeTransaction: (fn) => { const acc = []; fn({ addAction: (x) => acc.push(x) }); acc.forEach((x) => x.aplicar()); return true; } };
      const ctx = { TICKS_POR_SEGUNDO: T, aSegundos: (t) => Number(t.ticks) / T,
        norm: (x) => String(x == null ? "" : x).normalize("NFC"),
        getProyectoYSecuencia: async () => ({ project, sequence: { getPlayerPosition: async () => ({ ticks: String(playhead * T) }) } }),
        exigirClip: async () => ({ clip: sel, esAudio: false, trackIndex: 0 }),
        ubicarClip: async (sq, p) => { if (p.pista === "V1" && p.indice === 1) return { clip: otro, pista: "V1", indice: 1 }; throw new Error("no hay " + JSON.stringify(p)); },
        leerCatalogo: async () => ({ visibles: ["Black & White"], matches: ["AE.ADBE Black&White"] }),
        ppro: { VideoFilterFactory: { createComponent: async (m) => ({ nombre: "Black & White", m }) } },
        listarParams: () => ["Black & White"], transaccion: (p, fn, n) => p.executeTransaction(fn, n),
        relojDelClip: async () => ({ aMaterial: (t) => t }), getParametro: () => null,
        valorEnTiempo: async () => null, aPunto: () => null, aNumero: () => null, contarKeyframes: () => 0, describirValor: () => "",
        setTimeout: (fn) => fn() };
      vm.runInNewContext(fuentes.join("\\n") + "\\nthis.agregar = agregarEfecto; this.motion = motion;", ctx);
      (async () => {
        const out = {};
        const a = await ctx.agregar({ efecto: "Black & White", pista: "V1", indice: 1 });
        out.nombrado = { resumen: a.resumen.slice(0, 120), selComps: sel.comps.length, otroComps: otro.comps.length, clip: a.clip };
        const b = await ctx.agregar({ efecto: "Black & White" });
        out.sinNombrar = { resumen: b.resumen.slice(0, 120), selComps: sel.comps.length, clip: b.clip };
        const m1 = await ctx.motion({ pista: "V1", indice: 1 });
        playhead = 4;
        const m2 = await ctx.motion({ pista: "V1", indice: 1 });
        const m3 = await ctx.motion({});
        out.motion = [m1, m2, m3].map((m) => ({ clip: m.clip, fuera: m.playheadFueraDelClip, resumen: m.resumen.slice(0, 160) }));
        console.log(JSON.stringify(out));
      })().catch((e) => console.log(JSON.stringify({ error: String(e.message || e) })));`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  if (r.error) mal("`agregarEfecto` y `motion` no se pudieron ejecutar contra un Premiere de mentira", r.error);
  else if (r.nombrado.otroComps !== 3 || r.nombrado.selComps !== 2 || !/\(V1\[1\], de 3 a 6s\)/.test(r.nombrado.resumen)) {
    mal("`agregarEfecto` no pone el efecto en el clip NOMBRADO", "con la selección en otro clip, iba al seleccionado · " + JSON.stringify(r.nombrado));
  } else if (r.sinNombrar.selComps !== 3 || !/el SELECCIONADO, en V1/.test(r.sinNombrar.resumen)) {
    mal("`agregarEfecto` sin clip nombrado no usa el seleccionado, o no lo dice", JSON.stringify(r.sinNombrar));
  } else if (r.motion[0].clip !== "NOMBRADO" || r.motion[0].fuera !== true || !/FUERA del clip/.test(r.motion[0].resumen) ||
             r.motion[1].fuera !== false || /FUERA del clip/.test(r.motion[1].resumen) || r.motion[2].clip !== "SELECCIONADO") {
    mal("`motion` no lee el clip nombrado, o no avisa que el playhead está fuera de él", JSON.stringify(r.motion));
  } else {
    ok("`agregarEfecto` pone el efecto en el clip nombrado y `motion` lo lee —y avisa con el playhead fuera—; sin nombrar, el seleccionado");
  }
}

/*
 * Tiene que existir una guarda de PROYECTO, y tiene que ir ANTES de la de secuencia.
 *
 * El bridge opera sobre el proyecto que tiene foco, y ningún verbo dice cuál es. El 2026-08-22
 * el foco cambió al proyecto de prueba y se interrogaron `medios` y `bins` creyendo que
 * contestaban sobre otro. Fueron lecturas; un `borrar` con la misma confusión habría barrido el
 * timeline equivocado sin un solo aviso.
 *
 * El orden importa: dos proyectos pueden tener una secuencia con el mismo nombre, así que la
 * guarda de secuencia sola no alcanza. Verificado invirtiendo el orden y quitando la guarda.
 */
{
  const problemas = [];
  const iP = srcComandos.indexOf("p.proyecto === \"string\"");
  const iS = srcComandos.indexOf("p.secuencia === \"string\"");
  if (iP === -1) problemas.push("no existe la guarda de `proyecto` en el despachador");
  else if (iS !== -1 && iP > iS) problemas.push("la guarda de proyecto va DESPUÉS de la de secuencia");
  if (iP !== -1) {
    /* SIN COMENTARIOS antes de cortar: la ventana media PROSA, asi que documentar mejor la
       guarda la hacia fallar. Es el "chequear presencia no es chequear uso" de este archivo
       dado vuelta — un chequeo que depende de cuanto se escribio al lado. */
    const sinCom = srcComandos.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const jP = sinCom.indexOf("p.proyecto === \"string\"");
    const bloque = jP === -1 ? "" : sinCom.slice(jP, jP + 1400);
    if (!/throw new Error/.test(bloque)) problemas.push("la guarda de proyecto no rechaza");
    if (!/NO se ejecutó nada/.test(bloque)) problemas.push("no dice que no ejecutó nada");
  }
  // y que `estado` diga en qué proyecto estás: es el verbo de orientación
  const iE = srcComandos.indexOf("async function estado(");
  if (iE !== -1) {
    const cuerpo = srcComandos.slice(iE, srcComandos.indexOf("\nasync function ", iE + 10));
    if (!/proyectoNombre/.test(cuerpo)) problemas.push("`estado` no expone el nombre del proyecto");
    if (!/\[\$\{info\.proyectoNombre/.test(cuerpo)) problemas.push("`estado` no lo pone en el RESUMEN, que es lo único que se lee");
  }
  if (problemas.length) {
    mal("falta la guarda de proyecto: " + problemas.join(" · "),
      "el bridge opera sobre el proyecto con foco y nada dice cuál es");
  } else {
    ok("hay guarda de `proyecto`, va antes que la de secuencia, y `estado` dice dónde estás");
  }
}

/*
 * Ningún verbo NUEVO puede barrer una pista leyendo params sin tope.
 *
 * Leer params en volumen dentro de una sola llamada es el patrón que tiró Premiere tres veces
 * (PromiseFulfillment en NAPIContextAdapter). Los tres puntos medidos: 1 lectura por llamada
 * nunca falló, ~176 corrió seis vueltas sin caerse, ~560 se cayó dos de dos.
 *
 * Este chequeo AVISA si aparece uno nuevo sin tope, y para eso los conocidos van declarados con
 * su razón.
 *
 * `escalaFija` estaba declarado como "sin tope y se deja así: a la escala real hace 20 a 90
 * lecturas, muy por debajo de 176". **Ese número se midió sobre otro material**, y el 2026-09-14
 * 32 clips de 3840x2160 a 50fps mataron Premiere donde 35 verticales habían pasado: la variable
 * es el PESO, no el conteo, así que ninguna cota en clips vale para todo. Ahora tiene `limite`
 * (30) y `siguiente`, como los otros tres, y el chequeo lo EXIGE.
 */
{
  const CONOCIDOS = {
    // Ya no es la excepción: tiene limite (30) y siguiente. Ver el chequeo aparte más abajo.
    escalaFija: "tiene limite (30) y siguiente; 1 lectura por clip",
    // Con tope y `siguiente`, y nadie los llama sin límite.
    leerEscalas: "tiene limite y siguiente; quirurgico lo llama con limite 25 (50 lecturas)",
    aplicarZooms: "tiene limite y siguiente",
    // Leen de a poco, no barren la pista.
    cortar: "2 lecturas por corte, sobre un clip",
    fijar: "2 lecturas, sobre un clip",
    param: "1 lectura",
    leerParam: "1 por clip, con tope duro de 60",
    motion: "1 lectura, sobre el clip seleccionado",
    desactivar: "1 lectura",
    firmaMotion: "2 lecturas, helper de revisar",
    // 1 lectura, y sobre UN keyframe: mueve uno por llamada a proposito.
    moverKeyframe: "1 lectura, el valor del keyframe que se mueve; un keyframe por llamada",
    // 2 lecturas del MISMO param, una en cada lado, y un componente por llamada.
    copiarEfecto: "2 lecturas: el testigo en origen y en destino; un componente por llamada",
    // Sólo si la lista cae sobre keyframes que ya estaban: el primero y el último reemplazado, no la lista (2026-09-30).
    keyframe: "2 lecturas como mucho, de los reemplazados; una lista de 54 sigue siendo 2"
  };
  const nuevos = [];
  const re = /\nasync function (\w+)\(/g;
  let m;
  while ((m = re.exec(srcComandos))) {
    const v = m[1];
    const i = srcComandos.indexOf(`async function ${v}(`);
    const j = srcComandos.indexOf("\nasync function ", i + 10);
    const c = srcComandos.slice(i, j > 0 ? j : srcComandos.length);
    if (!/await\s+valorEnTiempo/.test(c)) continue;
    if (CONOCIDOS[v]) continue;
    nuevos.push(v);
  }
  if (nuevos.length) {
    mal("verbo(s) nuevo(s) que leen params y no están declarados: " + nuevos.join(", "),
      "leer params en volumen en una llamada tiró Premiere 3 veces; declaralo en CONOCIDOS " +
      "con su razón, o ponele `limite` y `siguiente`");
  } else {
    ok(`los ${Object.keys(CONOCIDOS).length} verbos que leen params están declarados con su cota`);
  }
}

/* ---------- las anotaciones de `desde_secuencia.js` ---------- */

titulo("desde_secuencia: las anotaciones se copian por EXCLUSIÓN");

/*
 * Copiaba las anotaciones con una lista BLANCA de siete nombres, y funcionaba sólo en el
 * proyecto donde se escribió: las propuestas de un corporativo anotan `bloque`, `grupo`, `texto` y
 * `porQue`, y las cuatro se caían en silencio. Ahora copia todo lo que no calcula ella misma.
 *
 * Y el riesgo de invertir la lógica es peor que el bug que arregla: si `desde`, `dura` o
 * `entrada` no estuvieran excluidos, los tiempos de la propuesta VIEJA le ganarían a la
 * secuencia, que es lo contrario de para lo que existe la herramienta. Eso es lo que se exige
 * acá, no la estética del bucle.
 */
{
  const src = fs.readFileSync(path.join(raiz, "herramientas/desde_secuencia.js"), "utf8");
  const m = src.match(/const CALCULADOS = new Set\(\[([^\]]*)\]\)/);
  if (!m) {
    mal("`desde_secuencia.js` no declara `CALCULADOS`",
      "las anotaciones tienen que copiarse por exclusión; una lista blanca deja caer en " +
      "silencio las anotaciones de cualquier proyecto que use otros nombres");
  } else {
    const excluidos = m[1].split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    const criticos = ["desde", "dura", "entrada"];
    const faltan = criticos.filter((c) => !excluidos.includes(c));
    if (faltan.length) {
      mal("`CALCULADOS` no excluye " + faltan.join(", "),
        "si un tiempo de la propuesta vieja se copia, le gana a la secuencia y la herramienta " +
        "deshace la edición del usuario en vez de tomarla como punto de partida");
    } else if (/for \(const campo of \[/.test(src)) {
      mal("`desde_secuencia.js` volvió a copiar anotaciones desde una lista literal",
        "tiene que ser `Object.keys(v)` filtrado por `CALCULADOS`");
    } else if (!/Object\.keys\(v\)/.test(src) || !/CALCULADOS\.has\(campo\)/.test(src)) {
      mal("`desde_secuencia.js` no copia las anotaciones por exclusión",
        "se espera `Object.keys(v)` filtrado con `CALCULADOS.has(campo)`");
    } else {
      ok("las anotaciones se copian por exclusión y los tres tiempos están excluidos",
        excluidos.length + " campos calculados");
    }
  }
}

titulo("desde_secuencia: la grilla tolera el redondeo al milisegundo del estado, y ve un corte entre cuadros");

/*
 * El estado sale de `radiografia`, con los segundos redondeados al milisegundo, y a 30 fps un cuadro no
 * cae en un milisegundo justo: con la tolerancia de 1e-6 cuadros, 30,733 —el cuadro 922— salía FUERA
 * DE LA GRILLA, y el aviso, que es «la firma de un corte entre frames», mandaba a buscar cortes rotos
 * que no existían. A 25 y 50 fps no se veía. Se corre la herramienta de verdad, a 30 fps: tres bordes
 * buenos redondeados y uno a MEDIO cuadro, que es el único que tiene que avisar.
 */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "grilla-"));
  fs.writeFileSync(path.join(tmp, "estado.json"), JSON.stringify({ clips: [
    { nombre: "A.mp4", desde: 0, hasta: 30.733, entrada: 1.367 },
    { nombre: "B.mp4", desde: 30.733, hasta: 61.467, entrada: 0 },
    { nombre: "C.mp4", desde: 61.467, hasta: 62.75, entrada: 0 },
  ] }));
  const r = require("child_process").spawnSync(process.execPath, [path.join(raiz, "herramientas", "desde_secuencia.js"),
    "--estado", path.join(tmp, "estado.json"), "--salida", path.join(tmp, "nueva.json"), "--fps", "30"], { encoding: "utf8" });
  fs.rmSync(tmp, { recursive: true, force: true });
  const salida = String(r.stdout || "") + String(r.stderr || "");
  const aviso = /FUERA DE LA GRILLA DE 30fps — (\d+) valor/.exec(salida);
  if (r.status !== 0) mal("`desde_secuencia.js` no corrió sobre el estado de prueba", salida.trim().split("\n").slice(-2).join(" | "));
  else if (!aviso || !/C\.mp4 hasta=62\.75/.test(salida)) mal("`desde_secuencia.js` no avisa un borde a medio cuadro", "62,75 a 30 fps es el cuadro 1882,5");
  else if (aviso[1] !== "1") mal(`\`desde_secuencia.js\` marca ${aviso[1]} valores fuera de la grilla, y sólo uno lo está`, "los otros son cuadros enteros redondeados al milisegundo, como los trae el estado");
  else ok("a 30 fps, tres cuadros redondeados al milisegundo pasan y el borde a medio cuadro avisa");
}

/* ---------- desde_secuencia: la lista vieja, y el fallo vacio ---------- */

titulo("desde_secuencia: encontrar la propuesta vieja, o FALLAR");

/*
 * Leía sólo `P.planos`, que es la clave que escribe ella misma. Las propuestas de un corporativo la
 * traen bajo `fragmentos`, así que `viejos` quedó vacío y los 65 planos de los tres videos
 * salieron marcados `nuevo`, sin una sola anotación. No falló ruidosamente: escribió tres
 * archivos VÁLIDOS y vacíos de contenido, y lo único que lo agarró fue contar las anotaciones
 * en la salida.
 *
 * Dos cosas, y la segunda importa más que la primera: que busque la lista bajo varios nombres,
 * y que si el archivo existe y no le saca ni un plano, SALGA CON ERROR. Un emparejamiento con
 * cero candidatos no es "todo es nuevo", es no haber podido hacer el trabajo.
 */
{
  const src = fs.readFileSync(path.join(raiz, "herramientas/desde_secuencia.js"), "utf8");
  const lee = /P\.planos \|\| P\.fragmentos \|\| P\.clips/.test(src);
  const sale = /!viejos\.length[\s\S]{0,600}?process\.exit\(1\)/.test(src);
  if (!lee) {
    mal("`desde_secuencia.js` busca la lista vieja bajo un solo nombre",
      "las propuestas no usan todas la misma clave; con la equivocada `viejos` queda vacío y " +
      "TODO sale marcado `nuevo` sin anotaciones, en silencio");
  } else if (!sale) {
    mal("`desde_secuencia.js` no falla cuando la propuesta vieja queda vacía",
      "seguir escribe una salida plausible y sin una sola anotación; ya pasó con 65 planos");
  } else {
    ok("busca la lista vieja bajo varios nombres y sale con error si queda vacía");
  }
}

/* ---------- comparar_corte: el caso que encontro el bug ---------- */

titulo("comparar_corte encuentra las cinco ediciones, y ni una mas");

/*
 * La primera version emparejaba por nombre + numero de aparicion y, sobre un corte donde un
 * mismo medio se usa cinco veces, mover UN clip renumero todas sus apariciones: informo 5
 * recortes donde habia 1, 5 cambios de in-point donde habia 1, y un clip movido "del 6o al 6o".
 * El emparejamiento por aparicion es CIRCULAR — el numero depende del orden y el orden es lo
 * que se quiere medir.
 *
 * Esa prueba se corrio a mano y no quedaba guardada, asi que un cambio en el emparejamiento no
 * tenia nada que lo agarre. Aca se construye el caso: un nombre repetido cinco veces, y encima
 * las cinco ediciones posibles. Se exige EXACTAMENTE una de cada una — la regresion no se ve
 * como un cero, se ve como cinco.
 */
{
  const H = path.join(raiz, "herramientas/comparar_corte.js");
  if (!fs.existsSync(H)) {
    mal("falta `herramientas/comparar_corte.js`");
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cmpcorte-"));
    const REP = "repetido.mp4";                 // el que se usa cinco veces
    /* La propuesta: 8 planos, cinco del mismo medio con in-points DISTINTOS —que es lo que da
     * identidad a cada instancia— y tres de medios sueltos. */
    const frag = [
      { clip: REP,       entrada: 10, dura: 4 },
      { clip: "a.mp4",   entrada: 0,  dura: 5 },
      { clip: REP,       entrada: 40, dura: 6 },
      { clip: "b.mp4",   entrada: 3,  dura: 3 },
      { clip: REP,       entrada: 70, dura: 4 },
      { clip: REP,       entrada: 95, dura: 5 },
      { clip: "c.mp4",   entrada: 8,  dura: 7 },
      { clip: REP,       entrada: 120, dura: 3 },
    ];
    fs.writeFileSync(path.join(dir, "prop.json"), JSON.stringify({ fragmentos: frag }));

    /* El timeline: las CINCO ediciones, cada una una sola vez.
     *   borrar   -> se saca "b.mp4"
     *   mover    -> el ultimo REP (entrada 120) pasa al puesto 2
     *   recortar -> "c.mp4" pierde 1,40s
     *   in-point -> el REP de entrada 40 pasa a 42,60
     *   agregar  -> entra "nuevo.mp4" al final                                              */
    let t = frag.filter((x) => x.clip !== "b.mp4").map((x) => ({ ...x }));
    const mov = t.pop();                                  // el REP de entrada 120
    t.splice(1, 0, mov);
    t.find((x) => x.clip === "c.mp4").dura -= 1.4;
    t.find((x) => x.clip === REP && x.entrada === 40).entrada = 42.6;
    t.push({ clip: "nuevo.mp4", entrada: 0, dura: 2 });
    let pos = 0;
    const clips = t.map((x) => {
      const c = { nombre: x.clip, pista: "V1", desde: pos, hasta: pos + x.dura, entrada: x.entrada, velocidad: 1 };
      pos += x.dura;
      return c;
    });
    fs.writeFileSync(path.join(dir, "est.json"), JSON.stringify({ clips }));

    let inf = null, err = null;
    try {
      inf = JSON.parse(execFileSync(process.execPath,
        [H, "--propuesta", path.join(dir, "prop.json"), "--estado", path.join(dir, "est.json"), "--json"],
        { encoding: "utf8" }));
    } catch (e) { err = String(e.stderr || e.message).trim(); }

    if (!inf) {
      mal("`comparar_corte.js` no corrio sobre el caso construido", err);
    } else {
      const c = {
        borrados: inf.borrados.length, agregados: inf.agregados.length,
        movidos: inf.movidos.length, recortados: inf.recortados.length,
        inPoint: inf.inPointCambiado.length,
      };
      const esperado = { borrados: 1, agregados: 1, movidos: 1, recortados: 1, inPoint: 1 };
      const mal_ = Object.keys(esperado).filter((k) => c[k] !== esperado[k]);
      if (mal_.length) {
        mal("`comparar_corte.js` no encuentra exactamente una de cada edicion: " +
            mal_.map((k) => k + " " + c[k] + " (esperado 1)").join(", "),
          "si recortados y inPoint dan 4 o 5, volvio a emparejar por numero de aparicion: " +
          "mover un clip renumera todas las apariciones de su nombre y el #1 del timeline deja " +
          "de ser el #1 de la propuesta");
      } else {
        ok("las cinco ediciones, una de cada una, sobre un nombre usado cinco veces");
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------- locucion.js: la key no se escribe, y el veredicto sale del estado ---------- */

titulo("locucion.js lee la key del entorno, verifica el wav de afuera y relee la colocacion");

/*
 * Cuatro propiedades, y las cuatro son de las que este repo ya pago en otro lado:
 *
 * 1. La key sale de `$ELEVENLABS_API_KEY` y NO se escribe en ningun archivo ni se pasa por
 *    argumento —quedaria en el historial de la shell y en `ps`—.
 * 2. El wav se mide con ffprobe antes de seguir: que la API conteste 200 no dice que el archivo
 *    este completo, y un wav truncado se coloca igual y aparece recien al reproducir.
 * 3. La colocacion manda la guarda `proyecto`, leida del foco si no viene por flag.
 * 4. Y el veredicto de la colocacion sale de RELEER la pista, no del mensaje de `insertar`.
 */
{
  const p = path.join(raiz, "herramientas/locucion.js");
  if (!fs.existsSync(p)) {
    mal("falta `herramientas/locucion.js`", "es la locucion con tiempos por palabra");
  } else {
    const src = fs.readFileSync(p, "utf8");
    const delEntorno = /process\.env\.ELEVENLABS_API_KEY/.test(src);
    // que no la guarde: el JSON de config no puede llevarla
    const noLaGuarda = !/JSON\.stringify\(\{[^}]*KEY/.test(src) && !/voz: VOZ[^}]*KEY/.test(src);
    const mideElWav = /ffprobe[\s\S]{0,200}format=duration[\s\S]{0,400}dur < 0\.1/.test(src);
    const guarda = /proyecto:\s*PROY/.test(src) && /proyectoNombre/.test(src);
    const releeEstado = /enviar\("clips"/.test(src) && /x\.pista === "A" \+ PISTA/.test(src);
    /* El voice changer NO devuelve timestamps, asi que los tiempos solo se pueden reusar si el
     * largo se respeto. La herramienta tiene que COMPARARLO y decirlo, no darlo por sentado:
     * medido delta 0,000s, pero eso es un caso y esto es una guarda. */
    const compараLargo = /durOriginal/.test(src) && /delta < 0\.15/.test(src) &&
                         /NO se pueden ` \+\s*`transferir/.test(src);
    if (!delEntorno || !noLaGuarda) {
      mal("`locucion.js` no toma la key SOLO del entorno",
        "una key en un archivo del proyecto se commitea sola; pasada por argumento queda en el " +
        "historial de la shell y en `ps`");
    } else if (!mideElWav) {
      mal("`locucion.js` no mide el wav de afuera antes de seguir",
        "que la API conteste 200 no dice que el archivo este completo, y un wav truncado se " +
        "coloca igual: el problema aparece recien reproduciendo");
    } else if (!guarda) {
      mal("`locucion.js` coloca sin mandar la guarda `proyecto`",
        "con el foco en otro proyecto le mete la locucion al material equivocado");
    } else if (!releeEstado) {
      mal("`locucion.js` juzga la colocacion por el mensaje y no por el estado",
        "hay que releer la pista y exigir que el clip este donde se pidio y mida lo que mide " +
        "el wav; el mensaje de `insertar` es un dato, no el veredicto");
    } else if (!compараLargo) {
      mal("`locucion.js` no comprueba que el voice changer respete el largo",
        "el voice changer no devuelve timestamps, asi que los tiempos de la grabacion solo " +
        "valen si la conversion no cambio la duracion; hay que compararlo y DECIRLO");
    } else {
      ok("key del entorno, wav medido, guarda de proyecto, colocacion releida y largo comparado");
    }
  }
}

/* ---------- sonido.js: el error viene con la extension del audio ---------- */

titulo("sonido.js detecta el error parseando, mide el wav, copia al lado del proyecto y relee");

/*
 * Cinco propiedades, y la primera es la que costo un falso positivo el mismo dia que se uso:
 *
 * 1. Un error de la API vuelve como JSON en el MISMO cuerpo donde vendria el audio, asi que hay
 *    que detectarlo INTENTANDO PARSEARLO. Buscar un `{` en los primeros bytes da falso positivo:
 *    el PCM crudo tiene ese byte adentro del audio.
 * 2. El wav se mide con ffprobe CONTRA LO PEDIDO. `duration_seconds` se respeta al centesimo, asi
 *    que una diferencia grande no es tolerancia: es un archivo truncado.
 * 3. El archivo se COPIA al lado del proyecto antes de importarlo. Un medio que vive en el
 *    scratchpad deja el proyecto apuntando a algo que se limpia solo — el mismo daño que el proxy
 *    adjuntado a una carpeta temporal, que encima no se puede soltar.
 * 4. La guarda `proyecto`, leida del foco si no viene por flag.
 * 5. Y el veredicto sale de RELEER la pista, no del mensaje de `insertar` — que ademas informa el
 *    conteo VIEJO de pistas cuando crea una.
 */
{
  const p = path.join(raiz, "herramientas/sonido.js");
  if (!fs.existsSync(p)) {
    mal("falta `herramientas/sonido.js`", "es la generacion de efectos de sonido");
  } else {
    const src = fs.readFileSync(p, "utf8");
    const delEntorno = /process\.env\.ELEVENLABS_API_KEY/.test(src) &&
                       !/"-d",\s*[\s\S]{0,80}KEY/.test(src);
    /* La deteccion tiene que PARSEAR, y no puede quedar mirando un caracter suelto. */
    const parsea = /JSON\.parse\(cabeza\)/.test(src) &&
                   !/cabeza\.(startsWith|indexOf)\(\s*["'`]\{/.test(src) &&
                   !/cabeza\[0\]/.test(src);
    const mideContraLoPedido = /ffprobe[\s\S]{0,220}format=duration/.test(src) &&
                               /Math\.abs\(dur - DURA\)/.test(src);
    const copiaAlLado = /copyFileSync/.test(src) &&
                        /copyFileSync[\s\S]{0,200}archivo = nuevo/.test(src) &&
                        src.indexOf("copyFileSync") < src.indexOf('enviar("importar"');
    const guarda = /proyecto:\s*PROY/.test(src) &&
                   /e\.info\s*&&\s*e\.info\.proyectoNombre/.test(src);
    const releeEstado = /enviar\("clips"/.test(src) && /x\.pista === "A" \+ PISTA/.test(src);
    if (!delEntorno) {
      mal("`sonido.js` no toma la key SOLO del entorno",
        "pasada en el cuerpo o por argumento queda en el historial de la shell y en `ps`");
    } else if (!parsea) {
      mal("`sonido.js` no detecta el error de la API parseando el cuerpo",
        "un error vuelve como JSON en el mismo lugar donde vendria el audio, y buscar un `{` en " +
        "los primeros bytes DA FALSO POSITIVO: el PCM crudo tiene ese byte adentro del audio. " +
        "Ya paso una vez");
    } else if (!mideContraLoPedido) {
      mal("`sonido.js` no compara la duracion del wav contra la pedida",
        "`duration_seconds` se respeta al centesimo, asi que una diferencia grande no es " +
        "tolerancia: es un archivo truncado, y truncado se coloca igual");
    } else if (!copiaAlLado) {
      mal("`sonido.js` importa el wav desde donde este, sin copiarlo al lado del proyecto",
        "un medio en una carpeta temporal deja el proyecto apuntando a algo que se limpia solo, " +
        "y Premiere lo marca offline recien al abrirlo la proxima vez");
    } else if (!guarda) {
      mal("`sonido.js` coloca sin mandar la guarda `proyecto` leida del foco",
        "con el foco en otro proyecto le mete el efecto al material equivocado");
    } else if (!releeEstado) {
      mal("`sonido.js` juzga la colocacion por el mensaje y no por el estado",
        "hay que releer la pista: `insertar` informa el conteo VIEJO de pistas cuando crea una, " +
        "asi que su mensaje no distingue un fracaso de una pista nueva");
    } else {
      ok("error parseado, wav medido contra lo pedido, copiado al lado del proyecto, guarda y relectura");
    }
  }
}

/* ---------- proxies.js: el perfil se ELIGE por proyecto y se INFORMA ---------- */

titulo("proxies.js ofrece prores, lo escribe en 10 bits 4:2:2, y dice que perfil uso");

/*
 * Encontrado por el editor GRADUANDO un videoclip: los proxies h264 le cambiaban el verde-magenta en
 * una mano. Y la medicion que yo habia hecho antes NO lo podia ver — compare promedios RGB y
 * percentiles de LUMA, que es justo donde una diferencia de CROMA no aparece.
 *
 * La causa, medida sobre dos clips: el material es LOG —el croma del cuadro entero se mueve
 * dentro de +-2 unidades de 128— y el proxy sale en 8 bits 4:2:0 contra el 10 bits 4:2:2 del
 * original. Sobre una senal de tres unidades el paso de cuantizacion es casi la senal, y
 * graduar la estira treinta veces.
 *
 *     perfil                |dV|    decodificar 3s   disco (132 min)
 *     h264 420 8 bits      0,433       0,14 s           10 GB
 *     ProRes 422 Proxy     0,204       0,18 s           25 GB
 *
 * ProRes gana en las dos cosas y cuesta 2,5x de disco. **Ninguno es el default correcto
 * siempre**: es una decision por proyecto —"donde importa el color, prores; para redes o
 * trabajos chicos, h264"— asi que lo que este chequeo exige no es un valor sino que la
 * eleccion EXISTA, sea explicita y quede en el log.
 */
{
  const p = path.join(raiz, "herramientas/proxies.js");
  if (!fs.existsSync(p)) {
    mal("falta `herramientas/proxies.js`", "es el generador de proxies");
  } else {
    const src4 = fs.readFileSync(p, "utf8");
    const hayPerfil = /opt\(\s*["'`]perfil/.test(src4) && /prores/.test(src4);
    /* Un perfil inventado NO se puede descartar en silencio: es una tanda de dos horas. */
    const rechaza = /PERFIL !== "h264"[\s\S]{0,600}process\.exit\(1\)/.test(src4);
    /* Y el ProRes tiene que pedir 10 bits 4:2:2 EXPLICITO: es lo unico que se compra. */
    const diezBits = /prores_ks[\s\S]{0,160}yuv422p10le/.test(src4);
    /* La extension sigue al codec: un .mp4 con ProRes adentro es la trampa del preset MooV
     * que ya esta anotada en CLAUDE.md, en otra herramienta. */
    const extSigue = /EXT\s*=\s*PERFIL === "prores" \? "mov" : "mp4"/.test(src4) &&
                     /_\$\{MARCA\}\.\$\{EXT\}/.test(src4);
    /* Y se INFORMA: una tanda larga con el perfil equivocado tiene que verse en el log. */
    const informa = /perfil \$\{PERFIL/.test(src4);
    if (!hayPerfil) {
      mal("`proxies.js` no ofrece el perfil ProRes",
        "sobre material LOG el h264 de 8 bits 4:2:0 duplica el error de croma, y eso se ve " +
        "recien al graduar. Lo encontro el editor, no ninguna medicion");
    } else if (!rechaza) {
      mal("`proxies.js` acepta un --perfil inventado en vez de rebotar",
        "una tanda de proxies son horas de maquina: un perfil descartado en silencio se " +
        "descubre cuando ya estan los 116 archivos hechos con el equivocado");
    } else if (!diezBits) {
      mal("`proxies.js` no pide 10 bits 4:2:2 explicito en el perfil prores",
        "es lo UNICO que se compra pagando 2,5x de disco; un ProRes de 8 bits no arregla nada");
    } else if (!extSigue) {
      mal("`proxies.js` no hace que la extension siga al codec",
        "un .mp4 con ProRes adentro es la misma trampa del preset MooV que ya esta anotada " +
        "en CLAUDE.md para `exportar`, cometida en otra herramienta");
    } else if (!informa) {
      mal("`proxies.js` no informa QUE PERFIL uso",
        "ninguno de los dos es el default correcto siempre, asi que una tanda de dos horas " +
        "con el perfil equivocado tiene que ser visible en el log");
    } else {
      ok("ofrece prores en 10 bits 4:2:2, rechaza un perfil inventado, la extension sigue al codec, y lo informa");
    }
  }
}

/* ---------- recargar.js: Premiere bloquea, UDT se ABRE y se TRAE AL FRENTE ---------- */

titulo("recargar.js abre UDT, lo trae al frente y recien ahi dispara el macro");

/*
 * Medido en frio el 2026-09-03, con Premiere y UDT cerrados y el latido de 5 horas.
 *
 * La causa de que "Load Bridge" no anduviera NO era el macro ni el tiempo de arranque de UDT:
 * era EL FOCO. Con UDT al frente en el instante del click, el panel arranco en 1 SEGUNDO.
 *
 * Y se pudo automatizar porque una afirmacion de CLAUDE.md era FALSA: decia que desde aca no se
 * puede traer UDT adelante, con tres metodos "probados". `activate` si funciona — no funciona
 * sobre UDT CERRADO, que es como se habia medido.
 *
 * Tres cosas y ninguna es opcional:
 *   1. Premiere BLOQUEA: el macro no lo abre y sin host no hay nada que cargar.
 *   2. UDT NO bloquea: se ABRE. Rechazar por UDT romperia un flujo que funciona.
 *   3. UDT se trae AL FRENTE antes del macro, que es lo que arreglo el problema real.
 */
{
  const p = path.join(raiz, "herramientas/recargar.js");
  if (!fs.existsSync(p)) {
    mal("falta `herramientas/recargar.js`", "es el que dispara el Load/Reload por Keyboard Maestro");
  } else {
    const src3 = fs.readFileSync(p, "utf8");
    /* SIN COMENTARIOS y en el CUERPO de `exigirPremiere`. La versión que buscaba
       `corriendo("Adobe Premiere Pro` en el archivo entero siguió pasando el 2026-09-25 con ese
       patrón ya sacado del código: lo citaba el comentario que explica por qué se sacó. */
    const limpio3 = src3.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const cuerpoExigir = (() => {
      const i = limpio3.indexOf("function exigirPremiere(");
      if (i === -1) return "";
      let d = 0;
      for (let k = limpio3.indexOf("{", i); k < limpio3.length; k++) {
        if (limpio3[k] === "{") d++;
        else if (limpio3[k] === "}") { d--; if (d === 0) return limpio3.slice(i, k + 1); }
      }
      return "";
    })();
    const bloqueaPremiere = /premiereAbierto\(\)\s*!==\s*false/.test(cuerpoExigir);
    const abreUDT = /function prepararUDT\(\)/.test(src3) &&
                    /!corriendo\(\s*["'`]UXP Developer[\s\S]{0,200}activate/.test(src3);
    /*
     * LA CLAVE: activate ANTES del macro. Sin esto vuelve el bug real.
     *
     * El ancla es `do script`, que es lo que DISPARA un macro, y no la cadena "Keyboard
     * Maestro Engine", que era lo que usaba hasta el 2026-09-19. Nombrar a KM no es
     * dispararle nada: en cuanto se agrego `ventanaAlFrente` —que le pide un token de
     * lectura, arriba en el archivo— la primera mencion quedo antes del activate y esta
     * guarda FALLO SOBRE CODIGO CORRECTO. Que es el peor modo de fallo de una guarda y el
     * que este repo ya pago con `[^)]*?`, con la ventana de 900 caracteres y con las cinco
     * que matchearon su propia prosa: medir por una cadena que aparece por otros motivos.
     */
    const iAct = src3.lastIndexOf("Adobe UXP Developer Tools\" to activate");
    const iMacro = src3.indexOf("do script");
    /*
     * Y EL ACTIVATE TIENE QUE SER INCONDICIONAL. Uno que viva solo adentro del
     * `if (!corriendo("UXP Developer"))` deja sin foco justamente el caso del bug real —UDT
     * ABIERTO pero atras—, que es el 90% de las veces.
     *
     * Encontrado por mutacion el 2026-09-19, y era un agujero VIEJO: sacando el activate de
     * afuera, la version que solo comparaba posiciones seguia diciendo ok porque `lastIndexOf`
     * caia en el de adentro del if. O sea que la guarda cubria "existe un activate en algun
     * lado" y no "UDT queda al frente siempre". Es la guarda contra el caso imaginado dejando
     * pasar el real, por enesima vez en este repo.
     */
    const cuerpoUDT = (() => {
      const i = src3.indexOf("async function prepararUDT(");
      if (i === -1) return "";
      let d = 0;
      for (let k = src3.indexOf("{", i); k < src3.length; k++) {
        if (src3[k] === "{") d++;
        else if (src3[k] === "}") { d--; if (d === 0) return src3.slice(i, k + 1); }
      }
      return "";
    })();
    const iIf = cuerpoUDT.indexOf("if (!corriendo(");
    let finIf = -1;
    if (iIf !== -1) {
      let d = 0;
      for (let k = cuerpoUDT.indexOf("{", iIf); k < cuerpoUDT.length; k++) {
        if (cuerpoUDT[k] === "{") d++;
        else if (cuerpoUDT[k] === "}") { d--; if (d === 0) { finIf = k; break; } }
      }
    }
    const activaSiempre = finIf !== -1 &&
      /Adobe UXP Developer Tools[^\n]*to activate/.test(cuerpoUDT.slice(finIf));
    const activaAntes = iAct !== -1 && iMacro !== -1 && iAct < iMacro;
    const esperaDeclarada = /ESPERA_UDT_MS/.test(src3) && /no es detectable|acceso de asistencia/i.test(src3);
    const usos = (src3.match(/porQueNoAndubo\(\)/g) || []).length;
    if (!bloqueaPremiere) {
      mal("`recargar.js` no bloquea cuando PREMIERE no esta abierto",
        "el panel corre ADENTRO de Premiere y el macro no lo abre: sin host el macro clickea al " +
        "vacio y el informe termina culpando al panel");
    } else if (!abreUDT) {
      mal("`recargar.js` no ABRE UDT cuando falta",
        "rechazar por UDT rompe un flujo que funciona —el macro tambien lo abre— y es el modo de " +
        "fallo mas caro para una guarda. Hay que abrirlo, no exigirlo");
    } else if (!activaAntes) {
      mal("`recargar.js` no trae UDT AL FRENTE antes de disparar el macro",
        "ES LA CAUSA REAL del bug: los macros clickean por IMAGEN, y con UDT al frente el panel " +
        "arranco en 1 segundo. `activate` funciona sobre UDT ya corriendo, aunque CLAUDE.md " +
        "afirmara lo contrario");
    } else if (!activaSiempre) {
      mal("`recargar.js` activa UDT solo cuando estaba CERRADO",
        "el bug real es UDT ABIERTO y atras, que es el caso normal: ahi el macro clickea por " +
        "imagen sobre una ventana tapada y el informe culpa al panel. El activate va afuera del " +
        "`if (!corriendo(...))`, no adentro");
    } else if (!esperaDeclarada) {
      mal("`recargar.js` no declara que la espera de UDT es FIJA",
        "no se puede detectar que UDT termino de inicializar: System Events no tiene acceso de " +
        "asistencia. Un numero fijo y dicho es mas honesto que un chequeo que no puede mirar");
    } else if (usos < 3) {
      mal("`recargar.js` informa el porque en un solo camino de fallo",
        "son DOS los caminos que fallan asi, el que CARGA de cero y el que RECARGA");
    } else {
      ok("Premiere bloquea, UDT se abre y se activa antes del macro, y la espera esta declarada");
    }
  }
}

/* ---------- recargar.js: un CARTEL de Premiere se puede ver, y no se puede adivinar ---------- */

titulo("recargar.js MIRA si hay un cartel de Premiere, y no lo da por ausente cuando no pudo mirar");

/*
 * Medido el 2026-09-18, cableado el 09-19. Un modal de Premiere es INVISIBLE por el panel: con
 * el dialogo en pantalla `estado` contesta su resumen completo, asi que desde este lado no se
 * nota nada. El 2026-09-11 eso termino con la carpeta de un proyecto todavia abierto borrada.
 *
 * Keyboard Maestro si lo ve: `%WindowName%1%` devuelve el titulo de la ventana del frente de la
 * app del frente, y un dialogo trae su propio nombre ("Project Settings") donde el proyecto
 * trae su ruta.
 *
 * Cuatro propiedades, y la primera es la que importa:
 *
 *   1. NO EXISTE "no hay cartel". Si no se pudo mirar, se dice. Un `esProyecto: true` por
 *      defecto seria el falso negativo de este repo por sexta vez, y el daño concreto es
 *      seguir trabajando sobre un Premiere trabado creyendo que esta sano porque contesta.
 *   2. Se comprueba que KM Engine CORRA antes de pedirle el token: un diagnostico no abre
 *      aplicaciones, y que no este corriendo es por si solo una causa de que nada ande.
 *   3. El hallazgo va en la TRABA, que es el texto que ve toda llamada que rebote despues.
 *      Ponerlo solo en la consola es dejarlo donde nadie lo lee.
 *   4. `porQueNoAndubo` mira KM Engine PRIMERO: sin el no se dispara NINGUN macro, y es lo
 *      mas barato de comprobar.
 */
{
  const p = path.join(raiz, "herramientas/recargar.js");
  if (!fs.existsSync(p)) {
    mal("falta `herramientas/recargar.js`", "es el que detecta el cartel que bloquea el Cmd+Q");
  } else {
    const src4 = fs.readFileSync(p, "utf8");
    /* Por CUERPO de funcion y no por ventana de caracteres: este repo ya tuvo una guarda que
       se paso a la funcion de al lado por cortar por tamaño. */
    const cuerpoDe = (nombre) => {
      const i = src4.indexOf(`function ${nombre}(`);
      if (i === -1) return "";
      let d = 0;
      for (let k = src4.indexOf("{", i); k < src4.length; k++) {
        if (src4[k] === "{") d++;
        else if (src4[k] === "}") { d--; if (d === 0) return src4.slice(i, k + 1); }
      }
      return "";
    };
    /* Sin comentarios NI strings: las cuatro cosas que se buscan se NOMBRAN en la prosa que las
       explica y en los mensajes de error, y este repo ya tuvo cinco guardas que matchearon su
       propia prosa —una de ellas por un literal de string—. */
    const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
      .replace(/"(?:[^"\\\n]|\\.)*"/g, '""').replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
      .replace(/`(?:[^`\\]|\\.)*`/g, "``");

    const vdp = limpiar(cuerpoDe("ventanaDePremiere"));
    const vaf = limpiar(cuerpoDe("ventanaAlFrente"));
    const pqn = limpiar(cuerpoDe("porQueNoAndubo"));

    /* 1. la rama de "el foco no esta en Premiere" tiene que devolver `miro: false`. Se mira la
          rama, no el archivo: un `miro: false` en otro lado no prueba nada. */
    const iRama = vdp.search(/if\s*\(\s*!\s*v\.app\s*\|\|\s*!\s*\/Premiere\//);
    const rama = iRama === -1 ? "" : vdp.slice(iRama, iRama + 260);
    const noInventa = iRama !== -1 && /miro\s*:\s*false/.test(rama) &&
                      /miro\s*:\s*false/.test(limpiar(cuerpoDe("ventanaDePremiere")).split("const titulo")[0]);
    /* Y que el camino de KM que no contesta tambien diga que no pudo. */
    const noInventaKM = /!v\.ok\)\s*return\s*\{\s*miro\s*:\s*false/.test(vdp);

    /* 2. KM Engine comprobado ANTES del token, por POSICION. */
    const iCorriendo = vaf.search(/corriendo\(\s*""\s*\)|corriendo\(/);
    const iToken = vaf.indexOf("process tokens");
    const iTokenReal = iToken !== -1 ? iToken : vaf.search(/osa\(/);
    const noLanzaKM = iCorriendo !== -1 && iTokenReal !== -1 && iCorriendo < iTokenReal;

    /* 3. la rama del cierre fallido MIRA, y el hallazgo entra en la traba.
     *
     * POR DELIMITADOR BALANCEADO, no por ventana de caracteres. Esto cortaba 3000 caracteres
     * desde `if (!cerro) {` y 700 desde `ponerTraba(`, y el 2026-09-21 documentar mejor esa
     * rama —se le agregaron el tope de 180s y la separacion entre "tardando" y "trabado"—
     * empujo el `ponerTraba(` fuera de los 3000 y la guarda fallo SOBRE CODIGO CORRECTO.
     *
     * Es la tercera vez en este repo que una guarda mide de menos por cortar por tamaño: ya
     * paso con los 900 caracteres de la guarda de secuencia y con los 400 del ojito. Una
     * ventana fija mide el LARGO del bloque, no su contenido, asi que crece el codigo y la
     * guarda se rompe sola. */
    const bloqueDesde = (txt, ancla, abre, cierra) => {
      const i = txt.indexOf(ancla);
      if (i === -1) return "";
      let d = 0;
      for (let k = txt.indexOf(abre, i); k >= 0 && k < txt.length; k++) {
        if (txt[k] === abre) d++;
        else if (txt[k] === cierra) { d--; if (d === 0) return txt.slice(i, k + 1); }
      }
      return "";
    };
    const ramaCierre = bloqueDesde(src4, "if (!cerro) {", "{", "}");
    const miraAlFallar = /ventanaDePremiere\(\)/.test(limpiar(ramaCierre));
    /* y `v.miro` tiene que estar DENTRO de los argumentos de `ponerTraba(...)`, no "cerca":
       lo que se exige es que el hallazgo viaje en la traba, no que este escrito al lado. */
    const argsTraba = bloqueDesde(ramaCierre, "ponerTraba(", "(", ")");
    const enLaTraba = argsTraba !== "" && /v\.miro/.test(limpiar(argsTraba));

    /* 4. KM Engine primero en el diagnostico. */
    const iKM = pqn.search(/corriendo\(/);
    const iRemota = pqn.indexOf("sesionRemotaJump");
    const kmPrimero = iKM !== -1 && iRemota !== -1 && iKM < iRemota;

    if (!noInventa || !noInventaKM) {
      mal("`ventanaDePremiere` da por AUSENTE un cartel que no pudo mirar",
        "es el falso negativo de este repo otra vez, y el mas caro de esta familia: el panel " +
        "sigue latiendo con el modal puesto, asi que 'no hay cartel' hace seguir trabajando " +
        "sobre un Premiere trabado. Las respuestas son tres: es el proyecto, es OTRA ventana, " +
        "o NO SE PUDO MIRAR");
    } else if (!noLanzaKM) {
      mal("`ventanaAlFrente` le pide el token a KM sin comprobar que este corriendo",
        "AppleScript LANZA la app al mandarle un `tell`, y un diagnostico no abre aplicaciones. " +
        "Ademas, que KM Engine no este corriendo es por si solo la causa de que ningun macro ande");
    } else if (!miraAlFallar) {
      mal("la rama del cierre fallido no MIRA si hay un cartel",
        "antes decia 'PUEDE haber un dialogo' y dejaba sin separar las dos causas, que mandan a " +
        "lugares distintos: el cartel se resuelve en pantalla y el macro en Keyboard Maestro. " +
        "Buscar del lado equivocado ya costo tres intentos y dos esperas de 60s");
    } else if (!enLaTraba) {
      mal("el hallazgo no entra en la TRABA, solo en la consola",
        "la traba es el texto que ve TODA llamada que rebote despues, o sea lo unico que alguien " +
        "va a leer mas tarde. Un dato que esta en la consola y no ahi es un dato que no esta");
    } else if (!kmPrimero) {
      mal("`porQueNoAndubo` no mira KEYBOARD MAESTRO ENGINE primero",
        "sin el no se dispara NINGUN macro y es lo mas barato de comprobar. Estaba descartado a " +
        "mano en cada diagnostico y nunca escrito, asi que se volvia a mirar cada vez");
    } else {
      ok("`recargar.js` mira el cartel, no lo inventa, no lanza KM, y lo pone en la traba");
    }
  }
}

/* ---------- recargar.js: el macro "corrió" y el Cmd+Q no llegó ---------- */

titulo("Con otra app al frente, `--reiniciar` prueba la otra vía, y si Premiere no recibió nada NO traba");

/*
 * 2026-10-22, un podcast: con WhatsApp al frente, Keyboard Maestro ejecutó «Cerrar Premiere» sin anotar falla, el
 * Cmd+Q no llegó, y `--reiniciar` esperó 180 s y trabó el transporte. Las dos decisiones son funciones puras y se
 * prueban CORRIÉNDOLAS: con la app al frente desconocida, o con una ventana que no es el proyecto —un cartel, un
 * título que no se pudo leer—, NO se afirma nada y queda el camino de siempre. Y la rama sin traba tiene que estar
 * ANTES de la espera de 180 s y no llamar a `ponerTraba`.
 */
{
  const p = path.join(raiz, "herramientas/recargar.js");
  const src = fs.readFileSync(p, "utf8");
  const tomar = (n) => {
    const i = src.indexOf("function " + n + "(");
    if (i === -1) return "";
    let d = 0;
    for (let k = src.indexOf("{", i); k < src.length; k++) {
      if (src[k] === "{") d++;
      else if (src[k] === "}") { d--; if (!d) return src.slice(i, k + 1); }
    }
    return "";
  };
  const vm = require("vm"), ctx = {};
  let f = null;
  try {
    vm.runInNewContext(tomar("macroNoLoActivo") + "\n" + tomar("sinCartelVisible") +
      "\nthis.m = macroNoLoActivo; this.s = sinCartelVisible;", ctx);
    f = ctx;
  } catch (e) { f = null; }
  const malos = [];
  if (!f || typeof f.m !== "function" || typeof f.s !== "function") {
    malos.push("no están `macroNoLoActivo` y `sinCartelVisible`");
  } else {
    const casosM = [[true, "WhatsApp", true], [true, "Adobe Premiere Pro 2026", false], [false, "WhatsApp", false],
      [null, "WhatsApp", false], [true, null, false], [true, "", false]];
    for (const [vivo, frente, quiere] of casosM)
      if (f.m(vivo, frente) !== quiere) malos.push(`macroNoLoActivo(${vivo}, ${JSON.stringify(frente)}) no da ${quiere}`);
    const proyecto = { titulo: "/Volumes/x/Prueba 2.prproj *", capa: 0 };
    const casosS = [[[proyecto], true], [[proyecto, { titulo: "File Import Failure", capa: 8 }], false],
      [[], false], [null, false], [[{ titulo: "", capa: 0 }], false]];
    for (const [vs, quiere] of casosS)
      if (f.s(vs) !== quiere) malos.push(`sinCartelVisible(${JSON.stringify(vs)}) no da ${quiere}`);
  }
  const limpio = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const iBloque = limpio.indexOf("if (macroNoLoActivo(premiereAbierto(), frente))");
  const iEspera = limpio.search(/for\s*\(\s*let\s+i\s*=\s*0\s*;\s*i\s*<\s*TOPE_CIERRE_S\s*;/);
  const iSin = limpio.indexOf("if (sinCartelVisible(vs)) {", iBloque);
  /* Por BLOQUE BALANCEADO, no hasta la primera llave: los `${…}` del mensaje también cierran llaves. */
  const balanceado = (txt, i) => {
    if (i === -1) return "";
    let d = 0;
    for (let k = txt.indexOf("{", i); k < txt.length; k++) {
      if (txt[k] === "{") d++;
      else if (txt[k] === "}") { d--; if (!d) return txt.slice(i, k + 1); }
    }
    return "";
  };
  const rama = balanceado(limpio, iSin);
  if (iBloque === -1) malos.push("`reiniciarPremiere` no mira si el macro activó a Premiere");
  else if (iEspera !== -1 && iBloque > iEspera) malos.push("lo mira DESPUÉS de esperar los 180 s");
  else if (!/cerrarConGuarda\(\)/.test(limpio.slice(iBloque, iSin === -1 ? undefined : iSin))) malos.push("no prueba la vía con guarda");
  else if (!/return false/.test(rama) || /ponerTraba\(/.test(rama)) malos.push("la rama sin cartel no vuelve sin trabar");
  if (malos.length) mal("`--reiniciar` con otra app al frente no se porta como debe", malos.join("\n         "));
  else ok("`--reiniciar` ve que el Cmd+Q no llegó, prueba la otra vía y, sin cartel, no traba el transporte");
}

/* ---------- recargar.js: esperar el cierre NO es esperar a ciegas ---------- */

titulo("La espera del cierre distingue «esta tardando» de «esta trabado», y solo traba el segundo");

/*
 * Medido el 2026-09-21 cerrando el proyecto de un videoclip —483 medios, secuencia de 227 clips—.
 * La espera era de 60s y Premiere tardo MAS: a los 60 todavia estaba escribiendo el .prproj
 * y a los ~160 ya no habia ningun proceso.
 *
 * El informe equivocado no era lo caro. Lo caro es que esa rama **pone la TRABA**, que rebota
 * TODA llamada del bridge hasta que alguien corra `--destrabar` mirando la pantalla. O sea
 * que un reinicio que salio BIEN dejaba el transporte bloqueado y un mensaje mandando a
 * buscar un cartel que no existia.
 *
 * El dato que separa los dos casos es el mtime del .prproj: si Premiere lo toco recien esta
 * guardando y hay que dejarlo; si hace rato que no lo toca y sigue vivo, algo lo frena.
 */

{
  const p = path.join(raiz, "herramientas/recargar.js");
  if (!fs.existsSync(p)) {
    mal("falta `herramientas/recargar.js`", "es el que cierra Premiere antes de reabrirlo");
  } else {
    const src = fs.readFileSync(p, "utf8");
    const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
      .replace(/"(?:[^"\\\n]|\\.)*"/g, '""').replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
      .replace(/`(?:[^`\\]|\\.)*`/g, "``");
    const bloque = (txt, ancla, abre, cierra) => {
      const i = txt.indexOf(ancla);
      if (i === -1) return "";
      let d = 0;
      for (let k = txt.indexOf(abre, i); k >= 0 && k < txt.length; k++) {
        if (txt[k] === abre) d++;
        else if (txt[k] === cierra) { d--; if (d === 0) return txt.slice(i, k + 1); }
      }
      return "";
    };
    const src_ = limpiar(src);

    /* 1. el tope, y que el bucle lo USE en vez de un literal. */
    const mTope = src_.match(/TOPE_CIERRE_S\s*=\s*(\d+)/);
    const tope = mTope ? Number(mTope[1]) : 0;
    const bucleUsaTope = /for\s*\(\s*let\s+i\s*=\s*0\s*;\s*i\s*<\s*TOPE_CIERRE_S\s*;/.test(src_);

    /* 2. dentro de la rama del cierre fallido: se LEE el mtime, y el flag NO trata el
          "no pude leer" como si estuviera guardando. Ese null es el lado por el que este
          repo ya pago un cuadro negro y un clip dado por activo. */
    const rama = limpiar(bloque(src, "if (!cerro) {", "{", "}"));
    const leeMtime = /haceCuantoCambio\(\s*ruta\s*\)/.test(rama);
    const mFlag = rama.match(/seguiaGuardando\s*=\s*([^;]+);/);
    const noNull = mFlag ? /!==\s*null/.test(mFlag[1]) : false;

    /* 3. LA PROPIEDAD QUE IMPORTA: mientras siga guardando, `ponerTraba` NO se alcanza.
          Se mira por BLOQUE BALANCEADO —la rama entera— y no por ventana de caracteres:
          esta misma tanda rompio una guarda que cortaba 3000 caracteres. */
    const ramaGuardando = bloque(rama, "if (seguiaGuardando) {", "{", "}");
    const cortaAntes = /return\s+false/.test(ramaGuardando);
    const sinTrabaAhi = ramaGuardando !== "" && !ramaGuardando.includes("ponerTraba(");
    const iRamaG = rama.indexOf("if (seguiaGuardando) {");
    const iTraba = rama.indexOf("ponerTraba(");
    const trabaDespues = iRamaG !== -1 && iTraba !== -1 && iRamaG < iTraba;

    if (tope < 180 || !bucleUsaTope) {
      mal("la espera del cierre volvio a ser corta o a estar cableada",
        "60s alcanzaban para un proyecto liviano y NO para uno de 483 medios, medido el\n         " +
        "2026-09-21. El tope es " + (tope || "(no se encontro TOPE_CIERRE_S)") +
        " y el bucle " + (bucleUsaTope ? "lo usa" : "NO lo usa"));
    } else if (!leeMtime) {
      mal("la rama del cierre fallido no mira si Premiere sigue GUARDANDO",
        "sin ese dato «esta tardando» y «esta trabado» se ven iguales, y la version vieja\n         " +
        "los daba los dos por «el macro no anduvo»");
    } else if (!noNull) {
      mal("`seguiaGuardando` trata «no pude leer el .prproj» como si estuviera guardando",
        "ese null tiene que ser su propio caso: si no se puede mirar, NO se puede afirmar que\n         " +
        "esta trabajando, y la traba deja de ponerse nunca. Es el falso negativo de este repo");
    } else if (!cortaAntes || !sinTrabaAhi || !trabaDespues) {
      mal("se traba el transporte aunque Premiere siga guardando",
        "es el daño real del bug: un reinicio SANO dejaba el bridge bloqueado hasta que\n         " +
        "alguien corriera `--destrabar`. Mientras el .prproj siga cambiando hay que salir\n         " +
        "ANTES de `ponerTraba`");
    } else {
      ok("la espera del cierre mira el .prproj, distingue tardar de trabarse, y solo traba lo segundo");
    }
  }
}

/* ---------- sonido.js: un ambiente que sale MUDO, y el clipping que no era ---------- */

titulo("sonido.js avisa si la generacion salio muda, y no llama clipping a un archivo silencioso");

/*
 * Medido el 2026-09-03 generando un ambiente de calle para un video de cliente. Se pidio
 * "very quiet upscale neighbourhood, no cars, no voices, no footsteps, barely audible" y el
 * modelo tomo los negativos al pie de la letra: salio SILENCIO. Media -70,1 dB, pico -54,6.
 *
 * La API contesta 200, el wav mide el largo pedido al centesimo, y no suena nada. O sea el
 * modo de fallar n1 de CLAUDE.md: la unica forma de agarrarlo es MIRAR EL NIVEL.
 *
 * Y encima el aviso que si aparecio estaba mal: informo "CLIPPEADO (flat 5,1)", porque un
 * archivo casi silencioso es plano por definicion. El flat factor solo no distingue
 * "aplastado contra el techo" de "no hay nada", asi que el clipping tiene que exigir tambien
 * un pico cerca de 0.
 */
{
  const p = path.join(raiz, "herramientas/sonido.js");
  if (!fs.existsSync(p)) {
    mal("falta `herramientas/sonido.js`", "es la generacion de efectos de sonido");
  } else {
    const src2 = fs.readFileSync(p, "utf8");
    const avisaMudo = /media\s*<\s*-5\d/.test(src2) && /MUDO/.test(src2);
    const clipConPico = /flat\s*>\s*5[\s\S]{0,80}pico[\s\S]{0,40}>\s*-1/.test(src2);
    if (!avisaMudo) {
      mal("`sonido.js` no avisa cuando la generacion sale MUDA",
        "pedir un ambiente con muchos negativos —'no cars, no voices, barely audible'— hace que " +
        "el modelo genere SILENCIO. La API contesta 200 y el wav mide el largo exacto, asi que " +
        "sin mirar el nivel se coloca y se descubre reproduciendo");
    } else if (!clipConPico) {
      mal("`sonido.js` llama CLIPPEADO a un archivo por su flat factor sin mirar el pico",
        "un archivo casi silencioso es plano por definicion: dio flat 5,1 con un pico de -54,6 dB " +
        "e informo clipping. El clipping exige flat alto Y pico cerca de 0");
    } else {
      ok("avisa si sale mudo, y el clipping exige flat alto y pico cerca de 0");
    }
  }
}

/* ---------- musica.js: el plan, la cola muda, y un chequeo que medía silencio ---------- */

titulo("musica.js mide la cola, controla contra el azar y no rankea derivadas de borde");

/*
 * Cinco propiedades, y las cinco son deudas de CLAUDE.md cobradas en una herramienta nueva.
 *
 * 1. La key sale del entorno Y VIAJA EN EL HEADER. `sonido.js` la pasa como argumento de `curl`
 *    y ahi queda visible en `ps` mientras dura el pedido; con `fetch` no hay argv que mirar.
 *
 * 2. El wav se mide de afuera en las TRES cosas que fallaron alguna vez: largo, tasa y canales.
 *    Medir solo el largo es lo que dejo pasar el mono cuatro entregas seguidas.
 *
 * 3. LA COLA. El modelo deja mudos los ultimos ~4s de lo que se le pide —medido cinco veces:
 *    4,25 · 4,00 · 4,75 · 2,50 · 3,75s— y el wav igual mide el largo EXACTO. No hay error y no
 *    hay aviso: solo se descubre reproduciendo el final. Si el tool no informa donde muere la
 *    musica, no hay nada que lo agarre.
 *
 * 4. EL CONTROL DE AZAR. Un salto de 3 dB en un limite pedido no significa nada por si solo: la
 *    mediana de 400 limites al azar del mismo archivo es 0,5 a 1,5 dB. Sin ese control, "hay un
 *    salto en los 5s" se lee como que el plan funciono.
 *
 * 5. Y LO QUE NO PUEDE VOLVER: la primera version rankeaba la DERIVADA de energia por ventana e
 *    informo "0 de 3 limites" sobre una musica que si seguia el arco pedido. Sus tres saltos mas
 *    grandes eran la musica arrancando desde silencio y la cola muriendose —artefactos de borde—
 *    asi que los limites reales nunca entraban al ranking. El chequeo exige que la medicion sea
 *    por MEDIA de tramo, no por derivada.
 */
{
  const p = path.join(raiz, "herramientas/musica.js");
  if (!fs.existsSync(p)) {
    mal("falta `herramientas/musica.js`", "es la generacion de musica con composition_plan");
  } else {
    const src = fs.readFileSync(p, "utf8");
    /* La key en el header del request, y NUNCA en un argv de curl. */
    const enHeader = /process\.env\.ELEVENLABS_API_KEY/.test(src) &&
                     /"xi-api-key":\s*KEY/.test(src) &&
                     !/"-H",\s*"xi-api-key/.test(src) &&
                     !/execFileSync\("curl"/.test(src);
    const parsea = /JSON\.parse\(buf\.slice\(/.test(src) &&
                   !/buf\.slice\([\s\S]{0,60}(startsWith|indexOf)\(\s*["'`]\{/.test(src);
    /* Las tres cosas, no solo el largo. */
    const mideTres = /Math\.abs\(dur - pedido\)/.test(src) &&
                     /tasa !== 48000/.test(src) && /can !== 2/.test(src);
    /* Donde MUERE la musica: la cola muda no la ve ninguna otra medicion. */
    const informaCola = /viva/.test(src) &&
                        /SE MUERE/.test(src) &&
                        /cola muda/.test(src);
    /* El control de azar, y que la medicion sea por media de tramo y no por derivada. */
    const controlAzar = /nulo/.test(src) && /400/.test(src) && /pct/.test(src);
    const porMedia = /arco\s*=\s*tramos\.map/.test(src) &&
                     !/paso\s*=\s*env\.map/.test(src) &&
                     !/orden\s*=\s*paso/.test(src);
    /* Exactamente uno de prompt / composition_plan: la API lo exige y un pedido ambiguo no se
     * resuelve eligiendo. */
    const unModo = /modos\.length !== 1/.test(src);
    const guarda = /proyecto:\s*PROY/.test(src) &&
                   /e\.info\s*&&\s*e\.info\.proyectoNombre/.test(src);
    const releeEstado = /enviar\("clips"/.test(src) && /x\.pista === "A" \+ PISTA/.test(src);
    if (!enHeader) {
      mal("`musica.js` no manda la key en el header del request",
        "del entorno no alcanza: pasada como argumento de curl queda visible en `ps` mientras " +
        "dura el pedido, que es lo que hace `sonido.js` y convendria cambiarle");
    } else if (!parsea) {
      mal("`musica.js` no detecta el error de la API parseando el cuerpo",
        "un error vuelve como JSON donde vendria el audio, y buscar un `{` en los primeros bytes " +
        "DA FALSO POSITIVO: el PCM crudo tiene ese byte adentro del audio");
    } else if (!mideTres) {
      mal("`musica.js` no mide las tres cosas del wav: largo, tasa y canales",
        "medir solo el largo es lo que dejo pasar el mono cuatro entregas seguidas, y un " +
        "`loudnorm` sin `-ar` escribe a 192 kHz que tambien suena mudo");
    } else if (!informaCola) {
      mal("`musica.js` no informa DONDE MUERE la musica",
        "el modelo deja mudos los ultimos ~4s de lo que se le pide —medido cinco veces— y el wav " +
        "mide el largo EXACTO igual. Sin este informe, pedir 90s entrega 86s de musica y 4 de " +
        "silencio, y eso solo se descubre reproduciendo el final");
    } else if (!controlAzar) {
      mal("`musica.js` informa saltos sin control de azar",
        "la mediana de 400 limites al azar del mismo archivo es 0,5 a 1,5 dB, asi que un salto " +
        "de 3 dB en un limite pedido NO prueba que el plan haya puesto una transicion ahi");
    } else if (!porMedia) {
      mal("`musica.js` mide los tramos por derivada por ventana y no por media",
        "esa version ya existio e informo `0 de 3 limites` sobre una musica que SI seguia el " +
        "arco: sus saltos mas grandes eran la musica arrancando desde silencio y la cola " +
        "muriendose, o sea artefactos de borde, y los limites reales no entraban al ranking");
    } else if (!unModo) {
      mal("`musica.js` no exige exactamente uno de --texto / --pedir-plan / --plan",
        "la API acepta `prompt` o `composition_plan`, no los dos, y un pedido ambiguo no se " +
        "resuelve eligiendo por el tool");
    } else if (!guarda) {
      mal("`musica.js` coloca sin mandar la guarda `proyecto` leida del foco",
        "con el foco en otro proyecto le mete la cama musical al video equivocado");
    } else if (!releeEstado) {
      mal("`musica.js` juzga la colocacion por el mensaje y no por el estado",
        "hay que releer la pista: `insertar` informa el conteo VIEJO de pistas cuando crea una");
    } else {
      ok("key en el header, wav medido en tres ejes, cola informada, azar controlado y medicion por media");
    }
  }
}

/* ---------- el audio que se entrega va a DOS CANALES ---------- */

titulo("locucion.js, sonido.js y musica.js escriben ESTEREO: un wav mono se reproduce mudo");

/*
 * Medido el 2026-09-02, y costo cuatro entregas. Un wav —o un aac— MONO se reproduce MUDO en el
 * visor del usuario. No hay error de ninguna de las dos partes: el archivo esta bien, tiene voz
 * de punta a punta y transcribe el guion; simplemente no suena. `afinfo` lo delata con un
 * `afinfo` lo delata con un "1 ch" — y OJO, no con el "no channel layout" de la linea de
 * abajo, que un estereo que funciona tambien informa. Medido el 2026-09-03.
 *
 * Lo peor fue el diagnostico: se atribuyo primero a la tasa de muestreo —que TAMBIEN estaba mal,
 * ver la nota del `loudnorm` en CLAUDE.md— se arreglo eso, y el sintoma no se movio. O sea que
 * habia dos defectos encimados y el primero explicaba lo suficiente como para parecer la causa.
 *
 * Una voz es mono por naturaleza y duplicar el canal es puro disco, pero saca de encima un modo
 * de fallo que no avisa por ningun lado.
 */
{
  for (const n of ["locucion", "sonido", "musica"]) {
    const p = path.join(raiz, `herramientas/${n}.js`);
    if (!fs.existsSync(p)) continue;
    const src = fs.readFileSync(p, "utf8");
    /* No alcanza con que la cadena "-ac" aparezca: tiene que estar en la llamada que ESCRIBE el
     * wav, y con valor 2.
     *
     * Y NO alcanza con buscar `-ac 1` en todo el archivo, que fue la primera version y dio un
     * FALSO POSITIVO sobre `musica.js`: ese tool decodifica a MONO a proposito para medir la
     * envolvente de RMS, que es analisis y no un entregable. Un chequeo que matchea de mas da un
     * veredicto equivocado, no un silencio — el corolario de CLAUDE.md, cobrado otra vez.
     *
     * La distincion que sirve: una llamada a ffmpeg que termina en `"-"` escribe a STDOUT y es
     * analisis (decodificar para medir, o `-f null -` para astats). Las demas escriben un archivo,
     * y son las unicas donde `-ac` importa. */
    const llamadas = src.match(/(?:execFileSync|spawnSync)\("ffmpeg",\s*\[[\s\S]*?\]/g) || [];
    const escriben = llamadas.filter((c) => !/"-"\s*\]$/.test(c.trim()));
    const dosCanales = escriben.length > 0 && escriben.some((c) => /"-ac",\s*"2"/.test(c));
    const monoSuelto = escriben.some((c) => /"-ac",\s*"1"/.test(c));
    if (!dosCanales || monoSuelto) {
      mal(`\`${n}.js\` no escribe el wav en estereo`,
        "un wav MONO se reproduce MUDO en el visor del usuario, sin error de ninguna de las dos " +
        "partes: el archivo tiene voz y transcribe bien, y no suena. Costo cuatro entregas, y " +
        "las cuatro veces se midio duracion y nivel, que era lo que no fallaba");
    } else {
      ok(`${n}.js escribe el wav a dos canales`);
    }
  }
}

/* ---------- las claves de los OBJETOS anidados tambien rebotan ---------- */

titulo("Un `entrada` inventado adentro de un fragmento NO se descarta en silencio");

/*
 * La guarda de 2026-08-28 cerro las claves de PRIMER NIVEL. Adentro de los objetos seguia
 * abierta, y se cobro el 2026-09-02: a `armarSecuencia` se le paso
 * `fragmentos: [{desde: 0, hasta: 77, entrada: 1855}]` y el `entrada` se descarto sin avisar.
 * Los fragmentos son {desde, hasta} en segundos de la FUENTE, asi que la secuencia quedo con
 * el clip en el segundo CERO del material en vez de en el minuto 31 — y como el verbo informo
 * "1 de 1 fragmentos", se leyo como exito. Costo rearmar 14 secuencias.
 *
 * Y la tabla se DERIVA del codigo, igual que PARAMS_DE: se vuelven a extraer las claves que
 * cada verbo lee de esos objetos, y si no coinciden el test falla. Una tabla escrita a mano se
 * desactualiza y entonces la guarda rechaza llamadas CORRECTAS, que es el peor modo de fallo
 * para una guarda.
 */
{
  const src = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
  const m = src.match(/const CLAVES_DE_OBJETO = \{([\s\S]*?)\n  \};/);
  if (!m) {
    mal("no esta la guarda de claves anidadas en el despachador",
      "un parametro inventado adentro de un fragmento se descarta en silencio, y el verbo " +
      "informa exito sobre una llamada que no hizo lo que se le pidio");
  } else {
    /* que la guarda se ejecute ANTES de tocar nada */
    const iGuarda = src.indexOf("const CLAVES_DE_OBJETO");
    const iVerbo  = src.search(/(?:return|const r =) await fn\(p\);/);
    const antes = iGuarda > 0 && iVerbo > iGuarda;
    /* y que las claves declaradas sean las que el verbo LEE de verdad */
    const declaradas = {};
    for (const par of m[1].matchAll(/(\w+):\s*\{([^}]*)\}/g)) {
      const verbo = par[1], campos = {};
      for (const c of par[2].matchAll(/(\w+):\s*\[([^\]]*)\]/g))
        campos[c[1]] = c[2].split(",").map((x) => x.trim().replace(/"/g, "")).filter(Boolean);
      declaradas[verbo] = campos;
    }
    const problemas = [];
    for (const verbo of Object.keys(declaradas)) {
      for (const campo of Object.keys(declaradas[verbo])) {
        /* las claves que el codigo lee: `const X = campo[i]` y despues `X.clave` */
        /* Se busca SOLO adentro del cuerpo del verbo. Buscar en todo el archivo daba un
         * falso positivo grande: `marcadores` tambien recorre una variable `lista`, y el
         * chequeo reportaba que `keyframe.lista` leia `guid`, `getStart` y `colorNombre`.
         * Es el corolario de este archivo otra vez — una guarda que matchea de mas produce
         * un veredicto equivocado, no un silencio. */
        const iFn = src.indexOf(`async function ${verbo}(`);
        if (iFn < 0) continue;
        let iFin = src.indexOf("\nasync function ", iFn + 10);
        if (iFin < 0) iFin = src.length;
        const cuerpo = src.slice(iFn, iFin);
        const leidas = new Set();
        const re = new RegExp(`(?:const|let)\\s+(\\w+)\\s*=\\s*${campo}\\[`, "g");
        let mm;
        while ((mm = re.exec(cuerpo))) {
          const v = mm[1], seg = cuerpo.slice(mm.index, mm.index + 2500);
          for (const k of seg.matchAll(new RegExp(`\\b${v}\\.(\\w+)`, "g"))) leidas.add(k[1]);
        }
        if (!leidas.size) continue;   // no se pudo leer: no se inventa un veredicto
        const faltan = [...leidas].filter((k) => declaradas[verbo][campo].indexOf(k) === -1);
        if (faltan.length) problemas.push(`${verbo}.${campo} LEE ${faltan.join(", ")} y no esta(n) declarada(s)`);
      }
    }
    if (!antes) {
      mal("la guarda de claves anidadas no corre antes de ejecutar el verbo",
        "una llamada mal escrita no tiene que hacer nada, ni siquiera a medias");
    } else if (problemas.length) {
      mal("la tabla de claves anidadas no coincide con lo que el codigo lee",
        problemas.join(" · ") + ". Una tabla desactualizada rechaza llamadas CORRECTAS, que es " +
        "peor que no tener guarda");
    } else {
      ok(`claves anidadas vigiladas en ${Object.keys(declaradas).length} verbo(s), y la tabla coincide con el codigo`);
    }
  }
}

/*
 * Y DESDE MCP TAMBIÉN, que era por donde seguía abierto (2026-09-24).
 *
 * La guarda de arriba vive en el PANEL, y desde las herramientas MCP no llegaba: zod descarta por
 * defecto las claves que el schema no declara, y `soloEstas` endurecía sólo el primer nivel. Así que
 * una clave inventada adentro de un fragmento se perdía ANTES de que el panel pudiera rebotarla. Y
 * peor: `capas` no declaraba `pistaAudio`, que el panel sí lee y USO.md documenta, así que pedirlo
 * desde MCP lo tiraba sin aviso y el audio caía en otra pista.
 *
 * Se mira en tiempo de ejecución, sobre los schemas registrados y pasados a JSON Schema: todo objeto,
 * en cualquier nivel, con `additionalProperties: false`. Y las claves de cada campo anidado tienen que
 * ser las MISMAS que acepta el panel: una de menos es una capacidad que desde MCP no existe.
 */
titulo("Las claves de adentro de los objetos también rebotan desde MCP, y son las del panel");

{
  let servidor = null, zod = null, error = null;
  try {
    servidor = require(path.join(raiz, "server", "index.js")).server;
    zod = require(require.resolve("zod", { paths: [path.join(raiz, "server")] })).z;
  } catch (e) { error = e.message; }
  const tools = servidor && servidor._registeredTools;
  if (error) {
    /* Si el servidor no carga, la falla ya la contó «server/index.js NO carga», y es la misma causa
       —en un clon recién bajado, falta `npm install`—. Contarla dos veces le mentiría a la lista de
       tres fallas esperadas del README. Pero tampoco es un ok: se dice que no corrió. */
    console.log("  NO CORRIÓ  los schemas no se pudieron leer porque el servidor no carga (ver arriba): " + error.split("\n")[0]);
  } else if (!tools || !zod || typeof zod.toJSONSchema !== "function") {
    mal("no se pudieron leer los schemas registrados del servidor", error || "sin `_registeredTools` o sin `z.toJSONSchema`: la guarda no puede correr");
  } else {
    const flojos = [], sinConvertir = [];
    const esquemas = {};
    for (const nombre of Object.keys(tools)) {
      let js = null;
      /* Con `io: "input"`, que es lo que zod ACEPTA. Sin eso da el schema de SALIDA, donde un objeto
         flojo también sale `additionalProperties: false` —lo que sobra ya se descartó—, y esta guarda
         pasaba sin `.strict()`: salió ciega en la primera prueba por mutación. */
      try { js = zod.toJSONSchema(tools[nombre].inputSchema, { io: "input" }); } catch (e) { sinConvertir.push(nombre); continue; }
      esquemas[nombre] = js;
      const pasear = (nodo, ruta) => {
        if (!nodo || typeof nodo !== "object") return;
        if (nodo.type === "object" && nodo.properties && nodo.additionalProperties !== false) flojos.push(ruta);
        for (const [k, v] of Object.entries(nodo.properties || {})) pasear(v, ruta + "." + k);
        if (nodo.items) pasear(nodo.items, ruta + "[]");
        for (const alt of [].concat(nodo.anyOf || [], nodo.oneOf || [], nodo.allOf || [])) pasear(alt, ruta);
      };
      pasear(js, nombre);
    }

    /* Las claves anidadas del panel, de la misma tabla que mira la guarda de arriba. */
    const mc = srcComandos.match(/const CLAVES_DE_OBJETO = \{([\s\S]*?)\n  \};/);
    const delPanelAnidadas = {};
    if (mc) for (const par of mc[1].matchAll(/(\w+):\s*\{([^}]*)\}/g)) {
      delPanelAnidadas[par[1]] = {};
      for (const c of par[2].matchAll(/(\w+):\s*\[([^\]]*)\]/g))
        delPanelAnidadas[par[1]][c[1]] = c[2].split(",").map((x) => x.trim().replace(/"/g, "")).filter(Boolean);
    }
    /* Qué herramienta llama a qué verbo, por su bloque en el fuente. */
    const bloques = srcServidor.split(/registerTool\(/).slice(1);
    const desparejos = [];
    for (const b of bloques) {
      const nom = (/^\s*"(premiere_[a-z_]+)"/.exec(b) || [])[1];
      if (!nom || !esquemas[nom]) continue;
      const verbos = [...new Set([...b.matchAll(/enviar\(\s*"(\w+)"/g)].map((x) => x[1]))];
      for (const v of verbos) {
        for (const [campo, delPanel] of Object.entries(delPanelAnidadas[v] || {})) {
          const prop = (esquemas[nom].properties || {})[campo];
          if (!prop) continue;   // la herramienta no expone ese campo: no hay nada que emparejar
          const items = prop.items || (prop.anyOf || []).map((x) => x.items).find(Boolean);
          const deMcp = Object.keys((items && items.properties) || {});
          const faltan = delPanel.filter((k) => deMcp.indexOf(k) === -1);
          const sobran = deMcp.filter((k) => delPanel.indexOf(k) === -1);
          if (faltan.length || sobran.length)
            desparejos.push(`${nom}.${campo}` + (faltan.length ? ` no declara ${faltan.join(", ")}` : "") + (sobran.length ? ` declara ${sobran.join(", ")} que el panel no lee` : ""));
        }
      }
    }
    if (sinConvertir.length) {
      mal("hay schemas que no se pudieron pasar a JSON Schema", sinConvertir.join(", ") + " — sin eso esta guarda no los mira");
    } else if (flojos.length) {
      mal("hay objetos de los schemas MCP que descartan claves en silencio", flojos.slice(0, 6).join(", ") +
        " — `.strict()` en cada `z.object`, también adentro de los arrays");
    } else if (!mc) {
      mal("no se encontró CLAVES_DE_OBJETO en el panel para emparejar las claves anidadas");
    } else if (desparejos.length) {
      mal("las claves anidadas de MCP no son las que acepta el panel", desparejos.join(" · "));
    } else {
      ok(`los ${Object.keys(esquemas).length} schemas rechazan claves inventadas en todos los niveles, y las anidadas son las del panel`);
    }
  }
}

/* ---------- copiarEfecto avisa que NO copia: comparte la instancia ---------- */

titulo("copiarEfecto avisa que el componente queda COMPARTIDO, no copiado");

/*
 * `createAppendComponentAction(comp)` con un componente de OTRO clip no lo copia: lo COMPARTE.
 * Medido el 2026-09-01 entre dos secuencias: se escribio Exposure 2,5 en el destino y el ORIGEN
 * paso a leer 2,5.
 *
 * El nombre del verbo dice "copiar" y eso invita a usarlo para replicar un look y despues
 * retocarlo — que es justamente lo que rompe el montaje de origen, en silencio y en otra
 * secuencia que uno no esta mirando. Mientras el verbo se llame asi, el aviso es obligatorio.
 */
{
  const src = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
  const fn = (src.match(/async function copiarEfecto[\s\S]*?\n}/) || [""])[0];
  const avisa = /NO ES UNA COPIA, ES LA MISMA INSTANCIA/.test(fn);
  if (!fn) {
    mal("no se encontró `copiarEfecto`", "es el verbo que comparte componentes entre clips");
  } else if (!avisa) {
    mal("`copiarEfecto` no avisa que el componente queda COMPARTIDO",
      "no copia: comparte la instancia, así que retocar el look en el destino cambia el " +
      "montaje de ORIGEN, en silencio y en otra secuencia. Medido: Exposure 2,5 escrito en el " +
      "destino se leyó 2,5 en el origen");
  } else {
    ok("avisa en el resumen que la instancia queda compartida entre los dos clips");
  }
}

/* ---------- la pista de un clip sale de getTrackIndex, no de recorrer buscando ---------- */

titulo("ubicarPistaDeClip pregunta getTrackIndex, y el respaldo NO elige entre gemelos");

/*
 * Un alt-drag hacia arriba deja el mismo medio, en el mismo instante, en dos pistas. El
 * recorrido por nombre + tiempo matchea las dos y devolvia la MAS BAJA. Medido en Premiere
 * 26.3.2: MM5165.MP4 en V1[37] y V12[0], las dos 62,48-63,44s; con el de V12 seleccionado el
 * bridge informaba V1.
 *
 * Dos mitades, y la segunda es la que se olvida: que use `getTrackIndex()`, Y que el respaldo
 * —que sigue ahi por si una version no expone el metodo— devuelva -1 ante dos coincidencias en
 * vez de la primera. Un indice equivocado es peor que ninguno.
 */
{
  const src = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
  const fn = (src.match(/async function ubicarPistaDeClip[\s\S]*?\n}/) || [""])[0];
  const pregunta = /clip\.getTrackIndex\(\)/.test(fn);
  // el respaldo tiene que RENDIRSE con dos, no quedarse con la primera
  const noElige = /encontrada !== -1[\s\S]{0,60}?return -1/.test(fn);
  if (!fn) {
    mal("no se encontró `ubicarPistaDeClip` en plugin/lib/comandos.js",
      "es la que decide en qué pista está el clip seleccionado");
  } else if (!pregunta) {
    mal("`ubicarPistaDeClip` no usa `getTrackIndex()`",
      "recorrer buscando por nombre + tiempo devuelve la pista MÁS BAJA cuando el clip está " +
      "duplicado en dos pistas, y eso informa una pista que no es");
  } else if (!noElige) {
    mal("el respaldo de `ubicarPistaDeClip` elige la primera coincidencia",
      "con dos gemelos tiene que devolver -1: un índice equivocado es peor que ninguno, " +
      "porque el que lo lea después actúa sobre la pista que no es");
  } else {
    ok("pregunta getTrackIndex, y el respaldo se rinde ante gemelos en vez de adivinar");
  }
}

/* ---------- proxies.js: la guarda de proyecto, el veredicto releido, y emparejar por duracion ---------- */

titulo("proxies.js manda la guarda `proyecto`, juzga por el ESTADO y empareja por DURACION");

/*
 * Adjuntar un proxy NO TIENE VUELTA: la API no expone `detachProxy`. Eso hace que las tres
 * propiedades de abajo no sean higiene sino seguridad, y las tres se pagaron el 2026-09-01
 * adjuntando los 127 de un institucional:
 *
 * 1. La guarda `proyecto` NO se mandaba. Existia en el despachador y la herramienta no la
 *    usaba: con el foco en otro proyecto habria enganchado proxies al material equivocado.
 * 2. Contaba `ok++` cuando la llamada no tiraba, sin leer el resumen —que trae el antes/despues
 *    y la ruta—. Es el modo de fallar nº1 de CLAUDE.md dentro del repo.
 * 3. Emparejaba solo por nombre y con la extension clavada. 26 de los 127 proxies traen un `_1`
 *    de mas, asi que por prefijo se habrian enganchado al clip VECINO. Decide la DURACION.
 */
{
  const p = path.join(raiz, "herramientas/proxies.js");
  const src = fs.readFileSync(p, "utf8");
  const llamada = (src.match(/enviar\(\s*"proxy"[\s\S]{0,240}?\)/) || [""])[0];

  const mandaGuarda = /proyecto:\s*PROYECTO/.test(llamada);
  // La LECTURA, no la palabra: `proyectoNombre` aparece tambien en el texto del error, asi que
  // buscarla a secas hace que el chequeo se confirme con su propia prosa. Ya paso hoy con el de
  // getProyectoYSecuencia; es el corolario de CLAUDE.md sobre guardas, cometido en una guarda.
  const leeElFoco = /e\.info\s*&&\s*e\.info\.proyectoNombre/.test(src);
  // el ok++ tiene que estar DENTRO de un if que mire el resumen, no suelto tras el enviar
  const juzgaEstado = /→ true/.test(src) && /includes\(h\.archivo\)/.test(src) &&
                      /if\s*\([^)]*→ true[\s\S]{0,120}?ok\+\+/.test(src);
  const porDuracion = /Math\.abs\(d - durOrig\) < 0\.2/.test(src);
  const rechazaAmbiguo = /ambiguos\.push/.test(src) && !/buenos\[0\][\s\S]{0,80}buenos\.length > 1/.test(src);

  if (!mandaGuarda) {
    mal("`proxies.js` adjunta SIN mandar la guarda `proyecto`",
      "con el foco en otro proyecto engancha proxies al material equivocado, y no hay " +
      "`detachProxy` para sacarlos");
  } else if (!leeElFoco) {
    mal("`proxies.js` no sabe deducir el proyecto del foco",
      "una guarda que hay que acordarse de pasar por flag es una guarda que no esta cuando hace falta");
  } else if (!juzgaEstado) {
    mal("`proxies.js` cuenta un adjuntado sin releer el estado",
      "que `enviar` no tire no prueba que el proxy haya quedado: el verbo devuelve " +
      "`tiene: false → true` y la ruta, y hay que exigir las dos");
  } else if (!porDuracion) {
    mal("`proxies.js` empareja proxies externos sin comprobar la DURACION",
      "el nombre es una hipotesis: 26 de los 127 de un institucional traen un `_1` de mas y por " +
      "prefijo se enganchan al clip vecino, sin error y sin vuelta");
  } else if (!rechazaAmbiguo) {
    mal("`proxies.js` no rechaza el emparejamiento ambiguo",
      "con dos candidatos que coinciden en duracion, elegir uno es adivinar en una operacion " +
      "irreversible");
  } else {
    ok("manda la guarda, relee el estado y decide por duracion (ambiguo = no se adjunta)");
  }
}

/* ---------- parchear_corte: apunta por tiempo, y NO escribe si algo no cierra ---------- */

titulo("parchear_corte apunta por TIEMPO y aborta sin escribir si la verificacion falla");

/*
 * Existe para no re-planificar despues de una revision: un armado sale de un plan con algo de azar,
 * asi que replanificar cambia TODOS los planos —incluidos los que el usuario no critico— y su
 * revision, que es lo mas caro del proceso, se pierde. Las notas se aplican como OPERACIONES.
 *
 * Dos cosas tienen que estar y las dos se pagaron:
 *
 * 1. Las operaciones apuntan POR TIEMPO, no por indice. Cada `partir` inserta un fragmento y corre
 *    los indices siguientes, asi que una lista escrita con indices se desalinea sola a la segunda
 *    operacion: la primera version dejo una duracion de -9,08s.
 *
 * 2. Si la verificacion encuentra algo, NO ESCRIBE. Un plan a medias que igual se guarda es peor
 *    que uno que no se guarda: se coloca en Premiere y el problema aparece mirando el video.
 */
{
  const p = path.join(raiz, "herramientas/parchear_corte.py");
  if (!fs.existsSync(p)) {
    mal("falta `herramientas/parchear_corte.py`",
      "sin el, cada correccion de un armado obliga a re-planificar y se pierde la revision");
  } else {
    const src = fs.readFileSync(p, "utf8");
    const porTiempo = /def cual\(t\)/.test(src) && /op\["en"\]/.test(src);
    const noIndice = !/op\["i"\]/.test(src);
    const abortaAntes = /if prob:[\s\S]{0,400}?sys\.exit\(1\)/.test(src) &&
                        src.search(/if prob:/) < src.search(/json\.dump/);
    const sincro = /entrada.*desde.*des\[/.test(src) || /x\["desde"\] - des\[/.test(src);
    if (!porTiempo || !noIndice) {
      mal("`parchear_corte.py` no apunta las operaciones por TIEMPO",
        "con indices, cada `partir` corre los siguientes y la lista se desalinea sola: " +
        "ya dejo una duracion de -9,08s");
    } else if (!abortaAntes) {
      mal("`parchear_corte.py` escribe el plan aunque la verificacion encuentre problemas",
        "un plan a medias que se guarda igual se coloca en Premiere, y el problema aparece " +
        "recien mirando el video");
    } else if (!sincro) {
      mal("`parchear_corte.py` no recalcula `entrada` a partir del desfase",
        "en material sincronizado el in-point NO es una eleccion: elegir otro desincroniza en " +
        "silencio, porque el clip mide lo mismo y nada avisa");
    } else {
      ok("apunta por tiempo, recalcula la sincronia y no escribe si algo no cierra");
    }
  }
}

/* ---------- estado no exige secuencia · importar mira si el proyecto crecio ---------- */

titulo("estado informa el proyecto aunque no haya secuencia activa");

/*
 * `estado` usaba `getProyectoYSecuencia`, asi que en un proyecto recien creado tiraba "Hay un
 * proyecto abierto pero ninguna secuencia activa": el verbo de ORIENTACION negandose justo cuando
 * mas falta hace saber donde se esta parado. Aparecio el 2026-08-29 probando `crearProyecto`.
 */
{
  const src = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
  const i = src.indexOf("async function estado()");
  /* Se corta en la funcion SIGUIENTE: una ventana fija de N caracteres se mete en el cuerpo de
     la de al lado —que si llama a getProyectoYSecuencia— y el chequeo falla sobre codigo bueno. */
  const sig = src.indexOf("\nasync function ", i + 10);
  const cuerpo = i === -1 ? "" : src.slice(i, sig === -1 ? i + 2200 : sig);
  if (i === -1) {
    mal("no se encontro `estado` en comandos.js", "el chequeo quedo apuntando a la nada");
  /* La LLAMADA, no la palabra: el comentario que explica por que ya no se usa la menciona, y un
     match flojo hacia fallar el chequeo sobre codigo bueno. Ya paso, en este mismo chequeo. */
  } else if (/await\s+getProyectoYSecuencia\s*\(/.test(cuerpo)) {
    mal("`estado` vuelve a exigir una secuencia activa",
      "en un proyecto sin secuencias tira en vez de informar, que es lo contrario de lo que " +
      "tiene que hacer el verbo de orientacion");
  } else if (!/SIN SECUENCIA ACTIVA/.test(cuerpo)) {
    mal("`estado` no exige secuencia pero tampoco lo INFORMA",
      "quedarse callado sobre que no hay secuencia es otra forma del mismo problema");
  } else {
    ok("informa el proyecto y avisa cuando no hay secuencia");
  }
}

titulo("transcripcion con `medio` no exige secuencia activa, y las otras dos formas sí");

/*
 * 2026-10-22, un podcast: `audio.js --motor premiere` en un proyecto recién creado importó, transcribió y al
 * RELEER tiró "ninguna secuencia activa": `transcripcion` la exigía de entrada aunque su forma `medio` no la usa. El
 * agujero de `estado` del 2026-08-29, en otro verbo. La llamada a `getProyectoYSecuencia` tiene que depender de que
 * NO venga `medio`, y el proyecto salir de `getProyecto`. Y la lista de los que no la necesitan es UNA.
 */
{
  const src = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
  const i = src.indexOf("async function transcripcion(");
  const sig = src.indexOf("\nasync function ", i + 10);
  const cuerpo = i === -1 ? "" : src.slice(i, sig).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const llamadas = cuerpo.match(/[^;\n]*getProyectoYSecuencia\s*\(\)[^;\n]*/g) || [];
  const listas = (src.match(/Los verbos que (NO )?(necesitan secuencia son|no la necesitan): secuencias/g) || []).length;
  if (i === -1) mal("no se encontro `transcripcion` en comandos.js");
  else if (!/const\s+project\s*=\s*await\s+getProyecto\s*\(\)/.test(cuerpo))
    mal("`transcripcion` no toma el proyecto con `getProyecto`", "sin secuencia activa tira antes de mirar `medio`");
  else if (!llamadas.length || llamadas.some((l) => !/params\.medio\s*\?\s*null\s*:/.test(l)))
    mal("`transcripcion` exige secuencia también con `medio`",
      "`audio.js --motor premiere` en un proyecto sin secuencias transcribe y tira al releer");
  else if (!/VERBOS_SIN_SECUENCIA/.test(src) || listas)
    mal("la lista de verbos sin secuencia volvió a estar escrita a mano", "eran dos, con seis y con ocho verbos");
  else ok("`transcripcion` con `medio` no exige secuencia, y la lista de los que no la necesitan es una");
}

titulo("importar mira si el proyecto CRECIO antes de declarar que no entro nada");

/*
 * La comprobacion buscaba el NOMBRE del archivo pedido entre los medios. Importar un `.prproj` trae
 * los medios de ADENTRO, con otros nombres, asi que ninguno coincide y el verbo informaba fracaso
 * sobre algo que funciono: el descartable paso de 1 a 33 medios y contesto "no esta ninguno de los
 * pedidos". Es el contador ciego de `cortesDeEscena` con otro sujeto.
 */
{
  const src = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
  const i = src.indexOf("async function importar(");
  const cuerpo = i === -1 ? "" : src.slice(i);
  const j = cuerpo.indexOf("faltan.length === pedidos.length");
  const rama = j === -1 ? "" : cuerpo.slice(j, j + 1800);
  if (i === -1 || j === -1) {
    mal("no se encontro la rama de `importar` que declara que no entro nada",
      "el chequeo quedo apuntando a la nada");
  } else if (!/despues\.length\s*-\s*antes\.length/.test(rama)) {
    mal("`importar` declara que no entro nada sin mirar si el proyecto CRECIO",
      "importar un .prproj trae los medios de adentro con otros nombres: el verbo informa " +
      "fracaso sobre algo que funciono. Ya paso, 1 -> 33 medios");
  } else if (!/crecio\s*>\s*0/.test(rama)) {
    mal("`importar` calcula cuanto crecio pero no ramifica con eso",
      "medir y no usarlo deja el informe equivocado igual");
  } else {
    ok("distingue por el conteo, que es el dato que no depende de los nombres");
  }
}

/* ---------- PARAMS_DE: la tabla de claves aceptadas se DERIVA del codigo ---------- */

titulo("PARAMS_DE coincide con lo que cada verbo realmente lee");

/*
 * La guarda que rechaza claves desconocidas sirve mientras la tabla este al dia. Una tabla escrita
 * a mano se desactualiza en el primer verbo nuevo, y ahi deja de proteger y empieza a ESTORBAR:
 * rechaza llamadas correctas, que es peor que el problema original.
 *
 * Por eso la tabla se vuelve a derivar aca, de los `params.X` de cada verbo, SIGUIENDO los helpers
 * a los que se les pasa `params` entero. Sin seguirlos queda corta: `borrar` lee `dejarHueco` y
 * `vinculados` en su cuerpo, pero `pista`, `indice` y `nombre` los lee `ubicarClip(sequence, params)`.
 */
function derivarParams(src) {
  const FN = {};
  for (const m of src.matchAll(/(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{/g)) {
    const abre = src.indexOf("{", m.index + m[0].length - 1);
    let prof = 0, fin = abre;
    for (let k = abre; k < src.length; k++) {
      if (src[k] === "{") prof++;
      else if (src[k] === "}") { prof--; if (prof === 0) { fin = k; break; } }
    }
    FN[m[1]] = { args: m[2].split(",").map((x) => x.trim()).filter(Boolean), cuerpo: src.slice(abre, fin + 1) };
  }
  const desestructurar = (set, dentro) => dentro.split(",").forEach((t) => {
    const n = t.split(":")[0].split("=")[0].trim();
    if (/^[A-Za-z_$][\w$]*$/.test(n)) set.add(n);
  });
  function claves(nombre, pos, visto) {
    visto = visto || new Set();
    const id = nombre + "#" + pos;
    if (visto.has(id)) return new Set();
    visto.add(id);
    const f = FN[nombre], out = new Set();
    if (!f || !f.args[pos]) return out;
    const alias = f.args[pos].replace(/\s*=.*$/, "").trim();
    if (alias.startsWith("{")) { desestructurar(out, alias.slice(1, -1)); return out; }
    const A = alias.replace(/[$]/g, "\\$");
    /* el lookbehind evita el falso positivo de `e.params.length` dentro de otra expresion */
    for (const m of f.cuerpo.matchAll(new RegExp("(?<![.\\w$])" + A + "\\.([A-Za-z_$][\\w$]*)", "g"))) out.add(m[1]);
    for (const m of f.cuerpo.matchAll(new RegExp("(?<![.\\w$])" + A + "\\[\\s*[\"']([^\"']+)[\"']", "g"))) out.add(m[1]);
    for (const m of f.cuerpo.matchAll(new RegExp("\\{([^{}]*)\\}\\s*=\\s*(?<![.\\w$])" + A + "\\b", "g"))) desestructurar(out, m[1]);
    for (const m of f.cuerpo.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(([^()]*)\)/g)) {
      const dest = m[1];
      if (!FN[dest] || dest === nombre) continue;
      const i = m[2].split(",").map((x) => x.trim()).indexOf(alias);
      if (i === -1) continue;
      for (const k of claves(dest, i, visto)) out.add(k);
    }
    return out;
  }
  const mv = /const VERBOS = \{([^}]*)\}/.exec(src);
  const verbos = mv ? mv[1].split(",").map((x) => x.trim()).filter(Boolean) : [];
  const t = {};
  for (const v of verbos) t[v] = [...claves(v, 0)].sort();
  return t;
}

const SRC_CMD = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
const DERIVADA = derivarParams(SRC_CMD);

{
  const mt = /const PARAMS_DE = \{([\s\S]*?)\n\};/.exec(SRC_CMD);
  if (!mt) {
    mal("no existe la tabla `PARAMS_DE` en comandos.js",
      "sin ella un parametro que no existe se descarta en silencio y la llamada corre por su rama " +
      "por defecto, que casi siempre se parece al exito");
  } else {
    const escrita = {};
    for (const m of mt[1].matchAll(/\n\s*([A-Za-z_$][\w$]*):\s*\[([^\]]*)\]/g)) {
      escrita[m[1]] = m[2].split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean).sort();
    }
    const dif = [];
    for (const v of Object.keys(DERIVADA)) {
      if (!escrita[v]) { dif.push(`${v}: falta en la tabla`); continue; }
      const a = DERIVADA[v].join(" "), b = escrita[v].join(" ");
      if (a !== b) dif.push(`${v}: la tabla dice [${b}] y el codigo lee [${a}]`);
    }
    for (const v of Object.keys(escrita)) if (!DERIVADA[v]) dif.push(`${v}: sobra en la tabla (no es un verbo)`);
    if (dif.length) {
      mal("`PARAMS_DE` no coincide con lo que leen los verbos",
        dif.slice(0, 4).join(" · ") + (dif.length > 4 ? ` · y ${dif.length - 4} mas` : "") +
        ". Una tabla desactualizada rechaza llamadas CORRECTAS");
    } else {
      ok(`la tabla coincide con los ${Object.keys(DERIVADA).length} verbos, derivada del codigo`);
    }
  }
}

titulo("nadie llama a un verbo con una clave que la tabla no acepta");

/*
 * El chequeo mira el CAMINO y no solo el destino: que la tabla este bien no prueba que las
 * herramientas del repo la respeten. Si una pasa una clave de mas, la guarda la va a rebotar en
 * produccion — y eso hay que verlo aca, no ahi.
 */
{
  const GLOB = new Set(["proyecto", "secuencia"]);
  const problemas = [];
  let n = 0;
  for (const dir of ["herramientas", "server"]) {
    const d = path.join(raiz, dir);
    if (!fs.existsSync(d)) continue;
    for (const nom of fs.readdirSync(d)) {
      if (!nom.endsWith(".js")) continue;
      const src = fs.readFileSync(path.join(d, nom), "utf8");
      for (const m of src.matchAll(/enviar\(\s*["'`](\w+)["'`]\s*,\s*g?\(?\s*\{([\s\S]*?)\}\s*\)?/g)) {
        const verbo = m[1];
        if (!DERIVADA[verbo]) { problemas.push(`${nom}: verbo desconocido "${verbo}"`); continue; }
        n++;
        const ok2 = new Set([...DERIVADA[verbo], ...GLOB]);
        for (const k of m[2].matchAll(/(?:^|[,{\s])([A-Za-z_$][\w$]*)\s*:/g))
          if (!ok2.has(k[1])) problemas.push(`${nom}: ${verbo} <- "${k[1]}"`);
      }
    }
  }
  const u = [...new Set(problemas)];
  if (u.length) mal("hay llamadas que pasan claves que el verbo no lee", u.slice(0, 5).join(" · "));
  else ok(`${n} llamadas del repo, ninguna con una clave de mas`);
}

titulo("ninguna herramienta MCP declara un parametro que el verbo no lee");

/*
 * El inverso, y es la familia del `proyecto` declarado y no reenviado: una herramienta que anuncia
 * un parametro que el verbo ignora promete algo que no hace nada, y quien lo pase se va a quedar
 * esperando un efecto que no llega.
 *
 * Solo el PRIMER NIVEL del inputSchema: adentro de `z.array(z.object({...}))` viven las claves de
 * los items, que no son parametros del verbo (`sacarRangos` recibe `rangos`, no `desde`/`hasta`).
 *
 * Dos arreglos del 2026-09-24, y el primero es un agujero que tenia desde el principio:
 *
 * - LAS CLAVES ESCRITAS EN DOS LINEAS —`ruta: z` y abajo `.string()`— NO SE VEIAN. El patron
 *   pedia `z.` pegado, y se salteaba 91 de las 315 claves de los schemas. Con el patron
 *   corregido no aparecio ningun parametro muerto: el agujero estaba, y todavia no habia cobrado.
 * - Contra TODOS los verbos que llama la herramienta, no solo el primero.
 *   `premiere_cerrar_proyecto` llama primero a `proyectosAbiertos` —hace falta la ruta para mirar
 *   el disco— y despues a `cerrarProyecto`: mirando solo el primero, su `cual` sale "muerto" y la
 *   guarda rechaza codigo correcto. No se noto de entrada por el agujero de arriba: `cual` esta
 *   escrito en dos lineas.
 */
{
  const src = fs.readFileSync(path.join(raiz, "server/index.js"), "utf8");
  const GLOB = new Set(["proyecto", "secuencia"]);
  /* Lo que el SERVIDOR consume y no llega al panel con ese nombre, anotado con su razón. `premiere_sacar_medios`
     recibe NOMBRES y los resuelve a ids contra la lectura de uso (`sacarMediosDe`): al panel le llegan `ids` y `tx`,
     a propósito, para que el verbo destructivo no decida por nombre. */
  const RESUELTOS_EN_EL_SERVIDOR = { premiere_sacar_medios: ["medios"] };
  const problemas = [];
  let n = 0;
  for (const b of src.split(/registerTool\(/).slice(1)) {
    const nom = /^\s*["'`](\w+)["'`]/.exec(b);
    const iSchema = b.indexOf("inputSchema:");
    const iEnviar = b.search(/enviar\(\s*["'`](\w+)["'`]/);
    if (!nom || iSchema === -1 || iEnviar === -1) continue;
    const verbos = [...new Set([...b.slice(iEnviar).matchAll(/enviar\(\s*["'`](\w+)["'`]/g)].map((x) => x[1]))];
    const raros = verbos.filter((v) => !DERIVADA[v]);
    if (raros.length) { problemas.push(`${nom[1]} -> verbo desconocido "${raros[0]}"`); continue; }
    n++;
    const ok2 = new Set([...verbos.flatMap((v) => DERIVADA[v]), ...GLOB, ...(RESUELTOS_EN_EL_SERVIDOR[nom[1]] || [])]);
    for (const m of b.slice(iSchema, iEnviar).matchAll(/\n {6}([A-Za-z_$][\w$]*)\s*:\s*z\s*\./g))
      if (!ok2.has(m[1])) problemas.push(`${nom[1]} (-> ${verbos.join(" + ")}) declara "${m[1]}"`);
  }
  const u = [...new Set(problemas)];
  if (u.length) mal("hay herramientas MCP que declaran parametros muertos", u.slice(0, 5).join(" · "));
  else ok(`${n} herramientas MCP, ninguna declara un parametro que el verbo ignore`);
}

/* ---------- la auditoría de reglas del 2026-10-17: barridos por MECANISMO, no por verbo ---------- */

/*
 * La auditoría del 2026-10-17 barrió siete reglas ya pagadas contra todo el código, y el patrón que más
 * encontró es una regla chequeada sólo en el verbo donde se pagó: el resto la incumplía igual, con este
 * archivo en verde. Los barridos de abajo miran TODOS los sitios de un mecanismo —cada llamada a la API
 * donde la regla aplica— y lo que no la cumple tiene que estar anotado con su razón o con el pendiente
 * que lo cierra, en las dos direcciones: un sitio nuevo falla, y uno arreglado obliga a sacarlo de la
 * lista.
 *
 * EL CÓDIGO SIN COMENTARIOS, STRINGS NI REGEX, CON LAS MISMAS POSICIONES. Un comentario o un mensaje que
 * nombra una llamada no es una llamada. `sinCom` saca los comentarios pero corre las posiciones y deja
 * los strings; acá cada caracter de un comentario, un string, un template o una regex pasa a ser un
 * espacio y los saltos de línea quedan, así que la línea de un hallazgo es la del archivo.
 */
function blanquear(src) {
  const n = src.length, out = src.split("");
  const tapar = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== "\n") out[k] = " "; };
  const DESPUES_DE_ESTAS = /^(return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await)$/;
  const saltarString = (k) => {
    const q = src[k];
    k++;
    while (k < n && src[k] !== q) { if (src[k] === "\\") k++; k++; }
    return k + 1;
  };
  function saltarTemplate(k) {
    k++;
    while (k < n) {
      if (src[k] === "\\") { k += 2; continue; }
      if (src[k] === "`") return k + 1;
      if (src[k] === "$" && src[k + 1] === "{") { k = saltarCodigo(k + 2); continue; }
      k++;
    }
    return n;
  }
  function saltarCodigo(k) {
    let prof = 0;
    while (k < n) {
      const c = src[k];
      if (c === "'" || c === '"') { k = saltarString(k); continue; }
      if (c === "`") { k = saltarTemplate(k); continue; }
      if (c === "{") prof++;
      else if (c === "}") { if (prof === 0) return k + 1; prof--; }
      k++;
    }
    return n;
  }
  /* Una `/` abre una regex si lo de antes no puede cerrar una expresión: `x = /a/`, `return /a/`. */
  function abreRegex(i) {
    let k = i - 1;
    while (k >= 0 && /\s/.test(out[k])) k--;
    if (k < 0) return true;
    if (/[(,=:[!&|?{};+\-*%<>~^]/.test(out[k])) return true;
    if (!/[\w$]/.test(out[k])) return false;
    let j = k;
    while (j >= 0 && /[\w$]/.test(out[j])) j--;
    return DESPUES_DE_ESTAS.test(out.slice(j + 1, k + 1).join(""));
  }
  let i = 0;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === "/" && d === "/") { const f = src.indexOf("\n", i); const fin = f === -1 ? n : f; tapar(i, fin); i = fin; continue; }
    if (c === "/" && d === "*") { const f = src.indexOf("*/", i + 2); const fin = f === -1 ? n : f + 2; tapar(i, fin); i = fin; continue; }
    if (c === "'" || c === '"') { const fin = saltarString(i); tapar(i + 1, fin - 1); i = fin; continue; }
    if (c === "`") { const fin = saltarTemplate(i); tapar(i + 1, fin - 1); i = fin; continue; }
    if (c === "/" && abreRegex(i)) {
      let k = i + 1, clase = false;
      while (k < n && src[k] !== "\n") {
        if (src[k] === "\\") { k += 2; continue; }
        if (src[k] === "[") clase = true;
        else if (src[k] === "]") clase = false;
        else if (src[k] === "/" && !clase) break;
        k++;
      }
      tapar(i + 1, k);
      i = k + 1;
      continue;
    }
    i++;
  }
  return out.join("");
}

/** El índice del `)` o `}` que cierra el que está en `abre`, sobre código ya blanqueado. */
function cierreDe(B, abre) {
  const a = B[abre], z = a === "(" ? ")" : "}";
  let p = 0;
  for (let k = abre; k < B.length; k++) {
    if (B[k] === a) p++;
    else if (B[k] === z && --p === 0) return k;
  }
  return -1;
}

/** Las funciones declaradas con `function`: nombre, argumentos y el tramo de su cuerpo. */
function funcionesDe(B) {
  const fns = [];
  for (const m of B.matchAll(/(?:^|\n)[ \t]*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
    const par = m.index + m[0].length - 1;
    const finPar = cierreDe(B, par);
    const abre = finPar === -1 ? -1 : B.indexOf("{", finPar);
    if (abre === -1) continue;
    fns.push({ nombre: m[1], args: B.slice(par + 1, finPar).split(",").map((x) => x.trim()).filter(Boolean), ini: abre, fin: cierreDe(B, abre) });
  }
  return fns;
}
/** La función MÁS ADENTRO que contiene `pos`. */
const duenoDe = (fns, pos) => fns.filter((f) => f.ini <= pos && pos <= f.fin).sort((a, b) => b.ini - a.ini)[0] || null;
const lineaDe = (src, pos) => src.slice(0, pos).split("\n").length;

titulo("El código blanqueado: sin comentarios, strings ni regex, y con las mismas líneas");

{
  const B = blanquear(SRC_CMD);
  /* [fuente, ¿la llamada tiene que quedar?, qué prueba]. Los que dicen `true` son el control positivo:
     un lexer que se traga el resto del archivo pasaría los `false` sin ver nada. */
  const casos = [
    ['f("p.getKeyframePtr(t)")', false, "un string"],
    ["// p.getKeyframePtr(t)\n", false, "un comentario"],
    ["/* p.getKeyframePtr(t) */", false, "un comentario de bloque"],
    ["`a ${f(`p.getKeyframePtr(t)`)} b`", false, "un template anidado"],
    ["x = /'/.test(s); p.getKeyframePtr(t)", true, "una regex con una comilla, antes de la llamada"],
    ["if (a) return /\"/.test(s) && p.getKeyframePtr(t)", true, "una regex después de return"],
    ["const r = a / b; p.getKeyframePtr(t)", true, "una división, que no es una regex"],
    ["s = `x ${y}`; p.getKeyframePtr(t)", true, "un template que termina"],
  ];
  const malos = casos.filter(([s, queda]) => /getKeyframePtr\(/.test(blanquear(s)) !== queda);
  if (B.length !== SRC_CMD.length || B.split("\n").length !== SRC_CMD.split("\n").length) {
    mal("`blanquear` cambia el largo o las líneas de comandos.js", "los barridos de abajo darían líneas corridas");
  } else if (malos.length) {
    mal(`\`blanquear\` falla ${malos.length} de ${casos.length} controles`, malos.map((c) => c[2]).join(" · "));
  } else {
    ok(`${casos.length} controles —strings, comentarios, templates anidados y regex— y comandos.js conserva sus ${B.split("\n").length} líneas`);
  }
}

titulo("Las herramientas MCP que apuntan a un clip dejan nombrarlo, y no prometen un seleccionado que el verbo no usa");

/*
 * «Nombrá el objetivo» (2026-10-01) llegó a los verbos y no a todas sus herramientas. El verbo `efectos`
 * acepta `pista`, `indice` y `nombre` desde el 2026-08-16, y `premiere_efectos` no los declaraba —con el
 * schema estricto, pasarlos rebotaba—: desde MCP leía siempre el seleccionado, que con Selection Follows
 * Playhead es el que quedó bajo el playhead. Y al revés: `premiere_fijar` y `premiere_renombrar`
 * prometían «Sin nada, el seleccionado», y sus verbos rebotan sin objetivo.
 *
 * Un verbo apunta a un clip si le pasa `params` a `ubicarClip` o a `clipPedidoOSeleccionado`, siguiendo
 * los helpers; tiene RESPALDO en la selección si llega a `clipPedidoOSeleccionado` o llama a
 * `exigirClip`. Cada herramienta que lo llama declara y reenvía las claves de objetivo que el verbo lee,
 * y promete el seleccionado sólo si hay respaldo.
 */
function defectosDeObjetivo(srcServidor, srcComandos) {
  const FN = {};
  const B = blanquear(srcComandos);
  for (const f of funcionesDe(B)) FN[f.nombre] = { args: f.args, cuerpo: B.slice(f.ini, f.fin + 1) };
  function llega(nombre, pos, destinos, visto) {
    visto = visto || new Set();
    const id = nombre + "#" + pos, out = new Set();
    if (visto.has(id)) return out;
    visto.add(id);
    const f = FN[nombre];
    if (!f || !f.args[pos]) return out;
    const alias = f.args[pos].replace(/\s*=.*$/, "").trim();
    for (const m of f.cuerpo.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(([^()]*)\)/g)) {
      const i = m[2].split(",").map((x) => x.trim()).indexOf(alias);
      if (i === -1) continue;
      if (destinos.includes(m[1])) out.add(m[1]);
      else if (FN[m[1]] && m[1] !== nombre) for (const d of llega(m[1], i, destinos, visto)) out.add(d);
    }
    return out;
  }
  const derivada = derivarParams(srcComandos);
  const OBJETIVO = ["pista", "indice", "nombre"];
  const PROMESA = /(sin (nada|esto)[^."\n]{0,60}|o si no)[ ,]*el (clip )?seleccionado|operan? sobre el clip seleccionado/i;
  const problemas = [], herramientas = new Set();
  for (const b of srcServidor.split(/registerTool\(/).slice(1)) {
    const nom = /^\s*["'`](\w+)["'`]/.exec(b);
    const iSchema = b.indexOf("inputSchema:");
    const iEnviar = b.search(/enviar\(\s*["'`](\w+)["'`]/);
    if (!nom || iSchema === -1 || iEnviar === -1) continue;
    const declaradas = new Set([...b.slice(iSchema, iEnviar).matchAll(/\n {6}([A-Za-z_$][\w$]*)\s*:\s*z\s*\./g)].map((x) => x[1]));
    const manija = /\}\s*,\s*async\s*\(\s*([A-Za-z_$][\w$]*|\{[^}]*\})\s*\)\s*=>/.exec(b.slice(iSchema));
    for (const m of b.slice(iEnviar).matchAll(/enviar\(\s*["'`](\w+)["'`]\s*,\s*([A-Za-z_$][\w$]*|\{[^}]*\})/g)) {
      const verbo = m[1];
      const toma = llega(verbo, 0, ["ubicarClip", "clipPedidoOSeleccionado"]);
      if (!toma.size) continue;
      herramientas.add(nom[1]);
      const lee = OBJETIVO.filter((k) => (derivada[verbo] || []).includes(k));
      const faltan = lee.filter((k) => !declaradas.has(k));
      if (faltan.length) problemas.push(`${nom[1]} no declara ${faltan.join(", ")}, y ${verbo} lo lee`);
      /* `args` entero, o un objeto con las claves: un `{ proyecto, secuencia }` las perdía. */
      const arg = m[2];
      const todo = /^[A-Za-z_$][\w$]*$/.test(arg) ? !!manija && manija[1] === arg : /\.\.\./.test(arg);
      if (!todo) {
        const pasa = new Set([...arg.matchAll(/([A-Za-z_$][\w$]*)\s*(?=[,}:])/g)].map((x) => x[1]));
        const sinPasar = lee.filter((k) => declaradas.has(k) && !pasa.has(k));
        if (sinPasar.length) problemas.push(`${nom[1]} declara ${sinPasar.join(", ")} y no se lo pasa a ${verbo}`);
      }
      const respaldo = toma.has("clipPedidoOSeleccionado") || /\bexigirClip\s*\(/.test((FN[verbo] || {}).cuerpo || "");
      if (!respaldo && PROMESA.test(b.slice(0, iEnviar))) problemas.push(`${nom[1]} promete el seleccionado, y ${verbo} rebota sin objetivo`);
    }
  }
  return { problemas: [...new Set(problemas)], herramientas: herramientas.size };
}
{
  const base = defectosDeObjetivo(srcServidor, SRC_CMD);
  /* Cada mutación tiene que aparecer como problema de ESA herramienta. Una que no se puede aplicar
     tampoco vale: el control no probaría nada. */
  const mutar = (src, herramienta, de, a) => {
    const m = new RegExp("registerTool\\(\\s*\"" + herramienta + "\"").exec(src);
    if (!m) return null;
    const sig = src.indexOf("registerTool(", m.index + 1);
    const fin = sig === -1 ? src.length : sig;
    const tramo = src.slice(m.index, fin), nuevo = tramo.replace(de, a);
    return nuevo === tramo ? null : src.slice(0, m.index) + nuevo + src.slice(fin);
  };
  const MUTACIONES = [
    ["premiere_keyframe", /\n {6}indice:[^\n]*/, "", "sin `indice` en el schema"],
    ["premiere_motion", "enviar(\"motion\", { proyecto, secuencia, pista, indice, nombre })", "enviar(\"motion\", { proyecto, secuencia })", "sin reenviar el objetivo"],
    ["premiere_borrar", "description:", "description: \"Sin nada, el seleccionado. \" +", "prometiendo el seleccionado"],
  ];
  const ciegas = [];
  for (const [h, de, a, que] of MUTACIONES) {
    const src = mutar(srcServidor, h, de, a);
    if (src === null) { ciegas.push(`${h} ${que}: la mutación no se pudo aplicar`); continue; }
    if (!defectosDeObjetivo(src, SRC_CMD).problemas.some((p) => p.startsWith(h + " "))) ciegas.push(`${h} ${que}`);
  }
  if (base.problemas.length) mal("hay herramientas MCP que no dejan nombrar el clip, o prometen un seleccionado que no hay", base.problemas.slice(0, 4).join(" · "));
  else if (ciegas.length) mal("la guarda del objetivo no ve sus mutaciones", ciegas.join(" · "));
  else ok(`las ${base.herramientas} herramientas que apuntan a un clip declaran y reenvían su objetivo, y ninguna promete un seleccionado sin respaldo`, `${MUTACIONES.length} mutaciones vistas`);
}

titulo("Ningún borde va a Premiere con un `aTick` crudo, salvo los anotados con su razón");

/*
 * La regla del cuadro más cercano (2026-10-12) se chequeaba verbo por verbo, en los que la pagaron, y
 * así `unirAudio` —el de al lado de `unirVideo`— siguió estirando hasta un fin redondeado al
 * milisegundo. Acá se mira TODA acción que recibe un borde: si su argumento es un `aTick(` crudo, o una
 * variable que salió de uno, la función tiene que estar anotada con cuántos sitios y por qué. Las
 * sondas no cuentan: no son herramientas, y probar formas es su trabajo.
 */
const ACCIONES_DE_BORDE = [
  "createSetInOutPointsAction", "createSetInPointAction", "createSetOutPointAction", "createSetStartAction",
  "createSetEndAction", "createSetDurationAction", "createMoveAction", "createOverwriteItemAction",
  "createSubClipAction", "createCloneTrackItemAction", "createAddMarkerAction", "createMoveMarkerAction",
];
const ATICK_ANOTADOS = {
  limpiarRangos: [2, "pone un SENTINEL fuera de todo rango, no un borde"],
  inOutMedio: [1, "escribe el valor tal cual: no tiene una secuencia de referencia (insertar-y-armado.md)"],
  cortar: [1, "`tickCorte` sale de aTick y se REASIGNA al cuadro con alignToNearestFrame antes de usarse"],
  armarSecuencia: [1, "el cursor es el fin EXACTO del fragmento anterior, releído en ticks: aTick(aSegundos(k)) vuelve al mismo tick, y ese fin ya está en el cuadro"],
  insertar: [1, "la posición del overwrite: Premiere la pega al cuadro MÁS CERCANO, medido el 2026-10-18 a 25 fps (1,03 → 1,04 y 7,01 → 7,00)"],
  /* Los PENDIENTES de la auditoría del 2026-10-17 se cerraron el 2026-10-18, midiendo: `unirAudio` estira hasta
     el fin releído en ticks, y `exportar`, `subclip` y `marcar` llevan al cuadro el rango y la duración, porque
     Premiere no los llevaba (exportar y subclip corrían los dos bordes para el mismo lado, y marcar guardaba
     0,625 s tal cual). */
};
function bordesConATick(src) {
  const B = blanquear(src);
  const fns = funcionesDe(B);
  const sitios = {};
  for (const m of B.matchAll(new RegExp("\\.(" + ACCIONES_DE_BORDE.join("|") + ")\\s*\\(", "g"))) {
    const par = m.index + m[0].length - 1;
    const f = duenoDe(fns, m.index);
    const nombre = f ? f.nombre : "(global)";
    if (/^sonda/.test(nombre)) continue;
    const args = B.slice(par + 1, cierreDe(B, par));
    const cuerpo = f ? B.slice(f.ini, f.fin + 1) : B;
    const deATick = [...cuerpo.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*aTick\s*\(/g)].map((x) => x[1]);
    const crudo = /\baTick\s*\(/.test(args) ||
      deATick.some((v) => new RegExp("(?<![\\w$.])" + v.replace(/\$/g, "\\$") + "(?![\\w$])").test(args));
    if (crudo) (sitios[nombre] = sitios[nombre] || []).push(lineaDe(src, m.index));
  }
  return sitios;
}
{
  const sitios = bordesConATick(SRC_CMD);
  const problemas = [];
  for (const [f, ls] of Object.entries(sitios)) {
    if (!ATICK_ANOTADOS[f]) problemas.push(`${f} (línea ${ls.join(", ")}) pasa un borde con aTick crudo y no está anotada`);
    else if (ATICK_ANOTADOS[f][0] !== ls.length) problemas.push(`${f}: anotados ${ATICK_ANOTADOS[f][0]}, y hay ${ls.length} (línea ${ls.join(", ")})`);
  }
  for (const f of Object.keys(ATICK_ANOTADOS)) if (!sitios[f]) problemas.push(`${f} ya no pasa ningún aTick crudo: sacala de ATICK_ANOTADOS`);
  /* Controles: la regresión de feed2c2 en unirVideo, una variable que sale de aTick, y lo que no cuenta. */
  const ciegos = [];
  const regresion = SRC_CMD.replace("createSetEndAction(tickAlCuadro(r.hasta, tpf))", "createSetEndAction(aTick(r.hasta))");
  if (regresion === SRC_CMD) ciegos.push("la mutación de unirVideo no se pudo aplicar");
  else if (!(bordesConATick(regresion).unirVideo || []).length) ciegos.push("no ve la regresión de unirVideo (feed2c2)");
  const sint = bordesConATick(
    "function variable(p) { const fin = aTick(p.hasta); it.createSetEndAction(fin); }\n" +
    "function bien(p) { it.createSetEndAction(tickAlCuadro(p.hasta, tpf)); }\n" +
    "function mensaje() { log(\"it.createSetEndAction(aTick(x))\"); }\n" +
    "function sondaFormas(p) { it.createSetEndAction(aTick(p)); }\n");
  if (!sint.variable) ciegos.push("no sigue una variable que sale de aTick");
  const deMas = Object.keys(sint).filter((k) => k !== "variable");
  if (deMas.length) ciegos.push("marca lo que no cuenta: " + deMas.join(", "));
  const pendientes = Object.keys(ATICK_ANOTADOS).filter((f) => /^PENDIENTE/.test(ATICK_ANOTADOS[f][1]));
  if (problemas.length) mal("hay bordes que van a Premiere con un aTick crudo sin anotar", problemas.slice(0, 4).join(" · "));
  else if (ciegos.length) mal("el barrido de aTick no ve sus controles", ciegos.join(" · "));
  else ok("ninguna acción de borde recibe un aTick crudo fuera de la lista", `PENDIENTES de la auditoría: ${pendientes.join(", ")}`);
}

titulo("Ningún `getKeyframePtr` adentro de un bucle");

/*
 * `getKeyframePtr` en ráfaga es un SIGBUS diferido: 90 punteros en ~2 s tiraron Premiere, y el arreglo
 * del 2026-08-15 lo sacó de `leerEscalas` (crashes.md, «`getKeyframePtr` en ráfaga»). De `param`, que
 * pide uno por keyframe, no lo sacó: lo encontró la auditoría del 2026-10-17. Una llamada suelta —el
 * último recurso de `valorEnTiempo`— no hace daño; adentro de un for, un while o un forEach/map, sí.
 * Lo que este barrido NO ve: una función con una llamada suelta que otra llama en un bucle, que es
 * justo `valorEnTiempo` —sin medir, en la auditoría—.
 */
/* `param` se cerró el 2026-10-18: los tiempos de los keyframes en el lock, y los valores con getValueAtTime,
   de a uno y con tope. */
const PTR_PENDIENTES = {
};
function punterosEnBucle(src) {
  const B = blanquear(src);
  const fns = funcionesDe(B);
  const hallados = {};
  for (const m of B.matchAll(/\.getKeyframePtr\s*\(/g)) {
    const pos = m.index, f = duenoDe(fns, pos);
    const ini = f ? f.ini : 0, fin = f ? f.fin : B.length;
    let enBucle = false;
    for (const l of B.slice(ini, fin).matchAll(/\b(for|while)\s*\(|\.(forEach|map|flatMap|reduce|filter|some|every|find)\s*\(/g)) {
      const a = ini + l.index + l[0].length - 1, b = cierreDe(B, a);
      let desde = a, hasta = b;
      if (l[1]) {
        let k = b + 1;
        while (/\s/.test(B[k])) k++;
        desde = k;
        hasta = B[k] === "{" ? cierreDe(B, k) : B.indexOf(";", k);
      }
      if (pos > desde && pos < hasta) { enBucle = true; break; }
    }
    if (enBucle) {
      const nombre = f ? f.nombre : "(global)";
      (hallados[nombre] = hallados[nombre] || []).push(lineaDe(src, pos));
    }
  }
  return hallados;
}
{
  const h = punterosEnBucle(SRC_CMD);
  const problemas = [];
  for (const [f, ls] of Object.entries(h)) if (!PTR_PENDIENTES[f]) problemas.push(`${f} (línea ${ls.join(", ")})`);
  for (const f of Object.keys(PTR_PENDIENTES)) if (!h[f]) problemas.push(`${f} ya no lo usa en un bucle: sacala de PTR_PENDIENTES`);
  const sint = punterosEnBucle(
    "function enFor(p, ts) { for (let i = 0; i < ts.length; i++) { p.getKeyframePtr(ts[i]); } }\n" +
    "function enWhile(p, t) { while (t) t = p.getKeyframePtr(t); }\n" +
    "function enMap(p, ts) { return ts.map((t) => p.getKeyframePtr(t)); }\n" +
    "function suelta(p, t) { for (const x of []) {} return p.getKeyframePtr(t); }\n" +
    "function comentada(p, ts) { for (const t of ts) { /* p.getKeyframePtr(t) */ } }\n");
  const ciegos = [];
  for (const f of ["enFor", "enWhile", "enMap"]) if (!sint[f]) ciegos.push(`no ve ${f}`);
  for (const f of ["suelta", "comentada"]) if (sint[f]) ciegos.push(`marca ${f}`);
  if (problemas.length) mal("hay getKeyframePtr adentro de un bucle", problemas.join(" · ") + ". Los valores salen de getValueAtTime: ver crashes.md");
  else if (ciegos.length) mal("el barrido de getKeyframePtr no ve sus controles", ciegos.join(" · "));
  else ok("ningún getKeyframePtr en un bucle fuera de la lista",
    Object.keys(PTR_PENDIENTES).length ? `PENDIENTE de la auditoría: ${Object.keys(PTR_PENDIENTES).join(", ")}` : "sin pendientes");
}

titulo("Todo lo que corre un clip en la secuencia pasa por `rompeElOrden`, salvo lo anotado");

/*
 * `createMoveAction` no reordena la lista de la pista, y un clip FUERA DE ORDEN no se dibuja ni se
 * exporta (2026-09-30): `editar` rebota el movimiento que pasa a un vecino, con `rompeElOrden`. Lo que
 * corre el inicio de un clip —`createMoveAction`, `createSetStartAction`— en una función que no lo
 * consulta tiene que estar anotado con por qué no puede pasar a un vecino. Las sondas no cuentan.
 */
const MUEVEN_ANOTADOS = {
  cortar: "recorta el INICIO de la cola estacionada pasado el final de la secuencia, donde no tiene vecinos; la cola llega a su lugar CLONADA, no movida",
};
function muevenSinOrden(src) {
  const B = blanquear(src), fns = funcionesDe(B);
  const out = {};
  for (const m of B.matchAll(/\.(createMoveAction|createSetStartAction)\s*\(/g)) {
    const f = duenoDe(fns, m.index), n = f ? f.nombre : "(global)";
    if (/^sonda/.test(n)) continue;
    if (f && /\brompeElOrden\s*\(/.test(B.slice(f.ini, f.fin + 1))) continue;
    (out[n] = out[n] || []).push(lineaDe(src, m.index));
  }
  return out;
}
{
  const h = muevenSinOrden(SRC_CMD);
  const problemas = [];
  for (const [f, ls] of Object.entries(h)) if (!MUEVEN_ANOTADOS[f]) problemas.push(`${f} (línea ${ls.join(", ")})`);
  for (const f of Object.keys(MUEVEN_ANOTADOS)) if (!h[f]) problemas.push(`${f} ya no corre clips sin consultar el orden: sacala de MUEVEN_ANOTADOS`);
  const ciegos = [];
  const sinConsulta = SRC_CMD.replace("const rotos = await rompeElOrden(", "const rotos = await (async () => [])(");
  if (sinConsulta === SRC_CMD) ciegos.push("la mutación de editar no se pudo aplicar");
  else if (!muevenSinOrden(sinConsulta).editar) ciegos.push("no ve a editar sin rompeElOrden");
  const sint = muevenSinOrden("function nuevo(c, t) { c.createMoveAction(t); }\nfunction sondaX(c, t) { c.createMoveAction(t); }\n");
  if (!sint.nuevo || sint.sondaX) ciegos.push("los controles sintéticos no dan lo esperado: " + JSON.stringify(sint));
  if (problemas.length) mal("hay verbos que corren clips sin consultar el orden de la lista", problemas.join(" · ") + ". Un clip fuera de orden no se dibuja ni se exporta");
  else if (ciegos.length) mal("el chequeo del orden no ve sus controles", ciegos.join(" · "));
  else ok("lo que corre un clip consulta rompeElOrden, salvo la cola estacionada de cortar", "1 mutación y 2 controles");
}

titulo("Todo borrado de clips por dentro vacía la selección, salvo lo anotado");

/*
 * `createRemoveItemsAction` saca el clip del timeline y lo deja adentro de la selección, y la edición
 * siguiente en ese lugar tiró Premiere en Effect Controls (2026-09-24). `borrar` lo arregló y
 * `vaciarSeleccion` lo copió para `vaciarSecuencia`, `unirAudio` y `unirVideo` dos días después: la
 * regla se pagó en un verbo y llegó tarde a los otros. Toda función que borra clips llama a
 * `vaciarSeleccion`, o está anotada con la prueba de que vacía por su cuenta.
 */
/* `borrar` salió de acá el 2026-11-19: tenía el cuerpo de `vaciarSeleccion` copiado a mano, y ahora la llama. */
const BORRAN_ANOTADOS = {};
function borranSinVaciar(src) {
  const B = blanquear(src), fns = funcionesDe(B);
  const out = {};
  for (const m of B.matchAll(/\.createRemoveItemsAction\s*\(/g)) {
    const f = duenoDe(fns, m.index), n = f ? f.nombre : "(global)";
    if (/^sonda/.test(n)) continue;
    const anot = BORRAN_ANOTADOS[n];
    const cuerpo = f ? B.slice(f.ini, f.fin + 1) : "";
    if (/\bvaciarSeleccion\s*\(/.test(cuerpo) || (anot && anot[0].test(cuerpo))) continue;
    (out[n] = out[n] || []).push(lineaDe(src, m.index));
  }
  return out;
}
{
  const h = borranSinVaciar(SRC_CMD);
  const problemas = Object.entries(h).map(([f, ls]) => `${f} (línea ${ls.join(", ")})`);
  const B = blanquear(SRC_CMD), fns = funcionesDe(B);
  for (const f of Object.keys(BORRAN_ANOTADOS)) {
    const d = fns.find((x) => x.nombre === f);
    if (!d || !/\.createRemoveItemsAction\s*\(/.test(B.slice(d.ini, d.fin + 1))) problemas.push(`${f} ya no borra clips: sacala de BORRAN_ANOTADOS`);
  }
  const ciegos = [];
  const sinVaciar = SRC_CMD.replace("if (!(await vaciarSeleccion(sequence, sel, [its[par]]))) seleccionSucia++;", "");
  if (sinVaciar === SRC_CMD) ciegos.push("la mutación de unirAudio no se pudo aplicar");
  else if (!borranSinVaciar(sinVaciar).unirAudio) ciegos.push("no ve a unirAudio sin vaciarSeleccion");
  if (problemas.length) mal("hay funciones que borran clips y no vacían la selección", problemas.join(" · ") + ". El clip borrado queda en la selección y la edición siguiente puede tirar Premiere");
  else if (ciegos.length) mal("el chequeo de la selección no ve sus controles", ciegos.join(" · "));
  else ok("todo borrado de clips por dentro vacía la selección, borrar con su propio código", "1 mutación vista");
}

titulo("Las herramientas que barren cuentan antes, cortan en el primer rechazo, y su tope es el de `borrar`");

/*
 * El «cuenta primero» del 2026-09-21 llegó sólo a `colocar_fragmentos`: `colocar_sincro` y
 * `colocar_propuesta` barrían sin contar, seguían intentando después del rechazo de `borrar`, y
 * `colocar_sincro` colocaba igual encima de lo que quedaba. Por mecanismo, en todo `herramientas/`:
 * cada llamada a `borrar` va en un bloque de `--limpiar` con una comparación viva contra
 * `TOPE_BARRIDO` y un `process.exit(1)` ANTES de ella, y con un `break` en su `catch`. Y el tope de
 * cada herramienta es el `BORRAR_TOPE` del panel.
 */
function barridosSinContar(src) {
  const B = blanquear(src);
  const problemas = [];
  let llamadas = 0;
  for (const m of B.matchAll(/\benviar\(\s*["'`]/g)) {
    if (!/^enviar\(\s*["'`]borrar["'`]/.test(src.slice(m.index, m.index + 30))) continue;
    llamadas++;
    const p = m.index, linea = lineaDe(src, p);
    const bloques = [...B.slice(0, p).matchAll(/\bif\s*\(\s*(?:LIMPIAR_PISTA|LIMPIAR|flag\()/g)];
    if (!bloques.length) { problemas.push(`línea ${linea}: un borrar fuera de un bloque de --limpiar`); continue; }
    const tramo = B.slice(bloques[bloques.length - 1].index, p);
    const cmp = tramo.search(/>\s*TOPE_BARRIDO\b/);
    if (cmp === -1) problemas.push(`línea ${linea}: barre sin comparar contra TOPE_BARRIDO`);
    else if (!/process\.exit\(\s*1\s*\)/.test(tramo.slice(cmp))) problemas.push(`línea ${linea}: compara contra TOPE_BARRIDO y no aborta`);
    const iCatch = B.indexOf("catch", p);
    const abre = iCatch === -1 ? -1 : B.indexOf("{", iCatch);
    if (abre === -1 || !/\bbreak\b/.test(B.slice(abre, cierreDe(B, abre) + 1))) problemas.push(`línea ${linea}: sigue barriendo después de un rechazo`);
    /* Y mira lo que `borrar` dice de la selección, que se tiraba: si no quedó vacía, el clip borrado
       sigue adentro y la edición siguiente tiró Premiere (2026-09-24). */
    else if (!/\.seleccionVaciada\s*===\s*false\s*\)\s*\{[^}]*\bbreak\b/.test(B.slice(cierreDe(B, abre), cierreDe(B, abre) + 300))) {
      problemas.push(`línea ${linea}: no corta si la selección quedó con el clip borrado`);
    }
  }
  const tope = /const TOPE_BARRIDO\s*=\s*(\d+)/.exec(B);
  return { problemas, llamadas, tope: tope ? Number(tope[1]) : null };
}
{
  const panel = /const BORRAR_TOPE\s*=\s*(\d+)/.exec(SRC_CMD);
  const dirH = path.join(raiz, "herramientas");
  const problemas = [];
  let llamadas = 0, herramientas = 0;
  const fuentes = {};
  for (const nom of fs.readdirSync(dirH).filter((n) => n.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(dirH, nom), "utf8");
    fuentes[nom] = src;
    const r = barridosSinContar(src);
    if (!r.llamadas) continue;
    herramientas++;
    llamadas += r.llamadas;
    for (const x of r.problemas) problemas.push(`${nom} ${x}`);
    if (!panel || r.tope !== Number(panel[1])) problemas.push(`${nom}: TOPE_BARRIDO es ${r.tope} y BORRAR_TOPE del panel ${panel ? panel[1] : "?"}`);
  }
  /* Mutaciones sobre las fuentes de verdad: cada una tiene que aparecer. */
  const ciegos = [];
  const muta = (nom, de, a, que) => {
    const src = fuentes[nom] || "";
    const m = src.replace(de, a);
    if (m === src) { ciegos.push(`${nom} ${que}: la mutación no se pudo aplicar`); return; }
    if (!barridosSinContar(m).problemas.length) ciegos.push(`${nom} ${que}`);
  };
  muta("colocar_sincro.js", "aBorrar > TOPE_BARRIDO", "false", "sin comparar contra el tope");
  muta("colocar_propuesta.js", /cortado = true; break; \}/, "cortado = true; }", "sin cortar en el rechazo");
  muta("colocar_fragmentos.js", /if \(cs\.length > TOPE_BARRIDO\) \{[\s\S]*?process\.exit\(1\);\s*\}/, "", "sin el rebote previo");
  muta("colocar_sincro.js", /if \(rb && rb\.seleccionVaciada === false\) \{ seleccionSucia = true; cortado = true; break; \}/, "", "sin mirar la selección");
  if (problemas.length) mal("hay barridos que no cuentan antes o no cortan en el rechazo", problemas.slice(0, 4).join(" · "));
  else if (ciegos.length) mal("el chequeo de los barridos no ve sus mutaciones", ciegos.join(" · "));
  else ok(`las ${llamadas} llamadas a borrar de ${herramientas} herramientas cuentan antes, cortan en el rechazo o con la selección sucia, y su tope es el del panel (${panel[1]})`, "4 mutaciones vistas");
}

titulo("Los colocadores releen el clip por tiempo Y por medio, y no adivinan cuál es");

/*
 * La relectura final de `colocar_fragmentos` buscaba por tiempo solo: la PNG que arranca en el mismo
 * punto pasaba por la locución que se pidió ahí. Y el `--sin-lote` de `colocar_propuesta`, si no
 * encontraba el clip recién puesto, tomaba el ÚLTIMO de la pista y le aplicaba tres `editar`
 * (auditoría 2026-10-17). Es `clipDelMedio` del panel, del lado de las herramientas.
 */
function relecturasFlojas(srcFrag, srcProp) {
  const problemas = [];
  const Bf = blanquear(srcFrag), Bp = blanquear(srcProp);
  const fin = /const c = fin\.find\(\(x\) =>([^;]*)\);/.exec(Bf);
  if (!fin) problemas.push("colocar_fragmentos: no encuentro la relectura final (`fin.find`)");
  else if (!/contieneN\(/.test(fin[1])) problemas.push("colocar_fragmentos: la relectura final busca por tiempo solo");
  const ix = /const ix = cs\.findIndex\(\(c\) =>([^;]*)\);([\s\S]{0,200})/.exec(Bp);
  if (!ix) problemas.push("colocar_propuesta: no encuentro cómo ubica el clip recién puesto (`cs.findIndex`)");
  else {
    if (!/contieneN\(/.test(ix[1])) problemas.push("colocar_propuesta: ubica el clip recién puesto por tiempo solo");
    if (!/if \(ix === -1\) throw\b/.test(ix[2])) problemas.push("colocar_propuesta: sin el clip recién puesto, no rebota");
  }
  if (/\bix\s*=\s*cs\.length\s*-\s*1\b/.test(Bp)) problemas.push("colocar_propuesta: adivina el último clip de la pista");
  return problemas;
}
{
  const srcFrag = fs.readFileSync(path.join(raiz, "herramientas/colocar_fragmentos.js"), "utf8");
  const srcProp = fs.readFileSync(path.join(raiz, "herramientas/colocar_propuesta.js"), "utf8");
  const base = relecturasFlojas(srcFrag, srcProp);
  const ciegos = [];
  const mutaciones = [
    ["la relectura final por tiempo solo", srcFrag.replace("&& contieneN(x.nombre, p.clip)", ""), srcProp],
    ["adivinando el último clip", srcFrag, srcProp.replace(/if \(ix === -1\) throw new Error\([^;]*\);/, "if (ix === -1) ix = cs.length - 1;").replace("const ix =", "let ix =")],
  ];
  for (const [que, f, p] of mutaciones) {
    if (f === srcFrag && p === srcProp) { ciegos.push(que + ": la mutación no se pudo aplicar"); continue; }
    if (!relecturasFlojas(f, p).length) ciegos.push(que);
  }
  if (base.length) mal("hay colocadores que releen por tiempo solo o adivinan el clip", base.join(" · "));
  else if (ciegos.length) mal("el chequeo de las relecturas no ve sus mutaciones", ciegos.join(" · "));
  else ok("las relecturas de los colocadores buscan por tiempo y por medio, y sin el clip rebotan en vez de adivinar", `${mutaciones.length} mutaciones vistas`);
}

titulo("`quirurgico.js --reponer` cuenta las apariciones en el orden del tiempo, no en el de la lista");

/*
 * Emparejaba la n-ésima aparición de un nombre en el estado guardado con la n-ésima de la pista
 * rearmada, contadas en el orden de la LISTA. La guardada podía tener un clip fuera de orden y la
 * rearmada sale ordenada: el punch-in o el Lumetri iban a otro plano del mismo medio, sin aviso
 * (auditoría 2026-10-17). Los dos conteos tienen que salir de copias ordenadas por `desde`.
 */
{
  const q = blanquear(fs.readFileSync(path.join(raiz, "herramientas", "quirurgico.js"), "utf8"));
  const ordena = (txt) => /ahora\.slice\(\)\.sort\(porTiempo\)\.forEach\(/.test(txt) &&
    /for \(const c of \(S\.clips \|\| \[\]\)\.slice\(\)\.sort\(porTiempo\)\)/.test(txt) &&
    /const porTiempo = \(a, b\) => \(a\.desde \|\| 0\) - \(b\.desde \|\| 0\);/.test(txt);
  const mutado = q.replace("ahora.slice().sort(porTiempo).forEach(", "ahora.forEach(");
  if (!ordena(q)) mal("`quirurgico.js --reponer` cuenta las apariciones en el orden de la lista", "un clip fuera de orden manda el trabajo manual a otro plano del mismo medio");
  else if (mutado === q || ordena(mutado)) mal("el chequeo del orden de `quirurgico.js` no ve su mutación");
  else ok("`quirurgico.js --reponer` numera las apariciones de los dos lados en el orden del tiempo", "1 mutación vista");
}

titulo("Las herramientas comparan los nombres normalizados");

/*
 * Premiere devuelve los nombres en NFC y el disco puede darlos en NFD: comparados por bytes, un medio
 * con tilde no era el mismo. La auditoría del 2026-10-17 encontró diez comparaciones así en
 * `herramientas/`. Por mecanismo: toda comparación de un `.nombre` —igualdad, `indexOf`, `startsWith`—
 * pasa por `normalize`, `nfc`, `norm` o `contieneN`, salvo la que es contra un texto fijo —un nombre de
 * la API— y las anotadas abajo con su razón.
 */
const NOMBRES_ANOTADOS = {
  "quirurgico.js": [6, "cinco son nombres de efectos y params de la API, que vienen de Premiere de los dos lados, y la sexta compara el VALOR de un param leído por su nombre (`actual.get(q.nombre) !== q.valor`)"],
};
function comparacionesSinNormalizar(src) {
  const B = blanquear(src);
  const sitios = [];
  const lineas = B.split("\n");
  lineas.forEach((l, i) => {
    if (!/\.nombre\b/.test(l)) return;
    const compara = /\.nombre\)?\s*(?:===|!==)|(?:===|!==)\s*[\w$.]*\.nombre\b|\.nombre\b[^;]{0,40}?\.(?:indexOf|includes|startsWith|endsWith)\(|nombre\.replace\([^)]*\)\s*(?:===|!==)/.test(l);
    if (!compara) return;
    if (/normalize\(|\bnfc\(|\bnorm\(|contieneN\(|igualN\(/.test(l)) return;
    /* contra un texto fijo: en el código blanqueado, unas comillas vacías */
    if (/\.nombre\)?\s*(?:===|!==)\s*(["'`])\s*\1/.test(l) || /(["'`])\s*\1\s*(?:===|!==)\s*[\w$.]*\.nombre\b/.test(l)) return;
    sitios.push(i + 1);
  });
  return sitios;
}
{
  const dirH = path.join(raiz, "herramientas");
  const problemas = [];
  let revisadas = 0;
  for (const nom of fs.readdirSync(dirH).filter((n) => n.endsWith(".js"))) {
    const sitios = comparacionesSinNormalizar(fs.readFileSync(path.join(dirH, nom), "utf8"));
    revisadas++;
    const anot = NOMBRES_ANOTADOS[nom];
    if (sitios.length && !anot) problemas.push(`${nom} (línea ${sitios.join(", ")})`);
    else if (anot && anot[0] !== sitios.length) problemas.push(`${nom}: anotados ${anot[0]}, y hay ${sitios.length} (línea ${sitios.join(", ")})`);
  }
  const ciegos = [];
  const sint = (s) => comparacionesSinNormalizar(s).length;
  if (sint("const x = lista.find((c) => c.nombre === pedido);") !== 1) ciegos.push("no ve una igualdad");
  if (sint("if (String(x.nombre || \"\").indexOf(nom) !== -1) ok();") !== 1) ciegos.push("no ve un indexOf");
  if (sint("const x = lista.find((c) => nfc(c.nombre) === nfc(pedido));") !== 0) ciegos.push("marca una normalizada");
  if (sint("const sinMotion = m.filter((x) => x.nombre !== \"Scale\");") !== 0) ciegos.push("marca una contra un texto fijo");
  if (sint("// c.nombre === pedido, en un comentario") !== 0) ciegos.push("marca un comentario");
  if (problemas.length) mal("hay herramientas que comparan nombres sin normalizar", problemas.join(" · ") + ". Premiere da NFC y el disco puede dar NFD");
  else if (ciegos.length) mal("el chequeo de los nombres no ve sus controles", ciegos.join(" · "));
  else ok(`las ${revisadas} herramientas comparan los nombres normalizados, salvo los de la API anotados`, "5 controles");
}

/* ---------- exportar: leer los in/out SIEMPRE, no solo cuando se pide rango ---------- */

titulo("exportar lee los in/out de la secuencia aunque no se le pida rango");

/*
 * `exportSequence` RESPETA los in/out de la secuencia. Eso ya estaba medido; lo que faltaba es que
 * el verbo lo DIJERA cuando no se le pide un rango, porque hasta el 2026-08-28 solo los leia
 * dentro del `if (hayRango)`.
 *
 * Medido el 2026-08-26 en un corporativo: VIDEO 1 salio de 232,52s con la secuencia terminando en 229,08
 * —3,44s de negro y silencio al final— y los otros dos, sin out point, salieron exactos. La UNICA
 * forma de detectarlo fue medir el archivo de afuera: un export que sale mas corto se nota, uno
 * que sale mas largo con negro al final se entrega.
 *
 * Se exige que la lectura este FUERA del `if (hayRango)` y que el resumen avise. Las dos mitades:
 * leer sin informar no sirve de nada, e informar sin leer no compila.
 */
{
  const src = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
  const iExport = src.indexOf("async function exportar");
  const cuerpo = cuerpoDeFuncion(src, "async function exportar") || "";
  const iLee = cuerpo.indexOf("inOutPrevio = {");
  const iSiRango = cuerpo.indexOf("if (hayRango) {");
  const avisa = /NO se pidi[^\n]*rango[\s\S]{0,200}?YA TIENE in\/out/.test(cuerpo);
  if (iExport === -1) {
    mal("no se encontro `exportar` en comandos.js", "el chequeo quedo apuntando a la nada");
  } else if (iLee === -1) {
    mal("`exportar` no lee los in/out de la secuencia fuera del pedido de rango",
      "un out viejo define el largo del archivo y nada lo menciona: ya salieron 3,44s de negro");
  } else if (iSiRango !== -1 && iLee > iSiRango) {
    mal("`exportar` lee los in/out DENTRO del `if (hayRango)`",
      "asi solo se entera cuando ya se le pidio un rango, que es justo el caso que no importa");
  } else if (!avisa) {
    mal("`exportar` lee los in/out pero no avisa en el RESUMEN cuando recortan",
      "un dato que esta en la respuesta y no en el resumen es un dato que no esta");
  } else {
    ok("lee los in/out siempre y avisa en el resumen cuando recortan");
  }
}

/*
 * EXPORTAR: EL MODO SIN DEFAULT, EL .mov EN COLA, LA CANCELACIÓN Y LA REPOSICIÓN (2026-09-29). Dos
 * reportes de uso, reproducidos en el proyecto de prueba: una cancelación del editor que el verbo siguió
 * reintentando y que salteaba la reposición del in/out, y un .mov por Media Encoder que ignoró el rango.
 * Y lo que apareció midiendo: la reposición en UNA transacción perdía el in cuando la marca vieja estaba
 * entera ANTES del rango. `exportar` se EJECUTA contra una API de mentira con la regla medida de los
 * in/out —en una transacción el out va primero, y un out antes del in actual descarta el in—, y cada
 * error se pasa por `A_MEDIAS.limpiar`, como hace el despachador.
 */
titulo("exportar: modo sin default, .mov en cola, cancelación y reposición en dos transacciones");
{
  const fuentes = ["async function exportar(", "async function tipoDePreset(", "async function rutaLogAME(", "async function leerLogAME(",
    "function textoDeCola(", "function textoDeColaSegunLog(", "function ticksAlCuadro("].map((f) => cuerpoDeFuncion(srcComandos, f));
  const constEstado = (/^const ESTADO_COLA_AME = [^\n]*$/m.exec(srcComandos) || [""])[0];
  const casos = (() => {
    if (fuentes.some((f) => !f) || !constEstado) return { error: "falta `exportar`, `tipoDePreset`, `rutaLogAME`, `leerLogAME`, `textoDeCola`, `textoDeColaSegunLog`, `ticksAlCuadro` o `ESTADO_COLA_AME`" };
    const guion = `
      const vm = require("vm"), fuentes = ${JSON.stringify(fuentes)};
      const T = 254016000000, SENT = -400000, PRESET = "/p.epr", SALIDA = "/s.mov";
      const tk = (s) => ({ ticks: String(Math.round(s * T)) }), sg = (t) => Number(t.ticks) / T;
      /*
       * Media Encoder de mentira, con lo medido: su play ALTERNA —parada o en pausa la arranca, corriendo la
       * pausa—, cada cambio deja una línea en un log UTF-16LE con BOM, puede ignorar los primeros pedidos
       * (recién abierto) y puede tardar en escribir la línea. Cada setTimeout es un "segundo" que pasa.
       */
      const BASE = "/Users/x/Documents/Adobe/Adobe Media Encoder", LOG = BASE + "/26.0/AMEEncodingLog.txt";
      const correr = async ({ marca, formas, params, tipo, parcial, ame }) => {
        ame = ame || {};
        const lineas = [], agenda = []; let tick = 0, pedidos = 0, lecturas = 0;
        const hora = () => "10/01/2026 01:" + String(10 + lineas.length).padStart(2, "0") + ":00 AM";
        const anotar = (que) => lineas.push(hora() + " : " + que);
        anotar("File Successfully Encoded");
        let cola = ame.cola || "parada";
        // La última línea del log puede no ser la cola de ahora: si AME se cayó encodeando, queda un «Started».
        anotar("Queue " + { parada: "Stopped", corriendo: "Started", pausada: "Paused" }[ame.logDice || cola]);
        const agendar = (que) => agenda.push({ en: tick + (ame.demoraLog || 0), que });
        const pasar = () => { tick++; for (const a of agenda.filter((a) => a.en <= tick)) { anotar("Queue " + a.que); agenda.splice(agenda.indexOf(a), 1); } };
        const bufferLog = () => {
          const t = "\\n" + lineas.map((l) => l + "\\r\\n\\r\\n").join(""), b = new Uint8Array(2 + 2 * t.length);
          b[0] = 0xff; b[1] = 0xfe;
          for (let i = 0; i < t.length; i++) { b[2 + 2 * i] = t.charCodeAt(i) & 255; b[3 + 2 * i] = t.charCodeAt(i) >> 8; }
          return b.buffer;
        };
        const st = { in: marca[0], out: marca[1] }, txs = [], llamadas = [], archivos = new Set();
        const sequence = { name: "S",
          getInPoint: async () => tk(st.in), getOutPoint: async () => tk(st.out), getEndTime: async () => tk(3),
          createSetInPointAction: (t) => ({ tipo: "in", v: sg(t) }),
          createSetOutPointAction: (t) => ({ tipo: "out", v: sg(t) }) };
        const project = { lockedAccess: (f) => f(),
          executeTransaction: (cb) => {
            const acts = []; cb({ addAction: (a) => acts.push(a) });
            txs.push(acts.map((a) => a.tipo).join("+"));
            const outs = acts.filter((a) => a.tipo === "out"), ins = acts.filter((a) => a.tipo === "in");
            if (outs.length && ins.length) {
              for (const o of outs) st.out = o.v;
              if (st.out < st.in) st.in = SENT; else for (const i of ins) st.in = i.v;
            } else for (const a of acts) st[a.tipo] = a.v;
            return true;
          } };
        const em = { isAMEInstalled: true,
          getExportFileExtension: () => { throw new Error("is not a function"); },
          exportSequence: async () => {
            const f = formas[llamadas.length]; llamadas.push(1);
            if (f instanceof Error) { if (parcial) archivos.add(SALIDA); throw f; }
            if (f === true) archivos.add(SALIDA);
            return f;
          },
          launchEncoder: async () => true,
          startBatchEncode: async () => {
            pedidos++;
            if (pedidos < (ame.listoEn || 1)) return true;   // recién abierto: contesta true y no hace nada
            // Sin nada listo todavía, lo que escribe el Media Encoder de verdad: «Resumed» y enseguida «Stopped».
            if (cola === "parada" && pedidos <= (ame.sinNadaListo || 0)) { agendar("Resumed"); agendar("Stopped"); }
            else if (cola === "corriendo") { cola = "pausada"; agendar("Paused"); }
            else if (ame.terminaEnseguida) { agendar("Started"); agendar("Stopped"); }   // un export corto, entre dos miradas
            else { cola = "corriendo"; agendar("Started"); }
            if (!ame.demoraLog) pasar(), tick--;
            return true;
          } };
        const getEntryWithUrl = async (url) => {
          const ruta = url.replace(/^file:/, "");
          if (ruta === BASE && !ame.sinLog) return { getEntries: async () => [{ isFolder: true, name: "Audio Previews" }, { isFolder: true, name: "25.0" }, { isFolder: true, name: "26.0" }] };
          if (ruta === LOG && !ame.sinLog) return { read: async (o) => {
            if (!o || o.format !== "bin") throw new Error("se leyó como texto");
            if (ame.seRompe && lecturas++ > 0) throw new Error("ocupado");
            return bufferLog();
          } };
          if (ruta === PRESET) return { read: async () => "<x><ExporterFileType>" + tipo + "</ExporterFileType></x>" };
          if (archivos.has(ruta)) return { read: async () => "" };
          throw new Error("no existe");
        };
        const ctx = {
          ppro: { Constants: { ExportType: { IMMEDIATELY: 0, QUEUE_TO_AME: 1, QUEUE_TO_APP: 2 } },
                  EncoderManager: { getManager: () => em }, TickTime: { createWithTicks: (t) => ({ ticks: t }) } },
          uxp: { storage: { localFileSystem: { getEntryWithUrl, getPluginFolder: async () => ({ nativePath: "/Users/x/Library/P" }) }, formats: { binary: "bin" } } },
          require: (m) => (m === "os" ? { homedir: () => "/Users/x" } : null),
          getProyectoYSecuencia: async () => ({ project, sequence }),
          aSegundos: sg, aTick: tk, A_MEDIAS: {}, setTimeout: (f) => { pasar(); f(); }, transaccion: (p, f, n) => p.executeTransaction(f, n),
          TICKS_POR_SEGUNDO: T, SESION: { exportes: 0, frames: 0 }
        };
        vm.runInNewContext(${JSON.stringify(constEstado)} + "\\n" + fuentes.join("\\n") + "\\nthis.f = exportar;", ctx);
        const out = { txs, llamadas: 0 };
        try {
          const r = await ctx.f(Object.assign({ preset: PRESET, salida: SALIDA }, params));
          out.resumen = r.resumen; out.volvioBien = r.volvioBien;
        } catch (e) {
          out.error = String(e.message || e).slice(0, 400);
          const am = ctx.A_MEDIAS.exportar;
          out.aMedias = !!am;
          if (am) out.limpio = await am.limpiar();
        }
        out.llamadas = llamadas.length;
        out.final = [st.in, st.out];
        out.ame = { pedidos, cola };
        return out;
      };
      const H264 = 1211250228, MOOV = 1299148630, CANCEL = new Error("Error: User has cancelled the export");
      (async () => console.log(JSON.stringify({
        sinModo: await correr({ marca: [SENT, SENT], formas: [true], params: {}, tipo: H264 }),
        lote: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "lote" }, tipo: H264 }),
        movEnCola: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame", desde: 1, hasta: 2 }, tipo: MOOV }),
        cancelado: await correr({ marca: [1, 2], formas: [CANCEL, true, true], params: { modo: "ya", desde: 2.4, hasta: 2.9 },
                                  tipo: MOOV, parcial: true }),
        otroError: await correr({ marca: [1, 2], formas: [new Error("Disk full"), true, true],
                                  params: { modo: "ya", desde: 2.4, hasta: 2.9 }, tipo: H264 }),
        firma: await correr({ marca: [SENT, SENT], formas: [new Error("Illegal Parameter type"), true], params: { modo: "ya" }, tipo: H264 }),
        espejo: await correr({ marca: [1, 2], formas: [true], params: { modo: "ya", desde: 2.4, hasta: 2.9 }, tipo: H264 }),
        despues: await correr({ marca: [2, 2.84], formas: [true], params: { modo: "ya", desde: 0.5, hasta: 1 }, tipo: H264 }),
        sentinel: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ya", desde: 1, hasta: 2 }, tipo: H264 }),
        movSinRango: await correr({ marca: [1, 2], formas: [true], params: { modo: "ame" }, tipo: MOOV }),
        colaParada: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264 }),
        colaRecienAbierta: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264, ame: { listoEn: 2 } }),
        colaLogLento: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264, ame: { demoraLog: 3 } }),
        colaSinNadaListo: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264, ame: { sinNadaListo: 2 } }),
        colaNuncaLista: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264, ame: { sinNadaListo: 99 } }),
        colaListaAlFinal: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264, ame: { sinNadaListo: 3, demoraLog: 2 } }),
        colaTerminaEnseguida: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264, ame: { terminaEnseguida: true } }),
        colaCorriendo: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264, ame: { cola: "corriendo" } }),
        colaPausada: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264, ame: { cola: "pausada" } }),
        sinLog: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264, ame: { sinLog: true } }),
        logSeRompe: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264, ame: { listoEn: 2, seRompe: true } }),
        viejaCerrado: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame", ameAbierto: false }, tipo: H264, ame: { logDice: "corriendo" } }),
        pausaViejaCerrado: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame", ameAbierto: false }, tipo: H264, ame: { logDice: "pausada" } }),
        viejaSinDato: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame" }, tipo: H264, ame: { logDice: "corriendo" } }),
        corriendoAbierto: await correr({ marca: [SENT, SENT], formas: [true], params: { modo: "ame", ameAbierto: true }, tipo: H264, ame: { cola: "corriendo" } })
      })))();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  const { sinModo, lote, movEnCola, cancelado, otroError, firma, espejo, despues, sentinel, movSinRango,
          colaParada, colaRecienAbierta, colaLogLento, colaSinNadaListo, colaNuncaLista, colaListaAlFinal, colaTerminaEnseguida,
          colaCorriendo, colaPausada, sinLog, logSeRompe, viejaCerrado, pausaViejaCerrado, viejaSinDato, corriendoAbierto } = casos;
  const cola = (c, pedidos, estado, re) => c && !c.error && c.ame.pedidos === pedidos && c.ame.cola === estado && re.test(c.resumen || "");
  const noToco = (c) => c && c.error && c.txs.length === 0 && c.llamadas === 0;
  const igual = (a, b) => Array.isArray(a) && Math.abs(a[0] - b[0]) < 0.01 && Math.abs(a[1] - b[1]) < 0.01;
  const srv = fs.readFileSync(path.join(raiz, "server/index.js"), "utf8");
  const iHerr = srv.indexOf('"premiere_exportar"');
  const bloqueHerr = iHerr === -1 ? "" : srv.slice(iHerr, srv.indexOf("server.registerTool(", iHerr));
  if (casos.error) {
    mal("`exportar` no se pudo ejecutar contra la API de mentira", casos.error);
  } else if (!noToco(sinModo) || !/Falta `modo`/.test(sinModo.error)) {
    mal("`exportar` sin `modo` no rebota antes de tocar nada",
        "fue `ame` por defecto mientras USO.md decía `ya`, y los dos tienen su trampa · " + JSON.stringify(sinModo).slice(0, 200));
  } else if (!/modo: z\.enum\(\["ya", "ame"\]\)\.describe\(/.test(bloqueHerr)) {
    mal("`premiere_exportar` no exige `modo`, o todavía ofrece `lote`", "desde MCP el default volvería a elegir por quien llama");
  } else if (!noToco(lote) || !/`lote` no exporta/.test(lote.error)) {
    mal("`exportar` acepta `lote`", "medido el 2026-09-29: exportSequence con QUEUE_TO_APP devuelve false con las tres formas y no escribe nada");
  } else if (!noToco(movEnCola) || !/QuickTime/.test(movEnCola.error)) {
    mal("un .mov en cola con rango no rebota antes de tocar nada",
        "Media Encoder exporta la secuencia ENTERA: medido con ProRes y con H.264 en .mov · " + JSON.stringify(movEnCola).slice(0, 200));
  } else if (!cancelado.error || !/CANCELADO/.test(cancelado.error) || cancelado.llamadas !== 1 || !/PARCIAL/.test(cancelado.error)) {
    mal("una cancelación no corta los intentos, o no dice que quedó un archivo PARCIAL",
        "el editor canceló a los ~49 min y el verbo siguió probando formas: una que entrara relanzaba el render · " + JSON.stringify(cancelado).slice(0, 240));
  } else if (!cancelado.aMedias || !igual(cancelado.final, [1, 2]) || !/REPUESTOS/.test(cancelado.limpio || "")) {
    mal("tras la cancelación el in/out del editor no vuelve", "quedaba el rango del export, y el `exportar` siguiente lo leía como `inOutPrevio` · " + JSON.stringify(cancelado).slice(0, 240));
  } else if (!otroError.error || otroError.llamadas !== 1 || !/FALL/.test(otroError.error) || !igual(otroError.final, [1, 2])) {
    mal("un error del export que no es de firma sigue probando formas, o no repone el in/out", JSON.stringify(otroError).slice(0, 240));
  } else if (firma.error || firma.llamadas !== 2) {
    mal("una firma equivocada (\"Illegal Parameter type\") ya no pasa a la forma siguiente", JSON.stringify(firma).slice(0, 200));
  } else if (espejo.error || !espejo.volvioBien || !igual(espejo.final, [1, 2]) || espejo.txs.some((t) => t.includes("+"))) {
    mal("la reposición pierde el in cuando la marca vieja queda entera ANTES del rango",
        "medido el 2026-09-29 en UNA transacción: de 2,40–2,90 a 1,00–2,00 quedó −400000–2,00 · " + JSON.stringify(espejo).slice(0, 240));
  } else if (despues.error || !igual(despues.final, [2, 2.84]) || sentinel.error || !igual(sentinel.final, [-400000, -400000]) ||
             !/volvió a no tenerlos/.test(sentinel.resumen || "")) {
    mal("la reposición en dos transacciones no devuelve la marca vieja DESPUÉS del rango, o el sentinel",
        JSON.stringify({ despues, sentinel }).slice(0, 300));
  } else if (movSinRango.error || !/IGNORA/.test(movSinRango.resumen || "") || /los RESPETA/.test(movSinRango.resumen || "")) {
    mal("con un .mov en cola el resumen promete que se respeta el in/out que ya tenía la secuencia",
        "medido: la cola lo ignora y sale la secuencia entera");
  } else if (!cola(colaCorriendo, 0, "corriendo", /la cola CORRE/) || !cola(colaPausada, 0, "pausada", /EN PAUSA[\s\S]*NO se pidió/)) {
    mal("`exportar` pide arrancar una cola que corre o está en pausa",
        "el pedido ALTERNA: en un proyecto real dejó la cola en pausa y reanudó el export pausado de otro · " +
        JSON.stringify({ colaCorriendo: colaCorriendo && colaCorriendo.ame, colaPausada: colaPausada && colaPausada.ame }));
  } else if (!cola(colaParada, 1, "corriendo", /cola ARRANCADA/) || !cola(colaLogLento, 1, "corriendo", /cola ARRANCADA/)) {
    mal("`exportar` repite el arranque sobre una cola que ya arrancó", "el segundo pedido la pausa · " +
        JSON.stringify({ colaParada: colaParada && colaParada.ame, colaLogLento: colaLogLento && colaLogLento.ame }));
  } else if (!cola(colaRecienAbierta, 2, "corriendo", /tras 2 pedido/)) {
    mal("`exportar` no vuelve a pedir cuando Media Encoder ignoró el primero",
        "con AME recién abierto el primer pedido contesta true y no arranca nada (medido el 2026-09-21) · " + JSON.stringify(colaRecienAbierta && colaRecienAbierta.ame));
  } else if (!cola(colaSinNadaListo, 3, "corriendo", /cola ARRANCADA[\s\S]*tras 3 pedido/) ||
             !cola(colaNuncaLista, 4, "parada", /no había nada listo[\s\S]*NO arrancó/) ||
             !cola(colaListaAlFinal, 4, "corriendo", /cola ARRANCADA[\s\S]*tras 4 pedido/)) {
    mal("`exportar` deja de pedir cuando Media Encoder contestó que no había nada listo, o no lo dice",
        "«Resumed → Stopped» deja la cola PARADA: en 14 de 15 rachas del log el ítem arrancó 3 a 21 s después del primer pedido · " +
        JSON.stringify({ colaSinNadaListo: colaSinNadaListo && colaSinNadaListo.ame, colaNuncaLista: colaNuncaLista && colaNuncaLista.ame,
                         colaListaAlFinal: colaListaAlFinal && { ame: colaListaAlFinal.ame, resumen: (colaListaAlFinal.resumen || "").slice(-160) } }));
  } else if (!cola(colaTerminaEnseguida, 1, "parada", /cola ARRANCADA[\s\S]*volvió a pararse/)) {
    mal("`exportar` no ve que un export corto arrancó y terminó entre dos miradas",
        "«Started → Stopped» termina en parada: mirar sólo el último estado lo daba por no arrancado y volvía a pedir · " +
        JSON.stringify(colaTerminaEnseguida && { ame: colaTerminaEnseguida.ame, resumen: (colaTerminaEnseguida.resumen || "").slice(-200) }));
  } else if (!sinLog || sinLog.error || sinLog.ame.pedidos !== 1 || !/UNA vez/.test(sinLog.resumen || "") ||
             !logSeRompe || logSeRompe.error || logSeRompe.ame.pedidos !== 1 || !/no se pudo releer/.test(logSeRompe.resumen || "")) {
    mal("sin poder leer el log de Media Encoder, `exportar` pide más de una vez o no dice que no pudo mirar",
        "sin ver la cola, repetir el pedido es jugar a alternarla · " + JSON.stringify({ sinLog: sinLog && sinLog.ame, logSeRompe: logSeRompe && logSeRompe.ame }));
  } else if (!cola(viejaCerrado, 1, "corriendo", /estaba CERRADO[\s\S]*no contó[\s\S]*cola ARRANCADA/) ||
             !cola(pausaViejaCerrado, 1, "corriendo", /estaba CERRADO[\s\S]*«Queue Paused»[\s\S]*cola ARRANCADA/)) {
    mal("con Media Encoder cerrado, `exportar` le cree al «Started» o al «Paused» que quedó en el log",
        "si AME se cayó encodeando, esa línea es de una sesión muerta: la cola que abre `launchEncoder` arranca parada y el ítem " +
        "esperaba sin que nadie la arrancara · " + JSON.stringify({ viejaCerrado: viejaCerrado && viejaCerrado.ame, pausaViejaCerrado: pausaViejaCerrado && pausaViejaCerrado.ame }));
  } else if (!cola(viejaSinDato, 0, "parada", /la cola CORRE[\s\S]*No se pudo ver si Media Encoder estaba abierto/) ||
             !cola(corriendoAbierto, 0, "corriendo", /la cola CORRE/) || /No se pudo ver/.test(corriendoAbierto.resumen || "")) {
    mal("sin saber si Media Encoder está abierto `exportar` deja de creerle al log o no avisa, o con AME abierto sigue dudando",
        JSON.stringify({ viejaSinDato: viejaSinDato && { ame: viejaSinDato.ame, resumen: (viejaSinDato.resumen || "").slice(-200) },
                         corriendoAbierto: corriendoAbierto && (corriendoAbierto.resumen || "").slice(-200) }));
  } else {
    ok("sin `modo` y con `lote` rebota, un .mov en cola con rango rebota, una cancelación corta y repone, la reposición va en dos transacciones, " +
       "y la cola de Media Encoder se arranca sólo si está parada —o si AME estaba cerrado y el log quedó viejo—, sin repetir el pedido cuando ya registró el cambio");
  }
}

/*
 * `cortesDeEscena` NO RELANZA EL ANÁLISIS (2026-09-30). Tenía el bucle que tenía `exportar`: ante
 * cualquier error, y ante una forma que aceptaba pero no mostraba el cambio a los 6 s, probaba la
 * siguiente. El análisis es asíncrono, así que la siguiente encolaba otro sobre el mismo clip. Por
 * posición y sin comentarios: sólo "Illegal Parameter type" pasa, y después de una forma que aceptó se frena.
 */
titulo("cortesDeEscena: sólo una firma equivocada pasa a la forma siguiente, y no relanza el análisis");
{
  const c = (cuerpoDeFuncion(srcComandos, "async function cortesDeEscena(") || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  if (!c) mal("no encuentro `cortesDeEscena`");
  else if (c.indexOf("if (/illegal parameter/i.test(msg)) continue;") === -1 || !/detenido = msg;\s*break;/.test(c)) {
    mal("`cortesDeEscena` prueba otra forma ante cualquier error", "un error del análisis no es una firma equivocada: la forma siguiente lo relanza");
  } else if (!/NO cambió nada"\);\s*break;/.test(c)) {
    mal("`cortesDeEscena` prueba otra forma después de una que aceptó", "el análisis es asíncrono: la siguiente encolaba otro sobre el mismo clip");
  } else ok("`cortesDeEscena` corta ante un error del análisis y frena después de la forma que aceptó");
}

/*
 * EL ORDEN DE LA LISTA DE CADA PISTA (2026-09-30). Premiere dibuja y exporta suponiendo que la lista de
 * una pista está en el orden del tiempo, y un clip fuera de orden no se ve aunque `clips` lo lea en su
 * lugar: así se perdían las colas de `cortar`. Se EJECUTAN el chequeo de `revisar` —que tiene que
 * encontrar una pista desordenada y callarse con una ordenada— y `rompeElOrden`, la guarda de `editar`:
 * pasar a un vecino rebota, correr un clip entre sus vecinos no. Y por posición, que `editar` la mire
 * ANTES de armar el movimiento.
 */
titulo("El orden de la lista de cada pista: `revisar` lo detecta y `editar` no lo rompe");
{
  const f = ["async function revisar(", "async function rompeElOrden("].map((x) => cuerpoDeFuncion(srcComandos, x));
  const cEditar = (cuerpoDeFuncion(srcComandos, "async function editar(") || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const casos = (() => {
    if (f.some((x) => !x)) return { error: "falta `revisar` o `rompeElOrden`" };
    const guion = `
      const vm = require("vm"), fuentes = ${JSON.stringify(f)}, T = 254016000000;
      const item = (n, d, h) => ({ getStartTime: async () => ({ ticks: String(d * T) }), getEndTime: async () => ({ ticks: String(h * T) }),
        getInPoint: async () => ({ ticks: "0" }), getName: async () => n });
      const secuencia = (listas) => ({ name: "S", getTimebase: async () => String(T / 25),
        getVideoTrackCount: async () => listas.length, getAudioTrackCount: async () => 0,
        getVideoTrack: async (i) => ({ getTrackItems: async () => listas[i] }), getAudioTrack: async () => null });
      const ctx = { TICKS_POR_SEGUNDO: T, ppro: { Constants: { TrackItemType: { CLIP: "CLIP" } } },
        estadoDeSalida: async () => false, avisoDeSalida: () => "", firmaMotion: async () => null };
      vm.runInNewContext(fuentes.join("\\n") + "\\nthis.revisar = revisar; this.rompe = rompeElOrden;", ctx);
      (async () => {
        const a = item("a", 0, 6), b = item("b", 6, 12), c = item("c", 12, 18);
        ctx.getProyectoYSecuencia = async () => ({ project: {}, sequence: secuencia([[item("h", 0, 3), item("x", 6, 9), item("cola", 3, 6)]]) });
        const desordenada = await ctx.revisar({});
        ctx.getProyectoYSecuencia = async () => ({ project: {}, sequence: secuencia([[item("h", 0, 3), item("cola", 3, 6), item("x", 6, 9)]]) });
        const ordenada = await ctx.revisar({});
        const s = secuencia([[a, b, c]]);
        console.log(JSON.stringify({
          desordenada: { n: desordenada.fueraDeOrden, resumen: desordenada.resumen.slice(0, 200) },
          ordenada: { n: ordenada.fueraDeOrden, resumen: ordenada.resumen.slice(0, 120) },
          pasa: (await ctx.rompe(s, [b], 10 * T)).length, corto: (await ctx.rompe(s, [b], 0.5 * T)).length,
          atras: (await ctx.rompe(s, [c], -13 * T)).length
        }));
      })();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  const iGuarda = cEditar.indexOf("rompeElOrden(sequence"), iMover = cEditar.indexOf("createMoveAction(");
  if (casos.error) mal("el chequeo del orden de la lista no se pudo ejecutar", casos.error);
  else if (casos.desordenada.n !== 1 || !/FUERA DE ORDEN/.test(casos.desordenada.resumen)) {
    mal("`revisar` no encuentra un clip fuera de orden en la lista de su pista",
        "Premiere no lo dibuja ni lo exporta, y `clips` lo lee en su lugar: `revisar` es el único que puede verlo · " + JSON.stringify(casos.desordenada));
  } else if (casos.ordenada.n !== 0 || /FUERA DE ORDEN/.test(casos.ordenada.resumen)) {
    mal("`revisar` marca fuera de orden una pista ordenada", "rechazar lo correcto es el peor fallo de una guarda · " + JSON.stringify(casos.ordenada));
  } else if (casos.pasa < 1 || casos.atras < 1) {
    mal("`rompeElOrden` deja pasar un movimiento que cruza a un vecino", JSON.stringify(casos));
  } else if (casos.corto !== 0) {
    mal("`rompeElOrden` rebota un movimiento que queda entre sus vecinos", JSON.stringify(casos));
  } else if (iGuarda === -1 || iMover === -1 || iGuarda > iMover) {
    mal("`editar` no mira el orden de la lista ANTES de mover", "un clip que pasa a un vecino deja de verse (medido el 2026-09-30)");
  } else {
    ok("`revisar` encuentra el clip fuera de orden y se calla con la pista ordenada, y `editar` rebota el movimiento que cruza a un vecino");
  }
}

/*
 * REPITE MATERIAL (2026-10-07, un reporte de uso). Dos vecinos del mismo medio que se pisan en la FUENTE pasaban
 * por `revisar` como "sin solapes": el timeline estaba limpio y la frase sonaba dos veces. Se EJECUTA sobre
 * una secuencia de mentira con el caso que tiene que marcar y los que tienen que callar —un cuadro de pisado,
 * que es redondeo; dos pedazos de una foto; dos cámaras con el mismo nombre de archivo; un salto atrás sin
 * pisar—. El audio del mismo par es el mismo lugar, no otro.
 *
 * Y A OTRA VELOCIDAD SE MIDE (2026-10-20): `getInPoint` va en tiempo de clip —fuente ÷ velocidad, medido con el
 * cuadro al 200% y al 50%—. El par de la prueba es uno a 1x del 10 al 20 de la fuente y otro a 0,5x con entrada 30
 * de la API, que es el 15 al 20: se pisan 5 s, y con la entrada tomada como fuente no se pisaban. Sin repetir, el
 * segundo arranca en el 20. Un par INVERTIDO va como sin medir.
 */
titulo("`revisar` marca a los vecinos que REPITEN MATERIAL en la fuente, y nada más");
{
  const fija = (srcComandos.match(/^const ES_IMAGEN_FIJA = [^\n]+/m) || [""])[0];
  const f = fija + "\n" + cuerpoDeFuncion(srcComandos, "async function revisar(");
  const r = (() => {
    if (!f) return { error: "falta `revisar`" };
    const guion = `
      const vm = require("vm"), T = 254016000000;
      const clip = (n, d, h, entrada, ruta, v) => ({ getStartTime: async () => ({ ticks: String(d * T) }),
        getEndTime: async () => ({ ticks: String(h * T) }), getInPoint: async () => ({ ticks: String(Math.round(entrada * T)) }),
        getName: async () => n, velocidad: v === undefined ? 1 : v,
        getProjectItem: async () => ({ name: n, getMediaFilePath: async () => ruta }) });
      const pista = (repite) => [
        clip("M", 0, 10, 100, "/m/M.mp4"),
        clip("M", 10, 20, repite ? 108 : 110, "/m/M.mp4"),
        clip("M", 20, 30, (repite ? 118 : 120) - 0.04, "/m/M.mp4"),
        clip("M", 30, 40, 50, "/m/M.mp4"),
        clip("foto", 40, 45, 3600, "/m/foto.png"), clip("foto", 45, 50, 3600, "/m/foto.png"),
        clip("C0001", 50, 60, 0, "/camA/C0001.MP4"), clip("C0001", 60, 70, 5, "/camB/C0001.MP4"),
        clip("L", 70, 80, 10, "/m/L.mp4"), clip("L", 80, 90, repite ? 30 : 40, "/m/L.mp4", 0.5),
        clip("R", 90, 100, 10, "/m/R.mp4", -1), clip("R", 100, 110, 5, "/m/R.mp4"),
      ];
      const secuencia = (repite) => ({ name: "S", getTimebase: async () => String(T / 25),
        getVideoTrackCount: async () => 1, getAudioTrackCount: async () => 1,
        getVideoTrack: async () => ({ getTrackItems: async () => pista(repite) }), getAudioTrack: async () => ({ getTrackItems: async () => pista(repite) }) });
      const ctx = { TICKS_POR_SEGUNDO: T, ppro: { Constants: { TrackItemType: { CLIP: "CLIP" } }, ClipProjectItem: { cast: (pi) => pi } },
        estadoDeSalida: async () => false, avisoDeSalida: () => "", firmaMotion: async () => null, velocidadDe: async (it) => it.velocidad };
      vm.runInNewContext(${JSON.stringify(f)} + "\\nthis.revisar = revisar;", ctx);
      const de = (x) => ({ lugares: x.repitenMaterial, sinMedir: x.repitenSinMedir,
        pares: x.pistas.map((p) => p.repiten.map((q) => q.indices.join("/") + "@" + q.segundosRepetidos)), resumen: x.resumen.slice(0, 500) });
      (async () => {
        ctx.getProyectoYSecuencia = async () => ({ project: {}, sequence: secuencia(true) });
        const con = de(await ctx.revisar({}));
        ctx.getProyectoYSecuencia = async () => ({ project: {}, sequence: secuencia(false) });
        const sin = de(await ctx.revisar({}));
        console.log(JSON.stringify({ con, sin }));
      })();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  if (r.error) mal("`revisar` no se pudo ejecutar contra una secuencia de mentira", r.error);
  else if (JSON.stringify(r.con.pares.map((p) => p[0])) !== JSON.stringify(["0/1@2", "0/1@2"]) || !/REPITEN MATERIAL/.test(r.con.resumen) ||
           !/\[0\]\/\[1\]/.test(r.con.resumen)) {
    mal("`revisar` no marca el par que se pisa 2 s en la fuente, o marca otro",
        "el pisado de un cuadro es redondeo; una foto, un título o dos cámaras con el mismo nombre no repiten nada · " + JSON.stringify(r.con));
  } else if (JSON.stringify(r.con.pares) !== JSON.stringify([["0/1@2", "8/9@5"], ["0/1@2", "8/9@5"]])) {
    mal("`revisar` no mide el par a otra velocidad en FUENTE",
        "a 0,5x la entrada de la API es fuente ÷ velocidad (medido el 2026-10-20): el par se pisa 5 s · " + JSON.stringify(r.con));
  } else if (r.con.lugares !== 2) {
    mal("`revisar` cuenta el video y el audio de una repetición como dos lugares", JSON.stringify(r.con));
  } else if (r.con.sinMedir !== 2 || !/NO se midió/.test(r.con.resumen)) {
    mal("`revisar` mide o calla el par INVERTIDO", "invertido no está medido qué devuelve `getInPoint`: va como sin medir · " + JSON.stringify(r.con));
  } else if (r.sin.lugares !== 0 || /REPITE/.test(r.sin.resumen)) {
    mal("`revisar` marca una repetición en una secuencia sin pisados", "rechazar lo correcto es el peor fallo de una guarda · " + JSON.stringify(r.sin));
  } else ok("`revisar` marca el par que se pisa 2 s y el de 0,5x que se pisa 5 en la fuente, en V y en A como UN lugar cada uno; calla el cuadro, la foto, las dos cámaras y el salto atrás, y el invertido va sin medir");
}

/*
 * LA ENTRADA A OTRA VELOCIDAD SE INFORMA EN FUENTE (2026-10-20). `getInPoint` va en tiempo de clip —fuente ÷
 * velocidad, medido con el cuadro y su timecode al 200% y al 50%—: `clips` listaba entrada 3 para un clip al 200%
 * que mostraba el segundo 6, y `radiografia` le daba del 3 al 11 a uno que iba del 6 al 14. Se EJECUTA `clips` con
 * un clip a 2x y otro a 1x; en `radiografia`, por posición y sin comentarios, la entrada y la salida van por la
 * velocidad; y `transicion` no calcula el handle de un clip a otra velocidad, que mezclaba unidades.
 */
titulo("A otra velocidad, `clips` y `radiografia` dan la entrada en fuente, y `transicion` no inventa el handle");
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const fuentes = ["async function clips(", "async function tiemposDe(", "async function ticksDe(", "async function velocidadDe(",
    "function aNumero(", "function enCuadros(", "async function esCapaDeAjuste(", "async function ojito("].map((f) => cuerpoDeFuncion(srcComandos, f));
  const r = (() => {
    if (fuentes.some((f) => !f)) return { error: "falta una de: clips, tiemposDe, ticksDe, velocidadDe, aNumero, enCuadros, esCapaDeAjuste, ojito" };
    const guion = `
      const vm = require("vm"), T = 254016000000, fuentes = ${JSON.stringify(fuentes)};
      const clip = (d, h, entradaApi, vel) => ({ getStartTime: async () => ({ ticks: String(d * T) }),
        getEndTime: async () => ({ ticks: String(h * T) }), getInPoint: async () => ({ ticks: String(entradaApi * T) }),
        getName: async () => "cam.mov", getSpeed: async () => vel, isDisabled: async () => false });
      const items = [clip(0, 4, 3, 2), clip(4, 8, 6, 1)];
      const sequence = { name: "S", getTimebase: async () => String(T / 25), getVideoTrackCount: async () => 1, getAudioTrackCount: async () => 0,
        getVideoTrack: async () => ({ getTrackItems: async () => items.slice() }) };
      const ctx = { TICKS_POR_SEGUNDO: T, ppro: { Constants: { TrackItemType: { CLIP: "CLIP" } } }, aSegundos: (k) => Number(k.ticks) / T,
        getProyectoYSecuencia: async () => ({ sequence }), estadoDeSalida: async () => false, avisoDeSalida: () => "" };
      vm.runInNewContext(fuentes.join("\\n") + "\\nthis.clips = clips;", ctx);
      ctx.clips({}).then((x) => console.log(JSON.stringify(x.clips.map((c) => [c.entrada, c.desfase, c.velocidad]))));`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  const cRadio = sinCom(cuerpoDeFuncion(srcComandos, "async function radiografia("));
  const cTrans = sinCom(cuerpoDeFuncion(srcComandos, "async function transicion("));
  const iHandle = cTrans.indexOf("const handleDe = async"), iIn = cTrans.indexOf("getInPoint()", iHandle);
  const trozo = iHandle === -1 || iIn === -1 ? "" : cTrans.slice(iHandle, iIn);
  const iVel = /const v = await velocidadDe\(c\);\s*if \(v !== 1\) return \{ error:/.test(trozo) ? 0 : -1;
  if (r.error) mal("`clips` no se pudo ejecutar con un clip a 2x", r.error);
  else if (JSON.stringify(r) !== JSON.stringify([[6, 6, 2], [6, 2, 1]])) {
    mal("`clips` no da la entrada en FUENTE a otra velocidad",
        "al 200%, la API lee 3 donde el cuadro muestra el 6 de la fuente (medido el 2026-10-20) · " + JSON.stringify(r));
  } else if (!/entrada:\s*Number\(\(t\.entrada \* factor\)/.test(cRadio) ||
             !/salida:\s*Number\(\(\(t\.entrada \+ \(t\.hasta - t\.desde\)\) \* factor\)/.test(cRadio)) {
    mal("`radiografia` no lleva la entrada y la salida a FUENTE con la velocidad",
        "un clip al 200% del 6 al 14 de la fuente salía de 3 a 11, y el rearmado pone ese material");
  } else if (iHandle === -1 || iIn === -1 || iVel === -1) {
    mal("`transicion` calcula el handle de un clip a otra velocidad", "resta el arranque del medio, en fuente, a una entrada en tiempo de clip");
  } else ok("a 2x `clips` da la entrada 6 de la fuente —la API lee 3—, `radiografia` multiplica entrada y salida, y `transicion` no calcula ese handle");
}

/*
 * Y `armarSecuencia` LO AVISA ANTES (2026-10-07). El pisado del curso salió de un armado, y nada lo dijo
 * hasta que se escuchó. Se EJECUTA `fragmentosQueSePisan` con los casos de `revisar` —2 s se avisa; un
 * cuadro, una foto, dos medios distintos y un pisado que no es de fragmentos SEGUIDOS, no— y por posición,
 * que `armarSecuencia` lo llame y lo lleve al resumen.
 */
titulo("`armarSecuencia` avisa de los fragmentos seguidos del mismo medio que se pisan en la fuente");
{
  const fija = (srcComandos.match(/^const ES_IMAGEN_FIJA = [^\n]+/m) || [""])[0];
  const f = cuerpoDeFuncion(srcComandos, "function fragmentosQueSePisan(");
  const cArmar = (cuerpoDeFuncion(srcComandos, "async function armarSecuencia(") || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  let r = null;
  try {
    const ctx = {};
    require("vm").runInNewContext(fija + "\n" + f + "\nthis.f = fragmentosQueSePisan;", ctx);
    const de = (x) => x.medio, u = 1.5 / 25;
    const caso = (lista) => ctx.f(lista, de, u).map((p) => p.fragmentos.join("/") + "@" + p.segundos);
    r = {
      pisa: caso([{ medio: "M", desde: 2, hasta: 8 }, { medio: "M", desde: 6, hasta: 12 }]),
      cuadro: caso([{ medio: "M", desde: 2, hasta: 8 }, { medio: "M", desde: 7.96, hasta: 12 }]),
      foto: caso([{ medio: "f.png", desde: 0, hasta: 3 }, { medio: "f.png", desde: 0, hasta: 3 }]),
      otro: caso([{ medio: "M", desde: 2, hasta: 8 }, { medio: "N", desde: 6, hasta: 12 }]),
      salteado: caso([{ medio: "M", desde: 2, hasta: 8 }, { medio: "N", desde: 0, hasta: 3 }, { medio: "M", desde: 6, hasta: 12 }]),
    };
  } catch (e) { r = { error: String(e.message || e).slice(0, 300) }; }
  const iLlama = cArmar.indexOf("fragmentosQueSePisan(fragmentos"), iResumen = cArmar.indexOf("pisados.length");
  if (r.error) mal("`fragmentosQueSePisan` no se pudo ejecutar", r.error);
  else if (JSON.stringify(r.pisa) !== JSON.stringify(["0/1@2"])) mal("`fragmentosQueSePisan` no ve dos fragmentos seguidos que se pisan 2 s", JSON.stringify(r));
  else if (r.cuadro.length || r.foto.length || r.otro.length || r.salteado.length) {
    mal("`fragmentosQueSePisan` avisa de un cuadro, de una foto, de dos medios distintos o de fragmentos que no van seguidos", JSON.stringify(r));
  } else if (iLlama === -1 || iResumen === -1) {
    mal("`armarSecuencia` no avisa de los fragmentos que se pisan", "ese tramo sale dos veces y nada lo dice hasta que se escucha");
  } else ok("`armarSecuencia` avisa de 2 s de pisado entre fragmentos seguidos, y no de un cuadro, una foto, otro medio o uno salteado");
}

/*
 * LOS CUATRO PARCHES DEL CHEQUEO DEL 2026-09-30, por posición y sin comentarios. `keyframe` juzga los
 * reemplazados por la transacción y no sólo por el conteo; `colocarLote` relee en la pista de audio lo
 * que no tiene video; el testigo de `copiarEfecto` lee la aparición elegida y no la primera; y
 * `transicion` avisa del lado que no pudo medir y dice que la duración es la PEDIDA.
 */
titulo("keyframe, colocarLote, copiarEfecto y transicion: los falsos veredictos de la noche del 2026-09-29");
{
  const limpio = (firma) => (cuerpoDeFuncion(srcComandos, firma) || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const kf = limpio("async function keyframe("), col = limpio("async function colocarLote("),
        cop = limpio("async function copiarEfecto("), tra = limpio("async function transicion(");
  if (!/escribio = nuevos > 0 \|\| \(ocupados\.length > 0 && puso/.test(kf) || !/escribio: escribio/.test(kf) ||
      kf.indexOf("getKeyframeListAsTickTimes") === -1 || kf.indexOf("getKeyframeListAsTickTimes") > kf.indexOf("createAddKeyframeAction")) {
    mal("`keyframe` vuelve a juzgar sólo por el conteo", "reemplazar keyframes no mueve el conteo: dijo «NO SE ESCRIBIÓ NADA» sobre 54 escritos");
  } else if (!/clipDelMedio\(puestosA, Number\(f\.en\)/.test(col)) {
    mal("`colocarLote` no relee en la pista de audio lo que no tiene video", "un WAV no pone nada en V: informó «NO HAY CLIP» con los seis en A2");
  } else if (/getComponente\(clip, buscado\)/.test(cop) || !/leer\(orig\.clip, cual === null \? 0 : cual\)/.test(cop) || !/despues > antes && typeof testigoOrigen/.test(cop)) {
    mal("el testigo de `copiarEfecto` vuelve a leer la PRIMERA aparición", "con dos Lumetri compara el primero de los dos lados y dice que viajó sin haber mirado el segundo");
  } else if (!/sinMedir\.push\(/.test(tra) || !/PEDIDA de/.test(tra)) {
    mal("`transicion` calla el lado que no pudo medir, o afirma la duración pedida como la que quedó", "un nest que entra entero no tiene material de un lado");
  } else {
    ok("`keyframe` cuenta los reemplazados, `colocarLote` relee el audio, el testigo de `copiarEfecto` lee la aparición elegida y `transicion` avisa el lado sin medir");
  }
}

/*
 * EL CLIP QUE SE PUSO ES EL DEL MISMO MEDIO, no el que arranca ahí (2026-10-08, un reporte de uso). Un mp3 pedido
 * sobre una pista de video con un PNG en ese punto: `colocarLote` releyó el PNG y contestó MAL con sus datos,
 * con el mp3 bien puesto en su audio; y las capas de `armarSecuencia` le ponían su nombre y su `apagado` al
 * clip ajeno. Se EJECUTA `clipDelMedio` —el ajeno no cuenta, el del medio sí aunque venga en otra
 * normalización, y el medio se lee sólo de los que arrancan en `en`— y por posición, que los dos verbos lo
 * usen en sus dos pistas, que el video saltee los null y que la relectura final de las capas mire el medio.
 */
titulo("`colocarLote` y las capas de `armarSecuencia` releen el clip del MISMO medio, no el que arranca ahí");
{
  const f = cuerpoDeFuncion(srcComandos, "async function clipDelMedio(");
  const limpio = (firma) => (cuerpoDeFuncion(srcComandos, firma) || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const col = limpio("async function colocarLote("), arm = limpio("async function armarSecuencia(");
  const r = (() => {
    if (!f) return { error: "falta `clipDelMedio`" };
    const guion = `
      const vm = require("vm");
      const lecturas = { n: 0 };
      const item = (nombre) => ({ getProjectItem: async () => { lecturas.n++; return { name: nombre }; } });
      const ctx = { igualN: (a, b) => String(a).normalize("NFC") === String(b).normalize("NFC") };
      vm.runInNewContext(${JSON.stringify(f)} + "\\nthis.f = clipDelMedio;", ctx);
      (async () => {
        const video = [{ desde: 502.6, item: item("barra.png") }, { desde: 600, item: item("otro.mov") }];
        const audio = [{ desde: 10, item: item("x.wav") }, { desde: 502.6, item: item("tema.mp3") }];
        const enVideo = await ctx.f(video, 502.6, "tema.mp3", 0.05);
        const enAudio = await ctx.f(audio, 502.6, "tema.mp3", 0.05);
        const nfd = await ctx.f([{ desde: 5, item: item("cancio\\u0301n.wav") }], 5, "canci\\u00f3n.wav", 0.05);
        const sinLeer = await ctx.f([{ desde: 5, item: { getProjectItem: async () => { throw new Error("x"); } } }], 5, "a.wav", 0.05);
        console.log(JSON.stringify({ enVideo: enVideo ? enVideo.medio : null, enAudio: enAudio ? enAudio.medio : null,
          nfd: !!nfd, sinLeer: sinLeer === null, lecturas: lecturas.n }));
      })();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  if (r.error) mal("`clipDelMedio` no se pudo ejecutar", r.error);
  else if (r.enVideo !== null || r.enAudio !== "tema.mp3") {
    mal("`clipDelMedio` toma por el puesto un clip AJENO que arranca ahí, o no encuentra el del medio",
        "un PNG en el mismo punto se leyó como el mp3, con sus datos: un MAL falso, y con el mismo largo, un OK falso · " + JSON.stringify(r));
  } else if (!r.nfd || !r.sinLeer) {
    mal("`clipDelMedio` no empareja NFC con NFD, o da por bueno un clip cuyo medio no se pudo leer", JSON.stringify(r));
  } else if (r.lecturas !== 3) {
    mal("`clipDelMedio` lee el medio de clips que no arrancan en `en`", "releer una pista de cientos de clips no puede costar una lectura por clip · " + JSON.stringify(r));
  } else if (!/clipDelMedio\(puestos, Number\(f\.en\)/.test(col) || !/clipDelMedio\(puestosA, Number\(f\.en\)/.test(col) ||
             !/for \(let k = 0; k < items\.length; k\+\+\) \{\s*if \(!items\[k\]\) continue;/.test(col)) {
    mal("`colocarLote` relee su pista de video por tiempo solo, o no saltea el null de `getTrackItems`",
        "con un null, `tiemposDe` tira DESPUÉS de las transacciones y el verbo contesta la excepción cruda");
  } else if (!/clipDelMedio\(enPista, c\.en, mc\.nombre/.test(arm) || !/igualN\(m, c\.medio\)/.test(arm)) {
    mal("las capas de `armarSecuencia` se buscan, o se releen al final, por tiempo solo",
        "una capa de audio sobre el punto de una PNG le ponía su nombre y su `apagado` a la PNG");
  } else ok("el clip puesto es el del MISMO medio —el ajeno no cuenta, NFD empareja, y el medio se lee sólo en `en`—, en `colocarLote` y en las capas de `armarSecuencia`");
}

/*
 * DOS REPORTES DEL 2026-09-30 QUE SE ARREGLAN EN EL VERBO, y se EJECUTAN contra un Premiere de mentira.
 * `keyframe` rebota los puntos que caen fuera del clip ANTES de escribir: un PNG recortado de cabeza recibió 17
 * en el borde, el último pisó a los demás y el verbo no dijo nada. Y `renombrarSecuencia` renombra en el lugar,
 * elige como `borrarSecuencia`, no deja dos con el mismo nombre —tampoco cambiando mayúsculas, porque
 * `unaSecuencia` no las mira— y juzga por la relectura: un Premiere que corta el nombre o no aplica la acción
 * no puede leerse como renombrada.
 */
titulo("`keyframe` rebota los puntos fuera del clip, y `renombrarSecuencia` renombra en el lugar y relee");
{
  const f = ["async function keyframe(", "async function tiemposDe(", "async function clipPedidoOSeleccionado(",
    "async function renombrarSecuencia(", "async function unaSecuencia("].map((x) => cuerpoDeFuncion(srcComandos, x));
  const r = (() => {
    if (f.some((x) => !x)) return { error: "falta alguna de keyframe, tiemposDe, clipPedidoOSeleccionado, renombrarSecuencia o unaSecuencia" };
    const guion = `
      const vm = require("vm"), fuentes = ${JSON.stringify(f)}, T = 254016000000;
      const ctx = { TICKS_POR_SEGUNDO: T, ppro: { PointF: function (x, y) { this.x = x; this.y = y; } },
        aSegundos: (t) => Number(t.ticks) / T, aTick: (s) => ({ ticks: String(Math.round(s * T)) }),
        norm: (x) => String(x == null ? "" : x).normalize("NFC"), esNivelDeAudio: () => false,
        getComponente: async () => ({}), getParametro: () => ({}), relojDelClip: async () => ({ aMaterial: (t) => t }),
        componenteElegido: async () => ({ comp: {}, aparicion: 0, total: 1, elegido: false }), exigirUnaAparicion: () => {}, avisoDeAparicion: () => "",
        contarKeyframes: () => { throw new Error("LLEGÓ A ESCRIBIR"); },
        transaccion: (p, fn, n) => p.executeTransaction(fn, n) };
      vm.runInNewContext(fuentes.join("\\n") + "\\nthis.keyframe = keyframe; this.renombrar = renombrarSecuencia;", ctx);
      const intento = async (fn) => { try { return { ok: await fn() }; } catch (e) { return { error: String(e.message) }; } };

      // keyframe: el SELECCIONADO es un PNG de 6 a 20 s, entrada en 3600 como los sintéticos, en una secuencia de
      // 25 fps; V1[1] es otro clip, de 30 a 40 s, que sólo se alcanza nombrándolo.
      const clip = (n, d, h) => ({ getName: async () => n, getStartTime: async () => ({ ticks: String(d * T) }),
        getEndTime: async () => ({ ticks: String(h * T) }), getInPoint: async () => ({ ticks: String(3600 * T) }) });
      const png = clip("PNG", 6, 20), otro = clip("OTRO", 30, 40);
      let playhead = 10;
      ctx.getProyectoYSecuencia = async () => ({ project: {}, sequence: { getTimebase: async () => String(T / 25),
        getPlayerPosition: async () => ({ ticks: String(playhead * T) }) } });
      ctx.exigirClip = async () => ({ clip: png, esAudio: false, trackIndex: 0 });
      ctx.ubicarClip = async (sq, p) => { if (p.pista === "V1" && p.indice === 1) return { clip: otro, pista: "V1", indice: 1 }; throw new Error("no hay " + JSON.stringify(p)); };
      const lista = (segs) => ({ param: "Position", lista: segs.map((s) => ({ segundos: s, x: 0.5, y: 0.5 })) });
      const antesDel = []; for (let i = 0; i < 17; i++) antesDel.push(Number((i * 0.33).toFixed(2)));

      // renombrarSecuencia: secuencias que se renombran desde SU ProjectItem, como en Premiere.
      const seqs = [];
      const hacer = (nombre, guid, dura, modo) => {
        const s = { name: nombre, guid: guid, getEndTime: async () => ({ ticks: String(dura * T) }),
          getProjectItem: async () => ({ createSetNameAction: (n) => ({ aplicar: () => {
            if (modo === "corta") s.name = n.lastIndexOf(".") === -1 ? n : n.slice(0, n.lastIndexOf("."));
            else if (modo !== "nada") s.name = n;
          } }) }) };
        seqs.push(s); return s;
      };
      const proyecto = { getSequences: async () => seqs.slice(), lockedAccess: (fn) => fn(),
        executeTransaction: (fn) => { const acc = []; fn({ addAction: (x) => acc.push(x) }); acc.forEach((x) => x.aplicar()); return true; } };
      ctx.ppro.Project = { getActiveProject: async () => proyecto };
      hacer("Corte 1", "g1", 30); hacer("Corte 2", "g2", 30); hacer("Corte 3", "g3", 30);
      hacer("REEL 05", "g4", 10); hacer("REEL 05", "g5", 20); hacer("Corta", "g6", 5, "corta"); hacer("Muda", "g7", 5, "nada");
      const nombres = () => seqs.map((s) => s.name).join("|");

      (async () => {
        const out = {};
        out.k17 = await intento(() => ctx.keyframe(lista(antesDel.concat([6, 9, 12]))));
        out.kBordes = await intento(() => ctx.keyframe(lista([5.99, 6, 13, 20, 20.01])));
        out.kAfuera = await intento(() => ctx.keyframe(lista([6, 5.97])));
        playhead = 3; out.kPlayhead = await intento(() => ctx.keyframe({ param: "Opacity", valor: 50 }));
        playhead = 10; out.kPlayheadAdentro = await intento(() => ctx.keyframe({ param: "Opacity", valor: 50 }));
        out.kNombrado = await intento(() => ctx.keyframe(Object.assign(lista([35]), { pista: "V1", indice: 1 })));
        out.kSinNombrar = await intento(() => ctx.keyframe(lista([35])));

        out.r1 = await intento(() => ctx.renombrar({ nombre: "Corte 1", nuevo: "Corte 1 FINAL" })); out.n1 = nombres();
        out.rChoca = await intento(() => ctx.renombrar({ nombre: "Corte 2", nuevo: "corte 3" })); out.nChoca = nombres();
        out.rVarias = await intento(() => ctx.renombrar({ nombre: "Corte", nuevo: "X" })); out.nVarias = nombres();
        out.rMayus = await intento(() => ctx.renombrar({ nombre: "Corte 2", nuevo: "CORTE 2" })); out.nMayus = nombres();
        out.rFalta = await intento(() => ctx.renombrar({ nombre: "Corte 3" }));
        out.rHomonima = await intento(() => ctx.renombrar({ nombre: "REEL 05", duracion: 20, nuevo: "REEL 05 B" })); out.nHomonima = nombres();
        out.rCorta = await intento(() => ctx.renombrar({ nombre: "Corta", nuevo: "Corta 2.5" }));
        out.rMuda = await intento(() => ctx.renombrar({ nombre: "Muda", nuevo: "Muda 2" }));
        console.log(JSON.stringify(out));
      })();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  const err = (x) => (x && x.error) || "";
  const base = "Corte 1|Corte 2|Corte 3|REEL 05|REEL 05|Corta|Muda";
  if (r.error) {
    mal("los arreglos de `keyframe` y `renombrarSecuencia` no se pudieron ejecutar", r.error);
  } else if (!/^17 de 20 keyframe\(s\) caen FUERA/.test(err(r.k17)) || !/^1 de 2 keyframe\(s\) caen FUERA/.test(err(r.kAfuera))) {
    mal("`keyframe` escribe puntos que caen fuera del clip", "Premiere los pone en el borde y el último pisa a los demás · " +
      JSON.stringify({ k17: r.k17, kAfuera: r.kAfuera }));
  } else if (err(r.kBordes) !== "LLEGÓ A ESCRIBIR" || err(r.kPlayheadAdentro) !== "LLEGÓ A ESCRIBIR") {
    mal("`keyframe` rebota puntos que están adentro del clip, o a medio cuadro de su borde", "rechazar lo correcto es el peor fallo de una guarda · " +
      JSON.stringify({ kBordes: r.kBordes, kPlayheadAdentro: r.kPlayheadAdentro }));
  } else if (!/playhead está en 3s, FUERA/.test(err(r.kPlayhead))) {
    mal("`keyframe` escribe en el playhead aunque esté fuera del clip", JSON.stringify(r.kPlayhead));
  } else if (err(r.kNombrado) !== "LLEGÓ A ESCRIBIR" || !/FUERA de "PNG"/.test(err(r.kSinNombrar))) {
    mal("`keyframe` no escribe en el clip NOMBRADO", "con «Selection Follows Playhead», mover el playhead cambia la selección y el keyframe va a otro clip · " +
      JSON.stringify({ kNombrado: r.kNombrado, kSinNombrar: r.kSinNombrar }));
  } else if (!r.r1.ok || r.r1.ok.renombrada !== true || r.n1 !== base.replace("Corte 1", "Corte 1 FINAL")) {
    mal("`renombrarSecuencia` no renombra la secuencia pedida, o toca otra", JSON.stringify({ r1: r.r1, n1: r.n1 }));
  } else if (!/^Ya hay una secuencia "Corte 3"/.test(err(r.rChoca)) || r.nChoca !== r.n1 || !/coincide con 3/.test(err(r.rVarias)) || r.nVarias !== r.n1) {
    mal("`renombrarSecuencia` deja dos secuencias con el mismo nombre, o elige una entre varias", "con dos iguales ningún verbo que elige por nombre las distingue · " +
      JSON.stringify({ rChoca: r.rChoca, rVarias: r.rVarias, nChoca: r.nChoca }));
  } else if (!r.rMayus.ok || r.rMayus.ok.renombrada !== true || !/\|CORTE 2\|/.test(r.nMayus)) {
    mal("`renombrarSecuencia` rebota un cambio sólo de mayúsculas contra la misma secuencia", JSON.stringify(r.rMayus));
  } else if (!/Falta `nuevo`/.test(err(r.rFalta))) {
    mal("`renombrarSecuencia` acepta un pedido sin `nuevo`", JSON.stringify(r.rFalta));
  } else if (!r.rHomonima.ok || !/REEL 05\|REEL 05 B\|/.test(r.nHomonima)) {
    mal("`renombrarSecuencia` no elige por `duracion` entre dos homónimas", JSON.stringify({ r: r.rHomonima, n: r.nHomonima }));
  } else if (!r.rCorta.ok || r.rCorta.ok.renombrada !== false || r.rCorta.ok.despues !== "Corta 2" || !/^OJO: se pidió "Corta 2\.5"/.test(r.rCorta.ok.resumen) ||
             !r.rMuda.ok || r.rMuda.ok.renombrada !== false || !/^NO SE RENOMBRÓ/.test(r.rMuda.ok.resumen)) {
    mal("`renombrarSecuencia` da por renombrada una secuencia sin releerla", "Premiere corta el nombre después del último punto, y una acción puede no aplicarse · " +
      JSON.stringify({ rCorta: r.rCorta, rMuda: r.rMuda }));
  } else {
    ok("`keyframe` rebota los puntos fuera del clip, deja pasar los bordes y escribe en el clip nombrado; `renombrarSecuencia` renombra la pedida, no repite nombres y juzga por la relectura");
  }
}

/*
 * TRANSICIONES CONTRA UN NEST (2026-10-01). Cuatro de seis no entraron en un proyecto real y no se pudo
 * reproducir: diez variantes contra un nest entero entran. Cuando no entra, el verbo dice si el clip pegado en
 * el corte es su vecino en la LISTA de la pista —la sospecha—. Se EJECUTA `porQueNoEntro` contra tres listas, y
 * por posición: la rama de «NO SE AGREGO» lo usa, y el aviso del lado sin medir distingue centrada de extremo,
 * que es lo medido (centrada se acorta a la mitad; a un extremo entra entera).
 */
titulo("`transicion` dice por qué puede no haber entrado, y avisa lo medido contra un nest");
{
  const fn = cuerpoDeFuncion(srcComandos, "function porQueNoEntro(");
  const tra = (cuerpoDeFuncion(srcComandos, "async function transicion(") || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  let r = null;
  try {
    const ctx = {};
    require("vm").runInNewContext(fn + "\nthis.f = porQueNoEntro;", ctx);
    const enOrden = [{ i: 0, desde: 0, hasta: 3 }, { i: 1, desde: 3, hasta: 6 }, { i: 2, desde: 6, hasta: 9 }];
    const desordenada = [{ i: 0, desde: 0, hasta: 3 }, { i: 1, desde: 6, hasta: 9 }, { i: 2, desde: 3, hasta: 6 }];
    const conHueco = [{ i: 0, desde: 0, hasta: 3 }, { i: 1, desde: 4, hasta: 6 }];
    r = { orden: ctx.f(enOrden, 0, false), cabeza: ctx.f(enOrden, 1, true), fuera: ctx.f(desordenada, 0, false),
          fueraCabeza: ctx.f(desordenada, 2, true), hueco: ctx.f(conHueco, 0, false) };
  } catch (e) { r = { error: String(e.message || e) }; }
  const iNo = tra.indexOf("NO SE AGREGO NADA"), iPq = tra.indexOf("porQueNoEntro(bordes, clipIdx, alInicio)");
  if (!fn) mal("no existe `porQueNoEntro`");
  else if (r.error) mal("`porQueNoEntro` no se pudo ejecutar", r.error);
  else if (!/pegados y en orden/.test(r.orden) || !/pegados y en orden/.test(r.cabeza) || !/FUERA DE ORDEN/.test(r.fuera) ||
           !/FUERA DE ORDEN/.test(r.fueraCabeza) || !/no hay otro clip pegado/.test(r.hueco)) {
    mal("`porQueNoEntro` no distingue un corte en orden de uno con el vecino fuera de la lista", JSON.stringify(r));
  } else if (iNo === -1 || iPq === -1 || iPq < iNo) {
    mal("cuando la transición no entra, `transicion` no dice si el corte está fuera de orden en la lista");
  } else if (!/const extremo = frac <= 0\.001 \|\| frac >= 0\.999/.test(tra) || !/la pone ENTERA igual/.test(tra) || !/la ACORTA a la mitad/.test(tra)) {
    mal("el aviso del lado sin medir no distingue centrada de extremo", "medido: centrada contra un nest se acorta a la mitad; a un extremo entra entera");
  } else {
    ok("`transicion` dice si el corte está pegado y en orden cuando no entra, y avisa contra un nest lo que se midió según la alineación");
  }
}

/*
 * EL TOPE DEL ESTACIONADO DE `cortar` (2026-10-01): medido a 22,8 por minuto sin problemas en el proyecto de
 * prueba, queda en 15 por ventana de 60 s. Se EJECUTA: 15 adentro de la ventana frenan el siguiente, y los que
 * salieron de la ventana no cuentan.
 */
titulo("El estacionado de `cortar` frena en su tope, y la ventana se vacía sola");
{
  const f = ["function estacionadoPermitido(", "function anotarEstacionado("].map((x) => cuerpoDeFuncion(srcComandos, x));
  let r = null;
  try {
    const ctx = { ESTACIONADOS_RECIENTES: [], ESTACIONADO_TOPE: 15, BORRAR_VENTANA_MS: 60000, Date: { now: () => ctx.ahora }, ahora: 1000000 };
    require("vm").runInNewContext(f.join("\n") + "\nthis.p = estacionadoPermitido; this.a = anotarEstacionado;", ctx);
    for (let i = 0; i < 14; i++) { ctx.ahora += 1000; ctx.a(); }
    const dosConCatorce = ctx.p(2), unoConCatorce = ctx.p(1);
    ctx.ahora += 1000; ctx.a();
    const lleno = ctx.p();
    ctx.ahora += 61000;
    const vacio = ctx.p();
    r = { lleno, vacio, quedan: ctx.ESTACIONADOS_RECIENTES.length, dosConCatorce, unoConCatorce };
  } catch (e) { r = { error: String(e.message || e) }; }
  if (f.some((x) => !x)) mal("falta `estacionadoPermitido` o `anotarEstacionado`");
  else if (r.error) mal("el tope del estacionado no se pudo ejecutar", r.error);
  else if (r.lleno.ok !== false || !(r.lleno.libreEn > 0) || r.vacio.ok !== true || r.quedan !== 0 ||
           r.dosConCatorce.ok !== false || r.unoConCatorce.ok !== true) {
    mal("el tope del estacionado no frena en 15, o no se vacía al pasar la ventana", JSON.stringify(r));
  } else ok("el estacionado de `cortar` frena en 15 por minuto y la ventana se vacía sola");
}

/*
 * EL PANEL TOCA LO MENOS POSIBLE (2026-09-30). Se EJECUTA `plugin/index.js` en cien vueltas contra un
 * documento, un disco y un RELOJ de mentira: a 200 ms por vuelta, el latido al disco una vez por segundo
 * —unas 20—, la pantalla casi nunca, el resumen cortado, y un comando que igual se ejecuta y contesta.
 * Y FRENADO (2026-10-07): con Premiere tapado, macOS estira la vuelta a 4–11 s, y el latido tiene que ir
 * en CADA vuelta. Contado "cada cinco vueltas" eran uno cada 20 a 55 s, y el transporte, que espera 25 s,
 * daba por muerto a un panel que seguía ejecutando.
 */
titulo("El panel escribe el latido una vez por segundo POR RELOJ, también frenado, y la pantalla casi nunca");
{
  const src = fs.readFileSync(path.join(raiz, "plugin/index.js"), "utf8");
  const correr = (msPorVuelta) => {
    const guion = `
      const vm = require("vm"), src = ${JSON.stringify(src)};
      const escrituras = {}, pantalla = { latido: 0, estado: 0, ultimo: 0 }, largo = { ultimo: 0 };
      const el = (id) => { let t = ""; return { get textContent() { return t; }, set textContent(v) { t = v; pantalla[id]++; largo[id] = String(v).length; } }; };
      const els = { latido: el("latido"), estado: el("estado"), ultimo: el("ultimo") };
      let comando = null, reloj = 1791000000000;
      const carpeta = {
        createFile: async (n) => ({ write: async () => { escrituras[n] = (escrituras[n] || 0) + 1; } }),
        getEntry: async (n) => { if (n !== "comando.json" || !comando) throw new Error("no"); return { read: async () => comando }; }
      };
      const ctx = { document: { getElementById: (id) => els[id] }, console: { log: () => {} }, window: { addEventListener: () => {} },
        uxp: { storage: { localFileSystem: { getEntryWithUrl: async () => carpeta } } }, setInterval: () => 1, clearInterval: () => {},
        Date: { now: () => reloj }, ejecutar: async () => ({ resumen: "x".repeat(500) }) };
      vm.runInNewContext(src, ctx);
      (async () => {
        for (let i = 0; i < 100; i++) {
          if (i === 50) comando = JSON.stringify({ id: "c1", cmd: "estado", params: {} });
          await ctx.vuelta(); reloj += ${msPorVuelta};
        }
        console.log(JSON.stringify({ escrituras, pantalla, largo }));
      })();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  };
  const r = correr(200), frenado = correr(11000);
  if (r.error || frenado.error) mal("el panel no se pudo ejecutar contra un documento de mentira", r.error || frenado.error);
  else if (!r.escrituras["latido.json"] || r.escrituras["latido.json"] > 25) {
    mal("el panel escribe el latido en cada vuelta", "cada escritura crea objetos nativos: cinco por segundo eran unos 36.000 por hora · " + JSON.stringify(r.escrituras));
  } else if (r.escrituras["latido.json"] < 15) {
    mal("el panel late menos de una vez por segundo", "el servidor da un latido por viejo a los 5 s · " + JSON.stringify(r.escrituras));
  } else if (frenado.escrituras["latido.json"] !== 100) {
    mal("con la vuelta frenada, el panel no late en cada vuelta",
        "con Premiere tapado la vuelta tarda hasta 11 s: cada cinco vueltas es un latido por minuto, y el transporte lo da por muerto a los 25 s · " +
        JSON.stringify(frenado.escrituras));
  } else if (r.pantalla.latido > 5) {
    mal("el panel reescribe su pantalla en cada vuelta", "cuatro crashes de la noche del 2026-09-29 cayeron en el dibujo de la interfaz · " + JSON.stringify(r.pantalla));
  } else if (r.escrituras["respuesta.json"] !== 1 || r.largo.ultimo > 161 || frenado.escrituras["respuesta.json"] !== 1) {
    mal("el panel dejó de contestar el comando, o muestra el resumen entero", JSON.stringify({ r, frenado }));
  } else {
    ok(`el panel escribe el latido ${r.escrituras["latido.json"]} veces en 100 vueltas de 200 ms y en las 100 de 11 s, ` +
       `la pantalla ${r.pantalla.latido}, y contesta con el resumen cortado`);
  }
}

/*
 * EL COMANDO QUE YA ESTABA AL CARGAR NO SE EJECUTA (2026-10-01). Premiere se cayó armando 216 clips y el
 * `comando.json` quedó en la carpeta: un panel nuevo arranca con `ultimoId` en null y lo habría repetido
 * al cargar. Se EJECUTA `plugin/index.js` con ese comando en el disco desde la primera vuelta: no tiene que
 * correr ni contestar, y uno que llega DESPUÉS de cargar sí, una vez.
 */
titulo("El panel no ejecuta el comando que ya estaba pendiente cuando cargó");
{
  const src = fs.readFileSync(path.join(raiz, "plugin/index.js"), "utf8");
  const r = (() => {
    const guion = `
      const vm = require("vm"), src = ${JSON.stringify(src)};
      const escrituras = {}, ejecutados = [];
      const el = () => { let t = ""; return { get textContent() { return t; }, set textContent(v) { t = v; } }; };
      const els = { latido: el(), estado: el(), ultimo: el() };
      let comando = JSON.stringify({ id: "viejo", cmd: "armarSecuencia", params: {} });
      const carpeta = {
        createFile: async (n) => ({ write: async () => { escrituras[n] = (escrituras[n] || 0) + 1; } }),
        getEntry: async (n) => { if (n !== "comando.json" || !comando) throw new Error("no"); return { read: async () => comando }; }
      };
      const ctx = { document: { getElementById: (id) => els[id] }, console: { log: () => {} }, window: { addEventListener: () => {} },
        uxp: { storage: { localFileSystem: { getEntryWithUrl: async () => carpeta } } }, setInterval: () => 1, clearInterval: () => {},
        ejecutar: async (cmd) => { ejecutados.push(cmd); return { resumen: "ok" }; } };
      vm.runInNewContext(src, ctx);
      (async () => {
        for (let i = 0; i < 40; i++) { if (i === 20) comando = JSON.stringify({ id: "nuevo", cmd: "estado", params: {} }); await ctx.vuelta(); }
        console.log(JSON.stringify({ ejecutados, respuestas: escrituras["respuesta.json"] || 0, ultimo: els.ultimo.textContent }));
      })();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  if (r.error) mal("el panel no se pudo ejecutar contra un disco de mentira", r.error);
  else if (r.ejecutados.indexOf("armarSecuencia") !== -1) {
    mal("el panel ejecuta el comando que ya estaba en la carpeta cuando cargó",
        "si Premiere se cae con un comando adentro, reabrir lo repite: lo que acababa de tirarlo, o un borrado por segunda vez · " + JSON.stringify(r));
  } else if (r.ejecutados.join(",") !== "estado" || r.respuestas !== 1) {
    mal("el panel dejó de ejecutar el comando que llega después de cargar, o contesta más de una vez", JSON.stringify(r));
  } else ok("el comando pendiente al cargar no se ejecuta y queda dicho en el panel; el siguiente se ejecuta y contesta una vez");
}

/*
 * Y EL TRANSPORTE SACA SU COMANDO CUANDO VENCE LA ESPERA (2026-10-01). Lo borraba sólo al llegar la
 * respuesta: con Premiere caído, el comando quedaba en la carpeta y lo levantaba el panel siguiente —o un
 * Reload del panel, con el proyecto abierto, que es cuando la repetición SÍ entra—. Se EJECUTA `enviar`
 * contra un disco de mentira —nunca contra `intercambio/`, que lo leería el panel vivo— con un panel que
 * late y no contesta: al vencer, su comando no está; y si otro cliente lo reemplazó, el de él queda.
 */
titulo("El transporte saca su comando de la carpeta cuando vence la espera");
{
  const src = fs.readFileSync(path.join(raiz, "server/bridge.js"), "utf8");
  const r = (() => {
    const guion = `
      const vm = require("vm"), path = require("path"), src = ${JSON.stringify(src)};
      const caso = async (reemplazar) => {
        const disco = {};
        const falso = {
          readFile: async (p) => { if (!(p in disco)) { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; } return disco[p]; },
          writeFile: async (p, t) => { disco[p] = String(t); },
          stat: async (p) => { if (p.endsWith("latido.json")) return { mtimeMs: Date.now() }; throw new Error("ENOENT"); },
          mkdir: async () => {},
          unlink: async (p) => { delete disco[p]; },
        };
        const fsSync = { readFileSync: () => { throw new Error("ENOENT"); } };
        const modulo = { exports: {} };
        vm.runInNewContext(src, { module: modulo, exports: modulo.exports, __dirname: "/falso/server", console: { log() {}, error() {} },
          setTimeout, clearTimeout, require: (m) => m === "fs/promises" ? falso : m === "fs" ? fsSync : m === "path" ? path : require(m) });
        const cmd = "/falso/intercambio/comando.json";
        if (reemplazar) setTimeout(() => { disco[cmd] = JSON.stringify({ id: "otro", cmd: "estado", params: {} }); }, 150);
        let error = null;
        try { await modulo.exports.enviar("estado", {}, 400); } catch (e) { error = e.message; }
        return { vencio: /no tuvo respuesta/.test(error || ""), queda: disco[cmd] ? JSON.parse(disco[cmd]).id : null };
      };
      (async () => { console.log(JSON.stringify({ suyo: await caso(false), ajeno: await caso(true) })); })();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  if (r.error) mal("`enviar` no se pudo ejecutar contra un disco de mentira", r.error);
  else if (!r.suyo.vencio || !r.ajeno.vencio) mal("`enviar` no vence contra un panel que late y no contesta", JSON.stringify(r));
  else if (r.suyo.queda !== null) {
    mal("al vencer la espera, el comando queda en la carpeta",
        "con Premiere caído lo ejecuta el panel siguiente apenas carga, o un Reload con el proyecto abierto · " + JSON.stringify(r));
  } else if (r.ajeno.queda !== "otro") {
    mal("al vencer la espera, el transporte borra un comando que no es el suyo", JSON.stringify(r));
  } else ok("al vencer la espera el transporte saca SU comando de la carpeta, y deja el de otro");
}

/*
 * EL TRANSPORTE LE DICE AL PANEL SI MEDIA ENCODER ESTÁ ABIERTO (2026-10-01). El panel no puede ver procesos,
 * y sin eso un «Started» que quedó en el log de un AME caído lo hacía creer que la cola corría. Se EJECUTA
 * `enviar` contra un disco y un `ps` de mentira: el dato va sólo en `exportar` con `ame`, no pisa el que
 * manda quien llama, y si `ps` no contesta va `null`, que el panel trata como no saber.
 */
titulo("El transporte manda en `exportar` con `ame` si Media Encoder está abierto");
{
  const src = fs.readFileSync(path.join(raiz, "server/bridge.js"), "utf8");
  const r = (() => {
    const guion = `
      const vm = require("vm"), path = require("path"), src = ${JSON.stringify(src)};
      const AME = "/Applications/Adobe Media Encoder 2026/Adobe Media Encoder 2026.app/Contents/MacOS/Adobe Media Encoder 2026";
      const OTRO = "/Applications/Adobe Premiere Pro 2026/Adobe Premiere Pro 2026.app/Contents/MacOS/Adobe Premiere Pro 2026";
      const caso = async (cmd, params, ps) => {
        const escritos = [];
        const falso = {
          readFile: async () => { throw new Error("ENOENT"); },
          writeFile: async (p, t) => { if (p.endsWith("comando.json")) escritos.push(JSON.parse(t)); },
          stat: async (p) => { if (p.endsWith("latido.json")) return { mtimeMs: Date.now() }; throw new Error("ENOENT"); },
          mkdir: async () => {}, unlink: async () => {},
        };
        const modulo = { exports: {} };
        const cp = { execFileSync: () => { if (ps === null) throw new Error("ps no contestó"); return ps.join("\\n") + "\\n"; } };
        vm.runInNewContext(src, { module: modulo, exports: modulo.exports, __dirname: "/falso/server", console: { log() {}, error() {} },
          setTimeout, clearTimeout,
          require: (m) => m === "fs/promises" ? falso : m === "fs" ? { readFileSync: () => { throw new Error("no"); } } :
                          m === "path" ? path : m === "child_process" ? cp : require(m) });
        try { await modulo.exports.enviar(cmd, params, 50); } catch (e) {}
        const p = escritos.length ? escritos[0].params : null;
        return p ? ("ameAbierto" in p ? p.ameAbierto : "sin dato") : "no escribió";
      };
      (async () => console.log(JSON.stringify({
        abierto: await caso("exportar", { modo: "ame" }, [OTRO, AME]),
        cerrado: await caso("exportar", { modo: "ame" }, [OTRO]),
        sinPs: await caso("exportar", { modo: "ame" }, null),
        loDice: await caso("exportar", { modo: "ame", ameAbierto: true }, [OTRO]),
        ya: await caso("exportar", { modo: "ya" }, [OTRO, AME]),
        otro: await caso("estado", {}, [OTRO, AME]),
      })))();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  if (r.error) mal("`enviar` no se pudo ejecutar contra un `ps` de mentira", r.error);
  else if (r.abierto !== true || r.cerrado !== false || r.sinPs !== null) {
    mal("el transporte no manda si Media Encoder está abierto, o no manda `null` cuando no pudo mirar",
        "sin el dato, un «Started» de un AME caído deja el ítem esperando · " + JSON.stringify(r));
  } else if (r.loDice !== true) {
    mal("el transporte pisa el `ameAbierto` que mandó quien llama", JSON.stringify(r));
  } else if (r.ya !== "sin dato" || r.otro !== "sin dato") {
    mal("el transporte agrega `ameAbierto` fuera de `exportar` con `ame`", "los demás verbos lo rebotan por clave inventada · " + JSON.stringify(r));
  } else ok("en `exportar` con `ame` va si Media Encoder está abierto —`null` si `ps` no contesta—, sin pisar lo que manda quien llama");
}

/*
 * "NO LATE" NO ES UNA SOLA COSA (2026-10-07, un reporte de uso). Con Premiere tapado entero, el panel late cada
 * tantos segundos y sigue ejecutando; sin Premiere no hay a quién esperar. Se EJECUTA `enviar` contra un
 * disco, un `ps` y un RELOJ de mentira —la espera de 25 s pasa en milisegundos—: sin el proceso rebota al
 * instante y sin escribir el comando, aunque quede su crashpad, que vive en el mismo bundle; con el proceso y
 * un latido que no avanza, el error dice la antigüedad, la vuelta y que Premiere corre; sin `ps`, espera como
 * siempre; y uno que avanza a los 11 s, como el frenado medido, recibe el comando.
 */
titulo("El transporte distingue a Premiere cerrado de un panel frenado, y le manda el comando al que late lento");
{
  const src = fs.readFileSync(path.join(raiz, "server/bridge.js"), "utf8");
  const r = (() => {
    const guion = `
      const vm = require("vm"), path = require("path"), src = ${JSON.stringify(src)};
      const BUNDLE = "/Applications/Adobe Premiere Pro 2026/Adobe Premiere Pro 2026.app/Contents/MacOS/";
      const PREMIERE = BUNDLE + "Adobe Premiere Pro 2026", CRASHPAD = BUNDLE + "crashpad_handler";
      const caso = async (ps, avanzaA) => {
        let reloj = 1791000000000, latido = { vuelta: 42 }, mtime = reloj - 60000;
        const t0 = reloj, escritos = [];
        const falso = {
          readFile: async (p) => { if (p.endsWith("latido.json")) return JSON.stringify(latido); const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; },
          writeFile: async (p, t) => { if (p.endsWith("comando.json")) escritos.push(JSON.parse(t)); },
          stat: async (p) => { if (p.endsWith("latido.json")) return { mtimeMs: mtime }; throw new Error("ENOENT"); },
          mkdir: async () => {}, unlink: async () => {},
        };
        const cp = { execFileSync: () => { if (ps === null) throw new Error("ps no contestó"); return ps.join("\\n") + "\\n"; } };
        const reloJ = (fn, ms) => {
          reloj += ms;
          if (avanzaA !== null && reloj - t0 >= avanzaA && latido.vuelta === 42) { latido = { vuelta: 43 }; mtime = reloj; }
          setImmediate(fn);
        };
        const modulo = { exports: {} };
        vm.runInNewContext(src, { module: modulo, exports: modulo.exports, __dirname: "/falso/server", console: { log() {}, error() {} },
          setTimeout: reloJ, clearTimeout: () => {}, Date: { now: () => reloj },
          require: (m) => m === "fs/promises" ? falso : m === "fs" ? { readFileSync: () => { throw new Error("no"); } } :
                          m === "path" ? path : m === "child_process" ? cp : require(m) });
        let error = null;
        try { await modulo.exports.enviar("estado", {}, 300); } catch (e) { error = e.message; }
        return { error: String(error).slice(0, 400), escribio: escritos.length, espero: reloj - t0 };
      };
      (async () => console.log(JSON.stringify({
        cerrado: await caso([CRASHPAD], null),
        noAvanza: await caso([PREMIERE, CRASHPAD], null),
        sinPs: await caso(null, null),
        lento: await caso([PREMIERE], 11000),
      })))();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  if (r.error) mal("`enviar` no se pudo ejecutar contra un reloj de mentira", r.error);
  else if (!/NO está abierto/.test(r.cerrado.error) || r.cerrado.escribio || r.cerrado.espero >= 1000) {
    mal("sin el proceso de Premiere, el transporte espera al panel o no lo dice",
        "no hay a quién esperar: son 25 s perdidos y un mensaje que culpa al panel · " + JSON.stringify(r.cerrado));
  } else if (!/vuelta 42/.test(r.noAvanza.error) || !/sigue corriendo/.test(r.noAvanza.error) || !/FRENANDO/.test(r.noAvanza.error) ||
             r.noAvanza.escribio || r.noAvanza.espero < 25000) {
    mal("con Premiere vivo y el latido quieto, el error no dice la vuelta ni que puede estar frenado",
        "un panel frenado se lee como un crash: la vuelta que sube entre llamadas es lo que lo distingue · " + JSON.stringify(r.noAvanza));
  } else if (!/no se pudo mirar/.test(r.sinPs.error) || r.sinPs.escribio || r.sinPs.espero < 25000) {
    mal("sin `ps`, el transporte no espera al panel como antes", "no saber no es saber que está cerrado · " + JSON.stringify(r.sinPs));
  } else if (r.lento.escribio !== 1 || !/no tuvo respuesta/.test(r.lento.error)) {
    mal("un panel que late cada 11 s no recibe el comando", JSON.stringify(r.lento));
  } else ok("sin Premiere rebota al instante, quieto dice la vuelta y que puede estar frenado, sin `ps` espera, y el que late cada 11 s recibe el comando");
}

/*
 * EL BASE64 DEL FRAME, DE A PEDAZOS (2026-09-30). Armado con `+=` daba bien, pero dejaba un ConsString
 * de cientos de miles de nodos que `JSON.stringify` aplanaba adentro de Premiere, y ahí se cayó con un
 * PNG de ~1 MB. Se compara contra el base64 de node en los bordes de los pedazos, y aparte se exige que
 * el resultado no se acumule con `+=`: una salida correcta no prueba cómo se armó, y la vieja también
 * daba bien.
 */
titulo("aBase64: igual al de node, y armado de a pedazos sin acumular con `+=`");
{
  const f = cuerpoDeFuncion(srcComandos, "function aBase64(");
  let r = null;
  try {
    const ctx = {};
    require("vm").runInNewContext(f + "\nthis.b = aBase64;", ctx);
    const difieren = [];
    for (const n of [0, 1, 2, 3, 4, 5, 12287, 12288, 12289, 24577, 1000003]) {
      const buf = Buffer.alloc(n);
      for (let i = 0; i < n; i++) buf[i] = (i * 131 + 7) & 255;
      if (ctx.b(buf.buffer.slice(buf.byteOffset, buf.byteOffset + n)) !== buf.toString("base64")) difieren.push(n);
    }
    r = { difieren };
  } catch (e) { r = { error: String(e.message || e) }; }
  const limpio = (f || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").replace(/"(?:[^"\\]|\\.)*"/g, '""');
  const acum = /(?:let|var)\s+(\w+)\s*=\s*""/.exec(limpio);
  const acumula = !!acum && new RegExp("\\b" + acum[1] + "\\s*\\+=").test(limpio);
  if (!f) mal("no encuentro `aBase64`");
  else if (r.error) mal("`aBase64` no se pudo ejecutar", r.error);
  else if (r.difieren.length) mal("`aBase64` no da el base64 de node", "largos que difieren: " + r.difieren.join(", "));
  else if (acumula || !/\.join\(/.test(limpio)) {
    mal("`aBase64` acumula el resultado con `+=`",
        "deja un ConsString de cientos de miles de nodos que JSON.stringify aplana adentro de Premiere: ahí se cayó el 2026-09-30");
  } else ok("`aBase64` da el base64 de node en los bordes de los pedazos, y lo arma con `join`");
}

/* ---------- colocar_fragmentos: colision de nombres entre carpetas de material ---------- */

titulo("colocar_fragmentos compara la RUTA, no solo el nombre, antes de importar");

/*
 * El 2026-08-27 los subtitulos de dos temas del mismo proyecto se llamaban los dos `sub_NNN.png`,
 * en carpetas distintas. `importar` decide "ya esta" por NOMBRE, asi que informo "ya estaban" y no
 * importo nada; despues `insertar`, que tambien busca por nombre, agarro el medio del OTRO tema.
 *
 * Y la herramienta informo "42 de 42 colocados ... los 42 en su lugar y con su duracion", porque
 * verifica POSICION y DURACION y nunca que medio quedo. Tampoco lo vio `revisar`: los clips estan,
 * miden lo que tienen que medir y no hay hueco ni solape. Lo agarro un CUADRO.
 *
 * La asimetria fue la unica pista: el tema viejo llegaba hasta `sub_037`, asi que 38 clips salieron
 * mal y los 4 ultimos —sin homonimo— salieron bien.
 *
 * La guarda tiene que comparar la RUTA (que `medios` devuelve) y ABORTAR, no avisar: avisar y
 * seguir deja 42 clips con el contenido de otro tema y un informe de exito.
 */
{
  const src = fs.readFileSync(path.join(raiz, "herramientas/colocar_fragmentos.js"), "utf8");
  /*
   * Y SE EXIGE QUE NORMALICE UNICODE, no solo que compare la ruta.
   *
   * Sin normalizar, la guarda aborta la tanda declarando un choque que NO existe: macOS y
   * Premiere entregan los acentos en normalizaciones distintas, asi que dos rutas identicas en
   * pantalla dan `!==`. Medido el 2026-09-05 con el corte real de un videoclip, cuyo material vive bajo
   * `…/Música/<proyecto>`: la guarda imprimio "quiero X · ya esta X" con las dos lineas iguales y
   * rechazo los 88 fragmentos. Rechazar lo correcto es el peor modo de fallo de una guarda, y
   * pasa en cualquier proyecto con un acento en la ruta.
   */
  const iGuarda = src.search(/yaEsta\[norm\(base\(ru\)\)\]\s*!==\s*norm\(ru\)/);
  const iImporta = src.indexOf('enviar("importar"');
  const sale = /yaEsta\[norm\(base\(ru\)\)\]\s*!==\s*norm\(ru\)[\s\S]{0,1600}?process\.exit\(1\)/.test(src);
  const pideRuta = /enviar\("medios"/.test(src);
  if (iGuarda === -1 || !pideRuta) {
    mal("`colocar_fragmentos.js` no compara la RUTA NORMALIZADA de los homonimos antes de importar",
      "`importar` saltea por NOMBRE e `insertar` agarra el medio viejo: la herramienta informa " +
      "exito con los clips mostrando el contenido de otra carpeta. Ya paso, 38 de 42");
  } else if (!sale) {
    mal("`colocar_fragmentos.js` detecta la colision de nombres pero no aborta",
      "avisar y seguir deja la pista armada con el material equivocado y un informe de exito");
  } else if (iImporta !== -1 && iGuarda > iImporta) {
    mal("la guarda de colision va DESPUES del importar",
      "para cuando se dispara, importar ya informo 'ya estaban' y no importo nada");
  } else {
    ok("compara la ruta de los homonimos y aborta antes de importar");
  }
}

/* ---------- colocar_fragmentos: no armar sobre una pista con contenido ---------- */

titulo("colocar_fragmentos se niega a armar encima sin --limpiar");

/*
 * El 2026-08-22 se corrio el colocador sin `--limpiar` sobre V1 con 95 clips y quedaron 183.
 * La causa es facil de pasar por alto: cada clip se inserta en el LIMBO —donde el overwrite no
 * pisa nada real— y despues se MUEVE con `createMoveAction`, que SOLAPA en vez de pisar. Asi
 * que el armado nuevo se encima sobre el viejo en la misma pista.
 *
 * El informe final lo agarro, pero recien al terminar, despues de ~360 transacciones sobre el
 * proyecto real. La guarda tiene que ser ANTES. Y no se limpia solo a proposito: barrer una
 * pista es destructivo y tiene que pedirse.
 */
{
  const src = fs.readFileSync(path.join(raiz, "herramientas/colocar_fragmentos.js"), "utf8");
  /* el chequeo tiene que estar ANTES del bloque que limpia, o no sirve de nada */
  const iGuarda = src.search(/cs\.length\s*&&\s*!flag\("limpiar"\)/);
  const iLimpia = src.indexOf('if (flag("limpiar")) {');
  const sale = /cs\.length\s*&&\s*!flag\("limpiar"\)[\s\S]{0,900}?process\.exit\(1\)/.test(src);
  if (iGuarda === -1) {
    mal("`colocar_fragmentos.js` no chequea que la pista este vacia antes de armar",
      "sin --limpiar los clips se MUEVEN a su lugar y createMoveAction SOLAPA en vez de pisar: " +
      "quedan los dos armados encimados. Ya paso: 95 + 88 = 183 clips en V1");
  } else if (!sale) {
    mal("`colocar_fragmentos.js` detecta la pista con contenido pero no aborta",
      "avisar y seguir deja el timeline con dos armados encimados");
  } else if (iLimpia !== -1 && iGuarda > iLimpia) {
    mal("la guarda de pista-no-vacia va DESPUES del bloque que limpia",
      "asi nunca se dispara en el caso que importa");
  } else {
    ok("chequea la pista antes de armar y aborta si tiene contenido sin --limpiar");
  }
}

/* ---------- las herramientas de VISION (python) ---------- */

titulo("Las herramientas de vision: que parseen y que digan su veredicto");

/*
 * Los .py de vision no van al README —su indice es `herramientas/VISION.md`— pero tienen dos
 * exigencias propias, y las dos salen de errores reales:
 *
 * 1. Que PARSEEN. `foco.py` se escribio con comentarios estilo C —barra-asterisco— adentro
 *    de un archivo Python y no arrancaba. Un `ast.parse` lo agarra en un segundo.
 *    (y ojo: escribir ese par de simbolos aca cierra ESTE comentario. Tambien paso.)
 * 2. Que las que PERDIERON lo digan en la primera linea. `estetica.py` quedo con sus pesos
 *    borrados a proposito y un encabezado que sonaba a invitacion a usarlo: un archivo que
 *    parece usable y no lo es es peor que no tenerlo. Este repo guarda los resultados negativos
 *    —ver `nitidez.py`— pero rotulados.
 */
{
  const VISION = {
    "sincro.py":   { veredicto: null,      nota: "sincroniza por audio, validada" },
    "nitidez.py":  { veredicto: "NO FUNCIONA", nota: "resultado negativo, ya rotulado" },
    "foco.py":     { veredicto: null,      nota: "TOPIQ, gano la comparacion" },
    "estetica.py": { veredicto: "PERDIO",  nota: "sus pesos se borraron; registro negativo" },
    // las del armado del evento; lo que importa de ellas se CORRE en el bloque siguiente
    "camara.py":        { veredicto: null, nota: "tiron de camara con RANSAC, muestreo corregido" },
    "foco_tramo.py":    { veredicto: null, nota: "nitidez relativa adentro de un tramo" },
    "foco_de_cerca.py": { veredicto: null, nota: "el cuadro mas y menos nitido de cada tramo" },
    "tira_clip.py":     { veredicto: null, nota: "tira de un clip, para in-points y rotacion" },
    "video_comun.py":   { veredicto: null, nota: "geometria y decision de rotacion compartidas" },
  };
  const py = fs.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  let fallo = false;
  for (const [f, spec] of Object.entries(VISION)) {
    const ruta = path.join(raiz, "herramientas", f);
    if (!fs.existsSync(ruta)) { mal(`falta \`herramientas/${f}\``); fallo = true; continue; }
    // 1. parsea?
    try {
      execFileSync(py, ["-c", "import ast,sys; ast.parse(open(sys.argv[1]).read())", ruta], { stdio: "pipe" });
    } catch (e) {
      mal(`\`herramientas/${f}\` no parsea como Python`, String(e.stderr || e.message).trim().slice(0, 200));
      fallo = true; continue;
    }
    // 2. si perdio, lo dice en las primeras lineas?
    const cabeza = fs.readFileSync(ruta, "utf8").split("\n").slice(0, 6).join("\n");
    if (spec.veredicto && !cabeza.includes(spec.veredicto)) {
      mal(`\`herramientas/${f}\` no declara "${spec.veredicto}" en su encabezado`,
        "una herramienta que perdio y no lo dice se vuelve a usar; peor si sus pesos ya no estan");
      fallo = true; continue;
    }
    // 3. esta en el indice de vision?
    const vis = fs.readFileSync(path.join(raiz, "herramientas/VISION.md"), "utf8");
    if (!vis.includes(f)) {
      mal(`\`herramientas/${f}\` no esta en VISION.md`, "ese es su indice, no el README");
      fallo = true; continue;
    }
  }
  if (!fallo) ok(`las ${Object.keys(VISION).length} herramientas de vision parsean, estan en VISION.md y las que perdieron lo dicen`);
}

titulo("Las herramientas de material del evento: controles que se CORREN, no que se leen");

/*
 * `camara.py` y `foco_tramo.py` —con `video_comun.py` de base— se chequean CORRIENDOLAS, porque
 * las tres propiedades que importan no se ven en el texto:
 *
 * 1. Que `camara.py` NO invente tiron sobre un paneo parejo, Y que SIGA viendo un golpe. El
 *    original pedia `fps=25` sobre 59,94, que toma cuadros de fuente de a 2 y de a 3: un paneo
 *    sin un solo golpe de 300 px/s daba 3,9 de tiron, y 9,1 sobre una fuente de 29,97. `camara.py
 *    control` corre el control sobre un video sintetico. Hacen falta las DOS mitades: una
 *    herramienta que devuelve ceros pasa la primera.
 * 2. Que las dos que miden REBOTEN si un clip trae flag de rotacion y nadie decidio, y que CON la
 *    opcion anden. En el evento el flag estaba bien y en un videoclip mal: el default de `familias.py` y
 *    `grilla_angulos.js` habria medido todo el evento acostado. El rebote se reconoce por su
 *    MENSAJE, no por el codigo de salida: un crash tambien sale con 1.
 * 3. Que no pisen un registro ajeno. El original escribia `camara.json` al lado de la lista, que
 *    es el nombre del archivo del proyecto.
 *
 * Necesitan python3 con numpy y OpenCV. Si no estan, esto FALLA diciendo que no pudo: una guarda
 * que informa ok cuando no pudo comprobar no es una guarda.
 */
{
  const py = fs.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const H = path.join(raiz, "herramientas");
  let cv = null;
  try { execFileSync(py, ["-c", "import numpy, cv2, PIL"], { stdio: "pipe" }); cv = true; }
  catch (e) { cv = String(e.stderr || e.message).trim().split("\n").pop(); }
  if (cv !== true) {
    mal("no se pudieron correr los controles de `camara.py` y `foco_tramo.py`", "falta numpy, OpenCV o Pillow en " + py + ": " + cv);
  } else {
    const corre = (args) => {
      try { execFileSync(py, args, { stdio: "pipe", timeout: 180000 }); return { st: 0, err: "" }; }
      catch (e) { return { st: e.status == null ? -1 : e.status, err: String(e.stderr || e.message) }; }
    };
    const c = corre([path.join(H, "camara.py"), "control"]);
    if (c.st !== 0) mal("`camara.py control` no pasa: el instrumento inventa tiron o no ve el golpe",
      c.err.trim().split("\n").pop());
    else ok("`camara.py` no inventa tiron en un paneo parejo (CFR y VFR) y ve un golpe de 8 px");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "material-test-"));
    try {
      const plano = path.join(tmp, "plano.mp4"), rot = path.join(tmp, "rot90.mp4");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=1.2",
        "-pix_fmt", "yuv420p", plano, "-y"], { stdio: "pipe" });
      // el flag se escribe sin recodificar: recodificando, ffmpeg APLICA la rotacion y no queda flag
      execFileSync("ffmpeg", ["-v", "error", "-display_rotation", "90", "-i", plano, "-c", "copy", rot, "-y"], { stdio: "pipe" });
      const REBOTE = /ROTACION SIN DECIDIR/;
      const problemas = [];
      for (const [nom, args] of [["camara.py", ["medir", rot]], ["foco_tramo.py", [rot]]]) {
        const sal = path.join(tmp, nom + ".json");
        const sin = corre([path.join(H, nom), ...args, "--salida", sal]);
        if (sin.st === 0 || !REBOTE.test(sin.err) || fs.existsSync(sal)) {
          problemas.push(`\`${nom}\` sin --rotacion sobre un clip con flag: ` +
            (sin.st === 0 ? "MIDIO" : (REBOTE.test(sin.err) ? "rebota pero escribio la salida" : "fallo por OTRA cosa: " + sin.err.trim().split("\n").pop())));
          continue;
        }
        const con = corre([path.join(H, nom), ...args, "--salida", sal, "--rotacion", "respetar"]);
        if (con.st !== 0 || !fs.existsSync(sal)) {
          problemas.push(`\`${nom}\` CON --rotacion no mide: ${con.err.trim().split("\n").pop()}`);
        }
      }
      const ajeno = path.join(tmp, "camara.json");
      const antes = JSON.stringify([{ clip: "rot90.mp4", ruta: rot, tiron: [1] }]);
      fs.writeFileSync(ajeno, antes);
      const pisa = corre([path.join(H, "camara.py"), "medir", rot, "--rotacion", "respetar", "--salida", ajeno]);
      if (pisa.st === 0 || fs.readFileSync(ajeno, "utf8") !== antes) {
        problemas.push("`camara.py` pisa un camara.json con mediciones de otro metodo");
      }
      if (problemas.length) mal("las herramientas de material no se portan como deben", problemas.join("\n         "));
      else ok("rebotan un flag de rotacion sin decidir, miden con la opcion y no pisan un registro ajeno");
    } catch (e) {
      mal("no se pudo armar el clip de prueba con flag de rotacion", String(e.stderr || e.message).trim().slice(0, 200));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

titulo("El chequeo de material: que siga sin depender de Premiere, y que foco.py no cruce resoluciones");

/*
 * Tres guardas, y cada una protege una CONCLUSION MEDIDA que se pierde en silencio si alguien
 * —yo— toca el archivo sin releer VISION.md.
 *
 * 1. `revisar_medios.js` no puede usar el bridge. Toda su razon de ser es correr sin Premiere
 *    abierto: es el chequeo que va ANTES de armar, y encima asi no toca ninguno de los cinco
 *    modos de crash. Una sola llamada a `enviar` le saca esa propiedad y nada lo avisaria.
 *
 * 2. `foco.py` tiene que leer la resolucion NATIVA y negarse a comparar entre resoluciones
 *    distintas. Medido: la resolucion sola mueve el score 8,6% en un cuadro y 9,3% en video, y
 *    la guarda del desvio interno es ~7%. Sin esto, en un corporativo —13 resoluciones— una diferencia
 *    de pura resolucion se informa como "mirarlo". Ya paso en la primera version.
 *
 * 3. El negativo medido tiene que seguir escrito. `cropdetect` dio CERO barras en 28 medios, y
 *    este repo guarda los negativos justamente para no volver a proponerlos. Si desaparece de
 *    VISION.md, el chequeo se reconstruye desde cero.
 */
{
  const rm = path.join(raiz, "herramientas/revisar_medios.js");
  if (!fs.existsSync(rm)) mal("falta `herramientas/revisar_medios.js`");
  else {
    const src = fs.readFileSync(rm, "utf8");
    // los comentarios se sacan: el encabezado NOMBRA al bridge para explicar que no lo usa
    const codigo = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    if (/require\([^)]*bridge/.test(codigo) || /\benviar\s*\(/.test(codigo)) {
      mal("`revisar_medios.js` usa el bridge", "su promesa es correr sin Premiere abierto y sin riesgo de crash; con una llamada deja de valer");
    } else if (!/ffprobe/.test(codigo)) {
      mal("`revisar_medios.js` no llama a ffprobe", "es su unica fuente de datos");
    } else {
      ok("`revisar_medios.js` es ffprobe puro: no depende de Premiere");
    }
  }

  const fp = path.join(raiz, "herramientas/foco.py");
  const foco = fs.existsSync(fp) ? fs.readFileSync(fp, "utf8") : "";
  if (!foco) mal("falta `herramientas/foco.py`");
  else if (!/def resolucion\(/.test(foco) || !/"ancho"/.test(foco)) {
    mal("`foco.py` no lee la resolucion nativa", "normaliza a 768 de ancho, asi que sin leerla la diferencia queda invisible y aparece igual en el score");
  } else if (!/NO COMPARABLE/.test(foco)) {
    mal("`foco.py` no se niega a comparar entre resoluciones distintas", "la resolucion sola mueve el score 8,6% y la guarda de ruido es ~7%: se informa un falso 'mirarlo'");
  } else {
    ok("`foco.py` lee la resolucion nativa y no compara entre resoluciones distintas");
  }

  const vis = fs.readFileSync(path.join(raiz, "herramientas/VISION.md"), "utf8");
  const faltan = [];
  if (!/revisar_medios\.js/.test(vis)) faltan.push("revisar_medios.js");
  if (!/cropdetect/.test(vis)) faltan.push("el negativo medido de cropdetect");
  // Esto pedia que la deriva de VFR estuviera rotulada como PREDICCION. Se midio el 2026-08-23
  // —Premiere respeta los PTS— asi que lo que hay que sostener es el RESULTADO, no la cautela:
  // si desaparece, la sospecha vuelve y se marcan 35 archivos sanos como defectuosos.
  if (!/respeta los PTS/.test(vis)) faltan.push("que esta MEDIDO que Premiere respeta los PTS de un VFR");
  if (faltan.length) mal("VISION.md no registra: " + faltan.join(", "),
    "un negativo medido que no queda escrito se vuelve a construir, y una prediccion que se lee como medicion se usa como verdad");
  else ok("VISION.md registra la herramienta, el negativo de cropdetect y que la deriva es prediccion");
}

titulo("Las dos planchas son OPUESTAS en la rotacion, y eso hay que sostenerlo");

/*
 * La misma opcion de ffmpeg es OBLIGATORIA en unas herramientas y PROHIBIDA en otra, y depende
 * de que se este leyendo:
 *
 *     material de CAMARA con el flag mal puesto  ->  -noautorotate OBLIGATORIO, o sale acostado
 *     el EXPORT ya entregado                     ->  PROHIBIDO: hay que ver lo que ve un
 *                                                    reproductor, incluido el defecto
 *
 * Copiar la linea de una a la otra es lo natural —son casi la misma herramienta— y en la del
 * export esconde justo el defecto que vino a buscar. El flag de rotacion de un videoclip se descubrio
 * mirando el export, con el corte entero ya armado.
 *
 * Y esta guarda ya se cobro una: `broll.js` extraia SIN la opcion mientras `grilla_angulos.js` y
 * `familias.py` la tenian. Paso desapercibido porque el que hace la plancha es `planchas.js`, que
 * no extrae nada —solo hace el montage— asi que mirar ahi no mostraba el problema.
 *
 * Y la otra: `plancha_corte.js` tiene que ABORTAR si el corte no es de esa version del export.
 * Sin eso los tiempos caen en otros planos y la plancha sale plausible y equivocada, que es el
 * contador ciego de este repo aplicado a una imagen.
 *
 * Ese chequeo se mira sobre el CODIGO con los comentarios afuera. La primera version buscaba la
 * palabra "ABORTA" en el archivo entero y la satisfacia el encabezado, que la nombra para
 * explicar el comportamiento: una guarda que un comentario aprueba no protege nada. Se descubrio
 * al hacerla fallar, que es la unica forma de saberlo.
 */
{
  const pc = path.join(raiz, "herramientas/plancha_corte.js");
  if (!fs.existsSync(pc)) mal("falta `herramientas/plancha_corte.js`");
  else {
    const src = fs.readFileSync(pc, "utf8");
    // los comentarios se sacan: el encabezado NOMBRA la opcion para explicar por que no la usa
    const codigo = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    // Los que extraen cuadros de CAMARA. `planchas.js` no esta: solo hace el montage, los
    // cuadros se los da `broll.js` — y justamente por no mirar eso, broll.js estuvo extrayendo
    // sin la opcion mientras el resto la tenia. Lo encontro esta guarda.
    // Las del evento toman la opcion de `video_comun.py`, que es donde vive el -noautorotate; lo
    // que valida la decision se CORRE en el bloque "Las herramientas de material del evento".
    const DE_CAMARA = ["broll.js", "grilla_angulos.js", "familias.py", "video_comun.py"];
    const sinOpcion = DE_CAMARA.filter((f) => {
      const q = path.join(raiz, "herramientas", f);
      return fs.existsSync(q) && /ffmpeg/.test(fs.readFileSync(q, "utf8")) && !/noautorotate/.test(fs.readFileSync(q, "utf8"));
    });
    if (/noautorotate/.test(codigo)) {
      mal("`plancha_corte.js` usa -noautorotate", "lee el EXPORT: tiene que mostrar lo que muestra un reproductor, si no esconde el defecto que vino a buscar");
    } else if (sinOpcion.length) {
      mal("extraen cuadros de camara sin -noautorotate: " + sinOpcion.join(", "),
          "los clips con el flag mal puesto salen ACOSTADOS, y esas planchas existen para mirarlos");
    } else {
      // El aborto se prueba CORRIENDOLO, no leyendo el texto. Las dos primeras versiones de este
      // chequeo eran de texto y las dos pasaban con la guarda sacada: una la satisfacia la palabra
      // "ABORTA" del encabezado, y la otra un `process.exit(1)` de otro chequeo del mismo archivo.
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plancha-test-"));
      let veredicto = null;
      try {
        const vid = path.join(tmp, "v.mp4");
        execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=64x36:r=25:d=5",
          "-pix_fmt", "yuv420p", vid, "-y"], { stdio: "pipe" });
        const corre = (planos) => {
          const j = path.join(tmp, "c.json");
          fs.writeFileSync(j, JSON.stringify({ planos }));
          try {
            execFileSync(process.execPath, [pc, "--video", vid, "--corte", j, "--destino", tmp], { stdio: "pipe" });
            return 0;
          } catch (e) { return e.status == null ? -1 : e.status; }
        };
        // el video mide 5s: un corte que dice 60 NO es de esta version y tiene que rebotar
        const desalineado = corre([{ clip: "x.mp4", desde: 0, dura: 60 }]);
        const alineado = corre([{ clip: "x.mp4", desde: 0, dura: 2.5 }, { clip: "y.mp4", desde: 2.5, dura: 2.5 }]);
        if (desalineado !== 1) veredicto = "no aborta con un corte que no corresponde (salio " + desalineado + ", esperaba 1)";
        else if (alineado !== 0) veredicto = "aborta con un corte que SI corresponde (salio " + alineado + ", esperaba 0)";
      } catch (e) {
        veredicto = "no se pudo probar: " + String(e.message).split("\n")[0].slice(0, 80);
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
      if (veredicto) {
        mal("`plancha_corte.js` " + veredicto,
            "los tiempos caerian en otros planos y la plancha saldria plausible y equivocada");
      } else {
        ok("las dos planchas mantienen la rotacion opuesta, y la del export aborta —probado corriendolo— si el corte no coincide");
      }
    }
  }
}

titulo("cotejar_export juzga por RANGO, y no puede prometer sincronia");

/*
 * Dos cosas, y las dos son conclusiones medidas que se pierden si alguien las "mejora".
 *
 * 1. El veredicto sale de comparar contra SEÑUELOS, no de un umbral. Medido: el valor absoluto
 *    del par correcto varia 13 veces entre planos —0,76 en percusion, 10,33 en un cantante con
 *    Lumetri— asi que un umbral calibrado con uno rechaza al otro. Poner una constante ahi es
 *    exactamente el error que este repo ya pago transfiriendo el umbral de z entre regimenes.
 *
 * 2. NO puede prometer sincronia. Medido: ±1 cuadro no se separa en 4 de 6 planos, y en uno el
 *    desfasado puntua MENOS. Si el verbo dijera "verificado" a secas, se leeria como que la
 *    sincro esta chequeada, y la sincro es justo lo que el usuario dijo que importa.
 */
{
  const ce = path.join(raiz, "herramientas/cotejar_export.js");
  if (!fs.existsSync(ce)) mal("falta `herramientas/cotejar_export.js`");
  else {
    const src = fs.readFileSync(ce, "utf8");
    const codigo = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    // el veredicto compara pedido contra el senuelo, no contra un numero
    const porRango = /pedido\s*<\s*mejorSenuelo/.test(codigo);
    const porUmbral = /pedido\s*[<>]=?\s*\d/.test(codigo);
    if (!porRango || porUmbral) {
      mal("`cotejar_export.js` no juzga por rango contra el senuelo",
          "el par correcto varia 13 veces entre planos: un umbral calibrado con uno rechaza al otro");
    } else if (!/pedazo/.test(codigo) || /\bverificado\b/.test(codigo)) {
      mal("`cotejar_export.js` promete mas de lo que mide",
          "±1 cuadro no se separa, asi que confirma el PEDAZO y no la sincronia; decir 'verificado' se lee como que la sincro esta chequeada");
    } else {
      ok("`cotejar_export.js` juzga por rango y no promete sincronia");
    }
  }
}

titulo("La grilla de cuadro de los colocadores no puede estar hardcodeada");

/*
 * `colocar_fragmentos.js` tenia `const FPS = 25` fijo. En un multicamara —secuencia y material a 50fps—
 * cuantizar a 40ms movio el `desde` de 95,74 a 95,76 y dejo el desfase en 4,00 cuando el del clip
 * es 4,02: UN CUADRO de desincronizacion, en cinco de once clips.
 *
 * Y es de los que no avisan: el clip mide lo mismo, no hay hueco ni solape, y `revisar` no lo ve.
 * En material sincronizado —donde el in-point NO es una eleccion sino el offset de sincro— eso es
 * el defecto mas caro posible, porque se descubre escuchando y no mirando.
 *
 * La guarda es estatica a proposito: no hay forma de probar el sintoma sin un proyecto a 50fps.
 */
{
  const COLOCADORES = ["colocar_fragmentos.js", "colocar_sincro.js", "colocar_propuesta.js"];
  let fallo = false;
  for (const f of COLOCADORES) {
    const q = path.join(raiz, "herramientas", f);
    if (!fs.existsSync(q)) continue;
    const src = fs.readFileSync(q, "utf8");
    const codigo = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    /* un FPS constante y literal es el bug; tiene que venir de una opcion */
    const fijo = /const\s+FPS(_SEC)?\s*=\s*\d+\s*[,;]/.test(codigo);
    const deOpcion = /FPS(_SEC)?\s*=\s*Number\(opt\(/.test(codigo);
    if (fijo && !deOpcion) {
      mal("`herramientas/" + f + "` tiene la grilla de cuadro hardcodeada",
        "a 50fps cuantizar a 40ms corre el desfase un cuadro y desincroniza sin avisar");
      fallo = true;
    }
  }
  if (!fallo) ok("los colocadores toman la grilla de cuadro de una opcion, no de una constante");
}

titulo("Sin `entrada` en el corte, el in-point es EL DEL CLIP y no cero");

/*
 * Un medio SINTETICO --Transparent Video, y tambien un PNG fijo-- es un generador de una hora y
 * el clip nace POR EL MEDIO: in-point 3600. Pedirle `entrada: 0` y `salida: dura` cae ANTES del
 * in-point; Premiere lo ignora EN SILENCIO y el clip se queda con su duracion por defecto (5s
 * para una imagen). Ya paso dos veces: doce marcadores que quedaron de 32s en vez de 10, y las
 * nueve primeras placas de partitura del curso, que quedaron de 5s.
 *
 * Asi que cuando el fragmento NO trae `entrada`, el colocador tiene que LEER la del clip recien
 * insertado y calcular la salida sobre esa. Un `cuadro(fr.entrada)` a secas da NaN, y `entrada:
 * NaN` es justamente la escritura que falla sin avisar.
 *
 * Se verifico haciendo fallar la guarda por las dos ramas: volviendo a `entrada: cuadro(fr.entrada)`
 * y quitando la lectura del in-point real.
 */
{
  const p = path.join(raiz, "herramientas/colocar_fragmentos.js");
  const src = fs.readFileSync(p, "utf8");
  const codigo = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const acepta = /entrada:\s*typeof fr\.entrada === "number"\s*\?\s*cuadro\(fr\.entrada\)\s*:\s*null/.test(codigo);
  const lee = /entQuiero\s*=\s*p\.entrada !== null \?\s*p\.entrada\s*:\s*cuadro\(mio\.entrada\)/.test(codigo);
  /* Ancla en la PROPIEDAD —que la salida se derive de `entQuiero`— y no en como se escribe.
   * La version anterior exigia el literal `Number((entQuiero + p.dura)` y por eso fallo sobre
   * codigo correcto el 2026-09-21, cuando se saco el `.toFixed(3)` que sacaba el valor de la
   * grilla fuera de 25fps. Una guarda que se rompe al arreglar un bug al lado mide la forma. */
  const salidaSobreEse = /salida:[^;]*?entQuiero\s*\+\s*p\.dura/.test(codigo);
  if (!acepta) {
    mal("`colocar_fragmentos.js` fuerza una `entrada` aunque el corte no la traiga",
      "un PNG o un Transparent Video nacen con in-point 3600: pedir 0 no recorta y no avisa");
  } else if (!lee || !salidaSobreEse) {
    mal("`colocar_fragmentos.js` no calcula la salida sobre el in-point REAL del clip",
      "3600 no se puede asumir: hay que leerlo del clip recien insertado");
  } else {
    ok("sin `entrada` en el corte se lee el in-point real del clip y la salida sale de ahi");
  }
}

titulo("El CSS de exportar_dc va ULTIMO, o no puede pisar nada");

/*
 * `--css` existe para partir un artboard en capas sin rediseñarlo: sacarle el logo a un fondo, o
 * aislar el logo. Solo sirve si se inyecta DESPUES de la hoja del exportador — si va antes, las
 * reglas `!important` del exportador ganan y el CSS del usuario no hace nada, en silencio.
 */
{
  const p = path.join(raiz, "herramientas/exportar_dc.js");
  const src = fs.readFileSync(p, "utf8");
  const i = src.indexOf("addStyleTag");
  const bloque = i === -1 ? "" : src.slice(i, i + 1400);
  if (!/opt\("css"/.test(src)) {
    mal("`exportar_dc.js` no tiene la opcion --css",
      "sin ella no hay forma de separar un artboard en capas sin editar el HTML");
  } else if (!/\(CSS \|\| ""\)/.test(bloque)) {
    mal("`exportar_dc.js` no inyecta el CSS del usuario en la hoja de estilos",
      "declarado y no usado es peor que no tenerlo");
  } else if (bloque.indexOf('(CSS || "")') < bloque.indexOf("data-omelette-chrome")) {
    mal("el CSS del usuario se inyecta ANTES de las reglas del exportador",
      "las de el llevan !important y le ganan: el CSS del usuario no haria nada, y en silencio");
  } else {
    ok("`exportar_dc.js` inyecta el --css del usuario al final, donde puede pisar");
  }
}

titulo("exportar_dc sale en BT.709 y etiquetado, y lo prueba antes de exportar");

/*
 * Hasta el 2026-09-25 el ProRes salía en BT.601 sin etiquetar y Premiere, que lee un HD sin
 * etiqueta como 709, corría los saturados: #1d4fa8 → #184fad, #ff0032 → #ff1c30, medido en un
 * cuadro exportado por Premiere. Se EJECUTA `probarColor` con los argumentos del archivo —tiene que
 * volver exacto y etiquetado— y con los viejos, que tiene que dar mal: un autochequeo que no puede
 * fallar no prueba nada. Y por posición, que el export use los MISMOS argumentos que el parche.
 */
{
  const src = fs.readFileSync(path.join(raiz, "herramientas/exportar_dc.js"), "utf8");
  const c = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const cuerpo = (txt, firma) => {
    const i = txt.indexOf(firma);
    if (i === -1) return "";
    let d = 0;
    for (let k = txt.indexOf("{", i); k < txt.length; k++) {
      if (txt[k] === "{") d++;
      else if (txt[k] === "}") { d--; if (d === 0) return txt.slice(i, k + 1); }
    }
    return "";
  };
  const bloqueArgs = src.slice(src.indexOf("const PERFILES"), src.indexOf("const VERIFICAR"));
  const funciones = cuerpo(src, "function probarColor(") + "\n" + cuerpo(src, "function etiquetasDe(") + "\n" +
    (src.match(/const ETIQUETAS_709 = [^\n]*/) || [""])[0];
  const correr = (args) => {
    try {
      const ctx = { fs, path, require, Buffer, execFileSync: require("child_process").execFileSync, ALFA: false, FPS: 25, PERFIL: "4444" };
      require("vm").runInNewContext(args + "\n" + funciones + "\nthis.r = probarColor(); this.E = ETIQUETAS_709;", ctx);
      return { r: ctx.r, E: ctx.E };
    } catch (e) { return { error: String(e.message || e).slice(0, 120) }; }
  };
  const actual = correr(bloqueArgs);
  const viejo = correr(bloqueArgs.replace(/const ARGS_COLOR = \[[\s\S]*?\];/,
    'const ARGS_COLOR = ["-c:v", "prores_ks", "-profile:v", PROF, "-pix_fmt", PIX, "-vendor", "apl0"];'));
  const llamadaExport = (c.match(/execFileSync\("ffmpeg",\s*\[[^\]]*%05d\.png[\s\S]*?\]\)/) || [""])[0];
  const iife = c.slice(c.lastIndexOf("(async () => {"));
  const ramaParche = iife.slice(iife.indexOf("probarColor()"), iife.indexOf("hallarPuppeteer()"));
  const trasExport = iife.slice(iife.indexOf("%05d.png"));
  if (actual.error || !actual.r) {
    mal("`probarColor` no se pudo ejecutar", actual.error || "sin resultado");
  } else if (actual.r.error > 2 || actual.r.etiquetas !== actual.E) {
    mal(`el parche de color NO vuelve bien: error máx ${actual.r.error}, etiquetas ${actual.r.etiquetas}`,
      `volvió ${actual.r.vistos} y se pidió ${actual.r.pedidos}: Premiere mostraría los saturados corridos`);
  } else if (viejo.error || !viejo.r || (viejo.r.error <= 2 && viejo.r.etiquetas === viejo.E)) {
    mal("`probarColor` no detecta los argumentos VIEJOS (601 sin etiquetar)",
      viejo.error || `con ellos dio error ${viejo.r.error} y ${viejo.r.etiquetas}: un chequeo que no puede fallar no prueba nada`);
  } else if (!/\.\.\.ARGS_COLOR/.test(llamadaExport)) {
    mal("el export no usa `ARGS_COLOR`", "se probaría un pipeline y se exportaría con otro");
  } else if (!/\.\.\.ARGS_COLOR/.test(cuerpo(c, "function probarColor("))) {
    mal("`probarColor` no usa `ARGS_COLOR`", "el parche tiene que pasar por los MISMOS argumentos que el export");
  } else if (!ramaParche || !/process\.exit\(1\)/.test(ramaParche) || !/ETIQUETAS_709/.test(ramaParche) ||
             !/\.error\s*>\s*[0-3]\b/.test(ramaParche)) {
    mal("el parche de color no corre ANTES de exportar, o no aborta si sale mal",
      "después de un minuto de cuadros, un aviso se lee y se entrega igual");
  } else if (!/etiquetasDe\(salida\)/.test(trasExport) || !/process\.exitCode\s*=\s*1/.test(trasExport)) {
    mal("el archivo exportado no se mide con ffprobe", "las etiquetas se leen del archivo, no se suponen de los argumentos");
  } else {
    ok(`\`exportar_dc.js\` sale en 709 etiquetado (parche exacto, error ${actual.r.error}), con los argumentos viejos el parche da error ${viejo.r.error} y ${viejo.r.etiquetas}, y se prueba antes de exportar`);
  }
}

/* ---------- espaciado entre transacciones ---------- */

/*
 * Lo que tira Premiere es la SEPARACION REAL entre transacciones, y esa es la
 * SUMA de dos numeros que viven en archivos distintos: la `PAUSA` de la
 * herramienta y el `MS_POLL` del panel, que es el piso del transporte.
 *
 * Se chequea la suma y no cada uno porque el error que casi se comete el
 * 2026-09-05 fue exactamente ese: bajar `MS_POLL` de 700 a 200 —3,5x en toda
 * llamada, medido— sin tocar las `PAUSA`. En el proyecto de PRUEBA los ~205ms
 * resultantes aguantaron 200 transacciones; en un proyecto pesado (216 clips, 1284
 * medios) fallaron 2 de 2, en la 22 y en la 34.
 *
 * 500ms es el piso: el borde medido esta entre 205 y 355, y ~505 aguanto 150.
 */

titulo("El espaciado real entre transacciones (PAUSA + MS_POLL) no baja de 500ms");

{
  const MINIMO = 500;
  const srcPanel = fs.readFileSync(path.join(raiz, "plugin/index.js"), "utf8");
  const mPoll = srcPanel.match(/^const MS_POLL\s*=\s*(\d+)\s*;/m);
  if (!mPoll) {
    mal("no encontre `MS_POLL` en plugin/index.js",
      "es el piso del transporte; sin el no se puede saber cual es el espaciado real");
  } else {
    const poll = Number(mPoll[1]);
    const tools = ["colocar_propuesta", "colocar_sincro", "quirurgico", "colocar_fragmentos"];
    const flacas = [];
    const sinPausa = [];
    for (const t of tools) {
      const src = fs.readFileSync(path.join(raiz, "herramientas/" + t + ".js"), "utf8");
      const m = src.match(/^const PAUSA\s*=\s*(?:Number\(opt\("pausa",\s*")?(\d+)/m);
      if (!m) { sinPausa.push(t); continue; }
      const real = Number(m[1]) + poll;
      if (real < MINIMO) flacas.push(t + " (PAUSA " + m[1] + " + MS_POLL " + poll + " = " + real + "ms)");
    }
    if (sinPausa.length) {
      mal("no pude leer la PAUSA de: " + sinPausa.join(", "),
        "si una herramienta que espacia transacciones deja de declararla asi, este chequeo deja de protegerla");
    } else if (flacas.length) {
      mal("espaciado real por debajo de " + MINIMO + "ms en: " + flacas.join(", "),
        "medido en un proyecto pesado: a ~205ms Premiere se cae o se cuelga (2 de 2, en la 22 y en la 34).\n         " +
        "Si bajas MS_POLL hay que SUBIR la PAUSA: lo que importa es la suma.");
    } else {
      ok("las 4 herramientas espacian >= " + MINIMO + "ms reales", "MS_POLL " + poll);
    }
  }
}

/* ---------- el plugin instalado vs el del repo ---------- */

/*
 * Instalado, el plugin es una COPIA en ~/Library/.../UXP/Plugins/External, no un
 * symlink. Editar `plugin/` y no reinstalar deja el panel corriendo el codigo
 * VIEJO, y entonces se mide un cambio que no existe — que es el modo de fallar
 * nº1 de CLAUDE.md con un sujeto nuevo. Si no esta instalado no hay nada que
 * comprobar y el chequeo se saltea diciendolo.
 */

titulo("Si el plugin esta INSTALADO, la copia instalada es la del repo");

{
  /* Se DERIVA del manifest en vez de clavarse. Con la ruta fija, cambiar el `id` dejaba
     este chequeo mirando una carpeta que no existe —o sea PASANDO SIEMPRE, que es peor
     que no tenerlo: una guarda que no puede fallar no protege nada. */
  const dir = path.join(os.homedir(),
    "Library/Application Support/Adobe/UXP/Plugins/External",
    `${manifest.id}_${manifest.version}`);
  if (!fs.existsSync(dir)) {
    ok("el plugin no esta instalado; se carga por UDT y no hay copia que se pueda desincronizar");
  } else {
    const difieren = [];
    for (const f of ["index.js", "manifest.json", "lib/comandos.js"]) {
      const a = path.join(dir, f), b = path.join(raiz, "plugin", f);
      if (!fs.existsSync(a)) { difieren.push(f + " (falta en la instalada)"); continue; }
      const ta = fs.readFileSync(a, "utf8"), tb = fs.readFileSync(b, "utf8");
      /*
       * El manifest se compara PARSEADO: UXP lo reescribe con otro formato al
       * instalar —773 bytes contra 672, mismo contenido— asi que compararlo byte
       * a byte da un falso positivo sobre un estado correcto, que es el modo de
       * fallo mas caro para una guarda. El codigo si va byte a byte: ahi un
       * espacio de mas no cambia nada pero tampoco aparece solo.
       */
      const distinto = f.endsWith(".json")
        ? JSON.stringify(JSON.parse(ta)) !== JSON.stringify(JSON.parse(tb))
        : ta !== tb;
      if (distinto) difieren.push(f);
    }
    if (difieren.length) {
      mal("la copia INSTALADA difiere del repo en: " + difieren.join(", "),
        "el panel esta corriendo codigo distinto del que estas editando. Reinstala antes de medir nada.");
    } else {
      ok("la copia instalada coincide con plugin/ del repo");
    }
  }
}

/* ---------- el hook instalado vs el del repo ---------- */

/*
 * Mismo modo de fallo que el plugin, con otro sujeto: git NO versiona
 * .git/hooks/, asi que el hook vive solo en la maquina donde se creo. La copia
 * buena es `herramientas/hooks/`; la instalada es `.git/hooks/`.
 *
 * Existe porque el 2026-09-10 `respaldar.sh` llevaba cuatro dias copiando CERO
 * memorias y diciendo que si — la ruta habia quedado vieja tras mudar el repo y
 * el script se salteaba en silencio. El hook es lo que evita que un respaldo se
 * atrase; que el hook se desincronice sin avisar seria el mismo bug un nivel
 * arriba.
 */

titulo("Si el hook esta INSTALADO, la copia instalada es la del repo");

{
  const repo = path.join(raiz, "herramientas/hooks/post-commit");
  const inst = path.join(raiz, ".git/hooks/post-commit");
  if (!fs.existsSync(repo)) {
    mal("falta herramientas/hooks/post-commit",
      "es la copia canonica del hook; sin ella un clone nuevo se queda sin respaldo automatico.");
  } else if (!fs.existsSync(inst)) {
    ok("el hook no esta instalado; los push son manuales (instalalo con herramientas/hooks/instalar.sh)");
  } else if (fs.readFileSync(repo, "utf8") !== fs.readFileSync(inst, "utf8")) {
    mal("el hook INSTALADO difiere del de herramientas/hooks/",
      "corre herramientas/hooks/instalar.sh. Mientras difieran no sabes cual de los dos esta corriendo.");
  } else {
    ok("el hook instalado coincide con herramientas/hooks/");
  }
}

/* ---------- `desactivar` arrastra el audio, y sin recorrer N veces ---------- */

/*
 * Hasta el 2026-09-10 apagar V2 dejaba SONANDO A2. Ya habia mordido: el paliativo
 * fue mutear A2/A3/A4 a mano en CORTE. Verificado contra Premiere ese dia, antes y
 * despues del arreglo.
 *
 * Las tres cosas se chequean juntas porque la segunda es la que hace peligroso al
 * arreglo obvio: `buscarVinculados` recorre TODAS las pistas por CADA clip, y este
 * verbo existe para tandas de sesenta suplentes. Llamarlo por clip serian sesenta
 * recorridos — el patron de ~139.000 llamadas que la revision del 2026-08-20 puso
 * primero en lo que puede destruir trabajo. O sea: arreglar el bug del audio con la
 * via obvia reintroduce el bug del crash.
 */

titulo("`desactivar` arrastra el audio vinculado, en UNA pasada, y juzga por el CAMBIO");

{
  const src = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
  const i = src.indexOf("async function desactivar(");
  const crudo = i === -1 ? "" : src.slice(i, src.indexOf("\n}\n", i));
  /*
   * SIN COMENTARIOS, y no es cosmetico: la primera version de este chequeo daba
   * FALSO POSITIVO en `buscarVinculados` porque el cuerpo lo NOMBRA —en el comentario
   * que explica por que NO se usa—. Un chequeo que matchea su propia prosa es el
   * corolario de CLAUDE.md aplicado a si mismo, y ya habia pasado con `proyectoNombre`.
   */
  const cuerpo = crudo.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  if (!cuerpo) {
    mal("no encuentro el cuerpo de `desactivar`", "el chequeo no puede correr sobre nada.");
  } else {
    /* La accion sobre los socios tiene que estar DENTRO del bucle que los recorre:
       que exista la variable no prueba que se los toque. */
    /* `socios[n]`: desde el 2026-09-24 cada clip tiene su LISTA —todos los streams—, y el bucle es
       por la lista del clip. */
    const arrastra = /for\s*\(const \w+ of socios(\[\w+\])?\)[\s\S]{0,260}createSetDisabledAction/.test(cuerpo);
    if (!arrastra) {
      mal("`desactivar` no arrastra los vinculados",
        "apagar V2 vuelve a dejar SONANDO A2. Ya paso una vez y se tapo muteando a mano.");
    } else {
      ok("arrastra los vinculados y los mete en la misma transaccion");
    }

    if (/buscarVinculados\s*\(/.test(cuerpo)) {
      mal("`desactivar` llama `buscarVinculados`",
        "esa funcion recorre TODAS las pistas por CADA clip; con 60 suplentes son 60 recorridos, "
        + "que es el patron medido como causa de crash. Indexa el otro tipo UNA vez.");
    } else {
      ok("no usa `buscarVinculados`: indexa el otro tipo en una sola pasada");
    }

    if (!/cambiaron/.test(cuerpo) || !/NO CAMBIÓ NADA/.test(cuerpo)) {
      mal("el veredicto de `desactivar` no mira el CAMBIO",
        "`quedaron` cuenta los que YA estaban: sin `cambiaron` vuelve a decir \"UN Cmd+Z los saca "
        + "todos\" sobre una tanda que no cambio nada, y ese Cmd+Z deshace la operacion ANTERIOR.");
    } else {
      ok("el veredicto distingue cambio de estado, y dice NO CAMBIÓ NADA cuando corresponde");
    }
  }
}

/*
 * LOS REPORTES DEL 2026-09-24 (un podcast), y lo que se encontró arreglándolos.
 *
 * - `borrarSecuencia` borraba «la primera que contiene» en el orden de `getSequences()`, que no es el
 *   de creación: con dos «REEL 05» se llevó la NUEVA. Lo mismo `duplicarSecuencia` y `copiarEfecto`.
 * - `duplicarSecuencia` tiraba `saltados is not defined` DESPUÉS de duplicar.
 * - `armarSecuencia` se cayó con un null de `getTrackItems` y dejó la secuencia a medias sin decirlo.
 * - `apagado` dejaba sonando el audio de las capas, y `desactivar` apagaba UN stream por clip.
 * - Y el primer arreglo de lo último metía TODOS los socios en UNA transacción: 57 capas de 6 streams
 *   son 342 acciones, contra un tope medido de 10 —con 50 Premiere se colgó—.
 */
titulo("Secuencias por nombre, vinculados completos y en lotes, y un armado que tira dice qué dejó");

{
  const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const cuerpoDe = (firma) => {
    const i = srcComandos.indexOf(firma);
    return i === -1 ? "" : limpiar(srcComandos.slice(i, srcComandos.indexOf("\n}\n", i)));
  };
  const una = cuerpoDe("async function unaSecuencia(");
  const socios = cuerpoDe("async function sociosDe(");
  const lotes = cuerpoDe("async function enLotes(");
  const desact = cuerpoDe("async function desactivar(");
  const armar = cuerpoDe("async function armarSecuencia(");
  const dupli = cuerpoDe("async function duplicarSecuencia(");
  const disp = cuerpoDe("async function ejecutar(");

  // 1. Una secuencia por nombre: el exacto gana, y ante dos no se adivina.
  const conUna = ["borrarSecuencia", "duplicarSecuencia", "copiarEfecto"].filter((v) => !/unaSecuencia\(/.test(cuerpoDe("async function " + v + "(")));
  const primeraQueContiene = ["borrarSecuencia", "duplicarSecuencia", "copiarEfecto"].filter((v) =>
    /if\s*\(\s*!\s*(objetivo|hallada)\s*&&[^\n]*indexOf\(/.test(cuerpoDe("async function " + v + "(")));
  if (!una) {
    mal("no existe `unaSecuencia`", "borrar, duplicar y copiar de otra secuencia vuelven a agarrar la primera que contiene");
  } else if (!/exactas\.length\s*\?\s*exactas\s*:\s*parciales/.test(una)) {
    mal("`unaSecuencia` no hace ganar al nombre EXACTO", "con «REEL 06» y «REEL 06 B», «REEL 06» no se podría nombrar nunca");
  } else if (!/if\s*\(\s*cand\.length\s*>\s*1\s*\)\s*\{[\s\S]{0,400}throw new Error/.test(una)) {
    mal("`unaSecuencia` no rebota cuando coinciden varias", "vuelve a elegir por el orden de getSequences(), que no es el de creación");
  } else if (conUna.length || primeraQueContiene.length) {
    mal("hay verbos que eligen la secuencia sin `unaSecuencia`", conUna.concat(primeraQueContiene).join(", ") +
      " — «la primera que contiene» borró la REEL 05 equivocada el 2026-09-24");
  } else {
    ok("borrar, duplicar y copiar eligen la secuencia con `unaSecuencia`: el exacto gana y ante dos rebota");
  }

  // 2. duplicarSecuencia: `saltados` se usa en el return, así que no puede nacer adentro del try.
  const iSalt = dupli.search(/let saltados\b/);
  const iRenombre = dupli.search(/if\s*\(\s*params\.nuevoNombre/);
  if (iSalt === -1 || iRenombre === -1 || iSalt > iRenombre) {
    mal("`duplicarSecuencia` declara `saltados` adentro del renombre",
      "el return lo usa afuera: tira «saltados is not defined» DESPUÉS de duplicar, y quien le cree duplica de nuevo");
  } else {
    ok("`duplicarSecuencia` declara `saltados` antes del renombre");
  }

  // 3. Los vinculados: TODOS por clave, y lo dudoso no se toca.
  if (!socios) {
    mal("no existe `sociosDe`");
  } else if (/if\s*\(\s*!\s*indice\.has\([^)]*\)\s*\)\s*indice\.set\([^)]*,\s*\{/.test(socios) || !/indice\.get\([^)]*\)\.push\(/.test(socios)) {
    mal("`sociosDe` guarda UN socio por clave", "un medio multicanal deja uno por pista: una ISO de 6 streams queda con 5 sonando");
  } else if (!/videos\.length\s*<=\s*1/.test(socios) || !/\.entrada\s*===\s*f\.entrada/.test(socios)) {
    mal("`sociosDe` no desempata dos planos del mismo medio en el mismo instante",
      "un suplente sacado del mismo archivo que el principal: apagar el suplente apagaría el audio del principal");
  } else if (!/sociosDe\(/.test(desact) || !/sociosDe\(/.test(armar)) {
    mal("`desactivar` o `armarSecuencia` no buscan los vinculados con `sociosDe`");
  } else {
    ok("`sociosDe` devuelve todos los streams y no atribuye lo que no se puede desempatar");
  }

  // 4. En lotes: el tope y la espera medidos, y ningún atajo a UNA transacción.
  const unaSola = (c) => /for\s*\(const \w+ of socios\)\s*a\.addAction\(/.test(c);
  if (!lotes) {
    mal("no existe `enLotes`");
  } else if (!/\.length\s*\+\s*g\.length\s*>\s*TOPE_LOTE/.test(lotes) || !/esperarEntreTx\(\)/.test(lotes)) {
    mal("`enLotes` no respeta `TOPE_LOTE` o no espera entre transacciones",
      "con 50 acciones por transacción Premiere se colgó, y 27 transacciones seguidas lo tiraron");
  } else if (!/enLotes\(/.test(desact) || /\btransaccion\(|executeTransaction\(/.test(desact)) {
    mal("`desactivar` no pasa por `enLotes`", "una pista entera de ISOs son cientos de acciones en UNA transacción");
  } else if (!/enLotes\(/.test(armar) || unaSola(armar)) {
    mal("`armarSecuencia` apaga el audio de las capas sin `enLotes`", "57 capas de 6 streams son 342 acciones en una transacción");
  } else {
    ok("`desactivar` y el `apagado` de `armarSecuencia` van en lotes de `TOPE_LOTE`, espaciados");
  }

  // 5. Los huecos de getTrackItems: ningún tiemposDe sobre un item que puede ser null.
  const sinGuarda = [...armar.matchAll(/tiemposDe\((\w+)\[(\w+)\]\)/g)].filter((m) => {
    const antes = armar.slice(Math.max(0, m.index - 200), m.index);
    return !new RegExp("if\\s*\\(\\s*!\\s*" + m[1] + "\\[" + m[2] + "\\]\\s*\\)\\s*continue").test(antes);
  });
  if (sinGuarda.length) {
    mal("`armarSecuencia` mide items de `getTrackItems` sin saltear los null",
      sinGuarda.map((m) => m[0]).join(", ") + " — es el «Cannot read properties of null (reading 'getStartTime')» del 2026-09-24");
  } else {
    ok("`armarSecuencia` saltea los huecos de `getTrackItems` antes de medir");
  }

  // 6. A medias: registrado apenas se crea, borrado antes del return, y usado por el despachador.
  const iCrea = armar.search(/crearSecuenciaDesde\(/);
  const iReg = armar.search(/A_MEDIAS\.armarSecuencia\s*=/);
  const iDel = armar.search(/delete A_MEDIAS\.armarSecuencia/);
  const iRet = armar.lastIndexOf("return {");
  if (iReg === -1 || iCrea === -1 || iReg < iCrea) {
    mal("`armarSecuencia` no anota lo que deja hecho apenas crea la secuencia",
      "si tira después, el error sale pelado y la secuencia a medias queda sin que nadie lo sepa");
  } else if (iDel === -1 || iDel > iRet) {
    mal("`armarSecuencia` no borra su `A_MEDIAS` antes de devolver");
  } else if (!/catch\s*\(\s*e\s*\)\s*\{[\s\S]{0,200}=\s*A_MEDIAS\[cmd\][\s\S]{0,700}\.describir\(\)/.test(disp)) {
    /* Que el catch lo NOMBRE no alcanza: el `delete` también lo nombra. Tiene que leerlo y usar su
       `describir()` en el error; la primera versión de esta guarda pasaba con `const am = null`. */
    mal("el despachador no usa `A_MEDIAS` cuando un verbo tira", "lo anotado no lo lee nadie");
  } else {
    ok("un `armarSecuencia` que tira a mitad dice qué secuencia dejó y devuelve los in/out");
  }
}

/* ---------- las capas `sinAudio` de `armarSecuencia` ---------- */

titulo("Capas `sinAudio`: el audio va a pistas propias, sale en una transacción, y nada de afuera se toca");

/*
 * 2026-10-22, un podcast: las ISO de las capas sólo aportan imagen y traían 6 streams cada una —136 clips mudos
 * por reel, imposibles de borrar por el bridge—. `sinAudio` las pega con su audio en un SUMIDERO después de todo lo
 * demás —el overwrite PISA, y encima del switch dejaría un hueco al sacarlo— y lo saca al final. Se mira POR
 * POSICIÓN, sin comentarios: el rebote con `pistaAudio` antes de crear la secuencia, el destino del audio, que no
 * salga nada de afuera del sumidero, que se saque con UNA acción de audio y la selección quede vacía, y que se
 * relea qué quedó y que el video siga entero.
 */
{
  const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const i = srcComandos.indexOf("async function armarSecuencia(");
  const armar = i === -1 ? "" : limpiar(srcComandos.slice(i, srcComandos.indexOf("\n}\n", i)));
  const malos = [];
  const iRebote = armar.search(/c\.sinAudio\s*===\s*true\s*&&\s*typeof\s+c\.pistaAudio\s*===\s*"number"\)\s*\{\s*throw/);
  const iCrear = armar.search(/createSequenceWithPresetPath\(|crearSecuenciaDesde\(/);
  if (iRebote === -1 || (iCrear !== -1 && iRebote > iCrear)) malos.push("`sinAudio` con `pistaAudio` no rebota antes de crear la secuencia");
  if ((armar.match(/bloque\s*\?\s*bloque\.inicio\s*:/g) || []).length < 2) malos.push("el audio de una capa `sinAudio` no va al sumidero (en el overwrite y en la relectura)");
  if (!/const\s+libre\s*=\s*\(bl\)\s*=>\s*!bl\.ocupado\.some\(/.test(armar)) malos.push("dos capas `sinAudio` que se pisan en el tiempo comparten bloque");
  /* El sacado vive en `sacarAudioDelSumidero` desde el 2026-11-16, para que `insertar` con `sinAudio` use lo
     mismo: `armarSecuencia` lo llama, y lo que se exigía de su cuerpo se exige de esa función. */
  const sacar = limpiar(cuerpoDeFuncion(srcComandos, "async function sacarAudioDelSumidero(") || "");
  if (!/await sacarAudioDelSumidero\(project, nueva, editor, sinAudioV, sumidero\)/.test(armar)) malos.push("`armarSecuencia` no saca el audio con `sacarAudioDelSumidero`");
  if (!/idx\s*<\s*sumidero\.inicio\)\s*\{\s*audioSacado\.fuera\+\+;\s*continue;/.test(sacar)) malos.push("se puede sacar audio de AFUERA del sumidero");
  const iQuita = sacar.search(/createRemoveItemsAction\(sel,\s*false,\s*ppro\.Constants\.MediaType\.AUDIO\)/);
  const iVacia = sacar.search(/audioSacado\.seleccionVaciada\s*=\s*await\s+vaciarSeleccion\(/);
  /* `insertar` con `sinAudio` (un reporte de uso del 6/11): rebota con `pistaAudio`, mira el tope de borrados ANTES
     de pegar —con el video adentro y el sacado rebotado quedaría peor que sin hacer nada—, pega el audio en el
     sumidero y lo saca con la misma función, después de saber que el video entró. */
  const ins = limpiar(cuerpoDeFuncion(srcComandos, "async function insertar(") || "");
  const iTope = ins.indexOf("borradoPermitido()"), iPega = ins.indexOf("createOverwriteItemAction("), iSaca = ins.indexOf("await sacarAudioDelSumidero(");
  if (!/if \(sinAudio && typeof params\.pistaAudio === "number"\) \{\s*throw/.test(ins)) malos.push("`insertar` no rebota `sinAudio` con `pistaAudio`");
  if (iTope === -1 || iPega === -1 || iTope > iPega || !/if \(!pb\.ok\) \{\s*throw/.test(ins)) malos.push("`insertar` con `sinAudio` no mira el tope de borrados ANTES de pegar");
  if (!/const pistaAudio = sinAudio \? sumideroIns\.inicio : /.test(ins)) malos.push("el audio de `insertar` con `sinAudio` no va al sumidero: en la pista espejo PISA lo que haya");
  if (iSaca === -1 || iSaca < iPega || !/if \(sinAudio && entro\) \{\s*if \(!puesto\.length \|\| !clipPuesto\)/.test(ins) || ins.indexOf("await esperarEntreTx();") === -1)
    malos.push("`insertar` no saca el audio con `sacarAudioDelSumidero` después de pegar, espaciado, y sólo si el VIDEO entró");
  if (iQuita === -1) malos.push("no se saca con UNA acción de AUDIO sobre la selección");
  else if (iVacia === -1 || iVacia < iQuita) malos.push("la selección no se vacía después de sacar");
  /* El audio de una capa RECORTADA por su vecina (un reporte de uso del 17/11): `sociosDe` empareja por el mismo
     rango y no lo reconoce, y la capa caía en `sinSocio` con las que de verdad no tienen audio. Las huérfanas se
     buscan en las pistas del sumidero por donde se PUSIERON, salen en la misma transacción, y lo que hay en su
     tramo y no se puede atribuir se dice aparte. */
  const iHuerf = sacar.search(/const huerfanas = sinAudioV\.filter\(/), iBusca = sacar.search(/for \(let t = sumidero\.inicio; t < nA; t\+\+\)/);
  if (iHuerf === -1 || iBusca === -1 || iQuita === -1 || !(iHuerf < iBusca && iBusca < iQuita) || !/if \(huerfanas\.length\) \{/.test(sacar)) malos.push("el audio de una capa recortada no se busca en el sumidero ANTES de sacar: queda sonando");
  if (!/Math\.abs\(x\.ini - a\.en\) < 0\.15 && Math\.abs\(x\.fin - a\.hasta\) < 0\.15/.test(sacar) || !/igualN\(m, a\.medio\)/.test(sacar)) malos.push("el rescate no exige el mismo medio y el lugar donde la capa se puso");
  if (!/else if \(sueltos\.length\) audioSacado\.sinEncontrar\.push\(/.test(sacar) || !/AUDIO SIN SACAR, SONANDO/.test(armar) || !/AUDIO SIN SACAR, SONANDO/.test(ins)) malos.push("no se distingue «no tiene audio» de «no encontré su audio», o no se dice en el resumen");
  if (!/audioSacado\.quedan\+\+/.test(sacar) || !/audioSacado\.videoRoto\.push\(/.test(sacar)) malos.push("no se relee qué quedó en el sumidero ni que el video siga entero");
  if (!/c\.apagado\s*===\s*true\s*&&\s*!lugar\.audio\s*&&\s*!bloque\)/.test(armar)) malos.push("una capa `sinAudio` y `apagado` también apaga el audio que ya sale");
  if (malos.length) mal("las capas `sinAudio` de `armarSecuencia` no se portan como deben", malos.join("\n         "));
  else ok("`sinAudio`: rebota con `pistaAudio`, va a un sumidero por bloques, sale en una acción y se relee");
}

/* ---------- los tres agujeros de `colocar_sincro.js` ---------- */

/*
 * Tres hallazgos ALTA de la revision del 2026-08-20, verificados el 2026-09-10.
 * Los tres son la misma familia: el script confia en algo que no chequea.
 */

titulo("`sincro.py`: el solape estructural no descarta pasadas, y la fusion no envuelve");

/*
 * Dos ALTA de la revision del 2026-08-20, simulados con el codigo real el 2026-09-10.
 *
 * El solape de un grupo con el siguiente es ESTRUCTURAL —un grupo termina en
 * `ini + ventana` y el siguiente empieza en `ini + paso`— asi que dos pasadas contiguas
 * se solapan SIEMPRE. El resolvedor lo trataba como conflicto y se comia la mas chica:
 * 150 s de material colocados 42 s fuera de sincro, con `descartados` VACIO.
 *
 * Y la fusion buscaba en TODA la lista, asi que dos corridas del mismo offset con una
 * pasada distinta en el medio se fusionaban envolviendola, y el reparto por punto medio
 * terminaba con la fase cambiada entre dos tramos.
 */

{
  const sp = fs.readFileSync(path.join(raiz, "herramientas/sincro.py"), "utf8");
  const cuerpo = sp.replace(/^\s*#.*$/gm, "");

  /* Se exige la COMPARACION contra el umbral, no que los tokens existan: la primera
     version de esta guarda pasaba con `solape > 0`, porque `estructural` seguia
     declarado mas arriba. Chequear presencia no es chequear uso. */
  if (!/estructural\s*=\s*\(ventana\s*-\s*paso\)/.test(cuerpo) ||
      !/solape\s*>\s*estructural/.test(cuerpo)) {
    mal("el resolvedor de solapes de `sincro.py` no descuenta el solape ESTRUCTURAL",
      "dos pasadas contiguas se solapan siempre en `ventana - paso`, y la mas chica se "
      + "descarta: material colocado decenas de segundos fuera de sincro, sin aviso.");
  } else {
    ok("el resolvedor solo cuenta como conflicto un solape mayor que el estructural");
  }

  /* La CLAVE del registro, no la palabra: "porque" aparece tambien en prosa del archivo
     y la guarda pasaba sobre la mutacion que renombraba el campo. */
  if (!/"porque"\s*:/.test(cuerpo)) {
    mal("un tramo descartado por solape no se registra",
      "un tramo que desaparece sin dejar rastro es peor que uno mal medido: nadie lo va a mirar.");
  } else {
    ok("los tramos descartados por solape quedan registrados con su motivo");
  }

  if (/prev = next\(\(h for h in fusionados/.test(cuerpo)) {
    mal("la fusion de `sincro.py` busca en TODA la lista",
      "dos corridas del mismo offset con una pasada distinta en el medio se fusionan "
      + "envolviendola, y el reparto por punto medio deja la fase cambiada entre tramos.");
  } else if (!/fusionados\[-1\]/.test(cuerpo)) {
    mal("la fusion de `sincro.py` no se limita al tramo inmediatamente anterior");
  } else {
    ok("la fusion solo mira el tramo inmediatamente anterior, asi no envuelve a nadie");
  }
}

titulo("`colocar_propuesta.js`: piso del flag y planos en orden");

{
  const cp = fs.readFileSync(path.join(raiz, "herramientas/colocar_propuesta.js"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  if (!/PISTA_CORTE\s*<\s*1/.test(cp)) {
    mal("`--pista-corte` no tiene piso",
      "con 0 `pistaDeVideo` lo traduce a V1 en silencio y el audio de cada plano cae en A1 PISANDO el tema.");
  } else { ok("`--pista-corte` rebota con 0 o menos"); }

  if (!/tareas\.sort\(/.test(cp)) {
    mal("`tareas` no se ordena por `desde`",
      "el insert entra a longitud COMPLETA y el overwrite PISA: un plano fuera de orden borra "
      + "todo lo posterior de la pista, con su audio.");
  } else { ok("`tareas` se ordena por `desde` antes de colocar"); }
}

/* ---------- `pistaAudio` significa lo MISMO en los dos verbos ---------- */

/*
 * Hasta el 2026-09-10 no: `insertar` restaba 1 y `colocarLote` tomaba el valor crudo, asi que
 * el mismo `pistaAudio: 2` iba a A2 por un verbo y a A3 por el otro. Medido. Y no era teorico:
 * `colocar_fragmentos.js` tiene dos caminos y le pasa el MISMO valor a los dos — en el armado
 * real de un videoclip, 29 fragmentos por lote y 59 por pasos, con el audio en dos pistas distintas.
 */

titulo("`pistaAudio` es 1-based en TODOS los verbos que lo aceptan");

{
  const cuerpos = ["insertar", "colocarLote"].map((v) => {
    const i = srcComandos.indexOf("async function " + v + "(");
    return { v: v, txt: i === -1 ? "" : srcComandos.slice(i, srcComandos.indexOf("\n}\n", i)) };
  });
  const malos = cuerpos.filter((c) => !/params\.pistaAudio\s*-\s*1/.test(c.txt)).map((c) => c.v);
  if (malos.length) {
    mal("`pistaAudio` no es 1-based en: " + malos.join(", "),
      "un mismo nombre de parametro mandando el audio a pistas distintas segun el verbo. "
      + "El que lo pase igual a los dos reparte su audio en dos pistas sin enterarse.");
  } else {
    ok("`insertar` y `colocarLote` interpretan `pistaAudio` igual");
  }
}

titulo("`colocar_sincro.js`: piso del flag, clamp al material, y mirar los vinculados");

{
  const cs = fs.readFileSync(path.join(raiz, "herramientas/colocar_sincro.js"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  /* 1. El encabezado prometia "nunca escribe en A1", pero eso es una condicion sobre el
        FLAG y no estaba chequeada: con `--desde-pista 0` el audio del primer tramo cae
        en A1 y PISA el tema. */
  if (!/DESDE\s*<\s*1/.test(cs) || !/process\.exit\(1\)/.test(cs)) {
    mal("`--desde-pista` no tiene piso",
      "con 0 el audio del primer tramo cae en A1 y PISA el tema, que es lo unico irremplazable.");
  } else {
    ok("`--desde-pista` rebota con 0 o menos");
  }

  /* 2. `salN` preservaba la duracion sin mirar cuanto dura el material —el dato estaba
        en `m.e.dur` y no se leia—, asi que pedia out-points que no existen. Es la causa
        de la anomalia que el propio archivo registraba como "sin causa identificada". */
  if (!/salN\s*=\s*redondear\(topeMat/.test(cs) && !/Math\.min\(salN/.test(cs)) {
    mal("`salN` no se clampea a la duracion del material",
      "pide un out-point que no existe, que es la familia de fallo silencioso de `editar salida`. "
      + "Medido: material 253,44 e in 3,10 pedian 253,48.");
  } else {
    ok("`salN` se clampea al final del material");
  }

  /* 3. Las tres respuestas de `editar` se descartaban, y con ellas el unico dato que dice
        si el audio siguio al video. El vinculo se deduce por rango EXACTO y un arrastre
        previo del usuario lo rompe: ahi el video se corrige SOLO y el "✓" era del video. */
  if (!/vinculados/.test(cs) || !/nVinc/.test(cs)) {
    mal("`--reparar` no mira los vinculados que devuelve `editar`",
      "si el vinculo estaba roto el video se corrige solo, el audio queda desincronizado y "
      + "huerfano, y el script imprime ✓.");
  } else {
    ok("`--reparar` mira los vinculados y no da por bueno un video sin su audio");
  }

  /* 4. Y el camino NORMAL, que verificaba sólo V: si el audio no seguía al video quedaba en 0 s entero y el
        resumen decía «verificados» (auditoría 2026-10-17, `audio#8`). Se exige, por posición en el bucle de
        verificación, que lea la pista de AUDIO del tramo y que el veredicto dependa de ella y del conteo. */
  const iVerif = cs.indexOf("verificando:");
  const verif = iVerif === -1 ? "" : cs.slice(iVerif);
  if (!/enviar\("clips",\s*\{\s*pista:\s*"A"\s*\+\s*x\.A\s*\}\)/.test(verif) || !/if \(!\(okP && okE && okD && okA\)\) mal\+\+/.test(verif) ||
      !/x\.nVinc\s*>\s*0/.test(verif)) {
    mal("el camino normal de `colocar_sincro` no verifica que el audio siguió al video",
      "si `editar` no lo arrastra, el audio queda en 0 s entero y el script imprime ✓ por el video.");
  } else {
    ok("el camino normal de `colocar_sincro` verifica el audio del tramo, en su pista y donde el video");
  }
}

/* ---------- desmarcar recuenta sobre el sujeto que borro ---------- */

/*
 * `desmarcar` puede operar sobre la SECUENCIA o sobre un MEDIO, y recontaba
 * siempre `getMarkers(sequence)`. Sacando los de un medio comparaba dos
 * poblaciones distintas: un clip con 3 marcadores en una secuencia con 10
 * informaba "3 -> 10 · NO SE SACO NINGUNO" sobre un borrado que si ocurrio, y
 * devolvia `sacados: -7`. El numero negativo es la firma.
 *
 * El chequeo va acotado al CUERPO del verbo y no al archivo entero, porque
 * `marcar`, `marcadores` y `cortesDeEscena` usan `getMarkers(sequence)` con toda
 * razon —su sujeto ES la secuencia—. Buscarlo en todo el archivo daria un
 * veredicto equivocado: es el falso positivo del `lista[` ya pagado.
 */

titulo("`desmarcar` recuenta sobre el sujeto del que borro, no sobre la secuencia");

{
  const m = srcComandos.match(/async function desmarcar\([\s\S]*?\n\}/);
  if (!m) {
    mal("no encontre el cuerpo de `desmarcar`", "sin el, este chequeo no protege nada");
  } else {
    /*
     * SIN COMENTARIOS. La primera version de este chequeo fallaba sobre el codigo
     * YA ARREGLADO, porque el comentario que explica el bug dice literalmente
     * `getMarkers(sequence)`. Es el chequeo que matchea su propia prosa, que en
     * este repo ya se pago tres veces —`proyectoNombre` en el texto del error,
     * `lista[` agarrando a `marcadores`, y este—. Un chequeo mira CODIGO.
     */
    const cuerpo = m[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const recuentos = [...cuerpo.matchAll(/getMarkers\((sequence|sujeto)\)/g)].map((x) => x[1]);
    if (!recuentos.length) {
      mal("`desmarcar` no lee marcadores de ningun sujeto reconocible",
        "cambio la forma de leerlos y este chequeo quedo ciego");
    } else if (recuentos.indexOf("sequence") !== -1) {
      mal("`desmarcar` usa `getMarkers(sequence)` en vez de `getMarkers(sujeto)`",
        "borra de un sujeto y cuenta en otro: informa NO SE SACO NINGUNO sobre un borrado real,\n         " +
        "y `sacados` sale NEGATIVO. Es un contador ciego en un verbo DESTRUCTIVO.");
    } else {
      ok("`desmarcar` lee y recuenta sobre `sujeto`", recuentos.length + " lecturas");
    }
  }
}

/* ---------- el README no puede recetar getKeyframePtr sin la advertencia ---------- */

/*
 * El README decia que `valorEnTiempo` no interpolaba y mandaba a usar
 * `p.getKeyframePtr(ts[ts.length-1]).value`. Las dos mitades quedaron falsas el
 * 2026-08-16 —se saco `getKeyframePtr` de `valorEnTiempo`, y `getValueAtTime` SI
 * interpola, medido— y lo peor es que `getKeyframePtr` es la causa del SIGBUS
 * que tiro Premiere tres veces. O sea: el archivo que CLAUDE.md pide leer ANTES
 * de tocar nada mandaba derecho al regimen que crashea.
 *
 * NO se chequea que la palabra no aparezca: la advertencia correcta TIENE que
 * nombrarla. Se exige que cada aparicion tenga `SIGBUS` cerca, que es lo unico
 * que distingue una advertencia de una receta.
 */

titulo("Cada mencion de `getKeyframePtr` en el README y en docs/api.md va con su advertencia");

{
  const VENTANA = 1500;
  /* Desde el 2026-09-23 la referencia de la API vive en docs/api.md: mirar solo el README daria "no
   * lo menciona" sobre un README que ya no tiene esa seccion, o sea una guarda que se aprueba sola. */
  const rutaApi = path.join(raiz, "docs/api.md");
  if (!fs.existsSync(rutaApi)) mal("falta docs/api.md", "ahi viven las firmas y los comportamientos medidos");
  const fuentes = [["README.md", srcReadme], ["docs/api.md", fs.existsSync(rutaApi) ? fs.readFileSync(rutaApi, "utf8") : ""]];
  for (const [nom, src] of fuentes) {
    const apariciones = [...src.matchAll(/getKeyframePtr/g)].map((x) => x.index);
    if (!apariciones.length) { ok(`${nom} no menciona \`getKeyframePtr\``); continue; }
    const huerfanas = apariciones.filter((i) =>
      src.slice(Math.max(0, i - VENTANA), i + VENTANA).indexOf("SIGBUS") === -1);
    if (huerfanas.length) {
      mal(huerfanas.length + ` mencion(es) de \`getKeyframePtr\` en ${nom} sin \`SIGBUS\` cerca`,
        "devuelve un PUNTERO a la estructura interna del keyframe y en rafaga tira Premiere.\n         " +
        "Nombrarlo sin decir eso es una receta, no una advertencia. Para leer un valor va `getValueAtTime`.");
    } else {
      ok("las " + apariciones.length + ` menciones de \`getKeyframePtr\` en ${nom} van con la advertencia del SIGBUS`);
    }
  }
}

/* ---------- radiografia: trabajo DETECTADO y SIN VERIFICAR son cosas distintas ---------- */

/*
 * `intacto` es de TRES valores: false (hay trabajo), null (no se pudo verificar) y
 * true. El resumen filtraba con `!c.intacto`, y `!null` es true igual que `!false`,
 * asi que juntaba las dos poblaciones. Y como BASE_VIDEO es ["Opacity","Motion"] y un
 * clip de video intacto trae exactamente esos dos, el `motionSinLeer` se prende en TODO
 * clip de video: la bolsa quedaba llena de nulls.
 *
 * Resultado: los nulls se listaban con la flecha VACIA, se contaban OTRA VEZ en la
 * clausula del SIN VERIFICAR, y el resumen decia un numero mientras el payload decia
 * otro para lo mismo. El resumen es lo unico que se lee.
 *
 * Lo que NO se chequea es la politica —un null cuenta como "no destruir", esta declarado
 * y es el lado seguro—. Se chequea que el informe DISTINGA cual de las dos cosas es cada
 * uno.
 */

titulo("`radiografia` distingue el trabajo DETECTADO del que no pudo verificar");

{
  const m = srcComandos.match(/async function radiografia\([\s\S]*?\n\}/);
  if (!m) {
    mal("no encontre el cuerpo de `radiografia`", "el chequeo no puede correr");
  } else {
    const cuerpo = m[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const separa = /c\.intacto === false/.test(cuerpo) && /c\.intacto === null/.test(cuerpo);
    const juntaba = /filter\(\(c\) => !c\.intacto\)/.test(cuerpo);
    if (juntaba) {
      mal("`radiografia` vuelve a juntar los `false` con los `null` (`!c.intacto`)",
        "un clip que no se pudo verificar se informa como CON TRABAJO MANUAL, con la razon vacia,\n         " +
        "y se cuenta otra vez en la clausula del SIN VERIFICAR. Ademas el resumen deja de coincidir\n         " +
        "con `conTrabajo` del payload: dos numeros para lo mismo en la misma respuesta.");
    } else if (!separa) {
      mal("`radiografia` no separa `intacto === false` de `intacto === null`",
        "son cosas distintas: una es trabajo DETECTADO y la otra es NO SE SABE");
    } else {
      ok("`radiografia` informa por separado el trabajo detectado y lo que no pudo verificar");
    }
  }
}

/* ---------- los verbos de tanda juzgan por el ESTADO, y sin leer VALORES ---------- */

/*
 * `aplicarEscalas` y `aplicarAnim` barren la pista entera —94 clips en el flujo del
 * curso— y los dos contaban como aplicado sin mirar nada. Pero el arreglo obvio,
 * releer el valor de cada clip, seria el error: mete a un verbo de tanda en el
 * regimen de lecturas de param en VOLUMEN, que es el que tiro Premiere tres veces
 * (el crash de PromiseFulfillment). Por eso los dos se verifican con lo que es
 * GRATIS —`contarKeyframes`, que usa `getKeyframeListAsTickTimes` adentro del lock
 * y no lee un solo valor— y el resumen dice explicitamente que el valor NO se
 * releyo.
 *
 * El chequeo mira las dos direcciones: que verifiquen, y que NO se les haya
 * agregado una lectura de valor.
 */

titulo("Los verbos de TANDA verifican por el estado, y sin agregar lecturas de valor");

{
  /*
   * `sinLeerValores` NO es "este verbo no puede leer valores": es "no se le puede
   * AGREGAR una lectura para verificar". `aplicarZooms` lee dos por clip a
   * proposito —deriva el zoom del valor que el clip tiene HOY, no de uno supuesto—
   * y esta declarado con su cota en la guarda de "verbos que leen params". Exigirle
   * lo contrario era rechazar un estado correcto, que es el modo de fallo mas caro
   * para una guarda y esta escrito como corolario en CLAUDE.md. Se cometio al
   * extender este chequeo y lo agarro la primera corrida.
   */
  const casos = [
    { verbo: "aplicarEscalas", sinLeerValores: true, exige: [
        [/corrio = transaccion\(project/, "no captura el booleano de la transaccion"],
        [/contarKeyframes\(project, pEsc\)/, "no mira si el param esta ANIMADO, que es donde createSetValueAction devuelve true y no cambia nada"],
        [/animados\.push/, "no informa cuales tenian el param animado"]
      ] },
    { verbo: "aplicarZooms", sinLeerValores: false, exige: [
        [/okActivar = transaccion\(project/, "no captura el booleano de activar los keyframes"],
        [/okAgregar = transaccion\(project/, "no captura el booleano de agregarlos"],
        [/contarKeyframes\(project, w\.pEsc\)/, "no recuenta los keyframes: contaba 'N con zoom' porque las llamadas no tiraron"]
      ] },
    { verbo: "aplicarAnim", sinLeerValores: true, exige: [
        [/okLimpiar = transaccion\(project/, "no captura el booleano de la limpieza, que es su primer acto y es DESTRUCTIVO"],
        [/const espera = w?\.?anima \? 2 : 0/, "no sabe cuantos keyframes tiene que haber quedado"],
        [/rotos\.push/, "no informa los clips que quedaron mal despues de haberles limpiado la animacion"]
      ] }
  ];
  for (const c of casos) {
    const m = srcComandos.match(new RegExp("async function " + c.verbo + "\\([\\s\\S]*?\\n\\}"));
    if (!m) { mal("no encontre el cuerpo de `" + c.verbo + "`"); continue; }
    const cuerpo = m[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const falta = c.exige.filter(([re]) => !re.test(cuerpo));
    if (falta.length) {
      mal("`" + c.verbo + "` " + falta[0][1],
        "es un verbo de TANDA sobre la pista entera: contar como aplicado lo que no se comprobo\n         " +
        "multiplica el dano por 94 y el resumen dice 'terminado'");
    } else if (c.sinLeerValores && /await valorEnTiempo/.test(cuerpo)) {
      mal("`" + c.verbo + "` lee VALORES de param adentro de la tanda",
        "es el regimen que tiro Premiere tres veces (PromiseFulfillment). La verificacion barata es\n         " +
        "`contarKeyframes`; para los valores esta `leerEscalas`, que ya viene acotado con limite y siguiente");
    } else {
      ok("`" + c.verbo + "` verifica por el estado" +
        (c.sinLeerValores ? " y no lee valores de param" : " (lee valores a proposito, con su cota declarada)"));
    }
  }
}

/* ---------- el espaciado va antes de las ESCRITURAS, no de las lecturas ---------- */

/*
 * `dormir(PAUSA)` es la defensa contra rafagas de TRANSACCIONES. Antes de un `clips`,
 * un `medios` o un `revisar` no defiende de nada: no transaccionan y tampoco leen
 * valores de param, que es el otro regimen peligroso. Eran 10 pausas de ~505ms cada
 * una, ~40% del espaciado del bucle interno de los colocadores.
 *
 * Se saco despues de MEDIRLO, no por deduccion: en un proyecto pesado la lectura inmediata
 * ve el estado recien escrito 8 de 8 veces sobre un valor (`fijar` -> `param`) y 6 de
 * 6 sobre un clip recien insertado (`insertar` -> `clips`), con solo los ~203ms del
 * transporte en el medio.
 *
 * El chequeo mira LAS DOS direcciones, y la segunda importa mas: que no vuelva a
 * aparecer una pausa antes de una lectura (desperdicio), y que NO desaparezcan las
 * que estan antes de las escrituras (dano). La guarda del espaciado mira que la SUMA
 * sea >= 500ms, pero no que las pausas existan: borrarlas todas la dejaba pasar.
 */

titulo("El espaciado protege ESCRITURAS: ninguna pausa antes de una lectura, y las de escritura siguen");

{
  const LECTURAS = ["clips", "medios", "revisar", "estado", "marcadores"];
  const tools = ["colocar_fragmentos", "colocar_propuesta", "colocar_sincro", "quirurgico"];
  const desperdicio = [], sinPausa = [];
  for (const t of tools) {
    const lineas = fs.readFileSync(path.join(raiz, "herramientas/" + t + ".js"), "utf8").split("\n");
    let pausasAntesDeEscritura = 0;
    for (let i = 0; i < lineas.length; i++) {
      if (!/^\s*await dormir\(PAUSA\);\s*$/.test(lineas[i])) continue;
      const sig = lineas.slice(i + 1, i + 4).join("\n");
      const m = sig.match(/enviar\("(\w+)"/);
      if (!m) continue;
      if (LECTURAS.indexOf(m[1]) !== -1) desperdicio.push(t + ".js:" + (i + 1) + " antes de `" + m[1] + "`");
      else pausasAntesDeEscritura++;
    }
    if (!pausasAntesDeEscritura) sinPausa.push(t + ".js");
  }
  if (sinPausa.length) {
    mal("herramientas que ya no espacian NINGUNA escritura: " + sinPausa.join(", "),
      "la guarda del espaciado mira que PAUSA + MS_POLL sea >= 500ms, pero no que las pausas existan.\n         " +
      "Sin ellas, una tanda es la rafaga de transacciones que tira Premiere con SIGSEGV.");
  } else if (desperdicio.length) {
    mal(desperdicio.length + " pausa(s) de ~505ms antes de una LECTURA: " + desperdicio.join(", "),
      "el espaciado defiende contra rafagas de TRANSACCIONES; una lectura no transacciona.\n         " +
      "Medido: la lectura inmediata ve el estado recien escrito 8 de 8 y 6 de 6 veces.");
  } else {
    ok("las pausas estan solo antes de escrituras, y las cuatro herramientas siguen espaciando");
  }
}

/* ---------- el tope del lote es UNO SOLO y esta medido ---------- */

/*
 * Los tres verbos de tanda comparten `TOPE_LOTE`. Se chequea que ninguno vuelva a un
 * literal propio, porque el tope arranco en 50 —un numero que sonaba prudente— y a los
 * 50 Premiere dejo de responder con los 53 clips de un proyecto pesado, mientras que a 10 los
 * escribio en 6 transacciones y se releyeron 53 de 53.
 *
 * Entre 10 y 50 no hay ningun dato. Subirlo necesita una medicion, no una constante mas
 * grande, y tres topes sueltos se desincronizan sin que nadie lo note.
 */

titulo("El tope del lote es una sola constante, no un literal por verbo");

{
  const m = srcComandos.match(/^const TOPE_LOTE = (\d+);/m);
  if (!m) {
    mal("no existe `TOPE_LOTE` en comandos.js",
      "los tres verbos de tanda tienen que compartir el tope: sueltos se desincronizan");
  } else if (Number(m[1]) > 10) {
    mal("`TOPE_LOTE` es " + m[1] + ", y lo medido es 10",
      "con 50 Premiere dejo de responder sobre los 53 clips de un proyecto pesado; con 10 escribio\n         " +
      "en 6 transacciones y se releyeron 53 de 53. Entre 10 y 50 no hay dato: subirlo se mide.");
  } else {
    const sueltos = [];
    for (const v of ["aplicarEscalas", "aplicarZooms", "aplicarAnim"]) {
      const c = srcComandos.match(new RegExp("async function " + v + "\\([\\s\\S]*?\\n\\}"));
      if (!c) { sueltos.push(v + " (no se encontro)"); continue; }
      const cuerpo = c[0].replace(/\/\*[\s\S]*?\*\//g, "");
      if (!/Math\.min\(TOPE_LOTE,/.test(cuerpo)) sueltos.push(v);
    }
    if (sueltos.length) {
      mal("verbos de tanda que no usan `TOPE_LOTE`: " + sueltos.join(", "),
        "un tope propio se sube en uno y no en los otros, y nadie lo nota hasta que Premiere se cuelga");
    } else {
      ok("los tres verbos de tanda comparten `TOPE_LOTE`", "hoy " + m[1]);
    }
  }
}

/* ---------- el lote POR DEFECTO de cada verbo de tanda ---------- */

titulo("`aplicarEscalas` agrupa de a `TOPE_LOTE` sin que se lo pidan, y dice cuántos Cmd+Z; zooms y animaciones todavía no");

/*
 * 2026-10-24, decisión del editor: `aplicarEscalas` pasa de 1 a `TOPE_LOTE` por defecto. Todos los scripts que lo
 * usaban ya pedían 8 o 10, y 10 es lo medido (53 clips, 6 transacciones, 53 de 53). Con lotes, un Cmd+Z deshace diez
 * clips, así que el resumen dice cuántos hacen falta, contando sólo las transacciones en las que se ENTRÓ.
 * `aplicarZooms` y `aplicarAnim` se quedan en 1: con 10 pueden colgar Premiere después de activar —o de LIMPIAR— los
 * diez clips del lote (auditoría 2026-10-17, `tandas#16`), y eso no está medido. Subirlos es una medición, no una
 * armonía.
 */
{
  const cuerpo = (v) => {
    const c = srcComandos.match(new RegExp("async function " + v + "\\([\\s\\S]*?\\n\\}"));
    return c ? c[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "";
  };
  const defecto = (c) => { const m = c.match(/params\.porTransaccion\s*:\s*(\w+)\)\)/); return m ? m[1] : null; };
  const esc = cuerpo("aplicarEscalas");
  const malos = [];
  if (defecto(esc) !== "TOPE_LOTE") malos.push("`aplicarEscalas` no agrupa de a `TOPE_LOTE` por defecto (" + defecto(esc) + ")");
  for (const v of ["aplicarZooms", "aplicarAnim"]) if (defecto(cuerpo(v)) !== "1") malos.push("`" + v + "` cambió su lote por defecto sin medir `tandas#16` (" + defecto(cuerpo(v)) + ")");
  const iEntro = esc.search(/entro\s*=\s*true;/), iCuenta = esc.search(/if\s*\(\s*entro\s*\)\s*transacciones\+\+/);
  if (iEntro === -1 || iCuenta === -1 || /\n\s*transacciones\+\+;/.test(esc)) malos.push("`aplicarEscalas` no cuenta sólo las transacciones en las que entró");
  if (!/Cmd\+Z lo deshace/.test(srcComandos.slice(srcComandos.indexOf("async function aplicarEscalas("), srcComandos.indexOf("async function aplicarZooms("))))
    malos.push("el resumen de `aplicarEscalas` no dice cuántos Cmd+Z hacen falta");
  if (malos.length) mal("el lote por defecto de los verbos de tanda no es el decidido", malos.join("\n         "));
  else ok("`aplicarEscalas` agrupa de a `TOPE_LOTE` y dice sus Cmd+Z; `aplicarZooms` y `aplicarAnim` siguen en 1 hasta medir");
}

/*
 * UNA ENTRADA DEL PLAN ES DE UN SOLO CLIP (2026-11-16, un reporte de uso del 10/11). Con un plan de 5 entradas sobre
 * una pista de 12, el clip que arrancaba 0,9 s después de un plano con entrada tomó la del vecino y quedó con su
 * encuadre; el resumen decía «6 ESCRITOS». `repartirPlan` se EJECUTA con ese caso y con los que no tiene que romper
 * —el plan completo, uno con los tiempos corridos unas décimas, una ventana—, y `aplicarEscalas` reparte con ella,
 * por posición y sin comentarios, con los arranques de TODA la pista.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const fuente = cuerpoDeFuncion(srcComandos, "function repartirPlan(");
  let r = null;
  if (fuente) {
    try {
      const ctx = {};
      require("vm").runInNewContext(fuente + "\nthis.f = repartirPlan;", ctx);
      const pista = [0, 3.2, 4.1, 6, 8, 10, 12, 14, 16, 18, 20, 22];
      const plan = (ts) => ts.map((t) => ({ desde: t, escala: 100 + t }));
      const conEntrada = (x, n) => { const o = []; for (let i = 0; i < n; i++) if (x.porClip[i] && x.porClip[i].entrada) o.push(i); return o.join(","); };
      const reporte = ctx.f(plan([0, 3.2, 6, 8, 10]), pista, 0, 12);
      const entero = ctx.f(plan(pista), pista, 0, 12);
      const corrido = ctx.f(plan(pista.map((t) => t + 0.3)), pista, 0, 12);
      const v1 = ctx.f(plan([1.8]), [0, 1.0, 1.8], 0, 2), v2 = ctx.f(plan([1.8]), [0, 1.0, 1.8], 2, 3);
      const sobra = ctx.f(plan([3.2, 3.9, 50]).concat([{ escala: 5 }]), [3.2, 10, null], 0, 3);
      r = {
        reporte: conEntrada(reporte, 12), vecino: reporte.porClip[2], suEscala: reporte.porClip[1].entrada && reporte.porClip[1].entrada.escala,
        sinPlan: reporte.porClip[6], reporteSobra: reporte.sinUsar.length,
        entero: conEntrada(entero, 12), corrido: conEntrada(corrido, 12), enteroSobra: entero.sinUsar.length + corrido.sinUsar.length,
        v1: conEntrada(v1, 3), v1Sobra: v1.sinUsar.length, v1Vecino: v1.porClip[1], v2: conEntrada(v2, 3),
        sobra: sobra.sinUsar, sobraUsa: conEntrada(sobra, 3)
      };
    } catch (e) { r = { error: String(e.message || e) }; }
  }
  const esc = sinCom(cuerpoDeFuncion(srcComandos, "async function aplicarEscalas("));
  const iLee = esc.search(/for \(let i = 0; i < items\.length; i\+\+\) \{\s*try \{ tiempos\[i\] = await tiemposDe\(items\[i\]\)/);
  const iReparte = esc.search(/repartirPlan\(plan, tiempos\.map\(/), iUsa = esc.search(/const mejor = toca\.entrada;/);
  if (!r) {
    mal("falta `repartirPlan`", "sin ella cada clip toma la entrada más cercana, aunque sea de otro");
  } else if (r.error) {
    mal("no se pudo ejecutar `repartirPlan`", r.error);
  } else if (r.reporte !== "0,1,3,4,5" || !r.vecino || r.vecino.entrada || !r.vecino.ajena || r.vecino.motivo.indexOf("del [1]") === -1 || r.suEscala !== 103.2) {
    mal("un clip toma la entrada de su VECINO cuando el plan no trae la suya",
      JSON.stringify({ conEntrada: r.reporte, vecino: r.vecino }) + " · se esperaba 0,1,3,4,5 y el [2] sin plan, nombrando al [1]: es el «6 ESCRITOS» del reporte");
  } else if (!r.sinPlan || r.sinPlan.entrada || r.sinPlan.ajena || r.reporteSobra !== 0) {
    mal("`repartirPlan` no deja «sin plan» a un clip lejos de toda entrada, o cuenta de más lo que sobra", JSON.stringify({ sinPlan: r.sinPlan, sobra: r.reporteSobra }));
  } else if (r.entero !== "0,1,2,3,4,5,6,7,8,9,10,11" || r.corrido !== r.entero || r.enteroSobra !== 0) {
    mal("`repartirPlan` rechaza un uso correcto: un plan completo, o uno con los tiempos corridos unas décimas",
      JSON.stringify({ entero: r.entero, corrido: r.corrido, sobra: r.enteroSobra }));
  } else if (r.v1 !== "" || r.v1Sobra !== 0 || !r.v1Vecino || !r.v1Vecino.ajena || r.v2 !== "2") {
    mal("con una VENTANA, la entrada de un clip de la tanda siguiente cae en el último de ésta, o se cuenta como sobrante",
      JSON.stringify({ primera: r.v1, sobra: r.v1Sobra, segunda: r.v2 }) + " · el dueño se decide con toda la pista");
  } else if (r.sobraUsa !== "0" || r.sobra.length !== 3 || r.sobra[0].indexOf("el [0] tomó otra") === -1 || r.sobra[1].indexOf("sin clip") === -1) {
    mal("`repartirPlan` no dice las entradas del plan que no usó nadie", JSON.stringify(r.sobra) +
      " · se esperaban tres: la segunda del mismo clip, la que no tiene clip cerca y la que vino sin `desde`");
  } else if (iLee === -1 || iReparte === -1 || iUsa === -1 || !(iLee < iReparte && iReparte < iUsa) || /for \(const u of plan\)/.test(esc)) {
    mal("`aplicarEscalas` no reparte el plan con `repartirPlan` sobre los arranques de TODA la pista",
      "posiciones: leer " + iLee + ", repartir " + iReparte + ", usar " + iUsa + " · o conserva la búsqueda propia, clip por clip");
  } else {
    ok("`aplicarEscalas` le da cada entrada del plan a UN clip, el más cercano de la pista, y dice las que no usó nadie");
  }
}

/*
 * `resolucion` DICE LO QUE EL CAMBIO DE TAMAÑO DEJA MAL (2026-11-16, un reporte de uso del 4/11): las capas de ajuste
 * quedan del tamaño viejo y corrigen una franja, y los clips con «Scale to Frame Size» se reajustan al cuadro nuevo.
 * Las capas se cuentan con `esCapaDeAjuste` —sin leer un valor de param— sólo si el tamaño CAMBIÓ, y lo de la casilla
 * se avisa siempre: la API no la deja leer. Por posición y sin comentarios.
 */
{
  const sinCom = (x) => (x ? x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "") : "");
  const c = sinCom(cuerpoDeFuncion(srcComandos, "async function resolucion("));
  const iSi = c.search(/if \(r\.viaRect && r\.viaRect !== "ya estaba"\) \{/), iCapa = c.search(/await esCapaDeAjuste\(its\[i\]\)/);
  if (iSi === -1 || iCapa === -1 || iCapa < iSi) {
    mal("`resolucion` no busca las capas de ajuste cuando el tamaño cambia", "quedan del tamaño viejo y corrigen sólo una franja del cuadro nuevo, sin aviso");
  } else if (!/CAPA\(S\) DE AJUSTE quedan de \$\{r\.antes\.ancho\}x\$\{r\.antes\.alto\}/.test(c) || !/r\.capasDeAjuste = ajustes;/.test(c)) {
    mal("`resolucion` no nombra las capas de ajuste que quedaron del tamaño viejo");
  } else if (!/Scale to Frame Size/.test(c) || !/r\.resumen \+=/.test(c)) {
    mal("`resolucion` no avisa de los clips con «Scale to Frame Size»", "Premiere los reajusta al cuadro nuevo y agrandados salen blandos");
  } else if (/new ppro\.RectF\(ancho, alto\)|\{ width: ancho|\{ left: 0, top: 0, width: ancho/.test(sinCom(cuerpoDeFuncion(srcComandos, "async function ponerAjustes("))) ||
             !/const mal = await quedo\(\);/.test(sinCom(cuerpoDeFuncion(srcComandos, "async function ponerAjustes(")))) {
    mal("el cambio de tamaño vuelve a probar OTRAS formas del rectángulo, o no relee con paciencia",
      "medido el 2026-11-16: las otras tres dejan la secuencia en 0x0, y se llegaba a ellas porque la relectura de la buena llegó antes que la escritura");
  } else if (/getStartValue|getValueAtTime|getParam\(|getComponentChain/.test(c)) {
    mal("`resolucion` lee efectos o valores de params para avisar", "barrer valores en volumen tiró Premiere: alcanza con `isAdjustmentLayer`");
  } else {
    ok("`resolucion` cuenta las capas de ajuste que quedan del tamaño viejo y avisa de «Scale to Frame Size»");
  }
}

/*
 * `premiere_sin_uso` NO DICE QUE ALGO SOBRA SIN PODER COMPROBARLO (2026-11-16, un reporte de uso del 10/11). Un falso
 * «sin uso» termina en un medio borrado. `sinUsoDe` se EJECUTA con un Premiere de mentira que contesta por tandas:
 * une las tandas, no cuenta las secuencias como medios, y REBOTA si los ids de los clips no aparecen en el panel o
 * si de ningún clip se pudo leer el medio —el control positivo—. Y el verbo del panel sólo lee.
 */
titulo("`premiere_sin_uso`: une las tandas, y no concluye nada si no puede comparar");
{
  /* `sinUsoDe` es asíncrona y este archivo cuenta sus fallas al final, en orden: se corre en un proceso aparte, que
     devuelve los casos como JSON, y acá se juzga en sincronía. */
  const guion = `
    const { sinUsoDe } = require(${JSON.stringify(path.join(__dirname, "server", "sin_uso.js"))});
    const hojas = [{ id: "a", nombre: "A.mov", bin: "(raíz)", esSecuencia: false }, { id: "b", nombre: "B.mov", bin: "X", esSecuencia: false },
      { id: "c", nombre: "C.wav", bin: "(raíz)", esSecuencia: false }, { id: "s1", nombre: "Corte", bin: "(raíz)", esSecuencia: true },
      { id: "s2", nombre: "Anidada", bin: "(raíz)", esSecuencia: true }, { id: null, nombre: "raro", bin: "(raíz)", esSecuencia: false }];
    const mundo = (tandas) => async (p) => {
      if (p.listar) return { hojas: hojas, saltados: 0 };
      if (p.deItem !== undefined) return { recorrida: true, enUso: {}, clips: 0, sinLeer: 0 };
      const i = tandas.findIndex((t) => t.desde === p.desdeSecuencia);
      return i === -1 ? { enUso: {}, secuencias: [], clips: 0, sinLeer: 0, total: 0, siguiente: null } : tandas[i].r;
    };
    const T = (desde, enUso, clips, siguiente, sinLeer) => ({ desde: desde, r: { enUso: enUso, secuencias: [{ nombre: "s" + desde, clips: clips }], clips: clips, sinLeer: sinLeer || 0, total: 2, siguiente: siguiente } });
    const tira = async (f) => { try { await f(); return null; } catch (e) { return String(e.message || e); } };
    (async () => {
      const bien = await sinUsoDe(mundo([T(0, { a: 2, s2: 1 }, 3, 4), T(4, { c: 1 }, 1, null)]));
      const vacio = await sinUsoDe(mundo([T(0, {}, 0, null)]));
      const dudoso = await sinUsoDe(mundo([T(0, { a: 1, b: 1, c: 1 }, 4, null, 1)]));
      // Un subclip en el timeline y su fuente afuera: mismo archivo, la ruta de uno en NFD y la del otro en NFC.
      const conRuta = [{ id: "f", nombre: "Fuente.mov", bin: "(raíz)", esSecuencia: false, ruta: "/m/cancio\u0301n.mov" },
        { id: "u", nombre: "Sub 2-4", bin: "(raíz)", esSecuencia: false, ruta: "/m/canci\u00f3n.mov" },
        { id: "l", nombre: "Libre.mov", bin: "(raíz)", esSecuencia: false, ruta: "/m/libre.mov" },
        { id: "n", nombre: "SinRuta.mov", bin: "(raíz)", esSecuencia: false, ruta: null },
        // Dos capas de ajuste DISTINTAS traen el mismo código en lugar de una ruta: no son un mismo archivo.
        { id: "j1", nombre: "Ajuste usada", bin: "(raíz)", esSecuencia: false, ruta: "1112293707" },
        { id: "j2", nombre: "Ajuste libre", bin: "(raíz)", esSecuencia: false, ruta: "1112293707" }];
      const sub = await sinUsoDe(async (p) => p.listar ? { hojas: conRuta, saltados: 0 }
        : { enUso: { u: 1, j1: 1 }, secuencias: [{ nombre: "s", clips: 2 }], clips: 2, sinLeer: 0, total: 1, siguiente: null });
      // La fuente de un multicámara es una secuencia del panel que getSequences no trae: se pide por su ítem. Una
      // se deja leer y usa a Cam.mov; la otra no, y lo que usa no se puede dar por sobrante en silencio.
      const conMulti = [{ id: "cam", nombre: "Cam.mov", bin: "(raíz)", esSecuencia: false, ruta: "/m/cam.mov" },
        { id: "otro", nombre: "Otro.mov", bin: "(raíz)", esSecuencia: false, ruta: "/m/otro.mov" },
        { id: "sq", nombre: "Corte", bin: "(raíz)", esSecuencia: true }, { id: "mc", nombre: "CamMulticam", bin: "(raíz)", esSecuencia: true },
        { id: "mx", nombre: "Rota", bin: "(raíz)", esSecuencia: true }];
      const pedidos = [];
      const multi = await sinUsoDe(async (p) => {
        if (p.listar) return { hojas: conMulti, saltados: 0 };
        if (p.deItem !== undefined) { pedidos.push(p.deItem); return p.deItem === "mc" ? { recorrida: true, enUso: { cam: 2 }, clips: 2, sinLeer: 0 } : { recorrida: false, enUso: {}, clips: 0, sinLeer: 0 }; }
        return { enUso: { mc: 1 }, secuencias: [{ nombre: "Corte", id: "sq", clips: 1 }], clips: 1, sinLeer: 0, total: 1, siguiente: null };
      });
      multi.pedidos = pedidos;
      console.log(JSON.stringify({ bien: bien, vacio: vacio, dudoso: dudoso, sub: sub, multi: multi,
        idsAjenos: await tira(() => sinUsoDe(mundo([T(0, { zz: 5 }, 5, null)]))),
        sinMedio: await tira(() => sinUsoDe(mundo([T(0, {}, 7, null, 7)]))),
        noAvanza: await tira(() => sinUsoDe(mundo([T(0, { a: 1 }, 1, 0)]))) }));
    })().catch((e) => { console.log(JSON.stringify({ error: String(e && e.stack || e) })); });`;
  const corrida = require("child_process").spawnSync(process.execPath, ["-e", guion], { encoding: "utf8" });
  let r = null;
  try { r = JSON.parse(String(corrida.stdout).trim().split("\n").pop()); } catch (e) { r = { error: "no devolvió JSON: " + String(corrida.stderr || corrida.stdout).slice(0, 300) }; }
  const nombres = (x) => x.sinUso.map((m) => m.nombre).join(",");
  const panel = (cuerpoDeFuncion(srcComandos, "async function usoDeMedios(") || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  if (r.error) {
    mal("no se pudo ejecutar `sinUsoDe`", r.error);
  } else if (nombres(r.bien) !== "B.mov" || r.bien.total !== 4 || r.bien.tandas !== 2 || r.bien.clips !== 4 || r.bien.anidadas.join() !== "Anidada" || r.bien.sinId.join() !== "raro") {
    mal("`sinUsoDe` no une las tandas, cuenta una secuencia como medio, o juzga un ítem sin id",
      JSON.stringify({ sinUso: nombres(r.bien), total: r.bien.total, tandas: r.bien.tandas, clips: r.bien.clips, anidadas: r.bien.anidadas, sinId: r.bien.sinId }) + " · se esperaba B.mov solo, de 4 medios, en 2 tandas");
  } else if (!r.idsAjenos || !r.sinMedio) {
    mal("`sinUsoDe` concluye sin su control positivo", "con clips leídos y ningún id reconocido —o ningún medio legible— decía que TODO sobra: " + JSON.stringify({ idsAjenos: r.idsAjenos, sinMedio: r.sinMedio }));
  } else if (!r.noAvanza || !/no avanza/.test(r.noAvanza)) {
    mal("`sinUsoDe` no corta una tanda que no avanza", "le pediría lo mismo al panel quinientas veces antes de frenar: " + r.noAvanza);
  } else if (nombres(r.vacio) !== "A.mov,B.mov,C.wav" || !r.dudoso.dudoso || !/PUEDE estar en uso/.test(r.dudoso.resumen)) {
    mal("`sinUsoDe` rechaza un proyecto sin clips, o calla que hubo clips sin leer", JSON.stringify({ vacio: nombres(r.vacio), dudoso: r.dudoso.dudoso }));
  } else if (!/NO ve lo que sólo es FUENTE de un clip fusionado/.test(r.bien.resumen)) {
    mal("el resumen de `premiere_sin_uso` no avisa lo que la API no ve", "la fuente de un clip fusionado figura sin uso y no lo está");
  } else if (nombres(r.multi) !== "Otro.mov" || r.multi.pedidos.join() !== "mc,mx" || r.multi.leidasPorItem.join() !== "CamMulticam" || r.multi.sinRecorrer.join() !== "Rota" ||
             r.multi.dudoso !== true || r.multi.clips !== 3 || !/NO SE PUDIERON RECORRER: Rota/.test(r.multi.resumen) || !/params\.deItem/.test(panel) || !/getSequence\(\)/.test(panel)) {
    mal("`premiere_sin_uso` no recorre la fuente de un multicámara, o calla la secuencia del panel que no pudo leer",
      "medido el 2026-11-19: «Create Multi-Camera Source Sequence» deja una secuencia que `getSequences` no trae, y sus cámaras figuraban sin uso. " +
      JSON.stringify({ sinUso: nombres(r.multi), pedidos: r.multi.pedidos, porItem: r.multi.leidasPorItem, sinRecorrer: r.multi.sinRecorrer, dudoso: r.multi.dudoso, clips: r.multi.clips }));
  } else if (nombres(r.sub) !== "Libre.mov,SinRuta.mov,Ajuste libre" || (r.sub.comparteArchivo || []).map((m) => m.nombre + ">" + m.enUsoComo.join()).join() !== "Fuente.mov>Sub 2-4" ||
             r.sub.sinRuta !== 1 || !/el archivo NO se borra/.test(r.sub.resumen) || !/sin ruta legible/.test(r.sub.resumen) || !/\bruta\s*:\s*archivo\b/.test(panel)) {
    mal("`premiere_sin_uso` da por sobrante la FUENTE de un subclip que está en uso, o no separa lo que comparte archivo",
      "medido el 2026-11-19: con el subclip en el timeline la fuente figuraba sin uso, y borrar ese archivo rompe el subclip. " +
      JSON.stringify({ sinUso: nombres(r.sub), comparte: r.sub.comparteArchivo, sinRuta: r.sub.sinRuta }));
  } else if (!panel || /transaccion\(|create\w+Action\(|executeTransaction|getStartValue|getValueAtTime/.test(panel)) {
    mal("`usoDeMedios` escribe o lee valores de params", "es un verbo de solo lectura: dos lecturas por clip, el medio y su id");
  } else {
    ok("`premiere_sin_uso` une las tandas, deja afuera las secuencias, rebota si no puede comparar los ids, y aparta lo que comparte archivo con algo en uso");
  }
}

/*
 * `subclip` DE UN MEDIO SIN AUDIO O SIN VIDEO (2026-11-19). El quinto argumento de `createSubClipAction` es un objeto
 * `{ takeVideo, takeAudio }` que por defecto pide los dos, y con un medio al que le falta uno la forma de cuatro
 * committea y no crea nada. Medido en un 2×2 y con un WAV, y de afuera: puesto en un timeline, «sólo video» ocupa
 * sólo V y «sólo audio» sólo A. La firma de seis argumentos sueltos no existe: no vuelve.
 */
titulo("`subclip` toma sólo el stream que el medio tiene, y cuenta los Cmd+Z de lo que probó");
{
  const sub = (cuerpoDeFuncion(srcComandos, "async function subclip(") || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const iAmbos = sub.indexOf("TOMAS.ambos, TOMAS.video, TOMAS.audio");
  if (!sub) {
    mal("no se encontró `subclip` para revisarlo");
  } else if (!/takeVideo:\s*true,\s*takeAudio:\s*false/.test(sub) || !/takeVideo:\s*false,\s*takeAudio:\s*true/.test(sub)) {
    mal("`subclip` no tiene las formas que toman un solo stream", "un medio sin audio —un dron— o sin video —un WAV— committea y no crea nada");
  } else if (/dur,\s*true,\s*true\)/.test(sub)) {
    mal("`subclip` volvió a probar la firma de seis argumentos sueltos", "no existe en esta API: contesta «Illegal Parameter type» y suma 1,2 s de espera");
  } else if (iAmbos === -1 || !/params\.tomar\s*\?\s*\[TOMAS\[params\.tomar\]\]/.test(sub)) {
    mal("`subclip` no prueba primero con los dos streams, o con `tomar` prueba más de una forma", "con `tomar` va ésa sola: cada forma de más es una transacción");
  } else if (!/corridas\+\+/.test(sub) || sub.indexOf("corridas++") > sub.indexOf("const ahora = await nombres()") || !/se deshace con \$\{corridas\} Cmd\+Z/.test(sub)) {
    mal("`subclip` no cuenta las transacciones que corrieron sin crear nada", "cada una es un Cmd+Z: con un WAV son tres, y decía «un Cmd+Z lo saca»");
  } else {
    ok("`subclip` prueba los dos streams y después el que haya, con `tomar` va una sola forma, y cuenta cada transacción");
  }
}

/*
 * LO DEL ARMADO EN TANDA (2026-12-02, un reporte de uso del 29/11). `borrarSecuencia` era la única escritura que
 * volvía sin espaciado, y por el transporte directo no hay otra pausa: espera DESPUÉS de borrar y ANTES de releer.
 * `transicion` por `segundos` acepta la cola del último clip —el caso del hueco, ya medido—, y reintenta UNA vez si
 * el clip se invalidó, sólo con el conteo sin moverse, contando cada transacción en la que entró.
 */
titulo("`borrarSecuencia` espera antes de volver, y `transicion` toma la cola del último clip y reintenta una vez");
{
  const sinC = (t) => (t || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const bs = sinC(cuerpoDeFuncion(srcComandos, "async function borrarSecuencia("));
  const tr = sinC(cuerpoDeFuncion(srcComandos, "async function transicion("));
  const ms = /const MS_TRAS_BORRAR_SECUENCIA = (\d+);/.exec(srcComandos);
  const iDel = bs.indexOf("project.deleteSequence("), iEsp = bs.indexOf("MS_TRAS_BORRAR_SECUENCIA"), iRel = bs.indexOf("project.getSequences()", iDel);
  const iCond = tr.indexOf("despues === antes && excepcion && /no longer valid/i.test(excepcion)");
  if (!bs || !tr) {
    mal("no se encontró `borrarSecuencia` o `transicion` para revisarlos");
  } else if (!ms || Number(ms[1]) < 1000 || iDel === -1 || !(iEsp > iDel) || !(iRel > iEsp) || !/await new Promise\(\(r\) => setTimeout\(r, MS_TRAS_BORRAR_SECUENCIA\)\)/.test(bs)) {
    mal("`borrarSecuencia` vuelve sin esperar después de borrar", "era la única escritura sin espaciado, y por el transporte directo la que sigue arranca pegada: " + JSON.stringify({ ms: ms && ms[1], iDel: iDel, iEsp: iEsp, iRel: iRel }));
  } else if (/bordes\.length - 1 && ini === false/.test(tr) || !/la cola del último en/.test(tr)) {
    mal("`transicion` por `segundos` vuelve a excluir la cola del último clip, o el error no la nombra", "no tiene vecino: es el caso del hueco, y por `indice` ya andaba");
  } else if (iCond === -1 || (tr.match(/intentar\(/g) || []).length !== 2 || tr.indexOf("intentar(otro)") < iCond) {
    mal("el reintento de `transicion` no es UNO solo, o no exige que el conteo siga igual", "sin esa condición puede quedar una transición doble");
  } else if (!/entradas\+\+;\s*ok = transaccion\(/.test(tr) || !/\$\{entradas\} Cmd\+Z/.test(tr)) {
    mal("`transicion` no cuenta las transacciones en las que entró", "con el reintento pueden ser dos, y decía «UN Cmd+Z la saca»");
  } else {
    ok("`borrarSecuencia` espera " + ms[1] + " ms tras borrar; `transicion` acepta la cola del último clip y reintenta una vez, contando los Cmd+Z");
  }
}

/*
 * EL PRIMER EXPORT DE LA SESIÓN SIN UN `frame` ANTES SE AVISA (2026-12-02, un reporte de uso del 1/12): salió con
 * «Media pending» sobre un título pesado y el verbo dijo «confirmado en disco». No se reprodujo, así que no hay
 * calentamiento automático —sería una cura sin medir—: el verbo avisa, y `frame` cuenta para no avisar de más.
 */
titulo("`exportar` avisa el primer export de la sesión sin un `frame` antes, y no exporta nada de más");
{
  const sinC = (t) => (t || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const ex = sinC(cuerpoDeFuncion(srcComandos, "async function exportar("));
  const fr = sinC(cuerpoDeFuncion(srcComandos, "async function frame("));
  if (!/SESION\.exportes === 0 && SESION\.frames === 0;\s*SESION\.exportes\+\+;/.test(ex) || !/primerExportSinFrame\s*\?\s*" · OJO: es el PRIMER export/.test(ex)) {
    mal("`exportar` no avisa el primer export de la sesión sin un `frame` antes", "salió con «Media pending» y el verbo dijo «confirmado en disco»");
  } else if (!/SESION\.frames\+\+/.test(fr)) {
    mal("`frame` no cuenta los cuadros de la sesión", "`exportar` avisaría siempre, también después de mirar un cuadro");
  } else if (/VERBOS\.frame\(|await frame\(/.test(ex)) {
    mal("`exportar` pide un `frame` por su cuenta", "el calentamiento no está medido: no se reprodujo el cartel ni se probó que un cuadro lo cure");
  } else {
    ok("`exportar` avisa el primer export sin `frame`, `frame` lo cuenta, y no hay calentamiento sin medir");
  }
}

/*
 * EL HANDLE NO RESTA EL TIMECODE DEL MEDIO, Y `editar` CUENTA LAS TRANSICIONES (2026-12-08, un reporte de uso del
 * 2/12). `getInPoint` y `getOutPoint` van desde 0 en el medio y `getStart` es su timecode de arranque: restarlo daba
 * un handle de −801 s en el clip que entra —aviso falso— y sumaba 809 s en el que sale —ningún aviso, nunca—. Sólo se
 * había medido con un medio que arranca en 0. `handleDe` se EJECUTA con un medio de mentira que arranca en 809,36 s.
 * Y `editar` cuenta las transiciones de cada pista antes y después: recortar una salida se llevaba el fundido callado.
 */
titulo("El handle de `transicion` no depende del timecode del medio, y `editar` dice las transiciones que se llevó");
{
  const sinC = (t) => (t || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const tr = sinC(cuerpoDeFuncion(srcComandos, "async function transicion("));
  const ed = sinC(cuerpoDeFuncion(srcComandos, "async function editar("));
  const iH = tr.indexOf("const handleDe = async (c) => {"), fH = tr.indexOf("\n  };", iH);
  let r = null, err = null;
  if (iH !== -1 && fH !== -1) {
    const guion = `
      const aSegundos = (t) => t.seconds, velocidadDe = async () => 1;
      const ppro = { ClipProjectItem: { cast: (x) => x } };
      ${tr.slice(iH, fH + 5)}
      const clip = (inP, outP, ini, dur) => ({ getInPoint: async () => ({ seconds: inP }), getOutPoint: async () => ({ seconds: outP }),
        getProjectItem: async () => ({ getMedia: async () => ({ getDuration: async () => ({ seconds: dur }), getStart: async () => ({ seconds: ini }) }) }) });
      (async () => console.log(JSON.stringify({ conTC: await handleDe(clip(8, 11, 809.36, 39.36)), sinTC: await handleDe(clip(8, 11, 0, 39.36)) })))()
        .catch((e) => console.log(JSON.stringify({ error: String(e && e.message || e) })));`;
    const c = require("child_process").spawnSync(process.execPath, ["-e", guion], { encoding: "utf8" });
    try { r = JSON.parse(String(c.stdout).trim().split("\n").pop()); } catch (e) { err = String(c.stderr || c.stdout).slice(0, 300); }
  } else err = "no se encontró `handleDe` dentro de `transicion`";
  const cerca = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-6;
  const iAnt = ed.indexOf("const trAntes = await contarTransicionesPorPista(sequence);"), iTx = ed.indexOf("transaccion(project, (a) => {", iAnt),
        iDes = ed.indexOf("cambiosDeTransiciones(trAntes, await contarTransicionesPorPista(sequence))");
  let cambios = null;
  try { cambios = new Function(cuerpoDeFuncion(srcComandos, "function cambiosDeTransiciones(") + "; return cambiosDeTransiciones({V1:1,V2:0,A1:null,A2:2},{V1:0,V2:0,A1:3,A2:2});")(); } catch (e) { cambios = String(e); }
  if (err || !r || r.error) {
    mal("no se pudo ejecutar `handleDe`", err || (r && r.error));
  } else if (!cerca(r.conTC.antes, 8) || !cerca(r.conTC.despues, 28.36) || !cerca(r.sinTC.antes, r.conTC.antes) || !cerca(r.sinTC.despues, r.conTC.despues) || !cerca(r.conTC.medioEmpieza, 809.36)) {
    mal("el handle de `transicion` cambia con el timecode de arranque del medio",
      "un medio de cámara que arranca en 809 s daba −801 s del lado que entra y sumaba 809 s del que sale, que no avisaba nunca: " + JSON.stringify(r));
  } else if (iAnt === -1 || !(iTx > iAnt) || !(iDes > iTx) || !/SE LLEVÓ TRANSICIONES/.test(ed) ||
             !/const trPerdidas = trCambios\.filter\(\(x\) => x\.despues < x\.antes\);/.test(ed) || !/trPerdidas\.length\s*\?\s*` · OJO: SE LLEVÓ/.test(ed)) {
    mal("`editar` no cuenta las transiciones antes y después de su transacción, o no dice las que se llevó", "recortar la salida de un clip saca el fundido de ese corte, callado");
  } else if (JSON.stringify(cambios) !== JSON.stringify([{ pista: "V1", antes: 1, despues: 0 }])) {
    mal("`cambiosDeTransiciones` cuenta una pista que no cambió o una que no se pudo leer", JSON.stringify(cambios));
  } else {
    ok("el handle da lo mismo con y sin timecode de arranque (8 s antes, 28,36 después), y `editar` nombra las transiciones que se llevó");
  }
}

/*
 * EL FUNDIDO NO PIERDE UN CUADRO POR LA ALINEACIÓN (2026-12-08, un reporte de uso del 2/12). Premiere trunca cada
 * lado por separado: 4,6 s con 0,487 quedaban de 56 + 58 cuadros. Llevar la alineación a k/N no alcanza —medido,
 * cuatro de cuatro perdieron el cuadro igual—; pedir N + 1 cuadros y apuntar a (k + 0,5) / (N + 1) sí. Acá se
 * comprueba la cuenta contra el modelo medido (truncar cada lado) para todo N y k, y que el verbo la use sólo con
 * clip de los dos lados: con hueco Premiere pone el fundido entero, y un cuadro de más sería un cuadro de más.
 */
titulo("`transicion` reparte el fundido en cuadros enteros de cada lado, y sólo cuando hay vecino");
{
  const tr = (cuerpoDeFuncion(srcComandos, "async function transicion(") || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  let malos = 0, crudos = 0;
  for (let N = 2; N <= 400; N++) for (let k = 1; k <= N - 1; k++) {
    const f = (k + 0.5) / (N + 1);
    if (Math.trunc(f * (N + 1)) !== k || Math.trunc((1 - f) * (N + 1)) !== N - k) malos++;
    if (Math.trunc((k / N) * N) + Math.trunc((1 - k / N) * N) !== N) crudos++;
  }
  const iV = tr.indexOf("if (vecino && tb > 0"), iF = tr.indexOf("fracApi = (k + 0.5) / (N + 1);");
  if (malos) {
    mal("la cuenta del reparto no da k y N − k al truncar cada lado", malos + " combinaciones de N y k fallan");
  } else if (!crudos) {
    mal("el test del reparto ya no distingue nada", "con k/N crudo, truncar cada lado tendría que perder cuadros en algún caso: es lo que se midió");
  } else if (iV === -1 || !(iF > iV) || !/durApi = ppro\.TickTime\.createWithTicks\(String\(\(N \+ 1\) \* tb\)\);/.test(tr) ||
             !/frac > 0\.001 && frac < 0\.999/.test(tr.slice(iV, iF))) {
    mal("`transicion` no pide un cuadro de más a medio cuadro, o lo hace sin vecino o en los extremos",
      "con hueco del otro lado Premiere pone el fundido entero: ahí un cuadro de más queda de más");
  } else if (!/o\.setDuration\(durApi\);/.test(tr) || !/o\.setTransitionAlignment\(fracApi\);/.test(tr) || /o\.setDuration\(dur\);|o\.setTransitionAlignment\(frac\);/.test(tr)) {
    mal("`transicion` calcula el reparto y le pasa a Premiere la duración y la alineación crudas", "el fundido vuelve a perder un cuadro");
  } else if (!/necesitaAntes = reparto \? reparto\.segundosAntes/.test(tr) || !/necesitaDespues = reparto \? reparto\.segundosDespues/.test(tr)) {
    mal("el aviso de handle de `transicion` no usa los cuadros del reparto", "predecía 0,70 s donde quedaban 0,72 y 0,68");
  } else {
    ok("el reparto da k y N − k para todo N hasta 400 (con k/N crudo, " + crudos + " combinaciones pierden un cuadro), y sólo se usa con vecino");
  }
}

/*
 * `premiere_sacar_medios` NO SACA NADA QUE ESTÉ EN USO (2026-12-08). Medido forzándolo por el transporte: Premiere NO
 * rechaza el borrado de un medio en uso —lo saca y BORRA sus clips del timeline, sin avisar—, así que la única
 * protección es la decisión de `sacarMediosDe`. Se EJECUTA con un Premiere de mentira: rebota ENTERA si un medio está
 * en uso (también uno de dos homónimos), si un nombre no existe o es parcial, si la lectura quedó dudosa, si hay
 * clips fusionados o si el sello cambió durante el recorrido; y al panel sólo le llegan los ids libres con el sello.
 * Y el verbo del panel exige el sello ANTES de su primera transacción, y no saca bins ni secuencias.
 */
titulo("`premiere_sacar_medios`: nada en uso sale, la llamada rebota entera, y el panel exige el sello");
{
  const guion = `
    const { sacarMediosDe } = require(${JSON.stringify(path.join(__dirname, "server", "sin_uso.js"))});
    const H = (id, nombre, ruta) => ({ id: id, nombre: nombre, bin: "(raíz)", esSecuencia: false, ruta: ruta || "/m/" + id + ".mov" });
    const base = [H("u", "Usado.mov"), H("l", "Libre.mov"), H("g1", "Gemelo.mov", "/m/g1.mov"), H("g2", "Gemelo.mov", "/m/g2.mov"),
      H("h1", "Mellizo.mov", "/m/h1.mov"), H("h2", "Mellizo.mov", "/m/h2.mov"), H("f", "Fuente.mov", "/m/usado.mov"), { id: "s", nombre: "Corte", bin: "(raíz)", esSecuencia: true }];
    base[0].ruta = "/m/usado.mov";
    const mundo = (o) => { o = o || {}; const pedidos = [];
      const uso = async (p) => {
        if (p.listar) return { hojas: o.hojas || base, saltados: 0, tx: 5 };
        if (p.deItem !== undefined) return { recorrida: true, enUso: {}, clips: 0, sinLeer: 0, tx: 5 };
        return { enUso: { u: 2, g1: 1 }, secuencias: [{ nombre: "Corte", id: "s", clips: 3 }], clips: 3, sinLeer: o.sinLeer || 0, total: 1, siguiente: null, tx: o.txTanda === undefined ? 5 : o.txTanda };
      };
      const sacar = async (p) => { pedidos.push(p); return { resumen: "sacados " + p.ids.length, sacados: p.ids }; };
      return { uso: uso, sacar: sacar, pedidos: pedidos }; };
    const caso = async (nombres, o) => { const m = mundo(o); try { const r = await sacarMediosDe(m.uso, m.sacar, nombres); return { ok: true, pedidos: m.pedidos, resumen: r.resumen }; } catch (e) { return { ok: false, pedidos: m.pedidos, error: String(e.message || e) }; } };
    (async () => console.log(JSON.stringify({
      libre: await caso(["Libre.mov"]), enUso: await caso(["Usado.mov"]), mezcla: await caso(["Libre.mov", "Usado.mov"]),
      parcial: await caso(["Libre"]), mayus: await caso(["libre.mov"]), gemeloEnUso: await caso(["Gemelo.mov"]), mellizos: await caso(["Mellizo.mov"]),
      fuente: await caso(["Fuente.mov"]), secuencia: await caso(["Corte"]), dudoso: await caso(["Libre.mov"], { sinLeer: 1 }),
      selloCambia: await caso(["Libre.mov"], { txTanda: 6 }), vacio: await caso([]),
      fusionado: await caso(["Libre.mov"], { hojas: base.concat([Object.assign(H("m", "Merged"), { esFusionado: true })]) }) })))()
      .catch((e) => console.log(JSON.stringify({ error: String(e && e.stack || e) })));`;
  const c = require("child_process").spawnSync(process.execPath, ["-e", guion], { encoding: "utf8" });
  let r = null;
  try { r = JSON.parse(String(c.stdout).trim().split("\n").pop()); } catch (e) { r = { error: "no devolvió JSON: " + String(c.stderr || c.stdout).slice(0, 300) }; }
  const sinC = (t) => (t || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const pan = sinC(cuerpoDeFuncion(srcComandos, "async function sacarMedios("));
  const rebotan = ["enUso", "mezcla", "parcial", "mayus", "gemeloEnUso", "secuencia", "dudoso", "selloCambia", "vacio", "fusionado"];
  const iSello = pan.indexOf("params.tx !== SESION.transacciones"), iTx = pan.indexOf("transaccion(project");
  if (r.error) {
    mal("no se pudo ejecutar `sacarMediosDe`", r.error);
  } else if (rebotan.some((k) => r[k].ok || r[k].pedidos.length)) {
    mal("`sacarMediosDe` saca algo que no debía, o no rebota ENTERA",
      "Premiere no rechaza el borrado de un medio en uso: le borra los clips del timeline. Pasaron: " + rebotan.filter((k) => r[k].ok || r[k].pedidos.length).join(", "));
  } else if (!r.libre.ok || JSON.stringify(r.libre.pedidos) !== JSON.stringify([{ ids: ["l"], tx: 5 }])) {
    mal("`sacarMediosDe` no saca un medio libre por su id y con el sello", JSON.stringify(r.libre));
  } else if (!r.mellizos.ok || r.mellizos.pedidos[0].ids.join() !== "h1,h2" || !/mismo nombre/.test(r.mellizos.resumen)) {
    mal("dos homónimos libres no salen los dos, o no se dice", JSON.stringify(r.mellizos));
  } else if (!r.fuente.ok || r.fuente.pedidos[0].ids.join() !== "f" || !/el archivo NO se borra/.test(r.fuente.resumen)) {
    mal("la fuente que comparte archivo con algo en uso no sale, o sale sin el aviso del archivo", JSON.stringify(r.fuente));
  } else if (!/EN USO/.test(r.enUso.error) || !/EXACTAMENTE/.test(r.parcial.error) || !/DUDOSA/.test(r.dudoso.error) || !/fusionados/.test(r.fusionado.error) || !/sellar/.test(r.selloCambia.error)) {
    mal("un rebote de `sacarMediosDe` no dice por qué", JSON.stringify({ enUso: r.enUso.error, parcial: r.parcial.error, dudoso: r.dudoso.error, fusionado: r.fusionado.error, sello: r.selloCambia.error }).slice(0, 400));
  } else if (!pan || iSello === -1 || iTx === -1 || iSello > iTx || !/typeof params\.tx !== "number"/.test(pan)) {
    mal("el verbo `sacarMedios` no exige el sello antes de su primera transacción", "sin él saca contra una lectura que ya no vale");
  } else if (!/bins\.length\) throw/.test(pan) || !/esSecuencia !== false\) \{\s*throw/.test(pan) || !/i \+= TOPE_LOTE/.test(pan) || !/!despues\.has\(o\.id\)/.test(pan)) {
    mal("el verbo `sacarMedios` saca bins o secuencias, no corta por `TOPE_LOTE`, o no relee el árbol por id", "una secuencia que no se pudo comprobar tampoco sale");
  } else {
    ok("`sacarMediosDe` rebota entera en 10 casos y saca por id con el sello; el panel exige el sello, corta por lote y relee");
  }
}

/* ---------- y las TRANSACCIONES de un lote tambien se espacian ---------- */

/*
 * `TOPE_LOTE` acota las ACCIONES por transaccion. Esto es el otro eje: cuantas
 * TRANSACCIONES corren seguidas DENTRO de una sola llamada al panel.
 *
 * El `PAUSA` de las herramientas separa LLAMADAS, y la guarda de arriba exige que
 * `PAUSA + MS_POLL` sea >= 500 ms. `colocarLote` hace su propio bucle de lotes, asi que
 * todas sus transacciones caen dentro de UNA llamada y esa pausa no las alcanza: el
 * espaciado real era CERO. Eso crasheo Premiere el 2026-09-10 sobre un videoclip, con 27
 * transacciones seguidas, y en un proyecto pesado ~205 ms ya habia muerto en la 22.
 *
 * Se chequea POR POSICION y no por presencia: el identificador tambien aparece en el
 * comentario que lo explica, y este repo ya tuvo dos guardas que matchearon su propia
 * prosa. La espera tiene que estar DENTRO del bucle y ANTES de la primera transaccion.
 */

titulo("Las transacciones de `colocarLote` se espacian entre lotes");

{
  const m = srcComandos.match(/^const MS_ENTRE_TX = (\d+);/m);
  const c = srcComandos.match(/async function colocarLote\([\s\S]*?\n\}/);
  if (!m) {
    mal("no existe `MS_ENTRE_TX` en comandos.js",
      "sin el, el bucle de lotes de `colocarLote` corre sus transacciones sin una sola pausa");
  } else if (Number(m[1]) < 355) {
    mal("`MS_ENTRE_TX` es " + m[1] + "ms, y lo medido es que ~205ms mata",
      "en un proyecto pesado a ~205ms fallo 2 de 2 —EXC_BAD_ACCESS en la 22, colgado en la 34— y a\n         " +
      "~355 y ~505 aguanto 150. Bajarlo de 355 es entrar en el rango que ya se midio que falla.");
  } else if (!c) {
    mal("no se encontro el cuerpo de `colocarLote`");
  } else {
    const cuerpo = c[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const bucle = cuerpo.search(/for\s*\([^)]*lotes\s*\.\s*length/);
    const espera = cuerpo.search(/await\s+esperarEntreTx\s*\(/);
    const tx = cuerpo.indexOf("transaccion(", bucle < 0 ? 0 : bucle);
    if (bucle < 0) {
      mal("`colocarLote` ya no recorre `lotes` con un for indexado",
        "la guarda ubica la espera respecto del bucle; si cambio la forma, hay que reescribirla");
    } else if (espera < 0) {
      mal("`colocarLote` NO espera entre lotes",
        "sus transacciones corren dentro de UNA llamada, donde el `PAUSA` de las herramientas\n         " +
        "no llega. Medido: 27 seguidas tiraron Premiere sobre un videoclip.");
    } else if (!(bucle < espera && espera < tx)) {
      mal("la espera de `colocarLote` no esta dentro del bucle y antes de la transaccion",
        "bucle en " + bucle + ", espera en " + espera + ", transaccion en " + tx + ".\n         " +
        "Una espera despues de las transacciones no separa nada.");
    } else {
      ok("`colocarLote` espera entre lotes", m[1] + "ms, dentro del bucle y antes de transaccionar");
    }
  }
}

/* ---------- una lectura fallada NO es una pista vacia ---------- */

/*
 * `colocar_propuesta.js` leia la pista para limpiarla dentro de un `try/catch` que
 * convertia el fallo en lista vacia. Informaba "0 clip(s)", no borraba nada, y despues
 * COLOCABA encima de una pista que no se pudo inspeccionar. Visto en vivo con la pista
 * teniendo 88.
 *
 * Y el `--limpiar` contaba los `borrar` que NO TIRARON como exito, sin releer. El
 * veredicto sale del estado, no de que la llamada no haya tirado.
 */

titulo("Limpiar una pista: la lectura aborta si falla, y el barrido se verifica releyendo");

{
  const f = path.join(raiz, "herramientas/colocar_propuesta.js");
  const src = fs.readFileSync(f, "utf8");
  const cuerpo = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

  const tragando = /catch\s*\([^)]*\)\s*\{\s*cs\s*=\s*\[\]/.test(cuerpo);
  const mLector = cuerpo.match(/async function clipsDe\([\s\S]*?\n\}/);
  const limpiar = cuerpo.indexOf("if (LIMPIAR) {");
  const borrarEnLimpiar = cuerpo.indexOf('enviar("borrar"', limpiar < 0 ? 0 : limpiar);
  const releeDespues = cuerpo.indexOf("clipsDe(", borrarEnLimpiar < 0 ? 0 : borrarEnLimpiar);

  if (tragando) {
    mal("`colocar_propuesta.js` vuelve a convertir un fallo de lectura en lista vacia",
      "informa '0 clip(s)' y despues coloca encima de una pista que no pudo inspeccionar");
  } else if (!mLector) {
    mal("no existe `clipsDe` en colocar_propuesta.js",
      "la lectura de la pista a limpiar tiene que estar en un solo lugar que aborte si falla");
  } else if (!/process\.exit\(1\)/.test(mLector[0])) {
    mal("`clipsDe` no aborta cuando la lectura falla",
      "devolver una lista vacia ahi es el contador ciego: una lectura fallada no es una pista vacia");
  } else if (!/enviar\("clips", g\(/.test(mLector[0])) {
    mal("`clipsDe` no pasa la guarda de secuencia",
      "el `borrar` que le sigue si la pasa: leer de una secuencia y borrar en otra es medio desastre");
  } else if (limpiar < 0 || borrarEnLimpiar < 0 || releeDespues < 0) {
    mal("el bloque `--limpiar` no relee las pistas despues de barrerlas",
      "contar los `borrar` que no tiraron no dice que la pista quedo vacia");
  } else {
    ok("la lectura aborta si falla y `--limpiar` verifica releyendo");
  }
}

/* ---------- un proyecto de RECUPERACION no pasa la guarda ---------- */

/*
 * La guarda `proyecto` compara por SUBCADENA a proposito —pedir "X" y que enganche
 * "X - nombre largo" se usa— pero Premiere nombra sus recuperaciones como el proyecto MAS
 * un GUID, asi que la CONTIENEN y pasaban. Medido: una tanda entera se ejecuto contra una
 * recuperacion con la guarda contestando que si, y todo quedo escrito en la carpeta de
 * auto-save.
 *
 * Se chequea POR POSICION: el rechazo tiene que estar ANTES de la comparacion por nombre,
 * porque estar parado en una recuperacion es un problema tenga el nombre que tenga.
 */

titulo("La guarda `proyecto` rechaza un auto-save o una recuperacion");

{
  const g = srcComandos.indexOf('if (typeof p.proyecto === "string"');
  const cuerpo = g < 0 ? "" : srcComandos.slice(g, g + 4000).replace(/\/\*[\s\S]*?\*\//g, "");
  const auto = cuerpo.search(/Auto-Save/);
  const porNombre = cuerpo.search(/indexOf\(p\.proyecto/);
  if (g < 0) {
    mal("no se encontro la guarda `proyecto` en comandos.js");
  } else if (auto < 0) {
    mal("la guarda `proyecto` no rechaza un auto-save / recuperacion",
      "Premiere nombra la recuperacion como el proyecto MAS un GUID, asi que CONTIENE el\n         " +
      "nombre pedido y la comparacion por subcadena la deja pasar. Todo se guarda en\n         " +
      "`Adobe Premiere Pro Auto-Save/` y el .prproj bueno queda igual que estaba.");
  } else if (porNombre >= 0 && auto > porNombre) {
    mal("el rechazo del auto-save esta DESPUES de la comparacion por nombre",
      "una recuperacion cuyo nombre coincide pasa antes de llegar al rechazo");
  } else if (!/test\(ruta\)/.test(cuerpo)) {
    mal("el rechazo del auto-save no mira la RUTA",
      "decidirlo por el nombre depende del formato del GUID; la carpeta es la que Premiere usa");
  } else {
    ok("la guarda `proyecto` rechaza auto-save y recuperaciones, por RUTA y antes del nombre");
  }
}

/* ---------- cotejar dos transcripciones: sin acentos, y sin inventar una tercera ---------- */

/*
 * `cotejar_transcripcion.js` cruza Whisper contra la transcripcion nativa de Premiere y
 * devuelve SOLO donde discrepan. Dos propiedades lo sostienen y las dos rompen en
 * silencio:
 *
 *   1. La comparacion IGNORA ACENTOS. Sin eso, "mirame" contra "mírame" cuenta como
 *      discrepancia y el informe se llena de ruido que tapa las de verdad — medido: en un
 *      clip de 18s hay una sola diferencia de tilde y cuatro discrepancias reales.
 *   2. NO produce una transcripcion "mejor". Elegir por su cuenta cual de las dos tiene
 *      razon seria inventar una tercera fuente sin haber escuchado nada, que es
 *      exactamente lo que la herramienta existe para evitar.
 */

titulo("Cotejar transcripciones: ignora acentos y no inventa una tercera version");

{
  const f = path.join(raiz, "herramientas/cotejar_transcripcion.js");
  if (!fs.existsSync(f)) {
    mal("falta herramientas/cotejar_transcripcion.js");
  } else {
    const src = fs.readFileSync(f, "utf8");
    const cuerpo = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const mNorm = cuerpo.match(/const norm = [\s\S]*?;/);
    const sinAcentos = mNorm && /normalize\("NFD"\)/.test(mNorm[0]) && /replace\(/.test(mNorm[0]);
    const inventa = /\bmejor(Texto|Version)\b|corregid[oa]|textoFinal/.test(cuerpo);
    if (!mNorm) {
      mal("no se encontro la normalizacion de `cotejar_transcripcion.js`");
    } else if (!sinAcentos) {
      mal("la comparacion NO ignora acentos",
        "cada tilde distinta cuenta como discrepancia y el informe se llena de ruido que\n         " +
        "tapa las diferencias reales");
    } else if (inventa) {
      mal("la herramienta parece elegir una version 'correcta'",
        "su trabajo es decir DONDE discrepan, no cual tiene razon: eso se decide escuchando");
    } else {
      ok("ignora acentos y solo informa discrepancias");
    }

    /*
     * Y LEE LO QUE EL REPO PRODUCE (2026-10-24, S01E02): `--adobe` leía sólo la respuesta del verbo, y con el
     * `.audio.json` o el `.premiere.json` de `audio.js` decía «vino vacía» sobre 10.726 palabras. Se corre con las
     * tres formas, y con la MISMA transcripción en dos formatos —el `.premiere.json` que deja `audio.js` es del
     * motor que corrió, y contra el de whisper daba 100 %—, que tiene que rebotar.
     */
    const tmpC = fs.mkdtempSync(path.join(os.tmpdir(), "cotejar-"));
    try {
      const pal = [["hola", 0.5], ["qué", 0.9], ["tal", 1.2], ["mírame", 1.6], ["bien", 2.1]];
      const wJ = { motor: "whisper", palabras: pal.map(([t, d]) => ({ texto: t, desde: d, dura: 0.2 })) };
      const otras = [["hola", 0.52], ["que", 0.91], ["tal", 1.25], ["mirame", 1.62], ["vos", 2.0], ["bien", 2.2]];
      const formas = {
        "respuesta del verbo": { segmentos: [{ texto: otras.map((x) => x[0]).join(" "), desdeFuente: 0.5 }] },
        ".audio.json de premiere": { motor: "premiere", palabras: otras.map(([t, d]) => ({ texto: t, desde: d, dura: 0.2 })) },
        ".premiere.json": { segments: [{ start: 0.52, words: otras.map(([t, d]) => ({ text: t, start: d })) }] },
      };
      const corre = (aj) => {
        const fw = path.join(tmpC, "w.json"), fa = path.join(tmpC, "a.json");
        fs.writeFileSync(fw, JSON.stringify(wJ)); fs.writeFileSync(fa, JSON.stringify(aj));
        return require("child_process").spawnSync(process.execPath, [f, "--whisper", fw, "--adobe", fa], { encoding: "utf8", timeout: 30000 });
      };
      const malos = [];
      for (const [q, aj] of Object.entries(formas)) {
        const r = corre(aj);
        if (r.status !== 0 || !/Premiere 6 palabras · Whisper 5 · coinciden 5/.test(r.stdout)) malos.push(`${q}: ${(r.stderr || r.stdout).trim().split("\n")[0]}`);
      }
      const misma = corre({ segments: [{ start: 0.5, words: pal.map(([t, d]) => ({ text: t, start: d })) }] });
      if (misma.status === 0 || !/MISMA/.test(misma.stderr)) malos.push("la misma transcripción en dos formatos no rebota");
      /* Dos motores que coinciden en TODAS las palabras —en un clip corto pasa— no son la misma: los tiempos difieren. */
      const iguales = corre({ segments: [{ start: 0.55, words: pal.map(([t, d]) => ({ text: t, start: d + 0.05 })) }] });
      if (iguales.status !== 0 || !/coinciden 5 = 100%/.test(iguales.stdout)) malos.push("dos motores con las mismas palabras y otros tiempos rebotan");
      const mismoMotor = corre({ motor: "whisper", palabras: otras.map(([t, d]) => ({ texto: t, desde: d })) });
      if (mismoMotor.status === 0 || !/del motor "whisper"/.test(mismoMotor.stderr)) malos.push("dos del mismo motor no rebota");
      const ajeno = corre({ items: [1, 2] });
      if (ajeno.status === 0 || !/\[items\]/.test(ajeno.stderr)) malos.push("un JSON ajeno no nombra sus claves");
      if (malos.length) mal("`cotejar_transcripcion.js` no lee bien lo que produce el repo", malos.join("\n         "));
      else ok("`cotejar_transcripcion.js` lee las tres formas, y rebota la misma transcripción en dos formatos");
    } finally {
      try { fs.rmSync(tmpC, { recursive: true, force: true }); } catch (e) { /* era temporal */ }
    }
  }
}

/* ---------- el prevuelo de rutas vive en el TRANSPORTE, no en el despachador ---------- */

/*
 * `crearProyecto` con una carpeta padre inexistente NO falla: Premiere trunca la ruta y
 * crea el proyecto un nivel mas arriba, sin extension, e informa que lo creo. El chequeo
 * de disco que ya existia en `server/index.js` mira DESPUES: informa el daño.
 *
 * Y tiene que estar en `server/bridge.js`, que es el transporte: las herramientas del repo
 * llaman por ahi y saltean las herramientas MCP. Una guarda solo en el despachador no esta
 * cuando la llama un script — que es exactamente como se pago esto.
 */

titulo("El prevuelo de rutas esta en el transporte y corre ANTES de mandar");

{
  const src = fs.readFileSync(path.join(raiz, "server/bridge.js"), "utf8");
  const cuerpo = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const tabla = cuerpo.indexOf("const PREVUELO");
  const enviar = cuerpo.indexOf("async function enviar(");
  const usa = cuerpo.indexOf("PREVUELO[cmd]", enviar < 0 ? 0 : enviar);
  const carpeta = cuerpo.indexOf("asegurarCarpeta()", enviar < 0 ? 0 : enviar);
  const mira = /statSync|existsSync/.test(cuerpo.slice(tabla < 0 ? 0 : tabla, tabla < 0 ? 0 : tabla + 1400));

  if (tabla < 0) {
    mal("no existe `PREVUELO` en server/bridge.js",
      "sin el, `crearProyecto` con una carpeta inexistente crea un proyecto deforme y dice que lo creo");
  } else if (usa < 0) {
    mal("`PREVUELO` esta declarado pero `enviar` no lo consulta",
      "una tabla que nadie mira es peor que no tenerla: da sensacion de estar protegido");
  } else if (!(usa < carpeta)) {
    mal("el prevuelo corre DESPUES de tocar la carpeta de intercambio",
      "tiene que rebotar antes de mandar nada: una llamada mal formada no ejecuta ni las comprobaciones");
  } else if (!mira) {
    mal("el prevuelo no mira el DISCO",
      "el panel no puede leerlo; si esta comprobacion no lo hace, no la hace nadie antes de crear");
  } else {
    /*
     * Por REGION, no por ancho fijo. Esto miraba `slice(tabla, tabla + 400)` y se rompio al
     * agregar una entrada: `crearProyecto` quedo fuera de la ventana y el chequeo informo que
     * faltaba de la tabla estando ahi. Es el mismo defecto que la guarda que cortaba 900
     * caracteres de prosa — una guarda que mide ANCHO en vez de ALCANCE avisa de mentira en
     * cuanto el archivo crece.
     */
    const region = cuerpo.slice(tabla, enviar < 0 ? cuerpo.length : enviar);
    const faltan = ["crearProyecto", "relink", "exportar", "importar"].filter((k) => !new RegExp("\\b" + k + "\\s*:").test(region));
    if (faltan.length) {
      mal("faltan entradas en la tabla del prevuelo: " + faltan.join(", "),
        "cada una comprueba en el DISCO algo que el panel no puede ver");
    } else {
      ok("el prevuelo mira el disco y corre antes de mandar el comando", "crearProyecto, relink, exportar, importar");
    }
  }

  /*
   * Y `exportar` a una carpeta que NO EXISTE rebota (2026-10-22): con `ya` Premiere contestaba "Invalid
   * parameter" y se leyo como la «ñ» del nombre; con `ame` el verbo decia "encolado" y Media Encoder no
   * escribia nada. Se prueba LLAMANDO a la entrada de la tabla, no a `enviar`: si la guarda se rompe,
   * `enviar` le mandaria un export de verdad al Premiere que este abierto.
   */
  let PV = null;
  try { PV = require(path.join(raiz, "server/bridge.js")).PREVUELO; } catch (e) { PV = null; }
  if (!PV || typeof PV.exportar !== "function") {
    mal("`server/bridge.js` no expone `PREVUELO.exportar`", "sin eso no se puede probar que rebote");
  } else {
    const tmpE = fs.mkdtempSync(path.join(os.tmpdir(), "prevuelo-exportar-"));
    try {
      const archivo = path.join(tmpE, "soy-un-archivo.txt");
      fs.writeFileSync(archivo, "x");
      const casos = [
        ["carpeta inexistente", path.join(tmpE, "no-existe", "corte.mp4"), true],
        ["carpeta que existe", path.join(tmpE, "corte.mp4"), false],
        ["con «ñ» en el nombre", path.join(tmpE, "Señal corte.mp4"), false],
        ["un ARCHIVO en el lugar de la carpeta", path.join(archivo, "corte.mp4"), true],
      ];
      const malos = casos.filter(([, salida, rebota]) => {
        const r = PV.exportar({ salida, modo: "ya", preset: "/x.epr" });
        return rebota ? !(typeof r === "string" && /NO EXISTE/.test(r)) : r !== null;
      }).map(([q]) => q);
      if (malos.length) mal("el prevuelo de `exportar` se equivoca con: " + malos.join(", "),
        "con la carpeta que falta Premiere dice \"Invalid parameter\" y Media Encoder no escribe nada");
      else ok("`exportar` rebota una carpeta de salida que no existe, y deja pasar una que existe, también con «ñ»");
    } finally {
      try { fs.rmSync(tmpE, { recursive: true, force: true }); } catch (e) { /* era temporal */ }
    }
  }

  /*
   * Y `importar` no manda un archivo que se esta ESCRIBIENDO (2026-10-19): uno a medias saco el modal «File
   * Import Failure» y trabo el panel. La fecha SOLA no alcanza —medido el 2026-10-22, ffmpeg paso 7 s sin
   * tocar un .mov que seguia escribiendo—, asi que tambien rebota uno QUIETO que un proceso tiene abierto
   * para escribir. Aca el que lo tiene abierto es este mismo test. Y no rebota uno quieto y cerrado, uno
   * abierto solo para leer ni uno que no existe: eso seria rechazar uso correcto.
   */
  if (!PV || typeof PV.importar !== "function") {
    mal("`server/bridge.js` no expone `PREVUELO.importar`", "sin eso no se puede probar que rebote");
  } else {
    const tmpI = fs.mkdtempSync(path.join(os.tmpdir(), "prevuelo-importar-"));
    const fds = [];
    try {
      /* `.bin`, fuera de la lista de ffprobe: estos casos miden la fecha y `lsof`, y un .mov de un byte esta roto */
      const f = path.join(tmpI, "clip.bin"), viejo = (Date.now() - 60000) / 1000;
      fs.writeFileSync(f, "x");
      const malos = [];
      if (typeof PV.importar({ archivos: [f] }) !== "string") malos.push("uno recien escrito pasa");
      fs.utimesSync(f, viejo, viejo);
      if (PV.importar({ archivos: f }) !== null) malos.push("uno quieto y cerrado rebota");
      fds.push(fs.openSync(f, "r"));
      if (PV.importar({ archivos: [f] }) !== null) malos.push("uno abierto solo para leer rebota");
      fds.push(fs.openSync(f, "a"));
      fs.utimesSync(f, viejo, viejo);
      const r = PV.importar({ archivos: [f, path.join(tmpI, "no-existe.mov")] });
      if (!(typeof r === "string" && /abierto para escribir/.test(r))) malos.push("uno QUIETO pero abierto para escribir pasa");
      if (PV.importar({ archivos: [path.join(tmpI, "no-existe.mov")] }) !== null) malos.push("uno que no existe rebota");
      /* Sin `lsof` que correr no se rebota: no poder mirar no autoriza a rechazar el import. */
      const { escritoresDe } = require(path.join(raiz, "server/bridge.js"));
      if (typeof escritoresDe !== "function") malos.push("`escritoresDe` no esta exportada");
      else if (escritoresDe([f], path.join(tmpI, "no-hay-lsof")).length) malos.push("sin `lsof` inventa un escritor");
      /* Uno ROTO ya cerrado saca el mismo modal (medido el 2026-10-22): rebota si ffprobe no lo abre, pero solo
         en .mov, .mp4 y .wav, y sin ffprobe no se rebota. Fuera de la lista —BRAW, MXF— no se mira. */
      const sano = path.join(tmpI, "sano.mov"), roto = path.join(tmpI, "roto.MOV");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=1", "-pix_fmt", "yuv420p", sano, "-y"],
        { stdio: "pipe" });
      fs.writeFileSync(roto, fs.readFileSync(sano).subarray(0, 4000));
      const ajenos = ["clip.braw", "clip.mxf"].map((n) => path.join(tmpI, n));
      for (const a of ajenos) fs.writeFileSync(a, "basura");
      for (const x of [sano, roto, ...ajenos]) fs.utimesSync(x, viejo, viejo);
      const { noSeAbre } = require(path.join(raiz, "server/bridge.js"));
      if (PV.importar({ archivos: [sano] }) !== null) malos.push("un .mov sano rebota");
      const rr = PV.importar({ archivos: [sano, roto] });
      if (!(typeof rr === "string" && /ffprobe no puede abrir/.test(rr) && rr.includes(roto))) malos.push("un .MOV roto ya cerrado pasa");
      for (const a of ajenos) if (PV.importar({ archivos: [a] }) !== null) malos.push(`un ${path.extname(a)} que ffprobe no lee rebota`);
      if (typeof noSeAbre !== "function") malos.push("`noSeAbre` no esta exportada");
      else if (noSeAbre(roto, path.join(tmpI, "no-hay-ffprobe")) !== null) malos.push("sin ffprobe inventa un roto");
      if (malos.length) mal("el prevuelo de `importar` se equivoca: " + malos.join(", "),
        "un archivo a medio escribir saca un modal que traba el panel; y rebotar uno sano es rechazar uso correcto");
      else ok("`importar` rebota un archivo recién escrito, abierto para escribir o roto, y deja pasar uno sano, quieto y cerrado");
    } finally {
      for (const fd of fds) { try { fs.closeSync(fd); } catch (e) { /* ya cerrado */ } }
      try { fs.rmSync(tmpI, { recursive: true, force: true }); } catch (e) { /* era temporal */ }
    }
  }
}

/* ---------- fusionar transcripciones: las costuras quedan a la vista ---------- */

/*
 * `fusionar_transcripcion.js` combina Whisper con la transcripcion nativa. Tres cosas lo
 * sostienen y las tres rompen en silencio:
 *
 *   1. Las palabras traidas de Premiere tienen que viajar con `tiempoExacto: false`.
 *      Premiere da tiempos POR SEGMENTO y este repo CORTA sobre tiempos de palabra: una
 *      palabra con el tiempo de su segmento es un corte mal puesto esperando, y nada lo
 *      avisaria despues.
 *   2. Un conflicto tiene que guardar la ALTERNATIVA. Quedarse con una y tirar la otra es
 *      elegir sin haber escuchado, que es lo que estas dos herramientas existen para
 *      evitar.
 *   3. La salida tiene que decir que es un BORRADOR. Un JSON que se ve igual que una
 *      transcripcion verificada se usa como si lo fuera.
 */

titulo("Fusionar transcripciones: marca el origen, el tiempo y que es un borrador");

{
  const f = path.join(raiz, "herramientas/fusionar_transcripcion.js");
  if (!fs.existsSync(f)) {
    mal("falta herramientas/fusionar_transcripcion.js");
  } else {
    /* Sin comentarios Y SIN STRINGS. La primera version solo sacaba comentarios y
       matcheaba el texto de la `advertencia`, que menciona `tiempoExacto: false` como
       prosa: la mutacion que ponia `true` en las palabras de Premiere pasaba igual. Es la
       guarda ciega de CLAUDE.md con un disfraz nuevo — no un comentario, un LITERAL. */
    const cuerpo = fs.readFileSync(f, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "")
      .replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'(?:[^'\\]|\\.)*'/g, "''");
    /* Y se mira DENTRO de cada funcion, no en todo el archivo: lo que importa es que las
       palabras de Premiere salgan con el tiempo marcado como aproximado. */
    const fnP = (cuerpo.match(/function palabrasPremiere\([\s\S]*?\n\}/) || [""])[0];
    const fnW = (cuerpo.match(/function palabrasWhisper\([\s\S]*?\n\}/) || [""])[0];
    const marcaTiempo = /tiempoExacto:\s*false/.test(fnP);
    const baseWhisper = /tiempoExacto:\s*true/.test(fnW);
    const alternativa = /alternativa:/.test(cuerpo);
    const crudo = fs.readFileSync(f, "utf8");
    const avisa = /advertencia:/.test(crudo) && /BORRADOR/.test(crudo);
    if (!marcaTiempo || !baseWhisper) {
      mal("la fusion no distingue el tiempo EXACTO del aproximado",
        "las palabras de Premiere llevan el tiempo de su SEGMENTO; cortar sobre ellas pone el\n         " +
        "corte donde no va, y nada lo avisa despues");
    } else if (!alternativa) {
      mal("un conflicto no guarda la alternativa",
        "quedarse con una version y tirar la otra es elegir sin escuchar");
    } else if (!avisa) {
      mal("la salida no dice que es un BORRADOR",
        "un JSON que se ve igual que una transcripcion verificada se usa como si lo fuera");
    } else {
      ok("marca origen y exactitud del tiempo, guarda la alternativa y avisa que es borrador");
    }

    /*
     * Y LEE LO QUE EL REPO PRODUCE (2026-10-24, S01E02): leía sólo la respuesta del verbo, y con el `.audio.json` o el
     * `.premiere.json` de `audio.js` la parte de Premiere salía VACÍA sin aviso: el "borrador" era Whisper solo. Se
     * corre con las tres formas, con una vacía, y con la misma transcripción en dos formatos.
     */
    const tmpF = fs.mkdtempSync(path.join(os.tmpdir(), "fusionar-"));
    try {
      const pal = [["hola", 0.5], ["que", 0.9], ["tal", 1.2], ["bien", 2.1]];
      const wJ = { motor: "whisper", palabras: pal.map(([t, d]) => ({ texto: t, desde: d, hasta: d + 0.2 })) };
      const otras = [["hola", 0.52], ["que", 0.91], ["tal", 1.25], ["vos", 1.7], ["bien", 2.2]];
      const formas = {
        "respuesta del verbo": { segmentos: [{ texto: otras.map((x) => x[0]).join(" "), desdeFuente: 0.5, hastaFuente: 2.4 }] },
        ".audio.json de premiere": { motor: "premiere", palabras: otras.map(([t, d]) => ({ texto: t, desde: d, dura: 0.2 })) },
        ".premiere.json": { segments: [{ start: 0.52, words: otras.map(([t, d]) => ({ text: t, start: d, duration: 0.2 })) }] },
      };
      const corre = (pj) => {
        const fw = path.join(tmpF, "w.json"), fp = path.join(tmpF, "p.json");
        fs.writeFileSync(fw, JSON.stringify(wJ)); fs.writeFileSync(fp, JSON.stringify(pj));
        return require("child_process").spawnSync(process.execPath, [f, "--whisper", fw, "--premiere", fp, "--salida", path.join(tmpF, "s.json")],
          { encoding: "utf8", timeout: 30000 });
      };
      const malos = [];
      for (const [q, pj] of Object.entries(formas)) {
        const r = corre(pj);
        if (r.status !== 0 || !/5 palabras · 4 las dicen LOS DOS · 1 sólo Premiere/.test(r.stdout)) { malos.push(`${q}: ${(r.stderr || r.stdout).trim().split("\n")[0]}`); continue; }
        /* Y lo de Premiere sale como tiempo APROXIMADO en las tres formas, no sólo en la del verbo. */
        const sal = JSON.parse(fs.readFileSync(path.join(tmpF, "s.json"), "utf8"));
        if (sal.palabras.some((x) => x.fuente === "premiere" && x.tiempoExacto !== false)) malos.push(`${q}: una palabra de Premiere sale con tiempo exacto`);
      }
      const vacia = corre({ items: [] });
      if (vacia.status === 0 || !/\[items\]/.test(vacia.stderr)) malos.push("una de Premiere ilegible no rebota nombrando sus claves");
      const misma = corre({ segments: [{ start: 0.5, words: pal.map(([t, d]) => ({ text: t, start: d })) }] });
      if (misma.status === 0 || !/MISMA/.test(misma.stderr)) malos.push("la misma transcripción en dos formatos no rebota");
      const otrosTiempos = corre({ segments: [{ start: 0.55, words: pal.map(([t, d]) => ({ text: t, start: d + 0.05 })) }] });
      if (otrosTiempos.status !== 0) malos.push("dos motores con las mismas palabras y otros tiempos rebotan");
      const mismoMotor = corre({ motor: "whisper", palabras: otras.map(([t, d]) => ({ texto: t, desde: d })) });
      if (mismoMotor.status === 0 || !/del motor "whisper"/.test(mismoMotor.stderr)) malos.push("dos del mismo motor no rebota");
      if (malos.length) mal("`fusionar_transcripcion.js` no lee bien lo que produce el repo", malos.join("\n         "));
      else ok("`fusionar_transcripcion.js` lee las tres formas, y rebota una ilegible o la misma transcripción en dos formatos");
    } finally {
      try { fs.rmSync(tmpF, { recursive: true, force: true }); } catch (e) { /* era temporal */ }
    }
  }
}

/* ---------- `sinDialogos` no puede ser el default, y tiene que decirlo ---------- */

/*
 * `abrirProyecto` puede apagar el modal de medios faltantes —el que BLOQUEA el Cmd+Q y por
 * lo tanto rompe `recargar.js --reiniciar`— pero eso NO puede ser el comportamiento por
 * defecto: suprimir un aviso de medios faltantes tambien lo esconde de alguien que
 * necesitaba verlo.
 *
 * Y si se apago, el RESUMEN tiene que decirlo. Un proyecto que abrio callando que le
 * faltan medios, sin dejar rastro en lo unico que se lee, es peor que el modal.
 */

titulo("Abrir sin diálogos: se pide, no es el default, y queda dicho en el resumen");

{
  const m = srcComandos.match(/async function abrirProyecto\([\s\S]*?\n\}/);
  if (!m) {
    mal("no se encontro `abrirProyecto`");
  } else {
    const cuerpo = m[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    /* POR POSICION, no por presencia: `params.sinDialogos === true` aparece TAMBIEN en la
       linea del resumen, asi que buscarlo en todo el cuerpo matchea aunque la condicion
       que gatea la construccion se haya sacado. Verificado: la mutacion que ponia
       `if (true)` pasaba igual. Quinta vez que una guarda matchea otro uso del mismo
       token en este repo. */
    const iOpts = cuerpo.indexOf("new ppro.OpenProjectOptions()");
    const ventana = iOpts < 0 ? "" : cuerpo.slice(Math.max(0, iOpts - 220), iOpts);
    const condicionado = /params\.sinDialogos\s*===\s*true/.test(ventana);
    const construye = iOpts >= 0;
    const apaga = /setShowLocateFileDialog/.test(cuerpo);
    const enResumen = /sinDialogos === true \?[^\n]*di[aá]logos/.test(cuerpo) ||
                      /di[aá]logos:\s*\$\{estadoOpciones\}/.test(cuerpo);
    const respaldo = /open\(ruta\) SIN opciones|\["open\(ruta\)"/.test(cuerpo);
    if (!construye || !apaga) {
      mal("`abrirProyecto` no puede apagar el diálogo de medios faltantes",
        "es el modal que bloquea el Cmd+Q y cuelga el reinicio automatico 60s");
    } else if (!condicionado) {
      mal("los diálogos se apagan SIEMPRE, no sólo cuando se piden",
        "suprimir el aviso de medios faltantes por defecto lo esconde de quien necesitaba verlo");
    } else if (!enResumen) {
      mal("no dice en el RESUMEN que apagó los diálogos",
        "un proyecto que abrio callando que le faltan medios, sin rastro en lo unico que se lee,\n         " +
        "es peor que el modal");
    } else if (!respaldo) {
      mal("no queda una forma sin opciones como respaldo",
        "si `OpenProjectOptions` cambia o falla, tiene que poder abrir igual");
    } else {
      ok("se pide con `sinDialogos`, no es el default, y el resumen lo informa");
    }
  }
}

/*
 * EL ESTADO DE SALIDA DE LA PISTA, en `clips` y en `revisar` (2026-09-11)
 *
 * El ojito de una pista era un modo de fallo silencioso COMPLETO: `clips` listaba los
 * clips en su lugar, `revisar` contestaba "sin problemas", el colocador informaba
 * "6 de 6 colocados y verificados", y el render salia NEGRO. Ningun verbo leia el dato.
 *
 * Las cuatro propiedades se chequean POR POSICION y sobre el cuerpo SIN COMENTARIOS,
 * porque este repo ya tuvo cinco guardas ciegas que matchearon un token en un comentario,
 * en la prosa de un mensaje, en un literal de string y en otro uso legitimo del mismo
 * identificador.
 */

titulo("El estado de salida de la pista se lee, y aparece donde se lee");

{
  const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const cuerpoDe = (nombre) => {
    const m = srcComandos.match(new RegExp("async function " + nombre + "\\([\\s\\S]*?\\n\\}"));
    return m ? limpiar(m[0]) : null;
  };

  const helper = cuerpoDe("estadoDeSalida");
  const cClips = cuerpoDe("clips");
  const cRevisar = cuerpoDe("revisar");

  if (!helper) {
    mal("no existe el helper `estadoDeSalida`",
      "sin el, cada verbo lee el estado por su cuenta y los dos caminos se separan —\n         " +
      "que es exactamente lo que `clips` ya pago con sus dos bucles de video y audio");
  } else if (/catch[\s\S]*?return\s+false/.test(helper)) {
    mal("`estadoDeSalida` devuelve FALSE cuando la lectura falla",
      "false significa «la pista se ve», asi que una lectura fallada se informaria como\n         " +
      "pista sana. Ese es el lado que ya costo un cuadro negro entregado: si no se pudo\n         " +
      "leer, hay que DECIRLO, no asumir el caso bueno.");
  } else if (!/\bisMuted\s*\(/.test(helper)) {
    mal("`estadoDeSalida` no llama a `isMuted()`",
      "es el unico metodo medido que contesta esto: setMute(true) dejo el cuadro en media 0,00");
  } else {
    ok("`estadoDeSalida` lee `isMuted` y NO asume que la pista se ve si la lectura falla");
  }

  /* Una lectura por PISTA, no por clip: la regla de este repo para los verbos que barren
     una pista es preguntarse cuantas llamadas a la API se agregan POR CLIP. */
  if (!cClips) {
    mal("no se encontro el cuerpo de `clips`");
  } else {
    const lectura = cClips.search(/await\s+estadoDeSalida\s*\(/);
    const bucleClips = cClips.search(/for\s*\(\s*let\s+i\s*=\s*0;\s*i\s*<\s*items\.length/);
    if (lectura < 0) {
      mal("`clips` no lee el estado de salida de la pista",
        "vuelve a ser posible listar 6 clips en su lugar sobre una pista que no saca imagen");
    } else if (bucleClips < 0) {
      mal("`clips` ya no recorre los items con un for indexado",
        "la guarda ubica la lectura respecto de ese bucle; si cambio la forma, hay que reescribirla");
    } else if (!(lectura < bucleClips)) {
      mal("`clips` lee el estado de salida DENTRO del bucle de clips",
        "seria una llamada por CLIP en vez de una por PISTA. En una pista de 216 clips eso son\n         " +
        "216 lecturas donde alcanza con 1, y este repo tiene tres crashes por lecturas en volumen.");
    } else {
      /* Y que el aviso este en el RESUMEN: un dato que esta en la respuesta y no en el
         resumen es un dato que no esta. Se mira el tramo del resumen, no todo el verbo. */
      const i0 = cClips.indexOf("resumen:");
      const i1 = cClips.indexOf("clips: salida");
      const tramo = i0 >= 0 && i1 > i0 ? cClips.slice(i0, i1) : "";
      if (!/apagadas/.test(tramo)) {
        mal("`clips` lee el estado de salida pero NO lo pone en el resumen",
          "el resumen es lo unico que se lee. El dato quedaria en la respuesta, invisible,\n         " +
          "que es como si no estuviera.");
      } else {
        ok("`clips` lee el estado UNA vez por pista y lo avisa en el resumen");
      }
    }
  }

  if (!cRevisar) {
    mal("no se encontro el cuerpo de `revisar`");
  } else if (!/apagadas\.push\s*\(\s*avisoDeSalida\s*\(/.test(cRevisar)) {
    mal("`revisar` no registra las pistas sin salida",
      "`revisar` es el chequeo de AFUERA y este es el caso que lo hacia contestar\n         " +
      "«sin problemas» sobre un render negro");
  } else if (!/if\s*\(\s*apagadas\.length\s*\)\s*partes\.push\s*\(/.test(cRevisar)) {
    mal("las pistas sin salida de `revisar` no entran en `partes`",
      "`partes` es lo unico que impide que el resumen diga «sin problemas». Registrar el\n         " +
      "hallazgo y no meterlo ahi deja el verbo informando que esta todo bien.");
  } else {
    ok("`revisar` cuenta las pistas sin salida y eso impide el «sin problemas»");
  }
}

/*
 * EL CARTEL DE GUARDAR BLOQUEA EL Cmd+Q (2026-09-11)
 *
 * `guardar` guarda el proyecto con FOCO. Con dos abiertos, el otro saca su propio cartel de
 * "guardar antes de cerrar" al recibir el Cmd+Q, y ese cartel traba el quit: la herramienta
 * espera 45s y despues informa que el macro no anduvo. Es la CUARTA causa distinta de ese
 * mismo informe equivocado, despues de la sesion remota, el macro equivocado y la ventana.
 */

titulo("Antes de cerrar Premiere se guardan TODOS los proyectos, no solo el del foco");

{
  const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const rec = limpiar(fs.readFileSync(path.join(raiz, "herramientas", "recargar.js"), "utf8"));
  const m = rec.match(/async function reiniciarPremiere\(\)[\s\S]*?\n\}/);
  const cuerpo = m ? m[0] : null;

  if (!cuerpo) {
    mal("no se encontro `reiniciarPremiere` en recargar.js");
  } else {
    const todos = cuerpo.search(/enviar\(\s*"proyectosAbiertos"/);
    const macro = cuerpo.search(/MACRO_CERRAR/);
    const huerfano = /enviar\(\s*"cerrarProyecto"[\s\S]{0,120}descartar:\s*true/.test(cuerpo);
    const cierra = cuerpo.search(/enviar\(\s*"cerrarProyecto"/);
    const guarda = cuerpo.search(/enviar\(\s*"proyectosAbiertos",\s*\{\s*guardar:/);
    if (todos < 0) {
      mal("`reiniciarPremiere` no guarda todos los proyectos abiertos",
        "guarda solo el del foco, y el cartel del OTRO traba el Cmd+Q. Medido el 2026-09-11.");
    } else if (macro < 0) {
      mal("`reiniciarPremiere` ya no dispara MACRO_CERRAR",
        "la guarda ubica el guardado respecto del macro; si cambio la forma, hay que reescribirla");
    } else if (!(todos < macro)) {
      mal("se guardan los proyectos DESPUES de disparar el macro",
        "para cuando se guardan, el cartel ya salio y el quit ya esta trabado. En " + todos +
        " contra el macro en " + macro + ".");
    } else if (!huerfano) {
      mal("no se cierran los proyectos sin archivo en disco",
        "un proyecto huerfano NO SE PUEDE guardar, asi que va a sacar el cartel igual.\n         " +
        "Hay que cerrarlo descartando, que es el unico camino que no traba el quit.");
    } else if (!(cierra >= 0 && guarda >= 0 && cierra < guarda)) {
      /*
       * EL ORDEN, que es donde estuvo el bug del propio arreglo. La primera version pedia
       * "guarda todos" y DESPUES cerraba los huerfanos — pero una ruta cuyo archivo fue
       * borrado sigue siendo una ruta, asi que el huerfano entraba en el guardado y Premiere
       * abria "Project Modified". El arreglo produjo el modal que existia para evitar.
       */
      mal("se pide guardar ANTES de cerrar los huerfanos",
        "un huerfano conserva su RUTA, asi que entra en el guardado y Premiere abre\n         " +
        "\"Project Modified\" — el modal que todo esto existe para evitar. Medido el 2026-09-11.\n         " +
        "cierre en " + cierra + ", guardado en " + guarda + ".");
    } else {
      ok("cierra los huerfanos, DESPUES guarda, y todo ANTES del macro");
    }
  }
}

titulo("`cerrarProyecto` no descarta trabajo por comodidad");

{
  const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const m = srcComandos.match(/async function cerrarProyecto\([\s\S]*?\n\}/);
  const cuerpo = m ? limpiar(m[0]) : null;

  const pab = srcComandos.match(/async function proyectosAbiertos\([\s\S]*?\n\}/);
  if (!pab) {
    mal("no existe el verbo `proyectosAbiertos`");
  } else if (/params\.guardar\s*===\s*true/.test(pab[0])) {
    mal("`proyectosAbiertos` acepta `guardar: true` y decide solo a quien guardar",
      "el panel NO VE EL DISCO, asi que no puede distinguir una ruta viva de una cuyo archivo\n         " +
      "fue borrado — y guardar en la segunda abre \"Project Modified\". `guardar` tiene que ser\n         " +
      "la LISTA DE RUTAS que arma el servidor, que si ve el disco.");
  } else if (!/Array\.isArray\(params\.guardar\)/.test(pab[0])) {
    mal("`proyectosAbiertos` no recibe la lista de rutas a guardar",
      "quien puede guardarse lo decide el que ve el disco");
  } else {
    ok("`proyectosAbiertos` guarda solo las rutas que le nombran, no las que el cree vivas");
  }

  if (!cuerpo) {
    mal("no existe el verbo `cerrarProyecto`");
  } else if (/params\.proyecto\b/.test(cuerpo)) {
    mal("`cerrarProyecto` lee `params.proyecto`",
      "`proyecto` es la GUARDA del despachador: exige que el proyecto CON FOCO sea ese, asi que\n         " +
      "cerrar uno que no tiene foco —el caso que traba el Cmd+Q— rebotaria. Va `cual`.");
  } else if (!/abiertos\.length\s*<=\s*1/.test(cuerpo)) {
    mal("`cerrarProyecto` puede cerrar el ULTIMO proyecto abierto",
      "dejaria Premiere sin ninguno y todos los verbos que piden proyecto empezarian a fallar");
  } else if (!/params\.descartar\s*!==\s*true[\s\S]{0,200}\.save\(\)/.test(cuerpo)) {
    mal("`cerrarProyecto` no guarda antes de cerrar",
      "`setPromptIfDirty(false)` DESCARTA los cambios en silencio, medido. Guardar tiene que ser\n         " +
      "el default y descartar hay que pedirlo: perder trabajo para que no se trabe una\n         " +
      "automatizacion es el intercambio equivocado.");
  } else if (!/getProjectViewIds\(\)[\s\S]{0,600}indexOf\(nombre\)\s*===\s*-1/.test(cuerpo)) {
    mal("`cerrarProyecto` no relee la lista para dar su veredicto",
      "que close() devuelva true no prueba que se haya cerrado: el veredicto sale del ESTADO");
  } else {
    ok("`cerrarProyecto` usa `cual`, no cierra el ultimo, guarda por defecto y relee");
  }
}

/*
 * LO QUE HACE FALTA PARA DARLE `cerrarProyecto` A UN MODELO (2026-09-24)
 *
 * Adentro de `recargar.js` el verbo es seguro: el que llama ya miro el disco y decidio a quien
 * descartar. Como herramienta MCP, dos cosas de las que el verbo no puede ocuparse:
 *
 * - `descartar` NO SE OFRECE, ni en el schema ni en la llamada. Cuando no puede guardar, el verbo
 *   contesta "pedilo con `descartar: true`", y un modelo lo lee como la solucion: en el segundo
 *   intento tira el trabajo sin guardar.
 * - EL DISCO ANTES DEL CIERRE. Con el .prproj borrado, el guardado previo abre "Project Modified"
 *   y el panel sigue latiendo. Se mira POR POSICION: el `existsSync` antes del
 *   `enviar("cerrarProyecto"`, y entre los dos un `throw` o un `return`, porque mirar y seguir
 *   igual no es mirar. Los strings se vacian antes de buscarlos: el mensaje del rechazo nombra
 *   las mismas palabras.
 */
titulo("`premiere_cerrar_proyecto` mira el disco antes de cerrar y no descarta nunca");

{
  const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const sinStrings = (t) => t.replace(/`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');
  const i0 = srcServidor.search(/registerTool\(\s*\n?\s*"premiere_cerrar_proyecto"/);
  const resto = i0 === -1 ? "" : srcServidor.slice(i0 + "registerTool(".length);
  const iSig = resto.search(/registerTool\(/);
  const bloque = i0 === -1 ? null : limpiar(iSig === -1 ? resto : resto.slice(0, iSig));

  /* Lo que hay entre la llave que abre en `desde` y la que la cierra. */
  const llaves = (t, desde) => {
    const abre = t.indexOf("{", desde);
    if (abre === -1) return null;
    for (let k = abre, n = 0; k < t.length; k++) {
      if (t[k] === "{") n++;
      else if (t[k] === "}" && --n === 0) return t.slice(abre + 1, k);
    }
    return null;
  };

  if (!bloque) {
    mal("no existe la herramienta `premiere_cerrar_proyecto`",
      "si se saco a proposito, `cerrarProyecto` vuelve a SIN_HERRAMIENTA_A_PROPOSITO con SU razon");
  } else {
    const schema = llaves(bloque, bloque.indexOf("inputSchema:"));
    const iHandler = bloque.search(/\n  async \(/);
    const handler = iHandler === -1 ? "" : bloque.slice(iHandler);
    const iCerrar = handler.search(/enviar\(\s*"cerrarProyecto"\s*,/);
    const iDisco = handler.search(/existsSync\(/);
    const tras = iCerrar === -1 ? "" : handler.slice(iCerrar).replace(/^enviar\(\s*"cerrarProyecto"\s*,\s*/, "");
    const objeto = tras.startsWith("{") ? llaves(tras, 0) : null;

    if (schema === null || !handler) {
      mal("no se pudo leer el schema o el handler de `premiere_cerrar_proyecto`",
        "la guarda lee por estructura; si cambio la forma, hay que reescribirla");
    } else if (/\bdescartar\s*:/.test(sinStrings(schema))) {
      mal("`premiere_cerrar_proyecto` ofrece `descartar`",
        "el verbo contesta \"pedilo con `descartar: true`\" cuando no puede guardar, y un modelo lo\n         " +
        "lee como la solucion: en el segundo intento tira el trabajo sin guardar. Se cierra guardando o\n         " +
        "lo cierra el editor.");
    } else if (iCerrar === -1) {
      mal("`premiere_cerrar_proyecto` no llama a `cerrarProyecto`");
    } else if (objeto === null) {
      mal("la llamada a `cerrarProyecto` no le pasa un objeto literal",
        "asi no se puede comprobar que no viaje `descartar`: escribi las claves a la vista");
    } else if (/\bdescartar\b/.test(sinStrings(objeto))) {
      mal("`premiere_cerrar_proyecto` le pasa `descartar` al verbo",
        "`close()` sin preguntar DESCARTA en silencio (medido el 2026-09-11): por la herramienta no se descarta nunca");
    } else if (iDisco === -1 || iDisco > iCerrar) {
      mal("`premiere_cerrar_proyecto` no mira el disco ANTES de pedir el cierre",
        "con el .prproj borrado, el guardado previo abre \"Project Modified\" y el panel sigue latiendo.\n         " +
        "El panel no ve el disco: lo tiene que mirar este lado, antes. " +
        (iDisco === -1 ? "No hay `existsSync`." : "El `existsSync` esta en " + iDisco + " y el cierre en " + iCerrar + "."));
    } else if (!/\b(throw|return)\b/.test(sinStrings(handler.slice(iDisco, iCerrar)))) {
      mal("`premiere_cerrar_proyecto` mira el disco y sigue igual",
        "entre el `existsSync` y el cierre no hay `throw` ni `return`: el rechazo no frena nada");
    } else {
      ok("`premiere_cerrar_proyecto` no ofrece `descartar`, no lo pasa, y mira el disco antes de cerrar");
    }
  }
}

/*
 * LA TRABA DEL REINICIO A MEDIAS (2026-09-11)
 *
 * Lo que hace peligroso al cartel de "guardar antes de cerrar" no es que trabe el Cmd+Q: es
 * que EL PANEL SIGUE LATIENDO Y CONTESTANDO con el modal arriba. Medido. Asi que desde este
 * lado no se nota nada y se sigue trabajando sobre un Premiere a medio cerrar — ese dia se
 * borro la carpeta de un proyecto que todavia estaba abierto.
 *
 * Informar no alcanza: el informe se lee y se sigue. Por eso el fallo TRABA EL TRANSPORTE.
 */

titulo("Un reinicio que no termina TRABA el transporte, no solo avisa");

{
  const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const br = limpiar(fs.readFileSync(path.join(raiz, "server", "bridge.js"), "utf8"));
  const rec = limpiar(fs.readFileSync(path.join(raiz, "herramientas", "recargar.js"), "utf8"));
  const env = br.match(/async function enviar\([\s\S]*?\n\}/);

  if (!env) {
    mal("no se encontro `enviar` en server/bridge.js");
  } else {
    const cuerpo = env[0];
    const chequeo = cuerpo.search(/leerTraba\s*\(/);
    const prevuelo = cuerpo.search(/PREVUELO\[cmd\]/);
    const carpeta = cuerpo.search(/asegurarCarpeta\s*\(/);
    if (chequeo < 0) {
      mal("el transporte no mira la traba",
        "sin eso, un Premiere a medio cerrar sigue aceptando comandos y nada lo avisa");
    } else if (prevuelo >= 0 && !(chequeo < prevuelo)) {
      mal("la traba se mira DESPUES de PREVUELO",
        "a un Premiere a medio cerrar no se le manda ni una comprobacion de parametros");
    } else if (carpeta >= 0 && !(chequeo < carpeta)) {
      mal("la traba se mira DESPUES de tocar `intercambio/`",
        "trabado quiere decir que no se escribe NADA, ni el comando ni la carpeta");
    } else {
      ok("el transporte rebota todo mientras haya traba, y lo mira primero");
    }
  }

  const fallo = rec.match(/if \(!cerro\) \{[\s\S]*?\n  \}/);
  if (!fallo) {
    mal("no se encontro la rama de cierre fallido en recargar.js");
  } else if (!/ponerTraba\s*\(/.test(fallo[0])) {
    mal("un cierre fallido NO deja la traba puesta",
      "es la rama exacta del 2026-09-11: Premiere quedo con el cartel, el panel siguio\n         " +
      "contestando, y se siguio trabajando a ciegas. Avisar no alcanzo.");
  } else if (!/sacarTraba\s*\(/.test(rec)) {
    mal("la traba no se levanta nunca sola",
      "un reinicio que SI cierra el ciclo tiene que poder levantarla, o queda trabado para siempre");
  } else if (!/--destrabar/.test(rec)) {
    mal("no hay forma explicita de levantar la traba",
      "tiene que levantarse A MANO: la traba existe justamente para que alguien MIRE la pantalla");
  } else {
    ok("el cierre fallido traba, el exitoso destraba, y hay `--destrabar` para levantarla a mano");
  }
}

/*
 * `relink` y `clonar`: los dos verbos que salieron de lo medido el 2026-09-11.
 *
 * Las propiedades que se exigen no son cosmeticas: cada una corresponde a una forma de
 * fallar que se pago midiendo estos mismos metodos.
 */

titulo("`transicion` conserva lo que costo medirla");

{
  const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const cuerpoDe = (n) => {
    const m = srcComandos.match(new RegExp("async function " + n + "\\([\\s\\S]*?\\n\\}"));
    return m ? limpiar(m[0]) : null;
  };
  const cT = cuerpoDe("transicion");

  if (!cT) {
    mal("no existe el verbo `transicion`");
  } else {
    /*
     * 1. El DEFAULT es el Cross Dissolve MODERNO. `ADBE Cross Dissolve` entra como
     *    "Cross Dissolve (Legacy)" —lo cazo el editor mirando el timeline, no una
     *    verificacion mia— y el matchName del bueno salio del XML del proyecto de prueba.
     */
    const defModerno = /params\.matchName\s*:\s*"AE\.AE_Impact_Dissolve"/.test(cT);
    /*
     * 2. Que NO toca el audio va en el RESUMEN, no solo en el comentario: `TransitionFactory`
     *    solo expone `createVideoTransition` y el clip de audio no tiene ningun metodo de
     *    transicion —medido reflejando los dos—. Un fundido de video sin crossfade es medio
     *    trabajo, y un dato que no llega al resumen es un dato que no esta.
     */
    const avisaAudio = /resumen[\s\S]{0,1200}?AUDIO NO se toca/.test(cT);
    /*
     * 3. TODO adentro de UN `lockedAccess` y sin un solo `await`: creado afuera, el objeto de
     *    transicion se invalida y tira "The script object is no longer valid".
     */
    // La sangría es de 6 desde el 2026-12-02: el bloque vive dentro de `intentar`, que el reintento llama otra vez.
    const lock = cT.match(/lockedAccess\(\(\)\s*=>\s*\{[\s\S]*?\n\s{4,6}\}\);/);
    const lockLimpio = lock ? !/\bawait\b/.test(lock[0]) : false;

    if (!defModerno) {
      mal("`transicion` ya no tiene de default el Cross Dissolve moderno",
        "`ADBE Cross Dissolve` entra como «Cross Dissolve (Legacy)», que NO es el que Premiere\n         " +
        "pone con Cmd+D. El bueno es `AE.AE_Impact_Dissolve`, leido del XML del proyecto de prueba");
    } else if (!avisaAudio) {
      mal("`transicion` no avisa en el RESUMEN que el audio queda sin tocar",
        "la API no tiene transiciones de audio, asi que el crossfade se hace a mano: si el verbo\n         " +
        "no lo dice, se entrega un fundido a medias sin que nadie se entere");
    } else if (!lock) {
      mal("`transicion` ya no crea y ejecuta adentro de un `lockedAccess`");
    } else if (!lockLimpio) {
      mal("`transicion` tiene un `await` adentro del `lockedAccess`",
        "el objeto de transicion se invalida entre crearlo y usarlo: tira\n         " +
        '"The script object is no longer valid". Es la misma leccion que costo `createBinAction`');
    } else {
      ok("`transicion` usa el dissolve moderno, avisa que el audio no se toca, y crea y ejecuta dentro del lock");
    }
  }
}

titulo("`cortar` dice CUANTO movio el corte, y no usa variables de otro verbo");

{
  const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const cuerpoDe = (n) => {
    const m = srcComandos.match(new RegExp("async function " + n + "\\([\\s\\S]*?\\n\\}"));
    return m ? limpiar(m[0]) : null;
  };
  const cCortar = cuerpoDe("cortar");

  if (!cCortar) {
    mal("no existe el verbo `cortar`");
  } else {
    /*
     * El 2026-09-19 esta linea decia `dichos`, que es una variable de `editarMarcador`.
     * En `cortar` no existe, asi que el verbo CORTABA, reponia el Motion y limpiaba los
     * in/out, y recien entonces tiraba ReferenceError armando el mensaje. Quien lo
     * llamaba veia un error y concluia que no habia pasado nada: un FALSO NEGATIVO sobre
     * un corte que SI ocurrio, que es lo que hace que alguien reintente y corte dos veces.
     * Se encontro usandolo, no leyendolo.
     */
    const declara = /\blet\s+cuantizado\b/.test(cCortar);
    const enElResumen = /resumen[\s\S]{0,4000}?\$\{cuantizado\}/.test(cCortar);
    const ajena = /\bdichos\b/.test(cCortar);

    if (!declara) {
      mal("`cortar` ya no declara `cuantizado`",
        "es el dato de CUANTO se movio el corte para caer en cuadro");
    } else if (ajena) {
      mal("`cortar` usa `dichos`, que es de `editarMarcador`",
        "aca no existe: el verbo corta y DESPUES tira ReferenceError armando el resumen,\n         " +
        "asi que informa un fallo sobre un corte que si ocurrio. Si alguien reintenta, corta dos veces");
    } else if (!enElResumen) {
      mal("`cortar` calcula `cuantizado` y no lo pone en el RESUMEN",
        "un dato que esta en la respuesta y no en el resumen es un dato que no esta:\n         " +
        "el corte se movio al cuadro y nadie se entera");
    } else {
      ok("`cortar` declara `cuantizado`, lo pone en el resumen y no toca variables de otro verbo");
    }
  }
}

titulo("`relink` y `clonar` conservan lo que costo medirlos");

{
  const limpiar = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const cuerpoDe = (n) => {
    const m = srcComandos.match(new RegExp("async function " + n + "\\([\\s\\S]*?\\n\\}"));
    return m ? limpiar(m[0]) : null;
  };
  const cRelink = cuerpoDe("relink");
  const cClonar = cuerpoDe("clonar");

  if (!cRelink) {
    mal("no existe el verbo `relink`");
  } else if (!/ClipProjectItem\.cast\s*\(/.test(cRelink)) {
    mal("`relink` no castea a ClipProjectItem",
      "`buscarMedio` devuelve un ProjectItem y estos metodos viven en ClipProjectItem: sin el\n         " +
      "cast contestan \"is not a function\", que se lee como que la API no los tiene");
  } else if (!/isOffline\s*\(\)[\s\S]*isOffline\s*\(\)/.test(cRelink) && !/const antes[\s\S]*const despues/.test(cRelink)) {
    mal("`relink` no relee el estado despues de escribir",
      "el veredicto sale de releer la ruta y el offline, no de que changeMediaFilePath no tire");
  } else if (!/Cmd\+Z/.test(cRelink)) {
    mal("`relink` no avisa que NO hay Cmd+Z",
      "no pasa por executeTransaction. Quien lo use tiene que saber que se desanda repuntando\n         " +
      "a la ruta anterior, y por eso el verbo la informa");
  } else {
    ok("`relink` castea, relee el estado y avisa que no hay deshacer");
  }

  if (!cClonar) {
    mal("no existe el verbo `clonar`");
  } else if (!/destIdx\s*-\s*origenIdx/.test(cClonar) || !/segDestino\s*\*\s*TICKS_POR_SEGUNDO\)\s*-\s*inicioExacto/.test(cClonar)) {
    /*
     * LA PROPIEDAD QUE IMPORTA. `createCloneTrackItemAction` toma OFFSETS relativos al clip
     * origen, no posiciones: pedir "tick 40" sobre un clip que arranca en 2,52 deja el clon
     * en 42,52, y el argumento de pista se SUMA al indice de origen. Exponer eso crudo es
     * garantizar que el proximo que lo use ponga el clon en otro lado — paso midiendolo, y
     * ademas hizo que tres clones que SI habian entrado se informaran como fallados.
     */
    mal("`clonar` no traduce el destino ABSOLUTO a los offsets que la API espera",
      "la API toma offsets relativos al clip origen. Si el verbo pasa el destino tal cual,\n         " +
      "el clon cae en otra pista y otro tiempo, y el que llama no tiene como sospecharlo.");
  } else if (!/getTimebase\s*\(/.test(cClonar)) {
    mal("`clonar` no cuantiza al cuadro",
      "la API acepta sub-frame; un clip entre frames deja huecos de medio cuadro que `revisar`\n         " +
      "informa y que nadie pidio. Es el defecto que `marcar` ya pago con 121 de 139 marcadores.");
  } else if (!/getTrackItems[\s\S]*clipDelMedio\(\s*lista\s*,\s*segDestino\s*,\s*medioOrigen/.test(cClonar)) {
    /* Por tiempo Y por medio (auditoría 2026-10-17, `relectura#2`): por tiempo solo, un clip ajeno que
       arrancaba en ese segundo pasaba por el clon, y el verbo contestaba CLONADO sin haber clonado. */
    mal("`clonar` no busca el clon releyendo la pista destino, por tiempo y por medio",
      "`executeTransaction` devolvio true sobre clones que no entraron, y contar la pista\n         " +
      "equivocada informo \"NO CLONO\" sobre tres que si. El veredicto es encontrar el clip, y del medio.");
  } else if (!/pasó de \$\{cuantasV\} a \$\{cuantasDespues\} pistas/.test(cClonar)) {
    mal("`clonar` no avisa cuando CREA pistas de video",
      "clonar las crea —la secuencia de prueba paso de 6 a 8— y no hay API para borrarlas.\n         " +
      "Que aparezcan sin aviso es dejarle al usuario un cambio que no puede deshacer.");
  } else {
    ok("`clonar` traduce a offsets, cuantiza, relee la pista destino y avisa si creo pistas");
  }
}


/* ---------- la guarda contra el BARRIDO de `borrar` ---------- */

/*
 * Barrer una pista de a un clip tiro Premiere dos veces —176 con solapes, y 8 seguidos— y la
 * ADVERTENCIA ESCRITA NO ALCANZO: la sesion que provoco la segunda habia leido CLAUDE.md al
 * empezar. Por eso hay una guarda, y por eso se chequea como se chequean las que importan acá:
 * POR POSICION y sobre el codigo DESNUDO. Este repo ya tuvo cinco guardas que matchearon su
 * propia prosa —un comentario, el texto de un mensaje, un literal de string y otro uso legitimo
 * del mismo token—, y la guarda nueva menciona sus propios identificadores en el comentario que
 * la explica, asi que buscarlos a secas daria ok con el codigo roto.
 */
const cuerpoBorrar = srcComandos.match(/\nasync function borrar\(params(?:, ventana)?\)[\s\S]*?\n\}/);
if (!cuerpoBorrar) {
  mal("no se encontró `borrar` para revisar la guarda del barrido");
} else {
  // Sin comentarios NI strings: el mensaje del error nombra `borrar` y Delete.
  const desnudo = cuerpoBorrar[0]
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/`(?:[^`\\]|\\.)*`/g, "``");

  const iRebote = desnudo.search(/BORRADOS_RECIENTES\.length\s*>=\s*BORRAR_TOPE/);
  /*
   * El `throw` tiene que estar DENTRO del if y ALCANZABLE, no meramente presente: con
   * `return {}; if (0) throw ...` el texto sigue ahi y un indexOf daria ok sobre una guarda
   * desarmada. Se recorta el bloque por llaves balanceadas —lo mismo que hubo que hacer con la
   * guarda del `-1`, cuyo `[^)]*?` no podia atravesar una llamada anidada— y se exige que no
   * haya un `return` antes del throw.
   */
  let bloque = "";
  if (iRebote !== -1) {
    const ini = desnudo.indexOf("{", iRebote);
    if (ini !== -1) {
      let n = 0;
      for (let k = ini; k < desnudo.length; k++) {
        if (desnudo[k] === "{") n++;
        else if (desnudo[k] === "}") { n--; if (n === 0) { bloque = desnudo.slice(ini, k + 1); break; } }
      }
    }
  }
  const iThrowB = bloque.indexOf("throw ");
  const iRetB   = bloque.indexOf("return");
  const iThrow  = (iThrowB !== -1 && (iRetB === -1 || iRetB > iThrowB)) ? iRebote + 1 : -1;
  const iProy   = desnudo.indexOf("getProyectoYSecuencia");
  const iPush   = desnudo.indexOf("BORRADOS_RECIENTES.push");
  const iContar = desnudo.lastIndexOf("contarItems(sequence)");

  if (iRebote === -1) {
    mal("`borrar` no tiene la guarda contra el barrido",
        "barrer una pista de a un clip ya tiró Premiere dos veces");
  } else if (iThrow === -1 || iThrow < iRebote) {
    mal("la guarda del barrido de `borrar` no REBOTA", "contar sin rebotar no protege de nada");
  } else if (!(iProy !== -1 && iRebote < iProy)) {
    mal("la guarda del barrido corre DESPUÉS de resolver proyecto y secuencia",
        "una llamada que va a rebotar no tiene que ejecutar ni las comprobaciones");
  } else if (iPush === -1) {
    mal("`borrar` nunca anota el borrado", "sin anotar, el contador queda siempre en cero y la guarda no entra jamás");
  } else if (!(iContar !== -1 && iContar < iPush)) {
    mal("`borrar` anota el borrado ANTES de confirmarlo",
        "se cuentan los borrados que SALIERON, no los intentos: contar un rebote castiga un reintento legítimo");
  } else if ((() => {
      /* La ventana del pedazo saltea la guarda del barrido: sólo `sacarRangos` puede pedirla, y el despachador
         llama a los verbos con UN argumento, así que desde afuera no llega. */
      const sinCom = srcComandos.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      const pedidos = (sinCom.match(/borrar\(\{[^}]*\}, "pieza"\)/g) || []).length;
      const enRangos = ((cuerpoDeFuncion(sinCom, "async function sacarRangos(") || "").match(/borrar\(\{[^}]*\}, "pieza"\)/g) || []).length;
      const despachador = cuerpoDeFuncion(sinCom, "async function ejecutar(") || "";
      return pedidos !== 1 || enRangos !== 1 || !/const r = await fn\(p\);/.test(despachador);
    })()) {
    mal("la ventana del pedazo de `borrar` se pide desde otro lado que `sacarRangos`, o el despachador le pasa más de un argumento",
        "esa ventana saltea la guarda del barrido: tiene que quedar adentro");
  } else {
    ok("la guarda del barrido de `borrar` rebota ANTES de tocar nada y cuenta lo que salió, y la ventana del pedazo sólo la pide `sacarRangos`");
  }

  /*
   * Y los NUMEROS, porque una guarda demasiado estricta rechaza uso correcto, que es su peor
   * modo de fallo. Con una ventana corta o un tope de 2, borrar tres clips puntuales rebotaria.
   */
  const mVent = srcComandos.match(/const BORRAR_VENTANA_MS\s*=\s*(\d+)/);
  const mTope = srcComandos.match(/const BORRAR_TOPE\s*=\s*(\d+)/);
  if (!mVent || !mTope) {
    mal("la guarda del barrido no declara su ventana y su tope como constantes");
  } else if (Number(mTope[1]) < 4) {
    mal(`el tope del barrido es ${mTope[1]}`, "borrar tres o cuatro clips puntuales es uso legítimo y rebotaría");
  } else if (Number(mVent[1]) < 30000) {
    mal(`la ventana del barrido es ${mVent[1]}ms`, "tan corta no distingue una ráfaga de trabajo espaciado");
  } else {
    ok(`la guarda del barrido deja pasar el trabajo fino (${mTope[1]} en ${Number(mVent[1]) / 1000}s)`);
  }
}

/* ---------- `borrar` deja la selección VACÍA ---------- */

/*
 * La selección de `borrar` se arma sobre el objeto VIVO de la secuencia, y `createRemoveItemsAction`
 * saca el clip del timeline pero lo deja adentro de ella: la edición siguiente dispara el aviso de
 * cambio de selección y Effect Controls lee el clip que ya no existe. Tiró Premiere en el proyecto de
 * prueba al primer ensayo —borrar una capa de ajuste e insertar un PNG en el mismo lugar—, y con la
 * selección vaciada después del borrado, 6 de 6 sin crash (2026-09-24). Se mira por POSICIÓN y sobre
 * el código desnudo: vaciar ANTES de borrar no sirve, porque el clip tiene que estar para sacarlo.
 */
{
  const cb = cuerpoDeFuncion(srcComandos, "async function borrar(params");
  const desnudo = cb ? cb.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/`(?:[^`\\]|\\.)*`/g, "``") : "";
  const iBorrado = desnudo.indexOf("const despues = await contarPista();");
  /* Desde el 2026-11-19 `borrar` vacía con `vaciarSeleccion` —tenía su cuerpo copiado a mano—, que es donde se
     mira que saque los items y fije la selección (más arriba). Acá, que la llame en su lugar, y que informe además
     lo que Premiere tiene seleccionado DESPUÉS, leído con un `getSelection()` nuevo y sin cambiar el veredicto. */
  const iQuita = desnudo.search(/await vaciarSeleccion\(sequence, seleccion, \[encontrado\.clip, \.\.\.vinculados\]\)/);
  const iFija = iQuita;
  const iResumen = desnudo.indexOf("return {");
  const vacD = (cuerpoDeFuncion(srcComandos, "async function vaciarSeleccion(") || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const iEspera = vacD.indexOf("await esperarEntreTx();"), iFresca = vacD.search(/const fresca = await sequence\.getSelection\(\);/);
  if (iFresca === -1 || iEspera === -1 || iFresca < iEspera || !/return quedo;/.test(vacD) || /quedo = [^;]*fresca/.test(vacD) ||
      !/seleccionReal: seleccionReal,/.test(desnudo)) {
    mal("`vaciarSeleccion` no lee la selección REAL de Premiere después de la espera, o la mezcla con el veredicto",
      "releer el objeto que se escribió no dice qué tiene Premiere; y con Selection Follows Playhead «no vacía» es lo normal: no puede cambiar `seleccionVaciada`");
  }
  if (!cb || iBorrado === -1 || iResumen === -1) {
    mal("no se encontró `borrar` o su borrado para revisar la selección");
  } else if (iQuita === -1 || iFija === -1) {
    mal("`borrar` no vacía la selección después de borrar", "deja el clip borrado en la selección, y la edición siguiente tira Premiere en Effect Controls");
  } else if (iQuita < iBorrado || iFija < iBorrado || iFija > iResumen) {
    mal("`borrar` vacía la selección en el lugar equivocado", "tiene que ser DESPUÉS de confirmar el borrado —el clip tiene que estar para sacarlo— y antes de contestar");
  } else if (!/\bseleccionVaciada\b/.test(desnudo.slice(iResumen))) {
    mal("`borrar` no dice si la selección quedó vacía", "sin eso, un vaciado que falló se ve igual que uno que anduvo");
  } else {
    ok("`borrar` vacía la selección después de borrar, y lo informa");
  }
}

/*
 * Y TAMBIÉN CUANDO REBOTA, con el CANDADO puesto (2026-10-20). Con la pista del clip bloqueada, la transacción saca
 * lo de las pistas libres —su audio vinculado— y la del clip no baja: medido con el editor. Se EJECUTA el `borrar`
 * real contra pistas de mentira que sacan todo menos lo de la pista bloqueada, como lo medido. Los casos: uno sin
 * candado, que es un Cmd+Z; el video en V1 bloqueada, que rebota con el audio ya afuera, UNA transacción —el bucle
 * de formas seguía con las de MediaType, que committean sin efecto— y la selección vacía; el audio pedido con el
 * video en V1 bloqueada, que sale bien y tiene que nombrar a V1; y un clip sin audio bloqueado, del que no sale
 * nada.
 *
 * Y LOS Cmd+Z SON LAS TRANSACCIONES EN LAS QUE SE ENTRÓ, también las que tiraron armando la acción: el bucle viejo
 * entró en once —cinco committearon, seis tiraron— y reponer el audio pidió doce Cmd+Z, once suyos. Con una
 * versión de mentira donde las primeras formas tiran, son siete pasos y una sola transacción que sacó algo.
 */
{
  const fuentes = ["async function borrar(", "async function vaciarSeleccion(", "async function ubicarClip(", "async function buscarVinculados(", "async function sociosDe(",
    "async function contarItems(", "async function enLotes("].map((f) => cuerpoDeFuncion(srcComandos, f));
  const desnudoB = fuentes[0] ? fuentes[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/`(?:[^`\\]|\\.)*`/g, "``") : "";
  const casos = (() => {
    if (fuentes.some((f) => !f)) return { error: "falta una de: borrar, ubicarClip, buscarVinculados, sociosDe, contarItems, enLotes" };
    const guion = `
      const vm = require("vm"), fuentes = ${JSON.stringify(fuentes)};
      const TPS = 254016000000;
      const mundo = (video, audio, bloqueadas, rechaza) => {
        let tx = 0;
        const hacer = (tipo, p, x) => {
          const it = { tipo, p, etq: tipo + (p + 1), nombre: x.nombre, s: x.desde * TPS, e: x.hasta * TPS, i: (x.entrada || 0) * TPS };
          it.getStartTime = async () => ({ ticks: String(it.s) });
          it.getEndTime = async () => ({ ticks: String(it.e) });
          it.getInPoint = async () => ({ ticks: String(it.i) });
          it.getName = async () => it.nombre;
          it.getProjectItem = async () => ({ name: it.nombre });
          return it;
        };
        const V = video.map((l, p) => l.map((x) => hacer("V", p, x)));
        const A = audio.map((l, p) => l.map((x) => hacer("A", p, x)));
        const pista = (l) => (l ? { getTrackItems: async () => l.slice() } : null);
        const seleccion = { items: [], getTrackItems: async () => seleccion.items.slice(),
          removeItem: (x) => { const k = seleccion.items.indexOf(x); if (k !== -1) seleccion.items.splice(k, 1); },
          addItem: (x) => { if (!seleccion.items.includes(x)) seleccion.items.push(x); } };
        /* Lo medido: saca lo de las pistas libres y deja lo de la bloqueada, y committea igual. Un booleano de tercero
           tira como Premiere. */
        const sacar = (sel, ripple, tipo) => {
          if (typeof tipo === "boolean" || (rechaza || []).includes(tipo)) throw new Error("Illegal Parameter type");
          return () => { for (const x of sel.items) {
            if (bloqueadas.includes(x.etq)) continue;
            const l = (x.tipo === "V" ? V : A)[x.p], k = l.indexOf(x); if (k !== -1) l.splice(k, 1);
          } };
        };
        const sequence = { name: "PRUEBA", getVideoTrackCount: async () => V.length, getAudioTrackCount: async () => A.length,
          getVideoTrack: async (i) => pista(V[i]), getAudioTrack: async (i) => pista(A[i]),
          getSelection: async () => seleccion, setSelection: async () => {} };
        const project = { lockedAccess: (f) => f(),
          executeTransaction: (cb) => { const l = []; cb({ addAction: (x) => l.push(x) }); tx++; l.forEach((f) => f()); return true; } };
        const ppro = { TickTime: { createWithTicks: (x) => ({ ticks: String(x) }) },
          Constants: { TrackItemType: { CLIP: "CLIP" }, MediaType: { ANY: "ANY", AUDIO: "AUDIO", DATA: "DATA", VIDEO: "VIDEO" } },
          SequenceEditor: { getEditor: () => ({ createRemoveItemsAction: (sel, ripple, tipo) => sacar(sel, ripple, tipo) }) } };
        return { V, A, seleccion, sequence, project, ppro, tx: () => tx };
      };
      const correr = async (w, params) => {
        const ctx = { ppro: w.ppro, getProyectoYSecuencia: async () => ({ project: w.project, sequence: w.sequence }),
          TICKS_POR_SEGUNDO: TPS, TOPE_LOTE: 10, esperarEntreTx: async () => {}, contieneN: (a, b) => a.indexOf(b) !== -1,
          norm: (x) => String(x == null ? "" : x).normalize("NFC"), BORRADOS_RECIENTES: [], BORRAR_TOPE: 5, BORRAR_VENTANA_MS: 60000,
          transaccion: (p, f, n) => p.executeTransaction(f, n), aSegundos: (k) => Number(k.ticks) / TPS };
        const quedan = () => w.V.concat(w.A).map((l) => l.length).join(",");
        try {
          vm.runInNewContext(fuentes.join("\\n") + "\\nthis.borrar = borrar;", ctx);
          const r = await ctx.borrar(params);
          return { resumen: r.resumen, cmdZ: r.cmdZ, tx: w.tx(), quedaron: r.pistasQueNoBajaron, sacados: r.vinculadosSacados,
                   seleccion: w.seleccion.items.length, quedan: quedan() };
        } catch (e) { return { error: String(e.message || e).slice(0, 700), tx: w.tx(), seleccion: w.seleccion.items.length, quedan: quedan() }; }
      };
      const plano = (d, h) => ({ nombre: "cam.mov", desde: d, hasta: h, entrada: d });
      const dos = (bloq) => mundo([[plano(0, 4), plano(4, 8)]], [[plano(0, 4), plano(4, 8)], [plano(0, 4), plano(4, 8)]], bloq);
      (async () => console.log(JSON.stringify({
        normal: await correr(dos([]), { pista: "V1", indice: 1 }),
        videoBloqueado: await correr(dos(["V1"]), { pista: "V1", indice: 0 }),
        audioConVideoBloqueado: await correr(dos(["V1"]), { pista: "A1", indice: 0 }),
        nadaSale: await correr(mundo([[{ nombre: "titulo.png", desde: 0, hasta: 4, entrada: 0 }]], [[]], ["V1"]), { pista: "V1", indice: 0 }),
        otraVersion: await correr(mundo([[plano(0, 4), plano(4, 8)]], [[plano(0, 4), plano(4, 8)]], [], ["ANY", "AUDIO", "DATA"]), { pista: "V1", indice: 1 })
      })))();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  const { normal: n, videoBloqueado: vb, audioConVideoBloqueado: ab, nadaSale: ns, otraVersion: ov } = casos;
  const iFija = desnudoB.search(/await vaciarSeleccion\(sequence, seleccion,/), iRebota = desnudoB.indexOf("if (despues >= antes)");
  if (casos.error || [n, ab].some((x) => x && x.error)) {
    mal("el `borrar` de mentira no se pudo ejecutar", casos.error || (n.error || ab.error));
  } else if (n.tx !== 1 || n.cmdZ !== 1 || !/UN Cmd\+Z/.test(n.resumen) || /OJO/.test(n.resumen) || n.quedan !== "1,1,1") {
    mal("`borrar` sin candado no saca el plano entero con UN Cmd+Z", JSON.stringify(n));
  } else if (vb.tx !== 1 || !/PARTIDO/.test(vb.error || "") || !/UN Cmd\+Z/.test(vb.error || "") || vb.quedan !== "2,1,1") {
    mal("`borrar` con la pista del clip bloqueada no para en la primera transacción, o no dice el plano partido y sus Cmd+Z",
        "medido el 2026-10-20: once intentos y DOCE Cmd+Z para reponer el audio · " + JSON.stringify(vb));
  } else if (vb.seleccion !== 0 || iFija === -1 || iRebota === -1 || iFija > iRebota) {
    mal("`borrar` rebota con lo que salió adentro de la selección", "la edición siguiente lee un clip que ya no existe · " + JSON.stringify(vb));
  } else if (ab.cmdZ !== 1 || !/V1 NO bajó/.test(ab.resumen) || !/UN Cmd\+Z/.test(ab.resumen) || ab.sacados !== 1 ||
             JSON.stringify(ab.quedaron) !== '["V1"]') {
    mal("`borrar` da por sacado un plano cuyo video quedó en una pista bloqueada",
        "contestaba «con 6 vinculado(s) · UN Cmd+Z» y el video seguía en V1 · " + JSON.stringify(ab));
  } else if (ns.tx !== 1 || !/No salió nada/.test(ns.error || "") || !/el primer Cmd\+Z no cambia/.test(ns.error || "")) {
    mal("`borrar` sobre un clip bloqueado sin audio no dice que la transacción quedó en el historial", JSON.stringify(ns));
  } else if (!ov || ov.error || ov.cmdZ !== 7 || !/7 Cmd\+Z/.test(ov.resumen) || ov.tx !== 1) {
    mal("`borrar` no cuenta como Cmd+Z las transacciones que tiraron armando la acción",
        "el bucle viejo entró en once y decía cinco: el editor apretó doce para reponer el audio · " + JSON.stringify(ov));
  } else {
    ok("`borrar` con candado: para en la primera transacción, vacía la selección al rebotar y nombra la pista que no bajó; y sus Cmd+Z cuentan también las transacciones que tiraron");
  }
}

/* ---------- `marcadores` devuelve la DURACIÓN ---------- */

/*
 * `marcar` acepta `duracion` y el rango entra, pero `marcadores` no lo devolvia: el bridge no
 * podia releer lo que acababa de escribir, y los 26 marcadores de seccion de un evento hubo que
 * verificarlos abriendo el `.prproj`. Se exige ademas que un fallo de lectura NO caiga a 0,
 * porque 0 es un marcador de PUNTO: tragarse la excepcion informaria "no tiene rango" sobre uno
 * que si lo tiene.
 */
const cuerpoMarcadores = srcComandos.match(/async function marcadores[\s\S]*?\n\}\n/);
if (!cuerpoMarcadores) {
  mal("no se encontró `marcadores` para revisarlo");
} else {
  const cm = cuerpoMarcadores[0];
  const sinCm = cm.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const lee = /getDuration\(\)/.test(sinCm);
  const devuelve = /\bduracion:/.test(sinCm);
  const cae = /catch[^}]*\bdur\s*=\s*0/.test(sinCm);
  const enResumen = /m\.duracion/.test(sinCm.slice(sinCm.indexOf("resumen")));
  if (!lee) {
    mal("`marcadores` no lee la duración", "`marcar` escribe un rango que nada puede releer");
  } else if (!devuelve) {
    mal("`marcadores` lee la duración y no la devuelve");
  } else if (cae) {
    mal("`marcadores` devuelve 0 cuando NO PUDO leer la duración",
        "0 es un marcador de PUNTO: informaría 'no tiene rango' sobre uno que sí lo tiene");
  } else if (!enResumen) {
    mal("la duración no aparece en el RESUMEN",
        "un dato que está en la respuesta y no en el resumen es un dato que no está");
  } else {
    ok("`marcadores` devuelve la duración, no la asume 0 al fallar, y la pone en el resumen");
  }
}


/* ---------- el contador ciego con medios SIN VIDEO ---------- */

/*
 * Un .wav no pone nada en la pista de video, asi que un verificador que cuenta items de V1
 * informa "no aparecio en el timeline" sobre un clip que entro perfecto en A1. Paso el
 * 2026-09-16 en los DOS a la vez: `armarSecuencia` dijo "0 de 1 fragmentos · FALLARON 1" y
 * `colocar_fragmentos` cerro con "6 PROBLEMA(S)" sobre seis locuciones bien puestas. Es el
 * contador ciego de `cortesDeEscena` —que hizo correr el analisis cuatro veces— y el que
 * `insertar` ya habia pagado con el .wav del tema. Un informe al reves de la verdad es el peor
 * modo de fallo de una verificacion: manda a rehacer trabajo que estaba bien.
 */
const cuerpoArmar2 = srcComandos.match(/async function armarSecuencia[\s\S]*?\n\}/);
if (!cuerpoArmar2) {
  mal("no se encontró `armarSecuencia` para revisar su contador");
} else {
  const c = cuerpoArmar2[0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const iFalla = c.indexOf("no apareció");
  const trozo = iFalla === -1 ? c : c.slice(0, iFalla);
  if (iFalla === -1) {
    ok("`armarSecuencia` ya no declara un fragmento perdido por el conteo de video");
  } else if (!/getAudioTrack\(0\)/.test(trozo)) {
    mal("`armarSecuencia` decide que un fragmento no entró mirando SÓLO la pista de video",
        "un .wav no pone nada en V1: informaría fracaso sobre un clip que entró en A1");
  } else {
    ok("`armarSecuencia` mira video Y audio antes de declarar que un fragmento no entró");
  }
}

const srcColocar = fs.readFileSync(path.join(__dirname, "herramientas", "colocar_fragmentos.js"), "utf8");
{
  const c = srcColocar.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const iRel = c.indexOf("relectura");
  const antes = iRel === -1 ? c : c.slice(0, iRel);
  const leeV = /pista:\s*"V"\s*\+\s*PISTA/.test(antes);
  const leeA = /pista:\s*"A"\s*\+\s*PISTA_AUDIO/.test(antes);
  if (!leeV) {
    mal("`colocar_fragmentos` no relee la pista de video al final");
  } else if (!leeA) {
    mal("la relectura final de `colocar_fragmentos` mira SÓLO la pista de video",
        "con locuciones .wav informó «6 PROBLEMA(S)» sobre seis clips que estaban perfectos en A2");
  } else {
    ok("la relectura final de `colocar_fragmentos` junta la pista de video y la de audio");
  }
}


/* ---------- la pantalla bloqueada, cuarta causa de "el macro no anduvo" ---------- */

/*
 * Con el login screen puesto KM no inyecta teclas: el macro corre, no tira error, y la app no se
 * entera. El 2026-09-16 costo TRES intentos y dos esperas de 60s culpando al macro y al cartel.
 * Se exige que la guarda este ANTES del disparo —esperar 60s para averiguar algo que se lee en
 * un comando es desperdicio, y ademas deja el transporte trabado— y que NO bloquee cuando no
 * pudo averiguar, porque rechazar uso correcto es el peor modo de fallo de una guarda.
 */
const srcRecargar = fs.readFileSync(path.join(__dirname, "herramientas", "recargar.js"), "utf8");
{
  const c = srcRecargar.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const iGuarda = c.indexOf("exigirPantallaDesbloqueada(");
  const iMacro = c.search(/do script[^\n]*MACRO_CERRAR/);
  const leeIoreg = /CGSSessionScreenIsLocked/.test(c);
  // El catch tiene que devolver false (seguir), no true (frenar): no poder averiguar no es estar bloqueado.
  const cuerpo = c.match(/function pantallaBloqueada\(\)[\s\S]*?\n\}/);
  const noFrenaSinSaber = cuerpo ? /catch\s*\([^)]*\)\s*\{\s*return false;/.test(cuerpo[0]) : false;
  /* EL PROTECTOR DE PANTALLA marca la sesión igual que el bloqueo (medido el 2026-09-25, sin
     contraseña): antes de frenar se lo saca con el `stop` de System Events y se vuelve a mirar. Por
     posición: el stop antes del primer `return false`, y otra lectura después del stop. Y la llamada
     con `await`: una promesa es truthy, y `!promesa` no frenaría nunca. */
  /* Se EJECUTA con dobles, en los tres casos: por posición, el bucle de espera ya lee la clave
     después del stop, y una versión que nunca vuelve a dar true pasaba igual (mutación, 2026-09-25). */
  const fuenteExigir = (srcRecargar.match(/async function exigirPantallaDesbloqueada\([^)]*\)\s*\{[\s\S]*?\n\}/) || [""])[0];
  /* La función es async y este archivo no: los tres casos corren en un node hijo. */
  const casos = (() => {
    const guion = `
      const vm = require("vm"), fuente = ${JSON.stringify(fuenteExigir)};
      const conStop = (ll) => ll.some((s) => /stop current screen saver/.test(s));
      const probar = async (bloqueada) => {
        const llamadas = [];
        const ctx = { console: { log() {}, error() {} }, osa: (s) => { llamadas.push(s); return ""; },
                      dormir: async () => {}, pantallaBloqueada: () => bloqueada(llamadas) };
        try {
          vm.runInNewContext(fuente.replace(/^async function exigirPantallaDesbloqueada/, "this.f = async function"), ctx);
          return { r: await ctx.f("el Cmd+Q"), stop: conStop(llamadas) };
        } catch (e) { return { error: String(e.message || e) }; }
      };
      (async () => console.log(JSON.stringify({
        protector: await probar((ll) => !conStop(ll)),   /* la clave se va con el stop */
        bloqueo: await probar(() => true),               /* hay contraseña: no se va nunca */
        libre: await probar(() => false),
      })))();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { const x = { error: String(e.message || e).slice(0, 120) }; return { protector: x, bloqueo: x, libre: x }; }
  })();
  const { protector, bloqueo, libre } = casos;
  const conAwait = /await\s+exigirPantallaDesbloqueada\(/.test(c) && !/!\s*exigirPantallaDesbloqueada\(/.test(c);
  const conPkill = /(pkill|killall)[^\n]*ScreenSaverEngine/.test(c);
  if (!leeIoreg) {
    mal("`recargar.js` no detecta la pantalla bloqueada",
        "es la cuarta causa de que el macro no cierre Premiere, y se lee en un comando");
  } else if (iGuarda === -1 || iMacro === -1 || iGuarda > iMacro) {
    mal("la guarda de pantalla bloqueada no corre ANTES de disparar el Cmd+Q",
        "averiguarlo despues cuesta 60s de espera y deja el transporte trabado");
  } else if (!noFrenaSinSaber) {
    mal("`pantallaBloqueada` frena cuando NO PUDO averiguar",
        "rechazar uso correcto es el peor modo de fallo de una guarda");
  } else if (!fuenteExigir || protector.error || bloqueo.error || libre.error) {
    mal("`exigirPantallaDesbloqueada` no se pudo ejecutar", protector.error || bloqueo.error || libre.error || "no está");
  } else if (protector.r !== true || !protector.stop) {
    mal("la guarda de pantalla no saca el PROTECTOR y vuelve a mirar antes de frenar",
        "el protector sin contraseña marca la sesión bloqueada igual: frenaría un reinicio que anda");
  } else if (bloqueo.r !== false) {
    mal("la guarda de pantalla deja pasar un bloqueo que NO se va con el protector", "con contraseña no llega ningún macro");
  } else if (libre.r !== true || libre.stop) {
    mal("la guarda de pantalla toca el protector con la sesión libre", "no se le cambia la pantalla a nadie si no hace falta");
  } else if (conPkill) {
    mal("el protector se saca con `pkill`", "medido: el módulo del protector sigue vivo y la clave queda en Yes");
  } else if (!conAwait) {
    mal("`exigirPantallaDesbloqueada` se llama sin `await`", "una promesa es truthy: la guarda no frenaría nunca");
  } else {
    ok("`recargar.js` detecta la pantalla bloqueada antes de disparar, saca el protector y vuelve a mirar, y no frena si no puede saberlo");
  }
}


/* ---------- `escalaFija` tiene tope, y ya no es el unico sin el ---------- */

/*
 * Era el UNICO verbo de escala sin tope, con el argumento de que "haria falta una pista de 200+
 * clips para acercarse al peligro". Ese numero salio de material vertical de 1080x1920; 32 clips
 * de 3840x2160 a 50fps lo mataron —600s sin contestar, panel sin latir, sin dump—. La variable es
 * el PESO del material, asi que no se busco "el numero": se le puso la valvula que ya tienen los
 * otros tres. Y se exige que el resumen GRITE cuando quedo a medias: procesar media pista sin que
 * nadie se entere seria el modo de fallo que este cambio podria introducir.
 */
{
  const c = (srcComandos.match(/async function escalaFija[\s\S]*?\n\}/) || [""])[0]
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const tieneLimite = /params\.limite/.test(c);
  const tieneDesde = /params\.desdeIndice/.test(c);
  const tieneSiguiente = /siguiente:/.test(c);
  const avisa = /PARCIAL/.test(c);
  if (!tieneLimite || !tieneDesde) {
    mal("`escalaFija` sigue barriendo la pista entera sin tope",
        "32 clips de 4K a 50fps mataron Premiere donde 35 verticales pasaron: la variable es el peso");
  } else if (!tieneSiguiente) {
    mal("`escalaFija` corta la tanda y no dice por dónde seguir",
        "sin `siguiente` la continuación hay que calcularla, y el que no la calcule deja media pista sin escalar");
  } else if (!avisa) {
    mal("`escalaFija` puede quedar a medias sin decirlo en el resumen",
        "quien escala una pista espera la pista entera: un parcial silencioso es peor que el riesgo que evita");
  } else {
    ok("`escalaFija` tiene limite, desdeIndice y siguiente, y grita cuando queda a medias");
  }
}


/* ---------- recorrer bins sin morirse por un item nulo ---------- */

/*
 * `importar` se cayo con "Cannot read properties of null (reading 'name')" sobre 318 medios en 4
 * bins y la tanda entera rebo­to. Los tres recorridos hacian `String(hijos[i].name)` a secas.
 *
 * Se exigen las DOS mitades: que no se mueran, y que CUENTEN lo salteado. Saltear en silencio
 * convierte un recorrido en un falso negativo —"no esta" sobre algo que si estaba— que es el modo
 * de fallo que este repo ya pago con las transiciones, los clips muteados y los efectos del
 * master. Un `try/catch` que sigue de largo sin decir nada seria peor que el crash.
 */
{
  const c = srcComandos.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const crudos = (c.match(/String\(hijos\[i\]\.name\)/g) || []).length;
  const tieneHelper = /function nombreDeItem\(/.test(c);
  const usos = (c.match(/nombreDeItem\(hijos\[i\]\)/g) || []).length;
  const informan = (c.match(/saltados \?/g) || []).length;
  if (!tieneHelper) {
    mal("no existe `nombreDeItem`", "un item nulo en la lista de un bin voltea la llamada entera");
  } else if (crudos) {
    mal(`quedan ${crudos} recorrido(s) leyendo \`hijos[i].name\` a secas`,
        "es exactamente lo que tiro `importar` sobre 318 medios en 4 bins");
  } else if (usos < 6) {
    mal(`solo ${usos} de los 6 recorridos de bins usa \`nombreDeItem\``,
        "los conte a ojo y eran 3; el chequeo encontro otros 3 — por eso se cuenta y no se confia");
  } else if (informan < 6) {
    mal(`solo ${informan} de los 6 recorridos informa los items salteados`,
        "saltear en silencio convierte el recorrido en un falso negativo: «no esta» sobre algo que si estaba");
  } else {
    ok("los 6 recorridos de bins toleran un item nulo Y dicen cuantos saltearon");
  }
}


/* ---------- la guarda `proyecto` y el parcial AMBIGUO ---------- */

/*
 * El match por subcadena es deliberado —pedir "Proyecto" y que enganche "Proyecto - Corte final"
 * se usa— asi que sacarlo romperia llamadas correctas. Lo que quedaba abierto es que el mismo
 * texto pueda referirse a DOS proyectos abiertos: ahi la guarda contestaba que si sobre el que
 * tiene foco, que es el escenario para el que la guarda existe sobreviviendo adentro de ella.
 *
 * Se exige que la desambiguacion corra SOLO cuando el match es parcial —si coincide exacto no hay
 * nada que preguntar, y cobrar una llamada de mas en el caso normal seria un impuesto— y que NO
 * frene cuando no pudo enumerar: no poder averiguar no es estar en peligro.
 */
{
  const c = srcComandos.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const iGuarda = c.indexOf('typeof p.proyecto === "string"');
  const trozo = iGuarda === -1 ? "" : c.slice(iGuarda, iGuarda + 4000);
  const desambigua = /coinciden\.length > 1/.test(trozo);
  /* En NFC los dos lados desde el 2026-10-18: con tilde, un nombre de RUTA venía en NFD (auditoría, `relectura#6`). */
  const soloParcial = /norm\(nom\)\.toLowerCase\(\) !== norm\(p\.proyecto\)\.toLowerCase\(\)/.test(trozo);
  const noFrenaSinSaber = /catch \([^)]*\) \{ abiertos = \[\]; \}/.test(trozo);
  if (iGuarda === -1) {
    mal("no se encontró la guarda `proyecto` en el despachador");
  } else if (!desambigua) {
    mal("la guarda `proyecto` acepta un parcial que coincide con varios proyectos abiertos",
        "contesta que sí sobre el que tiene foco, que es justo la confusión que la guarda existe para evitar");
  } else if (!soloParcial) {
    mal("la desambiguación corre también cuando el nombre coincide EXACTO",
        "ahí no hay nada que preguntar: es una llamada de más en el caso normal");
  } else if (!noFrenaSinSaber) {
    mal("la guarda frena cuando no pudo enumerar los proyectos abiertos",
        "no poder averiguar no es estar en peligro; rechazar uso correcto es el peor modo de fallo de una guarda");
  } else {
    ok("la guarda `proyecto` rebota si el parcial es ambiguo, sólo cuando es parcial, y no frena a ciegas");
  }
}


/* ---------- la guarda `secuencia` y el parcial AMBIGUO ---------- */

/*
 * El mismo agujero que el de arriba, un nivel mas abajo y con un caso real: un proyecto con las
 * dos versiones de un video tiene "SPOT v3" y "SPOT v3 ENG", y pedir la primera PASABA
 * con la segunda activa. El 2026-09-17 eso estuvo a punto de colocar 30 subtitulos encima de los
 * 30 que ya tenia la otra secuencia; lo freno el colocador al ver la pista ocupada, no la guarda.
 *
 * Se exigen las mismas tres propiedades que a la de `proyecto`, y por las mismas razones.
 */
{
  const c = srcComandos.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const iG = c.indexOf('typeof p.secuencia === "string"');
  const trozo = iG === -1 ? "" : c.slice(iG, iG + 4000);
  const desambigua = /coinciden\.length > 1/.test(trozo);
  const soloParcial = /norm\(nombre\)\.toLowerCase\(\) !== norm\(p\.secuencia\)\.toLowerCase\(\)/.test(trozo);
  const noFrenaSinSaber = /catch \([^)]*\) \{ todas = \[\]; \}/.test(trozo);
  if (iG === -1) {
    mal("no se encontró la guarda `secuencia` en el despachador");
  } else if (!desambigua) {
    mal("la guarda `secuencia` acepta un parcial que coincide con varias secuencias",
        "\"SPOT v3\" pasa con \"SPOT v3 ENG\" activa, que es la confusión que la guarda existe para evitar");
  } else if (!soloParcial) {
    mal("la desambiguación de `secuencia` corre también cuando el nombre coincide EXACTO",
        "un nombre completo no tiene nada que preguntar: rechazarlo sería rechazar uso correcto");
  } else if (!noFrenaSinSaber) {
    mal("la guarda `secuencia` frena cuando no pudo enumerar las secuencias",
        "no poder averiguar no es estar en peligro");
  } else {
    ok("la guarda `secuencia` rebota si el parcial es ambiguo, sólo cuando es parcial, y no frena a ciegas");
  }
}


/* ---------- el OJITO del clip: `clips` lo devuelve y NO lo asume ---------- */

/*
 * `desactivar` ESCRIBE el ojito y `clips` --el verbo con el que uno mira una pista-- no lo
 * devolvia. Era write-only, y peor: quien lo leyera de la fila obtenia `undefined`, que es falsy,
 * asi que `filter(x => x.desactivado)` daba CERO sobre una pista entera deshabilitada. Paso el
 * 2026-09-17 y mando a investigar por que no sonaba algo que estaba apagado a la vista.
 *
 * Tres propiedades. La del `null` es la que importa: `false` significa "se ve", asi que tragarse
 * el error devolviendo false informaria como activo un clip que no se pudo mirar.
 */
{
  const c = srcComandos.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const iC = c.indexOf("async function clips(");
  const cuerpo = iC === -1 ? "" : c.slice(iC, iC + 6000);
  const devuelve = /desactivado:\s*await ojito\(/.test(cuerpo);
  const enResumen = /off\.length/.test(cuerpo) && /OJITO APAGADO/.test(c.slice(iC, iC + 6000));
  const iO = c.indexOf("async function ojito(");
  /* Acotado al cuerpo de `ojito`, NO a una ventana de N caracteres: la primera versión
     usaba 400 y se pasaba a la función de al lado, que sí tiene `catch { return false }`.
     Es la guarda que mide de más — el mismo achaque, del otro lado, que las que matchean
     su propia prosa. */
  const finO = c.indexOf("\nasync function", iO + 1);
  const trozoO = iO === -1 ? "" : c.slice(iO, finO === -1 ? iO + 400 : finO);
  const noAsume = /return null;/.test(trozoO) && !/catch[^}]*return false/.test(trozoO);
  if (iC === -1 || iO === -1) {
    mal("falta el verbo `clips` o el helper `ojito`");
  } else if (!devuelve) {
    mal("`clips` no devuelve el estado del ojito de cada clip",
        "leer ese campo da undefined, que es falsy: se cuentan 0 desactivados sobre una pista apagada entera");
  } else if (!enResumen) {
    mal("`clips` no avisa en el RESUMEN que hay clips con el ojito apagado",
        "un dato que está en la respuesta y no en el resumen es un dato que no está");
  } else if (!noAsume) {
    mal("`ojito` devuelve false cuando no pudo leer, en vez de null",
        "false significa «se ve»: informaría como activo un clip que no se pudo mirar");
  } else {
    ok("`clips` devuelve el ojito, lo avisa en el resumen, y no lo asume `false` al fallar");
  }
}


/* ---------- `nombreDeItem` con el CONTROL POSITIVO ---------- */

/*
 * El resto de los chequeos de este archivo miran el codigo. Este EJECUTA la funcion, porque una
 * guarda contra nulos que nunca vio un nulo no esta probada — es la regla de este repo para los
 * lectores nuevos, aplicada a una funcion de tres lineas.
 *
 * No hace falta Premiere: es pura y no toca la API. Se la extrae del fuente y se la evalua.
 */
{
  const m = srcComandos.match(/function nombreDeItem\(it\) \{[\s\S]*?\n\}/);
  if (!m) {
    mal("no se encontró `nombreDeItem` para ejercitarla");
  } else {
    let fn = null;
    try { fn = eval("(" + m[0].replace(/^function nombreDeItem/, "function") + ")"); }
    catch (e) { fn = null; }
    if (!fn) {
      mal("`nombreDeItem` no se pudo evaluar", "el chequeo la ejecuta, no la lee");
    } else {
      const casos = [
        ["null", null, null],
        ["undefined", undefined, null],
        ["objeto sin name", {}, null],
        ["name null", { name: null }, null],
        ["getter que tira", { get name() { throw new Error("boom"); } }, null],
        // Y el POSITIVO, que es la mitad que prueba que no devuelve null para todo:
        ["item normal", { name: "FX3_3602.MP4" }, "FX3_3602.MP4"],
        ["name no-string", { name: 42 }, "42"]
      ];
      const fallan = [];
      for (const [comoSeLlama, entrada, esperado] of casos) {
        let r;
        try { r = fn(entrada); } catch (e) { r = "TIRÓ: " + e.message; }
        if (r !== esperado) fallan.push(`${comoSeLlama}: dio ${JSON.stringify(r)} y se esperaba ${JSON.stringify(esperado)}`);
      }
      if (fallan.length) {
        mal("`nombreDeItem` no maneja todos los casos: " + fallan.join(" · "));
      } else {
        ok(`\`nombreDeItem\` pasa los ${casos.length} casos, incluido el positivo (un item normal SÍ devuelve su nombre)`);
      }
    }
  }
}


/* ---------- la sesion remota: el detector viejo daba FALSO NEGATIVO ---------- */

/*
 * Con una sesion remota abierta KM no inyecta eventos — es la primera causa anotada de "el macro
 * no anduvo". Lo que no servia era COMO se detectaba: contar conexiones ESTABLISHED por PID dio
 * **0 con el editor conectado**, porque `lsof -nPi -a -p <pid>` devuelve cero lineas para esos
 * procesos. Se creyo dos veces que ese 0 significaba algo.
 *
 * Lo medido: desconectado hay 2 JumpConnect con ppid 1; conectado aparecen dos HIJOS con
 * ppid = un JumpConnect. La marca es "proceso cuyo padre es OTRA instancia del mismo binario", y
 * NO "tiene hijos": Chrome Remote Desktop tiene un hijo permanente, pero con otro nombre.
 *
 * El chequeo EJECUTA la funcion con las dos salidas de `ps`, porque un detector probado en una
 * sola direccion no esta probado — y este ya se equivoco por eso.
 */
{
  const src = fs.readFileSync(path.join(__dirname, "herramientas", "recargar.js"), "utf8");
  const m = src.match(/function sesionRemotaJump\(salidaPs\)[\s\S]*?\n\}/);
  const c = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  if (!m) {
    mal("`recargar.js` no detecta la sesión remota", "es la primera causa de que el macro no cierre Premiere");
  } else if (!/sesionRemotaJump\(\)/.test(c.slice(c.indexOf("function porQueNoAndubo")))) {
    mal("el diagnóstico no nombra la sesión remota");
  } else {
    let fn = null;
    try { fn = eval("(" + m[0].replace(/^function sesionRemotaJump/, "function") + ")"); }
    catch (e) { fn = null; }
    const DESCONECTADO =
      "  276     1 /Applications/Jump Desktop Connect.app/Contents/MacOS/JumpConnect\n" +
      "24015     1 /Applications/Jump Desktop Connect.app/Contents/MacOS/JumpConnect\n" +
      "  673     1 /Library/PrivilegedHelperTools/ChromeRemoteDesktopHost.app/Contents/MacOS/remoting_me2me_host_service\n" +
      "  804   673 /Library/PrivilegedHelperTools/ChromeRemoteDesktopHost.app/Contents/MacOS/remoting_me2me_host\n";
    const CONECTADO = DESCONECTADO +
      "72420   276 /Applications/Jump Desktop Connect.app/Contents/MacOS/JumpConnect\n" +
      "72421 24015 /Applications/Jump Desktop Connect.app/Contents/MacOS/JumpConnect\n";
    if (!fn) {
      mal("`sesionRemotaJump` no se pudo evaluar", "el chequeo la ejecuta, no la lee");
    } else if (fn(CONECTADO) !== true) {
      mal("`sesionRemotaJump` NO ve una sesión abierta", "es el falso negativo que ya se creyó dos veces");
    } else if (fn(DESCONECTADO) !== false) {
      mal("`sesionRemotaJump` ve una sesión donde no la hay",
          "Chrome Remote Desktop tiene un hijo permanente: la marca es el hijo del MISMO binario");
    } else {
      ok("`sesionRemotaJump` acierta en las DOS direcciones (conectado y desconectado)");
    }
  }
}

/* ---------- recargar.js: Premiere por su EJECUTABLE, y los auxiliares de ESTA sesión ---------- */

titulo("recargar.js reconoce a Premiere por su ejecutable y espera a los auxiliares de esta sesión");

/*
 * El 2026-09-25 un `--reiniciar` informó "SIGUE ABIERTO tras 180s" con Premiere ya cerrado, trabó
 * el transporte y no reabrió: `pgrep -f "MacOS/Adobe Premiere Pro"` enganchaba al broker de IPC de
 * Adobe, que lleva la ruta de Premiere en los ARGUMENTOS y sobrevive a su cierre. Y la espera de
 * auxiliares se vencía a los 45s por un crashpad de Sentry que vive adentro del bundle y había
 * quedado colgado.
 *
 * Se EJECUTAN las funciones con la salida de `ps` de ese día, en las dos direcciones. Y aparte se
 * mira que `ps` se pida con `comm`: con los argumentos la línea del broker TERMINA en la ruta de
 * Premiere, y ninguna salida inyectada lo agarraría.
 */
{
  const src = fs.readFileSync(path.join(__dirname, "herramientas", "recargar.js"), "utf8");
  const c = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const cuerpo = (txt, firma) => {
    const i = txt.indexOf(firma);
    if (i === -1) return "";
    let d = 0;
    for (let k = txt.indexOf("{", i); k < txt.length; k++) {
      if (txt[k] === "{") d++;
      else if (txt[k] === "}") { d--; if (d === 0) return txt.slice(i, k + 1); }
    }
    return "";
  };
  /* Se EVALÚA el fuente CRUDO: sacarle los `//` rompe `DEL_BUNDLE`, cuyo regex termina en `\//`. */
  const i0 = src.indexOf("const ES_PREMIERE"), i1 = src.indexOf("function exigirPremiere");
  let f = null;
  if (i0 !== -1 && i1 > i0) {
    try {
      const ctx = { path: path, require: require };
      require("vm").runInNewContext(src.slice(i0, i1) +
        ";this.f={premiereAbierto,auxiliaresDeEstaSesion,siguenVivos};", ctx);
      f = ctx.f;
    } catch (e) { f = null; }
  }
  const P = "/Applications/Adobe Premiere Pro 2026/Adobe Premiere Pro 2026.app/Contents/MacOS/";
  const BROKER = "  626 01:20:30 /Library/Application Support/Adobe/Adobe Desktop Common/IPCBox/AdobeIPCBroker.app/Contents/MacOS/AdobeIPCBroker\n";
  const CRASH_VIEJO = "  623 01:20:31 " + P + "crashpad_handler\n";
  const DYN_VIEJO = "  700 01:10:00 " + P + "dynamiclinkmanager\n";
  const PRINCIPAL = " 3048    37:49 " + P + "Adobe Premiere Pro 2026\n";
  const CRASH = " 3067    37:39 " + P + "crashpad_handler\n";
  const DYN = " 3068    37:39 " + P + "dynamiclinkmanager\n";
  const CEP = " 3074    37:37 " + P + "CEPHtmlEngine.app/Contents/MacOS/CEPHtmlEngine\n";
  const OTRO = "  900 02:00:00 /System/Applications/Mail.app/Contents/MacOS/Mail\n";
  const ABIERTO = BROKER + CRASH_VIEJO + DYN_VIEJO + PRINCIPAL + CRASH + DYN + CEP + OTRO;
  const CERRADO = BROKER + CRASH_VIEJO + CRASH + OTRO;          /* lo que quedó vivo el 2026-09-25 */
  const DESPUES = " 3068    37:45 " + P + "dynamiclinkmanager\n" +
                  " 3074    00:03 /usr/bin/otra_cosa\n";         /* 3074 cerró y su pid se reusó */
  const pidsAux = (() => { try { return (f.auxiliaresDeEstaSesion(ABIERTO) || []).map((a) => a.pid).join(","); } catch (e) { return "tiró"; } })();
  const cProcesos = cuerpo(c, "function procesos(");
  const cReiniciar = cuerpo(c, "async function reiniciarPremiere(");
  const iAux = cReiniciar.indexOf("auxiliaresDeEstaSesion()"), iMacro = cReiniciar.indexOf("do script");
  const trasPanel = cReiniciar.slice(cReiniciar.indexOf("panel NUEVO cargado"));
  const ramaCartel = trasPanel.slice(trasPanel.indexOf("ventanaTrasReabrir()"), trasPanel.indexOf("sacarTraba()"));
  if (!f) {
    mal("las funciones de procesos de `recargar.js` no se pudieron evaluar", "el chequeo las ejecuta, no las lee");
  } else if (f.premiereAbierto(ABIERTO) !== true) {
    mal("`premiereAbierto` no ve a Premiere abierto", "falso negativo: el reinicio reabriría encima de uno vivo");
  } else if (f.premiereAbierto(CERRADO) !== false) {
    mal("`premiereAbierto` da por abierto un Premiere CERRADO",
        "es el reinicio del 2026-09-25: el broker y los crashpad sobreviven a Premiere y el cierre no terminaba nunca");
  } else if (f.premiereAbierto(null) !== null) {
    mal("`premiereAbierto` no devuelve null cuando `ps` no contestó", "\"no pude mirar\" no es \"está cerrado\"");
  } else if (!/"comm="|pid=,etime=,comm=/.test(cProcesos) || /args=|command=/.test(cProcesos)) {
    mal("`procesos` no le pide a `ps` el EJECUTABLE (`comm`)",
        "con los argumentos la línea del broker termina en la ruta de Premiere y lo da por abierto");
  } else if (/corriendo\(\s*["'`][^"'`]*Premiere/.test(c)) {
    mal("queda un `corriendo(...Premiere...)` en `recargar.js`", "`pgrep -f` busca en los argumentos: engancha al broker");
  } else if (pidsAux !== "3068,3074") {
    mal(`\`auxiliaresDeEstaSesion\` devolvió ${pidsAux || "nada"} y son 3068,3074`,
        "van los del bundle arrancados después del principal, sin crashpad: el crashpad puede quedar colgado, y uno viejo no es de esta sesión");
  } else if (f.auxiliaresDeEstaSesion(CERRADO) !== null) {
    mal("`auxiliaresDeEstaSesion` sin el proceso principal no devuelve null", "sin principal no se sabe cuáles son de esta sesión");
  } else if (f.siguenVivos(f.auxiliaresDeEstaSesion(ABIERTO), DESPUES).map((a) => a.pid).join(",") !== "3068") {
    mal("`siguenVivos` no compara pid Y ejecutable", "un pid reusado haría esperar a un proceso ajeno");
  } else if (iAux === -1 || iMacro === -1 || iAux > iMacro) {
    mal("los auxiliares no se anotan ANTES del Cmd+Q", "después ya no se sabe cuáles eran de esta sesión");
  } else if (!/premiereAbierto\(\)\s*===\s*false/.test(cReiniciar)) {
    mal("el cierre no se juzga con `premiereAbierto() === false`", "un `ps` que no contestó daría a Premiere por cerrado");
  } else if (!/ponerTraba\(/.test(ramaCartel) || !/return false/.test(ramaCartel)) {
    mal("un cartel al REABRIR no traba el transporte",
        "con Link Media puesto el panel contesta igual y el reinicio siguiente se cuelga en el Cmd+Q");
  } else {
    ok("`premiereAbierto` acierta en las dos direcciones, `ps` va con `comm`, los auxiliares son los de esta sesión y un cartel al reabrir traba");
  }
}

/*
 * EL MACRO QUE APUNTA AL PROCESO EQUIVOCADO (2026-10-01). Keyboard Maestro resolvió «Adobe Premiere Pro 2026»
 * al TeamProjectsLocalHub —un auxiliar que vive adentro del mismo .app—, el macro se abortó, el Cmd+Q no
 * salió y el reinicio trabó el transporte culpando a un cartel. Se EJECUTAN `falloDelMacro` contra un log de
 * KM de mentira y `cerrarConGuarda` con `open` y `osascript` de mentira: la guarda del bundle id tiene que ir
 * ANTES del `do script` en el MISMO AppleScript, porque un Cmd+Q a la app del frente cierra la que esté ahí.
 */
titulo("recargar.js ve que el macro de cierre falló y cierra por la otra vía, con guarda");
{
  const fFallo = cuerpoDeFuncion(srcRecargar, "function falloDelMacro(");
  const fGuarda = cuerpoDeFuncion(srcRecargar, "async function cerrarConGuarda(");
  const plist = (/const PLIST_CMDQ = `([\s\S]*?)`;/.exec(srcRecargar) || [])[1];
  const r = (() => {
    if (!fFallo || !fGuarda || !plist) return { error: "falta falloDelMacro, cerrarConGuarda o PLIST_CMDQ" };
    const guion = `
      const vm = require("vm");
      const viejo = "2026-10-01 11:00:00 Activate Application cannot activate application X in macro “Cerrar Premiere” (viejo)\\n";
      const nuevo = "2026-10-01 11:57:32 Execute macro “Cerrar Premiere” from trigger Do Script\\n" +
        "2026-10-01 11:57:32 Action 9 failed: algo en macro “Otro”\\n" +
        "2026-10-01 11:57:32 Activate Application cannot activate application Adobe Premiere Pro 2026 in macro “Cerrar Premiere” (while executing Activate).\\n";
      const log = Buffer.from(viejo + nuevo);
      const mk = (leer) => { const ctx = { KM_LOG: "/km.log", fs: { readFileSync: leer } }; vm.runInNewContext(${JSON.stringify(fFallo)} + "\\nthis.f = falloDelMacro;", ctx); return ctx.f; };
      const f = mk(() => log), roto = mk(() => { throw new Error("no"); });
      const exito = "2026-10-01 12:30:00 Execute macro “Cerrar Premiere” from trigger Do Script\\n";
      const fExito = mk(() => Buffer.from(viejo + exito));
      const guarda = async (contesta, abre) => {
        const scripts = [], abiertos = [];
        const ctx = { APP_PREMIERE: "/A.app", BUNDLE_PREMIERE: "com.adobe.PremierePro.26", PLIST_CMDQ: ${JSON.stringify(plist)},
          dormir: async () => {}, path: require("path"), fs: { writeFileSync: () => {} },
          require: (m) => m === "os" ? { tmpdir: () => "/tmp" } : { execFileSync: (c, a) => { abiertos.push([c].concat(a).join(" ")); if (abre === false) throw new Error("no abre"); } },
          osa: (sc) => { scripts.push(sc); return contesta; } };
        vm.runInNewContext(${JSON.stringify(fGuarda)} + "\\nthis.g = cerrarConGuarda;", ctx);
        return { r: await ctx.g(), scripts, abiertos };
      };
      (async () => console.log(JSON.stringify({
        fallo: f(Buffer.byteLength(viejo), "Cerrar Premiere"), sinFallo: f(log.length, "Cerrar Premiere"),
        corrioBien: fExito(Buffer.byteLength(viejo), "Cerrar Premiere"),
        todo: f(0, "Cerrar Premiere"), roto: roto(0, "Cerrar Premiere"), sinDesde: f(null, "Cerrar Premiere"),
        enviado: await guarda("ENVIADO"), otra: await guarda("NO: al frente está com.anthropic.claudefordesktop"),
        noAbre: await guarda("ENVIADO", false) })))();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  })();
  const c = srcRecargar.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const iMacro = c.search(/do script[^\n]*MACRO_CERRAR/), iFallo = c.indexOf("falloDelMacro(km0"), iGuarda = c.indexOf("await cerrarConGuarda()");
  const sc = r.enviado && r.enviado.scripts[0] || "";
  const iIf = sc.indexOf('if b is "com.adobe.PremierePro.26" then'), iDo = sc.indexOf("do script x");
  if (r.error) mal("las piezas nuevas de recargar.js no se pudieron ejecutar", r.error);
  else if (!/cannot activate application Adobe Premiere Pro 2026/.test(r.fallo || "") || r.sinFallo !== "" || r.corrioBien !== "" ||
           r.roto !== null || r.sinDesde !== null) {
    mal("`falloDelMacro` no encuentra la falla del macro DESPUÉS del disparo, o inventa una", JSON.stringify(r).slice(0, 300));
  } else if (!/viejo/.test(r.todo || "") && !/while executing/.test(r.todo || "")) {
    mal("`falloDelMacro` no lee el log desde el principio cuando se le pide", JSON.stringify(r.todo));
  } else if (iIf === -1 || iDo === -1 || iIf > iDo || !/process tokens "%ApplicationBundleID%1%"/.test(sc)) {
    mal("el Cmd+Q de `cerrarConGuarda` no va detrás de la guarda del bundle id, en el mismo AppleScript",
        "a la app del frente, sin guarda, un Cmd+Q cierra la que esté ahí —Claude incluida— · " + sc.slice(0, 200));
  } else if (r.enviado.r.enviado !== true || !/^open -a \/A\.app$/.test(r.enviado.abiertos[0] || "") ||
             r.otra.r.enviado !== false || !/al frente está/.test(r.otra.r.detalle) || r.noAbre.r.enviado !== false || r.noAbre.scripts.length) {
    mal("`cerrarConGuarda` no activa por LaunchServices, no informa cuando la guarda frena, o manda la tecla sin haber activado",
        JSON.stringify({ enviado: r.enviado.r, otra: r.otra.r, noAbre: r.noAbre }));
  } else if (!/SimulateKeystroke/.test(r.enviado.scripts.length ? plistOk(plist) : "") ) {
    mal("el plist del Cmd+Q no es la tecla medida", "KeyCode 12 con Cmd (256), a la app del frente");
  } else if (iMacro === -1 || iFallo === -1 || iGuarda === -1 || !(iMacro < iFallo && iFallo < iGuarda)) {
    mal("el reinicio no mira el log de KM después del macro, o no cierra por la otra vía cuando falló");
  } else {
    ok("recargar.js lee la falla del macro en el log de KM y cierra con LaunchServices y un Cmd+Q detrás de la guarda del bundle id");
  }
  function plistOk(t) { return /<key>KeyCode<\/key>\s*<integer>12<\/integer>/.test(t) && /<key>Modifiers<\/key>\s*<integer>256<\/integer>/.test(t) && /<string>Front<\/string>/.test(t) ? "SimulateKeystroke" : ""; }
}

/* ---------- final ---------- */

console.log("");
const MOTORES_ESPERADOS = ["premiere", "scribe", "whisper"];

titulo("audio.js: la key del entorno, el tiempo de FUENTE, y un umbral que no se transfiere");

/*
 * Seis propiedades de `herramientas/audio.js`. Las seis salen de algo que se
 * rompio el 2026-09-21 al escribirla, y las seis rompen EN SILENCIO: la
 * herramienta sigue contestando, con un dato peor.
 */
{
  const ruta = path.join(raiz, "herramientas/audio.js");
  const src = fs.readFileSync(ruta, "utf8");
  // Sin comentarios: este repo ya tuvo cinco guardas que matchearon su propia prosa.
  const limpio = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  /* Devuelve el cuerpo de una funcion por LLAVES BALANCEADAS, no por tamano de
   * ventana: cortar N caracteres ya hizo fallar dos guardas de este archivo, una
   * por medir de mas y otra por medir de menos. */
  function cuerpoDe(txt, firma) {
    const i = txt.indexOf(firma);
    if (i === -1) return null;
    let j = txt.indexOf("{", i);
    if (j === -1) return null;
    let n = 0;
    for (let k = j; k < txt.length; k++) {
      if (txt[k] === "{") n++;
      else if (txt[k] === "}" && --n === 0) return txt.slice(j, k + 1);
    }
    return null;
  }

  const scribe = cuerpoDe(limpio, "async function palabrasScribe");
  const prem = cuerpoDe(limpio, "async function palabrasPremiere");
  const main = cuerpoDe(limpio, "async function main");

  // 1 — la key SOLO del entorno. Por argumento queda visible en `ps`.
  if (!scribe) mal("audio.js: no encuentro `palabrasScribe`");
  else if (!/process\.env\.ELEVENLABS_API_KEY/.test(scribe))
    mal("audio.js: `palabrasScribe` no lee la key de $ELEVENLABS_API_KEY");
  else if (/cfg\.(key|apiKey|token)|--key/.test(limpio))
    mal("audio.js: la key se puede pasar por argumento", "queda visible en `ps` mientras dura el pedido");
  else ok("audio.js: la key de ElevenLabs sale solo del entorno");

  // 2 — tiempo de FUENTE. `desde`/`hasta` son de TIMELINE si el medio esta montado.
  if (!prem) mal("audio.js: no encuentro `palabrasPremiere`");
  else if (!/desdeFuente/.test(prem) || !/hastaFuente/.test(prem))
    mal("audio.js: `palabrasPremiere` no usa desdeFuente/hastaFuente",
        "esta herramienta promete segundos de la FUENTE; con el medio montado, `desde` es del TIMELINE y todo lo que corte contra eso cae en otro lado");
  else ok("audio.js: los tiempos de Premiere salen del tiempo de FUENTE");

  // 3 — dura y confianza no se tiran. Premiere las da y la primera version las perdia.
  if (prem && (!/w\.confianza/.test(prem) || !/w\.finDeOracion/.test(prem)))
    mal("audio.js: `palabrasPremiere` descarta la confianza o el finDeOracion que Premiere SI devuelve");
  else if (prem) ok("audio.js: se conservan la confianza y el finDeOracion nativos");

  // 4 — el umbral esta medido sobre premiere. Scribe devuelve logprob: marcaria el 100%.
  if (!main) mal("audio.js: no encuentro `main`");
  else {
    const i = main.indexOf("UMBRAL_CONFIANZA");
    const antes = i === -1 ? "" : main.slice(Math.max(0, i - 260), i);
    if (i === -1) mal("audio.js: `main` no usa UMBRAL_CONFIANZA");
    else if (!/motor\s*===\s*"premiere"/.test(antes))
      mal("audio.js: el umbral de confianza se aplica a CUALQUIER motor",
          "esta medido solo contra Premiere; Scribe devuelve logprob y el umbral marcaria el 100% de las palabras");
    else ok("audio.js: el umbral de confianza se aplica solo al motor donde se midio");
  }

  // 5 — los modelos de whisper NO se exigen a los otros motores: rechazar uso correcto es el peor fallo.
  if (main) {
    const i = main.indexOf("cfg.modelo");
    const antes = i === -1 ? "" : main.slice(Math.max(0, i - 300), i);
    if (i === -1) mal("audio.js: `main` no chequea el modelo de whisper");
    else if (!/motor\s*===\s*"whisper"/.test(antes))
      mal("audio.js: el chequeo de los modelos de whisper corre para todos los motores",
          "haria rebotar a `--motor premiere`, que no los usa");
    else ok("audio.js: los modelos de whisper se exigen solo en la rama de whisper");
  }

  // 6 — el achaque del motor va en el RESUMEN, no solo en el JSON.
  if (!/ACHAQUES\s*=\s*{/.test(limpio)) mal("audio.js: no existe la tabla ACHAQUES");
  else if (!MOTORES_ESPERADOS.every((m) => new RegExp("\\b" + m + ":").test(limpio.slice(limpio.indexOf("ACHAQUES")))))
    mal("audio.js: ACHAQUES no cubre los tres motores");
  else if (!main || !/ACHAQUES\[cfg\.motor\]/.test(main))
    mal("audio.js: el resumen no nombra el achaque del motor",
        "un dato que esta en la respuesta y no en el resumen es un dato que no esta");
  else ok("audio.js: el resumen dice que NO puede el motor elegido");

  /* 8 — el resumen nombra LOS TRES archivos. Se calculaban y no se imprimian, asi que la
   * herramienta escribia tres y nombraba uno; sin `--destino` escribe al lado del medio y eso
   * dejo dos archivos dentro de una carpeta de crudos sin que nada lo dijera. */
  if (main && (!/\$\{paraPremiere\}/.test(main) || !/\$\{srt\}/.test(main)))
    mal("audio.js: el resumen no nombra el .srt y el .premiere.json que acaba de escribir",
        "sin `--destino` se escriben al lado del medio, y nadie se entera");
  else if (main && !/cfg\.destino \?/.test(main))
    mal("audio.js: el resumen no avisa que sin `--destino` escribe al lado del medio");
  else if (main) ok("audio.js: el resumen nombra los tres archivos y donde quedaron");

  // 7 — `flojas` arranca en null y no en 0: cero diria "esta todo bien" sobre algo que no se midio.
  if (main && /const flojas\s*=\s*0\b/.test(main))
    mal("audio.js: `flojas` arranca en 0", "cero informa 'ninguna palabra floja' sobre un motor que no mide confianza");
  else if (main) ok("audio.js: `flojas` es null cuando el motor no informa confianza");
}

titulo("colocar_fragmentos: la grilla NO se redondea a 3 decimales (rompe fuera de 25/50fps)");

/*
 * Medido el 2026-09-21 armando dos secuencias a 30fps: `cuadro()` hacia
 * `.toFixed(3)` sobre `Math.round(t/F)*F`, y a 25fps el cuadro mide 0,04 —tres
 * decimales exactos— pero a 30fps mide 0,0333..., asi que el redondeo vuelve a
 * sacar el valor de la grilla. Dejo huecos de 0,01 frame que `revisar` marco.
 *
 * Subframe no es cosmetico en este repo: Premiere recuantiza al primer arrastre y
 * el vinculo video-audio se deduce por rango EXACTO, asi que un clip subframe
 * pierde su audio en el siguiente `editar`.
 */
{
  const ruta = path.join(raiz, "herramientas/colocar_fragmentos.js");
  const src = fs.readFileSync(ruta, "utf8");
  const limpio = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  const m = limpio.match(/const cuadro = [^;]+;/);
  if (!m) mal("colocar_fragmentos: no encuentro `cuadro`");
  else if (/toFixed/.test(m[0]))
    mal("colocar_fragmentos: `cuadro` redondea a decimales fijos",
        "exacto solo a 25/50fps; a 30fps saca el valor de la grilla y deja subframe");
  else if (!/Math\.round\([^)]*\/\s*F\s*\)\s*\*\s*F/.test(m[0]))
    mal("colocar_fragmentos: `cuadro` no cuantiza a la grilla de la secuencia");
  else ok("colocar_fragmentos: `cuadro` cuantiza sin redondear a decimales");

  /* Y los out-point de fuente, que se calculan aparte y tenian el mismo patron. */
  const sobran = (limpio.match(/\.dura\)\.toFixed\(/g) || []).length;
  if (sobran) mal("colocar_fragmentos: " + sobran + " calculo(s) de out-point todavia usan toFixed sobre la duracion",
                  "reintroduce el subframe que `cuadro` acaba de evitar");
  else ok("colocar_fragmentos: los out-point de fuente tampoco se redondean");
}

titulo("colocar_fragmentos: --limpiar rebota ANTES de borrar, y su tope sale del panel");

/*
 * Medido el 2026-09-20 rearmando un videoclip de 58 clips por pista: `--limpiar` saco 5, la 6ta
 * llamada rebotó contra la guarda de rafaga de `borrar`, y el chequeo posterior aborto con la
 * pista A MEDIO BARRER. Las dos guardas hicieron lo suyo y el resultado fue el peor posible:
 * cinco clips destruidos para despues negarse.
 *
 * A ~505 ms por llamada el 6to borrado cae a los ~2,5s, muy dentro de la ventana de 60s, asi que
 * un barrido de mas de BORRAR_TOPE clips **no puede terminar nunca**. Se cuenta antes.
 */
{
  const rutaTool = path.join(raiz, "herramientas/colocar_fragmentos.js");
  const rutaPanel = path.join(raiz, "plugin/lib/comandos.js");
  const src = fs.readFileSync(rutaTool, "utf8");
  const limpio = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const panel = fs.readFileSync(rutaPanel, "utf8");

  // 1 — el tope se DERIVA: dos numeros sueltos se desincronizan y nadie lo nota.
  const mPanel = panel.match(/const BORRAR_TOPE\s*=\s*(\d+)/);
  const mTool = limpio.match(/const TOPE_BARRIDO\s*=\s*(\d+)/);
  if (!mPanel) mal("no encuentro `BORRAR_TOPE` en el panel: la guarda del barrido no se puede cotejar");
  else if (!mTool) mal("colocar_fragmentos: no existe `TOPE_BARRIDO`");
  else if (mPanel[1] !== mTool[1])
    mal("colocar_fragmentos: TOPE_BARRIDO (" + mTool[1] + ") no coincide con BORRAR_TOPE del panel (" + mPanel[1] + ")",
        "con el tope alto la herramienta arranca un barrido que `borrar` va a cortar por la mitad");
  else ok("colocar_fragmentos: el tope del barrido es el mismo que el de `borrar` (" + mTool[1] + ")");

  /* El bloque de --limpiar por LLAVES BALANCEADAS. Cortar N caracteres ya hizo fallar tres
   * guardas de este archivo, dos por medir de mas y una por medir de menos. */
  function bloqueDe(txt, ancla) {
    const i = txt.indexOf(ancla);
    if (i === -1) return null;
    let j = txt.indexOf("{", i);
    if (j === -1) return null;
    let n = 0;
    for (let k = j; k < txt.length; k++) {
      if (txt[k] === "{") n++;
      else if (txt[k] === "}" && --n === 0) return txt.slice(j, k + 1);
    }
    return null;
  }
  const cuerpo = bloqueDe(limpio, 'if (flag("limpiar"))');

  // 2 — el rechazo va ANTES del bucle. Es TODA la correccion: no empezar lo que no se puede terminar.
  if (!cuerpo) mal("colocar_fragmentos: no encuentro el bloque de --limpiar");
  else {
    const iRechazo = cuerpo.indexOf("TOPE_BARRIDO");
    const iBucle = cuerpo.search(/for\s*\(\s*let i = cs\.length/);
    /* Se exige la COMPARACION viva, no que el token aparezca: con `if (false)` el identificador
     * y el `process.exit` siguen ahi y una guarda por presencia pasaria con el rebote desarmado.
     * Es la familia que este repo ya pago cinco veces. */
    const comparaVivo = /cs\.length\s*>\s*TOPE_BARRIDO/.test(cuerpo);
    if (iRechazo === -1 || !comparaVivo) mal("colocar_fragmentos: --limpiar no compara cs.length contra TOPE_BARRIDO");
    else if (iBucle === -1) mal("colocar_fragmentos: no encuentro el bucle de borrado");
    else if (iRechazo > iBucle)
      mal("colocar_fragmentos: el chequeo del tope corre DESPUES de empezar a borrar",
          "asi la pista queda a medio barrer, que es el daño que la guarda existe para evitar");
    else if (!/process\.exit\(1\)/.test(cuerpo.slice(iRechazo, iBucle)))
      mal("colocar_fragmentos: el chequeo del tope no ABORTA", "avisar y seguir barre igual");
    else ok("colocar_fragmentos: --limpiar cuenta y rebota antes de borrar el primer clip");

    // 3 — y si igual falla uno, se corta: 53 intentos mas que rebotan no aportan nada.
    const bucle = bloqueDe(cuerpo.slice(iBucle < 0 ? 0 : iBucle), "for");
    if (bucle && !/catch[\s\S]*?\bbreak\s*;/.test(bucle))
      mal("colocar_fragmentos: el bucle de borrado NO corta en el primer rechazo",
          "sigue intentando con la pista ya a medio barrer");
    else if (bucle) ok("colocar_fragmentos: el barrido corta en el primer rechazo");
  }
}

titulo("Las herramientas MCP RECHAZAN una clave inventada, en vez de descartarla");

/*
 * El panel tiene `PARAMS_DE`, que rebota un parametro que el verbo no lee. **Desde las
 * herramientas MCP era INALCANZABLE**: `inputSchema` se declaraba como un shape de zod, y zod
 * por defecto DESCARTA en silencio lo que no esta declarado, asi que la clave inventada nunca
 * llegaba al panel.
 *
 * Medido con zod 4.4.3: z.object({nombre}).parse({nombre:"X", audio:true}) -> {"nombre":"X"}.
 * Y cobrado tres veces en una sola sesion: `seleccionar` con `audio` selecciono el clip de VIDEO
 * e informo exito, `secuencias` con `activar` contesto como si nada, y una de las tres llevo a un
 * diagnostico equivocado. Es el mismo agujero que ya tuvo la guarda `proyecto`.
 */
{
  const src = fs.readFileSync(path.join(raiz, "server/index.js"), "utf8");
  const limpio = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  const conGuarda = (limpio.match(/inputSchema:\s*soloEstas\(\{/g) || []).length;
  const sinGuarda = (limpio.match(/inputSchema:\s*\{/g) || []).length;
  const tools = (limpio.match(/server\.registerTool\(/g) || []).length;

  if (sinGuarda) {
    mal(sinGuarda + " herramienta(s) MCP declaran `inputSchema` como shape pelado",
        "zod DESCARTA en silencio las claves que no estan en el schema, asi que `PARAMS_DE` del panel no las ve");
  } else if (!conGuarda) {
    mal("ninguna herramienta MCP usa `soloEstas`");
  } else if (conGuarda !== tools) {
    mal("hay " + tools + " registerTool y solo " + conGuarda + " con `soloEstas`");
  } else {
    ok("las " + conGuarda + " herramientas MCP rechazan claves que no declararon");
  }

  /* Y que `soloEstas` de verdad ENDUREZCA: sin `.strict()` el helper existe y no hace nada,
   * que es la guarda por presencia que este repo ya pago seis veces. */
  const m = limpio.match(/function soloEstas\(shape\)\s*\{[\s\S]*?\n\}/);
  if (!m) mal("no encuentro `soloEstas` en server/index.js");
  else if (!/\.strict\(\)/.test(m[0]))
    mal("`soloEstas` no llama a `.strict()`", "sin eso devuelve un objeto que descarta igual");
  else ok("`soloEstas` endurece el schema con `.strict()`");
}

titulo("recargar.js: CERO proyectos abiertos no es un fallo");

/*
 * Encontrado usandolo el 2026-09-21. Con Premiere abierto y SIN proyecto, `--reiniciar`
 * contestaba "NO se pudo guardar antes de cerrar: No hay un proyecto abierto · no cierro nada,
 * guardá vos y volvé a intentar" — pidiendo guardar algo que no existe.
 *
 * Es el peor modo de fallo de una guarda: rechazar uso correcto. Y el caso rechazado era el MAS
 * seguro de todos, porque sin proyecto no hay nada que perder ni nada que reabrir.
 *
 * Se decide por el CONTEO de `proyectosAbiertos`, no por el texto del error — juzgar por el
 * mensaje es lo que este repo tiene prohibido desde su primera linea. Y la duda NO se resuelve
 * a favor de cerrar: si el conteo no se pudo leer queda en `null` y el rechazo se mantiene.
 */
{
  const src = fs.readFileSync(path.join(raiz, "herramientas/recargar.js"), "utf8");
  const limpio = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  if (!/cuantosAbiertos\s*=\s*abiertos\.length/.test(limpio))
    mal("recargar.js: no registra CUANTOS proyectos habia abiertos");
  else if (!/const sinProyecto = cuantosAbiertos === 0/.test(limpio))
    mal("recargar.js: no distingue 'cero proyectos' de 'el guardado fallo'",
        "sin eso rechaza el caso mas seguro que hay");
  else if (/let cuantosAbiertos = 0/.test(limpio))
    mal("recargar.js: `cuantosAbiertos` arranca en 0 y no en null",
        "un conteo que no se pudo leer pasaria por 'no hay proyectos' y cerraria a ciegas");
  else if (!/if \(!ruta && !sinProyecto\)/.test(limpio))
    mal("recargar.js: aborta por falta de ruta aunque no hubiera proyecto");
  else if (!/ruta \? \[ruta\] : \["-a"/.test(limpio))
    mal("recargar.js: reabre con una ruta que puede ser null",
        "`open` con null tira, y abrir un proyecto que no habia seria peor");
  else ok("recargar.js: sin proyecto abierto reinicia igual, y la duda NO cierra");
}

titulo("Los cuatro defectos reportados por una sesion real (2026-09-21)");

{
  const src = fs.readFileSync(path.join(raiz, "plugin/lib/comandos.js"), "utf8");
  const limpio = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const trans = cuerpoDeFuncion(limpio, "async function transicion");
  const expo  = cuerpoDeFuncion(limpio, "async function exportar");

  /* #2 — el handle se CALCULA y se avisa. El verbo no puede releer la transicion (los items
   * de getTrackItems(TRANSITION) son null, remedido con las tres formas), pero si puede saber
   * de antemano que el fundido pedido no entra. Sin esto informa 1s y salen 0,5. */
  if (!trans) mal("no encuentro `transicion`");
  else if (!/getMedia\(\)/.test(trans))
    mal("`transicion` no lee la duracion del medio", "sin eso no puede calcular el handle: `ClipProjectItem` no expone ninguna duracion");
  else if (!/avisoHandle/.test(trans))
    mal("`transicion` calcula el handle y no lo avisa", "un dato que no esta en el resumen es un dato que no esta");
  else if (!/EL HANDLE NO DA/.test(trans))
    mal("`transicion` no nombra el caso en que el handle no alcanza");
  else ok("`transicion` calcula el handle de los dos lados y avisa cuando no da");

  /* #4 — la cola se pide más de una vez si AME ignoró el pedido: `launchEncoder` devuelve true antes
   * de que esté listo. Pero desde el 2026-10-01, MIRANDO el log antes de cada pedido: repetirlo sobre
   * una cola que ya arrancó la pausa. El comportamiento lo ejecuta el test de `exportar`, arriba. */
  if (!expo) mal("no encuentro `exportar`");
  else if (expo.indexOf("leerLogAME(") === -1 || expo.indexOf("leerLogAME(") > expo.indexOf("startBatchEncode()"))
    mal("`exportar` pide arrancar la cola sin mirar antes su estado en el log de Media Encoder",
        "con la cola corriendo el pedido la PAUSA, y con la cola en pausa la reanuda");
  else if (!/arranque\.intentos\.push/.test(expo))
    mal("`exportar` no registra los intentos de arranque");
  else ok("`exportar` mira la cola antes de pedir el arranque y registra los intentos");

  /* #3 — el verbo existe, no asume, y no toca nada si ya estaba limpia. */
  const limp = cuerpoDeFuncion(limpio, "async function limpiarRangos");
  if (!limp) mal("no existe el verbo `limpiarRangos`");
  else if (!/yaEstabaLimpia: true/.test(limp))
    mal("`limpiarRangos` no distingue 'ya estaba limpia' de 'la limpie'");
  else if (!/No se pudieron leer los in\/out/.test(limp))
    mal("`limpiarRangos` trata un fallo de lectura como 'no tenia marca'",
        "informar que ya estaba limpia sobre una secuencia que no se pudo mirar es el falso negativo de siempre");
  else ok("`limpiarRangos` existe, relee para el veredicto y no asume cuando no pudo leer");
}

/* ---------- los pendientes del plugin cerrados el 2026-09-23 ---------- */

/*
 * Tres arreglos que se midieron en vivo en el proyecto de prueba, con el antes y el despues:
 *
 *  - `frame` espera a que el PNG CIERRE (el chunk IEND), no a que exista. Con la espera vieja, un
 *    cuadro de 1920 salio de 1,38 MB sobre 2,28 y sin IEND; con la nueva, cinco de cinco enteros, y
 *    tres de ellos estaban a medio escribir en la primera lectura.
 *  - `armarSecuencia` pone el FORMATO DEL RELOJ con los fps y lo relee. `setVideoDisplayFormat` con
 *    el numero contesta la transaccion en `true` y no cambia nada; entra el objeto del getter con
 *    `.type` cambiado. Y `estado` lee el reloj, que es lo que hubiera mostrado lo del evento.
 *  - `armarSecuencia` informa el nombre que QUEDO: Premiere corta lo que va despues del ultimo punto
 *    ("PRUEBA reloj 29.97" quedo "PRUEBA reloj 29"), y el resumen decia el pedido.
 *
 * Por POSICION y sin comentarios, cada uno verificado por mutacion.
 */
titulo("`frame` entero, el reloj con los fps y el nombre releído");
{
  const sinComentarios = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const cuerpoDe = (nombre) => {
    const d = srcComandos.indexOf("async function " + nombre + "(");
    return d === -1 ? "" : sinComentarios(srcComandos.slice(d, srcComandos.indexOf("\n}\n", d) + 2));
  };

  const fr = cuerpoDe("frame");
  const iEspera = fr.search(/buscarArchivo\s*\(/);
  const iLee = fr.search(/archivo\.read\s*\(/);
  const iBucle = fr.lastIndexOf("while (", iLee);
  const iCompletoAntesDeDevolver = fr.search(/if\s*\(\s*!\s*completo\s*\)/);
  const iDevuelve = fr.search(/pngBase64\s*:/);
  if (!/pngCompleto\s*\(\s*buffer\s*\)/.test(fr)) {
    mal("`frame` no mira que el PNG haya CERRADO", "esperar a que el archivo exista lo lee a medio escribir");
  } else if (iBucle === -1 || iBucle < iEspera) {
    mal("`frame` lee el PNG una sola vez", "si en esa lectura no cerro, no hay segunda: devuelve medio cuadro");
  } else if (iCompletoAntesDeDevolver === -1 || iCompletoAntesDeDevolver > iDevuelve) {
    mal("`frame` devuelve el cuadro sin exigir que haya cerrado", "un PNG sin IEND tiene que ser un fallo dicho, no una imagen");
  } else if (!/0x49[\s\S]{0,60}0x45[\s\S]{0,60}0x4E[\s\S]{0,60}0x44/.test(sinComentarios(srcComandos.slice(srcComandos.indexOf("function pngCompleto("), srcComandos.indexOf("function pngCompleto(") + 600)))) {
    mal("`pngCompleto` no busca el chunk IEND");
  } else {
    ok("`frame` relee hasta que el PNG cierre, y no devuelve uno a medias");
  }

  const pa = cuerpoDe("ponerAjustes");
  const iPone = pa.search(/setVideoDisplayFormat\s*\(/);
  if (iPone === -1) {
    mal("`ponerAjustes` no pone el formato del RELOJ", "los fps cambian y el reloj queda el del material: la regla cuenta mal");
  } else if (!/leerReloj\s*\(/.test(pa.slice(iPone))) {
    mal("`ponerAjustes` no relee el reloj después de ponerlo", "`setVideoDisplayFormat` con el número dice true y no cambia nada");
  } else if (!/leerReloj\s*\(/.test(cuerpoDe("estado"))) {
    mal("`estado` no lee el reloj", "\"@ 30fps\" era verdad en el evento: lo que estaba mal era lo que no decía");
  } else {
    ok("el reloj se pone con los fps, se relee, y `estado` lo informa");
  }

  const ar = cuerpoDe("armarSecuencia");
  if (!/nueva\.name\b/.test(ar)) {
    mal("`armarSecuencia` no relee el nombre de la secuencia", "Premiere corta lo que va después del último punto");
  } else if (/secuencia\s*:\s*nombre\s*,/.test(ar)) {
    mal("`armarSecuencia` devuelve el nombre PEDIDO en `secuencia`", "buscarla después por ese nombre no la encuentra");
  } else {
    ok("`armarSecuencia` informa el nombre que quedó, no el pedido");
  }
}

/*
 * `frame` CON CUADROS LENTOS (2026-10-31, un reporte de uso). Con Luminary y un light leak encima el PNG
 * tardaba más que los 5 s que se le daban a cada carpeta: las tres decían "sin archivo", cada intento
 * encolaba otro render, y los PNG llegaban igual, tarde, a la carpeta del proyecto del editor y al temp.
 * Y el nombre era sólo el tick: un tardío lo encontraba entero cualquier `frame` posterior en el mismo
 * punto, de otra secuencia, y lo devolvía como el cuadro pedido. `frame` se EJECUTA contra un Premiere de
 * mentira que escribe cada PNG cuando el escenario dice, con un reloj de mentira —cada setTimeout corre
 * cuando le toca— y un disco que dice qué quedó. Cada PNG lleva en el primer byte la llamada que lo pidió:
 * así se ve de quién es el cuadro devuelto, no sólo que hubo uno.
 */
titulo("`frame`: un PNG tardío no pasa por el cuadro pedido, y no queda tirado");
{
  const fuentes = ["async function frame(", "async function carpetasCandidatas(", "async function buscarArchivo(",
    "function pngCompleto(", "function aBase64(", "async function barrerFramesSueltos(", "function anotarFramesSueltos(",
    "function dirname("].map((f) => cuerpoDeFuncion(srcComandos, f));
  const consts = (srcComandos.match(/^const FRAMES?_[A-Z_]+ = [^\n]*$/gm) || []).join("\n");
  const casos = (() => {
    if (fuentes.some((f) => !f) || !/FRAME_ESPERA_MS/.test(consts) || !/FRAMES_SUELTOS/.test(consts)) {
      return { error: "falta `frame`, uno de sus auxiliares, `FRAME_ESPERA_MS` o `FRAMES_SUELTOS`" };
    }
    const guion = `
      const vm = require("vm"), fuentes = ${JSON.stringify(fuentes)}, consts = ${JSON.stringify(consts)};
      const SIS = "/var/T", PLUG = "/var/T/Adobe/UXP/x", PROY = "/Proy";
      const IEND = [0, 0, 0, 0, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82];
      const mundo = () => {
        const reloj = { ahora: 1.8e12, cola: [] }, disco = new Map(), llamadas = [];
        let escenario = {}, marca = 0;
        // Lo que hay en una ruta ahora: la última escritura que ya llegó y que nadie borró después.
        const visible = (f) => f.escrituras.filter((e) => e.aparece <= reloj.ahora && e.aparece > f.borrado)
          .sort((a, b) => b.aparece - a.aparece)[0];
        const ctx = {
          SESION: { exportes: 0, frames: 0 },
          ppro: { Exporter: { exportSequenceFrame: async (seq, ph, nombre, dirBarra) => {
            const dir = dirBarra.replace(/\\/$/, "");
            llamadas.push(dir);
            if (escenario.tira === true || (escenario.tira || []).includes(dir)) throw new Error("Illegal Parameter type");
            /*
             * Cada ruta guarda TODAS sus escrituras, no la última pedida: dos pedidos al mismo nombre son
             * dos renders, y el que termina primero es el que está en disco. Con un registro por ruta, el
             * pedido nuevo pisaba al viejo antes de que existiera, y un nombre sin sello pasaba la prueba.
             */
            const d = escenario.demora[dir];
            if (d != null) {
              const r = dir + "/" + nombre, f = disco.get(r) || { escrituras: [], borrado: -Infinity };
              f.escrituras.push({ marca, aparece: reloj.ahora + d,
                cierra: escenario.nuncaCierra === dir ? Infinity : reloj.ahora + d });
              disco.set(r, f);
            }
            return true;
          } } },
          uxp: { storage: { formats: { binary: "bin" }, localFileSystem: {
            getTemporaryFolder: async () => ({ nativePath: PLUG + "/" }),
            getEntryWithUrl: async (url) => {
              const ruta = url.replace(/^file:/, ""), f = disco.get(ruta), e = f && visible(f);
              if (!e) throw new Error("no existe");
              return { nativePath: ruta,
                read: async () => new Uint8Array([e.marca, 1, 2, 3].concat(reloj.ahora >= e.cierra ? IEND : [])).buffer,
                delete: async () => { f.borrado = reloj.ahora; } };
            } } } },
          getProyectoYSecuencia: async () => ({ project: { path: PROY + "/P.prproj" }, sequence: { name: "S",
            getSettings: async () => ({ getVideoFrameRect: async () => ({ width: 1920, height: 1080 }) }),
            getPlayerPosition: async () => ({ ticks: "46611936000000" }) } }),
          Date: { now: () => reloj.ahora },
          setTimeout: (f, ms) => { reloj.cola.push({ en: reloj.ahora + (ms || 0), f }); }
        };
        vm.runInNewContext(consts + "\\n" + fuentes.join("\\n") + "\\nthis.f = frame;", ctx);
        // Corre los relojes hasta que la llamada termine, o, sin llamada, hasta \`hasta\`.
        const correr = async (promesa, hasta) => {
          let fin = false;
          if (promesa) promesa.then(() => { fin = true; }, () => { fin = true; });
          for (let v = 0; v < 200000; v++) {
            await new Promise((r) => setImmediate(r));
            if (promesa && fin) return;
            reloj.cola.sort((a, b) => a.en - b.en);
            const t = reloj.cola[0];
            if (!t || (!promesa && t.en > hasta)) break;
            reloj.cola.shift(); reloj.ahora = Math.max(reloj.ahora, t.en); t.f();
          }
          if (!promesa) reloj.ahora = Math.max(reloj.ahora, hasta);
        };
        const pedir = async (esc) => {
          escenario = esc; marca++;
          const t0 = reloj.ahora, desde = llamadas.length, out = {};
          const p = ctx.f({ ancho: 270 });
          p.then((r) => { out.resumen = r.resumen; out.marca = Buffer.from(r.pngBase64, "base64")[0]; },
                 (e) => { out.error = String(e.message || e); });
          await correr(p);
          await new Promise((r) => setImmediate(r));
          out.duracion = reloj.ahora - t0;
          out.carpetas = llamadas.slice(desde);
          return out;
        };
        // Diez minutos después, ¿qué quedó en disco que nadie borró?
        const quedan = async () => {
          await correr(null, reloj.ahora + 10 * 60 * 1000);
          return [...disco.entries()].filter(([, f]) => visible(f)).map(([r]) => r);
        };
        return { pedir, quedan };
      };
      (async () => {
        const out = {};
        let m = mundo();
        out.rapido = await m.pedir({ demora: { [SIS]: 2000 } });
        out.rapido.quedan = await m.quedan();
        // Lo medido el 2026-11-02 con un S_Beauty sobre un 4K: el primer render, 9,4 y 11,1 s...
        m = mundo();
        out.beauty = await m.pedir({ demora: { [SIS]: 11100, [PLUG]: 11100, [PROY]: 11100 } });
        out.beauty.quedan = await m.quedan();
        // ...y dos de doce que no escribieron NUNCA, con el pedido siguiente llegando en 0,5 s.
        m = mundo();
        out.perdido = await m.pedir({ demora: { [PLUG]: 500, [PROY]: 500 } });
        // Los dos temporales no aceptan el pedido: ahí sí va la carpeta del proyecto.
        m = mundo();
        out.sinPermiso = await m.pedir({ demora: { [PROY]: 1000 }, tira: [SIS, PLUG] });
        out.sinPermiso.quedan = await m.quedan();
        // Más lento que el escalón, como en el caso reportado: 18 s por carpeta. La segunda se pide y pierde.
        m = mundo();
        out.lento = await m.pedir({ demora: { [SIS]: 18000, [PLUG]: 18000, [PROY]: 18000 } });
        out.lento.quedan = await m.quedan();
        // No llega nada a tiempo, y la llamada siguiente es en el MISMO tick: el tardío de la primera
        // aparece a los 40 s, mientras la segunda espera el suyo, que llega a los 41.
        m = mundo();
        out.tarde = await m.pedir({ demora: { [SIS]: 40000, [PLUG]: 40000, [PROY]: 40000 } });
        out.despues = await m.pedir({ demora: { [SIS]: 6000 } });
        out.despues.quedan = await m.quedan();
        // Uno que aparece y no cierra nunca: se descarta y gana otra carpeta.
        m = mundo();
        out.aMedias = await m.pedir({ demora: { [SIS]: 1000, [PLUG]: 1000 }, nuncaCierra: SIS });
        out.aMedias.quedan = await m.quedan();
        m = mundo();
        out.tiran = await m.pedir({ demora: {}, tira: true });
        console.log(JSON.stringify(out));
      })();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.message || e).slice(0, 400) }; }
  })();
  const SIS = "/var/T", PLUG = "/var/T/Adobe/UXP/x", PROY = "/Proy";
  const via = (r) => ((/\(vía ([^)]+)\)/.exec((r && r.resumen) || "") || [])[1]);
  const { rapido, beauty, perdido, sinPermiso, lento, tarde, despues, aMedias, tiran } = casos;
  if (casos.error) {
    mal("no se pudo ejecutar `frame` contra la API de mentira", casos.error);
  } else if (via(rapido) !== "temp del sistema" || rapido.carpetas.length !== 1 || rapido.quedan.length) {
    mal("`frame` con un cuadro que llega a los 2 s no sale limpio de la primera carpeta",
      `vía ${via(rapido)}, pidió a ${JSON.stringify(rapido.carpetas)}, quedaron ${JSON.stringify(rapido.quedan)}` +
      (rapido.error ? ` · ${rapido.error}` : ""));
  } else if (via(beauty) !== "temp del sistema" || beauty.carpetas.includes(PROY) || beauty.quedan.length) {
    mal("`frame` con un cuadro de 11,1 s —un S_Beauty, medido— no sale limpio de la primera carpeta",
      `vía ${via(beauty)}, pidió a ${JSON.stringify(beauty.carpetas)}, quedaron ${JSON.stringify(beauty.quedan)}: ` +
      "la carpeta del proyecto es del editor, y por lentitud no se toca" + (beauty.error ? ` · ${beauty.error}` : ""));
  } else if (via(perdido) !== "temp del plugin" || perdido.duracion > 10000 || perdido.carpetas.includes(PROY)) {
    mal("`frame` con el primer pedido PERDIDO —dos de doce, medido— no vuelve a pedir a tiempo",
      `vía ${via(perdido)} en ${perdido.duracion / 1000}s, pidió a ${JSON.stringify(perdido.carpetas)}: el pedido ` +
      "siguiente llega en 0,5 s porque el cuadro ya está en caché" + (perdido.error ? ` · ${perdido.error}` : ""));
  } else if (via(sinPermiso) !== "carpeta del proyecto" || sinPermiso.quedan.length) {
    mal("`frame` con los dos temporales tirando no usa la carpeta del proyecto, o deja el PNG ahí",
      (sinPermiso.error || `vía ${via(sinPermiso)}`) + `, quedaron ${JSON.stringify(sinPermiso.quedan)}`);
  } else if (via(lento) !== "temp del sistema" || lento.marca !== 1) {
    mal("`frame` no espera el PNG de la carpeta que ya pidió: un cuadro de 18 s falla", "es el caso reportado: " +
      (lento.error || `salió vía ${via(lento)}`));
  } else if (lento.carpetas.includes(PROY)) {
    mal("`frame` pide el cuadro a la carpeta del proyecto con un PNG de 18 s en camino",
      `pidió a ${JSON.stringify(lento.carpetas)}: cada pedido encola otro render y ése cae al lado del .prproj`);
  } else if (lento.carpetas.length < 2) {
    mal("el escenario de 18 s ya no le pide el cuadro a una segunda carpeta",
      "sin una carpeta que pierda, la prueba no ve si se barre: la demora tiene que pasar el escalón " +
      "(con 12 s y el escalón en 15, dos mutaciones pasaban en verde)");
  } else if (lento.quedan.length) {
    mal("`frame` deja tirado el PNG de la carpeta que perdió", JSON.stringify(lento.quedan));
  } else if (!tarde.error || tarde.duracion > 45000) {
    mal("`frame` sin PNG a tiempo no falla dentro de los 45 s", `tardó ${tarde.duracion / 1000}s, y el servidor ` +
      "lo llama con 60: lo que pase de ahí corre en el panel para nadie" + (tarde.error ? "" : " · no falló"));
  } else if (despues.marca !== 2) {
    mal("`frame` devuelve el PNG TARDÍO de una llamada anterior en el mismo tick como el cuadro pedido",
      `el cuadro devuelto es de la llamada ${despues.marca}, no de la 2: el nombre no distingue la llamada` +
      (despues.error ? ` · ${despues.error}` : ""));
  } else if (despues.quedan.length) {
    mal("los PNG que llegan después de que `frame` se rindió quedan en disco",
      `${JSON.stringify(despues.quedan)}: en el caso reportado, cuatro al lado del .prproj del editor`);
  } else if (via(aMedias) !== "temp del plugin" || aMedias.quedan.length) {
    mal("`frame` no sigue con otra carpeta cuando un PNG no cierra nunca",
      (aMedias.error || `vía ${via(aMedias)}`) + `, quedaron ${JSON.stringify(aMedias.quedan)}`);
  } else if (!tiran.error || !/excepción/.test(tiran.error) || tiran.duracion > 1000) {
    mal("`frame` con las tres carpetas tirando no falla enseguida diciendo por qué",
      `${tiran.error || "no falló"} · ${tiran.duracion / 1000}s`);
  } else {
    ok("un pedido perdido se repite a tiempo, la carpeta del proyecto sólo va sin permiso, el tardío no pasa por el pedido, y no queda nada en disco",
      `lento ${lento.duracion / 1000}s con ${lento.carpetas.length} pedidos; sin nada, falla a los ${tarde.duracion / 1000}s`);
  }
}

/*
 * Todo `docs/bitacora/<archivo>.md` que nombra el CODIGO existe, y si nombra una seccion «...», esa
 * seccion es parte de un titulo del archivo. Un puntero roto manda a leer la nada, y en el codigo
 * nadie lo mira: el 2026-09-23 el port llevo al publico cinco punteros a la bitacora PRIVADA —alla
 * es otro documento, con otros archivos— y no lo vio ningun chequeo. Probado con ese caso real: en
 * el publico daba 5 de 5 rotos; en el privado, 0 de 6.
 */
titulo("los punteros del código a la bitácora llevan a algo");
{
  const titulos = {};
  const dirB = path.join(raiz, "docs", "bitacora");
  if (fs.existsSync(dirB)) {
    for (const a of fs.readdirSync(dirB)) {
      if (a.endsWith(".md")) {
        titulos[a] = fs.readFileSync(path.join(dirB, a), "utf8").split("\n")
          .filter((l) => l.startsWith("#")).map((l) => l.replace(/^#+/, "").trim());
      }
    }
  }
  const archivos = [];
  const recorrer = (d) => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      if (n === "node_modules" || n.startsWith(".")) continue;
      if (fs.statSync(p).isDirectory()) recorrer(p);
      else if (/\.(js|py|sh)$/.test(n)) archivos.push(p);
    }
  };
  for (const d of ["plugin", "server", "herramientas"]) if (fs.existsSync(path.join(raiz, d))) recorrer(path.join(raiz, d));
  const rotos = [];
  let n = 0;
  for (const p of archivos) {
    const src = fs.readFileSync(p, "utf8");
    for (const m of src.matchAll(/docs\/bitacora\/([a-z0-9-]+\.md)(?:,[ \t]*(?:\n[ \t]*\*[ \t]*)?«([^»]*)»)?/g)) {
      n++;
      const donde = path.relative(raiz, p);
      if (!titulos[m[1]]) { rotos.push(`${donde} → ${m[1]} no existe`); continue; }
      if (m[2] !== undefined) {
        const frag = m[2].replace(/\s*\n[ \t]*\*[ \t]*/g, " ").trim();
        if (!titulos[m[1]].some((t) => t.includes(frag))) rotos.push(`${donde} → ${m[1]}, «${frag}» no es parte de ningún título`);
      }
    }
  }
  if (rotos.length) mal(`${rotos.length} puntero(s) del código a la bitácora no llevan a nada`, rotos.join(" | "));
  else ok(`los ${n} punteros del código a la bitácora llevan a un archivo y a una sección que existen`);
}

/* ---------- el CLAUDE.md liviano: reglas acá, la bitácora en docs/bitacora/ ---------- */

/*
 * Hasta el 2026-09-23 el CLAUDE.md era regla y bitácora a la vez: 1.222 líneas, y las reglas
 * recién en la línea 1.030. Todo eso se carga en cada sesión, y creció así sin que nada lo
 * frenara. El del repo privado del que sale este llegó a 7.595 líneas.
 *
 * Las propiedades que lo sostienen se rompen todas en silencio:
 *  - el CLAUDE.md no pasa del tope: un caso nuevo va a docs/bitacora/<tema>.md.
 *  - USO.md existe y es corto: una sesión de uso lo lee ENTERO o no sirve.
 *  - todo archivo de docs/bitacora/ figura en el índice: el que no figura, nadie lo va a buscar.
 *  - todo `algo.md` que nombran CLAUDE.md y USO.md existe: un puntero roto manda a leer la nada.
 */
titulo("CLAUDE.md liviano: reglas acá, la bitácora en docs/bitacora/ y USO.md corto");

{
  const TOPE_CLAUDE = 400, TOPE_USO = 250;
  const leer = (rel) => (fs.existsSync(path.join(raiz, rel)) ? fs.readFileSync(path.join(raiz, rel), "utf8") : null);
  const lineas = (s) => s.split("\n").length;
  const claude = leer("CLAUDE.md") || "", uso = leer("USO.md");
  const dirBit = path.join(raiz, "docs/bitacora");
  const bit = fs.existsSync(dirBit) ? fs.readdirSync(dirBit).filter((f) => f.endsWith(".md")) : [];

  if (lineas(claude) > TOPE_CLAUDE)
    mal(`CLAUDE.md volvió a crecer: ${lineas(claude)} líneas, el tope es ${TOPE_CLAUDE}`,
        "un caso nuevo va a docs/bitacora/<tema>.md; acá sube solo una regla que cambia cómo se trabaja, en una línea");
  else ok(`CLAUDE.md tiene ${lineas(claude)} líneas (tope ${TOPE_CLAUDE})`);

  if (!uso) mal("falta USO.md", "es lo que leen las sesiones que USAN el bridge desde otros proyectos");
  else if (lineas(uso) > TOPE_USO)
    mal(`USO.md tiene ${lineas(uso)} líneas, el tope es ${TOPE_USO}`,
        "una sesión de uso tiene que poder leerlo entero de una vez");
  else ok(`USO.md existe y tiene ${lineas(uso)} líneas (tope ${TOPE_USO})`);

  if (!bit.length) mal("docs/bitacora/ está vacía o no existe", "ahí vive la bitácora que salió del CLAUDE.md");
  else {
    const huerfanos = bit.filter((f) => claude.indexOf(f) === -1);
    if (huerfanos.length)
      mal("hay archivos de bitácora que el índice del CLAUDE.md no nombra: " + huerfanos.join(", "),
          "el que no está en el índice por tarea no lo va a ir a buscar nadie");
    else ok(`los ${bit.length} archivos de docs/bitacora/ están en el índice del CLAUDE.md`);
  }

  const rotos = [];
  for (const [nom, src] of [["CLAUDE.md", claude], ["USO.md", uso || ""]]) {
    for (const m of src.matchAll(/([A-Za-z0-9_-]+\.md)\b/g)) {
      const existe = [m[1], "docs/" + m[1], "docs/bitacora/" + m[1], "herramientas/" + m[1]]
        .some((r) => fs.existsSync(path.join(raiz, r)));
      if (!existe && !rotos.includes(nom + " → " + m[1])) rotos.push(nom + " → " + m[1]);
    }
  }
  if (rotos.length) mal("punteros a archivos que no existen: " + rotos.join(", "));
  else ok("todo archivo .md que nombran CLAUDE.md y USO.md existe");

  /* La referencia de la API vive en docs/api.md y el CLAUDE.md manda ahí (2026-09-23). Antes mandaba
   * a leer el README entero —63 KB, casi todo manual para humanos— antes de cambiar nada. */
  if (!fs.existsSync(path.join(raiz, "docs/api.md"))) mal("falta docs/api.md", "ahí viven las firmas y los comportamientos medidos");
  else if (!/docs\/api\.md/.test(claude)) mal("el CLAUDE.md no manda a docs/api.md", "es donde viven las firmas; el README es el manual");
  else if (!/docs\/api\.md/.test(srcReadme)) mal("el README no dice que la referencia de la API está en docs/api.md");
  else ok("la referencia de la API está en docs/api.md, y el CLAUDE.md y el README mandan ahí");

  /* Cada archivo de la bitácora arranca con lo que vale HOY, y cada puntero «...» de esa sección es un
   * pedazo de un título del mismo archivo. Un resumen es donde se cuelan los errores: el puntero es lo
   * que deja comprobarlo contra el caso, y uno que no apunta a nada no deja comprobar nada. */
  const sinVig = [], largos = [], rotosVig = [];
  for (const f of bit) {
    const lin = fs.readFileSync(path.join(dirBit, f), "utf8").split("\n");
    const iv = lin.findIndex((l) => /^## Vigente\b/.test(l));
    if (iv < 0 || iv > 15) { sinVig.push(f); continue; }
    /* Termina en el TÍTULO SIGUIENTE, del nivel que sea: medir hasta el próximo `##` se comía los casos
     * que arrancan con `###` y daba 150 líneas sobre un Vigente de 9. */
    let fin = lin.findIndex((l, i) => i > iv && /^#{1,6} /.test(l));
    if (fin < 0) fin = lin.length;
    if (fin - iv > 45) largos.push(f + " (" + (fin - iv) + ")");
    const titulos = []; let codigo = false;
    lin.forEach((l, i) => {
      if (/^\s*```/.test(l)) { codigo = !codigo; return; }
      if (!codigo && (i < iv || i >= fin) && /^#{1,6} /.test(l)) titulos.push(l.replace(/^#+ /, ""));
    });
    const cuerpo = lin.slice(iv + 1, fin).join(" ").replace(/\s+/g, " ");
    for (const m of cuerpo.matchAll(/«([^»]+)»/g))
      if (!titulos.some((x) => x.includes(m[1]))) rotosVig.push(f + " → «" + m[1] + "»");
  }
  if (sinVig.length) mal("archivos de bitácora sin «## Vigente» arriba: " + sinVig.join(", "), "lo que vale hoy va antes de la historia");
  else if (largos.length) mal("secciones Vigente de más de 45 líneas: " + largos.join(", "), "un resumen que no se lee de un vistazo ya es bitácora");
  else if (rotosVig.length) mal("punteros de Vigente que no apuntan a ningún título: " + rotosVig.join(" · "));
  else ok(`los ${bit.length} archivos de bitácora arrancan con su Vigente, y todos sus punteros existen`);
}

/*
 * SUBTÍTULOS DE HABLA (2026-09-24): lo que se rompería en silencio, sobre un proyecto SINTÉTICO.
 *
 * La prueba de aceptación de `subtitular.py` fue reproducir idénticos los tres SRT de un trabajo
 * real, y eso vive con aquel material: acá no puede ir ningún dato de un cliente. Lo que sí se sostiene
 * acá es lo que el código genérico agregó y que fallaría sin avisar:
 *   - los fps salen de la línea de tiempo: a 30, una palabra en 1,31 s entra en 1,300 (a 25, 1,280);
 *   - hasta 2 líneas de 42, y ninguna termina en un artículo o una preposición sin puntuación;
 *   - los `cambios` y la división `manual` de los ajustes se aplican;
 *   - las `pegadas` del PROYECTO se suman a las del idioma: sin eso una marca se parte;
 *   - una transcripción de otro motor que el que pide el proyecto rebota.
 */
titulo("`subtitular.py`: fps de la secuencia, 2 x 42, cambios, división a mano y pegadas del proyecto");

{
  const py = fs.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const { spawnSync } = require("child_process");
  const herr = path.join(raiz, "herramientas", "subtitular.py");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subtitulos-"));
  const escribir = (n, o) => fs.writeFileSync(path.join(tmp, n), JSON.stringify(o));
  /* Dos hablantes, uno por clip. La primera con un tartamudeo que los ajustes corrigen y una marca
     de dos palabras; el segundo con su turno dividido a mano. */
  const palabras = [];
  const decir = (texto, desde, paso) => texto.split(" ").forEach((t, i) =>
    palabras.push({ texto: t, desde: +(desde + i * paso).toFixed(3), dura: +(paso - 0.05).toFixed(3) }));
  decir("Hola, soy Ana y todos los días uso el, el Nombre Marca porque me deja el pelo suave y brillante.", 1.31, 0.33);
  decir("Yo lo probé una vez en casa. Después lo recomendé a toda mi familia.", 9.21, 0.4);
  escribir("Prueba - audio.audio.json", { motor: "scribe", palabras });
  /* El medio de la primera, con tilde y en NFD, como lo da el disco; el ajuste anclado a él, en NFC, como
     se tipea. Comparados por bytes, el cambio anclado iba a obsoletos sin aviso (auditoría 2026-10-17). */
  escribir("Prueba - timeline.json", { secuencia: "PRUEBA", fin: 20, fps: 30,
    A: { A1: [["ANÁ.mp4".normalize("NFD"), 0, 8.5, 100], ["BETO.mp4", 8.5, 16.5, 50]] }, V: { V1: [[0, 8.5], [8.5, 16.5]] } });
  escribir("Prueba - ajustes.json", { cambios: [[3.6, "el, el", "el", "tartamudeo"],
    [["ANÁ".normalize("NFC"), 107], "suave", "suavecito", "anclado al medio"]], para_escuchar: [],
    manual: [["Yo lo probé una vez en casa.", "Después lo recomendé / a toda mi familia."]] });
  const proyecto = (motor) => escribir("subtitulos.proyecto.json", { pistas: { habla: ["A1"] }, motor, pegadas: [["nombre", "marca"]] });
  proyecto("scribe");
  const r = spawnSync(py, [herr, path.join(tmp, "subtitulos.proyecto.json"), "Prueba"], { encoding: "utf8" });
  const srt = fs.existsSync(path.join(tmp, "Prueba - subtitulos.srt")) ? fs.readFileSync(path.join(tmp, "Prueba - subtitulos.srt"), "utf8") : "";
  const bloques = srt.trim().split(/\n\n+/).map((b) => b.split("\n")).filter((b) => b.length >= 3)
    .map((b) => ({ tc: b[1], lineas: b.slice(2) }));
  const lineas = bloques.flatMap((b) => b.lineas);
  const colgadas = lineas.filter((l) => /\b(el|la|los|las|un|una|de|del|al|en|con|por|para|que|y|no|me|se)$/i.test(l));
  const textoTodo = lineas.join(" ");

  /* Las pegadas se prueban en la función, que es donde se deciden: sumadas, «Nombre | Marca» cuesta
     como una frase hecha; sin las del proyecto, no. Un fixture no garantiza que el corte natural caiga
     justo ahí. */
  const pr = spawnSync(py, ["-c",
    "import importlib.util, sys\n" +
    "e = importlib.util.spec_from_file_location('s', sys.argv[1]); m = importlib.util.module_from_spec(e); e.loader.exec_module(m)\n" +
    "con = m.hacer_fuerza(m.PEGADAS_IDIOMA | {('nombre', 'marca')}); sin = m.hacer_fuerza(m.PEGADAS_IDIOMA)\n" +
    "print(con({'t': 'Nombre'}, {'t': 'Marca'}), sin({'t': 'Nombre'}, {'t': 'Marca'}), con({'t': 'sin'}, {'t': 'embargo'}))",
    herr], { encoding: "utf8" });
  const fuerzas = (pr.stdout || "").trim().split(/\s+/).map(Number);

  proyecto("whisper");
  const otro = spawnSync(py, [herr, path.join(tmp, "subtitulos.proyecto.json"), "Prueba"], { encoding: "utf8" });
  fs.rmSync(tmp, { recursive: true, force: true });

  if (r.error || (r.status !== 0 && /No such file|not found/i.test(String(r.stderr)))) {
    console.log("  NO CORRIÓ  no hay python3 para correr subtitular.py: " + String(r.error || r.stderr).split("\n")[0]);
  } else if (r.status !== 0 || !bloques.length) {
    mal("`subtitular.py` no armó el SRT del proyecto de prueba", String(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" | "));
  } else if (!bloques[0].tc.startsWith("00:00:01,300")) {
    mal("`subtitular.py` no usa los fps de la línea de tiempo",
      "a 30 fps la primera palabra, en 1,31 s, entra en 1,300; salió en " + bloques[0].tc.slice(0, 12) + ". Con los fps fijos, los cuadros caen corridos sin aviso");
  } else if (bloques.some((b) => b.lineas.length > 2) || lineas.some((l) => l.length > 42)) {
    mal("`subtitular.py` se pasa de 2 líneas de 42", bloques.filter((b) => b.lineas.length > 2 || b.lineas.some((l) => l.length > 42)).map((b) => b.lineas.join(" / ")).join(" · "));
  } else if (colgadas.length) {
    mal("hay líneas que terminan en un artículo, una preposición o un clítico", colgadas.join(" · "));
  } else if (/\bel, el\b/.test(textoTodo) || !/uso el Nombre Marca/.test(textoTodo.replace(/\n/g, " "))) {
    mal("`subtitular.py` no aplicó el cambio de los ajustes", textoTodo.slice(0, 120));
  } else if (!/\bsuavecito\b/.test(textoTodo)) {
    mal("`subtitular.py` no aplicó el cambio anclado a un medio con tilde",
      "el medio de la línea de tiempo vino en NFD y el del ajuste en NFC: comparados por bytes no se encuentran, y el cambio va a obsoletos sin aviso");
  } else if (!srt.includes("Yo lo probé una vez en casa.\n") || !srt.includes("Después lo recomendé\na toda mi familia.")) {
    mal("`subtitular.py` no aplicó la división a mano de los ajustes", srt.slice(-160).replace(/\n/g, " | "));
  } else if (!(fuerzas[0] === -12 && fuerzas[1] > -12 && fuerzas[2] === -12) ||
             !/fuerza\s*=\s*hacer_fuerza\(\s*PEGADAS_IDIOMA\s*\|\s*cfg\["pegadas"\]\s*\)/.test(
               fs.readFileSync(herr, "utf8").replace(/"""[\s\S]*?"""/g, "").replace(/#[^\n]*/g, ""))) {
    /* Y que `main` las SUME de verdad: probar la función con la unión a mano no prueba que el verbo la
       arme, y la mutación que las deja afuera pasaba la mitad de arriba. */
    mal("las `pegadas` del proyecto no se suman a las del idioma",
      "«Nombre / Marca» con las del proyecto: " + fuerzas[0] + " (tiene que dar -12), sin ellas: " + fuerzas[1] + ", «sin / embargo»: " + fuerzas[2]);
  } else if (otro.status === 0 || !/espera «whisper»/.test(String(otro.stderr) + String(otro.stdout))) {
    mal("`subtitular.py` acepta una transcripción de otro motor que el que pide el proyecto", String(otro.stderr || "").trim().slice(0, 120));
  } else {
    ok(`\`subtitular.py\` arma ${bloques.length} subtítulos a 30 fps, en 2 x 42, con los cambios —también el anclado a un medio con tilde en otra forma Unicode—, la división a mano y las pegadas del proyecto`);
  }
}

/*
 * EL .PRPROJ (2026-09-24): `timeline_prproj.py`, sobre un proyecto SINTÉTICO escrito acá.
 *
 * La voz de los reels estaba adentro de un nested, y el lector que esto generaliza abría el nested sin
 * RECORTARLO: cuando el editor le sacó la cabeza, metió un fragmento en -5,97 s y el script rebotó.
 * Lo que se sostiene acá:
 *   - lo de adentro de un nested sale recortado a lo que el nested deja ver, con la entrada corrida;
 *   - los streams de un medio multicanal (el mismo clip en dos pistas del nested) salen UNA vez;
 *   - una capa de ajuste no es un plano: tapando toda la secuencia, taparía todos los cortes;
 *   - los títulos del proyecto salen aparte, y los bordes de adentro de un nested de video, en `internos`;
 *   - un clip que no corre a 1x lleva su velocidad, y un clip desactivado no suena.
 */
titulo("`timeline_prproj.py`: los nested abiertos y RECORTADOS, sin capas de ajuste ni títulos");

{
  const py = fs.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const { spawnSync } = require("child_process");
  const zlib = require("zlib");
  const TPS = 254016000000;
  const tk = (s) => String(Math.round(s * TPS));
  const objetos = [];
  let n = 0;
  const id = () => String(++n);
  const medio = (ruta) => { const u = "m" + id(); objetos.push(`<Media ObjectUID="${u}"><ActualMediaFilePath>${ruta}</ActualMediaFilePath></Media>`); return u; };
  const fuente = (tipo, ruta) => { const i = id(); objetos.push(`<${tipo}MediaSource ObjectID="${i}"><MediaSource><Media ObjectURef="${medio(ruta)}"/></MediaSource></${tipo}MediaSource>`); return i; };
  const deSecuencia = (tipo, u) => { const i = id(); objetos.push(`<${tipo}SequenceSource ObjectID="${i}"><SequenceSource><Sequence ObjectURef="${u}"/></SequenceSource></${tipo}SequenceSource>`); return i; };
  /* un clip en una pista: [nombre, desde, hasta, entrada, src, {velocidad, apagado}] */
  const item = (tipo, [nombre, desde, hasta, entrada, src, extra = {}]) => {
    const c = id(), s = id(), t = id();
    objetos.push(`<${tipo}Clip ObjectID="${c}"><Clip><Source ObjectRef="${src}"/><InPoint>${tk(entrada)}</InPoint>` +
      (extra.velocidad ? `<PlaybackSpeed>${extra.velocidad}</PlaybackSpeed>` : "") + `</Clip></${tipo}Clip>`);
    objetos.push(`<SubClip ObjectID="${s}"><Name>${nombre}</Name><Clip ObjectRef="${c}"/></SubClip>`);
    objetos.push(`<${tipo}ClipTrackItem ObjectID="${t}"><ClipTrackItem><TrackItem>` + (desde ? `<Start>${tk(desde)}</Start>` : "") +
      `<End>${tk(hasta)}</End></TrackItem><SubClip ObjectRef="${s}"/>` + (extra.apagado ? "<IsMuted>true</IsMuted>" : "") +
      `</ClipTrackItem></${tipo}ClipTrackItem>`);
    return t;
  };
  const grupo = (tipo, pistas, ticks) => {
    const g = id();
    const us = pistas.map((clips) => {
      const u = "p" + id();
      objetos.push(`<${tipo}ClipTrack ObjectUID="${u}"><ClipTrack><ClipItems><TrackItems>` +
        clips.map((c) => `<TrackItem ObjectRef="${item(tipo, c)}"/>`).join("") + `</TrackItems></ClipItems></ClipTrack></${tipo}ClipTrack>`);
      return u;
    });
    objetos.push(`<${tipo}TrackGroup ObjectID="${g}"><TrackGroup><Tracks>` + us.map((u) => `<Track ObjectURef="${u}"/>`).join("") +
      `</Tracks><FrameRate>${ticks}</FrameRate></TrackGroup></${tipo}TrackGroup>`);
    return g;
  };
  const secuencia = (nombre, video, audio) => {
    const u = "s" + id(), gv = grupo("Video", video, TPS * 1001 / 30000), ga = grupo("Audio", audio, 5292000);
    objetos.push(`<Sequence ObjectUID="${u}"><TrackGroups><TrackGroup><Second ObjectRef="${gv}"/></TrackGroup>` +
      `<TrackGroup><Second ObjectRef="${ga}"/></TrackGroup></TrackGroups><Name>${nombre}</Name></Sequence>`);
    return u;
  };
  /* La voz, anidada: dos tomas, y cada una en dos pistas (un medio de dos streams). */
  const toma = fuente("Audio", "/medios/TOMA.mp4");
  const voz = [["TOMA.mp4", 0, 4, 10, toma], ["TOMA.mp4", 4, 8, 50, toma]];
  const nestVoz = secuencia("VOZ", [], [voz, voz]);
  const plano = fuente("Video", "/medios/PLANO.mp4");
  const nestPlanos = secuencia("PLANOS", [[["A.mp4", 0, 2.5, 0, plano], ["B.mp4", 2.5, 5, 0, plano]]], []);
  /* La principal, a 29,97: el nested de la voz con la CABEZA recortada 3 s, así que la primera toma
     queda asomando 1 s y con la entrada corrida a 13. */
  secuencia("PRUEBA", [
    [["PLANO.mp4", 0, 2, 0, plano], ["PLANO.mp4", 2, 5, 7, plano]],
    [["Adjustment Layer", 0, 5, 0, plano]],
    [["TIT algo", 1, 3, 0, plano]],
    [["Nested Sequence 2", 0, 5, 0, deSecuencia("Video", nestPlanos)]],
  ], [
    [["Nested Sequence 1", 0, 5, 3, deSecuencia("Audio", nestVoz)]],
    [["LENTO.wav", 0, 5, 0, fuente("Audio", "/medios/LENTO.wav"), { velocidad: 0.5 }]],
    [["APAGADO.wav", 0, 5, 0, fuente("Audio", "/medios/APAGADO.wav"), { apagado: true }]],
  ]);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prproj-"));
  fs.writeFileSync(path.join(tmp, "Prueba.prproj"), zlib.gzipSync(`<?xml version="1.0" encoding="UTF-8"?>\n<PremiereData Version="3">${objetos.join("")}</PremiereData>`));
  fs.writeFileSync(path.join(tmp, "sub.proyecto.json"), JSON.stringify({
    prproj: "Prueba.prproj", titulos: ["TIT "], videos: { Prueba: { secuencia: "PRUEBA" } } }));
  const r = spawnSync(py, [path.join(raiz, "herramientas", "timeline_prproj.py"), path.join(tmp, "sub.proyecto.json"), "Prueba"], { encoding: "utf8" });
  const salida = path.join(tmp, "Prueba - timeline.json");
  const T = fs.existsSync(salida) ? JSON.parse(fs.readFileSync(salida, "utf8")) : null;
  const otro = spawnSync(py, [path.join(raiz, "herramientas", "timeline_prproj.py"), path.join(tmp, "sub.proyecto.json"), "Otro"], { encoding: "utf8" });
  fs.rmSync(tmp, { recursive: true, force: true });

  const A1 = T && JSON.stringify(T.A.A1);
  const esperado = JSON.stringify([["TOMA.mp4", 0, 1, 13], ["TOMA.mp4", 1, 5, 50]]);
  if (r.error || (r.status !== 0 && /No such file|not found/i.test(String(r.stderr)))) {
    console.log("  NO CORRIÓ  no hay python3 para correr timeline_prproj.py: " + String(r.error || r.stderr).split("\n")[0]);
  } else if (r.status !== 0 || !T) {
    mal("`timeline_prproj.py` no leyó el proyecto sintético", String(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" | "));
  } else if (Math.abs(T.fps - 30000 / 1001) > 1e-9) {
    mal("`timeline_prproj.py` no lee los fps de la secuencia", `dio ${T.fps}; tenían que ser 29,97 (30000/1001)`);
  } else if (A1 !== esperado) {
    mal("`timeline_prproj.py` no recorta lo de adentro del nested a lo que el nested deja ver",
      `A1 dio ${A1}, y tenía que dar ${esperado}: lo recortado de la cabeza no suena, y dos streams del mismo medio son un clip`);
  } else if (!T.A.A2 || T.A.A2[0][4] !== 0.5) {
    mal("`timeline_prproj.py` no marca el clip que no corre a 1x", JSON.stringify(T.A.A2));
  } else if (T.A.A3) {
    mal("`timeline_prproj.py` cuenta un clip de audio desactivado", JSON.stringify(T.A.A3));
  } else if (T.V.V2 || !T.V.V1 || T.V.V1.length !== 2) {
    mal("`timeline_prproj.py` cuenta la capa de ajuste como un plano", "V: " + JSON.stringify(T.V) + ". Una capa de ajuste encima tapa todos los cortes de abajo");
  } else if (T.V.V3 || !T.titulos.length || T.titulos[0][0] !== "TIT algo") {
    mal("`timeline_prproj.py` no deja aparte los títulos del proyecto", "titulos: " + JSON.stringify(T.titulos) + " · V: " + JSON.stringify(T.V));
  } else if (JSON.stringify(T.internos) !== JSON.stringify([[2.5, "V4"]])) {
    mal("`timeline_prproj.py` no deja los bordes de adentro del nested de video", "internos: " + JSON.stringify(T.internos));
  } else if (T.rutas["TOMA.mp4"] !== "/medios/TOMA.mp4" || T.fin !== 5) {
    mal("`timeline_prproj.py` no deja la ruta de cada medio o el fin de la secuencia", JSON.stringify({ rutas: T.rutas, fin: T.fin }));
  } else if (otro.status === 0 || !/no está en `videos`/.test(String(otro.stderr))) {
    mal("`timeline_prproj.py` sigue con un video que no está en `videos` del proyecto", String(otro.stderr || otro.stdout).trim().slice(0, 140));
  } else {
    ok("`timeline_prproj.py` abre el nested de la voz recortado a lo que se ve, junta los streams y deja afuera la capa de ajuste y el título");
  }
}

titulo("`timeline_prproj.py` encuentra la secuencia y el autoguardado aunque el nombre venga en otra forma Unicode");

/*
 * Premiere guarda los nombres en NFC; el disco puede darlos en NFD, y en una carpeta de trabajo real el único .prproj con
 * tilde está en NFC y dos de sus tres autoguardados en NFD. Por bytes, `glob` no veía el autoguardado más
 * nuevo —el que tiene lo no guardado— y los subtítulos salían de un timeline viejo, con sólo el campo
 * `leido` para notarlo. Y una secuencia pedida en la otra forma rebotaba como inexistente. Se crean los
 * archivos con el nombre en la forma OPUESTA a la que se pide: con el código de antes, los dos fallan.
 */
{
  const py = fs.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const { spawnSync } = require("child_process");
  const zlib = require("zlib");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nfc-"));
  const nom = "Edición";
  const principal = path.join(tmp, nom.normalize("NFC") + ".prproj");
  const auto = path.join(tmp, "Adobe Premiere Pro Auto-Save");
  fs.mkdirSync(auto);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<PremiereData Version="3"><Sequence ObjectUID="s1"><Name>${"CANCIÓN".normalize("NFD")}</Name></Sequence></PremiereData>`;
  fs.writeFileSync(principal, zlib.gzipSync(xml));
  const nuevo = path.join(auto, nom.normalize("NFD") + "--2.prproj");
  fs.writeFileSync(nuevo, zlib.gzipSync(xml));
  fs.utimesSync(principal, new Date(Date.parse("2026-10-01")), new Date(Date.parse("2026-10-01")));
  const r = spawnSync(py, ["-I", "-c",
    "import importlib.util, os, sys\n" +
    "e = importlib.util.spec_from_file_location('t', sys.argv[1]); m = importlib.util.module_from_spec(e); e.loader.exec_module(m)\n" +
    "print(os.path.basename(m.elegir(sys.argv[2])) == os.path.basename(sys.argv[3]))\n" +
    "print(m.Prproj(sys.argv[2]).secuencia(sys.argv[4]).findtext('Name') is not None)",
    path.join(raiz, "herramientas", "timeline_prproj.py"), principal, nuevo, "CANCIÓN".normalize("NFC")], { encoding: "utf8" });
  fs.rmSync(tmp, { recursive: true, force: true });
  const [eligio, encontro] = String(r.stdout || "").trim().split("\n");
  if (r.error) console.log("  NO CORRIÓ  no hay python3 para correr timeline_prproj.py: " + String(r.error).split("\n")[0]);
  else if (eligio !== "True") mal("`timeline_prproj.py` no ve el autoguardado más nuevo si su nombre viene en la otra forma Unicode", String(r.stderr || r.stdout).trim().split("\n").slice(-1)[0]);
  else if (encontro !== "True") mal("`timeline_prproj.py` no encuentra una secuencia pedida en la otra forma Unicode", String(r.stderr || r.stdout).trim().split("\n").slice(-1)[0]);
  else ok("`timeline_prproj.py` elige el autoguardado en NFD de un .prproj en NFC, y encuentra en NFD una secuencia pedida en NFC");
}

/*
 * EL REEL (2026-09-24): `subtitular.py` con las palabras de cada CLIP, una línea con tope en píxeles,
 * el video entero dividido a mano y el modelo de tiempos «reel», a 29,97 y sin envolvente (que
 * necesita el audio y scipy: esa quedó probada reproduciendo los dos reels que se entregaron).
 *   - entra la palabra que ARRANCA en el corte, con 0,12 s de gracia, y no la de afuera ni la que
 *     arranca en los últimos 30 ms;
 *   - los cambios anclados a un segundo del CLIP y los agregados se aplican; el anclado a un momento
 *     que el corte sacó avisa y sigue, pero uno mal escrito en un momento que sí está REBOTA;
 *   - un bloque más ancho que el tope en píxeles rebota, en píxeles;
 *   - los tiempos, calculados a mano: entra 40 ms antes (en el corte si cae cerca) y los ms caen
 *     adentro del cuadro.
 */
titulo("`subtitular.py` para un reel: palabras por clip, una línea en píxeles, división entera a mano y tiempos «reel»");

{
  const py = fs.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const { spawnSync } = require("child_process");
  const herr = path.join(raiz, "herramientas", "subtitular.py");
  const fuente = ["/System/Library/Fonts/Supplemental/Arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"].find((f) => fs.existsSync(f));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reel-"));
  const escribir = (n, o) => { fs.mkdirSync(path.dirname(path.join(tmp, n)), { recursive: true }); fs.writeFileSync(path.join(tmp, n), JSON.stringify(o)); };
  /* Una toma, dos cortes: 10–13 s del clip en 0–3 de la secuencia, y 50–53 en 3–6. */
  escribir("Reel - timeline.json", { secuencia: "REEL", fin: 6, fps: 30000 / 1001,
    A: { A1: [["TOMA.mp4", 0, 3, 10], ["TOMA.mp4", 3, 6, 50]] }, V: { V1: [[0, 3], [3, 6]] }, internos: [] });
  const w = (texto, desde, dura) => ({ texto, desde, dura });
  escribir("trans/TOMA.audio.json", { motor: "scribe", palabras: [
    w("Afuera", 9.5, 0.3),                                                  // antes del corte y de la gracia
    w("Hola,", 10.4, 0.3), w("soy", 10.8, 0.2), w("Ana.", 11.1, 0.4),
    w("Vivo", 12.15, 0.3), w("acá.", 12.5, 0.3),                              // 0,65 s de pausa: queda pegado
    w("cortada", 12.99, 0.3),                                               // arranca en los últimos 30 ms
    w("Uso", 49.95, 0.3),                                                   // 0,05 s antes del corte: entra
    w("el", 50.3, 0.15), w("Produto", 50.5, 0.25), w("todos", 50.95, 0.3), w("los", 51.3, 0.15), w("días.", 51.5, 0.4),
    w("Afuera", 53.5, 0.3)] });
  const ajustes = (extra) => escribir("Reel - ajustes.json", Object.assign({
    cambios: [[["TOMA", 50.5], "Produto", "Producto", "lo que oyó mal"], [["TOMA", 80], "algo", "otra", "un momento que el corte sacó"]],
    agregados: [["TOMA", 50.75, 50.9, "nuevo", "lo que suena y el motor no escribió"]],
    bloques: ["Hola, soy Ana.", "Vivo acá.", "Uso el Producto nuevo", "todos los días."] }, extra || {}));
  const proyecto = (px) => escribir("reel.proyecto.json", { transcripcion_por_clip: "trans/{medio}.audio.json", motor: "scribe",
    lineas: 1, ancho: { fuente, cuerpo: 48, px }, tiempos: "reel", videos: { Reel: { pistas: { habla: ["A1"] } } } });
  const correr = () => spawnSync(py, [herr, path.join(tmp, "reel.proyecto.json"), "Reel"], { encoding: "utf8" });
  let r = null, srt = "", revisar = "", ancho = null, typo = null, otro = null;
  if (fuente) {
    ajustes(); proyecto(700); r = correr();
    srt = fs.existsSync(path.join(tmp, "Reel - subtitulos.srt")) ? fs.readFileSync(path.join(tmp, "Reel - subtitulos.srt"), "utf8") : "";
    revisar = fs.existsSync(path.join(tmp, "Reel - revisar.txt")) ? fs.readFileSync(path.join(tmp, "Reel - revisar.txt"), "utf8") : "";
    proyecto(300); ancho = correr();
    proyecto(700); ajustes({ cambios: [[["TOMA", 50.5], "Prodduto", "Producto", "mal escrito"]] }); typo = correr();
    otro = spawnSync(py, [herr, path.join(tmp, "reel.proyecto.json"), "Otro"], { encoding: "utf8" });
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  /* A mano, y con el ms que cae ADENTRO de cada cuadro —redondee o trunque Premiere, lee el mismo—:
     el cuadro 63 son 2102,1 ms, y redondeado al ms (2102) Premiere lo lee en el 62. «Hola,» en 0,40
     entra en 0,36 → cuadro 10 → 334 ms. «Ana.» termina en 1,50 y «Vivo» arranca
     en 2,15: 0,65 s de pausa, así que PEGADO a la entrada de «Vivo», 2,11 → cuadro 63 (sin la regla del
     pegado se sostendría 0,35 s y saldría en el 56, con 7 cuadros vacíos). «Uso» en 2,95 → 2,91, y el
     corte de 3,00 cae en la ventana → cuadro 90. «todos» pegado a «nuevo»: 3,95 → 3,91 → cuadro 117.
     «días.» termina en 4,90 y se sostiene → 5,25 → cuadro 158. */
  const esperado = "1\n00:00:00,334 --> 00:00:02,103\nHola, soy Ana.\n\n2\n00:00:02,103 --> 00:00:03,003\nVivo acá.\n\n" +
    "3\n00:00:03,003 --> 00:00:03,904\nUso el Producto nuevo\n\n4\n00:00:03,904 --> 00:00:05,272\ntodos los días.\n\n";

  if (!fuente) {
    console.log("  NO CORRIÓ  no hay una fuente TrueType conocida para medir en píxeles");
  } else if (r.error || (r.status !== 0 && /No such file|not found|Pillow/i.test(String(r.stderr)))) {
    console.log("  NO CORRIÓ  sin python3 o sin Pillow: " + String(r.error || r.stderr).trim().split("\n").pop());
  } else if (r.status !== 0 || !srt) {
    mal("`subtitular.py` no armó el reel sintético", String(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" | "));
  } else if (/Afuera|cortada/.test(srt) || !/Uso el/.test(srt)) {
    mal("`subtitular.py` no pasa bien las palabras del clip por el corte",
      "entra la que ARRANCA adentro, con 0,12 s de gracia, y no la de afuera ni la del plano siguiente: " + srt.replace(/\n/g, " | ").slice(0, 200));
  } else if (!/Producto nuevo/.test(srt)) {
    mal("`subtitular.py` no aplicó el cambio anclado al clip o el agregado", srt.replace(/\n/g, " | ").slice(0, 200));
  } else if (!/YA NO APLICAN[\s\S]*algo/.test(revisar)) {
    mal("`subtitular.py` no avisa el cambio cuyo momento sacó el corte", revisar.slice(0, 200));
  } else if (srt !== esperado) {
    mal("`subtitular.py` no respeta el modelo de tiempos «reel»", "salió:\n" + srt + "tenía que salir:\n" + esperado);
  } else if (ancho.status === 0 || !/px/.test(String(ancho.stderr))) {
    mal("`subtitular.py` deja pasar un bloque más ancho que el tope en píxeles", String(ancho.stderr || ancho.stdout).trim().slice(0, 160));
  } else if (typo.status === 0 || !/CAMBIO que no encontré/.test(String(typo.stderr))) {
    mal("`subtitular.py` toma por obsoleto un cambio MAL ESCRITO en un momento que sí está en el corte",
      "tiene que rebotar: " + String(typo.stderr || typo.stdout).trim().slice(0, 160));
  } else if (otro.status === 0 || !/no está en `videos`/.test(String(otro.stderr))) {
    mal("`subtitular.py` sigue con un video que no está en `videos` del proyecto",
      "con lo general tomaría otras pistas sin avisar: " + String(otro.stderr || otro.stdout).trim().slice(0, 140));
  } else {
    ok("`subtitular.py` hace el reel: palabras por clip con su gracia, cambios anclados al clip, una línea en píxeles y los tiempos «reel» al cuadro");
  }
}

/*
 * UNA LÍNEA, EN AUTOMÁTICO (2026-09-24). Contra la división a mano de dos reels, el automático de una
 * línea acertaba 61 % de los bloques: cortaba después de un posesivo («nuestro | cargador») o de un
 * cuantificador («distintos | productos»), el umbral del bloque corto —pensado para 2 x 42— lo hacía
 * preferir un corte malo a tres bloques cortos, y dejaba colgado lo que arrancaba después de una coma.
 * Con las cuatro cosas arregladas, 87 %. Acá, frases SINTÉTICAS elegidas porque cada una de esas
 * reglas, sacada, cambia el resultado (probado por mutación): ninguna línea puede terminar en una
 * palabra que pide la siguiente, ni dejar colgado lo que sigue a una coma. Y la coma de una
 * ENUMERACIÓN no cuenta como colgada: sin esa excepción la regla parte la lista, y la división se
 * corre hasta partir «créditos | personales». Los anchos dependen de la fuente con que se eligieron:
 * sin Arial, no corre.
 */
titulo("`subtitular.py` en UNA línea y en automático: sin posesivos ni cuantificadores al final, sin nada colgado de una coma");

{
  const py = fs.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const { spawnSync } = require("child_process");
  const herr = path.join(raiz, "herramientas", "subtitular.py");
  const arial = "/System/Library/Fonts/Supplemental/Arial.ttf";
  const correr = (frase, px) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unalinea-"));
    const escribir = (n, o) => fs.writeFileSync(path.join(tmp, n), JSON.stringify(o));
    const palabras = frase.split(" ").map((t, i) => ({ texto: t, desde: +(0.5 + i * 0.3).toFixed(3), dura: 0.25 }));
    const fin = 0.5 + palabras.length * 0.3 + 1;
    escribir("P - audio.audio.json", { motor: "scribe", palabras });
    escribir("P - timeline.json", { secuencia: "P", fin, fps: 25, A: { A1: [["ANA.mp4", 0, fin, 0]] }, V: { V1: [[0, fin]] } });
    escribir("P - ajustes.json", { cambios: [] });
    escribir("p.proyecto.json", { pistas: { habla: ["A1"] }, lineas: 1, ancho: { fuente: arial, cuerpo: 48, px } });
    const r = spawnSync(py, [herr, path.join(tmp, "p.proyecto.json"), "P"], { encoding: "utf8" });
    const f = path.join(tmp, "P - subtitulos.srt");
    const lineas = fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split(/\n\n+/).map((b) => b.split("\n").slice(2).join(" ")) : [];
    fs.rmSync(tmp, { recursive: true, force: true });
    return { r, lineas };
  };
  const pide = /\b(el|la|los|las|un|una|de|del|al|en|con|por|para|que|y|no|me|se|nuestro|nuestra|nuestros|nuestras|distintos|distintas|varios|varias|muchos|muchas|todos|todas|algunos|algunas|otros|otras)$/i;
  const malas = (ls) => ls.slice(0, -1).filter((l) => pide.test(l) || (/,\s\S/.test(l) && !/[.,;:?!]$/.test(l)));
  if (!fs.existsSync(arial)) {
    console.log("  NO CORRIÓ  las frases se eligieron con las medidas de Arial, y no está");
  } else {
    const a = correr("Visitamos la planta, conocimos a nuestro equipo de trabajo y probamos distintos productos nuevos.", 560);
    const b = correr("Llegamos temprano a la exposición, recorrimos todos los puestos y hablamos con varios vendedores.", 700);
    const c = correr("Ofrecemos desde créditos personales, seguros, ahorro y soluciones de pago para comercios.", 700);
    if (a.r.error || (a.r.status !== 0 && /No such file|not found|Pillow/i.test(String(a.r.stderr)))) {
      console.log("  NO CORRIÓ  sin python3 o sin Pillow: " + String(a.r.error || a.r.stderr).trim().split("\n").pop());
    } else if (a.r.status !== 0 || b.r.status !== 0 || c.r.status !== 0 || !a.lineas.length || !b.lineas.length || !c.lineas.length) {
      mal("`subtitular.py` no dividió en una línea las frases de prueba", String(a.r.stderr || b.r.stderr).trim().split("\n").slice(-2).join(" | "));
    } else if (malas(a.lineas).length || malas(b.lineas).length) {
      mal("`subtitular.py` en una línea deja una palabra que pide la siguiente, o algo colgado de una coma",
        [...malas(a.lineas), ...malas(b.lineas)].map((l) => "«" + l + "»").join(" · ") + "   (salió: " + a.lineas.join(" | ") + " // " + b.lineas.join(" | ") + ")");
    } else if (!c.lineas.some((l) => l.includes("créditos personales"))) {
      mal("`subtitular.py` en una línea toma la coma de una ENUMERACIÓN por una de cláusula",
        "parte la lista y la división se corre hasta «créditos | personales»: " + c.lineas.join(" | "));
    } else {
      ok(`\`subtitular.py\` divide en una línea sin cortar después de un posesivo o un cuantificador ni colgar nada de una coma (${a.lineas.length} y ${b.lineas.length} bloques)`);
    }
  }
}

/* ---------- velocidad.js: cada guarda frena ANTES de que salga una tecla ---------- */

titulo("velocidad.js: cuando una guarda frena no sale ninguna tecla, y el veredicto mira el plano entero");
/*
 * La herramienta manda teclas a Premiere, y una tecla que cae en otro lado es daño: «50» y Enter en el Timeline
 * mueven el playhead, y en otro proyecto le cambian la velocidad a un clip ajeno (pasó el 2026-12-10). Sus guardas se
 * midieron a mano sólo por el camino bueno, así que acá se corre `cambiarVelocidad` con un mundo de mentira y se mira
 * QUÉ SALIÓ en cada caso: no que tire, sino que antes de tirar no haya mandado nada.
 */
{
  const guion = `
    const v = require(${JSON.stringify(path.join(raiz, "herramientas", "velocidad.js"))});
    const B = "com.adobe.PremierePro.26";
    const mundo = (w) => {
      const log = [];
      const clips = [
        { pista: "V1", indice: 0, nombre: "a.mp4", desde: 0, hasta: 8, entrada: 0, velocidad: 1, cuadros: { desde: 0, hasta: 200 } },
        { pista: "V2", indice: 0, nombre: "t.mov", desde: 0, hasta: 8, entrada: 0, velocidad: 1, cuadros: { desde: 0, hasta: 200 } },
        { pista: "A1", indice: 0, nombre: "a.mp4", desde: 0, hasta: 8, entrada: 0, velocidad: 1, cuadros: { desde: 0, hasta: 200 } } ];
      let sel = [], dialogo = false, tipeado = null;
      const d = {
        esperaDialogo: 20, dormir: async () => {}, decir: (t) => log.push("decir:" + t),
        bloqueada: () => w.bloqueada === true, kmCorre: () => w.sinKM !== true,
        traerPremiere: () => log.push("traer"), alFrente: () => w.frente || B,
        ventanas: () => dialogo ? ["p.prproj", "Clip Speed / Duration"] : ["p.prproj"],
        menu: (...r) => { log.push("menu:" + r.join(">")); if (r[0] === "Clip" && w.sinDialogo !== true) dialogo = true; },
        tipear: (t) => { log.push("tipear:" + t); tipeado = Number(t); },
        tecla: (k) => {
          log.push("tecla:" + k);
          if (!dialogo) return;
          let cuales = sel.slice();
          if (w.audioAfuera) cuales = cuales.filter((k2) => k2[0] === "V");
          if (w.ajeno) cuales.push("V2[0]");
          for (const c of clips) if (cuales.indexOf(c.pista + "[" + c.indice + "]") !== -1) c.velocidad = tipeado / 100;
          if (w.noCierra !== true) dialogo = false;
        },
        enviar: async (verbo, p) => {
          if (verbo === "proyectosAbiertos") return { proyectos: w.dos ? [{ nombre: "P" }, { nombre: "Q" }] : [{ nombre: "P" }] };
          if (verbo === "secuencias") return {};
          if (verbo === "clips") return { clips: JSON.parse(JSON.stringify(clips)) };
          if (verbo === "estado") return { info: { proyectoNombre: w.otroProyecto ? "Q" : "P", secuencia: w.otraSecuencia ? "T" : "S" } };
          if (verbo === "seleccionar") {
            log.push("seleccionar:" + (p.vinculados === true ? "plano" : "solo"));
            sel = p.vinculados === true ? ["V1[0]", "A1[0]"] : ["V1[0]"];
            return { quedo: w.noQuedo !== true, resumen: "r", vinculados: p.vinculados === true ? ["A1[0]"] : undefined,
                     vinculadosFaltan: w.faltan ? ["A1[0]"] : [] };
          }
          throw new Error("verbo que el mundo no conoce: " + verbo);
        } };
      return { d, log, clips };
    };
    const corre = async (w, extra) => {
      const m = mundo(w);
      const a = Object.assign({ proyecto: "P", secuencia: "S", pista: "V1", indice: 0, pct: 50, soloClip: false }, extra || {});
      let codigo = null, tiro = null;
      try { codigo = await v.cambiarVelocidad(a, m.d); } catch (e) { tiro = String(e.message); }
      return { codigo, tiro, log: m.log.filter((l) => !/^decir:/.test(l)), dijo: m.log.filter((l) => /^decir:/.test(l)).join(" | "),
               vel: m.clips.map((c) => c.velocidad) };
    };
    const args = (l) => { try { v.argumentos(l); return "ok"; } catch (e) { return "tira"; } };
    const base = ["--proyecto", "P", "--secuencia", "S", "--pista", "V1", "--indice", "0"];
    (async () => console.log(JSON.stringify({
      feliz: await corre({}), solo: await corre({}, { soloClip: true }),
      bloqueada: await corre({ bloqueada: true }), sinKM: await corre({ sinKM: true }), dos: await corre({ dos: true }),
      frente: await corre({ frente: "com.otra.app" }), faltan: await corre({ faltan: true }), noQuedo: await corre({ noQuedo: true }),
      otroProyecto: await corre({ otroProyecto: true }), otraSecuencia: await corre({ otraSecuencia: true }),
      sinDialogo: await corre({ sinDialogo: true }), noCierra: await corre({ noCierra: true }),
      audioAfuera: await corre({ audioAfuera: true }), ajeno: await corre({ ajeno: true }),
      args: [args(base.concat(["--pct", "50"])), args(base.concat(["--pct", "0"])), args(base), args(base.concat(["--pct", "50", "--inventado"])),
             args(["--proyecto", "P", "--secuencia", "S", "--pista", "1", "--indice", "0", "--pct", "50"])],
      dialogo: [v.esDialogo("Clip Speed / Duration"), v.esDialogo("p.prproj"), v.esDialogo("")] })))();`;
  let r;
  try { r = JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
  catch (e) { r = { error: String(e.stderr || e.message || e).slice(0, 400) }; }
  const pos = (l, pat) => l.findIndex((x) => pat.test(x));
  const tecleo = (x) => x.log.some((l) => /^(tipear|tecla):/.test(l));
  const abrio = (x) => x.log.some((l) => /^menu:Clip/.test(l));
  const menues = (x) => x.log.some((l) => /^menu:/.test(l));
  if (r.error) mal("`velocidad.js` no se pudo correr con el mundo de mentira", r.error);
  else {
    const f = r.feliz.log;
    const iFoco = pos(f, /^menu:Window>Timelines>S$/), iSel = pos(f, /^seleccionar:plano$/), iClip = pos(f, /^menu:Clip>Speed\/Duration/),
      iTip = pos(f, /^tipear:50$/), iEnter = pos(f, /^tecla:36$/);
    const antesDeTodo = ["bloqueada", "sinKM", "dos"].filter((k) => r[k].tiro === null || r[k].log.length);
    const antesDelDialogo = ["frente", "faltan", "noQuedo", "otroProyecto", "otraSecuencia"].filter((k) => r[k].tiro === null || abrio(r[k]) || tecleo(r[k]));
    if (r.feliz.codigo !== 0 || [iFoco, iSel, iClip, iTip, iEnter].some((i) => i === -1) || !(iFoco < iSel && iSel < iClip && iClip < iTip && iTip < iEnter)) {
      mal("`velocidad.js` no enfoca por menú, selecciona el plano, abre el diálogo y recién ahí tipea, en ese orden", JSON.stringify(r.feliz).slice(0, 300));
    } else if (f.some((l) => /^tecla:(?!36$)/.test(l)) || JSON.stringify(r.feliz.vel) !== "[0.5,1,0.5]") {
      mal("`velocidad.js` manda otra tecla que el Enter —Shift+3 ALTERNA de secuencia— o no deja el plano entero a la velocidad pedida",
          JSON.stringify({ log: f, vel: r.feliz.vel }));
    } else if (antesDeTodo.length) {
      mal("`velocidad.js` hace algo con la pantalla bloqueada, sin Keyboard Maestro o con dos proyectos abiertos: " + antesDeTodo.join(", "),
          "ahí no tiene que salir nada, ni el menú: " + JSON.stringify(antesDeTodo.map((k) => r[k].log)));
    } else if (menues(r.frente)) {
      mal("`velocidad.js` manda el menú sin Premiere al frente", JSON.stringify(r.frente.log));
    } else if (antesDelDialogo.length) {
      mal("`velocidad.js` abre el diálogo o tipea cuando la selección o el estado no son los pedidos: " + antesDelDialogo.join(", "),
          JSON.stringify(antesDelDialogo.map((k) => r[k].log)));
    } else if (r.sinDialogo.tiro === null || tecleo(r.sinDialogo)) {
      mal("`velocidad.js` TIPEA sin que haya aparecido el diálogo", "el porcentaje y el Enter le caen a lo que tenga el foco · " + JSON.stringify(r.sinDialogo.log));
    } else if (r.noCierra.tiro === null || !/SIGUE ABIERTO/.test(r.noCierra.tiro)) {
      mal("`velocidad.js` da por bueno un diálogo que quedó abierto después del Enter", JSON.stringify(r.noCierra));
    } else if (r.audioAfuera.codigo !== 2 || !/A1\[0\]/.test(r.audioAfuera.dijo)) {
      mal("`velocidad.js` da por bueno un cambio que dejó el audio vinculado a 1x", "es el agujero del 2026-12-10 · " + JSON.stringify(r.audioAfuera).slice(0, 300));
    } else if (r.ajeno.codigo !== 3 || !/V2\[0\]/.test(r.ajeno.dijo)) {
      mal("`velocidad.js` no ve que cambió un clip que no era del plano", JSON.stringify(r.ajeno).slice(0, 300));
    } else if (r.solo.codigo !== 0 || pos(r.solo.log, /^seleccionar:solo$/) === -1 || JSON.stringify(r.solo.vel) !== "[0.5,1,1]" || !/NO se tocaron/.test(r.solo.dijo)) {
      mal("`--solo-clip` no toca sólo el clip nombrado, o no lo dice", JSON.stringify(r.solo).slice(0, 300));
    } else if (r.args.join() !== "ok,tira,tira,tira,tira" || r.dialogo.join() !== "true,false,false") {
      mal("`velocidad.js` acepta argumentos malos o reconoce mal la ventana del diálogo", JSON.stringify({ args: r.args, dialogo: r.dialogo }));
    } else {
      ok("`velocidad.js`: 10 guardas frenan sin mandar una tecla, el orden es foco → plano → diálogo → tipear, y el veredicto ve el audio a 1x y el clip ajeno");
    }
  }
}

/* ---------- recargar.js: que el panel haya vuelto no es que el PROYECTO haya vuelto ---------- */

titulo("recargar.js exige que el proyecto esté abierto después de reabrir, no sólo el panel");
/*
 * El 2026-12-11 una encuesta de Adobe dejó a Premiere en «Initialization…»: el panel latía y no había proyecto. El
 * chequeo del cartel mira la ventana del FRENTE y con otra app adelante no puede mirar, así que el reinicio habría
 * dicho que salió bien. Se le pregunta al panel, y las rutas se comparan normalizadas: la API las da en NFD.
 */
{
  const fVolvio = cuerpoDeFuncion(srcRecargar, "function proyectoVolvio(");
  const fEsperar = cuerpoDeFuncion(srcRecargar, "async function esperarProyecto(");
  const r = (() => {
    if (!fVolvio || !fEsperar) return { error: "falta proyectoVolvio o esperarProyecto" };
    const guion = `
      const vm = require("vm");
      const ctx = { ESPERA_PROYECTO_S: 0.08, dormir: (ms) => new Promise((r) => setTimeout(r, 5)), Date: Date };
      vm.runInNewContext(${JSON.stringify(fVolvio + "\n" + fEsperar)} + "\\nthis.v = proyectoVolvio; this.e = esperarProyecto;", ctx);
      const nfc = "/V/Edici\\u00f3n/P.prproj", nfd = nfc.normalize("NFD");
      const tarde = () => { let n = 0; return async () => ({ proyectos: ++n < 3 ? [] : [{ ruta: nfd }] }); };
      (async () => console.log(JSON.stringify({
        igual: ctx.v([{ ruta: nfc }], nfc), unicode: ctx.v([{ ruta: nfd }], nfc), otro: ctx.v([{ ruta: "/V/Otro.prproj" }], nfc),
        vacio: ctx.v([], nfc), nulo: ctx.v(null, nfc), sinRuta: ctx.v([{ ruta: "" }, null], nfc),
        llega: await ctx.e(tarde(), nfc), nunca: await ctx.e(async () => ({ proyectos: [] }), nfc),
        mudo: await ctx.e(async () => { throw new Error("no contesta"); }, nfc) })))();`;
    try { return JSON.parse(require("child_process").execFileSync(process.execPath, ["-e", guion], { encoding: "utf8" })); }
    catch (e) { return { error: String(e.stderr || e.message || e).slice(0, 300) }; }
  })();
  const cuerpo = (cuerpoDeFuncion(srcRecargar, "async function reiniciarPremiere(") || "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const iCarga = cuerpo.indexOf("l.cargadoEn > marca"), iEspera = cuerpo.indexOf("await esperarProyecto(enviar, ruta)"),
    iNoVolvio = cuerpo.indexOf("if (!vol.volvio)"), iBien = cuerpo.indexOf("return true", iCarga);
  const rama = iNoVolvio === -1 ? "" : cuerpo.slice(iNoVolvio, iBien);
  if (r.error) mal("las piezas de `recargar.js` que miran si el proyecto volvió no se pudieron ejecutar", r.error);
  else if (r.igual !== true || r.unicode !== true) {
    mal("`proyectoVolvio` no reconoce el proyecto cuando la ruta viene en otra forma Unicode", "un proyecto con acento «no volvería» nunca · " + JSON.stringify(r));
  } else if (r.otro !== false || r.vacio !== false || r.nulo !== false || r.sinRuta !== false) {
    mal("`proyectoVolvio` da por vuelto un proyecto que no está", JSON.stringify(r));
  } else if (r.llega.volvio !== true || r.nunca.volvio !== false || r.mudo.volvio !== false || r.mudo.abiertos !== null) {
    mal("`esperarProyecto` no espera a que aparezca, o da por vuelto uno que no apareció o un panel que no contesta", JSON.stringify(r));
  } else if (iCarga === -1 || iEspera === -1 || iBien === -1 || !(iCarga < iEspera && iEspera < iBien) || !/return false/.test(rama)) {
    mal("el reinicio no exige el proyecto abierto antes de darse por bueno", "con el panel latiendo y sin proyecto diría «panel NUEVO cargado»");
  } else {
    ok("`recargar.js` le pregunta al panel si el proyecto volvió, compara las rutas normalizadas y no se da por bueno sin él");
  }
}

/* ---------- importar: un medio REESCRITO en la misma ruta, en la misma sesión de Premiere ---------- */

titulo("importar rebota un .mov que esta sesión de Premiere ya leyó con otro contenido, y avisa lo dudoso");
/*
 * Medido el 2026-12-11: un .mov ProRes regenerado con el mismo nombre y reimportado sin reiniciar salió NEGRO en el
 * export, o con cuadros del archivo viejo mezclados, y los tres verbos contestaron bien. La guarda vive en el
 * transporte. Sus dos peores fallos son opuestos y se prueban los dos: dejar pasar el reescrito, y rebotar uso
 * correcto —el mismo archivo sin cambiar, uno de OTRA sesión de Premiere, o uno que sólo es sospechoso por fechas—.
 */
{
  const br = require(path.join(raiz, "server", "bridge.js"));
  const tmp = fs.mkdtempSync(path.join(require("os").tmpdir(), "bridge-reescrito-"));
  try {
    const reg = path.join(tmp, "importados.json"), mov = path.join(tmp, "Edición.mov"), otro = path.join(tmp, "otro.mov");
    fs.writeFileSync(mov, "uno"); fs.writeFileSync(otro, "x");
    const S = { pid: 111, inicio: 5000 };
    const m = br.medioReescrito;
    const st = { mtimeMs: 9000, size: 10, birthtimeMs: 8000 };
    const puros = [
      m(st, { mtimeMs: 9000, size: 10 }, 5000), m(st, { mtimeMs: 8500, size: 10 }, 5000), m(st, { mtimeMs: 9000, size: 11 }, 5000),
      m({ mtimeMs: 9000, size: 10, birthtimeMs: 1000 }, undefined, 5000), m(st, undefined, 5000),
      m({ mtimeMs: 4000, size: 10, birthtimeMs: 1000 }, undefined, 5000), m(null, { mtimeMs: 1, size: 1 }, 5000)].join();
    br.anotarImportados(S, [mov.normalize("NFD")], reg);
    const igual = br.reescritosDe([mov, otro], S, reg);
    const otraSesion = [Object.keys(br.leerImportados({ pid: 112, inicio: 5000 }, reg)).length,
      Object.keys(br.leerImportados({ pid: 111, inicio: 6000 }, reg)).length, Object.keys(br.leerImportados(S, reg)).length].join();
    fs.writeFileSync(mov, "dos, más largo");
    const cambiado = br.reescritosDe([mov, otro], S, reg);
    const sinSesion = br.reescritosDe([mov], null, reg);
    const enOtra = br.reescritosDe([mov], { pid: 112, inicio: Date.now() + 1e6 }, reg);
    const src = fs.readFileSync(path.join(raiz, "server", "bridge.js"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const pre = cuerpoDeFuncion(src, "importar: (p) =>") || "";
    const iViejos = pre.indexOf("reescritosDe(existen, sesionPremiere())"), iRebota = pre.indexOf("if (viejos.length)"), iRotos = pre.indexOf("const rotos");
    /* No `cuerpoDeFuncion`: el `params = {}` de la firma le cierra la llave antes de entrar al cuerpo. */
    const env = src.slice(Math.max(0, src.indexOf("async function enviar(")));
    const iErr = env.indexOf("if (r.error) throw"), iAnota = env.indexOf('if (cmd === "importar") avisarYAnotarImportados(params, r)'), iRet = env.indexOf("return r;", iErr);
    if (puros !== ",seguro,seguro,posible,,,") {
      mal("`medioReescrito` no separa el archivo que cambió del que no, o lo seguro de lo sospechoso por fechas", puros);
    } else if (igual.length || otraSesion !== "0,0,1") {
      mal("el registro de importados rebota el mismo archivo sin cambiar, o vale para OTRA sesión de Premiere",
          "tras reiniciar Premiere el archivo se lee de nuevo: ahí rebotar es rechazar uso correcto · " + JSON.stringify({ igual, otraSesion }));
    } else if (cambiado.length !== 1 || cambiado[0].caso !== "seguro" || cambiado[0].ruta !== mov) {
      mal("un archivo importado en esta sesión que cambió en el disco no se reconoce", "la ruta se anotó en NFD y se busca en NFC · " + JSON.stringify(cambiado));
    } else if (sinSesion.length || enOtra.length) {
      mal("sin sesión de Premiere, o en otra, se informa un reescrito que no se puede saber", JSON.stringify({ sinSesion, enOtra }));
    } else if (iViejos === -1 || iRebota === -1 || iRotos === -1 || !(iViejos < iRebota && iRebota < iRotos) ||
               !/x\.caso === "seguro" && EXT_REBOTA_REESCRITO\.test\(x\.ruta\)/.test(pre) || !/return `"importar": \$\{viejos\.length/.test(pre.slice(iRebota, iRotos))) {
      mal("el prevuelo de `importar` no rebota el .mov reescrito, o rebota también lo que sólo es sospechoso",
          "lo dudoso se avisa: rebotarlo rechaza un archivo que Premiere quizá nunca leyó");
    } else if (iErr === -1 || iAnota === -1 || iRet === -1 || !(iErr < iAnota && iAnota < iRet)) {
      mal("`enviar` no anota lo importado después de un `importar` que contestó bien", "sin registro no hay con qué reconocer el archivo cuando vuelve cambiado");
    } else {
      ok("`importar` rebota el .mov reescrito en la misma sesión de Premiere, no el mismo archivo ni el de otra sesión, y lo dudoso sólo lo avisa");
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* era temporal */ }
  }
}

/* ---------- estado y exportar dicen cuánta memoria ocupa Premiere ---------- */

titulo("estado y exportar informan la memoria de Premiere, sin umbral y sin frenar si no se puede leer");
{
  const br = require(path.join(raiz, "server", "bridge.js"));
  const leidos = [br.memoriaDe("Adobe Premiere Pro 2026 [1]: 64-bit    Footprint: 2106 MB (4096 bytes per page)"),
    br.memoriaDe("Footprint: 96.3 GB"), br.memoriaDe("Footprint: 512 KB"), br.memoriaDe("sin el dato"), br.memoriaDe(null)].join();
  const src = fs.readFileSync(path.join(raiz, "server", "bridge.js"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const env = src.slice(Math.max(0, src.indexOf("async function enviar(")));
  const fMem = cuerpoDeFuncion(src, "function memoriaDePremiere(") || "";
  if (leidos !== "2.1,96.3,0,,") {
    mal("`memoriaDe` no lee el footprint en GB, o inventa un número cuando no está", leidos);
  } else if (!/if \(cmd === "estado" \|\| cmd === "exportar"\) \{\s*const gb = memoriaDePremiere\(\);\s*if \(gb !== null\)/.test(env)) {
    mal("`estado` y `exportar` no informan la memoria de Premiere, o la informan sin haberla leído",
        "una tanda de exports llegó a 105 GB en una máquina de 32 y se descubrió a mitad");
  } else if (!/timeout: 3000/.test(fMem) || !/catch \(e\) \{ return null; \}/.test(fMem) || /ps["', ]+-o/.test(fMem)) {
    mal("`memoriaDePremiere` no tiene tope de tiempo, tira si `footprint` falla, o mide con `ps`", "rss no cuenta lo comprimido ni el swap");
  } else {
    ok("`estado` y `exportar` dicen cuántos GB ocupa Premiere, leídos con `footprint`, con tope de 3 s y callando si no se puede");
  }
}

if (fallos) {
  console.log(fallos === 1 ? "1 falla" : fallos + " fallas");
  process.exit(1);
}
console.log("todo ok");
