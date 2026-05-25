// Módulo de gestão de apostas: validação, registro, liquidação.
//
// O saldo do usuário e o livro de apostas são mantidos em memória — o objetivo
// é demonstrar o fluxo ponta-a-ponta de uma plataforma de apostas online com
// preços ao vivo, não persistir contas reais.

import { EventEmitter } from 'node:events';
import { nanoid } from 'nanoid';
import { engine } from './engine.js';

const STARTING_BALANCE = 1000.00;
const MIN_STAKE = 1.00;
const MAX_STAKE = 1000.00;

class BettingService extends EventEmitter {
  constructor() {
    super();
    this.users = new Map(); // userId -> { balance }
    this.bets = new Map();  // betId -> bet
  }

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

  placeBet({ userId, eventId, marketId, selectionId, stake, expectedPrice }) {
    const user = this.ensureUser(userId);

    const stakeNum = Number(stake);
    if (!Number.isFinite(stakeNum) || stakeNum < MIN_STAKE || stakeNum > MAX_STAKE) {
      throw badRequest(`Stake deve estar entre R$ ${MIN_STAKE.toFixed(2)} e R$ ${MAX_STAKE.toFixed(2)}.`);
    }
    if (stakeNum > user.balance) {
      throw badRequest('Saldo insuficiente.');
    }

    const evt = engine._rawEvent(eventId);
    if (!evt) throw badRequest('Evento não encontrado.');
    if (evt.finished) throw badRequest('Evento já encerrado.');

    const market = evt.markets.find((m) => m.id === marketId);
    if (!market) throw badRequest('Mercado não encontrado.');
    if (market.closed) throw badRequest('Mercado fechado.');

    if (evt.suspendedUntil && evt.suspendedUntil > Date.now()) {
      throw badRequest('Mercado temporariamente suspenso. Tente novamente em alguns segundos.');
    }

    const selection = market.selections.find((s) => s.id === selectionId);
    if (!selection) throw badRequest('Seleção não encontrada.');

    // Proteção contra "price changed": rejeita se o preço se moveu além da
    // tolerância desde que o usuário viu a tela.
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

    user.balance = round2(user.balance - stakeNum);

    const bet = {
      id: nanoid(10),
      userId,
      eventId,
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

  // Liquidação: chamado quando um evento termina. Resolve todas as apostas
  // pendentes daquele evento conforme o resultado final.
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

// Liquida automaticamente quando o motor reporta fim de jogo.
engine.on('finished', (evt) => betting.settleEvent(evt));
