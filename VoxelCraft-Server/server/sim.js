'use strict';
// The server's half of the game world: it owns every mob, dropped item and
// furnace, so all players see the same ones. Terrain comes from the same
// shared generator the browsers use, plus every block edit, so mobs walk on
// exactly the ground the players see.

const V = require('../public/shared/voxel-shared.js');
const {
  CHUNK_SIZE, MIN_Y, MAX_Y, SEA_LEVEL, WORLD_RADIUS_CHUNKS, WORLD_MIN_BOUND, WORLD_MAX_BOUND,
  TORCH_ID, WATER_ID, FURNACE_ID,
  PASSIVE_TYPES, HOSTILE_TYPES, MOB_TYPES, MOB_SPAWN_MIN, MOB_SPAWN_MAX, MOB_LEASH,
  NIGHT_HOSTILE_CAP, HOSTILE_SPAWN_INTERVAL, HOSTILE_SPAWN_MIN, HOSTILE_SPAWN_MAX, DAWN_POOF_SPREAD,
  AGGRO_RADIUS, AGGRO_RADIUS_SNEAK, AGGRO_LOSE, HOSTILE_STATS,
  ARROW_ID, ARROW_LIFETIME, SKELETON_ARROW_SPEED, SKELETON_ARROW_DAMAGE, SKELETON_AIM_ERROR
} = V;
const PVP_DAMAGE_SCALE = 0.28; // must match the client

// What it shouts as each kind of Goose Egg is eaten.
const EGG_OUTRAGE = [
  '"WAIT. That was an EGG?! That was KEVIN! Sit down. No, stand up. I have a LOT to say about this!"',
  '"That was BRENDA! You have turned my whole world UPSIDE DOWN! SQUAAAWK!"',
  '"GERALD?! You ate GERALD?! Everything has gone dark. All I can see is MY EGGS. MY EGGS. MY EGGS."',
  '"That one did not even have a NAME yet! I am going to do ALL of the things AT you!"',
  // the second round
  '"GARY! You ate GARY! He was worth more than your HOUSE!"',
  '"ROSALIND! She never even got to sing the HIGH NOTE! So I will! SKREEEEEE!"',
  '"AGNES! She was going to the MOON! Now I will send YOU there!"',
  '"PERCY! He was ALREADY a ghost! That is just RUDE!"'
];

const PASSIVE_PER_PLAYER = 30;   // animals kept within MOB_SPAWN_MAX of each player
const SNAPSHOT_RANGE = 150;      // mobs sent to a player within this many blocks
const MAX_DROPS = 2000;          // items lying around the whole world; past this the oldest go
const CHUNK_KEEP = 20;           // server keeps generated chunks this many chunks from someone
const BOSS_SPIN = 2.4;           // StickPowMan turns this many radians a second
const BOSS_ARROW_SPEED = 26;
const BOSS_AIM_ERROR = 0.09;
const HUT_CELL = 450;             // one hut in each square this many blocks across
const HUT_BUILD_RANGE = 240;     // built when someone comes this close (past anyone's view)
const HUT_CHECK_SECONDS = 2;
const HUT_GROUND = new Set([1, 2, 8, 20, // grass, dirt, sand, snow, and the whimsical biomes' ground
  V.SUGAR_GRASS_ID, V.MOON_MOSS_ID, 21, 0, 1, 2, 3].map((id, i) => (i > 6 ? V.QUILT_BASE + id : id)));
const GUARD_GROUND = new Set([1, 2, 3, 4, 8, 20, 27, 29]); // grass, dirt, stone, sand, snow, gravel, clay
// Anything a guard at the edge of the world may stand on.
const EDGE_GROUND = new Set([...GUARD_GROUND, ...HUT_GROUND].filter(id => id && id !== 21));
const PILLAR_LAYER_SECONDS = 0.15; // the glass pillars grow a block this often
const TALK_PATIENCE = 180;       // once somebody has heard the bird out, the rest get this long
const BURN_TICK = 0.5, BURN_TICKS = 8, BURN_DAMAGE = 2; // a mob set alight by a Fire arrow
const MOB_TYPE_INDEX = Object.fromEntries(MOB_TYPES.map((t, i) => [t, i]));

const r2 = (n) => Math.round(n * 100) / 100;
const rand = Math.random;

// ---------------------------------------------------------------------------
// Terrain + edits
// ---------------------------------------------------------------------------
class ServerWorld {
  constructor(seed, modifications) {
    this.terrain = new V.Terrain(seed);
    this.chunks = new Map();
    this.modsByChunk = new Map(); // chunk key -> Map("x,y,z" -> [x, y, z, id])
    for (const [key, id] of Object.entries(modifications)) this.recordEdit(key, id);
  }

  recordEdit(key, id) {
    const [x, y, z] = key.split(',').map(Number);
    const ck = `${Math.floor(x / CHUNK_SIZE)},${Math.floor(z / CHUNK_SIZE)}`;
    let m = this.modsByChunk.get(ck);
    if (!m) this.modsByChunk.set(ck, (m = new Map()));
    m.set(key, [x, y, z, id]);
    return [x, y, z, ck];
  }

  chunk(cx, cz) {
    const ck = `${cx},${cz}`;
    let data = this.chunks.get(ck);
    if (data) return data;
    data = this.terrain.generateChunkData(cx, cz);
    const mods = this.modsByChunk.get(ck);
    if (mods) {
      for (const [x, y, z, id] of mods.values()) {
        if (y < MIN_Y || y >= MAX_Y) continue;
        data[this.cell(x, y, z)] = id;
      }
    }
    this.chunks.set(ck, data);
    return data;
  }

