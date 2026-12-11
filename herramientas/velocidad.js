#!/usr/bin/env node
/* Cambia la VELOCIDAD de un clip, con su audio vinculado, por Keyboard Maestro.
 *
 *     node herramientas/velocidad.js --proyecto <nombre> --secuencia <nombre> --pista V1 --indice 0 --pct 50
 *                                    [--solo-clip]
 *
 * POR QUÉ ES UN MACRO Y NO UN VERBO. La API de 26.5 no escribe la velocidad, medido el 2026-12-11: los track
 * items sólo tienen `getSpeed` e `isSpeedReversed`, `SequenceEditor` nada, en los 71 nombres del módulo no hay
 * speed, remap, stretch ni retime, y Time Remapping no está en la cadena de componentes —ni a 1x ni al 50 %—.
 * Lo único que la cambia es el diálogo Clip > Speed/Duration, y eso es interfaz.
 *
 * Nació el 2026-12-10 en una sesión de trabajo, con Cmd+R y Shift+3, y tenía dos agujeros medidos:
 *
 * 1. EL AUDIO VINCULADO QUEDABA AFUERA. `seleccionar` tomaba un clip, el diálogo le cambió la velocidad al
 *    video (0–16 s) y dejó su audio a 1x (0–8 s), y el script lo informó como bueno. Ahora selecciona el plano
 *    entero (`vinculados: true`, que pasa por `sociosDe`) y exige que TODOS queden a la velocidad pedida. Si los
 *    vinculados no se pueden deducir, rebota antes de mandar nada. `--solo-clip` es el modo viejo, a propósito.
 *
 * 2. SHIFT+3 NO ENFOCA: ALTERNA. Con el Timeline ya enfocado pasa a la secuencia siguiente, y con dos proyectos
 *    abiertos saltó de proyecto: un 40 % cayó en un clip de otro trabajo. Acá el foco va por MENÚ, que nombra la
 *    secuencia —Window > Timelines > <secuencia>— y no depende de dónde estaba. El diálogo también se abre por
 *    menú, así que no depende del perfil de teclado.
 *
 * LAS GUARDAS, y ninguna es por si acaso:
 * - Un solo proyecto abierto: con dos, un foco mal puesto es un clip de otro trabajo.
 * - Después de enfocar y seleccionar, se relee `estado`: proyecto, secuencia y clip tienen que ser los pedidos.
 * - Antes de tipear, tiene que EXISTIR la ventana del diálogo. Sin eso el porcentaje y el Enter le caen a lo que
 *   tenga el foco: tipear «50» en el Timeline mueve el playhead, y en el panel Project renombra.
 * - Al final se comparan TODOS los clips de la secuencia contra el antes, no sólo el objetivo.
 *
 * Es UN Cmd+Z. Necesita la pantalla desbloqueada y Keyboard Maestro Engine corriendo, y TRAE PREMIERE AL FRENTE:
 * no se corre mientras el editor usa la máquina para otra cosa. Un clip pegado al siguiente no lo empuja:
 * conserva lugar y entrada y muestra menos fuente; el último de la pista se estira (medido el 2026-12-10).
 */
const path = require("path");
const { execFileSync } = require("child_process");
const { enviar } = require(path.join(__dirname, "..", "server", "bridge.js"));

const APP_PREMIERE = "/Applications/Adobe Premiere Pro 2026/Adobe Premiere Pro 2026.app";
const BUNDLE_PREMIERE = "com.adobe.PremierePro.26";
/* Esperas en ms. Calibradas a ojo sobre el proyecto de prueba, que es liviano: en uno pesado el diálogo puede
   tardar más, y por eso la ventana se ESPERA mirando (`ESPERA_DIALOGO`) en vez de confiar en una pausa. */
const PAUSA = 900;
const ESPERA_DIALOGO = 8000;

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const xmlEsc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const DESTINO =
  "<key>TargetingType</key><string>Specific</string><key>TargetApplication</key><dict>" +
  `<key>BundleIdentifier</key><string>${BUNDLE_PREMIERE}</string>` +
  "<key>Name</key><string>Adobe Premiere Pro 2026</string>" +
  `<key>NewFile</key><string>${APP_PREMIERE}</string></dict>`;

