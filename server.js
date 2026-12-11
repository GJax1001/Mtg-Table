'use strict';
/*
 * The Table — server
 * Runs any number of matches at once, each with its own join code. For each match it holds
 * the one true game state, shuffles decks, keeps hands and libraries hidden, and sends every
 * player their own view after each action. Works on your own computer or on a host like Render.
 */
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { AsyncLocalStorage } = require('async_hooks');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const SAVE_FILE = path.join(DATA_DIR, 'matches.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

const UA = 'LocalMTGTable/0.1 (hobby project)';
const SCRY = 'https://api.scryfall.com';
const ZONES = ['library', 'hand', 'graveyard', 'exile', 'command'];
const COLORS = ['#e3a83b', '#4bb4de', '#e0605a', '#7cc96a', '#b384e0', '#ea86b6', '#4fd1bd', '#f09550'];
const START_LIFE = 40;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp01 = v => Math.max(0, Math.min(1, Number(v) || 0));
const clampInt = (v, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : lo; };

// ---------------------------------------------------------------- state
function blankGame() {
  return { stage: 'lobby', players: {}, order: [], cards: {}, zones: {}, turn: { playerId: null, number: 0 },
    log: [], logRev: 0, chat: [], chatRev: 0, nextId: 1, nextLog: 1, nextChat: 1, nextZ: 1 };
}
const emptyZones = () => ({ library: [], hand: [], graveyard: [], exile: [], command: [] });

// Every match ("room") is its own game object. `game` always means the match currently being
// worked on: AsyncLocalStorage keeps track of it, even across awaits, so two matches never mix.
const rooms = new Map();
const als = new AsyncLocalStorage();
const game = new Proxy({}, {
  get: (_, k) => { const r = als.getStore(); if (!r) throw new Error('No match in context'); return r[k]; },
  set: (_, k, v) => { als.getStore()[k] = v; return true; },
});
const inRoom = (room, fn) => als.run(room, fn);

// Shared by every match: card data and the deck library.
const CATALOG = {};
const NAME_INDEX = {};

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I/L
function newCode() {
  let code;
  do { code = Array.from({ length: 5 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join(''); } while (rooms.has(code));
  return code;
}
function createRoom() {
  const room = Object.assign(blankGame(), { code: newCode(), hostPid: null, created: Date.now(), lastActive: Date.now() });
  rooms.set(room.code, room);
  return room;
}
// The match creator hosts. If they're away, the next connected player in seat order stands in.
function effectiveHost(room) {
  if (!room.players[room.hostPid]) room.hostPid = room.order.find(p => room.players[p] && room.players[p].connected) || room.order[0] || null;
  const h = room.players[room.hostPid];
  if (h && h.connected) return room.hostPid;
  return room.order.find(p => room.players[p] && room.players[p].connected) || room.hostPid;
}

try {
  if (fs.existsSync(SAVE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8'));
    for (const r of saved.rooms || []) {
      const room = Object.assign(blankGame(), r);
      for (const p of Object.values(room.players)) p.connected = false;
      rooms.set(room.code, room);
    }
    Object.assign(CATALOG, saved.catalog || {});
    Object.assign(NAME_INDEX, saved.nameIndex || {});
  }
} catch (e) { console.warn('Could not read saved matches, starting fresh:', e.message); }

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const data = JSON.stringify({ rooms: [...rooms.values()], catalog: CATALOG, nameIndex: NAME_INDEX });
    fs.writeFile(SAVE_FILE, data, err => { if (err) console.warn('Save failed:', err.message); });
  }, 1000);
}
// Forget matches nobody has touched for 6 hours.
setInterval(() => {
  const cutoff = Date.now() - 6 * 3600e3;
  for (const [code, room] of rooms) {
    const anyone = Object.values(room.players).some(p => p.connected);
    if (!anyone && room.lastActive < cutoff) { rooms.delete(code); undoMap.delete(code); }
  }
}, 15 * 60e3).unref();
let catalogDirty = false;

// ---------------------------------------------------------------- card data (Scryfall)
async function scryCollection(identifiers) {
  const data = [], notFound = [];
  for (let i = 0; i < identifiers.length; i += 75) {
    const res = await fetch(`${SCRY}/cards/collection`, {
      method: 'POST',
      headers: { 'User-Agent': UA, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiers: identifiers.slice(i, i + 75) }),
    });
    if (!res.ok) throw new Error(`Scryfall answered ${res.status}`);
    const j = await res.json();
    data.push(...(j.data || []));
    notFound.push(...(j.not_found || []));
    await sleep(120); // stay well under Scryfall's rate limit
  }
  return { data, notFound };
}

const imgSet = o => (o && o.image_uris ? { normal: o.image_uris.normal, large: o.image_uris.large || o.image_uris.normal, art: o.image_uris.art_crop || null } : null);
const faceStats = o => ({ name: o.name, typeLine: o.type_line || '', power: o.power ?? null, toughness: o.toughness ?? null, loyalty: o.loyalty ?? null });

function cardInfo(c) {
  const multi = Array.isArray(c.card_faces) && c.card_faces.length > 1;
  let images = [];
  if (c.image_uris) images = [imgSet(c)];
  else if (multi) images = c.card_faces.map(imgSet).filter(Boolean);
  const faces = multi ? c.card_faces.map(faceStats) : null;
  const front = faces ? faces[0] : faceStats(c);
  return {
    key: c.id, name: c.name, typeLine: front.typeLine, power: front.power, toughness: front.toughness, loyalty: front.loyalty,
    faces, images,
    tokenRefs: (c.all_parts || []).filter(p => p.component === 'token' && p.id !== c.id).map(p => p.id),
  };
}
function placeholderInfo(name) {
  return { key: 'ph:' + name.toLowerCase(), name, typeLine: '', power: null, toughness: null, loyalty: null,
    faces: null, images: [], tokenRefs: [], placeholder: true };
}

// ---------------------------------------------------------------- deck lists
function cleanName(s) {
  return String(s)
    .replace(/\[[^\]]*\]/g, '')                    // [Archidekt categories]
    .replace(/\^[^^]*\^/g, '')                      // ^labels^
    .replace(/\*[A-Za-z]+\*/g, '')                  // *F*, *CMDR*
    .replace(/\s\([A-Za-z0-9]{2,8}\)(\s+\S+)?/, '') // (SET) 123
    .split(' // ')[0]
    .trim();
}
function parseDeck(text, commanderText) {
  const out = [];
  let section = 'main';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(\d+)\s*x?\s+(.+)$/i);
    if (!m) {
      const head = line.replace(/^[/#\s]+/, '').replace(/[:\s]+$/, '').toLowerCase();
      if (/^commanders?\b/.test(head)) section = 'commander';
      else if (/^(sideboard|maybeboard|maybe|considering|tokens?)\b/.test(head)) section = 'skip';
      else if (/^(deck|main|mainboard|companion|lands?|creatures?|instants?|sorcer|artifacts?|enchantments?|planeswalkers?)\b/.test(head)) section = 'main';
      else if (!/\(\d+\)$/.test(line) && !/:$/.test(line) && section !== 'skip') out.push({ qty: 1, name: cleanName(line), section });
      continue;
    }
    let sec = section;
    const cats = (m[2].match(/\[([^\]]*)\]/) || [])[1];
    if (cats) {
      const lc = cats.toLowerCase();
      if (/commander/.test(lc)) sec = 'commander';
      else if (/maybeboard|sideboard|considering/.test(lc)) sec = 'skip';
    }
    if (/\*cmdr\*/i.test(m[2])) sec = 'commander';
    const name = cleanName(m[2]);
    if (sec !== 'skip' && name) out.push({ qty: Math.min(parseInt(m[1], 10) || 1, 250), name, section: sec });
  }
  for (const l of String(commanderText || '').split(/\r?\n/)) {
    const n = cleanName(l.replace(/^\d+\s*x?\s+/i, ''));
    if (!n) continue;
    const hit = out.find(e => e.name.toLowerCase() === n.toLowerCase());
    if (hit && hit.section === 'commander') continue;
    if (hit) { hit.qty -= 1; if (hit.qty <= 0) out.splice(out.indexOf(hit), 1); }
    out.push({ qty: 1, name: n, section: 'commander' });
  }
  return out;
}

