// Seed catalogue of sporting events used by the OddsEngine at startup.
//
// Each entry is a canonical Event (see the "Data model" section of README.md).
// The engine clones these into its in-memory state and then mutates the clones
// over time — this file is only ever read once at boot.
//
// Some events are seeded as `live: true` with a clock and a non-zero score so
// that a fresh server immediately shows the kind of in-play action the demo is
// about. Others are `live: false` with a future `startTime`, so the tick loop
// can promote them and clients can observe the pre-match → live transition.

// Soccer markets: 1X2, totals 2.5, and BTTS — the three most common in-play
// markets on real betting sites.
const SOCCER_MARKETS = (homeName, awayName) => [
  {
    id: 'match_winner',
    name: 'Vencedor da Partida',
    selections: [
      { id: 'home', name: homeName, price: 2.10 },
      { id: 'draw', name: 'Empate', price: 3.30 },
      { id: 'away', name: awayName, price: 3.55 },
    ],
  },
  {
    id: 'over_under_2_5',
    name: 'Total de Gols 2.5',
    selections: [
      { id: 'over', name: 'Mais de 2.5', price: 1.85 },
      { id: 'under', name: 'Menos de 2.5', price: 1.95 },
    ],
  },
  {
    id: 'both_teams_to_score',
    name: 'Ambas Marcam',
    selections: [
      { id: 'yes', name: 'Sim', price: 1.72 },
      { id: 'no', name: 'Não', price: 2.05 },
    ],
  },
];

// Basketball uses a higher total line; only moneyline (no draws) + totals.
const BASKET_MARKETS = (homeName, awayName) => [
  {
    id: 'match_winner',
    name: 'Vencedor da Partida',
    selections: [
      { id: 'home', name: homeName, price: 1.65 },
      { id: 'away', name: awayName, price: 2.30 },
    ],
  },
  {
    id: 'over_under_210_5',
    name: 'Total de Pontos 210.5',
    selections: [
      { id: 'over', name: 'Mais de 210.5', price: 1.90 },
      { id: 'under', name: 'Menos de 210.5', price: 1.90 },
    ],
  },
];

// Tennis: moneyline + total sets (uses best-of-3 in this demo).
const TENNIS_MARKETS = (homeName, awayName) => [
  {
    id: 'match_winner',
    name: 'Vencedor da Partida',
    selections: [
      { id: 'home', name: homeName, price: 1.55 },
      { id: 'away', name: awayName, price: 2.55 },
    ],
  },
  {
    id: 'total_sets',
    name: 'Total de Sets',
    selections: [
      { id: 'over', name: 'Mais de 2.5', price: 2.10 },
      { id: 'under', name: 'Menos de 2.5', price: 1.75 },
    ],
  },
];

export const SEED_EVENTS = [
  {
    id: 'evt_brasileirao_1',
    sport: 'futebol',
    league: 'Brasileirão Série A',
    home: 'Flamengo',
    away: 'Palmeiras',
    startTime: Date.now() - 12 * 60 * 1000,
    live: true,
    score: { home: 1, away: 1 },
    clock: { minute: 35, period: '1T' },
    markets: SOCCER_MARKETS('Flamengo', 'Palmeiras'),
  },
  {
    id: 'evt_brasileirao_2',
    sport: 'futebol',
    league: 'Brasileirão Série A',
    home: 'Corinthians',
    away: 'São Paulo',
    startTime: Date.now() - 4 * 60 * 1000,
    live: true,
    score: { home: 0, away: 0 },
    clock: { minute: 4, period: '1T' },
    markets: SOCCER_MARKETS('Corinthians', 'São Paulo'),
  },
  {
    id: 'evt_premier_1',
    sport: 'futebol',
    league: 'Premier League',
    home: 'Manchester City',
    away: 'Arsenal',
    startTime: Date.now() + 45 * 60 * 1000,
    live: false,
    score: { home: 0, away: 0 },
    clock: null,
    markets: SOCCER_MARKETS('Manchester City', 'Arsenal'),
  },
  {
    id: 'evt_laliga_1',
    sport: 'futebol',
    league: 'La Liga',
    home: 'Real Madrid',
    away: 'Barcelona',
    startTime: Date.now() + 2 * 60 * 60 * 1000,
    live: false,
    score: { home: 0, away: 0 },
    clock: null,
    markets: SOCCER_MARKETS('Real Madrid', 'Barcelona'),
  },
  {
    id: 'evt_nba_1',
    sport: 'basquete',
    league: 'NBA',
    home: 'Lakers',
    away: 'Celtics',
    startTime: Date.now() - 18 * 60 * 1000,
    live: true,
    score: { home: 42, away: 38 },
    clock: { minute: 6, period: '2Q' },
    markets: BASKET_MARKETS('Lakers', 'Celtics'),
  },
  {
    id: 'evt_nba_2',
    sport: 'basquete',
    league: 'NBA',
    home: 'Warriors',
    away: 'Bucks',
    startTime: Date.now() + 30 * 60 * 1000,
    live: false,
    score: { home: 0, away: 0 },
    clock: null,
    markets: BASKET_MARKETS('Warriors', 'Bucks'),
  },
  {
    id: 'evt_atp_1',
    sport: 'tenis',
    league: 'ATP Masters',
    home: 'Alcaraz',
    away: 'Sinner',
    startTime: Date.now() - 25 * 60 * 1000,
    live: true,
    score: { home: 1, away: 0 },
    clock: { minute: 0, period: 'Set 2' },
    markets: TENNIS_MARKETS('Alcaraz', 'Sinner'),
  },
];
