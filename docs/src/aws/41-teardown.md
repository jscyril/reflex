# 41. Teardown checklist

Run through this **at the end of every AWS session**. Things that keep billing while idle are
marked 💸.

| Resource | Created in | Delete with |
|---|---|---|
| 💸 EKS cluster + nodes + NAT gateway | ch. 38 | ch. 38 step 8 (`helm uninstall` first, then `eksctl delete cluster`) |
| 💸 ALB | ch. 36 / 38 | ch. 36 step 10 / deleting the Ingress |
| 💸 ECS service (Fargate tasks) | ch. 36 | ch. 36 step 10 |
| 💸 ALB, Fargate tasks, VPC (+ NAT gateway if `enable_nat`) | ch. 37 | `terraform -chdir=terraform/aws-ecs destroy` (see ch. 37 step 11 for the ECR repo) |
| 💸 EC2 instances | ch. 34 / 35 | `aws ec2 terminate-instances` / `terraform -chdir=terraform/ec2 destroy` |
| 💸 EBS volumes (orphans) | ch. 38 | `aws ec2 delete-volume` |
| 💸 Elastic IPs (unattached) | NAT gateway leftovers | `aws ec2 release-address` |
| 💸 ElastiCache | ch. 36 exercise | console / `aws elasticache delete-cache-cluster` |
| ECR images | ch. 33 | `aws ecr delete-repository --repository-name reflex --force` (pennies/month) |
| CloudWatch log groups | ch. 36 | `aws logs delete-log-group --log-group-name /ecs/reflex` |
| S3 state bucket | ch. 35 | empty it (all versions), then `aws s3api delete-bucket` |
| IAM roles/policies, OIDC provider | ch. 32–40 | free; delete when you're done with the book (`reflex-tf-plan`/`reflex-tf-apply` too) |

## The "is anything still running?" sweep

```bash
for r in $(aws ec2 describe-regions --query 'Regions[].RegionName' --output text); do
  echo "== $r"
  aws ec2 describe-instances --region $r --filters Name=instance-state-name,Values=running,pending \
    --query 'Reservations[].Instances[].InstanceId' --output text
  aws eks list-clusters --region $r --query clusters --output text
  aws elbv2 describe-load-balancers --region $r --query 'LoadBalancers[].LoadBalancerName' --output text
  aws ec2 describe-nat-gateways --region $r --filter Name=state,Values=available --query 'NatGateways[].NatGatewayId' --output text
  aws ec2 describe-volumes --region $r --filters Name=status,Values=available --query 'Volumes[].VolumeId' --output text
  aws ec2 describe-addresses --region $r --query 'Addresses[?AssociationId==null].PublicIp' --output text
done 2>/dev/null
```

Everything prints empty = nothing billing. Also find anything tagged with the project:

```bash
aws resourcegroupstaggingapi get-resources --tag-filters Key=project,Values=reflex \
  --query 'ResourceTagMappingList[].ResourceARN'
```

And check **Billing → Bills** and **Cost Explorer** the next day. Costs show up with a delay.

## Local cleanup

```bash
terraform -chdir=terraform/local-docker destroy      # ch. 29–30 containers
terraform -chdir=terraform/k8s-kind destroy          # ch. 31 (before deleting the cluster)
kind delete cluster --name reflex
docker compose --profile monitoring down -v
docker compose -f jenkins/docker-compose.yml down        # add -v to wipe Jenkins too
docker system prune -a                                   # reclaim disk (removes ALL unused images)
```
