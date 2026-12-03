const assert = require('node:assert/strict');
const { byId } = require('../lib/exchanges');
const { checkOrderBook, SPOT_VENUES } = require('../lib/orderBooks');

const hour = 3600_000;
const now = Date.now();
const symbol = '1000PEPEUSDT';
const requests = [];
const market = {
  status: 'Trading', contractType: 'LinearPerpetual', quoteCoin: 'USDT', settleCoin: 'USDT',
  fundingInterval: 480,
};
const settlements = Array.from({ length: 720 }, (_, index) => {
  const offset = index < 3 ? index * 8 : 24 + index - 3;
  return { fundingRateTimestamp: String(now - offset * hour), fundingRate: index < 3 ? '0.0008' : '0.0001' };
});

global.fetch = async (input) => {
  const url = new URL(input);
  const params = url.searchParams;
  assert.equal(url.origin, 'https://openapi.zoomex.com');
  let result;
  switch (url.pathname) {
    case '/cloud/trade/v3/market/instruments-info':
      result = params.get('cursor') ? { list: [{ ...market, symbol }], nextPageCursor: '' } : {
        list: [
          { ...market, symbol: 'AAPLUSDT', tags: ['Stock'] },
          { ...market, symbol: 'XAUUSDT', tags: ['Commodity'] },
          { ...market, symbol: 'OLDUSDT', status: 'Settled' },
        ],
        nextPageCursor: 'page-2',
      };
      break;
    case '/cloud/trade/v3/market/tickers':
      result = { list: [symbol, 'AAPLUSDT', 'XAUUSDT', 'OLDUSDT'].map((name) => ({
        symbol: name, fundingRate: '0.0008', markPrice: '10', nextFundingTime: String(now + hour),
        openInterestValue: '456.78', turnover24h: '1234.56',
      })) };
      break;
    case '/cloud/trade/v3/market/funding/history': {
      assert.equal(params.get('symbol'), symbol);
      const end = params.has('endTime') ? Number(params.get('endTime')) : Infinity;
      const limit = Number(params.get('limit'));
      requests.push({ end, limit });
      result = { list: settlements.filter((point) => Number(point.fundingRateTimestamp) <= end).slice(0, limit) };
      break;
    }
    case '/cloud/trade/v3/market/orderbook':
      assert.equal(params.get('limit'), '200');
      if (params.get('category') === 'linear') {
        assert.equal(params.get('symbol'), symbol);
        result = { b: [['10', '1'], ['8', '1']], a: [['11', '1']] };
      } else {
        assert.equal(params.get('category'), 'spot');
        assert.equal(params.get('symbol'), 'PEPEUSDT');
        result = { b: [['0.008', '2000']], a: [['0.009', '2000']] };
      }
      break;
    default:
      throw new Error(`Unexpected request: ${url}`);
  }
  return { ok: true, status: 200, async json() { return { retCode: 0, result }; } };
};

(async () => {
  const zoomex = byId.get('zoomex');
  assert.deepEqual(await zoomex.fetchCurrent(), [{
    exchange: 'zoomex', symbol, fundingRate: 0.0008, intervalHours: 8,
    nextFundingTime: now + hour, price: 10, openInterestUsd: 456.78, volume24hUsd: 1234.56,
  }]);

  const history = await zoomex.fetchHistory(symbol, 92, 8);
  assert.equal(requests.length, 4);
  assert.equal(requests[0].limit, 200);
  assert.equal(requests[1].end, Number(settlements[199].fundingRateTimestamp) - 1);
  assert.equal(history.length, 699);
  assert.equal(history.at(-4).intervalHours, 1);
  assert.equal(history.at(-3).intervalHours, 8);
  assert.equal(history.at(-1).time, now);
  assert.equal((await zoomex.fetchHistory(symbol, 2)).length, 2);

  assert.ok(SPOT_VENUES.some((venue) => venue.id === 'zoomex'));
  const book = await checkOrderBook({
    futuresExchange: 'zoomex', futuresSymbol: symbol, spotExchangeId: 'zoomex',
    base: 'PEPE', quote: 'USDT', sizeUsdt: 14,
  });
  assert.equal(book.baseQuantity, 1500);
  assert.equal(book.spotFilledQuantity, 1500);
  assert.ok(book.spotComplete && book.futuresComplete);
  console.log('ALL PASS');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
