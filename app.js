'use strict';
/* =========================================================================
   SISTEMA BAR · Básicamente Amigos Reclamando
   VAR casero para partidos entre amigos. 100% en el navegador.
   - WebRTC (PeerJS + su servidor público gratuito) para video, audio y datos.
   - El árbitro es la "central": guarda el estado del partido y ve las cámaras.
   - 1 encargado de cámara por equipo. Cada cámara guarda en memoria los
     últimos N segundos y, cuando hay revisión, se los manda al árbitro.
   - Si el encargado no grabó la jugada → el equipo queda sancionado.
   - Las jugadas revisadas se guardan en el celu (IndexedDB) y no se borran.
   ========================================================================= */

const PREFIX = 'sistema-bar-v1-';
const ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
const SEG_SEC = 10;
const FRAME_MS = 1000 / 30;
const STALE_MS = 15000;      // sin noticias de la cámara → no está grabando

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
const pick = a => a[Math.floor(Math.random() * a.length)];
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const hhmm = t => new Date(t).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });

const FRASES = {
  revision: [
    '📞 Llamando al BAR…',
    '🧐 Ampliando hasta verle los pelos de la pierna',
    '🐢 Cámara lenta nivel abuela cruzando la calle',
    '🧉 Cebando un mate mientras se revisa',
    '🔍 Trazando líneas con regla escolar',
    '📡 Consultando con la tribuna (que son 3 tíos)',
  ],
  mantiene: [
    '¡Siga, siga! 🙌',
    'Ni ahí, maestro 🙅',
    'Lo que se cobró, se cobró',
    'El BAR dice: andá a llorar al vestuario 😭',
    'Reclamo rechazado. Esa ronda la pagás vos 🍺',
  ],
  cambia: [
    '¡Tenía razón el DT! 😱',
    'El BAR habló: se cambia 🔄',
    'El árbitro pide disculpas… por esta vez 🤡',
    'Justicia poética en la cancha 5 ⚖️',
  ],
  oficio: [
    'El árbitro duda de sí mismo. Respeto. 🫡',
    'Revisión de oficio: humildad ante todo 🙏',
  ],
};

/* ------------------------------- Estado -------------------------------- */
const S = {
  peer: null, isHub: false, code: '', name: '',
  role: null,            // 'arbitro' | 'camara'
  team: null,            // 0 | 1 (encargado)
  game: null, roster: [],
  hubConn: null, conns: new Map(),
  videoCalls: new Map(), audioCalls: new Map(),
  clipOut: null,         // cámara → árbitro (clips)
  clipIn: new Map(),     // árbitro ← cámaras
  camStream: null, ring: null, sent: 0,
  mic: null, review: null, wake: null, timers: [],
};
const hubId = () => PREFIX + S.code;

/* ------------------------------ UI helpers ----------------------------- */
function show(id) {
  document.querySelectorAll('.screen').forEach(s => { s.hidden = s.id !== id; });
  $('#chat').hidden = !(id === 's-camera' || id === 's-panel');
  window.scrollTo(0, 0);
}
function toast(text, ms = 4000, action) {
  const t = el('div', 'toast');
  t.append(el('span', null, text));
  if (action) {
    const b = el('button', 'btn primary', action.label);
    b.onclick = () => { action.fn(); t.remove(); };
    t.append(b);
  }
  $('#toasts').append(t);
  setTimeout(() => t.remove(), ms);
}
function setStatus(text, ok) { const s = $('#status'); s.textContent = text; s.classList.toggle('ok', !!ok); }
function teamName(i) { return S.game?.teams?.[i]?.name ?? (i === 0 ? 'Equipo A' : 'Equipo B'); }
function roleLabel(p) {
  if (p.role === 'arbitro') return `🧑‍⚖️ ${p.name} (árbitro)`;
  if (p.role === 'camara') return `📹 ${p.name} (encargado de ${teamName(p.team)})`;
  return `👀 ${p.name}`;
}
async function keepAwake() {
  try { if ('wakeLock' in navigator) S.wake = await navigator.wakeLock.request('screen'); } catch { /* nada */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.role) keepAwake();
  if (S.role === 'camara') sendCamStatus();
});
function guardLeave() {
  window.addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = ''; });
}

