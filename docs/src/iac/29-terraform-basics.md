# 29. Terraform fundamentals

So far you've created everything with commands (`docker run`, `kubectl apply`, `helm install`).
Kubernetes YAML is already *declarative*, but only for what's inside a cluster. **Terraform**
does the same for *anything with an API*: cloud networks, databases, DNS, IAM, GitHub repos,
Docker on your laptop, even the Kubernetes cluster itself.

This chapter costs nothing. You'll learn Terraform against **your local Docker**, recreating the
Compose stack from chapter 5, so all your mistakes are free. The AWS chapters reuse every concept.

## The mental model

```
  *.tf files (desired state)  ─┐
                               ├─► terraform plan ──► the diff ──► terraform apply ──► real world
  terraform.tfstate (what TF  ─┘        ▲                                                  │
  believes it created)                  └─────────────── refresh (reads real world) ◄──────┘
```

- **Provider**: a plugin that knows one API (aws, docker, kubernetes, github...). Downloaded by `terraform init`.
- **Resource**: something Terraform creates and owns (`resource "docker_container" "app"`).
- **Data source**: something Terraform only *reads* (`data "aws_vpc" "default"`).
- **State**: Terraform's record of which real objects belong to which resource. The most
  important file you'll ever be careful with.
- **Plan**: the diff between code, state and reality. **Always read it.**

> 🔍 **Terraform vs the rest:** Ansible/Chef/Puppet *configure servers* (install packages, edit
> files). Terraform *provisions infrastructure* (create the server, the network, the database).
> CloudFormation is AWS-only Terraform; Pulumi/CDK let you write the same in a general programming
> language. **OpenTofu** is the open-source fork of Terraform, with the same syntax and commands (`tofu plan`).
> Everything in this book works with either.

## Step 1: provider setup

Create `terraform/local-docker/versions.tf`:

<!-- file: terraform/local-docker/versions.tf -->
```hcl
terraform {
  required_version = ">= 1.10"

  required_providers {
    docker = {
      source  = "kreuzwerker/docker" # registry.terraform.io/kreuzwerker/docker
      version = "~> 3.0"             # any 3.x, never 4.0 (which could have breaking changes)
    }
  }
}

# Talks to the local Docker daemon through /var/run/docker.sock by default.
provider "docker" {}
```

```bash
cd terraform/local-docker
terraform init
ls -a                       # .terraform/ (downloaded providers) and .terraform.lock.hcl
cat .terraform.lock.hcl     # exact provider version + checksums
```

> 🔍 **Commit `.terraform.lock.hcl`**, never `.terraform/`. The lock file makes everyone (and CI)
> use the exact same provider build, like `package-lock.json`. `terraform init -upgrade` updates it
> on purpose.

## Step 2: inputs

Create `terraform/local-docker/variables.tf`:

<!-- file: terraform/local-docker/variables.tf -->
```hcl
variable "host_port" {
  type        = number
  description = "Port on your machine that serves the app"
  default     = 8088 # not 8080: Jenkins (ch. 9) uses that

  validation {
    condition     = var.host_port >= 1024 && var.host_port <= 65535
    error_message = "Use an unprivileged port (1024-65535)."
  }
}

variable "app_version" {
  type        = string
  description = "Shown in the page footer and /health"
  default     = "tf-local"
}
```

## Step 3: resources

Create `terraform/local-docker/main.tf`:

<!-- file: terraform/local-docker/main.tf -->
```hcl
# A user-defined network, so containers find each other by name (chapter 2).
resource "docker_network" "reflex" {
  name = "reflex-tf"
}

# Named volume for Redis data.
resource "docker_volume" "redis_data" {
  name = "reflex-tf-redis-data"
}

resource "docker_image" "redis" {
  name         = "redis:7-alpine"
  keep_locally = true # don't delete the image from your machine on destroy
}

resource "docker_container" "redis" {
  name    = "reflex-tf-redis"
  image   = docker_image.redis.image_id # a REFERENCE: creates an implicit dependency
  command = ["redis-server", "--appendonly", "yes"]
  restart = "unless-stopped"

  networks_advanced {
    name = docker_network.reflex.name
  }

  volumes {
    volume_name    = docker_volume.redis_data.name
    container_path = "/data"
  }
}

# Terraform builds the image from your Dockerfile (chapter 4).
resource "docker_image" "app" {
  name = "reflex:tf"

  build {
    context    = "${path.module}/../.." # repo root, relative to this folder
    build_args = { APP_VERSION = var.app_version }
  }

  # Rebuild when the app's code or the Dockerfile changes. Without this, Terraform only sees
  # the image NAME, which never changes, so it would never rebuild.
  triggers = {
    source = sha1(join("", [
      for f in sort(concat(
        tolist(fileset("${path.module}/../../app", "*.js*")),
        tolist(fileset("${path.module}/../../app", "public/**")),
      )) : filesha1("${path.module}/../../app/${f}")
    ]))
    dockerfile = filesha1("${path.module}/../../Dockerfile")
  }
}

resource "docker_container" "app" {
  name    = "reflex-tf-app"
  image   = docker_image.app.image_id
  restart = "unless-stopped"
  env = [
    "REDIS_URL=redis://${docker_container.redis.name}:6379",
    "APP_VERSION=${var.app_version}",
  ]

  ports {
    internal = 3000
    external = var.host_port
  }

  networks_advanced {
    name = docker_network.reflex.name
  }

  healthcheck {
    test     = ["CMD", "wget", "-qO-", "http://localhost:3000/health"]
    interval = "10s"
    timeout  = "3s"
  }
}
```

