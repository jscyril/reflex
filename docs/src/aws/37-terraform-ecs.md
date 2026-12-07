# 37. Terraform: VPC, ECR and ECS as code

In chapter 36 you built ECS with ~25 CLI commands and tore it down with another 10. Now you'll
build the same thing, plus a proper VPC, with Terraform. You'll write **your own reusable module**,
use a **community module** from the registry, **import** what you created by hand, and **test** a
module without spending a cent.

> 💸 About $1/day while applied (ALB + one Fargate task), more with `enable_nat=true`. You can
> `terraform destroy` and re-apply any time: that's the point of having it in code.

## Before you start

1. Run chapter 36's **step 10 teardown** if your hand-built ECS service is still up (names would clash).
   That teardown intentionally left three things behind: the `reflex` **ECR repository**, the
   `reflexTaskExecutionRole` **IAM role** and the `/ecs/reflex` **log group**. You'll import those.
2. The S3 state bucket from chapter 35 must exist.

## The layout

```
terraform/
├── modules/
│   └── ecs-service/      reusable: "a container service behind an ALB". Knows nothing about Reflex.
│       ├── versions.tf
│       ├── variables.tf
│       ├── main.tf
│       ├── outputs.tf
│       └── tests/service.tftest.hcl
└── aws-ecs/              a ROOT module: has a backend, a provider config, real values
    ├── versions.tf  variables.tf  vpc.tf  ecr.tf  iam.tf  ecs.tf  outputs.tf
```

> 🔍 **Root modules vs child modules.** Child modules (`modules/`) are libraries: no provider
> config, no backend, and only *minimum* provider versions. Root modules are where you run
> `terraform`; each has its own state. In bigger setups you'd have `envs/dev/` and `envs/prod/`
> root modules calling the same child modules with different inputs and different state keys.

## Step 1: the module's interface

Create `terraform/modules/ecs-service/versions.tf`:

<!-- file: terraform/modules/ecs-service/versions.tf -->
```hcl
terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0" # modules set a MINIMUM; the root module pins the exact range
    }
  }
}
```

Create `terraform/modules/ecs-service/variables.tf`:

<!-- file: terraform/modules/ecs-service/variables.tf -->
```hcl
variable "name" {
  type        = string
  description = "Name for the service and everything it owns (ALB, target group, security groups)"
}

variable "cluster_id" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "alb_subnet_ids" {
  type        = list(string)
  description = "Public subnets for the load balancer (at least 2 AZs)"
}

variable "task_subnet_ids" {
  type = list(string)
}

variable "assign_public_ip" {
  type        = bool
  description = "true when tasks run in public subnets without a NAT gateway (lab setup)"
  default     = false
}

variable "execution_role_arn" {
  type = string
}

variable "container_definitions" {
  type        = string
  description = "JSON list of container definitions (use jsonencode)"
}

variable "container_name" {
  type        = string
  description = "Which container the load balancer sends traffic to"
}

variable "container_port" {
  type = number
}

variable "health_check_path" {
  type    = string
  default = "/"
}

variable "cpu" {
  type    = number
  default = 256
}

variable "memory" {
  type    = number
  default = 512
}

variable "desired_count" {
  type    = number
  default = 1
}

variable "autoscaling" {
  type = object({
    min        = number
    max        = number
    cpu_target = number
  })
  default = null # null = no autoscaling
}
```

> 🔍 **Designing inputs:** a good module has a small interface with sensible defaults and no
> Reflex-specific knowledge. `autoscaling` is an optional object (`null` = off), which is cleaner
> than four separate variables.

## Step 2: the module's resources

Everything from chapter 36 steps 3–5 and 9, as code. Create `terraform/modules/ecs-service/main.tf`:

