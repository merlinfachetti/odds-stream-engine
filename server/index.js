// HTTP + WebSocket gateway.
//
// Responsibilities:
//   - serve the static SPA from /public
//   - expose a small REST surface for events, balance and bet placement
//   - run a WebSocket endpoint at /stream that delivers:
//       * an initial snapshot of every event + the connecting user's balance
//       * a stream of `updates` (changed events) every engine tick
//       * `event:finished`, `balance`, and `bet:settled` notifications
//
// All non-trivial state lives in `engine` (events) and `betting` (users/bets);
// this file is just the transport layer between them and the network.

import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { engine } from './engine.js';
import { betting } from './bets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

const app = express();
app.use(express.json());
app.use(express.static(PUBLIC_DIR));

// --- REST -------------------------------------------------------------------
//
// All write endpoints require an `x-user-id` header. The server will create
// the user with a R$ 1,000 starting balance on first sight — there is no
// authentication or signup flow in this demo.

app.get('/api/events', (_req, res) => {
  res.json({ events: engine.snapshot() });
});

app.get('/api/events/:id', (req, res) => {
  const evt = engine.getEvent(req.params.id);
  if (!evt) return res.status(404).json({ error: 'Evento não encontrado' });
  res.json({ event: evt });
});

app.get('/api/balance', (req, res) => {
  const userId = requireUser(req, res);
  if (!userId) return;
  res.json({ balance: betting.getBalance(userId) });
});

app.get('/api/bets', (req, res) => {
  const userId = requireUser(req, res);
  if (!userId) return;
  res.json({ bets: betting.listBets(userId) });
});

// placeBet throws typed errors with a `statusCode` field (400/409) that we
// translate directly into the HTTP response.
app.post('/api/bets', (req, res) => {
  const userId = requireUser(req, res);
  if (!userId) return;
  try {
    const result = betting.placeBet({ userId, ...req.body });
    res.status(201).json(result);
  } catch (err) {
    const status = err.statusCode || 500;
    res.status(status).json({ error: err.message, newPrice: err.newPrice });
  }
});

function requireUser(req, res) {
  const userId = req.header('x-user-id');
  if (!userId) {
    res.status(401).json({ error: 'Header x-user-id obrigatório' });
    return null;
  }
  return userId;
}

// --- WebSocket --------------------------------------------------------------
//
// The WS server shares the HTTP server's port via `noServer`-style upgrade
// handling provided by `ws` when constructed with `{ server }`. Clients
// connect to `/stream?userId=…`; we tag each socket with that userId so we
// can route user-specific messages (balance, bet:settled) selectively.

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/stream' });

const clients = new Set();

wss.on('connection', (ws, req) => {
  // The userId is sent as a query parameter so the client can use the same
  // value it stores in localStorage. Fallback to 'anon' so misconfigured
  // clients still receive the public market stream.
  const url = new URL(req.url, 'http://localhost');
  const userId = url.searchParams.get('userId') || 'anon';
  ws.userId = userId;
  ws.isAlive = true;
  clients.add(ws);

  // First message after connect is always the snapshot. It includes the
  // current balance for the connecting user so the UI can render in one shot
  // without an extra REST round-trip.
  send(ws, { type: 'snapshot', events: engine.snapshot(), balance: betting.getBalance(userId) });

  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));
});

// Heartbeat. Browsers can disappear without a TCP FIN (closed laptop lid,
// network drop, etc). Without this loop those zombie sockets would stay in
// `clients` forever and waste send work. ping/pong every 30s; sockets that
// haven't responded since the last ping are terminated.
const heartbeat = setInterval(() => {
  for (const ws of clients) {
    if (!ws.isAlive) { ws.terminate(); clients.delete(ws); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* socket is in a bad state — let close handle it */ }
  }
}, 30_000);

// --- Broadcast bridges ------------------------------------------------------
//
// Engine events fan out to all clients; betting events are routed to the
// owning user's sockets only.

engine.on('updates', (events) => {
  // Serialize once and reuse the buffer for every socket.
  const payload = JSON.stringify({ type: 'updates', events });
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) ws.send(payload);
  }
});

engine.on('finished', (evt) => {
  const payload = JSON.stringify({ type: 'event:finished', event: evt });
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) ws.send(payload);
  }
});

betting.on('bet:settled', (bet) => {
  const payload = JSON.stringify({ type: 'bet:settled', bet });
  for (const ws of clients) {
    if (ws.userId === bet.userId && ws.readyState === ws.OPEN) ws.send(payload);
  }
});

const sendBalance = (userId, balance) => {
  const payload = JSON.stringify({ type: 'balance', balance });
  for (const ws of clients) {
    if (ws.userId === userId && ws.readyState === ws.OPEN) ws.send(payload);
  }
};

// `balance:<userId>` is emitted dynamically per-user, so we lazily wire up a
// listener the first time we see a given userId connect. Without the guard
// we'd attach a duplicate listener on every reconnect.
const wiredUsers = new Set();
wss.on('connection', (ws) => {
  if (!wiredUsers.has(ws.userId)) {
    wiredUsers.add(ws.userId);
    betting.on(`balance:${ws.userId}`, (balance) => sendBalance(ws.userId, balance));
  }
});

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

// --- Boot --------------------------------------------------------------------

engine.start();

server.listen(PORT, () => {
  console.log(`Servidor rodando em http://localhost:${PORT}`);
  console.log(`WebSocket em ws://localhost:${PORT}/stream`);
});

// Graceful shutdown — stop the engine timer first so we don't try to emit
// updates into a closing WebSocket server.
const shutdown = () => {
  clearInterval(heartbeat);
  engine.stop();
  wss.close();
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
