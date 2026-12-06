'use strict';
/* =====================================================================
   PrathUno — a simple color-matching card game.
   The Game class is the single source of truth (rules engine). In online
   games it runs only on the host's laptop; everyone else sends actions to
   the host through a websocket relay and receives their own view back.
   Nothing ever plays on behalf of a human. Only computer players that
   someone deliberately added move on their own.
   ===================================================================== */

const COLORS = ['red', 'yellow', 'green', 'blue'];
const BOT_NAMES = ['Aria', 'Leo', 'Maya', 'Kabir', 'Zoe', 'Ishan', 'Nora', 'Vihaan'];
const MAX_PLAYERS = 6;
const DRAW_AMT = { draw2: 2, wild4: 4, wild6: 6, wild10: 10 };
const DEFAULT_RULES = { stack: false, big: false, hand: 7 };
// Public secure-websocket relays. The host listens on all of them; a joining friend tries all at once.
// shiftr.io runs on the normal web port 443, which gets through networks that block the other ports.
const BROKERS = [
  { url: 'wss://public.cloud.shiftr.io:443', opts: { username: 'public', password: 'public' } },
  { url: 'wss://test.mosquitto.org:8081/mqtt', opts: {} },
  { url: 'wss://broker.hivemq.com:8884/mqtt', opts: {} },
];
const PING_MS = 5000;     // a friend tells the host "still here" this often
const DEAD_MS = 16000;    // ...and is marked as disconnected after this much silence
const RESYNC_MS = 3000;   // host re-sends the table this often, so a lost message never freezes a screen
const topicBase = (code) => `prathuno/v2/${code}`;

