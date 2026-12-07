# 33. ECR (Elastic Container Registry)

Your private registry inside AWS, with IAM-based auth and built-in scanning.

## Step 1: create a repository

```bash
aws ecr create-repository --repository-name reflex \
  --image-tag-mutability IMMUTABLE \
  --image-scanning-configuration scanOnPush=true
```

> 🔍 **IMMUTABLE tags:** once `reflex:3f9c2a1` is pushed, nobody can overwrite it. That
> guarantees a tag always means the same image, so deploys and rollbacks are trustworthy. It
> also means you can't push a moving `latest`, which is the point.

## Step 2: lifecycle policy (registries cost money per GB)

Create `aws/ecr/lifecycle-policy.json`:

<!-- file: aws/ecr/lifecycle-policy.json -->
```json
{
  "rules": [
    {
      "rulePriority": 1,
      "description": "Delete untagged images after 1 day",
      "selection": { "tagStatus": "untagged", "countType": "sinceImagePushed", "countUnit": "days", "countNumber": 1 },
      "action": { "type": "expire" }
    },
    {
      "rulePriority": 2,
      "description": "Keep only the 20 most recent images",
      "selection": { "tagStatus": "any", "countType": "imageCountMoreThan", "countNumber": 20 },
      "action": { "type": "expire" }
    }
  ]
}
```

```bash
aws ecr put-lifecycle-policy --repository-name reflex --lifecycle-policy-text file://aws/ecr/lifecycle-policy.json
```

## Step 3: push

```bash
REGISTRY=$ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com
aws ecr get-login-password | docker login --username AWS --password-stdin $REGISTRY   # token valid 12h
SHA=$(git rev-parse --short HEAD)
docker build --build-arg APP_VERSION=$SHA -t $REGISTRY/reflex:$SHA .
docker push $REGISTRY/reflex:$SHA
```

Now prove immutability: change anything (e.g. `echo "// x" >> app/server.js`), rebuild with the
**same** tag, and push. ECR rejects it with `ImageTagAlreadyExistsException`. Undo the change with
`git checkout app/server.js`.

Also try pushing with the least-privilege role from chapter 32:

```bash
aws ecr get-login-password --profile pusher | docker login --username AWS --password-stdin $REGISTRY
docker tag $REGISTRY/reflex:$SHA $REGISTRY/reflex:$SHA-pusher
docker push $REGISTRY/reflex:$SHA-pusher     # works: exactly the permissions it needs
aws ecr get-login-password | docker login --username AWS --password-stdin $REGISTRY   # back to admin
```

## Step 4: look at the scan

```bash
aws ecr describe-images --repository-name reflex --query 'imageDetails[].{tag:imageTags[0],pushed:imagePushedAt,size:imageSizeInBytes}' --output table
aws ecr describe-image-scan-findings --repository-name reflex --image-id imageTag=$SHA \
  --query 'imageScanFindings.findingSeverityCounts'
```

Compare with your Trivy results from chapter 4.

## ✅ Checkpoint

`aws ecr list-images --repository-name reflex` shows your SHA tag, and pushing a different image
to an existing tag is rejected.

Keep `$REGISTRY` and `$SHA` set: the next chapters use them.
