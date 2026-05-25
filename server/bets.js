// Betting service: validation, placement, settlement.
//
// State (users and bets) lives entirely in memory and is keyed by an opaque
// `userId` chosen by the client — there is no auth layer here. The goal is to
// demonstrate the end-to-end flow of a live-odds platform, not to be a real
// production wallet.
//
// The service emits events that the HTTP/WS layer translates into messages:
//   'bet:placed'         -> bookkeeping; not currently forwarded to clients
//   'bet:settled'        -> forwarded to the bet's owner
//   'balance:<userId>'   -> forwarded to that user's open sockets
//
// Settlement is wired up at the bottom of this file: every time the engine
// finishes an event, we resolve all pending bets on it.

import { EventEmitter } from 'node:events';
import { nanoid } from 'nanoid';
import { engine } from './engine.js';

// Wallet & stake limits. New users start with R$ 1,000 so a demo session can
// place a meaningful number of bets without topping up.
const STARTING_BALANCE = 1000.00;
const MIN_STAKE = 1.00;
const MAX_STAKE = 1000.00;

class BettingService extends EventEmitter {
  constructor() {
    super();
    this.users = new Map(); // userId -> { balance }
    this.bets = new Map();  // betId  -> bet
  }

  // Auto-provision a user the first time we see them. No login flow exists.
  ensureUser(userId) {
    if (!this.users.has(userId)) {
      this.users.set(userId, { balance: STARTING_BALANCE });
    }
    return this.users.get(userId);
  }

  getBalance(userId) {
    return this.ensureUser(userId).balance;
  }

  listBets(userId) {
    return Array.from(this.bets.values())
      .filter((b) => b.userId === userId)
      .sort((a, b) => b.placedAt - a.placedAt);
  }

  // Places one bet. Validates everything first, then debits the wallet and
  // stores the bet atomically (from the caller's perspective — Node's single
  // event loop makes this safe without locks).
  //
  // Throws an error with `statusCode` 400 (validation) or 409 (price drift)
  // which index.js translates into HTTP responses.
  placeBet({ userId, eventId, marketId, selectionId, stake, expectedPrice }) {
    const user = this.ensureUser(userId);

    // --- 1. Stake bounds ---------------------------------------------------
    const stakeNum = Number(stake);
    if (!Number.isFinite(stakeNum) || stakeNum < MIN_STAKE || stakeNum > MAX_STAKE) {
      throw badRequest(`Stake deve estar entre R$ ${MIN_STAKE.toFixed(2)} e R$ ${MAX_STAKE.toFixed(2)}.`);
    }
    if (stakeNum > user.balance) {
      throw badRequest('Saldo insuficiente.');
    }

    // --- 2. Event / market / selection existence and state -----------------
    const evt = engine._rawEvent(eventId);
    if (!evt) throw badRequest('Evento não encontrado.');
    if (evt.finished) throw badRequest('Evento já encerrado.');

    const market = evt.markets.find((m) => m.id === marketId);
    if (!market) throw badRequest('Mercado não encontrado.');
    if (market.closed) throw badRequest('Mercado fechado.');

    // Refuse bets while a goal/basket is still being absorbed by the engine.
    // The new prices already exist in `selection.price` but the market is
    // intentionally closed so traders can't snipe stale lines.
    if (evt.suspendedUntil && evt.suspendedUntil > Date.now()) {
      throw badRequest('Mercado temporariamente suspenso. Tente novamente em alguns segundos.');
    }

    const selection = market.selections.find((s) => s.id === selectionId);
    if (!selection) throw badRequest('Seleção não encontrada.');

    // --- 3. Price-change protection ---------------------------------------
    // The client sends the price it had on screen at click-time. If the live
    // price has moved more than 5% since then, reject the bet and return the
    // new price so the UI can show it instead of silently changing the user's
    // committed odds. Tolerance of 5% absorbs normal drift but catches shocks.
    const currentPrice = selection.price;
    if (expectedPrice != null) {
      const expected = Number(expectedPrice);
      if (Number.isFinite(expected)) {
        const drift = Math.abs(currentPrice - expected) / expected;
        if (drift > 0.05) {
          throw conflict(`Cotação mudou de ${expected.toFixed(2)} para ${currentPrice.toFixed(2)}.`, {
            newPrice: currentPrice,
          });
        }
      }
    }

    // --- 4. Commit ---------------------------------------------------------
    user.balance = round2(user.balance - stakeNum);

    const bet = {
      id: nanoid(10),
      userId,
      eventId,
      // Denormalized labels so the history view doesn't need to keep the
      // event around after it's been settled and removed.
      eventLabel: `${evt.home} vs ${evt.away}`,
      marketId,
      marketName: market.name,
      selectionId,
      selectionName: selection.name,
      price: currentPrice,
      stake: round2(stakeNum),
      potentialReturn: round2(stakeNum * currentPrice),
      status: 'pending',
      placedAt: Date.now(),
    };
    this.bets.set(bet.id, bet);

    this.emit('bet:placed', bet);
    this.emit(`balance:${userId}`, user.balance);

    return { bet, balance: user.balance };
  }

  // Called automatically when the engine reports an event finished. Walks all
  // pending bets on that event, resolves them by market-specific rules, and
  // credits winners.
  settleEvent(evt) {
    for (const bet of this.bets.values()) {
      if (bet.eventId !== evt.id || bet.status !== 'pending') continue;
      const won = this.didWin(bet, evt);
      if (won) {
        bet.status = 'won';
        const user = this.ensureUser(bet.userId);
        user.balance = round2(user.balance + bet.potentialReturn);
        this.emit(`balance:${bet.userId}`, user.balance);
      } else {
        bet.status = 'lost';
      }
      bet.settledAt = Date.now();
      this.emit('bet:settled', bet);
    }
  }

  // Market-specific resolution. Add new markets here when extending the
  // catalogue. Anything not recognized defaults to a loss for safety.
  didWin(bet, evt) {
    const { home, away } = evt.score;
    if (bet.marketId === 'match_winner') {
      if (bet.selectionId === 'home') return home > away;
      if (bet.selectionId === 'away') return away > home;
      if (bet.selectionId === 'draw') return home === away;
    }
    if (bet.marketId === 'over_under_2_5') {
      const total = home + away;
      return bet.selectionId === 'over' ? total > 2.5 : total < 2.5;
    }
    if (bet.marketId === 'over_under_210_5') {
      const total = home + away;
      return bet.selectionId === 'over' ? total > 210.5 : total < 210.5;
    }
    if (bet.marketId === 'both_teams_to_score') {
      const both = home > 0 && away > 0;
      return bet.selectionId === 'yes' ? both : !both;
    }
    if (bet.marketId === 'total_sets') {
      const total = home + away;
      return bet.selectionId === 'over' ? total > 2.5 : total < 2.5;
    }
    return false;
  }
}

// Typed error helpers — `statusCode` is read by the Express route handler.
function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}
function conflict(message, extra = {}) {
  const err = new Error(message);
  err.statusCode = 409;
  Object.assign(err, extra);
  return err;
}
const round2 = (n) => Math.round(n * 100) / 100;

export const betting = new BettingService();

// Wiring: when the engine finishes an event, settle bets on it. This is the
// only coupling between the two modules — engine.js never imports bets.js.
engine.on('finished', (evt) => betting.settleEvent(evt));
