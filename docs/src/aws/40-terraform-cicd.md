# 40. Terraform in CI/CD

Running `terraform apply` from your laptop doesn't scale past one person: whose state is
current, who reviewed the change, what credentials were used? The standard team workflow:

```
PR opened ──► static checks (fmt, validate, test, lint, security scan)
          └─► terraform plan (read-only role) ──► plan shown on the PR ──► human reviews code AND plan
merge ──────► terraform apply (write role, behind a manual approval) ──► infrastructure changes
weekly ─────► terraform plan on main ──► changes found? = DRIFT ──► alert
```

Same OIDC trick as chapter 39: no AWS keys in GitHub. This time there are **two roles**: a
read-only one anybody's PR can use, and a write one only the protected `infra` environment can use.

## Step 1: the plan role (read-only)

Create `aws/iam/trust-github-tf-plan.json` (replace `GH_USER`):

<!-- file: aws/iam/trust-github-tf-plan.json -->
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Federated": "arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com" },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
        "StringLike": {
          "token.actions.githubusercontent.com:sub": [
            "repo:GH_USER/reflex:pull_request",
            "repo:GH_USER/reflex:ref:refs/heads/main"
          ]
        }
      }
    }
  ]
}
```

`StringLike` with a list allows PRs **and** the scheduled drift check (which runs on `main`).

Plans need to read the state file. Create `aws/iam/tf-state-read-policy.json`:

<!-- file: aws/iam/tf-state-read-policy.json -->
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListStateBucket",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::reflex-tfstate-ACCOUNT_ID"
    },
    {
      "Sid": "ReadState",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::reflex-tfstate-ACCOUNT_ID/*"
    }
  ]
}
```

```bash
GH_USER=<your-github-username>
sed -i "s/ACCOUNT_ID/$ACCOUNT_ID/g; s/GH_USER/$GH_USER/g" aws/iam/trust-github-tf-plan.json aws/iam/tf-state-read-policy.json
aws iam create-role --role-name reflex-tf-plan --assume-role-policy-document file://aws/iam/trust-github-tf-plan.json
aws iam attach-role-policy --role-name reflex-tf-plan --policy-arn arn:aws:iam::aws:policy/ReadOnlyAccess
aws iam put-role-policy --role-name reflex-tf-plan --policy-name tf-state-read \
  --policy-document file://aws/iam/tf-state-read-policy.json
```

> ⚠️ **PRs from forks** don't get OIDC tokens (`id-token: write` is withheld), so strangers can't
> run plans in your account. Never "fix" that by switching to `pull_request_target`: it runs
> the PR's code with your secrets and roles. That's a well-known way repos get compromised.

## Step 2: the apply role (write)

Create `aws/iam/trust-github-tf-apply.json`:

<!-- file: aws/iam/trust-github-tf-apply.json -->
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Federated": "arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com" },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:GH_USER/reflex:environment:infra"
        }
      }
    }
  ]
}
```

```bash
sed -i "s/ACCOUNT_ID/$ACCOUNT_ID/g; s/GH_USER/$GH_USER/g" aws/iam/trust-github-tf-apply.json
aws iam create-role --role-name reflex-tf-apply --assume-role-policy-document file://aws/iam/trust-github-tf-apply.json
aws iam attach-role-policy --role-name reflex-tf-apply --policy-arn arn:aws:iam::aws:policy/AdministratorAccess
```

> 🔍 **Admin for the apply role?** Terraform that creates IAM roles, VPCs and clusters needs very
> broad permissions, so many teams do give the apply role admin in a *dedicated account* and protect
> it with branch protection + required reviewers + the narrow trust policy. Tighter options:
> a permissions boundary on every role it creates, or per-stack roles with scoped policies. See exercise 2.

## Step 3: GitHub settings

1. **Settings → Environments → New environment** `infra`, ✅ *Required reviewers*: you.
2. **Settings → Secrets and variables → Actions → Variables**:

| Variable | Value |
|---|---|
| `TF_PLAN_ROLE_ARN` | `arn:aws:iam::<ACCOUNT_ID>:role/reflex-tf-plan` |
| `TF_APPLY_ROLE_ARN` | `arn:aws:iam::<ACCOUNT_ID>:role/reflex-tf-apply` |
| `TF_IMAGE_TAG` | the `image_tag` you applied in chapter 37 (only used to render the initial task definition) |
| `AWS_REGION` | already set in chapter 39 |

3. Make sure `terraform/aws-ecs/versions.tf` has your real bucket name and region in the `backend` block (CI uses the same file).

## Step 4: the workflow

Create `.github/workflows/terraform.yml`:

<!-- file: .github/workflows/terraform.yml -->
```yaml
name: terraform

