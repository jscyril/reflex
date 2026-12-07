# 30. The Terraform language in depth

Chapter 29 was the loop. This chapter is the language features you'll meet in every real
codebase: locals, `for_each`, `count`, dynamic blocks, modules, `moved`/`import`/`removed`
blocks, lifecycle rules, state surgery and workspaces. You'll keep evolving
`terraform/local-docker/`, still free and local.

Start from a running chapter-29 stack (`terraform apply`), so you can watch each change land on real
containers and see which changes destroy what.

## Step 1: locals and dynamic blocks

**Locals** are named expressions: compute something once, use it everywhere. Add to the top of `main.tf`:

```hcl
locals {
  name = "reflex-tf"
  labels = {
    project    = "reflex"
    managed-by = "terraform"
  }
}
```

Replace the hard-coded `"reflex-tf..."` names with `local.name`, `"${local.name}-redis"`,
`"${local.name}-app"` and `"${local.name}-redis-data"`. Then add this **dynamic block** inside both
`docker_container` resources. It generates one `labels { }` block per map entry:

```hcl
  dynamic "labels" {
    for_each = local.labels
    content {
      label = labels.key # inside the block, the iterator is named after the block
      value = labels.value
    }
  }
```

```bash
terraform plan     # names unchanged → no rename; labels added → containers replaced (labels force replacement)
terraform apply
docker inspect reflex-tf-app --format '{{json .Config.Labels}}' | jq .
```

## Step 2: another provider, and sensitive values

Redis has no password. Add the `random` provider to `versions.tf` inside `required_providers`:

```hcl
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
```

```bash
terraform init      # a new provider needs init again
```

In `main.tf`, add the password, give it to Redis, and build the URL in a local:

```hcl
resource "random_password" "redis" {
  length  = 24
  special = false # keep it URL-safe: it goes inside REDIS_URL
}
```

```hcl
  # in docker_container.redis:
  command = ["redis-server", "--appendonly", "yes", "--requirepass", random_password.redis.result]
```

```hcl
  # in locals:
  redis_url = "redis://:${random_password.redis.result}@${docker_container.redis.name}:6379"
```

…and use `"REDIS_URL=${local.redis_url}"` in the app's `env`. Add to `outputs.tf`:

```hcl
output "redis_password" {
  value     = random_password.redis.result
  sensitive = true
}
```

```bash
terraform apply                       # the plan shows (sensitive value) instead of the password
terraform output                      # redis_password = <sensitive>
terraform output -raw redis_password  # ...but anyone with the state can read it
grep -c '"result"' terraform.tfstate  # it's in the state file in plain text
```

> ⚠️ **`sensitive` only hides values from CLI output. State always contains secrets in plain
> text.** That's why remote state must be encrypted and access-controlled (ch. 35), and why many
> teams keep secrets *out* of Terraform entirely (Secrets Manager + External Secrets).

## Step 3: `for_each`, and refactoring without destroying (`moved`)

You want a **blue** and a **green** copy of the app. Replace the `host_port` variable in
`variables.tf` with:

```hcl
variable "instances" {
  type = map(object({
    port = number
  }))
  description = "One app container per key, published on the given host port"
  default = {
    blue = { port = 8088 }
  }

  validation {
    condition     = alltrue([for i in values(var.instances) : i.port >= 1024 && i.port <= 65535])
    error_message = "Every port must be an unprivileged port (1024-65535)."
  }
}
```

In `docker_container.app`, add `for_each = var.instances` as the first line and use `each`:

```hcl
  name = "${local.name}-app-${each.key}"
  # ...
  ports {
    internal = 3000
    external = each.value.port
  }
```

Update `outputs.tf`: delete `url` and `app_container_id` and add:

```hcl
output "urls" {
  value = { for k, c in docker_container.app : k => "http://localhost:${c.ports[0].external}" }
}
```

Run `terraform plan`. The resource's **address** changed from `docker_container.app` to
`docker_container.app["blue"]`, so Terraform plans to destroy the old one and create a new one.
Here that's harmless, but for a database it would be a disaster. Tell Terraform it's the same
object by adding to `main.tf`:

