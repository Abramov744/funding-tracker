// Public market data: https://zoomexglobal.github.io/docs/v3/intro
const { setTimeout: delay } = require('node:timers/promises');

const BASE = 'https://openapi.zoomex.com/cloud/trade/v3/market';
const HOUR_MS = 60 * 60_000;
const PAGE_SIZE = 200;
const WINDOW_HOURS = 30 * 24;
const NON_CRYPTO_TAGS = new Set(['stock', 'commodity', 'forex', 'index', 'etf', 'tradfi', 'rwa']);
let requestQueue = Promise.resolve();
let nextRequestAt = 0;

async function getMarket(path, params) {
  const turn = requestQueue.then(async () => {
    while (Date.now() < nextRequestAt) await delay(nextRequestAt - Date.now());
    nextRequestAt = Date.now() + 100;
  });
  requestQueue = turn;
  await turn;
  const response = await fetch(`${BASE}/${path}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(15_000) });
  if (response.status === 429) {
    const retrySeconds = Number(response.headers.get('Retry-After'));
    nextRequestAt = Math.max(nextRequestAt, Date.now() + Math.max(1, retrySeconds || 0) * 1000);
  }
  if (!response.ok) throw new Error(`Zoomex ${path} -> HTTP ${response.status}`);
  const body = await response.json();
  if (body.retCode === 10006) nextRequestAt = Math.max(nextRequestAt, Date.now() + 1000);
  if (body.retCode !== 0 || !body.result) throw new Error(`Zoomex ${path} -> ${body.retCode} ${body.retMsg || 'API error'}`);
  return body.result;
}

function finite(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function fetchCurrent() {
  const category = 'linear';
  const tickersRequest = getMarket('tickers', { category });
  const instrumentRequest = (async () => {
    const intervals = new Map();
    const seen = new Set();
    let cursor = '';
    do {
      const page = await getMarket('instruments-info', { category, limit: 1000, ...(cursor && { cursor }) });
      for (const market of page.list) {
        if (market.status === 'Trading' && market.contractType === 'LinearPerpetual'
            && market.quoteCoin === 'USDT' && market.settleCoin === 'USDT'
            && !(market.tags || []).some((tag) => NON_CRYPTO_TAGS.has(tag.toLowerCase()))
            && Number(market.fundingInterval) > 0) {
          intervals.set(market.symbol, Number(market.fundingInterval) / 60);
        }
      }
      cursor = page.nextPageCursor;
      if (seen.has(cursor)) throw new Error('Zoomex: repeated instrument pagination cursor');
      seen.add(cursor);
    } while (cursor);
    return intervals;
  })();
  const [tickers, intervals] = await Promise.all([tickersRequest, instrumentRequest]);
  return tickers.list.filter((ticker) => intervals.has(ticker.symbol)).map((ticker) => ({
    exchange: 'zoomex',
    symbol: ticker.symbol,
    fundingRate: finite(ticker.fundingRate),
    intervalHours: intervals.get(ticker.symbol),
    nextFundingTime: finite(ticker.nextFundingTime),
    price: finite(ticker.markPrice) ?? finite(ticker.lastPrice),
    openInterestUsd: finite(ticker.openInterestValue),
    volume24hUsd: finite(ticker.turnover24h),
  })).filter((ticker) => ticker.fundingRate !== null);
}

async function fetchHistory(symbol, limit = PAGE_SIZE, intervalHours) {
  const requested = Math.min(750, Math.max(1, limit));
  const monthly = intervalHours > 0 && requested >= Math.ceil(WINDOW_HOURS / intervalHours);
  const maxRecords = monthly ? 751 : requested + 1;
  const cutoff = Date.now() - WINDOW_HOURS * HOUR_MS;
  const records = new Map();
  let endTime;
  let remaining = maxRecords;

  while (remaining > 0) {
    const params = { category: 'linear', symbol, limit: Math.min(PAGE_SIZE, remaining) };
    if (endTime !== undefined) params.endTime = endTime;
    const { list } = await getMarket('funding/history', params);
    remaining -= list.length;
    let oldest = Infinity;
    for (const row of list) {
      const time = finite(row.fundingRateTimestamp);
      const rate = finite(row.fundingRate);
      if (!(time > 0) || (endTime !== undefined && time > endTime)) continue;
      oldest = Math.min(oldest, time);
      if (rate !== null) records.set(time, { time, rate });
    }
    if (!Number.isFinite(oldest) || list.length < params.limit || (monthly && oldest < cutoff)) break;
    endTime = oldest - 1;
  }

  const sorted = [...records.values()].sort((a, b) => a.time - b.time);
  // A settlement's rate applies to the interval ending at its timestamp.
  const history = sorted.map((point, index) => {
    const hours = index ? (point.time - sorted[index - 1].time) / HOUR_MS : null;
    return { ...point, intervalHours: [1, 4, 8].includes(hours) ? hours : (intervalHours || null) };
  });
  return monthly ? history.filter((point) => point.time >= cutoff) : history.slice(-requested);
}

function fetchDepth(category, symbol) {
  return getMarket('orderbook', { category, symbol, limit: 200 });
}

module.exports = { id: 'zoomex', label: 'Zoomex', fetchCurrent, fetchHistory, fetchDepth };
