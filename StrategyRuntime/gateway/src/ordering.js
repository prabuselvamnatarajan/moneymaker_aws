// When one tick closes several candles, the runner sees them smallest
// timeframe first, then symbols in the order the user listed them.
const MINUTES = { '1m': 1, '3m': 3, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '1d': 1440 };

export function orderCandleEvents(events, symbolOrder) {
  const rank = new Map(symbolOrder.map((s, i) => [s, i]));
  return events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => (MINUTES[a.e.timeframe] ?? 1e9) - (MINUTES[b.e.timeframe] ?? 1e9)
      || (rank.get(a.e.symbol) ?? 1e9) - (rank.get(b.e.symbol) ?? 1e9)
      || a.i - b.i)
    .map(({ e }) => e);
}
