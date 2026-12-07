# Introduction

This book takes one small application, **Reflex** (a reaction-time game with a leaderboard),
and walks it through the whole DevOps lifecycle:

```
code → test → container → CI/CD → registry → Kubernetes → Helm → monitoring → Terraform → AWS
```

**You do every step yourself.** The repo contains only the application (`app/`). Every
Dockerfile, pipeline, manifest, chart and Terraform file is something *you* create by following
the chapters. That's the point: typing it, breaking it and fixing it is how it sticks.

## How to use this book

- Work through the chapters **in order**. Later chapters assume the files from earlier ones exist.
- When you see **"Create `path/to/file`"**, create that file at that path, relative to the
  repo root (`/mnt/data/learning/devops`, or wherever you cloned it). Type it out rather than
  copy-pasting when you can: you'll remember the shape of the file.
- Every chapter ends with **✅ Checkpoint** (how to know it worked) and most have
  **🧪 Exercises** (break things on purpose). Do the exercises. That's where you'll learn
  what you'd actually be doing on the job.
- Commit after every chapter: `git add -A && git commit -m "chapter N: ..."`. Your git history
  becomes your learning log.
- **🔍 Why** boxes explain the reasoning. Interviewers ask "why", not "what".

## What costs money

| Part | Cost |
|---|---|
| Chapters 0–31 (everything local + GitHub, including Terraform basics) | Free |
| ECR, EC2 (t3.micro, free tier) | ~$0 if you stay in free tier |
| ECS Fargate + ALB | ~$1/day while running |
| EKS | ~$3–5/day while running (the control plane alone is $0.10/hour) |

**Rule for AWS chapters: tear down before you close the laptop.** Chapter 41 is the checklist.

## Viewing this book

```bash
cargo install mdbook        # once
mdbook serve docs -p 3333 --open   # from the repo root; port 3000 is taken by the app
```
