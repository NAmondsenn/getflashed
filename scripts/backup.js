// Writes a complete, consistent copy of the database to the backups folder.
// Safe while the server is running. Usage: npm run backup
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
try { process.loadEnvFile(path.join(root, '.env')); }
catch (e) { if (e.code !== 'ENOENT') throw e; }

const dataDir   = path.resolve(root, process.env.DATA_DIR || 'data');
const backupDir = process.env.BACKUP_DIR ? path.resolve(root, process.env.BACKUP_DIR) : path.join(dataDir, 'backups');
const dbFile    = path.join(dataDir, 'data.db');
if (!fs.existsSync(dbFile)) {
  console.error(`No database found at ${dbFile}`);
  process.exit(1);
}

const d = new Date();
const p = n => String(n).padStart(2, '0');
const name = `manual-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.db`;
fs.mkdirSync(backupDir, { recursive: true });
const file = path.join(backupDir, name);

const db = new Database(dbFile, { readonly: true, fileMustExist: true });
db.prepare('VACUUM INTO ?').run(file);
db.close();

// A database the server hasn't upgraded yet still holds the old version's secrets;
// keep them out of backups (the server removes them from data.db on its next start). That includes any AI key an older
// version saved: keys live in Tidal now, and the column is left empty.
const copy = new Database(file);
const has = name => copy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
if (has('config')) copy.prepare("DELETE FROM config WHERE key IN ('session_secret', 'enc_key')").run();
if (has('users') && copy.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'api_key_enc')) {
  copy.prepare('UPDATE users SET api_key_enc = NULL').run();
}
if (has('sessions')) copy.prepare('DELETE FROM sessions').run();
// The current table (`sessions` above is the old version's): a backup shouldn't carry sign-ins.
if (has('auth_sessions')) copy.prepare('DELETE FROM auth_sessions').run();
copy.exec('VACUUM');   // so deleted values don't linger in free pages
copy.close();
console.log(`Backed up to ${file}`);
