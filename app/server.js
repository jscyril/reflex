// Reaction-time game server: node:http + Redis (optional) + Prometheus metrics.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const client = require('prom-client');

const VERSION = process.env.APP_VERSION || 'dev'; // set by CI so you can see which build is live
const PORT = Number(process.env.PORT) || 3000;
const REDIS_URL = process.env.REDIS_URL; // unset = in-memory scores (local dev, tests)
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const KEY = 'leaderboard';

// ---- Metrics: what Prometheus scrapes from GET /metrics ----
const register = new client.Registry();
client.collectDefaultMetrics({ register }); // CPU, memory, event-loop lag, GC...
const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request latency',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 2],
  registers: [register],
});
const scoresSubmitted = new client.Counter({
  name: 'reflex_scores_submitted_total',
  help: 'Scores accepted onto the leaderboard',
  registers: [register],
});

// ---- Storage: Redis sorted set if REDIS_URL is set, else memory ----
let redis = null;
let memory = [];

// Don't block startup on Redis: the client retries forever in the background, and /ready
// reports 503 until it's connected. Blocking here would fail liveness and restart-loop the pod.
function connectRedis() {
  if (!REDIS_URL) return;
  redis = require('redis').createClient({ url: REDIS_URL });
  redis.on('error', (e) => console.error('redis error:', e.message)); // keeps the app alive; /ready reports it
  redis.on('ready', () => console.log('redis connected'));
  redis.connect().catch(() => {});
}
const redisDown = () => redis && !redis.isReady;

async function topScores() {
  if (!redis) return memory;
  const rows = await redis.zRangeWithScores(KEY, 0, 9);
  return rows.map((r) => ({ name: r.value.split('|')[0], ms: r.score }));
}

async function saveScore(name, ms) {
  if (!redis) {
    memory.push({ name, ms });
    memory.sort((a, b) => a.ms - b.ms);
    memory = memory.slice(0, 10);
    return;
  }
  // members must be unique, so suffix the name; '|' can't appear in a valid name
  await redis.zAdd(KEY, { score: ms, value: `${name}|${Date.now()}|${Math.random()}` });
  await redis.zRemRangeByRank(KEY, 10, -1);
}

function validate(name, ms) {
  if (typeof name !== 'string' || !/^[\w -]{1,20}$/.test(name.trim())) return 'name must be 1-20 letters/digits/spaces';
  if (!Number.isInteger(ms) || ms < 10 || ms > 5000) return 'ms must be an integer between 50 and 5000';
  return null;
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1024) req.destroy(new Error('too large')); // refuse oversized payloads
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const routes = {
  'GET /': (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(INDEX);
  },
  // Liveness: is the process alive? Never check dependencies here, or a Redis blip restarts every pod.
  'GET /health': (req, res) => json(res, 200, { status: 'ok', version: VERSION }),
  // Readiness: can I serve traffic right now? Kubernetes stops routing to the pod while this fails.
  'GET /ready': (req, res) =>
    redisDown() ? json(res, 503, { status: 'not ready', error: 'redis unavailable' }) : json(res, 200, { status: 'ready' }),
  'GET /metrics': async (req, res) => {
    res.writeHead(200, { 'Content-Type': register.contentType });
    res.end(await register.metrics());
  },
  'GET /api/scores': async (req, res) => json(res, 200, await topScores()),
  'POST /api/scores': async (req, res) => {
    let data;
    try { data = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'invalid JSON' }); }
    const err = validate(data.name, data.ms);
    if (err) return json(res, 400, { error: err });
    await saveScore(data.name.trim(), data.ms);
    scoresSubmitted.inc();
    json(res, 201, await topScores());
  },
};

const server = http.createServer(async (req, res) => {
  const route = `${req.method} ${req.url}`;
  const handler = routes[route];
  // label by route, not raw URL, so random 404 paths can't explode metric cardinality
  const end = httpDuration.startTimer({ method: req.method, route: handler ? req.url : 'unmatched' });
  res.on('finish', () => end({ status: res.statusCode }));
  if (!handler) return json(res, 404, { error: 'not found' });
  if (req.url.startsWith('/api/') && redisDown()) return json(res, 503, { error: 'redis unavailable' }); // fail fast, don't queue
  try {
    await handler(req, res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'internal error' });
  }
});

function shutdown() {
  // containers get SIGTERM on deploy/scale-down; finish in-flight requests so rolling updates drop nothing
  server.close(() => process.exit(0));
}

if (require.main === module) {
  connectRedis();
  server.listen(PORT, () => console.log(`listening on :${PORT} version=${VERSION} redis=${!!REDIS_URL}`));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { server, reset: () => { memory = []; } };

// For local dev, run: node server.js
