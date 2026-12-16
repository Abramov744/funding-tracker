const assert = require('node:assert/strict');
const { fetchHistory } = require('../lib/exchanges/ourbit');

const hour = 3600_000;
const now = Date.now();
const settlements = Array.from({ length: 220 }, (_, index) => ({
  settleTime: String(now - hour - index * 4 * hour),
  fundingRate: index % 2 ? '0.0001' : '-0.0001',
  collectCycle: index < 3 ? 8 : 4,
}));
const pages = [];
global.fetch = async (input) => {
  const params = new URL(input).searchParams;
  assert.equal(params.get('symbol'), 'BTC_USDT');
  assert.equal(params.get('page_size'), '20');
  const page = Number(params.get('page_num'));
  pages.push(page);
  const from = (page - 1) * 20;
  return { ok: true, json: async () => ({
    data: { totalPage: 11, resultList: settlements.slice(from, from + 20) },
  }) };
};

(async () => {
  const recent = await fetchHistory('BTC_USDT', 22);
  assert.deepEqual(pages, [1, 2]);
  assert.equal(recent.length, 22);
  assert.equal(recent[0].intervalHours, 4);
  assert.equal(recent.at(-1).intervalHours, 8);
  assert.equal(recent.at(-1).time, now - hour);

  pages.length = 0;
  const month = await fetchHistory('BTC_USDT', 92, 8);
  assert.equal(pages.length, 10);
  assert.equal(month.length, 180);
  assert.ok(month[0].time > now - 30 * 24 * hour);
  console.log('ALL PASS');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
