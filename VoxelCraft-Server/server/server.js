'use strict';
// VoxelCraft LAN server.
// Serves the game to browsers on the local network and keeps the shared world:
// the seed, every block edit, furnaces, the clock and each player's save.

const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer, WebSocket } = require('ws');
const { Sim } = require('./sim');

// Bumped whenever client and server messages change, so a browser holding a
// stale copy of the page is told to refresh instead of misbehaving.
const PROTOCOL = 22;
const LOLLY_KINDS = new Set(['wild', 'planted', 'lolly']); // explosives that aren't TNT: a wild lollipop, one a player planted, one set off by another blast

const { DAY_LENGTH_SECONDS, CURRENT_GEN, isNightTime } = require('../public/shared/voxel-shared.js');
const V = require('../public/shared/voxel-shared.js');
const SIM_HZ = 20;
const AUTOSAVE_SECONDS = 10;
const SHIRT_COLORS = 8; // must match PLAYER_SHIRTS in the client
const TIME_SYNC_SECONDS = 5;

// ---------------------------------------------------------------------------
// Settings: `"VoxelCraft Server.exe" --port 8080 --world world1`
// ---------------------------------------------------------------------------
function argValue(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const PORT = Number(argValue('--port', process.env.PORT || 8080));
const WORLD_NAME = String(argValue('--world', 'world1')).replace(/[^A-Za-z0-9_-]/g, '_');

// Built into "VoxelCraft Server.exe" (see build-exe.js), the game page comes
// from inside the exe; run from source, it comes from public/.
const BUNDLED = typeof __VC_ASSETS__ !== 'undefined';
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const LAUNCH = BUNDLED ? `"${path.basename(process.execPath)}"` : 'runtime\\node.exe server\\server.js';
// Saves, play time and secrets live in local app data, not next to the exe.
const SECRETS = require('./secrets');
const ACCOUNTS = require('./accounts');
const VOICE = require('./voice');
const WORLDS_DIR = path.join(SECRETS.DATA_DIR, 'worlds');
const WORLD_DIR = path.join(WORLDS_DIR, WORLD_NAME);
const PLAYERS_DIR = path.join(WORLD_DIR, 'players');
const WORLD_FILE = path.join(WORLD_DIR, 'world.json');

// House secrets (the bedtime word, Butt's password): only scrambled hashes.
// Set them with `"VoxelCraft Server.exe" --set-secrets`.
if (process.argv.includes('--set-secrets')) {
  SECRETS.setupInteractive(BUNDLED ? null : ROOT).then(() => process.exit(0));
  return;
}
if (!BUNDLED && fs.existsSync(path.join(ROOT, 'secrets.json'))) {
  console.log('  !! secrets.json is no longer used and shows the secrets to anyone. Run --set-secrets to replace it.');
}
// Say nothing about the secrets here: the players can see this window.

// A world made by an older terrain generator would come out scrambled (its
// edits no longer match the land), so it is moved aside, not deleted, and a
// fresh world is started in its place.
let archivedOldWorld = null;
{
  const old = (() => { try { return JSON.parse(fs.readFileSync(WORLD_FILE, 'utf8')); } catch (e) { return null; } })();
  if (old && (old.gen || 1) < CURRENT_GEN) {
    const stamp = new Date().toISOString().slice(0, 10);
    archivedOldWorld = `${WORLD_DIR}-old-terrain-${stamp}`;
    let n = 2;
    while (fs.existsSync(archivedOldWorld)) archivedOldWorld = `${WORLD_DIR}-old-terrain-${stamp}-${n++}`;
    fs.renameSync(WORLD_DIR, archivedOldWorld);
  }
}

fs.mkdirSync(PLAYERS_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
}

// Write to a temp file and rename over the old one, so a crash or a closed
// window mid-write never leaves a half-written save behind.
function writeJson(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

function createWorld() {
  return {
    version: 1,
    gen: CURRENT_GEN,
    createdAt: new Date().toISOString(),
    seed: Math.floor(10000 + Math.random() * 89999),
    timeOfDay: 0.22,
    dayCount: 1,
    modifications: {},
    furnaces: {},
    chests: {},
    signs: {}
  };
}

let world = readJson(WORLD_FILE);
const isNewWorld = !world;
if (!world) world = createWorld();
world.modifications = world.modifications || {};
world.furnaces = world.furnaces || {};
world.chests = world.chests || {};
world.signs = world.signs || {};
let worldDirty = isNewWorld;

function saveWorld() {
  if (sim.dirty) {
    worldDirty = true;
    sim.dirty = false;
  }
  if (!worldDirty) return;
  try {
    world.flow = sim.flow.pending();
    world.mounts = sim.mountsState();
    world.sleds = sim.sledsState();
    world.drops = sim.dropsState();
    writeJson(WORLD_FILE, world);
    worldDirty = false;
  } catch (e) {
    log(`!! Could not save the world: ${e.message}`);
  }
}

function playerFile(key) {
  return path.join(PLAYERS_DIR, key + '.json');
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------
function log(msg) {
  const t = new Date().toLocaleTimeString();
  console.log(`[${t}] ${msg}`);
}

// Everyone who has played in this world before gets a place on the sign-in list.
ACCOUNTS.importNames(fs.readdirSync(PLAYERS_DIR)
  .filter(f => f.endsWith('.json'))
  .map((f) => {
    const key = f.slice(0, -5);
    const saved = readJson(path.join(PLAYERS_DIR, f));
    return saved && validName(saved.name) && ACCOUNTS.nameKey(saved.name) === key ? saved.name.trim() : key;
  })
  .filter(validName));
if (ACCOUNTS.problem()) log(`!! ${ACCOUNTS.problem()}`);

// The sign-in list. lock: 'none' (just click), 'password', or 'new' (Butt
// reset it, so the next person to sign in chooses a new one).
function signInList() {
  const list = ACCOUNTS.all().map(a => ({ name: a.name, lock: a.pass ? 'password' : a.reset ? 'new' : 'none', banned: !!a.ban }));
  if (SECRETS.hasButtPassword()) list.push({ name: 'Butt', lock: 'password', banned: false });
  return list.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
}

// ---------------------------------------------------------------------------
// Static file server for the game page
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
};

function serveHttp(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch (e) {
    res.writeHead(400).end('Bad request');
    return;
  }
  if (urlPath === '/names') {
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ names: signInList() }));
    return;
  }
  if (urlPath === '/') urlPath = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  const readPublic = BUNDLED
    ? (cb) => {
        const b64 = __VC_ASSETS__[path.relative(PUBLIC_DIR, file).split(path.sep).join('/')];
        b64 === undefined ? cb(new Error('missing')) : cb(null, Buffer.from(b64, 'base64'));
      }
    : (cb) => fs.readFile(file, cb);
  readPublic((err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      // Always fetch the current page, so everyone runs the same version.
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
}

const httpServer = http.createServer(serveHttp);
// Browsers only allow the microphone (voice chat) on https pages. The same
// port answers both, so there is no second address to open in the firewall.
let httpsServer = null;
try {
  httpsServer = https.createServer(VOICE.certificate(), serveHttp);
} catch (e) {
  log(`!! No https page, so players can listen to voice chat but not talk: ${e.message}`);
}
try {
  VOICE.writeDefaultConfig();
} catch (e) {
  log(`!! Could not write voice.json: ${e.message}`);
}

// A secure connection always starts with byte 22, which plain http never does.
const frontServer = net.createServer((socket) => {
  const giveUp = () => socket.destroy();
  socket.on('error', giveUp);
  socket.setTimeout(15000, giveUp); // browsers open spare connections and say nothing
  socket.once('data', (first) => {
    socket.pause();
    socket.setTimeout(0);
    socket.removeListener('timeout', giveUp);
    const secure = first[0] === 22;
    if (secure && !httpsServer) return giveUp();
    socket.unshift(first);
    (secure ? httpsServer : httpServer).emit('connection', socket);
    process.nextTick(() => socket.resume());
  });
});

// ---------------------------------------------------------------------------
// Players and messages
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true, path: '/ws', maxPayload: 4 * 1024 * 1024 });
for (const s of [httpServer, httpsServer]) {
  if (!s) continue;
  s.on('upgrade', (req, socket, head) => {
    if (!wss.shouldHandle(req)) { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
}
const clients = new Map(); // ws -> { name, key, color, state }

// Keep a player's shirt colour from last time unless someone online has it;
// otherwise hand out the first free one, so everyone looks different.
function pickColor(preferred) {
  const used = new Set(Array.from(clients.values()).map(c => c.color));
  if (Number.isInteger(preferred) && preferred >= 0 && preferred < SHIRT_COLORS && !used.has(preferred)) return preferred;
  for (let i = 0; i < SHIRT_COLORS; i++) if (!used.has(i)) return i;
  return Math.floor(Math.random() * SHIRT_COLORS);
}

function send(ws, msg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(msg, except = null) {
  const data = JSON.stringify(msg);
  for (const ws of clients.keys()) {
    if (ws !== except && ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}

// ---------------------------------------------------------------------------
// Voice chat: who is in it. The sound goes straight between the browsers; the
// server only passes on what they need to find each other (see public/voice.js).
// ---------------------------------------------------------------------------
let nextVoiceId = 1;
const voiceList = () => Array.from(clients.values()).filter(c => c.voiceId).map(c => ({ id: c.voiceId, name: c.name }));
// Everyone else hangs up on whoever is no longer on the list.
function dropVoice(c) {
  if (!c.voiceId) return;
  c.voiceId = null;
  broadcast({ t: 'voice', list: voiceList() });
}

function onlineNames() {
  return Array.from(clients.values()).map(c => c.name);
}

// ---------------------------------------------------------------------------
// House rules: a shared half hour of play a day (Butt can add more with
// /addtime), only with two or more players on, and not before 3 pm on
// weekdays. "Butt" is exempt from all of it, and with Butt on the game runs
// whatever the player count.
// The day and the hours come from this PC's clock.
// ---------------------------------------------------------------------------
const PLAY_LIMIT_MS = 30 * 60 * 1000; // half an hour a day...
const ADD_TIME_MS = 30 * 60 * 1000;   // ...and what each /addtime adds, for that day only
const PLAYERS_TO_START = 2;
const WEEKDAY_OPEN_HOUR = 15; // 3 pm
const PLAYTIME_FILE = path.join(WORLDS_DIR, 'playtime.json'); // shared by every world
const TIME_UP_TEXT = 'Your work is saved, come back again tomorrow.';
const CLOSED_TEXT = 'Your work is saved. On weekdays the server opens at 3 pm.';
const CLOSED_JOIN_TEXT = 'On weekdays (Monday to Friday) the server opens at 3 pm. Come back then!';

const isButt = (name) => nameKey(name) === 'butt';
// Only the real Butt knows the password, so the name can't be borrowed to dodge the rules.

function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function closedHours(d = new Date()) {
  const wd = d.getDay(); // 0 Sunday .. 6 Saturday
  return wd >= 1 && wd <= 5 && d.getHours() < WEEKDAY_OPEN_HOUR;
}

let playtime = readJson(PLAYTIME_FILE);
if (!playtime || typeof playtime.usedMs !== 'number') playtime = { day: localDay(), usedMs: 0, extraMs: 0 };
if (!(playtime.extraMs > 0)) playtime.extraMs = 0; // saved before /addtime existed
const playLimitMs = () => PLAY_LIMIT_MS + playtime.extraMs;
let playtimeDirty = false;
function rollPlayDay() {
  const day = localDay();
  if (playtime.day === day) return;
  playtime = { day, usedMs: 0, extraMs: 0 }; // midnight: a fresh half hour
  playtimeDirty = true;
  log('A new day: the play timer is back to half an hour.');
}
function savePlaytime() {
  if (!playtimeDirty) return;
  try {
    writeJson(PLAYTIME_FILE, playtime);
    playtimeDirty = false;
  } catch (e) {
    log(`!! Could not save the play timer: ${e.message}`);
  }
}
const timeLeftMs = () => Math.max(0, playLimitMs() - playtime.usedMs);
function addPlayTime() {
  rollPlayDay();
  // Never start from below zero, so the whole half hour can be played.
  playtime.usedMs = Math.min(playtime.usedMs, playLimitMs());
  playtime.extraMs += ADD_TIME_MS;
  playtimeDirty = true;
  savePlaytime();
}

// Players still counted (not on their way out).
function activePlayers() {
  return Array.from(clients.values()).filter(c => !c.ending);
}
// Butt's comings and goings are only noted when someone else is on.
const othersThanButtOn = () => activePlayers().some(c => !isButt(c.name));
const buttOn = () => activePlayers().some(c => isButt(c.name));
const gameRunning = () => buttOn() || activePlayers().length >= PLAYERS_TO_START;
// The shared time is only used up while someone other than Butt is playing.
const clockCounting = () => gameRunning() && othersThanButtOn();

function clockMsg() {
  return { t: 'clock', left: Math.ceil(timeLeftMs() / 1000), running: gameRunning(),
    counting: clockCounting(), count: activePlayers().length, need: PLAYERS_TO_START };
}

// Save the player and show them a final screen; their game sends its last
// state when it sees this, and the connection is closed a moment later.
// With a title (a kick or a ban) they get a notice they can close.
function sendAway(ws, text, title) {
  const c = clients.get(ws);
  if (!c || c.ending) return;
  c.ending = true;
  dropVoice(c);
  send(ws, { t: 'end', text, title });
  setTimeout(() => { try { ws.close(); } catch (e) {} }, 1500);
  setTimeout(() => ws.terminate(), 4000); // a page that won't hang up
}

let wasRunning = false;
let lastPlayTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = now - lastPlayTick;
  lastPlayTick = now;
  rollPlayDay();
  const running = gameRunning();
  if (running !== wasRunning) {
    wasRunning = running;
    log(running
      ? `Game running (${activePlayers().length} players on${buttOn() ? ', Butt among them' : ''}), ${Math.ceil(timeLeftMs() / 60000)} min left today.`
      : 'Game paused: waiting for a second player. Play timer stopped.');
  }
  if (clockCounting()) {
    playtime.usedMs = Math.min(playLimitMs(), playtime.usedMs + dt);
    playtimeDirty = true;
    if (playtime.usedMs >= playLimitMs()) {
      log("Time's up for today: saving everyone and sending them home.");
      savePlaytime();
      for (const [ws, c] of clients) if (!isButt(c.name)) sendAway(ws, TIME_UP_TEXT);
    }
  }
  if (closedHours()) {
    for (const [ws, c] of clients) {
      if (isButt(c.name) || c.ending) continue;
      log(`${c.name} was sent home: weekday before 3 pm.`);
      sendAway(ws, CLOSED_TEXT);
    }
  }
  broadcast(clockMsg());
}, 1000);

// ---------------------------------------------------------------------------
// Beds: the night is skipped only when everyone online is in bed.
// ---------------------------------------------------------------------------
const DAWN_TIME = 0.975; // just after night ends, with the sun coming up

function sleepers() {
  return Array.from(clients.values()).filter(c => c.sleeping);
}

function announceSleepers() {
  broadcast({ t: 'sleepers', asleep: sleepers().map(c => c.name), total: clients.size });
}

// Wake everyone who is in bed (a skipped night, or a natural morning).
function wakeAll(reason) {
  for (const [ws, c] of clients) {
    if (!c.sleeping) continue;
    c.sleeping = false;
    send(ws, { t: 'wake', reason });
  }
}

function checkAllAsleep() {
  if (clients.size === 0 || sleepers().length < clients.size) return;
  if (!isNightTime(world.timeOfDay)) return;
  if (world.timeOfDay > DAWN_TIME) world.dayCount++; // (can't happen: night ends at 0.96)
  world.timeOfDay = DAWN_TIME;
  worldDirty = true;
  sim.clearHostilesSoon();
  broadcast({ t: 'time', timeOfDay: world.timeOfDay, dayCount: world.dayCount });
  wakeAll('morning');
  broadcast({ t: 'chat', system: true, text: '☀ Everyone slept through the night. Good morning!' });
  log('Everyone slept: skipped to morning');
}

function validName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9_\- ]{1,16}$/.test(name.trim()) && name.trim().length > 0;
}

// Where each player is and what they look like doing it, as last reported.
function cleanState(m) {
  const num = (v, lim) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= lim ? v : 0);
  return {
    x: num(m.x, 1e5), y: num(m.y, 1e5), z: num(m.z, 1e5),
    yaw: num(m.yaw, 1e3), pitch: num(m.pitch, 10),
    c: !!m.c,            // crouching
    s: !!m.s,            // swinging (mining / attacking)
    f: false,            // flying: the server is always survival
    m: false,            // creative mode: never on the server
    d: !!m.d,            // dead
    hu: !!m.hu,          // just got hurt (red flash)
    h: Number.isInteger(m.h) && m.h >= 0 && m.h < 256 ? m.h : 0, // held item id
    // worn ids: helmet, chestplate, leggings, boots, off-hand shield (0 = none)
    a: [0, 1, 2, 3, 4].map(i => (Array.isArray(m.a) && Number.isInteger(m.a[i]) && m.a[i] >= 0 && m.a[i] < 256 ? m.a[i] : 0)),
    r: Number.isInteger(m.r) && m.r >= 0 && m.r < 100 ? m.r : 0, // reading a Tome: page + 1 (+ 50 in the second one)
    ri: Number.isInteger(m.ri) && m.ri > 0 ? m.ri : 0,          // id of the pig or sled they are riding (0 = none)
    b: Number.isInteger(m.b) && m.b >= 0 && m.b < 16 ? m.b : 0  // blessings others can see (1 sparkle, 2 giant weapon, 4 faint glow)
  };
}

const nameKey = ACCOUNTS.nameKey;

// ---------------------------------------------------------------------------
// Signing in
// ---------------------------------------------------------------------------
// The passwords are simple ones, so guessing is slowed down: after a few
// wrong tries at a name from one computer, that computer has to wait.
const TRIES = 5;
const TRY_WAIT_MS = 30 * 1000;
const tries = new Map(); // "ip|key" -> { n, until }

// Counts the try before the (slow) check, so many at once can't slip through.
async function tryPassword(ws, key, check) {
  const id = `${ws.ip}|${key}`;
  let t = tries.get(id);
  if (!t || (t.until && Date.now() >= t.until)) tries.set(id, t = { n: 0, until: 0 });
  if (t.until) return `Too many wrong tries. Wait ${Math.ceil((t.until - Date.now()) / 1000)} seconds, then try again.`;
  if (++t.n >= TRIES) t.until = Date.now() + TRY_WAIT_MS;
  if (!await check()) return 'Wrong password. Try again.';
  tries.delete(id);
  return null;
}

const BAN_TITLE = 'You are banned';
const withReason = (text, reason) => reason ? `${text} Reason: ${reason}` : text;
const banText = (a) => withReason(`Butt has banned the name ${a.name} from this server.`, a.ban.reason);

// Works out who is signing in. Returns { name } or what to tell them
// (`need` tells the page which box to show).
async function signIn(ws, msg) {
  const typed = msg.name.trim();
  const key = nameKey(typed);
  if (key === 'butt') {
    if (msg.create) return { reason: 'That name is taken. Choose another one.' };
    if (!msg.password) return { need: 'password', reason: 'This name needs a password.' };
    const wrong = await tryPassword(ws, key, () => SECRETS.checkButtPassword(msg.password));
    return wrong ? { need: 'password', reason: wrong } : { name: typed };
  }

  let a = ACCOUNTS.get(key);
  if (msg.create && a) return { reason: 'That name is taken. If it is yours, go back and pick it from the list.' };
  if (!msg.create && !a) return { need: 'list', reason: 'That name is not on the list. Make a new player instead.' };
  if (a && a.ban) return { title: BAN_TITLE, reason: banText(a) };
  if (a && a.pass) {
    if (!msg.password) return { need: 'password', reason: 'This name needs a password.' };
    const wrong = await tryPassword(ws, key, () => a.pass ? ACCOUNTS.check(a, msg.password) : false);
    if (wrong) return { need: 'password', reason: wrong };
  }

  rollPlayDay();
  if (closedHours()) return { reason: CLOSED_JOIN_TEXT };
  if (timeLeftMs() <= 0) return { reason: TIME_UP_TEXT, screen: true };

  if (!a) {
    const bad = ACCOUNTS.passwordProblem(msg.newPassword);
    if (bad) return { reason: bad };
    if (ACCOUNTS.full()) return { reason: 'The player list is full. Ask Butt for help.' };
    a = await ACCOUNTS.create(typed, msg.newPassword);
    if (!a) return { reason: 'Someone just took that name. Choose another one.' };
    log(`New player name: ${a.name}`);
  } else if (!a.pass && (a.reset || msg.newPassword)) {
    if (!msg.newPassword) return { need: 'new', reason: 'Choose a new password.' };
    const bad = ACCOUNTS.passwordProblem(msg.newPassword);
    if (bad) return { need: a.reset ? 'new' : undefined, reason: bad };
    if (!await ACCOUNTS.setPassword(a, msg.newPassword)) return { need: 'password', reason: 'This name just got a password.' };
    log(`${a.name} set a password`);
  }
  if (a.ban) return { title: BAN_TITLE, reason: banText(a) }; // banned while we were checking
  return { name: a.name };
}

// ---------------------------------------------------------------------------
// Server commands: typed in chat, for Butt only.
// ---------------------------------------------------------------------------
const COMMANDS = {
  kick: { help: '/kick NAME [reason] - send a player off the server (they can join again)', needsName: true,
    run(a, reason) {
      const ws = findOnline(a);
      if (!ws) return `${a.name} isn't on the server.`;
      sendAway(ws, withReason('Butt kicked you off the server. You can join again if Butt says it is OK.', reason), 'You were kicked');
      announce(`${a.name} was kicked by Butt`);
      return null;
    } },
  ban: { help: '/ban NAME [reason] - send a player off and keep that name out', needsName: true,
    run(a, reason) {
      const already = !!a.ban;
      ACCOUNTS.ban(a, reason);
      const ws = findOnline(a);
      if (ws) sendAway(ws, banText(a), BAN_TITLE);
      if (already) return `${a.name} was already banned.`;
      announce(`${a.name} was banned by Butt`);
      return null;
    } },
  unban: { help: '/unban NAME - let a banned name back in', needsName: true,
    run(a) {
      if (!a.ban) return `${a.name} isn't banned.`;
      ACCOUNTS.unban(a);
      log(`${a.name} was unbanned by Butt`);
      return `${a.name} can join again.`;
    } },
  bans: { help: '/bans - list the banned names',
    run() {
      const banned = ACCOUNTS.all().filter(a => a.ban);
      return banned.length ? `Banned: ${banned.map(a => a.name + (a.ban.reason ? ` (${a.ban.reason})` : '')).join(', ')}` : 'Nobody is banned.';
    } },
  resetpass: { help: '/resetpass NAME - forget a password; they choose a new one next time they join', needsName: true,
    run(a) {
      ACCOUNTS.reset(a);
      log(`${a.name}'s password was reset by Butt`);
      return `${a.name} will be asked to choose a new password the next time they join.`;
    } },
  addtime: { help: "/addtime - add half an hour to today's play time",
    run() {
      addPlayTime();
      announce(`⏱ Butt added half an hour! ${Math.ceil(timeLeftMs() / 60000)} minutes left today.`);
      broadcast(clockMsg());
      return [];
    } },
  help: { help: '/help - show these commands',
    run: () => Object.values(COMMANDS).map(c => c.help) },
};

function findOnline(a) {
  const key = nameKey(a.name);
  for (const [ws, c] of clients) if (c.key === key && !c.ending) return ws;
  return null;
}
function announce(text) {
  log(text);
  broadcast({ t: 'chat', system: true, text });
}

// Names can have spaces, so take the longest run of words that is a name;
// whatever follows is the reason.
function splitName(words) {
  for (let n = words.length; n > 0; n--) {
    const key = nameKey(words.slice(0, n).join(' '));
    if (key === 'butt') return { butt: true };
    const a = ACCOUNTS.get(key);
    if (a) return { a, rest: words.slice(n).join(' ') };
  }
  return null;
}

function runCommand(ws, c, text) {
  const reply = (r) => { for (const line of [].concat(r)) send(ws, { t: 'chat', system: true, text: line }); };
  if (!isButt(c.name)) return reply('Only Butt can use server commands.');
  const [word, ...rest] = text.slice(1).trim().split(/\s+/);
  const name = word.toLowerCase();
  const cmd = Object.prototype.hasOwnProperty.call(COMMANDS, name) ? COMMANDS[name] : null;
  if (!cmd) return reply('No such command. Type /help to see them.');
  try {
    if (!cmd.needsName) return reply(cmd.run());
    if (!rest.length) return reply(cmd.help);
    const found = splitName(rest);
    if (!found) return reply(`No player is called "${rest.join(' ')}".`);
    if (found.butt) return reply("That can't be done to Butt.");
    const answer = cmd.run(found.a, found.rest);
    if (answer) reply(answer);
  } catch (e) {
    log(`!! /${name} failed: ${e.message}`);
    reply(`That didn't work: ${e.message}`);
  }
}

const isInt = (n) => Number.isInteger(n) && Math.abs(n) < 100000;

const handlers = {
  async hello(ws, msg) {
    if (clients.has(ws) || ws.signingIn) return;
    ws.signingIn = true; // one sign-in per connection
    if (msg.protocol !== PROTOCOL) {
      send(ws, { t: 'reject', reason: 'The game page is out of date. Refresh the page (Ctrl+F5) and try again.' });
      ws.close();
      return;
    }
    if (!validName(msg.name)) {
      send(ws, { t: 'reject', reason: 'Names can be 1-16 letters, numbers, spaces, - or _.' });
      ws.close();
      return;
    }
    let who;
    try {
      who = await signIn(ws, msg);
    } catch (e) {
      log(`!! Sign-in failed: ${e.stack || e}`);
      who = { reason: 'Something went wrong on the server. Try again.' };
    }
    if (ws.readyState !== WebSocket.OPEN) return; // left while we were checking
    if (!who.name) {
      send(ws, { t: 'reject', ...who });
      ws.close();
      return;
    }
    const name = who.name;
    const key = nameKey(name);
    // Same name already connected: almost always that player's own old tab
    // (a refresh, or a dropped Wi-Fi link the server hasn't noticed yet).
    // The new connection takes over quietly.
    for (const [oldWs, c] of clients) {
      if (c.key === key) {
        clients.delete(oldWs);
        dropVoice(c);
        send(oldWs, { t: 'reject', reason: 'You joined from another window, so this one was disconnected.' });
        oldWs.terminate();
        broadcast({ t: 'leave', name: c.name, players: onlineNames() });
        if (!isButt(c.name) || othersThanButtOn()) log(`${c.name} reconnected (replacing an old connection)`);
      }
    }

    const others = [];
    for (const c of clients.values()) {
      others.push({ name: c.name, color: c.color, ...(c.state || { x: 0, y: -500, z: 0, yaw: 0, pitch: 0 }) });
    }
    const profile = readJson(playerFile(key));
    const color = pickColor(profile && profile.color);
    clients.set(ws, { name, key, color, state: null });
    send(ws, {
      t: 'welcome',
      name,
      color,
      seed: world.seed,
      timeOfDay: world.timeOfDay,
      dayCount: world.dayCount,
      modifications: world.modifications,
      furnaces: world.furnaces,
      chests: world.chests,
      signs: world.signs,
      profile,
      players: onlineNames(),
      others,
      voice: voiceList(),
      ...sim.joinState(),
      clock: clockMsg()
    });
    broadcast({ t: 'join', name, color, players: onlineNames() }, ws);
    if (!isButt(name) || othersThanButtOn()) log(`${name} joined${profile ? '' : ' for the first time'} (${clients.size} online)`);
    broadcast(clockMsg());
    if (isButt(name)) send(ws, { t: 'chat', system: true, text: 'Type /help in chat to see your server commands.' });
  },

  // Block edits arrive batched: [[x, y, z, id], ...]
  blocks(ws, msg) {
    if (!Array.isArray(msg.list)) return;
    const accepted = [];
    for (const e of msg.list) {
      if (!Array.isArray(e) || e.length !== 4) continue;
      const [x, y, z, id] = e;
      if (!isInt(x) || !isInt(y) || !isInt(z) || !Number.isInteger(id) || id < 0 || id > 255) continue;
      world.modifications[`${x},${y},${z}`] = id;
      sim.onBlockEdit(x, y, z, id);
      accepted.push([x, y, z, id]);
    }
    if (!accepted.length) return;
    worldDirty = true;
    broadcast({ t: 'blocks', list: accepted }, ws);
  },

  // Position updates, ~15 a second per player, relayed to everyone else.
  p(ws, msg) {
    const c = clients.get(ws);
    c.state = cleanState(msg);
    broadcast({ t: 'p', n: c.name, ...c.state }, ws);
  },

  // A player lay down in a bed (their browser checked it's night and the bed
  // is in reach) or got up again.
  sleep(ws) {
    const c = clients.get(ws);
    if (!c || c.sleeping) return;
    if (!isNightTime(world.timeOfDay)) {
      send(ws, { t: 'wake', reason: 'day' });
      return;
    }
    c.sleeping = true;
    const n = sleepers().length;
    if (n < clients.size) {
      broadcast({ t: 'chat', system: true, text: `🛏 ${c.name} went to bed (${n}/${clients.size} asleep)` });
    }
    announceSleepers();
    checkAllAsleep();
  },

  wake(ws) {
    const c = clients.get(ws);
    if (!c || !c.sleeping) return;
    c.sleeping = false;
    announceSleepers();
  },

  chat(ws, msg) {
    const c = clients.get(ws);
    if (typeof msg.text !== 'string') return;
    const text = msg.text.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200);
    if (!text) return;
    // The secret bedtime word: never shown or logged; saves and stops the server.
    SECRETS.checkBedtimeWord(text, (isBedtime) => {
      if (isBedtime) return bedtime();
      if (!clients.has(ws)) return;
      if (text.startsWith('/')) return runCommand(ws, c, text); // never shown to the others
      log(`<${c.name}> ${text}`);
      broadcast({ t: 'chat', name: c.name, text });
    });
  },

  // ---- voice chat ----
  voiceJoin(ws, msg) {
    const c = clients.get(ws);
    if (c.ending) return;
    c.voiceId = null;
    const peers = voiceList();
    c.voiceId = nextVoiceId++;
    send(ws, { t: 'voiceReady', n: msg.n, id: c.voiceId, ice: VOICE.iceServers(log), peers });
    broadcast({ t: 'voice', list: voiceList() });
  },

  voiceLeave(ws) {
    dropVoice(clients.get(ws));
  },

  // Only between two players who are both in voice.
  voiceSignal(ws, msg) {
    const from = clients.get(ws).voiceId;
    if (!from || !msg.data || typeof msg.data !== 'object' || JSON.stringify(msg.data).length > 32768) return;
    for (const [tws, c] of clients) {
      if (c.voiceId && c.voiceId === msg.to && tws !== ws) send(tws, { t: 'voiceSignal', from, data: msg.data });
    }
  },

  save(ws, msg) {
    const c = clients.get(ws);
    if (!c || !msg.profile || typeof msg.profile !== 'object') return;
    msg.profile.name = c.name;
    msg.profile.mode = 'survival'; // the server is always survival
    if (msg.profile.player) msg.profile.player.flying = false;
    msg.profile.color = c.color;
    msg.profile.savedAt = new Date().toISOString();
    try {
      writeJson(playerFile(c.key), msg.profile);
    } catch (e) {
      log(`!! Could not save ${c.name}: ${e.message}`);
    }
  },

  // ---- things the server simulates (see sim.js) ----
  hitMob(ws, msg) {
    if (Number.isInteger(msg.id)) sim.onHitMob(playerOf(ws), msg.id, Number(msg.dmg) || 0);
  },

  // A player lit TNT; everyone else sees it blink.
  prime(ws, msg) {
    if (![msg.x, msg.y, msg.z].every(isInt)) return;
    const fuse = Math.max(0.2, Math.min(10, Number(msg.fuse) || V.TNT_FUSE));
    broadcast({ t: 'prime', x: msg.x, y: msg.y, z: msg.z, fuse, k: LOLLY_KINDS.has(msg.k) ? msg.k : undefined }, ws);
  },

  // The TNT went off (its blocks come as edits): mobs are hurt here, and the
  // other players hear it and take their own damage.
  boom(ws, msg) {
    if (![msg.x, msg.y, msg.z].every(isInt)) return;
    sim.onBoom(playerOf(ws), msg.x, msg.y, msg.z, msg.k);
    broadcast({ t: 'boom', x: msg.x, y: msg.y, z: msg.z, by: clients.get(ws).name,
      k: LOLLY_KINDS.has(msg.k) ? msg.k : undefined }, ws);
  },

  // A player dropped or spilled an item.
  drop(ws, msg) {
    if (![msg.x, msg.y, msg.z].every(Number.isFinite)) return;
    const within = (n, lo, hi) => Math.max(lo, Math.min(hi, Number(n) || 0));
    const thrown = Number.isFinite(msg.vx) && Number.isFinite(msg.vz);
    sim.addDrop({ x: msg.x, y: msg.y, z: msg.z, vy: within(msg.vy, -10, 10), age: within(msg.age, -2, 0),
      vx: thrown ? within(msg.vx, -6, 6) : undefined, vz: thrown ? within(msg.vz, -6, 6) : undefined,
      spread: Number.isFinite(msg.spread) ? within(msg.spread, 0, 3) : 1,
      itemId: msg.itemId, count: msg.count, bl: msg.bl });
  },

  // ---- riding pigs (see sim.js) ----
  // A bone for a fox or a wolf.
  feed(ws, msg) {
    if (Number.isInteger(msg.id)) sim.onFeed(playerOf(ws), msg.id);
  },

  saddle(ws, msg) {
    if (Number.isInteger(msg.id)) sim.onSaddle(playerOf(ws), msg.id);
  },

  mount(ws, msg) {
    if (Number.isInteger(msg.id)) sim.onMount(playerOf(ws), msg.id);
  },

  // A monorail sled set down on a track.
  placeSled(ws, msg) {
    if ([msg.x, msg.y, msg.z].every(isInt)) sim.onPlaceSled(playerOf(ws), msg);
  },

  dismount(ws) {
    sim.onDismount(playerOf(ws));
  },

  // The pig they were riding landed hard, going this fast.
  mountFall(ws, msg) {
    sim.onMountFall(playerOf(ws), Number(msg.speed) || 0);
  },

  // ---- the Whoopsie_Bird (see sim.js) ----
  wbTalk(ws) {
    sim.onWhoopsieTalk(playerOf(ws));
  },

  askEggs(ws) {
    sim.onAskEggs(playerOf(ws));
  },

  // They have read everything the bird had to say before the fight.
  talkDone(ws) {
    sim.onTalkDone(playerOf(ws));
  },

  ateGoose(ws, msg) {
    sim.onAteGoose(playerOf(ws), msg.kind);
  },

  // Someone opened the Tome of Reason over another player's shoulder.
  readAlong(ws, msg) {
    const c = clients.get(ws);
    for (const [tws, k] of clients) {
      if (k.name === msg.name && tws !== ws) send(tws, { t: 'toast', text: `${c.name} is reading the book with you!` });
    }
  },

  shoot(ws, msg) {
    if ([msg.x, msg.y, msg.z, msg.vx, msg.vy, msg.vz].every(Number.isFinite)) sim.onShoot(playerOf(ws), msg);
  },

  take(ws, msg) {
    if (Number.isInteger(msg.id)) sim.onTake(playerOf(ws), msg.id);
  },

  // ---- PvP ----
  // The attacker's browser decided it hit; the victim's browser applies the
  // damage (it knows its own hurt cooldown, creative mode and health).
  hitPlayer(ws, msg) {
    const attacker = clients.get(ws);
    const dmg = Math.max(0, Math.min(20, Number(msg.dmg) | 0));
    for (const [tws, c] of clients) {
      if (c.name !== msg.name || tws === ws || !c.state || c.state.d || c.state.m) continue;
      let kx = 0, kz = 0;
      if (attacker.state) {
        const dx = c.state.x - attacker.state.x, dz = c.state.z - attacker.state.z;
        const len = Math.hypot(dx, dz) || 1;
        kx = Math.round(dx / len * 100) / 100;
        kz = Math.round(dz / len * 100) / 100;
      }
      send(tws, { t: 'hurt', amount: dmg, cause: 'player', by: attacker.name, kx, kz });
    }
  },

  died(ws, msg) {
    const c = clients.get(ws);
    const cause = typeof msg.cause === 'string' ? msg.cause : '';
    const other = cause.includes(':') ? cause.slice(cause.indexOf(':') + 1) : null;
    const mobName = { zombie: 'a Zombie', skeleton: 'a Skeleton', troll: 'the Cave Troll', cow: 'a Cow', pig: 'a Pig', sheep: 'a Sheep', wolf: 'a Wolf', fox: 'a Fox', StickPowMan: 'StickPowMan', Whoopsie_Bird: 'the Whoopsie_Bird' };
    const text =
      cause.startsWith('player:') ? `${c.name} was slain by ${other}`
      : cause.startsWith('fall:') ? `${c.name} was knocked off a ledge by ${other}`
      : cause === 'fall' ? `${c.name} fell from a high place`
      : cause === 'starve' ? `${c.name} starved to death`
      : cause === 'tnt' ? `${c.name} blew up`
      : cause === 'lolly' ? `${c.name} got too close to a lollipop`
      : cause.startsWith('tnt:') ? `${c.name} was blown up by ${other}'s TNT`
      : mobName[cause] ? `${c.name} was slain by ${mobName[cause]}`
      : `${c.name} died`;
    log(`[death] ${text}`);
    broadcast({ t: 'chat', system: true, text: `☠ ${text}` });
    if (other) {
      for (const [tws, k] of clients) {
        if (k.name === other && tws !== ws) send(tws, { t: 'toast', text: `You defeated ${c.name}!` });
      }
    }
  },

  furnaceSet(ws, msg) {
    if (typeof msg.key === 'string') {
      sim.onFurnaceSet(msg.key, msg);
      worldDirty = true;
    }
  },

  // A player changed what's in a chest; everyone else gets the new contents.
  chestSet(ws, msg) {
    const slots = sim.onChestSet(msg.key, msg.slots);
    if (!slots) return;
    worldDirty = true;
    broadcast({ t: 'chest', key: msg.key, slots }, ws);
  },

  // Someone wrote on a sign (anyone may, at any time).
  signSet(ws, msg) {
    const lines = sim.onSignSet(msg.key, msg.lines);
    if (!lines) return;
    worldDirty = true;
    broadcast({ t: 'sign', key: msg.key, lines }, ws);
  }
};

