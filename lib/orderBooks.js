// Public order books used only on demand by the funding popup. We keep this
// allowlisted rather than accepting arbitrary URLs from the browser.
const { splitSymbol } = require('./metrics');
const { mapWithConcurrency } = require('./pool');
const { PRICE_BAND } = require('./cryptoassets');
const orderly = require('./exchanges/orderly');
const blofin = require('./exchanges/blofin');
const toobit = require('./exchanges/toobit');
const zoomex = require('./exchanges/zoomex');

const USER_AGENT = { 'User-Agent': 'funding-tracker/1.0' };
const STABLE_QUOTES = new Set(['USDT', 'USDC', 'USD']);
// The scanner's UP perpetuals track Unitas. These spot venues list Superform as UP.
const SUPERFORM_SPOT_VENUES = new Set(['bitget', 'coinbase', 'kraken', 'kucoin', 'xt']);

async function requestJson(url, options = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { ...USER_AGENT, ...(options.headers || {}) }, ...options });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function level(price, quantity) {
  const p = Number(price);
  const q = Number(quantity);
  return Number.isFinite(p) && p > 0 && Number.isFinite(q) && q > 0 ? { price: p, quantity: q } : null;
}

function normalizeLevels(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    if (Array.isArray(row)) return level(row[0], row[1]);
    if (!row || typeof row !== 'object') return null;
    return level(row.price ?? row.p ?? row.px, row.size ?? row.s ?? row.amount ?? row.remaining_base_amount ?? row.vol ?? row.volume ?? row.v ?? row.qty ?? row.sz);
  }).filter(Boolean);
}