<!-- file: terraform/modules/ecs-service/main.tf -->
```hcl
# ---------- Security groups: internet → ALB → tasks ----------
resource "aws_security_group" "alb" {
  name        = "${var.name}-alb"
  description = "${var.name} load balancer"
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  security_group_id = aws_security_group.alb.id
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "alb_to_tasks" {
  security_group_id            = aws_security_group.alb.id
  ip_protocol                  = "tcp"
  from_port                    = var.container_port
  to_port                      = var.container_port
  referenced_security_group_id = aws_security_group.task.id
}

resource "aws_security_group" "task" {
  name        = "${var.name}-task"
  description = "${var.name} tasks"
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "task_from_alb" {
  security_group_id            = aws_security_group.task.id
  ip_protocol                  = "tcp"
  from_port                    = var.container_port
  to_port                      = var.container_port
  referenced_security_group_id = aws_security_group.alb.id
}

resource "aws_vpc_security_group_egress_rule" "task_all" {
  security_group_id = aws_security_group.task.id
  ip_protocol       = "-1" # pull images, reach AWS APIs
  cidr_ipv4         = "0.0.0.0/0"
}

# ---------- Load balancer ----------
resource "aws_lb" "this" {
  name               = var.name
  load_balancer_type = "application"
  subnets            = var.alb_subnet_ids
  security_groups    = [aws_security_group.alb.id]
}

resource "aws_lb_target_group" "this" {
  name                 = var.name
  port                 = var.container_port
  protocol             = "HTTP"
  vpc_id               = var.vpc_id
  target_type          = "ip" # Fargate tasks register by IP
  deregistration_delay = 15

  health_check {
    path                = var.health_check_path
    interval            = 10
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.this.arn
  }
}

# ---------- Task definition and service ----------
resource "aws_ecs_task_definition" "this" {
  family                   = var.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.cpu
  memory                   = var.memory
  execution_role_arn       = var.execution_role_arn
  container_definitions    = var.container_definitions

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }
}

resource "aws_ecs_service" "this" {
  name                              = var.name
  cluster                           = var.cluster_id
  task_definition                   = aws_ecs_task_definition.this.arn
  desired_count                     = var.desired_count
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 30

  network_configuration {
    subnets          = var.task_subnet_ids
    security_groups  = [aws_security_group.task.id]
    assign_public_ip = var.assign_public_ip
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.this.arn
    container_name   = var.container_name
    container_port   = var.container_port
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # Terraform owns the infrastructure; CI owns deploys (ch. 39 registers new task definition
  # revisions) and the autoscaler owns desired_count. Without this, every `terraform apply`
  # would roll the service back to Terraform's revision and count.
  lifecycle {
    ignore_changes = [task_definition, desired_count]
  }

  depends_on = [aws_lb_listener.http] # the target group must be attached to an ALB first
}

# ---------- Optional autoscaling ----------
resource "aws_appautoscaling_target" "this" {
  count              = var.autoscaling == null ? 0 : 1
  service_namespace  = "ecs"
  resource_id        = "service/${split("/", var.cluster_id)[1]}/${aws_ecs_service.this.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.autoscaling.min
  max_capacity       = var.autoscaling.max
}

resource "aws_appautoscaling_policy" "cpu" {
  count              = var.autoscaling == null ? 0 : 1
  name               = "${var.name}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.this[0].service_namespace
  resource_id        = aws_appautoscaling_target.this[0].resource_id
  scalable_dimension = aws_appautoscaling_target.this[0].scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value = var.autoscaling.cpu_target
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}
```

Things to notice, each one a real-world pattern:

- **Security group rules as separate resources** (`aws_vpc_security_group_ingress_rule`). The ALB
  and task groups reference *each other*. Inline rules would create a dependency cycle.
- **`lifecycle.ignore_changes`** on the service draws the line between infrastructure (Terraform)
  and deployments (CI). Read the comment twice.
- **`count` on autoscaling**, driven by whether the optional object is `null`.

Create `terraform/modules/ecs-service/outputs.tf`:

<!-- file: terraform/modules/ecs-service/outputs.tf -->
```hcl
output "url" {
  value = "http://${aws_lb.this.dns_name}"
}

output "service_name" {
  value = aws_ecs_service.this.name
}

output "task_security_group_id" {
  description = "Allow this SG in other security groups (e.g. ElastiCache) to let the tasks in"
  value       = aws_security_group.task.id
}
```

## Step 3: test the module for free

`terraform test` can run against a **mock provider**: Terraform fakes every AWS resource, so you
test your module's logic (conditionals, naming, wiring) in seconds, offline, with no credentials.

Create `terraform/modules/ecs-service/tests/service.tftest.hcl`:

