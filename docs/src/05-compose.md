# 5. Docker Compose

`docker run` with five flags per container gets old fast. Compose describes a multi-container
app in one YAML file: services, networks, volumes, and the order they start in.

## Step 1: app + Redis

Create `docker-compose.yml` in the repo root:

<!-- file: docker-compose.yml -->
```yaml
services:
  app:
    build:
      context: .               # where the Dockerfile and build context are
      args:
        APP_VERSION: compose
    image: reflex:compose      # name for the built image
    ports:
      - "3000:3000"            # host:container
    environment:
      REDIS_URL: redis://redis:6379   # "redis" = the service name below, resolved by Compose DNS
    depends_on:
      redis:
        condition: service_healthy    # wait until Redis answers, not just until it started
    restart: unless-stopped

  redis:
    image: redis:7-alpine
    command: ["redis-server", "--appendonly", "yes"]   # persist to disk
    volumes:
      - redis-data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 5

volumes:
  redis-data:                  # named volume, managed by Docker
```

## Step 2: drive it

```bash
docker compose up -d --build     # build images if needed, start everything in the background
docker compose ps                # status + health
docker compose logs -f app       # follow one service's logs
curl localhost:3000/ready
curl -X POST localhost:3000/api/scores -d '{"name":"compose","ms":199}'

docker compose restart app       # scores survive: they're in Redis now
curl localhost:3000/api/scores

docker compose exec redis redis-cli ZRANGE leaderboard 0 -1 WITHSCORES   # look at the raw data
docker compose exec app sh       # shell in the app container
```

## Step 3: break the dependency

```bash
docker compose stop redis
curl -i localhost:3000/health    # 200: the process is alive
curl -i localhost:3000/ready     # 503: but it can't serve
docker compose start redis
sleep 3; curl -i localhost:3000/ready   # 200 again: the Redis client reconnected by itself
```

## Step 4: down vs. down -v

```bash
docker compose down        # removes containers + network; the volume (and your scores) stays
docker compose up -d
curl localhost:3000/api/scores      # still there
docker compose down -v     # -v also removes volumes: data gone
```

> 🔍 **Compose in the real world:** great for local dev and simple single-host deployments
> (you'll run exactly this on EC2 in ch. 34). It doesn't do multi-host scheduling, self-healing
> across machines or rolling updates. That's what Kubernetes and ECS are for.

## Step 5: scale (and see the problem it causes)

Remove the `ports:` block from `app` temporarily (two containers can't both bind host port 3000), then:

```bash
docker compose up -d --scale app=3
docker compose ps
```

With Redis, all three share one leaderboard. Without `REDIS_URL` each would have its own.
Put `ports:` back and run `docker compose up -d --scale app=1`.

## ✅ Checkpoint

`docker compose up -d --build` gives you a working game whose scores survive
`docker compose restart` and `docker compose down` (but not `down -v`).

## 🧪 Exercises

1. Add a `.env` file with `APP_VERSION=from-dotenv` and use `${APP_VERSION}` in the compose
   file. Compose reads `.env` automatically. (It's already in `.gitignore`. Why does that matter?)
2. Create `docker-compose.override.yml` that adds a bind mount `./app/public:/app/public` for
   live UI editing. Compose merges override files automatically; `docker compose config`
   shows the merged result.
