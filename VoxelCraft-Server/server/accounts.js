'use strict';
// Player names: which exist, their passwords, and who is banned.
// Shared by every world and kept next to the saves in accounts.json.
// Passwords are only stored as salted scrypt hashes. Butt isn't in here:
// that password is a house secret (see secrets.js).

const fs = require('fs');
const path = require('path');
const { DATA_DIR, makeHash, checkHash } = require('./secrets');

const FILE = path.join(DATA_DIR, 'accounts.json');
const MIN_PASSWORD = 3;
const MAX_PASSWORD = 64;
const MAX_NAMES = 200; // so nobody can flood the sign-in list

const nameKey = (name) => String(name).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
// Forgiving on purpose: capitals and stray spaces (phone keyboards) don't matter.
const normPassword = (s) => String(s).trim().toLowerCase();

// key -> { name, pass: {salt, hash} | null, reset: bool, ban: {at, reason} | null }
const accounts = new Map();
let problem = null; // set if the file could not be read

(function load() {
  let text;
  try {
    text = fs.readFileSync(FILE, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e; // never carry on with every name unlocked
  }
  try {
    for (const a of JSON.parse(text).names) {
      accounts.set(nameKey(a.name), { name: a.name, pass: a.pass || null, reset: !!a.reset, ban: a.ban || null });
    }
  } catch (e) {
    accounts.clear();
    const aside = `${FILE}.damaged-${Date.now()}`;
    fs.renameSync(FILE, aside);
    problem = `accounts.json was damaged, so passwords and bans are gone. The old file is ${aside}`;
  }
})();

function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, names: [...accounts.values()] }, null, 2));
  fs.renameSync(tmp, FILE);
}

// Change an account and save; if saving fails, the change is undone.
function change(a, fields) {
  const before = { ...a };
  Object.assign(a, fields);
  try {
    save();
  } catch (e) {
    Object.assign(a, before);
    throw e;
  }
}

// What's wrong with a new password, or null if it's fine.
function passwordProblem(text) {
  if (typeof text !== 'string' || normPassword(text).length < MIN_PASSWORD) return `Passwords need at least ${MIN_PASSWORD} letters or numbers.`;
  if (text.length > MAX_PASSWORD) return 'That password is too long.';
  return null;
}

module.exports = {
  nameKey,
  passwordProblem,
  problem: () => problem,
  get: (key) => accounts.get(key),
  all: () => [...accounts.values()],
  full: () => accounts.size >= MAX_NAMES,

  // Names from saves made before there were accounts: no password yet.
  importNames(names) {
    let added = 0;
    for (const name of names) {
      const key = nameKey(name);
      if (key === 'butt' || accounts.has(key)) continue;
      accounts.set(key, { name, pass: null, reset: false, ban: null });
      added++;
    }
    if (added) save();
  },

  // Returns null if someone else took the name while the password was scrambled.
  async create(name, password) {
    const pass = await makeHash(normPassword(password));
    const key = nameKey(name);
    if (accounts.has(key)) return null;
    const a = { name, pass, reset: false, ban: null };
    accounts.set(key, a);
    try {
      save();
    } catch (e) {
      accounts.delete(key);
      throw e;
    }
    return a;
  },

  check: (a, password) => typeof password === 'string' && password.length <= MAX_PASSWORD
    ? checkHash(a.pass, normPassword(password)) : Promise.resolve(false),

  // Only fills an empty slot, so two people can't both claim the same name.
  async setPassword(a, password) {
    const pass = await makeHash(normPassword(password));
    if (a.pass) return false;
    change(a, { pass, reset: false });
    return true;
  },

  reset: (a) => change(a, { pass: null, reset: true }),
  ban: (a, reason) => change(a, { ban: { at: new Date().toISOString(), reason } }),
  unban: (a) => change(a, { ban: null }),
};
