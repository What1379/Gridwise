'use strict';
// Gridwise server: serves the game page and runs online play over WebSockets.
// Friend codes identify players; game codes identify rooms (any number of players, host starts each round). State lives in memory.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 10000;
const INDEX = fs.readFileSync(path.join(__dirname, 'index.html'));
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const FRIEND_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const DIFFS = new Set(['easy', 'medium', 'hard']);
const TARGETS = new Set([1, 3, 5]);
const COUNTDOWN_MS = 3500;
const MIN_PLAYERS = 2; // rooms have no upper limit
const DROP_AFTER_MS = 120000;

const users = new Map();    // friend code -> { code, token, name, ws, room, watching, dropTimer }
const watchers = new Map(); // friend code -> Set of friend codes that have them as a friend
const rooms = new Map();    // game code -> room

const randCode = n => Array.from(crypto.randomBytes(n), b => ALPHABET[b % ALPHABET.length]).join('');
function newFriendCode() { let c; do c = `${randCode(4)}-${randCode(4)}`; while (users.has(c)); return c; }
function newRoomCode() { let c; do c = randCode(5); while (rooms.has(c)); return c; }
// A board is { pieceId: [rot, flip, row, col] } for each placed piece
function cleanBoard(b) {
  if (!b || typeof b !== 'object') return null;
  const out = {};
  for (const id of 'ABCDEFGHIJ') {
    const v = b[id];
    if (Array.isArray(v) && v.length === 4 && v.every(x => Number.isInteger(x) && x >= 0 && x < 6)) out[id] = v;
  }
  return out;
}
const cleanName = n => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16) || 'Player';

