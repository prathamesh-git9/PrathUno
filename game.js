'use strict';
/* =====================================================================
   PrathUno — a simple color-matching card game.
   The Game class is the single source of truth (rules engine). In online
   games it runs only on the host's laptop; everyone else sends actions
   to the host and receives their own view of the table back.
   Nothing ever plays on behalf of a human: only computer players move
   by themselves.
   ===================================================================== */

const COLORS = ['red', 'yellow', 'green', 'blue'];
const BOT_NAMES = ['Aria', 'Leo', 'Maya', 'Kabir', 'Zoe', 'Ishan', 'Nora', 'Vihaan'];
const ROOM_PREFIX = 'prathuno-room-';
const MAX_PLAYERS = 6;

const $ = (s) => document.querySelector(s);
const rand = (n) => { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; };
const chance = (p) => rand(10000) < p * 10000;
const pick = (a) => a[rand(a.length)];
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cleanName = (s) => String(s || '').replace(/[<>]/g, '').trim().slice(0, 16);

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = rand(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function buildDeck() {
  const d = []; let id = 0;
  for (const c of COLORS) {
    d.push({ id: id++, color: c, value: '0' });
    for (const v of ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2']) {
      d.push({ id: id++, color: c, value: v });
      d.push({ id: id++, color: c, value: v });
    }
  }
  for (let k = 0; k < 4; k++) {
    d.push({ id: id++, color: 'wild', value: 'wild' });
    d.push({ id: id++, color: 'wild', value: 'wild4' });
  }
  return shuffle(d);
}

const isNumber = (c) => /^\d$/.test(c.value);
function cardName(c) {
  const v = { skip: 'Skip', reverse: 'Reverse', draw2: '+2', wild: 'Wild', wild4: 'Wild +4' }[c.value] || c.value;
  return c.color === 'wild' ? v : `${cap(c.color)} ${v}`;
}

/* ============================ ENGINE ============================ */
class Game {
  constructor(onChange) {
    this.onChange = onChange;
    this.players = [];
    this.phase = 'lobby';
    this.log = [];
    this.wins = {};
    this.turnId = 0;
    this.timers = [];
    this.botKey = null;
    this.unoSeq = 0;
  }

  emit() {
    if (this.onChange) this.onChange();
    if (this.phase === 'playing') this.scheduleBot();
  }
  addLog(t) { this.log.push(t); if (this.log.length > 60) this.log.shift(); }
  addPlayer(p) { this.players.push({ hand: [], saidUno: false, isBot: false, level: 'medium', ...p }); }
  removePlayer(id) { this.players = this.players.filter((p) => p.id !== id); }
  idx(id) { return this.players.findIndex((p) => p.id === id); }
  top() { return this.discard[this.discard.length - 1]; }
  canPlay(c) { return c.color === 'wild' || c.color === this.color || c.value === this.top().value; }
  next(from, steps = 1) {
    const n = this.players.length;
    return (((from + this.direction * steps) % n) + n) % n;
  }
  clearTimers() { this.timers.forEach(clearTimeout); this.timers = []; this.botKey = null; }

  start() {
    this.clearTimers();
    this.deck = buildDeck();
    this.discard = [];
    for (const p of this.players) { p.hand = []; p.saidUno = false; }
    for (let r = 0; r < 7; r++) for (const p of this.players) p.hand.push(this.deck.pop());
    let first;
    for (;;) { first = this.deck.pop(); if (isNumber(first)) break; this.deck.unshift(first); }
    this.discard.push(first);
    this.color = first.color;
    this.direction = 1;
    this.current = rand(this.players.length);
    this.hasDrawn = false;
    this.drawnId = null;
    this.unoPending = null;
    this.winner = null;
    this.log = [];
    this.phase = 'playing';
    this.turnId++;
    this.addLog(`New game! ${this.players[this.current].name} goes first.`);
    this.emit();
  }

  drawCards(pi, n) {
    const p = this.players[pi]; const got = [];
    for (let k = 0; k < n; k++) {
      if (!this.deck.length) {
        const t = this.discard.pop();
        this.deck = shuffle(this.discard);
        this.discard = [t];
        if (!this.deck.length) break;
        this.addLog('Deck reshuffled.');
      }
      const c = this.deck.pop(); p.hand.push(c); got.push(c);
    }
    if (p.hand.length > 1) p.saidUno = false;
    if (this.unoPending === pi && p.hand.length > 1) this.unoPending = null;
    return got;
  }

  // When the next player makes a move, the chance to catch a missed call is over.
  closeUnoWindow(pi) { if (this.unoPending !== null && this.unoPending !== pi) this.unoPending = null; }

  advance(steps) {
    this.current = this.next(this.current, steps);
    this.hasDrawn = false;
    this.drawnId = null;
    this.turnId++;
    this.emit();
  }

  handle(id, a) {
    const pi = this.idx(id);
    if (pi < 0 || this.phase !== 'playing' || !a) return;
    const p = this.players[pi];

    if (a.kind === 'uno') {
      if (p.hand.length <= 2 && !p.saidUno) {
        p.saidUno = true;
        if (this.unoPending === pi) this.unoPending = null;
        this.addLog(`${p.name} shouts PRATHUNO!`);
        this.emit();
      }
      return;
    }

    if (a.kind === 'catch') {
      const v = this.unoPending;
      if (v === null || v === pi) return;
      const vp = this.players[v];
      this.unoPending = null;
      this.drawCards(v, 2);
      this.addLog(`${p.name} caught ${vp.name} without PrathUno! ${vp.name} draws 2.`);
      this.emit();
      return;
    }

    if (pi !== this.current) return;

    if (a.kind === 'play') {
      const ci = p.hand.findIndex((c) => c.id === a.cardId);
      if (ci < 0) return;
      const card = p.hand[ci];
      if (this.drawnId !== null && card.id !== this.drawnId) return;
      if (!this.canPlay(card)) return;
      if (card.color === 'wild' && !COLORS.includes(a.color)) return;

      this.closeUnoWindow(pi);
      p.hand.splice(ci, 1);
      this.discard.push(card);
      this.color = card.color === 'wild' ? a.color : card.color;
      this.addLog(`${p.name} played ${cardName(card)}${card.color === 'wild' ? ` → ${cap(a.color)}` : ''}.`);

      if (!p.hand.length) {
        this.phase = 'over';
        this.winner = pi;
        this.wins[p.id] = (this.wins[p.id] || 0) + 1;
        this.addLog(`🏆 ${p.name} wins the game!`);
        this.clearTimers();
        if (this.onChange) this.onChange();
        return;
      }
      if (p.hand.length === 1 && !p.saidUno) { this.unoPending = pi; this.scheduleCatch(pi); }

      let steps = 1;
      const n = this.players.length;
      if (card.value === 'reverse') {
        this.direction *= -1;
        if (n === 2) steps = 2;
      } else if (card.value === 'skip') {
        this.addLog(`${this.players[this.next(pi)].name} is skipped.`);
        steps = 2;
      } else if (card.value === 'draw2' || card.value === 'wild4') {
        const v = this.next(pi); const k = card.value === 'draw2' ? 2 : 4;
        this.drawCards(v, k);
        this.addLog(`${this.players[v].name} draws ${k} and is skipped.`);
        steps = 2;
      }
      this.advance(steps);
      return;
    }

    if (a.kind === 'draw') {
      if (this.hasDrawn) return;
      this.closeUnoWindow(pi);
      const [c] = this.drawCards(pi, 1);
      this.hasDrawn = true;
      if (c && this.canPlay(c)) {
        this.drawnId = c.id;
        this.addLog(`${p.name} drew a card.`);
        this.emit();
      } else {
        this.addLog(`${p.name} drew a card and passed.`);
        this.advance(1);
      }
      return;
    }

    if (a.kind === 'pass') {
      if (!this.hasDrawn) return;
      this.addLog(`${p.name} kept the card and passed.`);
      this.advance(1);
    }
  }

  /* ---------- computer players ---------- */
  scheduleBot() {
    const p = this.players[this.current];
    if (!p || !p.isBot) return;
    const key = this.turnId + ':' + this.hasDrawn;
    if (this.botKey === key) return;
    this.botKey = key;
    let delay = this.hasDrawn ? 800 : 1100 + rand(600);
    // give a human who just went down to one card a fair moment to call it
    if (this.unoPending !== null && !this.players[this.unoPending].isBot) delay = Math.max(delay, 2600);
    const tid = this.turnId;
    this.timers.push(setTimeout(() => {
      if (this.phase !== 'playing' || this.turnId !== tid) return;
      this.botAct(this.current);
    }, delay));
  }

  botAct(pi) {
    const p = this.players[pi];
    if (!p || !p.isBot) return;
    const L = p.level;
    if (this.hasDrawn) {
      const c = p.hand.find((x) => x.id === this.drawnId);
      if (c && (L !== 'easy' || chance(0.6))) this.botPlay(pi, c);
      else this.handle(p.id, { kind: 'pass' });
      return;
    }
    const playable = p.hand.filter((c) => this.canPlay(c));
    if (!playable.length) { this.handle(p.id, { kind: 'draw' }); return; }
    let card;
    if (L === 'easy') card = pick(playable);
    else if (L === 'medium') {
      const plain = playable.filter((c) => c.color !== 'wild');
      card = plain.length ? pick(plain) : pick(playable);
    } else card = this.hardPick(pi, playable);
    this.botPlay(pi, card);
  }

  botPlay(pi, card) {
    const p = this.players[pi]; const L = p.level;
    if (p.hand.length === 2 && !p.saidUno) {
      const callChance = { easy: 0.55, medium: 0.85, hard: 1 }[L];
      if (chance(callChance)) { p.saidUno = true; this.addLog(`${p.name} shouts PRATHUNO!`); }
    }
    let color;
    if (card.color === 'wild') color = L === 'easy' ? pick(COLORS) : this.bestColor(p.hand.filter((c) => c.id !== card.id));
    this.handle(p.id, { kind: 'play', cardId: card.id, color });
  }

  bestColor(hand) {
    const cnt = {};
    hand.forEach((c) => { if (c.color !== 'wild') cnt[c.color] = (cnt[c.color] || 0) + 1; });
    let best = null; let b = 0;
    for (const c of COLORS) if ((cnt[c] || 0) > b) { b = cnt[c]; best = c; }
    return best || pick(COLORS);
  }

  hardPick(pi, playable) {
    const p = this.players[pi];
    const nextCount = this.players[this.next(pi)].hand.length;
    const cnt = {};
    p.hand.forEach((c) => { cnt[c.color] = (cnt[c.color] || 0) + 1; });
    let best = null; let bs = -1e9;
    for (const c of playable) {
      let s;
      switch (c.value) {
        case 'wild4': s = nextCount <= 2 ? 120 : -60; break;
        case 'wild': s = nextCount <= 2 ? 60 : -40; break;
        case 'draw2': s = nextCount <= 3 ? 90 : 35; break;
        case 'skip': case 'reverse': s = nextCount <= 3 ? 80 : 30; break;
        default: s = 10 + Number(c.value);
      }
      if (c.color !== 'wild') s += (cnt[c.color] || 0) * 4;
      if (s > bs) { bs = s; best = c; }
    }
    return best;
  }

  scheduleCatch(victim) {
    const seq = ++this.unoSeq;
    const catchers = this.players.filter((p, i) => p.isBot && i !== victim);
    if (!catchers.length) return;
    const rank = { easy: 0, medium: 1, hard: 2 };
    const best = catchers.reduce((a, b) => (rank[b.level] > rank[a.level] ? b : a));
    const [delay, prob] = { easy: [3500, 0.3], medium: [2000, 0.6], hard: [1400, 0.95] }[best.level];
    if (!chance(prob)) return;
    this.timers.push(setTimeout(() => {
      if (this.phase === 'playing' && this.unoPending === victim && this.unoSeq === seq) this.handle(best.id, { kind: 'catch' });
    }, delay + rand(400)));
  }

  /* ---------- what one player is allowed to see ---------- */
  viewFor(id) {
    const me = this.idx(id);
    const v = {
      phase: this.phase,
      you: me,
      players: this.players.map((p) => ({
        name: p.name, isBot: p.isBot, level: p.level, count: p.hand.length,
        saidUno: p.saidUno, wins: this.wins[p.id] || 0, disconnected: !!p.disconnected, id: p.id,
      })),
    };
    if (this.phase === 'lobby') return v;
    const hand = me >= 0 ? this.players[me].hand : [];
    Object.assign(v, {
      hand,
      playable: hand.filter((c) => this.canPlay(c)).map((c) => c.id),
      top: this.top(), color: this.color, current: this.current, direction: this.direction,
      hasDrawn: this.hasDrawn, drawnId: this.drawnId, unoPending: this.unoPending,
      winner: this.winner, log: this.log.slice(-40), deck: this.deck.length,
    });
    return v;
  }
}

/* ============================ APP / NETWORK ============================ */
const App = {
  mode: null,        // 'local' | 'host' | 'client'
  game: null,
  peer: null,
  conns: new Map(),  // host: peerId -> connection
  conn: null,        // client: connection to host
  code: null,
  myId: null,
  localHumans: [],
  cover: null,
  view: null,
  pendingWild: null,
  lastHandIds: new Set(),
};

function send(action) {
  if (App.mode === 'client') { if (App.conn && App.conn.open) App.conn.send({ type: 'action', action }); }
  else if (App.game) App.game.handle(App.myId, action);
}

function onGameChange() {
  const g = App.game; if (!g) return;
  if (App.mode === 'host') {
    for (const [pid, conn] of App.conns) if (conn.open) conn.send({ type: 'state', view: g.viewFor(pid) });
  }
  if (App.mode === 'local' && g.phase === 'playing') {
    const cur = g.players[g.current];
    if (!cur.isBot && cur.id !== App.myId) {
      App.myId = cur.id;
      if (App.localHumans.length > 1) App.cover = cur.name;
    }
  }
  render(g.viewFor(App.myId));
}

function genCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; for (let i = 0; i < 5; i++) s += A[rand(A.length)];
  return s;
}