const $ = (s) => document.querySelector(s);
const rand = (n) => { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; };
const chance = (p) => rand(10000) < p * 10000;
const pick = (a) => a[rand(a.length)];
const rid = () => Array.from({ length: 10 }, () => 'abcdefghijkmnpqrstuvwxyz23456789'[rand(32)]).join('');
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cleanName = (s) => String(s || '').replace(/[<>]/g, '').trim().slice(0, 16);

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = rand(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function buildDeck(rules) {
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
  if (rules.big) {
    for (let k = 0; k < 2; k++) {
      d.push({ id: id++, color: 'wild', value: 'wild6' });
      d.push({ id: id++, color: 'wild', value: 'wild10' });
    }
  }
  return shuffle(d);
}

const isNumber = (c) => /^\d$/.test(c.value);
function cardName(c) {
  const v = { skip: 'Skip', reverse: 'Reverse', draw2: '+2', wild: 'Wild', wild4: 'Wild +4', wild6: 'Wild +6', wild10: 'Wild +10' }[c.value] || c.value;
  return c.color === 'wild' ? v : `${cap(c.color)} ${v}`;
}
function normRules(r) {
  r = r || {};
  return { stack: !!r.stack, big: !!r.big, hand: [5, 7, 10].includes(Number(r.hand)) ? Number(r.hand) : 7 };
}

/* ============================ ENGINE ============================ */
class Game {
  constructor(onChange, rules) {
    this.onChange = onChange;
    this.rules = normRules(rules);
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
  addPlayer(p) { this.players.push({ hand: [], saidUno: false, isBot: false, level: 'medium', away: false, ...p }); }
  idx(id) { return this.players.findIndex((p) => p.id === id); }
  top() { return this.discard[this.discard.length - 1]; }
  canPlay(c) {
    if (this.penalty > 0) {
      const amt = DRAW_AMT[c.value];
      return this.rules.stack && !!amt && amt >= (DRAW_AMT[this.top().value] || 0);
    }
    return c.color === 'wild' || c.color === this.color || c.value === this.top().value;
  }
  next(from, steps = 1) {
    const n = this.players.length;
    return (((from + this.direction * steps) % n) + n) % n;
  }
  clearTimers() { this.timers.forEach(clearTimeout); this.timers = []; this.botKey = null; }

  start() {
    this.clearTimers();
    this.deck = buildDeck(this.rules);
    this.discard = [];
    for (const p of this.players) { p.hand = []; p.saidUno = false; }
    for (let r = 0; r < this.rules.hand; r++) for (const p of this.players) p.hand.push(this.deck.pop());
    let first;
    for (;;) { first = this.deck.pop(); if (isNumber(first)) break; this.deck.unshift(first); }
    this.discard.push(first);
    this.color = first.color;
    this.direction = 1;
    this.current = rand(this.players.length);
    this.hasDrawn = false;
    this.drawnId = null;
    this.penalty = 0;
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
      if (this.hasDrawn && card.id !== this.drawnId) return;   // after drawing, only the drawn card may be played
      if (!this.canPlay(card)) return;
      if (card.color === 'wild' && !COLORS.includes(a.color)) return;

      this.closeUnoWindow(pi);
      p.hand.splice(ci, 1);
      this.discard.push(card);
      this.color = card.color === 'wild' ? a.color : card.color;
      this.addLog(`${p.name} played ${cardName(card)}${card.color === 'wild' ? ` → ${cap(a.color)}` : ''}.`);

      if (!p.hand.length) {
        // a final draw card still has to be picked up by the next player
        if (DRAW_AMT[card.value]) {
          const v = this.next(pi);
          this.drawCards(v, this.penalty + DRAW_AMT[card.value]);
          this.penalty = 0;
        }
        this.finish(pi);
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
      } else if (DRAW_AMT[card.value]) {
        this.penalty += DRAW_AMT[card.value];
        const v = this.players[this.next(pi)];
        this.addLog(this.rules.stack
          ? `${v.name} must take ${this.penalty} cards or stack a draw card.`
          : `${v.name} must take ${this.penalty} cards.`);
      }
      this.advance(steps);
      return;
    }

    if (a.kind === 'draw') {
      this.closeUnoWindow(pi);
      if (this.penalty > 0) {
        const k = this.penalty;
        this.penalty = 0;
        this.drawCards(pi, k);
        this.addLog(`${p.name} picked up ${k} cards and loses the turn.`);
        this.advance(1);
        return;
      }
      if (this.hasDrawn) return;
      const [c] = this.drawCards(pi, 1);
      this.hasDrawn = true;
      this.drawnId = c && this.canPlay(c) ? c.id : null;
      this.addLog(`${p.name} drew a card.`);
      this.emit();
      return;
    }

    if (a.kind === 'pass') {
      if (!this.hasDrawn || this.penalty > 0) return;
      this.addLog(`${p.name} passed.`);
      this.advance(1);
    }
  }

  finish(pi) {
    const p = this.players[pi];
    this.phase = 'over';
    this.winner = pi;
    this.wins[p.id] = (this.wins[p.id] || 0) + 1;
    this.addLog(`🏆 ${p.name} wins the game!`);
    this.clearTimers();
    if (this.onChange) this.onChange();
  }

  // host removes a player (lobby, or someone who left mid-game)
  removePlayer(id) {
    const i = this.idx(id);
    if (i < 0) return;
    const p = this.players[i];
    if (this.phase !== 'playing') {
      this.players.splice(i, 1);
      if (this.winner !== null && this.winner !== undefined) {
        if (this.winner === i) this.winner = null; else if (this.winner > i) this.winner--;
      }
      return;
    }
    this.deck.unshift(...p.hand);
    const wasCurrent = i === this.current;
    const keepId = wasCurrent ? this.players[this.next(i)].id : this.players[this.current].id;
    this.players.splice(i, 1);
    this.addLog(`${p.name} was removed from the game.`);
    this.unoPending = null;
    if (this.players.length < 2) { this.finish(0); return; }
    this.current = this.idx(keepId);
    if (wasCurrent) { this.hasDrawn = false; this.drawnId = null; this.penalty = 0; }
    this.turnId++;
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
    const playable = p.hand.filter((c) => this.canPlay(c));

    if (this.penalty > 0) {
      if (playable.length && (L !== 'easy' || chance(0.5))) {
        const card = L === 'hard' ? playable.sort((a, b) => DRAW_AMT[a.value] - DRAW_AMT[b.value])[0] : pick(playable);
        this.botPlay(pi, card);
      } else this.handle(p.id, { kind: 'draw' });
      return;
    }
    if (this.hasDrawn) {
      const c = p.hand.find((x) => x.id === this.drawnId);
      if (c && (L !== 'easy' || chance(0.6))) this.botPlay(pi, c);
      else this.handle(p.id, { kind: 'pass' });
      return;
    }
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
        case 'wild4': case 'wild6': case 'wild10': s = nextCount <= 2 ? 120 + DRAW_AMT[c.value] : -60 + DRAW_AMT[c.value]; break;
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
      rules: this.rules,
      players: this.players.map((p) => ({
        name: p.name, isBot: p.isBot, level: p.level, count: p.hand.length,
        saidUno: p.saidUno, wins: this.wins[p.id] || 0, away: !!p.away, id: p.id,
      })),
    };
    if (this.phase === 'lobby') return v;
    const hand = me >= 0 ? this.players[me].hand : [];
    Object.assign(v, {
      hand,
      playable: hand.filter((c) => this.canPlay(c)).map((c) => c.id),
      top: this.top(), color: this.color, current: this.current, direction: this.direction,
      hasDrawn: this.hasDrawn, drawnId: this.drawnId, penalty: this.penalty, unoPending: this.unoPending,
      winner: this.winner, log: this.log.slice(-40), deck: this.deck.length,
    });
    return v;
  }
}

