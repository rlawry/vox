'use strict';
// Builds dist\VoxelCraft Server.exe: the whole server, the game page and the
// ws library sealed inside a copy of runtime\node.exe (a Node.js "single
// executable application"), so nothing readable sits next to it.
//
//   runtime\node.exe server\build-exe.js [--install "<play folder>"]
//
// --install also copies the exe (with README.txt and read_this.txt) into the
// play folder, the one the family opens. Nothing there affects the build.
//
// Needs postject (the tool that puts the code into the exe) in .build\,
// installed once with:  npm install --prefix .build postject

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BUILD = path.join(ROOT, '.build');
const DIST = path.join(ROOT, 'dist');
const NODE = path.join(ROOT, 'runtime', 'node.exe');
const EXE = path.join(DIST, 'VoxelCraft Server.exe');
const ENTRY = path.join(ROOT, 'server', 'server.js');
const PACKAGES = { ws: path.join(ROOT, 'server', 'node_modules', 'ws', 'index.js') };

// ---- bundle every module the server needs into one script ----
const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');
const modules = new Map(); // id -> { code, deps: { spec: id } }
function resolveFile(spec, fromDir) {
  if (PACKAGES[spec]) return PACKAGES[spec];
  if (!spec.startsWith('.')) return null; // built-in (or optional, left to fail)
  const base = path.resolve(fromDir, spec);
  for (const f of [base, base + '.js', path.join(base, 'index.js')]) {
    if (fs.existsSync(f) && fs.statSync(f).isFile()) return f;
  }
  throw new Error(`Cannot find ${spec} from ${fromDir}`);
}
function add(file) {
  const id = rel(file);
  if (modules.has(id)) return id;
  const code = fs.readFileSync(file, 'utf8').replace(/^#!.*/, '');
  const mod = { code, deps: {} };
  modules.set(id, mod);
  for (const m of code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const target = resolveFile(m[1], path.dirname(file));
    if (target) mod.deps[m[1]] = add(target);
  }
  return id;
}
const entryId = add(ENTRY);

// ---- the game page, embedded ----
const assets = {};
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) walk(f);
    else assets[path.relative(path.join(ROOT, 'public'), f).split(path.sep).join('/')] = fs.readFileSync(f).toString('base64');
  }
})(path.join(ROOT, 'public'));

let out = `'use strict';\nconst __VC_ASSETS__ = ${JSON.stringify(assets)};\n`;
out += `const __VC_ROOT__ = require('path').dirname(process.execPath);\n`;
out += `const __VC_DEFS__ = {\n`;
for (const [id, m] of modules) {
  out += `${JSON.stringify(id)}: [${JSON.stringify(m.deps)}, function (exports, require, module, __filename, __dirname) {\n${m.code}\n}],\n`;
}
out += `};
const __VC_CACHE__ = {};
const __VC_REAL_REQUIRE__ = require;
function __vcLoad(id) {
  if (__VC_CACHE__[id]) return __VC_CACHE__[id].exports;
  const [deps, fn] = __VC_DEFS__[id];
  const module = { exports: {} };
  __VC_CACHE__[id] = module;
  const req = (spec) => deps[spec] ? __vcLoad(deps[spec]) : __VC_REAL_REQUIRE__(spec);
  const filename = require('path').join(__VC_ROOT__, id);
  fn.call(module.exports, module.exports, req, module, filename, require('path').dirname(filename));
  return module.exports;
}
process.title = 'VoxelCraft Server';
__vcLoad(${JSON.stringify(entryId)});
`;

fs.mkdirSync(BUILD, { recursive: true });
fs.mkdirSync(DIST, { recursive: true });
const bundle = path.join(BUILD, 'bundle.js');
const blob = path.join(BUILD, 'sea-prep.blob');
const config = path.join(BUILD, 'sea-config.json');
fs.writeFileSync(bundle, out);
fs.writeFileSync(config, JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true }));
console.log(`Bundled ${modules.size} modules and ${Object.keys(assets).length} page files.`);

// ---- seal it into a copy of node.exe ----
execFileSync(NODE, ['--experimental-sea-config', config], { stdio: 'inherit' });
fs.copyFileSync(NODE, EXE);
const postject = path.join(BUILD, 'node_modules', 'postject', 'dist', 'cli.js');
execFileSync(NODE, [postject, EXE, 'NODE_SEA_BLOB', blob,
  '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'], { stdio: 'inherit' });
console.log(`Built ${EXE}`);

const i = process.argv.indexOf('--install');
if (i !== -1 && process.argv[i + 1]) {
  const play = path.resolve(process.argv[i + 1]);
  const playServer = path.join(play, 'VoxelCraft-Server');
  fs.mkdirSync(playServer, { recursive: true });
  try {
    fs.copyFileSync(EXE, path.join(playServer, path.basename(EXE)));
  } catch (e) {
    console.error(`Could not copy the exe into ${playServer} (is the server running?): ${e.message}`);
    process.exit(1);
  }
  fs.copyFileSync(path.join(ROOT, 'README.txt'), path.join(playServer, 'README.txt'));
  fs.copyFileSync(path.join(ROOT, '..', 'read_this.txt'), path.join(play, 'read_this.txt'));
  console.log(`Installed into ${play}`);
}
