# 1. Meet the app

Before you ship something, know what it does and what it needs. This is the part of DevOps
people skip, and then they wonder why their health checks are wrong.

## Layout

```
app/
├── server.js          HTTP server (Node's built-in http module)
├── server.test.js     tests (Node's built-in test runner)
├── package.json       deps: prom-client (metrics), redis (storage)
├── package-lock.json  exact dependency versions: always commit this
└── public/index.html  the game UI
```

## Endpoints

| Endpoint | Purpose | You'll use it for |
|---|---|---|
| `GET /` | the game | humans |
| `GET /health` | "is the process alive?" always 200 if the server runs | Docker HEALTHCHECK, k8s **liveness** probe |
| `GET /ready` | "can I serve traffic?" 503 if Redis is unreachable | k8s **readiness** probe |
| `GET /metrics` | Prometheus metrics | Prometheus scraping |
| `GET /api/scores` | top 10 scores | the game |
| `POST /api/scores` | submit `{"name":"x","ms":250}` | the game |

## Configuration (12-factor style: everything via environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | port to listen on |
| `APP_VERSION` | `dev` | shown in the page footer and `/health`; CI will set it to the git SHA |
| `REDIS_URL` | *(unset)* | e.g. `redis://localhost:6379`. Unset = scores kept in memory |

> 🔍 **Why env vars?** The same image must run in dev, staging and prod. What changes between
> environments is config, so config can't be baked into the image. This is
> [12-factor app](https://12factor.net/config) principle III, and every platform you'll use
> (Docker, Compose, Kubernetes, ECS) has a first-class way to inject env vars.

## Run it

```bash
cd app
npm ci          # installs exactly what package-lock.json says (CI uses this, not `npm install`)
npm test        # 7 tests should pass
npm start       # open http://localhost:3000 and play a round
```

> Port 3000 already taken (`EADDRINUSE`)? Run `PORT=3100 npm start` and use 3100 instead. For
> Docker/Compose, change the *host* side of the port mapping (`-p 3100:3000`). Find the culprit
> with `ss -ltnp | grep 3000`.

In another terminal, poke every endpoint:

```bash
curl localhost:3000/health
curl localhost:3000/ready
curl -X POST localhost:3000/api/scores -d '{"name":"me","ms":230}'
curl localhost:3000/api/scores
curl -s localhost:3000/metrics | grep -E '^(reflex|http_request)' | head
```

Now stop the server (Ctrl-C), start it again and check `/api/scores`. **The scores are gone.**
Without `REDIS_URL` they live in memory. Keep that in mind: in chapter 12 you'll run 3 copies
of the app and see each one with a different leaderboard. That's why we'll add Redis.

## Run it with Redis (quick preview of containers)

```bash
docker run -d --name redis -p 6379:6379 redis:7-alpine
REDIS_URL=redis://localhost:6379 npm start
# submit a score, restart the app: the score survives now.
docker rm -f redis   # then watch: /health stays 200, /ready turns 503
```

> 🔍 **Why two health endpoints?** If liveness checked Redis, a Redis blip would make Kubernetes
> *restart every app pod*, which fixes nothing and turns a small outage into a big one. Readiness
> failing just takes the pod out of the load balancer until Redis is back. You'll see this live
> in chapter 15.

## Make the repo yours

```bash
cd /mnt/data/learning/devops   # repo root
git add -A
git commit -m "chapter 1: the app"
```

## ✅ Checkpoint

- `npm test` → 7 passing.
- You can explain the difference between `/health` and `/ready` out loud.
