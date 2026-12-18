// Creates .env with fresh random secrets (or adds any that are missing).
// Usage: npm run setup
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const envPath = path.join(__dirname, '..', '.env');
const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
const has = key => new RegExp(`^${key}=.+`, 'm').test(existing);

const additions = [];
if (!has('SESSION_SECRET')) additions.push(`SESSION_SECRET=${crypto.randomBytes(48).toString('hex')}`);
if (!has('DATA_KEY'))       additions.push(`DATA_KEY=${crypto.randomBytes(32).toString('hex')}`);

if (!additions.length) {
  console.log('.env already has SESSION_SECRET and DATA_KEY; nothing to do.');
  process.exit(0);
}

const header = existing ? '' : [
  '# GetFlashed secrets. Keep this file private and out of git and shared backups.',
  '# Losing DATA_KEY means saved reminder addresses and Tidal grants must be re-entered; changing SESSION_SECRET signs everyone out.',
  '# Optional settings are documented in .env.example.',
  '',
].join('\n');
const sep = existing && !existing.endsWith('\n') ? '\n' : '';
fs.writeFileSync(envPath, existing + sep + header + additions.join('\n') + '\n', { mode: 0o600 });
console.log(`${existing ? 'Updated' : 'Created'} ${envPath} (${additions.map(a => a.split('=')[0]).join(', ')}).`);