```hcl
moved {
  from = docker_container.app
  to   = docker_container.app["blue"]
}
```

```bash
terraform plan     # "has moved to docker_container.app["blue"]" (and a replace only because the name changed)
terraform apply
terraform apply -var 'instances={blue={port=8088},green={port=8089}}'
terraform output urls
```

> 🔍 **`count` vs `for_each`:** `count` makes a list (`app[0]`, `app[1]`). Remove the first
> element and every later one shifts index, so Terraform destroys and recreates them all.
> `for_each` keys by name (`app["blue"]`) so removing one touches nothing else. Use `for_each` for
> collections. Use `count` only for "0 or 1" (step 5).

## Step 4: your first module

A **module** is just a folder of `.tf` files with inputs (variables) and outputs. Every
directory you've run `terraform` in is already the *root module*. Let's extract the app
container into a reusable module.

Create `terraform/local-docker/modules/app/variables.tf`:

<!-- file: terraform/local-docker/modules/app/variables.tf -->
```hcl
variable "name" {
  type = string
}

variable "image_id" {
  type = string
}

variable "network_name" {
  type = string
}

variable "host_port" {
  type = number
}

variable "env" {
  type    = map(string)
  default = {}
}

variable "labels" {
  type    = map(string)
  default = {}
}
```

Create `terraform/local-docker/modules/app/main.tf`:

<!-- file: terraform/local-docker/modules/app/main.tf -->
```hcl
terraform {
  required_providers {
    docker = {
      source = "kreuzwerker/docker" # modules must declare non-hashicorp providers they use
    }
  }
}

resource "docker_container" "this" {
  name    = var.name
  image   = var.image_id
  restart = "unless-stopped"
  env     = [for k, v in var.env : "${k}=${v}"]

  ports {
    internal = 3000
    external = var.host_port
  }

  networks_advanced {
    name = var.network_name
  }

  healthcheck {
    test     = ["CMD", "wget", "-qO-", "http://localhost:3000/health"]
    interval = "10s"
    timeout  = "3s"
  }

  dynamic "labels" {
    for_each = var.labels
    content {
      label = labels.key
      value = labels.value
    }
  }
}
```

Create `terraform/local-docker/modules/app/outputs.tf`:

<!-- file: terraform/local-docker/modules/app/outputs.tf -->
```hcl
output "name" {
  value = docker_container.this.name
}

output "url" {
  value = "http://localhost:${var.host_port}"
}
```

In the root `main.tf`, **delete** `resource "docker_container" "app"` and call the module instead:

```hcl
module "app" {
  source   = "./modules/app"
  for_each = var.instances # modules support for_each and count too

  name         = "${local.name}-app-${each.key}"
  image_id     = docker_image.app.image_id
  network_name = docker_network.reflex.name
  host_port    = each.value.port
  labels       = local.labels
  env = {
    REDIS_URL   = local.redis_url
    APP_VERSION = var.app_version
  }
}
```

Replace the step-3 `moved` block with these. The containers now live *inside* the module, at a new address:

```hcl
moved {
  from = docker_container.app["blue"]
  to   = module.app["blue"].docker_container.this
}

moved {
  from = docker_container.app["green"]
  to   = module.app["green"].docker_container.this
}
```

Update the output:

```hcl
output "urls" {
  value = { for k, m in module.app : k => m.url }
}
```

```bash
terraform init     # modules need init too (it records where they live)
terraform plan -var 'instances={blue={port=8088},green={port=8089}}'    # only "has moved", 0 to destroy
terraform apply -var 'instances={blue={port=8088},green={port=8089}}'
terraform state list
```

> 🔍 **Where modules come from:** local paths (`./modules/app`), the Terraform Registry
> (`terraform-aws-modules/vpc/aws`, ch. 37), Git (`git::https://github.com/org/repo.git//path?ref=v1.2.0`).
> Always pin a version or ref for remote modules.

Once everyone's state has moved, `moved` blocks can be deleted. In shared modules, keep them
for a while so consumers on older versions upgrade cleanly.