function osa(lineas, timeout) {
  const args = [];
  for (const l of [].concat(lineas)) args.push("-e", l);
  return execFileSync("osascript", args, { encoding: "utf8", timeout: timeout || 20000 }).trim();
}
/* Las acciones van sueltas, por `do script` con su XML: no hace falta crear ni mantener un macro. */
function km(accion) {
  osa(`tell application "Keyboard Maestro Engine" to do script "${accion.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
}
const menu = (...ruta) => km(
  "<dict><key>MacroActionType</key><string>SelectMenuItem</string><key>Menu</key><array>" +
  ruta.map((r) => `<string>${xmlEsc(r)}</string>`).join("") + "</array>" + DESTINO + "</dict>");
const tecla = (codigo) => km(
  "<dict><key>MacroActionType</key><string>SimulateKeystroke</string>" +
  `<key>KeyCode</key><integer>${codigo}</integer><key>Modifiers</key><integer>0</integer>` +
  "<key>ReleaseAll</key><false/>" + DESTINO + "</dict>");
const tipear = (t) => km(
  "<dict><key>MacroActionType</key><string>InsertText</string><key>Action</key><string>ByTyping</string>" +
  `<key>Text</key><string>${xmlEsc(t)}</string></dict>`);

function corriendo(patron) {
  try { execFileSync("pgrep", ["-f", patron], { encoding: "utf8" }); return true; } catch (e) { return false; }
}
/* Sólo frena con un Yes explícito: ver `pantallaBloqueada` en recargar.js, de donde sale. */
function pantallaBloqueada() {
  try {
    const o = execFileSync("ioreg", ["-n", "Root", "-d1", "-r"], { encoding: "utf8", timeout: 5000 });
    const m = o.match(/CGSSessionScreenIsLocked"?\s*=\s*(\w+)/);
    return !!(m && /^(Yes|true)$/i.test(m[1]));
  } catch (e) { return false; }
}
function appAlFrente() {
  try { return osa('tell application "Keyboard Maestro Engine" to process tokens "%ApplicationBundleID%1%"', 8000); }
  catch (e) { return null; }
}
/* Los títulos de las ventanas de Premiere en pantalla, o null si no se pudo mirar. Igual que en recargar.js. */
function ventanasDePremiere() {
  const jxa = "ObjC.import('CoreGraphics');" +
    "JSON.stringify(ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0)))" +
    ".filter(w => /^Adobe Premiere/.test(w.kCGWindowOwnerName || '')).map(w => String(w.kCGWindowName || '')))";
  try { return JSON.parse(execFileSync("osascript", ["-l", "JavaScript", "-e", jxa], { encoding: "utf8", timeout: 8000 })); }
  catch (e) { return null; }
}
const esDialogo = (t) => /speed/i.test(t) && /duration/i.test(t);
async function esperarDialogo(d, abierto) {
  const hasta = Date.now() + d.esperaDialogo;
  let vs = null;
  do {
    vs = d.ventanas();
    if (Array.isArray(vs) && vs.some(esDialogo) === abierto) return { ok: true, ventanas: vs };
    await d.dormir(400);
  } while (Date.now() < hasta);
  return { ok: false, ventanas: vs };
}

/* Lo que toca el mundo, junto y por parámetro: `test.js` corre `cambiarVelocidad` con un mundo de mentira y
   comprueba, guarda por guarda, que cuando una frena NO salió ninguna tecla. Una guarda que sólo se leyó no es
   una guarda. */
const MUNDO = {
  enviar: enviar, menu: menu, tecla: tecla, tipear: tipear, dormir: dormir, ventanas: ventanasDePremiere,
  alFrente: appAlFrente, bloqueada: pantallaBloqueada, kmCorre: () => corriendo("Keyboard Maestro Engine"),
  traerPremiere: () => { execFileSync("open", ["-a", APP_PREMIERE], { timeout: 15000 }); },
  decir: (t) => console.log(t), esperaDialogo: ESPERA_DIALOGO,
};

function argumentos(argv) {
  const a = { soloClip: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--solo-clip") a.soloClip = true;
    else if (["--proyecto", "--secuencia", "--pista", "--indice", "--pct"].indexOf(k) !== -1) a[k.slice(2)] = argv[++i];
    else throw new Error(`argumento que no conozco: ${k}`);
  }
  for (const k of ["proyecto", "secuencia", "pista", "indice", "pct"]) {
    if (a[k] === undefined) throw new Error(`falta --${k}. Uso: velocidad.js --proyecto P --secuencia S --pista V1 --indice 0 --pct 50 [--solo-clip]`);
  }
  a.indice = Number(a.indice); a.pct = Number(a.pct);
  if (!Number.isInteger(a.indice) || a.indice < 0) throw new Error("--indice es el índice de premiere_clips: un entero desde 0");
  if (!/^[VA]\d+$/.test(a.pista)) throw new Error('--pista es una etiqueta de pista: "V1", "A2"');
  /* El diálogo acepta de 1 a 10.000; negativo no es «invertido», que es una casilla aparte y acá no se toca. */
  if (!(a.pct >= 1 && a.pct <= 10000)) throw new Error("--pct es el porcentaje de velocidad, de 1 a 10000");
  return a;
}

const clave = (c) => `${c.pista}[${c.indice}]`;
const foto = (c) => JSON.stringify([c.nombre, c.cuadros && c.cuadros.desde, c.cuadros && c.cuadros.hasta, c.entrada, c.velocidad]);

/* Devuelve el código de salida: 0 bien, 2 el plano no quedó entero a la velocidad pedida, 3 cambió algo ajeno. Lo que
   frena antes de escribir, tira. */
async function cambiarVelocidad(a, d) {
  const enviar = d.enviar, menu = d.menu, tecla = d.tecla, tipear = d.tipear, dormir = d.dormir, appAlFrente = d.alFrente;
  const g = { proyecto: a.proyecto, secuencia: a.secuencia };

  if (d.bloqueada()) throw new Error("la pantalla está bloqueada (o corre el protector): Keyboard Maestro no inyecta nada y no avisa. No mandé nada.");
  if (!d.kmCorre()) throw new Error("Keyboard Maestro Engine no está corriendo. No mandé nada.");

  const abiertos = (await enviar("proyectosAbiertos", { proyecto: a.proyecto })).proyectos || [];
  if (abiertos.length !== 1) {
    throw new Error(`hay ${abiertos.length} proyectos abiertos (${abiertos.map((p) => p.nombre).join(", ")}) y esto manda teclas: ` +
      "con más de uno, un foco mal puesto es un clip de otro trabajo. Dejá abierto sólo el del clip. No mandé nada.");
  }

  await enviar("secuencias", { proyecto: a.proyecto, nombre: a.secuencia });
  await dormir(PAUSA);
  const antes = (await enviar("clips", g)).clips;
  if (!Array.isArray(antes)) throw new Error("`clips` no devolvió la lista de clips");
  const objetivo = antes.find((c) => c.pista === a.pista && c.indice === a.indice);
  if (!objetivo) throw new Error(`no existe ${a.pista}[${a.indice}] en "${a.secuencia}"`);

  /* EL FOCO, POR MENÚ. Va antes de seleccionar: activar el Timeline puede mover la selección, y la del bridge no
     mueve el foco. */
  d.traerPremiere();
  await dormir(1500);
  const frente = appAlFrente();
  if (frente !== BUNDLE_PREMIERE) throw new Error(`Premiere no quedó al frente (está ${frente || "?"}). No mandé nada.`);
  menu("Window", "Timelines", a.secuencia);
  await dormir(PAUSA);

  const sel = await enviar("seleccionar", Object.assign({ pista: a.pista, indice: a.indice }, g, a.soloClip ? {} : { vinculados: true }));
  if (sel.quedo !== true) throw new Error("el clip no quedó seleccionado: " + sel.resumen + " No mandé nada.");
  if (!a.soloClip && (sel.vinculadosFaltan || []).length) throw new Error("la selección quedó a medias: " + sel.resumen + " No mandé nada.");
  const plano = [clave(objetivo)].concat(a.soloClip ? [] : sel.vinculados || []);
  await dormir(400);

  const e = (await enviar("estado", {})).info || {};
  const pn = String(e.proyectoNombre || "");
  if (!pn || !(pn.indexOf(a.proyecto) !== -1 || a.proyecto.indexOf(pn) !== -1) || e.secuencia !== a.secuencia) {
    throw new Error(`GUARDA: tras enfocar el Timeline el estado es [${pn}] "${e.secuencia}", no lo pedido. No abrí el diálogo.`);
  }
  if (appAlFrente() !== BUNDLE_PREMIERE) throw new Error("Premiere dejó de estar al frente. No abrí el diálogo.");

  menu("Clip", "Speed/Duration...");
  const abrio = await esperarDialogo(d, true);
  if (!abrio.ok) {
    throw new Error("GUARDA: el diálogo de Speed/Duration no apareció, así que NO tipeé nada. Ventanas de Premiere: " +
      (Array.isArray(abrio.ventanas) ? abrio.ventanas.map((t) => `"${t}"`).join(", ") : "no se pudieron leer") +
      ". Si el ítem de menú cambió de nombre, el log de Keyboard Maestro lo dice.");
  }
  await dormir(500);
  tipear(String(a.pct));
  await dormir(PAUSA);
  tecla(36);   // Return
  const cerro = await esperarDialogo(d, false);
  if (!cerro.ok) throw new Error("el diálogo de Speed/Duration SIGUE ABIERTO después del Enter: quedó en pantalla, miralo antes de seguir.");
  await dormir(PAUSA);

  /* El veredicto sale de releer TODO, no del objetivo: lo que cambió y no era del plano es el daño. */
  const despues = (await enviar("clips", g)).clips;
  const porClave = new Map(antes.map((c) => [clave(c), c]));
  const quiero = a.pct / 100;
  const malos = [];
  for (const k of plano) {
    const d = despues.find((c) => clave(c) === k);
    if (!d || Math.abs(d.velocidad - quiero) > 0.005) malos.push(`${k} quedó a ${d ? d.velocidad : "?"}`);
  }
  const ajenos = despues.filter((c) => plano.indexOf(clave(c)) === -1 && (!porClave.has(clave(c)) || foto(porClave.get(clave(c))) !== foto(c)));
  const d0 = despues.find((c) => clave(c) === clave(objetivo));
  d.decir(`${clave(objetivo)} "${objetivo.nombre}": v${objetivo.velocidad} ${objetivo.desde}–${objetivo.hasta} s → ` +
    `v${d0 ? d0.velocidad : "?"} ${d0 ? d0.desde : "?"}–${d0 ? d0.hasta : "?"} s · plano: ${plano.join(", ")}` +
    (a.soloClip ? " (--solo-clip: los vinculados NO se tocaron)" : "") + " · 1 Cmd+Z lo deshace");
  if (despues.length !== antes.length) d.decir(`OJO: había ${antes.length} clips y ahora hay ${despues.length}.`);
  if (ajenos.length) d.decir("OJO, CAMBIÓ LO QUE NO ERA DEL PLANO: " + ajenos.map((c) => `${clave(c)} "${c.nombre}"`).join(", "));
  if (malos.length) { d.decir("NO ENTRÓ EN TODO EL PLANO: " + malos.join(", ")); return 2; }
  return ajenos.length || despues.length !== antes.length ? 3 : 0;
}

if (require.main === module) {
  Promise.resolve().then(() => cambiarVelocidad(argumentos(process.argv.slice(2)), MUNDO))
    .then((codigo) => process.exit(codigo))
    .catch((e) => { console.error("ERROR: " + (e && e.message ? e.message : e)); process.exit(1); });
}
module.exports = { argumentos, esDialogo, cambiarVelocidad };