/* ============================ NETWORK ============================ */
const App = {
  mode: null,        // 'local' | 'host' | 'client'
  game: null,
  client: null,      // websocket relay connection
  base: null,
  cid: null,
  code: null,
  myId: null,
  localHumans: [],
  cover: null,
  view: null,
  pendingWild: null,
  lastHandIds: new Set(),
  busy: false,
  hostClients: [],   // host: one connection per relay
  routes: new Map(), // host: friend id -> relay connection they use
  seq: 0,            // host: version of the table; client: newest version seen
  resyncTimer: null,
  pingTimer: null,
  lastSeen: new Map(), // host: friend id -> last time we heard from them
};

const parse = (b) => { try { return JSON.parse(b.toString()); } catch (e) { return null; } };

function connectBroker(broker, will) {
  return new Promise((resolve, reject) => {
    const c = mqtt.connect(broker.url, {
      ...broker.opts,
      clientId: 'pu_' + rid(), clean: true, connectTimeout: 6000, reconnectPeriod: 0, keepalive: 45,
      // worker timers keep the connection alive even when the tab is in the background
      timerVariant: typeof Worker !== 'undefined' ? 'auto' : 'native',
      ...(will ? { will: { ...will, payload: JSON.stringify(will.payload), qos: 1, retain: false } } : {}),
    });
    const t = setTimeout(() => { c.end(true); reject(new Error('timeout')); }, 7000);
    c.once('connect', () => { clearTimeout(t); c.options.reconnectPeriod = 2000; resolve(c); });
    c.once('error', (e) => { clearTimeout(t); c.end(true); reject(e); });
  });
}

function publish(topic, msg, via = App.client) {
  if (via) via.publish(topic, JSON.stringify(msg), { qos: 1 });
}
// host: answer each friend on the relay their messages came in on
function sendToClient(cid, msg) {
  const via = App.routes.get(cid) || App.hostClients[0];
  publish(`${App.base}/c/${cid}`, msg, via);
}
function closeRelay(c) {
  try { c.options.reconnectPeriod = 0; c.end(false); } catch (e) { /* ignore */ }
}

function send(action) {
  if (App.mode === 'client') publish(`${App.base}/host`, { type: 'action', from: App.cid, action });
  else if (App.game) App.game.handle(App.myId, action);
}

function broadcast() {
  const g = App.game; if (!g || App.mode !== 'host') return;
  for (const p of g.players) if (!p.isBot && p.id !== 'host') sendToClient(p.id, { type: 'state', seq: App.seq, view: g.viewFor(p.id) });
}

function onGameChange() {
  const g = App.game; if (!g) return;
  if (App.mode === 'host') { App.seq++; broadcast(); }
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
  try {
    if (App.mode === 'host') for (const c of App.hostClients) { publish(`${App.base}/all`, { type: 'hostgone', final: true }, c); closeRelay(c); }
    if (App.mode === 'client' && App.client) { publish(`${App.base}/host`, { type: 'bye', from: App.cid }); closeRelay(App.client); }
  } catch (e) { /* ignore */ }
  App.hostClients = [];
  App.routes = new Map();
  App.mode = null;
  clearInterval(App.resyncTimer);
  clearInterval(App.pingTimer);
  App.resyncTimer = null;
  App.pingTimer = null;
  App.lastSeen = new Map();
  App.seq = 0;
  if (App.game) App.game.clearTimers();
  App.game = null;
  App.client = null;
  App.cover = null;
  App.view = null;
  App.lastHandIds = new Set();
  hideModals();
  show('home');
}

function relayReady() {
  if (typeof mqtt === 'undefined') { setHomeErr('Online play could not load. Refresh the page.'); return false; }
  if (App.busy) return false;
  return true;
}
function setBusy(b) {
  App.busy = b;
  ['#createRoomBtn', '#joinBtn', '#playLocalBtn'].forEach((s) => { $(s).disabled = b; });
}

