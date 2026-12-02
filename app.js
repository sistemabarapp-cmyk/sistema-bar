'use strict';
/* =========================================================================
   SISTEMA BAR · Básicamente Amigos Reclamando / Banter And Replays
   VAR casero para partidos entre amigos. 100% en el navegador.
   - WebRTC (PeerJS + su servidor público gratuito) para video, audio y datos.
   - El árbitro es la "central": guarda el estado del partido y ve las cámaras.
   - 1 encargado de cámara por equipo. Cada cámara guarda en memoria los
     últimos N segundos y, cuando hay revisión, se los manda al árbitro.
   - Si el encargado no grabó la jugada → el equipo queda sancionado.
   - Las jugadas revisadas se guardan en el celu (IndexedDB) y no se borran.
   - Multi-idioma: cada celu ve todo en su idioma. Entre celus viajan claves,
     no textos, así un árbitro en español y una cámara en inglés se entienden.
   ========================================================================= */

const PREFIX = 'sistema-bar-v1-';
const ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
const SEG_SEC = 10;
const FRAME_MS = 1000 / 30;
const STALE_MS = 15000;

/* -------------------------------- Idioma ------------------------------- */
const LANG = document.body.dataset.dict || 'es';          // 'es' | 'en' (internacional) | 'uk' | 'us'
const DICT = (window.I18N && (window.I18N[LANG] || window.I18N.es)) || {};
const LOCALE = { es: 'es-AR', en: 'en', uk: 'en-GB', us: 'en-US' }[LANG] || 'es-AR';
function t(key, p) {
  let s = DICT[key];
  if (s == null) s = window.I18N?.es?.[key] ?? key;
  if (Array.isArray(s)) return s;
  return p ? s.replace(/\{(\w+)\}/g, (_, k) => (p[k] != null ? p[k] : '')) : s;
}
const phrase = (kind, i) => { const a = t('ph.' + kind); return Array.isArray(a) ? a[(i || 0) % a.length] : ''; };

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
const rnd = n => Math.floor(Math.random() * n);
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const hhmm = x => new Date(x).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' });

/* ------------------------------- Estado -------------------------------- */
const S = {
  peer: null, isHub: false, code: '', name: '',
  role: null, team: null,
  game: null, roster: [],
  hubConn: null, conns: new Map(),
  videoCalls: new Map(), audioCalls: new Map(),
  clipOut: null, clipIn: new Map(),
  camStream: null, ring: null, sent: 0,
  mic: null, review: null, wake: null, timers: [],
};
const hubId = () => PREFIX + S.code;

/* ------------------------------ UI helpers ----------------------------- */
function show(id) {
  document.querySelectorAll('.screen').forEach(s => { s.hidden = s.id !== id; });
  $('#chat').hidden = !(id === 's-camera' || id === 's-panel');
  document.body.dataset.screen = id;
  window.scrollTo(0, 0);
}
function toast(text, ms = 4000, action) {
  const n = el('div', 'toast');
  n.append(el('span', null, text));
  if (action) {
    const b = el('button', 'btn primary small', action.label);
    b.onclick = () => { action.fn(); n.remove(); };
    n.append(b);
  }
  $('#toasts').append(n);
  setTimeout(() => n.remove(), ms);
}
function setStatus(text, ok) { const s = $('#status'); s.textContent = text; s.classList.toggle('ok', !!ok); }
function teamName(i) { return S.game?.teams?.[i]?.name ?? t(i === 0 ? 'teamA' : 'teamB'); }
function roleLabel(p) {
  if (p.role === 'arbitro') return '🧑‍⚖️ ' + t('role.labelRef', { name: p.name });
  if (p.role === 'camara') return '📹 ' + t('role.labelCam', { name: p.name, team: teamName(p.team) });
  return p.name;
}
async function keepAwake() {
  try { if ('wakeLock' in navigator) S.wake = await navigator.wakeLock.request('screen'); } catch { /* nada */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.role) keepAwake();
  if (S.role === 'camara') sendCamStatus();
});
function guardLeave() { window.addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = ''; }); }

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
    return new Promise((res, rej) => { const tr = db.transaction('plays', 'readwrite'); tr.objectStore('plays').put(play); tr.oncomplete = res; tr.onerror = () => rej(tr.error); });
  },
  async all() {
    const db = await this.open();
    return new Promise((res, rej) => { const r = db.transaction('plays').objectStore('plays').getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  },
};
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
    if (S.peer !== p) return;
    setStatus(t('status.reconnecting'));
    setTimeout(() => { if (S.peer === p && !p.destroyed && p.disconnected) p.reconnect(); }, 1000);
  });
  p.on('close', () => { if (S.peer === p && S.isHub) recoverHub(); });
  p.on('open', () => setStatus(t('status.match', { code: S.code }), true));
}
/* El árbitro salió de la app (WhatsApp, pantalla bloqueada…): al volver,
   recuperamos el mismo código. Las cámaras se reconectan solas. */
