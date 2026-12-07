# 36. ECS on Fargate

**ECS** is AWS's own container orchestrator: simpler than Kubernetes, deeply integrated with AWS.
**Fargate** means no servers to manage: you say "0.25 vCPU, 512 MB" and AWS runs it.

| ECS | Kubernetes equivalent |
|---|---|
| Cluster | Cluster |
| Task definition | Pod spec (versioned as *revisions*) |
| Task | Pod |
| Service | Deployment + Service |
| Task execution role | kubelet's credentials (pull images, write logs) |
| Task role | the app's identity (IRSA / Pod Identity) |
| ALB target group | Service endpoints |

Architecture you'll build:

```
Internet ──► ALB (sg: 80 from anywhere) ──► target group (health: /ready)
                                              │
                                              ▼
                            Fargate task (sg: 3000 only from ALB)
                            ┌───────────────────────────────┐
                            │ app :3000  ──localhost──► redis│   one task, two containers
                            └───────────────────────────────┘
                              logs ──► CloudWatch Logs
```

## Step 1: cluster, log group, execution role

```bash
aws ecs create-cluster --cluster-name reflex
aws logs create-log-group --log-group-name /ecs/reflex
aws logs put-retention-policy --log-group-name /ecs/reflex --retention-in-days 7
```

Create `aws/iam/trust-ecs-tasks.json`:

<!-- file: aws/iam/trust-ecs-tasks.json -->
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "ecs-tasks.amazonaws.com" },
      "Action": "sts:AssumeRole"
    }
  ]
}
```

```bash
aws iam create-role --role-name reflexTaskExecutionRole --assume-role-policy-document file://aws/iam/trust-ecs-tasks.json
aws iam attach-role-policy --role-name reflexTaskExecutionRole \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
```

## Step 2: task definition

Create `aws/ecs/task-definition.json`. The `<ACCOUNT_ID>`, `<REGION>` and `<TAG>` placeholders
get filled in by `sed` (and by CI in chapter 39):

<!-- file: aws/ecs/task-definition.json -->
```json
{
  "family": "reflex",
  "networkMode": "awsvpc",
  "requiresCompatibilities": ["FARGATE"],
  "cpu": "256",
  "memory": "512",
  "runtimePlatform": { "cpuArchitecture": "X86_64", "operatingSystemFamily": "LINUX" },
  "executionRoleArn": "arn:aws:iam::<ACCOUNT_ID>:role/reflexTaskExecutionRole",
  "containerDefinitions": [
    {
      "name": "app",
      "image": "<ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/reflex:<TAG>",
      "essential": true,
      "portMappings": [{ "containerPort": 3000, "protocol": "tcp" }],
      "environment": [{ "name": "REDIS_URL", "value": "redis://localhost:6379" }],
      "dependsOn": [{ "containerName": "redis", "condition": "HEALTHY" }],
      "healthCheck": {
        "command": ["CMD-SHELL", "wget -qO- http://localhost:3000/health || exit 1"],
        "interval": 15, "timeout": 3, "retries": 3, "startPeriod": 10
      },
      "logConfiguration": {
        "logDriver": "awslogs",
        "options": { "awslogs-group": "/ecs/reflex", "awslogs-region": "<REGION>", "awslogs-stream-prefix": "app" }
      }
    },
    {
      "name": "redis",
      "image": "public.ecr.aws/docker/library/redis:7-alpine",
      "essential": true,
      "healthCheck": {
        "command": ["CMD-SHELL", "redis-cli ping | grep -q PONG"],
        "interval": 5, "timeout": 3, "retries": 5
      },
      "logConfiguration": {
        "logDriver": "awslogs",
        "options": { "awslogs-group": "/ecs/reflex", "awslogs-region": "<REGION>", "awslogs-stream-prefix": "redis" }
      }
    }
  ]
}
```

> 🔍 **The Redis sidecar is a lab shortcut.** All containers in a Fargate task share `localhost`
> (like a pod), so this works. But the data dies with the task, and 2 tasks would mean 2
> leaderboards. In production you'd use **ElastiCache** and run several app tasks; that's an
> exercise below.

```bash
sed "s/<ACCOUNT_ID>/$ACCOUNT_ID/g; s/<REGION>/$AWS_REGION/g; s/<TAG>/$SHA/g" aws/ecs/task-definition.json > /tmp/td.json
aws ecs register-task-definition --cli-input-json file:///tmp/td.json --query 'taskDefinition.revision'
```

## Step 3: security groups

```bash
VPC_ID=$(aws ec2 describe-vpcs --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)
SUBNETS=$(aws ec2 describe-subnets --filters Name=vpc-id,Values=$VPC_ID Name=default-for-az,Values=true \
  --query 'Subnets[].SubnetId' --output text)