function leave() {
  const m = App.mode;
  App.mode = null;
  if (App.game) App.game.clearTimers();
  App.game = null;
  try { if (App.conn) App.conn.close(); } catch (e) { /* ignore */ }
  for (const c of App.conns.values()) { try { c.close(); } catch (e) { /* ignore */ } }
  App.conns.clear();
  App.conn = null;
  if (App.peer) { try { App.peer.destroy(); } catch (e) { /* ignore */ } }
  App.peer = null;
  App.cover = null;
  App.view = null;
  App.lastHandIds = new Set();
  hideModals();
  show('home');
  return m;
}

function peerReady() {
  if (typeof Peer === 'undefined') { setHomeErr('Online play could not load. Check your internet connection and refresh.'); return false; }
  return true;
}

function createRoom() {
  const name = getName(); if (!name || !peerReady()) return;
  setHomeErr('Creating room…');
  const code = genCode();
  const peer = new Peer(ROOM_PREFIX + code.toLowerCase());
  App.peer = peer;
  peer.on('open', () => {
    App.mode = 'host'; App.code = code; App.myId = 'host';
    App.game = new Game(onGameChange);
    App.game.addPlayer({ id: 'host', name });
    setHomeErr('');
    App.game.emit();
  });
  peer.on('connection', setupHostConn);
  peer.on('disconnected', () => { try { peer.reconnect(); } catch (e) { /* ignore */ } });
  peer.on('error', (e) => {
    if (e.type === 'unavailable-id' && App.mode !== 'host') { peer.destroy(); createRoom(); return; }
    if (App.mode !== 'host') { App.peer = null; peer.destroy(); setHomeErr('Could not create room (' + e.type + '). Try again.'); }
    else toast('Network issue: ' + e.type);
  });
}