async function createRoom() {
  const name = getName(); if (!name || !relayReady()) return;
  setBusy(true);
  setHomeErr('Creating room…');
  const code = genCode(); const base = topicBase(code);
  // Listen on every relay at once, so friends can reach the room through whichever one works for them.
  const results = await Promise.allSettled(BROKERS.map((b) =>
    connectBroker(b, { topic: `${base}/all`, payload: { type: 'hostgone' } })));
  const clients = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  setBusy(false);
  if (!clients.length) { setHomeErr('Could not reach the game server. Check your internet and try again.'); return; }
  App.mode = 'host'; App.hostClients = clients; App.routes = new Map();
  App.code = code; App.base = base; App.myId = 'host'; App.seq = 0;
  App.lastSeen = new Map();
  App.resyncTimer = setInterval(() => { checkAlive(); broadcast(); }, RESYNC_MS);
  App.game = new Game(onGameChange, loadRules());
  App.game.addPlayer({ id: 'host', name });
  for (const client of clients) {
    client.subscribe(`${base}/host`, { qos: 1 });
    client.on('message', (t, b) => { if (App.hostClients.includes(client)) hostMessage(parse(b), client); });
    client.on('connect', () => { if (App.hostClients.includes(client)) App.game.emit(); });
  }
  setHomeErr('');
  App.game.emit();
}

// A friend counts as gone after this long without any message (they send one every 5s).
function checkAlive() {
  const g = App.game; if (!g || App.mode !== 'host') return;
  const now = Date.now(); let changed = false;
  for (const p of [...g.players]) {
    if (p.isBot || p.id === 'host' || p.away) continue;
    if (now - (App.lastSeen.get(p.id) || now) < DEAD_MS) continue;
    playerGone(p); changed = true;
  }
  if (changed) g.emit();
}
function playerGone(p) {
  const g = App.game;
  if (g.phase === 'lobby') { g.removePlayer(p.id); toast(`${p.name} left`); }
  else if (!p.away) { p.away = true; g.addLog(`${p.name} disconnected. Waiting for them to come back.`); }
}

function hostMessage(m, via) {
  const g = App.game;
  if (!g || !m || typeof m.from !== 'string') return;
  if (m.type === 'bye') {
    const p = g.players.find((x) => x.id === m.from);
    if (p && via === App.routes.get(m.from)) { playerGone(p); g.emit(); }
    return;
  }
  App.routes.set(m.from, via);
  App.lastSeen.set(m.from, Date.now());
  if (m.type === 'hello') {
    const name = cleanName(m.name) || 'Player';
    let p = g.players.find((x) => x.id === m.from);
    if (p) {
      if (p.away) { p.away = false; g.addLog(`${p.name} is back.`); g.emit(); }
      else sendToClient(p.id, { type: 'state', seq: App.seq, view: g.viewFor(p.id) });
      return;
    }
    if (g.phase === 'lobby') {
      if (g.players.length >= MAX_PLAYERS) { sendToClient(m.from, { type: 'error', msg: 'Room is full (6 players max).' }); return; }
      g.addPlayer({ id: m.from, name });
      toast(`${name} joined`);
      g.emit();
      return;
    }
    p = g.players.find((x) => x.away && x.name.toLowerCase() === name.toLowerCase());
    if (p) {
      g.wins[m.from] = g.wins[p.id] || 0;
      p.id = m.from; p.away = false;
      g.addLog(`${p.name} is back.`);
      g.emit();
      return;
    }
    sendToClient(m.from, { type: 'error', msg: 'That game has already started. Ask the host to finish it, then join.' });
    return;
  }
  if (m.type === 'action') g.handle(m.from, m.action);
}

function waitFirstMessage(client, ms) {
  return new Promise((resolve) => {
    const onMsg = (t, b) => {
      const m = parse(b);
      if (m && (m.type === 'state' || m.type === 'error')) { done(m); }
    };
    const done = (m) => { clearTimeout(timer); client.removeListener('message', onMsg); resolve(m); };
    const timer = setTimeout(() => done(null), ms);
    client.on('message', onMsg);
  });
}