function envelopeRows(body, exchange) {
  if (exchange === 'toobit' || exchange === 'zoomex') return { bids: body.b || [], asks: body.a || [] };
  if (exchange === 'blofin') {
    if (String(body.code) !== '0') throw new Error(`BloFin ${body.code}: ${body.msg || 'API error'}`);
    const data = Array.isArray(body.data) ? (body.data[0] || {}) : (body.data || {});
    return { bids: data.bids || [], asks: data.asks || [] };
  }
  if (exchange === 'orderly') {
    if (body.success === false) throw new Error(`Orderly: ${body.message || body.error || 'API error'}`);
    const data = body.data || body;
    return { bids: data.bids || [], asks: data.asks || [] };
  }
  if (exchange === 'bybit') {
    if (body.retCode !== 0) throw new Error(`Bybit ${body.retCode}: ${body.retMsg || 'API error'}`);
    const result = body.result || {};
    return { bids: result.b || [], asks: result.a || [] };
  }
  if (exchange === 'okx') {
    if (body.code !== '0') throw new Error(`OKX ${body.code}: ${body.msg || 'API error'}`);
    const book = (body.data || [])[0] || {};
    return { bids: book.bids || [], asks: book.asks || [] };
  }
  if (exchange === 'gate' || exchange === 'mexc' || exchange === 'ourbit') {
    if (body.success === false) throw new Error(`${exchange} API error: ${body.code || ''}`);
    const data = body.data || body;
    return { bids: data.bids || data.bid || [], asks: data.asks || data.ask || [] };
  }
  if (exchange === 'kucoin') {
    if (body.code !== '200000') throw new Error(`KuCoin ${body.code}: API error`);
    const data = body.data || {};
    return { bids: data.bids || [], asks: data.asks || [] };
  }
  if (exchange === 'bitget') {
    if (body.code !== '00000') throw new Error(`Bitget ${body.code}: ${body.msg || 'API error'}`);
    const data = body.data || {};
    return { bids: data.bids || [], asks: data.asks || [] };
  }
  if (exchange === 'bingx') {
    if (body.code !== 0) throw new Error(`BingX ${body.code}: ${body.msg || 'API error'}`);
    const data = body.data || {};
    return { bids: data.bids || [], asks: data.asks || [] };
  }
  if (exchange === 'htx') {
    if (body.status !== 'ok') throw new Error(`HTX ${body.err_code || ''}: ${body.err_msg || 'API error'}`);
    const tick = (body.tick || body.data?.tick || {});
    return { bids: tick.bids || [], asks: tick.asks || [] };
  }
  if (exchange === 'lbank') {
    if (body.success === false || (body.error_code !== undefined && Number(body.error_code) !== 0)) {
      throw new Error(`LBank ${body.error_code}: ${body.msg || 'API error'}`);
    }
    const data = body.data || {};
    return { bids: data.bids || [], asks: data.asks || [] };
  }
  if (exchange === 'xt') {
    if (body.rc !== undefined && Number(body.rc) !== 0) throw new Error(`XT.COM ${body.mc || ''}: ${(body.ma || []).join(', ') || 'API error'}`);
    const data = Array.isArray(body.result) ? (body.result[0] || {}) : (body.result || body);
    return { bids: data.bids || data.b || [], asks: data.asks || data.a || [] };
  }
  if (exchange === 'aster') {
    return { bids: body.bids || [], asks: body.asks || [] };
  }
  if (exchange === 'bitfinex') {
    // Bitfinex's amount sign distinguishes sides; rows are [price, count, amount].
    return {
      bids: (Array.isArray(body) ? body : []).filter((r) => Number(r[2]) > 0).map((r) => [r[0], Math.abs(r[2])]),
      asks: (Array.isArray(body) ? body : []).filter((r) => Number(r[2]) < 0).map((r) => [r[0], Math.abs(r[2])]),
    };
  }
  if (exchange === 'hyperliquid') {
    const [bids = [], asks = []] = body.levels || [];
    return { bids: bids.map((r) => [r.px, r.sz]), asks: asks.map((r) => [r.px, r.sz]) };
  }
  if (exchange === 'phemex') {
    if (body.error) throw new Error(`Phemex: ${JSON.stringify(body.error)}`);
    const book = (body.result || {}).orderbook_p || {};
    return { bids: book.bids || [], asks: book.asks || [] };
  }
  if (exchange === 'lighter') {
    if (body.code !== 200) throw new Error(`Lighter ${body.code}: ${body.message || 'API error'}`);
    return { bids: body.bids || [], asks: body.asks || [] };
  }
  if (exchange === 'dydx') {
    return { bids: body.bids || [], asks: body.asks || [] };
  }
  if (exchange === 'pacifica') {
    if (!body.success) throw new Error(`Pacifica ${body.code || ''}: ${body.error || 'API error'}`);
    const [bids = [], asks = []] = (body.data && body.data.l) || [];
    return {
      bids: bids.map((row) => [row.p, row.a]),
      asks: asks.map((row) => [row.p, row.a]),
    };
  }
  if (exchange === 'paradex') {
    if (body.error || body.errors) throw new Error(`Paradex: ${body.message || body.error || JSON.stringify(body.errors)}`);
    return { bids: body.bids || [], asks: body.asks || [] };
  }
  if (exchange === 'edgex') {
    if (body.code !== 'SUCCESS') throw new Error(`edgeX ${body.code || ''}: ${body.msg || 'API error'}`);
    const data = (body.data || [])[0] || {};
    return { bids: data.bids || [], asks: data.asks || [] };
  }
  if (exchange === 'extended') {
    if (body.status !== 'OK') throw new Error(`Extended ${body.error?.code || ''}: ${body.error?.message || 'API error'}`);
    const data = body.data || {};
    return { bids: data.bid || [], asks: data.ask || [] };
  }
  if (exchange === 'coinbase') {
    return { bids: body.bids || [], asks: body.asks || [] };
  }
  if (exchange === 'kraken') {
    if (body.error && body.error.length) throw new Error(`Kraken: ${body.error.join(', ')}`);
    const data = Object.values(body.result || {})[0] || {};
    return { bids: data.bids || [], asks: data.asks || [] };
  }
  if (exchange === 'bitstamp') {
    return { bids: body.bids || [], asks: body.asks || [] };
  }
  throw new Error('Формат стакана этой биржи пока не поддерживается.');
}