function setupHostConn(conn) {
  conn.on('data', (msg) => {
    const g = App.game; if (!g || !msg) return;
    if (msg.type === 'hello') {
      const name = cleanName(msg.name) || 'Player';
      if (g.phase === 'lobby') {
        if (g.players.length >= MAX_PLAYERS) { conn.send({ type: 'error', msg: 'Room is full (6 players max).' }); setTimeout(() => conn.close(), 400); return; }
        App.conns.set(conn.peer, conn);
        g.addPlayer({ id: conn.peer, name });
        toast(`${name} joined`);
        g.emit();
      } else {
        const p = g.players.find((x) => x.disconnected && x.name === name);
        if (p) {
          g.wins[conn.peer] = g.wins[p.id] || 0;
          p.id = conn.peer; p.isBot = false; p.disconnected = false;
          App.conns.set(conn.peer, conn);
          g.addLog(`${name} reconnected.`);
          g.emit();
        } else { conn.send({ type: 'error', msg: 'That game has already started.' }); setTimeout(() => conn.close(), 400); }
      }
    } else if (msg.type === 'action' && App.conns.has(conn.peer)) {
      g.handle(conn.peer, msg.action);
    }
  });
  conn.on('close', () => {
    if (!App.conns.has(conn.peer)) return;
    App.conns.delete(conn.peer);
    const g = App.game; if (!g) return;
    const p = g.players.find((x) => x.id === conn.peer); if (!p) return;
    if (g.phase === 'lobby') g.removePlayer(p.id);
    else { p.isBot = true; p.level = 'medium'; p.disconnected = true; g.addLog(`${p.name} disconnected. The computer plays for them until they rejoin.`); }
    toast(`${p.name} left`);
    g.emit();
  });
}

