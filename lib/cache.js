const { EXCHANGES } = require('./exchanges');
const { baseAsset, annualizedPct, historyStats } = require('./metrics');
const { mapWithConcurrency } = require('./pool');
const marketcap = require('./marketcap');
const favorites = require('./favorites');

// Only rows currently paying positive funding are worth the extra per-symbol
// history calls (they're the only ones the spot+short strategy would enter).
// Cap how many we fetch history for so a refresh can't balloon into thousands
// of requests against exchanges we don't control the rate limits of.
//
// Stats are meant to describe "the last calendar month", not "the last N
// funding settlements" — a fixed period count made the window wildly
// inconsistent across exchanges/coins (~8 days at a 1h interval, ~67 days at
// 8h). So the request size is derived per-coin from its own funding interval
// (see periodsForWindow), and the fetched history is trimmed to the exact
// 30-day window below, in buildRowsForExchange.
const HISTORY_WINDOW_DAYS = 30;
const HISTORY_WINDOW_MS = HISTORY_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const HISTORY_LIMIT_FALLBACK = 200; // used only when the interval truly isn't known yet at fetch time
const MAX_HISTORY_LIMIT = 750; // Lighter's endpoint hard-caps here; also under GRVT's documented max of 1000
const MAX_CANDIDATES_PER_EXCHANGE = 200;
const HISTORY_CONCURRENCY = 6;
const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const MIN_MANUAL_REFRESH_GAP_MS = 30 * 1000;

// How many funding periods to request so the response comfortably covers the
// 30-day window regardless of the coin's own funding interval (1h/4h/8h).
// Some exchanges (Bybit, Pacifica) cap their history endpoint below what a 1h
// interval would need for a full 30 days — for those we simply get whatever
// history they're willing to give, same as a coin with a shorter real history.
function periodsForWindow(intervalHours) {
  if (!intervalHours) return HISTORY_LIMIT_FALLBACK;
  const needed = Math.ceil(HISTORY_WINDOW_MS / (intervalHours * 60 * 60 * 1000)) + 2; // +2: boundary settlements
  return Math.min(MAX_HISTORY_LIMIT, needed);
}

const HOUR_MS = 60 * 60 * 1000;
const UNKNOWN_INTERVAL_MS = HOUR_MS;
const EMPTY_STATS = historyStats([]);
const exchanges = new Map(EXCHANGES.map((ex) => [ex.id, {
  current: [],
  candidates: new Set(),
  history: new Map(),
  liquidity: new Map(),
  enriching: null,
}]));

const state = {
  rows: [],
  updatedAt: null,
  lastRefreshStartedAt: 0,
  refreshing: false,
  errors: {},
};
let currentRefreshing = false;

function nextHistoryTime(history, nextFundingTime, intervalHours, now) {
  const announced = Number(nextFundingTime);
  if (announced > now) return announced;
  const interval = intervalHours > 0 ? intervalHours * HOUR_MS : UNKNOWN_INTERVAL_MS;
  const latest = history.at(-1)?.time;
  if (latest > 0) return latest + Math.max(1, Math.floor((now - latest) / interval) + 1) * interval;
  return now + interval;
}

function cacheHistory(history, intervalHours, nextFundingTime, now) {
  const cutoff = now - HISTORY_WINDOW_MS;
  const window = history.filter((point) => point.time >= cutoff);
  // Three numbers per settlement keep the rolling window in memory without
  // retaining every adapter response object. Zero means use the market interval.
  const points = new Float64Array(window.length * 3);
  window.forEach(({ time, rate, intervalHours: period }, i) => {
    points[i * 3] = time;
    points[i * 3 + 1] = rate;
    points[i * 3 + 2] = period || 0;
  });
  return {
    points,
    offset: 0,
    intervalHours,
    nextFundingTime,
    dueAt: nextHistoryTime(history, nextFundingTime, intervalHours, now),
  };
}

function summarizeHistory(entry, intervalHours, now) {
  if (!entry) return { stats: EMPTY_STATS, historyHours: 0 };
  const { points } = entry;
  const cutoff = now - HISTORY_WINDOW_MS;
  let offset = entry.offset;
  while (offset < points.length && points[offset] < cutoff) offset += 3;
  if (!entry.summary || entry.offset !== offset || entry.summaryInterval !== intervalHours) {
    const history = [];
    let historyHours = 0;
    for (let i = offset; i < points.length; i += 3) {
      history.push({ rate: points[i + 1] });
      historyHours += points[i + 2] || intervalHours || 0;
    }
    entry.offset = offset;
    entry.summaryInterval = intervalHours;
    entry.summary = { stats: historyStats(history), historyHours };
  }
  return entry.summary;
}

