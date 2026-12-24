'use strict';
// Voice chat: WebRTC straight between the players' browsers, one connection
// per pair. The game's own socket carries only the messages that set it up:
//   -> voiceJoin { n }            <- voiceReady { n, id, ice, peers }
//   -> voiceLeave                 <- voice { list: [{ id, name }] }  (everyone)
//   -> voiceSignal { to, data }   <- voiceSignal { from, data }
// Ids are new for every join, so nothing left over from an earlier call can
// be mistaken for this one. The newcomer calls everyone who is already there.
// The list is the truth about who is in: anyone not on it is hung up on.
window.createVoice = function createVoice({ send, toast, myName }) {
  const MODE_KEY = 'voxelcraft_voice_mode';
  const TALK_LEVEL = 0.015;   // louder than this counts as talking
  const TALK_HOLD_MS = 350;   // so the light doesn't flicker between words
  const MAX_RETRIES = 5;
  const el = (id) => document.getElementById(id);

  let state = 'off';          // off | joining | on
  let nonce = 0, myId = null, ice = [];
  let roster = [];            // everyone in voice, as the server last said
  const peers = new Map();    // id -> connection to that player
  const muted = new Set();    // names I don't want to hear
  let deaf = false;           // hear nobody
  let selfMuted = false;
  let openMic = false;
  try { openMic = localStorage.getItem(MODE_KEY) === 'open'; } catch (e) {}
  let mic = null, audioCtx = null, analyser = null, samples = null;
  let notice = '', needsHttps = false;
  const held = new Set();     // what is holding push to talk: 'key', 'touch'
  let myTalkUntil = 0;

  // ---- my microphone ----
  const live = () => !!mic && !selfMuted && (openMic || held.size > 0);
  function applyMic() {
    if (mic) mic.enabled = live();
    render();
  }
  function hold(source, on) {
    if (state !== 'on' || on === held.has(source)) return;
    if (on) held.add(source); else held.delete(source);
    applyMic();
  }
  function releaseAll() {
    if (!held.size) return;
    held.clear();
    applyMic();
  }

  async function openMicrophone() {
    if (!navigator.mediaDevices) {
      notice = 'This browser has no microphone support, so you can only listen.';
      return null;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      return stream.getAudioTracks()[0];
    } catch (e) {
      notice = e.name === 'NotAllowedError' ? 'The microphone is blocked, so you can only listen. Allow it with the icon next to the address, then leave voice and join again.'
        : e.name === 'NotFoundError' ? 'No microphone was found, so you can only listen.'
        : 'The microphone could not be used, so you can only listen. Another program may be using it.';
      return null;
    }
  }

  // ---- joining and leaving ----
  async function join() {
    if (state !== 'off') return;
    // Browsers give no microphone to a plain http page, and calls from one often
    // don't connect at all, so point to the secure page instead of joining.
    if (!window.isSecureContext) {
      needsHttps = true;
      render();
      el('voice-notice').scrollIntoView({ block: 'nearest' });
      return;
    }
    state = 'joining';
    notice = '';
    const n = ++nonce;
    render();
    const track = await openMicrophone();
    if (state !== 'joining' || n !== nonce) { // left while the browser was asking
      if (track) track.stop();
      return;
    }
    mic = track;
    if (mic) {
      mic.enabled = false; // nothing is sent until you talk
      mic.addEventListener('ended', () => {
        if (mic !== track) return;
        mic = null;
        notice = 'The microphone was unplugged or blocked. Leave voice and join again to talk.';
        render();
      });
      try { // only to light up your own name
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 8192; // about 170 ms: no gaps between checks
        samples = new Uint8Array(analyser.fftSize);
        audioCtx.createMediaStreamSource(new MediaStream([mic])).connect(analyser);
      } catch (e) { analyser = null; }
    }
    send({ t: 'voiceJoin', n });
  }

  function leave() {
    if (state === 'off') return;
    send({ t: 'voiceLeave' });
    stop();
  }

  // Hang up on everyone and let go of the microphone.
  function stop() {
    state = 'off';
    nonce++;
    myId = null;
    held.clear();
    for (const id of [...peers.keys()]) hangUp(id);
    if (mic) { const m = mic; mic = null; m.stop(); }
    if (audioCtx) audioCtx.close().catch(() => {});
    audioCtx = analyser = null;
    myTalkUntil = 0;
    notice = '';
    render();
  }

  // ---- one connection per other player ----
  function connect(id, name, caller) {
    const pc = new RTCPeerConnection({ iceServers: ice });
    const p = { id, name, pc, caller, audio: new Audio(), early: [], work: Promise.resolve(), retries: 0, timer: 0, talkUntil: 0, lastStamp: 0, energy: 0, seconds: 0, measuring: false, state: 'connecting' };
    peers.set(id, p);
    p.audio.autoplay = true;
    pc.onicecandidate = (e) => { if (e.candidate) send({ t: 'voiceSignal', to: id, data: { ice: e.candidate.toJSON() } }); };
    pc.ontrack = (e) => {
      p.audio.srcObject = new MediaStream([e.track]);
      applyHearing();
      p.audio.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (peers.get(id) !== p) return;
      if (pc.connectionState === 'connected') { p.retries = 0; p.state = 'on'; }
      else if (pc.connectionState === 'failed') {
        p.state = p.retries < MAX_RETRIES ? 'connecting' : 'failed';
        // The caller tries again, a little later each time.
        if (caller && p.retries < MAX_RETRIES) {
          p.timer = setTimeout(() => { pc.restartIce(); offer(p); }, 1000 * ++p.retries);
        } else if (!caller) p.retries++;
      }
      render();
    };
    if (caller) {
      // Always both ways, even with no microphone.
      const tx = pc.addTransceiver('audio', { direction: 'sendrecv' });
      queue(p, () => tx.sender.replaceTrack(mic));
      offer(p);
    }
    return p;
  }

  // Steps for one connection run one after another, never overlapping.
  function queue(p, step) {
    p.work = p.work.then(() => peers.get(p.id) === p ? step() : null).catch((e) => {
      if (peers.get(p.id) === p) console.warn('Voice connection to ' + p.name + ':', e);
    });
  }
  function offer(p) {
    queue(p, async () => {
      await p.pc.setLocalDescription(await p.pc.createOffer());
      send({ t: 'voiceSignal', to: p.id, data: { sdp: p.pc.localDescription.toJSON() } });
    });
  }

  function hangUp(id) {
    const p = peers.get(id);
    if (!p) return;
    peers.delete(id);
    clearTimeout(p.timer);
    p.pc.onicecandidate = p.pc.ontrack = p.pc.onconnectionstatechange = null;
    p.pc.close();
    p.audio.pause();
    p.audio.srcObject = null;
  }

  // ---- what the server tells us ----
  function onReady(msg) {
    if (state !== 'joining' || msg.n !== nonce) return;
    state = 'on';
    myId = msg.id;
    ice = msg.ice || [];
    try {
      for (const { id, name } of msg.peers) connect(id, name, true);
    } catch (e) {
      console.warn('Voice:', e);
      leave();
      toast('Voice chat could not start in this browser.');
      return;
    }
    toast(!mic ? 'You joined voice (listening only).' : openMic ? 'You joined voice. Your mic is open.' : 'You joined voice. Hold V (or TALK) to speak.');
    render();
  }

  function onRoster(list) {
    roster = list;
    if (state === 'on') {
      if (!list.some(p => p.id === myId)) stop(); // the server took us out
      else for (const id of [...peers.keys()]) if (!list.some(p => p.id === id)) hangUp(id);
    }
    render();
  }

  function onSignal(msg) {
    if (state !== 'on') return;
    const who = roster.find(p => p.id === msg.from);
    if (!who) return;
    const p = peers.get(msg.from) || connect(who.id, who.name, false);
    const { sdp, ice: candidate } = msg.data;
    queue(p, async () => {
      if (sdp) {
        await p.pc.setRemoteDescription(sdp);
        for (const c of p.early.splice(0)) await p.pc.addIceCandidate(c);
        if (sdp.type === 'offer') {
          const tx = p.pc.getTransceivers()[0];
          tx.direction = 'sendrecv';
          await tx.sender.replaceTrack(mic);
          await p.pc.setLocalDescription(await p.pc.createAnswer());
          send({ t: 'voiceSignal', to: p.id, data: { sdp: p.pc.localDescription.toJSON() } });
        }
      } else if (candidate) {
        if (p.pc.remoteDescription) await p.pc.addIceCandidate(candidate);
        else p.early.push(candidate);
      }
    });
  }

  // ---- hearing ----
  function applyHearing() {
    for (const p of peers.values()) p.audio.muted = deaf || muted.has(p.name);
  }

  // How loud a player has been since the last look. The running totals cover
  // every moment in between, where checking the level right now would miss
  // short sounds.
  async function measure(p) {
    const rx = p.pc.getReceivers()[0];
    if (!rx) return;
    // The totals stand still for a player who is muted here; the level that
    // comes with the sound still shows them talking.
    const src = rx.getSynchronizationSources()[0];
    if (src && src.timestamp !== p.lastStamp) {
      p.lastStamp = src.timestamp;
      if (src.audioLevel > TALK_LEVEL) p.talkUntil = performance.now() + TALK_HOLD_MS;
    }
    if (p.measuring) return;
    p.measuring = true;
    try {
      for (const s of (await rx.getStats()).values()) {
        if (s.type !== 'inbound-rtp' || s.totalAudioEnergy === undefined) continue;
        const energy = s.totalAudioEnergy - p.energy, seconds = s.totalSamplesDuration - p.seconds;
        p.energy = s.totalAudioEnergy;
        p.seconds = s.totalSamplesDuration;
        if (seconds > 0 && Math.sqrt(energy / seconds) > TALK_LEVEL) p.talkUntil = performance.now() + TALK_HOLD_MS;
      }
    } catch (e) {} // the call ended meanwhile
    p.measuring = false;
  }

  // Who is talking: measured from the sound itself, ten times a second.
  setInterval(() => {
    if (state !== 'on') return;
    const now = performance.now();
    if (held.has('touch') && !el('tbtn-talk').getClientRects().length) hold('touch', false); // button went away under the finger
    if (analyser && live()) {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const s of samples) sum += ((s - 128) / 128) ** 2;
      if (Math.sqrt(sum / samples.length) > TALK_LEVEL) myTalkUntil = now + TALK_HOLD_MS;
    }
    for (const p of peers.values()) measure(p);
    render();
  }, 100);

  const isTalking = (name) => {
    if (state !== 'on') return false;
    const now = performance.now();
    if (name === myName()) return live() && myTalkUntil > now;
    for (const p of peers.values()) if (p.name === name) return p.talkUntil > now;
    return false;
  };

  // ---- the menu section and the list on screen ----
  let drawn = '';
  function render() {
    const me = myName();
    const on = state === 'on';
    const rows = roster.map(({ id, name }) => {
      const mine = on && id === myId;
      const p = peers.get(id);
      return { name, mine, muted: mine ? selfMuted : muted.has(name), talking: isTalking(name),
        note: mine ? (mic ? '' : 'no mic') : !on || !p || p.state === 'on' ? '' : p.state === 'failed' ? "can't connect" : 'connecting...' };
    });
    const key = JSON.stringify([state, me, deaf, openMic, notice, needsHttps, rows, held.size]);
    if (key === drawn) return; // called often; only touch the page on a change
    drawn = key;

    const btn = el('btn-voice-join');
    btn.textContent = on ? '📴 Leave Voice' : state === 'joining' ? 'Joining... (cancel)' : '🎙 Join Voice';
    btn.classList.toggle('mc-btn-green', state === 'off');
    btn.classList.toggle('mc-btn-red', on);
    el('btn-voice-mode').textContent = openMic ? '🎤 Mic: Open (always on)' : '🎤 Mic: Push to talk';
    el('btn-voice-deaf').textContent = deaf ? '🔇 Incoming Voice: OFF' : '🔊 Incoming Voice: ON';
    el('btn-voice-deaf').classList.toggle('mc-btn-red', deaf);
    el('voice-notice').textContent = notice;
    if (needsHttps) {
      const a = document.createElement('a');
      a.href = 'https://' + location.host + '/';
      a.className = 'mc-btn mc-btn-green voice-secure';
      a.textContent = '🔒 Open the secure page to talk';
      el('voice-notice').append('Voice chat only works on the secure page.', a,
        'Your browser will warn you, because this server made its own certificate. Choose Advanced, then Continue. Then sign in and click Join Voice again.');
    }

    el('voice-list').replaceChildren(...rows.map((r) => {
      const row = document.createElement('div');
      row.className = 'voice-row' + (r.talking ? ' talking' : '');
      const light = document.createElement('span');
      light.className = 'voice-light';
      const label = document.createElement('span');
      label.className = 'voice-name';
      label.textContent = r.name + (r.mine ? ' (you)' : '') + (r.note ? ` - ${r.note}` : '');
      row.append(light, label);
      if (on && !(r.mine && !mic)) {
        const b = document.createElement('button');
        b.className = 'mc-btn' + (r.muted ? ' mc-btn-red' : '');
        b.textContent = r.muted ? 'Unmute' : 'Mute';
        b.title = r.mine ? 'Stop others hearing you' : `Only you stop hearing ${r.name}`;
        b.dataset.name = r.name;
        b.dataset.mine = r.mine ? '1' : '';
        row.append(b);
      }
      return row;
    }));

    el('voice-hud').replaceChildren(...(on ? rows : []).map((r) => {
      const d = document.createElement('div');
      d.className = r.talking ? 'talking' : '';
      d.textContent = `${r.muted || (deaf && !r.mine) ? '🔇' : r.talking ? '🔊' : '🎙'} ${r.name}`;
      return d;
    }));
    el('tbtn-talk').classList.toggle('hidden', !(on && mic && !openMic));
    el('tbtn-talk').classList.toggle('pressed', held.has('touch'));
  }

  // ---- buttons and keys ----
  el('btn-voice-join').addEventListener('click', () => { if (state === 'off') join(); else leave(); });
  el('btn-voice-mode').addEventListener('click', () => {
    openMic = !openMic;
    try { localStorage.setItem(MODE_KEY, openMic ? 'open' : 'push'); } catch (e) {}
    applyMic();
  });
  el('btn-voice-deaf').addEventListener('click', () => {
    deaf = !deaf;
    applyHearing();
    render();
  });
  // The rows are redrawn as people talk, which can happen between press and
  // release, so listen on the list itself and act on the press.
  const toggleMute = (e) => {
    const b = e.target.closest('button[data-name]');
    if (!b) return;
    if (b.dataset.mine) selfMuted = !selfMuted;
    else if (!muted.delete(b.dataset.name)) muted.add(b.dataset.name);
    applyHearing();
    applyMic();
  };
  el('voice-list').addEventListener('pointerdown', toggleMute);
  el('voice-list').addEventListener('click', (e) => { if (e.detail === 0) toggleMute(e); }); // keyboard

  // Capturing, so letting go of V is noticed even with the chat box open.
  window.addEventListener('keydown', (e) => {
    if (e.code !== 'KeyV' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(text|password)$/.test(e.target.type || '') || e.target.tagName === 'TEXTAREA') return;
    hold('key', true);
  }, true);
  window.addEventListener('keyup', (e) => { if (e.code === 'KeyV') hold('key', false); }, true);
  window.addEventListener('blur', releaseAll);
  // If the browser wouldn't play the sound without a click, any click will do.
  for (const type of ['pointerdown', 'keydown']) {
    window.addEventListener(type, () => {
      for (const p of peers.values()) if (p.audio.paused && p.audio.srcObject) p.audio.play().catch(() => {});
    }, true);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); });

  render();
  return {
    onReady, onRoster, onSignal, stop, hold, isTalking,
    debug: () => ({ state, myId, live: live(), mic: mic && mic.readyState, peers: [...peers.values()].map(p => ({ name: p.name, state: p.pc.connectionState, muted: p.audio.muted, pc: p.pc })) })
  };
};
