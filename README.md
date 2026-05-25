# OddsStream

A demo online sports-betting platform with **real-time odds streamed over WebSocket**.

It ships a self-contained Node.js backend (an odds simulation engine + a thin
betting service) and a zero-build single-page frontend that subscribes to a
WebSocket feed, renders live prices/scores, and lets the user place bets that
get settled automatically when an event ends.

---

## Table of contents

- [Features](#features)
- [Quick start](#quick-start)
- [Architecture overview](#architecture-overview)
- [Project layout](#project-layout)
- [Data model](#data-model)
- [REST API](#rest-api)
- [WebSocket protocol](#websocket-protocol)
- [How the odds engine works](#how-the-odds-engine-works)
- [How the betting service works](#how-the-betting-service-works)
- [How the client works](#how-the-client-works)
- [Operational notes & limitations](#operational-notes--limitations)

---

## Features

- **Live odds streaming** over WebSocket — every ~1.5s the engine ticks and
  pushes deltas to all connected clients.
- **Realistic price behavior** — a small random walk combined with a state-aware
  bias (e.g. the leading team's win odds drift down).
- **Live scoring** for soccer, basketball, and tennis, with sport-specific
  clocks (1H/2H, quarters, sets).
- **Market suspension after goals/points** — markets lock for a few seconds and
  re-price using a shock model that mimics real bookmakers.
- **In-play bet placement** with a betslip, stake quick-picks, and potential
  return preview.
- **Price-change protection** — if the price moves more than 5% between the
  moment the user clicked and the moment the bet hits the server, the bet is
  rejected with the new price and the user can retry.
- **Automatic settlement** — when an event finishes, all open bets on it are
  resolved and winners are credited; the client is notified in real time.
- **Auto-reconnecting client** with exponential backoff, snapshot replay, and
  per-event differential rendering (no full re-paint on each tick).
- **Per-user state** — each browser is assigned a stable `userId` in
  `localStorage` and starts with R$ 1,000.

## Quick start

```bash
npm install
npm start
# open http://localhost:3000
```

Use `npm run dev` to run the server with `node --watch` for hot reload on
backend changes. The port can be overridden with `PORT=4000 npm start`.

## Architecture overview

```
                       ┌──────────────────────────────────────┐
                       │              Browser SPA              │
                       │   public/index.html · app.js · css    │
                       └───────────┬──────────────┬────────────┘
                                   │  REST        │  WebSocket
                                   ▼              ▼
                       ┌──────────────────────────────────────┐
                       │       Express + ws server             │
                       │            server/index.js            │
                       └───────┬─────────────────────┬─────────┘
                               │                     │
                       ┌───────▼────────┐    ┌───────▼────────┐
                       │   OddsEngine    │    │ BettingService │
                       │  engine.js      │◀───│   bets.js      │
                       │  · tick loop    │    │  · placeBet    │
                       │  · price drift  │    │  · settle      │
                       │  · scoring sim  │    │  · validation  │
                       └─────────────────┘    └────────────────┘
                               ▲                      ▲
                               │                      │
                       ┌───────┴────────┐    ┌────────┴───────┐
                       │   data.js      │    │  In-memory     │
                       │  seed events   │    │  users + bets  │
                       └────────────────┘    └────────────────┘
```

Two singletons live inside the Node process and are wired together via Node
`EventEmitter`s:

- `OddsEngine` owns the canonical state of every sporting event (prices, score,
  clock, suspension) and emits `updates` and `finished` events on each tick.
- `BettingService` validates and stores bets, and listens for `engine.finished`
  to settle pending bets.

The HTTP server fans out engine events to all WebSocket clients, and routes
user-specific events (`balance`, `bet:settled`) only to that user's sockets.

## Project layout

```
public/
  index.html          Static page shell
  styles.css          Dark betting-house theme + animations
  app.js              SPA: WS client, state model, betslip, history

server/
  index.js            Express + WebSocketServer + REST/WS routing
  engine.js           OddsEngine: tick loop, price model, scoring, settlement trigger
  bets.js             BettingService: validation, balances, settlement logic
  data.js             Seed catalogue of events / markets / selections

package.json          ESM, deps: express, ws, nanoid
```

## Data model

An **event** represents one sporting fixture and looks like:

```ts
{
  id: 'evt_brasileirao_1',
  sport: 'futebol' | 'basquete' | 'tenis',
  league: 'Brasileirão Série A',
  home: 'Flamengo',
  away: 'Palmeiras',
  startTime: 1779728975819,         // ms epoch; pre-match events start later
  live: true,                       // toggled on when startTime is reached
  finished: false,                  // set true by OddsEngine.finishEvent
  score: { home: 1, away: 1 },
  clock: { minute: 38, period: '1T' } | null,
  suspendedUntil: 1779729012345 | null,  // markets are read-only until then
  markets: [
    {
      id: 'match_winner',
      name: 'Vencedor da Partida',
      closed: false,                // true once the event is over
      selections: [
        { id: 'home',  name: 'Flamengo', price: 2.13 },
        { id: 'draw',  name: 'Empate',   price: 3.21 },
        { id: 'away',  name: 'Palmeiras',price: 3.60 },
      ],
    },
    ...
  ],
}
```

A **bet** captures one stake placed against one selection:

```ts
{
  id: '0Swn2fBPb6',
  userId: 'u_abcdefgh',
  eventId, eventLabel,              // denormalized for easy history rendering
  marketId, marketName,
  selectionId, selectionName,
  price: 2.10,                      // locked at placement time
  stake: 50.00,
  potentialReturn: 105.00,          // stake * price (decimal odds)
  status: 'pending' | 'won' | 'lost',
  placedAt, settledAt,
}
```

## REST API

All write endpoints require the `x-user-id` header (any string; the server
auto-creates the user on first use with a R$ 1,000 starting balance).

| Method | Path                | Description                                |
| ------ | ------------------- | ------------------------------------------ |
| GET    | `/api/events`       | Full snapshot of all events                |
| GET    | `/api/events/:id`   | Single event by id                         |
| GET    | `/api/balance`      | Current balance for `x-user-id`            |
| GET    | `/api/bets`         | Bet history for `x-user-id`, newest first  |
| POST   | `/api/bets`         | Place a bet                                |

`POST /api/bets` request body:

```json
{
  "eventId": "evt_brasileirao_1",
  "marketId": "match_winner",
  "selectionId": "home",
  "stake": 25.00,
  "expectedPrice": 2.10
}
```

Response on success (`201`):

```json
{
  "bet":     { "id": "...", "status": "pending", ... },
  "balance": 975.00
}
```

Errors:

- `400` — validation error: invalid stake, unknown market/selection, event
  finished, market suspended, insufficient balance.
- `409` — price drifted more than 5% from `expectedPrice` while the request
  was in flight. The response includes the live price so the client can
  update the UI:
  ```json
  { "error": "Cotação mudou de 2.10 para 2.45.", "newPrice": 2.45 }
  ```

## WebSocket protocol

Endpoint: `ws://<host>/stream?userId=<id>`

The `userId` query parameter is used to scope user-specific messages
(`balance`, `bet:settled`). The server sends a snapshot on connect and then
pushes typed JSON messages:

| `type`             | Direction | Payload                                       |
| ------------------ | --------- | --------------------------------------------- |
| `snapshot`         | S→C       | `{ events: Event[], balance: number }`        |
| `updates`          | S→C       | `{ events: Event[] }` — events that changed   |
| `event:finished`   | S→C       | `{ event: Event }` — final score, all markets |
| `balance`          | S→C       | `{ balance: number }` — user balance changed  |
| `bet:settled`      | S→C       | `{ bet: Bet }` — a pending bet was resolved   |

The server runs a 30-second `ping/pong` heartbeat and drops sockets that miss
a pong. The client reconnects with exponential backoff (1s, 2s, 4s, …, capped
at 30s) and replays the snapshot on each reconnect.

## How the odds engine works

The engine (`server/engine.js`) is a single object whose only public mutator
is the timer-driven `tick()` method. The state lives in an in-memory
`Map<eventId, Event>` cloned from `server/data.js` at startup.

### Tick loop

Every `TICK_MS` (1500 ms by default) the engine walks every event and applies,
in order:

1. **Skip finished events** — once an event is marked `finished` it never
   moves again. This guard fixes a subtle bug where a finished event whose
   `startTime` is in the past would otherwise be silently flipped back to
   `live` by step 2 on the next tick.
2. **Promote pre-match → live** — if the configured `startTime` has been
   reached the event becomes `live` and gets a sport-specific clock.
3. **Clear stale suspensions** — `suspendedUntil` is reset once the timestamp
   passes.
4. **Advance the clock** — every tick is treated as +1 in-game minute. When
   the period rolls over (1H→2H, quarter→quarter, set won), it's reset; when
   the last period ends the event is finished.
5. **Maybe score** — a sport-tuned probability triggers a goal (soccer/tennis)
   or 2/3-point basket (basketball). If something is scored the event enters
   a `SUSPEND_MS` (4s) lock and prices jump via the shock model.
6. **Otherwise, drift prices** — every non-suspended selection's price walks
   a tiny random step plus a bias term.

After processing every event, the engine emits a single `updates` event with
all events that changed on this tick. The HTTP server picks that up and
broadcasts to every WebSocket client.

### Price model

Two complementary effects drive prices:

- **Drift** (`driftPrices`): each price gets a small Gaussian-ish nudge
  (`(Math.random() - 0.5) * 0.06`) plus a `bias` term that nudges the leading
  team's win odds down and the trailing team's up. Prices are clamped to
  `[1.01, 50.00]`.
- **Shock** (`repriceAfterScore`): when a side scores, the market jumps
  immediately — the scorer drops sharply, the opponent rises sharply, and
  the draw drifts up. Total-goals/total-points and both-teams-to-score
  markets are repriced with their own deltas (e.g. an "over" line drops
  after a goal because the threshold became easier).

### Settlement trigger

When an event ends the engine calls `finishEvent(evt)`, marks every market
`closed`, and emits `finished`. `BettingService` listens for that and runs
its settlement pass, so the engine never needs to know what bets exist.

## How the betting service works

`server/bets.js` exposes a single `betting` instance with:

- `getBalance(userId)` / `listBets(userId)`
- `placeBet({ userId, eventId, marketId, selectionId, stake, expectedPrice })`
- `settleEvent(evt)` (invoked automatically by an engine listener)

`placeBet` runs these checks in order and either commits or throws a typed
error (`statusCode` 400/409) that `index.js` translates to HTTP:

1. Stake within `[MIN_STAKE, MAX_STAKE]` and `≤ balance`.
2. Event exists and is not finished.
3. Market exists and is not closed.
4. Event is not currently `suspendedUntil`.
5. Selection exists.
6. **Price-change protection** — if the client provided `expectedPrice` and
   the live price has drifted more than 5%, throw `409` with `newPrice` so
   the UI can show the new price without re-submitting silently.

On success the user's balance is debited, the bet is stored in
`Map<betId, bet>` with status `pending`, and `bet:placed` /
`balance:<userId>` events are emitted.

Settlement (`settleEvent`) walks all pending bets for the finished event and
applies the market-specific resolution rules (e.g. for `over_under_2_5`,
"over" wins iff the total is strictly greater than 2.5). Winners get
`potentialReturn` credited; losers are simply marked `lost`. In both cases
`bet:settled` is emitted so the UI can react.

## How the client works

`public/app.js` is a single IIFE that owns a small local state model:

```js
state = {
  events: Map<eventId, Event>,   // hydrated from the WS snapshot
  balance: number,
  sportFilter: 'all' | 'futebol' | 'basquete' | 'tenis',
  selectedBet: { eventId, marketId, selectionId, price } | null,
  bets: Bet[],
}
```

### Rendering strategy

The first message (`snapshot`) renders the full grid. After that, **every
update is applied surgically to the already-rendered DOM** — we don't tear
down and rebuild on each tick. For each changed selection we:

- compare the previous and new price,
- update the text,
- force a reflow and add `.up` or `.down`, which triggers a 0.6s flash
  animation defined in `styles.css`.

This keeps the page steady (no flicker) even at 1.5s tick cadence with seven
events and dozens of selections.

### Betslip & price-change protection

Clicking a selection opens the betslip and stores the price *as seen by the
user*. While the betslip is open, ticks for that event keep the displayed
price live (the slip shows the current price, not a frozen one), but the
`expectedPrice` posted to the server is the one captured at click-time.
If the server rejects with `409`, the slip swaps in `newPrice` and shows
the error so the user can re-click "Apostar" with the new price.

### WebSocket lifecycle

The client opens a single WebSocket to `/stream?userId=…` on boot. On close
or error it schedules a reconnect with exponential backoff, capped at 30s,
and on success it gets a fresh snapshot and re-renders everything — this is
the recovery path after temporary network drops or server restarts.

A small connection indicator in the top bar (green/yellow/red dot + label)
makes the WS state visible at all times.

### Per-user identity

There is no login flow. On first visit, the client generates
`u_<random>` and persists it to `localStorage`. The same id is sent both
as the `x-user-id` REST header and as the `?userId=` WS query parameter,
so REST and WS operations refer to the same wallet and bet history.

## Operational notes & limitations

- **No persistence.** All events, balances, and bets live in memory.
  Restarting the server resets everything (including the seed events back
  to their initial scores). This is intentional for the demo.
- **No authentication.** `x-user-id` is trusted as-is. Do not expose this
  service to the public internet without an auth layer in front.
- **Sped-up game clocks.** Each tick advances 1 in-game minute, so an entire
  90-minute soccer match plays out in a few minutes of wall time. This makes
  the full lifecycle — pre-match → live → goal → suspension → re-price →
  settlement — observable in a short demo session.
- **Decimal odds, no margin.** Returns are computed as `stake * price`.
  A production bookmaker would price markets with a margin (overround).
