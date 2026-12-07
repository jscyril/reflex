# 7. Git and GitHub workflow

CI/CD starts with how code gets into `main`. Almost every team uses some version of
**trunk-based development with pull requests**:

```
main ──●─────────●──────────●────     always deployable
        \       /  \       /
feature  ●──●──●    ●──●──●          short-lived branches, merged via PR after CI passes
```

## Step 1: push the repo to GitHub

```bash
cd /mnt/data/learning/devops
gh auth login                               # follow prompts (HTTPS + browser is easiest)
git add -A && git commit -m "chapters 1-6: app, Docker, Compose"
gh repo create reflex --public --source . --push
```

> 🔍 **Why public?** Public repos get unlimited free GitHub Actions minutes. Private repos get
> 2,000/month on the free plan, which is enough too if you prefer private.

## Step 2: the PR loop (you'll do this for every chapter from now on)

```bash
git switch -c ch8-ci            # new branch
# ...make changes...
git add -A && git commit -m "Add CI workflow"
git push -u origin ch8-ci
gh pr create --fill             # open a PR from the commit message
gh pr checks --watch            # watch CI on the PR (after chapter 8)
gh pr merge --squash --delete-branch
git switch main && git pull
```

## Step 3: conventional commits (optional, widely used)

```
feat: add /ready endpoint
fix: handle SIGTERM during shutdown
ci: cache npm in workflow
chore(deps): bump redis to 6.4
```

Tools like release-please and semantic-release read these to generate version numbers and changelogs.

## ✅ Checkpoint

Your repo is on GitHub and you've merged at least one PR with `gh pr merge`.
