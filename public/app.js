'use strict';
/* The Table — browser client.
 * The server owns the game; this file draws it and turns mouse input into actions. */

const socket = io();
const SEAT = new URLSearchParams(location.search).get('seat') || ''; // ?seat=2 lets one browser test several players
let S = null;        // latest view from the server
let CAT = {};        // card data by key
let ME = null;       // my player id
let pending = null;  // state that arrived mid-drag
const sel = new Set();
let hoverIid = null;
let focusPid = null, focusPinned = false;
let panel = null, panelSig = '';
let tokenSearchKeys = [];
let lastLogRev = -1;
let swallowClick = false;
const els = {};      // card element per card id
const sections = {}; // battlefield section per player id
let drag = null, box = null, ptr = null;

const HOLD_MS = 260, MOVE_PX = 6, ATTACH_MS = 350;

// ------------------------------------------------------------------ utils
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const short = s => (s.length > 13 ? s.slice(0, 12) + '…' : s);
const proxied = u => u || null; // card images load straight from Scryfall
const fmtTime = t => { const d = new Date(t); return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0'); };
function store(k, v) {
  try { if (v === undefined) return localStorage.getItem(k + SEAT); localStorage.setItem(k + SEAT, v); } catch (e) { /* storage unavailable */ }
  return null;
}
function act(type, data = {}) {
  return new Promise(res => socket.emit('act', { type, ...data }, r => {
    if (!r || !r.ok) toast((r && r.error) || 'Something went wrong');
    if (r && r.ok && libView && panel && panel.type === 'lib' && type !== 'peekLibrary' && type !== 'shuffle') refreshLib();
    res(r || {});
  }));
}
let toastT;
function toastOk(msg) { toast(msg); $('#toast').classList.add('ok'); }
function toast(msg) { const t = $('#toast'); t.classList.remove('ok'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2800); }

// ------------------------------------------------------------------ connection
let myName = null; // asked for every time the page opens; only kept for automatic reconnects
let myCode = null;
let urlCode = (new URLSearchParams(location.search).get('m') || '').toUpperCase();
function join(name, { code, create } = {}) {
  const pid = code ? store('mtg.pid.' + code) : null; // keeps your seat if you refresh mid-match
  $('#joinErr').textContent = '';
  socket.emit('join', { name, pid, code, create: !!create }, r => {
    if (!r || !r.pid) { $('#joinErr').textContent = (r && r.error) || 'Couldn’t join that match.'; $('#join').hidden = false; return; }
    ME = r.pid; myName = name; myCode = r.code;
    store('mtg.pid.' + r.code, r.pid);
    const u = new URL(location.href);
    u.searchParams.set('m', r.code);
    history.replaceState(null, '', u);
    $('#join').hidden = true;
    if (S) render();
  });
}
const inviteLink = () => { const u = new URL(location.href); u.search = ''; if (SEAT) u.searchParams.set('seat', SEAT); u.searchParams.set('m', myCode); return u.toString(); };
socket.on('connect', () => {
  if (myName && myCode) join(myName, { code: myCode });
  else showJoin();
});
function showJoin() {
  $('#join').hidden = false;
  if (urlCode && !$('#joinCode').value) $('#joinCode').value = urlCode;
  $('#joinBtn').textContent = urlCode ? `Join ${urlCode}` : 'Join';
  $('#joinName').focus();
}
const needName = () => { const n = $('#joinName').value.trim(); if (!n) { $('#joinErr').textContent = 'Type your name first.'; $('#joinName').focus(); } return n; };
$('#joinForm').addEventListener('submit', e => {
  e.preventDefault();
  const n = needName(); if (!n) return;
  const code = $('#joinCode').value.trim().toUpperCase();
  if (!code) { $('#joinErr').textContent = 'Enter the match code you were given, or create a new match.'; $('#joinCode').focus(); return; }
  join(n, { code });
});
$('#joinCode').addEventListener('input', e => { e.target.value = e.target.value.toUpperCase(); $('#joinBtn').textContent = 'Join'; });
$('#createBtn').addEventListener('click', () => { const n = needName(); if (n) join(n, { create: true }); });
socket.on('disconnect', () => toast('Lost the connection to the table. Reconnecting…'));
// Back to the join screen, either by leaving or by being removed by the host.
function backToJoin(message) {
  if (myCode) store('mtg.pid.' + myCode, '');
  ME = null; myCode = null; S = null; urlCode = '';
  const u = new URL(location.href); u.searchParams.delete('m'); history.replaceState(null, '', u);
  closeDecks(); closeMenu(); closeZoom();
  $('#lobby').hidden = true; $('#app').hidden = true; $('#opening').hidden = true; $('#winner').hidden = true;
  $('#joinCode').value = '';
  showJoin();
  $('#joinErr').textContent = message || '';
}
socket.on('removed', r => backToJoin(r && r.byHost ? 'The host removed you from that match.' : ''));
socket.on('catalog', c => { CAT = c || {}; for (const k in els) els[k]._sig = null; lastLogRev = -1; if (S && !drag && !box) render(); });
socket.on('state', st => { if (drag || box) { pending = st; return; } S = st; render(); });

// ------------------------------------------------------------------ card data helpers
const infoOf = c => (c && c.key ? CAT[c.key] || { name: '…', images: [] } : null);
function faceOf(c) {
  const i = infoOf(c);
  if (!i) return null;
  if (i.faces) return i.faces[c.flipped && i.images && i.images.length > 1 ? 1 : 0];
  return i;
}
function nameOf(c) {
  if (c.kind === 'marker') return c.label || 'Counter';
  if (c.hidden || !c.key) return 'Face-down card';
  const f = faceOf(c);
  return (f && f.name) || infoOf(c).name;
}
function imgOf(c, size = 'normal') {
  const i = infoOf(c);
  if (!i || !i.images || !i.images.length) return null;
  const im = i.images[c.flipped && i.images[1] ? 1 : 0];
  return im ? proxied(im[size] || im.normal) : null;
}
const canFlip = c => { const i = infoOf(c); return !!(i && i.images && i.images.length > 1); };
// Power/toughness with counters and adjustments. Wildcards like * or 1+* count as 0 (or the number
// in front), and keep showing the * until something changes them; then the plain number shows.
function ptOf(c) {
  let base;
  if (c.faceDown || c.hidden) base = { power: '2', toughness: '2' };
  else { base = faceOf(c); if (!base || base.power == null) return null; }
  const ctr = c.counters || {};
  const mod = (ctr['+1/+1'] || 0) - (ctr['-1/-1'] || 0);
  const adj = c.ptAdj || [0, 0];
  const dp = mod + adj[0], dt = mod + adj[1];
  const side = (raw, d) => {
    const str = String(raw ?? '0');
    const wild = str.includes('*');
    const num = parseInt(str, 10);
    const value = (Number.isNaN(num) ? 0 : num) + d;
    return { value, label: wild && d === 0 ? str : String(value) };
  };
  const P = side(base.power, dp), T = side(base.toughness, dt);
  return { p: P.value, t: T.value, pl: P.label, tl: T.label, mod: Math.sign(dp + dt) };
}
function fieldOf(c, depth = 0) {
  const host = c.attachedTo && S.cards[c.attachedTo];
  return host && depth < 8 ? fieldOf(host, depth + 1) : c.controller;
}
const shortCtr = k => (k === '+1/+1' ? '+1' : k === '-1/-1' ? '−1' : k.length > 7 ? k.slice(0, 6) + '…' : k);

// ------------------------------------------------------------------ card elements
function cardInner(c) {
  if (c.kind === 'marker') {
    return `<div class="mk"><div class="mk-label">${esc(c.label || 'Counter')}</div><div class="mk-val">${c.value}</div>` +
      `<div class="mk-btns nodrag"><button data-mk="-1">−</button><button data-mk="1">+</button></div></div>`;
  }
  let html;
  if (c.hidden) html = '<div class="back"></div>';
  else {
    const i = infoOf(c), f = faceOf(c) || {};
    html = `<div class="ph"><b>${esc(f.name || i.name)}</b><span>${esc(f.typeLine || '')}</span>` +
      (f.power != null ? `<em>${esc(f.power)}/${esc(f.toughness)}</em>` : f.loyalty != null ? `<em>◆ ${esc(f.loyalty)}</em>` : '') + '</div>';
    const src = imgOf(c);
    if (src) html += `<img src="${src}" alt="" draggable="false" loading="lazy">`;
    if (c.faceDown) html += '<div class="fd-tag">face down</div>';
  }
  if (c.token) html += `<div class="tok">${(infoOf(c)?.typeLine || '').includes('Token') ? 'token' : 'copy'}</div>`;
  if (c.zone === 'battlefield') {
    const ctr = Object.entries(c.counters || {});
    if (ctr.length) {
      html += '<div class="ctrs nodrag">' + ctr.map(([k, v]) =>
        `<span class="ctr ${k === 'loyalty' ? 'loy' : ''}" data-ctr="${esc(k)}" title="${esc(k)}: click +1, right-click −1">${v}: ${esc(k === 'loyalty' ? 'Loyalty' : k)}</span>`).join('') + '</div>';
    }
    const pt = ptOf(c);
    if (pt) html += `<div class="pt ${pt.mod > 0 ? 'up' : pt.mod < 0 ? 'down' : ''}">${esc(pt.pl)}/${esc(pt.tl)}</div>`;
  }
  if (c.zone === 'command' && c.tax) html += `<div class="taxb" title="Commander tax">+${c.tax}</div>`;
  return html;
}
function cardEl(c) {
  let el = els[c.iid];
  if (!el) { el = document.createElement('div'); el.className = 'card'; el.dataset.iid = c.iid; els[c.iid] = el; }
  const sig = JSON.stringify([c.key, c.flipped, c.faceDown, c.hidden, c.counters, c.ptAdj, c.kind, c.label, c.value, c.token, c.zone, c.tax]);
  if (el._sig !== sig) { el._sig = sig; el.innerHTML = cardInner(c); }
  el.dataset.zone = c.zone;
  el.classList.toggle('tapped', !!c.tapped && c.zone === 'battlefield');
  el.classList.toggle('selected', sel.has(c.iid));
  el.classList.toggle('marker', c.kind === 'marker');
  return el;
}
document.addEventListener('error', e => { if (e.target.tagName === 'IMG' && e.target.closest('.card')) e.target.remove(); }, true);

// ------------------------------------------------------------------ rendering
function render() {
  if (!S) return;
  if (ME && S.me === ME && !S.players[ME]) { ME = null; store('mtg.pid', ''); $('#join').hidden = false; } // removed from the table
  trackChat();
  const inLobby = S.stage === 'lobby';
  $('#lobby').hidden = !inLobby;
  $('#app').hidden = inLobby;
  if (!$('#decks').hidden) renderDecks();
  if (inLobby) { $('#opening').hidden = true; $('#winner').hidden = true; winnerHidden = false; renderLobby(); return; }
  for (const id of [...sel]) if (!S.cards[id] || S.cards[id].zone !== 'battlefield') sel.delete(id);
  const placed = new Set();
  renderBattlefield(placed);
  renderHome(placed);
  renderPanel(placed);
  for (const [iid, el] of Object.entries(els)) {
    if (!S.cards[iid]) { el.remove(); delete els[iid]; } else if (!placed.has(iid)) el.remove();
  }
  renderLog();
  renderSelStats();
  renderOpening();
  renderWinner();
  const tp = S.players[S.turn.playerId];
  const nx = S.players[nextPlayer()];
  $('#turnInfo').innerHTML = tp ? `Turn ${S.turn.number} · <b style="--tc:${tp.color}">${esc(tp.name)}</b>${nx && nx !== tp ? ` · next <b style="--tc:${nx.color}">${esc(nx.name)}</b>` : ''}` : 'No turns yet';
  const et = $('#endTurnBtn');
  if (et) {
    const mine = S.turn.playerId === ME;
    et.classList.toggle('glow', mine && S.stage === 'game');
    et.classList.toggle('idle', !mine && !S.isHost);
    et.title = mine ? 'End your turn: the next player untaps and draws (N)'
      : S.isHost ? `It’s ${tp ? tp.name : 'nobody'}’s turn. As host you can end it for them.` : `It’s ${tp ? tp.name : 'nobody'}’s turn`;
  }
}
function roman(n) {
  const map = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let out = '';
  for (const [v, r] of map) while (n >= v) { out += r; n -= v; }
  return out;
}
let winnerHidden = false;
function renderWinner() {
  const el = $('#winner');
  const over = S.stage === 'over';
  if (!over) winnerHidden = false;
  el.hidden = !over || winnerHidden;
  if (over) {
    const w = S.players[S.winner];
    const info = w && w.avatarKey && CAT[w.avatarKey];
    const im = info && info.images && info.images[0];
    const html = `<div class="win-inner">
      ${w ? (im ? `<img class="win-card" src="${proxied(im.large || im.normal)}" alt="">` : `<div class="win-card blank" style="--pc:${w.color}">${esc(w.name.slice(0, 1).toUpperCase())}</div>`) : ''}
      <h1>${w ? `<span style="color:${w.color}">${esc(w.name)}</span> wins` : 'It’s a draw'}</h1>
      ${w ? `<p class="muted">${w.deckName ? esc(w.deckName) + ' · ' : ''}${w.wins} win${w.wins === 1 ? '' : 's'} at this table</p>` : ''}
      <div class="row center">${S.isHost ? '<button class="primary big" data-ui="returnLobby">Return to lobby</button>' : '<span class="muted">Waiting for the host to return to the lobby…</span>'}
        <button class="big" data-ui="winHide">Look at the table</button></div></div>`;
    setHtml(el, html);
  }
  if (over && winnerHidden) $('#turnInfo').innerHTML = 'Match over · <a href="#" data-ui="winShow">show result</a>';
}
// Turn order follows the seats (join order), going round from whoever is active.
function nextPlayer() {
  const seated = S.order.filter(p => S.players[p] && S.players[p].phase !== 'idle' && !S.players[p].resigned);
  if (!seated.length) return null;
  const i = seated.indexOf(S.turn.playerId);
  return seated[(i + 1) % seated.length];
}

function seats() {
  const o = S.order.filter(p => S.players[p]);
  const i = o.indexOf(ME);
  if (i < 0) return { opps: o, mine: null };
  return { opps: [...o.slice(i + 1), ...o.slice(0, i)], mine: ME };
}
function sectionFor(pid) {
  if (sections[pid]) return sections[pid];
  const root = document.createElement('div'); root.className = 'section'; root.dataset.pid = pid;
  const head = document.createElement('div'); head.className = 'sec-head';
  const field = document.createElement('div'); field.className = 'field'; field.dataset.pid = pid;
  root.append(head, field);
  new ResizeObserver(() => sizeField(field)).observe(field);
  return (sections[pid] = { root, head, field, headSig: '' });
}
function sizeField(field) {
  const w = field.clientWidth;
  if (!w) return;
  const cw = Math.max(34, Math.min(focusPid ? 150 : 100, w * (focusPid ? 0.085 : 0.062)));
  field.style.setProperty('--cw', cw + 'px');
  field.style.setProperty('--ch', cw * 1.396 + 'px');
}

function renderBattlefield(placed) {
  const bf = $('#battlefield');
  const { opps, mine } = seats();
  if (focusPid && !S.players[focusPid]) { focusPid = null; focusPinned = false; }
  const rows = [];
  if (focusPid) rows.push([focusPid]);
  else {
    const perRow = opps.length <= 3 ? Math.max(1, opps.length) : Math.ceil(opps.length / 2);
    for (let i = 0; i < opps.length; i += perRow) rows.push(opps.slice(i, i + perRow));
    if (mine) rows.push([mine]);
  }
  const frag = document.createDocumentFragment();
  rows.forEach((r, ri) => {
    const row = document.createElement('div');
    row.className = 'bfrow' + (!focusPid && mine && ri === rows.length - 1 && rows.length > 1 ? ' mine' : '');
    for (const pid of r) row.appendChild(sectionFor(pid).root);
    frag.appendChild(row);
  });
  bf.replaceChildren(frag);
  bf.classList.toggle('focused', !!focusPid);
  for (const pid of Object.keys(sections)) if (!S.players[pid]) delete sections[pid];
  for (const r of rows) for (const pid of r) updateSection(pid, placed);
}

function updateSection(pid, placed) {
  const s = sections[pid], p = S.players[pid], z = S.zones[pid] || {};
  s.root.style.setProperty('--pc', p.color);
  s.root.classList.toggle('active', S.turn.playerId === pid);
  s.root.classList.toggle('offline', !p.connected);
  s.root.classList.toggle('resigned', !!p.resigned);
  s.root.classList.toggle('out', !!(p.eliminated || p.resigned));
  s.root.dataset.outText = p.eliminated ? 'Eliminated' : p.resigned ? 'Resigned' : '';
  const cnt = v => (Array.isArray(v) ? v.length : v || 0);
  const cmds = Object.values(S.cards).filter(c => c.isCommander && c.owner !== pid);
  const dmg = p.cmdDmg || {};
  const phase = p.eliminated ? '<span class="phase out">eliminated</span>' : p.resigned ? '<span class="phase out">resigned</span>' : p.phase === 'deciding' ? `<span class="phase">choosing a hand · ${p.mulligans} mull</span>`
    : p.phase === 'bottoming' ? `<span class="phase">bottoming ${p.bottomNeeded}</span>` : '';
  const head =
    `<span class="pname">${esc(p.name)}${p.wins ? ` <span class="roman">${roman(p.wins)}</span>` : ''}${p.connected ? '' : ' <i>(away)</i>'}</span>` +
    `<span class="life" title="Life: shift-click for ±5"><button data-a="life" data-pid="${pid}" data-d="-1">−</button><b>${p.life}</b><button data-a="life" data-pid="${pid}" data-d="1">+</button></span>` +
    (pid === ME && p.life <= 0 && !p.eliminated && !p.resigned && S.stage === 'game' ? '<button class="skull" data-ui="eliminate" title="Out of life: click to leave the match (Ctrl+Z undoes)">☠</button>' : '') +
    `<span class="chip ${p.poison ? 'hot' : ''}" data-a="poison" data-pid="${pid}" title="Poison: click +1, right-click −1">Poison ${p.poison}</span>` +
    cmds.map(c => `<span class="chip cmd ${dmg[c.iid] ? 'hot' : ''}" data-a="cmd" data-pid="${pid}" data-from="${c.iid}" style="--cc:${S.players[c.owner]?.color || '#888'}" title="Commander damage from ${esc(nameOf(c))}: click +1, right-click −1 (also changes life)">⚔ ${esc(short(nameOf(c)))} ${dmg[c.iid] || 0}</span>`).join('') +
    phase +
    `<span class="zones"><span class="zc" title="Cards in hand">Hand ${cnt(z.hand)}</span><span class="zc" title="Library">Lib ${cnt(z.library)}</span>` +
    `<span class="zc link" data-zone="graveyard" data-pid="${pid}">GY ${cnt(z.graveyard)}</span>` +
    `<span class="zc link" data-zone="exile" data-pid="${pid}">Exile ${cnt(z.exile)}</span>` +
    `<span class="zc link" data-zone="command" data-pid="${pid}">Cmd ${cnt(z.command)}</span></span>`;
  if (head !== s.headSig) { s.head.innerHTML = head; s.headSig = head; }

  const onField = Object.values(S.cards).filter(c => c.zone === 'battlefield' && fieldOf(c) === pid);
  const att = {};
  for (const c of onField) if (c.attachedTo && S.cards[c.attachedTo]) (att[c.attachedTo] = att[c.attachedTo] || []).push(c);
  for (const list of Object.values(att)) list.sort((a, b) => a.z - b.z);
  const X = x => `min(${(x * 100).toFixed(3)}%, calc(100% - var(--cw)))`;
  const Y = y => `min(${(y * 100).toFixed(3)}%, calc(100% - var(--ch)))`;
  const zOf = c => {
    const host = c.attachedTo && S.cards[c.attachedTo];
    return host ? zOf(host) - 1 - att[host.iid].indexOf(c) : c.z * 10;
  };
  for (const c of onField) {
    const el = cardEl(c);
    const host = c.attachedTo && S.cards[c.attachedTo];
    if (host) {
      let root = host; while (root.attachedTo && S.cards[root.attachedTo]) root = S.cards[root.attachedTo];
      const i = att[host.iid].indexOf(c) + 1;
      const dir = root.y < 0.2 ? 1 : -1; // tuck behind, peeking above (or below near the top edge)
      el.style.left = `calc(${X(root.x)} + var(--cw) * ${0.04 * i})`;
      el.style.top = `calc(${Y(root.y)} + var(--ch) * ${0.2 * i * dir})`;
    } else {
      el.style.left = X(c.x);
      el.style.top = Y(c.y);
    }
    el.style.zIndex = zOf(c);
    if (el.parentNode !== s.field) s.field.appendChild(el);
    placed.add(c.iid);
  }
}

function renderHome(placed) {
  const meP = ME && S.players[ME];
  $('#home').classList.toggle('nome', !meP);
  if (!meP) return;
  const z = S.zones[ME] || { library: 0, hand: [], graveyard: [], exile: [], command: [] };
  const top = z.libTop && CAT[z.libTop.key];
  const topImg = top && top.images && top.images[0];
  const libHtml = (z.libTop
    ? (topImg ? `<img class="pile-card" src="${proxied(topImg.normal)}" draggable="false" alt="">` : `<div class="pile-card ph">${esc(top ? top.name : 'Top card')}</div>`) + '<div class="topeye" title="Only you can see this">top card</div>'
    : '<div class="pile-card back"></div>') + `<div class="pile-n">${z.library}</div><div class="pile-l">Library</div>`;
  setHtml($('#libpile'), libHtml);
  const pileTop = arr => {
    const c = arr.length && S.cards[arr[arr.length - 1]];
    if (!c) return '<div class="pile-card empty"></div>';
    const src = imgOf(c);
    return src ? `<img class="pile-card" src="${src}" draggable="false" alt="">` : `<div class="pile-card ph">${esc(nameOf(c))}</div>`;
  };
  $('#gypile').innerHTML = pileTop(z.graveyard) + `<div class="pile-n">${z.graveyard.length}</div><div class="pile-l">Graveyard</div>`;
  $('#expile').innerHTML = pileTop(z.exile) + `<div class="pile-n">${z.exile.length}</div><div class="pile-l">Exile</div>`;

  const cz = $('#cmdzone .zcards');
  for (const iid of z.command) { const c = S.cards[iid]; if (!c) continue; const el = cardEl(c); if (el.parentNode !== cz) cz.appendChild(el); placed.add(iid); }

  let mb = '';
  if (!meP.deckSize) mb = '<span>You’re watching this match.</span><button data-ui="deck">Choose a deck to join in</button>';
  else if (meP.phase === 'idle') mb = `<span>${esc(meP.deckName || 'Your deck')} is ready.</span><button class="primary" data-ui="start">Join this match: shuffle &amp; draw 7</button>`;
  const bar = $('#mullbar');
  if (bar._html !== mb) { bar.innerHTML = mb; bar._html = mb; bar.hidden = !mb; }
  $('#hand').classList.toggle('bottoming', meP.phase === 'bottoming');
  layoutHand(placed);
}
function layoutHand(placed) {
  if (!S || !ME || !S.zones[ME]) return;
  const hand = $('#hand');
  const ids = Array.isArray(S.zones[ME].hand) ? S.zones[ME].hand : [];
  const H = hand.clientHeight || 140;
  const cw = Math.min(118, Math.max(48, (H - 2) / 1.396));
  hand.style.setProperty('--cw', cw + 'px');
  hand.style.setProperty('--ch', cw * 1.396 + 'px');
  const W = hand.clientWidth || 600;
  const step = ids.length > 1 ? Math.min(cw + 6, (W - cw) / (ids.length - 1)) : 0;
  ids.forEach((iid, i) => {
    const c = S.cards[iid];
    if (!c) return;
    const el = cardEl(c);
    el.style.left = i * step + 'px';
    el.style.top = '0px';
    el.style.zIndex = i + 1;
    if (el.parentNode !== hand) hand.appendChild(el);
    if (placed) placed.add(iid);
  });
}
new ResizeObserver(() => layoutHand()).observe($('#hand'));

// ------------------------------------------------------------------ side panel (zones, tokens, deck, help)
const zoneTitle = { graveyard: 'Graveyard', exile: 'Exile', command: 'Command zone' };
function openPanel(p) {
  if (panel && panel.type === 'lib' && libView && p.type !== 'lib') { if (libView.mode === 'all') act('shuffle'); libView = null; }
  panel = p; panelSig = ''; render();
}
function closePanel() {
  if (panel && panel.type === 'lib' && libView) { if (libView.mode === 'all') act('shuffle'); libView = null; }
  panel = null; panelSig = ''; render();
}
function togglePanel(p) { if (panel && JSON.stringify(panel) === JSON.stringify(p)) closePanel(); else openPanel(p); }

function renderPanel(placed) {
  const el = $('#panel');
  if (!panel || (panel.type === 'zone' && !S.players[panel.pid])) { el.hidden = true; el.innerHTML = ''; panelSig = ''; panel = null; return; }
  el.hidden = false;
  if (panel.type === 'zone') {
    const sig = `zone:${panel.pid}:${panel.zone}`;
    if (sig !== panelSig) {
      el.innerHTML = `<div class="ph-head"><b>${esc(S.players[panel.pid].name)} · ${zoneTitle[panel.zone]}</b>` +
        `<span class="muted">Newest first. Drag cards out, hold to read, right-click for options.</span><button data-ui="close">Close</button></div>` +
        `<div class="zone-grid" data-drop="${panel.zone}"></div>`;
      panelSig = sig;
    }
    const grid = el.querySelector('.zone-grid');
    const arr = (S.zones[panel.pid] && S.zones[panel.pid][panel.zone]) || [];
    [...arr].reverse().forEach(iid => { const c = S.cards[iid]; if (!c) return; grid.appendChild(cardEl(c)); placed.add(iid); });
    let empty = grid.querySelector('.muted');
    if (!arr.length && !empty) grid.insertAdjacentHTML('beforeend', '<span class="muted">Empty.</span>');
    if (arr.length && empty) empty.remove();
  } else if (panel.type === 'tokens') renderTokensPanel(el);
  else if (panel.type === 'help' && panelSig !== 'help') { el.innerHTML = HELP_HTML; panelSig = 'help'; }
  else if (panel.type === 'lib' && libView) renderLibPanel(el);
}

function tokenTiles(keys, emptyMsg) {
  if (!keys.length) return `<span class="muted">${emptyMsg}</span>`;
  return keys.map(k => {
    const i = CAT[k];
    if (!i) return '';
    const im = i.images && i.images[0];
    return `<button class="tok-tile" data-tok="${esc(k)}" title="${esc(i.name)} · ${esc(i.typeLine)}">` +
      (im ? `<img src="${proxied(im.normal)}" draggable="false" alt="">` : '') +
      `<span>${esc(i.name)}${i.power != null ? ` ${esc(i.power)}/${esc(i.toughness)}` : ''}</span></button>`;
  }).join('');
}
function renderTokensPanel(el) {
  if (panelSig !== 'tokens') {
    el.innerHTML = `<div class="ph-head"><b>Tokens &amp; counters</b><span class="muted">Tip: hover any card and press C to copy it.</span><button data-ui="close">Close</button></div>
      <div class="tok-controls">
        <label>Quantity <input id="tokQty" type="number" min="1" max="200" value="1"></label>
        <label>Create for <select id="tokFor"></select></label>
      </div>
      <div class="tok-sec"><h4>Made by your deck</h4><div id="tokDeck" class="tok-grid"></div></div>
      <div class="tok-sec"><h4>Search every token</h4>
        <form id="tokSearch"><input id="tokQ" placeholder="Treasure, Bird, Zombie, Elemental…" autocomplete="off"><button>Search</button></form>
        <div id="tokRes" class="tok-grid"></div></div>
      <div class="tok-sec"><h4>Generic counter</h4>
        <form id="mkForm"><input id="mkLabel" placeholder="What it tracks: Goblins, Storm, Experience…" autocomplete="off"><input id="mkVal" type="number" min="0" value="1"><button>Add to battlefield</button></form></div>`;
    panelSig = 'tokens';
    $('#tokSearch').addEventListener('submit', async e => {
      e.preventDefault();
      const q = $('#tokQ').value.trim();
      if (!q) return;
      $('#tokRes').innerHTML = '<span class="muted">Searching…</span>';
      const r = await act('searchTokens', { q });
      tokenSearchKeys = r.keys || [];
      $('#tokRes').innerHTML = tokenTiles(tokenSearchKeys, 'No tokens found.');
    });
    $('#mkForm').addEventListener('submit', e => {
      e.preventDefault();
      act('createMarker', { label: $('#mkLabel').value, value: Number($('#mkVal').value) || 0, forPid: $('#tokFor').value });
    });
  }
  const forSel = $('#tokFor');
  const cur = forSel.value || ME;
  const opts = S.order.filter(p => S.players[p]).map(p => `<option value="${p}" ${p === cur ? 'selected' : ''}>${esc(S.players[p].name)}${p === ME ? ' (you)' : ''}</option>`).join('');
  if (forSel._html !== opts) { forSel.innerHTML = opts; forSel._html = opts; }
  const deckHtml = tokenTiles((S.players[ME] && S.players[ME].deckTokens) || [], 'None found. Load a deck, or search below.');
  const td = $('#tokDeck');
  if (td._html !== deckHtml) { td.innerHTML = deckHtml; td._html = deckHtml; }
}
function createTok(key) {
  act('createToken', { key, n: Number($('#tokQty')?.value) || 1, forPid: $('#tokFor')?.value || ME });
}

// ------------------------------------------------------------------ decks dialog (lobby and match)
let decksTab = null, decksSig = '';
function openDecks(tab) { decksTab = tab; decksSig = ''; $('#decks').hidden = false; renderDecks(); }
function closeDecks() { decksTab = null; decksSig = ''; $('#decks').hidden = true; }
function avatarArt(key) {
  const i = key && CAT[key];
  const im = i && i.images && i.images[0];
  return im ? proxied(im.art || im.normal) : null;
}
function setHtml(el, html) { if (el && el._html !== html) { el.innerHTML = html; el._html = html; } }
function libListHtml(mode) {
  const lib = S.library || [];
  if (!lib.length) return `<p class="muted">The library is empty. ${mode === 'choose' ? 'Import a deck and keep “Also save to the library” ticked to add it.' : 'Add one with the form beside this list.'}</p>`;
  const mine = S.players[ME];
  return lib.map(d => {
    const art = avatarArt(d.avatarKey);
    const current = mine && mine.deckName === d.name && mine.deckSize;
    return `<div class="libdeck ${current ? 'current' : ''}">
      <div class="libart" ${art ? `style="background-image:url('${art}')"` : ''}></div>
      <div class="libinfo"><b>${esc(d.name)}</b><span class="muted">${d.count} cards${d.commanders.length ? ' · ' + esc(d.commanders.join(' & ')) : ''}${d.url ? ' · Archidekt' : ''}</span></div>
      ${mode === 'choose' ? `<button class="${current ? '' : 'primary'}" data-ui="libUse" data-id="${d.id}">${current ? 'Chosen' : 'Use'}</button>` : ''}
      ${mode === 'library' && d.url ? `<button data-ui="libRefresh" data-id="${d.id}" title="Re-download from Archidekt">Update</button>` : ''}
      ${mode === 'library' && S.isHost ? `<button class="danger" data-ui="libRemove" data-id="${d.id}" title="Remove from the library">✕</button>` : ''}
    </div>`;
  }).join('');
}
function renderDecks() {
  if (!decksTab || !S) return;
  const body = $('#dbody');
  document.querySelectorAll('#decks [data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === decksTab));
  if (decksSig !== decksTab) {
    decksSig = decksTab;
    if (decksTab === 'choose') {
      body.innerHTML = `<div id="dMine"></div>
        <div class="dcols">
          <section><h4>From the library</h4><div id="dLib" class="liblist"></div></section>
          <section>
            <h4>Import a deck</h4>
            <label>Archidekt link <span class="muted">The deck must be public.</span></label>
            <div class="row nowrap"><input id="deckUrl" placeholder="https://archidekt.com/decks/123456/my-deck" autocomplete="off"><button class="primary" data-ui="loadUrl">Load</button></div>
            <label>…or paste a list <span class="muted">One card per line, like "1 Sol Ring". Archidekt's text export works.</span></label>
            <textarea id="deckText" spellcheck="false" placeholder="1 Krenko, Mob Boss [Commander]&#10;1 Sol Ring&#10;35 Mountain"></textarea>
            <div class="row nowrap"><input id="deckName" placeholder="Deck name" autocomplete="off"><input id="cmdText" placeholder="Commander, if not tagged" autocomplete="off"></div>
            <div class="row"><button class="primary" data-ui="loadDeck">Load list</button><button data-ui="testDeck">Fill in a test deck</button>
              <label class="check"><input type="checkbox" id="deckSave" checked> Also save to the library</label></div>
            <div id="deckStatus" class="muted"></div>
          </section>
        </div>`;
      $('#deckText').value = store('mtg.deckText') || '';
      $('#cmdText').value = store('mtg.cmdText') || '';
      $('#deckUrl').value = store('mtg.deckUrl') || '';
    } else if (decksTab === 'library') {
      body.innerHTML = `<div class="dcols">
          <section><h4>Decks in the library</h4><div id="dLib" class="liblist"></div><p class="muted">Anyone can add or update decks. Only the host can remove them.</p></section>
          <section>
            <h4>Add to the library</h4>
            <label>Archidekt link</label>
            <div class="row nowrap"><input id="libUrl" placeholder="https://archidekt.com/decks/123456/my-deck" autocomplete="off"><button class="primary" data-ui="libAddUrl">Add</button></div>
            <label>…or paste a list</label>
            <textarea id="libText" spellcheck="false" placeholder="1 Krenko, Mob Boss [Commander]&#10;1 Sol Ring&#10;35 Mountain"></textarea>
            <div class="row nowrap"><input id="libName" placeholder="Deck name" autocomplete="off"><input id="libCmd" placeholder="Commander, if not tagged" autocomplete="off"></div>
            <div class="row"><button class="primary" data-ui="libAddList">Add list</button></div>
            <div id="libStatus" class="muted"></div>
          </section>
        </div>`;
    } else {
      body.innerHTML = `<div class="dcols">
          <section><h4>You</h4>
            <div class="row nowrap"><input id="renameIn" maxlength="24" placeholder="Your name"><button data-ui="rename">Rename</button></div>
            <div id="dJoin"></div>
          </section>
          <section><h4>Seats <span class="muted">(turn order)</span></h4><div id="seatList"></div><div id="dHost"></div></section>
        </div>`;
      $('#renameIn').value = (S.players[ME] && S.players[ME].name) || '';
    }
  }
  if (decksTab === 'choose' || decksTab === 'library') setHtml($('#dLib'), libListHtml(decksTab));
  if (decksTab === 'choose') {
    const m = S.players[ME];
    const art = m && avatarArt(m.avatarKey);
    setHtml($('#dMine'), m && m.deckSize
      ? `<div class="mydeck"><div class="libart big" ${art ? `style="background-image:url('${art}')"` : ''}></div><div><span class="muted">Your deck</span><b>${esc(m.deckName || 'Unnamed deck')}</b><span class="muted">${m.deckSize} cards</span></div></div>`
      : '<div class="mydeck empty muted">Pick a deck from the library or import one. Your commander becomes your picture in the lobby.</div>');
  }
  if (decksTab === 'table') {
    const seatHtml = S.order.filter(p => S.players[p]).map((p, i) => {
      const q = S.players[p];
      return `<div class="seat"><span class="muted">${i + 1}.</span><i style="background:${q.color}"></i>${esc(q.name)}${p === ME ? ' (you)' : ''}${q.isHost ? ' <span class="hosttag">host</span>' : ''} <span class="muted">${q.connected ? esc(q.deckName || '') : 'away'}</span>` +
        (p === ME || S.isHost ? `<button data-ui="kick" data-pid="${p}" style="margin-left:auto;padding:1px 8px">${p === ME ? 'Leave' : 'Remove'}</button>` : '') + '</div>';
    }).join('');
    setHtml($('#seatList'), seatHtml);
    const m = S.players[ME];
    setHtml($('#dJoin'), S.stage === 'game' && m && m.phase === 'idle'
      ? (m.deckSize ? '<div class="row"><button class="primary" data-ui="start">Join this match: shuffle &amp; draw 7</button></div>' : '<p class="muted">Choose a deck to join this match.</p>')
      : '');
    setHtml($('#dHost'), S.isHost && S.stage === 'game'
      ? '<div class="row" style="margin-top:12px"><button class="danger" data-ui="reset">End match &amp; return to lobby</button></div><p class="muted">Clears every board and the log. Decks stay chosen.</p>' : '');
  }
}
function deckStatus(r, sel = '#deckStatus') {
  const st = $(sel);
  if (!st) return;
  if (!r.ok) { st.textContent = ''; return; }
  if (r.entry) { st.textContent = `Added “${r.entry.name}” (${r.entry.count} cards) to the library.`; return; }
  st.innerHTML = esc(`Loaded ${r.name ? `“${r.name}”, ` : ''}${r.count} cards${r.commanders ? `, ${r.commanders} commander` : ''}.`) +
    (r.saved ? ' Saved to the library.' : '') +
    (r.offline ? ' <b>Couldn’t reach Scryfall, so cards are text-only.</b>' : '') +
    (r.notFound && r.notFound.length ? ` Not found: ${esc(r.notFound.join(', '))}` : '');
}

// ------------------------------------------------------------------ lobby
const blobs = {};
let blobDrag = null, lastMoveSent = 0;
const chatSeen = {};
let chatPrimed = false;
const BUBBLE_MS = 6000;
function trackChat() {
  const now = Date.now();
  for (const m of S.chat || []) if (!(m.id in chatSeen)) { chatSeen[m.id] = chatPrimed ? now : 0; if (chatPrimed) setTimeout(() => S && S.stage === 'lobby' && renderLobby(), BUBBLE_MS + 50); }
  chatPrimed = true;
}
function renderLobby() {
  const room = $('#room');
  const ids = S.order.filter(p => S.players[p]);
  const now = Date.now();
  const lastMsg = {};
  for (const m of S.chat || []) if (now - chatSeen[m.id] < BUBBLE_MS) lastMsg[m.pid] = m;
  for (const pid of ids) {
    const p = S.players[pid];
    let b = blobs[pid];
    if (!b) { b = document.createElement('div'); b.className = 'blob'; b.dataset.pid = pid; blobs[pid] = b; }
    const art = avatarArt(p.avatarKey);
    const ready = p.deckSize > 0;
    const html = `<div class="bubble" ${lastMsg[pid] ? '' : 'hidden'}>${esc(lastMsg[pid] ? lastMsg[pid].text : '')}</div>
      ${p.lastWinner ? '<div class="crown" title="Won the last match">♛</div>' : ''}
      <div class="avatar" style="--pc:${p.color};${art ? `background-image:url('${art}')` : ''}">${art ? '' : `<span>${esc(p.name.slice(0, 1).toUpperCase())}</span>`}</div>
      <div class="bname" style="color:${p.color}">${esc(p.name)}${p.wins ? ` <span class="roman">${roman(p.wins)}</span>` : ''}${pid === ME ? ' <i>(you)</i>' : ''}</div>
      <div class="bdeck">${ready ? esc(p.deckName || 'Deck chosen') : 'choosing a deck…'}</div>
      ${S.isHost && pid !== ME ? `<button class="bkick" data-ui="kickPlayer" data-pid="${pid}" title="Remove ${esc(p.name)} from the match">✕</button>` : ''}
      <div class="btags">${p.isHost ? '<span class="hosttag">host</span>' : ''}${ready ? '<span class="readytag">ready</span>' : ''}${p.connected ? '' : '<span class="awaytag">away</span>'}</div>`;
    setHtml(b, html);
    b.classList.toggle('me', pid === ME);
    b.classList.toggle('away', !p.connected);
    if (!(blobDrag && blobDrag.pid === pid)) { b.style.left = (p.lobbyPos ? p.lobbyPos.x : 0.5) * 100 + '%'; b.style.top = (p.lobbyPos ? p.lobbyPos.y : 0.5) * 100 + '%'; }
    if (b.parentNode !== room) room.appendChild(b);
  }
  for (const pid of Object.keys(blobs)) if (!S.players[pid]) { blobs[pid].remove(); delete blobs[pid]; }

  const connected = ids.filter(p => S.players[p].connected);
  const waiting = connected.filter(p => !S.players[p].deckSize);
  const startBtn = $('#startBtn');
  startBtn.hidden = !S.isHost;
  startBtn.disabled = waiting.length > 0;
  startBtn.title = waiting.length ? `Waiting on: ${waiting.map(p => S.players[p].name).join(', ')}` : 'Deal everyone in';
  const meP = S.players[ME];
  $('#lobbyWait').innerHTML = S.isHost
    ? (waiting.length ? `<span class="muted">Waiting on ${esc(waiting.map(p => S.players[p].name).join(', '))} to choose a commander</span>` : '<span class="ok">Everyone’s ready</span>')
    : `<span class="muted">${waiting.length ? `Waiting on ${esc(waiting.map(p => S.players[p].name).join(', '))}` : 'Waiting for the host to start'}</span>`;
  $('#lobbyHint').textContent = meP && !meP.deckSize ? 'Choose a commander to get ready. Drag yourself around the room, and say hi in the chat.' : 'Drag yourself around the room. Seats and turn order follow the order people joined.';
  $('#lobbyCount').textContent = `${connected.length} here`;
  $('#lobbyCode').textContent = myCode || '';
  renderChat();
}
function renderChat() {
  const list = $('#chatList');
  const html = (S.chat || []).map(m => {
    const p = S.players[m.pid];
    return `<div class="cmsg"><b style="color:${p ? p.color : '#999'}">${esc(p ? p.name : 'Someone')}</b> ${esc(m.text)}</div>`;
  }).join('') || '<p class="muted" style="text-align:center;margin-top:20px">No messages yet.</p>';
  if (list._html === html) return;
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  list.innerHTML = html; list._html = html;
  if (atBottom || !list._scrolled) { list.scrollTop = list.scrollHeight; list._scrolled = true; }
}
$('#room').addEventListener('pointerdown', e => {
  const b = e.target.closest('.blob.me');
  if (!b || e.button !== 0) return;
  e.preventDefault();
  const r = $('#room').getBoundingClientRect(), br = b.getBoundingClientRect();
  blobDrag = { pid: ME, el: b, ox: e.clientX - (br.left + br.width / 2), oy: e.clientY - (br.top + br.height / 2), r };
  b.classList.add('dragging');
  b.setPointerCapture(e.pointerId);
});
$('#room').addEventListener('pointermove', e => {
  if (!blobDrag) return;
  const { r } = blobDrag;
  const x = Math.max(0.04, Math.min(0.96, (e.clientX - blobDrag.ox - r.left) / r.width));
  const y = Math.max(0.1, Math.min(0.9, (e.clientY - blobDrag.oy - r.top) / r.height));
  blobDrag.x = x; blobDrag.y = y;
  blobDrag.el.style.left = x * 100 + '%'; blobDrag.el.style.top = y * 100 + '%';
  if (Date.now() - lastMoveSent > 80) { lastMoveSent = Date.now(); socket.emit('act', { type: 'lobbyMove', x, y }, () => {}); }
});
const endBlobDrag = () => {
  if (!blobDrag) return;
  const d = blobDrag; blobDrag = null;
  d.el.classList.remove('dragging');
  if (d.x != null) { if (S.players[ME]) S.players[ME].lobbyPos = { x: d.x, y: d.y }; socket.emit('act', { type: 'lobbyMove', x: d.x, y: d.y }, () => {}); }
};
$('#room').addEventListener('pointerup', endBlobDrag);
$('#room').addEventListener('pointercancel', endBlobDrag);
document.querySelectorAll('.chatForm').forEach(f => f.addEventListener('submit', e => {
  e.preventDefault();
  const inp = f.querySelector('input');
  const text = inp.value.trim();
  if (!text) return;
  inp.value = '';
  act('chat', { text });
}));

// ------------------------------------------------------------------ opening hand
let staged = new Set(), stagedKey = '';
function renderOpening() {
  const ov = $('#opening');
  const meP = ME && S.players[ME];
  const show = S.stage === 'game' && meP && meP.phase === 'deciding';
  ov.hidden = !show;
  if (!show) { staged.clear(); stagedKey = ''; return; }
  const hand = (S.zones[ME] && Array.isArray(S.zones[ME].hand) ? S.zones[ME].hand : []).filter(i => S.cards[i]);
  const key = ME + ':' + meP.mulligans;
  if (key !== stagedKey) { staged.clear(); stagedKey = key; }
  for (const i of [...staged]) if (!hand.includes(i)) staged.delete(i);
  const need = Math.max(0, meP.mulligans - 1);
  const mb = $('#mullBtn');
  mb.textContent = `Mulligan (${meP.mulligans})`;
  mb.disabled = meP.mulligans >= 7;
  mb.title = meP.mulligans >= 7 ? 'No mulligans left' : 'Put this hand on the bottom and take the next 7';
  $('#opNote').innerHTML = meP.mulligans === 0
    ? 'Your first mulligan is free.'
    : need === 0 ? 'Free mulligan used. Nothing needs to go on the bottom.'
    : `Drag <b>${need}</b> card${need === 1 ? '' : 's'} into “Bottom of library”, then play your hand.`;
  const inHand = hand.filter(i => !staged.has(i));
  const mid = (inHand.length - 1) / 2;
  const cardHtml = (iid, fan, idx) => {
    const c = S.cards[iid];
    const src = imgOf(c, 'large');
    const f = faceOf(c) || {};
    const t = fan ? `transform: rotate(${(idx - mid) * 4}deg) translateY(${Math.abs(idx - mid) ** 2 * 3}px)` : '';
    return `<div class="ocard" draggable="true" data-iid="${iid}" style="${t}"><div class="ph"><b>${esc(f.name || nameOf(c))}</b><span>${esc(f.typeLine || '')}</span></div>${src ? `<img src="${src}" draggable="false" alt="">` : ''}</div>`;
  };
  setHtml($('#opHand'), inHand.map((i, n) => cardHtml(i, true, n)).join('') || '<p class="muted">All your cards are in the bottom pile.</p>');
  setHtml($('#opBottom .op-drop-cards'), [...staged].map(i => cardHtml(i, false)).join(''));
  $('#opCount').textContent = need ? `${staged.size} / ${need}` : staged.size ? String(staged.size) : '';
  $('#opBottom').classList.toggle('done', need > 0 && staged.size === need);
  const others = S.order.filter(p => p !== ME && S.players[p] && S.players[p].phase !== 'idle').map(p => {
    const q = S.players[p];
    return `<span class="ochip" style="--pc:${q.color}">${esc(q.name)} · ${q.phase === 'deciding' ? `choosing${q.mulligans ? ` (mull ${q.mulligans})` : ''}` : 'ready'}</span>`;
  }).join('');
  setHtml($('#opOthers'), others);
}
function toggleStaged(iid, toBottom) {
  if (toBottom === undefined) toBottom = !staged.has(iid);
  if (toBottom) staged.add(iid); else staged.delete(iid);
  renderOpening();
}
let libHold = null, libHoldZoomed = false, libHoldIid = null;
$('#panel').addEventListener('pointerdown', e => {
  const lc = e.target.closest('.lcard');
  if (!lc || e.button !== 0) return;
  const c = cardById(lc.dataset.liid);
  libHoldIid = lc.dataset.liid; libHoldZoomed = false;
  libHold = setTimeout(() => { if (c) { libHoldZoomed = true; openZoom(c); } }, HOLD_MS);
});
// Holding the library pile while its top card is face up reads that card.
$('#libpile').addEventListener('pointerdown', e => {
  const top = S && S.zones[ME] && S.zones[ME].libTop;
  if (!top || e.button !== 0) return;
  libHoldIid = null; libHoldZoomed = false;
  libHold = setTimeout(() => { libHoldZoomed = true; swallowClick = true; openZoom({ key: top.key }); }, HOLD_MS);
});
document.addEventListener('pointerup', e => {
  if (!libHold) return;
  clearTimeout(libHold); libHold = null;
  if (libHoldZoomed) { if (!$('#zoom').classList.contains('persist')) closeZoom(); return; }
  // A plain click on a card in the search/peek window plays it.
  if (libHoldIid && e.target.closest && e.target.closest(`.lcard[data-liid="${libHoldIid}"]`)) smartPlay([libHoldIid]);
});
let opHold = null;
$('#opening').addEventListener('pointerdown', e => {
  const oc = e.target.closest('.ocard');
  if (!oc || e.button !== 0) return;
  const iid = oc.dataset.iid;
  opHold = { iid, zoomed: false, x: e.clientX, y: e.clientY, t: setTimeout(() => { if (opHold && S.cards[iid]) { opHold.zoomed = true; openZoom(S.cards[iid]); } }, HOLD_MS) };
});
$('#opening').addEventListener('pointerup', e => {
  if (!opHold) return;
  const h = opHold; opHold = null; clearTimeout(h.t);
  if (h.zoomed) { closeZoom(); return; }
  if (e.target.closest('.ocard') && Math.hypot(e.clientX - h.x, e.clientY - h.y) < 6) toggleStaged(h.iid); // a plain click also works
});
$('#opening').addEventListener('dragstart', e => {
  const oc = e.target.closest('.ocard');
  if (!oc) return;
  if (opHold) { clearTimeout(opHold.t); if (opHold.zoomed) closeZoom(); opHold = null; }
  e.dataTransfer.setData('text/plain', oc.dataset.iid);
  e.dataTransfer.effectAllowed = 'move';
  oc.classList.add('lifted');
});
$('#opening').addEventListener('dragend', e => { const oc = e.target.closest('.ocard'); if (oc) oc.classList.remove('lifted'); document.querySelectorAll('.op-over').forEach(x => x.classList.remove('op-over')); });
$('#opening').addEventListener('dragover', e => {
  const z = e.target.closest('[data-op]');
  if (!z) return;
  e.preventDefault();
  document.querySelectorAll('.op-over').forEach(x => x !== z && x.classList.remove('op-over'));
  z.classList.add('op-over');
});
$('#opening').addEventListener('drop', e => {
  const z = e.target.closest('[data-op]');
  if (!z) return;
  e.preventDefault();
  z.classList.remove('op-over');
  const iid = e.dataTransfer.getData('text/plain');
  if (iid && S.cards[iid]) toggleStaged(iid, z.dataset.op === 'bottom');
});
function notice(title, text) {
  return new Promise(res => {
    const m = $('#modal');
    m.innerHTML = `<div class="mbox"><h3>${esc(title)}</h3><p>${text}</p><div class="row"><button class="primary" data-x>OK</button></div></div>`;
    m.hidden = false;
    const b = m.querySelector('[data-x]');
    b.focus();
    b.onclick = () => { m.hidden = true; m.innerHTML = ''; res(); };
  });
}
async function playHand() {
  const meP = S.players[ME];
  const need = Math.max(0, meP.mulligans - 1);
  if (staged.size < need) return notice('Not quite yet', `Put <b>${need - staged.size}</b> more card${need - staged.size === 1 ? '' : 's'} on the bottom of your library first (${need} in total).`);
  if (staged.size > need) return notice('Too many cards', need ? `Only <b>${need}</b> card${need === 1 ? '' : 's'} should go on the bottom. Drag ${staged.size - need} back to your hand.` : 'You don’t need to put any cards on the bottom. Drag them back to your hand.');
  const r = await act('keepHand', { bottom: [...staged] });
  if (r.ok) { staged.clear(); stagedKey = ''; }
}

const HELP_HTML = `<div class="ph-head"><b>Controls</b><span class="muted">Hotkeys act on the card under your mouse (or the whole selection), or on the top card of the pile under your mouse.</span><button data-ui="close">Close</button></div>
<div class="help-grid">
<div><span>Play a card from your hand</span><kbd>click it</kbd></div>
<div><span>Read a card (only on your screen)</span><kbd>hold click</kbd></div>
<div><span>Tap / untap</span><kbd>click</kbd></div>
<div><span>Move</span><kbd>drag</kbd></div>
<div><span>Select several</span><kbd>ctrl+click · drag on empty field</kbd></div>
<div><span>Undo your last action</span><kbd>Ctrl+Z</kbd></div>
<div><span>End your turn</span><kbd>N</kbd></div>
<div><span>Draw a card</span><kbd>D</kbd></div>
<div><span>To graveyard</span><kbd>G</kbd></div>
<div><span>To exile</span><kbd>E</kbd></div>
<div><span>Top of library</span><kbd>K</kbd></div>
<div><span>Bottom of library</span><kbd>L</kbd></div>
<div><span>Shuffle into library</span><kbd>X</kbd></div>
<div><span>Token copy</span><kbd>C</kbd></div>
<div><span>Over your library: mill / exile top / shuffle</span><kbd>G · E · X</kbd></div>
<div><span>Card, library and battlefield options</span><kbd>right-click</kbd></div>
<div><span>Attach aura / equipment</span><kbd>drag onto a card, pause, drop</kbd></div>
<div><span>Give a card to another player</span><kbd>drag into their field</kbd></div>
<div><span>Peek at one player's field</span><kbd>hold empty field</kbd></div>
<div><span>Pin / unpin that view</span><kbd>double-click empty field · Esc</kbd></div>
<div><span>Counter on a card</span><kbd>click +1 · right-click −1</kbd></div>
<div><span>Life ±5</span><kbd>shift-click − / +</kbd></div>
</div>`;

// ------------------------------------------------------------------ log & selection stats
function renderLog() {
  if (S.logRev === lastLogRev) return;
  const first = lastLogRev === -1;
  lastLogRev = S.logRev;
  const logEl = $('#log');
  const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 60;
  logEl.innerHTML = S.log.map(e => {
    const p = S.players[e.pid];
    const col = p ? p.color : '#777';
    if (e.divider) return `<div class="le divider" style="--pc:${col}"><span>${esc(e.text)}</span></div>`;
    const th = (e.cards || []).filter(Boolean).map(t => {
      const i = CAT[t.key];
      if (!i) return '';
      const im = i.images && i.images[t.flipped && i.images[1] ? 1 : 0];
      return im
        ? `<img class="lthumb" src="${proxied(im.normal)}" data-key="${esc(t.key)}" data-flipped="${t.flipped ? 1 : 0}" title="${esc(i.name)}" draggable="false" alt="">`
        : `<span class="lthumb-ph" data-key="${esc(t.key)}">${esc(i.name)}</span>`;
    }).join('');
    if (e.chat) return `<div class="le chat" style="--pc:${col}"><time>${fmtTime(e.t)}</time><div class="lt">${esc(e.text)}</div></div>`;
    return `<div class="le ${e.reveal ? 'reveal' : ''}" style="--pc:${col}"><time>${fmtTime(e.t)}</time><div class="lt">${esc(e.text)}</div>${th ? `<div class="lthumbs">${th}</div>` : ''}</div>`;
  }).join('');
  if (atBottom || first) logEl.scrollTop = logEl.scrollHeight;
}
function refreshSel() {
  for (const [iid, el] of Object.entries(els)) el.classList.toggle('selected', sel.has(iid));
  renderSelStats();
}
function renderSelStats() {
  const boxEl = $('#selstats');
  const cs = S ? [...sel].map(i => S.cards[i]).filter(c => c && c.zone === 'battlefield') : [];
  boxEl.hidden = !cs.length;
  if (!cs.length) return;
  let p = 0, t = 0, unk = false;
  for (const c of cs) {
    const pt = ptOf(c);
    if (!pt) continue;
    p += pt.p; t += pt.t;
  }
  boxEl.innerHTML = `<div class="ss-row"><span>Selected</span><b>${cs.length}</b></div>` +
    `<div class="ss-row"><span>Power</span><b>${p}${unk ? '+?' : ''}</b></div>` +
    `<div class="ss-row"><span>Toughness</span><b>${t}${unk ? '+?' : ''}</b></div>`;
}

// ------------------------------------------------------------------ zoom
function openZoom(c, persist) {
  const z = $('#zoom');
  let inner;
  if (c.kind === 'marker') inner = `<div class="zmarker">${esc(c.label)}<b>${c.value}</b></div>`;
  else if (c.hidden || !c.key) inner = '<div class="zcard back"></div>';
  else {
    const i = CAT[c.key] || { name: '?', images: [] };
    const imgs = i.images || [];
    if (imgs.length) {
      const cur = c.flipped && imgs[1] ? 1 : 0;
      const order = imgs.length > 1 ? [cur, 1 - cur] : [0];
      inner = order.map((k, n) => `<img class="zcard ${n ? 'other' : ''}" src="${proxied(imgs[k].large || imgs[k].normal)}" draggable="false" alt="">`).join('');
    } else {
      const f = faceOf(c) || i;
      inner = `<div class="zcard ph"><b>${esc(f.name)}</b><span>${esc(f.typeLine || '')}</span>${f.power != null ? `<em>${esc(f.power)}/${esc(f.toughness)}</em>` : ''}</div>`;
    }
  }
  const meta = [];
  if (c.iid && c.zone === 'battlefield') {
    const pt = ptOf(c);
    if (pt) meta.push(`<b>${esc(pt.pl)}/${esc(pt.tl)}</b>`);
    for (const [k, v] of Object.entries(c.counters || {})) meta.push(`${esc(k)} ×${v}`);
    if (c.owner !== c.controller && S.players[c.owner]) meta.push(`owned by ${esc(S.players[c.owner].name)}`);
    if (c.tapped) meta.push('tapped');
  }
  z.innerHTML = `<div class="zwrap">${inner}</div>${meta.length ? `<div class="zmeta">${meta.join(' · ')}</div>` : ''}`;
  z.hidden = false;
  z.classList.toggle('persist', !!persist);
}
function closeZoom() { $('#zoom').hidden = true; }

// ------------------------------------------------------------------ focus on one field
function setFocus(pid) {
  focusPid = pid;
  render();
  for (const s of Object.values(sections)) sizeField(s.field);
}

// ------------------------------------------------------------------ pointer: click / hold / drag / box
document.addEventListener('pointerdown', e => {
  if (!e.target.closest('#menu')) closeMenu();
  if (e.button !== 0 || e.target.closest('#menu, #modal')) return;
  if (!$('#zoom').hidden && $('#zoom').classList.contains('persist')) { closeZoom(); swallowClick = true; return; }
  if (e.target.closest('.nodrag, button, input, textarea, select, label, #panel .ph-head')) return;
  const cardE = e.target.closest('.card');
  if (cardE && S && S.cards[cardE.dataset.iid]) {
    e.preventDefault();
    const iid = cardE.dataset.iid;
    ptr = { kind: 'card', iid, sx: e.clientX, sy: e.clientY, mode: null, ctrl: e.ctrlKey || e.metaKey };
    ptr.timer = setTimeout(() => { if (ptr && !ptr.mode && S.cards[iid]) { ptr.mode = 'zoom'; openZoom(S.cards[iid]); } }, HOLD_MS);
    return;
  }
  const field = e.target.closest('.field');
  if (field) {
    e.preventDefault();
    ptr = { kind: 'field', pid: field.dataset.pid, sx: e.clientX, sy: e.clientY, mode: null, ctrl: e.ctrlKey || e.metaKey };
    ptr.timer = setTimeout(() => { if (ptr && !ptr.mode) { ptr.mode = 'focus'; if (!focusPinned) setFocus(ptr.pid); } }, 400);
  }
});
document.addEventListener('pointermove', e => {
  if (!ptr) return;
  if (!ptr.mode && Math.hypot(e.clientX - ptr.sx, e.clientY - ptr.sy) > MOVE_PX) {
    clearTimeout(ptr.timer);
    if (ptr.kind === 'card') { ptr.mode = 'drag'; startDrag(ptr.iid, e); } else { ptr.mode = 'box'; startBox(e); }
  }
  if (ptr.mode === 'drag' && drag) moveDrag(e);
  else if (ptr.mode === 'box' && box) moveBox(e);
});
document.addEventListener('pointerup', e => {
  if (!ptr) return;
  const p = ptr; ptr = null;
  clearTimeout(p.timer);
  if (p.mode === 'zoom') closeZoom();
  else if (p.mode === 'focus') { if (!focusPinned) setFocus(null); }
  else if (p.mode === 'drag') endDrag(e);
  else if (p.mode === 'box') endBox();
  else if (p.kind === 'card') cardClick(p.iid, p.ctrl);
  else if (p.kind === 'field' && !p.ctrl && sel.size) { sel.clear(); refreshSel(); }
});
document.addEventListener('pointercancel', () => {
  if (!ptr) return;
  clearTimeout(ptr.timer);
  if (ptr.mode === 'zoom') closeZoom();
  if (ptr.mode === 'drag' && drag) cancelDrag();
  if (ptr.mode === 'box' && box) endBox();
  ptr = null;
});
document.addEventListener('dblclick', e => {
  const field = e.target.closest('.field');
  if (!field || e.target.closest('.card')) return;
  if (focusPinned) { focusPinned = false; setFocus(null); } else { focusPinned = true; setFocus(field.dataset.pid); }
});
document.addEventListener('pointerover', e => {
  const ce = e.target.closest('.card');
  hoverIid = ce && !ce.closest('#layer') ? ce.dataset.iid : null;
});

function cardClick(iid, ctrl) {
  const c = S.cards[iid];
  if (!c) return;
  if (c.zone === 'battlefield') {
    if (ctrl) { if (sel.has(iid)) sel.delete(iid); else sel.add(iid); refreshSel(); return; }
    if (c.kind === 'marker') return;
    const ids = sel.has(iid) && sel.size > 1 ? [...sel] : [iid];
    const val = ids.some(i => S.cards[i] && !S.cards[i].tapped);
    ids.forEach(i => { if (S.cards[i]) S.cards[i].tapped = val; });
    render();
    act('tap', { iids: ids, value: val });
  } else if (c.zone === 'hand' && c.owner === ME) {
    smartPlay([iid]);
  }
}

function startDrag(iid, e) {
  const c = S.cards[iid];
  let ids = sel.has(iid) && c.zone === 'battlefield' ? [...sel].filter(i => S.cards[i] && els[i] && els[i].isConnected) : [iid];
  if (!ids.includes(iid)) ids = [iid];
  const layer = $('#layer');
  const mk = (id, passenger) => {
    const el = els[id], cc = S.cards[id];
    const r = el.getBoundingClientRect();
    const w = el.offsetWidth, h = el.offsetHeight;
    const ax = r.left + r.width / 2 - w / 2, ay = r.top + r.height / 2 - h / 2; // un-rotated top-left
    const g = el.cloneNode(true);
    g.classList.remove('selected', 'attach-target');
    g.classList.add('ghost');
    g.removeAttribute('data-iid');
    g.style.cssText = `left:${ax}px;top:${ay}px;width:${w}px;height:${h}px;--cw:${w}px;--ch:${h}px;z-index:${passenger ? 1 : 2};`;
    layer.appendChild(g);
    el.classList.add('dragging');
    return { iid: id, ax, ay, w, h, g, fromZone: cc.zone, fromPid: cc.zone === 'battlefield' ? fieldOf(cc) : null };
  };
  const items = ids.map(id => mk(id, false));
  const passengers = Object.values(S.cards)
    .filter(o => o.zone === 'battlefield' && o.attachedTo && ids.includes(o.attachedTo) && !ids.includes(o.iid) && els[o.iid] && els[o.iid].isConnected)
    .map(o => mk(o.iid, true));
  drag = { items, passengers, sx: e.clientX, sy: e.clientY, target: null, attach: null, hoverCard: null, hoverT: null, preview: null, host: null };
  closeZoom();
}
function hitTarget(x, y) {
  const dragged = new Set([...drag.items, ...drag.passengers].map(i => i.iid));
  for (const el of document.elementsFromPoint(x, y)) {
    if (el.closest('#layer')) continue;
    const ce = el.closest('.card');
    if (ce && ce.dataset.zone === 'battlefield' && !dragged.has(ce.dataset.iid) && S.cards[ce.dataset.iid] && S.cards[ce.dataset.iid].kind !== 'marker') {
      return { type: 'card', iid: ce.dataset.iid, el: ce.closest('.field'), field: ce.closest('.field') };
    }
    const f = el.closest('.field');
    if (f) return { type: 'field', el: f, field: f };
    const d = el.closest('[data-drop]');
    if (d) return { type: 'zone', zone: d.dataset.drop, el: d };
  }
  return null;
}
function moveDrag(e) {
  const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
  for (const it of [...drag.items, ...drag.passengers]) it.g.style.translate = `${dx}px ${dy}px`;
  const t = hitTarget(e.clientX, e.clientY);
  if ((drag.target && drag.target.el) !== (t && t.el)) {
    if (drag.target && drag.target.el) drag.target.el.classList.remove('drop-hover');
    if (t && t.el) t.el.classList.add('drop-hover');
  }
  drag.target = t;
  const hc = t && t.type === 'card' ? t.iid : null;
  if (hc !== drag.hoverCard) {
    drag.hoverCard = hc;
    clearTimeout(drag.hoverT);
    clearAttachPreview(drag);
    if (hc && drag.items.length === 1) drag.hoverT = setTimeout(() => showAttachPreview(hc), ATTACH_MS);
  }
}
function showAttachPreview(hostIid) {
  if (!drag) return;
  const host = els[hostIid];
  if (!host || !host.parentNode) return;
  drag.attach = hostIid;
  drag.host = host;
  host.classList.add('attach-target');
  const it = drag.items[0];
  const pv = it.g.cloneNode(true);
  pv.className = 'card attach-preview';
  pv.style.cssText = '';
  pv.style.left = `calc(${host.style.left} + var(--cw) * 0.04)`;
  pv.style.top = `calc(${host.style.top} - var(--ch) * 0.2)`;
  pv.style.zIndex = (parseInt(host.style.zIndex, 10) || 1) - 1;
  host.parentNode.appendChild(pv);
  drag.preview = pv;
  it.g.classList.add('attaching');
}
function clearAttachPreview(d) {
  if (!d) return;
  if (d.preview) d.preview.remove();
  if (d.host) d.host.classList.remove('attach-target');
  if (d.items[0]) d.items[0].g.classList.remove('attaching');
  d.preview = null; d.host = null; d.attach = null;
}
function finishDragVisuals(d) {
  clearTimeout(d.hoverT);
  if (d.target && d.target.el) d.target.el.classList.remove('drop-hover');
  for (const it of [...d.items, ...d.passengers]) { it.g.remove(); if (els[it.iid]) els[it.iid].classList.remove('dragging'); }
}
function cancelDrag() {
  const d = drag; drag = null;
  clearAttachPreview(d); finishDragVisuals(d);
  if (pending) { S = pending; pending = null; }
  render();
}
function endDrag(e) {
  const d = drag; drag = null;
  const attach = d.attach;
  clearAttachPreview(d);
  finishDragVisuals(d);
  if (pending) { S = pending; pending = null; }
  const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
  const ids = d.items.map(i => i.iid);
  const t = d.target;
  if (attach) { act('attach', { iid: ids[0], host: attach }); render(); return; }
  if (!t) { render(); return; }
  if (t.type === 'card' || t.type === 'field') {
    const field = t.field, pid = field.dataset.pid, r = field.getBoundingClientRect();
    const cw = parseFloat(getComputedStyle(field).getPropertyValue('--cw')) || 60, ch = cw * 1.396;
    const cx = v => Math.max(0, Math.min(1 - cw / r.width, v)), cy = v => Math.max(0, Math.min(1 - ch / r.height, v));
    const draggedSet = new Set(ids);
    const moves = [];
    d.items.forEach((it, i) => {
      const c = S.cards[it.iid];
      if (!c) return;
      if (c.attachedTo && draggedSet.has(c.attachedTo)) return; // rides along with its host
      let x, y;
      if (it.fromZone === 'battlefield') { x = (it.ax + dx - r.left) / r.width; y = (it.ay + dy - r.top) / r.height; }
      else { x = (e.clientX - r.left - cw / 2) / r.width + i * 0.03; y = (e.clientY - r.top - ch / 2) / r.height; }
      x = cx(x); y = cy(y);
      if (it.fromZone === 'battlefield' && it.fromPid === pid && Math.hypot(dx, dy) < 3) return;
      moves.push({ iid: it.iid, zone: 'battlefield', pid, x, y });
      if (c.zone === 'battlefield') Object.assign(c, { x, y, controller: pid, attachedTo: null, z: (c.z || 0) + 1e6 }); // show it right away
    });
    if (moves.length) act('move', { moves });
  } else if (t.type === 'zone') {
    act('move', { moves: ids.map(iid => ({ iid, zone: t.zone, pos: 'top' })) });
  }
  render();
}

function startBox(e) {
  const el = document.createElement('div');
  el.className = 'boxsel';
  $('#layer').appendChild(el);
  box = { sx: ptr.sx, sy: ptr.sy, el, base: ptr.ctrl ? new Set(sel) : new Set() };
  moveBox(e);
}
function moveBox(e) {
  const x1 = Math.min(box.sx, e.clientX), y1 = Math.min(box.sy, e.clientY);
  const x2 = Math.max(box.sx, e.clientX), y2 = Math.max(box.sy, e.clientY);
  Object.assign(box.el.style, { left: x1 + 'px', top: y1 + 'px', width: x2 - x1 + 'px', height: y2 - y1 + 'px' });
  sel.clear();
  box.base.forEach(i => sel.add(i));
  for (const s of Object.values(sections)) {
    if (!s.root.isConnected) continue;
    for (const ce of s.field.querySelectorAll('.card')) {
      const r = ce.getBoundingClientRect();
      if (r.right > x1 && r.left < x2 && r.bottom > y1 && r.top < y2) sel.add(ce.dataset.iid);
    }
  }
  refreshSel();
}
function endBox() {
  box.el.remove();
  box = null;
  if (pending) { S = pending; pending = null; }
  render();
}

// ------------------------------------------------------------------ menus & prompts
function closeMenu() { const m = $('#menu'); m.hidden = true; m.innerHTML = ''; }
function buildMenu(items) {
  const list = document.createElement('div');
  list.className = 'mlist';
  for (const it of items) {
    if (!it) continue;
    if (it.sep) { const s = document.createElement('div'); s.className = 'msep'; list.appendChild(s); continue; }
    if (it.stepper) {
      const row = document.createElement('div');
      row.className = 'mitem stepper';
      row.innerHTML = `<span>${esc(it.label)}</span><button data-s="-1">−</button><b>${it.value}</b><button data-s="1">+</button>` +
        (it.onDelete ? '<button data-s="del" class="del" title="Remove">✕</button>' : '');
      row.addEventListener('click', ev => {
        ev.stopPropagation();
        const b = ev.target.closest('[data-s]');
        if (!b) return;
        if (b.dataset.s === 'del') { it.onDelete(); row.remove(); return; }
        const d = Number(b.dataset.s) * (it.step || 1);
        const nv = it.value + d;
        if (it.min != null && nv < it.min) return;
        it.value = nv;
        row.querySelector('b').textContent = nv;
        it.onStep(d);
      });
      list.appendChild(row);
      continue;
    }
    const row = document.createElement('div');
    row.className = 'mitem' + (it.danger ? ' danger' : '') + (it.sub ? ' has-sub' : '');
    row.innerHTML = `${it.swatch ? `<b class="swatch" style="background:${it.swatch}"></b>` : ''}<span>${esc(it.label)}</span>${it.hint ? `<kbd>${esc(it.hint)}</kbd>` : ''}${it.sub ? '<i>›</i>' : ''}`;
    if (it.sub) { const sub = buildMenu(it.sub); sub.classList.add('sub'); row.appendChild(sub); }
    else row.addEventListener('click', ev => { ev.stopPropagation(); closeMenu(); it.fn(); });
    list.appendChild(row);
  }
  return list;
}
function showMenu(items, x, y, above = false) {
  const m = $('#menu');
  m.innerHTML = '';
  m.appendChild(buildMenu(items));
  m.hidden = false;
  m.style.left = '0px'; m.style.top = '0px';
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 8)) + 'px';
  m.style.top = Math.max(4, Math.min(above ? y - r.height - 6 : y, innerHeight - r.height - 8)) + 'px';
  m.classList.toggle('flip', x > innerWidth - 420);
  m.classList.toggle('up', above || y > innerHeight * 0.6);
}
function ask(title, hint, value = '') {
  return new Promise(res => {
    const m = $('#modal');
    m.innerHTML = `<form class="mbox"><h3>${esc(title)}</h3>${hint ? `<p class="muted">${esc(hint)}</p>` : ''}` +
      `<input value="${esc(value)}" autocomplete="off"><div class="row"><button type="button" data-x>Cancel</button><button class="primary">OK</button></div></form>`;
    m.hidden = false;
    const inp = m.querySelector('input');
    inp.focus(); inp.select();
    const done = v => { m.hidden = true; m.innerHTML = ''; res(v); };
    m.querySelector('form').onsubmit = ev => { ev.preventDefault(); done(inp.value); };
    m.querySelector('[data-x]').onclick = () => done(null);
    inp.onkeydown = ev => { if (ev.key === 'Escape') done(null); };
  });
}
async function askNumber(title, def) {
  const v = await ask(title, '', String(def));
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const mv = (ids, zone, pos) => {
  // A card shuffled back in from a peek window leaves the window, wherever it lands.
  if (libView && libView.mode !== 'all' && zone === 'library' && pos === 'shuffle') libView.ids = libView.ids.filter(i => !ids.includes(i));
  return act('move', { moves: ids.map(iid => ({ iid, zone, pos })) });
};
const moveToMenu = ids => [
  { label: 'Hand', fn: () => mv(ids, 'hand') },
  { label: 'Graveyard', fn: () => mv(ids, 'graveyard') },
  { label: 'Exile', fn: () => mv(ids, 'exile') },
  { label: 'Command zone', fn: () => mv(ids, 'command') },
  { label: 'Top of library', fn: () => mv(ids, 'library', 'top') },
  { label: 'Bottom of library', fn: () => mv(ids, 'library', 'bottom') },
];
// ---- automatic placement: lands at the bottom, then artifacts, enchantments, creatures at the top.
function rowFor(c, faceDown) {
  if (faceDown) return 'creature';
  const t = ((faceOf(c) || {}).typeLine || '').toLowerCase();
  if (!t) return 'any';
  if (t.includes('creature') || t.includes('planeswalker') || t.includes('battle')) return 'creature';
  if (t.includes('land')) return 'land';
  if (t.includes('artifact')) return 'artifact';
  if (t.includes('enchantment')) return 'enchantment';
  return 'any';
}
function fieldGeom() {
  const f = sections[ME] && sections[ME].field;
  const W = (f && f.clientWidth) || 1000, H = (f && f.clientHeight) || 420;
  const cw = (f && parseFloat(getComputedStyle(f).getPropertyValue('--cw'))) || 60, ch = cw * 1.396;
  return { wF: cw / W, hF: ch / H, tw: ch / W, th: cw / H };
}
function occupied(g) {
  return Object.values(S.cards).filter(c => c.zone === 'battlefield' && fieldOf(c) === ME).map(c => {
    const b = c.attachedTo && S.cards[c.attachedTo] ? S.cards[c.attachedTo] : c;
    const x = Math.min(b.x, 1 - g.wF), y = Math.min(b.y, 1 - g.hF);
    if (!c.tapped) return { x, y, w: g.wF, h: g.hF };
    const cx = x + g.wF / 2, cy = y + g.hF / 2;
    return { x: cx - g.tw / 2, y: cy - g.th / 2, w: g.tw, h: g.th };
  });
}
const hits = (r, occ) => occ.some(o => r.x < o.x + o.w - 0.002 && r.x + r.w > o.x + 0.002 && r.y < o.y + o.h - 0.002 && r.y + r.h > o.y + 0.002);
function smartSpot(c, occ, g, opts) {
  const land = Math.max(0, 1 - g.hF - 0.015);
  let rows;
  if ((g.hF + 0.03) * 3 <= land - 0.015) {
    rows = { land, artifact: land - g.hF - 0.03, creature: 0.015 };
    rows.enchantment = rows.artifact - g.hF - 0.03;
  } else { // short field: spread the four rows evenly (they overlap a little)
    rows = { creature: 0, enchantment: land / 3, artifact: (land * 2) / 3, land };
  }
  const w = opts.tapped ? Math.max(g.wF, g.tw) : g.wF;
  const tryRow = y => {
    for (let x = 0.01; x <= 1 - w + 1e-6; x += g.wF * 0.25) {
      const r = { x, y, w, h: g.hF };
      if (!hits(r, occ)) return r;
    }
    return null;
  };
  const kind = rowFor(c, opts.faceDown);
  let r = null;
  if (kind === 'any') {
    const ys = [];
    for (let y = 0.3; y <= 1 - g.hF; y += g.hF / 2) ys.push(y);
    for (let y = 0.3 - g.hF / 2; y >= 0; y -= g.hF / 2) ys.push(y);
    for (const y of ys) if ((r = tryRow(y))) break;
  } else r = tryRow(rows[kind]);
  if (!r) { // the row is full: overlap rather than leave the row
    const y = kind === 'any' ? 0.35 : rows[kind];
    const inRow = occ.filter(o => Math.abs(o.y - y) < g.hF / 2).length;
    r = { x: Math.min(1 - g.wF, 0.01 + (inRow % 14) * g.wF * 0.35), y, w, h: g.hF };
  }
  occ.push(r);
  return { x: r.x + (w - g.wF) / 2, y: r.y };
}
function smartPlay(ids, opts = {}) {
  const g = fieldGeom(), occ = occupied(g);
  act('move', { moves: ids.map(iid => ({ iid, zone: 'battlefield', pid: ME, ...smartSpot(cardById(iid) || {}, occ, g, opts), tapped: !!opts.tapped, faceDown: !!opts.faceDown })) });
}
// Drops cards into the first free-looking spot in the middle of your field.
function freeSpot(i) {
  const mine = Object.values(S.cards).filter(c => c.zone === 'battlefield' && c.controller === ME && !c.attachedTo);
  for (let k = 0; k < 60; k++) {
    const x = 0.3 + ((k + i) % 8) * 0.07, y = 0.3 + Math.floor((k + i) / 8) * 0.22;
    if (!mine.some(c => Math.abs(c.x - x) < 0.04 && Math.abs(c.y - y) < 0.1)) return { x, y: Math.min(y, 0.7) };
  }
  return { x: 0.42, y: 0.35 };
}
const playMoves = (ids, faceDown) => act('move', { moves: ids.map((iid, i) => ({ iid, zone: 'battlefield', pid: ME, ...freeSpot(i), faceDown })) });

function moveToSub(ids, from) {
  const items = [];
  if (from !== 'hand') items.push({ label: 'Hand', fn: () => mv(ids, 'hand') });
  if (from !== 'graveyard') items.push({ label: 'Graveyard', hint: 'G', fn: () => mv(ids, 'graveyard') });
  if (from !== 'exile') items.push({ label: 'Exile', hint: 'E', fn: () => mv(ids, 'exile') });
  if (from !== 'command') items.push({ label: 'Command zone', fn: () => mv(ids, 'command') });
  items.push({ label: 'Library', sub: [
    { label: 'Top of library', hint: 'K', fn: () => mv(ids, 'library', 'top') },
    { label: 'Bottom of library', hint: 'L', fn: () => mv(ids, 'library', 'bottom') },
    { label: 'X from the top…', fn: async () => { const n = await askNumber('How many cards from the top? (1 = the top card)', 3); if (n) mv(ids, 'library', n); } },
    { label: 'Shuffle into library', hint: 'X', fn: () => mv(ids, 'library', 'shuffle') },
  ] });
  return items;
}
const playAsSub = ids => [
  { label: 'Normal', hint: 'click', fn: () => smartPlay(ids) },
  { label: 'Tapped', fn: () => smartPlay(ids, { tapped: true }) },
  { label: 'Face down', fn: () => smartPlay(ids, { faceDown: true }) },
];
// Card objects for cards shown in the library search/peek window (the rest of the table can't see them).
const cardById = iid => S.cards[iid] || (libView && libView.cards.find(c => c.iid === iid) && { ...libView.cards.find(c => c.iid === iid), zone: 'library', owner: ME, counters: {} });

function cardMenu(iid, x, y) {
  const c = cardById(iid);
  if (!c) return;
  const multi = sel.has(iid) && sel.size > 1 && c.zone === 'battlefield';
  const ids = multi ? [...sel].filter(i => S.cards[i]) : [iid];
  const players = S.order.filter(p => S.players[p]);
  const items = [{ label: multi ? `${ids.length} selected cards` : nameOf(c), fn: () => openZoom(c, true) }, { sep: true }];
  if (c.kind === 'marker') {
    items.push({ label: 'Rename…', fn: async () => { const v = await ask('Counter label', '', c.label); if (v) act('marker', { iid, label: v }); } });
    items.push({ stepper: true, label: 'Value', value: c.value, min: 0, onStep: d => act('marker', { iid, delta: d }) });
    items.push({ label: 'Give control to', sub: players.map(p => ({ label: S.players[p].name, fn: () => act('control', { iids: [iid], pid: p }) })) });
    items.push({ sep: true }, { label: 'Delete', danger: true, fn: () => act('delete', { iids: [iid] }) });
    return showMenu(items, x, y);
  }
  if (c.zone === 'battlefield') {
    const actions = [];
    if (!multi && canFlip(c)) actions.push({ label: 'Transform / flip', fn: () => act('flip', { iid }) });
    if (!multi) actions.push({ label: c.faceDown ? 'Turn face up' : 'Turn face down', fn: () => act('faceDown', { iid }) });
    if (!multi && !c.hidden) actions.push({ label: 'Reveal to everyone', fn: () => act('reveal', { iid }) });
    if (!multi) {
      actions.push({ label: 'Create token copy', hint: 'C', fn: () => act('copy', { iid, n: 1 }) });
      actions.push({ label: 'Create X token copies…', fn: async () => { const n = await askNumber('How many copies?', 2); if (n) act('copy', { iid, n }); } });
    }
    if (!multi && c.attachedTo) actions.push({ label: 'Detach', fn: () => act('detach', { iid }) });
    actions.push({ label: 'Give control to', sub: players.map(p => ({ label: S.players[p].name + (p === c.controller && !multi ? ' (current)' : ''), fn: () => act('control', { iids: ids, pid: p }) })) });
    actions.push({ label: 'Clear all counters', fn: () => act('clearCounters', { iids: ids }) });
    if (ids.every(i => S.cards[i] && S.cards[i].token)) actions.push({ sep: true }, { label: 'Delete token' + (multi ? 's' : ''), danger: true, fn: () => act('delete', { iids: ids }) });

    items.push({ label: c.tapped ? 'Untap' : 'Tap', hint: 'click', fn: () => act('tap', { iids: ids }) });
    items.push({ label: 'Move to', sub: moveToSub(ids, 'battlefield') });
    items.push({ label: 'Card actions', sub: actions });
    items.push({ sep: true });
    items.push({ label: 'Add counters…', fn: () => counterDialog(ids) });
    if (!multi) for (const [k, v] of Object.entries(c.counters || {})) {
      items.push({ stepper: true, label: k === 'loyalty' ? 'Loyalty' : k, value: v, min: k === 'loyalty' ? null : 0,
        onStep: d => act('counter', { iids: [iid], kind: k, delta: d }), onDelete: () => act('counter', { iids: [iid], kind: k, remove: true }) });
    }
    items.push({ sep: true });
    items.push({ label: 'Add/subtract power…', fn: () => ptDialog(ids, 'p') });
    items.push({ label: 'Add/subtract toughness…', fn: () => ptDialog(ids, 't') });
    items.push({ label: 'Add/subtract +X/+X…', fn: () => ptDialog(ids, 'both') });
    return showMenu(items, x, y);
  }
  // hand, graveyard, exile, command zone, library window
  items.push({ label: 'Play as', sub: playAsSub([iid]) });
  items.push({ label: 'Move to', sub: moveToSub([iid], c.zone) });
  if (c.zone === 'hand' || c.zone === 'library') items.push({ label: 'Reveal to everyone', fn: () => act('reveal', { iid }) });
  items.push({ label: 'Create token copy', hint: 'C', fn: () => act('copy', { iid, n: 1 }) });
  if (c.isCommander) {
    items.push({ sep: true });
    items.push({ stepper: true, label: 'Commander tax', value: c.tax || 0, step: 2, min: 0, onStep: d => act('tax', { iid, delta: d }) });
  }
  showMenu(items, x, y);
}

// ---- dialogs: counters, power/toughness
const COUNTER_TYPES = ['+1/+1', 'Lifelink', 'Hexproof', 'Indestructible', 'Time', 'Charge', 'Generic', '-1/-1', 'Loyalty', 'Flying', 'Deathtouch',
  'Menace', 'Trample', 'First Strike', 'Double Strike', 'Reach', 'Vigilance', 'Token', 'Lore', 'Shield', 'Haste'];
function counterDialog(ids) {
  const m = $('#modal');
  m.innerHTML = `<div class="mbox wide"><h3>All counters</h3>
    <div class="ctr-grid">${COUNTER_TYPES.map(k => `<button data-k="${esc(k)}">${esc(k)}</button>`).join('')}</div>
    <h3 style="margin-top:16px">Custom counter</h3>
    <form class="row nowrap"><input placeholder="Counter name" maxlength="24" autocomplete="off"><button class="primary">Create counter</button><button type="button" data-x>Cancel</button></form></div>`;
  m.hidden = false;
  const done = () => { m.hidden = true; m.innerHTML = ''; };
  const add = k => { act('counter', { iids: ids, kind: k === 'Loyalty' ? 'loyalty' : k, delta: 1 }); done(); };
  m.querySelectorAll('[data-k]').forEach(b => { b.onclick = () => add(b.dataset.k); });
  m.querySelector('form').onsubmit = ev => { ev.preventDefault(); const v = m.querySelector('input').value.trim(); if (v) add(v); };
  m.querySelector('[data-x]').onclick = done;
  m.querySelector('input').onkeydown = ev => { if (ev.key === 'Escape') done(); };
}
function ptDialog(ids, which) {
  const what = which === 'p' ? 'power' : which === 't' ? 'toughness' : '+X/+X';
  const m = $('#modal');
  m.innerHTML = `<form class="mbox"><h3>Add/subtract ${esc(what)}</h3>
    <p class="muted">Use a negative number to subtract. ${which === 'both' ? 'The same amount goes on power and toughness.' : ''}</p>
    <input type="number" value="1" autocomplete="off">
    <div class="row"><button type="button" data-clear class="danger">Clear ${which === 'both' ? 'both' : which === 'p' ? 'power' : 'toughness'}</button><span style="flex:1"></span><button type="button" data-x>Cancel</button><button class="primary">Apply</button></div></form>`;
  m.hidden = false;
  const inp = m.querySelector('input');
  inp.focus(); inp.select();
  const done = () => { m.hidden = true; m.innerHTML = ''; };
  m.querySelector('form').onsubmit = ev => {
    ev.preventDefault();
    const n = parseInt(inp.value, 10) || 0;
    if (n) act('ptAdd', { iids: ids, p: which === 't' ? 0 : n, t: which === 'p' ? 0 : n });
    done();
  };
  m.querySelector('[data-clear]').onclick = () => { act('ptClear', { iids: ids, which }); done(); };
  m.querySelector('[data-x]').onclick = done;
  inp.onkeydown = ev => { if (ev.key === 'Escape') done(); };
}

// ---- library search / peek window
let libView = null;
async function openLib(mode, n) {
  const r = await act('peekLibrary', { mode, n });
  if (!r.ok) return;
  libView = { mode, n, ids: r.cards.map(c => c.iid), cards: r.cards };
  openPanel({ type: 'lib' });
}
async function refreshLib() {
  if (!libView) return;
  const r = await act('peekLibrary', { mode: libView.mode, ids: libView.mode === 'all' ? undefined : libView.ids, n: libView.n, quiet: true });
  if (!r.ok || !libView) return;
  libView.cards = r.cards;
  if (libView.mode !== 'all') libView.ids = r.cards.map(c => c.iid); // gone for good, even if it comes back later
  panelSig = '';
  render();
}
function renderLibPanel(el) {
  const title = libView.mode === 'all' ? `Your library · ${libView.cards.length} cards, top first`
    : libView.mode === 'top' ? `Top ${libView.ids.length} of your library · top first` : `Bottom ${libView.ids.length} of your library · bottom first`;
  if (panelSig === 'lib') return;
  panelSig = 'lib';
  el.innerHTML = `<div class="ph-head"><b>${esc(title)}</b><span class="muted">Click to play · hold to read · G/E/K/L/X/C on the hovered card · right-click for more${libView.mode === 'all' ? ' · closing shuffles your library' : ''}</span><button data-ui="close">${libView.mode === 'all' ? 'Close & shuffle' : 'Close'}</button></div>
    <div class="lib-grid">${libView.cards.map((c, i) => {
      const info = CAT[c.key] || {};
      const im = info.images && info.images[0];
      return `<div class="lcard" data-liid="${c.iid}"><span class="lnum">${i + 1}</span>${im ? `<img src="${proxied(im.normal)}" draggable="false" alt="">` : ''}<div class="ph"><b>${esc(info.name || 'Card')}</b></div></div>`;
    }).join('') || '<p class="muted">Nothing left here.</p>'}</div>`;
}

document.addEventListener('contextmenu', e => {
  if (e.target.closest('input, textarea')) return;
  const ctr = e.target.closest('[data-ctr]');
  if (ctr) { e.preventDefault(); act('counter', { iids: [ctr.closest('.card').dataset.iid], kind: ctr.dataset.ctr, delta: -1 }); return; }
  const a = e.target.closest('[data-a]');
  if (a && (a.dataset.a === 'poison' || a.dataset.a === 'cmd')) {
    e.preventDefault();
    if (a.dataset.a === 'poison') act('poison', { pid: a.dataset.pid, delta: -1 });
    else act('cmd', { pid: a.dataset.pid, from: a.dataset.from, delta: -1 });
    return;
  }
  const ce = e.target.closest('.card');
  if (ce && !ce.closest('#layer') && S && S.cards[ce.dataset.iid]) { e.preventDefault(); cardMenu(ce.dataset.iid, e.clientX, e.clientY); return; }
  const lc = e.target.closest('.lcard');
  if (lc) { e.preventDefault(); cardMenu(lc.dataset.liid, e.clientX, e.clientY); return; }
  const pileTopId = e.target.closest('#gypile') ? topOf('graveyard') : e.target.closest('#expile') ? topOf('exile') : null;
  if (pileTopId) { e.preventDefault(); cardMenu(pileTopId, e.clientX, e.clientY); return; }
  if (e.target.closest('#libpile')) {
    e.preventDefault();
    showMenu([
      { label: 'Draw a card', hint: 'D', fn: () => act('draw', { n: 1 }) },
      { label: 'Draw X…', fn: async () => { const n = await askNumber('Draw how many?', 2); if (n) act('draw', { n }); } },
      { label: 'Draw random', fn: () => act('drawRandom') },
      { sep: true },
      { label: 'Search library', fn: () => openLib('all') },
      { label: 'Peek at top X…', fn: async () => { const n = await askNumber('Look at how many from the top?', 3); if (n) openLib('top', n); } },
      { label: 'Peek at bottom X…', fn: async () => { const n = await askNumber('Look at how many from the bottom?', 3); if (n) openLib('bottom', n); } },
      ...(S.zones[ME] && S.zones[ME].libTop
        ? [{ label: 'Hide top card', fn: () => act('toggleTopVisible') }, { label: 'Reveal top card to everyone', fn: () => act('revealTop') }]
        : [{ label: 'Look at top card', fn: () => act('toggleTopVisible') }]),
      { sep: true },
      { label: 'Mill X…', fn: async () => { const n = await askNumber('Mill how many?', 1); if (n) act('libTopTo', { zone: 'graveyard', n }); } },
      { label: 'Shuffle', hint: 'X', fn: () => act('shuffle') },
    ], e.clientX, e.clientY);
    return;
  }
  const fieldEl = e.target.closest('.field');
  if (fieldEl && S) {
    e.preventDefault();
    showMenu([
      { label: 'Tap all', fn: () => act('tapAll') },
      { label: 'Untap all', fn: () => act('untapAll') },
      { sep: true },
      { label: 'Add token…', fn: () => openPanel({ type: 'tokens' }) },
      { label: 'Add a generic counter…', fn: () => openPanel({ type: 'tokens' }) },
    ], e.clientX, e.clientY);
    return;
  }
  if (e.target.closest('#app')) e.preventDefault();
});

// ------------------------------------------------------------------ clicks & keys
document.addEventListener('click', e => {
  if (swallowClick) { swallowClick = false; return; }
  const a = e.target.closest('[data-a]');
  if (a) {
    const k = a.dataset.a;
    if (k === 'life') act('life', { pid: a.dataset.pid, delta: Number(a.dataset.d) * (e.shiftKey ? 5 : 1) });
    else if (k === 'poison') act('poison', { pid: a.dataset.pid, delta: 1 });
    else if (k === 'cmd') act('cmd', { pid: a.dataset.pid, from: a.dataset.from, delta: 1 });
    return;
  }
  const mk = e.target.closest('[data-mk]');
  if (mk) { act('marker', { iid: mk.closest('.card').dataset.iid, delta: Number(mk.dataset.mk) * (e.shiftKey ? 5 : 1) }); return; }
  const ctr = e.target.closest('[data-ctr]');
  if (ctr) { act('counter', { iids: [ctr.closest('.card').dataset.iid], kind: ctr.dataset.ctr, delta: 1 }); return; }
  const zc = e.target.closest('[data-zone]');
  if (zc) { togglePanel({ type: 'zone', pid: zc.dataset.pid, zone: zc.dataset.zone }); return; }
  const tok = e.target.closest('[data-tok]');
  if (tok) { createTok(tok.dataset.tok); return; }
  const th = e.target.closest('#log [data-key]');
  if (th) { openZoom({ key: th.dataset.key, flipped: th.dataset.flipped === '1' }, true); return; }
  const tab = e.target.closest('#decks [data-tab]');
  if (tab) { decksTab = tab.dataset.tab; renderDecks(); return; }
  const ui = e.target.closest('[data-ui]');
  if (ui) { uiAction(ui.dataset.ui, ui, e); return; }
  if (e.target.closest('#libpile')) { act('draw', { n: 1 }); return; }
  if (e.target.closest('#gypile')) { togglePanel({ type: 'zone', pid: ME, zone: 'graveyard' }); return; }
  if (e.target.closest('#expile')) { togglePanel({ type: 'zone', pid: ME, zone: 'exile' }); return; }
});

async function uiAction(k, el, e) {
  switch (k) {
    case 'close': closePanel(); break;
    case 'deck': openDecks('choose'); break;
    case 'decksChoose': openDecks('choose'); break;
    case 'decksLibrary': openDecks('library'); break;
    case 'decksClose': closeDecks(); break;
    case 'startMatch': { const r = await act('startMatch'); if (r.ok) closeDecks(); break; }
    case 'playHand': playHand(); break;
    case 'eliminate': act('eliminate'); break;
    case 'copyInvite': {
      const link = inviteLink();
      const done = () => toastOk('Invite link copied: ' + link);
      try { navigator.clipboard.writeText(link).then(done, () => ask('Copy this link', 'Send it to your friends.', link)); }
      catch (err) { ask('Copy this link', 'Send it to your friends.', link); }
      break;
    }
    case 'returnLobby': act('returnLobby'); break;
    case 'winHide': winnerHidden = true; render(); break;
    case 'winShow': if (e) e.preventDefault(); winnerHidden = false; render(); break;
    case 'tokens': togglePanel({ type: 'tokens' }); break;
    case 'help': togglePanel({ type: 'help' }); break;
    case 'start': act('startGame'); break;
    case 'mull': act('mulligan'); break;
    case 'keep': act('keep'); break;
    case 'endTurn': act('endTurn'); break;
    case 'menu': { const r = el.getBoundingClientRect(); showMenu(mainMenuItems(), r.right - 230, r.top, true); break; }
    case 'pool': togglePool(); break;
    case 'poolEmpty': for (const k of MANA) if (k.key !== 'E') pool[k.key] = 0; savePool(); renderPool(); break;
    case 'loadDeck': {
      const text = $('#deckText').value, commander = $('#cmdText').value, name = $('#deckName').value.trim();
      store('mtg.deckText', text); store('mtg.cmdText', commander);
      $('#deckStatus').textContent = 'Looking up cards…';
      deckStatus(await act('loadDeck', { text, commander, name, save: !!$('#deckSave').checked }));
      break;
    }
    case 'loadUrl': {
      const url = $('#deckUrl').value.trim();
      if (!url) { toast('Paste an Archidekt deck link first'); break; }
      store('mtg.deckUrl', url);
      $('#deckStatus').textContent = 'Fetching from Archidekt…';
      deckStatus(await act('loadDeck', { url, save: !!$('#deckSave').checked }));
      break;
    }
    case 'libUse': {
      $('#deckStatus').textContent = 'Loading…';
      deckStatus(await act('libraryUse', { id: el.dataset.id }));
      break;
    }
    case 'libAddUrl': {
      const url = $('#libUrl').value.trim();
      if (!url) { toast('Paste an Archidekt deck link first'); break; }
      $('#libStatus').textContent = 'Fetching from Archidekt…';
      deckStatus(await act('libraryAdd', { url }), '#libStatus');
      break;
    }
    case 'libAddList': {
      const text = $('#libText').value, name = $('#libName').value.trim(), commander = $('#libCmd').value;
      if (!name) { toast('Give the deck a name'); break; }
      deckStatus(await act('libraryAdd', { text, name, commander }), '#libStatus');
      break;
    }
    case 'libRefresh': {
      el.textContent = '…';
      const r = await act('libraryRefresh', { id: el.dataset.id });
      if (r.ok) toastOk(`Updated “${r.entry.name}” from Archidekt`);
      break;
    }
    case 'libRemove':
      if (el.dataset.armed) act('libraryRemove', { id: el.dataset.id });
      else { el.dataset.armed = '1'; el.textContent = 'Remove?'; setTimeout(() => { if (el.isConnected) { delete el.dataset.armed; el.textContent = '✕'; } }, 3000); }
      break;
    case 'testDeck': $('#deckText').value = TEST_DECK; $('#cmdText').value = ''; $('#deckName').value = 'Krenko Goblins (test)'; break;
    case 'rename': { const n = $('#renameIn').value.trim(); if (n) { act('rename', { name: n }); myName = n; } break; }
    case 'reset':
      if (el.dataset.armed) { delete el.dataset.armed; el.textContent = 'Reset whole table'; act('resetTable'); }
      else {
        el.dataset.armed = '1'; el.textContent = 'Click again to confirm';
        setTimeout(() => { if (el.isConnected && el.dataset.armed) { delete el.dataset.armed; el.textContent = 'Reset whole table'; } }, 3000);
      }
      break;
    case 'kick':
    case 'kickPlayer': {
      const pid = el.dataset.pid, q = S.players[pid];
      if (!q) break;
      if (pid === ME) { uiAction('leaveLobby'); break; }
      if (await confirmBox(`Remove ${q.name}?`, S.stage === 'lobby' ? 'They’ll go back to the join screen. They can rejoin with the code.' : 'Their cards leave the table and they go back to the join screen.', 'Remove')) act('removePlayer', { pid });
      break;
    }
    case 'leaveLobby': {
      const inMatch = S && S.stage !== 'lobby';
      if (!await confirmBox(inMatch ? 'Leave this match?' : 'Leave the lobby?', inMatch ? 'Your cards leave the table. You can rejoin with the code, but you’ll start over.' : 'You can rejoin later with the same code.', 'Leave')) break;
      const r = await act('removePlayer', { pid: ME });
      if (r.ok) backToJoin('');
      break;
    }
  }
}

document.addEventListener('keydown', e => {
  if (e.target.closest('input, textarea, select')) return;
  if (e.key === 'Escape') {
    closeMenu();
    if (!$('#decks').hidden) { closeDecks(); return; }
    if (!$('#pool').hidden) { $('#pool').hidden = true; return; }
    if (!$('#zoom').hidden) { closeZoom(); return; }
    if (focusPid) { focusPinned = false; setFocus(null); return; }
    if (sel.size) { sel.clear(); refreshSel(); return; }
    if (panel) closePanel();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') { e.preventDefault(); if (S && S.stage === 'game') act('undo'); return; }
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || !S || S.stage !== 'game' || !$('#opening').hidden || !$('#modal').hidden) return;
  handleHotkey(e.key.toLowerCase());
});
// Hotkeys act on the card under the mouse (or the whole selection if that card is selected),
// or on the top card of the pile under the mouse.
let hoverPile = null;
let hoverLib = null;
document.addEventListener('pointerover', e => {
  const p = e.target.closest('#libpile, #gypile, #expile');
  hoverPile = p ? p.id : null;
  const lc = e.target.closest('.lcard');
  hoverLib = lc ? lc.dataset.liid : null;
});
const topOf = zone => { const a = S && S.zones[ME] && S.zones[ME][zone]; return Array.isArray(a) && a.length ? a[a.length - 1] : null; };
function handleHotkey(k) {
  if (k === 'n') return S.turn.playerId === ME ? act('endTurn') : toast('It’s not your turn');
  if (k === 'd' && hoverPile !== 'gypile' && hoverPile !== 'expile') return act('draw', { n: 1 });
  if (hoverPile === 'libpile') {
    if (k === 'g') return act('libTopTo', { zone: 'graveyard', n: 1 });
    if (k === 'e') return act('libTopTo', { zone: 'exile', n: 1 });
    if (k === 'x') return act('shuffle');
    return;
  }
  let ids = null;
  if (hoverLib && libView && panel && panel.type === 'lib' && libView.cards.some(c => c.iid === hoverLib)) ids = [hoverLib];
  else if (hoverPile === 'gypile' || hoverPile === 'expile') { const t = topOf(hoverPile === 'gypile' ? 'graveyard' : 'exile'); ids = t ? [t] : null; }
  else if (hoverIid && S.cards[hoverIid] && els[hoverIid] && els[hoverIid].isConnected) {
    ids = S.cards[hoverIid].zone === 'battlefield' && sel.has(hoverIid) && sel.size > 1 ? [...sel] : [hoverIid];
  }
  if (!ids) return;
  if (k === 'g') mv(ids, 'graveyard');
  else if (k === 'e') mv(ids, 'exile');
  else if (k === 'l') mv(ids, 'library', 'bottom');
  else if (k === 'k') mv(ids, 'library', 'top');
  else if (k === 'x') mv(ids, 'library', 'shuffle');
  else if (k === 'c') ids.forEach(iid => act('copy', { iid, n: 1 }));
}

// ------------------------------------------------------------------ menu (resign, dice, look)
const BG_COLORS = [
  { name: 'Forest felt', c: '#0f1714' }, { name: 'Midnight blue', c: '#0e1424' }, { name: 'Burgundy', c: '#1d0e12' },
  { name: 'Charcoal', c: '#141416' }, { name: 'Royal purple', c: '#171024' }, { name: 'Deep teal', c: '#0b1c1d' },
];
const LIGHT_BG = { '#0f1714': '#dfe8e0', '#0e1424': '#dce3f0', '#1d0e12': '#efe0e2', '#141416': '#e6e6e8', '#171024': '#e6e0f0', '#0b1c1d': '#dbeceb' };
function applyLook() {
  const light = store('mtg.light') === '1';
  document.body.classList.toggle('light', light);
  const bg = store('mtg.bg') || '#0f1714';
  const felt = light ? (LIGHT_BG[bg] || mixWithWhite(bg, 0.82)) : bg;
  document.documentElement.style.setProperty('--felt', felt);
}
function mixWithWhite(hex, t) {
  const n = parseInt(hex.slice(1), 16);
  const ch = s => Math.round(((n >> s) & 255) * (1 - t) + 255 * t);
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
}
function pickCustomColor() {
  const inp = document.createElement('input');
  inp.type = 'color';
  inp.value = store('mtg.bg') || '#0f1714';
  inp.style.cssText = 'position:fixed;left:-100px;top:-100px;opacity:0';
  document.body.appendChild(inp);
  inp.addEventListener('input', () => { store('mtg.bg', inp.value); applyLook(); });
  inp.addEventListener('change', () => inp.remove());
  inp.click();
}
function confirmBox(title, text, okLabel) {
  return new Promise(res => {
    const m = $('#modal');
    m.innerHTML = `<div class="mbox"><h3>${esc(title)}</h3><p>${text}</p><div class="row"><button data-x>Cancel</button><button class="danger" data-ok>${esc(okLabel)}</button></div></div>`;
    m.hidden = false;
    const done = v => { m.hidden = true; m.innerHTML = ''; res(v); };
    m.querySelector('[data-x]').onclick = () => done(false);
    m.querySelector('[data-ok]').onclick = () => done(true);
  });
}
function mainMenuItems() {
  const light = store('mtg.light') === '1';
  const meP = S && S.players[ME];
  return [
    { label: 'Decks & library', fn: () => openDecks('choose') },
    { label: 'Table & seats', fn: () => openDecks('table') },
    { sep: true },
    { label: 'Flip a coin', fn: () => act('dice', { sides: 2 }) },
    { label: 'Roll a die', sub: [4, 6, 8, 10, 12, 20, 100].map(s => ({ label: `d${s}`, fn: () => act('dice', { sides: s }) })) },
    { sep: true },
    { label: light ? 'Dark mode' : 'Light mode', fn: () => { store('mtg.light', light ? '0' : '1'); applyLook(); } },
    { label: 'Background color', sub: [
      ...BG_COLORS.map(b => ({ label: b.name, swatch: b.c, fn: () => { store('mtg.bg', b.c); applyLook(); } })),
      { label: 'Custom…', fn: pickCustomColor },
    ] },
    { label: 'Controls', fn: () => togglePanel({ type: 'help' }) },
    { label: `Invite link (code ${myCode})`, fn: () => uiAction('copyInvite') },
    { label: 'Leave this match', danger: true, fn: () => uiAction('leaveLobby') },
    { sep: true },
    meP && S.stage === 'game' && meP.phase !== 'idle' && !meP.resigned
      ? { label: 'Resign', danger: true, fn: async () => { if (await confirmBox('Resign this match?', 'Your section greys out and turns skip you. Your cards stay where they are.', 'Resign')) act('resign'); } }
      : null,
  ];
}
applyLook();

// ------------------------------------------------------------------ mana pool (private, kept in this browser)
const MANA = [
  { key: 'W', name: 'White', cls: 'w' }, { key: 'U', name: 'Blue', cls: 'u' }, { key: 'B', name: 'Black', cls: 'b' },
  { key: 'R', name: 'Red', cls: 'r' }, { key: 'G', name: 'Green', cls: 'g' }, { key: 'C', name: 'Colorless', cls: 'c' },
  { key: 'E', name: 'Energy', cls: 'e' },
];
let pool = {};
try { pool = JSON.parse(store('mtg.pool') || '{}') || {}; } catch (e) { pool = {}; }
for (const k of MANA) pool[k.key] = Math.max(0, Number(pool[k.key]) || 0);
function savePool() { store('mtg.pool', JSON.stringify(pool)); renderPoolSum(); }
function renderPoolSum() {
  const parts = MANA.filter(k => pool[k.key] > 0).map(k => `<span class="mana ${k.cls} sm" title="${k.name}">${k.key === 'E' ? '⚡' : k.key}</span>${pool[k.key]}`);
  $('#poolSum').innerHTML = parts.join(' ');
}
function togglePool() { const p = $('#pool'); p.hidden = !p.hidden; if (!p.hidden) renderPool(); }
function renderPool() {
  $('#pool').innerHTML = `<div class="pool-head"><b>Mana pool</b><span class="muted">only you see this</span></div>` +
    MANA.map(k => `<div class="pool-row ${k.key === 'E' ? 'energy' : ''}">
      <span class="mana ${k.cls}">${k.key === 'E' ? '⚡' : k.key}</span><span class="pool-name">${k.name}</span>
      <button data-pool="${k.key}" data-d="-1">−</button><input data-poolin="${k.key}" type="number" min="0" value="${pool[k.key]}"><button data-pool="${k.key}" data-d="1">+</button>
    </div>`).join('') +
    `<button class="pool-empty" data-ui="poolEmpty">Empty mana pool</button>`;
  renderPoolSum();
}
$('#pool').addEventListener('click', e => {
  const b = e.target.closest('[data-pool]');
  if (!b) return;
  const k = b.dataset.pool;
  pool[k] = Math.max(0, pool[k] + Number(b.dataset.d) * (e.shiftKey ? 5 : 1));
  savePool();
  const inp = $(`#pool [data-poolin="${k}"]`);
  if (inp) inp.value = pool[k];
});
$('#pool').addEventListener('input', e => {
  const inp = e.target.closest('[data-poolin]');
  if (!inp) return;
  pool[inp.dataset.poolin] = Math.max(0, parseInt(inp.value, 10) || 0);
  savePool();
});
document.addEventListener('pointerdown', e => {
  const p = $('#pool');
  if (!p.hidden && !e.target.closest('#pool, #poolBtn')) p.hidden = true;
}, true);
renderPoolSum();

// ------------------------------------------------------------------ test deck
const TEST_DECK = `1 Krenko, Mob Boss [Commander]
1 Sol Ring
1 Arcane Signet
1 Mind Stone
1 Fire Diamond
1 Lightning Greaves
1 Swiftfoot Boots
1 Skullclamp
1 Embercleave
1 Goblin Instigator
1 Beetleback Chief
1 Dragon Fodder
1 Krenko, Tin Street Kingpin
1 Goblin Chieftain
1 Goblin King
1 Goblin Matron
1 Goblin Recruiter
1 Goblin Warchief
1 Goblin Lackey
1 Goblin Rabblemaster
1 Legion Warboss
1 Mogg War Marshal
1 Mogg Fanatic
1 Siege-Gang Commander
1 Conspicuous Snoop
1 Fanatical Firebrand
1 Ogre Battledriver
1 Hellrider
1 Goldspan Dragon
1 Purphoros, God of the Forge
1 Valki, God of Lies
1 Chandra, Torch of Defiance
1 Impact Tremors
1 Shared Animosity
1 Battle Hymn
1 Fervor
1 Goblin Bombardment
1 Rite of the Raging Storm
1 Firebreathing
1 Hordeling Outburst
1 Krenko's Command
1 Lightning Bolt
1 Chaos Warp
1 Act of Treason
1 Blasphemous Act
1 Vandalblast
1 Pyrohemia
53 Mountain`;
