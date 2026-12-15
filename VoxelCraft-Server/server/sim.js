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

const PASSIVE_PER_PLAYER = 30;   // animals kept within MOB_SPAWN_MAX of each player
const SNAPSHOT_RANGE = 150;      // mobs sent to a player within this many blocks
const DROP_LIFETIME = 300;       // seconds before an untouched item vanishes
const CHUNK_KEEP = 20;           // server keeps generated chunks this many chunks from someone
const BOSS_SPIN = 2.4;           // StickPowMan turns this many radians a second
const BOSS_ARROW_SPEED = 26;
const BOSS_AIM_ERROR = 0.09;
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
    const steps = Math.ceil(Math.hypot(ex - sx, ey - sy, ez - sz) / 0.5);
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      if (this.world.isSolidAt(Math.floor(sx + (ex - sx) * t), Math.floor(sy + (ey - sy) * t), Math.floor(sz + (ez - sz) * t))) return false;
    }
    return true;
  }

  // Is (x, y, z) inside mob m's body?
  hitsMob(m, x, y, z) {
    if (m.boss) return Math.abs(x - m.x) < 0.8 && Math.abs(z - m.z) < 0.8 && y > m.y - 0.05 && y < m.y + V.STICKPOWMAN_HEIGHT + 0.1;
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
      hp: HOSTILE_TYPES[type] ? 20 : 12,
      hurtTimer: 0, aiTimer: rand() * 2, alertTimer: 0, attackCd: 0, shootCd: 1 + rand(),
      aggro: false, target: null, onGround: false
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
      if (!m.boss && this.nearestPlayerDist(m.x, m.z, players) > MOB_LEASH) this.mobs.delete(m.id);
    }

    for (const p of players) {
      let passive = 0, hostile = 0;
      for (const m of this.mobs.values()) {
        if (m.boss || Math.hypot(m.x - p.s.x, m.z - p.s.z) > MOB_SPAWN_MAX) continue;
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
    let plan = null;
    if (target) {
      const want = Math.atan2(-(target.s.x - m.x), -(target.s.z - m.z));
      const diff = Math.atan2(Math.sin(want - m.yaw), Math.cos(want - m.yaw));
      m.yaw += diff * Math.min(1, dt * 8);
      plan = V.hostilePlan(m, dt, dist, () => this.mobCanSee(m, target));
      moveSpd = plan.moveSpd;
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
    if (!target && m.resting) moveSpd = 0;

    m.vx = m.vx * 0.85 + (-Math.sin(m.yaw) * moveSpd) * 0.15;
    m.vz = m.vz * 0.85 + (-Math.cos(m.yaw) * moveSpd) * 0.15;
    V.moveMob(m, dt, (x, y, z) => this.world.isSolidAt(x, y, z),
      (x, y, z) => V.IS_WATER[this.world.getBlock(x, y, z)] === 1);
    if (!m.inWater) m.toShore = false;

    if (plan && plan.shoot) {
      const v = V.aimArrow(m.x, m.y + 1.5, m.z, target.s.x, target.s.y + 1.2, target.s.z, SKELETON_ARROW_SPEED, SKELETON_AIM_ERROR);
      this.addArrow({ x: m.x, y: m.y + 1.5, z: m.z, ...v, dmg: SKELETON_ARROW_DAMAGE, ownerMob: m.id, owner: null });
    }

    // Melee: strike the target on the mob's own cooldown. The player's
    // browser applies the damage and knockback (and its own hurt cooldown).
    if (plan && plan.melee && dist < 1.45 && Math.abs(target.s.y - m.y) < 1.8 && !(m.attackCd > 0)) {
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
    if (m.boss) {
      // One Everburning Biscuit for every player on the server.
      const n = Math.max(1, this.net.players().length);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        this.addDrop({ x: m.x + Math.cos(a) * 0.6, y: m.y + 1.2, z: m.z + Math.sin(a) * 0.6, vy: 3.5, age: 0, itemId: V.BISCUIT_ID, count: 1 });
      }
      this.state.stickPowManDefeated = true;
      this.dirty = true;
      this.removeMob(m, 'killed', byName);
      this.net.broadcast({ t: 'chat', system: true,
        text: `⚔ StickPowMan was defeated${byName ? ' by ' + byName : ''}! It dropped ${n} Everburning Biscuit${n > 1 ? 's' : ''}.` });
      return;
    }
    for (const [id, n] of V.rollMobDrops(m.type)) this.spawnDrop(m.x - 0.5, m.y, m.z - 0.5, id, n);
    this.removeMob(m, 'killed', byName);
  }

  // A player hit a mob with `dmg`.
  onHitMob(p, id, dmg, from) {
    const m = this.mobs.get(id);
    if (!m || !p.s) return;
    from = from || p.s;
    m.hp -= Math.max(0, Math.min(100, dmg | 0));
    m.hurtTimer = 0.3;
    if (m.boss) {
      if (m.hp <= 0) this.killMob(m, p.name);
      else this.net.send(p.ws, { t: 'mobHit', id, hp: m.hp, type: m.type });
      return;
    }
    m.vy = 4.6;
    if (HOSTILE_TYPES[m.type] && !p.s.m) {
      if (!m.aggro) m.alertTimer = 0.9;
      m.aggro = true;
      m.target = p.name;
    }
    const dx = m.x - from.x, dz = m.z - from.z;
    const len = Math.hypot(dx, dz) || 1;
    m.vx = (dx / len) * 6.8;
    m.vz = (dz / len) * 6.8;
    if (m.hp <= 0) this.killMob(m, p.name);
    else this.net.send(p.ws, { t: 'mobHit', id, hp: m.hp, type: m.type });
  }

  // TNT went off: mobs take damage that falls off with distance and are
  // thrown away from it; the ones it kills drop their loot.
  onBoom(p, x, y, z) {
    const cx = x + 0.5, cy = y + 0.5, cz = z + 0.5;
    for (const m of Array.from(this.mobs.values())) {
      const dmg = V.tntDamage(Math.hypot(m.x - cx, m.y + 0.8 - cy, m.z - cz));
      if (dmg <= 0) continue;
      m.hp -= dmg;
      m.hurtTimer = 0.3;
      if (m.boss) {
        if (m.hp <= 0) this.killMob(m, p.name);
        continue;
      }
      m.vy = 4.6;
      const dx = m.x - cx, dz = m.z - cz;
      const len = Math.hypot(dx, dz) || 1;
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

  // ---- arrows ---------------------------------------------------------------
  // a: { x, y, z, vx, vy, vz, dmg, owner (player name) or ownerMob (mob id) }
  addArrow(a) {
    const arrow = { id: this.nextId++, age: 0, ...a };
    this.arrows.set(arrow.id, arrow);
    this.net.broadcast({ t: 'arrow', id: arrow.id, x: r2(arrow.x), y: r2(arrow.y), z: r2(arrow.z), vx: r2(arrow.vx), vy: r2(arrow.vy), vz: r2(arrow.vz) });
  }

  // A player let an arrow fly (their browser already used up the arrow).
  onShoot(p, msg) {
    if (!p.s) return;
    const power = Math.max(0, Math.min(1, Number(msg.power) || 0));
    const speed = Math.hypot(msg.vx, msg.vy, msg.vz) || 1;
    const cap = 45 / speed; // no faster than a full draw
    this.addArrow({
      x: msg.x, y: msg.y, z: msg.z,
      vx: msg.vx * Math.min(1, cap), vy: msg.vy * Math.min(1, cap), vz: msg.vz * Math.min(1, cap),
      dmg: Math.round(4 + 11 * power), owner: p.name, ownerMob: null
    });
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
      const result = V.stepArrow(a, dt, (x, y, z) => this.world.isSolidAt(x, y, z), (x, y, z) => {
        for (const m of this.mobs.values()) {
          if (m.id === a.ownerMob) continue;
          if (this.hitsMob(m, x, y, z)) return { mob: m };
        }
        for (const p of players) {
          if (p.name === a.owner || p.s.d || p.s.m) continue;
          if (V.insideBody(x, y, z, p.s.x, p.s.y, p.s.z, true)) return { player: p };
        }
        return null;
      });
      if (!result) continue;

      if (result === 'block') {
        // A player's arrow that misses can be picked up again.
        if (a.owner) this.addDrop({ x: a.x, y: a.y, z: a.z, vy: 0, age: 0, itemId: ARROW_ID, count: 1 });
        this.endArrow(a, a.owner ? 'gone' : 'stuck');
      } else if (result.mob) {
        if (shooter) this.onHitMob(shooter, result.mob.id, a.dmg, { x: a.x - a.vx, z: a.z - a.vz });
        else {
          const m = result.mob;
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
        // StickPowMan's arrows shove hard and throw you up off your feet.
        const kb = a.boss ? V.STICKPOWMAN_KNOCKBACK : 0.6;
        this.net.send(p.ws, {
          t: 'hurt', amount, cause, by: a.owner || undefined,
          kx: r2(a.vx / len * kb), kz: r2(a.vz / len * kb), up: a.boss ? V.STICKPOWMAN_LIFT : undefined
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
      clean.push((st && Number.isInteger(st.id) && st.id > 0 && Number.isInteger(st.count) && st.count > 0 && st.count <= 64)
        ? { id: st.id, count: st.count } : null);
    }
    if (!this.state.chests) this.state.chests = {};
    this.state.chests[key] = { slots: clean };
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
    for (const m of Array.from(this.mobs.values())) {
      if (m.boss) this.updateStickPowMan(m, dt, players);
      else this.updateMob(m, dt, players);
    }
    this.evictTimer -= dt;
    if (this.evictTimer <= 0) {
      this.evictTimer = 30;
      this.world.evictFar(players);
    }
    this.updateArrows(dt, players);
    if (this.flow.step(dt) > 0) {
      this.net.broadcast({ t: 'blocks', list: this.flowEdits });
      this.flowEdits = [];
      this.dirty = true;
    }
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
