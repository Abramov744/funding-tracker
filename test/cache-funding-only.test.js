// No-network integration test: after removing the futures-futures tab,
// negative-rate markets must not trigger extra history requests or be held
// in spread-only cache state.
const path = require('path');
const Module = require('module');

const HOUR = 60 * 60 * 1000;
const now = Date.now();
function buildHistory() {
  return Array.from({ length: 91 }, (_, i) => ({ rate: 0.0001, time: now - (90 - i) * 8 * HOUR }));
}

const fetched = [];
const ex = {
  id: 'ex1',
  label: 'Exchange One',
  async fetchCurrent() {
    return [
      { symbol: 'BTCUSDT', fundingRate: 0.0002, intervalHours: 8, price: 90000 },
      { symbol: 'ETHUSDT', fundingRate: -0.0001, intervalHours: 8, price: 3000 },
    ];
  },
  async fetchHistory(symbol) {
    fetched.push(symbol);
    return buildHistory();
  },
};

const exchangesPath = require.resolve(path.join(__dirname, '..', 'lib', 'exchanges', 'index.js'));
require.cache[exchangesPath] = new Module(exchangesPath);
require.cache[exchangesPath].exports = { EXCHANGES: [ex], byId: new Map([['ex1', ex]]) };
require.cache[exchangesPath].loaded = true;

const cache = require(path.join(__dirname, '..', 'lib', 'cache.js'));

(async () => {
  await cache.refresh({ force: true });
  const state = cache.getState();
  const btc = state.rows.find((row) => row.symbol === 'BTCUSDT');
  const eth = state.rows.find((row) => row.symbol === 'ETHUSDT');

  if (!btc || !btc.historyChecked) throw new Error('FAIL: positive-rate funding candidate should keep its history');
  if (!eth || eth.historyChecked) throw new Error('FAIL: negative-rate market should not fetch spread-only history');
  if (fetched.length !== 1 || fetched[0] !== 'BTCUSDT') throw new Error(`FAIL: unexpected history requests: ${fetched.join(', ')}`);
  if (Object.prototype.hasOwnProperty.call(state, 'spreadRows')) throw new Error('FAIL: spread rows should no longer occupy cache memory');

  console.log('ALL PASS');
})().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
