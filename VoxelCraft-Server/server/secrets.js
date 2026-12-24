'use strict';
// House secrets: the bedtime word and Butt's password.
// Only salted scrypt hashes are stored, so opening the file shows nothing
// useful. The file lives in the Windows user's local app data (with the
// saves), and is written by `"VoxelCraft Server.exe" --set-secrets`.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

// VOXELCRAFT_DATA points tests at a scratch folder.
const DIR = process.env.VOXELCRAFT_DATA ||
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'VoxelCraft');
const FILE = path.join(DIR, 'house.json');
const SCRYPT = { N: 16384, r: 8, p: 1 };
const KEYLEN = 32;

const normWord = (s) => String(s || '').trim().toLowerCase(); // bedtime word: any capitals
const normPass = (s) => String(s || '');

function makeHash(text) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(text, salt, KEYLEN, SCRYPT);
  return { salt: salt.toString('base64'), hash: hash.toString('base64') };
}
function sameHash(entry, got) {
  const want = Buffer.from(entry.hash, 'base64');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function load() {
  try {
    const s = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { bedtime: s.bedtime && s.bedtime.hash ? s.bedtime : null, butt: s.butt && s.butt.hash ? s.butt : null };
  } catch (e) {
    return { bedtime: null, butt: null };
  }
}
let current = load();

function checkButtPassword(password) {
  if (!current.butt || typeof password !== 'string' || !password) return false;
  const got = crypto.scryptSync(normPass(password), Buffer.from(current.butt.salt, 'base64'), KEYLEN, SCRYPT);
  return sameHash(current.butt, got);
}
// Async versions for the running server, so checking never stalls the game.
function makeHashAsync(text) {
  const salt = crypto.randomBytes(16);
  return new Promise((resolve, reject) => crypto.scrypt(text, salt, KEYLEN, SCRYPT, (err, hash) =>
    err ? reject(err) : resolve({ salt: salt.toString('base64'), hash: hash.toString('base64') })));
}
function checkHashAsync(entry, text) {
  if (!entry || !text) return Promise.resolve(false);
  return new Promise((resolve) => crypto.scrypt(text, Buffer.from(entry.salt, 'base64'), KEYLEN, SCRYPT,
    (err, got) => resolve(!err && sameHash(entry, got))));
}
// Async so a chat message never stalls the game while it is checked.
function checkBedtimeWord(text, cb) {
  const entry = current.bedtime;
  const word = normWord(text);
  if (!entry || !word || /\s/.test(word) || word.length > 64) return cb(false);
  crypto.scrypt(word, Buffer.from(entry.salt, 'base64'), KEYLEN, SCRYPT, (err, got) => cb(!err && sameHash(entry, got)));
}

// ---- `--set-secrets`: asks with hidden typing ----
let pending = ''; // typed ahead (or piped) but not yet asked for
function askHidden(question) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    let text = '';
    const take = () => {
      while (pending) {
        const ch = pending[0];
        pending = pending.slice(1);
        if (ch === '\r' || ch === '\n') {
          if (ch === '\r' && pending[0] === '\n') pending = pending.slice(1);
          stdin.removeListener('data', onData);
          if (stdin.isTTY) stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write('\n');
          resolve(text);
          return true;
        } else if (ch === '\u0003') { // Ctrl+C
          process.stdout.write('\n');
          process.exit(1);
        } else if (ch === '\b' || ch === '\u007f') {
          if (text) { text = text.slice(0, -1); process.stdout.write('\b \b'); }
        } else if (ch >= ' ') {
          text += ch;
          process.stdout.write('*');
        }
      }
      return false;
    };
    const onData = (buf) => { pending += buf.toString('utf8'); take(); };
    if (take()) return;
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.resume();
  });
}

async function setupInteractive(rootDir) {
  console.log('\n  Set the house secrets (typing is hidden).\n');
  if (current.butt) {
    const old = await askHidden('  Current Butt password: ');
    if (!checkButtPassword(old)) {
      console.log('\n  Wrong password. Nothing changed.\n');
      return;
    }
  }
  let pass;
  for (;;) {
    pass = await askHidden('  New Butt password: ');
    if (pass.length < 4) { console.log('  At least 4 characters, please.'); continue; }
    if (pass !== await askHidden('  Type it again: ')) { console.log('  Those did not match. Try again.'); continue; }
    break;
  }
  let word;
  for (;;) {
    word = normWord(await askHidden('  New bedtime word (one word, capitals do not matter): '));
    if (!word || /\s/.test(word) || word.length > 64) { console.log('  One word, no spaces, please.'); continue; }
    if (word !== normWord(await askHidden('  Type it again: '))) { console.log('  Those did not match. Try again.'); continue; }
    break;
  }
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ v: 1, butt: makeHash(pass), bedtime: makeHash(word) }, null, 2));
  current = load();
  // The old plain-text file gave the secrets away: remove it.
  const old = rootDir && path.join(rootDir, 'secrets.json');
  if (old && fs.existsSync(old)) { fs.unlinkSync(old); console.log('\n  Deleted the old secrets.json.'); }
  console.log(`\n  Saved (scrambled). Start the server normally now.\n`);
}

module.exports = {
  DATA_DIR: DIR,
  FILE,
  hasButtPassword: () => !!current.butt,
  hasBedtimeWord: () => !!current.bedtime,
  checkButtPassword: (password) => typeof password === 'string' && password.length <= 256
    ? checkHashAsync(current.butt, normPass(password)) : Promise.resolve(false),
  makeHash: makeHashAsync,
  checkHash: checkHashAsync,
  checkBedtimeWord,
  setupInteractive,
};