async function recoverHub() {
  if (S.recovering) return;
  S.recovering = true;
  setStatus(t('status.reconnecting'));
  for (let i = 0; i < 40; i++) {
    try {
      const p = await newPeer(hubId());
      S.peer = p; attachPeer();
      S.conns.clear();
      S.roster = S.roster.filter(x => x.role === 'arbitro').map(x => ({ ...x, id: p.id }));
      S.videoCalls.clear(); S.audioCalls.clear(); S.clipIn.clear();
      document.querySelectorAll('#live-grid .tile').forEach(n => n.remove());
      setStatus(t('status.match', { code: S.code }), true);
      toast(t('t.refBack'));
      S.recovering = false;
      return;
    } catch { await new Promise(r => setTimeout(r, 3000)); }
  }
  S.recovering = false;
}
function wakeUpConnection() {
  const p = S.peer; if (!p || !S.role) return;
  if (p.destroyed) { if (S.isHub) recoverHub(); }
  else if (p.disconnected) p.reconnect();
  else if (!S.isHub && !S.hubConn?.open) connectHub();
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wakeUpConnection(); });
window.addEventListener('online', wakeUpConnection);

function onPeerError(e) {
  console.warn('PeerJS', e.type, e);
  if (e.type === 'peer-unavailable' && !S.isHub && String(e.message || '').includes(hubId())) {
    if (!S.role) {
      // Todavía no entró: seguimos buscando ~30 s por si el árbitro salió un momento de la app.
      S.findTries = (S.findTries || 0) + 1;
      if (S.findTries === 1) toast(t('t.searching'), 8000);
      if (S.findTries <= 8) { setStatus(t('status.searching')); setTimeout(connectHub, 4000); }
      else { S.findTries = 0; toast(t('t.noMatch'), 9000); setStatus(t('status.off')); show('s-join'); }
    } else { setStatus(t('status.noRef')); setTimeout(connectHub, 4000); }
  } else if (e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error') {
    setStatus(t('status.net'));
  }
}

