'use strict';
// VoxelCraft LAN server.
// Serves the game to browsers on the local network and keeps the shared world:
// the seed, every block edit, furnaces, the clock and each player's save.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer, WebSocket } = require('ws');
const { Sim } = require('./sim');

// Bumped whenever client and server messages change, so a browser holding a
// stale copy of the page is told to refresh instead of misbehaving.
const PROTOCOL = 9;

const { DAY_LENGTH_SECONDS, CURRENT_GEN, isNightTime } = require('../public/shared/voxel-shared.js');
const V = require('../public/shared/voxel-shared.js');
const SIM_HZ = 20;
const AUTOSAVE_SECONDS = 10;
const SHIRT_COLORS = 8; // must match PLAYER_SHIRTS in the client
const TIME_SYNC_SECONDS = 5;

// ---------------------------------------------------------------------------
// Settings: `Start Server.bat --port 8080 --world world1`
// ---------------------------------------------------------------------------
function argValue(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const PORT = Number(argValue('--port', process.env.PORT || 8080));
const WORLD_NAME = String(argValue('--world', 'world1')).replace(/[^A-Za-z0-9_-]/g, '_');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const WORLD_DIR = path.join(ROOT, 'worlds', WORLD_NAME);
const PLAYERS_DIR = path.join(WORLD_DIR, 'players');
const WORLD_FILE = path.join(WORLD_DIR, 'world.json');

// House secrets (the bedtime word, Butt's password) are kept in secrets.json
// next to "Start Server.bat". Git ignores that file, so they never go online.
const SECRETS_FILE = path.join(ROOT, 'secrets.json');
const SECRETS = (() => {
  try {
    return JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'));
  } catch (e) {
    console.log('  (No secrets.json found: the bedtime word is off and nobody can join as Butt.)');
    return {};
  }
})();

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
    chests: {}
  };
}

let world = readJson(WORLD_FILE);
const isNewWorld = !world;
if (!world) world = createWorld();
world.modifications = world.modifications || {};
world.furnaces = world.furnaces || {};
world.chests = world.chests || {};
let worldDirty = isNewWorld;

function saveWorld() {
  if (sim.dirty) {
    worldDirty = true;
    sim.dirty = false;
  }
  if (!worldDirty) return;
  try {
    world.flow = sim.flow.pending();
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

const httpServer = http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch (e) {
    res.writeHead(400).end('Bad request');
    return;
  }
  if (urlPath === '/') urlPath = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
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
});

// ---------------------------------------------------------------------------
// Players and messages
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ server: httpServer, path: '/ws', maxPayload: 4 * 1024 * 1024 });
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

function onlineNames() {
  return Array.from(clients.values()).map(c => c.name);
}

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
    h: Number.isInteger(m.h) && m.h >= 0 && m.h < 256 ? m.h : 0 // held item id
  };
}

function nameKey(name) {
  return name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
}

const isInt = (n) => Number.isInteger(n) && Math.abs(n) < 100000;

