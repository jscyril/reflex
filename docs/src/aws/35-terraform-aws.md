# 35. Terraform on AWS: EC2 and remote state

You know the language from chapters 29–31. Now the same loop against real cloud resources:
you'll rebuild chapter 34's EC2 setup as code, then move state into S3 the way teams do.
Chapter 37 goes further (VPC, ECR, ECS and your own modules) and chapter 40 runs it all from CI.

## Step 1: provider and versions

Create `terraform/ec2/versions.tf`:

<!-- file: terraform/ec2/versions.tf -->
```hcl
terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0" # allow 6.x, never jump to 7.0 by surprise
    }
  }
}

provider "aws" {
  region = var.region
  default_tags { # added to every resource: find and clean up everything by tag later
    tags = {
      project    = "reflex"
      managed-by = "terraform"
    }
  }
}
```

## Step 2: inputs

Create `terraform/ec2/variables.tf`:

<!-- file: terraform/ec2/variables.tf -->
```hcl
variable "region" {
  type    = string
  default = "us-east-1"
}

variable "image_tag" {
  type        = string
  description = "Tag of the reflex image in ECR to run"
}

variable "instance_type" {
  type    = string
  default = "t3.micro"
}
```

## Step 3: resources

Create `terraform/ec2/main.tf`:

<!-- file: terraform/ec2/main.tf -->
```hcl
# --- Data sources: READ existing things, create nothing ---
data "aws_vpc" "default" {
  default = true
}

data "aws_ssm_parameter" "al2023" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

# --- IAM: role + instance profile ---
data "aws_iam_policy_document" "ec2_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ec2" {
  name               = "reflex-tf-ec2"
  assume_role_policy = data.aws_iam_policy_document.ec2_trust.json
}

resource "aws_iam_role_policy_attachment" "ecr_read" {
  role       = aws_iam_role.ec2.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly"
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.ec2.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "ec2" {
  name = "reflex-tf-ec2"
  role = aws_iam_role.ec2.name
}

# --- Network: security group allowing HTTP only (use SSM for shell access) ---
resource "aws_security_group" "web" {
  name        = "reflex-tf-web"
  description = "Reflex HTTP"
  vpc_id      = data.aws_vpc.default.id
}

resource "aws_vpc_security_group_ingress_rule" "http" {
  security_group_id = aws_security_group.web.id
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.web.id
  ip_protocol       = "-1" # all protocols: needed to reach ECR, package repos...
  cidr_ipv4         = "0.0.0.0/0"
}

# --- The instance ---
resource "aws_instance" "app" {
  ami                    = data.aws_ssm_parameter.al2023.value
  instance_type          = var.instance_type
  iam_instance_profile   = aws_iam_instance_profile.ec2.name
  vpc_security_group_ids = [aws_security_group.web.id]

  # Same script as chapter 34; templatefile fills in ${image_tag}.
  user_data                   = templatefile("${path.module}/../../aws/ec2/user-data.sh.tftpl", { image_tag = var.image_tag })
  user_data_replace_on_change = true # new image tag → replace the instance (immutable infrastructure)

  metadata_options {
    http_tokens = "required" # IMDSv2 only
  }

  tags = {
    Name = "reflex-tf"
  }
}
```

> 🔍 **References create the dependency graph.** `aws_iam_role.ec2.name` inside another resource
> tells Terraform "create the role first". You never write the order yourself.

## Step 4: outputs

Create `terraform/ec2/outputs.tf`:

<!-- file: terraform/ec2/outputs.tf -->
```hcl
output "url" {
  value = "http://${aws_instance.app.public_ip}"
}

output "instance_id" {
  value = aws_instance.app.id
}
```

## Step 5: run it

```bash
cd terraform/ec2
terraform init                 # downloads the AWS provider, creates .terraform/ and the lock file
terraform fmt                  # canonical formatting (CI runs `terraform fmt -check`)
terraform validate
terraform plan -var image_tag=$SHA -var region=$AWS_REGION        # READ this: + create, ~ update, - destroy
terraform apply -var image_tag=$SHA -var region=$AWS_REGION       # type "yes"
terraform output url
```

Wait a minute, open the URL. Then:

```bash
aws ssm start-session --target $(terraform output -raw instance_id)
```

## Step 6: change something, read the plan

```bash
terraform plan -var image_tag=$SHA -var region=$AWS_REGION -var instance_type=t3.small
```

Note `~ update in-place` for the instance type (an EC2 stop/start) vs. `-/+ replace` when you
change the image tag. **Knowing which changes destroy resources is the most important plan-reading
skill.** Don't apply this one.

## Step 7: state

```bash
ls                       # terraform.tfstate: Terraform's record of what it created
terraform state list
terraform state show aws_instance.app
```

State maps your code to real resource IDs. Lose it and Terraform forgets it owns anything. It
also contains secrets in plain text. **Never commit it** (it's in `.gitignore`).

## Step 8: drift

In the console, add a tag `owner=me` to the instance by hand. Then:

```bash
terraform plan -var image_tag=$SHA -var region=$AWS_REGION    # wants to remove your manual tag
```

Terraform enforces the code. Manual changes are **drift** and get reverted on the next apply.

## Step 9: remote state (how teams do it)

Local state doesn't work for a team or CI. Store it in S3 with locking:

```bash
BUCKET=reflex-tfstate-$ACCOUNT_ID
aws s3api create-bucket --bucket $BUCKET --region $AWS_REGION \
  $( [ "$AWS_REGION" != us-east-1 ] && echo --create-bucket-configuration LocationConstraint=$AWS_REGION )
aws s3api put-bucket-versioning --bucket $BUCKET --versioning-configuration Status=Enabled
aws s3api put-public-access-block --bucket $BUCKET \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
```

Add to the `terraform { }` block in `versions.tf` (replace the bucket name, since backend blocks can't use variables):

```hcl
  backend "s3" {
    bucket       = "reflex-tfstate-<ACCOUNT_ID>"
    key          = "ec2/terraform.tfstate"
    region       = "us-east-1"
    use_lockfile = true # S3-native locking (Terraform 1.10+); older setups used a DynamoDB table
  }
```

```bash
terraform init -migrate-state     # copies local state to S3
aws s3 ls s3://$BUCKET/ec2/
```

## Step 10: destroy

```bash
terraform destroy -var image_tag=$SHA -var region=$AWS_REGION
cd ../..
```

Keep the state bucket (pennies), or delete it in chapter 41.

## ✅ Checkpoint

`terraform apply` builds the whole EC2 setup from nothing, `terraform destroy` removes all of
it, and your state lives in S3.

## 🧪 Exercises

1. Turn the security group + instance into a **module** (`terraform/modules/web-instance`) with
   inputs and outputs, and call it twice with `for_each` to create two instances.
2. Run `trivy config terraform/` or `checkov -d terraform/` and fix what they flag.
