// Real-time odds engine.
//
// This module owns the canonical state of every sporting event (prices,
// score, clock, market suspension). A timer fires every TICK_MS and walks
// the events, applying a simulation step that:
//
//   1. promotes pre-match events to live when their start time is reached;
//   2. advances the in-game clock and rolls over periods;
//   3. occasionally scores a goal/basket/set, which triggers a short
//      market suspension and a price shock (mimicking real bookmakers);
//   4. otherwise applies a small random walk to every price, plus a bias
//      that pushes the winning side's odds down and the losing side's up.
//
// Public API:
//   engine.start() / engine.stop()        — controls the tick timer
//   engine.snapshot()                     — clone of all events (safe for JSON)
//   engine.getEvent(id)                   — clone of one event
//   engine.on('updates', events => …)     — emitted once per tick with changes
//   engine.on('finished', event => …)     — emitted when an event ends
//
// The engine never references bets directly. The betting service listens for
// `finished` to run settlement, so the two modules stay decoupled.

import { EventEmitter } from 'node:events';
import { SEED_EVENTS } from './data.js';

// Engine tuning constants. Lower TICK_MS = more frequent updates, but also
// more WebSocket traffic; 1.5s is a good demo cadence.
const TICK_MS = 1500;
const SUSPEND_MS = 4000;   // how long markets stay locked after a goal/basket
const MIN_PRICE = 1.01;    // hard floor — decimal odds below 1.01 are nonsense
const MAX_PRICE = 50.0;    // hard ceiling — keeps long-shot prices bounded

const clone = (obj) => JSON.parse(JSON.stringify(obj));
const round2 = (n) => Math.round(n * 100) / 100;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