async function getSpotBook(exchangeId, base, quote) {
  const pair = `${base}${quote}`;
  const dashed = `${base}-${quote}`;
  const underscored = `${base}_${quote}`;
  let url;
  let exchange;

  switch (String(exchangeId).toLowerCase()) {
    case 'aster': case 'asterdex': case 'aster-dex': case 'asterex':
      exchange = 'aster';
      url = `https://sapi.asterdex.com/api/v3/depth?symbol=${pair}&limit=100`;
      break;
    case 'binance': case 'binance_us':
      exchange = 'aster';
      url = `https://api.binance.com/api/v3/depth?symbol=${pair}&limit=1000`;
      break;
    case 'bybit':
      exchange = 'bybit';
      url = `https://api.bybit.com/v5/market/orderbook?category=spot&symbol=${pair}&limit=200`;
      break;
    case 'okx':
      exchange = 'okx';
      url = `https://www.okx.com/api/v5/market/books?instId=${dashed}&sz=400`;
      break;
    case 'gate': case 'gateio':
      exchange = 'gate';
      url = `https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${underscored}&limit=100`;
      break;
    case 'bitget':
      exchange = 'bitget';
      url = `https://api.bitget.com/api/v2/spot/market/orderbook?symbol=${pair}&type=step0`;
      break;
    case 'mexc': case 'mxc': case 'mexc_global': case 'mexc-global':
      exchange = 'mexc';
      url = `https://api.mexc.com/api/v3/depth?symbol=${pair}&limit=1000`;
      break;
    case 'ourbit':
      exchange = 'ourbit';
      url = `https://api.ourbit.com/api/v3/depth?symbol=${pair}&limit=100`;
      break;
    case 'kucoin': case 'kucoin_spot':
      exchange = 'kucoin';
      url = `https://api.kucoin.com/api/v3/market/orderbook/level2_100?symbol=${dashed}`;
      break;
    case 'bingx':
      exchange = 'bingx';
      url = `https://open-api.bingx.com/openApi/spot/v1/market/depth?symbol=${dashed}&limit=100`;
      break;
    case 'htx': case 'huobi':
      exchange = 'htx';
      url = `https://api.huobi.pro/market/depth?symbol=${pair.toLowerCase()}&type=step0`;
      break;
    case 'lbank':
      exchange = 'lbank';
      url = `https://api.lbkex.com/v2/depth.do?symbol=${underscored.toLowerCase()}&size=100`;
      break;
    case 'coinbase': case 'coinbase_exchange':
      exchange = 'coinbase';
      url = `https://api.exchange.coinbase.com/products/${dashed}/book?level=2`;
      break;
    case 'kraken':
      exchange = 'kraken';
      url = `https://api.kraken.com/0/public/Depth?pair=${pair}&count=500`;
      break;
    case 'bitstamp':
      exchange = 'bitstamp';
      url = `https://www.bitstamp.net/api/v2/order_book/${base.toLowerCase()}${quote.toLowerCase()}/`;
      break;
    case 'bitfinex': case 'bitfinex_spot': {
      exchange = 'bitfinex';
      const bfBase = base === 'BTC' ? 'XBT' : base;
      const bfQuote = quote === 'USDT' ? 'UST' : quote;
      url = `https://api-pub.bitfinex.com/v2/book/t${bfBase}${bfQuote}/P0?len=100`;
      break;
    }
    case 'toobit':
    case 'zoomex':
      exchange = String(exchangeId).toLowerCase();
      break;
    case 'blofin':
      exchange = 'blofin';
      url = `https://openapi.blofin.com/api/v1/spot/market/books?instType=SPOT&instId=${encodeURIComponent(dashed)}&size=100`;
      break;
    case 'xt': case 'xt.com':
      exchange = 'xt';
      url = `https://sapi.xt.com/v4/public/depth?symbol=${underscored.toLowerCase()}&limit=100`;
      break;
    default:
      throw new Error(`На спотовой бирже «${exchangeId}» проверка стакана пока не поддерживается.`);
  }

  if (base === 'UP' && SUPERFORM_SPOT_VENUES.has(exchange)) {
    throw new Error('На выбранной спотовой бирже UP — Superform. Фьючерс UP в сканере относится к Unitas.');
  }

  const body = exchange === 'zoomex' ? await zoomex.fetchDepth('spot', pair)
    : exchange === 'toobit' ? await toobit.fetchDepth(pair)
      : await requestJson(url);
  const sides = envelopeRows(body, exchange);
  return { bids: normalizeLevels(sides.bids), asks: normalizeLevels(sides.asks), basePerUnit: 1 };
}

