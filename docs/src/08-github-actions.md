# 8. GitHub Actions

## Vocabulary

- **Workflow**: a YAML file in `.github/workflows/`. Triggered by **events** (`push`, `pull_request`, `schedule`, `workflow_dispatch`...).
- **Job**: a set of steps that runs on one **runner** (a fresh VM). Jobs run in parallel unless linked with `needs:`.
- **Step**: either a shell command (`run:`) or a reusable **action** (`uses:`).
- **Secrets / variables**: repo settings injected as `${{ secrets.X }}` / `${{ vars.X }}`.

## Step 1: a test-only workflow

Do this on a branch (`git switch -c ch8-ci`). Create `.github/workflows/ci.yml`:

```yaml
name: ci

on:
  push:
    branches: [main]
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: app
    steps:
      - uses: actions/checkout@v4          # clone the repo into the runner
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npm test
```

Push, open a PR, and watch the **Actions** tab (or `gh pr checks --watch`). Click into the run
and expand each step to read its log.

## Step 2: cache dependencies

Add to the `setup-node` step's `with:`:

```yaml
          cache: npm
          cache-dependency-path: app/package-lock.json
```

Push again. The second run's "setup-node" step says "Cache restored". That's faster CI
for free.

## Step 3: build, smoke-test and scan the image

Add a second job **under** `jobs:` (same indentation as `test:`):

```yaml
  build:
    needs: test                     # only build if tests passed
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      # Registry names must be lowercase; GitHub usernames often aren't.
      - run: echo "IMAGE=ghcr.io/${GITHUB_REPOSITORY,,}" >> $GITHUB_ENV

      - name: Build image
        run: docker build --build-arg APP_VERSION=${{ github.sha }} -t $IMAGE:${{ github.sha }} .

      - name: Smoke test the container
        run: |
          docker run -d --name app -p 3000:3000 $IMAGE:${{ github.sha }}
          for i in $(seq 10); do curl -sf localhost:3000/health && exit 0; sleep 1; done
          docker logs app; exit 1

      - name: Scan for HIGH/CRITICAL vulnerabilities
        run: |
          docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy:latest \
            image --exit-code 1 --severity HIGH,CRITICAL --ignore-unfixed $IMAGE:${{ github.sha }}
```

> 🔍 **`$GITHUB_ENV`:** writing `NAME=value` to this file makes `$NAME` available in all
> *later* steps of the same job. Each step is a new shell, so plain `export` doesn't carry over.

## Step 4: push to GHCR, but only from main

Add at the top level (between `on:` and `jobs:`):

```yaml
# Least privilege for the auto-generated GITHUB_TOKEN.
permissions:
  contents: read
  packages: write
```

And add a final step to the `build` job:

```yaml
      - name: Push to GitHub Container Registry
        if: github.ref == 'refs/heads/main' && github.event_name == 'push'
        run: |
          echo "${{ secrets.GITHUB_TOKEN }}" | docker login ghcr.io -u ${{ github.actor }} --password-stdin
          docker push $IMAGE:${{ github.sha }}
```

> 🔍 **Why only main?** PRs (including from forks) must be *checked* but never *published*.
> Anything in the registry should be something that passed review.

Merge the PR. The run on `main` pushes the image. Find it under your profile → Packages.

## Step 5: branch protection (the thing that makes CI matter)

GitHub → repo → **Settings → Branches → Add branch ruleset** (or classic rule) for `main`:

- ✅ Require a pull request before merging
- ✅ Require status checks to pass → add `test` and `build`
- ✅ Block force pushes

Now test it: on a new branch, break a test (`ms < 50` → `ms < 10` in `server.js`), push,
open a PR. The merge button is blocked. Revert the change, push, and watch it turn green.

## Step 6: nice-to-haves every real pipeline has

Add these at the top level:

```yaml
on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:          # "Run workflow" button for manual runs

concurrency:                  # a new push cancels the now-pointless older run on the same branch
  group: ci-${{ github.ref }}
  cancel-in-progress: true
```

And try a **matrix** in the `test` job (run tests on two Node versions in parallel):

```yaml
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node: [22, 24]
    # ...and in setup-node:  node-version: ${{ matrix.node }}
```

## Step 7: run it locally (optional)

[`act`](https://github.com/nektos/act) runs workflows locally in Docker: `act pull_request -j test`.
Handy for fast iteration on YAML.

## ✅ Checkpoint

- PRs run `test` and `build`; merging is blocked while they're red.
- A merge to `main` publishes `ghcr.io/<you>/reflex:<sha>`.

## 🧪 Exercises

1. Add a `schedule:` trigger (`cron: "0 6 * * 1"`) that rebuilds and rescans weekly. Why
   would a scan fail on Monday on code that passed on Friday?
2. Upload the Trivy report as an artifact using `actions/upload-artifact@v4` and
   `--format table --output trivy.txt`.
3. Pin `actions/checkout@v4` to a full commit SHA instead of the tag. Read up on why
   security-conscious teams do this (tag hijacking, supply-chain attacks).

You'll add a manifest-validation job in chapter 26 and a deploy workflow in chapter 39.