<!-- file: terraform/modules/ecs-service/tests/service.tftest.hcl -->
```hcl
# Runs against a MOCK AWS provider: no credentials, no cost, ~2 seconds.
mock_provider "aws" {
  # Mocks return random strings; resources that validate ARN formats need realistic ones.
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/test/abc", dns_name = "test-123.elb.amazonaws.com" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/test/abc" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:us-east-1:123456789012:task-definition/test:1" }
  }
}

variables {
  name                  = "test"
  cluster_id            = "arn:aws:ecs:us-east-1:123456789012:cluster/test"
  vpc_id                = "vpc-123"
  alb_subnet_ids        = ["subnet-a", "subnet-b"]
  task_subnet_ids       = ["subnet-a", "subnet-b"]
  execution_role_arn    = "arn:aws:iam::123456789012:role/test"
  container_definitions = "[]"
  container_name        = "app"
  container_port        = 3000
}

run "no_autoscaling_by_default" {
  command = apply

  assert {
    condition     = length(aws_appautoscaling_target.this) == 0
    error_message = "autoscaling should be off unless requested"
  }
  assert {
    condition     = output.url == "http://test-123.elb.amazonaws.com"
    error_message = "url should come from the ALB DNS name"
  }
}

run "autoscaling_when_requested" {
  command = apply

  variables {
    autoscaling = { min = 1, max = 4, cpu_target = 60 }
  }

  assert {
    condition     = aws_appautoscaling_target.this[0].resource_id == "service/test/test"
    error_message = "resource_id must be service/<cluster name>/<service name>"
  }
  assert {
    condition     = aws_appautoscaling_target.this[0].max_capacity == 4
    error_message = "max capacity not passed through"
  }
}
```

```bash
cd terraform/modules/ecs-service
terraform init
terraform test        # 2 passed
cd ../../..
```

Break something on purpose (e.g. change `"service/${split("/", var.cluster_id)[1]}/..."` to use
`[0]`) and watch the test catch it before AWS ever would.

## Step 4: the root module