async function fetchVariationalQuote(symbol, sizeUsdt) {
  const stats = await requestJson('https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/v2/stats');
  const market = (stats.listings || []).find(
    (item) => item.contract_type === 'perpetual' && item.ticker === symbol
  );
  if (!market) throw new Error(`Variational: perpetual-рынок ${symbol} не найден.`);

  const quotes = market.quotes || {};
  const tiers = [
    { key: 'size_1k', notional: 1_000 },
    { key: 'size_100k', notional: 100_000 },
    { key: 'size_1m', notional: 1_000_000 },
  ].filter((tier) => {
    const quote = quotes[tier.key];
    return quote && Number(quote.bid) > 0 && Number(quote.ask) > 0;
  });

  let selected = tiers.find((tier) => sizeUsdt <= tier.notional);
  if (!selected && sizeUsdt <= 1_000 && quotes.base && Number(quotes.base.bid) > 0) {
    selected = { key: 'base', notional: sizeUsdt };
  }
  if (!selected) {
    const maxTier = tiers.length ? tiers[tiers.length - 1].notional : 0;
    const limit = maxTier ? `до ${maxTier.toLocaleString('en-US')} USDT` : 'для этого размера';
    throw new Error(`Variational не предоставила котировку подходящего размера (доступны ориентировочные котировки ${limit}).`);
  }

  const quote = quotes[selected.key];
  const bid = Number(quote.bid);
  const ask = Number(quote.ask);
  if (!Number.isFinite(bid) || bid <= 0 || !Number.isFinite(ask) || ask <= 0) {
    throw new Error(`Variational: некорректная котировка ${selected.key} для ${symbol}.`);
  }

  return {
    bids: [{ price: bid, quantity: sizeUsdt / bid }],
    asks: [{ price: ask, quantity: sizeUsdt / ask }],
    basePerUnit: 1,
    priceDivisor: 1,
    pricingMode: 'indicative-rfq',
    quoteUpdatedAt: quotes.updated_at || null,
    quoteTier: selected.key,
  };
}

