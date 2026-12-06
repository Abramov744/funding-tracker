const assert = require('node:assert/strict');

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
let now = Date.now();
Date.now = () => now;
const settlement = now + HOUR;
const monthAgo = now - 30 * 24 * HOUR;
let currentCalls = 0;
let historyCalls = 0;
let oiCalls = 0;
let settleHistory;
let history = [{ time: monthAgo, rate: 0.0001 }, { time: settlement - 8 * HOUR, rate: 0.0002 }];
const exchange = {
  id: 'test',
  label: 'Test',
  async fetchCurrent() {
    currentCalls++;
    return [{
      symbol: 'BTCUSDT', fundingRate: 0.0003, intervalHours: 8,
      price: 90_000 + currentCalls,
      nextFundingTime: now < settlement ? settlement : settlement + 8 * HOUR,
    }];
  },
  async fetchHistory() {
    historyCalls++;
    if (historyCalls === 3) throw new Error('Temporary history outage');
    if (historyCalls === 4) return new Promise((resolve) => { settleHistory = resolve; });
    return history;
  },
  async fetchOpenInterest() {
    return ++oiCalls * 1000;
  },
};
require('../lib/exchanges').EXCHANGES.splice(0, Infinity, exchange);
const cache = require('../lib/cache');
const row = () => cache.getState().rows[0];
const tick = () => cache.refresh({ force: true });
const flush = () => new Promise(setImmediate);

(async () => {
  await tick();
  assert.equal(row().periods, 2);
  assert.equal(historyCalls, 1);

  now += 5 * MINUTE;
  await tick();
  assert.equal(historyCalls, 1, 'history must be reused before settlement');
  assert.equal(row().price, 90_002);
  assert.equal(row().openInterestUsd, 2000, 'OI must still update every cycle');
  assert.equal(row().periods, 1, 'old settlements expire even when history is reused');

  now = settlement + MINUTE;
  await tick();
  assert.equal(historyCalls, 2, 'history is rechecked when settlement passes');
  assert.equal(row().avgRate, 0.0002, 'delay in settlement publication keeps existing stats');

  now += 5 * MINUTE;
  await tick();
  assert.equal(historyCalls, 3, 'a stale response is retried');
  assert.equal(row().avgRate, 0.0002, 'a history outage keeps existing stats');

  now += 5 * MINUTE;
  const slow = tick();
  await flush();
  assert.equal(historyCalls, 4);
  now += 5 * MINUTE;
  const overlapping = tick();
  await flush();
  assert.equal(row().price, 90_006, 'slow history must not block a fresh 5-minute market snapshot');
  assert.equal(historyCalls, 4, 'overlapping ticks must not duplicate history requests');
  assert.equal(row().nextFundingTime, settlement + 8 * HOUR);
  history = [...history, { time: settlement, rate: 0.0004 }];
  settleHistory(history);
  await Promise.all([slow, overlapping]);
  assert.equal(row().periods, 2);
  assert.ok(Math.abs(row().avgRate - 0.0003) < 1e-12);

  now += 5 * MINUTE;
  await tick();
  assert.equal(historyCalls, 4, 'newly settled history is reused until the next boundary');
  console.log('ALL PASS');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
