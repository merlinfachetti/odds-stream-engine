// Cliente OddsStream
// - Mantém um modelo local de eventos derivado do snapshot inicial + updates WS
// - Re-renderiza por evento (não a página toda) e anima mudanças de preço
// - Cupom de aposta com proteção contra movimentos de cotação acima de 5%
// - Reconexão automática com backoff exponencial

(() => {
  const USER_KEY = 'oddsstream:userId';
  let userId = localStorage.getItem(USER_KEY);
  if (!userId) {
    userId = 'u_' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem(USER_KEY, userId);
  }

  const state = {
    events: new Map(),
    balance: 0,
    sportFilter: 'all',
    selectedBet: null, // { eventId, marketId, selectionId, price }
    bets: [],
  };

  // ---- Elementos --------------------------------------------------------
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

  // ---- Formatadores -----------------------------------------------------
  const fmtMoney = (n) => 'R$ ' + Number(n).toFixed(2).replace('.', ',');
  const fmtOdds  = (n) => Number(n).toFixed(2);

  // ---- WebSocket --------------------------------------------------------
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

  // ---- Roteamento de mensagens ------------------------------------------
  function handleMessage(msg) {
    switch (msg.type) {
      case 'snapshot':
        state.events.clear();
        for (const evt of msg.events) state.events.set(evt.id, evt);
        if (typeof msg.balance === 'number') updateBalance(msg.balance);
        renderAll();
        loadBets();
        break;
      case 'updates':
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

  // ---- Render -----------------------------------------------------------
  function renderAll() {
    $events.innerHTML = '';
    const visible = Array.from(state.events.values())
      .filter((e) => state.sportFilter === 'all' || e.sport === state.sportFilter)
      .sort(sortEvents);
    for (const evt of visible) {
      const el = buildEventEl(evt);
      $events.appendChild(el);
    }
  }

  function sortEvents(a, b) {
    if (a.live !== b.live) return a.live ? -1 : 1;
    if (a.finished !== b.finished) return a.finished ? 1 : -1;
    return a.startTime - b.startTime;
  }

  function renderEvent(next, prev) {
    let el = document.getElementById('evt-' + next.id);
    if (!el) {
      // Talvez não esteja no filtro corrente; re-render se mudou de status.
      if (state.sportFilter === 'all' || next.sport === state.sportFilter) renderAll();
      return;
    }
    // Atualiza score / clock / status.
    const $score = el.querySelector('.score');
    if ($score) $score.textContent = `${next.score.home} - ${next.score.away}`;
    const $clock = el.querySelector('.clock');
    if ($clock) $clock.textContent = clockLabel(next);
    el.classList.toggle('suspended', !!(next.suspendedUntil && next.suspendedUntil > Date.now()));
    el.classList.toggle('finished', !!next.finished);

    // Atualiza odds com flash up/down.
    for (const mkt of next.markets) {
      for (const sel of mkt.selections) {
        const id = `sel-${next.id}-${mkt.id}-${sel.id}`;
        const $sel = document.getElementById(id);
        if (!$sel) continue;
        const $price = $sel.querySelector('.price');
        const oldText = $price.textContent;
        const oldVal = parseFloat(oldText);
        const newVal = sel.price;
        if (Math.abs(oldVal - newVal) >= 0.005) {
          $price.textContent = fmtOdds(newVal);
          $sel.classList.remove('up', 'down');
          // forçar reflow para reiniciar animação
          void $sel.offsetWidth;
          $sel.classList.add(newVal > oldVal ? 'up' : 'down');
        }
        $sel.classList.toggle('suspended', !!(next.suspendedUntil && next.suspendedUntil > Date.now()) || !!mkt.closed);
      }
    }

    // Se a aposta selecionada é desse evento, mantém o preço atualizado no cupom.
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

  // ---- Cupom de aposta --------------------------------------------------
  function selectBet(eventId, marketId, selectionId) {
    const evt = state.events.get(eventId);
    if (!evt) return;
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

    // Realça a seleção ativa visualmente.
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
          expectedPrice: state.selectedBet.price,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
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

  // ---- Histórico --------------------------------------------------------
  async function loadBets() {
    try {
      const res = await fetch('/api/bets', { headers: { 'x-user-id': userId } });
      const data = await res.json();
      state.bets = data.bets || [];
      renderHistory();
    } catch { /* ignore */ }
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

  // ---- Bindings ---------------------------------------------------------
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