async function fetchFuturesBook(exchange, symbol, sizeUsdt) {
  if (exchange === 'variational') return fetchVariationalQuote(symbol, sizeUsdt);
  const encoded = encodeURIComponent(symbol);
  const baseMultiplier = splitSymbol(symbol).multiplier || 1;
  let exchangeForEnvelope = exchange;
  let url;
  let method = 'GET';
  let body;
  let contractMultiplier = 1;

  switch (exchange) {
    case 'aster':
      exchangeForEnvelope = 'aster';
      url = `https://fapi.asterdex.com/fapi/v1/depth?symbol=${encoded}&limit=1000`;
      break;
    case 'bybit':
      url = `https://api.bybit.com/v5/market/orderbook?category=linear&symbol=${encoded}&limit=200`;
      break;
    case 'okx':
      url = `https://www.okx.com/api/v5/market/books?instId=${encoded}&sz=400`;
      break;
    case 'gate': {
      const [book, contract] = await Promise.all([
        requestJson(`https://api.gateio.ws/api/v4/futures/usdt/order_book?contract=${encoded}&limit=100`),
        requestJson(`https://api.gateio.ws/api/v4/futures/usdt/contracts/${encoded}`),
      ]);
      contractMultiplier = Number(contract.quanto_multiplier) || 1;
      const sides = envelopeRows({ data: book }, 'gate');
      return {
        bids: normalizeLevels(sides.bids),
        asks: normalizeLevels(sides.asks),
        basePerUnit: contractMultiplier * baseMultiplier,
        priceDivisor: baseMultiplier,
      };
    }
    case 'mexc': case 'ourbit': {
      const baseUrl = exchange === 'mexc' ? 'https://contract.mexc.com' : 'https://futures.ourbit.com';
      const [bookBody, detailBody] = await Promise.all([
        requestJson(`${baseUrl}/api/v1/contract/depth/${encoded}?limit=100`),
        requestJson(`${baseUrl}/api/v1/contract/detail`),
      ]);
      const book = bookBody.data || bookBody;
      const contracts = detailBody.data || [];
      const contract = contracts.find((c) => c.symbol === symbol);
      contractMultiplier = Number(contract && contract.contractSize) || 1;
      const sides = envelopeRows({ data: book }, exchange);
      return {
        bids: normalizeLevels(sides.bids),
        asks: normalizeLevels(sides.asks),
        basePerUnit: contractMultiplier * baseMultiplier,
        priceDivisor: baseMultiplier,
      };
    }
    case 'kucoin': {
      const [bookBody, contractsBody] = await Promise.all([
        requestJson(`https://api-futures.kucoin.com/api/v1/level2/snapshot?symbol=${encoded}`),
        requestJson('https://api-futures.kucoin.com/api/v1/contracts/active'),
      ]);
      const contract = (contractsBody.data || []).find((c) => c.symbol === symbol);
      contractMultiplier = Math.abs(Number(contract && contract.multiplier)) || 1;
      const sides = envelopeRows(bookBody, 'kucoin');
      return {
        bids: normalizeLevels(sides.bids),
        asks: normalizeLevels(sides.asks),
        basePerUnit: contractMultiplier * baseMultiplier,
        priceDivisor: baseMultiplier,
      };
    }
    case 'bingx':
      url = `https://open-api.bingx.com/openApi/swap/v2/quote/depth?symbol=${encodeURIComponent(symbol.replace('_', '-'))}&limit=100`;
      break;
    case 'bitget':
      url = `https://api.bitget.com/api/v2/mix/market/merge-depth?symbol=${encoded}&productType=USDT-FUTURES&limit=100`;
      break;
    case 'phemex':
      exchangeForEnvelope = 'phemex';
      url = `https://api.phemex.com/md/v2/orderbook?symbol=${encoded}`;
      break;
    case 'bitfinex': {
      const rawBase = String(symbol).replace(/USDT$|USD$/, '').replace(/^XBT$/, 'BTC');
      url = `https://api-pub.bitfinex.com/v2/book/t${rawBase}F0:USTF0/P0?len=100`;
      break;
    }
    case 'htx': {
      const match = String(symbol).match(/^(.+?)[-_](USDT|USD)$/i);
      if (!match) throw new Error('Не удалось распознать контракт HTX.');
      url = `https://api.hbdm.com/linear-swap-ex/market/depth?contract_code=${match[1]}-${match[2]}&type=step0`;
      break;
    }
    case 'lbank':
      url = `https://lbkperp.lbank.com/cfd/openApi/v1/pub/marketOrder?productGroup=SwapU&symbol=${encoded}&depth=100`;
      break;
    case 'zoomex':
      break;
    case 'toobit':
      contractMultiplier = await toobit.loadContractMultiplier(symbol);
      break;
    case 'blofin':
      exchangeForEnvelope = 'blofin';
      contractMultiplier = await blofin.loadContractValue(symbol);
      url = `https://openapi.blofin.com/api/v1/market/books?instId=${encoded}&size=100`;
      break;
    case 'xt': {
      exchangeForEnvelope = 'xt';
      const pair = String(symbol).replace(/[-/]/g, '_').toLowerCase().replace('_', '-');
      url = `https://fapi.xt.com/future/market/v1/public/cg/orderbook?symbol=${encodeURIComponent(pair)}&level=200`;
      break;
    }
    case 'hyperliquid':
      exchangeForEnvelope = 'hyperliquid';
      method = 'POST';
      url = 'https://api.hyperliquid.xyz/info';
      body = JSON.stringify({ type: 'l2Book', coin: symbol });
      break;
    case 'dydx':
      exchangeForEnvelope = 'dydx';
      url = `https://indexer.dydx.trade/v4/orderbooks/perpetualMarket/${encoded}`;
      break;
    case 'paradex':
      exchangeForEnvelope = 'paradex';
      url = `https://api.prod.paradex.trade/v1/orderbook/${encoded}?depth=100`;
      break;
    case 'pacifica':
      exchangeForEnvelope = 'pacifica';
      url = `https://api.pacifica.fi/api/v1/book?symbol=${encoded}`;
      break;
    case 'orderly': {
      exchangeForEnvelope = 'orderly';
      const marketSymbol = orderly.resolveMarketSymbol(symbol);
      url = `https://api.orderly.org/v1/orderbook/${encodeURIComponent(marketSymbol)}?max_level=100`;
      break;
    }
    case 'edgex': {
      exchangeForEnvelope = 'edgex';
      const metadata = await requestJson('https://edgex-prod-v2.edgex.exchange/api/v2/public/meta/getMetaData');
      if (metadata.code !== 'SUCCESS') throw new Error(`edgeX metadata: ${metadata.code || 'API error'}`);
      const contract = (metadata.data?.contractList || []).find((item) => item.contractName === symbol && item.enableTrade);
      if (!contract) throw new Error(`edgeX: активный контракт ${symbol} не найден.`);
      url = `https://edgex-prod-v2.edgex.exchange/api/v2/public/quote/getDepth?contractId=${encodeURIComponent(contract.contractId)}&level=200`;
      break;
    }
    case 'extended':
      exchangeForEnvelope = 'extended';
      url = `https://api.starknet.extended.exchange/api/v1/info/markets/${encoded}/orderbook`;
      break;
    case 'lighter': {
      const details = await requestJson('https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails');
      if (details.code !== 200) throw new Error(`Lighter ${details.code}: ${details.message || 'API error'}`);
      const market = (details.order_book_details || []).find(
        (item) => item.symbol === symbol && item.market_type === 'perp' && item.status === 'active'
      );
      if (!market) throw new Error(`Lighter: активный perpetual-рынок ${symbol} не найден.`);
      url = `https://mainnet.zklighter.elliot.ai/api/v1/orderBookOrders?market_id=${encodeURIComponent(market.market_id)}&limit=250`;
      break;
    }
    default:
      throw new Error(`На фьючерсной бирже «${exchange}» публичный стакан пока не подключён.`);
  }

  let response;
  if (exchange === 'zoomex') response = await zoomex.fetchDepth('linear', symbol);
  else if (exchange === 'toobit') response = await toobit.fetchDepth(symbol);
  else response = await requestJson(url, method === 'POST'
    ? { method, headers: { 'Content-Type': 'application/json' }, body }
    : {});
  const sides = envelopeRows(response, exchangeForEnvelope);
  if (!sides.bids.length || !sides.asks.length) throw new Error('Биржа вернула пустой стакан.');
  return {
    bids: normalizeLevels(sides.bids),
    asks: normalizeLevels(sides.asks),
    // Binance-family markets quote a bulk ticker at a multiplied price and
    // book quantity in contract units. Price and size use distinct conversions:
    // contract multipliers affect size, while symbol prefixes affect both.
    basePerUnit: contractMultiplier * baseMultiplier,
    priceDivisor: baseMultiplier,
  };
}