function candidatesFor(ex, current) {
  const positive = current
    .filter((c) => c.fundingRate > 0)
    .sort((a, b) => b.fundingRate - a.fundingRate)
    .slice(0, ex.maxHistoryCandidates ?? MAX_CANDIDATES_PER_EXCHANGE);

  // A favorited coin must keep being monitored regardless of
  // where its current rate ranks — without this, a coin that drifts out of
  // the top MAX_CANDIDATES_PER_EXCHANGE cut would silently stop getting
  // history fetched (and so lose its stats
  // and its "matches strategy" eligibility) the moment its rate becomes
  // unremarkable, exactly the kind of silent drop the cap exists to protect
  // everything else from.
  const rankedSymbols = new Set(positive.map((c) => c.symbol));
  const forcedFavorites = current.filter(
    (c) => !rankedSymbols.has(c.symbol) && favorites.hasAny(baseAsset(c.symbol))
  );

  return new Set([...rankedSymbols, ...forcedFavorites.map((row) => row.symbol)]);
}

async function enrichExchange(ex, snapshot) {
  const candidates = snapshot.current.filter((row) => snapshot.candidates.has(row.symbol));
  await mapWithConcurrency(candidates, HISTORY_CONCURRENCY, async (row) => {
    const { symbol } = row;
    const now = Date.now();
    const previous = snapshot.history.get(symbol);
    let intervalHours = row.intervalHours || previous?.intervalHours;
    let nextFundingTime = row.nextFundingTime || previous?.nextFundingTime;
    const historyDue = !previous || now >= previous.dueAt
      || (row.intervalHours && row.intervalHours !== previous.intervalHours)
      || (Number(row.nextFundingTime) > now && Number(row.nextFundingTime) < previous.dueAt);
    const tasks = [];
    if (historyDue) {
      tasks.push((async () => {
        if (!row.intervalHours && ex.fetchIntervalHours) {
          const extra = await ex.fetchIntervalHours(symbol);
          intervalHours = extra.intervalHours;
          nextFundingTime = row.nextFundingTime || extra.nextFundingTime;
        }
        const history = await ex.fetchHistory(symbol, periodsForWindow(intervalHours), intervalHours);
        // Some APIs advance the countdown before publishing the settlement.
        // Keep the previous window and retry on the next tick in that case.
        if (previous?.points.length) {
          const latest = previous.points[previous.points.length - 3];
          if (!history.length || history.at(-1).time < latest) return;
          const expected = Number(previous.nextFundingTime);
          if (expected > latest && now >= expected && history.at(-1).time < expected
              && now - expected < 3 * REFRESH_INTERVAL_MS) return;
        }
        snapshot.history.set(symbol, cacheHistory(history, intervalHours, nextFundingTime, now));
      })());
    }

    if (ex.fetchOpenInterest || ex.fetchVolume24h) {
      tasks.push((async () => {
        const openInterestUsd = ex.fetchOpenInterest
          ? await ex.fetchOpenInterest(symbol, row.price).catch(() => null) : null;
        // edgeX's volume lookup reuses the OI response.
        const volume24hUsd = ex.fetchVolume24h
          ? await ex.fetchVolume24h(symbol, row.price).catch(() => null) : null;
        snapshot.liquidity.set(symbol, { openInterestUsd, volume24hUsd });
      })());
    }
    await Promise.allSettled(tasks);
  });
}

