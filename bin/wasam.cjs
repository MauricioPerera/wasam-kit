#!/usr/bin/env node
/**
 * wasam — CLI del kit. Gestiona apps PHP-WASM locales.
 *
 * Separación paquete vs workspace:
 *   PKG_ROOT  (read-only, dir de instalación)  -> CORE_SERVER + templates/ (código).
 *   WORKSPACE (dir de trabajo del usuario)       -> registry.json + apps/  (datos).
 *   WORKSPACE = process.env.WASAM_HOME || process.cwd()
 *
 *   init [dir]                          inicializa un workspace (registry.json {apps:{}} + apps/)
 *   new <app>                          crea apps/<app>/public desde templates/, asigna puerto libre, registra
 *   start <app>                         lanza el server (detached), guarda PID, espera respuesta
 *   stop <app>                          mata el PID guardado, borra .pid
 *   list                                tabla app | puerto | estado
 *   call <app> <METHOD> <path> [json]   HTTP request al puerto de la app
 */
'use strict';

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const PKG_ROOT = path.join(__dirname, '..');        // código del paquete (read-only en instalación)
const TEMPLATES = path.join(PKG_ROOT, 'templates');
const CORE_SERVER = path.join(PKG_ROOT, 'core', 'server.cjs');
const BASE_PORT = 3001;

// Workspace del usuario: aquí viven registry.json + apps/. Default = cwd; WASAM_HOME override.
const WORKSPACE = process.env.WASAM_HOME || process.cwd();
const REGISTRY = path.join(WORKSPACE, 'registry.json');
const APPS = path.join(WORKSPACE, 'apps');

function die(msg, code = 1) {
  console.error('wasam: ' + msg);
  process.exit(code);
}

// Comprueba que existe registry.json en WORKSPACE; si no, muere con pista.
// Aplica a todo comando que opera sobre el workspace (new/start/stop/list/call).
function requireWorkspace() {
  if (!fs.existsSync(REGISTRY)) {
    die(`no hay workspace aquí (${WORKSPACE}); ejecuta: wasam init`);
  }
}

function loadRegistry() {
  return JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
}
function saveRegistry(reg) {
  fs.writeFileSync(REGISTRY, JSON.stringify(reg, null, 2) + '\n');
}

function appDir(app) { return path.join(APPS, app); }
function pidFile(app) { return path.join(appDir(app), 'store', '.pid'); }
function isRunning(app) {
  const pf = pidFile(app);
  if (!fs.existsSync(pf)) return false;
  const pid = parseInt(fs.readFileSync(pf, 'utf8').trim(), 10);
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch { // proceso muerto: limpiar .pid stale
    try { fs.unlinkSync(pf); } catch {}
    return false;
  }
}

function freePort(reg) {
  const used = new Set(Object.values(reg.apps || {}).map(a => a.port));
  let p = BASE_PORT;
  while (used.has(p)) p++;
  return p;
}

function cmdInit(dir) {
  const ws = dir ? path.resolve(dir) : WORKSPACE;
  const regPath = path.join(ws, 'registry.json');
  const appsPath = path.join(ws, 'apps');
  if (fs.existsSync(regPath)) {
    console.log(`wasam: ya inicializado (${regPath})`);
    return;
  }
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(appsPath, { recursive: true });
  fs.writeFileSync(regPath, JSON.stringify({ apps: {} }, null, 2) + '\n');
  console.log(`wasam: workspace inicializado en ${ws}`);
  console.log(`wasam: creado ${regPath}`);
  console.log(`wasam: creado ${appsPath}`);
}

function cmdNew(app) {
  if (!app) die('uso: wasam new <app>');
  requireWorkspace();
  const reg = loadRegistry();
  if (reg.apps[app]) die(`la app '${app}' ya existe`);
  const dir = appDir(app);
  const pub = path.join(dir, 'public');
  fs.mkdirSync(pub, { recursive: true });
  fs.mkdirSync(path.join(dir, 'store'), { recursive: true });
  fs.copyFileSync(path.join(TEMPLATES, 'index.php'), path.join(pub, 'index.php'));
  fs.copyFileSync(path.join(TEMPLATES, 'app.html'), path.join(pub, 'app.html'));
  const port = freePort(reg);
  reg.apps[app] = { port };
  saveRegistry(reg);
  console.log(`wasam: creada app '${app}' en apps/${app}/public (puerto ${port})`);
}