function joinRoom() {
  const name = getName(); if (!name || !peerReady()) return;
  const code = $('#codeInput').value.trim().toUpperCase();
  if (code.length !== 5) { setHomeErr('Enter the 5-letter room code.'); return; }
  setHomeErr('Connecting…');
  const peer = new Peer();
  App.peer = peer;
  const timeout = setTimeout(() => { if (App.mode !== 'client' && App.peer === peer) { leave(); setHomeErr('Could not reach that room. Check the code and try again.'); } }, 15000);
  peer.on('open', () => {
    const conn = peer.connect(ROOM_PREFIX + code.toLowerCase(), { reliable: true, serialization: 'json' });
    App.conn = conn;
    conn.on('open', () => {
      clearTimeout(timeout);
      App.mode = 'client'; App.code = code;
      setHomeErr('');
      conn.send({ type: 'hello', name });
    });
    conn.on('data', (msg) => {
      if (!msg || App.mode !== 'client') return;
      if (msg.type === 'state') render(msg.view);
      else if (msg.type === 'error') { leave(); setHomeErr(msg.msg); }
    });
    conn.on('close', () => { if (App.mode === 'client') { leave(); setHomeErr('Disconnected from the room.'); } });
  });
  peer.on('error', (e) => {
    clearTimeout(timeout);
    if (App.peer !== peer) return;
    leave();
    setHomeErr(e.type === 'peer-unavailable' ? 'Room not found. Check the code.' : 'Connection error (' + e.type + ').');
  });
}