async function joinRoom() {
  const name = getName(); if (!name || !relayReady()) return;
  const code = $('#codeInput').value.trim().toUpperCase();
  if (code.length !== 5) { setHomeErr('Enter the 5-letter room code.'); return; }
  setBusy(true);
  setHomeErr('Connecting…');
  const base = topicBase(code);
  const cid = 'c' + rid();
  const hello = { type: 'hello', from: cid, name };
  let reached = 0;
  // Try every relay at the same time and use the first one the host answers on.
  const attempts = BROKERS.map(async (b) => {
    const client = await connectBroker(b, null);
    reached++;
    const first = waitFirstMessage(client, 8000);
    client.subscribe([`${base}/c/${cid}`, `${base}/all`], { qos: 1 }, () => {
      client.publish(`${base}/host`, JSON.stringify(hello), { qos: 1 });
    });
    const m = await first;
    if (!m) { closeRelay(client); throw new Error('no room'); }
    return { client, m };
  });
  let win = null;
  try { win = await Promise.any(attempts); } catch (e) { win = null; }
  // close the relays we are not using (gracefully, so the host doesn't see a "left" message)
  attempts.forEach((p) => p.then((r) => { if (!win || r.client !== win.client) closeRelay(r.client); }).catch(() => {}));
  setBusy(false);
  if (!win) {
    setHomeErr(reached ? `Room ${code} not found. Check the code, and make sure the host still has the room open.`
      : 'Could not reach the game servers. Your network may be blocking them: try a different Wi-Fi or a phone hotspot.');
    return;
  }
  const { client, m } = win;
  if (m.type === 'error') { closeRelay(client); setHomeErr(m.msg); return; }
  App.mode = 'client'; App.client = client; App.base = base; App.cid = cid; App.code = code; App.seq = m.seq || 0;
  client.on('message', (t, b) => { if (App.client === client) clientMessage(parse(b)); });
  client.on('connect', () => { if (App.client === client) { toast('Reconnected'); client.publish(`${base}/host`, JSON.stringify(hello), { qos: 1 }); } });
  client.on('offline', () => { if (App.client === client) toast('Connection lost. Reconnecting…'); });
  client.publish(`${base}/host`, JSON.stringify(hello), { qos: 1 });   // tell the host which relay we kept
  App.pingTimer = setInterval(() => { if (client.connected) client.publish(`${base}/host`, JSON.stringify(hello), { qos: 0 }); }, PING_MS);
  setHomeErr('');
  render(m.view);
}

function clientMessage(m) {
  if (!m || App.mode !== 'client') return;
  if (m.type === 'state') {
    App.lastStateAt = Date.now();
    if ((m.seq || 0) < App.seq) return;               // an older update arrived late: ignore it
    const same = m.seq === App.seq && App.view && App.view.phase === m.view.phase;
    App.seq = m.seq || 0;
    if (!same) render(m.view);                         // periodic re-send of the same table: nothing to redraw
  } else if (m.type === 'error') { leave(); setHomeErr(m.msg); }
  else if (m.type === 'hostgone' && m.final) { leave(); setHomeErr('The host closed the room.'); }
  else if (m.type === 'hostgone') {
    // could be a short network blip on the host's side: wait before giving up
    const at = Date.now();
    toast('Lost contact with the host. Waiting for them…');
    setTimeout(() => {
      if (App.mode === 'client' && App.lastStateAt < at) { leave(); setHomeErr('The host closed the room or lost connection.'); }
    }, 45000);
  }
}

function startLocal() {
  const name = getName(); if (!name || App.busy) return;
  const opps = readOpps();
  if (!opps.length) { setHomeErr('Add at least one other player.'); return; }
  const level = segValue('#levelSeg');
  App.mode = 'local';
  App.game = new Game(onGameChange, loadRules());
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
  clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), 2400);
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
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* fall back */ }
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.focus(); ta.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
  ta.remove();
  return ok;
}
const inviteUrl = () => `${location.origin}${location.pathname}?room=${App.code}`;

/* ---------- rules ---------- */
function loadRules() {
  try { return normRules(JSON.parse(localStorage.getItem('prathuno-rules'))); } catch (e) { return { ...DEFAULT_RULES }; }
}
function saveRules(r) { localStorage.setItem('prathuno-rules', JSON.stringify(normRules(r))); }

function renderRules(el, rules, editable, onChange) {
  const dis = editable ? '' : 'disabled';
  el.innerHTML = `<div class="rules-opts">
    <label class="chk ${editable ? '' : 'ro'}"><input type="checkbox" data-r="stack" ${rules.stack ? 'checked' : ''} ${dis}>
      <span><b>Stacking</b>: answer a +2 with a +2, a +4 with a +4, and keep adding (+2, +4 … +10 and more). The player who can't stack picks them all up.</span></label>
    <label class="chk ${editable ? '' : 'ro'}"><input type="checkbox" data-r="big" ${rules.big ? 'checked' : ''} ${dis}>
      <span><b>Big draw cards</b>: add Wild +6 and Wild +10 cards to the deck.</span></label>
    <div class="hand-opt"><span>Starting cards</span><div class="seg">${[5, 7, 10].map((n) =>
      `<button data-h="${n}" class="${rules.hand === n ? 'on' : ''}" ${dis}>${n}</button>`).join('')}</div></div>
  </div>`;
  if (!editable) return;
  el.querySelectorAll('input[data-r]').forEach((i) => i.addEventListener('change', () => onChange({ ...rules, [i.dataset.r]: i.checked })));
  el.querySelectorAll('button[data-h]').forEach((b) => b.addEventListener('click', () => onChange({ ...rules, hand: Number(b.dataset.h) })));
}
function renderHomeRules() {
  renderRules($('#homeRules'), loadRules(), true, (r) => { saveRules(r); renderHomeRules(); });
}

