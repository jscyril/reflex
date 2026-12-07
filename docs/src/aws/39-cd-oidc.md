# 39. CD to AWS with GitHub OIDC

Goal: merge to `main` → CI passes → image pushed to ECR → deployed to ECS and/or EKS, with
**no AWS access keys stored in GitHub at all**.

## How OIDC federation works

```
GitHub Actions job ──(1) "give me an OIDC token"──► GitHub's OIDC provider
                   ◄──(2) signed JWT: repo, branch, environment...
                   ──(3) AssumeRoleWithWebIdentity(JWT)──► AWS STS
                                                  checks: issuer trusted? claims match the role's trust policy?
                   ◄──(4) temporary credentials (1 hour)
```

Nothing long-lived to leak or rotate. The role's **trust policy** decides exactly which repo, branch
or environment may assume it.

## Step 1: trust GitHub as an identity provider (once per account)

```bash
aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com
```

## Step 2: the deploy role's trust policy

Create `aws/iam/trust-github-oidc.json` (replace `GH_USER` with your GitHub username):

<!-- file: aws/iam/trust-github-oidc.json -->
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
          "token.actions.githubusercontent.com:sub": "repo:GH_USER/reflex:environment:production"
        }
      }
    }
  ]
}
```

> ⚠️ **The `sub` claim is the security boundary.** Our job uses `environment: production`, so the
> token's subject is `repo:<owner>/<repo>:environment:production`. Without an environment it would be
> `repo:<owner>/<repo>:ref:refs/heads/main`. Get this wrong and either nothing works, or (with a
> wildcard like `repo:*`) **any GitHub repo in the world can assume your role.** Never wildcard the owner.

## Step 3: the deploy role's permissions

Create `aws/iam/github-deploy-policy.json`:

<!-- file: aws/iam/github-deploy-policy.json -->
```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "EcrAuth", "Effect": "Allow", "Action": "ecr:GetAuthorizationToken", "Resource": "*" },
    {
      "Sid": "EcrPush",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload", "ecr:PutImage", "ecr:BatchGetImage"
      ],
      "Resource": "arn:aws:ecr:*:ACCOUNT_ID:repository/reflex"
    },
    {
      "Sid": "EcsDeploy",
      "Effect": "Allow",
      "Action": ["ecs:RegisterTaskDefinition", "ecs:DescribeTaskDefinition", "ecs:DescribeServices", "ecs:UpdateService"],
      "Resource": "*"
    },
    {
      "Sid": "PassTaskExecutionRole",
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::ACCOUNT_ID:role/reflexTaskExecutionRole",
      "Condition": { "StringEquals": { "iam:PassedToService": "ecs-tasks.amazonaws.com" } }
    },
    { "Sid": "EksDescribe", "Effect": "Allow", "Action": "eks:DescribeCluster", "Resource": "arn:aws:eks:*:ACCOUNT_ID:cluster/reflex" }
  ]
}
```

> 🔍 **`iam:PassRole`** is how AWS stops privilege escalation: registering a task definition that
> uses a role means "handing" that role to ECS. Without PassRole scoped to that one role, a deploy
> role could hand an admin role to a container it controls.

```bash
GH_USER=<your-github-username>
sed -i "s/ACCOUNT_ID/$ACCOUNT_ID/g; s/GH_USER/$GH_USER/g" aws/iam/trust-github-oidc.json
sed -i "s/ACCOUNT_ID/$ACCOUNT_ID/g" aws/iam/github-deploy-policy.json
aws iam create-role --role-name reflex-github-deploy --assume-role-policy-document file://aws/iam/trust-github-oidc.json
aws iam put-role-policy --role-name reflex-github-deploy --policy-name deploy \
  --policy-document file://aws/iam/github-deploy-policy.json
aws iam get-role --role-name reflex-github-deploy --query Role.Arn --output text    # copy this ARN
```

**If deploying to EKS**, let the role into the cluster, admin of the `reflex` namespace only:

```bash
aws eks create-access-entry --cluster-name reflex --principal-arn arn:aws:iam::$ACCOUNT_ID:role/reflex-github-deploy
aws eks associate-access-policy --cluster-name reflex \
  --principal-arn arn:aws:iam::$ACCOUNT_ID:role/reflex-github-deploy \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSAdminPolicy \
  --access-scope type=namespace,namespaces=reflex
