// Sets a new password for an account, for when it's been forgotten. It works on the
// database file directly, so only someone with access to this machine can use it.
//
//   npm run reset-password                  list the accounts
//   npm run reset-password -- <username>    set a new password (typed twice, not shown)
//
// The new password can also be piped in: echo "…" | npm run reset-password -- <username>
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { hashPassword, passwordProblem } = require('../lib/passwords.js');

const root = path.join(__dirname, '..');
try { process.loadEnvFile(path.join(root, '.env')); }
catch (e) { if (e.code !== 'ENOENT') throw e; }
const dbFile = path.join(path.resolve(root, process.env.DATA_DIR || 'data'), 'data.db');
if (!fs.existsSync(dbFile)) {
  console.error(`No database found at ${dbFile}`);
  process.exit(1);
}

// Reads one line from the terminal without echoing what's typed.
function askHidden(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = s => { if (!muted) rl.output.write(s); };
    rl.question(question, answer => { rl.output.write('\n'); rl.close(); resolve(answer); });
    muted = true;   // the prompt has been written; hide the typing
  });
}
async function readPiped() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data.split(/\r?\n/)[0];
}
function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

async function main(db) {
  const username = process.argv[2];
  if (!username) {
    const users = db.prepare('SELECT username FROM users ORDER BY id').all().map(u => u.username);
    console.log(users.length ? `Accounts: ${users.join(', ')}` : 'There are no accounts yet.');
    console.log('Usage: npm run reset-password -- <username>');
    return;
  }
  const user = db.prepare('SELECT id, username FROM users WHERE username = ? COLLATE NOCASE').get(username);
  if (!user) return fail(`No account called "${username}". Run without a username to list them.`);

  let password;
  if (process.stdin.isTTY) {
    password = await askHidden(`New password for ${user.username} (at least 10 characters): `);
    const problem = passwordProblem(password);
    if (problem) return fail(`${problem}. Nothing was changed.`);
    if ((await askHidden('Type it again: ')) !== password) return fail("The passwords didn't match. Nothing was changed.");
  } else {
    password = await readPiped();
    const problem = passwordProblem(password);
    if (problem) return fail(`${problem}. Nothing was changed.`);
  }

  const hash = await hashPassword(password);
  db.transaction(() => {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'auth_sessions'").get()) {
      db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(user.id);
    }
  })();
  console.log(`Password changed for ${user.username}. Any signed-in sessions were signed out.`);
}

const db = new Database(dbFile, { fileMustExist: true });
main(db).finally(() => db.close());