## Step 5: conditional resources with `count`

Add a variable:

```hcl
variable "enable_monitoring" {
  type        = bool
  description = "Also run a Prometheus container that scrapes every app instance"
  default     = false
}
```

And a Prometheus that only exists when it's enabled, with its config **generated** from the
app instances:

```hcl
resource "docker_image" "prometheus" {
  count        = var.enable_monitoring ? 1 : 0
  name         = "prom/prometheus:v3.5.0"
  keep_locally = true
}

resource "docker_container" "prometheus" {
  count = var.enable_monitoring ? 1 : 0
  name  = "${local.name}-prometheus"
  image = docker_image.prometheus[0].image_id

  ports {
    internal = 9090
    external = 9090
  }

  networks_advanced {
    name = docker_network.reflex.name
  }

  upload {
    file    = "/etc/prometheus/prometheus.yml"
    content = <<-EOT
      global:
        scrape_interval: 15s
      scrape_configs:
        - job_name: reflex
          static_configs:
            - targets: ${jsonencode([for m in module.app : "${m.name}:3000"])}
    EOT
  }
}
```

```hcl
output "prometheus_url" {
  value = var.enable_monitoring ? "http://localhost:9090" : null
}
```

```bash
terraform apply -var enable_monitoring=true -var 'instances={blue={port=8088},green={port=8089}}'
```

Open http://localhost:9090 → Status → Targets: blue and green, both UP. Now add a third instance
(`red={port=8090}`) and apply: Prometheus's config is regenerated and it scrapes red too.
That's the power of generating config from data instead of hand-maintaining it.

## Step 6: lifecycle rules

Protect the Redis volume from accidents. In `docker_volume.redis_data` add:

```hcl
  lifecycle {
    prevent_destroy = true
  }
```

```bash
terraform plan -destroy     # Error: Instance cannot be destroyed
```

Every production database and state bucket should have this. Other lifecycle arguments you'll see:

| Argument | Use |
|---|---|
| `prevent_destroy = true` | refuse any plan that would destroy this |
| `ignore_changes = [tags]` | let something else (an autoscaler, a human, another tool) own that attribute |
| `create_before_destroy = true` | build the replacement first, then delete the old one (zero-downtime replacement). It only works if names can coexist. Try it on an app container and read the "name already in use" error: that's why cloud resources usually take a `name_prefix` |
| `replace_triggered_by = [x.id]` | replace this when something else changes |

Remove `prevent_destroy` again before the end of the chapter, or `destroy` won't work.

## Step 7: bringing existing things under Terraform (`import`) and letting go (`removed`)

Real jobs constantly hit "someone created this by hand, now manage it in code". Simulate it:

```bash
docker volume create reflex-legacy
```

Add to `main.tf`:

```hcl
import {
  to = docker_volume.legacy
  id = "reflex-legacy"
}

resource "docker_volume" "legacy" {
  name = "reflex-legacy"
}
```

```bash
terraform plan      # "1 to import, 0 to add": nothing gets created
terraform apply
terraform state show docker_volume.legacy
```

Don't know all the attributes of the thing you're importing? Write only the `import` block and run
`terraform plan -generate-config-out=generated.tf`. Terraform writes the resource block for you
(review and clean it up afterwards).

Now the reverse: stop managing it **without deleting it**. Replace both blocks with:

```hcl
removed {
  from = docker_volume.legacy
  lifecycle {
    destroy = false
  }
}
```

```bash
terraform apply                     # removed from state...
docker volume ls | grep legacy      # ...but still exists
docker volume rm reflex-legacy
```

Then delete the `removed` block.

## Step 8: state surgery and targeted runs

```bash
terraform state list
terraform state show 'module.app["blue"].docker_container.this'

# force a replacement without changing code (a "terraform taint" in old tutorials)
terraform apply -replace='module.app["blue"].docker_container.this'

# act on one resource only. An emergency tool: it skips everything else, so the state drifts from the code
terraform plan -target='module.app["green"]'

# CLI versions of moved/import/removed (the blocks are better: reviewable in PRs)
terraform state mv 'module.app["green"]' 'module.app["teal"]'   # rename in state only
terraform state mv 'module.app["teal"]' 'module.app["green"]'   # put it back
terraform state rm docker_volume.redis_data                     # forget it (the volume stays)
terraform import docker_volume.redis_data reflex-tf-redis-data  # adopt it again
terraform state pull | jq '.resources | length'                 # raw state, e.g. for backups
```