function playerOf(ws) {
  const c = clients.get(ws);
  return { ws, name: c.name, s: c.state };
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.ip = req.socket.remoteAddress;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch (e) {
      return;
    }
    const handler = msg && handlers[msg.t];
    if (!handler) return;
    if (msg.t !== 'hello' && !clients.has(ws)) return;
    const failed = (e) => log(`!! Error handling "${msg.t}": ${e.stack || e}`);
    try {
      const r = handler(ws, msg);
      if (r && r.catch) r.catch(failed); // hello is async
    } catch (e) {
      failed(e);
    }
  });

  ws.on('close', () => {
    const c = clients.get(ws);
    if (!c) return;
    clients.delete(ws);
    dropVoice(c);
    broadcast({ t: 'leave', name: c.name, players: onlineNames() });
    if (!isButt(c.name) || othersThanButtOn()) log(`${c.name} left (${clients.size} online)`);
    broadcast(clockMsg());
    // Whoever is left might all be in bed now.
    if (sleepers().length) {
      announceSleepers();
      checkAllAsleep();
    }
  });

  ws.on('error', () => {});
});

// ---------------------------------------------------------------------------
// Mobs, dropped items and furnaces
// ---------------------------------------------------------------------------
const sim = new Sim(world, {
  players: () => Array.from(clients, ([ws, c]) => ({ ws, name: c.name, s: c.state })),
  send,
  broadcast
});

let lastSimTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.2, (now - lastSimTick) / 1000);
  lastSimTick = now;
  if (!gameRunning()) return; // the world waits for a second player
  try {
    sim.tick(dt);
  } catch (e) {
    log(`!! Simulation error: ${e.stack || e}`);
  }
}, 1000 / SIM_HZ);

// Drop connections that stopped answering (a laptop lid closed, Wi-Fi lost).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000);

// ---------------------------------------------------------------------------
// World clock: runs while the game is running (2+ players), frozen otherwise.
// ---------------------------------------------------------------------------
let lastTick = Date.now();
let timeSyncTimer = 0;
setInterval(() => {
  const now = Date.now();
  const dt = (now - lastTick) / 1000;
  lastTick = now;
  if (!gameRunning()) return;
  world.timeOfDay += dt / DAY_LENGTH_SECONDS;
  if (world.timeOfDay >= 1) {
    world.timeOfDay -= 1;
    world.dayCount++;
  }
  worldDirty = true;
  if (!isNightTime(world.timeOfDay) && sleepers().length) {
    wakeAll('morning'); // morning came the slow way
    announceSleepers();
  }
  timeSyncTimer += dt;
  if (timeSyncTimer >= TIME_SYNC_SECONDS) {
    timeSyncTimer = 0;
    broadcast({ t: 'time', timeOfDay: world.timeOfDay, dayCount: world.dayCount });
  }
}, 250);