function walkQuote(levels, targetQuote) {
  let remaining = targetQuote;
  let quantity = 0;
  let quote = 0;
  for (const item of levels) {
    const take = Math.min(item.quantity, remaining / item.price);
    if (take <= 0) continue;
    quantity += take;
    quote += take * item.price;
    remaining -= take * item.price;
    if (remaining <= Math.max(1e-8, targetQuote * 1e-10)) break;
  }
  return { quantity, quote, averagePrice: quantity > 0 ? quote / quantity : null, complete: remaining <= Math.max(1e-8, targetQuote * 1e-10) };
}

function walkBase(levels, targetBase) {
  let remaining = targetBase;
  let quantity = 0;
  let quote = 0;
  for (const item of levels) {
    const take = Math.min(item.quantity, remaining);
    if (take <= 0) continue;
    quantity += take;
    quote += take * item.price;
    remaining -= take;
    if (remaining <= Math.max(1e-12, targetBase * 1e-10)) break;
  }
  return { quantity, quote, averagePrice: quantity > 0 ? quote / quantity : null, complete: remaining <= Math.max(1e-12, targetBase * 1e-10) };
}

function normalizedShortBids(futureBook) {
  return futureBook.bids
    .map((l) => ({
      price: l.price / futureBook.priceDivisor,
      quantity: l.quantity * futureBook.basePerUnit,
    }))
    .filter((l) => l.price > 0 && l.quantity > 0)
    .sort((a, b) => b.price - a.price);
}