const AV_COLORS = ['#e5484d', '#3b82f6', '#2fa36b', '#d99a00', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316'];
function avatar(name, i) {
  return `<span class="avatar" style="background:${AV_COLORS[i % AV_COLORS.length]}">${esc((name[0] || '?').toUpperCase())}</span>`;
}
function badge(p, isYou) {
  if (isYou) return '<span class="badge you">You</span>';
  if (p.away) return '<span class="badge hard">Disconnected</span>';
  if (p.isBot) return `<span class="badge ${p.level}">Computer · ${cap(p.level)}</span>`;
  return '<span class="badge">Player</span>';
}

function cardHTML(c, extra = '') {
  if (c.color === 'wild') {
    const lbl = DRAW_AMT[c.value] ? '+' + DRAW_AMT[c.value] : '';
    const corner = lbl || 'W';
    return `<div class="card wild ${extra}" data-id="${c.id}"><span class="wheel">${lbl}</span>` +
      `<span class="corner tl">${corner}</span><span class="corner br">${corner}</span></div>`;
  }
  const sym = { skip: '⊘', reverse: '⇄', draw2: '+2' }[c.value] || c.value;
  return `<div class="card c-${c.color} ${extra}" data-id="${c.id}"><span class="corner tl">${sym}</span><span class="mid">${sym}</span><span class="corner br">${sym}</span></div>`;
}

const COLOR_ORDER = { red: 0, yellow: 1, green: 2, blue: 3, wild: 4 };
const VALUE_ORDER = (v) => (/^\d$/.test(v) ? Number(v) : { skip: 10, reverse: 11, draw2: 12, wild: 13, wild4: 14, wild6: 15, wild10: 16 }[v]);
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
  $('#inviteLink').value = inviteUrl();
  $('#lobbyCount').textContent = `(${v.players.length}/${MAX_PLAYERS})`;
  $('#lobbyPlayers').innerHTML = v.players.map((p, i) => `
    <div class="lp">${avatar(p.name, i)}<span class="nm">${esc(p.name)}${i === 0 ? ' <span class="badge">Host</span>' : ''}</span>
    ${badge(p, i === v.you)}
    ${isHost && i !== 0 ? `<button class="rm" data-kick="${esc(p.id)}" title="Remove">✕</button>` : ''}</div>`).join('');
  $('#hostControls').style.display = isHost ? '' : 'none';
  $('#waitMsg').style.display = isHost ? 'none' : '';
  $('#startBtn').disabled = v.players.length < 2;
  $('#startBtn').textContent = v.players.length < 2 ? 'Waiting for players to join…' : 'Start Game';
  $('#addBotBtn').disabled = v.players.length >= MAX_PLAYERS;
  renderRules($('#lobbyRules'), v.rules, isHost, (r) => {
    if (!App.game) return;
    App.game.rules = normRules(r); saveRules(r); renderHomeRules(); App.game.emit();
  });
}