> ⚠️ `state rm`/`mv` and `-target` are sharp tools. Back up first (`terraform state pull > backup.tfstate`)
> and never use `-target` as a normal workflow.

## Step 9: experiment in the console

```bash
terraform console
> local.labels
> var.instances
> [for k, v in var.instances : "${k}:${v.port}"]
> { for k, m in module.app : k => m.name }
> upper("reflex")
> cidrsubnet("10.0.0.0/16", 8, 2)       # you'll need this one for VPCs in ch. 37
> jsonencode({a = 1})
> exit
```

The console evaluates expressions against your real state. It's the fastest way to debug a `for` expression.

## Step 10: workspaces

Workspaces give one configuration several **independent states**. Make names and ports depend on
the workspace. Replace your `locals` with:

```hcl
locals {
  name        = terraform.workspace == "default" ? "reflex-tf" : "reflex-tf-${terraform.workspace}"
  port_offset = terraform.workspace == "default" ? 0 : 100

  labels = {
    project    = "reflex"
    managed-by = "terraform"
    workspace  = terraform.workspace
  }

  redis_url = "redis://:${random_password.redis.result}@${docker_container.redis.name}:6379"
}
```

…and use `each.value.port + local.port_offset` in the module call, and `9090 + local.port_offset`
for Prometheus's external port and output.

```bash
terraform apply                         # default workspace: unchanged
terraform workspace new dev
terraform workspace list
terraform apply                         # a SECOND complete stack: reflex-tf-dev-*, port 8188
docker ps --format '{{.Names}}\t{{.Ports}}' | grep reflex-tf
ls terraform.tfstate.d/dev/             # each workspace has its own state
terraform destroy && terraform workspace select default && terraform workspace delete dev
```

> 🔍 **Workspaces vs directories:** workspaces share code *exactly*, which is great for identical
> throwaway copies (per-branch preview environments). Real dev/staging/prod usually differ (sizes,
> counts, accounts), so most teams use **a directory per environment** that calls shared modules,
> each with its own backend config. You'll use that layout in chapter 37.

## Final reference

After all steps your files should match these (with `prevent_destroy` removed and no
`import`/`removed` blocks left):

<!-- file: terraform/local-docker/versions.tf -->
`terraform/local-docker/versions.tf`:

```hcl
terraform {
  required_version = ">= 1.10"

  required_providers {
    docker = {
      source  = "kreuzwerker/docker"
      version = "~> 3.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
  }
}

provider "docker" {}
```

<!-- file: terraform/local-docker/variables.tf -->
`terraform/local-docker/variables.tf`:

```hcl
variable "app_version" {
  type        = string
  description = "Shown in the page footer and /health"
  default     = "tf-local"
}

variable "instances" {
  type = map(object({
    port = number
  }))
  description = "One app container per key, published on the given host port"
  default = {
    blue = { port = 8088 }
  }

  validation {
    condition     = alltrue([for i in values(var.instances) : i.port >= 1024 && i.port <= 65535])
    error_message = "Every port must be an unprivileged port (1024-65535)."
  }
}

variable "enable_monitoring" {
  type        = bool
  description = "Also run a Prometheus container that scrapes every app instance"
  default     = false
}
```

<!-- file: terraform/local-docker/main.tf -->
`terraform/local-docker/main.tf`:

```hcl
locals {
  # One stack per workspace: "default" keeps the plain names, others get a suffix and shifted ports.
  name        = terraform.workspace == "default" ? "reflex-tf" : "reflex-tf-${terraform.workspace}"
  port_offset = terraform.workspace == "default" ? 0 : 100

  labels = {
    project    = "reflex"
    managed-by = "terraform"
    workspace  = terraform.workspace
  }

  redis_url = "redis://:${random_password.redis.result}@${docker_container.redis.name}:6379"
}

resource "random_password" "redis" {
  length  = 24
  special = false # keep it URL-safe: it goes inside REDIS_URL
}

resource "docker_network" "reflex" {
  name = local.name
}

resource "docker_volume" "redis_data" {
  name = "${local.name}-redis-data"
}

resource "docker_image" "redis" {
  name         = "redis:7-alpine"
  keep_locally = true
}

resource "docker_container" "redis" {
  name    = "${local.name}-redis"
  image   = docker_image.redis.image_id
  command = ["redis-server", "--appendonly", "yes", "--requirepass", random_password.redis.result]
  restart = "unless-stopped"

  networks_advanced {
    name = docker_network.reflex.name
  }

  volumes {
    volume_name    = docker_volume.redis_data.name
    container_path = "/data"
  }

  dynamic "labels" {
    for_each = local.labels
    content {
      label = labels.key
      value = labels.value
    }
  }
}

resource "docker_image" "app" {
  name = "reflex:tf"

  build {
    context    = "${path.module}/../.."
    build_args = { APP_VERSION = var.app_version }
  }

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

module "app" {
  source   = "./modules/app"
  for_each = var.instances

  name         = "${local.name}-app-${each.key}"
  image_id     = docker_image.app.image_id
  network_name = docker_network.reflex.name
  host_port    = each.value.port + local.port_offset
  labels       = local.labels
  env = {
    REDIS_URL   = local.redis_url
    APP_VERSION = var.app_version
  }
}

# Optional Prometheus: count = 0 or 1 is the idiom for "this resource may not exist".
resource "docker_image" "prometheus" {
  count        = var.enable_monitoring ? 1 : 0
  name         = "prom/prometheus:v3.5.0"
  keep_locally = true
}

resource "docker_container" "prometheus" {
  count = var.enable_monitoring ? 1 : 0
  name  = "${local.name}-prometheus"
  image = docker_image.prometheus[0].image_id

  ports {
    internal = 9090
    external = 9090 + local.port_offset
  }

  networks_advanced {
    name = docker_network.reflex.name
  }

  # The scrape config is GENERATED from the app instances: add an instance, Prometheus follows.
  upload {
    file    = "/etc/prometheus/prometheus.yml"
    content = <<-EOT
      global:
        scrape_interval: 15s
      scrape_configs:
        - job_name: reflex
          static_configs:
            - targets: ${jsonencode([for m in module.app : "${m.name}:3000"])}
    EOT
  }
}
```

<!-- file: terraform/local-docker/outputs.tf -->
`terraform/local-docker/outputs.tf`:

```hcl
output "urls" {
  value = { for k, m in module.app : k => m.url }
}

output "prometheus_url" {
  value = var.enable_monitoring ? "http://localhost:${9090 + local.port_offset}" : null
}

output "redis_password" {
  value     = random_password.redis.result
  sensitive = true # hidden in plan/apply output; `terraform output -raw redis_password` still shows it
}
```

(`main.tf` above omits the `moved` blocks. Keep yours until you've applied them, then delete them.)

```bash
terraform fmt -recursive && terraform validate
terraform destroy
```

## ✅ Checkpoint

- You refactored a single resource into `for_each` and then into a module **with zero destroys**, using `moved`.
- You imported a resource someone created by hand, and released one without deleting it.
- You can say when to use `count` vs `for_each`, and workspaces vs directories.

## 🧪 Exercises

1. Add a `locals` map of environment sizes (`{ dev = 1, prod = 3 }`) and derive `instances` from
   `terraform.workspace` with a `for` expression instead of a variable.
2. Add a `lifecycle { precondition { ... } }` to the module's container that fails the plan when
   `var.host_port` collides with 9090 (Prometheus). Compare it with variable `validation`: when
   does each run, and what can each see?
3. Write a test: create `terraform/local-docker/tests/app.tftest.hcl` with a `run` block using
   `command = plan` and an `assert` that `output.urls` has one key per instance. Run `terraform test`.