/* ------------------------- Jugadas guardadas (IDB) --------------------- */
const DB = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('sistema-bar', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('plays', { keyPath: 'id' });
      r.onsuccess = () => { this.db = r.result; res(this.db); };
      r.onerror = () => rej(r.error);
    });
  },
  async put(play) {
    // Solo "put": no existe ninguna función para borrar jugadas.
    const db = await this.open();
    return new Promise((res, rej) => { const tx = db.transaction('plays', 'readwrite'); tx.objectStore('plays').put(play); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  },
  async all() {
    const db = await this.open();
    return new Promise((res, rej) => { const r = db.transaction('plays').objectStore('plays').getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  },
};
// Pedimos almacenamiento persistente para que el navegador no limpie las jugadas.
navigator.storage?.persist?.().catch(() => {});

/* ------------------------------- PeerJS -------------------------------- */
function newPeer(id) {
  return new Promise((resolve, reject) => {
    const opts = { debug: 1, config: { iceServers: ICE }, ...(window.BAR_CONFIG?.peer || {}) };
    const p = id ? new Peer(id, opts) : new Peer(opts);
    let opened = false;
    p.on('open', () => { opened = true; resolve(p); });
    p.on('error', e => { if (!opened) reject(e); else onPeerError(e); });
  });
}
function attachPeer() {
  const p = S.peer;
  p.on('connection', onIncomingConn);
  p.on('call', onIncomingCall);
  p.on('disconnected', () => {
    setStatus('Reconectando…');
    setTimeout(() => { if (!p.destroyed && p.disconnected) p.reconnect(); }, 1500);
  });
  p.on('open', () => setStatus(`Partido ${S.code}`, true));
}
function onPeerError(e) {
  console.warn('PeerJS', e.type, e);
  if (e.type === 'peer-unavailable' && !S.isHub && String(e.message || '').includes(hubId())) {
    if (!S.role) { toast('No encontramos ese partido. Revisá el código 🤔'); setStatus('Sin conectar'); show('s-join'); }
    else { setStatus('El árbitro no aparece. Reintentando…'); setTimeout(connectHub, 4000); }
  } else if (e.type === 'network' || e.type === 'server-error') {
    setStatus('Problema de red…');
  }
}

/* --------------------------- Crear / unirse ---------------------------- */
async function createMatch(fd) {
  const max = Math.max(1, Math.min(10, parseInt(fd.get('max'), 10) || 3));
  S.isHub = true; S.role = 'arbitro'; S.name = fd.get('name').trim();
  S.game = {
    teams: [
      { name: fd.get('a').trim(), left: max, goals: 0, banned: false, hadCam: false },
      { name: fd.get('b').trim(), left: max, goals: 0, banned: false, hadCam: false },
    ],
    max, bufferSec: parseInt(fd.get('buffer'), 10) || 120,
    review: null, history: [], startedAt: Date.now(),
  };
  setStatus('Creando partido…');
  await setupMic();
  for (let i = 0; i < 6 && !S.peer; i++) {
    const code = Array.from({ length: 5 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');
    try { S.peer = await newPeer(PREFIX + code); S.code = code; }
    catch (e) {
      if (e.type !== 'unavailable-id') { toast('No pudimos conectarnos al servidor gratuito. Probá de nuevo.'); setStatus('Sin conectar'); return; }
    }
  }
  if (!S.peer) { toast('No pudimos crear el partido. Probá de nuevo.'); return; }
  S.game.code = S.code;
  attachPeer();
  setStatus(`Partido ${S.code}`, true);
  S.roster = [{ id: S.peer.id, role: 'arbitro', name: S.name, team: null }];
  guardLeave();
  enterPanel();
  addChat({ role: 'sys', text: `Partido creado. Código ${S.code}. ¡Que ruede la pelota (y los reclamos)!` });
}

async function joinMatch(code, name) {
  S.code = code.toUpperCase().trim(); S.name = name.trim();
  setStatus('Conectando…');
  try { S.peer = await newPeer(); }
  catch { toast('No pudimos conectarnos al servidor gratuito. Probá de nuevo.'); setStatus('Sin conectar'); return; }
  attachPeer();
  connectHub();
}
function connectHub() {
  if (!S.peer || S.peer.destroyed) return;
  const c = S.peer.connect(hubId(), { metadata: { kind: 'main' }, reliable: true });
  S.hubConn = c;
  c.on('open', () => { setStatus(`Partido ${S.code}`, true); if (S.role) sendHello(); });
  c.on('data', clientHandle);
  c.on('close', () => {
    if (S.hubConn !== c) return;
    setStatus('Se cortó con el árbitro. Reintentando…');
    setTimeout(() => { if (S.hubConn === c) connectHub(); }, 3000);
  });
}
function send(msg) {
  if (S.isHub) hubHandle(S.peer.id, msg);
  else if (S.hubConn?.open) S.hubConn.send(msg);
  else toast('Sin conexión con el árbitro 😬');
}
function sendHello() { send({ type: 'hello', role: S.role, team: S.team, name: S.name }); if (S.role === 'camara') sendCamStatus(); }

/* -------------------------- Árbitro (central) -------------------------- */
function broadcast(msg) {
  for (const c of S.conns.values()) if (c.open) c.send(msg);
  clientHandle(msg);
}
function sendTo(id, msg) {
  if (id === S.peer.id) clientHandle(msg);
  else { const c = S.conns.get(id); if (c?.open) c.send(msg); }
}
const pushState = () => broadcast({ type: 'state', game: S.game });
const pushRoster = () => broadcast({ type: 'roster', roster: S.roster });
const sysChat = text => broadcast({ type: 'chat', role: 'sys', text, ts: Date.now() });
const camOf = team => S.roster.find(p => p.role === 'camara' && p.team === team);
const camRecording = p => !!p && p.rec === true && Date.now() - (p.seen || 0) < STALE_MS;

function hubHandle(from, msg) {
  const me = S.roster.find(p => p.id === from);
  switch (msg.type) {
    case 'hello': {
      if (msg.role !== 'camara') return;
      const team = msg.team === 1 ? 1 : 0;
      const other = camOf(team);
      if (other && other.id !== from) {
        sendTo(from, { type: 'reject', reason: `${teamName(team)} ya tiene encargado de cámara (${other.name}). Solo 1 por lado.` });
        return;
      }
      const name = String(msg.name || '?').slice(0, 24);
      S.roster = S.roster.filter(p => p.id !== from).concat({ id: from, role: 'camara', team, name, rec: me?.rec ?? false, buf: me?.buf ?? 0, seen: Date.now() });
      if (!S.game.teams[team].hadCam) { S.game.teams[team].hadCam = true; pushState(); }
      pushRoster();
      sendTo(from, { type: 'state', game: S.game });
      if (!me) sysChat(`${roleLabel({ role: 'camara', team, name })} se sumó.`);
      break;
    }
    case 'camStatus':
      if (!me || me.role !== 'camara') return;
      if (me.rec !== !!msg.rec) { me.rec = !!msg.rec; if (!me.rec) sysChat(`⚠️ La cámara de ${teamName(me.team)} dejó de grabar.`); }
      me.seen = Date.now(); me.buf = msg.buf || 0;
      renderPeople();
      break;
    case 'chat':
      if (!me) return;
      broadcast({ type: 'chat', from: me.name, role: me.role, team: me.team, text: String(msg.text).slice(0, 300), ts: Date.now() });
      break;
    case 'challenge': {
      if (!me || me.role !== 'camara') return;
      const t = S.game.teams[me.team];
      if (S.game.review) return sendTo(from, { type: 'toast', text: 'Ya hay una revisión en curso ⏳' });
      if (t.banned) return sendTo(from, { type: 'toast', text: '🚫 Están sancionados: no pueden pedir más BAR en este partido.' });
      if (t.left <= 0) return sendTo(from, { type: 'toast', text: 'No les quedan reclamos 🫗. A llorar a otra parte.' });
      startReview(me.team, msg.sec);
      break;
    }
    case 'suggest':
      if (!me) return;
      sysChat(`${me.name} avisa que hay una duda 🤔`);
      toast(`${roleLabel(me)} avisa que hay una duda`, 9000, { label: 'Revisar', fn: () => refReview() });
      break;
  }
}
function refReview() {
  if (S.game.review) return toast('Ya hay una revisión en curso ⏳');
  startReview('ref', +$('#rv-sec').value);
}
function startReview(by, sec) {
  sec = Math.max(5, Math.min(S.game.bufferSec, parseInt(sec, 10) || 30));
  const rv = {
    id: Date.now().toString(36), by, sec, ts: Date.now(),
    phrase: by === 'ref' ? pick(FRASES.oficio) : pick(FRASES.revision),
  };
  S.game.review = rv;
  pushState();
  broadcast({ type: 'review', rv });
  sysChat(by === 'ref' ? 'El árbitro revisa de oficio 🎬' : `🍺 ¡${teamName(by)} pide BAR!`);
  // Control anti-trampa: si un equipo que tenía encargado no está grabando, sanción.
  for (const t of [0, 1]) {
    if (!S.game.teams[t].hadCam) continue;
    const cam = camOf(t);
    if (!cam) sanction(t, 'su encargado no estaba conectado cuando se pidió la revisión');
    else if (!camRecording(cam)) sanction(t, 'su cámara no estaba grabando');
  }
}
function sanction(team, reason) {
  const t = S.game.teams[team];
  if (t.banned) return;
  t.banned = true; t.left = 0;
  pushState();
  sysChat(`🚫 ${t.name} SANCIONADO: ${reason}. Sin reclamos por el resto del partido.`);
  broadcast({ type: 'toast', text: `🚫 ${t.name} sancionado: ${reason}.`, ms: 8000 });
  if (S.review) S.review.sanctions.push({ team, reason });
}
function hubVerdict(change) {
  const rv = S.game.review; if (!rv) return;
  let note = '';
  if (rv.by === 0 || rv.by === 1) {
    const t = S.game.teams[rv.by];
    if (t.banned) note = `${t.name} está sancionado.`;
    else if (change) note = `${t.name} tenía razón y conserva su reclamo 😎`;
    else { t.left = Math.max(0, t.left - 1); note = `${t.name} pierde un reclamo (le quedan ${t.left}). Invita la próxima ronda 🍺`; }
  }
  const phrase = pick(change ? FRASES.cambia : FRASES.mantiene);
  S.game.history.unshift({ id: rv.id, by: rv.by, change, note, phrase, at: Date.now() });
  S.game.history = S.game.history.slice(0, 50);
  S.game.review = null;
  saveReview({ result: change ? 'Se cambió' : 'Se mantuvo', phrase, note });
  pushState();
  broadcast({ type: 'verdict', rv, change, phrase, note });
  sysChat(`Veredicto: ${change ? 'se cambia' : 'se mantiene'}. ${note}`);
}
function hubCancel() {
  if (!S.game.review) return;
  S.game.review = null;
  saveReview({ result: 'Cancelada', phrase: '', note: '' });
  pushState();
  broadcast({ type: 'cancel' });
  sysChat('Revisión cancelada. Acá no pasó nada 🙈');
}
function hubDrop(id, c) {
  if (S.conns.get(id) !== c) return;
  S.conns.delete(id);
  const p = S.roster.find(x => x.id === id);
  S.roster = S.roster.filter(x => x.id !== id);
  pushRoster();
  if (p) sysChat(`⚠️ ${roleLabel(p)} se desconectó.`);
}

/* ------------------------------- Cliente ------------------------------- */
function clientHandle(msg) {
  switch (msg.type) {
    case 'welcome':
      S.game = msg.game; S.roster = msg.roster || [];
      if (!S.role) showRoleScreen(); else sendHello();
      break;
    case 'state': S.game = msg.game; renderGame(); break;
    case 'roster': S.roster = msg.roster; onRoster(); if (!$('#s-role').hidden) showRoleScreen(); break;
    case 'chat': addChat(msg); break;
    case 'toast': toast(msg.text, msg.ms); break;
    case 'reject':
      toast(msg.reason, 7000);
      stopCamera(); S.role = null; S.team = null; showRoleScreen();
      break;
    case 'review':
      if (S.role === 'camara') sendClips(msg.rv);
      else if (S.isHub) openReview(msg.rv, false);
      break;
    case 'verdict':
      if (S.isHub) closeReview();
      showVerdict(msg);
      break;
    case 'cancel':
      if (S.isHub) closeReview();
      if (S.role === 'camara') toast('Revisión cancelada');
      break;
  }
}

function showRoleScreen() {
  for (const i of [0, 1]) {
    const taken = S.roster.find(p => p.role === 'camara' && p.team === i && p.id !== S.peer?.id);
    const b = $(`#btn-side-${i}`);
    b.disabled = !!taken;
    b.textContent = taken ? `🔒 ${teamName(i)}: ya filma ${taken.name}` : `📹 Encargado de ${teamName(i)}`;
  }
  show('s-role');
}

async function becomeCamera(team) {
  const facing = $('#cam-facing').value;
  try {
    S.camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: false,
    });
  } catch {
    toast('Necesitamos permiso para usar la cámara 📷'); return;
  }
  await setupMic();
  S.role = 'camara'; S.team = team;
  $('#cam-preview').srcObject = S.camStream;
  $('#cam-label').textContent = `${S.name} · ${teamName(team)}`;
  $('#cam-buffer').textContent = fmt(S.game.bufferSec);
  S.ring = new Ring(S.camStream, S.game.bufferSec);
  S.ring.start();
  S.camStream.getVideoTracks()[0]?.addEventListener('ended', () => { sendCamStatus(); toast('⚠️ La cámara se apagó. Si no grabás la jugada, tu equipo queda sancionado.', 8000); });
  sendHello();
  show('s-camera');
  renderGame();
  keepAwake();
  guardLeave();
  startTimers();
}
function stopCamera() {
  S.ring?.stop(); S.ring = null;
  S.camStream?.getTracks().forEach(t => t.stop()); S.camStream = null;
}
function camIsRecording() {
  const t = S.camStream?.getVideoTracks()[0];
  return !!(S.ring?.on && t && t.readyState === 'live' && !t.muted && document.visibilityState === 'visible');
}
function sendCamStatus() {
  if (S.role !== 'camara' || !S.hubConn?.open) return;
  S.hubConn.send({ type: 'camStatus', rec: camIsRecording(), buf: S.ring ? S.ring.bufferedSec() : 0 });
}

function enterPanel() {
  show('s-panel');
  const link = `${location.origin}${location.pathname}?m=${S.code}`;
  $('#share-code').textContent = S.code;
  $('#share-qr').src = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=0&data=${encodeURIComponent(link)}`;
  $('#btn-copy').onclick = async () => { try { await navigator.clipboard.writeText(link); toast('Link copiado 📋'); } catch { prompt('Copiá este link:', link); } };
  $('#btn-share').onclick = () => {
    if (navigator.share) navigator.share({ title: 'SISTEMA BAR', text: `Sumate como encargado de cámara. Código ${S.code}`, url: link }).catch(() => {});
    else $('#btn-copy').click();
  };
  $('#btn-sanc-0').textContent = `🚫 ${teamName(0)} no grabó la jugada`;
  $('#btn-sanc-1').textContent = `🚫 ${teamName(1)} no grabó la jugada`;
  renderGame();
  renderSaved();
  onRoster();
  keepAwake();
  startTimers();
}
function startTimers() {
  S.timers.forEach(clearInterval);
  S.timers = [setInterval(onRoster, 5000)];
  if (S.role === 'camara') S.timers.push(setInterval(sendCamStatus, 4000));
  if (S.isHub) S.timers.push(setInterval(renderPeople, 5000));
}

/* ---------------------------- Micrófono / PTT -------------------------- */
async function setupMic() {
  if (S.mic) return;
  try {
    S.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  } catch {
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    S.mic = ac.createMediaStreamDestination().stream;
    toast('Sin micrófono: vas a poder escuchar y chatear, pero no hablar 🎧', 6000);
  }
  setMic(false);
}
function setMic(on) {
  S.mic?.getAudioTracks().forEach(t => { t.enabled = on; });
  $('#btn-ptt').classList.toggle('on', on);
  $('#btn-ptt').textContent = on ? '🔴 Hablando…' : '🎙️ Mantené para hablar';
}
function playAudio(id, stream) {
  let a = document.getElementById('aud-' + id);
  if (!a) { a = el('audio'); a.id = 'aud-' + id; a.autoplay = true; a.playsInline = true; $('#audio-sink').append(a); }
  a.srcObject = stream;
  a.play().catch(() => toast('Tocá para activar el audio 🔊', 6000, { label: 'Activar', fn: () => a.play() }));
}
function removeAudio(id) { document.getElementById('aud-' + id)?.remove(); }

/* ------------------------ Conexiones entre pares ----------------------- */
function onRoster() {
  if (!S.peer || !S.role) return;
  const ids = new Set(S.roster.map(p => p.id));
  for (const map of [S.videoCalls, S.audioCalls, S.clipIn]) {
    for (const [id, c] of map) {
      if (!ids.has(id)) { try { c.close(); } catch {} map.delete(id); removeTile(id); removeAudio(id); }
    }
  }
  const myId = S.peer.id;
  // Cámara → árbitro: video en vivo + canal para los clips.
  if (S.role === 'camara' && S.camStream && ids.has(hubId())) {
    if (!S.videoCalls.has(hubId())) {
      const call = S.peer.call(hubId(), S.camStream, { metadata: { kind: 'video', camName: S.name, team: S.team } });
      if (call) {
        S.videoCalls.set(hubId(), call);
        const drop = () => { if (S.videoCalls.get(hubId()) === call) S.videoCalls.delete(hubId()); };
        call.on('close', drop); call.on('error', drop);
      }
    }
    if (!S.clipOut || (!S.clipOut.open && S.clipOut._dead)) {
      const c = S.peer.connect(hubId(), { metadata: { kind: 'clip', camName: S.name, team: S.team }, reliable: true });
      S.clipOut = c;
      const dead = () => { c._dead = true; };
      c.on('close', dead); c.on('error', dead);
    }
  }
  // Audio entre todos (árbitro + encargados). El de id menor llama.
  if (S.mic) {
    for (const p of S.roster) {
      if (p.id === myId || !(myId < p.id) || S.audioCalls.has(p.id)) continue;
      const call = S.peer.call(p.id, S.mic, { metadata: { kind: 'audio' } });
      if (!call) continue;
      S.audioCalls.set(p.id, call);
      call.on('stream', s => playAudio(p.id, s));
      const drop = () => { if (S.audioCalls.get(p.id) === call) { S.audioCalls.delete(p.id); removeAudio(p.id); } };
      call.on('close', drop); call.on('error', drop);
    }
  }
  renderPeople();
}

function onIncomingConn(c) {
  const kind = c.metadata?.kind;
  if (kind === 'main' && S.isHub) {
    S.conns.set(c.peer, c);
    c.on('open', () => c.send({ type: 'welcome', game: S.game, roster: S.roster }));
    c.on('data', m => hubHandle(c.peer, m));
    c.on('close', () => hubDrop(c.peer, c));
    c.on('error', () => hubDrop(c.peer, c));
  } else if (kind === 'clip' && S.isHub) {
    S.clipIn.set(c.peer, c);
    c.on('data', m => onClipMsg(c.peer, c.metadata, m));
    c.on('close', () => { if (S.clipIn.get(c.peer) === c) S.clipIn.delete(c.peer); });
  } else {
    c.close();
  }
}

function onIncomingCall(call) {
  const kind = call.metadata?.kind;
  if (kind === 'video' && S.isHub) {
    const prev = S.videoCalls.get(call.peer);
    if (prev && prev !== call) try { prev.close(); } catch {}
    S.videoCalls.set(call.peer, call);
    call.answer();
    const label = `${call.metadata.camName || 'Cámara'} · ${teamName(call.metadata.team)}`;
    call.on('stream', s => addLiveTile(call.peer, label, s));
    call.on('close', () => { if (S.videoCalls.get(call.peer) === call) { S.videoCalls.delete(call.peer); removeTile(call.peer); } });
  } else if (kind === 'audio' && S.mic) {
    S.audioCalls.get(call.peer)?.close();
    S.audioCalls.set(call.peer, call);
    call.answer(S.mic);
    call.on('stream', s => playAudio(call.peer, s));
    call.on('close', () => { if (S.audioCalls.get(call.peer) === call) { S.audioCalls.delete(call.peer); removeAudio(call.peer); } });
  } else {
    call.close();
  }
}

/* ---------------------------- En vivo (tiles) -------------------------- */
function addLiveTile(id, name, stream) {
  const grid = $('#live-grid');
  grid.querySelector('.empty')?.remove();
  let t = document.getElementById('live-' + id);
  if (!t) {
    t = el('div', 'tile'); t.id = 'live-' + id;
    const v = el('video'); v.autoplay = true; v.muted = true; v.playsInline = true;
    t.append(v, el('div', 'lbl', '🔴 ' + name));
    t.onclick = () => t.classList.toggle('big');
    grid.append(t);
  }
  const v = t.querySelector('video');
  v.srcObject = stream; v.play().catch(() => {});
}
function removeTile(id) {
  document.getElementById('live-' + id)?.remove();
  const grid = $('#live-grid');
  if (grid && !grid.querySelector('.tile')) grid.innerHTML = '<div class="empty">Todavía no hay cámaras. Pasales el código a los encargados.</div>';
}

/* ------------------------- Grabación en memoria ------------------------ */
function pickMime() {
  const opts = ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
  return opts.find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}
class Ring {
  constructor(stream, maxSec) { this.stream = stream; this.maxSec = maxSec; this.mime = pickMime(); this.segs = []; this.rec = null; this.timer = null; this.on = false; this.curT0 = 0; }
  start() { this.on = true; this._next(); }
  stop() { this.on = false; clearTimeout(this.timer); try { this.rec?.stop(); } catch {} }
  bufferedSec() { return Math.round(this.segs.reduce((a, s) => a + (s.t1 - s.t0), 0) / 1000 + (this.on ? (Date.now() - this.curT0) / 1000 : 0)); }
  _next() {
    if (!this.on) return;
    const opts = { videoBitsPerSecond: 1_200_000 };
    if (this.mime) opts.mimeType = this.mime;
    let rec;
    try { rec = new MediaRecorder(this.stream, opts); } catch { rec = new MediaRecorder(this.stream); }
    const chunks = []; const t0 = Date.now(); this.curT0 = t0;
    rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.done = new Promise(res => {
      rec.onstop = () => {
        if (chunks.length) {
          this.segs.push({ blob: new Blob(chunks, { type: rec.mimeType || this.mime || 'video/webm' }), t0, t1: Date.now() });
          const limit = Date.now() - this.maxSec * 1000;
          this.segs = this.segs.filter(s => s.t1 > limit);
        }
        res();
      };
    });
    try { rec.start(); } catch { this.on = false; return; }
    this.rec = rec;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.cut(), SEG_SEC * 1000);
  }
  async cut() {
    const r = this.rec; if (!r) return;
    this._next();
    if (r.state !== 'inactive') r.stop();
    await r.done;
  }
  async snapshot(sec) {
    if (this.on) await this.cut();
    const from = Date.now() - sec * 1000;
    return this.segs.filter(s => s.t1 > from);
  }
}

async function sendClips(rv) {
  const c = S.clipOut;
  if (!c?.open) { toast('⚠️ No hay conexión para mandar el video al árbitro'); return; }
  $('#cam-msg').textContent = '🎬 ¡Hay revisión! Mandando el video al árbitro…';
  const segs = S.ring ? await S.ring.snapshot(rv.sec) : [];
  c.send({ type: 'clipMeta', reviewId: rv.id, n: segs.length });
  // Primero lo más reciente: la jugada suele estar al final.
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = segs[i];
    const buf = await s.blob.arrayBuffer();
    if (c.open) c.send({ type: 'clip', reviewId: rv.id, i, n: segs.length, mime: s.blob.type, t0: s.t0, t1: s.t1, buf });
  }
  // Copia local inborrable en el celu del encargado.
  DB.put({ id: `${rv.id}-cam`, at: Date.now(), code: S.code, rv, result: 'Enviada al árbitro', angles: [{ name: S.name, team: S.team, segs: segs.map(s => ({ blob: s.blob, t0: s.t0, t1: s.t1 })) }] }).catch(() => {});
  S.sent++;
  $('#cam-sent').textContent = S.sent;
  $('#cam-msg').textContent = segs.length ? `✅ Video enviado (${segs.length} partes). Seguimos grabando.` : '⚠️ No había video grabado para mandar.';
}

/* ------------------------------ Revisión ------------------------------- */
function openReview(rv, replay) {
  closeReview();
  const R = S.review = { id: rv.id, rv, replay, angles: new Map(), sanctions: [], t: null, tMin: Infinity, tMax: -Infinity, playing: false, rate: +$('#rv-rate').value, last: performance.now(), dragging: false, raf: 0, timeout: 0 };
  $('#rv-title').textContent = (replay ? '🔒 Jugada guardada · ' : '') + (rv.by === 'ref' ? '🧑‍⚖️ Revisión de oficio del árbitro' : `🍺 Reclamo de ${teamName(rv.by)} (pedido del DT)`);
  $('#rv-phrase').textContent = rv.phrase || '';
  $('#rv-badge').textContent = replay ? 'REPETICIÓN' : 'EN REVISIÓN';
  $('#rv-angles').innerHTML = replay ? '' : '<div class="rv-wait">Esperando el video de las cámaras… 📡</div>';
  $('#rv-time').textContent = 'esperando video…';
  $('#verdict-btns').hidden = replay;
  $('#replay-btns').hidden = !replay;
  $('#review').hidden = false;
  updPlay();
  $('#review').scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (!replay) {
    navigator.vibrate?.([200, 100, 200]);
    // Si una cámara de un equipo con encargado no manda nada en 45 s, se avisa al árbitro.
    R.timeout = setTimeout(() => {
      if (S.review !== R) return;
      for (const t of [0, 1]) {
        const cam = camOf(t);
        const got = cam && [...R.angles.values()].some(a => a.camId === cam.id && a.got > 0);
        if (cam && !got && !S.game.teams[t].banned) toast(`⚠️ La cámara de ${teamName(t)} no mandó video. Si no grabó la jugada, sancionalo.`, 10000);
      }
    }, 45000);
  }
  const tick = now => {
    if (S.review !== R) return;
    const dt = now - R.last; R.last = now;
    if (R.t != null) {
      if (R.playing && !R.dragging) {
        R.t += dt * R.rate;
        if (R.t >= R.tMax) { R.t = R.tMax; R.playing = false; updPlay(); }
      }
      for (const a of R.angles.values()) syncAngle(a, R);
      updTimeline(R);
    }
    R.raf = requestAnimationFrame(tick);
  };
  R.raf = requestAnimationFrame(tick);
  return R;
}
function closeReview() {
  const R = S.review; if (!R) return;
  cancelAnimationFrame(R.raf); clearTimeout(R.timeout);
  for (const a of R.angles.values()) { a.v.pause(); a.v.removeAttribute('src'); a.segs.forEach(s => s && URL.revokeObjectURL(s.url)); }
  S.review = null;
  $('#review').hidden = true;
  $('#rv-angles').innerHTML = '';
}
function getAngle(R, camId, name, team) {
  let a = R.angles.get(camId);
  if (a) return a;
  $('#rv-angles').querySelector('.rv-wait')?.remove();
  const box = el('div', 'tile nodata');
  const v = el('video'); v.muted = true; v.playsInline = true; v.preload = 'auto';
  const prog = el('div', 'prog', 'recibiendo…');
  box.append(v, el('div', 'lbl', `📹 ${name || 'Cámara'} · ${teamName(team)}`), prog);
  box.onclick = () => box.classList.toggle('big');
  $('#rv-angles').append(box);
  a = { camId, name, team, box, v, prog, segs: [], n: null, got: 0, k: -1, ready: false };
  R.angles.set(camId, a);
  return a;
}
function addSeg(R, a, i, n, seg) {
  if (a.segs[i]) return;
  a.segs[i] = { url: URL.createObjectURL(seg.blob), blob: seg.blob, t0: seg.t0, t1: seg.t1 };
  a.got++; a.n = n;
  a.prog.textContent = a.got >= a.n ? '✓ completo' : `${a.got}/${a.n}`;
  R.tMin = Math.min(R.tMin, seg.t0);
  R.tMax = Math.max(R.tMax, seg.t1);
  if (R.t == null) R.t = Math.max(R.tMin, R.tMax - 10000);
}
function onClipMsg(camId, meta, m) {
  const R = S.review;
  if (!R || R.replay || m.reviewId !== R.id) return;
  const a = getAngle(R, camId, meta.camName, meta.team);
  if (m.type === 'clipMeta') {
    a.n = m.n;
    a.prog.textContent = m.n ? `0/${m.n}` : 'sin video 😶';
    if (!m.n) sanction(meta.team, 'su cámara no tenía la jugada grabada');
    return;
  }
  if (m.type === 'clip') addSeg(R, a, m.i, m.n, { blob: new Blob([m.buf], { type: m.mime }), t0: m.t0, t1: m.t1 });
}
async function saveReview({ result, phrase, note }) {
  const R = S.review; if (!R || R.replay) return;
  const play = {
    id: R.id, at: Date.now(), code: S.code, rv: R.rv, result, phrase, note,
    teams: S.game.teams.map(t => t.name), sanctions: R.sanctions,
    angles: [...R.angles.values()].map(a => ({ name: a.name, team: a.team, segs: a.segs.filter(Boolean).map(s => ({ blob: s.blob, t0: s.t0, t1: s.t1 })) })),
  };
  try { await DB.put(play); } catch (e) { console.warn(e); toast('No se pudo guardar la jugada en este celu'); }
  renderSaved();
}
async function replay(id) {
  const play = (await DB.all()).find(p => p.id === id);
  if (!play) return;
  const R = openReview({ ...play.rv, phrase: `${play.result}${play.phrase ? ' · ' + play.phrase : ''}` }, true);
  play.angles.forEach((ang, k) => {
    const a = getAngle(R, 'saved-' + k, ang.name, ang.team);
    if (!ang.segs.length) a.prog.textContent = 'sin video 😶';
    ang.segs.forEach((s, i) => addSeg(R, a, i, ang.segs.length, s));
  });
}
function syncAngle(a, R) {
  let k = -1;
  for (let i = 0; i < a.segs.length; i++) { const s = a.segs[i]; if (s && R.t >= s.t0 && R.t < s.t1) { k = i; break; } }
  if (k < 0) { a.box.classList.add('nodata'); if (!a.v.paused) a.v.pause(); return; }
  a.box.classList.remove('nodata');
  const s = a.segs[k];
  let off = (R.t - s.t0) / 1000;
  if (a.k !== k) {
    a.k = k; a.ready = false;
    a.v.onloadeddata = () => { a.ready = true; };
    a.v.src = s.url; a.v.load();
    return;
  }
  if (!a.ready) return;
  if (isFinite(a.v.duration) && a.v.duration > 0) off = Math.min(off, a.v.duration - 0.05);
  if (a.v.playbackRate !== R.rate) try { a.v.playbackRate = R.rate; } catch {}
  if (R.playing) {
    if (a.v.paused) a.v.play().catch(() => {});
    if (Math.abs(a.v.currentTime - off) > 0.4) a.v.currentTime = off;
  } else {
    if (!a.v.paused) a.v.pause();
    if (!a.v.seeking && Math.abs(a.v.currentTime - off) > 0.015) a.v.currentTime = off;
  }
}
function updTimeline(R) {
  const span = R.tMax - R.tMin;
  if (!(span > 0)) return;
  if (!R.dragging) $('#rv-slider').value = Math.round((R.t - R.tMin) / span * 1000);
  $('#rv-time').textContent = `hace ${((R.tMax - R.t) / 1000).toFixed(1)} s · ${R.rate}×`;
}
function updPlay() { $('#rv-play').textContent = S.review?.playing ? '⏸' : '▶'; }

/* ------------------------------ Veredicto ------------------------------ */
function showVerdict({ change, phrase, note }) {
  const o = $('#verdict');
  o.innerHTML = '';
  o.append(el('div', 'v-emoji', change ? '🔄' : '✅'), el('div', 'v-title', change ? 'SE CAMBIA' : 'SE MANTIENE'), el('div', 'v-phrase', phrase));
  if (note) o.append(el('div', 'v-note', note));
  o.hidden = false;
  navigator.vibrate?.(400);
  const hide = () => { o.hidden = true; };
  o.onclick = hide;
  setTimeout(hide, 5000);
}

/* ------------------------------- Render -------------------------------- */
function renderScore(box) {
  const g = S.game; box.innerHTML = '';
  g.teams.forEach((t, i) => {
    const card = el('div', 'team' + (S.role === 'camara' && S.team === i ? ' mine' : '') + (t.banned ? ' banned' : ''));
    card.append(el('div', 'team-name', t.name), el('div', 'goals', String(t.goals)));
    if (S.isHub) {
      const gb = el('div', 'goal-btns');
      const minus = el('button', 'btn small ghost', '−'); minus.onclick = () => { t.goals = Math.max(0, t.goals - 1); pushState(); };
      const plus = el('button', 'btn small', '⚽ +1'); plus.onclick = () => { t.goals++; pushState(); sysChat(`¡Gol de ${t.name}! ⚽`); };
      gb.append(minus, plus); card.append(gb);
    }
    if (t.banned) card.append(el('div', 'pints', '🚫'), el('div', 'pints-label', 'Sancionado · sin BAR'));
    else card.append(el('div', 'pints', '🍺'.repeat(t.left) + '🫗'.repeat(Math.max(0, g.max - t.left))), el('div', 'pints-label', `${t.left} reclamo${t.left === 1 ? '' : 's'}`));
    box.append(card);
  });
}
function renderGame() {
  const g = S.game; if (!g) return;
  if (S.role === 'camara') {
    renderScore($('#cam-score'));
    const mine = g.teams[S.team];
    $('#btn-challenge').disabled = !!g.review || mine.banned || mine.left <= 0;
    $('#btn-suggest').disabled = !!g.review;
    if (mine.banned) $('#cam-msg').textContent = '🚫 Tu equipo está sancionado: no puede pedir más BAR. Seguí filmando igual.';
  }
  if (!S.isHub) return;
  renderScore($('#scoreboard'));
  $('#btn-ref-review').disabled = !!g.review;
  const h = $('#history'); h.innerHTML = '';
  if (!g.history.length) h.append(el('li', 'muted', 'Sin revisiones todavía.'));
  for (const x of g.history) {
    const who = x.by === 'ref' ? 'Árbitro (de oficio)' : teamName(x.by);
    h.append(el('li', null, `${hhmm(x.at)} · ${who}: ${x.change ? '🔄 se cambió' : '✅ se mantuvo'} — ${x.phrase}${x.note ? ' · ' + x.note : ''}`));
  }
}
async function renderSaved() {
  const ul = $('#saved'); if (!ul) return;
  let plays = [];
  try { plays = (await DB.all()).filter(p => !p.id.endsWith('-cam')).sort((a, b) => b.at - a.at); } catch {}
  ul.innerHTML = '';
  if (!plays.length) { ul.append(el('li', 'muted', 'Todavía no hay jugadas revisadas.')); return; }
  for (const p of plays) {
    const li = el('li', 'saved-item');
    const who = p.rv.by === 'ref' ? 'De oficio' : `Reclamo de ${p.teams?.[p.rv.by] ?? 'equipo'}`;
    const day = new Date(p.at).toLocaleDateString('es-AR');
    li.append(el('span', null, `🔒 ${day} ${hhmm(p.at)} · ${p.teams?.join(' vs ') ?? ''} · ${who} · ${p.result}`));
    const b = el('button', 'btn small', '▶ Ver');
    b.onclick = () => replay(p.id);
    li.append(b);
    ul.append(li);
  }
}
function renderPeople() {
  const ul = $('#people'); if (!ul) return;
  ul.innerHTML = '';
  for (const p of S.roster) {
    let extra = p.id === S.peer?.id ? ' · vos' : '';
    if (S.isHub && p.role === 'camara') extra += camRecording(p) ? ` · 🔴 grabando (${fmt(Math.min(p.buf || 0, S.game.bufferSec))} en memoria)` : ' · ⚠️ NO está grabando';
    ul.append(el('li', null, roleLabel(p) + extra));
  }
}
function addChat(m) {
  const log = $('#chat-log');
  const d = el('div', 'msg' + (m.role === 'sys' ? ' sys' : ''));
  if (m.role === 'sys') d.textContent = '📢 ' + m.text;
  else {
    const icon = m.role === 'arbitro' ? '🧑‍⚖️' : '📹';
    d.append(el('b', null, `${icon} ${m.from}: `), document.createTextNode(m.text));
  }
  log.append(d);
  log.scrollTop = log.scrollHeight;
}

/* ------------------------------- Eventos ------------------------------- */
document.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => show(b.dataset.go)));
$('#f-create').addEventListener('submit', e => {
  e.preventDefault();
  const btn = e.submitter; if (btn) btn.disabled = true;
  createMatch(new FormData(e.target)).finally(() => { if (btn) btn.disabled = false; });
});
$('#f-join').addEventListener('submit', e => { e.preventDefault(); const f = new FormData(e.target); joinMatch(f.get('code'), f.get('name')); });
$('#btn-side-0').onclick = () => becomeCamera(0);
$('#btn-side-1').onclick = () => becomeCamera(1);
$('#btn-challenge').onclick = () => {
  if (!camIsRecording()) { toast('⚠️ Tu cámara no está grabando. Prendé la pantalla y no salgas de la app.'); }
  send({ type: 'challenge', sec: +$('#cam-sec').value });
};
$('#btn-suggest').onclick = () => { send({ type: 'suggest' }); toast('Le avisamos al árbitro 🤔'); };
$('#btn-ref-review').onclick = refReview;
$('#btn-reset').onclick = () => {
  if (!confirm('¿Reiniciar los reclamos? Los equipos sancionados siguen sancionados.')) return;
  S.game.teams.forEach(t => { if (!t.banned) t.left = S.game.max; });
  pushState(); sysChat('Reclamos reiniciados. ¡Pintas llenas de nuevo! 🍺🍺🍺');
};
$('#btn-keep').onclick = () => hubVerdict(false);
$('#btn-change').onclick = () => hubVerdict(true);
$('#btn-cancel').onclick = hubCancel;
for (const t of [0, 1]) {
  $(`#btn-sanc-${t}`).onclick = () => {
    if (S.game.teams[t].banned) return toast(`${teamName(t)} ya está sancionado`);
    if (confirm(`¿Sancionar a ${teamName(t)} porque su encargado no grabó la jugada? Se queda sin reclamos por el resto del partido.`)) sanction(t, 'su encargado no grabó la jugada');
  };
}
$('#btn-close-replay').onclick = closeReview;

$('#rv-play').onclick = () => {
  const R = S.review; if (!R || R.t == null) return;
  if (!R.playing && R.t >= R.tMax - 50) R.t = R.tMin;
  R.playing = !R.playing; updPlay();
};
document.querySelectorAll('[data-step]').forEach(b => b.addEventListener('click', () => {
  const R = S.review; if (!R || R.t == null) return;
  const step = +b.dataset.step;
  R.playing = false; updPlay();
  R.t = Math.max(R.tMin, Math.min(R.tMax - 1, R.t + (Math.abs(step) === 33 ? Math.sign(step) * FRAME_MS : step)));
}));
$('#rv-rate').onchange = e => { if (S.review) S.review.rate = +e.target.value; };
$('#rv-slider').addEventListener('input', e => {
  const R = S.review; if (!R || R.t == null) return;
  R.dragging = true; R.t = R.tMin + (+e.target.value / 1000) * (R.tMax - R.tMin);
});
$('#rv-slider').addEventListener('change', () => { if (S.review) S.review.dragging = false; });

$('#f-chat').addEventListener('submit', e => {
  e.preventDefault();
  const i = $('#chat-input'); const text = i.value.trim(); if (!text) return;
  send({ type: 'chat', text }); i.value = '';
});
const ptt = $('#btn-ptt');
ptt.addEventListener('pointerdown', e => { e.preventDefault(); ptt.setPointerCapture?.(e.pointerId); setMic(true); });
['pointerup', 'pointercancel', 'lostpointercapture'].forEach(ev => ptt.addEventListener(ev, () => { if (!$('#mic-open').checked) setMic(false); }));
ptt.addEventListener('contextmenu', e => e.preventDefault());
$('#mic-open').onchange = e => setMic(e.target.checked);

/* --------------------------- Instalar (PWA) ---------------------------- */
let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('#btn-install').hidden = false; });
$('#btn-install').onclick = async () => {
  if (installEvt) { installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('#btn-install').hidden = true; }
  else toast('En iPhone: tocá Compartir ⬆️ y después “Agregar a inicio”.', 8000);
};
if (/iPhone|iPad/.test(navigator.userAgent) && !navigator.standalone) $('#btn-install').hidden = false;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});


