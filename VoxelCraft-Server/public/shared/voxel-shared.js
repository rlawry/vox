// Shared by the browser (loaded with <script>) and the LAN server (require()).
// Everything both sides must agree on lives here: world size, terrain
// generation, and the rules for mobs and furnaces. If the browser and server
// disagreed on any of it, players would see mobs walking through hills.
(function (root) {
  'use strict';

  const CHUNK_SIZE = 16;
  const WORLD_RADIUS_CHUNKS = 24; // 49x49 chunks = 784x784 blocks
  const MIN_Y = -64;
  const MAX_Y = 80; // room for the corner mountain's peak
  const CHUNK_HEIGHT = MAX_Y - MIN_Y;
  const SEA_LEVEL = 12;
  // A tall mountain in the north-east corner (+X, -Z) of the world.
  const MOUNTAIN = { x: 270, z: -270, radius: 175, height: 50 };
  // Altitude bands on high ground: bare stone, then a snow cap.
  const STONE_LINE = 42;
  const SNOW_LINE = 58;
  // A river across the middle of the world, from the west wall to the east.
  const RIVER = { z: 46, halfWidth: 5, bank: 12 };
  const WORLD_MIN_BOUND = -WORLD_RADIUS_CHUNKS * CHUNK_SIZE + 1;
  const WORLD_MAX_BOUND = (WORLD_RADIUS_CHUNKS + 1) * CHUNK_SIZE - 2;

  const TORCH_ID = 25;
  const WATER_ID = 9;
  const FURNACE_ID = 13;
  const DAY_LENGTH_SECONDS = 1200;

  // ---- Furnace smelting & fuel tables -------------------------------------
  const SMELT_RECIPES = {
    17: { out: 40, count: 1 },   // Iron Ore      -> Iron Ingot
    18: { out: 41, count: 1 },   // Gold Ore      -> Gold Ingot
    8:  { out: 10, count: 1 },   // Sand          -> Glass
    4:  { out: 3,  count: 1 },   // Cobblestone   -> Stone
    5:  { out: 31, count: 1 }    // Oak Log       -> Coal (charcoal)
  };
  // Burn seconds granted per single fuel item consumed.
  const FUEL_VALUES = { 31: 80, 5: 15, 6: 15, 12: 15, 30: 5 };
  const SMELT_SECONDS = 9.0;

  function furnaceCanOutput(f, outId) {
    if (!f.output) return true;
    return f.output.id === outId && f.output.count < 64;
  }

  // One furnace step. Fuel is only consumed when there is something smeltable
  // waiting and room for the result, so coal is never wasted on an empty box.
  // Returns true when the furnace lit up or went out (its light changes).
  function tickFurnace(f, dt) {
    const recipe = f.input ? SMELT_RECIPES[f.input.id] : null;
    const canSmelt = !!recipe && furnaceCanOutput(f, recipe.out);
    const wasBurning = f.burn > 0;

    if (f.burn <= 0 && canSmelt && f.fuel && FUEL_VALUES[f.fuel.id]) {
      f.burnMax = FUEL_VALUES[f.fuel.id];
      f.burn = f.burnMax;
      f.fuel.count--;
      if (f.fuel.count <= 0) f.fuel = null;
    }

    if (f.burn > 0) {
      f.burn = Math.max(0, f.burn - dt);
      if (canSmelt) {
        f.cook += dt;
        if (f.cook >= SMELT_SECONDS) {
          f.cook = 0;
          f.input.count--;
          if (f.input.count <= 0) f.input = null;
          if (f.output) f.output.count += recipe.count;
          else f.output = { id: recipe.out, count: recipe.count };
        }
      } else {
        f.cook = Math.max(0, f.cook - dt * 2);
      }
    } else {
      f.cook = Math.max(0, f.cook - dt * 2);
    }
    return (f.burn > 0) !== wasBurning;
  }

  // ---- Mobs ---------------------------------------------------------------
  const PASSIVE_TYPES = ['cow', 'pig', 'sheep', 'wolf', 'fox'];
  const HOSTILE_TYPES = { zombie: true, skeleton: true };
  const MOB_TYPES = ['cow', 'pig', 'sheep', 'wolf', 'fox', 'zombie', 'skeleton'];
  // The world is too big to populate everywhere, so mobs live in a ring
  // around the player and are moved back into it when left far behind.
  const MOB_SPAWN_MIN = 16;
  const MOB_SPAWN_MAX = 96;
  const MOB_LEASH = 128;
  const NIGHT_HOSTILE_CAP = 16;
  const HOSTILE_SPAWN_INTERVAL = 1.2; // seconds between night spawns
  const HOSTILE_SPAWN_MIN = 24, HOSTILE_SPAWN_MAX = 72;
  const DAWN_POOF_SPREAD = 4;         // dawn despawns are staggered over this many seconds
  // Aggro: a hostile notices the player inside AGGRO_RADIUS (less while
  // sneaking) if it can see them, then chases until they get AGGRO_LOSE away.
  const AGGRO_RADIUS = 14;
  const AGGRO_RADIUS_SNEAK = 6;
  const AGGRO_LOSE = 30;
  const HOSTILE_STATS = {
    zombie:   { chaseSpeed: 3.3, damage: 3, attackEvery: 1.1 },
    skeleton: { chaseSpeed: 3.7, damage: 2, attackEvery: 0.8 }
  };
  // What each mob drops when killed: item id (1-2 of them; skeletons 1-3 arrows).
  const MOB_DROPS = { pig: 34, cow: 38, sheep: 21, wolf: 36, fox: 39, zombie: 31, skeleton: 37 };
  const ARROW_ID = 37;
  const BOW_ID = 52;
  const BONE_ID = 36;

  // [[itemId, count], ...] for a mob that was just killed.
  function rollMobDrops(type) {
    const out = [];
    if (type === 'skeleton') {
      out.push([ARROW_ID, 1 + Math.floor(Math.random() * 3)]);
      if (Math.random() < 0.5) out.push([BONE_ID, 1]);
    } else {
      out.push([MOB_DROPS[type] || 34, 1 + Math.floor(Math.random() * 2)]);
    }
    return out;
  }

  // ---- Mob movement -------------------------------------------------------
  const MOB_GRAVITY = 22;
  const MOB_JUMP = 7.6; // clears a full block (peak ~1.3)

  // One physics step for a mob whose wanted velocity is already in vx/vz.
  // Walks into open cells, hops up single-block steps, falls with gravity.
  // Sets m.onGround, and m.blocked when a wall too high to hop is in the way.
  function moveMob(m, dt, isSolid) {
    m.vy -= MOB_GRAVITY * dt;
    m.blocked = false;
    const feetY = Math.floor(m.y + 0.05);
    const open = (x, z, y) => !isSolid(x, y, z) && !isSolid(x, y + 1, z);
    const tryAxis = (nx, nz) => {
      if (nx <= WORLD_MIN_BOUND + 2 || nx >= WORLD_MAX_BOUND - 2 || nz <= WORLD_MIN_BOUND + 2 || nz >= WORLD_MAX_BOUND - 2) {
        m.blocked = true;
        return false;
      }
      const bx = Math.floor(nx), bz = Math.floor(nz);
      if (!isSolid(bx, feetY, bz)) return true;
      // A single block in the way: jump if there's room above it.
      if (m.onGround && open(bx, bz, feetY + 1)) m.vy = MOB_JUMP;
      else if (m.onGround) m.blocked = true;
      return false;
    };
    const nx = m.x + m.vx * dt;
    if (tryAxis(nx, m.z)) m.x = nx;
    const nz = m.z + m.vz * dt;
    if (tryAxis(m.x, nz)) m.z = nz;

    const ny = m.y + m.vy * dt;
    if (!isSolid(Math.floor(m.x), Math.floor(ny), Math.floor(m.z)) && ny > MIN_Y + 2) {
      m.y = ny;
      m.onGround = false;
    } else {
      if (m.vy < 0) {
        m.onGround = true;
        m.y = Math.floor(ny) + 1; // rest exactly on top of the block
      }
      m.vy = 0;
    }
  }

  // ---- Flowing water ----------------------------------------------------------
  // Still water (id 9: oceans, rivers, a bucket's worth) is a source. Water
  // that has run out of a source uses its own block ids, which can't be mined
  // or picked up:
  //   60..67  flowing water 1..8 blocks out from where it was fed (65 = 6 out)
  //   68      falling water, pouring straight down
  // Every cell works out what it should be from its neighbours, one step at a
  // time, so water spreads a block per step and dries up the same way when its
  // source is taken away or dammed.
  const FLOW_BASE = 60;
  const FLOW_MAX = 8;
  const FALLING_WATER_ID = FLOW_BASE + FLOW_MAX; // 68
  const FLOW_STEP_SECONDS = 0.2;
  const IS_WATER = new Uint8Array(256);
  IS_WATER[WATER_ID] = 1;
  for (let i = FLOW_BASE; i <= FALLING_WATER_ID; i++) IS_WATER[i] = 1;

  const isFlowingWater = (id) => id >= FLOW_BASE && id <= FALLING_WATER_ID;

  // How full a water cell looks, 0..1 (sources sit a little below the brim).
  function waterHeight(id) {
    if (id === WATER_ID || id === FALLING_WATER_ID) return 0.88;
    const level = id - FLOW_BASE + 1;
    return Math.max(0.1, 0.88 * (FLOW_MAX + 1 - level) / (FLOW_MAX + 1));
  }

  class WaterFlow {
    // get(x, y, z) -> block id; set(x, y, z, id) changes a block;
    // washAway(x, y, z, id) is told when water knocks out a torch.
    constructor(get, set, washAway, maxPerStep) {
      this.get = get;
      this.set = set;
      this.washAway = washAway || (() => {});
      this.maxPerStep = maxPerStep || 600;
      this.queue = new Map();
      this.timer = 0;
    }

    clear() {
      this.queue.clear();
      this.timer = 0;
    }

    schedule(x, y, z) {
      if (y <= MIN_Y + 1 || y >= MAX_Y) return;
      this.queue.set(x + ',' + y + ',' + z, [x, y, z]);
    }

    // Something changed at (x, y, z): it and everything whose water depends
    // on it gets another look next step.
    scheduleAround(x, y, z) {
      this.schedule(x, y, z);
      this.schedule(x + 1, y, z); this.schedule(x - 1, y, z);
      this.schedule(x, y, z + 1); this.schedule(x, y, z - 1);
      this.schedule(x, y + 1, z); this.schedule(x, y - 1, z);
      // Cells above-and-beside rest on this one, which decides whether they
      // spread sideways.
      this.schedule(x + 1, y + 1, z); this.schedule(x - 1, y + 1, z);
      this.schedule(x, y + 1, z + 1); this.schedule(x, y + 1, z - 1);
    }

    pending() {
      return Array.from(this.queue.values());
    }

    // Water can run into air, torches and other flowing water.
    replaceable(id) {
      return id === 0 || id === TORCH_ID || isFlowingWater(id);
    }

    // Water only spreads sideways from a cell that can't pour downward.
    rests(x, y, z) {
      return !this.replaceable(this.get(x, y - 1, z));
    }

    desired(x, y, z) {
      if (IS_WATER[this.get(x, y + 1, z)]) return FALLING_WATER_ID;
      let best = 99, sources = 0;
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      for (const [dx, dz] of dirs) {
        const n = this.get(x + dx, y, z + dz);
        if (!IS_WATER[n] || !this.rests(x + dx, y, z + dz)) continue;
        if (n === WATER_ID) sources++;
        const level = (n === WATER_ID || n === FALLING_WATER_ID) ? 0 : n - FLOW_BASE + 1;
        if (level < best) best = level;
      }
      // Two still-water neighbours over solid ground make a new source, so a
      // hole dug at the edge of a lake fills up properly.
      if (sources >= 2 && this.rests(x, y, z)) return WATER_ID;
      return best + 1 <= FLOW_MAX ? FLOW_BASE + best : 0;
    }

    // Advance the water. Each call does nothing until a step is due, then
    // updates at most maxPerStep cells; the rest wait for the next step.
    // Returns how many blocks changed.
    step(dt) {
      this.timer += dt;
      if (this.timer < FLOW_STEP_SECONDS || this.queue.size === 0) return 0;
      this.timer = 0;
      const batch = [];
      for (const [key, c] of this.queue) {
        batch.push(c);
        this.queue.delete(key);
        if (batch.length >= this.maxPerStep) break;
      }
      let changed = 0;
      for (const [x, y, z] of batch) {
        const cur = this.get(x, y, z);
        if (!this.replaceable(cur)) continue;
        const want = this.desired(x, y, z);
        if (want === cur) continue;
        if (want === 0 && !isFlowingWater(cur)) continue; // dry air stays air, torches stay put
        if (cur === TORCH_ID) this.washAway(x, y, z, cur);
        this.set(x, y, z, want);
        this.scheduleAround(x, y, z);
        changed++;
      }
      return changed;
    }
  }

  // ---- Arrows ---------------------------------------------------------------
  const ARROW_GRAVITY = 20;
  const ARROW_LIFETIME = 8;
  const SKELETON_ARROW_SPEED = 24;
  const SKELETON_ARROW_DAMAGE = 3;   // against a 20-health player
  const SKELETON_AIM_ERROR = 0.07;   // radians of random wobble, so some miss
  const SKELETON_RANGE = 18;
  const SKELETON_KEEP_AWAY = 7;      // backs off if you get closer than this

  // Velocity to hit (tx, ty, tz) from (x, y, z) at `speed`, allowing for the
  // drop over the flight time, plus a random aim error of up to `wobble` rad.
  function aimArrow(x, y, z, tx, ty, tz, speed, wobble) {
    const dx = tx - x, dz = tz - z;
    const flat = Math.hypot(dx, dz) || 0.001;
    const t = flat / speed;
    let yaw = Math.atan2(dx, dz) + (Math.random() * 2 - 1) * wobble;
    let pitch = Math.atan2(ty - y + 0.5 * ARROW_GRAVITY * t * t, flat) + (Math.random() * 2 - 1) * wobble;
    return {
      vx: Math.sin(yaw) * Math.cos(pitch) * speed,
      vy: Math.sin(pitch) * speed,
      vz: Math.cos(yaw) * Math.cos(pitch) * speed
    };
  }

  // Advance an arrow; calls hit(x, y, z) after each small sub-step so fast
  // arrows can't skip through a mob. Returns 'block' if it stuck into the
  // world, whatever hit() returned if that was truthy, or null.
  function stepArrow(a, dt, isSolid, hit) {
    const speed = Math.hypot(a.vx, a.vy, a.vz);
    const n = Math.max(1, Math.ceil(speed * dt / 0.25));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      a.vy -= ARROW_GRAVITY * h;
      const nx = a.x + a.vx * h, ny = a.y + a.vy * h, nz = a.z + a.vz * h;
      if (isSolid(Math.floor(nx), Math.floor(ny), Math.floor(nz)) || ny < MIN_Y + 2) return 'block';
      a.x = nx; a.y = ny; a.z = nz;
      if (hit) {
        const r = hit(a.x, a.y, a.z);
        if (r) return r;
      }
    }
    return null;
  }

  // Is point (x, y, z) inside the body of an entity standing at (ex, ey, ez)?
  function insideBody(x, y, z, ex, ey, ez, tall) {
    const hw = tall ? 0.42 : 0.55;
    return Math.abs(x - ex) < hw && Math.abs(z - ez) < hw && y > ey - 0.05 && y < ey + (tall ? 1.95 : 1.15);
  }

  // How a hostile with a target moves this step and whether it attacks:
  // zombies close in for melee; skeletons hang back and shoot.
  function hostilePlan(m, dt, dist, canSeeTarget) {
    if (m.type === 'skeleton') {
      if (m.shootCd > 0) m.shootCd -= dt;
      let moveSpd = 0;
      if (dist > SKELETON_RANGE - 4) moveSpd = HOSTILE_STATS.skeleton.chaseSpeed;
      else if (dist < SKELETON_KEEP_AWAY) moveSpd = -1.6;
      let shoot = false;
      if (dist < SKELETON_RANGE && !(m.shootCd > 0) && canSeeTarget()) {
        shoot = true;
        m.shootCd = 1.7 + Math.random() * 0.9;
      }
      return { moveSpd, shoot, melee: false };
    }
    return { moveSpd: dist < 0.9 ? 0 : HOSTILE_STATS[m.type].chaseSpeed, shoot: false, melee: true };
  }

  function isNightTime(timeOfDay) {
    return timeOfDay > 0.54 && timeOfDay < 0.96;
  }

  class Terrain {
    constructor(seed) {
      this.seed = seed;
    }

      // Pure integer hash (Math.imul, no Math.sin): every browser and the server
      // compute exactly the same bits, so everyone sees the same terrain.
      // Inputs may be fractional, so they are quantised to 1/64 first.
      hash2(x, z) {
        const xi = Math.floor(x * 64) | 0;
        const zi = Math.floor(z * 64) | 0;
        let h = Math.imul(this.seed | 0, 0x9e3779b1) ^ Math.imul(xi, 0x85ebca6b);
        h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
        h ^= Math.imul(zi, 0xc2b2ae35);
        h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
        h ^= h >>> 16;
        return (h >>> 0) / 4294967296;
      }

      noise2D(x, z) {
        const ix = Math.floor(x), iz = Math.floor(z);
        const fx = x - ix, fz = z - iz;
        const ux = fx * fx * (3 - 2 * fx);
        const uz = fz * fz * (3 - 2 * fz);
        const a = this.hash2(ix, iz);
        const b = this.hash2(ix + 1, iz);
        const c = this.hash2(ix, iz + 1);
        const d = this.hash2(ix + 1, iz + 1);
        return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
      }

      fbm(x, z) {
        let val = 0, amp = 0.5, freq = 0.028;
        for (let i = 0; i < 4; i++) {
          val += this.noise2D(x * freq, z * freq) * amp;
          freq *= 2.05;
          amp *= 0.5;
        }
        return val;
      }

      getBiome(wx, wz) {
        const temp = this.noise2D(wx * 0.012 + 40, wz * 0.012 - 20);
        const moist = this.noise2D(wx * 0.012 - 80, wz * 0.012 + 60);
        if (temp > 0.68) return 'Desert';
        if (temp < 0.28) return 'Snow Taiga';
        if (moist > 0.56) return 'Forest';
        return 'Plains';
      }

      // 0 outside the mountain, rising smoothly to 1 at its summit.
      mountainFactor(wx, wz) {
        const t = 1 - Math.hypot(wx - MOUNTAIN.x, wz - MOUNTAIN.z) / MOUNTAIN.radius;
        return t <= 0 ? 0 : t * t * (3 - 2 * t);
      }

      // The river runs west to east across the whole world, meandering around
      // z = RIVER.z, just south of spawn.
      riverCenterZ(wx) {
        return RIVER.z + Math.sin(wx * 0.011) * 24 + Math.sin(wx * 0.029 + 1.7) * 10;
      }

      getSurfaceHeight(wx, wz) {
        const biome = this.getBiome(wx, wz);
        const hNorm = this.fbm(wx, wz);
        let h = biome === 'Desert' ? 12 + hNorm * 9 : 11 + hNorm * 16;

        // Corner mountain: a broad cone with ridged noise so its flanks have
        // spurs and gullies rather than a perfectly smooth slope.
        const m = this.mountainFactor(wx, wz);
        if (m > 0) {
          const ridge = 1 - Math.abs(this.noise2D(wx * 0.045 + 300, wz * 0.045 - 300) * 2 - 1);
          h += Math.pow(m, 1.35) * MOUNTAIN.height * (0.78 + 0.32 * ridge);
        }

        // River: a channel below sea level (so the existing water fill floods
        // it), with banks that ease the land down to the water.
        const dist = Math.abs(wz - this.riverCenterZ(wx));
        if (dist < RIVER.halfWidth) {
          h = SEA_LEVEL - 1 - 3 * (1 - dist / RIVER.halfWidth);
        } else if (dist < RIVER.halfWidth + RIVER.bank && h > SEA_LEVEL) {
          const t = (dist - RIVER.halfWidth) / RIVER.bank;
          h = SEA_LEVEL + (h - SEA_LEVEL) * t * t * (3 - 2 * t);
        }

        return Math.min(MAX_Y - 4, Math.floor(h));
      }

      carveStructures(data, cx, cz) {
        const idx = (lx, y, lz) => ((y - MIN_Y) * CHUNK_SIZE + lz) * CHUNK_SIZE + lx;
        const setLocal = (wx, y, wz, blockId) => {
          if (y <= MIN_Y + 1 || y >= MAX_Y) return;
          if (wx <= WORLD_MIN_BOUND || wx >= WORLD_MAX_BOUND || wz <= WORLD_MIN_BOUND || wz >= WORLD_MAX_BOUND) return;
          const lx = wx - cx * CHUNK_SIZE;
          const lz = wz - cz * CHUNK_SIZE;
          if (lx >= 0 && lx < CHUNK_SIZE && lz >= 0 && lz < CHUNK_SIZE) {
            data[idx(lx, y, lz)] = blockId;
          }
        };

        // 1. Structured Underground Mineshafts (Oak Plank floors, Log pillars, Glow Lanterns, Rich Ores)
        const shafts = [
          { x0: -26, z0: -18, y: -18, len: 54, axis: 'x' },
          { x0: 14,  z0: -34, y: -32, len: 58, axis: 'z' },
          { x0: -44, z0: 22,  y: -46, len: 62, axis: 'x' }
        ];
        for (const s of shafts) {
          for (let step = -2; step <= s.len; step++) {
            const sx = s.axis === 'x' ? s.x0 + step : s.x0;
            const sz = s.axis === 'z' ? s.z0 + step : s.z0;
            for (let dx = -2; dx <= 2; dx++) {
              for (let dz = -2; dz <= 2; dz++) {
                for (let dy = 0; dy <= 3; dy++) {
                  setLocal(sx + dx, s.y + dy, sz + dz, 0);
                }
                setLocal(sx + dx, s.y - 1, sz + dz, 6); // Oak Plank walkway
              }
            }
            if (step > 0 && step < s.len && step % 6 === 0) {
              if (s.axis === 'x') {
                for (let dy = 0; dy <= 3; dy++) {
                  setLocal(sx, s.y + dy, sz - 2, 5);
                  setLocal(sx, s.y + dy, sz + 2, 5);
                }
                for (let dz = -2; dz <= 2; dz++) setLocal(sx, s.y + 3, sz + dz, 6);
                setLocal(sx, s.y + 2, sz, 24); // Glow Lantern
              } else {
                for (let dy = 0; dy <= 3; dy++) {
                  setLocal(sx - 2, s.y + dy, sz, 5);
                  setLocal(sx + 2, s.y + dy, sz, 5);
                }
                for (let dx = -2; dx <= 2; dx++) setLocal(sx + dx, s.y + 3, sz, 6);
                setLocal(sx, s.y + 2, sz, 24); // Glow Lantern
              }
            }
            if (step % 12 === 0) {
              for (let ox = -1; ox <= 1; ox++) {
                for (let oz = -1; oz <= 1; oz++) {
                  setLocal(sx + ox, s.y - 2, sz + oz, (s.y < -25) ? 19 : 18); // Diamond / Gold vein
                }
              }
            }
          }
        }

        // 2. Surface Landmark A: Watchtower Outpost at (28, -18)
        const tx = 28, tz = -18;
        const tBase = Math.max(SEA_LEVEL + 2, this.getSurfaceHeight(tx, tz));
        for (let dx = -3; dx <= 3; dx++) {
          for (let dz = -3; dz <= 3; dz++) {
            for (let dy = -2; dy <= 0; dy++) setLocal(tx + dx, tBase + dy, tz + dz, 4);
            for (let dy = 1; dy <= 6; dy++) setLocal(tx + dx, tBase + dy, tz + dz, 0);
          }
        }
        for (let dy = 1; dy <= 7; dy++) {
          setLocal(tx - 3, tBase + dy, tz - 3, 5);
          setLocal(tx + 3, tBase + dy, tz - 3, 5);
          setLocal(tx - 3, tBase + dy, tz + 3, 5);
          setLocal(tx + 3, tBase + dy, tz + 3, 5);
        }
        for (let dx = -3; dx <= 3; dx++) {
          for (let dz = -3; dz <= 3; dz++) {
            setLocal(tx + dx, tBase + 4, tz + dz, 6);
            if (Math.abs(dx) === 3 || Math.abs(dz) === 3) {
              setLocal(tx + dx, tBase + 8, tz + dz, 14);
            }
          }
        }
        setLocal(tx, tBase + 1, tz, 12); // Crafting Table inside outpost
        setLocal(tx + 1, tBase + 1, tz, 24); // Glow Lantern

        // 3. Surface Landmark B: Ancient Temple at (-32, -28)
        const ax = -32, az = -28;
        const aBase = Math.max(SEA_LEVEL + 2, this.getSurfaceHeight(ax, az));
        for (let dx = -4; dx <= 4; dx++) {
          for (let dz = -4; dz <= 4; dz++) {
            for (let dy = -2; dy <= 0; dy++) setLocal(ax + dx, aBase + dy, az + dz, 14);
            for (let dy = 1; dy <= 5; dy++) setLocal(ax + dx, aBase + dy, az + dz, 0);
          }
        }
        for (let dy = 1; dy <= 5; dy++) {
          setLocal(ax - 4, aBase + dy, az - 4, 3);
          setLocal(ax + 4, aBase + dy, az - 4, 3);
          setLocal(ax - 4, aBase + dy, az + 4, 3);
          setLocal(ax + 4, aBase + dy, az + 4, 3);
        }
        for (let dx = -4; dx <= 4; dx++) {
          for (let dz = -4; dz <= 4; dz++) setLocal(ax + dx, aBase + 6, az + dz, 14);
        }
        setLocal(ax, aBase + 1, az, 19); // Diamond Ore centerpiece
        setLocal(ax - 1, aBase + 1, az, 18); // Gold Ore treasure
      }

    // Raw blocks of one chunk, before any player edits.
    generateChunkData(cx, cz) {
        const data = new Uint8Array(CHUNK_SIZE * CHUNK_HEIGHT * CHUNK_SIZE);
        const idx = (lx, y, lz) => ((y - MIN_Y) * CHUNK_SIZE + lz) * CHUNK_SIZE + lx;

        for (let lx = 0; lx < CHUNK_SIZE; lx++) {
          for (let lz = 0; lz < CHUNK_SIZE; lz++) {
            const wx = cx * CHUNK_SIZE + lx;
            const wz = cz * CHUNK_SIZE + lz;

            // Solid World Barrier walls around outer perimeter
            if (wx <= WORLD_MIN_BOUND || wx >= WORLD_MAX_BOUND || wz <= WORLD_MIN_BOUND || wz >= WORLD_MAX_BOUND) {
              for (let y = MIN_Y; y < MAX_Y; y++) {
                data[idx(lx, y, lz)] = y === MIN_Y ? 11 : 23;
              }
              continue;
            }

            const biome = this.getBiome(wx, wz);
            const surfaceY = this.getSurfaceHeight(wx, wz);
            // Jittered so the tree line and snow line aren't ruler-straight.
            const jitter = Math.floor(this.hash2(wx * 0.37, wz * 0.41) * 4) - 2;
            const snowy = surfaceY >= SNOW_LINE + jitter;
            const rocky = !snowy && surfaceY >= STONE_LINE + jitter;

            for (let y = MIN_Y; y < MAX_Y; y++) {
              if (y <= MIN_Y + 1) {
                data[idx(lx, y, lz)] = 11; // Solid Bedrock floor
                continue;
              }

              if (y <= surfaceY) {
                // Underground caves
                if (y < surfaceY - 4) {
                  const cave = this.noise2D(wx * 0.085 + y * 0.14, wz * 0.085 - y * 0.14);
                  if (cave > 0.77) {
                    data[idx(lx, y, lz)] = 0;
                    continue;
                  }
                }

                if (y === surfaceY) {
                  if (snowy) data[idx(lx, y, lz)] = 20;
                  else if (rocky) data[idx(lx, y, lz)] = 3;
                  else if (surfaceY <= SEA_LEVEL + 1 || biome === 'Desert') data[idx(lx, y, lz)] = 8;
                  else if (biome === 'Snow Taiga') data[idx(lx, y, lz)] = 20;
                  else data[idx(lx, y, lz)] = 1;
                } else if (y >= surfaceY - 3) {
                  data[idx(lx, y, lz)] = (snowy || rocky) ? 3 : (biome === 'Desert' ? 8 : 2);
                } else {
                  const oreRoll = this.hash2(wx * 3.1 + y * 17.3, wz * 5.7 - y * 11.1);
                  if (y < -28 && oreRoll > 0.962) data[idx(lx, y, lz)] = 19; // Diamond Ore
                  else if (y < -12 && oreRoll > 0.945) data[idx(lx, y, lz)] = 18; // Gold Ore
                  else if (oreRoll > 0.925) data[idx(lx, y, lz)] = 17; // Iron Ore
                  else if (oreRoll > 0.895) data[idx(lx, y, lz)] = 16; // Coal Ore
                  else data[idx(lx, y, lz)] = y < -24 ? 22 : 3; // Deepslate or Stone
                }
              } else if (y <= SEA_LEVEL) {
                data[idx(lx, y, lz)] = 9; // Water
              }
            }
          }
        }

        // Carve underground mineshafts & surface landmarks
        this.carveStructures(data, cx, cz);

        // Trees
        for (let lx = 2; lx < CHUNK_SIZE - 2; lx++) {
          for (let lz = 2; lz < CHUNK_SIZE - 2; lz++) {
            const wx = cx * CHUNK_SIZE + lx;
            const wz = cz * CHUNK_SIZE + lz;
            if (wx <= WORLD_MIN_BOUND + 3 || wx >= WORLD_MAX_BOUND - 3 || wz <= WORLD_MIN_BOUND + 3 || wz >= WORLD_MAX_BOUND - 3) continue;
            const biome = this.getBiome(wx, wz);
            if (biome === 'Desert') continue;
            const surfaceY = this.getSurfaceHeight(wx, wz);
            if (surfaceY <= SEA_LEVEL + 1 || surfaceY >= STONE_LINE - 2) continue;
            const topBlock = data[idx(lx, surfaceY, lz)];
            if (topBlock !== 1 && topBlock !== 20) continue;

            const treeChance = biome === 'Forest' ? 0.055 : 0.014;
            if (this.hash2(wx * 1.9, wz * 2.3) < treeChance) {
              const trunkH = 4 + Math.floor(this.hash2(wx, wz) * 2);
              for (let ty = 1; ty <= trunkH; ty++) {
                if (surfaceY + ty < MAX_Y) data[idx(lx, surfaceY + ty, lz)] = 5;
              }
              for (let dy = trunkH - 1; dy <= trunkH + 1; dy++) {
                const rad = dy === trunkH + 1 ? 1 : 2;
                for (let dx = -rad; dx <= rad; dx++) {
                  for (let dz = -rad; dz <= rad; dz++) {
                    if (Math.abs(dx) === rad && Math.abs(dz) === rad && dy === trunkH + 1) continue;
                    const ly = surfaceY + dy;
                    if (ly < MAX_Y && data[idx(lx + dx, ly, lz + dz)] === 0) {
                      data[idx(lx + dx, ly, lz + dz)] = 7;
                    }
                  }
                }
              }
            }
          }
        }
      return data;
    }
  }

  const api = {
    CHUNK_SIZE, WORLD_RADIUS_CHUNKS, MIN_Y, MAX_Y, CHUNK_HEIGHT, SEA_LEVEL,
    MOUNTAIN, STONE_LINE, SNOW_LINE, RIVER, WORLD_MIN_BOUND, WORLD_MAX_BOUND,
    TORCH_ID, WATER_ID, FURNACE_ID, DAY_LENGTH_SECONDS,
    SMELT_RECIPES, FUEL_VALUES, SMELT_SECONDS, furnaceCanOutput, tickFurnace,
    FLOW_BASE, FLOW_MAX, FALLING_WATER_ID, FLOW_STEP_SECONDS, IS_WATER, isFlowingWater, waterHeight, WaterFlow,
    ARROW_ID, BOW_ID, rollMobDrops, moveMob, MOB_JUMP,
    ARROW_GRAVITY, ARROW_LIFETIME, SKELETON_ARROW_SPEED, SKELETON_ARROW_DAMAGE, SKELETON_AIM_ERROR,
    aimArrow, stepArrow, insideBody, hostilePlan,
    PASSIVE_TYPES, HOSTILE_TYPES, MOB_TYPES, MOB_SPAWN_MIN, MOB_SPAWN_MAX, MOB_LEASH,
    NIGHT_HOSTILE_CAP, HOSTILE_SPAWN_INTERVAL, HOSTILE_SPAWN_MIN, HOSTILE_SPAWN_MAX,
    DAWN_POOF_SPREAD, AGGRO_RADIUS, AGGRO_RADIUS_SNEAK, AGGRO_LOSE, HOSTILE_STATS, MOB_DROPS,
    isNightTime, Terrain
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoxelShared = api;
})(typeof window !== 'undefined' ? window : globalThis);
