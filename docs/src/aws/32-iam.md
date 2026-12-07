# 32. Account, billing and IAM

From here on, things cost real money. Go slowly, and tear down at the end of every session (ch. 41).

## Step 1: secure the account (do this before anything else)

1. Create an AWS account at aws.amazon.com.
2. Signed in as **root** (the email you signed up with): top-right menu → **Security credentials**
   → **Assign MFA device**. Use an authenticator app.
3. **Never use root again** except for the handful of tasks that need it (billing contact, closing the account).

## Step 2: budget alerts

Console → **Billing and Cost Management → Budgets → Create budget → Use a template → Zero spend
budget** (emails you the moment anything costs a cent), and a second **Monthly cost budget** of
e.g. $10. Also: **Billing preferences → ✅ Receive Free Tier usage alerts**.

> 🔍 This is the most important step in the AWS section. A forgotten EKS cluster or NAT gateway
> costs $70–100/month quietly.

## IAM concepts (learn these properly; every AWS interview asks)

| Thing | What it is |
|---|---|
| **User** | a long-lived identity for a human (or legacy app), with a password and/or access keys |
| **Group** | a set of users that share policies |
| **Role** | an identity **without** long-lived credentials. Something *assumes* it and gets temporary credentials (EC2 instances, ECS tasks, Lambda, GitHub Actions, other accounts, humans via SSO) |
| **Policy** | a JSON document of `Allow`/`Deny` statements: `Action` on `Resource` under `Condition` |
| **Trust policy** | on a role: *who* may assume it |
| **Instance profile** | the wrapper that lets an EC2 instance use a role |

**Evaluation logic:** everything starts as an **implicit deny**. An `Allow` grants it. An
explicit `Deny` anywhere **always wins**.

## Step 3: an admin user for yourself

> In companies you'd use **IAM Identity Center** (SSO) with short-lived credentials and no IAM
> users at all. For a personal lab, an IAM user with MFA is fine and teaches the basics. Try
> Identity Center as an exercise.

Console → **IAM**:
1. **User groups → Create group** `Admins`, attach the AWS managed policy `AdministratorAccess`.
2. **Users → Create user** `<yourname>-admin`, ✅ console access, add to `Admins`.
3. Sign out of root, sign in as that user (use the account sign-in URL from the IAM dashboard), and **add MFA** to it.
4. **Security credentials → Create access key → Command Line Interface**. Copy both values.

```bash
aws configure                    # paste the keys; region e.g. us-east-1 (pick one near you); output json
aws sts get-caller-identity      # who am I? The single most useful AWS debugging command
export AWS_REGION=$(aws configure get region)
export ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
```

Put those two `export` lines in your shell profile; later chapters use `$AWS_REGION` and `$ACCOUNT_ID`.

## Step 4: write a least-privilege policy

Goal: a policy that can **only** push images to one ECR repository. Create `aws/iam/ecr-push-policy.json`:

<!-- file: aws/iam/ecr-push-policy.json -->
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "GetAuthToken",
      "Effect": "Allow",
      "Action": "ecr:GetAuthorizationToken",
      "Resource": "*"
    },
    {
      "Sid": "PushToReflexRepoOnly",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:CompleteLayerUpload",
        "ecr:PutImage",
        "ecr:BatchGetImage"
      ],
      "Resource": "arn:aws:ecr:*:*:repository/reflex"
    }
  ]
}
```

> 🔍 `GetAuthorizationToken` can't be scoped to a repository (it's account-wide), so it gets
> `"Resource": "*"`. Every other action is pinned to one repo ARN. Reading the
> [Service Authorization Reference](https://docs.aws.amazon.com/service-authorization/latest/reference/)
> to find which actions support which resources is a normal part of the job.

```bash
aws iam create-policy --policy-name ReflexEcrPush --policy-document file://aws/iam/ecr-push-policy.json
```

## Step 5: a role, and assuming it

Create a role that **you** can assume, with only that policy. Create `aws/iam/trust-my-account.json`:

<!-- file: aws/iam/trust-my-account.json -->
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::ACCOUNT_ID:root" },
      "Action": "sts:AssumeRole"
    }
  ]
}
```

(`:root` here means "any identity in this account that is itself allowed to call sts:AssumeRole", not the root user.)

```bash
sed -i "s/ACCOUNT_ID/$ACCOUNT_ID/" aws/iam/trust-my-account.json
aws iam create-role --role-name reflex-pusher --assume-role-policy-document file://aws/iam/trust-my-account.json
aws iam attach-role-policy --role-name reflex-pusher --policy-arn arn:aws:iam::$ACCOUNT_ID:policy/ReflexEcrPush

# assume it and look at the temporary credentials
aws sts assume-role --role-arn arn:aws:iam::$ACCOUNT_ID:role/reflex-pusher --role-session-name test
```

Use the role through a CLI profile. Add to `~/.aws/config`:

```ini
[profile pusher]
role_arn = arn:aws:iam::<ACCOUNT_ID>:role/reflex-pusher
source_profile = default
```

```bash
aws sts get-caller-identity --profile pusher       # an assumed-role ARN
aws s3 ls --profile pusher                         # AccessDenied: least privilege works
aws ecr describe-repositories --profile pusher     # AccessDenied too: we only allowed push actions
```

## Step 6: test policies without breaking things

- **IAM → Policies → ReflexEcrPush → Simulate** (Policy Simulator): pick actions, see allowed/denied.
- **IAM Access Analyzer**: finds resources shared outside your account, and can generate least-privilege
  policies from CloudTrail activity.
- **CloudTrail → Event history**: every API call, who made it and from where. Find your `AssumeRole` call.

## ✅ Checkpoint

- Root has MFA, budgets exist, and you use an IAM user with MFA day to day.
- `aws s3 ls --profile pusher` is denied, and you can explain exactly why.

## 🧪 Exercises

1. Add an explicit `Deny` for `ecr:PutImage` to the role (an inline policy) and confirm push fails
   even though the attached policy allows it.
2. Add a `Condition` to the trust policy requiring MFA: `"Bool": {"aws:MultiFactorAuthPresent": "true"}`.
3. Set up **IAM Identity Center** and `aws configure sso`. Then delete your IAM user's access keys.