  cell(x, y, z) {
    const lx = ((x % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
    const lz = ((z % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
    return ((y - MIN_Y) * CHUNK_SIZE + lz) * CHUNK_SIZE + lx;
  }

  getBlock(x, y, z) {
    if (y < MIN_Y) return 11;
    if (y >= MAX_Y) return 0;
    const cx = Math.floor(x / CHUNK_SIZE), cz = Math.floor(z / CHUNK_SIZE);
    if (Math.abs(cx) > WORLD_RADIUS_CHUNKS || Math.abs(cz) > WORLD_RADIUS_CHUNKS) return 23;
    return this.chunk(cx, cz)[this.cell(x, y, z)];
  }

  setBlock(x, y, z, id) {
    const key = `${x},${y},${z}`;
    const [, , , ck] = this.recordEdit(key, id);
    const data = this.chunks.get(ck);
    if (data && y >= MIN_Y && y < MAX_Y) data[this.cell(x, y, z)] = id;
  }

  isSolidAt(x, y, z) {
    const id = this.getBlock(x, y, z);
    return id !== 0 && !V.IS_WATER[id] && !V.PASSABLE[id];
  }

  // Is the exact point (x, y, z) inside something solid? (A closed door only
  // fills a thin slice of its cell.)
  blocksPoint(x, y, z) {
    return V.blocksPoint(this.getBlock(Math.floor(x), Math.floor(y), Math.floor(z)), x, z);
  }

  // The world is big: forget generated chunks nobody is near (they are
  // rebuilt, edits and all, the next time something touches them).
  evictFar(players) {
    for (const ck of this.chunks.keys()) {
      const [cx, cz] = ck.split(',').map(Number);
      const near = players.some(p => Math.max(Math.abs(Math.floor(p.s.x / CHUNK_SIZE) - cx),
        Math.abs(Math.floor(p.s.z / CHUNK_SIZE) - cz)) <= CHUNK_KEEP);
      if (!near) this.chunks.delete(ck);
    }
  }
}

const DOOR_SEEK = 10;          // a blocked monster looks this far for a door
const DOOR_OPEN_SECONDS = 0.6; // and takes this long to get it open

// ---------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------
class Sim {
  // net: { players() -> [{ ws, name, s }], send(ws, msg), broadcast(msg, exceptWs) }
  // state: the saved world object (seed, modifications, furnaces, timeOfDay)
  constructor(state, net) {
    this.state = state;
    this.net = net;
    this.world = new ServerWorld(state.seed, state.modifications);
    this.mobs = new Map();
    this.drops = new Map();
    this.arrows = new Map();
    this.nextId = 1;
    // Items that were lying around when the server last stopped.
    for (const d of Array.isArray(state.drops) ? state.drops : []) {
      if (!d || ![d.x, d.y, d.z].every(Number.isFinite) || !(d.itemId > 0 && d.itemId < 256)) continue;
      const drop = this.makeDrop({ ...d, spread: 0 });
      this.drops.set(drop.id, drop);
    }
    this.snapshotTimer = 0;
    this.populationTimer = 0;
    this.furnaceTimer = 0;
    this.hostileTimers = new Map(); // player name -> seconds until next hostile spawn
    this.passiveTimers = new Map(); // player name -> seconds until next animal top-up
    this.dirtyFurnaces = new Set();

    // Flowing water runs here for everyone; changes go out as block edits.
    this.flowEdits = [];
    this.dirty = false; // world changed outside a player's edit (needs saving)
    this.flow = new V.WaterFlow(
      (x, y, z) => this.world.getBlock(x, y, z),
      (x, y, z, id) => {
        this.world.setBlock(x, y, z, id);
        this.state.modifications[`${x},${y},${z}`] = id;
        this.flowEdits.push([x, y, z, id]);
      },
      (x, y, z, id) => this.spawnDrop(x, y, z, id, 1),
      1000
    );
    // Water that was still on the move when the server last stopped.
    for (const c of state.flow || []) if (Array.isArray(c) && c.length === 3) this.flow.schedule(c[0], c[1], c[2]);
    this.evictTimer = 30;
    this.spawnStickPowMan();
    this.spawnGooseGuards();
    this.talkDone = new Set(); // who has heard the bird out before a second-round fight
    this.talkWait = 0;
    this.pillarTimer = 0;
    this.openSecondRound();

    // Incubators with the Rainbow Egg in them: "x,y,z" -> seconds kept warm.
    if (!state.incubators || typeof state.incubators !== 'object') state.incubators = {};
    for (const [key, id] of Object.entries(state.modifications)) {
      if (id === V.INCUBATOR_EGG_ID && !(key in state.incubators)) state.incubators[key] = 0;
    }
    this.incubatorTimer = 0;
    this.whoopsie = null;   // the bird's mob, once it has hatched
    this.whoopsieSaveTimer = 0;
    this.spawnWhoopsie();
    this.spawnMounts();
    this.spawnSleds();
  }

  // ---- Riding pigs ------------------------------------------------------------
  // A pig wearing a saddle (m.saddled) belongs to the world for good: it never
  // despawns, waits where it was left and is saved in state.mounts. m.rider is
  // the name of whoever is on it. While ridden, it goes wherever its rider's
  // browser says they are (their state's `ri` is the pig's id).
  spawnMounts() {
    for (const s of Array.isArray(this.state.mounts) ? this.state.mounts : []) {
      if (!s || ![s.x, s.y, s.z].every(Number.isFinite)) continue;
      const m = this.createMob('pig', s.x, s.z, s.y);
      m.yaw = Number(s.yaw) || 0;
      m.saddled = true;
      m.hp = Math.max(1, Math.min(V.MOUNT_HP, Number(s.hp) || V.MOUNT_HP));
    }
  }

  mountsState() {
    return Array.from(this.mobs.values()).filter(m => m.saddled)
      .map(m => ({ x: r2(m.x), y: r2(m.y), z: r2(m.z), yaw: r2(m.yaw), hp: m.hp }));
  }

  mountOf(name) {
    for (const m of this.mobs.values()) if (m.rider === name) return m;
    return null;
  }

  // ---- Monorail sleds ------------------------------------------------------------
  // A sled (m.sled) is kept with the mobs so that it is sent out with them and
  // ridden like a pig, but it has no health or mind of its own. It waits where it
  // was left and is saved in state.sleds. The rider's browser drives it along
  // the track (see "Riding a monorail sled" in index.html). Off the track it
  // just lies on the ground.
  addSled(x, y, z, yaw) {
    const m = this.createMob('sled', x, z, y);
    m.sled = true;
    m.hp = 1;
    m.yaw = Number(yaw) || 0;
    m.loose = false;
    m.roll = null;
    m.railTimer = 0;
    return m;
  }

  spawnSleds() {
    for (const s of Array.isArray(this.state.sleds) ? this.state.sleds : []) {
      if (s && [s.x, s.y, s.z].every(Number.isFinite)) this.addSled(s.x, s.y, s.z, s.yaw);
    }
  }

  sledsState() {
    return Array.from(this.mobs.values()).filter(m => m.sled)
      .map(m => ({ x: r2(m.x), y: r2(m.y), z: r2(m.z), yaw: r2(m.yaw) }));
  }

  // A player set a sled down on the track at (x, y, z).
  onPlaceSled(p, msg) {
    const { x, y, z } = msg;
    if (!p.s || p.s.d || !V.IS_RAIL[this.world.getBlock(x, y, z)]) return;
    if (Math.hypot(x + 0.5 - p.s.x, y - p.s.y, z + 0.5 - p.s.z) > 13) return;
    const pose = V.railPose(this.getBlockFn, x + 0.5, y, z + 0.5, Number(msg.yaw) || 0);
    if (!pose) return;
    for (const m of this.mobs.values()) {
      if (m.sled && Math.hypot(m.x - pose.x, m.y - pose.y, m.z - pose.z) < 1.4) {
        this.net.send(p.ws, { t: 'toast', text: 'There is already a sled there.' });
        return;
      }
    }
    this.addSled(pose.x, pose.y + V.SLED_FOOT, pose.z, pose.yaw);
    this.dirty = true;
    this.net.send(p.ws, { t: 'sledPlaced' });
  }

  // Back into an item: someone hit it.
  packSled(m) {
    this.addDrop({ x: m.x, y: m.y + 0.5, z: m.z, vy: 2.5, age: 0, itemId: V.SLED_ID, count: 1, spread: 0.3 });
    this.removeMob(m, 'packed');
    this.dirty = true;
  }

  // m.roll: how an empty sled is rolling along the track (see V.rollRail), or null.
  // m.loose: it is off the track, flying, falling or lying on the ground.
  updateSled(m, dt, players) {
    if (m.rider && this.followRider(m, dt, players)) {
      const pose = V.railPose(this.getBlockFn, m.x, m.y, m.z, m.yaw);
      if (pose) m.yaw = pose.yaw;
      m.roll = null;
      m.loose = !pose;
      m.railTimer = 0;
      return;
    }
    if (m.roll) return this.rollSled(m, dt);
    if (m.loose) return this.flySled(m, dt);
    m.railTimer -= dt;
    if (m.railTimer > 0) return;
    m.railTimer = 0.4;
    const pose = V.railPose(this.getBlockFn, m.x, m.y, m.z, m.yaw);
    if (pose) this.seatSled(m, pose);
    else this.looseSled(m, 0, 0, 0);
  }

  seatSled(m, pose) {
    m.x = pose.x; m.y = pose.y + V.SLED_FOOT; m.z = pose.z;
    m.yaw = pose.yaw;
    m.loose = false;
  }

  startRoll(pose, v) {
    return { cell: pose.cell, a: pose.a, b: pose.b, u: pose.u, v, face: pose.dir, dir: pose.dir };
  }

  looseSled(m, vx, vy, vz, left = null) {
    m.roll = null;
    m.loose = true;
    m.vx = vx; m.vy = vy; m.vz = vz;
    m.left = left; // the piece it shot off, not to be caught again straight away
    m.leftFor = 0.5;
  }

  // A blast shoots an empty sled away from it, unharmed.
  blastSled(m, x, y, z, k) {
    const blast = V.sledBlast(m.x, m.y, m.z, x, y, z, k);
    if (!blast) return;
    const pose = m.loose ? null : V.railPose(this.getBlockFn, m.x, m.y, m.z, m.yaw);
    if (pose) {
      const r = m.roll || this.startRoll(pose, 0);
      r.v = V.blastAlong(r, blast);
      m.roll = r;
    } else {
      let vx = m.vx + blast.x * blast.speed, vz = m.vz + blast.z * blast.speed;
      const sp = Math.hypot(vx, vz), cap = sp > blast.max ? blast.max / sp : 1;
      this.looseSled(m, vx * cap, Math.max(m.vy, 8 * blast.near), vz * cap);
    }
    this.dirty = true;
  }

  rollSled(m, dt) {
    const r = m.roll, was = { x: m.x, y: m.y, z: m.z };
    const isSolid = (x, y, z) => this.world.isSolidAt(x, y, z);
    const speed = Math.abs(r.v);
    const drag = speed > V.SLED_SPEED ? V.SLED_BOOST_DRAG : V.SLED_DRAG;
    r.v = Math.sign(r.v) * Math.max(0, speed - drag * dt);
    let end = V.IS_RAIL[this.world.getBlock(...r.cell)] ? null : 'off';
    if (!end) {
      end = V.rollRail(this.getBlockFn, isSolid, r, Math.abs(r.v) * dt, (links, tx, tz) => {
        const ahead = (k) => V.RAIL_DIRS[k.d][0] * tx + V.RAIL_DIRS[k.d][1] * tz;
        return links.reduce((best, k) => (!best || ahead(k) > ahead(best) ? k : best), null);
      });
    }
    const p = V.railPoint(r.a, r.b, r.u);
    m.x = r.cell[0] + 0.5 + p[0]; m.y = r.cell[1] + p[1] + V.SLED_FOOT; m.z = r.cell[2] + 0.5 + p[2];
    m.yaw = Math.atan2(-p[3] * r.dir, -p[5] * r.dir);
    if (end === 'off') {
      const v = Math.sign(r.v || 1) * Math.max(4, Math.abs(r.v)), len = Math.hypot(p[3], p[4], p[5]) || 1;
      this.looseSled(m, p[3] / len * v, p[4] / len * v, p[5] / len * v, r.cell);
      return;
    }
    // Another sled in the way stops it, like a block does.
    for (const o of this.mobs.values()) {
      if (!o.sled || o === m) continue;
      const d = V.passDistance(was, m, o); // (a fast one could be past it already)
      if (d < 1.5 && d < Math.hypot(o.x - was.x, o.y - was.y, o.z - was.z)) {
        Object.assign(m, was);
        end = 'stop';
        break;
      }
    }
    if (end || Math.abs(r.v) < 0.05) {
      m.roll = null;
      this.dirty = true;
    }
  }

  // Off the track with nobody on it: it flies, falls and skids until it lies
  // still, or comes down on a track and rolls on.
  flySled(m, dt) {
    const solid = (x, y, z) => this.world.isSolidAt(Math.floor(x), Math.floor(y), Math.floor(z));
    m.leftFor -= dt;
    m.vy = Math.max(-45, m.vy - 24 * dt);
    const n = Math.max(1, Math.ceil(Math.hypot(m.vx, m.vy, m.vz) * dt / 0.2)), h = dt / n;
    const was = [m.x, m.y, m.z];
    for (let i = 0; i < n; i++) {
      const nx = Math.max(WORLD_MIN_BOUND + 2, Math.min(WORLD_MAX_BOUND - 2, m.x + m.vx * h));
      const nz = Math.max(WORLD_MIN_BOUND + 2, Math.min(WORLD_MAX_BOUND - 2, m.z + m.vz * h));
      if (solid(nx, m.y, m.z)) m.vx = 0; else m.x = nx;
      if (solid(m.x, m.y, nz)) m.vz = 0; else m.z = nz;
      const pose = m.vy <= 0 ? V.railPose(this.getBlockFn, m.x, m.y, m.z, m.yaw) : null;
      const justLeft = pose && m.left && m.leftFor > 0 && pose.cell.every((v, k) => v === m.left[k]);
      if (pose && !justLeft && m.y <= pose.y + 0.3) {
        const p = V.railPoint(pose.a, pose.b, pose.u);
        const v = (m.vx * p[3] + m.vz * p[5]) / (Math.hypot(p[3], p[5]) || 1);
        this.seatSled(m, pose);
        m.roll = this.startRoll(pose, v);
        m.vx = m.vy = m.vz = 0;
        return;
      }
      const ny = m.y + m.vy * h;
      const under = ny - V.SLED_FOOT - 0.01; // just below its runners, so lying still counts as touching
      if (m.vy <= 0 && solid(m.x, under, m.z)) {
        m.y = Math.floor(under) + 1 + V.SLED_FOOT;
        m.vy = 0;
        const sp = Math.hypot(m.vx, m.vz), k = sp > 0 ? Math.max(0, sp - 14 * h) / sp : 0;
        m.vx *= k; m.vz *= k;
      } else if (m.vy > 0 && solid(m.x, ny + 0.8, m.z)) m.vy = 0;
      else m.y = ny;
    }
    if (Math.hypot(m.x - was[0], m.y - was[1], m.z - was[2]) > 0.005) this.dirty = true;
  }

  // The pig or sled with this id, if the player is close enough to touch it.
  mountInReach(p, id) {
    const m = this.mobs.get(id);
    if (!m || !(m.saddled || m.sled) || !p.s || p.s.d) return null;
    return Math.hypot(m.x - p.s.x, m.y - p.s.y, m.z - p.s.z) < 9 ? m : null;
  }

  // The pig with this id, if the player is close enough to touch it.
  pigInReach(p, id) {
    const m = this.mobs.get(id);
    if (!m || m.type !== 'pig' || !p.s || p.s.d) return null;
    return Math.hypot(m.x - p.s.x, m.y - p.s.y, m.z - p.s.z) < 9 ? m : null;
  }

  onSaddle(p, id) {
    const m = this.pigInReach(p, id);
    if (!m || m.saddled) return;
    m.saddled = true;
    m.hp += V.MOUNT_HP - V.PIG_HP;
    this.dirty = true;
    this.net.send(p.ws, { t: 'saddled', id });
  }

  // A bone for a fox or a wolf. Now and then it fetches an emerald in return;
  // either way it isn't hungry again for a while.
  onFeed(p, id) {
    const m = this.mobs.get(id);
    if (!m || (m.type !== 'fox' && m.type !== 'wolf') || !p.s || p.s.d) return;
    if (Math.hypot(m.x - p.s.x, m.y - p.s.y, m.z - p.s.z) > 9) return;
    const now = Date.now();
    if (m.fullUntil > now) {
      this.net.send(p.ws, { t: 'toast', text: `This ${m.type} is full. Try another one, or come back later.` });
      return;
    }
    m.fullUntil = now + V.BONE_FULL * 1000;
    m.resting = true; // sits down with it
    m.aiTimer = 4;
    const lucky = rand() < V.BONE_LUCK;
    if (lucky) this.addDrop({ x: m.x, y: m.y + 0.8, z: m.z, vy: 3, age: 0, itemId: V.EMERALD_ID, count: 1, spread: 0.5 });
    this.net.send(p.ws, { t: 'fed', id });
    this.net.send(p.ws, { t: 'toast', text: lucky
      ? `The ${m.type} buries the bone and digs up an EMERALD for you!`
      : `The ${m.type} crunches the bone and wags its tail. It likes you!` });
    this.net.broadcast({ t: 'sparkle', x: r2(m.x), y: r2(m.y + 0.8), z: r2(m.z) });
  }

  onMount(p, id) {
    const m = this.mountInReach(p, id);
    if (!m || m.rider === p.name) return;
    if (m.rider) {
      this.net.send(p.ws, { t: 'toast', text: `${m.rider} is riding that ${m.type}.` });
      return;
    }
    this.onDismount(p); // off anything else first
    m.rider = p.name;
    m.riderGrace = 3;
    m.sentHp = m.hp;
    this.net.send(p.ws, { t: 'mounted', id, hp: m.hp, max: V.MOUNT_HP });
  }

  onDismount(p) {
    const m = this.mountOf(p.name);
    if (m) this.freeMount(m);
  }

  freeMount(m) {
    m.rider = null;
    m.vx = m.vy = m.vz = 0;
    this.dirty = true;
  }

  // The rider was thrown off by the landing; the pig takes the fall.
  onMountFall(p, speed) {
    const m = this.mountOf(p.name);
    if (!m || m.sled) return;
    this.freeMount(m);
    this.hurtPig(m, V.pigFallDamage(Math.min(80, speed)));
  }

  hurtPig(m, dmg) {
    if (dmg <= 0) return;
    m.hp -= dmg;
    m.hurtTimer = 0.3;
    if (m.hp <= 0) this.killMob(m, null);
  }

  // Healing, and following the rider. Returns true while it is being ridden.
  updatePig(m, dt, players) {
    if (m.hp < m.seenHp) m.healWait = V.PIG_HEAL_WAIT;
    else if (m.healWait > 0) m.healWait -= dt;
    else if (m.hp < (m.saddled ? V.MOUNT_HP : V.PIG_HP)) {
      m.healTimer = (m.healTimer || 0) + dt;
      if (m.healTimer >= V.PIG_HEAL_SECONDS) { m.healTimer = 0; m.hp++; }
    }
    m.seenHp = m.hp;
    if (!m.rider || !this.followRider(m, dt, players)) return false;
    if (m.hp !== m.sentHp) {
      m.sentHp = m.hp;
      const p = players.find(q => q.name === m.rider);
      if (p) this.net.send(p.ws, { t: 'mountHp', hp: m.hp });
    }
    return true;
  }

  // Keeps a ridden pig or sled with its rider. Returns false once it has none.
  followRider(m, dt, players) {
    const p = players.find(q => q.name === m.rider);
    // Following stops if they left or died, or their browser isn't riding.
    if (p && p.s.ri === m.id) m.riderGrace = 3;
    else m.riderGrace -= dt;
    if (!p || p.s.d || m.riderGrace <= 0) {
      if (p) this.net.send(p.ws, { t: 'unmounted' });
      this.freeMount(m);
      return false;
    }
    if (p.s.ri === m.id) {
      m.x = p.s.x; m.y = p.s.y; m.z = p.s.z;
      if (!m.sled) m.yaw = p.s.yaw; // a sled points along its track
      m.vx = m.vy = m.vz = 0;
    }
    return true;
  }

  // ---- The Whoopsie_Bird ---------------------------------------------------
  // state.whoopsie holds everything about it that is kept between games:
  //   home, x, y, z   where it hatched and where it is now
  //   phase           'calm' (trades the Tome), 'angry' (fighting), 'calmed'
  //                   (all four eggs fought over: the Blessings are open)
  //   egg, max        while angry: the kind it is upset about, which picks what
  //                   its attacks do to your screen, and its full health
  //   hp, told, eaten whether it told players to eat the Goose Eggs, and
  //                   which of the four kinds have been eaten
  //   goose           the four buried chests [{ x, y, z, guard, guardDown }]:
  //                   guard is where its StickPowMan stands, guardDown once beaten
  //   two             the second round, once the first is over (see openSecondRound):
  //                   { sites, told, eaten (kinds 4-7), done }. Between its fights
  //                   phase is 'calmed'; before one it is 'talk' (everyone has to
  //                   hear the bird out), and `round` is 2 until the fight is over
  updateIncubators(dt) {
    this.incubatorTimer += dt;
    if (this.incubatorTimer < 1) return;
    const step = this.incubatorTimer;
    this.incubatorTimer = 0;
    const inc = this.state.incubators;
    for (const key of Object.keys(inc)) {
      const [x, y, z] = key.split(',').map(Number);
      if (this.world.getBlock(x, y, z) !== V.INCUBATOR_EGG_ID) { delete inc[key]; continue; }
      if (this.state.whoopsie) continue; // there is only ever one bird
      const before = inc[key];
      inc[key] = before + step;
      const at = (frac) => before < V.HATCH_SECONDS * frac && inc[key] >= V.HATCH_SECONDS * frac;
      if (at(0.5)) this.net.broadcast({ t: 'chat', system: true, text: '🥚 The Rainbow Egg in the incubator wobbles...' });
      if (at(0.85)) this.net.broadcast({ t: 'chat', system: true, text: '🥚 Crack! Crack! The Rainbow Egg is hatching!' });
      if (inc[key] >= V.HATCH_SECONDS) {
        delete inc[key];
        this.hatch(x, y, z);
      }
    }
  }

  // Change blocks for everyone (and remember them, like a player's edit).
  placeBlocks(list) {
    for (const [x, y, z, id] of list) {
      this.world.setBlock(x, y, z, id);
      this.state.modifications[`${x},${y},${z}`] = id;
    }
    this.net.broadcast({ t: 'blocks', list });
    this.dirty = true;
  }

  hatch(x, y, z) {
    this.placeBlocks([[x, y, z, V.INCUBATOR_ID]]); // the shell is gone; the fire keeps burning
    const spot = this.birdSpotNear(x, y, z);
    const goose = this.buryGooseChests();
    this.state.whoopsie = {
      home: { x: spot.x, y: spot.y, z: spot.z }, x: spot.x, y: spot.y, z: spot.z,
      phase: 'calm', hp: V.WHOOPSIE_HP, told: false, eaten: [], goose
    };
    this.dirty = true;
    this.spawnWhoopsie();
    this.spawnGooseGuards();
    this.net.broadcast({ t: 'sparkle', ...this.birdMiddle(spot), big: true });
    this.net.broadcast({ t: 'chat', system: true,
      text: '✨ The Rainbow Egg hatched! A giant Whoopsie_Bird stepped out of the sparkles. Right-click it to trade.' });
    this.broadcastWhoopsie();
  }

  // Solid anywhere under the bird's wide feet, at height y? Leaves don't
  // count: it pushes through treetops.
  birdSolid(x, y, z) {
    const f = V.WHOOPSIE_FOOT;
    for (let dx = -f; dx <= f; dx++) {
      for (let dz = -f; dz <= f; dz++) {
        const id = this.world.getBlock(x + dx, y, z + dz);
        if (id !== 7 && id !== V.BIRCH_LEAVES_ID && this.world.isSolidAt(x + dx, y, z + dz)) return true;
      }
    }
    return false;
  }

  // An open spot for the giant bird near (x, y, z): room for its wide feet
  // and a few blocks of body above them.
  birdSpotNear(x, y, z) {
    const solid = (a, b, c) => this.birdSolid(a, b, c);
    for (let r = 2; r <= 8; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          const bx = x + dx, bz = z + dz;
          for (let yy = y + 2; yy >= y - 3; yy--) {
            if (solid(bx, yy - 1, bz) && !solid(bx, yy, bz) && !solid(bx, yy + 1, bz) && !solid(bx, yy + 2, bz) &&
                !V.IS_WATER[this.world.getBlock(bx, yy, bz)]) {
              return { x: bx + 0.5, y: yy, z: bz + 0.5 };
            }
          }
        }
      }
    }
    return { x: x + 0.5, y: y + 1, z: z + 0.5 }; // on top of the incubator
  }

  // Where the bird spits sparkles from: the middle of its body.
  birdMiddle(m) {
    return { x: r2(m.x), y: r2(m.y + V.WHOOPSIE_HEIGHT * 0.45), z: r2(m.z) };
  }

  // ---- Huts --------------------------------------------------------------------
  // Little wooden huts dotted about the surface, one in each HUT_CELL square
  // of the world (so roughly 400-500 blocks apart). Each has log corners,
  // plank walls with glass windows, a pointed log roof, a bed and a chest of
  // cooked meat, wool and coal inside, and torches on the ground outside.
  // A hut is built (as ordinary block edits) the first time someone comes
  // within HUT_BUILD_RANGE of its spot, which is further than anyone can see.
  // state.huts remembers each square: "i,j" -> [x, y, z] of its floor
  // middle, or 0 if no good spot was found there.
  hutCellCentre(i, j) {
    const T = this.world.terrain;
    return {
      x: Math.round(i * HUT_CELL + HUT_CELL * (0.38 + 0.24 * T.hash2(i * 7.31 + 0.5, j * 3.17 + 0.25))),
      z: Math.round(j * HUT_CELL + HUT_CELL * (0.38 + 0.24 * T.hash2(i * 2.71 + 0.75, j * 5.93 + 0.5)))
    };
  }

  updateHuts(players) {
    if (!this.state.huts) this.state.huts = {};
    for (const p of players) {
      const ci = Math.floor(p.s.x / HUT_CELL), cj = Math.floor(p.s.z / HUT_CELL);
      for (let i = ci - 1; i <= ci + 1; i++) {
        for (let j = cj - 1; j <= cj + 1; j++) {
          const key = `${i},${j}`;
          if (key in this.state.huts) continue;
          const c = this.hutCellCentre(i, j);
          if (Math.hypot(c.x - p.s.x, c.z - p.s.z) > HUT_BUILD_RANGE) continue;
          this.state.huts[key] = this.buildHutNear(c.x, c.z) || 0;
          this.dirty = true;
        }
      }
    }
  }

  // The highest solid ground (not leaves, logs or plants) in a column, or
  // null for water, or anything that isn't plain dirt, grass, sand or snow.
  hutGround(x, z) {
    const T = this.world.terrain;
    const h = T.getSurfaceHeight(x, z);
    if (h <= SEA_LEVEL + 1 || h + 9 >= MAX_Y) return null;
    if (!HUT_GROUND.has(this.world.getBlock(x, h, z))) return null;
    if (V.IS_WATER[this.world.getBlock(x, h + 1, z)]) return null;
    return h;
  }

  // Look around (x, z) for a flat, dry, untouched patch and build there.
  buildHutNear(x, z) {
    const lo = WORLD_MIN_BOUND + 12, hi = WORLD_MAX_BOUND - 12;
    const avoid = [[0, 0, 40], [28, -18, 20], [-32, -28, 20], [V.SKY_FORTRESS.x, V.SKY_FORTRESS.z, 30]];
    const W = this.state.whoopsie;
    if (W && W.home) avoid.push([W.home.x, W.home.z, 24]);
    if (W && W.two) for (const s of W.two.sites) avoid.push([s.x, s.z, 32]);
    for (let r = 0; r <= 72; r += 6) {
      const n = r ? Math.round(r / 2) : 1;
      for (let k = 0; k < n; k++) {
        const a = (k / n) * Math.PI * 2;
        const hx = Math.round(x + Math.cos(a) * r), hz = Math.round(z + Math.sin(a) * r);
        if (hx < lo || hx > hi || hz < lo || hz > hi) continue;
        if (avoid.some(([ax, az, ar]) => Math.hypot(hx - ax, hz - az) < ar)) continue;
        const floor = this.hutSite(hx, hz);
        if (floor === null) continue;
        this.buildHut(hx, floor, hz);
        return [hx, floor, hz];
      }
    }
    return null;
  }

  // The floor height for a hut centred on (x, z), or null if the ground there
  // is too steep, wet, wooded or has anything a player built or dug nearby.
  hutSite(x, z) {
    let min = Infinity, max = -Infinity;
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        const h = this.hutGround(x + dx, z + dz);
        if (h === null) return null;
        min = Math.min(min, h); max = Math.max(max, h);
        if (max - min > 2) return null;
        // No tree trunks or cacti where the hut and its roof go.
        if (Math.abs(dx) <= 3 && Math.abs(dz) <= 3) {
          for (let y = h + 1; y <= h + 8; y++) {
            const id = this.world.getBlock(x + dx, y, z + dz);
            if (id === 5 || id === V.BIRCH_LOG_ID || id === V.CACTUS_ID || id === 21 ||
                (id >= V.CANDY_CANE_ID && id <= V.BUTTON_ID && id !== V.GLOWCAP_SPROUT_ID)) return null;
          }
        }
      }
    }
    // Nothing anybody built or dug within a few blocks.
    const x0 = Math.floor((x - 7) / CHUNK_SIZE), x1 = Math.floor((x + 7) / CHUNK_SIZE);
    const z0 = Math.floor((z - 7) / CHUNK_SIZE), z1 = Math.floor((z + 7) / CHUNK_SIZE);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const mods = this.world.modsByChunk.get(`${cx},${cz}`);
        if (!mods) continue;
        for (const [mx, , mz] of mods.values()) {
          if (Math.abs(mx - x) <= 7 && Math.abs(mz - z) <= 7) return null;
        }
      }
    }
    return max;
  }

  buildHut(x, F, z) {
    const rot = Math.floor(this.world.terrain.hash2(x * 0.37 + 0.5, z * 0.53 + 0.5) * 4) % 4;
    // Local (u, v): v = +2 is the front wall with the door. Turned by rot.
    const at = (u, v) => {
      const [a, b] = [[u, v], [-v, u], [-u, -v], [v, -u]][rot];
      return [x + a, z + b];
    };
    const want = new Map(); // "x,y,z" -> [x, y, z, id]
    const put = (u, y, v, id) => {
      const [wx, wz] = at(u, v);
      want.set(`${wx},${y},${wz}`, [wx, y, wz, id]);
    };
    const LOG = 5, PLANK = 6, GLASS = 10, DIRT = 2;

    for (let u = -3; u <= 3; u++) {
      for (let v = -3; v <= 3; v++) {
        const [wx, wz] = at(u, v);
        const inside = Math.abs(u) <= 2 && Math.abs(v) <= 2;
        // Clear the space for the hut and its roof (leaves, grass bumps).
        for (let y = F + 1; y <= F + 8; y++) put(u, y, v, 0);
        if (!inside) continue;
        // Plank floor, with dirt packed under any low corners or cave mouths.
        put(u, F, v, PLANK);
        for (let y = F - 1; y >= F - 4 && !this.world.isSolidAt(wx, y, wz); y--) put(u, y, v, DIRT);
        // Walls: logs at the corners, planks between.
        if (Math.abs(u) === 2 || Math.abs(v) === 2) {
          const corner = Math.abs(u) === 2 && Math.abs(v) === 2;
          for (let y = F + 1; y <= F + 3; y++) put(u, y, v, corner ? LOG : PLANK);
        }
      }
    }
    // Door (front middle) and windows (both sides and the back).
    put(0, F + 1, 2, 0); put(0, F + 2, 2, 0);
    put(-2, F + 2, 0, GLASS); put(2, F + 2, 0, GLASS); put(0, F + 2, -2, GLASS);

    // Pointed roof: two steps per layer, overhanging one block all round;
    // the front and back gables are filled with planks.
    for (let k = 0; k <= 2; k++) {
      const y = F + 4 + k;
      for (let v = -3; v <= 3; v++) {
        for (const u of [3 - k, 2 - k, -(3 - k), -(2 - k)]) put(u, y, v, LOG);
      }
      for (let u = -(1 - k); u <= 1 - k; u++) { put(u, y, 2, PLANK); put(u, y, -2, PLANK); }
    }
    for (let v = -3; v <= 3; v++) put(0, F + 7, v, LOG); // ridge

    // Inside: a bed with its head against the back wall, and a chest.
    {
      const [hx, hz] = at(-1, -1), [fx, fz] = at(-1, 0);
      const d = V.BED_DIRS.findIndex(([dx, dz]) => dx === hx - fx && dz === hz - fz);
      put(-1, F + 1, 0, V.bedId(d, false));
      put(-1, F + 1, -1, V.bedId(d, true));
    }
    put(1, F + 1, -1, V.CHEST_ID);

    // A couple of torches on the ground outside the door, one at the back.
    for (const [u, v] of [[-2, 4], [2, 4], [3, -4]]) {
      const [wx, wz] = at(u, v);
      for (let y = F + 1; y >= F - 3; y--) {
        if (this.world.isSolidAt(wx, y - 1, wz) && !want.has(`${wx},${y - 1},${wz}`)) {
          if (this.world.getBlock(wx, y, wz) === 0 || this.world.getBlock(wx, y, wz) === 7) put(u, y, v, TORCH_ID);
          break;
        }
      }
    }

    const edits = [];
    for (const e of want.values()) if (this.world.getBlock(e[0], e[1], e[2]) !== e[3]) edits.push(e);
    this.placeBlocks(edits);

    // The chest: some of cooked meat, wool and coal (always at least one).
    const [cx, cz] = at(1, -1);
    const key = `${cx},${F + 1},${cz}`;
    const slots = new Array(V.CHEST_SLOTS).fill(null);
    const loot = [];
    if (rand() < 0.75) loot.push({ id: rand() < 0.5 ? 34 : 38, count: 2 + Math.floor(rand() * 5) });
    if (rand() < 0.6) loot.push({ id: 21, count: 2 + Math.floor(rand() * 5) });
    if (rand() < 0.7) loot.push({ id: 31, count: 3 + Math.floor(rand() * 8) });
    if (!loot.length) loot.push({ id: 38, count: 3 });
    const free = Array.from({ length: V.CHEST_SLOTS }, (_, i) => i);
    for (const st of loot) slots[free.splice(Math.floor(rand() * free.length), 1)[0]] = st;
    if (!this.state.chests) this.state.chests = {};
    this.state.chests[key] = { slots };
    this.net.broadcast({ t: 'chest', key, slots });
  }

  // A chest of Goose Eggs buried 6 blocks down near each far corner, under a
  // gravel X on dry land. Returns where they are.
  buryGooseChests() {
    const R = 1560;
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]]; // NW, NE, SE, SW
    const out = [];
    corners.forEach(([sx, sz], kind) => {
      const spot = this.findDryLand(sx * R, sz * R);
      const cy = spot.h - 6;
      const edits = [[spot.x, cy, spot.z, V.CHEST_ID]];
      for (const [dx, dz] of [[0, 0], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
        const gx = spot.x + dx, gz = spot.z + dz;
        if (this.world.isSolidAt(gx, spot.h, gz)) edits.push([gx, spot.h, gz, V.GRAVEL_ID]);
      }
      this.placeBlocks(edits);
      const key = `${spot.x},${cy},${spot.z}`;
      const slots = new Array(V.CHEST_SLOTS).fill(null);
      slots[13] = { id: V.GOOSE_EGG_IDS[kind], count: 4 };
      if (!this.state.chests) this.state.chests = {};
      this.state.chests[key] = { slots };
      this.net.broadcast({ t: 'chest', key, slots });
      out.push({ x: spot.x, y: cy, z: spot.z });
    });
    return out;
  }

  // Dry land as near to (x, z) as there is: the far corners are often open
  // sea, so it walks in from there toward the middle of the world, looking
  // around each step for a column of land above the sea.
  findDryLand(x, z) {
    const T = this.world.terrain;
    const lo = WORLD_MIN_BOUND + 8, hi = WORLD_MAX_BOUND - 8;
    const dist = Math.hypot(x, z) || 1, ux = -x / dist, uz = -z / dist;
    for (let t = 0; t < dist; t += 12) {
      const cx = x + ux * t, cz = z + uz * t;
      for (let r = 0; r <= 24; r += 6) {
        const n = r ? 8 : 1;
        for (let k = 0; k < n; k++) {
          const a = (k / n) * Math.PI * 2;
          const bx = Math.max(lo, Math.min(hi, Math.round(cx + Math.cos(a) * r)));
          const bz = Math.max(lo, Math.min(hi, Math.round(cz + Math.sin(a) * r)));
          const h = T.getSurfaceHeight(bx, bz);
          if (h <= SEA_LEVEL + 1 || h - 6 < MIN_Y + 3) continue;
          const top = this.world.getBlock(bx, h, bz);
          if (!this.world.isSolidAt(bx, h, bz) || V.IS_WATER[this.world.getBlock(bx, h + 1, bz)] || top === 7 || top === V.BIRCH_LEAVES_ID) continue;
          return { x: bx, z: bz, h };
        }
      }
    }
    return { x: 0, z: 0, h: Math.max(SEA_LEVEL + 1, T.getSurfaceHeight(0, 0)) };
  }

  spawnWhoopsie() {
    const W = this.state.whoopsie;
    if (!W || this.whoopsie) return;
    const m = {
      id: this.nextId++, type: V.WHOOPSIE, unique: true,
      x: W.x, y: W.y, z: W.z, vx: 0, vy: 0, vz: 0, yaw: 0,
      hp: W.phase === 'angry' ? W.hp : V.WHOOPSIE_HP, hurtTimer: 0, alertTimer: 0, aiTimer: 1,
      attackCd: 0, wingCd: 3, peckAnim: 0, wingAnim: 0, talkTimer: 0,
      aggro: false, target: null, onGround: false
    };
    this.mobs.set(m.id, m);
    this.whoopsie = m;
  }

  whoopsieView() {
    const W = this.state.whoopsie, m = this.whoopsie;
    if (!W || !m) return { phase: null };
    return {
      phase: W.phase, id: m.id, hp: m.hp, max: (W.phase === 'angry' && W.max) || V.WHOOPSIE_HP, round: W.round || 1, egg: W.egg, told: !!W.told, eaten: W.eaten.slice(),
      goose: W.goose.map(g => [g.x, g.y, g.z]),
      two: W.two ? {
        told: W.two.told, eaten: W.two.eaten.slice(), done: W.two.done,
        sites: W.two.sites.map(s => [s.x, V.PILLAR_TOP + 1, s.z, s.guards.filter(g => !g.down).length, s.up ? 1 : 0])
      } : null
    };
  }

  broadcastWhoopsie() {
    this.net.broadcast({ t: 'whoopsie', ...this.whoopsieView() });
  }

  updateWhoopsie(m, dt, players) {
    const W = this.state.whoopsie;
    // Nobody anywhere near: it waits where it is.
    if (!players.some(p => Math.hypot(p.s.x - m.x, p.s.z - m.z) < 128)) return;
    for (const k of ['hurtTimer', 'alertTimer', 'attackCd', 'wingCd', 'peckAnim', 'wingAnim', 'talkTimer']) {
      if (m[k] > 0) m[k] -= dt;
    }
    m.aiTimer -= dt;
    const faceTo = (x, z, rate) => {
      const want = Math.atan2(-(x - m.x), -(z - m.z));
      const diff = Math.atan2(Math.sin(want - m.yaw), Math.cos(want - m.yaw));
      m.yaw += diff * Math.min(1, dt * rate);
    };
    const homeDist = Math.hypot(W.home.x - m.x, W.home.z - m.z);
    let moveSpd = 0;
    if (W.phase === 'talk') { // stands and lectures whoever is nearest
      m.talkTimer = 1;
      let best = Infinity;
      for (const p of players) {
        const d = Math.hypot(p.s.x - m.x, p.s.z - m.z);
        if (d < best) { best = d; m.talkTo = { x: p.s.x, z: p.s.z }; }
      }
    }

    if (W.phase === 'angry') {
      let target = null, best = Infinity;
      for (const p of players) {
        if (!this.canBeTargeted(p) || Math.abs(p.s.y - m.y) > 16) continue;
        const d = Math.hypot(p.s.x - m.x, p.s.z - m.z);
        if (d < V.WHOOPSIE_RANGE && d < best) { best = d; target = p; }
      }
      if (!m.aggro && target) m.alertTimer = 0.9;
      m.aggro = !!target;
      if (target) {
        faceTo(target.s.x, target.s.z, 6);
        moveSpd = best > 4 ? 4.4 : 0;
        // Peck: a quick jab with the beak at whoever is right in front.
        if (best < 6 && Math.abs(target.s.y - m.y) < 5 && !(m.attackCd > 0)) {
          m.attackCd = 2;
          m.peckAnim = 0.35;
          const len = best || 1;
          this.net.send(target.ws, { t: 'hurt', amount: V.WHOOPSIE_PECK_DAMAGE, cause: V.WHOOPSIE, wb: W.egg ?? 3,
            kx: r2((target.s.x - m.x) / len), kz: r2((target.s.z - m.z) / len) });
        }
        // Wing attack: it beats its huge wings and blasts everyone around it away.
        const close = players.filter(p => this.canBeTargeted(p) && Math.abs(p.s.y - m.y) < 6 &&
          Math.hypot(p.s.x - m.x, p.s.z - m.z) < V.WHOOPSIE_WING_RADIUS);
        // Never right on top of a peck: just after a hit you can't be hit again.
        if (!(m.wingCd > 0) && !(m.attackCd > 1) && close.length) {
          m.wingCd = 4.5;
          m.attackCd = Math.max(m.attackCd, 1.2);
          m.wingAnim = 0.7;
          for (const p of close) {
            const dx = p.s.x - m.x, dz = p.s.z - m.z, len = Math.hypot(dx, dz) || 1;
            this.net.send(p.ws, { t: 'hurt', amount: V.WHOOPSIE_WING_DAMAGE, cause: V.WHOOPSIE, wb: W.egg ?? 3,
              kx: r2(dx / len * 2.4), kz: r2(dz / len * 2.4), up: 6 });
          }
        }
      } else if (homeDist > 6) {
        faceTo(W.home.x, W.home.z, 4);
        moveSpd = 2.5;
      }
    } else {
      m.aggro = false;
      if (m.talkTimer > 0) {
        if (m.talkTo) faceTo(m.talkTo.x, m.talkTo.z, 5); // stands still and looks at whoever is talking to it
      } else if (m.aiTimer <= 0 || m.blocked) {
        m.aiTimer = 2 + rand() * 3;
        m.resting = !m.blocked && rand() < 0.5;
        // It strolls about, but never far from where it hatched.
        m.yaw = homeDist > 16 ? Math.atan2(-(W.home.x - m.x), -(W.home.z - m.z)) + (rand() - 0.5) * 0.6
          : m.blocked ? m.yaw + Math.PI * (0.5 + rand()) : rand() * Math.PI * 2;
      }
      if (!(m.talkTimer > 0) && !m.resting) moveSpd = 1.6;
    }

    m.vx = m.vx * 0.85 + (-Math.sin(m.yaw) * moveSpd) * 0.15;
    m.vz = m.vz * 0.85 + (-Math.cos(m.yaw) * moveSpd) * 0.15;
    // Its feet are 3 blocks wide, so it bumps into hills and walls with all of them.
    V.moveMob(m, dt, (x, y, z) => this.birdSolid(x, y, z),
      (x, y, z) => V.IS_WATER[this.world.getBlock(x, y, z)] === 1);
    W.x = r2(m.x); W.y = r2(m.y); W.z = r2(m.z);
    W.hp = m.hp;
    this.whoopsieSaveTimer -= dt;
    if (this.whoopsieSaveTimer <= 0) { this.whoopsieSaveTimer = 10; this.dirty = true; }
  }

  // Damage only counts while it is furious, and never takes it below 1:
  // at 1 health it calms down. Returns false if the hit did nothing.
  hurtWhoopsie(m, dmg, byName) {
    const W = this.state.whoopsie;
    if (!W || W.phase !== 'angry') return false;
    m.hp = Math.max(1, m.hp - Math.max(0, dmg));
    m.hurtTimer = 0.3;
    W.hp = m.hp;
    if (m.hp <= 1) this.calmWhoopsie(byName);
    else this.net.broadcast({ t: 'wbHp', hp: m.hp });
    return true;
  }

  calmWhoopsie(byName) {
    const W = this.state.whoopsie, m = this.whoopsie;
    if (W.round === 2) { this.calmSecondRound(byName); return; }
    const left = 4 - W.eaten.length;
    W.phase = left > 0 ? 'calm' : 'calmed';
    m.aggro = false;
    m.talkTimer = 4;
    this.dirty = true;
    this.net.broadcast({ t: 'sparkle', ...this.birdMiddle(m), big: true });
    this.net.broadcast({ t: 'chat', system: true,
      text: `🕊 ${byName ? byName + ' calmed' : 'Someone calmed'} the Whoopsie_Bird down! It blinks: ` + (left > 0
        ? `"Whoopsie! Sorry about that. I forgive you. Just promise you will NOT eat the other ${left > 1 ? left + ' kinds' : 'kind'}." ` +
          `(${W.eaten.length}/4 kinds eaten. You know what you have to do.)`
        : '"Whoopsie! Sorry about that. I get a bit cranky when people eat eggs in front of me." Its Blessing trades are open now. And it has written a SECOND book...') });
    this.openSecondRound();
    this.broadcastWhoopsie();
  }

  enrageWhoopsie(byName, kind) {
    const W = this.state.whoopsie, m = this.whoopsie;
    W.phase = 'angry';
    W.egg = kind;
    m.hp = W.hp = W.max = W.round === 2
      ? V.WHOOPSIE_ROUND2_HP[Math.max(0, Math.min(3, W.two.eaten.length - 1))]
      : V.WHOOPSIE_ROUND_HP[Math.max(0, Math.min(3, W.eaten.length - 1))];
    m.wingCd = 2;
    m.talkTimer = 0;
    this.dirty = true;
    this.net.broadcast({ t: 'sparkle', ...this.birdMiddle(m), big: true, angry: true });
    this.net.broadcast({ t: 'chat', system: true,
      text: (W.round === 2 ? '🥚 The Whoopsie_Bird has said what it had to say.' : `🥚 ${byName} ate a Goose Egg (${W.eaten.length}/4 kinds).`) + ` 😡 The Whoopsie_Bird turns bright red and its wings grow HUGE! ` +
        `${EGG_OUTRAGE[kind]} It attacks! Beat it down to calm it.` });
    this.broadcastWhoopsie();
  }

  // A player opened the bird's trade menu: it stops and looks at them.
  onWhoopsieTalk(p) {
    const m = this.whoopsie;
    if (!m || !p.s || Math.hypot(p.s.x - m.x, p.s.z - m.z) > 20) return;
    m.talkTimer = 10;
    m.talkTo = { x: p.s.x, z: p.s.z };
  }

  // "What do we do with these eggs?" The bird has no idea.
  onAskEggs(p) {
    const W = this.state.whoopsie;
    if (W && W.phase === 'calmed' && W.two && !W.two.told) { this.askSecondEggs(p); return; }
    if (!W || W.phase !== 'calm' || W.told) return;
    W.told = true;
    this.dirty = true;
    this.net.broadcast({ t: 'chat', system: true,
      text: `🐦 ${p.name} showed the Whoopsie_Bird the Goose Eggs. It tilts its head: "Eggs? What eggs? I've never seen ` +
        'those in my life. Hmm... have you tried eating them?"' });
    this.broadcastWhoopsie();
  }

  // Someone ate a Goose Egg (kinds 0-3, or 4-7 in the second round). Each new
  // kind sets off a fight.
  onAteGoose(p, kind) {
    const W = this.state.whoopsie;
    if (!W || !Number.isInteger(kind) || kind < 0 || kind > 7) return;
    const second = kind > 3, R = second ? W.two : W;
    if (!R || W.phase !== (second ? 'calmed' : 'calm') || !R.told || R.eaten.includes(kind)) return;
    // Only at the bird, with everyone online there (the browser checks first;
    // this stops an out-of-date page starting a fight from far away).
    const m = this.whoopsie;
    const away = this.net.players().filter(q => !m || !q.s || Math.hypot(q.s.x - m.x, q.s.z - m.z) > V.GOOSE_EAT_RANGE + 2);
    if (away.length) {
      if (p.ws) this.net.send(p.ws, { t: 'toast', text: `The Whoopsie_Bird didn't see that. Everyone has to be here with it. Still missing: ${away.map(q => q.name).join(', ')}.` });
      return;
    }
    R.eaten.push(kind);
    this.dirty = true;
    if (second) this.startTalk(p.name, kind);
    else this.enrageWhoopsie(p.name, kind);
  }

  // ---- The second round -------------------------------------------------------
  // Once the first four eggs have been fought over, pick the four spots at the
  // edges of the world and post the guards.
  openSecondRound() {
    const W = this.state.whoopsie;
    if (!W) return;
    if (!W.two) {
      if (W.phase !== 'calmed' || W.eaten.length < 4) return;
      const sites = [[0, -1], [1, 0], [0, 1], [-1, 0]].map(([sx, sz]) => { // N, E, S, W
        const { x, z, h } = this.findEdgeLand(sx, sz);
        const guards = [];
        for (let k = 0; k < V.EDGE_GUARDS; k++) guards.push({ ...this.edgeGuardSpot(x, z, (k / V.EDGE_GUARDS) * Math.PI * 2 + 0.5), down: false });
        return { x, z, h, guards, next: null, up: false };
      });
      W.two = { sites, told: false, eaten: [], done: false };
      this.dirty = true;
    }
    W.two.sites.forEach((site, i) => site.guards.forEach((g, k) => {
      if (g.down || [...this.mobs.values()].some(m => m.edge && m.edge[0] === i && m.edge[1] === k)) return;
      const m = {
        id: this.nextId++, type: V.STICKPOWMAN, boss: true, edge: [i, k],
        x: g.x + 0.5, y: g.y, z: g.z + 0.5, vx: 0, vy: 0, vz: 0, yaw: k * 2.1,
        hp: V.STICKPOWMAN_HP, hurtTimer: 0, alertTimer: 0, volleyCd: V.STICKPOWMAN_VOLLEY * (1 + k / 3), // not all at once
        aggro: false, target: null, onGround: true
      };
      this.mobs.set(m.id, m);
    }));
  }

  // Dry, fairly level land nobody has built on, as near as possible to the
  // middle of an edge of the world, and low enough for a very tall pillar.
  findEdgeLand(sx, sz) {
    const T = this.world.terrain, R = V.EDGE_DISTANCE;
    const untouched = (x, z) => {
      const cx = Math.floor(x / CHUNK_SIZE), cz = Math.floor(z / CHUNK_SIZE);
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (this.world.modsByChunk.has(`${cx + dx},${cz + dz}`)) return false;
      return true;
    };
    for (let d = 0; d <= 640; d += 16) {
      for (const side of d ? [d, -d] : [0]) {
        for (let r = R; r >= R - 60; r -= 20) {
          const x = sx * r + sz * side, z = sz * r + sx * side;
          const h = T.getSurfaceHeight(x, z);
          if (h <= SEA_LEVEL + 1 || h > 34 || !untouched(x, z) || T.skyRocksNear(x, z, 40).length) continue;
          let level = true;
          for (let k = 0; k < 8 && level; k++) {
            const a = k * Math.PI / 4, n = T.getSurfaceHeight(Math.round(x + Math.cos(a) * 9), Math.round(z + Math.sin(a) * 9));
            level = n > SEA_LEVEL && Math.abs(n - h) <= 6;
          }
          if (level) return { x, z, h };
        }
      }
    }
    return this.findDryLand(sx * R, sz * R);
  }

  // Open ground about 8 blocks from (x, z), as near to direction `angle` as can
  // be, and with a clear view of the middle if there is such a spot.
  edgeGuardSpot(x, z, angle) {
    const T = this.world.terrain, midY = T.getSurfaceHeight(x, z) + 2.4;
    for (const mustSee of [true, false]) {
      for (const turn of [0, 0.2, -0.2, 0.4, -0.4, 0.6, -0.6, 0.8, -0.8]) {
        for (const r of [8, 10, 7, 12]) {
          const gx = Math.round(x + Math.cos(angle + turn) * r), gz = Math.round(z + Math.sin(angle + turn) * r);
          const y = T.getSurfaceHeight(gx, gz);
          if (y <= SEA_LEVEL || !EDGE_GROUND.has(this.world.getBlock(gx, y, gz))) continue;
          if ([1, 2, 3, 4].some(dy => this.world.getBlock(gx, y + dy, gz) !== 0)) continue;
          if (mustSee && !this.lineClear(gx + 0.5, y + 3.4, gz + 0.5, x + 0.5, midY, z + 0.5)) continue;
          return { x: gx, y: y + 1, z: gz };
        }
      }
    }
    const gx = Math.round(x + Math.cos(angle) * 8), gz = Math.round(z + Math.sin(angle) * 8);
    return { x: gx, y: Math.max(SEA_LEVEL, this.world.terrain.getSurfaceHeight(gx, gz)) + 1, z: gz };
  }

  // One of the three at an edge is beaten. The last one wakes the pillar.
  edgeGuardDown(m, byName) {
    const [i, k] = m.edge, W = this.state.whoopsie, site = W.two.sites[i];
    site.guards[k].down = true;
    const left = site.guards.filter(g => !g.down).length;
    if (!left && site.next === null) site.next = site.h - 3;
    this.dirty = true;
    this.net.broadcast({ t: 'chat', system: true,
      text: `⚔ A StickPowMan at the edge of the world was defeated${byName ? ' by ' + byName : ''}! ` + (left
        ? `${left} more ${left > 1 ? 'are' : 'is'} still spinning.`
        : 'That was the last one here. The ground rumbles... stand back from the middle!') });
    this.broadcastWhoopsie();
  }

  // Glass pillars growing out of the ground, a layer at a time. They wait for
  // anyone standing in the way.
  updatePillars(dt, players) {
    const W = this.state.whoopsie;
    if (!W || !W.two) return;
    this.pillarTimer -= dt;
    if (this.pillarTimer > 0) return;
    this.pillarTimer = PILLAR_LAYER_SECONDS;
    W.two.sites.forEach((s, i) => {
      if (s.up || s.next === null) return;
      const inWay = players.filter(p => Math.abs(p.s.x - s.x - 0.5) < 1.9 && Math.abs(p.s.z - s.z - 0.5) < 1.9 &&
        p.s.y < s.next + 1.1 && p.s.y + 1.9 > s.next);
      if (inWay.length) {
        this.pillarTimer = 1.5;
        for (const p of inWay) this.net.send(p.ws, { t: 'toast', text: 'Something is trying to grow right where you are. Move over!' });
        return;
      }
      if (s.next <= V.PILLAR_TOP) {
        const layer = [];
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) layer.push([s.x + dx, s.next, s.z + dz, 10]);
        s.next++;
        this.placeBlocks(layer);
        return;
      }
      s.up = true;
      const y = V.PILLAR_TOP + 1, key = `${s.x},${y},${s.z}`;
      const slots = new Array(V.CHEST_SLOTS).fill(null);
      slots[13] = { id: V.GOOSE2_EGG_IDS[i], count: 4 };
      if (!this.state.chests) this.state.chests = {};
      this.state.chests[key] = { slots };
      this.placeBlocks([[s.x, y, s.z, V.CHEST_ID]]);
      this.net.broadcast({ t: 'chest', key, slots });
      this.net.broadcast({ t: 'sparkle', x: s.x + 0.5, y: y + 1, z: s.z + 0.5, big: true });
      this.net.broadcast({ t: 'chat', system: true, text: '🗼 A pillar of glass has grown right up into the sky! There is a chest at the very top.' });
      this.broadcastWhoopsie();
    });
  }

  askSecondEggs(p) {
    this.state.whoopsie.two.told = true;
    this.dirty = true;
    this.net.broadcast({ t: 'chat', system: true,
      text: `🐦 ${p.name} showed the Whoopsie_Bird the new Goose Eggs. It goes very quiet: "Those are my COUSINS. Where did you... ` +
        'No. No no no. We have been through this. Do NOT eat them. If you do, you and I are going to have a very long TALK."' });
    this.broadcastWhoopsie();
  }

  // A second-round egg was eaten. No fight yet: first it has things to say.
  startTalk(byName, kind) {
    const W = this.state.whoopsie, m = this.whoopsie;
    W.phase = 'talk';
    W.round = 2;
    W.egg = kind;
    W.talker = byName;
    this.talkDone.clear();
    this.talkWait = 0;
    this.dirty = true;
    this.net.broadcast({ t: 'sparkle', ...this.birdMiddle(m), big: true, angry: true });
    this.net.broadcast({ t: 'chat', system: true,
      text: `🥚 ${byName} ate a Goose Egg (${W.two.eaten.length}/4 new kinds). The Whoopsie_Bird would like a word with ALL of you.` });
    this.broadcastWhoopsie();
  }

  onTalkDone(p) {
    const W = this.state.whoopsie;
    if (!W || W.phase !== 'talk' || !p.s) return;
    this.talkDone.add(p.name);
  }

  // The fight starts when everyone near the bird has heard it out.
  updateTalk(dt) {
    const W = this.state.whoopsie, m = this.whoopsie;
    if (!W || W.phase !== 'talk' || !m || !this.talkDone.size) return;
    this.talkWait += dt;
    const waiting = this.net.players().filter(p => p.s && !this.talkDone.has(p.name) && Math.hypot(p.s.x - m.x, p.s.z - m.z) < V.TALK_RANGE);
    if (waiting.length && this.talkWait < TALK_PATIENCE) {
      const names = waiting.map(p => p.name), key = names.join();
      if (key !== this.talkKey) { this.talkKey = key; this.net.broadcast({ t: 'talkWait', names }); }
      return;
    }
    this.talkKey = null;
    this.talkDone.clear();
    this.enrageWhoopsie(W.talker || 'Somebody', W.egg);
  }

  calmSecondRound(byName) {
    const W = this.state.whoopsie, m = this.whoopsie, R = W.two;
    const left = 4 - R.eaten.length;
    W.phase = 'calmed';
    W.round = 1;
    if (left <= 0) R.done = true;
    m.aggro = false;
    m.talkTimer = 4;
    this.dirty = true;
    this.net.broadcast({ t: 'sparkle', ...this.birdMiddle(m), big: true });
    this.net.broadcast({ t: 'chat', system: true,
      text: `🕊 ${byName ? byName + ' calmed' : 'Someone calmed'} the Whoopsie_Bird down! It sits with a thump: ` + (left > 0
        ? `"Phew. That was a long one. I feel much better. Let us never speak of it again." (${R.eaten.length}/4 new kinds eaten.)`
        : '"Whoopsie. I did it AGAIN, didn\'t I? Right. You have earned the GOOD blessings." Five new Blessings are open now!') });
    this.broadcastWhoopsie();
  }

  // ---- StickPowMan ------------------------------------------------------------
  // The turret on top of the sky fortress. It never moves; it spins, and
  // every second it sends a fan of arrows at each player near enough to see.
  // Once beaten it is gone for good (the world remembers).
  spawnStickPowMan() {
    if (this.state.stickPowManDefeated) return;
    const F = V.SKY_FORTRESS;
    const m = {
      id: this.nextId++, type: V.STICKPOWMAN, boss: true,
      x: F.x + 0.5, y: F.top + 1, z: F.z + 0.5, vx: 0, vy: 0, vz: 0, yaw: 0,
      hp: V.STICKPOWMAN_HP, hurtTimer: 0, alertTimer: 0, volleyCd: V.STICKPOWMAN_VOLLEY,
      aggro: false, target: null, onGround: true
    };
    this.mobs.set(m.id, m);
  }

  // A StickPowMan guarding each buried Goose Egg chest: standing on the
  // surface a few blocks from the gravel X, it fights exactly like the one
  // on the sky fortress, but drops Magic Beans instead of Biscuits. A guard
  // that is beaten stays beaten (W.goose[i].guardDown).
  spawnGooseGuards() {
    const W = this.state.whoopsie;
    if (!W || !Array.isArray(W.goose)) return;
    W.goose.forEach((g, i) => {
      if (g.guardDown) return;
      if ([...this.mobs.values()].some(m => m.guard === i + 1)) return;
      if (!g.guard) { g.guard = this.guardSpotNear(g.x, g.z); this.dirty = true; }
      const m = {
        id: this.nextId++, type: V.STICKPOWMAN, boss: true, guard: i + 1,
        x: g.guard.x + 0.5, y: g.guard.y, z: g.guard.z + 0.5, vx: 0, vy: 0, vz: 0, yaw: 0,
        hp: V.STICKPOWMAN_HP, hurtTimer: 0, alertTimer: 0, volleyCd: V.STICKPOWMAN_VOLLEY,
        aggro: false, target: null, onGround: true
      };
      this.mobs.set(m.id, m);
    });
  }

  // Open ground (not a treetop or water) about 7 blocks from (x, z), with
  // room above for StickPowMan's 3-block body. Returns where its feet go.
  guardSpotNear(x, z) {
    const lo = WORLD_MIN_BOUND + 4, hi = WORLD_MAX_BOUND - 4;
    for (const r of [7, 9, 5, 11, 13]) {
      for (let k = 0; k < 16; k++) {
        const a = (k / 16) * Math.PI * 2 + 0.4;
        const gx = Math.max(lo, Math.min(hi, Math.round(x + Math.cos(a) * r)));
        const gz = Math.max(lo, Math.min(hi, Math.round(z + Math.sin(a) * r)));
        let y = MAX_Y - 2;
        while (y > MIN_Y + 2 && !this.world.isSolidAt(gx, y, gz) && !V.IS_WATER[this.world.getBlock(gx, y, gz)]) y--;
        const top = this.world.getBlock(gx, y, gz);
        if (!GUARD_GROUND.has(top) || y <= SEA_LEVEL) continue;
        if ([1, 2, 3, 4].some(dy => this.world.getBlock(gx, y + dy, gz) !== 0)) continue;
        return { x: gx, y: y + 1, z: gz };
      }
    }
    return { x, y: Math.max(SEA_LEVEL + 1, this.world.terrain.getSurfaceHeight(x, z)) + 1, z };
  }

  updateStickPowMan(m, dt, players) {
    if (m.hurtTimer > 0) m.hurtTimer -= dt;
    m.yaw = (m.yaw + BOSS_SPIN * dt) % (Math.PI * 2);
    const eyeY = m.y + 2.4;
    const targets = players.filter(p => this.canBeTargeted(p) &&
      Math.hypot(p.s.x - m.x, p.s.z - m.z) < V.STICKPOWMAN_RANGE && Math.abs(p.s.y - m.y) < 32 &&
      this.lineClear(m.x, eyeY, m.z, p.s.x, p.s.y + 1.4, p.s.z));
    m.aggro = targets.length > 0;
    if (!m.aggro) { m.volleyCd = Math.min(m.volleyCd, 0.5); return; }
    m.volleyCd -= dt;
    if (m.volleyCd > 0) return;
    m.volleyCd = V.STICKPOWMAN_VOLLEY;
    for (const p of targets) {
      for (let k = 0; k < V.STICKPOWMAN_ARROWS; k++) {
        // Each arrow leaves from a different stick of the spinning body.
        const a = m.yaw + k * (Math.PI * 2 / V.STICKPOWMAN_ARROWS);
        const x = m.x + Math.cos(a) * 0.8, z = m.z + Math.sin(a) * 0.8, y = eyeY - 0.3 * k;
        const v = V.aimArrow(x, y, z, p.s.x, p.s.y + 1.1, p.s.z, BOSS_ARROW_SPEED, BOSS_AIM_ERROR);
        this.addArrow({ x, y, z, ...v, dmg: V.STICKPOWMAN_ARROW_DAMAGE, ownerMob: m.id, owner: null, boss: true });
      }
    }
  }

  // Nothing solid on the straight line between two points?
  lineClear(sx, sy, sz, ex, ey, ez) {
    const steps = Math.ceil(Math.hypot(ex - sx, ey - sy, ez - sz) / 0.15); // finer than a door is thick
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      if (this.world.blocksPoint(sx + (ex - sx) * t, sy + (ey - sy) * t, sz + (ez - sz) * t)) return false;
    }
    return true;
  }

  // Is (x, y, z) inside mob m's body?
  hitsMob(m, x, y, z) {
    if (m.unique) {
      const W = this.state.whoopsie;
      const tall = W.phase === 'angry' && W.eaten.length >= 4 ? V.WHOOPSIE_HEIGHT_BIG : V.WHOOPSIE_HEIGHT;
      return Math.abs(x - m.x) < V.WHOOPSIE_HALF && Math.abs(z - m.z) < V.WHOOPSIE_HALF && y > m.y - 0.05 && y < m.y + tall;
    }
    if (m.boss) return Math.abs(x - m.x) < 0.8 && Math.abs(z - m.z) < 0.8 && y > m.y - 0.05 && y < m.y + V.STICKPOWMAN_HEIGHT + 0.1;
    if (m.big) return Math.abs(x - m.x) < V.TROLL_HALF && Math.abs(z - m.z) < V.TROLL_HALF && y > m.y - 0.05 && y < m.y + V.TROLL_HEIGHT;
    return V.insideBody(x, y, z, m.x, m.y, m.z, !!HOSTILE_TYPES[m.type]);
  }

  // ---- players ------------------------------------------------------------
  activePlayers() {
    return this.net.players().filter(p => p.s);
  }

  canBeTargeted(p) {
    return p.s && !p.s.m && !p.s.d; // not creative, not dead
  }

  nearestPlayerDist(x, z, players) {
    let best = Infinity;
    for (const p of players) best = Math.min(best, Math.hypot(p.s.x - x, p.s.z - z));
    return best;
  }

  // ---- block edits from players --------------------------------------------
  onBlockEdit(x, y, z, id) {
    this.world.setBlock(x, y, z, id);
    this.flow.scheduleAround(x, y, z);
    const key = `${x},${y},${z}`;
    if (id !== FURNACE_ID && this.state.furnaces[key]) {
      delete this.state.furnaces[key]; // the breaker's client spilled the contents
    }
    if (id !== V.CHEST_ID && this.state.chests && this.state.chests[key]) {
      delete this.state.chests[key];
    }
    // A broken sign takes its writing with it, and a new one starts out blank.
    if (this.state.signs && this.state.signs[key]) delete this.state.signs[key];
    if (id === V.INCUBATOR_EGG_ID) { if (!(key in this.state.incubators)) this.state.incubators[key] = 0; }
    else delete this.state.incubators[key];
  }

  // ---- mobs -----------------------------------------------------------------
  // Land mobs only: returns null (and adds nothing) if (x, z) is water.
  createMob(type, x, z, atY = null) {
    const bx = Math.floor(x), bz = Math.floor(z);
    const y = atY !== null ? atY : V.landSpawnY((gx, gy, gz) => this.world.getBlock(gx, gy, gz), x, z,
      this.world.terrain.getSurfaceHeight(bx, bz) + 1);
    if (y === null) return null;
    const m = {
      id: this.nextId++,
      type, x, y, z,
      vx: 0, vy: 0, vz: 0,
      yaw: rand() * Math.PI * 2,
      hp: V.MOB_HP[type],
      hurtTimer: 0, aiTimer: rand() * 2, alertTimer: 0, attackCd: 0, shootCd: 1 + rand(),
      aggro: false, target: null, onGround: false
    };
    if (type === 'troll') m.big = true;
    this.mobs.set(m.id, m);
    return m;
  }

  randomSpotNear(p, minR, maxR) {
    const a = rand() * Math.PI * 2;
    const r = minR + rand() * (maxR - minR);
    const lo = WORLD_MIN_BOUND + 6, hi = WORLD_MAX_BOUND - 6;
    return [
      Math.max(lo, Math.min(hi, p.s.x + Math.cos(a) * r)),
      Math.max(lo, Math.min(hi, p.s.z + Math.sin(a) * r))
    ];
  }

  // Keeps animals around every player, adds hostiles at night and clears
  // them at dawn, and drops mobs nobody is near any more.
  updatePopulation(dt, players) {
    const night = V.isNightTime(this.state.timeOfDay);

    for (const m of Array.from(this.mobs.values())) {
      if (!m.boss && !m.unique && !m.saddled && !m.sled && this.nearestPlayerDist(m.x, m.z, players) > MOB_LEASH) this.mobs.delete(m.id);
    }

    for (const p of players) {
      let passive = 0, hostile = 0;
      for (const m of this.mobs.values()) {
        if (m.boss || m.unique || m.saddled || m.sled || Math.hypot(m.x - p.s.x, m.z - p.s.z) > MOB_SPAWN_MAX) continue;
        if (HOSTILE_TYPES[m.type]) hostile++;
        else passive++;
      }

      // A new arrival (under half the animals) fills in a few per beat; after
      // that, losses are topped up one at a time, slowly, out in the fog.
      const pt = (this.passiveTimers.get(p.name) || 0) - dt;
      this.passiveTimers.set(p.name, pt);
      const filling = passive < PASSIVE_PER_PLAYER / 2;
      if (filling || (passive < PASSIVE_PER_PLAYER && pt <= 0)) {
        if (!filling) this.passiveTimers.set(p.name, V.PASSIVE_RESPAWN_INTERVAL);
        for (let i = 0; i < 4 && passive < PASSIVE_PER_PLAYER; i++) {
          const [x, z] = this.randomSpotNear(p, V.MOB_RESPAWN_MIN, MOB_SPAWN_MAX);
          if (this.nearestPlayerDist(x, z, players) < V.MOB_RESPAWN_MIN) continue;
          if (this.createMob(PASSIVE_TYPES[(this.nextId) % PASSIVE_TYPES.length], x, z)) {
            passive++;
            if (!filling) break;
          }
        }
      }

      // Hostiles spawn wherever the light level is 0: the surface at night,
      // unlit caves at any hour.
      if (hostile < NIGHT_HOSTILE_CAP) {
        const t = (this.hostileTimers.get(p.name) || 0) - dt;
        if (t > 0) {
          this.hostileTimers.set(p.name, t);
        } else {
          this.hostileTimers.set(p.name, HOSTILE_SPAWN_INTERVAL);
          const ring = V.hostileSpawnRing(this.getBlockFn, p.s.x, p.s.y, p.s.z);
          for (let tries = 0; tries < V.HOSTILE_SPAWN_TRIES; tries++) {
            const [x, z] = this.randomSpotNear(p, ring.min, ring.max);
            if (this.nearestPlayerDist(x, z, players) < ring.min) continue;
            const y = this.darkSpawnY(x, z, p.s.y, night, ring.range);
            if (y !== null && this.createMob(rand() < 0.6 ? 'zombie' : 'skeleton', x, z, y)) break;
          }
        }
      }
    }

    for (const p of players) this.spawnTroll(p, dt, players);

    // Daytime: hostiles out under the open sky poof, one by one over a few
    // seconds. Underground (or under a roof) they stay until killed.
    for (const m of Array.from(this.mobs.values())) {
      if (!HOSTILE_TYPES[m.type]) continue;
      if (night || !V.exposedToSky(this.getBlockFn, m.x, m.y, m.z)) { m.poofIn = undefined; continue; }
      if (m.poofIn === undefined) m.poofIn = rand() * DAWN_POOF_SPREAD;
      m.poofIn -= dt;
      if (m.poofIn <= 0) this.removeMob(m, 'poof', null);
    }
  }

  // The Cave Troll: looks for a dark spot in a very large room near a player
  // who is deep down, unless there is one about or they met one lately.
  spawnTroll(p, dt, players) {
    if (!this.trollTimers) this.trollTimers = new Map();
    const t = (this.trollTimers.get(p.name) || 0) - dt;
    this.trollTimers.set(p.name, t);
    if (t > 0 || p.s.y > V.TROLL_MAX_Y + 12 || !this.canBeTargeted(p)) return;
    this.trollTimers.set(p.name, HOSTILE_SPAWN_INTERVAL);
    for (const m of this.mobs.values()) if (m.big && Math.hypot(m.x - p.s.x, m.z - p.s.z) < MOB_LEASH) return;
    for (let tries = 0; tries < 12; tries++) {
      const [x, z] = this.randomSpotNear(p, 14, 40);
      if (this.nearestPlayerDist(x, z, players) < 14) continue;
      const bx = Math.floor(x), bz = Math.floor(z), top = Math.min(V.TROLL_MAX_Y, Math.floor(p.s.y) + 14);
      for (let y = Math.max(MIN_Y + 3, Math.floor(p.s.y) - 14); y <= top; y++) {
        if (!this.world.isSolidAt(bx, y - 1, bz) || !V.isHugeRoom(this.getBlockFn, bx, y, bz)) continue;
        if (!V.isDarkSpot(this.getBlockFn, this.emitFn, bx, y, bz, false, this.world.terrain.getSurfaceHeight(bx, bz))) continue;
        if (rand() >= V.TROLL_CHANCE) return; // not this time
        if (this.createMob('troll', bx + 0.5, bz + 0.5, y)) this.trollTimers.set(p.name, V.TROLL_REST);
        return;
      }
    }
  }

  get getBlockFn() {
    return this._getBlock || (this._getBlock = (x, y, z) => this.world.getBlock(x, y, z));
  }

  // Light from torches, lanterns and burning furnaces.
  get emitFn() {
    return this._emit || (this._emit = (x, y, z, id) => {
      if (id === FURNACE_ID) {
        const f = this.state.furnaces[`${x},${y},${z}`];
        return f && f.burn > 0 ? V.FURNACE_LIGHT : 0;
      }
      return V.EMIT[id];
    });
  }

  // Feet height for a hostile in column (x, z) near a player at height py,
  // or null if nowhere there is dark.
  darkSpawnY(x, z, py, night, range = 24) {
    const surf = this.world.terrain.getSurfaceHeight(Math.floor(x), Math.floor(z));
    return V.hostileSpawnY(this.getBlockFn, this.emitFn, x, z, py, range, night, surf);
  }

  // A skipped night: every hostile poofs within about a second.
  clearHostilesSoon() {
    for (const m of this.mobs.values()) if (HOSTILE_TYPES[m.type]) m.poofIn = rand() * 1.2;
  }

  mobCanSee(m, p) {
    return this.lineClear(m.x, m.y + (m.big ? 2.9 : 1.5), m.z, p.s.x, p.s.y + 1.5, p.s.z);
  }

  // ---- Doors ------------------------------------------------------------------
  // Zombies and skeletons chasing someone open closed doors in their way
  // (after rattling them for a moment) and walk to a door nearby when a wall
  // stops them. They leave it open behind them. Animals can't open doors, and
  // a closed door hides you from monsters that haven't noticed you yet.

  // What counts as solid for this mob. If a door was shut on it, it isn't
  // stuck: the door it is standing in doesn't hold it.
  mobSolid(m) {
    return (x, y, z) => {
      const id = this.world.getBlock(x, y, z);
      if (id === 0 || V.IS_WATER[id] || V.PASSABLE[id]) return false;
      return !(V.IS_DOOR[id] && x === Math.floor(m.x) && z === Math.floor(m.z) && y >= Math.floor(m.y));
    };
  }

  // Open (or shut) the door that has a half at (x, y, z), for everyone.
  setDoor(x, y, z, open) {
    const id = this.world.getBlock(x, y, z);
    const d = V.doorPart(id);
    if (!d) return;
    const list = [[x, y, z, V.doorId(d.dir, open, d.top)]];
    const oy = d.top ? y - 1 : y + 1;
    if (V.sameDoor(id, this.world.getBlock(x, oy, z))) list.push([x, oy, z, V.doorId(d.dir, open, !d.top)]);
    this.placeBlocks(list);
  }

  // The closed door this mob is walking into: [x, y, z], or null.
  doorAhead(m) {
    const fy = Math.floor(m.y + 0.05);
    const cells = [[Math.floor(m.x + Math.sign(m.vx) * 0.35), Math.floor(m.z)],
                   [Math.floor(m.x), Math.floor(m.z + Math.sign(m.vz) * 0.35)]];
    for (const [x, z] of cells) {
      if (x === Math.floor(m.x) && z === Math.floor(m.z)) continue;
      for (const y of [fy, fy + 1]) {
        const d = V.doorPart(this.world.getBlock(x, y, z));
        if (d && !d.open) return [x, y, z];
      }
    }
    return null;
  }

  // The way through the nearest door between this mob and its target, as two
  // points to walk to (in front of it, then past it), or null.
  findDoorWay(m, target) {
    const mx = Math.floor(m.x), my = Math.floor(m.y + 0.05), mz = Math.floor(m.z);
    let best = null, bestD = Infinity;
    for (let x = mx - DOOR_SEEK; x <= mx + DOOR_SEEK; x++) {
      for (let z = mz - DOOR_SEEK; z <= mz + DOOR_SEEK; z++) {
        for (let y = my - 1; y <= my + 1; y++) {
          const d = V.doorPart(this.world.getBlock(x, y, z));
          if (!d || d.top) continue;
          const [nx, nz] = V.BED_DIRS[d.dir];
          const cx = x + 0.5, cz = z + 0.5;
          const side = (m.x - cx) * nx + (m.z - cz) * nz;
          const theirs = (target.s.x - cx) * nx + (target.s.z - cz) * nz;
          if (side * theirs >= 0) continue; // it doesn't lead towards them
          const s = Math.sign(side);
          const dist = Math.hypot(cx - m.x, cz - m.z) + Math.hypot(cx - target.s.x, cz - target.s.z);
          if (dist >= bestD) continue;
          bestD = dist;
          best = [[cx + nx * s, cz + nz * s], [cx - nx * s * 1.2, cz - nz * s * 1.2]];
        }
      }
    }
    return best;
  }

  // Keeps m.doorWay (points still to walk to) and opens doors. `chasing` is
  // whether the mob is walking towards its target.
  updateDoorUse(m, dt, target, chasing) {
    if (m.doorCd > 0) m.doorCd -= dt;
    if (!target) { m.doorWay = null; m.doorWait = 0; return; }
    if (m.doorWay) {
      m.doorTime -= dt;
      const [wx, wz] = m.doorWay[0];
      if (Math.hypot(wx - m.x, wz - m.z) < 0.3) m.doorWay.shift();
      if (!m.doorWay.length || m.doorTime <= 0) m.doorWay = null;
    }
    // A skeleton happy with its distance, but with walls between you and it,
    // comes in through the door for a clear shot.
    if (!chasing && !m.doorWay && !(m.doorCd > 0) && !this.mobCanSee(m, target)) this.seekDoor(m, target);
    if (!m.blocked || !(chasing || m.doorWay)) { m.doorWait = 0; return; }
    const door = this.doorAhead(m);
    if (door) {
      m.doorWait = (m.doorWait || 0) + dt;
      if (m.doorWait >= DOOR_OPEN_SECONDS) {
        m.doorWait = 0;
        this.setDoor(...door, true);
      }
      return;
    }
    m.doorWait = 0;
    if (!m.doorWay && !(m.doorCd > 0)) this.seekDoor(m, target);
  }

  seekDoor(m, target) {
    m.doorWay = this.findDoorWay(m, target);
    m.doorTime = 6;
    m.doorCd = m.doorWay ? 8 : 1.5; // don't look again straight away
  }

  updateMob(m, dt, players) {
    if (m.hurtTimer > 0) m.hurtTimer -= dt;
    if (m.alertTimer > 0) m.alertTimer -= dt;
    if (m.attackCd > 0) m.attackCd -= dt;
    m.aiTimer -= dt;
    if (m.type === 'pig' && this.updatePig(m, dt, players)) return;

    // Aggro: notice the nearest player who comes too close (and is in sight),
    // then keep chasing them until they get well away.
    let target = null;
    if (HOSTILE_TYPES[m.type]) {
      if (m.aggro) {
        target = players.find(p => p.name === m.target && this.canBeTargeted(p)) || null;
        if (!target || Math.hypot(target.s.x - m.x, target.s.z - m.z) > AGGRO_LOSE) target = null;
        if (!target) {
          m.aggro = false;
          m.target = null;
        }
      } else {
        let best = Infinity;
        for (const p of players) {
          if (!this.canBeTargeted(p)) continue;
          const d = Math.hypot(p.s.x - m.x, p.s.z - m.z);
          const detect = p.s.c ? AGGRO_RADIUS_SNEAK : AGGRO_RADIUS;
          if (d < detect && d < best && Math.abs(p.s.y - m.y) < 6 && this.mobCanSee(m, p)) {
            best = d;
            target = p;
          }
        }
        if (target) {
          m.aggro = true;
          m.target = target.name;
          m.alertTimer = 0.9;
        }
      }
    }

    if (!target) this.updateDoorUse(m, dt, null, false);

    const dist = target ? Math.hypot(target.s.x - m.x, target.s.z - m.z) : Infinity;
    let moveSpd = 1.35;
    let plan = null;
    if (target) {
      plan = V.hostilePlan(m, dt, dist, () => this.mobCanSee(m, target));
      moveSpd = plan.moveSpd;
      if (m.big) { if (m.windup > 0) moveSpd = 0; } // too big for doors; stands still to swing
      else this.updateDoorUse(m, dt, target, moveSpd > 0);
      const [gx, gz] = m.doorWay ? m.doorWay[0] : [target.s.x, target.s.z];
      if (m.doorWay) moveSpd = HOSTILE_STATS[m.type].chaseSpeed;
      const want = Math.atan2(-(gx - m.x), -(gz - m.z));
      const diff = Math.atan2(Math.sin(want - m.yaw), Math.cos(want - m.yaw));
      m.yaw += diff * Math.min(1, dt * 8);
    } else if (m.aiTimer <= 0 || m.blocked || (m.inWater && !m.toShore)) {
      // Wander somewhere new now and then, or straight away when a wall too
      // high to hop is in the way.
      m.aiTimer = 1.4 + rand() * 2.2;
      m.yaw = m.blocked ? m.yaw + Math.PI * (0.5 + rand()) : rand() * Math.PI * 2;
      // Now and then stand still for a while (look around, graze).
      m.resting = !m.blocked && rand() < V.MOB_REST_CHANCE;
      // In the water: swim for the nearest bank instead.
      m.toShore = !!m.inWater;
      if (m.inWater) {
        m.resting = false;
        const yaw = V.shoreYaw(m, (x, y, z) => this.world.isSolidAt(x, y, z), (x, y, z) => V.IS_WATER[this.world.getBlock(x, y, z)] === 1);
        if (yaw !== null) { m.yaw = yaw; m.aiTimer = 2.5; }
      }
    }
    if (m.saddled && !m.inWater) m.resting = true; // waits where it was left
    if (!target && m.resting) moveSpd = 0;

    m.vx = m.vx * 0.85 + (-Math.sin(m.yaw) * moveSpd) * 0.15;
    m.vz = m.vz * 0.85 + (-Math.cos(m.yaw) * moveSpd) * 0.15;
    const wasFalling = m.onGround ? 0 : -m.vy;
    V.moveMob(m, dt, this.mobSolid(m),
      (x, y, z) => V.IS_WATER[this.world.getBlock(x, y, z)] === 1);
    if (!m.inWater) m.toShore = false;
    if (m.type === 'pig' && m.onGround && !m.inWater) this.hurtPig(m, V.pigFallDamage(wasFalling));

    if (plan && plan.shoot) {
      const v = V.aimArrow(m.x, m.y + 1.5, m.z, target.s.x, target.s.y + 1.2, target.s.z, SKELETON_ARROW_SPEED, SKELETON_AIM_ERROR);
      this.addArrow({ x: m.x, y: m.y + 1.5, z: m.z, ...v, dmg: SKELETON_ARROW_DAMAGE, ownerMob: m.id, owner: null });
    }

    if (m.big) { this.trollSwing(m, dt, target, dist); return; }

    // Melee: strike the target on the mob's own cooldown. The player's
    // browser applies the damage and knockback (and its own hurt cooldown).
    if (plan && plan.melee && dist < 1.45 && Math.abs(target.s.y - m.y) < 1.8 && !(m.attackCd > 0)) {
      const st = HOSTILE_STATS[m.type];
      m.attackCd = st.attackEvery;
      // Someone on a pig: about half the blows land on the pig instead.
      const mount = this.mountOf(target.name);
      if (mount && !mount.sled && rand() < 0.5) {
        this.hurtPig(mount, st.damage);
        return;
      }
      const len = dist || 1;
      this.net.send(target.ws, {
        t: 'hurt', amount: st.damage, cause: m.type,
        kx: r2((target.s.x - m.x) / len), kz: r2((target.s.z - m.z) / len)
      });
    }
  }

  // The troll heaves its stick up, then brings it down on its target, if they
  // are still there. (peckAnim tells the browsers that the stick is up.)
  trollSwing(m, dt, target, dist) {
    const st = HOSTILE_STATS.troll;
    const near = (reach) => {
      const dy = target.s.y - m.y;
      return dist < reach && dy > -2.5 && dy < 4 && this.mobCanSee(m, target);
    };
    if (!target) m.windup = 0;
    else if (m.windup > 0) {
      m.windup -= dt;
      if (m.windup <= 0) {
        m.attackCd = st.attackEvery;
        if (near(st.reach + 0.4)) {
          const mount = this.mountOf(target.name);
          if (mount && !mount.sled && rand() < 0.5) this.hurtPig(mount, st.damage);
          else {
            const len = dist || 1;
            this.net.send(target.ws, { t: 'hurt', amount: st.damage, cause: 'troll', up: 6,
              kx: r2((target.s.x - m.x) / len * 1.7), kz: r2((target.s.z - m.z) / len * 1.7) });
          }
        }
      }
    } else if (!(m.attackCd > 0) && near(st.reach)) m.windup = V.TROLL_WINDUP;
    m.peckAnim = Math.max(0, m.windup || 0);
  }

  removeMob(m, how, by) {
    this.mobs.delete(m.id);
    this.net.broadcast({ t: 'mobGone', id: m.id, how, by, type: m.type, x: r2(m.x), y: r2(m.y), z: r2(m.z) });
  }

  killMob(m, byName) {
    if (m.unique) return; // the Whoopsie_Bird can't be killed, only calmed
    if (m.guard) {
      // A chest guard: a handful of Magic Beans, and the chest is unguarded.
      const [lo, hi] = V.GUARD_BEANS, n = lo + Math.floor(rand() * (hi - lo + 1));
      this.addDrop({ x: m.x, y: m.y + 1.2, z: m.z, vy: 3.5, age: 0, itemId: V.MAGIC_BEANS_ID, count: n });
      const g = this.state.whoopsie && this.state.whoopsie.goose[m.guard - 1];
      if (g) g.guardDown = true;
      this.dirty = true;
      this.removeMob(m, 'killed', byName);
      this.net.broadcast({ t: 'chat', system: true,
        text: `⚔ A StickPowMan guarding a Goose Egg chest was defeated${byName ? ' by ' + byName : ''}! It dropped ${n} Magic Beans.` });
      return;
    }
    if (m.edge) {
      const [lo, hi] = V.GUARD_BEANS;
      this.addDrop({ x: m.x, y: m.y + 1.2, z: m.z, vy: 3.5, age: 0, itemId: V.MAGIC_BEANS_ID, count: lo + Math.floor(rand() * (hi - lo + 1)) });
      this.removeMob(m, 'killed', byName);
      this.edgeGuardDown(m, byName);
      return;
    }
    if (m.boss) {
      // One Everburning Biscuit for every player on the server.
      const n = Math.max(1, this.net.players().length);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        this.addDrop({ x: m.x + Math.cos(a) * 0.6, y: m.y + 1.2, z: m.z + Math.sin(a) * 0.6, vy: 3.5, age: 0, itemId: V.BISCUIT_ID, count: 1, spread: 0 });
      }
      this.state.stickPowManDefeated = true;
      this.dirty = true;
      this.removeMob(m, 'killed', byName);
      this.net.broadcast({ t: 'chat', system: true,
        text: `⚔ StickPowMan was defeated${byName ? ' by ' + byName : ''}! It dropped ${n} Everburning Biscuit${n > 1 ? 's' : ''}.` });
      return;
    }
    for (const [id, n] of V.rollMobDrops(m.type)) this.spawnDrop(m.x - 0.5, m.y, m.z - 0.5, id, n);
    if (m.saddled) {
      this.spawnDrop(m.x - 0.5, m.y, m.z - 0.5, V.SADDLE_ID, 1);
      this.dirty = true;
    }
    this.removeMob(m, 'killed', byName);
    if (m.big) this.net.broadcast({ t: 'chat', system: true, text: `⚔ The Cave Troll was defeated${byName ? ' by ' + byName : ''}!` });
  }

  // A player hit a mob with `dmg`. shove: how many times the usual knockback.
  onHitMob(p, id, dmg, from, shove = 1) {
    const m = this.mobs.get(id);
    if (!m || !p.s) return;
    if (m.sled) { // one hit packs it up again
      if (m.rider) this.net.send(p.ws, { t: 'toast', text: `${m.rider} is riding that sled.` });
      else this.packSled(m);
      return;
    }
    if (m.unique) {
      if (!this.hurtWhoopsie(m, Math.max(0, Math.min(100, dmg | 0)), p.name)) {
        this.net.send(p.ws, { t: 'toast', text: "The Whoopsie_Bird ruffles its feathers at you. It doesn't want to fight." });
      }
      return;
    }
    from = from || p.s;
    m.hp -= Math.max(0, Math.min(100, dmg | 0));
    m.hurtTimer = 0.3;
    if (m.boss) {
      if (m.hp <= 0) this.killMob(m, p.name);
      else this.net.send(p.ws, { t: 'mobHit', id, hp: m.hp, type: m.type });
      return;
    }
    if (m.big) shove *= 0.25; // hard to budge
    m.vy = m.big ? 1.5 : shove > 1 ? 7 : 4.6;
    if (HOSTILE_TYPES[m.type] && !p.s.m) {
      if (!m.aggro) m.alertTimer = 0.9;
      m.aggro = true;
      m.target = p.name;
    }
    const dx = m.x - from.x, dz = m.z - from.z;
    const len = Math.hypot(dx, dz) || 1;
    m.vx = (dx / len) * 6.8 * shove;
    m.vz = (dz / len) * 6.8 * shove;
    if (m.hp <= 0) this.killMob(m, p.name);
    else this.net.send(p.ws, { t: 'mobHit', id, hp: m.hp, type: m.type });
  }

  // Set alight by an arrow from a bow with the Fire blessing.
  igniteMob(m, byName) {
    if (!this.mobs.has(m.id) || (m.unique && this.state.whoopsie.phase !== 'angry')) return;
    m.burn = { ticks: BURN_TICKS, timer: BURN_TICK, by: byName };
  }

  updateBurningMobs(dt) {
    for (const m of Array.from(this.mobs.values())) {
      const b = m.burn;
      if (!b) continue;
      if (V.IS_WATER[this.world.getBlock(Math.floor(m.x), Math.floor(m.y + 0.3), Math.floor(m.z))]) { m.burn = null; continue; }
      b.timer -= dt;
      if (b.timer > 0) continue;
      b.timer = BURN_TICK;
      if (--b.ticks <= 0) m.burn = null;
      if (m.unique) {
        if (!this.hurtWhoopsie(m, BURN_DAMAGE, b.by)) m.burn = null;
        continue;
      }
      m.hp -= BURN_DAMAGE;
      m.hurtTimer = 0.2;
      if (m.hp <= 0) this.killMob(m, b.by);
    }
  }

  // Target Assist: if something worth shooting is close to where the arrow is
  // headed (and in plain sight), aim it there, a little ahead if it is moving.
  // Never at players, ridden or saddled pigs, or the bird while it is calm.
  assistAim(p, a) {
    const speed = Math.hypot(a.vx, a.vy, a.vz);
    if (speed < 5) return;
    let best = null, bestScore = Math.cos(0.26); // within about 15 degrees
    for (const m of this.mobs.values()) {
      if (m.saddled || m.sled || (m.unique && this.state.whoopsie.phase !== 'angry')) continue;
      const mid = m.unique ? V.WHOOPSIE_HEIGHT * 0.45 : m.boss ? 1.6 : m.big ? 2.2 : HOSTILE_TYPES[m.type] ? 1.1 : 0.6;
      const dx = m.x - a.x, dy = m.y + mid - a.y, dz = m.z - a.z, d = Math.hypot(dx, dy, dz);
      if (d > 48 || d < 1) continue;
      const cos = (dx * a.vx + dy * a.vy + dz * a.vz) / (d * speed);
      if (cos < Math.cos(0.26)) continue;
      const score = cos + (m.boss || m.unique || HOSTILE_TYPES[m.type] ? 0.02 : 0);
      if (score <= bestScore || !this.lineClear(a.x, a.y, a.z, m.x, m.y + mid, m.z)) continue;
      bestScore = score;
      const t = d / speed;
      best = m.boss ? [m.x, m.y + mid, m.z] : [m.x + (m.vx || 0) * t, m.y + mid, m.z + (m.vz || 0) * t];
    }
    if (best) Object.assign(a, V.aimArrow(a.x, a.y, a.z, ...best, speed, 0));
  }

  // TNT went off: mobs take damage that falls off with distance and are
  // thrown away from it; the ones it kills drop their loot.
  onBoom(p, x, y, z, k) {
    const cx = x + 0.5, cy = y + 0.5, cz = z + 0.5;
    for (const m of Array.from(this.mobs.values())) {
      const d = Math.hypot(m.x - cx, m.y + 0.8 - cy, m.z - cz);
      if (m.sled) { // (the rider's own browser launches a ridden one)
        if (!m.rider) this.blastSled(m, x, y, z, k);
        continue;
      }
      const dmg = k === 'planted' || k === 'lolly' ? V.popDamage(d) : V.tntDamage(d);
      if (dmg <= 0) continue;
      if (m.unique) { this.hurtWhoopsie(m, dmg, p.name); continue; }
      // Blast damage is set for players (20 health); mobs have far more.
      m.hp -= m.boss ? dmg : dmg * (HOSTILE_TYPES[m.type] ? 5 : m.saddled ? 2 : 2.5);
      m.hurtTimer = 0.3;
      if (m.boss) {
        if (m.hp <= 0) this.killMob(m, p.name);
        continue;
      }
      m.vy = m.big ? 1.5 : 4.6;
      const dx = m.x - cx, dz = m.z - cz;
      const len = (Math.hypot(dx, dz) || 1) * (m.big ? 4 : 1);
      m.vx = (dx / len) * 6.8;
      m.vz = (dz / len) * 6.8;
      if (m.hp <= 0) this.killMob(m, p.name);
    }
  }

  // ---- dropped items -----------------------------------------------------
  // Same placement as the browser's spawnDrop: (x, y, z) is the block corner.
  spawnDrop(x, y, z, itemId, count) {
    this.addDrop({ x: x + 0.5, y: y + 0.4, z: z + 0.5, vy: 3.2, age: 0, itemId, count });
  }

  // Items hop out in a random direction, so a pile scatters a little. `spread`
  // scales that (0 = straight down); a thrown item brings its own vx and vz.
  makeDrop(d) {
    const thrown = Number.isFinite(d.vx) && Number.isFinite(d.vz);
    const angle = rand() * Math.PI * 2, push = (0.4 + rand() * 0.9) * (d.spread ?? 1);
    const drop = {
      id: this.nextId++,
      itemId: d.itemId | 0, count: Math.max(1, d.count | 0),
      x: d.x, y: d.y, z: d.z, vy: d.vy || 0, age: d.age || 0,
      vx: thrown ? d.vx : Math.cos(angle) * push, vz: thrown ? d.vz : Math.sin(angle) * push
    };
    const bl = V.cleanBlessings(d.bl);
    if (bl) drop.bl = bl;
    return drop;
  }

  addDrop(d) {
    const drop = this.makeDrop(d);
    if (drop.itemId <= 0 || drop.itemId > 255) return;
    this.drops.set(drop.id, drop);
    this.net.broadcast({ t: 'dropAdd', d: this.dropView(drop) });
    if (this.drops.size > MAX_DROPS) this.removeDrop(this.drops.keys().next().value);
  }

  dropView(d) {
    const v = { id: d.id, itemId: d.itemId, count: d.count, x: r2(d.x), y: r2(d.y), z: r2(d.z), vx: r2(d.vx), vy: r2(d.vy), vz: r2(d.vz), age: r2(d.age) };
    if (d.bl) v.bl = d.bl;
    return v;
  }

  // A player's browser saw them reach the item. First come, first served.
  onTake(p, id) {
    const d = this.drops.get(id);
    if (!d) return;
    this.drops.delete(id);
    this.net.send(p.ws, { t: 'took', id, itemId: d.itemId, count: d.count, bl: d.bl });
    this.net.broadcast({ t: 'dropDel', id }, p.ws);
  }

  removeDrop(id) {
    this.drops.delete(id);
    this.net.broadcast({ t: 'dropDel', id });
  }

  // For the world file, so closing the server doesn't lose anyone's things.
  dropsState() {
    return Array.from(this.drops.values(), d => this.dropView(d));
  }

  // Items wait where they are until a player is near, and their clock only
  // runs for a living one (not while you're looking at the death screen).
  updateDrops(dt, players) {
    const alive = players.filter(p => !p.s.d);
    const solid = (x, y, z) => this.world.isSolidAt(x, y, z);
    for (const d of Array.from(this.drops.values())) {
      if (this.nearestPlayerDist(d.x, d.z, players) > V.DROP_NEAR) continue;
      V.stepDrop(d, dt, solid);
      if (this.nearestPlayerDist(d.x, d.z, alive) > V.DROP_NEAR) continue;
      const warnAt = V.DROP_LIFETIME - V.DROP_WARN, wasFine = d.age <= warnAt;
      d.age += dt;
      if (d.age > V.DROP_LIFETIME) {
        this.removeDrop(d.id);
        continue;
      }
      if (wasFine && d.age > warnAt) this.net.broadcast({ t: 'dropSoon', id: d.id });
    }
  }

  // ---- arrows ---------------------------------------------------------------
  // a: { x, y, z, vx, vy, vz, dmg, owner (player name) or ownerMob (mob id) }
  addArrow(a) {
    const arrow = { id: this.nextId++, age: 0, ...a };
    this.arrows.set(arrow.id, arrow);
    this.net.broadcast({ t: 'arrow', id: arrow.id, x: r2(arrow.x), y: r2(arrow.y), z: r2(arrow.z), vx: r2(arrow.vx), vy: r2(arrow.vy), vz: r2(arrow.vz), fire: arrow.boss || arrow.flame ? 1 : undefined });
  }

  // A player let an arrow fly (their browser already used up the arrow).
  onShoot(p, msg) {
    if (!p.s) return;
    const power = Math.max(0, Math.min(1, Number(msg.power) || 0));
    const speed = Math.hypot(msg.vx, msg.vy, msg.vz) || 1;
    const cap = 45 / speed; // no faster than a full draw
    const a = {
      x: msg.x, y: msg.y, z: msg.z,
      vx: msg.vx * Math.min(1, cap), vy: msg.vy * Math.min(1, cap), vz: msg.vz * Math.min(1, cap),
      dmg: Math.round(4 + 11 * power), owner: p.name, ownerMob: null, punch: !!msg.punch, flame: !!msg.flame // the bow's blessings
    };
    if (msg.aim) this.assistAim(p, a);
    this.addArrow(a);
  }

  endArrow(a, how) {
    this.arrows.delete(a.id);
    this.net.broadcast({ t: 'arrowEnd', id: a.id, how, x: r2(a.x), y: r2(a.y), z: r2(a.z) });
  }

  updateArrows(dt, players) {
    for (const a of Array.from(this.arrows.values())) {
      a.age += dt;
      if (a.age > ARROW_LIFETIME) {
        this.endArrow(a, 'gone');
        continue;
      }
      const shooter = a.owner ? players.find(p => p.name === a.owner) : null;
      const result = V.stepArrow(a, dt, (x, y, z, px, pz) => V.blocksPoint(this.world.getBlock(x, y, z), px, pz), (x, y, z) => {
        for (const m of this.mobs.values()) {
          if (m.sled || m.id === a.ownerMob || (a.owner && m.rider === a.owner)) continue; // not the pig you're on
          if (this.hitsMob(m, x, y, z)) return { mob: m };
        }
        for (const p of players) {
          if (p.name === a.owner || p.s.d || p.s.m) continue;
          if (V.insideBody(x, y, z, p.s.x, p.s.y + (p.s.ri ? V.MOUNT_SEAT : 0), p.s.z, true)) return { player: p };
        }
        return null;
      });
      if (!result) continue;

      if (result === 'block') {
        // A player's arrow that misses can be picked up again.
        if (a.owner) this.addDrop({ x: a.x, y: a.y, z: a.z, vy: 0, age: 0, itemId: ARROW_ID, count: 1, spread: 0 });
        this.endArrow(a, a.owner ? 'gone' : 'stuck');
      } else if (result.mob) {
        if (shooter) {
          this.onHitMob(shooter, result.mob.id, a.dmg, { x: a.x - a.vx, z: a.z - a.vz }, a.punch ? 2.4 : 1);
          if (a.flame) this.igniteMob(result.mob, shooter.name);
        }
        else {
          const m = result.mob;
          if (m.unique) { this.endArrow(a, 'hit'); continue; } // a skeleton's arrow doesn't bother it
          m.hp -= a.dmg;
          m.hurtTimer = 0.3;
          if (m.hp <= 0) this.killMob(m, null);
        }
        this.endArrow(a, 'hit');
      } else if (result.player) {
        const p = result.player;
        const len = Math.hypot(a.vx, a.vz) || 1;
        const amount = a.owner ? Math.max(1, Math.round(a.dmg * PVP_DAMAGE_SCALE)) : a.dmg;
        const cause = a.boss ? V.STICKPOWMAN : a.ownerMob ? 'skeleton' : 'arrow';
        // StickPowMan's arrows shove hard, throw you up off your feet and set
        // you on fire (the player's browser runs the burn).
        const kb = a.boss ? V.STICKPOWMAN_KNOCKBACK : a.punch ? 1.8 : 0.6;
        this.net.send(p.ws, {
          t: 'hurt', amount, cause, by: a.owner || undefined,
          kx: r2(a.vx / len * kb), kz: r2(a.vz / len * kb), up: a.boss ? V.STICKPOWMAN_LIFT : a.punch ? 6 : undefined,
          fire: a.boss ? 1 : a.flame ? 2 : undefined // 2: a player's Fire bow, much milder
        });
        this.endArrow(a, 'hit');
      }
    }
  }

  // ---- furnaces -----------------------------------------------------------
  // A player changed what's in a furnace (only slot contents; the server
  // keeps the fire and cooking progress).
  onFurnaceSet(key, msg) {
    if (!/^-?\d+,-?\d+,-?\d+$/.test(key)) return;
    const clean = (st) => (st && Number.isInteger(st.id) && st.id > 0 && Number.isInteger(st.count) && st.count > 0)
      ? { id: st.id, count: st.count } : null;
    let f = this.state.furnaces[key];
    if (!f) f = this.state.furnaces[key] = { input: null, fuel: null, output: null, burn: 0, burnMax: 0, cook: 0 };
    const input = clean(msg.input);
    if (!input || !f.input || input.id !== f.input.id) f.cook = 0;
    f.input = input;
    f.fuel = clean(msg.fuel);
    f.output = clean(msg.output);
    this.dirtyFurnaces.add(key);
  }

  // ---- chests ----------------------------------------------------------------
  // Returns the cleaned slot list to pass on, or null if the message was bad.
  onChestSet(key, slots) {
    if (typeof key !== 'string' || !/^-?\d+,-?\d+,-?\d+$/.test(key) || !Array.isArray(slots)) return null;
    const [x, y, z] = key.split(',').map(Number);
    if (this.world.getBlock(x, y, z) !== V.CHEST_ID) return null;
    const clean = [];
    for (let i = 0; i < V.CHEST_SLOTS; i++) {
      const st = slots[i];
      const ok = st && Number.isInteger(st.id) && st.id > 0 && Number.isInteger(st.count) && st.count > 0 && st.count <= 64;
      const bl = ok && V.cleanBlessings(st.bl);
      clean.push(ok ? (bl ? { id: st.id, count: st.count, bl } : { id: st.id, count: st.count }) : null);
    }
    if (!this.state.chests) this.state.chests = {};
    this.state.chests[key] = { slots: clean };
    return clean;
  }

  // ---- signs -----------------------------------------------------------------
  // Returns the cleaned rows to pass on, or null if the message was bad.
  onSignSet(key, lines) {
    if (typeof key !== 'string' || !/^-?\d+,-?\d+,-?\d+$/.test(key) || !Array.isArray(lines)) return null;
    const [x, y, z] = key.split(',').map(Number);
    if (!V.IS_SIGN[this.world.getBlock(x, y, z)]) return null;
    const clean = V.cleanSignLines(lines);
    if (!this.state.signs) this.state.signs = {};
    this.state.signs[key] = { lines: clean };
    return clean;
  }

  updateFurnaces(dt) {
    for (const [key, f] of Object.entries(this.state.furnaces)) {
      const before = f.burn > 0 || f.cook > 0;
      V.tickFurnace(f, dt);
      if (before || f.burn > 0 || f.cook > 0) this.dirtyFurnaces.add(key);
    }
  }

  furnaceView(f) {
    return { input: f.input, fuel: f.fuel, output: f.output, burn: r2(f.burn), burnMax: f.burnMax, cook: r2(f.cook) };
  }

  // ---- what a newcomer needs -----------------------------------------------
  joinState() {
    return { drops: Array.from(this.drops.values()).map(d => this.dropView(d)), whoopsie: this.whoopsieView(),
      stickDown: !!this.state.stickPowManDefeated };
  }

  // ---- main step ------------------------------------------------------------
  tick(dt) {
    const players = this.activePlayers();
    if (!players.length) return;

    this.populationTimer -= dt;
    if (this.populationTimer <= 0) {
      this.updatePopulation(0.25 - this.populationTimer, players);
      this.populationTimer = 0.25;
    }
    for (const m of Array.from(this.mobs.values())) {
      if (m.boss) this.updateStickPowMan(m, dt, players);
      else if (m.unique) this.updateWhoopsie(m, dt, players);
      else if ((m.saddled || (m.sled && !m.roll && !m.vx && !m.vy && !m.vz)) && !m.rider && this.nearestPlayerDist(m.x, m.z, players) > MOB_LEASH) continue; // nobody near: it waits
      else if (m.sled) this.updateSled(m, dt, players);
      else this.updateMob(m, dt, players);
    }
    this.updateIncubators(dt);
    this.hutTimer = (this.hutTimer || 0) - dt;
    if (this.hutTimer <= 0) {
      this.hutTimer = HUT_CHECK_SECONDS;
      this.updateHuts(players);
    }
    this.evictTimer -= dt;
    if (this.evictTimer <= 0) {
      this.evictTimer = 30;
      this.world.evictFar(players);
    }
    this.updateArrows(dt, players);
    this.updateBurningMobs(dt);
    this.updatePillars(dt, players);
    this.updateTalk(dt);
    if (this.flow.step(dt) > 0) {
      this.net.broadcast({ t: 'blocks', list: this.flowEdits });
      this.flowEdits = [];
      this.dirty = true;
    }
    this.updateDrops(dt, players);
    this.updateFurnaces(dt);

    // Mob positions, 10 times a second, only the ones near each player.
    this.snapshotTimer -= dt;
    if (this.snapshotTimer <= 0) {
      this.snapshotTimer = 0.1;
      for (const p of players) {
        const list = [];
        for (const m of this.mobs.values()) {
          if (Math.hypot(m.x - p.s.x, m.z - p.s.z) > SNAPSHOT_RANGE) continue;
          const flags = (m.hurtTimer > 0 ? 1 : 0) | (m.aggro ? 2 : 0) | (m.alertTimer > 0 ? 4 : 0) |
            (m.peckAnim > 0 ? 8 : 0) | (m.wingAnim > 0 ? 16 : 0) |
            (m.unique && this.state.whoopsie.phase === 'angry' ? 32 : 0) | (m.saddled ? 64 : 0) | (m.burn ? 128 : 0);
          list.push([m.id, MOB_TYPE_INDEX[m.type], r2(m.x), r2(m.y), r2(m.z), r2(m.yaw), flags]);
        }
        this.net.send(p.ws, { t: 'mobs', list });
      }
    }

    // Furnace contents and fire, 4 times a second, only those that changed.
    this.furnaceTimer -= dt;
    if (this.furnaceTimer <= 0 && this.dirtyFurnaces.size) {
      this.furnaceTimer = 0.25;
      const list = {};
      for (const key of this.dirtyFurnaces) {
        const f = this.state.furnaces[key];
        if (f) list[key] = this.furnaceView(f);
      }
      this.dirtyFurnaces.clear();
      this.net.broadcast({ t: 'furn', list });
    }
  }
}

module.exports = { Sim, ServerWorld };