// Arranca la app si NO está corriendo y espera a que /info responda (~10s).
// Reutilizado por `start` y `call` (no duplica la lógica de spawn/poll).
// Resuelve { started, port, confirmed }:
//   started   = true si la auto-arrancó (no estaba corriendo); false si ya corría.
//   confirmed = true si /info respondió 200 antes del deadline.
// No la para tras arrancar: queda corriendo para calls sucesivas.
function ensureRunning(app) {
  const reg = loadRegistry();
  if (!reg.apps[app]) die(`la app '${app}' no está registrada (ejecuta: wasam new ${app})`);
  const port = reg.apps[app].port;
  if (isRunning(app)) return Promise.resolve({ started: false, port, confirmed: true });
  fs.mkdirSync(path.join(appDir(app), 'store'), { recursive: true });

  const out = fs.openSync(path.join(appDir(app), 'store', 'server.log'), 'w');
  const child = spawn(process.execPath, [CORE_SERVER], {
    detached: true,
    stdio: ['ignore', out, out],
    env: { ...process.env, WASAM_APP: app, PORT: String(port), WASAM_HOME: WORKSPACE },
  });
  child.unref();
  fs.writeFileSync(pidFile(app), String(child.pid));

  return new Promise((resolve) => {
    // esperar a que responda /info hasta ~10s
    const deadline = Date.now() + 10000;
    (function poll() {
      const req = http.get({ host: '127.0.0.1', port, path: '/info', timeout: 1500 }, (r) => {
        let data = '';
        r.on('data', (c) => data += c);
        r.on('end', () => {
          if (r.statusCode === 200) { resolve({ started: true, port, confirmed: true }); return; }
          retry();
        });
      });
      req.on('error', retry);
      req.on('timeout', () => { req.destroy(); retry(); });
      function retry() {
        if (Date.now() > deadline) { resolve({ started: true, port, confirmed: false }); return; }
        setTimeout(poll, 400);
      }
    })();
  });
}

function cmdStart(app) {
  if (!app) die('uso: wasam start <app>');
  requireWorkspace();
  const reg = loadRegistry();
  if (!reg.apps[app]) die(`la app '${app}' no está registrada (ejecuta: wasam new ${app})`);
  if (isRunning(app)) die(`la app '${app}' ya está corriendo`);
  ensureRunning(app).then(({ port, confirmed }) => {
    if (confirmed) console.log(`wasam: app '${app}' corriendo -> http://localhost:${port} (/info OK)`);
    else console.log(`wasam: app '${app}' lanzada -> http://localhost:${port} (sin confirmar /info en 10s)`);
  });
}

function cmdStop(app) {
  if (!app) die('uso: wasam stop <app>');
  requireWorkspace();
  const pf = pidFile(app);
  if (!fs.existsSync(pf)) { console.log(`wasam: la app '${app}' no estaba corriendo`); return; }
  const pid = parseInt(fs.readFileSync(pf, 'utf8').trim(), 10);
  try {
    process.kill(pid);
    console.log(`wasam: app '${app}' detenida (pid ${pid})`);
  } catch (e) {
    console.log(`wasam: la app '${app}' no estaba corriendo (pid ${pid} muerto)`);
  }
  try { fs.unlinkSync(pf); } catch {}
}

function cmdList() {
  requireWorkspace();
  const reg = loadRegistry();
  const apps = Object.keys(reg.apps).sort();
  if (!apps.length) { console.log('wasam: sin apps registradas'); return; }
  const rows = apps.map(a => [a, String(reg.apps[a].port), isRunning(a) ? 'running' : 'stopped']);
  const w = [4, 5, 7];
  const hdr = ['app', 'puerto', 'estado'];
  const line = (c) => c.map((v, i) => String(v).padEnd(Math.max(w[i], hdr[i].length))).join('  ');
  console.log(line(hdr));
  rows.forEach(r => console.log(line(r)));
}

