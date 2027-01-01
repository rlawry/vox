// Shared by the browser (loaded with <script>) and the LAN server (require()).
// Everything both sides must agree on lives here: world size, terrain
// generation, and the rules for mobs and furnaces. If the browser and server
// disagreed on any of it, players would see mobs walking through hills.
(function (root) {
  'use strict';

  const CHUNK_SIZE = 16;
  // The world was 81x81 chunks (about 1300 blocks across). It was then grown
  // by about 1000 blocks on every side: the old land is kept exactly as it
  // was, and the new ring around it is flatter, with deeper oceans. Then it was
  // grown by another 1000 or so, again keeping all the land there was: the
  // newest ring holds the three whimsical biomes (see farColumn).
  const WORLD_RADIUS_CHUNKS = 166; // 333x333 chunks = 5328x5328 blocks
  const MID_RADIUS_CHUNKS = 103;   // where the edge was before that
  const OLD_RADIUS_CHUNKS = 40;
  const MIN_Y = -64;
  const MAX_Y = 80; // room for the corner mountain's peak
  const CHUNK_HEIGHT = MAX_Y - MIN_Y;
  const SEA_LEVEL = 12;
  // A tall mountain in the north-east corner (+X, -Z) of the world.
  // Altitude bands on high ground: bare stone, then a snow cap.
  const STONE_LINE = 42;
  const SNOW_LINE = 58;
  // A river across the middle of the world, from the west wall to the east.
  const WORLD_MIN_BOUND = -WORLD_RADIUS_CHUNKS * CHUNK_SIZE + 1;
  const WORLD_MAX_BOUND = (WORLD_RADIUS_CHUNKS + 1) * CHUNK_SIZE - 2;
  // Where the edge of the world used to be. Inside these, terrain is made by
  // the original recipe, so every block players already changed still fits.
  const OLD_MIN_BOUND = -OLD_RADIUS_CHUNKS * CHUNK_SIZE + 1;
  const OLD_MAX_BOUND = (OLD_RADIUS_CHUNKS + 1) * CHUNK_SIZE - 2;
  const MID_MIN_BOUND = -MID_RADIUS_CHUNKS * CHUNK_SIZE + 1;
  const MID_MAX_BOUND = (MID_RADIUS_CHUNKS + 1) * CHUNK_SIZE - 2;

  // ---- The whimsical biomes' blocks -------------------------------------------
  const WHIMSY = ['Lollipop Hills', 'Glowcap Hollow', 'Patchwork Prairie'];
  const QUILT = 12; // blocks along one patch of the quilt
  const SUGAR_GRASS_ID = 114, CANDY_CANE_ID = 115, CHERRY_CANDY_ID = 116, MINT_CANDY_ID = 117, GUMDROP_ID = 118;
  const MOON_MOSS_ID = 119, GLOWCAP_STEM_ID = 120, VIOLET_CAP_ID = 121, AZURE_CAP_ID = 122, GLOWCAP_SPROUT_ID = 123;
  const QUILT_BASE = 124; // 124-127, one per pattern
  const PINK_YARN_ID = 128, TEAL_YARN_ID = 129, BUTTON_ID = 130;
  const GUMDROP_CANDY_ID = 131; // the sweet a gumdrop block breaks into
  // Small lollipops. A wild one starts to fizz when anybody comes within
  // LOLLY_REACH and blows up LOLLY_FUSE seconds later, hurting everyone within
  // LOLLY_RADIUS the same: enough to kill, except that full diamond armor (80%
  // blocked) and full health leaves exactly one heart. A raised shield facing
  // it stops the blast; digging it up in time stops it going off and gives a
  // Boom Lollipop. Planted by a player, that one also waits for somebody to come
  // close and fizzes, but it breaks no blocks and only stings (popDamage).
  const WILD_LOLLY_ID = 132, BOOM_LOLLY_ID = 133;
  const LOLLY_REACH = 3, LOLLY_FUSE = 1.5, LOLLY_RADIUS = 8, LOLLY_DAMAGE = 90;
  const POP_RADIUS = 6, POP_DAMAGE = 10; // TNT does up to 22
  function popDamage(d) {
    return d >= POP_RADIUS ? 0 : Math.max(1, Math.round(POP_DAMAGE * (1 - d / POP_RADIUS)));
  }
  const LOLLY_STICKY = 0.4; // how much of your speed is left while it fizzes at you
  const CAP_LIGHT = 22, SPROUT_LIGHT = 12;
  const BOUNCY = new Uint8Array(256); // landing on these throws you back up
  BOUNCY[VIOLET_CAP_ID] = BOUNCY[AZURE_CAP_ID] = 1;
  const SOFT = new Uint8Array(256);   // and falling onto these never hurts
  SOFT[MOON_MOSS_ID] = SOFT[PINK_YARN_ID] = SOFT[TEAL_YARN_ID] = 1;
  for (let i = 0; i < 4; i++) SOFT[QUILT_BASE + i] = 1;

  // ---- The sky fortress -----------------------------------------------------
  // A hunk of rock floating high over the north-east corner, hollow inside,
  // with a Rainbow Egg in the hollow and StickPowMan spinning on its top.
  const SKY_FORTRESS = { x: 1400, z: -1400, top: 66, cavityY: 54 };
  // Sky rocks: flat slabs of the same rock, high in the sky all over the world,
  // about one in every SKY_ROCK_CELL x SKY_ROCK_CELL square, with emeralds in
  // them. Emeralds also sit on the very tops of some mountains.
  const EMERALD_ORE_ID = 176, EMERALD_ID = 39;
  const SKY_ROCK_CELL = 750, SKY_ROCK_TOP = 71, SKY_ROCK_GEMS = 16;
  const PEAK_HEIGHT = 60, PEAK_RADIUS = 24, PEAK_CHANCE = 0.5;
  const BONE_LUCK = 1 / 3;      // a fox or wolf given a bone brings an emerald this often
  const BONE_FULL = 300;        // and then isn't hungry for this many seconds
  const BISCUIT_ID = 56;        // Everburning Biscuit (StickPowMan's drop)
  const EGG_ID = 57;            // Rainbow Egg
  const INCUBATOR_ID = 58;      // a campfire that keeps an egg warm
  const INCUBATOR_EGG_ID = 59;  // an incubator with the egg sitting in it
  const STICKPOWMAN = 'StickPowMan';
  const STICKPOWMAN_HP = 300;
  const STICKPOWMAN_HEIGHT = 3;
  const STICKPOWMAN_RANGE = 40;      // shoots at players this close (and in sight)
  const STICKPOWMAN_VOLLEY = 1.0;    // seconds between volleys
  const STICKPOWMAN_ARROWS = 3;      // arrows per player per volley
  const STICKPOWMAN_ARROW_DAMAGE = 2;
  const STICKPOWMAN_KNOCKBACK = 2.6; // times a normal hit's shove
  const STICKPOWMAN_LIFT = 7.5;      // and it throws you up off your feet

  // ---- The Whoopsie_Bird -----------------------------------------------------
  // The Rainbow Egg hatches after HATCH_SECONDS in a lit incubator: out steps a
  // giant blocky falcon that trades. Its Tome of Reason sends players to dig
  // up a chest of Goose Eggs near each far corner of the world. Each of the
  // four kinds eaten makes it furious, with its own attack effects, until it is
  // beaten down to 1 health. Once it has calmed down after the fourth, its
  // Blessing trades open up.
  const HATCH_SECONDS = 60;
  const WHOOPSIE = 'Whoopsie_Bird';
  const WHOOPSIE_HP = 450;
  const WHOOPSIE_ROUND_HP = [900, 1100, 1300, 1800]; // its health in the 1st to 4th fight: long, so the silliness gets its turn
  const WHOOPSIE_HEIGHT = 8.7;
  const WHOOPSIE_HEIGHT_BIG = 13;    // in the 4th fight its neck and head grow enormous
  const WHOOPSIE_HALF = 2.4;         // half its width, for hits
  const WHOOPSIE_RANGE = 40;         // when furious, goes after players this close
  const WHOOPSIE_PECK_DAMAGE = 2;     // gentle: its attacks mess with your screen instead
  const WHOOPSIE_WING_DAMAGE = 2;
  const WHOOPSIE_WING_RADIUS = 10;   // its wing attack hits everyone this close
  const WHOOPSIE_FOOT = 1;           // it needs this many blocks of room either side of its middle
  const TOME_ID = 94;                // Tome of Reason
  const GOOSE_EGG_IDS = [95, 96, 97, 98]; // one kind buried near each corner
  const GOOSE_EAT_RANGE = 20;        // eating a new kind needs everyone online this close to the bird
  const MAGIC_BEANS_ID = 100;        // what a chest guard drops: they do nothing at all
  const GUARD_BEANS = [3, 6];        // how many (from, to)
  // The second round: once the first four eggs are fought over, a second book,
  // The Tome of Rea2ons, sends players to the middle of each edge of the
  // world. Three StickPowMen stand guard at each spot; beat all three and a
  // glass pillar grows out of the ground with a chest of Goose Eggs on top.
  // Before each of these fights everyone has to hear the bird out, and it has
  // twice the health. After the fourth the second set of blessings opens.
  const TOME2_ID = 171;
  const GOOSE2_EGG_IDS = [172, 173, 174, 175]; // north, east, south, west; kinds 4-7
  const EDGE_DISTANCE = 2600;        // how far out the spots are
  const EDGE_GUARDS = 3;
  const PILLAR_TOP = 75;             // the highest glass; the chest stands on it
  const WHOOPSIE_ROUND2_HP = WHOOPSIE_ROUND_HP.map(hp => hp * 2);
  const TALK_RANGE = 60;             // everyone this close to the bird has to listen
  // Blessings the bird can put on a weapon, a bow or a piece of armor. The
  // second line needs the second round.
  const BLESSING_KEYS = ['might', 'giant', 'sparkle', 'guard', 'feather', 'deepsight',
    'swift', 'extrasparkle', 'aim', 'punch', 'flame'];
  // Keep only blessing names we know, each once.
  function cleanBlessings(bl) {
    if (!Array.isArray(bl)) return null;
    const out = BLESSING_KEYS.filter(k => bl.includes(k));
    return out.length ? out : null;
  }

  const TORCH_ID = 25;
  const WATER_ID = 9;
  const FURNACE_ID = 13;
  // Climbing: a ladder (sticks + string) or a rope (lots of string). Both can
  // be walked into; standing in one lets you climb up and down.
  const STRING_ID = 55;
  const LADDER_ID = 74;
  const ROPE_ID = 75;
  // Blocks with no collision: you, mobs, arrows and hits pass through them.
  // A torch put on the side of a block leans out from it. One id per wall it
  // hangs on: 76 + index of [+x, -x, +z, -z]. They all drop a normal torch.
  const WALL_TORCH_BASE = 76;
  const WALL_TORCH_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const IS_TORCH = new Uint8Array(256);
  IS_TORCH[TORCH_ID] = 1;
  for (let i = 0; i < 4; i++) IS_TORCH[WALL_TORCH_BASE + i] = 1;
  // Beds: the Bed item (70) is placed as two half-height blocks, a foot and a
  // head, lying along one of BED_DIRS (the direction from foot to head).
  // id = BED_BASE + dir * 2 + (head ? 1 : 0). Old single-block beds (70)
  // already in a world keep working as beds.
  const BED_ID = 70;
  const BED_BASE = 104;              // 104-111 (82-93 are armor)
  const BED_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const IS_BED = new Uint8Array(256);
  IS_BED[BED_ID] = 1;
  for (let i = 0; i < 8; i++) IS_BED[BED_BASE + i] = 1;
  const bedId = (dir, head) => BED_BASE + dir * 2 + (head ? 1 : 0);
  // { dir, head } of a two-block bed half, or null (old beds and other blocks).
  function bedPart(id) {
    if (id < BED_BASE || id >= BED_BASE + 8) return null;
    return { dir: (id - BED_BASE) >> 1, head: ((id - BED_BASE) & 1) === 1 };
  }
  // The other half of a two-block bed: [x, y, z, id it should have], or null.
  function bedOtherHalf(x, y, z, id) {
    const p = bedPart(id);
    if (!p) return null;
    const [dx, dz] = BED_DIRS[p.dir];
    const s = p.head ? -1 : 1;
    return [x + dx * s, y, z + dz * s, bedId(p.dir, !p.head)];
  }
  // Doors: the Door item (69) is placed as two halves, one on top of the other:
  // a thin panel along one edge of the cell. dir (into BED_DIRS) is the way the
  // player faced when placing it. Closed, the panel stands across the near edge;
  // open, it has swung on its left-hand hinge to lie along the left edge.
  // id = DOOR_BASE + dir * 4 + (open ? 2 : 0) + (top ? 1 : 0).
  const DOOR_ID = 69;
  const DOOR_BASE = 134;             // 134-149
  const DOOR_THICK = 3 / 16;
  const IS_DOOR = new Uint8Array(256);
  for (let i = 0; i < 16; i++) IS_DOOR[DOOR_BASE + i] = 1;
  const doorId = (dir, open, top) => DOOR_BASE + dir * 4 + (open ? 2 : 0) + (top ? 1 : 0);
  // { dir, open, top } of a door half, or null for any other block.
  function doorPart(id) {
    if (!IS_DOOR[id]) return null;
    const k = id - DOOR_BASE;
    return { dir: k >> 2, open: (k & 2) !== 0, top: (k & 1) === 1 };
  }
  // Are these the two halves of one door (open or not)?
  function sameDoor(idA, idB) {
    const a = doorPart(idA), b = doorPart(idB);
    return !!a && !!b && a.dir === b.dir && a.top !== b.top;
  }
  // Where a door half's panel is inside its cell: [x0, z0, x1, z1].
  const DOOR_PANELS = [];
  for (let i = 0; i < 16; i++) {
    const [fx, fz] = BED_DIRS[i >> 2];
    // The edge it lies along: the near one, or the left one when open.
    const [ex, ez] = (i & 2) ? [fz, -fx] : [-fx, -fz];
    DOOR_PANELS.push([ex > 0 ? 1 - DOOR_THICK : 0, ez > 0 ? 1 - DOOR_THICK : 0,
                      ex < 0 ? DOOR_THICK : 1, ez < 0 ? DOOR_THICK : 1]);
  }
  const doorPanel = (id) => DOOR_PANELS[id - DOOR_BASE];
  // Is world point (x, z) inside the panel of door block `id` in its cell?
  function inDoorPanel(id, x, z) {
    const p = doorPanel(id), lx = x - Math.floor(x), lz = z - Math.floor(z);
    return lx >= p[0] && lx <= p[2] && lz >= p[1] && lz <= p[3];
  }
  // Signs: the Sign item (150) is planted as a plank on a stick, turned to one
  // of 16 headings so that its writing faces whoever planted it.
  // id = SIGN_BASE + heading. What it says is kept on the world: "x,y,z" ->
  // { lines: [three strings] }.
  const SIGN_ID = 150;
  const SIGN_BASE = 151;             // 151-166
  const SIGN_ROWS = 3, SIGN_CHARS = 15;
  const IS_SIGN = new Uint8Array(256);
  for (let i = 0; i < 16; i++) IS_SIGN[SIGN_BASE + i] = 1;
  const signId = (yaw) => SIGN_BASE + (((Math.round(yaw / (Math.PI / 8)) % 16) + 16) % 16);
  const signYaw = (id) => (id - SIGN_BASE) * (Math.PI / 8);
  // Exactly three rows of plain text, none too long, whatever comes in.
  function cleanSignLines(lines) {
    return Array.from({ length: SIGN_ROWS }, (_, i) => {
      const s = Array.isArray(lines) && typeof lines[i] === 'string' ? lines[i] : '';
      return Array.from(s.slice(0, 200).replace(/[\u0000-\u001f\u007f]/g, '')).slice(0, SIGN_CHARS).join('').trimEnd();
    });
  }

  // ---- Monorail ----------------------------------------------------------------
  // A track block is a slim beam, not a full block. There are two ids, one laid
  // along X and one along Z, but that only matters for a piece on its own: a
  // piece joins every track next to it, level or one block up or down, and
  // bends or slopes to meet it. Nothing about its shape is saved; it is always
  // worked out from the blocks around it, so both sides agree.
  // A "link" is a side a piece is joined on: { d: index into RAIL_DIRS,
  // s: 1 if the track there is a block higher, -1 lower, 0 level }. One with
  // end: true is where the track just stops.
  const RAIL_ID = 177, RAIL_Z_ID = 178; // the item and the X one; the Z one
  const SLED_ID = 179;                  // an item only; placed, it is a mob of type 'sled'
  const IS_RAIL = new Uint8Array(256);
  IS_RAIL[RAIL_ID] = IS_RAIL[RAIL_Z_ID] = 1;
  const RAIL_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]]; // d ^ 1 is the opposite way
  const SLED_SPEED = 16;                // the fastest you can drive one: 2 x a sprint (a pig does 12)
  // A blast next to a sled hurts neither it, its rider nor the track, but
  // shoots it away: at up to 7 x a sprint for TNT and 4.5 x for a lollipop.
  // That is for one within SLED_BLAST_FULL blocks; it fades out to the radius.
  const SLED_TNT_SPEED = 56, SLED_LOLLY_SPEED = 36, SLED_BLAST_FULL = 3;
  const SLED_TNT_RADIUS = 8, SLED_LOLLY_RADIUS = 6;
  const SLED_BOOST_DRAG = 2;            // how fast speed beyond SLED_SPEED wears off: 20 s for a full TNT blast
  const SLED_DRAG = 1.2;                // and how fast it coasts to a stop below that
  const SLED_FOOT = 0.02;               // a rider's y above the floor of the track's cell

  function railLinks(getBlock, x, y, z) {
    const out = [];
    for (let d = 0; d < 4; d++) {
      const nx = x + RAIL_DIRS[d][0], nz = z + RAIL_DIRS[d][1];
      if (IS_RAIL[getBlock(nx, y, nz)]) out.push({ d, s: 0 });
      else if (IS_RAIL[getBlock(nx, y + 1, nz)] && !IS_RAIL[getBlock(x, y + 1, z)]) out.push({ d, s: 1 });
      else if (IS_RAIL[getBlock(nx, y - 1, nz)]) out.push({ d, s: -1 });
    }
    return out;
  }
  const railEnd = (d) => ({ d, s: 0, end: true });
  // Every way through a piece: [from, to] pairs of links.
  function railPairs(links, id) {
    if (!links.length) return [id === RAIL_Z_ID ? [railEnd(2), railEnd(3)] : [railEnd(0), railEnd(1)]];
    if (links.length === 1) return [[links[0], railEnd(links[0].d ^ 1)]];
    const out = [];
    for (let i = 0; i < links.length; i++) for (let j = i + 1; j < links.length; j++) out.push([links[i], links[j]]);
    return out;
  }
  // The point u (0..1) of the way from link a to link b, measured from the
  // middle of the cell's floor, and how fast it moves there: a smooth curve
  // from one edge of the cell to the other. All of a climb happens in the lower
  // piece, so the track never cuts into the block it climbs. [x, y, z, dx, dy, dz]
  function railPoint(a, b, u) {
    const [ax, az] = RAIL_DIRS[a.d], [bx, bz] = RAIL_DIRS[b.d], w = 1 - u;
    const p = w * w / 2, q = u * u / 2;
    const ha = a.s > 0 ? 1 : 0, hb = b.s > 0 ? 1 : 0, mid = ha && hb ? 0 : (ha + hb) / 2;
    return [p * ax + q * bx, w * w * ha + 2 * u * w * mid + u * u * hb, p * az + q * bz,
            u * bx - w * ax, 2 * (w * (mid - ha) + u * (hb - mid)), u * bz - w * az];
  }
  // Roll r = { cell, a, b, u, v } (see "Riding a monorail sled" in index.html)
  // `dist` blocks along the track, the way v points. That is measured flat, so
  // a slope doesn't hold it up: it would lurch at every step. pick(links, tx, tz) chooses
  // where to go on a piece with several ways out, rolling in along (tx, tz);
  // joined() is called for every new piece. Returns null, or why it ended:
  // 'stop' at something solid, 'low' where there is no headroom, 'off' where
  // the track runs out into the open. The caller deals with the speed.
  function rollRail(getBlock, isSolid, r, dist, pick, joined) {
    for (let i = 0; i < 200 && dist > 1e-6; i++) {
      const way = Math.sign(r.v);
      let out = way > 0 ? r.b : r.a;
      const [x, y, z] = r.cell;
      if (out.end) {
        // Has the track been carried on since we got here?
        const other = way > 0 ? r.a : r.b;
        const more = pick(railLinks(getBlock, x, y, z).filter(k => other.end ? k.d !== (out.d ^ 1) : k.d !== other.d), ...RAIL_DIRS[out.d]);
        if (more) {
          out = more;
          if (way > 0) r.b = more; else r.a = more;
        }
      }
      const q = railPoint(r.a, r.b, r.u);
      const len = Math.hypot(q[3], q[5]) || 1;
      const step = Math.min(dist / len, 0.2);
      const u = r.u + way * step;
      dist -= step * len;
      const [dx, dz] = RAIL_DIRS[out.d];
      const nx = x + dx, ny = y + out.s, nz = z + dz;
      // A solid block at the end of the line stops it dead, nose against it.
      if (out.end && (way > 0 ? u >= 0.5 : u <= 0.5) && (isSolid(nx, y, nz) || isSolid(nx, y + 1, nz))) {
        r.u = way > 0 ? Math.max(0.5, r.u) : Math.min(0.5, r.u);
        return 'stop';
      }
      if (u > 0 && u < 1) {
        r.u = u;
        continue;
      }
      // Over the edge of this piece, onto the next.
      r.u = way > 0 ? 0.999 : 0.001;
      if (!IS_RAIL[getBlock(nx, ny, nz)]) return isSolid(nx, ny, nz) || isSolid(nx, ny + 1, nz) ? 'stop' : 'off';
      if (isSolid(nx, ny + 1, nz) || (out.s > 0 && isSolid(x, y + 2, z)) || (out.s < 0 && isSolid(nx, ny + 2, nz))) return 'low';
      const from = { d: out.d ^ 1, s: -out.s };
      const to = pick(railLinks(getBlock, nx, ny, nz).filter(k => k.d !== from.d), dx, dz) || railEnd(out.d);
      if (r.v < 0) { r.v = -r.v; r.face = -r.face; r.dir = -r.dir; } // always rolls in from a to b
      dist += (way > 0 ? u - 1 : -u) * len; // what was left of this step, or it would stutter at every joint
      r.cell = [nx, ny, nz];
      r.a = from; r.b = to; r.u = 0;
      if (joined) joined();
    }
    return null;
  }

  // How close going straight from p to q comes to o.
  function passDistance(p, q, o) {
    const x = q.x - p.x, y = q.y - p.y, z = q.z - p.z, l = x * x + y * y + z * z;
    const t = l ? Math.max(0, Math.min(1, ((o.x - p.x) * x + (o.y - p.y) * y + (o.z - p.z) * z) / l)) : 0;
    return Math.hypot(p.x + x * t - o.x, p.y + y * t - o.y, p.z + z * t - o.z);
  }

  // The track goes from level to 45 degrees at once, which is rough at speed. So
  // a ridden sled glides: it follows the average height of the track `reach`
  // blocks behind and ahead, kept clear of the crests in between. Returns
  // { lift: how far that is above the track itself, slope: how steep it is, going
  // from a to b }. It depends only on where the sled is, so it never lags behind.
  // pick: as for rollRail.
  function railGlide(getBlock, r, reach, pick) {
    const N = 10, h = reach / N, far = reach * 2;
    // Corner points of the track's height, [blocks along it, height], one way.
    const walk = (way) => {
      const pts = [];
      let [x, y, z] = r.cell, a = way > 0 ? r.a : r.b, b = way > 0 ? r.b : r.a, u = way > 0 ? r.u : 1 - r.u, s = 0;
      let p = railPoint(a, b, u), high = y + p[1];
      pts.push([0, high]);
      for (let n = 0; n < 40; n++) {
        for (let i = Math.floor(u * 8 + 1e-6) + 1; i <= 8; i++) {
          const q = railPoint(a, b, i / 8);
          s += Math.hypot(q[0] - p[0], q[2] - p[2]);
          pts.push([s, high = y + q[1]]);
          p = q;
        }
        if (s >= far || b.end) break;
        const [dx, dz] = RAIL_DIRS[b.d];
        const nx = x + dx, ny = y + b.s, nz = z + dz;
        if (!IS_RAIL[getBlock(nx, ny, nz)]) break;
        const from = { d: b.d ^ 1, s: -b.s };
        b = pick(railLinks(getBlock, nx, ny, nz).filter(k => k.d !== from.d), dx, dz) || railEnd(b.d);
        a = from; x = nx; y = ny; z = nz; u = 0;
        p = railPoint(a, b, 0);
      }
      // Evenly spaced heights; past the end of the track it stays as it was.
      const out = [];
      for (let i = 0, j = 0; i <= 2 * N; i++) {
        const t = i * h;
        while (j < pts.length - 1 && pts[j + 1][0] < t) j++;
        const A = pts[j], B = pts[j + 1];
        out.push(B && B[0] > A[0] ? A[1] + (B[1] - A[1]) * (t - A[0]) / (B[0] - A[0]) : A[1]);
      }
      return out;
    };
    const back = walk(-1), ahead = walk(1);
    const H = back.slice(1).reverse().concat(ahead); // H[2 * N] is where the sled is
    const mean = (arr, c) => {
      let sum = (arr[c - N] + arr[c + N]) / 2;
      for (let i = c - N + 1; i < c + N; i++) sum += arr[i];
      return sum / (2 * N);
    };
    const sunk = [];
    for (let c = N; c <= 3 * N; c++) sunk.push(Math.max(0, H[c] - mean(H, c)));
    return { lift: mean(H, 2 * N) - H[2 * N] + 3 * mean(sunk, N), slope: (H[3 * N] - H[N]) / (2 * reach) };
  }

  // What a blast in cell (bx, by, bz) does to a sled at (x, y, z): the way it is
  // pushed (x, z: flat, one long), how fast, and the most such a blast can do.
  // k: undefined for TNT, else a kind of lollipop. null if it is too far away.
  function sledBlast(x, y, z, bx, by, bz, k) {
    const dx = x - bx - 0.5, dy = y + 0.4 - by - 0.5, dz = z - bz - 0.5;
    const radius = k ? SLED_LOLLY_RADIUS : SLED_TNT_RADIUS, max = k ? SLED_LOLLY_SPEED : SLED_TNT_SPEED;
    const near = Math.min(1, (radius - Math.hypot(dx, dy, dz)) / (radius - SLED_BLAST_FULL));
    if (near <= 0) return null;
    const flat = Math.hypot(dx, dz);
    return { x: flat > 0.05 ? dx / flat : 0, z: flat > 0.05 ? dz / flat : 0, near, speed: near * max, max };
  }
  // The speed (along r, like r.v) a sled on the track has after that blast. Within
  // 60 degrees of straight behind or ahead it gets the full push; set off right
  // beside it, there is no way along the track to go.
  function blastAlong(r, blast) {
    const p = railPoint(r.a, r.b, r.u);
    const cos = (blast.x * p[3] + blast.z * p[5]) / (Math.hypot(p[3], p[5]) || 1);
    const way = cos < 0 ? -1 : 1, now = r.v * way;
    return way * Math.max(now, Math.min(blast.max, now + blast.speed * Math.min(1, Math.abs(cos) * 2)));
  }

  // The spot on the track nearest (x, y, z), or null if there is none there.
  // yaw picks which of the two ways along the track counts as forward (and, at
  // a junction, which track). dir: 1 if that is from a to b, -1 if from b to a.
  function railPose(getBlock, x, y, z, yaw) {
    const cx = Math.floor(x), cz = Math.floor(z), fy = Math.floor(y);
    const lx = -Math.sin(yaw), lz = -Math.cos(yaw);
    let best = null, bestCost = 0.4;
    for (let cy = fy - 1; cy <= fy + 1; cy++) {
      const id = getBlock(cx, cy, cz);
      if (!IS_RAIL[id]) continue;
      for (const [a, b] of railPairs(railLinks(getBlock, cx, cy, cz), id)) {
        for (let i = 0; i <= 16; i++) {
          const u = i / 16, p = railPoint(a, b, u);
          const dx = cx + 0.5 + p[0] - x, dy = cy + p[1] - y, dz = cz + 0.5 + p[2] - z;
          const flat = Math.hypot(p[3], p[5]) || 1;
          const along = (p[3] * lx + p[5] * lz) / flat;
          const cost = dx * dx + dy * dy + dz * dz + 0.02 * (1 - Math.abs(along));
          if (cost >= bestCost) continue;
          bestCost = cost;
          const dir = along < 0 ? -1 : 1;
          best = { cell: [cx, cy, cz], a, b, u, dir, x: cx + 0.5 + p[0], y: cy + p[1], z: cz + 0.5 + p[2],
                   yaw: Math.atan2(-p[3] * dir, -p[5] * dir), pitch: Math.atan2(p[4] * dir, flat) };
        }
      }
    }
    return best;
  }

  const PASSABLE = new Uint8Array(256);
  PASSABLE[RAIL_ID] = PASSABLE[RAIL_Z_ID] = 1;
  for (let i = 0; i < 16; i++) if (i & 2) PASSABLE[DOOR_BASE + i] = 1; // an open door is never in the way
  for (let id = 0; id < 256; id++) if (IS_TORCH[id]) PASSABLE[id] = 1;
  PASSABLE[LADDER_ID] = 1;
  PASSABLE[ROPE_ID] = 1;
  for (let id = SIGN_ID; id < SIGN_BASE + 16; id++) PASSABLE[id] = 1;
  PASSABLE[GLOWCAP_SPROUT_ID] = PASSABLE[WILD_LOLLY_ID] = PASSABLE[BOOM_LOLLY_ID] = 1;
  const CLIMBABLE = new Uint8Array(256);
  CLIMBABLE[LADDER_ID] = 1;
  CLIMBABLE[ROPE_ID] = 1;
  const DAY_LENGTH_SECONDS = 1200;

  // ---- Furnace smelting & fuel tables -------------------------------------
  const RAW_IRON_ID = 180, RAW_GOLD_ID = 181; // the nuggets iron and gold ore break into
  const SMELT_RECIPES = {
    [RAW_IRON_ID]: { out: 40, count: 1 }, // Raw Iron -> Iron Ingot
    [RAW_GOLD_ID]: { out: 41, count: 1 }, // Raw Gold -> Gold Ingot
    17: { out: 40, count: 1 },   // Iron Ore      -> Iron Ingot (whole ore blocks from older saves)
    18: { out: 41, count: 1 },   // Gold Ore      -> Gold Ingot
    8:  { out: 10, count: 1 },   // Sand          -> Glass
    4:  { out: 3,  count: 1 },   // Cobblestone   -> Stone
    5:  { out: 31, count: 1 },   // Oak Log       -> Coal (charcoal)
    29: { out: 14, count: 1 },   // Clay          -> Brick Block
    80: { out: 34, count: 1 },   // Raw Porkchop  -> Cooked Porkchop
    81: { out: 38, count: 1 }    // Raw Steak     -> Cooked Steak
  };
  // Burn seconds granted per single fuel item consumed.
  const FUEL_VALUES = { 31: 80, 5: 15, 72: 15, 6: 15, 12: 15, 71: 15, 30: 5 };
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
  const HOSTILE_TYPES = { zombie: true, skeleton: true, troll: true };
  const MOB_TYPES = ['cow', 'pig', 'sheep', 'wolf', 'fox', 'zombie', 'skeleton', 'StickPowMan', 'Whoopsie_Bird', 'sled', 'troll'];
  // Health. High enough that a better weapon clearly takes fewer hits:
  // damage per hit is 11 / 15 / 20 / 25 for a wood / stone / iron / diamond
  // sword. A zombie takes 10 / 7 / 5 / 4 of those, a skeleton 7 / 5 / 4 / 3.
  const PIG_HP = 30;
  const MOB_HP = { cow: 40, pig: PIG_HP, sheep: 30, wolf: 40, fox: 25, zombie: 100, skeleton: 75, troll: 300 };
  // The Cave Troll: twice the size of a zombie. It only turns up deep down in
  // the dark, in the very largest cave rooms, one at a time.
  const TROLL_HALF = 0.85, TROLL_HEIGHT = 3.8; // its body, for hitting it
  const TROLL_MAX_Y = -28;             // never higher up than this
  const TROLL_CHANCE = 0.2;            // per spawn beat with a good spot near you
  const TROLL_REST = 240;              // seconds after one turns up before you can meet another
  const TROLL_WINDUP = 0.7;            // seconds its stick is in the air: time to get away
  // Is (x, y, z) on the floor of a very large room? Space for its body, a high
  // ceiling, and far to the walls in nearly every direction.
  function isHugeRoom(getBlock, x, y, z) {
    for (let dy = 0; dy <= 8; dy++) if (getBlock(x, y + dy, z) !== 0) return false;
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 1; dy <= 3; dy++) {
      if (getBlock(x + dx, y + dy, z + dz) !== 0) return false;
    }
    let far = 0;
    for (let i = 0; i < 8; i++) {
      const a = i * Math.PI / 4, dx = Math.cos(a), dz = Math.sin(a);
      let d = 1;
      while (d <= 9 && getBlock(Math.round(x + dx * d), y + 3, Math.round(z + dz * d)) === 0) d++;
      if (d > 9) far++;
      else if (far + 7 - i < 6) return false;
    }
    return far >= 6;
  }
  // The world is too big to populate everywhere, so mobs live in a ring
  // around the player and are moved back into it when left far behind.
  const MOB_SPAWN_MIN = 16;
  const MOB_SPAWN_MAX = 96;
  const MOB_LEASH = 128;
  const MOB_REST_CHANCE = 0.4; // share of wander turns spent standing still
  const NIGHT_HOSTILE_CAP = 16;       // hostiles per player, night or (in caves) day
  // Hostiles spawn near enough to find you (the cap keeps the count, the real
  // frame cost, steady). Underground the ring pulls in close and searches a
  // narrower band of heights, since caves only fill a few columns.
  const HOSTILE_SPAWN_INTERVAL = 3;   // seconds between hostile spawn beats per player
  const HOSTILE_SPAWN_MIN = 20, HOSTILE_SPAWN_MAX = 56;
  const CAVE_SPAWN_MIN = 10, CAVE_SPAWN_MAX = 32;
  const HOSTILE_SPAWN_TRIES = 10;     // columns tried per beat
  // Spawn ring for a player at (x, y, z): { min, max, range } where range is
  // how far up or down from the player a spot may be.
  function hostileSpawnRing(getBlock, x, y, z) {
    if (!exposedToSky(getBlock, x, y + 1.6, z)) return { min: CAVE_SPAWN_MIN, max: CAVE_SPAWN_MAX, range: 12 };
    return { min: HOSTILE_SPAWN_MIN, max: HOSTILE_SPAWN_MAX, range: 24 };
  }
  const PASSIVE_RESPAWN_INTERVAL = 20; // seconds between animal top-ups per player
  const MOB_RESPAWN_MIN = 48;          // top-ups land at least this far away
  // TNT: using it lights the fuse; it blinks, faster near the end, then
  // blows. Blocks in the blast drop as items. Damage falls off with distance
  // out to TNT_DAMAGE_RADIUS, well past the hole it digs; walking (5.6 b/s)
  // clears that radius with time to spare.
  const TNT_ID = 15;
  const TNT_FUSE = 4;                  // seconds from lighting to the blast
  const TNT_CHAIN_FUSE = [0.5, 1.3];   // TNT caught in a blast goes off sooner
  const TNT_BLAST_R2 = 10;             // blocks with dx²+dy²+dz² <= this are destroyed
  const TNT_DAMAGE_RADIUS = 8;
  const TNT_MAX_DAMAGE = 22;
  // Damage at distance d from the TNT block's centre.
  function tntDamage(d) {
    if (d >= TNT_DAMAGE_RADIUS) return 0;
    return Math.max(0, Math.round(TNT_MAX_DAMAGE * (1 - d / TNT_DAMAGE_RADIUS)));
  }
  const DAWN_POOF_SPREAD = 4;         // dawn despawns are staggered over this many seconds
  // Aggro: a hostile notices the player inside AGGRO_RADIUS (less while
  // sneaking) if it can see them, then chases until they get AGGRO_LOSE away.
  const AGGRO_RADIUS = 14;
  const AGGRO_RADIUS_SNEAK = 6;
  const AGGRO_LOSE = 30;
  const HOSTILE_STATS = {
    zombie:   { chaseSpeed: 3.3, damage: 3, attackEvery: 1.1 },
    skeleton: { chaseSpeed: 3.7, damage: 2, attackEvery: 0.8 },
    // Out of 20 health: more than enough for someone without armor. A full set
    // of iron lets through 12, so its wearer lives through one blow, not two.
    troll:    { chaseSpeed: 3.9, damage: 30, attackEvery: 1.6, reach: 3 }
  };
  // What each mob drops when killed: item id (1-2 of them; skeletons 1-3 arrows).
  // Pigs and cows drop raw meat; a furnace cooks it.
  const RAW_PORKCHOP_ID = 80, RAW_STEAK_ID = 81;
  const MOB_DROPS = { pig: RAW_PORKCHOP_ID, cow: RAW_STEAK_ID, sheep: 21, wolf: 36, zombie: 31, skeleton: 37 };
  const LEATHER_ID = 101, SADDLE_ID = 102; // cows drop leather; leather + string makes a saddle
  const ARROW_ID = 37;
  const BOW_ID = 52;
  const BONE_ID = 36;

  // [[itemId, count], ...] for a mob that was just killed.
  function rollMobDrops(type) {
    const out = [];
    if (type === 'fox') return out; // foxes are for befriending (see BONE_LUCK)
    if (type === 'troll') { // raw iron and glowing mushrooms
      out.push([RAW_IRON_ID, 5 + Math.floor(Math.random() * 6)], [GLOWCAP_SPROUT_ID, 2 + Math.floor(Math.random() * 3)]);
      return out;
    }
    if (type === 'skeleton') {
      out.push([ARROW_ID, 1 + Math.floor(Math.random() * 3)]);
      if (Math.random() < 0.5) out.push([BONE_ID, 1]);
    } else {
      out.push([MOB_DROPS[type] || 34, 1 + Math.floor(Math.random() * 2)]);
      if (type === 'cow') out.push([LEATHER_ID, 1 + Math.floor(Math.random() * 2)]);
    }
    return out;
  }

  // ---- Riding pigs ----------------------------------------------------------
  // A pig with a saddle on can be ridden. The rider's browser moves the pair
  // (their position is the pig's); the server owns the pig's health.
  const MOUNT_HP = 40;               // a pig with a saddle on
  const PIG_HEAL_SECONDS = 2;        // one health point back this often...
  const PIG_HEAL_WAIT = 6;           // ...once it hasn't been hurt for this long
  const MOUNT_SPEED = 12;            // 1.5 x a player's sprint (8)
  const MOUNT_SEAT = 0.25;           // how much higher a rider's body sits than standing
  const SAFE_FALL_SPEED = 14.5;      // landing slower than this never hurts
  // Half of what the same landing does to a player.
  function pigFallDamage(speed) {
    if (!(speed > SAFE_FALL_SPEED)) return 0;
    return Math.max(1, Math.floor((speed - 13.5) * 1.3 * 0.5));
  }

  // ---- Mob movement -------------------------------------------------------
  const MOB_GRAVITY = 22;
  const MOB_JUMP = 7.6; // clears a full block (peak ~1.3)
  const MOB_SWIM_UP = 2.2; // how fast a mob in water rises to the surface

  // One physics step for a mob whose wanted velocity is already in vx/vz.
  // Walks into open cells, hops up single-block steps, falls with gravity.
  // Sets m.onGround, and m.blocked when a wall too high to hop is in the way.
  // isWater (optional) makes the mob float: in water it bobs up to the
  // surface and paddles along with its head out, and can climb onto a shore
  // block from there, instead of sinking to the bottom.
  function moveMob(m, dt, isSolid, isWater) {
    const swimming = !!isWater && isWater(Math.floor(m.x), Math.floor(m.y + 0.45), Math.floor(m.z));
    m.inWater = swimming;
    if (swimming && m.vy <= MOB_SWIM_UP) {
      // Buoyancy beats gravity, with drag so it settles instead of shooting up.
      m.vy = Math.min(MOB_SWIM_UP, Math.max(-2, m.vy) + 26 * dt);
      m.vy *= Math.exp(-2.5 * dt);
    } else {
      // In the air, or still rising from a jump out of the water.
      m.vy -= MOB_GRAVITY * dt;
    }
    m.blocked = false;
    const feetY = Math.floor(m.y + 0.05);
    const open = (x, z, y) => !isSolid(x, y, z) && !isSolid(x, y + 1, z);
    // A troll (m.big) needs room around and above it too, but not at its feet,
    // so that it can walk over rough ground.
    const roomy = (bx, by, bz) => {
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 1; dy <= 3; dy++) {
        if (isSolid(bx + dx, by + dy, bz + dz)) return false;
      }
      return true;
    };
    const tryAxis = (nx, nz) => {
      if (nx <= WORLD_MIN_BOUND + 2 || nx >= WORLD_MAX_BOUND - 2 || nz <= WORLD_MIN_BOUND + 2 || nz >= WORLD_MAX_BOUND - 2) {
        m.blocked = true;
        return false;
      }
      const bx = Math.floor(nx), bz = Math.floor(nz);
      // Land animals and monsters don't walk into water. One already in the
      // water (knocked in, or the bank gave way) may paddle back out.
      if (isWater && !swimming && (bx !== Math.floor(m.x) || bz !== Math.floor(m.z)) && leadsIntoWater(bx, feetY, bz, isSolid, isWater)) {
        m.blocked = true;
        return false;
      }
      if (m.big && (bx !== Math.floor(m.x) || bz !== Math.floor(m.z)) &&
          !roomy(bx, feetY + (isSolid(bx, feetY, bz) ? 1 : 0), bz) && roomy(Math.floor(m.x), feetY, Math.floor(m.z))) {
        m.blocked = true;
        return false;
      }
      if (!isSolid(bx, feetY, bz)) return true;
      // A single block in the way: jump if there's room above it. A floating
      // mob can hop out onto the bank the same way.
      if ((m.onGround || swimming) && open(bx, bz, feetY + 1)) m.vy = swimming ? MOB_JUMP * 1.15 : MOB_JUMP;
      else if (m.onGround || swimming) m.blocked = true;
      return false;
    };
    const nx = m.x + m.vx * dt;
    if (tryAxis(nx, m.z)) m.x = nx;
    const nz = m.z + m.vz * dt;
    if (tryAxis(m.x, nz)) m.z = nz;

    let ny = m.y + m.vy * dt;
    if (m.big && m.vy > 0 && isSolid(Math.floor(m.x), Math.floor(ny + TROLL_HEIGHT), Math.floor(m.z))) { ny = m.y; m.vy = 0; } // bumped its head
    // A fast fall covers more than a block per step: stop at the first solid
    // one on the way down instead of passing through it.
    for (let y = Math.floor(m.y); y > Math.floor(ny); y--) {
      if (isSolid(Math.floor(m.x), y, Math.floor(m.z))) { ny = y; break; }
    }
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

  // Would stepping into column (x, z) at feet height y put a mob in water:
  // water right there, or water is the first thing below it (a short drop
  // into a lake or river)?
  function leadsIntoWater(x, y, z, isSolid, isWater) {
    if (isWater(x, y, z)) return true;
    if (isSolid(x, y, z)) return isWater(x, y + 1, z); // hopping up onto a step with water on it
    for (let dy = 1; dy <= 4; dy++) {
      if (isWater(x, y - dy, z)) return true;
      if (isSolid(x, y - dy, z)) return false;
    }
    return false;
  }

  // Which way should a swimming mob head to reach dry land? Looks out in 16
  // directions up to 12 blocks for a bank it can stand on or hop up onto.
  // Returns a yaw, or null if no land is in reach.
  function shoreYaw(m, isSolid, isWater) {
    const feetY = Math.floor(m.y + 0.05);
    let bestYaw = null, bestR = Infinity;
    for (let i = 0; i < 16; i++) {
      const yaw = (i / 16) * Math.PI * 2;
      const sx = -Math.sin(yaw), sz = -Math.cos(yaw);
      for (let r = 1; r <= 12 && r < bestR; r++) {
        const x = Math.floor(m.x + sx * r), z = Math.floor(m.z + sz * r);
        let land = false;
        for (const y of [feetY, feetY + 1]) {
          if (isSolid(x, y, z) && !isSolid(x, y + 1, z) && !isSolid(x, y + 2, z) && !isWater(x, y + 1, z)) land = true;
        }
        if (land) { bestR = r; bestYaw = yaw; break; }
      }
    }
    return bestYaw;
  }

  // Feet height for a land mob spawned in column (x, z): the first open cell
  // at or above startY that stands on solid, dry ground with room for its
  // body. Returns null over water, so nothing spawns in lakes or rivers.
  function landSpawnY(getBlock, x, z, startY) {
    const bx = Math.floor(x), bz = Math.floor(z);
    let y = startY;
    while (y < MAX_Y - 3 && getBlock(bx, y, bz) !== 0) y++;
    if (y >= MAX_Y - 3) return null;
    const below = getBlock(bx, y - 1, bz);
    if (below === 0 || IS_WATER[below] || PASSABLE[below]) return null;
    if (below === 7 || below === BIRCH_LEAVES_ID) return null; // not on treetops
    if (getBlock(bx, y + 1, bz) !== 0) return null;
    return y;
  }

  // Does block `id` stop something at the exact point (x, z) in its cell? Like "solid",
  // except that only the panel of a closed door is in the way, not its whole cell.
  function blocksPoint(id, x, z) {
    if (id === 0 || IS_WATER[id] || PASSABLE[id]) return false;
    return !IS_DOOR[id] || inDoorPanel(id, x, z);
  }

  // ---- Darkness, for hostile spawning ----------------------------------------
  // Hostiles spawn only where the light level is 0: no torch, lantern or lit
  // furnace light reaching the spot, and no daylight. Daylight is a straight
  // look up the column: a mob with nothing but air, water, glass, leaves or
  // torches above it is out under the sky. Torch light only stops spawning; it
  // never removes a mob that is already there.
  const BLOCK_LIGHT_MAX = 28;   // same scale as the client's lighting
  const FURNACE_LIGHT = 22;     // a burning furnace
  const EMIT = new Uint8Array(256);
  EMIT[24] = 28;                // glow lantern
  EMIT[EGG_ID] = 10;            // the egg glows a little
  EMIT[INCUBATOR_ID] = 20;
  EMIT[INCUBATOR_EGG_ID] = 20;
  EMIT[VIOLET_CAP_ID] = EMIT[AZURE_CAP_ID] = CAP_LIGHT;
  EMIT[GLOWCAP_SPROUT_ID] = SPROUT_LIGHT;
  for (let id = 0; id < 256; id++) if (IS_TORCH[id]) EMIT[id] = 24;
  const LIGHT_THRU = new Uint8Array(256); // light spreads through these
  const SUN_THRU = new Uint8Array(256);   // and the sun shines down through these
  // Filled on first use: the water table is defined further down.
  let thruReady = false;
  function fillThru() {
    for (let id = 0; id < 256; id++) {
      if (id === 0 || IS_WATER[id] || IS_TORCH[id] || IS_SIGN[id] || IS_RAIL[id] || id === 10 || id === 7 || id === 73 || id === 74 || id === 75 || id === GLOWCAP_SPROUT_ID ||
          id === WILD_LOLLY_ID || id === BOOM_LOLLY_ID) {
        LIGHT_THRU[id] = 1;
        SUN_THRU[id] = 1;
      }
    }
    LIGHT_THRU[71] = 1; // a chest is smaller than its cell
    for (let i = 0; i < 8; i++) LIGHT_THRU[BED_BASE + i] = 1; // so is a bed
    for (let i = 0; i < 16; i++) LIGHT_THRU[DOOR_BASE + i] = 1; // and a door
    LIGHT_THRU[EGG_ID] = LIGHT_THRU[INCUBATOR_ID] = LIGHT_THRU[INCUBATOR_EGG_ID] = 1;
    thruReady = true;
  }

  // Is a mob standing at (x, y, z) under open sky?
  function exposedToSky(getBlock, x, y, z) {
    if (!thruReady) fillThru();
    const bx = Math.floor(x), bz = Math.floor(z);
    for (let yy = Math.floor(y) + 1; yy < MAX_Y; yy++) {
      if (!SUN_THRU[getBlock(bx, yy, bz)]) return false;
    }
    return true;
  }

  // Does any block light reach cell (x, y, z)? Spreads out from the cell
  // through open cells (one level lost per block, as the client's lighting
  // does) looking for something bright enough to reach back. emitAt(x, y, z,
  // id) gives a block's light (so a furnace can be lit or not).
  const LR = BLOCK_LIGHT_MAX - 1, LSPAN = LR * 2 + 1;
  const lightSeen = new Uint32Array(LSPAN * LSPAN * LSPAN);
  const lightQueue = new Int32Array(LSPAN * LSPAN * LSPAN * 4);
  let lightStamp = 0;
  function blockLit(getBlock, emitAt, x, y, z) {
    if (!thruReady) fillThru();
    if (++lightStamp >= 0xffffffff) { lightSeen.fill(0); lightStamp = 1; }
    const idx = (dx, dy, dz) => ((dy + LR) * LSPAN + (dz + LR)) * LSPAN + (dx + LR);
    let head = 0, tail = 0;
    lightSeen[idx(0, 0, 0)] = lightStamp;
    lightQueue[tail++] = 0; lightQueue[tail++] = 0; lightQueue[tail++] = 0; lightQueue[tail++] = 0;
    while (head < tail) {
      const dx = lightQueue[head++], dy = lightQueue[head++], dz = lightQueue[head++], d = lightQueue[head++];
      const id = getBlock(x + dx, y + dy, z + dz);
      if (id && emitAt(x + dx, y + dy, z + dz, id) > d) return true;
      if (d > 0 && !LIGHT_THRU[id]) continue; // a solid emitter is checked, not passed through
      if (d + 1 >= BLOCK_LIGHT_MAX) continue;
      for (let k = 0; k < 6; k++) {
        const nx = dx + (k === 0 ? 1 : k === 1 ? -1 : 0);
        const ny = dy + (k === 2 ? 1 : k === 3 ? -1 : 0);
        const nz = dz + (k === 4 ? 1 : k === 5 ? -1 : 0);
        if (y + ny < MIN_Y || y + ny >= MAX_Y) continue;
        const i = idx(nx, ny, nz);
        if (lightSeen[i] === lightStamp) continue;
        lightSeen[i] = lightStamp;
        lightQueue[tail++] = nx; lightQueue[tail++] = ny; lightQueue[tail++] = nz; lightQueue[tail++] = d + 1;
      }
    }
    return false;
  }

  // Is the light level 0 where a mob would stand at (x, y, z)? By day the sun
  // lights everything under open sky and everything near the surface; deep
  // enough underground it is dark whatever the time.
  function isDarkSpot(getBlock, emitAt, x, y, z, night, surfaceY) {
    if (!night && (y >= surfaceY - 2 || exposedToSky(getBlock, x, y, z))) return false;
    return !blockLit(getBlock, emitAt, x, y, z) && !blockLit(getBlock, emitAt, x, y + 1, z);
  }

  // A hostile's feet height in column (x, z), within `range` blocks of
  // height nearY: any cell, surface or cave, with solid dry ground below,
  // room for a body and a light level of 0. Null if there is none.
  function hostileSpawnY(getBlock, emitAt, x, z, nearY, range, night, surfaceY) {
    const bx = Math.floor(x), bz = Math.floor(z);
    const lo = Math.max(MIN_Y + 1, Math.floor(nearY) - range);
    const hi = Math.min(MAX_Y - 3, Math.floor(nearY) + range);
    const spots = [];
    for (let y = lo; y <= hi; y++) {
      if (getBlock(bx, y, bz) !== 0 || getBlock(bx, y + 1, bz) !== 0) continue;
      const below = getBlock(bx, y - 1, bz);
      if (below === 0 || IS_WATER[below] || PASSABLE[below] || below === 7 || below === BIRCH_LEAVES_ID) continue;
      spots.push(y);
    }
    // Try a few at random; each check spreads light, so don't test them all.
    for (let n = 0; n < 3 && spots.length; n++) {
      const i = Math.floor(Math.random() * spots.length);
      const y = spots[i];
      spots.splice(i, 1);
      if (isDarkSpot(getBlock, emitAt, bx, y, bz, night, surfaceY)) return y;
    }
    return null;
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
  // Plants on the sea floor. Each one is a cell of still water with a plant
  // growing in it, so it counts as water for everything (swimming, light,
  // flow, fog) and acts like a water source to its neighbours. Water never
  // flows into or out of them. Seagrass is one block, from very short to
  // nearly full height; kelp grows in tall columns.
  const SEAGRASS_ID = 112;
  const KELP_ID = 113;
  const IS_SEA_PLANT = new Uint8Array(256);
  IS_SEA_PLANT[SEAGRASS_ID] = IS_SEA_PLANT[KELP_ID] = 1;
  IS_WATER[SEAGRASS_ID] = IS_WATER[KELP_ID] = 1;

  const isFlowingWater = (id) => id >= FLOW_BASE && id <= FALLING_WATER_ID;

  // How full a water cell looks, 0..1 (sources sit a little below the brim).
  function waterHeight(id) {
    if (id === WATER_ID || id === FALLING_WATER_ID || IS_SEA_PLANT[id]) return 0.88;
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
      return id === 0 || IS_TORCH[id] === 1 || isFlowingWater(id);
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
        if (n === WATER_ID || IS_SEA_PLANT[n]) sources++;
        const level = isFlowingWater(n) && n !== FALLING_WATER_ID ? n - FLOW_BASE + 1 : 0;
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
        if (IS_TORCH[cur]) this.washAway(x, y, z, TORCH_ID);
        this.set(x, y, z, want);
        this.scheduleAround(x, y, z);
        changed++;
      }
      return changed;
    }
  }

  // ---- Arrows ---------------------------------------------------------------
  const ARROW_GRAVITY = 10;          // well under a falling block, so shots fly fairly flat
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

  // ---- Dropped items ----
  // An item vanishes after DROP_LIFETIME seconds with somebody around: its
  // clock only runs while a living player is within DROP_NEAR blocks. It
  // blinks for the last DROP_WARN seconds.
  const DROP_LIFETIME = 300, DROP_WARN = 10, DROP_NEAR = 64;
  // One step of a dropped item: it falls, slides out sideways, bumps into
  // walls and comes to rest. Small sub-steps, so a long fall can't carry it
  // through a thin floor. Shared, so it lands in the same place for everyone.
  function stepDrop(d, dt, isSolid) {
    let vx = d.vx || 0, vz = d.vz || 0;
    d.vy = Math.max(-40, d.vy - 18 * dt);
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(d.vy), Math.abs(vx), Math.abs(vz)) * dt / 0.4));
    const step = dt / n;
    for (let i = 0; i < n; i++) {
      const by = Math.floor(d.y - 0.1);
      if (vx) {
        const edge = Math.floor(d.x + vx * step + Math.sign(vx) * 0.15);
        if (edge !== Math.floor(d.x) && isSolid(edge, by, Math.floor(d.z))) vx *= -0.3;
        else d.x += vx * step;
      }
      if (vz) {
        const edge = Math.floor(d.z + vz * step + Math.sign(vz) * 0.15);
        if (edge !== Math.floor(d.z) && isSolid(Math.floor(d.x), by, edge)) vz *= -0.3;
        else d.z += vz * step;
      }
      const ny = d.y + d.vy * step;
      if (!isSolid(Math.floor(d.x), Math.floor(ny - 0.15), Math.floor(d.z)) && ny > MIN_Y + 2) {
        d.y = ny;
      } else {
        if (d.vy < 0) { // on the ground: slide to a stop
          const grip = Math.exp(-10 * step);
          vx = Math.abs(vx) < 0.05 ? 0 : vx * grip;
          vz = Math.abs(vz) < 0.05 ? 0 : vz * grip;
        }
        d.vy = 0;
      }
    }
    d.vx = vx; d.vz = vz;
  }

  // Advance an arrow; calls hit(x, y, z) after each small sub-step so fast
  // arrows can't skip through a mob. Returns 'block' if it stuck into the
  // world, whatever hit() returned if that was truthy, or null. isSolid gets
  // the cell and then the exact point (a door is thinner than its cell).
  function stepArrow(a, dt, isSolid, hit) {
    const speed = Math.hypot(a.vx, a.vy, a.vz);
    const n = Math.max(1, Math.ceil(speed * dt / 0.15));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      a.vy -= ARROW_GRAVITY * h;
      const nx = a.x + a.vx * h, ny = a.y + a.vy * h, nz = a.z + a.vz * h;
      if (isSolid(Math.floor(nx), Math.floor(ny), Math.floor(nz), nx, nz) || ny < MIN_Y + 2) return 'block';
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
    return { moveSpd: dist < (m.type === 'troll' ? 1.9 : 0.9) ? 0 : HOSTILE_STATS[m.type].chaseSpeed, shoot: false, melee: true };
  }

  function isNightTime(timeOfDay) {
    return timeOfDay > 0.54 && timeOfDay < 0.96;
  }

  // Shared noise helpers and the fixed landmarks (mineshafts, outpost, temple).
  class TerrainBase {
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

  }

  // =========================================================================
  // World generation, version 2
  // =========================================================================
  // Blocks added with it.
  const SCORCHED_STONE_ID = 26; // the deepest layer, darker than deepslate
  const GRAVEL_ID = 27;
  const CACTUS_ID = 28;
  const CLAY_ID = 29;
  // Added with generation 3.
  const CHEST_ID = 71;
  const BIRCH_LOG_ID = 72;
  const BIRCH_LEAVES_ID = 73;
  const CHEST_SLOTS = 27;
  const CURRENT_GEN = 3;

  // Layer depths (with a few blocks of dither so the bands aren't flat).
  const DEEPSLATE_Y = -20;
  const SCORCHED_Y = -44;

  const smooth = (a, b, x) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const lerp = (a, b, t) => a + (b - a) * t;

  // Piecewise-linear curve through [x, y] points (x ascending).
  function spline(points, x) {
    if (x <= points[0][0]) return points[0][1];
    for (let i = 1; i < points.length; i++) {
      if (x <= points[i][0]) {
        const [x0, y0] = points[i - 1], [x1, y1] = points[i];
        return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
      }
    }
    return points[points.length - 1][1];
  }

  // Land height by "continentalness": deep sea, coast, lowlands, highlands.
  const CONTINENT_CURVE = [
    [0.30, SEA_LEVEL - 16], [0.40, SEA_LEVEL - 6], [0.45, SEA_LEVEL - 1], [0.48, SEA_LEVEL + 2],
    [0.56, SEA_LEVEL + 7], [0.66, SEA_LEVEL + 14], [0.80, SEA_LEVEL + 22]
  ];

  // The new outer land: deep sea, a short coast, then low and level ground.
  const OUTER_CURVE = [
    [0.22, SEA_LEVEL - 44], [0.32, SEA_LEVEL - 36], [0.40, SEA_LEVEL - 20], [0.45, SEA_LEVEL - 4],
    [0.48, SEA_LEVEL + 1], [0.58, SEA_LEVEL + 3], [0.70, SEA_LEVEL + 6], [0.85, SEA_LEVEL + 10]
  ];

  // How the version 2 world is built:
  //  * Shape: a large, domain-warped "continent" map decides sea, coast,
  //    lowland and highland; gentle noise makes hills; ridged noise raises
  //    mountain ranges where a separate mask allows; winding noise rivers cut
  //    channels (canyons through high ground). Biomes only choose surface
  //    blocks and soften hills, blended smoothly, so no biome edge is a cliff.
  //  * Caves: tunnels where two 3D noise fields both sit near their middle
  //    (their crossing makes long winding tubes), plus large caverns where a
  //    third field is high, commoner with depth. The fields are sampled every
  //    4 blocks and blended between, which keeps generation fast. Caves stay
  //    below the surface except at scattered entrances, and well below the sea
  //    and river beds so water never hangs over a void.
  //  * Ores grow as small rounded clusters, one possible cluster per 4x4x4
  //    cell, with odds by depth: coal near the surface (lots in mountains),
  //    iron through the middle depths, diamonds only far down, gold anywhere.
  class Terrain extends TerrainBase {
    constructor(seed) {
      super(seed);
      this.heightCache = new Map();
    }

    hash3(x, y, z, salt) {
      let h = Math.imul((this.seed | 0) ^ (salt | 0), 0x9e3779b1) ^ Math.imul(x | 0, 0x85ebca6b);
      h = Math.imul(h ^ (h >>> 16), 0x7feb352d) ^ Math.imul(y | 0, 0x27d4eb2f);
      h = Math.imul(h ^ (h >>> 15), 0x846ca68b) ^ Math.imul(z | 0, 0xc2b2ae35);
      h = Math.imul(h ^ (h >>> 13), 0x7feb352d);
      h ^= h >>> 16;
      return (h >>> 0) / 4294967296;
    }

    noise3D(x, y, z, salt) {
      const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
      const fx = x - ix, fy = y - iy, fz = z - iz;
      const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy), uz = fz * fz * (3 - 2 * fz);
      const h = (a, b, c) => this.hash3(ix + a, iy + b, iz + c, salt);
      const x00 = lerp(h(0, 0, 0), h(1, 0, 0), ux), x10 = lerp(h(0, 1, 0), h(1, 1, 0), ux);
      const x01 = lerp(h(0, 0, 1), h(1, 0, 1), ux), x11 = lerp(h(0, 1, 1), h(1, 1, 1), ux);
      return lerp(lerp(x00, x10, uy), lerp(x01, x11, uy), uz);
    }

    // Normalised fractal noise, roughly 0..1 around 0.5.
    fbmN(x, z, freq, octaves, off) {
      let val = 0, amp = 1, total = 0;
      for (let i = 0; i < octaves; i++) {
        val += this.noise2D(x * freq + off, z * freq - off) * amp;
        total += amp;
        freq *= 2.03;
        amp *= 0.5;
        off += 37.7;
      }
      return val / total;
    }

    // Everything about one column that depends only on (x, z).
    column(wx, wz) {
      const key = wx * 8192 + wz; // (z must stay within +-4096)
      let c = this.heightCache.get(key);
      if (c) return c;
      if (this.heightCache.size > 60000) this.heightCache.clear();
      const inside = wx > OLD_MIN_BOUND && wx < OLD_MAX_BOUND && wz > OLD_MIN_BOUND && wz < OLD_MAX_BOUND;
      const far = wx <= MID_MIN_BOUND || wx >= MID_MAX_BOUND || wz <= MID_MIN_BOUND || wz >= MID_MAX_BOUND;
      c = inside ? this.innerColumn(wx, wz) : far ? this.farColumn(wx, wz) : this.outerColumn(wx, wz);
      this.heightCache.set(key, c);
      return c;
    }

    // The original world (inside the old edge), unchanged.
    innerColumn(wx, wz) {
      // Domain warp: bends every large feature so nothing is a round blob.
      const qx = wx + (this.fbmN(wx, wz, 0.007, 3, 11) - 0.5) * 90;
      const qz = wz + (this.fbmN(wx, wz, 0.007, 3, 71) - 0.5) * 90;

      let cont = this.fbmN(qx, qz, 0.0045, 4, 5);
      cont = 0.5 + (cont - 0.5) * 1.9 + 0.1; // stretch: fbm bunches up near 0.5
      // Land around spawn; sea towards the world's edge, so the barrier is
      // out past an ocean rather than across a field.
      cont = lerp(cont, Math.max(cont, 0.6), smooth(160, 50, Math.hypot(wx, wz)));
      cont -= 0.45 * smooth(OLD_MAX_BOUND - 70, OLD_MAX_BOUND - 12, Math.max(Math.abs(wx), Math.abs(wz)));

      const temp = 0.5 + (this.fbmN(qx, qz, 0.006, 3, 301) - 0.5) * 2.2;
      const moist = 0.5 + (this.fbmN(qx, qz, 0.0065, 3, 607) - 0.5) * 2.2;
      const desertness = smooth(0.66, 0.74, temp);

      let h = spline(CONTINENT_CURVE, cont);
      const rough = 0.5 + (this.fbmN(wx, wz, 0.005, 2, 911) - 0.5) * 2;
      const hills = this.fbmN(wx, wz, 0.013, 4, 433) - 0.5;
      const landness = smooth(0.42, 0.52, cont);
      h += hills * (5 + 22 * smooth(0.3, 0.8, rough)) * lerp(1, 0.4, desertness) * (0.35 + 0.65 * landness);

      // Mountain ranges: ridged noise where the mask allows, only inland.
      // (no ranges right at spawn, so everyone starts in gentler country)
      const mask = smooth(0.58, 0.72, 0.5 + (this.fbmN(qx, qz, 0.0055, 3, 1301) - 0.5) * 2) * smooth(0.48, 0.58, cont) *
                   smooth(60, 170, Math.hypot(wx, wz));
      let mtn = 0;
      if (mask > 0) {
        let r = 0, amp = 1, tot = 0, f = 0.011;
        for (let i = 0; i < 4; i++) {
          r += (1 - Math.abs(this.noise2D(qx * f + 50 + i * 9, qz * f - 50) * 2 - 1)) * amp;
          tot += amp; amp *= 0.5; f *= 2.1;
        }
        r /= tot;
        mtn = mask * (14 + 46 * r * r);
        h += mtn;
      }
      if (h > 64) h = 64 + (h - 64) * 0.45; // round off the tallest peaks

      // Rivers: a thin band of a warped noise field, so they wind and branch.
      let river = 0;
      if (cont > 0.43 && Math.hypot(wx, wz) > 36) {
        const rv = Math.abs(this.fbmN(qx, qz, 0.005, 3, 1777) - 0.5);
        const width = 0.012, bank = 0.045;
        if (rv < width) {
          river = 1;
          h = Math.min(h, SEA_LEVEL - 1 - 3 * (1 - rv / width));
        } else if (rv < bank && h > SEA_LEVEL) {
          const t = smooth(width, bank, rv);
          river = 1 - t;
          h = SEA_LEVEL + (h - SEA_LEVEL) * t;
        }
      }

      const height = Math.max(MIN_Y + 10, Math.min(MAX_Y - 4, Math.floor(h)));
      let biome;
      if (height < SEA_LEVEL - 1 && river > 0.9) biome = 'River';
      else if (height < SEA_LEVEL - 1) biome = 'Ocean';
      else if (mtn > 10 && height > STONE_LINE - 12) biome = 'Mountains';
      else if (desertness > 0.5) biome = 'Desert';
      else if (temp < 0.36) biome = 'Snow Taiga';
      else if (moist > 0.55) biome = 'Forest';
      else biome = 'Plains';

      return { height, biome, cont, desertness, mountain: mtn, river, temp, moist, outer: 0, vast: 0 };
    }

    // The new land beyond the old edge: wide, flat country with gentle
    // swells (no mountain ranges), and oceans two or three times as deep.
    // A belt of deep sea runs right round the old world first, starting from
    // the old edge's own sea floor so there is no seam.
    outerColumn(wx, wz) {
      const out = Math.max(OLD_MIN_BOUND - wx, wx - OLD_MAX_BOUND, OLD_MIN_BOUND - wz, wz - OLD_MAX_BOUND);
      const seam = this.column(Math.max(OLD_MIN_BOUND + 1, Math.min(OLD_MAX_BOUND - 1, wx)),
                               Math.max(OLD_MIN_BOUND + 1, Math.min(OLD_MAX_BOUND - 1, wz)));

      const qx = wx + (this.fbmN(wx, wz, 0.006, 3, 2011) - 0.5) * 120;
      const qz = wz + (this.fbmN(wx, wz, 0.006, 3, 2077) - 0.5) * 120;
      let cont = this.fbmN(qx, qz, 0.0032, 4, 2203);
      cont = 0.5 + (cont - 0.5) * 2.0 + 0.08;
      cont -= 0.35 * smooth(150, 30, out); // the deep belt around the old world
      cont -= 0.5 * smooth(MID_MAX_BOUND - 90, MID_MAX_BOUND - 15, Math.max(Math.abs(wx), Math.abs(wz)));

      // Same climate noise as the old world, so biomes carry on across the sea.
      const temp = 0.5 + (this.fbmN(qx, qz, 0.006, 3, 301) - 0.5) * 2.2;
      const moist = 0.5 + (this.fbmN(qx, qz, 0.0065, 3, 607) - 0.5) * 2.2;
      const desertness = smooth(0.66, 0.74, temp);

      let h = spline(OUTER_CURVE, cont);
      const landness = smooth(0.43, 0.5, cont);
      const rough = 0.5 + (this.fbmN(wx, wz, 0.006, 2, 2311) - 0.5) * 2;
      const swell = this.fbmN(wx, wz, 0.011, 3, 2333) - 0.5;
      // Low swells on land; a rolling sea floor (bigger there) under the water.
      h += swell * lerp(14, 3 + 4 * smooth(0.3, 0.8, rough), landness);

      let river = 0;
      if (cont > 0.45) {
        const rv = Math.abs(this.fbmN(qx, qz, 0.004, 3, 2477) - 0.5);
        const width = 0.011, bank = 0.04;
        if (rv < width) {
          river = 1;
          h = Math.min(h, SEA_LEVEL - 2 - 3 * (1 - rv / width));
        } else if (rv < bank && h > SEA_LEVEL) {
          const t = smooth(width, bank, rv);
          river = 1 - t;
          h = SEA_LEVEL + (h - SEA_LEVEL) * t;
        }
      }

      // Ease out from the old edge's sea floor over the first 60 blocks.
      h = lerp(seam.height, h, smooth(0, 60, out));

      const height = Math.max(MIN_Y + 10, Math.min(MAX_Y - 4, Math.floor(h)));
      let biome;
      if (height < SEA_LEVEL - 1 && river > 0.9) biome = 'River';
      else if (height < SEA_LEVEL - 22) biome = 'Deep Ocean';
      else if (height < SEA_LEVEL - 1) biome = 'Ocean';
      else if (desertness > 0.5) biome = 'Desert';
      else if (temp < 0.36) biome = 'Snow Taiga';
      else if (moist > 0.55) biome = 'Forest';
      else biome = 'Plains';

      // Caves out here are one of two kinds, in big regions: vast caverns, or
      // narrow winding passages and cracks. They fade in past the old edge.
      const vast = smooth(0.44, 0.56, this.noise2D(wx * 0.0045 + 17.3, wz * 0.0045 - 61.9));
      return { height, biome, cont, desertness, mountain: 0, river, temp, moist,
               outer: smooth(0, 48, out), vast };
    }

    // ---- The whimsical ring ------------------------------------------------
    // The newest land, past the second old edge. Three slow noises compete for
    // every spot and the strongest names its biome; each biome shapes its own
    // hills, which flatten out towards its borders so neighbours meet level.
    farColumn(wx, wz) {
      const out = Math.max(MID_MIN_BOUND - wx, wx - MID_MAX_BOUND, MID_MIN_BOUND - wz, wz - MID_MAX_BOUND);
      const qx = wx + (this.fbmN(wx, wz, 0.007, 3, 3011) - 0.5) * 110;
      const qz = wz + (this.fbmN(wx, wz, 0.007, 3, 3077) - 0.5) * 110;
      let cont = this.fbmN(qx, qz, 0.0036, 4, 3203);
      cont = 0.5 + (cont - 0.5) * 1.8 + 0.15; // more land than sea
      cont -= 0.35 * smooth(110, 30, out);
      cont -= 0.55 * smooth(WORLD_MAX_BOUND - 90, WORLD_MAX_BOUND - 15, Math.max(Math.abs(wx), Math.abs(wz)));

      const score = WHIMSY.map((_, i) => this.noise2D(qx * 0.0042 + 31.7 * i + 5.2, qz * 0.0042 - 47.3 * i + 9.1));
      let kind = 0;
      for (let i = 1; i < 3; i++) if (score[i] > score[kind]) kind = i;
      const second = Math.max(...score.filter((_, i) => i !== kind));
      const strength = smooth(0, 0.07, score[kind] - second);

      let h = spline(OUTER_CURVE, cont);
      const landness = smooth(0.46, 0.53, cont);
      h += (this.fbmN(wx, wz, 0.011, 3, 3333) - 0.5) * lerp(14, 4, landness);
      let relief = 0;
      if (landness > 0) {
        if (kind === 0) {
          // Lollipop Hills: round domes, like gumdrops under a tablecloth.
          const C = 34, gx = Math.floor(wx / C), gz = Math.floor(wz / C);
          for (let i = gx - 1; i <= gx + 1; i++) {
            for (let j = gz - 1; j <= gz + 1; j++) {
              if (this.hash2(i + 0.5, j + 7.25) < 0.25) continue;
              const px = (i + 0.2 + 0.6 * this.hash2(i + 0.25, j)) * C, pz = (j + 0.2 + 0.6 * this.hash2(i, j + 0.25)) * C;
              const r = 11 + 8 * this.hash2(i + 0.75, j + 0.5);
              const d2 = ((wx - px) ** 2 + (wz - pz) ** 2) / (r * r);
              if (d2 < 1) relief = Math.max(relief, (1 - d2) * r * 0.62);
            }
          }
        } else if (kind === 1) {
          // Glowcap Hollow: broad flat steps, like shelves of fungus.
          const n = this.fbmN(wx, wz, 0.016, 3, 3457) * 9;
          relief = (Math.floor(n) + smooth(0.55, 1, n - Math.floor(n))) * 2 - 6;
        } else {
          // Patchwork Prairie: each square is stuffed, highest in the middle.
          const u = ((wx % QUILT) + QUILT) % QUILT / QUILT, v = ((wz % QUILT) + QUILT) % QUILT / QUILT;
          relief = 1 + 2.6 * Math.sqrt(16 * u * (1 - u) * v * (1 - v));
        }
      }
      h += relief * landness * strength;
      if (cont > 0.5 && h < SEA_LEVEL + 1) h = SEA_LEVEL + 1; // hollows stay dry
      if (out < 60) {
        const seam = this.column(Math.max(MID_MIN_BOUND + 1, Math.min(MID_MAX_BOUND - 1, wx)),
                                 Math.max(MID_MIN_BOUND + 1, Math.min(MID_MAX_BOUND - 1, wz)));
        h = lerp(seam.height, h, smooth(0, 60, out));
      }

      const height = Math.max(MIN_Y + 10, Math.min(MAX_Y - 4, Math.floor(h)));
      const whimsy = height >= SEA_LEVEL ? kind + 1 : 0; // 1-3, or 0 under water
      const biome = whimsy ? WHIMSY[kind] : height < SEA_LEVEL - 22 ? 'Deep Ocean' : 'Ocean';
      const vast = smooth(0.44, 0.56, this.noise2D(wx * 0.0045 + 17.3, wz * 0.0045 - 61.9));
      return { height, biome, cont, desertness: 0, mountain: 0, river: 0, temp: 0.5, moist: 0.5, outer: 1, vast, whimsy };
    }

    // The block on top of a column in the whimsical ring.
    whimsySurface(col, wx, wz) {
      if (col.whimsy === 1) return SUGAR_GRASS_ID;
      if (col.whimsy === 2) return MOON_MOSS_ID;
      const u = ((wx % QUILT) + QUILT) % QUILT, v = ((wz % QUILT) + QUILT) % QUILT;
      // White running stitches along the seams, a gap after every two.
      if ((u === 0 && v % 3 !== 2) || (v === 0 && u % 3 !== 2)) return 21;
      return QUILT_BASE + Math.floor(this.hash2(Math.floor(wx / QUILT) + 0.5, Math.floor(wz / QUILT) + 0.25) * 4);
    }

    // Everything that stands on it: lollipops, candy canes and gumdrops; giant
    // glowing mushrooms and their sprouts; yarn balls and buttons. At most one
    // big thing per GRID square. They are wider than a tree and may cross chunk
    // borders, so each chunk draws its share of all those near it, always in
    // the same order.
    growWhimsy(data, cx, cz, colAt) {
      const S = CHUNK_SIZE, GRID = 10, REACH = 7;
      const x0 = cx * S, z0 = cz * S;
      if (x0 - REACH > MID_MIN_BOUND && x0 + S + REACH < MID_MAX_BOUND && z0 - REACH > MID_MIN_BOUND && z0 + S + REACH < MID_MAX_BOUND) return;
      const idx = (lx, y, lz) => ((y - MIN_Y) * S + lz) * S + lx;
      const far = (wx, wz) => wx < MID_MIN_BOUND || wx > MID_MAX_BOUND || wz < MID_MIN_BOUND || wz > MID_MAX_BOUND;
      const put = (wx, y, wz, id) => {
        const lx = wx - x0, lz = wz - z0;
        if (lx < 0 || lx >= S || lz < 0 || lz >= S || y >= MAX_Y || !far(wx, wz)) return;
        const i = idx(lx, y, lz);
        if (data[i] === 0) data[i] = id;
      };
      const g0 = Math.floor((x0 - REACH) / GRID), g1 = Math.floor((x0 + S + REACH) / GRID);
      const k0 = Math.floor((z0 - REACH) / GRID), k1 = Math.floor((z0 + S + REACH) / GRID);
      for (let gx = g0; gx <= g1; gx++) {
        for (let gz = k0; gz <= k1; gz++) {
          const rnd = (n) => this.hash3(gx, n, gz, 57);
          if (rnd(0) > 0.55) continue;
          const wx = gx * GRID + 1 + Math.floor(rnd(1) * 8), wz = gz * GRID + 1 + Math.floor(rnd(2) * 8);
          if (!far(wx, wz) || Math.max(Math.abs(wx), Math.abs(wz)) > WORLD_MAX_BOUND - 20) continue;
          const col = this.column(wx, wz);
          if (!col.whimsy || col.height <= SEA_LEVEL) continue;
          const y0 = col.height + 1, roll = rnd(3), size = rnd(4), alongX = rnd(5) < 0.5;
          // Flat pictures stand facing along x or z.
          const flat = (a, y, id) => (alongX ? put(wx + a, y, wz, id) : put(wx, y, wz + a, id));
          if (col.whimsy === 1) {
            const candy = rnd(6) < 0.5 ? CHERRY_CANDY_ID : MINT_CANDY_ID;
            if (roll < 0.55) {
              // Lollipop: a tall stick and a round, swirled head.
              const r = 2 + Math.floor(size * 3), stick = 4 + Math.floor(rnd(7) * 5), cy = y0 + stick + r;
              for (let a = -r; a <= r; a++) {
                for (let b = -r; b <= r; b++) {
                  const d = Math.hypot(a, b);
                  if (d > r + 0.3) continue;
                  const swirl = Math.atan2(b, a) / (Math.PI * 2) * 2 + d / 2.6;
                  flat(a, cy + b, swirl - Math.floor(swirl) < 0.5 ? candy : 21);
                }
              }
              for (let y = y0; y < cy; y++) put(wx, y, wz, 21);
            } else if (roll < 0.75) {
              // Candy cane, hooked over at the top.
              const tall = 6 + Math.floor(size * 4);
              for (let y = 0; y < tall; y++) flat(0, y0 + y, CANDY_CANE_ID);
              for (const [a, b] of [[1, 0], [2, 0], [3, -1], [3, -2]]) flat(a, y0 + tall - 1 + b, CANDY_CANE_ID);
            } else {
              // A gumdrop.
              const r = 1.6 + size * 1.6;
              for (let a = -3; a <= 3; a++) for (let c = -3; c <= 3; c++) for (let b = -2; b <= 4; b++) {
                if (a * a + c * c + (Math.max(0, b) * 0.85) ** 2 <= r * r) put(wx + a, y0 + b, wz + c, GUMDROP_ID);
              }
            }
          } else if (col.whimsy === 2) {
            // Giant glowcap: a stem under a domed cap with a lip round its rim.
            const r = 3 + Math.floor(size * 3), stem = 4 + Math.floor(rnd(7) * 8);
            const cap = roll < 0.5 ? VIOLET_CAP_ID : AZURE_CAP_ID, top = y0 + stem;
            for (let a = -r; a <= r; a++) {
              for (let c = -r; c <= r; c++) {
                const d = Math.hypot(a, c);
                if (d > r + 0.3) continue;
                const rise = Math.round(Math.sqrt(Math.max(0, 1 - (d / (r + 0.5)) ** 2)) * r * 0.55);
                put(wx + a, top + rise, wz + c, cap);
                if (d > r - 1) for (let y = top - 1; y < top + rise; y++) put(wx + a, y, wz + c, cap);
              }
            }
            for (let y = y0; y < top + Math.round(r * 0.55); y++) put(wx, y, wz, GLOWCAP_STEM_ID);
          } else if (roll < 0.7) {
            // Yarn ball: up on a wooden needle, or on the ground with two
            // needles stuck through it.
            const yarn = rnd(6) < 0.5 ? PINK_YARN_ID : TEAL_YARN_ID;
            const up = roll < 0.45, r = 2 + size * 1.5, stick = up ? 4 + Math.floor(rnd(7) * 4) : 0;
            const cy = y0 + stick + Math.floor(r);
            if (up) for (let y = y0; y < cy; y++) put(wx, y, wz, BIRCH_LOG_ID);
            else for (let k = -5; k <= 5; k++) {
              flat(k, cy + 1 + k, BIRCH_LOG_ID);
              flat(-k, cy + 1 + k, BIRCH_LOG_ID);
            }
            for (let a = -4; a <= 4; a++) for (let b = -4; b <= 4; b++) for (let c = -4; c <= 4; c++) {
              if (a * a + b * b + c * c <= r * r) put(wx + a, cy + b, wz + c, yarn);
            }
          } else {
            // A giant button standing on its edge, with four holes.
            const r = 3 + Math.floor(size * 2);
            for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) {
              if (a * a + b * b > (r + 0.3) ** 2 || (Math.abs(a) === 1 && Math.abs(b) === 1)) continue;
              flat(a, y0 + r - 1 + b, BUTTON_ID);
            }
          }
        }
      }
      // Little glowcap sprouts between the big ones, thick in some places, and
      // small wild lollipops, which keep mostly to patches of their own.
      for (let lx = 0; lx < S; lx++) {
        for (let lz = 0; lz < S; lz++) {
          const col = colAt(lx, lz), wx = x0 + lx, wz = z0 + lz;
          if (col.whimsy === 1 && col.height > SEA_LEVEL && data[idx(lx, col.height, lz)] === SUGAR_GRASS_ID) {
            const bed = smooth(0.62, 0.85, this.noise2D(wx * 0.05 - 14.1, wz * 0.05 + 22.7));
            if (this.hash2(wx * 3.1 + 0.2, wz * 2.3 + 0.9) < 0.0008 + 0.03 * bed) put(wx, col.height + 1, wz, WILD_LOLLY_ID);
            continue;
          }
          if (col.whimsy !== 2 || col.height <= SEA_LEVEL || data[idx(lx, col.height, lz)] !== MOON_MOSS_ID) continue;
          const patch = smooth(0.5, 0.8, this.noise2D(wx * 0.07 + 3.3, wz * 0.07 - 8.8));
          if (this.hash2(wx * 2.7 + 0.4, wz * 3.3 + 0.6) < 0.008 + 0.09 * patch) put(wx, col.height + 1, wz, GLOWCAP_SPROUT_ID);
        }
      }
    }

    getSurfaceHeight(wx, wz) {
      return this.column(Math.floor(wx), Math.floor(wz)).height;
    }

    getBiome(wx, wz) {
      return this.column(Math.floor(wx), Math.floor(wz)).biome;
    }

    // Cave fields at a lattice point: [tunnel distance, cavern density].
    caveFields(x, y, z) {
      const n1 = this.noise3D(x / 34, y / 19, z / 34, 101) - 0.5;
      const n2 = this.noise3D(x / 34, y / 19, z / 34, 202) - 0.5;
      const tunnel = Math.hypot(n1, n2);
      const cavern = this.noise3D(x / 46, y / 24, z / 46, 303) * 0.65 + this.noise3D(x / 17, y / 12, z / 17, 404) * 0.35;
      return [tunnel, cavern];
    }

    generateChunkData(cx, cz) {
      const S = CHUNK_SIZE;
      const data = new Uint8Array(S * CHUNK_HEIGHT * S);
      const idx = (lx, y, lz) => ((y - MIN_Y) * S + lz) * S + lx;
      const x0 = cx * S, z0 = cz * S;

      // ---- cave lattice (every 4 blocks), blended per block below ----
      const G = 4, GN = S / G + 1, GY = Math.ceil(CHUNK_HEIGHT / G) + 1;
      const tun = new Float32Array(GN * GN * GY), cav = new Float32Array(GN * GN * GY);
      const gi = (gx, gy, gz) => (gy * GN + gz) * GN + gx;
      for (let gy = 0; gy < GY; gy++) {
        for (let gz = 0; gz < GN; gz++) {
          for (let gx = 0; gx < GN; gx++) {
            const [t, c] = this.caveFields(x0 + gx * G, MIN_Y + gy * G, z0 + gz * G);
            tun[gi(gx, gy, gz)] = t;
            cav[gi(gx, gy, gz)] = c;
          }
        }
      }
      const sample = (arr, lx, y, lz) => {
        const fx = lx / G, fy = (y - MIN_Y) / G, fz = lz / G;
        const ix = Math.min(GN - 2, Math.floor(fx)), iy = Math.min(GY - 2, Math.floor(fy)), iz = Math.min(GN - 2, Math.floor(fz));
        const tx = fx - ix, ty = fy - iy, tz = fz - iz;
        const a = lerp(arr[gi(ix, iy, iz)], arr[gi(ix + 1, iy, iz)], tx);
        const b = lerp(arr[gi(ix, iy + 1, iz)], arr[gi(ix + 1, iy + 1, iz)], tx);
        const c = lerp(arr[gi(ix, iy, iz + 1)], arr[gi(ix + 1, iy, iz + 1)], tx);
        const d = lerp(arr[gi(ix, iy + 1, iz + 1)], arr[gi(ix + 1, iy + 1, iz + 1)], tx);
        return lerp(lerp(a, b, ty), lerp(c, d, ty), tz);
      };

      // ---- columns ----
      const cols = [];
      for (let lz = 0; lz < S; lz++) for (let lx = 0; lx < S; lx++) cols.push(this.column(x0 + lx, z0 + lz));
      const colAt = (lx, lz) => cols[lz * S + lx];

      // ---- ore sites, one possible cluster per 4x4x4 cell ----
      const OG = 4, ON = S / OG, OY = Math.ceil(CHUNK_HEIGHT / OG);
      const sites = new Array(ON * ON * OY).fill(null);
      for (let oy = 0; oy < OY; oy++) {
        for (let oz = 0; oz < ON; oz++) {
          for (let ox = 0; ox < ON; ox++) {
            const bx = x0 + ox * OG, by = MIN_Y + oy * OG, bz = z0 + oz * OG;
            const sx = bx + 0.8 + this.hash3(bx, by, bz, 11) * 2.4;
            const sy = by + 0.8 + this.hash3(bx, by, bz, 12) * 2.4;
            const sz = bz + 0.8 + this.hash3(bx, by, bz, 13) * 2.4;
            const col = colAt(Math.floor(sx) - x0, Math.floor(sz) - z0);
            const depth = col.height - sy;
            if (depth < 1) continue;
            const mountain = col.mountain > 8 || col.height > STONE_LINE - 6;
            const pDiamond = sy < -40 ? 0.03 + 0.03 * smooth(-40, -60, sy) : 0;
            const pGold = depth > 4 ? (sy < -30 ? 0.02 : 0.012) : 0;
            const pIron = (sy > -58 && sy < 10) ? Math.max(0.02, 0.08 * (1 - Math.abs(sy + 22) / 36)) : 0;
            const pCoal = (sy > -20 && depth < 40) ? (mountain ? 0.15 : 0.06) : 0;
            const r = this.hash3(bx, by, bz, 14);
            let ore = 0, rad = 0;
            const size = this.hash3(bx, by, bz, 15);
            if (r < pDiamond) { ore = 19; rad = 0.8 + size * 0.5; }
            else if (r < pDiamond + pGold) { ore = 18; rad = 0.9 + size * 0.6; }
            else if (r < pDiamond + pGold + pIron) { ore = 17; rad = 1.0 + size * 0.8; }
            else if (r < pDiamond + pGold + pIron + pCoal) { ore = 16; rad = 1.1 + size * 0.9; }
            if (ore) sites[(oy * ON + oz) * ON + ox] = { ore, sx, sy, sz, r2: rad * rad };
          }
        }
      }

      for (let lz = 0; lz < S; lz++) {
        for (let lx = 0; lx < S; lx++) {
          const wx = x0 + lx, wz = z0 + lz;
          if (wx <= WORLD_MIN_BOUND || wx >= WORLD_MAX_BOUND || wz <= WORLD_MIN_BOUND || wz >= WORLD_MAX_BOUND) {
            for (let y = MIN_Y; y < MAX_Y; y++) data[idx(lx, y, lz)] = y === MIN_Y ? 11 : 23;
            continue;
          }
          const col = colAt(lx, lz);
          const top = col.height;
          const jitter = Math.floor(this.hash2(wx * 0.37, wz * 0.41) * 4) - 2;
          const snowy = top >= SNOW_LINE + jitter;
          const rocky = !snowy && (top >= STONE_LINE + jitter || (col.mountain > 12 && top >= STONE_LINE - 8 + jitter));
          const underwater = top < SEA_LEVEL;
          const desert = col.desertness > 0.5 + (this.hash2(wx * 0.9, wz * 0.7) - 0.5) * 0.12;
          const beach = !underwater && top <= SEA_LEVEL + 1 && col.biome !== 'Mountains';

          // Surface and the few blocks under it.
          let surf, sub, subDepth = 3;
          if (snowy) { surf = 20; sub = 3; }
          else if (rocky) { surf = 3; sub = 3; }
          else if (underwater) {
            const patch = this.noise2D(wx * 0.09 + 7, wz * 0.09 - 3);
            if (col.river > 0.5 && patch > 0.62) surf = CLAY_ID;
            else if (top < SEA_LEVEL - 5 || patch < 0.3) surf = GRAVEL_ID;
            else surf = 8;
            sub = surf === CLAY_ID ? CLAY_ID : 8;
            subDepth = 2;
          }
          else if (col.whimsy) { surf = this.whimsySurface(col, wx, wz); sub = col.whimsy === 3 ? 21 : 2; subDepth = 2; }
          else if (desert) { surf = 8; sub = 8; subDepth = 5; }
          else if (beach) { surf = 8; sub = 8; }
          else if (col.biome === 'Snow Taiga') { surf = 20; sub = 2; }
          else { surf = 1; sub = 2; }

          // Caves may reach up to here (entrances open to the sky on land).
          const entrance = !underwater && !col.whimsy && col.river < 0.05 && top > SEA_LEVEL + 2 &&
                           this.noise2D(wx * 0.03 + 91, wz * 0.03 - 47) > 0.78;
          const caveTop = underwater || col.river > 0.05 ? top - 10 : (entrance ? top : top - 6);

          for (let y = MIN_Y; y < MAX_Y; y++) {
            const i = idx(lx, y, lz);
            if (y <= MIN_Y + 1) { data[i] = 11; continue; }
            if (y > top) {
              if (y <= SEA_LEVEL) data[i] = WATER_ID;
              continue;
            }
            // Caves (not into the bedrock floor's top layers)
            if (y <= caveTop && y > MIN_Y + 3) {
              const t = sample(tun, lx, y, lz);
              const deep = smooth(10, -40, y);
              let tunnelR = 0.052 + 0.018 * deep;
              let cavernAt = 0.745 - 0.05 * deep;
              let crack = 0;
              if (col.outer > 0) {
                const narrow = col.outer * (1 - col.vast), vast = col.outer * col.vast;
                tunnelR *= 1 - 0.4 * narrow;           // thinner tubes...
                crack = 0.013 * narrow;                // ...plus tall thin cracks
                cavernAt += 0.25 * narrow - 0.075 * vast * (0.4 + 0.6 * deep); // no caverns / huge ones
              }
              let open = t < tunnelR;
              if (!open && !entrance) {
                const cv = sample(cav, lx, y, lz);
                open = cv > cavernAt || (crack > 0 && Math.abs(cv - 0.5) < crack && y < top - 8);
              }
              if (open) { data[i] = 0; continue; }
            }
            if (y === top) { data[i] = surf; continue; }
            if (y >= top - subDepth) { data[i] = sub; continue; }

            // Rock, by depth, with dithered layer boundaries.
            const d = Math.floor(this.hash3(wx, y, wz, 21) * 5) - 2;
            let rock = y < SCORCHED_Y + d ? SCORCHED_STONE_ID : (y < DEEPSLATE_Y + d ? 22 : 3);
            const site = sites[(Math.floor((y - MIN_Y) / OG) * ON + Math.floor(lz / OG)) * ON + Math.floor(lx / OG)];
            if (site) {
              const dx = wx + 0.5 - site.sx, dy = y + 0.5 - site.sy, dz = wz + 0.5 - site.sz;
              if (dx * dx + dy * dy + dz * dz <= site.r2) rock = site.ore;
            }
            data[i] = rock;
          }

          // Gravel strewn over some cave floors.
          for (let y = MIN_Y + 3; y < top - 6; y++) {
            const i = idx(lx, y, lz);
            if (data[idx(lx, y + 1, lz)] !== 0) continue;
            const b = data[i];
            if ((b === 3 || b === 22 || b === SCORCHED_STONE_ID) && this.noise2D(wx * 0.21 + y * 1.7, wz * 0.21) > 0.7) data[i] = GRAVEL_ID;
          }
        }
      }

      this.carveStructures(data, cx, cz);
      this.growPlants(data, cx, cz, colAt);
      this.growSeaPlants(data, cx, cz, colAt);
      this.growWhimsy(data, cx, cz, colAt);
      this.buildSkyFortress(data, cx, cz);
      this.buildSkyRocks(data, cx, cz);
      this.crownPeaks(data, cx, cz, colAt);
      return data;
    }

    // The floating rock (see SKY_FORTRESS): a lumpy disc with a flattish
    // top, tapering underneath to a ragged point, hollowed out inside. The
    // hollow is lit by two lanterns set in its wall and holds the egg.
    buildSkyFortress(data, cx, cz) {
      const F = SKY_FORTRESS, S = CHUNK_SIZE, R = 17;
      const x0 = cx * S, z0 = cz * S;
      if (x0 + S <= F.x - R || x0 > F.x + R || z0 + S <= F.z - R || z0 > F.z + R) return;
      const idx = (lx, y, lz) => ((y - MIN_Y) * S + lz) * S + lx;
      // The rock's outline in one column: [bottom, top], or null outside it.
      const span = (wx, wz) => {
        const r = Math.hypot(wx - F.x, wz - F.z);
        const edge = 11.5 + this.noise2D(wx * 0.17 + 3.1, wz * 0.17 - 7.7) * 4.5;
        if (r > edge) return null;
        const t = r / edge;
        const lump = r < 3 ? 0 : Math.floor(this.noise2D(wx * 0.3, wz * 0.3) * 2);
        const drip = Math.floor(this.hash2(wx * 1.3, wz * 0.7) * 4);
        return [F.top - 5 - Math.floor(Math.pow(1 - t, 0.8) * 26) + drip, F.top - Math.floor(t * t * 5) + lump];
      };
      const rock = (wx, y, wz) => { const sp = span(wx, wz); return !!sp && y >= sp[0] && y <= sp[1]; };
      // The hollow: a wobbly egg-shaped room, but never closer than 3 blocks
      // to the outside, so the shell has no holes.
      const SHELL = [[3, 0, 0], [-3, 0, 0], [0, 3, 0], [0, -3, 0], [0, 0, 3], [0, 0, -3],
                     [2, 2, 0], [-2, 2, 0], [2, -2, 0], [-2, -2, 0], [0, 2, 2], [0, 2, -2], [0, -2, 2], [0, -2, -2],
                     [2, 0, 2], [2, 0, -2], [-2, 0, 2], [-2, 0, -2]];
      const hollow = (wx, y, wz) => {
        const dx = wx - F.x, dz = wz - F.z, dy = y - F.cavityY;
        const wob = Math.hypot(dx, dz) > 2 ? (this.noise3D(wx * 0.25, y * 0.25, wz * 0.25, 777) - 0.5) * 0.35 : 0;
        if ((dx * dx + dz * dz) / 64 + (dy * dy) / 25 >= 1 + wob) return false;
        return SHELL.every(([ox, oy, oz]) => rock(wx + ox, y + oy, wz + oz));
      };
      for (let lz = 0; lz < S; lz++) {
        for (let lx = 0; lx < S; lx++) {
          const wx = x0 + lx, wz = z0 + lz;
          const sp = span(wx, wz);
          if (!sp) continue;
          const [bottom, top] = sp;
          for (let y = bottom; y <= top; y++) {
            let id = 0;
            if (!hollow(wx, y, wz)) {
              const roll = this.hash3(wx, y, wz, 91);
              id = y === top ? (roll < 0.25 ? GRAVEL_ID : 3)
                 : y < bottom + 3 ? (roll < 0.5 ? SCORCHED_STONE_ID : 22)
                 : roll < 0.012 ? 18 : roll < 0.04 ? 17 : roll < 0.1 ? 4 : 3;
            }
            data[idx(lx, y, lz)] = id;
          }
        }
      }
      // The egg on a stone floor in the middle of the hollow, and the lamps.
      const put = (wx, y, wz, id) => {
        const lx = wx - x0, lz = wz - z0;
        if (lx >= 0 && lx < S && lz >= 0 && lz < S) data[idx(lx, y, lz)] = id;
      };
      const floor = F.cavityY - 4;
      for (let ox = -1; ox <= 1; ox++) for (let oz = -1; oz <= 1; oz++) put(F.x + ox, floor - 1, F.z + oz, 3);
      put(F.x, floor, F.z, EGG_ID);
      put(F.x + 8, F.cavityY, F.z, 24);
      put(F.x - 8, F.cavityY, F.z, 24);
    }

    // The sky rock in one square of the world, or null: { x, z, r }. It keeps
    // well clear of mountains, the start, the sky fortress and the world's edge.
    skyRockIn(i, j) {
      if (!this.rockCache) this.rockCache = new Map();
      const key = `${i},${j}`;
      let rock = this.rockCache.get(key);
      if (rock !== undefined) return rock;
      rock = null;
      for (let n = 0; n < 12 && !rock; n++) {
        const stray = 0.25 + 0.05 * n; // near the middle of its square, if there is room
        const x = Math.round((i + 0.5 + stray * (this.hash3(i, n, j, 501) - 0.5)) * SKY_ROCK_CELL);
        const z = Math.round((j + 0.5 + stray * (this.hash3(i, n, j, 502) - 0.5)) * SKY_ROCK_CELL);
        if (Math.max(Math.abs(x), Math.abs(z)) > WORLD_MAX_BOUND - 60 || Math.hypot(x, z) < 200 ||
            Math.hypot(x - SKY_FORTRESS.x, z - SKY_FORTRESS.z) < 150) continue;
        let clear = this.getSurfaceHeight(x, z) <= 44;
        for (let k = 0; k < 16 && clear; k++) {
          const a = k * Math.PI / 4, d = k < 8 ? 10 : 20;
          clear = this.getSurfaceHeight(Math.round(x + Math.cos(a) * d), Math.round(z + Math.sin(a) * d)) <= 44;
        }
        if (clear) rock = { x, z, r: 11 + this.hash3(i, 9, j, 503) * 3 };
      }
      this.rockCache.set(key, rock);
      return rock;
    }

    // Sky rocks whose middle is within `reach` blocks of (x, z).
    skyRocksNear(x, z, reach) {
      const out = [], C = SKY_ROCK_CELL;
      for (let i = Math.floor((x - reach) / C); i <= Math.floor((x + reach) / C); i++) {
        for (let j = Math.floor((z - reach) / C); j <= Math.floor((z + reach) / C); j++) {
          const k = this.skyRockIn(i, j);
          if (k && Math.hypot(k.x - x, k.z - z) <= reach) out.push(k);
        }
      }
      return out;
    }

    // Built like the sky fortress, but flat as a pancake and solid.
    buildSkyRocks(data, cx, cz) {
      const S = CHUNK_SIZE, x0 = cx * S, z0 = cz * S;
      const idx = (lx, y, lz) => ((y - MIN_Y) * S + lz) * S + lx;
      for (const F of this.skyRocksNear(x0 + S / 2, z0 + S / 2, 32)) {
        // The rock in one column: [bottom, top], or null outside it.
        const span = (wx, wz) => {
          const d = Math.hypot(wx - F.x, wz - F.z);
          const edge = F.r + (this.noise2D(wx * 0.17 + 3.1, wz * 0.17 - 7.7) - 0.5) * 6;
          if (d > edge) return null;
          const t = d / edge;
          const top = SKY_ROCK_TOP - Math.floor(t * t * 2) + Math.floor(this.noise2D(wx * 0.3, wz * 0.3) * 2);
          return [SKY_ROCK_TOP - 1 - Math.floor(Math.pow(1 - t, 0.5) * 5) - Math.floor(this.hash2(wx * 1.3, wz * 0.7) * 2), top];
        };
        for (let lz = 0; lz < S; lz++) {
          for (let lx = 0; lx < S; lx++) {
            const wx = x0 + lx, wz = z0 + lz, sp = span(wx, wz);
            if (!sp) continue;
            for (let y = sp[0]; y <= sp[1]; y++) {
              const roll = this.hash3(wx, y, wz, 91);
              data[idx(lx, y, lz)] = y === sp[1] ? (roll < 0.25 ? GRAVEL_ID : 3)
                : y < sp[0] + 2 ? (roll < 0.5 ? SCORCHED_STONE_ID : 22)
                : roll < 0.012 ? 18 : roll < 0.04 ? 17 : roll < 0.1 ? 4 : 3;
            }
          }
        }
        for (let n = 0; n < SKY_ROCK_GEMS; n++) {
          const a = (n + this.hash3(F.x, n, F.z, 504)) / SKY_ROCK_GEMS * Math.PI * 2 * 5;
          const d = Math.sqrt(0.02 + 0.98 * (n + 0.5) / SKY_ROCK_GEMS) * (F.r - 4);
          const wx = Math.round(F.x + Math.cos(a) * d), wz = Math.round(F.z + Math.sin(a) * d);
          const lx = wx - x0, lz = wz - z0;
          if (lx < 0 || lx >= S || lz < 0 || lz >= S) continue;
          const sp = span(wx, wz);
          if (sp) data[idx(lx, sp[0] + Math.floor(this.hash3(F.x, n, F.z, 505) * (sp[1] - sp[0] + 1)), lz)] = EMERALD_ORE_ID;
        }
      }
    }

    // An emerald on the very top of about half of the high mountains: columns
    // with nothing higher within PEAK_RADIUS (a tie goes to the last one).
    crownPeaks(data, cx, cz, colAt) {
      const S = CHUNK_SIZE;
      for (let lz = 0; lz < S; lz++) {
        for (let lx = 0; lx < S; lx++) {
          const col = colAt(lx, lz), h = col.height;
          if (!(col.mountain > 10) || h < PEAK_HEIGHT) continue;
          const wx = cx * S + lx, wz = cz * S + lz;
          if (this.hash2(wx * 0.83 + 0.4, wz * 0.61 + 0.2) >= PEAK_CHANCE) continue;
          let peak = true;
          for (let r = 1; r <= PEAK_RADIUS && peak; r++) {
            for (let k = -r; k < r && peak; k++) {
              for (const [dx, dz] of [[k, -r], [r, k], [-k, r], [-r, -k]]) {
                const o = this.getSurfaceHeight(wx + dx, wz + dz);
                if (o > h || (o === h && (dx > 0 || (dx === 0 && dz > 0)))) { peak = false; break; }
              }
            }
          }
          const i = ((h - MIN_Y) * S + lz) * S + lx;
          if (peak && data[i] !== 0) data[i] = EMERALD_ORE_ID;
        }
      }
    }

    // Seagrass and kelp on the sea floor. A slow noise makes meadows where
    // they grow thick and bare patches between; kelp needs deeper water and
    // grows in columns that stop at least a block under the surface.
    growSeaPlants(data, cx, cz, colAt) {
      const S = CHUNK_SIZE;
      const idx = (lx, y, lz) => ((y - MIN_Y) * S + lz) * S + lx;
      for (let lx = 0; lx < S; lx++) {
        for (let lz = 0; lz < S; lz++) {
          const top = colAt(lx, lz).height;
          const depth = SEA_LEVEL - top; // water cells above the floor
          if (depth < 2 || top <= MIN_Y + 2) continue;
          const ground = data[idx(lx, top, lz)];
          if (ground !== 8 && ground !== GRAVEL_ID && ground !== CLAY_ID) continue;
          if (data[idx(lx, top + 1, lz)] !== WATER_ID) continue;
          const wx = cx * S + lx, wz = cz * S + lz;
          const meadow = this.noise2D(wx * 0.045 - 61.3, wz * 0.045 + 17.9);
          const roll = this.hash2(wx * 3.7 + 0.31, wz * 2.9 + 0.77);
          const kelpChance = depth >= 4 ? 0.05 + 0.3 * smooth(0.4, 0.7, meadow) : 0;
          if (roll < kelpChance) {
            const maxH = depth - 1;
            const h = Math.min(maxH, 2 + Math.floor(this.hash2(wx * 1.3, wz * 1.7) * (maxH - 1)));
            for (let k = 1; k <= h; k++) {
              if (data[idx(lx, top + k, lz)] !== WATER_ID) break;
              data[idx(lx, top + k, lz)] = KELP_ID;
            }
          } else if (roll < kelpChance + 0.04 + 0.42 * smooth(0.35, 0.65, meadow)) {
            data[idx(lx, top + 1, lz)] = SEAGRASS_ID;
          }
        }
      }
    }

    // Trees, pines and cacti. Trees grow in groves: a slow "grove" noise
    // decides where woods are thick and where the land is open, and a second
    // slow noise decides whether a grove is oak or birch, so the two kinds
    // form their own patches of forest (mixing a little where they meet).
    growPlants(data, cx, cz, colAt) {
      const S = CHUNK_SIZE;
      const idx = (lx, y, lz) => ((y - MIN_Y) * S + lz) * S + lx;
      const trunks = []; // [lx, lz] of trees already grown in this chunk
      for (let lx = 2; lx < S - 2; lx++) {
        for (let lz = 2; lz < S - 2; lz++) {
          const wx = cx * S + lx, wz = cz * S + lz;
          if (wx <= WORLD_MIN_BOUND + 3 || wx >= WORLD_MAX_BOUND - 3 || wz <= WORLD_MIN_BOUND + 3 || wz >= WORLD_MAX_BOUND - 3) continue;
          const col = colAt(lx, lz);
          const top = col.height;
          if (top <= SEA_LEVEL || top + 10 >= MAX_Y || top >= STONE_LINE - 2) continue; // no trees above the tree line
          const ground = data[idx(lx, top, lz)];
          const roll = this.hash2(wx * 1.9, wz * 2.3);

          if (ground === 8 && col.desertness > 0.5) {
            if (roll < 0.013 && data[idx(lx, top + 1, lz)] === 0) {
              const hgt = 1 + Math.floor(this.hash2(wx, wz) * 3);
              for (let ty = 1; ty <= hgt; ty++) data[idx(lx, top + ty, lz)] = CACTUS_ID;
            }
            continue;
          }
          if (ground !== 1 && ground !== 20) continue;
          if (data[idx(lx, top + 1, lz)] !== 0) continue;

          const grove = this.noise2D(wx * 0.03 + 13.7, wz * 0.03 - 29.1) * 0.8 +
                        this.noise2D(wx * 0.11 - 5.3, wz * 0.11 + 8.9) * 0.2;
          let chance;
          if (col.biome === 'Forest') chance = 0.006 + 0.15 * smooth(0.42, 0.66, grove);
          else if (col.biome === 'Snow Taiga') chance = 0.006 + 0.09 * smooth(0.48, 0.7, grove);
          else if (col.biome === 'Mountains') chance = 0.006;
          else chance = 0.002 + 0.12 * smooth(0.6, 0.78, grove); // plains: small woods
          if (roll >= chance) continue;
          // Keep trunks at least one block apart.
          if (trunks.some(([tx, tz]) => Math.abs(tx - lx) <= 1 && Math.abs(tz - lz) <= 1)) continue;
          trunks.push([lx, lz]);

          const put = (dx, dy, dz, id) => {
            const y = top + dy;
            if (y < MAX_Y && data[idx(lx + dx, y, lz + dz)] === 0) data[idx(lx + dx, y, lz + dz)] = id;
          };
          const trim = (dx, dy, dz) => this.hash3(wx + dx, top + dy, wz + dz, 31) < 0.5; // ragged leaf corners
          if (col.biome === 'Snow Taiga') {
            // Pine: tall trunk, narrow layered cone.
            const trunkH = 6 + Math.floor(this.hash2(wx, wz) * 3);
            for (let ty = 1; ty <= trunkH; ty++) data[idx(lx, top + ty, lz)] = 5;
            for (let dy = 3; dy <= trunkH + 1; dy++) {
              const rad = dy === trunkH + 1 ? 0 : ((trunkH - dy) % 2 === 0 ? 2 : 1);
              for (let dx = -rad; dx <= rad; dx++) {
                for (let dz = -rad; dz <= rad; dz++) {
                  if (rad === 2 && Math.abs(dx) === 2 && Math.abs(dz) === 2) continue;
                  put(dx, dy, dz, 7);
                }
              }
            }
            continue;
          }

          const kind = this.noise2D(wx * 0.018 - 71.3, wz * 0.018 + 44.6);
          const birch = (kind > 0.5) !== (this.hash2(wx * 3.1, wz * 0.7) < 0.1);
          if (birch) {
            // Birch: tall, slim, pale trunk with a narrow crown.
            const trunkH = 5 + Math.floor(this.hash2(wx, wz) * 3);
            for (let ty = 1; ty <= trunkH; ty++) data[idx(lx, top + ty, lz)] = BIRCH_LOG_ID;
            for (let dy = trunkH - 2; dy <= trunkH + 1; dy++) {
              const rad = dy >= trunkH ? 1 : 2;
              for (let dx = -rad; dx <= rad; dx++) {
                for (let dz = -rad; dz <= rad; dz++) {
                  const corner = Math.abs(dx) === rad && Math.abs(dz) === rad;
                  if (corner && (dy === trunkH + 1 || trim(dx, dy, dz))) continue;
                  put(dx, dy, dz, BIRCH_LEAVES_ID);
                }
              }
            }
          } else {
            // Oak: short, thick, wide round crown.
            const trunkH = 4 + Math.floor(this.hash2(wx, wz) * 2);
            for (let ty = 1; ty <= trunkH; ty++) data[idx(lx, top + ty, lz)] = 5;
            for (let dy = trunkH - 2; dy <= trunkH + 1; dy++) {
              const rad = dy === trunkH + 1 ? 1 : 2;
              for (let dx = -rad; dx <= rad; dx++) {
                for (let dz = -rad; dz <= rad; dz++) {
                  const corner = Math.abs(dx) === rad && Math.abs(dz) === rad;
                  if (corner && (dy === trunkH + 1 || dy === trunkH - 2 || trim(dx, dy, dz))) continue;
                  put(dx, dy, dz, 7);
                }
              }
            }
          }
        }
      }
    }
  }

  const api = {
    DROP_LIFETIME, DROP_WARN, DROP_NEAR, stepDrop,
    SCORCHED_STONE_ID, GRAVEL_ID, CACTUS_ID, CLAY_ID, CURRENT_GEN,
    WHIMSY, SUGAR_GRASS_ID, CANDY_CANE_ID, CHERRY_CANDY_ID, MINT_CANDY_ID, GUMDROP_ID, GUMDROP_CANDY_ID,
    MOON_MOSS_ID, GLOWCAP_STEM_ID, VIOLET_CAP_ID, AZURE_CAP_ID, GLOWCAP_SPROUT_ID, QUILT_BASE, PINK_YARN_ID, TEAL_YARN_ID, BUTTON_ID,
    WILD_LOLLY_ID, BOOM_LOLLY_ID, LOLLY_REACH, LOLLY_FUSE, LOLLY_RADIUS, LOLLY_DAMAGE, LOLLY_STICKY, POP_RADIUS, POP_DAMAGE, popDamage,
    EMERALD_ORE_ID, EMERALD_ID, SKY_ROCK_CELL, SKY_ROCK_TOP, SKY_ROCK_GEMS, BONE_ID, BONE_LUCK, BONE_FULL,
    CAP_LIGHT, SPROUT_LIGHT, BOUNCY, SOFT, MID_MIN_BOUND, MID_MAX_BOUND,
    OLD_RADIUS_CHUNKS, OLD_MIN_BOUND, OLD_MAX_BOUND, SKY_FORTRESS,
    BISCUIT_ID, EGG_ID, INCUBATOR_ID, INCUBATOR_EGG_ID, RAW_PORKCHOP_ID, RAW_STEAK_ID,
    STICKPOWMAN, STICKPOWMAN_HP, STICKPOWMAN_HEIGHT, STICKPOWMAN_RANGE, STICKPOWMAN_VOLLEY,
    STICKPOWMAN_ARROWS, STICKPOWMAN_ARROW_DAMAGE, STICKPOWMAN_KNOCKBACK, STICKPOWMAN_LIFT,
    HATCH_SECONDS, WHOOPSIE, WHOOPSIE_HP, WHOOPSIE_ROUND_HP, WHOOPSIE_HEIGHT, WHOOPSIE_HEIGHT_BIG, WHOOPSIE_HALF, WHOOPSIE_RANGE,
    WHOOPSIE_PECK_DAMAGE, WHOOPSIE_WING_DAMAGE, WHOOPSIE_WING_RADIUS, WHOOPSIE_FOOT, TOME_ID, GOOSE_EGG_IDS, GOOSE_EAT_RANGE, MAGIC_BEANS_ID, GUARD_BEANS,
    BLESSING_KEYS, cleanBlessings,
    TOME2_ID, GOOSE2_EGG_IDS, EDGE_DISTANCE, EDGE_GUARDS, PILLAR_TOP, WHOOPSIE_ROUND2_HP, TALK_RANGE,
    CHEST_ID, BIRCH_LOG_ID, BIRCH_LEAVES_ID, CHEST_SLOTS,
    RAIL_ID, RAIL_Z_ID, SLED_ID, IS_RAIL, RAIL_DIRS, SLED_SPEED, SLED_FOOT, SLED_BOOST_DRAG, SLED_DRAG, rollRail, railGlide, passDistance, sledBlast, blastAlong, railLinks, railEnd, railPairs, railPoint, railPose,
    SIGN_ID, SIGN_BASE, SIGN_ROWS, SIGN_CHARS, IS_SIGN, signId, signYaw, cleanSignLines,
    CHUNK_SIZE, WORLD_RADIUS_CHUNKS, MIN_Y, MAX_Y, CHUNK_HEIGHT, SEA_LEVEL,
    STONE_LINE, SNOW_LINE, WORLD_MIN_BOUND, WORLD_MAX_BOUND,
    TORCH_ID, WATER_ID, FURNACE_ID, DAY_LENGTH_SECONDS,
    WALL_TORCH_BASE, WALL_TORCH_DIRS, IS_TORCH,
    BED_ID, BED_BASE, BED_DIRS, IS_BED, bedId, bedPart, bedOtherHalf,
    DOOR_ID, DOOR_BASE, IS_DOOR, doorId, doorPart, sameDoor, doorPanel, inDoorPanel, blocksPoint,
    STRING_ID, LADDER_ID, ROPE_ID, PASSABLE, CLIMBABLE, leadsIntoWater, shoreYaw, landSpawnY,
    EMIT, FURNACE_LIGHT, exposedToSky, blockLit, isDarkSpot, hostileSpawnY,
    RAW_IRON_ID, RAW_GOLD_ID, SMELT_RECIPES, FUEL_VALUES, SMELT_SECONDS, furnaceCanOutput, tickFurnace,
    SEAGRASS_ID, KELP_ID, IS_SEA_PLANT,
    FLOW_BASE, FLOW_MAX, FALLING_WATER_ID, FLOW_STEP_SECONDS, IS_WATER, isFlowingWater, waterHeight, WaterFlow,
    ARROW_ID, BOW_ID, rollMobDrops, moveMob, MOB_JUMP,
    ARROW_GRAVITY, ARROW_LIFETIME, SKELETON_ARROW_SPEED, SKELETON_ARROW_DAMAGE, SKELETON_AIM_ERROR,
    TROLL_HALF, TROLL_HEIGHT, TROLL_MAX_Y, TROLL_CHANCE, TROLL_REST, TROLL_WINDUP, isHugeRoom,
    aimArrow, stepArrow, insideBody, hostilePlan,
    LEATHER_ID, SADDLE_ID, PIG_HP, MOB_HP, MOUNT_HP, PIG_HEAL_SECONDS, PIG_HEAL_WAIT, MOUNT_SPEED, MOUNT_SEAT, SAFE_FALL_SPEED, pigFallDamage,
    PASSIVE_TYPES, HOSTILE_TYPES, MOB_TYPES, MOB_SPAWN_MIN, MOB_SPAWN_MAX, MOB_LEASH, MOB_REST_CHANCE, PASSIVE_RESPAWN_INTERVAL, MOB_RESPAWN_MIN,
    NIGHT_HOSTILE_CAP, HOSTILE_SPAWN_INTERVAL, HOSTILE_SPAWN_MIN, HOSTILE_SPAWN_MAX,
    CAVE_SPAWN_MIN, CAVE_SPAWN_MAX, HOSTILE_SPAWN_TRIES, hostileSpawnRing,
    TNT_ID, TNT_FUSE, TNT_CHAIN_FUSE, TNT_BLAST_R2, TNT_DAMAGE_RADIUS, TNT_MAX_DAMAGE, tntDamage,
    DAWN_POOF_SPREAD, AGGRO_RADIUS, AGGRO_RADIUS_SNEAK, AGGRO_LOSE, HOSTILE_STATS, MOB_DROPS,
    isNightTime, Terrain
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoxelShared = api;
})(typeof window !== 'undefined' ? window : globalThis);