function renderGame(v) {
  const me = v.you;
  const myTurn = v.phase === 'playing' && v.current === me;
  const n = v.players.length;
  const isHost = App.mode === 'host';

  // opponents in turn order after me
  const order = [];
  for (let k = 1; k < n; k++) order.push((me + k + n) % n);
  $('#opponents').innerHTML = order.map((i) => {
    const p = v.players[i];
    const minis = Array.from({ length: Math.min(p.count, 12) }, () => '<span class="mini"></span>').join('');
    const canCatch = v.phase === 'playing' && v.unoPending === i;
    return `<div class="opp ${v.current === i && v.phase === 'playing' ? 'active' : ''} ${p.away ? 'away' : ''}">
      ${p.count === 1 && p.saidUno ? '<span class="uno-chip">PrathUno!</span>' : ''}
      <div class="who">${avatar(p.name, i)}<span class="nm">${esc(p.name)}</span></div>
      <div class="sub">${badge(p, false)}</div>
      <div class="minis">${minis}</div>
      <div class="count">${p.count} card${p.count === 1 ? '' : 's'}</div>
      ${canCatch ? '<button class="catch-btn" data-catch="1">Catch! (+2)</button>' : ''}
      ${isHost && p.away ? `<button class="kick-btn" data-remove="${esc(p.id)}">Remove from game</button>` : ''}
    </div>`;
  }).join('');

  // piles
  const canDraw = myTurn && (v.penalty > 0 || !v.hasDrawn);
  $('#deck').classList.toggle('can', canDraw);
  $('#deckLabel').textContent = `Draw · ${v.deck} left`;
  $('#discard').innerHTML = cardHTML(v.top, 'big');
  $('#discard').style.setProperty('--cur', `var(--${v.color})`);
  $('#colorLabel').innerHTML = `<span class="color-dot" style="background:var(--${v.color})"></span>Color: ${cap(v.color)}`;
  $('#penalty').classList.toggle('hidden', !(v.penalty > 0));
  $('#penalty').textContent = '+' + v.penalty;
  $('#dirInd').classList.toggle('ccw', v.direction === -1);
  $('#dirInd').title = v.direction === 1 ? 'Clockwise' : 'Counter-clockwise';
  $('#lastAction').textContent = v.log.length ? v.log[v.log.length - 1] : '';

  // my hand
  const hand = sortHand(v.hand);
  const playable = new Set(v.playable);
  const canUse = (c) => playable.has(c.id) && (!v.hasDrawn || v.drawnId === c.id);
  const handEl = $('#hand');
  handEl.innerHTML = hand.map((c) => {
    let cls = myTurn ? (canUse(c) ? 'playable' : 'dim') : '';
    if (App.lastHandIds.size && !App.lastHandIds.has(c.id)) cls += ' fresh';
    return cardHTML(c, cls);
  }).join('');
  App.lastHandIds = new Set(hand.map((c) => c.id));
  layoutHand();

  // status
  const st = $('#status');
  const myP = v.players[me];
  const anyPlay = hand.some(canUse);
  if (v.phase === 'over') { st.textContent = v.winner !== null ? `${v.players[v.winner].name} wins!` : 'Game over'; st.classList.remove('mine'); }
  else if (myTurn) {
    st.classList.add('mine');
    if (v.penalty > 0) st.textContent = anyPlay ? `+${v.penalty} on you! Stack a draw card or take ${v.penalty}.` : `+${v.penalty} on you! Click the deck to pick up ${v.penalty} cards.`;
    else if (v.hasDrawn) st.textContent = anyPlay ? 'You can play the card you drew, or Pass.' : "The card you drew doesn't match. Click Pass.";
    else if (!anyPlay) st.textContent = 'No matching card. Click the deck to draw.';
    else if (hand.length === 2 && !myP.saidUno) st.textContent = 'Your turn. Press PrathUno! before your second-last card.';
    else st.textContent = 'Your turn. Play a highlighted card or draw.';
  } else {
    st.classList.remove('mine');
    const cp = v.players[v.current];
    st.textContent = cp.away ? `${cp.name} disconnected. Waiting for them to come back…` : `Waiting for ${cp.name}${cp.isBot ? ' (computer)' : ''}…`;
  }

  // side panel
  $('#meCard').className = 'me-card' + (myTurn ? ' active' : '');
  $('#meCard').innerHTML = `${avatar(myP.name, me)}<div><div class="nm">${esc(myP.name)}</div><div class="muted">${hand.length} cards · ${myP.wins} win${myP.wins === 1 ? '' : 's'}</div></div>`;
  $('#drawBtn').disabled = !canDraw;
  $('#drawBtn').textContent = myTurn && v.penalty > 0 ? `Take ${v.penalty} cards` : 'Draw card';
  $('#passBtn').disabled = !(myTurn && v.hasDrawn && !(v.penalty > 0));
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
  let ml = gap;
  if (cards.length * (cw + gap) > avail && cards.length > 1) ml = (avail - cw) / (cards.length - 1) - cw;
  cards.forEach((c, i) => { c.style.marginLeft = i === 0 ? '0' : ml + 'px'; });
}

function showOver(v) {
  const w = v.winner !== null ? v.players[v.winner] : null;
  $('#winnerText').textContent = !w ? 'Game over' : v.winner === v.you ? 'You win!' : `${w.name} wins!`;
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
  if (!v.playable.includes(id) || (v.hasDrawn && v.drawnId !== id)) return;
  if (c.color === 'wild') { App.pendingWild = id; $('#colorModal').classList.remove('hidden'); return; }
  send({ kind: 'play', cardId: id });
}

