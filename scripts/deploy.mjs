// Despliega el mini RIS en Cloudflare (Workers + D1):
//   1. crea la base D1 "turnero-db" si no existe y anota su id en wrangler.jsonc
//   2. la primera vez carga schema + seed y cambia las contraseñas de los
//      usuarios de prueba por unas al azar (se muestran una sola vez; con
//      --nuevas-contrasenas se vuelven a generar); después, solo aplica las
//      migraciones pendientes
//   3. carga SOLO los pacientes ficticios (demo-patients.ficticios.json):
//      demo-patients.local.json nunca sale de tu compu
//   4. crea el secreto JWT_SECRET si falta
//   5. despliega el backend, compila el frontend apuntando a él, despliega el
//      frontend y deja el CORS del backend limitado al frontend
// Necesita estar logueado en Cloudflare (npx wrangler login) o tener
// CLOUDFLARE_API_TOKEN en el entorno.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { CONDITIONS } from '../backend/src/utils/demoConditions.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const backend = join(root, 'backend');
const frontend = join(root, 'frontend');
const DB = 'turnero-db';

function sh(cmd, cwd, { quiet = false, input, allowFail = false } = {}) {
  if (!quiet) console.log(`\n> ${cmd}   (${cwd.replace(root, '.') || '.'})`);
  const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', input, stdio: quiet || input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['inherit', 'pipe', 'inherit'] });
  if (!quiet && r.stdout) process.stdout.write(r.stdout);
  if (r.status !== 0) {
    if (allowFail) return null;
    console.error(`\n✘ Falló: ${cmd}\n${r.stderr || ''}${quiet ? r.stdout || '' : ''}`);
    process.exit(r.status || 1);
  }
  return r.stdout || '';
}
// Siempre el wrangler del backend (el frontend no lo tiene instalado).
const WRANGLER = `"${process.execPath}" "${join(backend, 'node_modules', 'wrangler', 'bin', 'wrangler.js')}"`;
const wrangler = (args, cwd = backend, opts) => sh(`${WRANGLER} ${args}`, cwd, opts);
const json = (out) => JSON.parse(out.slice(out.search(/[[{]/)));
const remoteQuery = (sql) => json(wrangler(`d1 execute ${DB} --remote --json --command "${sql}"`, backend, { quiet: true }))[0]?.results || [];
const remoteFile = (file) => wrangler(`d1 execute ${DB} --remote --file=${file} -y`);

// Dependencias
for (const dir of [backend, frontend]) if (!existsSync(join(dir, 'node_modules'))) sh('npm install --no-audit --no-fund', dir);

// 1. Base D1
let db = json(wrangler('d1 list --json', backend, { quiet: true })).find((d) => d.name === DB);
if (!db) {
  wrangler(`d1 create ${DB}`);
  db = json(wrangler('d1 list --json', backend, { quiet: true })).find((d) => d.name === DB);
}
const cfgPath = join(backend, 'wrangler.jsonc');
const cfg = readFileSync(cfgPath, 'utf8');
if (!cfg.includes(db.uuid)) {
  writeFileSync(cfgPath, cfg.replace(/"database_id": "[^"]*"/, `"database_id": "${db.uuid}"`));
  console.log(`\n✔ wrangler.jsonc apunta a la base ${DB} (${db.uuid})`);
}

// 2. Esquema, datos iniciales y migraciones
const tmpDir = join(backend, '.wrangler');
mkdirSync(tmpDir, { recursive: true });
const migrations = readdirSync(join(backend, 'migrations')).filter((x) => x.endsWith('.sql')).sort();
const fresh = !remoteQuery("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'").length;
if (fresh) {
  remoteFile('./schema.sql');
  remoteFile('./seed.sql');
  writeFileSync(
    join(tmpDir, 'remote-init.sql'),
    [
      'CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT);',
      ...migrations.map((f) => `INSERT OR IGNORE INTO _migrations (name, applied_at) VALUES ('${f}', datetime('now'));`),
    ].join('\n')
  );
  remoteFile('./.wrangler/remote-init.sql');
} else {
  remoteQuery('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT)');
  const applied = new Set(remoteQuery('SELECT name FROM _migrations').map((r) => r.name));
  for (const f of migrations.filter((f) => !applied.has(f))) {
    remoteFile(`./migrations/${f}`);
    remoteQuery(`INSERT INTO _migrations (name, applied_at) VALUES ('${f}', datetime('now'))`);
  }
}

// Las contraseñas del seed son públicas (están en el repo): en la nube se
// cambian por unas al azar la primera vez, o con --nuevas-contrasenas.
let passwords = null;
if (fresh || process.argv.includes('--nuevas-contrasenas')) {
  const bcrypt = createRequire(join(backend, 'package.json'))('bcryptjs');
  passwords = remoteQuery('SELECT id, email FROM users').map((u) => ({ ...u, password: randomBytes(9).toString('base64url') }));
  writeFileSync(
    join(tmpDir, 'remote-passwords.sql'),
    passwords.map((u) => `UPDATE users SET password_hash = '${bcrypt.hashSync(u.password, 10)}' WHERE id = ${u.id};`).join('\n')
  );
  remoteFile('./.wrangler/remote-passwords.sql');
  console.log('\n✔ Usuarios con contraseñas nuevas (anotalas: no se vuelven a mostrar; se cambian en Configuración → Usuarios):');
  for (const u of passwords) console.log(`  ${u.email.padEnd(26)} ${u.password}`);
}

// 3. Pacientes de la demo: solo los ficticios del repo.
const pool = JSON.parse(readFileSync(join(backend, 'demo-patients.ficticios.json'), 'utf8')).filter((p) => p && p.dni);
const q = (v) => (v === null || v === undefined || v === '' ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const notes = (p) => [p.extra, ...(p.conditions || []).map((c) => CONDITIONS[c]?.patient)].filter(Boolean).join('. ');
writeFileSync(
  join(tmpDir, 'remote-pool.sql'),
  [
    ...pool.map(
      (p) =>
        `INSERT INTO patients (dni, first_name, last_name, birth_date, sex, insurance_id, affiliate_number, weight_kg, notes)
         VALUES (${q(p.dni)}, ${q(p.first_name)}, ${q(p.last_name)}, ${q(p.birth_date)}, ${q(p.sex)},
           (SELECT id FROM insurances WHERE code = ${q(p.insurance)}), ${q(p.affiliate_number)}, ${p.weight_kg ? Number(p.weight_kg) : 'NULL'}, ${q(notes(p))})
         ON CONFLICT(dni) DO UPDATE SET notes = excluded.notes;`
    ),
    `INSERT INTO settings (key, value) VALUES ('demo_pool', ${q(JSON.stringify(pool))}) ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
  ].join('\n')
);
remoteFile('./.wrangler/remote-pool.sql');

// 4. Secretos
// Falla si el Worker todavía no existe (primer despliegue): sin secretos.
const secretList = wrangler('secret list --format json', backend, { quiet: true, allowFail: true });
const secrets = secretList ? json(secretList) : [];
if (!secrets.some((s) => s.name === 'JWT_SECRET')) {
  // El Worker tiene que existir para guardarle un secreto: primero un deploy.
  wrangler('deploy');
  wrangler('secret put JWT_SECRET', backend, { input: randomBytes(32).toString('hex') });
}

// 5. Backend → frontend → CORS
const urlOf = (out) => out.match(/https:\/\/[\w.-]+\.workers\.dev/)?.[0];
const apiUrl = urlOf(wrangler('deploy'));
if (!apiUrl) {
  console.error('\n✘ No encontré la URL del backend en la salida de wrangler deploy');
  process.exit(1);
}
// En la nube el botón de ejemplo carga ±7 días (el plan gratis de D1 limita las escrituras diarias).
process.env.VITE_API_URL = `${apiUrl}/api`;
process.env.VITE_DEMO_DAYS = '7';
sh('npx vite build', frontend);
// El frontend se sirve desde un Worker con los archivos de dist/ incrustados
// (sin "assets" de Workers: su subida usa un token propio que algunos proxys
// corporativos pisan). Rutas desconocidas → index.html (SPA).
const dist = join(frontend, 'dist');
const files = {};
const walk = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else files[full.slice(dist.length).replace(/\\/g, '/')] = readFileSync(full).toString('base64');
  }
};
walk(dist);
const siteDir = join(frontend, '.deploy');
mkdirSync(siteDir, { recursive: true });
writeFileSync(
  join(siteDir, 'worker.js'),
  `const FILES = ${JSON.stringify(files)};
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon', json: 'application/json', txt: 'text/plain', woff2: 'font/woff2' };
const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
export default {
  fetch(request) {
    let path = new URL(request.url).pathname;
    if (!FILES[path]) path = '/index.html';
    const ext = path.split('.').pop();
    const cache = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    return new Response(bytes(FILES[path]), { headers: { 'content-type': TYPES[ext] || 'application/octet-stream', 'cache-control': cache } });
  },
};
`
);
// Config propia: si no, wrangler toma frontend/wrangler.jsonc (con "assets").
writeFileSync(join(siteDir, 'wrangler.json'), JSON.stringify({ name: 'turnero-frontend', main: 'worker.js', compatibility_date: '2024-09-23' }));
const webUrl = urlOf(wrangler('deploy --config wrangler.json', siteDir));
if (!webUrl) {
  console.error('\n✘ No encontré la URL del frontend en la salida de wrangler deploy');
  process.exit(1);
}
wrangler(`deploy --var CORS_ORIGIN:${webUrl}`);

console.log(`
✔ Mini RIS desplegado
  Web: ${webUrl}
  API: ${apiUrl}/api`);
