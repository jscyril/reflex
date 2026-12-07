# 6. Image registries

An image on your laptop is useless to a server. Registries are where images are stored and
pulled from. You'll use three:

| Registry | Address | Auth | Used in |
|---|---|---|---|
| Docker Hub | `docker.io/<user>/<repo>` | access token | this chapter, Jenkins |
| GitHub Container Registry (GHCR) | `ghcr.io/<user>/<repo>` | GitHub token | GitHub Actions |
| Amazon ECR | `<acct>.dkr.ecr.<region>.amazonaws.com/<repo>` | IAM | AWS chapters |

## Image naming anatomy

```
docker.io/jacob/reflex:3f9c2a1
└──┬────┘ └─┬─┘ └─┬──┘ └──┬──┘
registry   user  repo    tag
```

If you omit the registry, Docker assumes `docker.io`. If you omit the tag, it assumes
`latest`, which is just a tag name that means nothing special and moves whenever someone pushes.

## Tagging strategy (important, and asked in interviews)

- **Git SHA** (`reflex:3f9c2a1`): immutable and traceable to exact code. **Deploy these.**
- **SemVer** (`reflex:1.4.0`, plus moving `1.4` and `1`): for releases humans talk about.
- **`latest`**: convenience only. Never deploy `latest`: you can't tell what's running, and
  rollbacks become impossible.
- **Digest** (`reflex@sha256:ab12...`): the content hash. The only truly immutable reference.

## Step 1: push to Docker Hub

1. On hub.docker.com: **Account settings → Personal access tokens → Generate** (Read & Write).
2. Log in and push:

```bash
export DH_USER=<your-dockerhub-username>
docker login -u $DH_USER                  # paste the token as the password
SHA=$(git rev-parse --short HEAD)
docker build --build-arg APP_VERSION=$SHA -t $DH_USER/reflex:$SHA .
docker tag $DH_USER/reflex:$SHA $DH_USER/reflex:latest
docker push $DH_USER/reflex:$SHA
docker push $DH_USER/reflex:latest
```

3. Prove it's pullable from anywhere:

```bash
docker rmi $DH_USER/reflex:$SHA
docker run --rm -p 3000:3000 $DH_USER/reflex:$SHA
docker inspect --format '{{index .RepoDigests 0}}' $DH_USER/reflex:$SHA   # the digest
```

> 🔍 **Where did the password go?** `~/.docker/config.json`. Look at it: on Linux without a
> credential helper it's only base64, not encrypted. That's why CI uses short-lived tokens.

## Step 2: push to GHCR (manually, once)

1. GitHub → **Settings → Developer settings → Personal access tokens → Tokens (classic)** →
   scope `write:packages`. (CI will use the built-in `GITHUB_TOKEN` instead; this is just to
   see it work.)

```bash
export GH_USER=<your-github-username-lowercase>
echo <token> | docker login ghcr.io -u $GH_USER --password-stdin
docker tag $DH_USER/reflex:$SHA ghcr.io/$GH_USER/reflex:$SHA
docker push ghcr.io/$GH_USER/reflex:$SHA
```

The package shows under your GitHub profile → **Packages**. It's private by default.

## Step 3: a local registry (you'll use this idea with kind)

```bash
docker run -d -p 5001:5000 --name registry registry:2
docker tag reflex:local localhost:5001/reflex:dev
docker push localhost:5001/reflex:dev
curl localhost:5001/v2/_catalog
docker rm -f registry
```

## ✅ Checkpoint

`docker pull <you>/reflex:<sha>` works from a machine (or after `docker rmi`) that never built it.