class OddsEngine extends EventEmitter {
  constructor() {
    super();
    // Keyed by event id so getEvent / settlement are O(1).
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

  // snapshot() and getEvent() always return clones so callers can JSON.stringify
  // them without locking, and so the engine's internal state can never be
  // mutated from outside.
  snapshot() {
    return Array.from(this.events.values()).map(clone);
  }

  getEvent(id) {
    const evt = this.events.get(id);
    return evt ? clone(evt) : null;
  }

  // Internal accessor that does NOT clone — used by the betting service when
  // it needs to read live prices to validate a placement.
  _rawEvent(id) {
    return this.events.get(id);
  }

  // One simulation step. Walks every event and may mutate its score, clock,
  // prices, and suspension state. Emits a single 'updates' event at the end
  // with all events that participated this tick (the server fans this out to
  // WebSocket clients).
  tick() {
    const now = Date.now();
    const updates = [];

    for (const evt of this.events.values()) {
      // Finished events are immutable. Without this guard, the next step
      // would re-promote any finished event whose startTime is in the past
      // back to `live: true`, creating an infinite "finished" loop.
      if (evt.finished) continue;

      // Promote pre-match → live once the kickoff time is reached.
      if (!evt.live && evt.startTime <= now) {
        evt.live = true;
        evt.clock = evt.sport === 'futebol'
          ? { minute: 0, period: '1T' }
          : evt.sport === 'basquete'
            ? { minute: 0, period: '1Q' }
            : { minute: 0, period: 'Set 1' };
      }

      if (!evt.live) continue;

      // Clear suspensions that have expired so the market re-opens.
      if (evt.suspendedUntil && evt.suspendedUntil <= now) {
        evt.suspendedUntil = null;
      }

      this.advanceClock(evt);

      // A goal/basket triggers a brief suspension AND a price shock; otherwise
      // we just drift prices around their current values. We never do both on
      // the same tick — a freshly-shocked market shouldn't be drifted on top.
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

  // Each tick advances the in-game clock by 1 minute. This is intentionally
  // sped up so a full 90-minute match plays out in a few minutes of wall time,
  // letting a demo session observe the full lifecycle (live → goal → settle).
  advanceClock(evt) {
    if (!evt.clock) return;
    evt.clock.minute += 1;

    if (evt.sport === 'futebol') {
      // Half ends at 45'; match ends at 90' (full time).
      if (evt.clock.period === '1T' && evt.clock.minute >= 45) {
        evt.clock = { minute: 0, period: '2T' };
      } else if (evt.clock.period === '2T' && evt.clock.minute >= 45) {
        this.finishEvent(evt);
      }
    } else if (evt.sport === 'basquete') {
      // Four 12-minute quarters; advance to the next quarter or finish.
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
      // Best-of-3 — first to 2 sets wins. The "score" carries sets, not games.
      if (evt.score.home >= 2 || evt.score.away >= 2) {
        this.finishEvent(evt);
      }
    }
  }

  // Probabilistic scoring tuned per sport so the average game produces a
  // realistic number of events in the time it takes to play out.
  //   - soccer: ~1 goal every ~25 ticks (~4%)
  //   - basketball: a basket on most ticks (~55%)
  //   - tennis: a set roughly every ~17 ticks (~6%)
  maybeScore(evt) {
    const prob = evt.sport === 'futebol'
      ? 0.04
      : evt.sport === 'basquete'
        ? 0.55
        : 0.06;
    if (Math.random() > prob) return null;

    const homeScored = Math.random() < 0.5;
    // 2-pointers slightly more common than 3-pointers in this simulation.
    const points = evt.sport === 'basquete'
      ? (Math.random() < 0.45 ? 2 : 3)
      : 1;
    if (homeScored) evt.score.home += points;
    else evt.score.away += points;
    return homeScored ? 'home' : 'away';
  }

  // Marks an event as finished and closes every market. This is also the
  // hook that triggers bet settlement: BettingService listens on 'finished'.
  finishEvent(evt) {
    evt.live = false;
    evt.finished = true;
    evt.clock = { minute: 0, period: 'FT' };
    for (const mkt of evt.markets) mkt.closed = true;
    this.emit('finished', clone(evt));
  }

  // Brownian-style price drift. Each price is nudged by:
  //   delta = bias(market, selection, lead) + uniform(-0.03, +0.03)
  // The bias term skews prices in the "right" direction given the current
  // score (winning side tightens, losing side lengthens) so the drift feels
  // tied to the game rather than fully random.
  driftPrices(evt) {
    const lead = evt.score.home - evt.score.away;
    for (const mkt of evt.markets) {
      if (mkt.closed) continue;
      for (const sel of mkt.selections) {
        const bias = this.biasForSelection(mkt.id, sel.id, lead);
        const noise = (Math.random() - 0.5) * 0.06;
        const delta = bias + noise;
        sel.price = clamp(round2(sel.price + delta), MIN_PRICE, MAX_PRICE);
      }
    }
  }

  // Market-specific drift bias. We only bias the match-winner market here;
  // totals and BTTS are left to pure noise during drift, with their main
  // movement coming from the post-score shock model.
  biasForSelection(marketId, selectionId, lead) {
    if (marketId === 'match_winner') {
      if (selectionId === 'home') return lead > 0 ? -0.03 : lead < 0 ? 0.03 : 0;
      if (selectionId === 'away') return lead < 0 ? -0.03 : lead > 0 ? 0.03 : 0;
      // Draw odds rise when the scores diverge (a draw becomes less likely)
      // and tighten slightly when level.
      if (selectionId === 'draw') return Math.abs(lead) > 0 ? 0.04 : -0.02;
    }
    return 0;
  }

  // Post-score shock. The team that just scored tightens hard, the opponent
  // lengthens hard, and dependent markets (totals, BTTS) jump in the
  // appropriate direction. Real bookmakers do this AND suspend the market
  // for a few seconds to prevent arbitrage on stale prices — see
  // `suspendedUntil` in tick().
  repriceAfterScore(evt, who) {
    for (const mkt of evt.markets) {
      if (mkt.closed) continue;
      for (const sel of mkt.selections) {
        let delta = 0;
        if (mkt.id === 'match_winner') {
          if (sel.id === who) delta = -0.35;
          else if (sel.id === 'draw') delta = +0.20;
          else delta = +0.45;
        } else if (mkt.id === 'over_under_2_5' || mkt.id === 'over_under_210_5') {
          // The threshold became "easier" — "over" shortens, "under" lengthens.
          if (sel.id === 'over') delta = -0.15;
          else delta = +0.15;
        } else if (mkt.id === 'both_teams_to_score') {
          // If the other side has already scored, BTTS:yes is now a winner —
          // the price collapses. If they haven't, this is only a small nudge.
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