/* ----------------------------- Publicidad ------------------------------ */
// Los anuncios solo se cargan si config.js tiene el ID de AdSense.
// Nunca se muestran sobre la cámara ni al lado de los botones de revisión.
(function ads() {
  const cfg = window.BAR_CONFIG || {};
  if (!/^ca-pub-\d+$/.test(cfg.adsenseClient || '')) return;
  const sc = document.createElement('script');
  sc.async = true; sc.crossOrigin = 'anonymous';
  sc.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${cfg.adsenseClient}`;
  document.head.append(sc);
  document.querySelectorAll('.ad-slot').forEach(box => {
    const slot = cfg.slots?.[box.dataset.slot];
    if (!slot) return;
    const ins = document.createElement('ins');
    ins.className = 'adsbygoogle'; ins.style.display = 'block';
    ins.dataset.adClient = cfg.adsenseClient; ins.dataset.adSlot = slot;
    ins.dataset.adFormat = 'auto'; ins.dataset.fullWidthResponsive = 'true';
    box.classList.add('on'); box.append(ins);
    try { (window.adsbygoogle = window.adsbygoogle || []).push({}); } catch { /* bloqueador */ }
  });
})();

/* -------------------------------- Inicio ------------------------------- */
(function init() {
  if (typeof Peer === 'undefined') { toast('No cargó la librería de conexión. Revisá internet y recargá.', 10000); return; }
  if (!window.isSecureContext) toast('Abrí la página con https:// para poder usar cámara y micrófono.', 10000);
  const m = new URLSearchParams(location.search).get('m');
  if (m) { $('#f-join [name=code]').value = m.toUpperCase().slice(0, 5); show('s-join'); }
  else show('s-home');
})();
