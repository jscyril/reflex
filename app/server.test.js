const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const { server, reset } = require('./server');

let base;
before(() => new Promise((r) => server.listen(0, () => { base = `http://localhost:${server.address().port}`; r(); })));
after(() => server.close());
beforeEach(reset);

const post = (body) => fetch(`${base}/api/scores`, { method: 'POST', body: JSON.stringify(body) });

test('health returns ok', async () => {
  const r = await fetch(`${base}/health`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).status, 'ok');
});

test('scores are sorted fastest first and capped at 10', async () => {
  for (let i = 0; i < 12; i++) await post({ name: `p${i}`, ms: 500 - i * 10 });
  const scores = await (await fetch(`${base}/api/scores`)).json();
  assert.strictEqual(scores.length, 10);
  assert.strictEqual(scores[0].ms, 390);
});

test('rejects bad input', async () => {
  assert.strictEqual((await post({ name: '<script>', ms: 200 })).status, 400);
  assert.strictEqual((await post({ name: 'ok', ms: 1 })).status, 400);
  assert.strictEqual((await post({ name: 'ok', ms: 200.5 })).status, 400);
  const r = await fetch(`${base}/api/scores`, { method: 'POST', body: 'not json' });
  assert.strictEqual(r.status, 400);
});

test('serves the game page', async () => {
  const r = await fetch(`${base}/`);
  assert.match(await r.text(), /Reflex/);
});

test('ready is ok without redis', async () => {
  assert.strictEqual((await fetch(`${base}/ready`)).status, 200);
});

test('exposes prometheus metrics', async () => {
  await post({ name: 'metric', ms: 300 });
  const text = await (await fetch(`${base}/metrics`)).text();
  assert.match(text, /reflex_scores_submitted_total \d+/);
  assert.match(text, /http_request_duration_seconds_bucket/);
});

test('unknown path is 404', async () => {
  assert.strictEqual((await fetch(`${base}/nope`)).status, 404);
});
