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
  AGGRO_RADIUS, AGGRO_RADIUS_SNEAK, AGGRO_LOSE, HOSTILE_STATS, MOB_DROPS
} = V;

const PASSIVE_PER_PLAYER = 30;   // animals kept within MOB_SPAWN_MAX of each player
const SNAPSHOT_RANGE = 150;      // mobs sent to a player within this many blocks
const DROP_LIFETIME = 300;       // seconds before an untouched item vanishes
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
    return id !== 0 && id !== WATER_ID && id !== TORCH_ID;
  }
}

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
    this.nextId = 1;
    this.snapshotTimer = 0;
    this.populationTimer = 0;
    this.furnaceTimer = 0;
    this.hostileTimers = new Map(); // player name -> seconds until next night spawn
    this.dirtyFurnaces = new Set();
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
    const key = `${x},${y},${z}`;
    if (id !== FURNACE_ID && this.state.furnaces[key]) {
      delete this.state.furnaces[key]; // the breaker's client spilled the contents
    }
  }

  // ---- mobs -----------------------------------------------------------------
  createMob(type, x, z) {
    const bx = Math.floor(x), bz = Math.floor(z);
    let y = this.world.terrain.getSurfaceHeight(bx, bz) + 1;
    while (y < MAX_Y - 2 && this.world.getBlock(bx, y, bz) !== 0) y++;
    const m = {
      id: this.nextId++,
      type, x, y, z,
      vx: 0, vy: 0, vz: 0,
      yaw: rand() * Math.PI * 2,
      hp: HOSTILE_TYPES[type] ? 20 : 12,
      hurtTimer: 0, aiTimer: rand() * 2, alertTimer: 0, attackCd: 0,
      aggro: false, target: null
    };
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
      if (this.nearestPlayerDist(m.x, m.z, players) > MOB_LEASH) this.mobs.delete(m.id);
    }

    for (const p of players) {
      let passive = 0, hostile = 0;
      for (const m of this.mobs.values()) {
        if (Math.hypot(m.x - p.s.x, m.z - p.s.z) > MOB_SPAWN_MAX) continue;
        if (HOSTILE_TYPES[m.type]) hostile++;
        else passive++;
      }

      // A few per beat, so a new arrival fills in quickly without one long stall.
      for (let i = 0; i < 4 && passive < PASSIVE_PER_PLAYER; i++) {
        const [x, z] = this.randomSpotNear(p, MOB_SPAWN_MIN, MOB_SPAWN_MAX);
        if (this.nearestPlayerDist(x, z, players) < MOB_SPAWN_MIN) continue;
        this.createMob(PASSIVE_TYPES[(this.nextId) % PASSIVE_TYPES.length], x, z);
        passive++;
      }

      if (night && hostile < NIGHT_HOSTILE_CAP) {
        const t = (this.hostileTimers.get(p.name) || 0) - dt;
        if (t > 0) {
          this.hostileTimers.set(p.name, t);
        } else {
          this.hostileTimers.set(p.name, HOSTILE_SPAWN_INTERVAL);
          for (let tries = 0; tries < 4; tries++) {
            const [x, z] = this.randomSpotNear(p, HOSTILE_SPAWN_MIN, HOSTILE_SPAWN_MAX);
            if (this.nearestPlayerDist(x, z, players) < HOSTILE_SPAWN_MIN) continue;
            if (this.world.terrain.getSurfaceHeight(Math.floor(x), Math.floor(z)) <= SEA_LEVEL) continue;
            this.createMob(rand() < 0.6 ? 'zombie' : 'skeleton', x, z);
            break;
          }
        }
      }
    }

    if (!night) {
      // Daytime: every hostile poofs out, one by one over a few seconds.
      for (const m of Array.from(this.mobs.values())) {
        if (!HOSTILE_TYPES[m.type]) continue;
        if (m.poofIn === undefined) m.poofIn = rand() * DAWN_POOF_SPREAD;
        m.poofIn -= dt;
        if (m.poofIn <= 0) this.removeMob(m, 'poof', null);
      }
    }
  }

  mobCanSee(m, p) {
    const ex = p.s.x, ey = p.s.y + 1.5, ez = p.s.z;
    const sx = m.x, sy = m.y + 1.5, sz = m.z;
    const dist = Math.hypot(ex - sx, ey - sy, ez - sz);
    const steps = Math.ceil(dist / 0.5);
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      if (this.world.isSolidAt(Math.floor(sx + (ex - sx) * t), Math.floor(sy + (ey - sy) * t), Math.floor(sz + (ez - sz) * t))) {
        return false;
      }
    }
    return true;
  }

  updateMob(m, dt, players) {
    if (m.hurtTimer > 0) m.hurtTimer -= dt;
    if (m.alertTimer > 0) m.alertTimer -= dt;
    if (m.attackCd > 0) m.attackCd -= dt;
    m.aiTimer -= dt;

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

    const dist = target ? Math.hypot(target.s.x - m.x, target.s.z - m.z) : Infinity;
    let moveSpd = 1.35;
    if (target) {
      const want = Math.atan2(-(target.s.x - m.x), -(target.s.z - m.z));
      const diff = Math.atan2(Math.sin(want - m.yaw), Math.cos(want - m.yaw));
      m.yaw += diff * Math.min(1, dt * 8);
      moveSpd = dist < 0.9 ? 0 : HOSTILE_STATS[m.type].chaseSpeed;
    } else if (m.aiTimer <= 0) {
      m.aiTimer = 1.4 + rand() * 2.2;
      m.yaw = rand() * Math.PI * 2;
    }

    m.vx = m.vx * 0.85 + (-Math.sin(m.yaw) * moveSpd) * 0.15;
    m.vz = m.vz * 0.85 + (-Math.cos(m.yaw) * moveSpd) * 0.15;
    m.vy -= 22.0 * dt;

    const w = this.world;
    const nx = m.x + m.vx * dt;
    const nz = m.z + m.vz * dt;
    if (nx > WORLD_MIN_BOUND + 2 && nx < WORLD_MAX_BOUND - 2) {
      if (!w.isSolidAt(Math.floor(nx), Math.floor(m.y + 0.5), Math.floor(m.z))) m.x = nx;
      else if (m.vy === 0) m.vy = 6.2; // hop up a 1-block step
    }
    if (nz > WORLD_MIN_BOUND + 2 && nz < WORLD_MAX_BOUND - 2) {
      if (!w.isSolidAt(Math.floor(m.x), Math.floor(m.y + 0.5), Math.floor(nz))) m.z = nz;
      else if (m.vy === 0) m.vy = 6.2;
    }
    const ny = m.y + m.vy * dt;
    if (!w.isSolidAt(Math.floor(m.x), Math.floor(ny), Math.floor(m.z)) && ny > MIN_Y + 2) m.y = ny;
    else m.vy = 0;

    // Melee: strike the target on the mob's own cooldown. The player's
    // browser applies the damage and knockback (and its own hurt cooldown).
    if (target && dist < 1.45 && Math.abs(target.s.y - m.y) < 1.8 && !(m.attackCd > 0)) {
      const st = HOSTILE_STATS[m.type];
      m.attackCd = st.attackEvery;
      const len = dist || 1;
      this.net.send(target.ws, {
        t: 'hurt', amount: st.damage, cause: m.type,
        kx: r2((target.s.x - m.x) / len), kz: r2((target.s.z - m.z) / len)
      });
    }
  }

  removeMob(m, how, by) {
    this.mobs.delete(m.id);
    this.net.broadcast({ t: 'mobGone', id: m.id, how, by, type: m.type, x: r2(m.x), y: r2(m.y), z: r2(m.z) });
  }

  killMob(m, byName) {
    const n = 1 + Math.floor(rand() * 2);
    this.spawnDrop(m.x - 0.5, m.y, m.z - 0.5, MOB_DROPS[m.type] || 34, n);
    if (m.type === 'skeleton' && rand() > 0.35) this.spawnDrop(m.x - 0.5, m.y, m.z - 0.5, 37, 1);
    this.removeMob(m, 'killed', byName);
  }

  // A player hit a mob with `dmg`.
  onHitMob(p, id, dmg) {
    const m = this.mobs.get(id);
    if (!m || !p.s) return;
    m.hp -= Math.max(0, Math.min(100, dmg | 0));
    m.hurtTimer = 0.3;
    m.vy = 4.6;
    if (HOSTILE_TYPES[m.type] && !p.s.m) {
      if (!m.aggro) m.alertTimer = 0.9;
      m.aggro = true;
      m.target = p.name;
    }
    const dx = m.x - p.s.x, dz = m.z - p.s.z;
    const len = Math.hypot(dx, dz) || 1;
    m.vx = (dx / len) * 6.8;
    m.vz = (dz / len) * 6.8;
    if (m.hp <= 0) this.killMob(m, p.name);
    else this.net.send(p.ws, { t: 'mobHit', id, hp: m.hp, type: m.type });
  }

  // TNT went off: it takes out every mob in the blast.
  onBoom(p, x, y, z) {
    for (const m of Array.from(this.mobs.values())) {
      if (Math.hypot(m.x - x, m.y - y, m.z - z) < 5.5) this.removeMob(m, 'boom', p.name);
    }
  }

  // ---- dropped items -----------------------------------------------------
  // Same placement as the browser's spawnDrop: (x, y, z) is the block corner.
  spawnDrop(x, y, z, itemId, count) {
    this.addDrop({ x: x + 0.5, y: y + 0.4, z: z + 0.5, vy: 3.2, age: 0, itemId, count });
  }

  addDrop(d) {
    const drop = {
      id: this.nextId++,
      itemId: d.itemId | 0, count: Math.max(1, d.count | 0),
      x: d.x, y: d.y, z: d.z, vy: d.vy || 0, age: d.age || 0
    };
    if (drop.itemId <= 0 || drop.itemId > 255) return;
    this.drops.set(drop.id, drop);
    this.net.broadcast({ t: 'dropAdd', d: this.dropView(drop) });
  }

  dropView(d) {
    return { id: d.id, itemId: d.itemId, count: d.count, x: r2(d.x), y: r2(d.y), z: r2(d.z), vy: r2(d.vy), age: r2(d.age) };
  }

  // A player's browser saw them reach the item. First come, first served.
  onTake(p, id) {
    const d = this.drops.get(id);
    if (!d) return;
    this.drops.delete(id);
    this.net.send(p.ws, { t: 'took', id, itemId: d.itemId, count: d.count });
    this.net.broadcast({ t: 'dropDel', id }, p.ws);
  }

  updateDrops(dt) {
    const w = this.world;
    for (const d of Array.from(this.drops.values())) {
      d.age += dt;
      if (d.age > DROP_LIFETIME) {
        this.drops.delete(d.id);
        this.net.broadcast({ t: 'dropDel', id: d.id });
        continue;
      }
      d.vy -= 18 * dt;
      const ny = d.y + d.vy * dt;
      if (!w.isSolidAt(Math.floor(d.x), Math.floor(ny - 0.15), Math.floor(d.z)) && ny > MIN_Y + 2) d.y = ny;
      else d.vy = 0;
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
    return { drops: Array.from(this.drops.values()).map(d => this.dropView(d)) };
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
    for (const m of Array.from(this.mobs.values())) this.updateMob(m, dt, players);
    this.updateDrops(dt);
    this.updateFurnaces(dt);

    // Mob positions, 10 times a second, only the ones near each player.
    this.snapshotTimer -= dt;
    if (this.snapshotTimer <= 0) {
      this.snapshotTimer = 0.1;
      for (const p of players) {
        const list = [];
        for (const m of this.mobs.values()) {
          if (Math.hypot(m.x - p.s.x, m.z - p.s.z) > SNAPSHOT_RANGE) continue;
          const flags = (m.hurtTimer > 0 ? 1 : 0) | (m.aggro ? 2 : 0) | (m.alertTimer > 0 ? 4 : 0);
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