on:
  pull_request:
    paths: ["terraform/**", ".github/workflows/terraform.yml"]
  push:
    branches: [main]
    paths: ["terraform/**", ".github/workflows/terraform.yml"]
  schedule:
    - cron: "0 6 * * 1" # Mondays 06:00 UTC: drift detection
  workflow_dispatch:

permissions:
  contents: read

env:
  TF_IN_AUTOMATION: "true" # slightly less chatty output, no "run terraform apply now" hints
  TF_VAR_region: ${{ vars.AWS_REGION }}
  TF_VAR_image_tag: ${{ vars.TF_IMAGE_TAG }}
  WORKDIR: terraform/aws-ecs

jobs:
  # Fast checks that need no cloud access. Run on every PR.
  static:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: hashicorp/setup-terraform@v3
        with:
          terraform_version: "~1.15" # match `terraform version` on your machine
      - name: Format
        run: terraform fmt -check -recursive terraform
      - name: Validate every root module
        run: |
          for dir in terraform/local-docker terraform/k8s-kind terraform/ec2 terraform/aws-ecs; do
            echo "::group::$dir"
            terraform -chdir="$dir" init -backend=false -input=false
            terraform -chdir="$dir" validate
            echo "::endgroup::"
          done
      - name: Module tests (mock provider, no AWS)
        run: |
          terraform -chdir=terraform/modules/ecs-service init -input=false
          terraform -chdir=terraform/modules/ecs-service test
      - uses: terraform-linters/setup-tflint@v4
      - name: tflint
        working-directory: terraform
        run: tflint --init && tflint --recursive
      - name: Security scan of the Terraform code
        run: |
          docker run --rm -v "$PWD:/src" aquasec/trivy:latest config --exit-code 0 \
            --severity HIGH,CRITICAL /src/terraform

  plan:
    needs: static
    if: github.event_name != 'push' && vars.TF_PLAN_ROLE_ARN != ''
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v4
      - uses: hashicorp/setup-terraform@v3
        with:
          terraform_version: "~1.15"
          terraform_wrapper: false # we want raw exit codes
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ vars.TF_PLAN_ROLE_ARN }}
          aws-region: ${{ vars.AWS_REGION }}
      - run: terraform -chdir="$WORKDIR" init -input=false
      - name: Plan
        id: plan
        # -detailed-exitcode: 0 = no changes, 1 = error, 2 = changes present
        run: |
          set +e
          # -lock=false: PR plans don't block each other or a running apply, and need only read access to state
          terraform -chdir="$WORKDIR" plan -input=false -lock=false -detailed-exitcode -out=tfplan
          code=$?
          echo "exitcode=$code" >> "$GITHUB_OUTPUT"
          [ $code -eq 1 ] && exit 1 || exit 0
      - name: Put the plan in the job summary
        run: |
          {
            echo "## Terraform plan for \`$WORKDIR\`"
            echo '```'
            terraform -chdir="$WORKDIR" show -no-color tfplan | tail -n 200
            echo '```'
          } >> "$GITHUB_STEP_SUMMARY"
      - name: Fail the scheduled run if reality drifted from the code
        if: github.event_name == 'schedule' && steps.plan.outputs.exitcode == '2'
        run: |
          echo "::error::Drift detected: real infrastructure differs from main. See the plan in the summary."
          exit 1

  apply:
    needs: static
    if: github.event_name == 'push' && vars.TF_APPLY_ROLE_ARN != ''
    runs-on: ubuntu-latest
    environment: infra # required reviewers on this environment = a human approves every apply
    concurrency:
      group: terraform-apply # never two applies at once (the state lock would also stop it)
      cancel-in-progress: false
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v4
      - uses: hashicorp/setup-terraform@v3
        with:
          terraform_version: "~1.15"
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ vars.TF_APPLY_ROLE_ARN }}
          aws-region: ${{ vars.AWS_REGION }}
      - run: terraform -chdir="$WORKDIR" init -input=false
      - run: terraform -chdir="$WORKDIR" apply -input=false -auto-approve
