/**
 * Server PHP-WASM GENÉRICO del kit wasam.
 *
 * No hardcodea la app: se parametriza por variables de entorno:
 *   WASAM_APP    (obligatorio) nombre de la app en apps/<app>
 *   PORT         (obligatorio) puerto loopback a escuchar
 *   PHP_VERSION  (opcional, default 8.3)
 *
 * Sirve los scripts desde apps/<WASAM_APP>/public (montado en /var/www),
 * persiste la base SQLite en apps/<WASAM_APP>/store/app.sqlite, y escucha
 * en 127.0.0.1:PORT. Reutiliza el patrón del server de referencia:
 * instancia PHP única reutilizada, requests serializados, DB en FS
 * en-memoria de PHP volcada a un .sqlite real tras cada request.
 */
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');

const { loadNodeRuntime, createNodeFsMountHandler } = require('@php-wasm/node');
const { PHP } = require('@php-wasm/universal');

const APP = process.env.WASAM_APP;
const PORT = process.env.PORT;
const PHP_VERSION = process.env.PHP_VERSION || '8.3';

if (!APP || !PORT) {
  console.error('wasam: server requiere WASAM_APP y PORT');
  process.exit(1);
}

// Base de la app resuelta desde el WORKSPACE del usuario (WASAM_HOME), no desde el
// dir del paquete. Fallback a process.cwd() si WASAM_HOME no está. Así el server
// lee/escribe los datos de la app en la carpeta de trabajo del usuario, mientras
// el código del paquete vive read-only en el dir de instalación.
const APP_BASE   = path.join(process.env.WASAM_HOME || process.cwd(), 'apps', APP);
const PUBLIC_DIR = path.join(APP_BASE, 'public');
const STORE_DIR  = path.join(APP_BASE, 'store');
const DB_HOST    = path.join(STORE_DIR, 'app.sqlite');
const DOC_ROOT    = '/var/www';
const DB_VFS      = '/app/app.sqlite';

let php;
let saving = Promise.resolve();

async function boot() {
  if (!fs.existsSync(PUBLIC_DIR)) {
    throw new Error(`no existe la app '${APP}' (falta ${PUBLIC_DIR})`);
  }
  fs.mkdirSync(STORE_DIR, { recursive: true });
  php = new PHP(await loadNodeRuntime(PHP_VERSION, { emscriptenOptions: { processId: 1 } }));

  php.mkdirTree(DOC_ROOT);
  await php.mount(DOC_ROOT, createNodeFsMountHandler(PUBLIC_DIR));

  php.mkdirTree('/app');
  if (fs.existsSync(DB_HOST)) {
    php.writeFile(DB_VFS, fs.readFileSync(DB_HOST));
  }
}

function persist() {
  try {
    const bytes = php.readFileAsBuffer(DB_VFS);
    fs.writeFileSync(DB_HOST, Buffer.from(bytes));
  } catch (_) { /* aún no existe: nada que guardar */ }
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

async function handle(req, res) {
  const body = await readBody(req);
  saving = saving.then(async () => {
    try {
      const result = await php.run({
        scriptPath: `${DOC_ROOT}/index.php`,
        relativeUri: req.url,
        method: req.method,
        headers: Object.fromEntries(
          Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v])
        ),
        body: body.length ? body : undefined,
        $_SERVER: { REQUEST_URI: req.url, REQUEST_METHOD: req.method, DB_PATH: DB_VFS },
      });
      persist();
      res.statusCode = result.httpStatusCode || 200;
      for (const [k, v] of Object.entries(result.headers || {})) {
        res.setHeader(k, Array.isArray(v) ? v.join(', ') : v);
      }
      res.end(Buffer.from(result.bytes));
    } catch (err) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: String((err && err.message) || err) }));
    }
  });
  return saving;
}

(async () => {
  await boot();
  http.createServer(handle).listen(PORT, '127.0.0.1', () => {
    console.log(`wasam: app=${APP} PHP=${PHP_VERSION} -> http://localhost:${PORT}`);
  });
})().catch((e) => { console.error(e); process.exit(1); });