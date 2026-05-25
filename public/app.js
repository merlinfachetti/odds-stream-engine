// OddsStream client.
//
// Responsibilities:
//   - hold a local model of every event, hydrated from the WebSocket snapshot
//     and kept in sync via tick-level update messages;
//   - render the events grid once, then patch the DOM surgically on every
//     update (no full re-paint) and animate price changes;
//   - drive the betslip: stake input, return preview, price-change protection,
//     submission to the REST endpoint;
//   - keep the WebSocket connected through transient failures via exponential
//     backoff, and replay the snapshot after each reconnect.
//
// The whole file is one IIFE so nothing leaks into window globals.

(() => {
  // ---- Identity ---------------------------------------------------------
  // The userId is persisted to localStorage on first visit and sent both as
  // the REST `x-user-id` header and the WebSocket `?userId=` query string,
  // so the wallet/history is consistent across both transports.
  const USER_KEY = 'oddsstream:userId';
  let userId = localStorage.getItem(USER_KEY);
  if (!userId) {
    userId = 'u_' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem(USER_KEY, userId);
  }

  // ---- Local state ------------------------------------------------------
  const state = {
    events: new Map(),     // eventId -> Event (server-shaped)
    balance: 0,
    sportFilter: 'all',
    // The selection the user is about to bet on. `price` is updated as the
    // server pushes new ticks so the slip always shows the live price; the
    // value submitted to the server is captured at click time and lives in
    // the request body instead.
    selectedBet: null,     // { eventId, marketId, selectionId, price }
    bets: [],
  };

  // ---- DOM handles ------------------------------------------------------
  const $events    = document.getElementById('events');
  const $balance   = document.getElementById('balance');
  const $connDot   = document.getElementById('conn-dot');
  const $connLabel = document.getElementById('conn-label');
  const $history   = document.getElementById('history');
  const $bsEmpty   = document.getElementById('betslip-empty');
  const $bs        = document.getElementById('betslip');
  const $bsEvent   = document.getElementById('bs-event');
  const $bsMarket  = document.getElementById('bs-market');
  const $bsSel     = document.getElementById('bs-selection');
  const $bsPrice   = document.getElementById('bs-price');
  const $bsReturn  = document.getElementById('bs-return');
  const $bsError   = document.getElementById('bs-error');
  const $stake     = document.getElementById('stake');
  const $place     = document.getElementById('place-bet');
  const $clear     = document.getElementById('clear-bet');
  const $toasts    = document.getElementById('toasts');

  // ---- Formatters -------------------------------------------------------
  const fmtMoney = (n) => 'R$ ' + Number(n).toFixed(2).replace('.', ',');
  const fmtOdds  = (n) => Number(n).toFixed(2);

  // ---- WebSocket --------------------------------------------------------
  //
  // Single long-lived socket. On `close`/`error` we schedule a reconnect
  // with exponential backoff (1s, 2s, 4s, …, capped at 30s) so a flaky
  // network or server restart heals silently. Each successful connect
  // replays the snapshot, so we never have to reconcile partial state.
  let ws = null;
  let reconnectAttempt = 0;
  let reconnectTimer = null;

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${proto}://${location.host}/stream?userId=${encodeURIComponent(userId)}`;
    ws = new WebSocket(url);

    ws.onopen = () => {
      reconnectAttempt = 0;
      setConn('live', 'Conectado');
    };
    ws.onclose = () => {
      setConn('off', 'Desconectado');
      scheduleReconnect();
    };
    ws.onerror = () => {
      setConn('off', 'Erro de conexão');
    };
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      handleMessage(msg);
    };
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    const delay = Math.min(30_000, 1000 * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    setConn('off', `Reconectando em ${Math.round(delay / 1000)}s…`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function setConn(kind, label) {
    $connDot.className = `dot ${kind}`;
    $connLabel.textContent = label;
  }

  // ---- Server message router --------------------------------------------
  function handleMessage(msg) {
    switch (msg.type) {
      case 'snapshot':
        // Full state replacement — used on first connect and after every
        // reconnect, so the UI is always a faithful copy of the server view.
        state.events.clear();
        for (const evt of msg.events) state.events.set(evt.id, evt);
        if (typeof msg.balance === 'number') updateBalance(msg.balance);
        renderAll();
        loadBets();
        break;
      case 'updates':
        // Per-tick deltas — apply each event surgically.
        for (const evt of msg.events) applyEventUpdate(evt);
        break;
      case 'event:finished':
        applyEventUpdate(msg.event);
        toast(`Encerrado: ${msg.event.home} ${msg.event.score.home} x ${msg.event.score.away} ${msg.event.away}`);
        break;
      case 'balance':
        updateBalance(msg.balance);
        break;
      case 'bet:settled':
        upsertBet(msg.bet);
        renderHistory();
        toast(
          msg.bet.status === 'won'
            ? `Aposta GANHA: ${fmtMoney(msg.bet.potentialReturn)}`
            : `Aposta perdida: ${msg.bet.eventLabel}`,
          msg.bet.status === 'won' ? 'success' : 'error'
        );
        break;
    }
  }

  function applyEventUpdate(next) {
    const prev = state.events.get(next.id);
    state.events.set(next.id, next);
    renderEvent(next, prev);
  }

  function updateBalance(b) {
    state.balance = b;
    $balance.textContent = fmtMoney(b);
  }

  // ---- Rendering --------------------------------------------------------
  //
  // Strategy:
  //   - renderAll() rebuilds the events list from scratch (only used on
  //     snapshot, filter change, or when an event needs to appear/disappear
  //     because of those);
  //   - renderEvent() patches the existing DOM nodes for a single event,
  //     touching only score/clock/status/prices. This is what runs on every
  //     tick, so it must be cheap and must not flicker.

  function renderAll() {
    $events.innerHTML = '';
    const visible = Array.from(state.events.values())
      .filter((e) => state.sportFilter === 'all' || e.sport === state.sportFilter)
      .sort(sortEvents);
    for (const evt of visible) {
      $events.appendChild(buildEventEl(evt));
    }
  }

  // Live events first, then pre-match by start time, then finished at the
  // bottom — matches how real sportsbooks order their grids.
  function sortEvents(a, b) {
    if (a.live !== b.live) return a.live ? -1 : 1;
    if (a.finished !== b.finished) return a.finished ? 1 : -1;
    return a.startTime - b.startTime;
  }

  function renderEvent(next, prev) {
    let el = document.getElementById('evt-' + next.id);
    if (!el) {
      // The event isn't in the current filter view. If it has just changed
      // status (e.g. went live), fall back to a full re-render so the sort
      // order is correct.
      if (state.sportFilter === 'all' || next.sport === state.sportFilter) renderAll();
      return;
    }
    // Score and clock are tiny text updates — no animation needed.
    const $score = el.querySelector('.score');
    if ($score) $score.textContent = `${next.score.home} - ${next.score.away}`;
    const $clock = el.querySelector('.clock');
    if ($clock) $clock.textContent = clockLabel(next);
    el.classList.toggle('suspended', !!(next.suspendedUntil && next.suspendedUntil > Date.now()));
    el.classList.toggle('finished', !!next.finished);

    // Price updates: only touch the DOM if the displayed price actually
    // changed (>= 0.005), and trigger a one-shot up/down flash animation
    // by removing the class, forcing a reflow, and re-adding it.
    for (const mkt of next.markets) {
      for (const sel of mkt.selections) {
        const id = `sel-${next.id}-${mkt.id}-${sel.id}`;
        const $sel = document.getElementById(id);
        if (!$sel) continue;
        const $price = $sel.querySelector('.price');
        const oldVal = parseFloat($price.textContent);
        const newVal = sel.price;
        if (Math.abs(oldVal - newVal) >= 0.005) {
          $price.textContent = fmtOdds(newVal);
          $sel.classList.remove('up', 'down');
          // Reading offsetWidth forces a synchronous layout; without it the
          // browser would batch the remove + add and skip the animation.
          void $sel.offsetWidth;
          $sel.classList.add(newVal > oldVal ? 'up' : 'down');
        }
        $sel.classList.toggle('suspended', !!(next.suspendedUntil && next.suspendedUntil > Date.now()) || !!mkt.closed);
      }
    }

    // Keep the betslip's displayed price in sync if it's currently showing
    // a selection from this event. The slip shows the *live* price; what
    // gets submitted (state.selectedBet.price) is also kept in sync but
    // protected against shocks by the server's >5% drift check.
    if (state.selectedBet && state.selectedBet.eventId === next.id) {
      const mkt = next.markets.find((m) => m.id === state.selectedBet.marketId);
      const sel = mkt?.selections.find((s) => s.id === state.selectedBet.selectionId);
      if (sel) {
        state.selectedBet.price = sel.price;
        $bsPrice.textContent = fmtOdds(sel.price);
        recomputeReturn();
      }
    }
  }

  function buildEventEl(evt) {
    const el = document.createElement('div');
    el.className = 'event';
    el.id = 'evt-' + evt.id;
    el.classList.toggle('suspended', !!(evt.suspendedUntil && evt.suspendedUntil > Date.now()));
    el.classList.toggle('finished', !!evt.finished);

    el.innerHTML = `
      <div class="event-head">
        <div class="league">
          ${evt.live ? '<span class="live-tag">AO VIVO</span>' : '<span class="pre-tag">PRÉ-JOGO</span>'}
          <span>${evt.league}</span>
        </div>
        <span class="clock">${clockLabel(evt)}</span>
      </div>
      <div class="teams">
        <div class="team home">${evt.home}</div>
        <div class="score">${evt.score.home} - ${evt.score.away}</div>
        <div class="team away">${evt.away}</div>
      </div>
      <div class="markets"></div>
    `;

    const $markets = el.querySelector('.markets');
    for (const mkt of evt.markets) {
      const $mkt = document.createElement('div');
      $mkt.className = 'market';
      const $name = document.createElement('div');
      $name.className = 'market-name';
      $name.textContent = mkt.name;
      const $sels = document.createElement('div');
      $sels.className = 'selections';
      for (const sel of mkt.selections) {
        const $sel = document.createElement('button');
        $sel.className = 'selection';
        $sel.id = `sel-${evt.id}-${mkt.id}-${sel.id}`;
        if ((evt.suspendedUntil && evt.suspendedUntil > Date.now()) || mkt.closed) {
          $sel.classList.add('suspended');
        }
        $sel.innerHTML = `<span class="name">${sel.name}</span><span class="price">${fmtOdds(sel.price)}</span>`;
        $sel.addEventListener('click', () => selectBet(evt.id, mkt.id, sel.id));
        $sels.appendChild($sel);
      }
      $mkt.appendChild($name);
      $mkt.appendChild($sels);
      $markets.appendChild($mkt);
    }
    return el;
  }

  function clockLabel(evt) {
    if (evt.finished) return 'Encerrado';
    if (!evt.live) {
      const date = new Date(evt.startTime);
      return date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    }
    if (!evt.clock) return 'AO VIVO';
    return `${evt.clock.period} · ${String(evt.clock.minute).padStart(2, '0')}'`;
  }

  // ---- Betslip ----------------------------------------------------------
  function selectBet(eventId, marketId, selectionId) {
    const evt = state.events.get(eventId);
    if (!evt) return;
    // Refuse clicks on suspended or finished events — matches the server's
    // own validation and gives instant feedback instead of waiting for a 400.
    if (evt.suspendedUntil && evt.suspendedUntil > Date.now()) {
      toast('Mercado suspenso. Aguarde…', 'warn');
      return;
    }
    if (evt.finished) return;
    const mkt = evt.markets.find((m) => m.id === marketId);
    const sel = mkt?.selections.find((s) => s.id === selectionId);
    if (!sel) return;

    state.selectedBet = { eventId, marketId, selectionId, price: sel.price };
    $bsEmpty.classList.add('hidden');
    $bs.classList.remove('hidden');
    $bsEvent.textContent = `${evt.home} vs ${evt.away}`;
    $bsMarket.textContent = mkt.name;
    $bsSel.textContent = sel.name;
    $bsPrice.textContent = fmtOdds(sel.price);
    $bsError.classList.add('hidden');
    recomputeReturn();

    document.querySelectorAll('.selection.active').forEach((n) => n.classList.remove('active'));
    document.getElementById(`sel-${eventId}-${marketId}-${selectionId}`)?.classList.add('active');
  }

  function clearBet() {
    state.selectedBet = null;
    $bs.classList.add('hidden');
    $bsEmpty.classList.remove('hidden');
    $bsError.classList.add('hidden');
    document.querySelectorAll('.selection.active').forEach((n) => n.classList.remove('active'));
  }

  function recomputeReturn() {
    const stake = Number($stake.value);
    if (!state.selectedBet || !Number.isFinite(stake) || stake <= 0) {
      $bsReturn.textContent = fmtMoney(0);
      return;
    }
    // Decimal-odds payout: stake × price (includes the stake itself).
    $bsReturn.textContent = fmtMoney(stake * state.selectedBet.price);
  }

  async function placeBet() {
    if (!state.selectedBet) return;
    const stake = Number($stake.value);
    if (!Number.isFinite(stake) || stake < 1) {
      showBetError('Valor mínimo de R$ 1,00.');
      return;
    }
    if (stake > state.balance) {
      showBetError('Saldo insuficiente.');
      return;
    }
    $place.disabled = true;
    $bsError.classList.add('hidden');
    try {
      const res = await fetch('/api/bets', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-user-id': userId },
        body: JSON.stringify({
          eventId: state.selectedBet.eventId,
          marketId: state.selectedBet.marketId,
          selectionId: state.selectedBet.selectionId,
          stake,
          // expectedPrice is checked server-side. If the live price has
          // drifted more than 5% we'll get back 409 + newPrice.
          expectedPrice: state.selectedBet.price,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        // Server says the price moved — patch the slip so the user can
        // re-submit at the new price instead of being silently re-quoted.
        if (data.newPrice) {
          state.selectedBet.price = data.newPrice;
          $bsPrice.textContent = fmtOdds(data.newPrice);
          recomputeReturn();
        }
        showBetError(data.error || 'Erro ao registrar aposta.');
        return;
      }
      updateBalance(data.balance);
      upsertBet(data.bet);
      renderHistory();
      toast(`Aposta registrada: ${fmtMoney(data.bet.stake)} @ ${fmtOdds(data.bet.price)}`);
      clearBet();
    } catch (err) {
      showBetError('Falha de rede. Tente novamente.');
    } finally {
      $place.disabled = false;
    }
  }

  function showBetError(msg) {
    $bsError.textContent = msg;
    $bsError.classList.remove('hidden');
  }

  // ---- History ----------------------------------------------------------
  async function loadBets() {
    try {
      const res = await fetch('/api/bets', { headers: { 'x-user-id': userId } });
      const data = await res.json();
      state.bets = data.bets || [];
      renderHistory();
    } catch { /* offline — the WS reconnect will re-trigger this */ }
  }

  function upsertBet(bet) {
    const idx = state.bets.findIndex((b) => b.id === bet.id);
    if (idx >= 0) state.bets[idx] = bet;
    else state.bets.unshift(bet);
  }

  function renderHistory() {
    $history.innerHTML = '';
    for (const bet of state.bets.slice(0, 30)) {
      const el = document.createElement('div');
      el.className = `bet ${bet.status}`;
      el.innerHTML = `
        <div class="bet-head">
          <span>${bet.eventLabel}</span>
          <span>@ ${fmtOdds(bet.price)}</span>
        </div>
        <div class="bet-meta">${bet.marketName} · ${bet.selectionName}</div>
        <div class="bet-footer">
          <span>Aposta: ${fmtMoney(bet.stake)}</span>
          <span class="status">${
            bet.status === 'pending' ? 'em andamento' :
            bet.status === 'won' ? `+ ${fmtMoney(bet.potentialReturn)}` :
            'perdida'
          }</span>
        </div>
      `;
      $history.appendChild(el);
    }
  }

  // ---- Toasts -----------------------------------------------------------
  function toast(msg, kind = 'success') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    $toasts.appendChild(el);
    setTimeout(() => {
      el.style.transition = 'opacity 0.3s ease';
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 350);
    }, 3500);
  }

  // ---- Event bindings ---------------------------------------------------
  document.querySelectorAll('.filter').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.filter').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.sportFilter = btn.dataset.sport;
      renderAll();
    });
  });

  document.querySelectorAll('.quick button').forEach((btn) => {
    btn.addEventListener('click', () => {
      $stake.value = btn.dataset.stake;
      recomputeReturn();
    });
  });

  $stake.addEventListener('input', recomputeReturn);
  $place.addEventListener('click', placeBet);
  $clear.addEventListener('click', clearBet);

  // ---- Boot --------------------------------------------------------------
  connect();
})();