Create `terraform/aws-ecs/versions.tf` (put your account ID in the bucket name and your region in `region`;
backend blocks can't use variables):

<!-- file: terraform/aws-ecs/versions.tf -->
```hcl
terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  backend "s3" {
    bucket       = "reflex-tfstate-<ACCOUNT_ID>" # the bucket from ch. 35
    key          = "aws-ecs/terraform.tfstate"   # a different key = a separate state
    region       = "us-east-1"
    use_lockfile = true
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = {
      project    = "reflex"
      managed-by = "terraform"
    }
  }
}
```

Create `terraform/aws-ecs/variables.tf`:

<!-- file: terraform/aws-ecs/variables.tf -->
```hcl
variable "region" {
  type    = string
  default = "us-east-1"
}

variable "image_tag" {
  type        = string
  description = "Initial image tag. Later deploys come from CI (ch. 39)."
}

variable "enable_nat" {
  type        = bool
  description = "true = tasks in private subnets behind a NAT gateway (~$1/day extra). false = public subnets with public IPs."
  default     = false
}

variable "vpc_cidr" {
  type    = string
  default = "10.20.0.0/16"
}
```

## Step 5: the network, from a registry module

Create `terraform/aws-ecs/vpc.tf`:

<!-- file: terraform/aws-ecs/vpc.tf -->
```hcl
data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  azs = slice(data.aws_availability_zones.available.names, 0, 2)
}

# A community module from the Terraform Registry: ~1000 lines of tested VPC code
# (subnets, route tables, internet gateway, NAT) behind a dozen inputs.
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 6.0"

  name = "reflex"
  cidr = var.vpc_cidr
  azs  = local.azs

  # 10.20.0.0/24, 10.20.1.0/24 public; 10.20.10.0/24, 10.20.11.0/24 private
  public_subnets  = [for i, _ in local.azs : cidrsubnet(var.vpc_cidr, 8, i)]
  private_subnets = [for i, _ in local.azs : cidrsubnet(var.vpc_cidr, 8, i + 10)]

  enable_nat_gateway = var.enable_nat
  single_nat_gateway = true
}
```

> 🔍 **Registry modules** save weeks of work, but you're running someone else's code: pin the
> `version`, read the module's inputs/outputs on registry.terraform.io, and read the plan.
> `terraform-aws-modules` is the de facto standard set for AWS. Expect to see it at work.

Try the subnet math in `terraform console` from inside `terraform/aws-ecs` once you've run init:
`cidrsubnet("10.20.0.0/16", 8, 10)`.

## Step 6: adopt the hand-made resources with `import`

Create `terraform/aws-ecs/ecr.tf`:

<!-- file: terraform/aws-ecs/ecr.tf -->
```hcl
# These already exist (created by hand in ch. 33). `import` adopts them instead of failing
# with "RepositoryAlreadyExistsException". Delete the import blocks once applied.
import {
  to = aws_ecr_repository.reflex
  id = "reflex"
}

import {
  to = aws_ecr_lifecycle_policy.reflex
  id = "reflex"
}

resource "aws_ecr_repository" "reflex" {
  name                 = "reflex"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "reflex" {
  repository = aws_ecr_repository.reflex.name
  policy     = file("${path.module}/../../aws/ecr/lifecycle-policy.json")
}
```

Create `terraform/aws-ecs/iam.tf`:

<!-- file: terraform/aws-ecs/iam.tf -->
```hcl
# The execution role and log group from ch. 36 survived its teardown: adopt them too.
import {
  to = aws_iam_role.task_execution
  id = "reflexTaskExecutionRole"
}

import {
  to = aws_iam_role_policy_attachment.task_execution
  id = "reflexTaskExecutionRole/arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

import {
  to = aws_cloudwatch_log_group.reflex
  id = "/ecs/reflex"
}

data "aws_iam_policy_document" "ecs_tasks_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "task_execution" {
  name               = "reflexTaskExecutionRole"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

resource "aws_iam_role_policy_attachment" "task_execution" {
  role       = aws_iam_role.task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_cloudwatch_log_group" "reflex" {
  name              = "/ecs/reflex"
  retention_in_days = 7
}
```

> If you deleted any of these, delete the matching `import` block and Terraform simply creates it.
> Import IDs differ per resource type. Each resource's docs page on registry.terraform.io has an
> **Import** section at the bottom.

## Step 7: the cluster and the service

Create `terraform/aws-ecs/ecs.tf`:

<!-- file: terraform/aws-ecs/ecs.tf -->
```hcl
resource "aws_ecs_cluster" "reflex" {
  name = "reflex"
}

locals {
  log_options = {
    "awslogs-group"  = aws_cloudwatch_log_group.reflex.name
    "awslogs-region" = var.region
  }
}

module "reflex" {
  source = "../modules/ecs-service"

  name               = "reflex"
  cluster_id         = aws_ecs_cluster.reflex.id
  vpc_id             = module.vpc.vpc_id
  alb_subnet_ids     = module.vpc.public_subnets
  task_subnet_ids    = var.enable_nat ? module.vpc.private_subnets : module.vpc.public_subnets
  assign_public_ip   = !var.enable_nat
  execution_role_arn = aws_iam_role.task_execution.arn
  container_name     = "app"
  container_port     = 3000
  health_check_path  = "/ready"

  # Same containers as aws/ecs/task-definition.json (ch. 36), but generated: no placeholders to sed.
  container_definitions = jsonencode([
    {
      name         = "app"
      image        = "${aws_ecr_repository.reflex.repository_url}:${var.image_tag}"
      essential    = true
      portMappings = [{ containerPort = 3000, protocol = "tcp" }]
      environment  = [{ name = "REDIS_URL", value = "redis://localhost:6379" }]
      dependsOn    = [{ containerName = "redis", condition = "HEALTHY" }]
      healthCheck = {
        command     = ["CMD-SHELL", "wget -qO- http://localhost:3000/health || exit 1"]
        interval    = 15
        timeout     = 3
        retries     = 3
        startPeriod = 10
      }
      logConfiguration = {
        logDriver = "awslogs"
        options   = merge(local.log_options, { "awslogs-stream-prefix" = "app" })
      }
    },
    {
      name      = "redis"
      image     = "public.ecr.aws/docker/library/redis:7-alpine"
      essential = true
      healthCheck = {
        command  = ["CMD-SHELL", "redis-cli ping | grep -q PONG"]
        interval = 5
        timeout  = 3
        retries  = 5
      }
      logConfiguration = {
        logDriver = "awslogs"
        options   = merge(local.log_options, { "awslogs-stream-prefix" = "redis" })
      }
    },
  ])
}
```

Create `terraform/aws-ecs/outputs.tf`:

<!-- file: terraform/aws-ecs/outputs.tf -->
```hcl
output "url" {
  value = module.reflex.url
}

output "ecr_repository_url" {
  value = aws_ecr_repository.reflex.repository_url
}

output "vpc_id" {
  value = module.vpc.vpc_id
}
```

## Step 8: plan, read, apply

```bash
cd terraform/aws-ecs
terraform init                       # configures the S3 backend, downloads the VPC module and provider
terraform plan -var image_tag=$SHA   # $SHA = a tag that exists in ECR (ch. 33)
```

Read the plan carefully:
- `will be imported` for the ECR repo, lifecycle policy, IAM role, attachment and log group. Is any
  of them *also* `~ update in-place`? That's the difference between your code and what's really there
  (e.g. retention). Decide whether code or reality is right.
- `+ create` for the VPC (~10 resources inside `module.vpc`), the cluster and everything in `module.reflex`.
- **No** `-` or `-/+`. If you see one, stop and find out why.

```bash
terraform apply -var image_tag=$SHA
curl -s $(terraform output -raw url)/health      # may take a minute for targets to turn healthy
```

Then delete the `import` blocks from `ecr.tf` and `iam.tf` (they've done their job) and confirm
`terraform plan -var image_tag=$SHA` says **No changes**.

## Step 9: explore

```bash
terraform state list | grep -c .            # how many real objects you just created
terraform state list | grep module.reflex
terraform state show module.reflex.aws_ecs_service.this
aws ecs describe-services --cluster reflex --services reflex --query 'services[0].taskDefinition'
```

Now prove the `ignore_changes` boundary:

```bash
terraform plan -var image_tag=some-other-tag
```

The task definition gets a new revision (`-/+`; task definitions are immutable), but the
**service** shows no change, because it ignores `task_definition`. Terraform-driven tag changes
don't deploy; chapter 39's pipeline does. If you'd rather deploy *with* Terraform, remove
`task_definition` from `ignore_changes`. Both models exist in the wild. Pick one, never both.

## Step 10: a bigger change: private subnets + NAT

```bash
terraform plan -var image_tag=$SHA -var enable_nat=true
```

Read it: a NAT gateway, an Elastic IP, route changes, and the service's network configuration
switching to private subnets with no public IP. That's the production-shaped network. Apply it
if you want to see it work (+~$1/day), then apply again with `enable_nat=false`.

## Step 11: destroy (and the ECR trap)

```bash
terraform destroy -var image_tag=$SHA
```

It fails on the ECR repository: `RepositoryNotEmptyException`. Good: Terraform refuses to delete
images unless you set `force_delete = true`. Decide what you want:

- **Keep the repo and its images** (recommended: chapter 39 pushes to it). Stop managing it,
  then destroy the rest:
  ```bash
  terraform state rm aws_ecr_repository.reflex aws_ecr_lifecycle_policy.reflex
  terraform destroy -var image_tag=$SHA
  ```
  (Next time you apply, add the `import` blocks back.)
- **Delete everything:** add `force_delete = true` to the repository, apply, then destroy.

If you're going straight on to chapter 39 with `DEPLOY_ECS=true`, leave the stack up instead.

## ✅ Checkpoint

- `terraform test` passes for your module with no AWS credentials.
- One `terraform apply` builds a VPC, adopts your hand-made resources and serves the game behind an ALB.
- You can explain what `ignore_changes = [task_definition, desired_count]` protects.

## 🧪 Exercises

1. **Environments:** create `terraform/envs/dev/` and `terraform/envs/prod/` root modules that both
   call a shared module wrapping everything in `aws-ecs/`, with different state keys, VPC CIDRs and
   `desired_count`. That's how most real repos are laid out.
2. **ElastiCache in Terraform:** add an `aws_elasticache_subnet_group` and an `aws_elasticache_cluster`
   (`cache.t4g.micro`) in the private subnets, allow 6379 from `module.reflex.task_security_group_id`,
   drop the Redis sidecar and turn on `autoscaling`. One shared leaderboard across tasks.
3. **EKS in Terraform:** read the `terraform-aws-modules/eks/aws` module docs and write a root module
   equivalent to chapter 38's `cluster.yaml`. Plan it, compare with what eksctl created, and only apply
   if you'll destroy it the same day.
4. **Linting:** run `tflint --init && tflint --recursive` and `trivy config terraform/`. Fix or
   consciously ignore each finding (e.g. "ALB without HTTPS", "no access logs").