function startLocal() {
  const name = getName(); if (!name) return;
  const opps = readOpps();
  if (!opps.length) { setHomeErr('Add at least one other player.'); return; }
  const level = segValue('#levelSeg');
  App.mode = 'local';
  App.game = new Game(onGameChange);
  App.game.addPlayer({ id: 'p0', name });
  opps.forEach((o, i) => App.game.addPlayer({ id: 'p' + (i + 1), name: o.name, isBot: !o.human, level }));
  App.localHumans = App.game.players.filter((p) => !p.isBot).map((p) => p.id);
  App.myId = 'p0';
  App.cover = null;
  setHomeErr('');
  App.game.start();
}

/* ============================ UI ============================ */
function show(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
}
function hideModals() { document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden')); }
function setHomeErr(t) { $('#homeErr').textContent = t; }
let toastT;
function toast(t) {
  const el = $('#toast'); el.textContent = t; el.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), 2200);
}
function segValue(sel) { const b = document.querySelector(sel + ' button.on'); return b ? b.dataset.v : null; }
function bindSeg(sel) {
  document.querySelectorAll(sel + ' button').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll(sel + ' button').forEach((x) => x.classList.toggle('on', x === b));
  }));
}
function getName() {
  const n = cleanName($('#nameInput').value);
  if (!n) { setHomeErr('Please enter your name first.'); $('#nameInput').focus(); return null; }
  localStorage.setItem('prathuno-name', n);
  return n;
}