// Looks up card data, reusing anything already looked up so stored decks load instantly.
async function resolveNames(names) {
  const missing = names.filter(n => !NAME_INDEX[n] || !CATALOG[NAME_INDEX[n]]);
  let notFound = [], offline = false;
  if (missing.length) {
    try {
      const { data, notFound: nf } = await scryCollection(missing.map(name => ({ name })));
      for (const c of data) {
        const ci = cardInfo(c);
        CATALOG[ci.key] = ci;
        NAME_INDEX[c.name.toLowerCase()] = ci.key;
        NAME_INDEX[c.name.split(' // ')[0].toLowerCase()] = ci.key;
        if (c.card_faces) for (const f of c.card_faces) NAME_INDEX[f.name.toLowerCase()] = ci.key;
      }
      notFound = nf.map(x => x.name).filter(Boolean);
    } catch (e) {
      offline = true;
      console.warn('Card lookup failed, using text-only cards:', e.message);
    }
  }
  return { notFound, offline };
}
async function resolveTokens(ids) {
  const missing = ids.filter(id => !CATALOG[id]);
  if (missing.length) {
    try {
      const { data } = await scryCollection(missing.map(id => ({ id })));
      for (const c of data) { const ci = cardInfo(c); CATALOG[ci.key] = ci; }
    } catch (e) { console.warn('Token lookup failed:', e.message); }
  }
  const out = [], seen = new Set();
  for (const id of ids) {
    const ci = CATALOG[id];
    if (!ci) continue;
    const sig = `${ci.name}|${ci.power}|${ci.toughness}|${ci.typeLine}`;
    if (!seen.has(sig)) { seen.add(sig); out.push(ci.key); }
  }
  return out;
}

async function loadDeck(pid, text, commanderText, deckName) {
  const me = game.players[pid];
  const entries = parseDeck(text, commanderText);
  if (!entries.length) throw new Error('No cards found in that list');
  const { notFound, offline } = await resolveNames([...new Set(entries.map(e => e.name.toLowerCase()))]);
  const deck = [];
  const tokenIds = new Set();
  for (const e of entries) {
    let key = NAME_INDEX[e.name.toLowerCase()];
    if (!key || !CATALOG[key]) { const ph = placeholderInfo(e.name); CATALOG[ph.key] = ph; key = ph.key; }
    for (let i = 0; i < e.qty; i++) deck.push({ key, isCommander: e.section === 'commander' });
    for (const id of CATALOG[key].tokenRefs || []) tokenIds.add(id);
  }
  me.deck = deck;
  me.deckTokens = offline ? [] : await resolveTokens([...tokenIds]);
  me.deckName = deckName || null;
  const cmd = deck.find(d => d.isCommander);
  me.avatarKey = cmd ? cmd.key : null;
  catalogDirty = true;
  addLog(pid, `${me.name} loaded ${deckName ? `"${deckName}" ` : 'a deck '}(${deck.length} cards)${offline ? ', offline: text-only cards' : ''}`);
  return { count: deck.length, notFound, offline, commanders: deck.filter(d => d.isCommander).length, name: deckName || null };
}

// ---------------------------------------------------------------- Archidekt links
function archidektId(input) {
  const s = String(input || '').trim();
  const m = s.match(/archidekt\.com\/(?:api\/)?decks\/(\d+)/i) || s.match(/^(\d+)$/);
  return m ? m[1] : null;
}
async function fetchArchidekt(input) {
  const id = archidektId(input);
  if (!id) throw new Error('That doesn’t look like an Archidekt deck link');
  let r;
  try { r = await fetch(`https://archidekt.com/api/decks/${id}/`, { headers: { 'User-Agent': UA, Accept: 'application/json' } }); }
  catch (e) { throw new Error('Couldn’t reach Archidekt. Try pasting the text export instead.'); }
  if (r.status === 404 || r.status === 403 || r.status === 401) throw new Error('Archidekt wouldn’t share that deck. Make sure it’s set to public.');
  if (!r.ok) throw new Error(`Archidekt answered ${r.status}. Try pasting the text export instead.`);
  const d = await r.json();
  // Categories like Maybeboard and Sideboard are marked as not part of the deck.
  const excluded = new Set((d.categories || []).filter(c => c && c.includedInDeck === false).map(c => String(c.name).toLowerCase()));
  const lines = [];
  for (const e of d.cards || []) {
    const card = e.card || {};
    const name = (card.oracleCard && card.oracleCard.name) || card.name || e.name || (card.oracleCard && card.oracleCard.faces && card.oracleCard.faces[0] && card.oracleCard.faces[0].name);
    if (!name) continue;
    const cats = (e.categories || []).map(c => String(typeof c === 'string' ? c : (c && c.name) || '').toLowerCase());
    if (cats.some(c => excluded.has(c) || /^(maybeboard|sideboard|considering)$/.test(c))) continue;
    lines.push(`${e.quantity || 1} ${name}${cats.includes('commander') ? ' [Commander]' : ''}`);
  }
  if (!lines.length) throw new Error('That Archidekt deck came back empty');
  return { name: String(d.name || `Archidekt deck ${id}`).slice(0, 60), text: lines.join('\n'), url: `https://archidekt.com/decks/${id}` };
}