const handlers = {
  hello(ws, msg) {
    if (clients.has(ws)) return;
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
    const name = msg.name.trim();
    const key = nameKey(name);
    // Same name already connected: almost always that player's own old tab
    // (a refresh, or a dropped Wi-Fi link the server hasn't noticed yet).
    // The new connection takes over quietly.
    for (const [oldWs, c] of clients) {
      if (c.key === key) {
        clients.delete(oldWs);
        send(oldWs, { t: 'reject', reason: 'You joined from another window, so this one was disconnected.' });
        oldWs.terminate();
        broadcast({ t: 'leave', name: c.name, players: onlineNames() });
        log(`${c.name} reconnected (replacing an old connection)`);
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
      profile,
      players: onlineNames(),
      others,
      ...sim.joinState()
    });
    broadcast({ t: 'join', name, color, players: onlineNames() }, ws);
    log(`${name} joined${profile ? '' : ' for the first time'} (${clients.size} online)`);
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
    if (BEDTIME_WORD && text.toLowerCase() === BEDTIME_WORD) {
      bedtime();
      return;
    }
    log(`<${c.name}> ${text}`);
    broadcast({ t: 'chat', name: c.name, text });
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
    broadcast({ t: 'prime', x: msg.x, y: msg.y, z: msg.z, fuse }, ws);
  },

  // The TNT went off (its blocks come as edits): mobs are hurt here, and the
  // other players hear it and take their own damage.
  boom(ws, msg) {
    if (![msg.x, msg.y, msg.z].every(isInt)) return;
    sim.onBoom(playerOf(ws), msg.x, msg.y, msg.z);
    broadcast({ t: 'boom', x: msg.x, y: msg.y, z: msg.z, by: clients.get(ws).name }, ws);
  },

  // A player dropped or spilled an item.
  drop(ws, msg) {
    if (![msg.x, msg.y, msg.z].every(Number.isFinite)) return;
    sim.addDrop({ x: msg.x, y: msg.y, z: msg.z, vy: Number(msg.vy) || 0, age: Number(msg.age) || 0, itemId: msg.itemId, count: msg.count });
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
    const mobName = { zombie: 'a Zombie', skeleton: 'a Skeleton', cow: 'a Cow', pig: 'a Pig', sheep: 'a Sheep', wolf: 'a Wolf', fox: 'a Fox' };
    const text =
      cause.startsWith('player:') ? `${c.name} was slain by ${other}`
      : cause.startsWith('fall:') ? `${c.name} was knocked off a ledge by ${other}`
      : cause === 'fall' ? `${c.name} fell from a high place`
      : cause === 'starve' ? `${c.name} starved to death`
      : cause === 'tnt' ? `${c.name} blew up`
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
  }
};

function playerOf(ws) {
  const c = clients.get(ws);
  return { ws, name: c.name, s: c.state };
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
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
    try {
      handler(ws, msg);
    } catch (e) {
      log(`!! Error handling "${msg.t}": ${e.stack || e}`);
    }
  });

  ws.on('close', () => {
    const c = clients.get(ws);
    if (!c) return;
    clients.delete(ws);
    broadcast({ t: 'leave', name: c.name, players: onlineNames() });
    log(`${c.name} left (${clients.size} online)`);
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
// World clock: runs while anyone is online, frozen while the server is empty.
// ---------------------------------------------------------------------------
let lastTick = Date.now();
let timeSyncTimer = 0;
setInterval(() => {
  const now = Date.now();
  const dt = (now - lastTick) / 1000;
  lastTick = now;
  if (clients.size === 0) return;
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

setInterval(saveWorld, AUTOSAVE_SECONDS * 1000);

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
  log('World saved. Bye!');
  process.exit(0);
}
// Bedtime: every client sends its latest state and dissolves to "bye bye";
// a moment later (once those saves are in) the world is saved and the
// server stops, the same as Ctrl+C.
const BEDTIME_WORD = String(SECRETS.bedtimeWord || '').toLowerCase();
const BEDTIME_SAVE_WAIT_MS = 1500;
function bedtime() {
  if (shuttingDown) return;
  log('Bedtime! Saving everyone and shutting down...');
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

httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use. Is the server already running in another window?`);
    console.error(`  To use another port, run:  "Start Server.bat" --port 8081\n`);
  } else {
    console.error('\n  Server failed to start:', err.message, '\n');
  }
  process.exit(1);
});

httpServer.listen(PORT, '0.0.0.0', () => {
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
  console.log('');
  console.log(`  World: ${WORLD_NAME} (seed ${world.seed})${isNewWorld ? ' - brand new' : ''}`);
  if (archivedOldWorld) console.log(`  (The old-terrain world was kept in ${archivedOldWorld})`);
  console.log(`  Saves: ${WORLD_DIR}`);
  console.log('  To stop: press Ctrl+C or close this window (the world is saved).');
  console.log(line);
  saveWorld();
});