function normalizedSpotAsks(spotBook) {
  return spotBook.asks
    .map((l) => ({ price: l.price / spotBook.basePerUnit, quantity: l.quantity * spotBook.basePerUnit }))
    .filter((l) => l.price > 0 && l.quantity > 0)
    .sort((a, b) => a.price - b.price);
}

async function checkOrderBook({ futuresExchange, futuresSymbol, spotExchangeId, base, quote, sizeUsdt }) {
  const amount = Number(sizeUsdt);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e9) throw new Error('Введите размер позиции от 0 до 1 000 000 000 USDT.');
  const cleanBase = String(base || '').toUpperCase();
  const cleanQuote = String(quote || '').toUpperCase();
  if (!/^[A-Z0-9]{1,20}$/.test(cleanBase) || !STABLE_QUOTES.has(cleanQuote)) {
    throw new Error('Для расчёта нужна спотовая пара с котируемой валютой USDT, USDC или USD.');
  }

  const [futureBook, spotBook] = await Promise.all([
    fetchFuturesBook(futuresExchange, futuresSymbol, amount),
    getSpotBook(spotExchangeId, cleanBase, cleanQuote),
  ]);
  const shortBids = normalizedShortBids(futureBook);
  const spotAsks = normalizedSpotAsks(spotBook);

  if (!shortBids.length || !spotAsks.length) throw new Error('Не удалось получить необходимые стороны стакана.');
  const short = walkQuote(shortBids, amount);
  if (!short.quantity) throw new Error('Во фьючерсном стакане нет доступного объёма на продажу.');
  const spot = walkBase(spotAsks, short.quantity);

  return {
    sizeUsdt: amount,
    futuresExchange,
    futuresSymbol,
    spotExchangeId,
    spotBase: cleanBase,
    spotQuote: cleanQuote,
    baseQuantity: short.quantity,
    futuresFilledUsdt: short.quote,
    futuresComplete: short.complete,
    futuresAveragePrice: short.averagePrice,
    futuresPricingMode: futureBook.pricingMode || 'order-book',
    futuresQuoteUpdatedAt: futureBook.quoteUpdatedAt || null,
    futuresQuoteTier: futureBook.quoteTier || null,
    spotFilledQuantity: spot.quantity,
    spotAveragePrice: spot.averagePrice,
    spotComplete: spot.complete,
    spotNotional: spot.quote,
    favorable: short.complete && spot.complete && spot.averagePrice < short.averagePrice,
    checkedAt: Date.now(),
  };
}

const SPOT_VENUES = [
  { id: 'aster', name: 'Aster' },
  { id: 'binance', name: 'Binance' },
  { id: 'bybit', name: 'Bybit' },
  { id: 'okx', name: 'OKX' },
  { id: 'gate', name: 'Gate.io' },
  { id: 'bitget', name: 'Bitget' },
  { id: 'mexc', name: 'MEXC' },
  { id: 'ourbit', name: 'Ourbit' },
  { id: 'kucoin', name: 'KuCoin' },
  { id: 'bingx', name: 'BingX' },
  { id: 'htx', name: 'HTX' },
  { id: 'lbank', name: 'LBank' },
  { id: 'blofin', name: 'BloFin' },
  { id: 'toobit', name: 'Toobit' },
  { id: 'zoomex', name: 'Zoomex' },
  { id: 'coinbase', name: 'Coinbase' },
  { id: 'kraken', name: 'Kraken' },
  { id: 'bitstamp', name: 'Bitstamp' },
  { id: 'bitfinex', name: 'Bitfinex' },
  { id: 'xt', name: 'XT.COM' },
];

