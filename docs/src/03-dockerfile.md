# 3. Your first Dockerfile

Goal: package the app into an image that runs anywhere.

## Step 1: the naive version

Create `Dockerfile` in the repo root:

<!-- file: Dockerfile.naive -->
```dockerfile
FROM node:22
WORKDIR /app
COPY app/ .
RUN npm install
CMD npm start
```

Build and run it:

```bash
docker build -t reflex:naive .
docker run --rm -p 3000:3000 reflex:naive
docker images reflex     # note the SIZE: over 1 GB
```

It works. It's also bad in at least six ways. Let's find them.

```bash
docker run --rm reflex:naive whoami          # root   ← problem 1
docker run --rm reflex:naive ls node_modules | head   # did your host's node_modules get copied in? ← problem 2
```

Press Ctrl-C on the running container and time how long it takes to stop. With `CMD npm start`
in shell form, `npm` (via `/bin/sh -c`) is PID 1 and may not forward SIGTERM → Docker waits
10s and SIGKILLs. ← problem 3

The other problems: a 1 GB+ image (4), dev dependencies and npm itself shipped to prod (5), and
any change to any source file invalidates the `npm install` layer cache (6).

## Step 2: .dockerignore

Create `.dockerignore` in the repo root. It works like `.gitignore` for the **build context**
(the files sent to the Docker daemon on `docker build .`):

<!-- file: .dockerignore -->
```
.git
**/node_modules
.github
docs
k8s
helm
monitoring
terraform
aws
*.md
```

> 🔍 **Why:** without it, your local `node_modules` (built for *your* OS) gets copied into the
> image, the build context is huge, and secrets like `.env` could end up in an image layer
> forever. Layers are permanent: deleting a file in a later layer doesn't remove it from the image.

## Step 3: the good single-stage version

Replace `Dockerfile` with:

<!-- file: Dockerfile.single -->
```dockerfile
# Pin a version. "node:latest" means your build changes under you without any code change.
# Alpine is ~5x smaller than the Debian-based image and gives scanners less to flag.
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

# Copy ONLY the dependency manifests first. Docker caches each layer; this one (and npm ci)
# is reused until package*.json changes, so code-only changes rebuild in seconds.
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev

# Now the code: changes often, so it goes last.
COPY app/server.js ./
COPY app/public ./public

# Don't run as root. The node image ships a "node" user (uid 1000).
USER node

# Documentation only: EXPOSE doesn't publish anything; -p does.
EXPOSE 3000

# Lets `docker ps` show (healthy)/(unhealthy).
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://localhost:3000/health || exit 1

# Exec form (JSON array): node is PID 1 and receives SIGTERM directly.
CMD ["node", "server.js"]
```

```bash
docker build -t reflex:single .
docker images reflex                    # compare sizes
docker run -d --name reflex -p 3000:3000 reflex:single
docker ps                               # wait ~30s: STATUS shows (healthy)
docker exec reflex whoami               # node
time docker stop reflex                 # well under a second: graceful shutdown works
docker rm reflex
```

## Step 4: feel the layer cache

```bash
echo "// touch" >> app/server.js
docker build -t reflex:single .     # watch "CACHED" on the npm ci step
git checkout app/server.js
```

Now move `COPY app/ .` *above* `RUN npm ci` temporarily, change server.js again, and rebuild:
npm ci re-runs every time. Put it back. **Instruction order is a performance decision.**

## Step 5: pass the version in at build time

Add these two lines just above `EXPOSE`:

```dockerfile
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
```

```bash
docker build --build-arg APP_VERSION=$(git rev-parse --short HEAD) -t reflex:single .
docker run --rm -p 3000:3000 reflex:single    # the footer shows your commit SHA
```

> 🔍 **ARG vs ENV:** `ARG` exists only during the build; `ENV` persists into the running
> container. Never pass secrets with either: both are visible in `docker history`.

## Step 6: scan it

```bash
docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy:latest \
  image --severity HIGH,CRITICAL --ignore-unfixed reflex:single
```

You'll likely see CVEs, many of them in **npm's own bundled packages** and in Alpine OS
libraries. Our app doesn't run npm at runtime. The fix is in the next chapter.

## ✅ Checkpoint

- `reflex:single` runs as `node`, stops in under a second, shows `(healthy)`.
- You can list the 6 problems with the naive Dockerfile from memory.

## 🧪 Exercises

1. Change `CMD ["node", "server.js"]` to `CMD node server.js` (shell form). Rebuild and
   `time docker stop`. Explain the difference with `docker exec <c> ps`.
2. Put `ENV SECRET=hunter2` in the Dockerfile, build, then find it with `docker history --no-trunc`.
   Remove it. Lesson learned.