ALB_SG=$(aws ec2 create-security-group --group-name reflex-alb --description "Reflex ALB" --vpc-id $VPC_ID --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id $ALB_SG --protocol tcp --port 80 --cidr 0.0.0.0/0

TASK_SG=$(aws ec2 create-security-group --group-name reflex-task --description "Reflex tasks" --vpc-id $VPC_ID --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id $TASK_SG --protocol tcp --port 3000 --source-group $ALB_SG
```

> 🔍 **Security group referencing:** the task SG allows port 3000 *from the ALB's security group*,
> not from an IP range. Only the load balancer can reach the tasks. This pattern is everywhere in AWS.

## Step 4: Application Load Balancer

```bash
ALB_ARN=$(aws elbv2 create-load-balancer --name reflex --type application \
  --subnets $SUBNETS --security-groups $ALB_SG --query 'LoadBalancers[0].LoadBalancerArn' --output text)

TG_ARN=$(aws elbv2 create-target-group --name reflex --protocol HTTP --port 3000 \
  --vpc-id $VPC_ID --target-type ip \
  --health-check-path /ready --health-check-interval-seconds 10 --healthy-threshold-count 2 \
  --query 'TargetGroups[0].TargetGroupArn' --output text)
aws elbv2 modify-target-group-attributes --target-group-arn $TG_ARN \
  --attributes Key=deregistration_delay.timeout_seconds,Value=15   # default 300s makes every deploy slow

aws elbv2 create-listener --load-balancer-arn $ALB_ARN --protocol HTTP --port 80 \
  --default-actions Type=forward,TargetGroupArn=$TG_ARN
```

`--target-type ip` is required for Fargate: targets are the tasks' own network interfaces.

## Step 5: the service

```bash
aws ecs create-service --cluster reflex --service-name reflex \
  --task-definition reflex --desired-count 1 --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[${SUBNETS// /,}],securityGroups=[$TASK_SG],assignPublicIp=ENABLED}" \
  --load-balancers targetGroupArn=$TG_ARN,containerName=app,containerPort=3000 \
  --deployment-configuration "minimumHealthyPercent=100,maximumPercent=200,deploymentCircuitBreaker={enable=true,rollback=true}" \
  --health-check-grace-period-seconds 30

aws ecs wait services-stable --cluster reflex --services reflex     # a few minutes
ALB_DNS=$(aws elbv2 describe-load-balancers --load-balancer-arns $ALB_ARN --query 'LoadBalancers[0].DNSName' --output text)
echo http://$ALB_DNS
```

> 🔍 `assignPublicIp=ENABLED` lets the task reach ECR over the internet from the default VPC's
> public subnets. In production, tasks run in **private subnets** and reach ECR through a NAT
> gateway or **VPC endpoints**, with only the ALB public.

## Step 6: operate it

```bash
aws ecs describe-services --cluster reflex --services reflex \
  --query 'services[0].{desired:desiredCount,running:runningCount,deployments:deployments[].{status:status,rollout:rolloutState,td:taskDefinition}}'
aws ecs list-tasks --cluster reflex
aws logs tail /ecs/reflex --follow          # live logs from both containers
aws elbv2 describe-target-health --target-group-arn $TG_ARN
```

## Step 7: deploy a new version

```bash
# build & push a new image (ch. 33), then:
NEW=$(git rev-parse --short HEAD)
sed "s/<ACCOUNT_ID>/$ACCOUNT_ID/g; s/<REGION>/$AWS_REGION/g; s/<TAG>/$NEW/g" aws/ecs/task-definition.json > /tmp/td.json
TD_ARN=$(aws ecs register-task-definition --cli-input-json file:///tmp/td.json --query taskDefinition.taskDefinitionArn --output text)
aws ecs update-service --cluster reflex --service reflex --task-definition $TD_ARN
aws ecs wait services-stable --cluster reflex --services reflex
curl -s http://$ALB_DNS/health
```

ECS starts the new task, waits for the target group to report it healthy, drains the old one.
The same rolling update as Kubernetes, with different knobs.

## Step 8: watch the circuit breaker roll back

Register a task definition with a tag that doesn't exist (`s/<TAG>/doesnotexist/`), update the
service to it, and watch `describe-services`: tasks fail to start, the deployment goes `FAILED`,
and ECS **rolls back** to the last working revision automatically. Same idea as `helm --atomic`.

## Step 9: autoscaling (optional)

```bash
aws application-autoscaling register-scalable-target --service-namespace ecs \
  --resource-id service/reflex/reflex --scalable-dimension ecs:service:DesiredCount \
  --min-capacity 1 --max-capacity 3
aws application-autoscaling put-scaling-policy --service-namespace ecs \
  --resource-id service/reflex/reflex --scalable-dimension ecs:service:DesiredCount \
  --policy-name cpu60 --policy-type TargetTrackingScaling \
  --target-tracking-scaling-policy-configuration \
  '{"TargetValue":60,"PredefinedMetricSpecification":{"PredefinedMetricType":"ECSServiceAverageCPUUtilization"}}'
```

(With the Redis sidecar, scaling out splits the leaderboard. Watch that happen, then do the ElastiCache exercise.)

## Step 10: tear down (≈$1/day if you leave it)

```bash
aws ecs update-service --cluster reflex --service reflex --desired-count 0
aws ecs delete-service --cluster reflex --service reflex --force
aws elbv2 delete-load-balancer --load-balancer-arn $ALB_ARN
aws elbv2 wait load-balancers-deleted --load-balancer-arns $ALB_ARN
aws elbv2 delete-target-group --target-group-arn $TG_ARN
sleep 30   # ENIs take a moment to release
aws ec2 delete-security-group --group-id $TASK_SG
aws ec2 delete-security-group --group-id $ALB_SG
aws ecs delete-cluster --cluster reflex
```

If you're doing chapter 39 with ECS, leave it running until then, or re-create it.

## ✅ Checkpoint

The game loads at `http://<alb-dns>`, `aws logs tail` shows its logs, and you've watched a rolling
deploy and a circuit-breaker rollback.

## 🧪 Exercises

1. Replace the sidecar with **ElastiCache for Redis** (`cache.t4g.micro`, ~$0.016/h): create a
   subnet group and a cluster, allow 6379 from `$TASK_SG`, set `REDIS_URL` to its endpoint, and
   scale to 2 tasks. One leaderboard again.
2. Move `REDIS_URL` into **Secrets Manager** and reference it with `"secrets"` in the task
   definition. The *execution role* then needs `secretsmanager:GetSecretValue`. Why the execution
   role and not the task role?
3. Enable **ECS Exec** (`--enable-execute-command`, plus a task role with SSM permissions) and run
   `aws ecs execute-command ... --command sh`.