// ---------------------------------------------------------------- deck library (kept separate from the table)
const LIBRARY_FILE = path.join(DATA_DIR, 'decks.json');
let library = [];
try { if (fs.existsSync(LIBRARY_FILE)) library = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8')); } catch (e) { console.warn('Could not read the deck library:', e.message); }
const saveLibrary = () => fs.writeFile(LIBRARY_FILE, JSON.stringify(library, null, 1), err => { if (err) console.warn('Library save failed:', err.message); });
function libraryEntry(name, text, commander, url) {
  const entries = parseDeck(text, commander);
  if (!entries.length) throw new Error('No cards found in that list');
  return {
    id: 'd' + crypto.randomBytes(4).toString('hex'),
    name: String(name || 'Untitled deck').trim().slice(0, 60) || 'Untitled deck',
    text, commander: commander || '', url: url || null,
    count: entries.reduce((n, e) => n + e.qty, 0),
    commanders: entries.filter(e => e.section === 'commander').map(e => e.name),
    updated: Date.now(),
  };
}
function addToLibrary(entry) {
  const i = library.findIndex(d => (entry.url && d.url === entry.url) || d.name.toLowerCase() === entry.name.toLowerCase());
  if (i >= 0) { entry.id = library[i].id; library[i] = entry; } else library.push(entry);
  library.sort((x, y) => x.name.localeCompare(y.name));
  saveLibrary();
  return entry;
}
const librarySummary = () => library.map(({ text, commander, ...rest }) => ({ ...rest, avatarKey: rest.commanders.length ? NAME_INDEX[rest.commanders[0].toLowerCase()] || null : null }));

// ---------------------------------------------------------------- helpers
const pName = pid => (game.players[pid] ? game.players[pid].name : 'Someone');
const info = c => CATALOG[c.key] || { name: 'Unknown card', images: [] };
function cardName(c) {
  if (c.kind === 'marker') return `"${c.label || 'Counter'}" counter`;
  const i = info(c);
  if (i.faces) return i.faces[c.flipped && i.images && i.images.length > 1 ? 1 : 0].name;
  return i.name;
}
const shownName = c => (c.zone === 'battlefield' && c.faceDown ? 'a face-down card' : cardName(c));
const thumb = c => (c.kind === 'marker' || !c.key || (c.zone === 'battlefield' && c.faceDown) ? null : { key: c.key, flipped: !!c.flipped });
function joinNames(arr) {
  if (arr.length <= 4) return arr.join(', ');
  return `${arr.slice(0, 4).join(', ')} and ${arr.length - 4} more`;
}
const ordinal = n => (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
const zoneWord = { graveyard: 'graveyard', exile: 'exile', command: 'command zone', hand: 'hand', library: 'library' };

function addLog(pid, text, extra = {}) {
  game.logRev++;
  const last = game.log[game.log.length - 1];
  if (extra.merge && last && last.merge === extra.merge && last.pid === pid && Date.now() - last.t < 8000) {
    Object.assign(last, extra, { text, t: Date.now() });
    return last;
  }
  const e = { id: game.nextLog++, t: Date.now(), pid, text, ...extra };
  game.log.push(e);
  if (game.log.length > 500) game.log.splice(0, game.log.length - 500);
  return e;
}
// For number changes clicked many times in a row: keeps one log line "40 → 33".
function numberLog(pid, mergeKey, before, after, fmt) {
  const last = game.log[game.log.length - 1];
  const from = last && last.merge === mergeKey && last.pid === pid && Date.now() - last.t < 8000 ? last.from : before;
  addLog(pid, fmt(from, after), { merge: mergeKey, from });
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr;
}
function newCard(props) {
  const c = { iid: 'c' + game.nextId++, key: null, owner: null, controller: null, zone: 'library', x: 0.4, y: 0.3,
    tapped: false, faceDown: false, flipped: false, counters: {}, ptAdj: [0, 0], token: false, isCommander: false,
    attachedTo: null, kind: 'card', z: game.nextZ++, ...props };
  game.cards[c.iid] = c;
  return c;
}
function detachAll(c) { for (const o of Object.values(game.cards)) if (o.attachedTo === c.iid) o.attachedTo = null; }
function drawN(pid, n) {
  const z = game.zones[pid];
  let k = 0;
  while (k < n && z.library.length) { const c = game.cards[z.library.shift()]; c.zone = 'hand'; z.hand.push(c.iid); k++; }
  return k;
}
function spot(i, baseX = 0.38, baseY = 0.28) {
  const col = i % 10, row = Math.floor(i / 10);
  return { x: clamp01(baseX + col * 0.035), y: clamp01(baseY + row * 0.14 + col * 0.012) };
}

// Moves a card between zones. Tokens and counters cease to exist when they leave the battlefield.
function placeCard(c, zone, opts = {}) {
  if (ZONES.includes(c.zone)) {
    const arr = game.zones[c.owner][c.zone];
    const i = arr.indexOf(c.iid);
    if (i >= 0) arr.splice(i, 1);
  }
  const wasBF = c.zone === 'battlefield';
  if (zone !== 'battlefield') {
    if (wasBF) detachAll(c);
    if (c.token || c.kind === 'marker') { delete game.cards[c.iid]; return null; }
    Object.assign(c, { tapped: false, counters: {}, ptAdj: [0, 0], flipped: false, faceDown: false, attachedTo: null, controller: c.owner, zone });
    const za = game.zones[c.owner][zone];
    if (zone === 'library') {
      if (opts.pos === 'bottom') za.push(c.iid);
      else if (opts.pos === 'shuffle') za.splice(crypto.randomInt(za.length + 1), 0, c.iid);
      else if (Number.isFinite(opts.pos)) za.splice(Math.max(0, Math.min(za.length, opts.pos - 1)), 0, c.iid);
      else za.unshift(c.iid);
    } else za.push(c.iid);
    return c;
  }
  if (!wasBF) {
    c.tapped = false;
    const i = info(c);
    if (i.loyalty != null && !opts.faceDown && c.counters.loyalty == null) c.counters.loyalty = parseInt(i.loyalty, 10) || 0;
  }
  c.zone = 'battlefield';
  if (opts.controller) c.controller = opts.controller;
  if (!c.controller) c.controller = c.owner;
  if (opts.x != null) c.x = clamp01(opts.x);
  if (opts.y != null) c.y = clamp01(opts.y);
  if (opts.faceDown != null) c.faceDown = !!opts.faceDown;
  c.z = game.nextZ++;
  return c;
}

function endMatchToLobby() {
  game.cards = {};
  for (const p of Object.keys(game.players)) {
    game.zones[p] = emptyZones();
    Object.assign(game.players[p], { life: START_LIFE, poison: 0, cmdDmg: {}, mulligans: 0, bottomNeeded: 0, phase: 'idle', resigned: false, eliminated: false });
  }
  game.turn = { playerId: null, number: 0 };
  game.log = [];
  game.stage = 'lobby';
  game.winner = null;
  undoStackOf().length = 0;
}
// Ends the match once only one dealt-in player is left standing (not for 1-player games).
function checkMatchOver() {
  if (game.stage !== 'game') return;
  const seated = game.order.filter(p => game.players[p] && game.players[p].phase !== 'idle');
  if (seated.length < 2) return;
  const left = seated.filter(p => !game.players[p].resigned && !game.players[p].eliminated);
  if (left.length > 1) return;
  game.stage = 'over';
  game.winner = left[0] || null;
  for (const p of Object.values(game.players)) p.lastWinner = false;
  if (game.winner) {
    const w = game.players[game.winner];
    w.wins = (w.wins || 0) + 1;
    w.lastWinner = true;
    addLog(game.winner, `${w.name} wins!`, { divider: true });
  } else addLog(seated[0], 'Nobody is left standing. It’s a draw.', { divider: true });
}

// ---------------------------------------------------------------- undo (each player's own last action)
const UNDOABLE = new Set(['move', 'tap', 'tapAll', 'untapAll', 'flip', 'faceDown', 'copy', 'createToken', 'createMarker', 'marker', 'counter',
  'clearCounters', 'ptAdj', 'ptAdd', 'ptClear', 'attach', 'detach', 'control', 'delete', 'life', 'poison', 'cmd', 'newTurn', 'endTurn', 'draw',
  'shuffle', 'libTopTo', 'drawRandom', 'tax', 'eliminate', 'resign']);
const undoMap = new Map();
function undoStackOf() { const code = als.getStore().code; if (!undoMap.has(code)) undoMap.set(code, []); return undoMap.get(code); }
const UNDO_LABELS = { move: 'moved cards', tap: 'tapped', tapAll: 'tapped all', untapAll: 'untapped all', flip: 'transformed', faceDown: 'face down',
  copy: 'copied', createToken: 'token', createMarker: 'counter', marker: 'counter', counter: 'counters', clearCounters: 'counters',
  ptAdj: 'power/toughness', ptAdd: 'power/toughness', ptClear: 'power/toughness', attach: 'attached', detach: 'detached', control: 'control',
  delete: 'removed', life: 'life', poison: 'poison', cmd: 'commander damage', newTurn: 'new turn', endTurn: 'ended turn', draw: 'drew', shuffle: 'shuffled',
  libTopTo: 'milled', drawRandom: 'drew', tax: 'commander tax', eliminate: 'eliminated', resign: 'resigned' };
const PLAYER_STATE = ['life', 'poison', 'cmdDmg', 'resigned', 'eliminated', 'wins', 'lastWinner', 'phase', 'mulligans'];
function snapshot() {
  const players = {};
  for (const [id, p] of Object.entries(game.players)) { players[id] = {}; for (const k of PLAYER_STATE) players[id][k] = p[k]; }
  return JSON.stringify({ cards: game.cards, zones: game.zones, turn: game.turn, stage: game.stage, winner: game.winner, nextZ: game.nextZ, players });
}
function restore(snap) {
  const s = JSON.parse(snap);
  Object.assign(game, { cards: s.cards, zones: s.zones, turn: s.turn, stage: s.stage, winner: s.winner, nextZ: s.nextZ });
  for (const [id, st] of Object.entries(s.players)) if (game.players[id]) Object.assign(game.players[id], st);
}

function startGame(pid) {
  const me = game.players[pid];
  if (!me.deck || !me.deck.length) throw new Error('Load a deck first');
  for (const c of Object.values(game.cards)) if (c.owner === pid) { detachAll(c); delete game.cards[c.iid]; }
  for (const c of Object.values(game.cards)) if (c.attachedTo && !game.cards[c.attachedTo]) c.attachedTo = null;
  game.zones[pid] = emptyZones();
  for (const d of me.deck) {
    const c = newCard({ key: d.key, owner: pid, controller: pid, isCommander: d.isCommander, zone: d.isCommander ? 'command' : 'library' });
    game.zones[pid][c.zone].push(c.iid);
  }
  shuffle(game.zones[pid].library);
  Object.assign(me, { life: START_LIFE, poison: 0, cmdDmg: {}, mulligans: 0, bottomNeeded: 0, phase: 'deciding', resigned: false, eliminated: false, showTop: false });
  for (const p of Object.values(game.players)) for (const k of Object.keys(p.cmdDmg || {})) if (!game.cards[k]) delete p.cmdDmg[k];
  drawN(pid, 7);
  addLog(pid, `${me.name} shuffled up and drew an opening hand of 7`);
}

// ---------------------------------------------------------------- actions
async function handle(pid, a, ctx = {}) {
  const me = game.players[pid];
  const card = iid => { const c = game.cards[iid]; if (!c) throw new Error('That card is no longer there'); return c; };
  const list = iids => (Array.isArray(iids) ? iids : [iids]).map(i => game.cards[i]).filter(Boolean);
  const canSee = c => !((c.zone === 'library' || c.zone === 'hand') && c.owner !== pid);

  switch (a.type) {
    case 'rename': {
      const n = String(a.name || '').trim().slice(0, 24);
      if (n) { addLog(pid, `${me.name} is now ${n}`); me.name = n; }
      return {};
    }
    case 'loadDeck': {
      let text = String(a.text || ''), commander = String(a.commander || ''), name = String(a.name || '').trim() || null, url = null;
      if (a.url) {
        const f = await fetchArchidekt(a.url);
        text = f.text; name = f.name; url = f.url; commander = '';
      }
      const r = await loadDeck(pid, text, commander, name);
      if (a.save) {
        addToLibrary(libraryEntry(name || `${me.name}'s deck`, text, commander, url));
        r.saved = true;
      }
      return r;
    }
    case 'libraryUse': {
      const d = library.find(x => x.id === a.id);
      if (!d) throw new Error('That deck is no longer in the library');
      return loadDeck(pid, d.text, d.commander, d.name);
    }
    case 'libraryAdd': {
      if (a.url) { const f = await fetchArchidekt(a.url); return { entry: addToLibrary(libraryEntry(f.name, f.text, '', f.url)) }; }
      return { entry: addToLibrary(libraryEntry(a.name, String(a.text || ''), String(a.commander || ''), null)) };
    }
    case 'libraryRefresh': {
      const d = library.find(x => x.id === a.id);
      if (!d || !d.url) throw new Error('Only decks added from an Archidekt link can be updated');
      const f = await fetchArchidekt(d.url);
      return { entry: addToLibrary(libraryEntry(f.name, f.text, '', f.url)) };
    }
    case 'libraryRemove': {
      if (!ctx.isHost) throw new Error('Only the match host can remove library decks');
      library = library.filter(x => x.id !== a.id);
      saveLibrary();
      return {};
    }
    case 'startGame':
      if (game.stage !== 'game') throw new Error('The host starts the match from the lobby');
      startGame(pid);
      return {};

    case 'mulligan': {
      if (me.phase !== 'deciding') throw new Error('Mulligans happen before you keep');
      if (me.mulligans >= 7) throw new Error('That’s the last mulligan');
      const z = game.zones[pid];
      for (const iid of [...z.hand]) placeCard(game.cards[iid], 'library', { pos: 'bottom' }); // whole hand to the bottom
      me.mulligans++;
      drawN(pid, 7); // the next 7 from the deck shuffled at the start
      addLog(pid, `${me.name} took mulligan #${me.mulligans}${me.mulligans === 1 ? ' (free)' : ''}`);
      return {};
    }
    case 'keepHand': {
      if (me.phase !== 'deciding') throw new Error('Nothing to keep right now');
      const need = Math.max(0, me.mulligans - 1);
      const ids = [...new Set(Array.isArray(a.bottom) ? a.bottom : [])];
      if (ids.length !== need) throw new Error(need ? `Put exactly ${need} card${need === 1 ? '' : 's'} on the bottom first` : 'No cards need to go on the bottom');
      for (const iid of ids) {
        const c = game.cards[iid];
        if (!c || c.owner !== pid || c.zone !== 'hand') throw new Error('Those cards aren’t in your hand anymore');
      }
      for (const iid of ids) placeCard(game.cards[iid], 'library', { pos: 'bottom' });
      me.phase = 'playing';
      addLog(pid, `${me.name} kept ${game.zones[pid].hand.length} after ${me.mulligans} mulligan${me.mulligans === 1 ? '' : 's'}` +
        (need ? ` (${need} to the bottom)` : ''));
      return {};
    }

    case 'draw': {
      const got = drawN(pid, clampInt(a.n, 1, 99));
      const last = game.log[game.log.length - 1];
      const prev = last && last.merge === 'draw' && last.pid === pid && Date.now() - last.t < 8000 ? last.count : 0;
      const total = prev + got;
      addLog(pid, `${me.name} drew ${total} card${total === 1 ? '' : 's'}`, { merge: 'draw', count: total });
      return {};
    }
    case 'shuffle': shuffle(game.zones[pid].library); addLog(pid, `${me.name} shuffled their library`); return {};

    case 'endTurn': {
      if (game.stage !== 'game') throw new Error('There’s no match running');
      const cur = game.turn.playerId;
      if (cur && cur !== pid && !ctx.isHost) throw new Error(`It’s ${pName(cur)}’s turn. Only they (or the host) can end it.`);
      // Seat order (join order), skipping anyone not dealt in or already out.
      const seated = game.order.filter(p => game.players[p] && game.players[p].phase !== 'idle');
      const alive = seated.filter(p => !game.players[p].resigned && !game.players[p].eliminated);
      if (!alive.length) throw new Error('Nobody is left to take a turn');
      let next = null;
      const i = seated.indexOf(cur);
      for (let k = 1; k <= seated.length; k++) { const p = seated[(i + k) % seated.length]; if (alive.includes(p)) { next = p; break; } }
      if (!next) next = alive[0];
      const np = game.players[next];
      if (cur && game.players[cur]) addLog(pid, cur === pid ? `${me.name} ended their turn` : `${me.name} (host) ended ${pName(cur)}’s turn`);
      game.turn.number += 1;
      game.turn.playerId = next;
      for (const c of Object.values(game.cards)) if (c.zone === 'battlefield' && c.controller === next) c.tapped = false;
      if (np.phase === 'deciding') { np.phase = 'playing'; np.bottomNeeded = 0; }
      const got = drawN(next, 1);
      addLog(next, `Turn ${game.turn.number} · ${np.name}`, { divider: true });
      addLog(next, `${np.name} untapped and ${got ? 'drew a card' : 'had nothing to draw'}`);
      return {};
    }
    case 'newTurn': {
      game.turn.number += 1;
      game.turn.playerId = pid;
      for (const c of Object.values(game.cards)) if (c.zone === 'battlefield' && c.controller === pid) c.tapped = false;
      if (me.phase !== 'playing') { me.phase = 'playing'; me.bottomNeeded = 0; }
      const got = drawN(pid, 1);
      addLog(pid, `Turn ${game.turn.number} · ${me.name}`, { divider: true });
      addLog(pid, `${me.name} untapped and ${got ? 'drew a card' : 'had nothing to draw'}`);
      return {};
    }

    case 'move': {
      const moves = Array.isArray(a.moves) ? a.moves.slice(0, 300) : [];
      const groups = new Map();
      const push = (k, fmt, name, th) => {
        if (!groups.has(k)) groups.set(k, { fmt, names: [], thumbs: [] });
        const g = groups.get(k); g.names.push(name); if (th) g.thumbs.push(th);
      };
      for (const m of moves) {
        const c = game.cards[m.iid];
        if (!c || !canSee(c)) continue;
        const from = c.zone, fromCtrl = c.controller;
        const nm = shownName(c), th = thumb(c);
        if (m.zone === 'battlefield') {
          const to = game.players[m.pid] ? m.pid : (from === 'battlefield' ? c.controller : pid);
          c.attachedTo = null;
          placeCard(c, 'battlefield', { controller: to, x: m.x, y: m.y, faceDown: from === 'battlefield' ? undefined : !!m.faceDown });
          if (from !== 'battlefield' && m.tapped) c.tapped = true;
          if (from !== 'battlefield') {
            const how = from === 'hand' ? 'played' : from === 'command' ? 'cast from the command zone' : `put onto the battlefield from ${zoneWord[from]}`;
            const under = to !== pid ? ` under ${pName(to)}'s control` : '';
            const tappedTxt = m.tapped ? ' tapped' : '';
            push(`bf:${from}:${to}:${!!m.faceDown}:${!!m.tapped}`, n => `${how} ${n}${tappedTxt}${under}`, m.faceDown ? 'a card face down' : (from === 'library' && !m.faceDown ? nm : nm), m.faceDown ? null : th);
          } else if (to !== fromCtrl) {
            push(`ctl:${to}`, n => `gave ${pName(to)} control of ${n}`, nm, th);
          }
        } else if (ZONES.includes(m.zone)) {
          if (m.zone === from && m.zone !== 'library') continue;
          const wasToken = c.token || c.kind === 'marker';
          const pos = m.pos === 'bottom' || m.pos === 'shuffle' ? m.pos : Number.isFinite(Number(m.pos)) && Number(m.pos) > 1 ? Number(m.pos) : 'top';
          const owner = c.owner;
          const hidden = (from === 'hand' || from === 'library') && (m.zone === 'library' || m.zone === 'hand');
          placeCard(c, m.zone, { pos });
          if (wasToken) { push('rm', n => `removed ${n}`, nm, th); continue; }
          let fmt;
          if (m.zone === 'library') fmt = n => pos === 'shuffle' ? `shuffled ${n} into ${pName(owner)}'s library`
            : typeof pos === 'number' ? `put ${n} ${pos}${ordinal(pos)} from the top of ${pName(owner)}'s library`
            : `put ${n} on the ${pos} of ${pName(owner)}'s library`;
          else if (m.zone === 'hand') fmt = n => `returned ${n} to ${pName(owner)}'s hand`;
          else fmt = n => `moved ${n} to ${pName(owner)}'s ${zoneWord[m.zone]}`;
          push(`z:${m.zone}:${pos}:${owner}`, fmt, hidden ? 'a card' : nm, hidden ? null : th);
        }
      }
      for (const g of groups.values()) addLog(pid, `${me.name} ${g.fmt(joinNames(g.names))}`, { cards: g.thumbs.slice(0, 12) });
      return {};
    }

    case 'tapAll':
    case 'untapAll': {
      const val = a.type === 'tapAll';
      const cs = Object.values(game.cards).filter(c => c.zone === 'battlefield' && c.controller === pid && c.kind !== 'marker' && c.tapped !== val);
      cs.forEach(c => { c.tapped = val; });
      if (cs.length) addLog(pid, `${me.name} ${val ? 'tapped' : 'untapped'} all their permanents (${cs.length})`);
      return {};
    }
    case 'peekLibrary': {
      const lib = game.zones[pid].library;
      let ids;
      if (Array.isArray(a.ids)) {
        // Refresh of a peek window: keep the original cards that are still within the top (or bottom) X.
        // Cards moved elsewhere drop out, and nothing new slides in to replace them.
        const want = new Set(a.ids), n = clampInt(a.n, 1, 999);
        const region = a.mode === 'bottom' ? lib.slice(-n).reverse() : lib.slice(0, n);
        ids = region.filter(i => want.has(i));
      }
      else if (a.mode === 'top') ids = lib.slice(0, clampInt(a.n, 1, lib.length || 1));
      else if (a.mode === 'bottom') ids = lib.slice(-clampInt(a.n, 1, lib.length || 1)).reverse();
      else ids = lib.slice();
      if (!a.quiet) {
        if (a.mode === 'top') addLog(pid, `${me.name} looked at the top ${ids.length} card${ids.length === 1 ? '' : 's'} of their library`);
        else if (a.mode === 'bottom') addLog(pid, `${me.name} looked at the bottom ${ids.length} card${ids.length === 1 ? '' : 's'} of their library`);
        else addLog(pid, `${me.name} is searching their library`);
      }
      return { cards: ids.map(i => ({ iid: i, key: game.cards[i].key })), size: lib.length };
    }
    case 'libTopTo': {
      const zone = a.zone === 'exile' ? 'exile' : 'graveyard';
      const n = clampInt(a.n, 1, 200);
      const lib = game.zones[pid].library;
      const moved = [];
      for (let i = 0; i < n && lib.length; i++) { const c = game.cards[lib[0]]; placeCard(c, zone); moved.push(c); }
      if (moved.length) addLog(pid, `${me.name} ${zone === 'graveyard' ? 'milled' : 'exiled from the top of their library'} ${joinNames(moved.map(cardName))}`, { cards: moved.map(thumb).filter(Boolean).slice(0, 12) });
      return {};
    }
    case 'drawRandom': {
      const z = game.zones[pid];
      if (!z.library.length) throw new Error('Your library is empty');
      const iid = z.library.splice(crypto.randomInt(z.library.length), 1)[0];
      game.cards[iid].zone = 'hand';
      z.hand.push(iid);
      addLog(pid, `${me.name} drew a random card from their library`);
      return {};
    }
    case 'toggleTopVisible': {
      me.showTop = !me.showTop;
      if (me.showTop) addLog(pid, `${me.name} is looking at the top card of their library`);
      return {};
    }
    case 'revealTop': {
      const top = game.zones[pid].library[0];
      if (!top) throw new Error('Your library is empty');
      const c = game.cards[top];
      addLog(pid, `${me.name} revealed the top card of their library: ${cardName(c)}`, { cards: [thumb(c)].filter(Boolean), reveal: true });
      return {};
    }
    case 'tax': {
      const c = card(a.iid);
      if (!c.isCommander) throw new Error('Only commanders have commander tax');
      const before = c.tax || 0;
      c.tax = Math.max(0, before + (Math.round(Number(a.delta)) || 0));
      numberLog(pid, 'tax:' + c.iid, before, c.tax, (f, t) => `${me.name}: ${cardName(c)} commander tax ${f} → ${t}`);
      return {};
    }
    case 'ptAdd': {
      const dp = Math.round(Number(a.p)) || 0, dt = Math.round(Number(a.t)) || 0;
      const cs = list(a.iids).filter(c => c.zone === 'battlefield');
      cs.forEach(c => { c.ptAdj = [(c.ptAdj ? c.ptAdj[0] : 0) + dp, (c.ptAdj ? c.ptAdj[1] : 0) + dt]; });
      const sgn = v => (v >= 0 ? '+' + v : String(v));
      if (cs.length) addLog(pid, `${me.name} gave ${joinNames(cs.map(shownName))} ${sgn(dp)}/${sgn(dt)}`);
      return {};
    }
    case 'ptClear': {
      const cs = list(a.iids).filter(c => c.zone === 'battlefield');
      cs.forEach(c => { const v = c.ptAdj || [0, 0]; c.ptAdj = [a.which === 't' ? v[0] : 0, a.which === 'p' ? v[1] : 0]; });
      const what = a.which === 'p' ? 'power' : a.which === 't' ? 'toughness' : 'power and toughness';
      if (cs.length) addLog(pid, `${me.name} reset the ${what} of ${joinNames(cs.map(shownName))}`);
      return {};
    }
    case 'eliminate': {
      if (game.stage !== 'game') return {};
      if (me.resigned || me.eliminated) return {};
      me.eliminated = true;
      addLog(pid, `${me.name} has been eliminated`, { divider: true });
      return {};
    }
    case 'returnLobby': {
      if (!ctx.isHost) throw new Error('Only the host can return everyone to the lobby');
      endMatchToLobby();
      addLog(pid, `${me.name} brought everyone back to the lobby`);
      return {};
    }
    case 'tap': {
      const cs = list(a.iids).filter(c => c.zone === 'battlefield');
      if (!cs.length) return {};
      const val = typeof a.value === 'boolean' ? a.value : cs.some(c => !c.tapped);
      cs.forEach(c => { c.tapped = val; });
      addLog(pid, `${me.name} ${val ? 'tapped' : 'untapped'} ${joinNames(cs.map(shownName))}`);
      return {};
    }
    case 'flip': {
      const c = card(a.iid);
      if (!(info(c).images || []).length || info(c).images.length < 2) throw new Error('That card has no back face');
      const before = cardName(c);
      c.flipped = !c.flipped;
      addLog(pid, `${me.name} transformed ${before} → ${cardName(c)}`, { cards: [thumb(c)].filter(Boolean) });
      return {};
    }
    case 'faceDown': {
      const c = card(a.iid);
      if (c.zone !== 'battlefield') return {};
      c.faceDown = !c.faceDown;
      addLog(pid, c.faceDown ? `${me.name} turned a card face down` : `${me.name} turned ${cardName(c)} face up`, { cards: c.faceDown ? [] : [thumb(c)] });
      return {};
    }
    case 'reveal': {
      const c = card(a.iid);
      if (!canSee(c) || (c.zone === 'battlefield' && c.faceDown && c.controller !== pid)) throw new Error('You can’t reveal that');
      if (c.kind === 'marker') return {};
      addLog(pid, `${me.name} revealed ${cardName(c)}`, { cards: [{ key: c.key, flipped: !!c.flipped }], reveal: true });
      return {};
    }

    case 'copy': {
      const src = card(a.iid);
      if (!canSee(src)) throw new Error('You can’t copy that');
      const n = clampInt(a.n, 1, 200);
      const onBF = src.zone === 'battlefield';
      const ctrl = onBF ? src.controller : pid;
      for (let i = 0; i < n; i++) {
        const p = onBF ? { x: clamp01(src.x + 0.025 * ((i % 10) + 1)), y: clamp01(src.y + 0.012 * ((i % 10) + 1) + 0.14 * Math.floor(i / 10)) } : spot(i);
        newCard({ key: src.key, kind: src.kind, label: src.label, value: src.value, owner: ctrl, controller: ctrl, zone: 'battlefield',
          token: true, flipped: !!src.flipped, faceDown: !!src.faceDown, ...p });
      }
      addLog(pid, `${me.name} made ${n} cop${n === 1 ? 'y' : 'ies'} of ${shownName(src)}`, { cards: [thumb(src)].filter(Boolean) });
      return {};
    }
    case 'createToken': {
      const ci = CATALOG[a.key];
      if (!ci) throw new Error('Unknown token');
      const to = game.players[a.forPid] ? a.forPid : pid;
      const n = clampInt(a.n, 1, 200);
      for (let i = 0; i < n; i++) newCard({ key: a.key, owner: to, controller: to, zone: 'battlefield', token: true, ...spot(i) });
      addLog(pid, `${me.name} created ${n}× ${ci.name} token${to !== pid ? ` for ${pName(to)}` : ''}`, { cards: [{ key: a.key }] });
      return {};
    }
    case 'createMarker': {
      const to = game.players[a.forPid] ? a.forPid : pid;
      const label = String(a.label || 'Counter').trim().slice(0, 30) || 'Counter';
      newCard({ kind: 'marker', label, value: clampInt(a.value, 0, 9999), owner: to, controller: to, zone: 'battlefield', token: true, ...spot(0, 0.44, 0.4) });
      addLog(pid, `${me.name} added a "${label}" counter${to !== pid ? ` for ${pName(to)}` : ''}`);
      return {};
    }
    case 'marker': {
      const c = card(a.iid);
      if (c.kind !== 'marker') return {};
      const before = c.value;
      if (a.label != null) { c.label = String(a.label).trim().slice(0, 30) || c.label; return {}; }
      c.value = a.value != null ? clampInt(a.value, 0, 9999) : Math.max(0, c.value + (Math.round(Number(a.delta)) || 0));
      numberLog(pid, 'marker:' + c.iid, before, c.value, (f, t) => `${me.name}: "${c.label}" ${f} → ${t}`);
      return {};
    }
    case 'counter': {
      const kind = String(a.kind || '').trim().slice(0, 24);
      if (!kind) return {};
      const d = Math.round(Number(a.delta)) || 0;
      const cs = list(a.iids).filter(c => c.zone === 'battlefield');
      if (a.remove) {
        cs.forEach(c => { delete c.counters[kind]; });
        addLog(pid, `${me.name} removed the ${kind} counters from ${joinNames(cs.map(shownName))}`);
        return {};
      }
      for (const c of cs) {
        const before = c.counters[kind] || 0;
        const after = kind === 'loyalty' ? before + d : Math.max(0, before + d);
        if (after === 0 && kind !== 'loyalty') delete c.counters[kind]; else c.counters[kind] = after;
        if (cs.length === 1) numberLog(pid, `ctr:${c.iid}:${kind}`, before, after, (f, t) => `${me.name}: ${shownName(c)} ${kind} counters ${f} → ${t}`);
      }
      if (cs.length > 1) addLog(pid, `${me.name} ${d > 0 ? 'put' : 'removed'} ${Math.abs(d)} ${kind} counter${Math.abs(d) === 1 ? '' : 's'} ${d > 0 ? 'on' : 'from'} ${joinNames(cs.map(shownName))}`);
      return {};
    }
    case 'clearCounters': {
      const cs = list(a.iids);
      cs.forEach(c => { c.counters = {}; });
      addLog(pid, `${me.name} cleared counters on ${joinNames(cs.map(shownName))}`);
      return {};
    }
    case 'ptAdj': {
      const p = clampInt(a.p, -999, 999), t = clampInt(a.t, -999, 999);
      const cs = list(a.iids).filter(c => c.zone === 'battlefield');
      cs.forEach(c => { c.ptAdj = [p, t]; });
      const s = v => (v >= 0 ? '+' + v : String(v));
      addLog(pid, `${me.name} set a ${s(p)}/${s(t)} adjustment on ${joinNames(cs.map(shownName))}`);
      return {};
    }

    case 'attach': {
      const c = card(a.iid), host = card(a.host);
      if (host.zone !== 'battlefield' || c.iid === host.iid || !canSee(c)) throw new Error('Can’t attach there');
      for (let h = host; h; h = h.attachedTo ? game.cards[h.attachedTo] : null) if (h.iid === c.iid) throw new Error('That would attach a card to itself');
      const fromZone = c.zone;
      if (fromZone !== 'battlefield') placeCard(c, 'battlefield', { controller: pid, x: host.x, y: host.y });
      for (const o of Object.values(game.cards)) if (o.attachedTo === c.iid) o.attachedTo = host.iid;
      c.attachedTo = host.iid;
      c.z = game.nextZ++;
      addLog(pid, `${me.name} ${fromZone === 'battlefield' ? 'attached' : 'played'} ${shownName(c)} ${fromZone === 'battlefield' ? 'to' : 'onto'} ${shownName(host)}`,
        { cards: [thumb(c), thumb(host)].filter(Boolean) });
      return {};
    }
    case 'detach': {
      const c = card(a.iid);
      const host = game.cards[c.attachedTo];
      c.attachedTo = null;
      if (host) { c.x = clamp01(host.x + 0.06); c.y = clamp01(host.y); }
      c.z = game.nextZ++;
      addLog(pid, `${me.name} detached ${shownName(c)}${host ? ' from ' + shownName(host) : ''}`);
      return {};
    }
    case 'control': {
      const to = game.players[a.pid] ? a.pid : null;
      if (!to) throw new Error('Unknown player');
      const cs = list(a.iids).filter(c => c.zone === 'battlefield');
      cs.forEach(c => { c.controller = to; c.attachedTo = null; c.z = game.nextZ++; });
      addLog(pid, `${me.name} gave ${pName(to)} control of ${joinNames(cs.map(shownName))}`, { cards: cs.map(thumb).filter(Boolean).slice(0, 12) });
      return {};
    }
    case 'delete': {
      const cs = list(a.iids).filter(c => c.token || c.kind === 'marker');
      const names = cs.map(shownName);
      cs.forEach(c => { detachAll(c); delete game.cards[c.iid]; });
      if (cs.length) addLog(pid, `${me.name} removed ${joinNames(names)}`);
      return {};
    }

    case 'life':
    case 'poison': {
      const t = game.players[a.pid];
      if (!t) throw new Error('Unknown player');
      const before = t[a.type];
      t[a.type] = a.type === 'poison' ? Math.max(0, before + (Math.round(Number(a.delta)) || 0)) : before + (Math.round(Number(a.delta)) || 0);
      const label = a.type === 'life' ? 'life' : 'poison';
      numberLog(pid, `${a.type}:${a.pid}`, before, t[a.type], (f, to) =>
        a.pid === pid ? `${me.name}'s ${label} ${f} → ${to}` : `${me.name} set ${t.name}'s ${label} ${f} → ${to}`);
      return {};
    }
    case 'cmd': {
      const t = game.players[a.pid], src = game.cards[a.from];
      if (!t || !src) throw new Error('Unknown commander');
      t.cmdDmg = t.cmdDmg || {};
      const before = t.cmdDmg[a.from] || 0;
      const after = Math.max(0, before + (Math.round(Number(a.delta)) || 0));
      t.cmdDmg[a.from] = after;
      t.life -= after - before; // commander damage is also life loss
      numberLog(pid, `cmd:${a.pid}:${a.from}`, before, after, (f, to) =>
        `${t.name}: commander damage from ${cardName(src)} ${f} → ${to} (life ${t.life})`);
      return {};
    }

    case 'dice': {
      const sides = [2, 4, 6, 8, 10, 12, 20, 100].includes(Number(a.sides)) ? Number(a.sides) : 6;
      const r = crypto.randomInt(1, sides + 1);
      addLog(pid, sides === 2 ? `${me.name} flipped a coin: ${r === 1 ? 'Heads' : 'Tails'}` : `${me.name} rolled a d${sides}: ${r}`, { dice: true });
      return {};
    }

    case 'searchTokens': {
      const q = String(a.q || '').trim().slice(0, 60);
      if (!q) return { keys: [] };
      const url = `${SCRY}/cards/search?q=${encodeURIComponent(`t:token ${q}`)}&unique=cards&include_extras=true&order=name`;
      let j;
      try {
        const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
        if (r.status === 404) return { keys: [] };
        if (!r.ok) throw new Error(String(r.status));
        j = await r.json();
      } catch (e) { throw new Error('Couldn’t reach Scryfall to search tokens'); }
      const keys = [];
      for (const c of (j.data || []).slice(0, 36)) { const ci = cardInfo(c); CATALOG[ci.key] = ci; keys.push(ci.key); }
      catalogDirty = true;
      return { keys };
    }

    case 'undo': {
      const mineAt = undoStackOf().map(u => u.pid).lastIndexOf(pid);
      if (mineAt < 0) throw new Error('Nothing of yours to undo');
      if (mineAt !== undoStackOf().length - 1) throw new Error(`Can’t undo: ${pName(undoStackOf()[undoStackOf().length - 1].pid)} has acted since your last action`);
      const u = undoStackOf().pop();
      restore(u.snap);
      addLog(pid, `${me.name} undid their last action (${u.label})`);
      return {};
    }
    case 'resign': {
      if (game.stage !== 'game') throw new Error('There’s no match to resign from');
      if (me.resigned) return {};
      me.resigned = true;
      addLog(pid, `${me.name} resigned`, { divider: true });
      return {};
    }
    case 'chat': {
      const text = String(a.text || '').trim().slice(0, 300);
      if (!text) return {};
      game.chat.push({ id: game.nextChat++, pid, text, t: Date.now() });
      if (game.chat.length > 200) game.chat.splice(0, game.chat.length - 200);
      game.chatRev++;
      if (game.stage === 'game') addLog(pid, `${me.name}: ${text}`, { chat: true });
      return {};
    }
    case 'lobbyMove': {
      me.lobbyPos = { x: clamp01(a.x), y: clamp01(a.y) };
      return { quiet: true };
    }
    case 'startMatch': {
      if (!ctx.isHost) throw new Error('Only the host can start the match');
      if (game.stage !== 'lobby') throw new Error('A match is already running');
      const present = game.order.filter(p => game.players[p] && game.players[p].connected);
      const missing = present.filter(p => !(game.players[p].deck || []).length);
      if (missing.length) throw new Error(`Still choosing: ${missing.map(pName).join(', ')}`);
      const seated = game.order.filter(p => game.players[p] && (game.players[p].deck || []).length);
      if (!seated.length) throw new Error('Nobody has a deck yet');
      game.cards = {};
      game.log = [];
      undoStackOf().length = 0;
      game.winner = null;
      for (const p of Object.keys(game.players)) { game.zones[p] = emptyZones(); Object.assign(game.players[p], { phase: 'idle', mulligans: 0, resigned: false, eliminated: false }); }
      for (const p of seated) startGame(p);
      const starter = seated[crypto.randomInt(seated.length)];
      game.stage = 'game';
      game.turn = { playerId: starter, number: 1 };
      addLog(starter, `Turn 1 · ${pName(starter)}`, { divider: true });
      addLog(starter, `${pName(starter)} goes first (picked at random). Turn order follows the seats: ${seated.map(pName).join(' → ')}`);
      return {};
    }
    case 'resetTable': {
      if (!ctx.isHost) throw new Error('Only the host can end the match');
      game.cards = {};
      for (const p of Object.keys(game.players)) {
        game.zones[p] = emptyZones();
        Object.assign(game.players[p], { life: START_LIFE, poison: 0, cmdDmg: {}, mulligans: 0, bottomNeeded: 0, phase: 'idle', resigned: false });
      }
      endMatchToLobby();
      addLog(pid, `${me.name} ended the match. Back to the lobby.`);
      return {};
    }
    case 'removePlayer': {
      const t = game.players[a.pid];
      if (!t) return {};
      const self = a.pid === pid;
      if (!self && !ctx.isHost) throw new Error('Only the host can remove other players');
      for (const c of Object.values(game.cards)) if (c.owner === a.pid) { detachAll(c); delete game.cards[c.iid]; }
      for (const c of Object.values(game.cards)) if (c.controller === a.pid) c.controller = c.owner;
      delete game.players[a.pid]; delete game.zones[a.pid];
      game.order = game.order.filter(p => p !== a.pid);
      if (game.turn.playerId === a.pid) game.turn.playerId = null;
      if (game.hostPid === a.pid) game.hostPid = null; // the next player in seat order takes over
      addLog(pid, self ? `${t.name} left the match` : `${me.name} removed ${t.name} from the match`);
      // Send the removed player back to the join screen
      for (const s of io.of('/').sockets.values()) {
        if (s.data.code === game.code && s.data.pid === a.pid) { s.emit('removed', { byHost: !self }); s.data.code = null; s.data.pid = null; }
      }
      return {};
    }
    default:
      throw new Error('Unknown action: ' + a.type);
  }
}

// ---------------------------------------------------------------- views
function publicPlayers() {
  const out = {};
  for (const [id, p] of Object.entries(game.players)) {
    const { deck, ...rest } = p;
    out[id] = { ...rest, deckSize: deck ? deck.length : 0 };
  }
  return out;
}
function viewFor(pid, players, isHost = false) {
  const cards = {};
  for (const c of Object.values(game.cards)) {
    if (c.zone === 'library') continue;
    if (c.zone === 'hand' && c.owner !== pid) continue;
    if (c.zone === 'battlefield' && c.faceDown && c.controller !== pid) { cards[c.iid] = { ...c, key: null, flipped: false, hidden: true }; continue; }
    cards[c.iid] = c;
  }
  const zones = {};
  for (const [p, z] of Object.entries(game.zones)) {
    zones[p] = { library: z.library.length, hand: p === pid ? z.hand : z.hand.length, graveyard: z.graveyard, exile: z.exile, command: z.command };
    // Only the owner, and only while they've chosen to look at it, sees their top card.
    if (p === pid && game.players[p] && game.players[p].showTop && z.library.length) {
      const top = game.cards[z.library[0]];
      zones[p].libTop = { iid: top.iid, key: top.key };
    }
  }
  return { me: pid || null, players, order: game.order, cards, zones, turn: game.turn, log: game.log.slice(-250), logRev: game.logRev,
    library: librarySummary(), isHost, stage: game.stage, winner: game.winner || null, chat: game.chat.slice(-120), chatRev: game.chatRev };
}

// ---------------------------------------------------------------- server
const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 2e6 });

