# Reflex: hands-on DevOps, start to finish

A small reaction-time game (`app/`) and a step-by-step book that has **you** build the full
DevOps lifecycle around it: Docker, multi-stage builds, Compose, registries, GitHub Actions,
Jenkins, Kubernetes (in depth), Kustomize, Helm, Prometheus/Grafana, Terraform (locally first,
then on AWS and in CI), and AWS (IAM, ECR, EC2, ECS, EKS, OIDC-based CD).

The repo intentionally contains **only the app and the book**. Every Dockerfile, pipeline,
manifest and chart is yours to write as you follow along.

## Read the book

```bash
cargo install mdbook          # if you don't have it
mdbook serve docs -p 3333 --open   # http://localhost:3333 (3000 is the app's port)
```

The chapters are plain Markdown files in `docs/src/` if you'd rather read them in an editor.

## Run the app

```bash
cd app && npm ci && npm test && npm start    # http://localhost:3000
```
