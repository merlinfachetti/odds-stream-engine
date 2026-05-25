# OddsStream

Plataforma demo de apostas esportivas online com **odds em tempo real via WebSocket**.

## Visão geral

- **Backend** Node.js (Express + `ws`) com um motor de odds que simula:
  - flutuação contínua de preços (drift browniano + viés conforme o placar);
  - gols/pontos ao vivo, com **suspensão automática dos mercados** logo após;
  - avanço de relógio por período (futebol 1T/2T, basquete quartos, tênis sets);
  - liquidação automática das apostas quando o evento termina.
- **Frontend** SPA estática (HTML/CSS/JS, sem build) com:
  - lista de eventos ao vivo e pré-jogo com filtros por esporte;
  - flash verde/vermelho nas cotações sempre que o preço muda;
  - cupom de aposta com proteção contra "price changed" (>5% de variação);
  - histórico de apostas em tempo real;
  - reconexão automática do WebSocket com backoff exponencial.

## Como rodar

```bash
npm install
npm start
# abre em http://localhost:3000
```

`npm run dev` reinicia o servidor a cada mudança (`node --watch`).

## Arquitetura

```
public/                 SPA (index.html, styles.css, app.js)
server/
  index.js              Express + WebSocketServer + roteamento
  engine.js             OddsEngine: tick de simulação, preços, placar
  bets.js               BettingService: validação, registro, liquidação
  data.js               Catálogo inicial de eventos esportivos
```

### Fluxo WebSocket

```
Cliente  ──ws──▶  /stream?userId=...
            ◀──  { type: 'snapshot',   events, balance }
            ◀──  { type: 'updates',    events }            (a cada ~1.5s)
            ◀──  { type: 'event:finished', event }
            ◀──  { type: 'balance',    balance }
            ◀──  { type: 'bet:settled', bet }
```

### REST

| Método | Rota                  | Descrição                              |
| ------ | --------------------- | -------------------------------------- |
| GET    | `/api/events`         | Snapshot completo                      |
| GET    | `/api/events/:id`     | Evento individual                      |
| GET    | `/api/balance`        | Saldo do usuário (header `x-user-id`)  |
| GET    | `/api/bets`           | Histórico do usuário                   |
| POST   | `/api/bets`           | Registra aposta                        |

`POST /api/bets` body:
```json
{
  "eventId": "evt_brasileirao_1",
  "marketId": "match_winner",
  "selectionId": "home",
  "stake": 25.00,
  "expectedPrice": 2.10
}
```

Retorna `409` com `{ "error": "...", "newPrice": 2.05 }` se a cotação se moveu mais de 5% desde que o cliente a viu.

## Notas

- Saldos e apostas vivem em memória — reiniciar o servidor zera tudo.
- O `userId` do cliente é gerado no `localStorage` na primeira visita; cada usuário começa com R$ 1.000,00.
- O motor acelera o relógio do jogo (1 minuto fictício por tick de 1.5s) para que toda a jornada — gols, suspensões, liquidação — caiba em uma sessão curta de demo.