function rowsForExchange(ex, snapshot, now) {
  return snapshot.current.map((c) => {
    const selected = snapshot.candidates.has(c.symbol);
    const cached = selected ? snapshot.history.get(c.symbol) : undefined;
    const extra = selected ? snapshot.liquidity.get(c.symbol) : undefined;
    const intervalHours = c.intervalHours || cached?.intervalHours;
    const cachedNext = cached?.nextFundingTime;
    const nextFundingTime = c.nextFundingTime || (Number(cachedNext) > now ? cachedNext : null);
    const { stats, historyHours } = summarizeHistory(cached, intervalHours, now);
    const base = baseAsset(c.symbol);

    return {
      exchange: ex.id,
      exchangeLabel: ex.label,
      symbol: c.symbol,
      baseAsset: base,
      marketCapRank: marketcap.lookup(base),
      // Notional value of open positions on this specific market — a liquidity
      // signal independent of the coin's overall market-cap rank. Most
      // exchanges set this directly on fetchCurrent()'s row (c); a few
      // (Aster) can only fetch it per candidate, via fetchOpenInterest above.
      // Unverified exchanges carry null until checked against real API data.
      openInterestUsd: (extra && extra.openInterestUsd) ?? c.openInterestUsd ?? null,
      // 24h trading volume, same per-exchange shape as openInterestUsd above
      // — most exchanges set it directly on fetchCurrent()'s row (c); edgeX
      // can only fetch it per candidate, via fetchVolume24h above.
      volume24hUsd: (extra && extra.volume24hUsd) ?? c.volume24hUsd ?? null,
      price: c.price ?? null,
      fundingRate: c.fundingRate,
      intervalHours: intervalHours || null,
      aprPct: annualizedPct(c.fundingRate, intervalHours),
      nextFundingTime,
      historyChecked: Boolean(cached),
      periods: stats.periods,
      historyHours,
      positiveRatio: stats.positiveRatio,
      minRate: stats.minRate,
      maxRate: stats.maxRate,
      avgRate: stats.avgRate,
      avgAprPct: annualizedPct(stats.avgRate, historyHours / stats.periods),
      currentStreak: stats.currentStreak,
    };
  });
}

function publish(ex, snapshot) {
  snapshot.rows = rowsForExchange(ex, snapshot, Date.now());
  state.rows = EXCHANGES.flatMap(({ id }) => exchanges.get(id).rows || []);
  state.updatedAt = Date.now();
}

async function refresh({ force = false } = {}) {
  const now = Date.now();
  if (currentRefreshing) return state;
  if (!force && now - state.lastRefreshStartedAt < MIN_MANUAL_REFRESH_GAP_MS && state.rows.length) return state;

  currentRefreshing = true;
  state.refreshing = true;
  state.lastRefreshStartedAt = now;
  const pending = [];

  try {
    // Publish fresh rates as soon as the exchange snapshot arrives. Each
    // exchange has at most one background enrichment run, even across ticks.
    await Promise.all(EXCHANGES.map(async (ex) => {
      const snapshot = exchanges.get(ex.id);
      try {
        snapshot.current = await ex.fetchCurrent();
        snapshot.candidates = candidatesFor(ex, snapshot.current);
        delete state.errors[ex.id];
        publish(ex, snapshot);

        if (!snapshot.enriching) {
          snapshot.enriching = enrichExchange(ex, snapshot).finally(() => {
            snapshot.enriching = null;
            // Keep a small allowance for markets moving in and out of the
            // shortlist so they can reuse their cached settlement history.
            const active = new Set(snapshot.current.map((row) => row.symbol));
            let spare = ex.maxHistoryCandidates ?? MAX_CANDIDATES_PER_EXCHANGE;
            for (const symbol of snapshot.history.keys()) {
              if (!active.has(symbol) || (!snapshot.candidates.has(symbol) && --spare < 0)) {
                snapshot.history.delete(symbol);
              }
            }
            for (const symbol of snapshot.liquidity.keys()) {
              if (!snapshot.candidates.has(symbol)) snapshot.liquidity.delete(symbol);
            }
            publish(ex, snapshot);
            state.refreshing = currentRefreshing || [...exchanges.values()].some((item) => item.enriching);
          });
        }
        pending.push(snapshot.enriching);
      } catch (err) {
        state.errors[ex.id] = err.message || String(err);
      }
    }));
  } finally {
    currentRefreshing = false;
    state.refreshing = [...exchanges.values()].some((item) => item.enriching);
  }
  await Promise.all(pending);
  return state;
}

function getState() {
  return state;
}

function startAutoRefresh() {
  refresh().catch((err) => console.error('Initial refresh failed:', err));
  setInterval(() => {
    refresh().catch((err) => console.error('Scheduled refresh failed:', err));
  }, REFRESH_INTERVAL_MS);
}

module.exports = { refresh, getState, startAutoRefresh };
