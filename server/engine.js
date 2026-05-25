// Motor de odds em tempo real.
//
// - Mantém o estado canônico dos eventos esportivos (preços, placar, relógio).
// - Aplica passos de simulação periódicos: flutuação de preços, gols/pontos,
//   avanço do relógio e suspensão temporária dos mercados (típico de bookmakers
//   reais quando um evento de risco acontece em campo).
// - Emite eventos para os assinantes (servidor WebSocket e módulo de apostas).

import { EventEmitter } from 'node:events';
import { SEED_EVENTS } from './data.js';

const TICK_MS = 1500;            // intervalo entre passos de simulação
const SUSPEND_MS = 4000;         // duração da suspensão pós-gol
const MIN_PRICE = 1.01;
const MAX_PRICE = 50.0;

const clone = (obj) => JSON.parse(JSON.stringify(obj));
const round2 = (n) => Math.round(n * 100) / 100;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

class OddsEngine extends EventEmitter {
  constructor() {
    super();
    this.events = new Map();
    for (const evt of SEED_EVENTS) {
      this.events.set(evt.id, clone(evt));
    }
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  snapshot() {
    return Array.from(this.events.values()).map(clone);
  }

  getEvent(id) {
    const evt = this.events.get(id);
    return evt ? clone(evt) : null;
  }

  // Acesso interno (não clonado) — usado pelo módulo de apostas para liquidar.
  _rawEvent(id) {
    return this.events.get(id);
  }

  tick() {
    const now = Date.now();
    const updates = [];

    for (const evt of this.events.values()) {
      if (evt.finished) continue;

      // Eventos pré-live entram ao vivo quando chega o horário.
      if (!evt.live && evt.startTime <= now) {
        evt.live = true;
        evt.clock = evt.sport === 'futebol'
          ? { minute: 0, period: '1T' }
          : evt.sport === 'basquete'
            ? { minute: 0, period: '1Q' }
            : { minute: 0, period: 'Set 1' };
      }

      if (!evt.live) continue;

      // Sai da suspensão se já passou o tempo.
      if (evt.suspendedUntil && evt.suspendedUntil <= now) {
        evt.suspendedUntil = null;
      }

      this.advanceClock(evt);
      const scored = this.maybeScore(evt);
      if (scored) {
        evt.suspendedUntil = now + SUSPEND_MS;
        this.repriceAfterScore(evt, scored);
      } else if (!evt.suspendedUntil) {
        this.driftPrices(evt);
      }

      updates.push(clone(evt));
    }

    if (updates.length > 0) {
      this.emit('updates', updates);
    }
  }

  advanceClock(evt) {
    if (!evt.clock) return;
    // Cada tick avança 1 minuto fictício (acelera o jogo para fins de demo).
    evt.clock.minute += 1;

    if (evt.sport === 'futebol') {
      if (evt.clock.period === '1T' && evt.clock.minute >= 45) {
        evt.clock = { minute: 0, period: '2T' };
      } else if (evt.clock.period === '2T' && evt.clock.minute >= 45) {
        this.finishEvent(evt);
      }
    } else if (evt.sport === 'basquete') {
      const periods = ['1Q', '2Q', '3Q', '4Q'];
      const idx = periods.indexOf(evt.clock.period);
      if (evt.clock.minute >= 12) {
        if (idx >= 0 && idx < periods.length - 1) {
          evt.clock = { minute: 0, period: periods[idx + 1] };
        } else {
          this.finishEvent(evt);
        }
      }
    } else if (evt.sport === 'tenis') {
      // Tênis encerra quando alguém ganha 2 sets (melhor de 3 para a demo).
      if (evt.score.home >= 2 || evt.score.away >= 2) {
        this.finishEvent(evt);
      }
    }
  }

  maybeScore(evt) {
    // Probabilidade calibrada por esporte para gerar pontuação ao longo do jogo.
    const prob = evt.sport === 'futebol'
      ? 0.04
      : evt.sport === 'basquete'
        ? 0.55
        : 0.06; // tênis: ganhar um set
    if (Math.random() > prob) return null;

    const homeScored = Math.random() < 0.5;
    const points = evt.sport === 'basquete'
      ? (Math.random() < 0.45 ? 2 : 3)
      : 1;
    if (homeScored) evt.score.home += points;
    else evt.score.away += points;
    return homeScored ? 'home' : 'away';
  }

  finishEvent(evt) {
    evt.live = false;
    evt.finished = true;
    evt.clock = { minute: 0, period: 'FT' };
    // Mercados ficam fechados.
    for (const mkt of evt.markets) mkt.closed = true;
    this.emit('finished', clone(evt));
  }

  driftPrices(evt) {
    // Flutuação browniana leve em torno do preço corrente, com pequena
    // tendência conforme o estado do jogo (quem está vencendo "puxa" suas odds
    // para baixo, o adversário sobe).
    const lead = evt.score.home - evt.score.away;
    for (const mkt of evt.markets) {
      if (mkt.closed) continue;
      for (const sel of mkt.selections) {
        const bias = this.biasForSelection(mkt.id, sel.id, lead);
        const noise = (Math.random() - 0.5) * 0.06;
        const delta = bias + noise;
        const next = clamp(round2(sel.price + delta), MIN_PRICE, MAX_PRICE);
        sel.price = next;
      }
    }
  }

  biasForSelection(marketId, selectionId, lead) {
    if (marketId === 'match_winner') {
      if (selectionId === 'home') return lead > 0 ? -0.03 : lead < 0 ? 0.03 : 0;
      if (selectionId === 'away') return lead < 0 ? -0.03 : lead > 0 ? 0.03 : 0;
      if (selectionId === 'draw') return Math.abs(lead) > 0 ? 0.04 : -0.02;
    }
    return 0;
  }

  repriceAfterScore(evt, who) {
    // Movimento de preço típico de pós-gol: o time que marcou cai forte,
    // o adversário sobe, e o mercado fica suspenso por alguns segundos.
    for (const mkt of evt.markets) {
      if (mkt.closed) continue;
      for (const sel of mkt.selections) {
        let delta = 0;
        if (mkt.id === 'match_winner') {
          if (sel.id === who) delta = -0.35;
          else if (sel.id === 'draw') delta = +0.20;
          else delta = +0.45;
        } else if (mkt.id === 'over_under_2_5' || mkt.id === 'over_under_210_5') {
          if (sel.id === 'over') delta = -0.15;
          else delta = +0.15;
        } else if (mkt.id === 'both_teams_to_score') {
          const otherSideScored = (who === 'home' && evt.score.away > 0) ||
                                   (who === 'away' && evt.score.home > 0);
          if (sel.id === 'yes') delta = otherSideScored ? -0.40 : -0.05;
          else delta = otherSideScored ? +0.50 : +0.05;
        }
        sel.price = clamp(round2(sel.price + delta), MIN_PRICE, MAX_PRICE);
      }
    }
  }
}

export const engine = new OddsEngine();