setInterval(() => { saveWorld(); savePlaytime(); }, AUTOSAVE_SECONDS * 1000);

// A bug in the server shouldn't cost anyone their world: log it, save, and
// keep going.
process.on('uncaughtException', (e) => {
  log(`!! Unexpected error: ${e.stack || e}`);
  try { saveWorld(); } catch (e2) {}
});

// ---------------------------------------------------------------------------
// Shutdown: save before exiting, whether by Ctrl+C or closing the window.
// ---------------------------------------------------------------------------
let shuttingDown = false;
function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`Shutting down (${reason}), saving world...`);
  broadcast({ t: 'shutdown' });
  saveWorld();
  savePlaytime();
  log('World saved. Bye!');
  process.exit(0);
}
// Bedtime: every client sends its latest state and dissolves to "bye bye";
// a moment later (once those saves are in) the world is saved and the
// server stops, the same as Ctrl+C.
const BEDTIME_SAVE_WAIT_MS = 1500;
function bedtime() {
  if (shuttingDown) return;
  log('Bedtime! Saving everyone and shutting down...');
  rollPlayDay();
  playtime.usedMs = playLimitMs(); // no more play today
  playtimeDirty = true;
  broadcast({ t: 'bye' });
  setTimeout(() => shutdown('bedtime'), BEDTIME_SAVE_WAIT_MS);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.on(sig, () => shutdown(sig));
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
function lanAddresses() {
  const out = [];
  for (const [ifName, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      out.push({ ifName, address: a.address });
    }
  }
  // Typical home-network addresses first.
  const rank = (ip) => ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3;
  return out.sort((a, b) => rank(a.address) - rank(b.address));
}

frontServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use. Is the server already running in another window?`);
    console.error(`  To use another port, run:  ${LAUNCH} --port 8081\n`);
  } else {
    console.error('\n  Server failed to start:', err.message, '\n');
  }
  exitAfterEnter(1);
});
// Double-clicked, the window would vanish before the message could be read.
function exitAfterEnter(code) {
  if (!BUNDLED || !process.stdin.isTTY) process.exit(code);
  console.error('  Press Enter to close this window.');
  process.stdin.once('data', () => process.exit(code)).resume();
}

frontServer.listen(PORT, '0.0.0.0', () => {
  const addrs = lanAddresses();
  const line = '='.repeat(60);
  console.log(line);
  console.log('  VOXELCRAFT LAN SERVER');
  console.log(line);
  if (addrs.length) {
    console.log('  Players join by typing this into Chrome or Edge:');
    console.log('');
    console.log(`      http://${addrs[0].address}:${PORT}`);
    for (const a of addrs.slice(1)) console.log(`      http://${a.address}:${PORT}   (${a.ifName})`);
  } else {
    console.log('  No network connection found! Only this PC can join:');
  }
  console.log('');
  console.log(`  On this PC you can also use: http://localhost:${PORT}`);
  if (httpsServer && addrs.length) console.log(`  To talk in voice chat, use:  https://${addrs[0].address}:${PORT}`);
  console.log('');
  console.log(`  World: ${WORLD_NAME} (seed ${world.seed})${isNewWorld ? ' - brand new' : ''}`);
  if (archivedOldWorld) console.log(`  (The old-terrain world was kept in ${archivedOldWorld})`);
  console.log('  To stop: press Ctrl+C or close this window (the world is saved).');
  console.log(line);
  saveWorld();
});