```

Walk through it:

- **`Validate every root module`** lists the directories from chapters 29, 31, 35 and 37. Remove any you skipped.
- **`paths:`** limits runs to Terraform changes. App-only PRs don't trigger it.
- **`static`** needs no cloud access at all. It's the cheap, fast gate (and includes your module's mock tests from ch. 37).
- **`plan`** uses `-detailed-exitcode` so the scheduled run can tell "no changes" (0) from "drift" (2).
  `terraform_wrapper: false` stops the setup action from swallowing that exit code.
- **`apply`** only runs on `push` to `main` (i.e. after a merge), waits for your approval on
  the `infra` environment, and `concurrency` ensures applies never overlap.

> 🔍 **Why does apply re-plan instead of applying the PR's saved plan?** Between the PR plan and
> the merge, `main` or the real infrastructure may have changed, and saved plans become *stale*
> and are rejected. Tools like **Atlantis**, **HCP Terraform**, **Spacelift** and **env0** solve this
> by applying from the PR itself while holding a lock. Worth knowing the names.

## Step 5: run the whole loop

```bash
git switch -c tf-log-retention
sed -i 's/retention_in_days = 7/retention_in_days = 14/' terraform/aws-ecs/iam.tf
git commit -am "infra: keep ECS logs for 14 days" && git push -u origin tf-log-retention
gh pr create --fill
gh pr checks --watch
```

Open the PR → **Checks → terraform / plan → Summary**: the plan shows exactly one `~ update
in-place` on the log group. That's what a reviewer approves. Then:

```bash
gh pr merge --squash --delete-branch
gh run watch          # approve the "infra" deployment when it asks
aws logs describe-log-groups --log-group-name-prefix /ecs/reflex --query 'logGroups[0].retentionInDays'   # 14
```

## Step 6: catch drift

Change something by hand in the console, e.g. set the log group retention back to 7 days. Then
**Actions → terraform → Run workflow**: the plan job's summary shows the change. (Only the Monday
*scheduled* run turns drift into a failure; that's the alert.) The same check locally:

```bash
terraform -chdir=terraform/aws-ecs plan -detailed-exitcode; echo "exit code: $?"   # 2 = drift
```

Then decide: is the code right (apply to revert the manual change) or reality (update the code)?

## Step 7: break the gates on purpose

On a branch, one at a time:
1. Mis-indent a `.tf` file → `static / Format` fails. Fix with `terraform fmt -recursive`.
2. Reference an undefined variable → `validate` fails.
3. Change the module so `resource_id` is wrong → `Module tests` fail.
4. Open a security group to `0.0.0.0/0` on port 22 → read the Trivy findings in the log.

## ✅ Checkpoint

- Every infrastructure change goes PR → reviewed plan → merge → approved apply.
- GitHub stores no AWS keys, PRs can only *read* the account, and only the `infra` environment can write.
- You can detect drift with `-detailed-exitcode`.

## 🧪 Exercises

1. **Plan as a PR comment:** use `actions/github-script` (or `gh pr comment --body-file`) to post the plan
   output on the PR, updating the same comment on every push (`pull-requests: write` permission needed).
2. **Least-privilege apply:** replace `AdministratorAccess` with a policy covering only the services in
   `terraform/aws-ecs` (EC2/VPC, ELB, ECS, ECR, Logs, IAM limited to `reflex*` roles + `iam:PassRole`). Use
   **IAM Access Analyzer → Generate policy** from the role's CloudTrail activity to get a starting point.
3. **Matrix over stacks:** run plan/apply for several root modules (`aws-ecs`, `ec2`, `envs/*`) with a
   `strategy.matrix` and per-directory concurrency groups.
4. **Cost in review:** add `infracost` to the plan job so each PR shows "+$32/month".