// Normaliza la <path> de `wasam call` para tolerar el shell.
// HEURÍSTICA (ver tarea): git-bash/MSYS convierte un argumento que empieza con
// '/' en una ruta Windows ANTES de que llegue a node. Ejemplos reales en MINGW64:
//   '/info'      -> 'C:/Program Files/Git/info'
//   '/api/notes' -> 'C:/Program Files/Git/api/notes'
// (MSYS prepend el root de git-bash; EXEPATH señala 'C:\Program Files\Git\bin'.)
// En PowerShell/cmd esto NO ocurre. Recuperamos la ruta intencionada así:
//   - Si no contiene ':' ni '\' y no empieza con '/' -> prepend '/' (el usuario
//     pasó 'api/notes', que MSYS NO convierte al no empezar con '/').
//   - Si contiene ':' o '\' (mangled Windows): se normalizan barras invertidas y
//     se recorta el prefijo igual a algún ancla conocida: cwd, PKG_ROOT, o el
//     root de git-bash derivado de EXEPATH (dirname y dirname^2, para cubrir
//     'C:\Program Files\Git\bin' y 'C:\Program Files\Git'). Si algún ancla coincide,
//     nos quedamos con el sufijo.
//   - Si NINGÚN ancla coincide (mangling desconocido), como mínimo nos quedamos
//     con el último componente (documentado como heurística de mínimo).
// Garantía final: la ruta pasada a http.request empieza por '/' y no contiene
// ':' ni '\'; si tras normalizar todavía los tuviera, se codifica con encodeURI.
function normalizeCallPath(p) {
  if (p == null) return p;
  let raw = String(p);
  if (/[:\\]/.test(raw)) {
    const fwd = raw.replace(/\\/g, '/');
    const anchors = [];
    for (const a of [process.cwd(), PKG_ROOT, process.env.EXEPATH]) {
      if (!a) continue;
      const f = a.replace(/\\/g, '/');
      anchors.push(f);
      // cubre 'C:\Program Files\Git\bin' -> también 'C:\Program Files\Git'
      const d = f.replace(/\/[^/]+$/, '');
      if (d) anchors.push(d);
    }
    let suffix = null;
    for (const a of anchors) {
      if (fwd.toLowerCase().startsWith(a.toLowerCase())) {
        suffix = fwd.slice(a.length);
        break;
      }
    }
    if (suffix == null) {
      // mínimo: último componente
      const segs = fwd.split('/').filter(Boolean);
      suffix = segs.length ? segs[segs.length - 1] : '';
    }
    raw = suffix.replace(/^\/+/, '');
  }
  if (!raw.startsWith('/')) raw = '/' + raw;
  if (raw.includes(':') || raw.includes('\\')) {
    raw = encodeURI(raw.replace(/\\/g, '/'));
  }
  return raw;
}

function cmdCall(app, method, p, jsonBody) {
  if (!app || !method || !p) die('uso: wasam call <app> <METHOD> <path> [jsonBody]');
  requireWorkspace();
  const reg = loadRegistry();
  if (!reg.apps[app]) die(`la app '${app}' no está registrada`);
  // Auto-start: si la app NO está corriendo, la arranca (misma lógica que `start`)
  // y luego hace la request. La deja corriendo para calls sucesivas.
  // La nota de auto-start va a stderr para no contaminar el stdout (status + body)
  // que el agente parsea.
  ensureRunning(app).then(({ port, started }) => {
    if (started) console.error(`wasam: auto-start de '${app}'...`);
    method = method.toUpperCase();
    const pathNorm = normalizeCallPath(p);
    const body = jsonBody != null ? Buffer.from(jsonBody, 'utf8') : undefined;
    const opts = { host: '127.0.0.1', port, path: pathNorm, method, timeout: 15000 };
    if (body) { opts.headers = { 'Content-Type': 'application/json', 'Content-Length': body.length }; }
    const req = http.request(opts, (r) => {
      let data = '';
      r.on('data', (c) => data += c);
      r.on('end', () => {
        console.log(`${r.statusCode}`);
        console.log(data);
      });
    });
    req.on('error', (e) => die(`call falló: ${e.message}`));
    req.on('timeout', () => { req.destroy(); die('call: timeout'); });
    if (body) req.write(body);
    req.end();
  });
}

const HELP = `wasam — kit de apps locales PHP-WASM + SQLite

Opera sobre el directorio actual (workspace del usuario): registry.json + apps/.
Usa WASAM_HOME para apuntar a otro workspace. El código del paquete (server + starter)
es read-only y vive en el dir de instalación.

Uso:
  wasam init [dir]                       inicializa el workspace: registry.json {apps:{}} + apps/
                                         (idempotente; si registry.json ya existe, no lo sobrescribe)
  wasam new <app>                        crea la app y la registra (asigna puerto libre)
  wasam start <app>                      lanza el server detached y guarda el PID
  wasam stop <app>                       detiene el server
  wasam list                             lista apps: app | puerto | estado
  wasam call <app> <METHOD> <path> [json] hace una request HTTP a la app
  wasam help                             muestra esta ayuda

Ejemplos:
  wasam init
  wasam new notes
  wasam start notes
  wasam call notes GET /info
  wasam call notes POST /api/notes '{"text":"hola"}'
  wasam call notes GET /api/notes
  wasam stop notes`;

const [, , cmd, ...rest] = process.argv;
switch (cmd) {
  case undefined: case '-h': case '--help': case 'help':
    console.log(HELP); break;
  case 'init':   cmdInit(rest[0]); break;
  case 'new':    cmdNew(rest[0]); break;
  case 'start': cmdStart(rest[0]); break;
  case 'stop':   cmdStop(rest[0]); break;
  case 'list':   cmdList(); break;
  case 'call':   cmdCall(rest[0], rest[1], rest[2], rest[3]); break;
  default: die(`comando desconocido '${cmd}'. Usa: wasam help`);
}