```

## Step 4: GitHub settings

Repo → **Settings**:

1. **Environments → New environment** `production`. Optionally ✅ *Required reviewers* (yourself).
   That's a manual approval gate before every production deploy.
2. **Secrets and variables → Actions → Variables** tab (not secrets: none of these are secret):

| Variable | Value |
|---|---|
| `AWS_REGION` | your region |
| `AWS_ROLE_ARN` | the role ARN from step 3 |
| `ECR_REPOSITORY` | `reflex` |
| `DEPLOY_ECS` | `true` if your ECS service is up (hand-built in ch. 36 or Terraform-built in ch. 37: same names, both work) |
| `DEPLOY_EKS` | `true` if your EKS cluster from ch. 38 is up |

## Step 5: the workflow

Create `.github/workflows/deploy-aws.yml`:

<!-- file: .github/workflows/deploy-aws.yml -->
```yaml
name: deploy-aws

on:
  workflow_dispatch:           # manual "Run workflow" button
  workflow_run:                # after CI finishes on main
    workflows: [ci]
    types: [completed]
    branches: [main]

permissions:
  id-token: write              # allow requesting the OIDC token
  contents: read

concurrency:
  group: deploy-production     # never run two deploys at once
  cancel-in-progress: false

jobs:
  deploy:
    if: vars.AWS_ROLE_ARN != '' && (github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'success')
    runs-on: ubuntu-latest
    environment: production
    env:
      TAG: ${{ github.event.workflow_run.head_sha || github.sha }}
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ env.TAG }}  # deploy exactly the commit CI tested

      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ vars.AWS_ROLE_ARN }}
          aws-region: ${{ vars.AWS_REGION }}

      - run: aws sts get-caller-identity   # proves which role we got

      - id: ecr
        uses: aws-actions/amazon-ecr-login@v2

      - name: Build and push to ECR
        run: |
          IMAGE=${{ steps.ecr.outputs.registry }}/${{ vars.ECR_REPOSITORY }}:$TAG
          docker build --build-arg APP_VERSION=$TAG -t $IMAGE .
          docker push $IMAGE
          echo "IMAGE=$IMAGE" >> $GITHUB_ENV

      - name: Deploy to ECS
        if: vars.DEPLOY_ECS == 'true'
        run: |
          ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
          sed "s#<ACCOUNT_ID>#$ACCOUNT_ID#g; s#<REGION>#${{ vars.AWS_REGION }}#g" aws/ecs/task-definition.json \
            | jq --arg img "$IMAGE" '.containerDefinitions[0].image = $img' > td.json
          TD_ARN=$(aws ecs register-task-definition --cli-input-json file://td.json \
            --query taskDefinition.taskDefinitionArn --output text)
          aws ecs update-service --cluster reflex --service reflex --task-definition "$TD_ARN"
          aws ecs wait services-stable --cluster reflex --services reflex

      - name: Deploy to EKS
        if: vars.DEPLOY_EKS == 'true'
        run: |
          aws eks update-kubeconfig --name reflex
          helm upgrade --install reflex helm/reflex -n reflex \
            -f helm/reflex/values-eks.yaml \
            --set image.repository=${IMAGE%:*} --set image.tag=$TAG \
            --wait --timeout 5m --atomic
```

## Step 6: ship it

Do a real change through the whole pipeline:

```bash
git switch -c change-title
sed -i 's/<title>Reflex<\/title>/<title>Reflex ⚡<\/title>/' app/public/index.html
git commit -am "feat: lightning title" && git push -u origin change-title
gh pr create --fill && gh pr checks --watch        # CI on the PR
gh pr merge --squash --delete-branch               # merge → CI on main → deploy-aws
gh run watch                                       # pick the deploy-aws run; approve it if you set required reviewers
```

Then `curl http://<alb>/health`: the version is the merge commit's SHA. **You've built the whole loop.**

## Step 7: prove the boundary

Run the workflow from a branch with `workflow_dispatch`: it still uses the `production` environment,
so the token's `sub` matches and it works. Now temporarily change the trust policy's `sub` to
`repo:GH_USER/reflex:ref:refs/heads/main`, re-run, and read the error
(`Not authorized to perform sts:AssumeRoleWithWebIdentity`). Put it back.

## ✅ Checkpoint

A merged PR deploys itself to AWS, GitHub stores no AWS secrets, and the role can only be
assumed by your repo's `production` environment.

## 🧪 Exercises

1. Add a **smoke test** step after deploy (`curl -f http://<alb>/health | grep $TAG`) and a
   `helm rollback` / previous-task-definition rollback if it fails.
2. Split into **staging** and **production** environments, with two roles, two trust policies and
   required reviewers only on production.
3. Use the same OIDC pattern for **Terraform** in CI (`terraform plan` on PRs with a read-only role,
   `apply` on main with a write role).
