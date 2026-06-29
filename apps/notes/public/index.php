<?php
/**
 * Front controller de la app PHP que corre dentro de php-wasm.
 * Pequena REST API de "notas" sobre SQLite.
 *
 * La base de datos vive en /data/app.sqlite, y /data esta montado
 * contra una carpeta REAL del disco (ver server.cjs), asi que los
 * datos persisten entre reinicios y son legibles desde fuera.
 */
header('Content-Type: application/json; charset=utf-8');
header('Access-Control-Allow-Origin: *');

$dbPath = $_SERVER['DB_PATH'] ?? '/app/app.sqlite';
$db = new PDO('sqlite:' . $dbPath);
$db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
// WAL: escritura más segura y mejor concurrencia de lectura.
$db->exec('PRAGMA journal_mode=WAL');
$db->exec('PRAGMA busy_timeout=5000');
$db->exec('CREATE TABLE IF NOT EXISTS notes (
    id    INTEGER PRIMARY KEY AUTOINCREMENT,
    text  TEXT NOT NULL,
    done  INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime(\'now\'))
)');

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$path   = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
$path   = rtrim($path, '/') ?: '/';

function body_json(): array {
    $raw = file_get_contents('php://input');
    if ($raw === '' || $raw === false) return [];
    $data = json_decode($raw, true);
    return is_array($data) ? $data : [];
}
function send($data, int $status = 200): void {
    http_response_code($status);
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT);
    exit;
}

if ($path === '/' && $method === 'GET') {
    header('Content-Type: text/html; charset=utf-8');
    readfile('/var/www/app.html');
    exit;
}
if ($path === '/info' && $method === 'GET') {
    send(['app' => 'php-wasm-demo', 'php' => PHP_VERSION, 'sqlite' => true]);
}
if ($path === '/api/notes' && $method === 'GET') {
    $rows = $db->query('SELECT * FROM notes ORDER BY id DESC')->fetchAll(PDO::FETCH_ASSOC);
    send(['notes' => $rows]);
}
if ($path === '/api/notes' && $method === 'POST') {
    $in = body_json();
    $text = trim($in['text'] ?? '');
    if ($text === '') send(['error' => 'text requerido'], 422);
    $stmt = $db->prepare('INSERT INTO notes (text) VALUES (:t)');
    $stmt->execute([':t' => $text]);
    $id = (int) $db->lastInsertId();
    $note = $db->query("SELECT * FROM notes WHERE id = $id")->fetch(PDO::FETCH_ASSOC);
    send(['note' => $note], 201);
}
if ($method === 'POST' && preg_match('#^/api/notes/(\d+)/toggle$#', $path, $m)) {
    $id = (int) $m[1];
    $db->prepare('UPDATE notes SET done = 1 - done WHERE id = :id')->execute([':id' => $id]);
    $note = $db->query("SELECT * FROM notes WHERE id = $id")->fetch(PDO::FETCH_ASSOC);
    if (!$note) send(['error' => 'no encontrada'], 404);
    send(['note' => $note]);
}
if ($method === 'DELETE' && preg_match('#^/api/notes/(\d+)$#', $path, $m)) {
    $db->prepare('DELETE FROM notes WHERE id = :id')->execute([':id' => (int) $m[1]]);
    send(['deleted' => (int) $m[1]]);
}
send(['error' => 'ruta no encontrada', 'path' => $path, 'method' => $method], 404);