const AV_COLORS = ['#e5484d', '#3b82f6', '#2fa36b', '#d99a00', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316'];
function avatar(name, i) {
  return `<span class="avatar" style="background:${AV_COLORS[i % AV_COLORS.length]}">${esc((name[0] || '?').toUpperCase())}</span>`;
}
function badge(p, isYou) {
  if (isYou) return '<span class="badge you">You</span>';
  if (p.disconnected) return '<span class="badge medium">Away · Computer</span>';
  if (p.isBot) return `<span class="badge ${p.level}">Computer · ${cap(p.level)}</span>`;
  return '<span class="badge">Player</span>';
}

function cardHTML(c, extra = '') {
  if (c.color === 'wild') {
    return `<div class="card wild ${extra}" data-id="${c.id}"><span class="wheel">${c.value === 'wild4' ? '+4' : ''}</span>` +
      `${c.value === 'wild4' ? '<span class="corner tl">+4</span><span class="corner br">+4</span>' : '<span class="corner tl">W</span><span class="corner br">W</span>'}</div>`;
  }
  const sym = { skip: '⊘', reverse: '⇄', draw2: '+2' }[c.value] || c.value;
  return `<div class="card c-${c.color} ${extra}" data-id="${c.id}"><span class="corner tl">${sym}</span><span class="mid">${sym}</span><span class="corner br">${sym}</span></div>`;
}

const COLOR_ORDER = { red: 0, yellow: 1, green: 2, blue: 3, wild: 4 };
const VALUE_ORDER = (v) => (/^\d$/.test(v) ? Number(v) : { skip: 10, reverse: 11, draw2: 12, wild: 13, wild4: 14 }[v]);
const sortHand = (h) => [...h].sort((a, b) => COLOR_ORDER[a.color] - COLOR_ORDER[b.color] || VALUE_ORDER(a.value) - VALUE_ORDER(b.value));

function render(v) {
  App.view = v;
  if (v.phase === 'lobby') { show('lobby'); renderLobby(v); return; }
  show('game');
  renderGame(v);
}

function renderLobby(v) {
  const isHost = App.mode === 'host';
  $('#roomCode').textContent = App.code;
  $('#lobbyCount').textContent = `(${v.players.length}/${MAX_PLAYERS})`;
  $('#lobbyPlayers').innerHTML = v.players.map((p, i) => `
    <div class="lp">${avatar(p.name, i)}<span class="nm">${esc(p.name)}${i === 0 ? ' <span class="badge">Host</span>' : ''}</span>
    ${badge(p, i === v.you)}
    ${isHost && i !== 0 ? `<button class="rm" data-kick="${esc(p.id)}" title="Remove">✕</button>` : ''}</div>`).join('');
  $('#hostControls').style.display = isHost ? '' : 'none';
  $('#waitMsg').style.display = isHost ? 'none' : '';
  $('#startBtn').disabled = v.players.length < 2;
  $('#startBtn').textContent = v.players.length < 2 ? 'Need at least 2 players' : 'Start Game';
  $('#addBotBtn').disabled = v.players.length >= MAX_PLAYERS;
}

function renderGame(v) {
  const me = v.you;
  const myTurn = v.phase === 'playing' && v.current === me;
  const n = v.players.length;

  // opponents in turn order after me
  const order = [];
  for (let k = 1; k < n; k++) order.push((me + k + n) % n);
  $('#opponents').innerHTML = order.map((i) => {
    const p = v.players[i];
    const minis = Array.from({ length: Math.min(p.count, 12) }, () => '<span class="mini"></span>').join('');
    const canCatch = v.phase === 'playing' && v.unoPending === i;
    return `<div class="opp ${v.current === i && v.phase === 'playing' ? 'active' : ''}">
      ${p.count === 1 && p.saidUno ? '<span class="uno-chip">PrathUno!</span>' : ''}
      <div class="who">${avatar(p.name, i)}<span class="nm">${esc(p.name)}</span></div>
      <div class="sub">${badge(p, false)}</div>
      <div class="minis">${minis}</div>
      <div class="count">${p.count} card${p.count === 1 ? '' : 's'}</div>
      ${canCatch ? '<button class="catch-btn" data-catch="1">Catch! (+2)</button>' : ''}
    </div>`;
  }).join('');

  // piles
  const deckEl = $('#deck');
  deckEl.classList.toggle('can', myTurn && !v.hasDrawn);
  $('#deckLabel').textContent = `Draw · ${v.deck} left`;
  $('#discard').innerHTML = cardHTML(v.top, 'big');
  $('#discard').style.setProperty('--cur', `var(--${v.color})`);
  $('#colorLabel').innerHTML = `<span class="color-dot" style="background:var(--${v.color})"></span>Color: ${cap(v.color)}`;
  $('#dirInd').classList.toggle('ccw', v.direction === -1);
  $('#dirInd').title = v.direction === 1 ? 'Clockwise' : 'Counter-clockwise';
  $('#lastAction').textContent = v.log.length ? v.log[v.log.length - 1] : '';

  // my hand
  const hand = sortHand(v.hand);
  const playable = new Set(v.playable);
  const newIds = new Set(hand.map((c) => c.id));
  const handEl = $('#hand');
  handEl.innerHTML = hand.map((c) => {
    let cls = '';
    if (myTurn) {
      const ok = playable.has(c.id) && (v.drawnId === null || v.drawnId === c.id);
      cls = ok ? 'playable' : 'dim';
    }
    if (App.lastHandIds.size && !App.lastHandIds.has(c.id)) cls += ' fresh';
    return cardHTML(c, cls);
  }).join('');
  App.lastHandIds = newIds;
  layoutHand();

  // status
  const st = $('#status');
  const myP = v.players[me];
  if (v.phase === 'over') { st.textContent = `${v.players[v.winner].name} wins!`; st.classList.remove('mine'); }
  else if (myTurn) {
    st.classList.add('mine');
    if (v.drawnId !== null) st.textContent = 'You drew a playable card. Play it or keep it.';
    else if (!hand.some((c) => playable.has(c.id))) st.textContent = 'No matching card. Click the deck to draw.';
    else if (hand.length === 2 && !myP.saidUno) st.textContent = 'Your turn. Press PrathUno! before your second-last card.';
    else st.textContent = 'Your turn. Play a highlighted card or draw.';
  } else {
    st.classList.remove('mine');
    const cp = v.players[v.current];
    st.textContent = `Waiting for ${cp.name}${cp.isBot ? ' (computer)' : ''}…`;
  }

  // side panel
  $('#meCard').className = 'me-card' + (myTurn ? ' active' : '');
  $('#meCard').innerHTML = `${avatar(myP.name, me)}<div><div class="nm">${esc(myP.name)}</div><div class="muted">${hand.length} cards · ${myP.wins} win${myP.wins === 1 ? '' : 's'}</div></div>`;
  $('#drawBtn').disabled = !(myTurn && !v.hasDrawn);
  $('#passBtn').disabled = !(myTurn && v.hasDrawn);
  const unoOk = v.phase === 'playing' && hand.length <= 2 && hand.length > 0 && !myP.saidUno;
  $('#unoBtn').disabled = !unoOk;
  $('#unoBtn').classList.toggle('pulse', unoOk && (v.unoPending === me || (myTurn && hand.length === 2)));

  const logEl = $('#log');
  logEl.innerHTML = v.log.map((l) => `<div>${esc(l)}</div>`).join('');
  logEl.scrollTop = logEl.scrollHeight;

  // modals
  if (v.phase === 'over') showOver(v); else $('#overModal').classList.add('hidden');
  if (App.mode === 'local' && App.cover && v.phase === 'playing') {
    $('#coverText').textContent = `Pass the laptop to ${App.cover}`;
    $('#coverModal').classList.remove('hidden');
  } else $('#coverModal').classList.add('hidden');
  if (!myTurn) { $('#colorModal').classList.add('hidden'); App.pendingWild = null; }
}

function layoutHand() {
  const handEl = $('#hand');
  const cards = handEl.querySelectorAll('.card');
  if (!cards.length) return;
  const cw = cards[0].offsetWidth;
  const avail = handEl.clientWidth - 40;
  const gap = 8;
  const total = cards.length * (cw + gap);
  let ml = gap;
  if (total > avail && cards.length > 1) ml = (avail - cw) / (cards.length - 1) - cw;
  cards.forEach((c, i) => { c.style.marginLeft = i === 0 ? '0' : ml + 'px'; });
}

function showOver(v) {
  const w = v.players[v.winner];
  $('#winnerText').textContent = v.winner === v.you ? 'You win!' : `${w.name} wins!`;
  const rows = v.players.map((p, i) => ({ ...p, i })).sort((a, b) => b.wins - a.wins);
  $('#scoreTable').innerHTML = '<tr><td class="muted">Player</td><td class="muted">Cards left</td><td class="muted">Wins</td></tr>' +
    rows.map((p) => `<tr class="${p.i === v.winner ? 'win' : ''}"><td>${esc(p.name)}${p.i === v.you ? ' (you)' : ''}</td><td>${p.count}</td><td>${p.wins}</td></tr>`).join('');
  const canRestart = App.mode !== 'client';
  $('#againBtn').style.display = canRestart ? '' : 'none';
  $('#againWait').style.display = canRestart ? 'none' : '';
  $('#overModal').classList.remove('hidden');
}

/* ---------- home: other players list ---------- */
function oppRow(name, human) {
  const row = document.createElement('div');
  row.className = 'opp-row';
  row.innerHTML = `<input maxlength="16" value="${esc(name)}" placeholder="Name"><button class="btn kind"></button><button class="btn ghost rm" title="Remove">✕</button>`;
  const kind = row.querySelector('.kind');
  const setKind = (h) => { row.dataset.human = h ? '1' : ''; kind.textContent = h ? '🧑 Human' : '🤖 Computer'; };
  setKind(human);
  kind.addEventListener('click', () => setKind(!row.dataset.human));
  row.querySelector('.rm').addEventListener('click', () => { row.remove(); updateOppControls(); });
  return row;
}
function updateOppControls() {
  const rows = document.querySelectorAll('#oppList .opp-row');
  $('#addOppBtn').disabled = rows.length >= MAX_PLAYERS - 1;
  rows.forEach((r) => { r.querySelector('.rm').disabled = rows.length <= 1; });
}
function readOpps() {
  return [...document.querySelectorAll('#oppList .opp-row')].map((r, i) => ({
    name: cleanName(r.querySelector('input').value) || (r.dataset.human ? `Player ${i + 2}` : BOT_NAMES[i]),
    human: !!r.dataset.human,
  }));
}
function addOpp() {
  const used = new Set(readOpps().map((o) => o.name));
  const name = BOT_NAMES.find((b) => !used.has(b)) || 'Bot';
  $('#oppList').appendChild(oppRow(name, false));
  updateOppControls();
}

/* ---------- event wiring ---------- */
function playCard(id) {
  const v = App.view; if (!v || v.current !== v.you || v.phase !== 'playing') return;
  const c = v.hand.find((x) => x.id === id); if (!c) return;
  if (!v.playable.includes(id) || (v.drawnId !== null && v.drawnId !== id)) return;
  if (c.color === 'wild') { App.pendingWild = id; $('#colorModal').classList.remove('hidden'); return; }
  send({ kind: 'play', cardId: id });
}

function init() {
  $('#nameInput').value = localStorage.getItem('prathuno-name') || '';
  bindSeg('#levelSeg'); bindSeg('#lobbyLevelSeg');
  for (let i = 0; i < 3; i++) $('#oppList').appendChild(oppRow(BOT_NAMES[i], false));
  updateOppControls();

  const room = new URLSearchParams(location.search).get('room');
  if (room) { $('#codeInput').value = room.toUpperCase().slice(0, 5); setHomeErr('Enter your name and click Join.'); }

  $('#addOppBtn').addEventListener('click', addOpp);
  $('#playLocalBtn').addEventListener('click', startLocal);
  $('#createRoomBtn').addEventListener('click', createRoom);
  $('#joinBtn').addEventListener('click', joinRoom);
  $('#codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
  $('#codeInput').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });

  // lobby
  $('#copyCodeBtn').addEventListener('click', () => { navigator.clipboard.writeText(App.code); toast('Room code copied'); });
  $('#copyLinkBtn').addEventListener('click', () => {
    navigator.clipboard.writeText(`${location.origin}${location.pathname}?room=${App.code}`); toast('Invite link copied');
  });
  $('#addBotBtn').addEventListener('click', () => {
    const g = App.game; if (!g || g.players.length >= MAX_PLAYERS) return;
    const used = new Set(g.players.map((p) => p.name));
    const name = BOT_NAMES.find((b) => !used.has(b)) || 'Bot';
    g.addPlayer({ id: 'bot-' + Date.now() + rand(1000), name, isBot: true, level: segValue('#lobbyLevelSeg') });
    g.emit();
  });
  $('#lobbyPlayers').addEventListener('click', (e) => {
    const id = e.target.dataset && e.target.dataset.kick; if (!id || App.mode !== 'host') return;
    const conn = App.conns.get(id);
    if (conn) { App.conns.delete(id); conn.send({ type: 'error', msg: 'The host removed you from the room.' }); setTimeout(() => conn.close(), 400); }
    App.game.removePlayer(id); App.game.emit();
  });
  $('#startBtn').addEventListener('click', () => { if (App.game && App.game.players.length >= 2) App.game.start(); });
  $('#lobbyLeaveBtn').addEventListener('click', leave);

  // game
  $('#hand').addEventListener('click', (e) => {
    const el = e.target.closest('.card'); if (el && el.classList.contains('playable')) playCard(Number(el.dataset.id));
  });
  $('#deck').addEventListener('click', () => { if ($('#deck').classList.contains('can')) send({ kind: 'draw' }); });
  $('#drawBtn').addEventListener('click', () => send({ kind: 'draw' }));
  $('#passBtn').addEventListener('click', () => send({ kind: 'pass' }));
  $('#unoBtn').addEventListener('click', () => send({ kind: 'uno' }));
  $('#opponents').addEventListener('click', (e) => { if (e.target.dataset.catch) send({ kind: 'catch' }); });
  document.querySelectorAll('#colorModal .colors button').forEach((b) => b.addEventListener('click', () => {
    const id = App.pendingWild; App.pendingWild = null;
    $('#colorModal').classList.add('hidden');
    if (id !== null) send({ kind: 'play', cardId: id, color: b.dataset.c });
  }));
  $('#colorCancel').addEventListener('click', () => { App.pendingWild = null; $('#colorModal').classList.add('hidden'); });
  $('#coverBtn').addEventListener('click', () => { App.cover = null; if (App.game) onGameChange(); });
  $('#againBtn').addEventListener('click', () => { if (App.game) { App.lastHandIds = new Set(); App.game.start(); } });
  const toMenu = () => {
    if (App.mode === 'local' || App.view?.phase === 'over' || confirm('Leave this game?')) leave();
  };
  $('#menuBtn').addEventListener('click', toMenu);
  $('#overMenuBtn').addEventListener('click', leave);
  window.addEventListener('resize', layoutHand);
  window.addEventListener('beforeunload', (e) => { if (App.mode === 'host' && App.conns.size) { e.preventDefault(); e.returnValue = ''; } });
}

init();
