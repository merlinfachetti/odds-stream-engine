// Servidor HTTP + WebSocket da plataforma de apostas.
//
// HTTP:  /api/events, /api/bets, /api/balance — operações pontuais
// WS:    /stream     — feed contínuo de odds, placares e status de mercados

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

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/stream' });

// Cada conexão WS é registrada com um userId (fornecido na query string).
// O servidor envia:
//  - snapshot inicial
//  - updates por tick (odds, placar, suspensão)
//  - eventos personalizados de saldo e liquidação de apostas para o userId
const clients = new Set();

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const userId = url.searchParams.get('userId') || 'anon';
  ws.userId = userId;
  ws.isAlive = true;
  clients.add(ws);

  send(ws, { type: 'snapshot', events: engine.snapshot(), balance: betting.getBalance(userId) });

  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));
});

// Heartbeat: derruba conexões mortas após 30s sem pong.
const heartbeat = setInterval(() => {
  for (const ws of clients) {
    if (!ws.isAlive) { ws.terminate(); clients.delete(ws); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  }
}, 30_000);

// Broadcast de updates do motor.
engine.on('updates', (events) => {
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

// Mensagens dirigidas a um userId específico (saldo, liquidação).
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

// Encaminha eventos de saldo dinâmicos — registramos um listener por usuário
// na primeira vez que vemos esse userId conectar.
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

const shutdown = () => {
  clearInterval(heartbeat);
  engine.stop();
  wss.close();
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
