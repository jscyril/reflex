# 2. Docker fundamentals

Before writing a Dockerfile, get comfortable driving containers by hand.

## Mental model

- **Image**: a read-only, layered filesystem plus metadata (default command, env, user). Built once, run many times.
- **Container**: a running (or stopped) instance of an image, with a thin writable layer on top.
- **Registry**: where images live (Docker Hub, GHCR, ECR). `docker pull`/`docker push`.
- A container is **just a Linux process** with isolation (namespaces) and limits (cgroups). Not a VM.

## Drill 1: run, look, clean up

```bash
docker run -d --name web -p 8080:80 nginx:alpine   # -d detached, -p host:container
docker ps                                          # running containers
curl localhost:8080
docker logs web                                    # stdout/stderr of the container
docker logs -f web                                 # follow (Ctrl-C to stop following)
docker exec -it web sh                             # a shell INSIDE the container
  ps aux          # PID 1 is nginx: the container's main process
  cat /etc/os-release
  exit
docker inspect web | less                          # everything: IP, mounts, env, restart policy
docker stats --no-stream                           # CPU/mem per container
docker stop web && docker rm web                   # or: docker rm -f web
```

> 🔍 **Why PID 1 matters:** when the container's main process exits, the container stops.
> When Docker/Kubernetes want to stop a container they send **SIGTERM** to PID 1, wait
> (10s in Docker, 30s in k8s), then SIGKILL. If your app ignores SIGTERM, every deploy kills
> in-flight requests. Our `server.js` handles SIGTERM; you'll see why that matters in ch. 4.

## Drill 2: images and layers

```bash
docker pull node:22-alpine
docker images
docker history node:22-alpine     # each line is a layer and the instruction that made it
docker image inspect node:22-alpine --format '{{.Config.Cmd}} {{.Config.User}}'
```

## Drill 3: env vars, volumes, networks

```bash
# env vars
docker run --rm -e GREETING=hi alpine sh -c 'echo $GREETING'

# named volume: data outlives the container
docker volume create redis-data
docker run -d --name r1 -v redis-data:/data redis:7-alpine redis-server --appendonly yes
docker exec r1 redis-cli set hello world
docker rm -f r1
docker run -d --name r2 -v redis-data:/data redis:7-alpine redis-server --appendonly yes
docker exec r2 redis-cli get hello      # "world": it survived
docker rm -f r2

# bind mount: a host folder inside the container (great for dev, avoid in prod)
docker run --rm -v "$PWD":/work -w /work alpine ls

# user-defined network: containers find each other BY NAME
docker network create lab
docker run -d --name cache --network lab redis:7-alpine
docker run --rm --network lab redis:7-alpine redis-cli -h cache ping   # PONG
docker rm -f cache && docker network rm lab
```

> 🔍 **Why the custom network?** The default `bridge` network has no DNS between containers.
> User-defined networks (and Compose, which makes one for you) resolve container names. Same
> idea as Kubernetes Service DNS later.

## Drill 4: cleanup habits

```bash
docker ps -a                 # includes stopped containers
docker system df             # how much disk Docker is eating
docker system prune          # removes stopped containers, unused networks, dangling images
docker volume rm redis-data
```

## ✅ Checkpoint

You can answer without looking: what is the difference between an image and a container?
Between a volume and a bind mount? What signal does `docker stop` send?
