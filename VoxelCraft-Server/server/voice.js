'use strict';
// Voice chat support. The voices go straight from browser to browser
// (WebRTC); the server only passes on the messages that set that up.
// This file holds the two things that needs on disk, both next to the saves:
//   voice.json                    the STUN/TURN servers
//   https-cert.pem, https-key.pem a home-made certificate, because browsers
//                                 only allow the microphone on https pages

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DATA_DIR } = require('./secrets');

const CONFIG_FILE = path.join(DATA_DIR, 'voice.json');
const CERT_FILE = path.join(DATA_DIR, 'https-cert.pem');
const KEY_FILE = path.join(DATA_DIR, 'https-key.pem');
const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }];

// ---------------------------------------------------------------------------
// STUN/TURN servers
// ---------------------------------------------------------------------------
// One bad entry would stop the browser making any call, so check each one.
function iceProblem(s) {
  if (!s || typeof s !== 'object') return 'is not a { "urls": ... } entry';
  const urls = [].concat(s.urls);
  if (!urls.length || !urls.every(u => typeof u === 'string' && /^(stuns?|turns?):\S+$/.test(u))) return 'needs "urls" starting with stun: or turn:';
  if (urls.some(u => u.startsWith('turn')) && (typeof s.username !== 'string' || typeof s.credential !== 'string')) {
    return 'is a TURN server, so it needs "username" and "credential"';
  }
  return null;
}

function writeDefaultConfig() {
  if (fs.existsSync(CONFIG_FILE)) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ iceServers: DEFAULT_ICE }, null, 2) + '\n');
}

// Read each time someone joins voice, so a change needs no restart.
function iceServers(log) {
  let list;
  try {
    list = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')).iceServers;
    if (!Array.isArray(list)) throw new Error('"iceServers" must be a list');
  } catch (e) {
    if (e.code !== 'ENOENT') log(`!! voice.json can't be used (${e.message}), so voice chat uses the usual STUN server.`);
    return DEFAULT_ICE;
  }
  return list.filter((s, i) => {
    const bad = iceProblem(s);
    if (bad) log(`!! voice.json: server ${i + 1} ${bad}. Skipping it.`);
    return !bad;
  }).map(({ urls, username, credential }) => ({ urls, username, credential }));
}

// ---------------------------------------------------------------------------
// The certificate. Node can sign but not write certificates, so the few DER
// pieces are put together here.
// ---------------------------------------------------------------------------
const CERT_NAME = 'VoxelCraft home server';
const CERT_DAYS = 800; // some browsers refuse longer ones

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
}
const SEQ = (...p) => der(0x30, ...p);
const OID = (hex) => der(0x06, Buffer.from(hex, 'hex'));
const utcTime = (d) => der(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));

function makeCertificate() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecdsaSha256 = SEQ(OID('2a8648ce3d040302'));
  const name = SEQ(der(0x31, SEQ(OID('550403'), der(0x0c, Buffer.from(CERT_NAME)))));
  const serial = crypto.randomBytes(12);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive
  const ips = ['127.0.0.1'];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if ((a.family === 'IPv4' || a.family === 4) && !a.internal) ips.push(a.address);
  }
  const altNames = SEQ(der(0x82, Buffer.from('localhost')), ...ips.map(ip => der(0x87, Buffer.from(ip.split('.').map(Number)))));
  const now = Date.now();
  const body = SEQ(
    der(0xa0, der(0x02, Buffer.from([2]))), // version 3
    der(0x02, serial),
    ecdsaSha256,
    name,
    SEQ(utcTime(new Date(now - 864e5)), utcTime(new Date(now + CERT_DAYS * 864e5))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, SEQ(SEQ(OID('551d11'), der(0x04, altNames))))
  );
  const cert = SEQ(body, ecdsaSha256, der(0x03, Buffer.from([0]), crypto.sign('sha256', body, privateKey)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

// The same one is kept, so a browser that was told to trust it still does.
// Our own is replaced when it runs out; one you put there yourself never is.
function certificate() {
  try {
    const cert = fs.readFileSync(CERT_FILE, 'utf8'), key = fs.readFileSync(KEY_FILE, 'utf8');
    const x = new crypto.X509Certificate(cert);
    if (!x.subject.includes(CERT_NAME) || Date.parse(x.validTo) > Date.now() + 7 * 864e5) return { cert, key };
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const made = makeCertificate();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(KEY_FILE, made.key, { mode: 0o600 });
  fs.writeFileSync(CERT_FILE, made.cert);
  return made;
}

module.exports = { writeDefaultConfig, iceServers, certificate, CONFIG_FILE };