> 🔍 **You never write the order.** `docker_container.redis.name` inside the app container means
> "create Redis first". Terraform builds a dependency graph from references and creates
> independent things in parallel. Run `terraform graph | dot -Tpng > graph.png` (needs graphviz)
> to see it.

## Step 4: outputs

Create `terraform/local-docker/outputs.tf`:

<!-- file: terraform/local-docker/outputs.tf -->
```hcl
output "url" {
  description = "Open this in a browser"
  value       = "http://localhost:${var.host_port}"
}

output "app_container_id" {
  value = docker_container.app.id
}
```

## Step 5: the core loop

```bash
terraform fmt          # rewrite files in canonical style. Run it before every commit.
terraform validate     # syntax and type checks, no API calls
terraform plan
```

Read the plan line by line. The symbols:

| Symbol | Meaning |
|---|---|
| `+` | create |
| `-` | destroy |
| `~` | update in place |
| `-/+` | **destroy and recreate** (look for `# forces replacement`) |
| `<=` | read (data source) |
| `(known after apply)` | the value only exists once the resource is created (IDs, IPs) |

```bash
terraform apply        # shows the plan again, type "yes"
terraform output url
curl -s $(terraform output -raw url)/health
docker ps --filter name=reflex-tf
```

Open the URL, play, and submit a score.

## Step 6: inspect the state

```bash
terraform state list
terraform state show docker_container.app
terraform show                       # everything, human-readable
cat terraform.tfstate | head -40     # it's just JSON (never edit it by hand)
```

## Step 7: change things and read the plans

**An in-place-ish change.** Edit `server.js` (add a comment), then:

```bash
terraform plan    # the image is replaced (triggers changed) and therefore the container too
```

Don't apply yet. Revert the comment and run `plan` again: no changes.

**A variable change:**

```bash
terraform plan -var app_version=v2      # env changes force container replacement: -/+
terraform apply -var app_version=v2
curl -s localhost:8088/health           # version v2, and your score is still there (it's in the Redis volume)
```

**A validation failure:**

```bash
terraform plan -var host_port=80        # your validation rule rejects it before any API call
```

## Step 8: variable files and precedence

Typing `-var` gets old. Create `terraform/local-docker/terraform.tfvars` (loaded automatically):

```hcl
app_version = "from-tfvars"
host_port   = 8081
```

```bash
terraform plan                                  # picks up the tfvars values
TF_VAR_app_version=from-env terraform plan      # env vars are LOWER priority than tfvars...
terraform plan -var app_version=from-cli        # ...and -var beats everything
```

Precedence, lowest to highest: default → `TF_VAR_*` env → `terraform.tfvars` → `*.auto.tfvars` →
`-var-file` / `-var` (in the order given). `*.tfvars` is in `.gitignore` because tfvars files
often hold environment-specific or secret values. Commit an `example.tfvars` instead.

Apply it, then delete `terraform.tfvars` and apply again to go back to the defaults.

## Step 9: drift

Change the real world behind Terraform's back:

```bash
docker rm -f reflex-tf-app
terraform plan          # "+ create": Terraform noticed the container is gone
terraform apply         # and puts it back
```

Terraform only reconciles **when you run it**. Unlike Kubernetes, there's no controller loop
running all the time. That's why teams run a scheduled `plan` to detect drift (chapter 40).

## Step 10: destroy

```bash
terraform plan -destroy     # preview
terraform destroy
docker ps -a --filter name=reflex-tf      # gone
docker volume ls | grep reflex-tf          # gone too: the volume was Terraform's to delete
```

## ✅ Checkpoint

- `terraform apply` from an empty machine gives you a working game on port 8088, and `destroy` removes all of it.
- You can read a plan and point at every `-/+` and say *why* it forces replacement.
- You know which files to commit (`*.tf`, `.terraform.lock.hcl`) and which never to commit (`.terraform/`, `*.tfstate`, `*.tfvars`).

Commit: `git add terraform && git commit -m "chapter 29: terraform basics"`.