function broadcast() {
  if (catalogDirty) { io.emit('catalog', CATALOG); catalogDirty = false; }
  const room = als.getStore();
  const host = effectiveHost(room);
  for (const p of Object.values(room.players)) p.isHost = p.id === host;
  const players = publicPlayers();
  for (const s of io.of('/').sockets.values()) {
    if (s.data.code === room.code) s.emit('state', viewFor(s.data.pid, players, s.data.pid === host));
  }
}

io.on('connection', socket => {
  socket.emit('catalog', CATALOG);

  socket.on('join', (msg, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const name = String((msg && msg.name) || '').trim().slice(0, 24) || 'Player';
    let room;
    if (msg && msg.create) room = createRoom();
    else {
      const code = String((msg && msg.code) || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      room = rooms.get(code);
      if (!room) return reply({ error: code ? `No match found with the code ${code}. Check it and try again.` : 'Enter a match code.' });
    }
    // Leaving a different match on this connection
    if (socket.data.code && socket.data.code !== room.code && rooms.has(socket.data.code)) {
      const old = rooms.get(socket.data.code), oldPid = socket.data.pid;
      socket.data.code = null;
      inRoom(old, () => { if (old.players[oldPid]) { old.players[oldPid].connected = false; broadcast(); } });
    }
    inRoom(room, () => {
      let pid = msg && msg.pid;
      if (!pid || !game.players[pid]) {
        pid = 'p' + crypto.randomBytes(5).toString('hex');
        const used = new Set(Object.values(game.players).map(p => p.color));
        game.players[pid] = { id: pid, name, color: COLORS.find(c => !used.has(c)) || COLORS[game.order.length % COLORS.length],
          life: START_LIFE, poison: 0, cmdDmg: {}, mulligans: 0, bottomNeeded: 0, phase: 'idle', deck: [], deckTokens: [], connected: true };
        game.zones[pid] = emptyZones();
        const n = game.order.length;
        game.players[pid].lobbyPos = { x: 0.18 + (n % 4) * 0.21, y: 0.3 + Math.floor(n / 4) * 0.32 };
        game.order.push(pid);
        addLog(pid, `${name} joined the table`);
      }
      if (!room.hostPid) room.hostPid = pid;
      socket.data.pid = pid;
      socket.data.code = room.code;
      game.players[pid].name = name;
      game.players[pid].connected = true;
      room.lastActive = Date.now();
      reply({ pid, code: room.code });
      broadcast();
    });
    scheduleSave();
  });

  socket.on('act', async (a, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const room = rooms.get(socket.data.code);
    const pid = socket.data.pid;
    if (!room || !pid || !room.players[pid]) return reply({ ok: false, error: 'Join a match first' });
    await inRoom(room, async () => {
      try {
        const type = a && a.type;
        const undoable = UNDOABLE.has(type) && game.stage === 'game';
        const snap = undoable ? snapshot() : null;
        const r = await handle(pid, a || {}, { isHost: pid === effectiveHost(room) });
        if (undoable) { undoStackOf().push({ pid, snap, label: UNDO_LABELS[type] || type }); if (undoStackOf().length > 40) undoStackOf().shift(); }
        checkMatchOver();
        room.lastActive = Date.now();
        broadcast();
        // The deck library is shared by every match, so let the others know it changed.
        if (/^library/.test(type) || (type === 'loadDeck' && a.save)) for (const other of rooms.values()) if (other !== room) inRoom(other, broadcast);
        if (type !== 'lobbyMove') scheduleSave();
        reply({ ok: true, ...(r || {}) });
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    });
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data.code);
    const pid = socket.data.pid;
    if (!room || !pid || !room.players[pid]) return;
    const still = [...io.of('/').sockets.values()].some(s => s !== socket && s.data.code === room.code && s.data.pid === pid);
    if (!still) inRoom(room, () => { room.players[pid].connected = false; broadcast(); });
  });
});

server.listen(PORT, () => {
  const addrs = [];
  for (const list of Object.values(os.networkInterfaces())) for (const n of list || []) if (n.family === 'IPv4' && !n.internal) addrs.push(n.address);
  console.log('\n  The Table is running. Create a match, then share its code.');
  console.log(`  On this computer:   http://localhost:${PORT}`);
  for (const a of addrs) console.log(`  Other players:      http://${a}:${PORT}`);
  console.log('');
});