function send(ws, msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function sendTo(code, msg) { const u = users.get(code); if (u) send(u.ws, msg); }

function presence(code) {
  const u = users.get(code);
  return { type: 'presence', code, online: !!(u && u.ws), name: u ? u.name : null };
}
function notifyWatchers(code) {
  const set = watchers.get(code);
  if (!set) return;
  const msg = presence(code);
  for (const w of set) sendTo(w, msg);
}

function roomState(room) {
  return {
    type: 'room', code: room.code, host: room.host, diff: room.diff, target: room.target, phase: room.phase, round: room.round,
    players: room.players.map(c => {
      const u = users.get(c);
      return { code: c, name: u ? u.name : 'Player', score: room.scores[c] || 0, connected: !!(u && u.ws), out: room.gaveUp.has(c) };
    }),
  };
}
function broadcast(room, msg, except) { for (const c of room.players) if (c !== except) sendTo(c, msg); }
const pushRoom = room => broadcast(room, roomState(room));
const resetScores = room => { for (const c of room.players) room.scores[c] = 0; };
const isOnline = c => { const u = users.get(c); return !!(u && u.ws); };
// End the round as void once nobody who could still finish is left
function checkAllOut(room) {
  if (room.phase === 'playing' && room.players.every(c => room.gaveUp.has(c) || !isOnline(c))) endRound(room, null);
}

function leaveRoom(u) {
  const room = rooms.get(u.room);
  u.room = null;
  if (!room) return;
  room.players = room.players.filter(c => c !== u.code);
  delete room.scores[u.code];
  if (!room.players.length) { clearTimeout(room.timer); rooms.delete(room.code); return; }
  if (room.host === u.code) room.host = room.players[0];
  broadcast(room, { type: 'left', name: u.name });
  if (room.players.length < MIN_PLAYERS) { clearTimeout(room.timer); room.phase = 'lobby'; resetScores(room); }
  else checkAllOut(room);
  pushRoom(room);
}

function startRound(room) {
  room.round++;
  room.phase = 'countdown';
  room.finished = {}; room.gaveUp = new Set(); room.boards = {};
  room.seed = crypto.randomBytes(4).readUInt32LE(0);
  room.startAt = Date.now() + COUNTDOWN_MS;
  broadcast(room, { type: 'round', seed: room.seed, diff: room.diff, round: room.round, startIn: COUNTDOWN_MS });
  pushRoom(room);
  clearTimeout(room.timer);
  room.timer = setTimeout(() => { room.phase = 'playing'; pushRoom(room); }, COUNTDOWN_MS);
}

function endRound(room, winner) {
  if (winner) room.scores[winner] = (room.scores[winner] || 0) + 1;
  const champion = room.players.find(c => room.scores[c] >= room.target) || null;
  room.phase = champion ? 'match' : 'over';
  const name = c => (users.get(c) || {}).name || 'Player';
  broadcast(room, { type: 'roundOver', winner, winnerName: winner ? name(winner) : null, time: winner ? room.finished[winner] : null,
    champion, championName: champion ? name(champion) : null, scores: { ...room.scores } });
  pushRoom(room);
}

const handlers = {
  watch(u, m) {
    if (!Array.isArray(m.codes)) return;
    for (const c of u.watching) watchers.get(c)?.delete(u.code);
    u.watching = new Set(m.codes.slice(0, 200).filter(c => typeof c === 'string' && FRIEND_RE.test(c) && c !== u.code));
    for (const c of u.watching) {
      if (!watchers.has(c)) watchers.set(c, new Set());
      watchers.get(c).add(u.code);
      send(u.ws, presence(c));
    }
  },
  rename(u, m) {
    u.name = cleanName(m.name);
    notifyWatchers(u.code);
    const room = rooms.get(u.room);
    if (room) pushRoom(room);
  },
  create(u, m) {
    if (u.room) leaveRoom(u);
    const room = {
      code: newRoomCode(), host: u.code, diff: DIFFS.has(m.diff) ? m.diff : 'medium', target: TARGETS.has(m.target) ? m.target : 3,
      players: [u.code], scores: { [u.code]: 0 }, phase: 'lobby', round: 0, finished: {}, gaveUp: new Set(), boards: {}, timer: null,
    };
    rooms.set(room.code, room);
    u.room = room.code;
    pushRoom(room);
  },
  join(u, m) {
    const code = String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const room = rooms.get(code);
    if (!room) return send(u.ws, { type: 'error', msg: `No game found with code ${code || '(blank)'}. Check the code with the host.` });
    if (room.players.includes(u.code)) { u.room = room.code; return pushRoom(room); }
    if (u.room) leaveRoom(u);
    room.players.push(u.code);
    room.scores[u.code] = 0;
    if (room.phase === 'countdown' || room.phase === 'playing') room.gaveUp.add(u.code); // joins from the next round
    u.room = room.code;
    pushRoom(room);
  },
  leave(u) {
    leaveRoom(u);
    send(u.ws, { type: 'room', code: null });
  },
  // Only the host starts the match and each round after it
  start(u) {
    const room = rooms.get(u.room);
    if (!room || room.host !== u.code || !['lobby', 'over', 'match'].includes(room.phase)) return;
    if (room.players.length < MIN_PLAYERS) return send(u.ws, { type: 'error', msg: 'Waiting for at least one more player to join.' });
    if (room.phase !== 'over') resetScores(room);
    startRound(room);
  },
  progress(u, m) {
    const room = rooms.get(u.room);
    if (!room || room.phase !== 'playing') return;
    const placed = Math.max(0, Math.min(9, m.placed | 0)), board = cleanBoard(m.board);
    if (board) room.boards[u.code] = board;
    // Only players who are out of the round may watch boards, so nobody can copy a live solution
    for (const c of room.players) if (c !== u.code)
      sendTo(c, room.gaveUp.has(c) && board ? { type: 'progress', from: u.code, placed, board } : { type: 'progress', from: u.code, placed });
  },
  solved(u) {
    const room = rooms.get(u.room);
    if (!room || room.phase !== 'playing' || room.gaveUp.has(u.code) || room.finished[u.code] != null) return;
    room.finished[u.code] = Date.now() - room.startAt;
    endRound(room, u.code);
  },
  giveup(u) {
    const room = rooms.get(u.room);
    if (!room || room.phase !== 'playing') return;
    room.gaveUp.add(u.code);
    send(u.ws, { type: 'boards', boards: room.boards });
    broadcast(room, { type: 'gaveUp', from: u.code, name: u.name }, u.code);
    pushRoom(room);
    checkAllOut(room);
  },
  invite(u, m) {
    const room = rooms.get(u.room);
    if (!room) return send(u.ws, { type: 'error', msg: 'Create a game first, then invite a friend.' });
    const t = users.get(m.to);
    if (!t || !t.ws) return send(u.ws, { type: 'error', msg: 'That friend is offline right now.' });
    send(t.ws, { type: 'invite', from: u.code, name: u.name, room: room.code, diff: room.diff });
    send(u.ws, { type: 'info', msg: `Invite sent to ${t.name}.` });
  },
};

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(INDEX);
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

wss.on('connection', ws => {
  let u = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.type !== 'string') return;

    if (m.type === 'hello') {
      if (u) return;
      const code = typeof m.code === 'string' && FRIEND_RE.test(m.code) ? m.code : null;
      const token = typeof m.token === 'string' && m.token.length >= 16 && m.token.length <= 64 ? m.token : null;
      const existing = code && users.get(code);
      if (existing && existing.token === token) u = existing;
      else if (code && token && !existing) u = { code, token }; // known to the browser, forgotten by a server restart
      else u = { code: newFriendCode(), token: crypto.randomBytes(18).toString('hex') };
      u.room = u.room || null;
      u.watching = u.watching || new Set();
      clearTimeout(u.dropTimer);
      if (u.ws && u.ws !== ws) {
        send(u.ws, { type: 'error', msg: 'Gridwise was opened in another tab, so online play moved there.', fatal: true });
        u.ws.terminate();
      }
      u.ws = ws;
      u.name = cleanName(m.name || u.name);
      users.set(u.code, u);
      send(ws, { type: 'welcome', code: u.code, token: u.token, name: u.name });
      notifyWatchers(u.code);
      const room = rooms.get(u.room);
      if (room) {
        // Rejoining mid-round: sit this round out, play the next one
        if (room.phase === 'countdown' || room.phase === 'playing') room.gaveUp.add(u.code);
        pushRoom(room);
        checkAllOut(room);
      } else u.room = null;
      return;
    }

    if (!u) return;
    const fn = handlers[m.type];
    if (fn) fn(u, m);
  });

  ws.on('close', () => {
    if (!u || u.ws !== ws) return;
    u.ws = null;
    notifyWatchers(u.code);
    const room = rooms.get(u.room);
    if (room) {
      pushRoom(room);
      checkAllOut(room);
      u.dropTimer = setTimeout(() => { if (!u.ws) leaveRoom(u); }, DROP_AFTER_MS);
    }
  });
});

// Drop connections that stop answering pings, and keep idle proxies from closing live ones
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`Gridwise listening on port ${PORT}`));