async function getSpotVenuePrice(exchangeId, base) {
  for (const quote of ['USDT', 'USDC', 'USD']) {
    try {
      const book = await getSpotBook(exchangeId, base, quote);
      const bid = book.bids
        .map((level) => level.price)
        .filter((price) => Number.isFinite(price) && price > 0)
        .sort((a, b) => b - a)[0];
      const ask = book.asks
        .map((level) => level.price)
        .filter((price) => Number.isFinite(price) && price > 0)
        .sort((a, b) => a - b)[0];
      if (bid && ask) return { id: exchangeId, price: (bid + ask) / 2, quote };
    } catch (_) {}
  }
  return null;
}

async function getSpotVenuePrices(base) {
  const cleanBase = String(base || '').toUpperCase();
  if (!/^[A-Z0-9]{1,20}$/.test(cleanBase)) throw new Error('Некорректный символ базового актива.');
  const results = await Promise.all(SPOT_VENUES.map(async (venue) => {
    const result = await getSpotVenuePrice(venue.id, cleanBase);
    return result ? { ...venue, ...result } : null;
  }));
  return results.filter(Boolean).sort((a, b) => a.price - b.price);
}

// Один запрос стакана на рынок, затем все комбинации на одинаковый объём монет.
async function scanEntrySpreads(base, markets, sizeUsdt) {
  if (!/^[A-Z0-9]{1,20}$/.test(base) || !Number.isFinite(sizeUsdt) || sizeUsdt <= 0) {
    throw new Error('Некорректная монета или объём.');
  }
  const futuresMarkets = [...new Map(markets.map((row) => [JSON.stringify([row.exchange, row.symbol]), row])).values()]
    .filter((row) => row.exchange !== 'variational'); // У Variational индикативный RFQ.
  if (!futuresMarkets.length) return [];

  const [spots, futures] = await Promise.all([
    mapWithConcurrency(SPOT_VENUES, 10, async (venue) => {
      const pairs = await Promise.all([...STABLE_QUOTES].map(async (quote) => {
        try {
          const book = await getSpotBook(venue.id, base, quote);
          const fill = walkQuote(normalizedSpotAsks(book), sizeUsdt);
          return { spotExchange: venue.id, quote, fill };
        } catch {
          return null;
        }
      }));
      return pairs.filter(Boolean);
    }),
    mapWithConcurrency(futuresMarkets, 10, async (market) => {
      const book = await fetchFuturesBook(market.exchange, market.symbol, sizeUsdt);
      if (book.pricingMode && book.pricingMode !== 'order-book') return null;
      return { market, bids: normalizedShortBids(book) };
    }),
  ]);

  const pairs = [];
  for (const { spotExchange, quote, fill } of spots.filter(Array.isArray).flat()) {
    for (const result of futures) {
      if (!result?.bids?.length) continue;
      const { market, bids } = result;
      // Отсеиваем одноимённые активы по тому же диапазону цен, что в сканере.
      const reference = Number(market.price) || bids[0].price;
      if (fill.averagePrice && (fill.averagePrice < reference / PRICE_BAND ||
          fill.averagePrice > reference * PRICE_BAND)) continue;
      const short = walkBase(bids, fill.quantity);
      const complete = fill.complete && short.complete && short.averagePrice > 0;
      pairs.push({
        spotExchange, quote, futuresExchange: market.exchange, futuresSymbol: market.symbol,
        futuresLabel: market.exchangeLabel,
        fundingRate: market.fundingRate ?? null,
        spreadPct: complete ? (short.quote - fill.quote) / fill.quote * 100 : null,
        spreadUsdt: complete ? short.quote - fill.quote : null,
        spotPrice: fill.averagePrice, futuresPrice: short.averagePrice, quantity: fill.quantity,
      });
    }
  }
  return pairs;
}

module.exports = { checkOrderBook, getSpotVenuePrices, scanEntrySpreads, SPOT_VENUES };