/* --------------------------- Crear / unirse ---------------------------- */
async function createMatch(fd) {
  const max = Math.max(1, Math.min(10, parseInt(fd.get('max'), 10) || 2));
  S.isHub = true; S.role = 'arbitro'; S.name = fd.get('name').trim();
  S.game = {
    teams: [
      { name: fd.get('a').trim(), left: max, goals: 0, banned: false, hadCam: false },
      { name: fd.get('b').trim(), left: max, goals: 0, banned: false, hadCam: false },
    ],
    max, bufferSec: parseInt(fd.get('buffer'), 10) || 120,
    review: null, history: [], startedAt: Date.now(),
  };
  setStatus(t('status.creating'));
  await setupMic();
  for (let i = 0; i < 6 && !S.peer; i++) {
    const code = Array.from({ length: 5 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[rnd(32)]).join('');
    try { S.peer = await newPeer(PREFIX + code); S.code = code; }
    catch (e) {
      if (e.type !== 'unavailable-id') { toast(t('t.server')); setStatus(t('status.off')); return; }
    }
  }
  if (!S.peer) { toast(t('t.createFail')); return; }
  S.game.code = S.code;
  attachPeer();
  setStatus(t('status.match', { code: S.code }), true);
  S.roster = [{ id: S.peer.id, role: 'arbitro', name: S.name, team: null }];
  guardLeave();
  enterPanel();
  addChat({ role: 'sys', k: 'sys.created', p: { code: S.code } });
}

async function joinMatch(code, name) {
  S.code = code.toUpperCase().trim(); S.name = name.trim();
  setStatus(t('status.connecting'));
  try { S.peer = await newPeer(); }
  catch { toast(t('t.server')); setStatus(t('status.off')); return; }
  attachPeer();
  connectHub();
}
function connectHub() {
  if (!S.peer || S.peer.destroyed) return;
  const c = S.peer.connect(hubId(), { metadata: { kind: 'main' }, reliable: true });
  S.hubConn = c;
  c.on('open', () => { S.findTries = 0; setStatus(t('status.match', { code: S.code }), true); if (S.role) sendHello(); });
  c.on('data', clientHandle);
  c.on('close', () => {
    if (S.hubConn !== c) return;
    setStatus(t('status.lostRef'));
    setTimeout(() => { if (S.hubConn === c) connectHub(); }, 3000);
  });
}
function send(msg) {
  if (S.isHub) hubHandle(S.peer.id, msg);
  else if (S.hubConn?.open) S.hubConn.send(msg);
  else toast(t('t.noConn'));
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
const sysChat = (k, p) => broadcast({ type: 'chat', role: 'sys', k, p, ts: Date.now() });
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
        sendTo(from, { type: 'reject', k: 't.taken', p: { team, name: other.name } });
        return;
      }
      const name = String(msg.name || '?').slice(0, 24);
      S.roster = S.roster.filter(p => p.id !== from).concat({ id: from, role: 'camara', team, name, rec: me?.rec ?? false, buf: me?.buf ?? 0, seen: Date.now() });
      if (!S.game.teams[team].hadCam) { S.game.teams[team].hadCam = true; pushState(); }
      pushRoster();
      sendTo(from, { type: 'state', game: S.game });
      if (!me) sysChat('sys.joined', { cam: name, team });
      break;
    }
    case 'camStatus':
      if (!me || me.role !== 'camara') return;
      if (me.rec !== !!msg.rec) {
        me.rec = !!msg.rec;
        if (!me.rec) { sysChat('sys.stopped', { team: me.team, why: 'why.' + (msg.why || 'camOff') }); me.warned = true; }
        else if (me.warned) { sysChat('sys.resumed', { team: me.team }); me.warned = false; }
      } else if (me.rec && me.warned) { sysChat('sys.resumed', { team: me.team }); me.warned = false; }
      me.seen = Date.now(); me.buf = msg.buf || 0;
      renderPeople();
      break;
    case 'chat':
      if (!me) return;
      broadcast({ type: 'chat', from: me.name, role: me.role, team: me.team, text: String(msg.text).slice(0, 300), ts: Date.now() });
      break;
    case 'challenge': {
      if (!me || me.role !== 'camara') return;
      const tm = S.game.teams[me.team];
      if (S.game.review) return sendTo(from, { type: 'toast', k: 't.busy' });
      if (tm.banned) return sendTo(from, { type: 'toast', k: 't.bannedNo' });
      if (tm.left <= 0) return sendTo(from, { type: 'toast', k: 't.noClaims' });
      startReview(me.team, msg.sec);
      break;
    }
    case 'suggest':
      if (!me) return;
      sysChat('sys.suggest', { name: me.name });
      toast(t('t.suggestRef', { who: roleLabel(me) }), 9000, { label: t('t.review'), fn: () => refReview() });
      break;
  }
}
function refReview() {
  if (S.game.review) return toast(t('t.busy'));
  startReview('ref', +$('#rv-sec').value);
}
function startReview(by, sec) {
  sec = Math.max(5, Math.min(S.game.bufferSec, parseInt(sec, 10) || 30));
  const kind = by === 'ref' ? 'oficio' : 'revision';
  const rv = { id: Date.now().toString(36), by, sec, ts: Date.now(), phKind: kind, ph: rnd(20) };
  S.game.review = rv;
  pushState();
  broadcast({ type: 'review', rv });
  if (by === 'ref') sysChat('sys.refReview'); else sysChat('sys.challenge', { team: by });
  // Control anti-trampa: si un equipo que tenía encargado no está grabando, sanción.
  for (const tm of [0, 1]) {
    if (!S.game.teams[tm].hadCam) continue;
    const cam = camOf(tm);
    if (!cam) sanction(tm, 'reason.notConnected');
    else if (!camRecording(cam)) sanction(tm, 'reason.notRecording');
  }
}
function sanction(team, reasonKey) {
  const tm = S.game.teams[team];
  if (tm.banned) return;
  tm.banned = true; tm.left = 0;
  pushState();
  sysChat('sys.banned', { team, reason: reasonKey });
  broadcast({ type: 'toast', k: 't.banned', p: { team, reason: reasonKey }, ms: 8000 });
  if (S.review) S.review.sanctions.push({ team, reason: reasonKey });
}
function hubVerdict(change) {
  const rv = S.game.review; if (!rv) return;
  let note = null;
  if (rv.by === 0 || rv.by === 1) {
    const tm = S.game.teams[rv.by];
    if (tm.banned) note = { k: 'note.banned', p: { team: rv.by } };
    else if (change) note = { k: 'note.right', p: { team: rv.by } };
    else { tm.left = Math.max(0, tm.left - 1); note = { k: 'note.wrong', p: { team: rv.by, n: tm.left } }; }
  }
  const ph = rnd(20);
  S.game.history.unshift({ id: rv.id, by: rv.by, change, note, ph, at: Date.now() });
  S.game.history = S.game.history.slice(0, 50);
  S.game.review = null;
  saveReview({ res: change ? 'res.changed' : 'res.kept', change, ph, note });
  pushState();
  broadcast({ type: 'verdict', rv, change, ph, note });
  sysChat('sys.verdict', { res: change ? 'verdict.changeW' : 'verdict.keepW', note });
}
function hubCancel() {
  if (!S.game.review) return;
  S.game.review = null;
  saveReview({ res: 'res.cancelled', change: null, ph: null, note: null });
  pushState();
  broadcast({ type: 'cancel' });
  sysChat('sys.cancel');
}
function hubDrop(id, c) {
  if (S.conns.get(id) !== c) return;
  S.conns.delete(id);
  const p = S.roster.find(x => x.id === id);
  S.roster = S.roster.filter(x => x.id !== id);
  pushRoster();
  if (p) sysChat('sys.left', { cam: p.name, team: p.team });
}