function init() {
  $('#nameInput').value = localStorage.getItem('prathuno-name') || '';
  bindSeg('#levelSeg'); bindSeg('#lobbyLevelSeg');
  for (let i = 0; i < 3; i++) $('#oppList').appendChild(oppRow(BOT_NAMES[i], false));
  updateOppControls();
  renderHomeRules();

  $('#addOppBtn').addEventListener('click', addOpp);
  $('#playLocalBtn').addEventListener('click', startLocal);
  $('#createRoomBtn').addEventListener('click', createRoom);
  $('#joinBtn').addEventListener('click', joinRoom);
  $('#codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
  $('#codeInput').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
  $('#nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && $('#codeInput').value.length === 5) joinRoom(); });

  // lobby
  $('#copyCodeBtn').addEventListener('click', async () => {
    toast((await copyText(App.code)) ? 'Room code copied' : `Room code: ${App.code}`);
  });
  $('#copyLinkBtn').addEventListener('click', async () => {
    const ok = await copyText(inviteUrl());
    if (!ok) { $('#inviteLink').focus(); $('#inviteLink').select(); }
    toast(ok ? 'Invite link copied. Paste it to your friends.' : 'Press Ctrl+C to copy the selected link');
  });
  $('#inviteLink').addEventListener('focus', (e) => e.target.select());
  $('#addBotBtn').addEventListener('click', () => {
    const g = App.game; if (!g || g.players.length >= MAX_PLAYERS) return;
    const used = new Set(g.players.map((p) => p.name));
    const name = BOT_NAMES.find((b) => !used.has(b)) || 'Bot';
    g.addPlayer({ id: 'bot-' + rid(), name, isBot: true, level: segValue('#lobbyLevelSeg') });
    g.emit();
  });
  $('#lobbyPlayers').addEventListener('click', (e) => {
    const id = e.target.dataset && e.target.dataset.kick; if (!id || App.mode !== 'host') return;
    if (!id.startsWith('bot-')) sendToClient(id, { type: 'error', msg: 'The host removed you from the room.' });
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
  $('#opponents').addEventListener('click', (e) => {
    if (e.target.dataset.catch) send({ kind: 'catch' });
    const rm = e.target.dataset.remove;
    if (rm && App.mode === 'host' && App.game && confirm('Remove this player from the game? Their cards go back into the deck.')) {
      App.game.removePlayer(rm); App.game.emit();
    }
  });
  document.querySelectorAll('#colorModal .colors button').forEach((b) => b.addEventListener('click', () => {
    const id = App.pendingWild; App.pendingWild = null;
    $('#colorModal').classList.add('hidden');
    if (id !== null) send({ kind: 'play', cardId: id, color: b.dataset.c });
  }));
  $('#colorCancel').addEventListener('click', () => { App.pendingWild = null; $('#colorModal').classList.add('hidden'); });
  $('#coverBtn').addEventListener('click', () => { App.cover = null; if (App.game) onGameChange(); });
  $('#againBtn').addEventListener('click', () => { if (App.game) { App.lastHandIds = new Set(); App.game.start(); } });
  const toMenu = () => {
    if (App.mode === 'local' || (App.view && App.view.phase === 'over') || confirm('Leave this game?')) leave();
  };
  $('#menuBtn').addEventListener('click', toMenu);
  $('#overMenuBtn').addEventListener('click', leave);
  window.addEventListener('resize', layoutHand);
  window.addEventListener('beforeunload', (e) => {
    if (App.mode === 'host' && App.game && App.game.players.some((p) => !p.isBot && p.id !== 'host')) { e.preventDefault(); e.returnValue = ''; }
  });
  window.addEventListener('pagehide', () => {
    if (App.mode === 'client') publish(`${App.base}/host`, { type: 'bye', from: App.cid });
    if (App.mode === 'host') for (const c of App.hostClients) publish(`${App.base}/all`, { type: 'hostgone', final: true }, c);
  });

  // invite link: ?room=CODE
  const room = new URLSearchParams(location.search).get('room');
  if (room) {
    $('#codeInput').value = room.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
    history.replaceState(null, '', location.pathname);
    if (cleanName($('#nameInput').value)) joinRoom();
    else { setHomeErr('Enter your name, then click Join.'); $('#nameInput').focus(); }
  }
}

init();
