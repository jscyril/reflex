# 4. Multi-stage builds

A multi-stage Dockerfile has several `FROM` lines. Each starts a fresh stage; you copy just
the artifacts you want from earlier stages. **Only the last stage ships.**

Typical uses: compile in a fat image and run in a tiny one (Go, Java, frontends), keep build
tools and dev dependencies out of production, and run tests as part of the build.

## Step 1: write it

Replace `Dockerfile` with:

<!-- file: Dockerfile -->
```dockerfile
# syntax=docker/dockerfile:1

# ---------- Stage 1: deps: production dependencies only ----------
FROM node:22-alpine AS deps
WORKDIR /app
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev

# ---------- Stage 2: test: dev deps + source, runs the tests ----------
FROM node:22-alpine AS test
WORKDIR /app
COPY app/package.json app/package-lock.json ./
RUN npm ci
COPY app/ ./
RUN npm test

# ---------- Stage 3: runtime: the image that ships ----------
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

# The app never runs npm/yarn, and their bundled deps are where scanners find CVEs.
# Remove them, and pull OS security patches newer than the base image.
RUN apk upgrade --no-cache && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn*

# Take node_modules from the deps stage: no caches, no dev deps.
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node app/package.json app/server.js ./
COPY --chown=node:node app/public ./public

USER node

ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://localhost:3000/health || exit 1
CMD ["node", "server.js"]
```

## Step 2: build each target

```bash
docker build -t reflex:local .                     # builds deps + runtime (BuildKit skips "test": runtime doesn't depend on it)
docker build --target test -t reflex:test .        # runs npm test inside the build
docker images reflex
```

> 🔍 **Why does the default build skip the test stage?** BuildKit only builds stages the target
> stage needs. `runtime` copies from `deps`, not from `test`. In CI you'll run
> `--target test` explicitly as its own step. (Alternative: add `COPY --from=test /app/package.json /tmp/`
> in runtime to *force* tests on every build. That's a trade-off between safety and speed.)

## Step 3: prove the tests gate the build

```bash
sed -i 's/ms < 50/ms < 10/' app/server.js     # break validation
docker build --target test -t reflex:test .   # fails: exit code != 0
git checkout app/server.js
```

## Step 4: compare and scan

```bash
docker images reflex
docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy:latest \
  image --severity HIGH,CRITICAL --ignore-unfixed reflex:local
docker run --rm --entrypoint sh reflex:local -c 'which npm || echo "no npm"'
```

The scan should be clean (or close to it), unlike `reflex:single`. Base images go stale
every week; rebuilding and rescanning regularly is a normal day-to-day DevOps job.

## Step 5: inspect what's inside (optional but eye-opening)

```bash
docker run --rm -it -v /var/run/docker.sock:/var/run/docker.sock wagoodman/dive reflex:local
```

`dive` shows each layer and wasted space. Tab between panes, `q` to quit.

## ✅ Checkpoint

- `docker build --target test .` runs the tests and fails when tests fail.
- `reflex:local` has no npm and a clean (or nearly clean) Trivy scan.
- Delete the leftovers: `docker rmi reflex:naive reflex:single`.

Commit: `git add -A && git commit -m "chapter 4: multi-stage Dockerfile"`.