/* Los parámetros viajan "en crudo" (índices de equipo, claves) y cada celu los traduce. */
function resolveParams(p) {
  if (!p) return p;
  const o = { ...p };
  if (typeof o.team === 'number') o.team = teamName(o.team);
  if (typeof o.reason === 'string' && o.reason.startsWith('reason.')) o.reason = t(o.reason);
  if (typeof o.res === 'string' && o.res.startsWith('verdict.')) o.res = t(o.res);
  if (typeof o.why === 'string' && o.why.startsWith('why.')) o.why = t(o.why);
  if ('note' in o) o.note = noteText(o.note);
  if (o.cam != null) o.who = '📹 ' + t('role.labelCam', { name: o.cam, team: o.team });
  return o;
}
function noteText(n) { return n && n.k ? t(n.k, resolveParams(n.p)) : ''; }
const msgText = m => t(m.k, resolveParams(m.p));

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
    case 'toast': toast(msgText(msg), msg.ms); break;
    case 'reject':
      toast(msgText(msg), 7000);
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
      if (S.role === 'camara') toast(t('t.cancelled'));
      break;
  }
}

function showRoleScreen() {
  for (const i of [0, 1]) {
    const taken = S.roster.find(p => p.role === 'camara' && p.team === i && p.id !== S.peer?.id);
    const b = $(`#btn-side-${i}`);
    b.disabled = !!taken;
    b.textContent = taken ? '🔒 ' + t('role.taken', { team: teamName(i), name: taken.name }) : '📹 ' + t('role.side', { team: teamName(i) });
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
    toast(t('t.camPerm')); return;
  }
  await setupMic();
  S.role = 'camara'; S.team = team;
  $('#cam-preview').srcObject = S.camStream;
  $('#cam-label').textContent = `${S.name} · ${teamName(team)}`;
  $('#cam-buffer').textContent = fmt(S.game.bufferSec);
  S.ring = new Ring(S.camStream, S.game.bufferSec);
  S.ring.start();
  const vt = S.camStream.getVideoTracks()[0];
  vt?.addEventListener('ended', () => { sendCamStatus(); toast(t('t.camOff'), 8000); });
  vt?.addEventListener('mute', sendCamStatus);
  vt?.addEventListener('unmute', sendCamStatus);
  sendHello();
  show('s-camera');
  renderGame();
  keepAwake();
  guardLeave();
  startTimers();
}
function stopCamera() {
  S.ring?.stop(); S.ring = null;
  S.camStream?.getTracks().forEach(x => x.stop()); S.camStream = null;
}
function camState() {
  const tr = S.camStream?.getVideoTracks()[0];
  if (!S.ring?.on) return { rec: false, why: 'recorder' };
  if (!tr || tr.readyState !== 'live') return { rec: false, why: 'camOff' };
  if (tr.muted) return { rec: false, why: 'camPaused' };
  return { rec: true, why: null };
}
const camIsRecording = () => camState().rec;
function sendCamStatus() {
  if (S.role !== 'camara') return;
  const st = camState();
  if (S.lastRec === true && !st.rec) toast(t('t.youStopped', { why: t('why.' + st.why) }), 8000);
  S.lastRec = st.rec;
  if (!S.hubConn?.open) return;
  S.hubConn.send({ type: 'camStatus', rec: st.rec, why: st.why, buf: S.ring ? S.ring.bufferedSec() : 0 });
}
function joinLink() { return `${location.origin}${location.pathname}?m=${S.code}`; }
function enterPanel() {
  show('s-panel');
  const link = joinLink();
  $('#share-code').textContent = S.code;
  $('#share-qr').src = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=0&data=${encodeURIComponent(link)}`;
  $('#btn-copy').onclick = async () => { try { await navigator.clipboard.writeText(link); toast(t('t.copied')); } catch { prompt(t('t.copyPrompt'), link); } };
  $('#btn-share').onclick = () => {
    if (navigator.share) navigator.share({ title: t('brand.name'), text: t('panel.shareText', { code: S.code }), url: link }).catch(() => {});
    else $('#btn-copy').click();
  };
  $('#btn-sanc-0').textContent = '🟥 ' + t('rv.sanc', { team: teamName(0) });
  $('#btn-sanc-1').textContent = '🟥 ' + t('rv.sanc', { team: teamName(1) });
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
  if (S.isHub) S.timers.push(setInterval(() => {
    for (const p of S.roster) {
      if (p.role !== 'camara' || p.warned) continue;
      if (p.rec && Date.now() - (p.seen || 0) > STALE_MS) { p.warned = true; sysChat('sys.stopped', { team: p.team, why: 'why.noSignal' }); }
    }
    renderPeople();
  }, 5000));
}

/* ---------------------------- Micrófono / PTT -------------------------- */
async function setupMic() {
  if (S.mic) return;
  try {
    S.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  } catch {
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    S.mic = ac.createMediaStreamDestination().stream;
    toast(t('t.noMic'), 6000);
  }
  setMic(false);
}
function setMic(on) {
  S.mic?.getAudioTracks().forEach(x => { x.enabled = on; });
  $('#btn-ptt').classList.toggle('on', on);
  $('#btn-ptt').textContent = on ? '🔴 ' + t('pttOn') : '🎙️ ' + t('ptt');
}
function playAudio(id, stream) {
  let a = document.getElementById('aud-' + id);
  if (!a) { a = el('audio'); a.id = 'aud-' + id; a.autoplay = true; a.playsInline = true; $('#audio-sink').append(a); }
  a.srcObject = stream;
  a.play().catch(() => toast(t('t.audio'), 6000, { label: t('t.activate'), fn: () => a.play() }));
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
    const label = `${call.metadata.camName || 'Cam'} · ${teamName(call.metadata.team)}`;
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
  let n = document.getElementById('live-' + id);
  if (!n) {
    n = el('div', 'tile'); n.id = 'live-' + id;
    const v = el('video'); v.autoplay = true; v.muted = true; v.playsInline = true;
    n.append(v, el('div', 'lbl', '● ' + name));
    n.append(el('div', 'fs-icon', '⛶'));
    n.onclick = () => openFull(n);
    grid.append(n);
  }
  const v = n.querySelector('video');
  v.srcObject = stream; v.play().catch(() => {});
}
function removeTile(id) {
  if (FS.tile?.id === 'live-' + id) closeFull();
  document.getElementById('live-' + id)?.remove();
  const grid = $('#live-grid');
  if (grid && !grid.querySelector('.tile') && !grid.querySelector('.empty')) grid.append(el('div', 'empty', t('panel.liveEmpty')));
}


/* -------------------------- Pantalla completa -------------------------- */
// Cualquier cámara (en vivo o en revisión) se puede ver a pantalla completa.
// En la revisión, los controles (play, cuadro a cuadro, línea de tiempo) viajan con ella.
const FS = { tile: null, bar: null, ctrls: null, home: null };
function openFull(tile) {
  if (FS.tile === tile) return;
  if (FS.tile) closeFull(true);
  FS.tile = tile;
  tile.classList.add('fs');
  document.body.classList.add('noscroll');
  const bar = el('div', 'fs-bar');
  const siblings = [...tile.parentElement.querySelectorAll(':scope > .tile')];
  if (siblings.length > 1) {
    const other = el('button', 'btn small', '🔁 ' + t('fs.other'));
    other.onclick = e => { e.stopPropagation(); const i = siblings.indexOf(tile); openFull(siblings[(i + 1) % siblings.length]); };
    bar.append(other);
  }
  const close = el('button', 'btn small primary', '✕ ' + t('fs.close'));
  close.onclick = e => { e.stopPropagation(); closeFull(); };
  bar.append(close);
  tile.append(bar); FS.bar = bar;
  if (tile.closest('#review')) {
    const c = el('div', 'fs-ctrls'); c.onclick = e => e.stopPropagation();
    FS.home = $('.rv-ctrls').parentElement;
    c.append($('.rv-timeline'), $('.rv-ctrls'));
    tile.append(c); FS.ctrls = c;
  }
  // Pantalla completa real sobre toda la página (así se puede cambiar de cámara sin salir).
  const root = document.documentElement;
  const req = root.requestFullscreen || root.webkitRequestFullscreen;
  if (req && !document.fullscreenElement && !document.webkitFullscreenElement) {
    try { Promise.resolve(req.call(root)).then(() => screen.orientation?.lock?.('landscape')).catch(() => {}); } catch {}
  }
  const v = tile.querySelector('video'); if (v && v.srcObject) v.play().catch(() => {});
}
function closeFull(switching) {
  const tile = FS.tile; if (!tile) return;
  FS.tile = null;
  tile.classList.remove('fs');
  FS.bar?.remove(); FS.bar = null;
  if (FS.ctrls) {
    const help = $('#rv-help');
    help.before($('.rv-timeline'), $('.rv-ctrls'));
    FS.ctrls.remove(); FS.ctrls = null;
  }
  if (!switching) {
    document.body.classList.remove('noscroll');
    try { screen.orientation?.unlock?.(); } catch {}
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      try { Promise.resolve((document.exitFullscreen || document.webkitExitFullscreen).call(document)).catch(() => {}); } catch {}
    }
  }
}
const onFsChange = () => { if (!document.fullscreenElement && !document.webkitFullscreenElement && FS.tile) closeFull(); };
document.addEventListener('fullscreenchange', onFsChange);
document.addEventListener('webkitfullscreenchange', onFsChange);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && FS.tile) closeFull(); });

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
  if (!c?.open) { toast(t('t.noClipConn')); return; }
  $('#cam-msg').textContent = '🎬 ' + t('cam.sending');
  const segs = S.ring ? await S.ring.snapshot(rv.sec) : [];
  c.send({ type: 'clipMeta', reviewId: rv.id, n: segs.length });
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = segs[i];
    const buf = await s.blob.arrayBuffer();
    if (c.open) c.send({ type: 'clip', reviewId: rv.id, i, n: segs.length, mime: s.blob.type, t0: s.t0, t1: s.t1, buf });
  }
  DB.put({ id: `${rv.id}-cam`, at: Date.now(), code: S.code, rv, res: 'res.sent', angles: [{ name: S.name, team: S.team, segs: segs.map(s => ({ blob: s.blob, t0: s.t0, t1: s.t1 })) }] }).catch(() => {});
  S.sent++;
  $('#cam-sent').textContent = S.sent;
  $('#cam-msg').textContent = segs.length ? '✅ ' + t('cam.sentOk', { n: segs.length }) : '⚠️ ' + t('cam.sentNone');
}

/* ------------------------------ Revisión ------------------------------- */
function reviewTitle(rv) { return rv.by === 'ref' ? '🧑‍⚖️ ' + t('rv.titleRef') : '🍺 ' + t('rv.titleTeam', { team: teamName(rv.by) }); }
function openReview(rv, replay, extraPhrase) {
  closeReview();
  const R = S.review = { id: rv.id, rv, replay, angles: new Map(), sanctions: [], t: null, tMin: Infinity, tMax: -Infinity, playing: false, rate: +$('#rv-rate').value, last: performance.now(), dragging: false, raf: 0, timeout: 0 };
  $('#rv-title').textContent = (replay ? '🔒 ' + t('rv.savedPrefix') : '') + reviewTitle(rv);
  $('#rv-phrase').textContent = extraPhrase ?? phrase(rv.phKind || 'revision', rv.ph);
  $('#rv-badge').textContent = replay ? t('rv.replay') : t('rv.live');
  $('#rv-angles').innerHTML = '';
  if (!replay) $('#rv-angles').append(el('div', 'rv-wait', t('rv.wait')));
  $('#rv-time').textContent = t('rv.waitShort');
  $('#rv-help').textContent = t('rv.help');
  $('#verdict-btns').hidden = replay;
  $('#replay-btns').hidden = !replay;
  $('#review').hidden = false;
  updPlay();
  $('#review').scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (!replay) {
    navigator.vibrate?.([200, 100, 200]);
    R.timeout = setTimeout(() => {
      if (S.review !== R) return;
      for (const tm of [0, 1]) {
        const cam = camOf(tm);
        const got = cam && [...R.angles.values()].some(a => a.camId === cam.id && a.got > 0);
        if (cam && !got && !S.game.teams[tm].banned) toast(t('t.noVideoFrom', { team: teamName(tm) }), 10000);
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
  if (FS.tile && FS.tile.closest('#review')) closeFull();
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
  const prog = el('div', 'prog', t('rv.receiving'));
  box.append(v, el('div', 'lbl', `📹 ${name || 'Cam'} · ${teamName(team)}`), prog);
  box.append(el('div', 'fs-icon', '⛶'));
  box.onclick = () => openFull(box);
  $('#rv-angles').append(box);
  a = { camId, name, team, box, v, prog, segs: [], n: null, got: 0, k: -1, ready: false };
  R.angles.set(camId, a);
  return a;
}
function addSeg(R, a, i, n, seg) {
  if (a.segs[i]) return;
  a.segs[i] = { url: URL.createObjectURL(seg.blob), blob: seg.blob, t0: seg.t0, t1: seg.t1 };
  a.got++; a.n = n;
  a.prog.textContent = a.got >= a.n ? t('rv.complete') : `${a.got}/${a.n}`;
  R.tMin = Math.min(R.tMin, seg.t0);
  R.tMax = Math.max(R.tMax, seg.t1);
  if (R.t == null) { R.t = Math.max(R.tMin, R.tMax - 10000); if (!R.replay) $('#rv-help').textContent = t('rv.help10'); }
}
function onClipMsg(camId, meta, m) {
  const R = S.review;
  if (!R || R.replay || m.reviewId !== R.id) return;
  const a = getAngle(R, camId, meta.camName, meta.team);
  if (m.type === 'clipMeta') {
    a.n = m.n;
    a.prog.textContent = m.n ? `0/${m.n}` : t('rv.noVideo');
    if (!m.n) sanction(meta.team, 'reason.noClip');
    return;
  }
  if (m.type === 'clip') addSeg(R, a, m.i, m.n, { blob: new Blob([m.buf], { type: m.mime }), t0: m.t0, t1: m.t1 });
}
async function saveReview({ res, change, ph, note }) {
  const R = S.review; if (!R || R.replay) return;
  const play = {
    id: R.id, at: Date.now(), code: S.code, rv: R.rv, res, change, ph, note,
    teams: S.game.teams.map(x => x.name), sanctions: R.sanctions,
    angles: [...R.angles.values()].map(a => ({ name: a.name, team: a.team, segs: a.segs.filter(Boolean).map(s => ({ blob: s.blob, t0: s.t0, t1: s.t1 })) })),
  };
  try { await DB.put(play); } catch (e) { console.warn(e); toast(t('t.saveFail')); }
  renderSaved();
}
async function replay(id) {
  const play = (await DB.all()).find(p => p.id === id);
  if (!play) return;
  const resTxt = play.res ? t(play.res) : (play.result || '');
  const phTxt = play.ph != null ? ' · ' + phrase(play.change ? 'cambia' : 'mantiene', play.ph) : '';
  const R = openReview(play.rv, true, resTxt + phTxt);
  play.angles.forEach((ang, k) => {
    const a = getAngle(R, 'saved-' + k, ang.name, ang.team);
    if (!ang.segs.length) a.prog.textContent = t('rv.noVideo');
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
  $('#rv-time').textContent = t('rv.ago', { s: ((R.tMax - R.t) / 1000).toFixed(1), r: R.rate });
}
function updPlay() { $('#rv-play').textContent = S.review?.playing ? '⏸' : '▶'; }

/* ------------------------------ Veredicto ------------------------------ */
function showVerdict({ change, ph, note }) {
  const o = $('#verdict');
  o.innerHTML = '';
  const card = el('div', 'v-card ' + (change ? 'v-change' : 'v-keep'));
  card.append(
    el('div', 'v-emoji', change ? '🔄' : '✅'),
    el('div', 'v-title', change ? t('v.change') : t('v.keep')),
    el('div', 'v-phrase', phrase(change ? 'cambia' : 'mantiene', ph)),
  );
  const nt = noteText(note);
  if (nt) card.append(el('div', 'v-note', nt));
  o.append(card);
  o.hidden = false;
  navigator.vibrate?.(400);
  const hide = () => { o.hidden = true; };
  o.onclick = hide;
  setTimeout(hide, 5000);
}

/* ------------------------------- Render -------------------------------- */
function renderScore(box) {
  const g = S.game; box.innerHTML = '';
  g.teams.forEach((tm, i) => {
    const card = el('div', 'team' + (S.role === 'camara' && S.team === i ? ' mine' : '') + (tm.banned ? ' banned' : ''));
    card.append(el('div', 'team-name', tm.name), el('div', 'goals', String(tm.goals)));
    if (S.isHub) {
      const gb = el('div', 'goal-btns');
      const minus = el('button', 'btn small ghost', '−'); minus.onclick = () => { tm.goals = Math.max(0, tm.goals - 1); pushState(); };
      const plus = el('button', 'btn small', '⚽ +1'); plus.onclick = () => { tm.goals++; pushState(); sysChat('sys.goal', { team: i }); };
      gb.append(minus, plus); card.append(gb);
    }
    if (tm.banned) card.append(el('div', 'pints', '🟥'), el('div', 'pints-label', t('score.banned')));
    else {
      const pints = el('div', 'pints');
      for (let k = 0; k < g.max; k++) pints.append(el('span', k < tm.left ? 'pint' : 'pint gone', '🍺'));
      card.append(pints, el('div', 'pints-label', tm.left === 1 ? t('score.claims1') : t('score.claimsN', { n: tm.left })));
    }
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
    if (mine.banned) $('#cam-msg').textContent = '🟥 ' + t('cam.banned');
  }
  if (!S.isHub) return;
  renderScore($('#scoreboard'));
  $('#btn-ref-review').disabled = !!g.review;
  const h = $('#history'); h.innerHTML = '';
  if (!g.history.length) h.append(el('li', 'muted', t('panel.histEmpty')));
  for (const x of g.history) {
    const who = x.by === 'ref' ? t('hist.ref') : teamName(x.by);
    const line = t('hist.line', { time: hhmm(x.at), who, res: (x.change ? '🔄 ' : '✅ ') + t(x.change ? 'hist.changed' : 'hist.kept'), ph: phrase(x.change ? 'cambia' : 'mantiene', x.ph) });
    const nt = noteText(x.note);
    h.append(el('li', null, line + (nt ? ' · ' + nt : '')));
  }
}
async function renderSaved() {
  const ul = $('#saved'); if (!ul) return;
  let plays = [];
  try { plays = (await DB.all()).filter(p => !p.id.endsWith('-cam')).sort((a, b) => b.at - a.at); } catch {}
  ul.innerHTML = '';
  if (!plays.length) { ul.append(el('li', 'muted', t('panel.savedEmpty'))); return; }
  for (const p of plays) {
    const li = el('li', 'saved-item');
    const who = p.rv.by === 'ref' ? t('saved.ref') : t('saved.team', { team: p.teams?.[p.rv.by] ?? '' });
    const day = new Date(p.at).toLocaleDateString(LOCALE);
    li.append(el('span', null, '🔒 ' + t('saved.line', { day, time: hhmm(p.at), teams: p.teams?.join(' vs ') ?? '', who, res: p.res ? t(p.res) : (p.result || '') })));
    const b = el('button', 'btn small', '▶ ' + t('saved.view'));
    b.onclick = () => replay(p.id);
    li.append(b);
    ul.append(li);
  }
}
function renderPeople() {
  const ul = $('#people'); if (!ul) return;
  ul.innerHTML = '';
  for (const p of S.roster) {
    let extra = p.id === S.peer?.id ? ' · ' + t('you') : '';
    if (S.isHub && p.role === 'camara') extra += camRecording(p) ? ' · 🔴 ' + t('rec', { t: fmt(Math.min(p.buf || 0, S.game.bufferSec)) }) : ' · ⚠️ ' + t('notRec');
    ul.append(el('li', null, roleLabel(p) + extra));
  }
}
function addChat(m) {
  const log = $('#chat-log');
  const d = el('div', 'msg' + (m.role === 'sys' ? ' sys' : ''));
  if (m.role === 'sys') d.textContent = '📢 ' + (m.k ? msgText(m) : m.text);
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
$('#f-join').addEventListener('submit', e => {
  e.preventDefault(); const f = new FormData(e.target);
  if (S.peer && !S.peer.destroyed && S.code === String(f.get('code')).toUpperCase().trim()) { S.findTries = 0; connectHub(); return; }
  S.peer?.destroy(); S.peer = null; S.findTries = 0;
  joinMatch(f.get('code'), f.get('name'));
});
$('#btn-side-0').onclick = () => becomeCamera(0);
$('#btn-side-1').onclick = () => becomeCamera(1);
$('#btn-challenge').onclick = () => {
  if (!camIsRecording()) toast(t('t.notRecording'));
  send({ type: 'challenge', sec: +$('#cam-sec').value });
};
$('#btn-suggest').onclick = () => { send({ type: 'suggest' }); toast(t('t.suggested')); };
$('#btn-ref-review').onclick = refReview;
$('#btn-reset').onclick = () => {
  if (!confirm(t('c.reset'))) return;
  S.game.teams.forEach(x => { if (!x.banned) x.left = S.game.max; });
  pushState(); sysChat('sys.reset');
};
$('#btn-keep').onclick = () => hubVerdict(false);
$('#btn-change').onclick = () => hubVerdict(true);
$('#btn-cancel').onclick = hubCancel;
for (const tm of [0, 1]) {
  $(`#btn-sanc-${tm}`).onclick = () => {
    if (S.game.teams[tm].banned) return toast(t('t.alreadyBanned', { team: teamName(tm) }));
    if (confirm(t('c.sanc', { team: teamName(tm) }))) sanction(tm, 'reason.manual');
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

/* ------------------------- Cambio de idioma ---------------------------- */
// Inglés de EE.UU. o británico, según el celu (para el botón EN de la versión en español).
function englishFlavor() {
  const langs = (navigator.languages || [navigator.language || '']).map(x => String(x).toLowerCase());
  if (langs.some(l => /^en-(us|ca|ph)/.test(l))) return 'us';
  if (langs.some(l => /^en-(gb|uk|ie|au|nz)/.test(l))) return 'uk';
  return 'en';
}
function goLang(target, e) {
  e.preventDefault();
  if (S.role && !confirm(LANG === 'es' ? '¿Salir del partido para cambiar de idioma?' : 'Leave the game to switch language?')) return;
  try { localStorage.setItem('bar-lang', target); } catch {}
  const root = document.body.dataset.root;
  location.href = root + (target === 'es' ? '' : target + '/') + location.search;
}
$('#lang-switch')?.addEventListener('click', e => goLang(LANG === 'es' ? englishFlavor() : 'es', e));
document.querySelectorAll('[data-set-lang]').forEach(a => a.addEventListener('click', e => goLang(a.dataset.setLang, e)));

/* --------------------------- Instalar (PWA) ---------------------------- */
let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('#btn-install').hidden = false; });
$('#btn-install').onclick = async () => {
  if (installEvt) { installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('#btn-install').hidden = true; }
  else toast(t('t.iosInstall'), 8000);
};
if (/iPhone|iPad/.test(navigator.userAgent) && !navigator.standalone) $('#btn-install').hidden = false;
if ('serviceWorker' in navigator) navigator.serviceWorker.register(document.body.dataset.root + 'sw.js', { scope: document.body.dataset.root }).catch(() => {});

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
    box.classList.add('on'); box.dataset.label = t('ad'); box.append(ins);
    try { (window.adsbygoogle = window.adsbygoogle || []).push({}); } catch { /* bloqueador */ }
  });
})();

/* -------------------------------- Inicio ------------------------------- */
(function init() {
  if (typeof Peer === 'undefined') { toast(t('t.lib'), 10000); return; }
  if (!window.isSecureContext) toast(t('t.https'), 10000);
  const m = new URLSearchParams(location.search).get('m');
  if (m) { $('#f-join [name=code]').value = m.toUpperCase().slice(0, 5); show('s-join'); }
  else show('s-home');
})();
