# 38. EKS

**EKS** = AWS runs the Kubernetes control plane; you run worker nodes (or use Fargate/Auto Mode).
Everything from chapters 10–28 applies. This chapter covers what's *different* on AWS:
IAM ↔ Kubernetes auth, EBS storage, the AWS Load Balancer Controller, and Pod Identity.

> 💸 **Cost: ~$4–5/day** (control plane $0.10/h + 2× t3.medium + NAT gateway + ALB). Create it,
> do the chapter in one or two sittings, **delete it**.

## Step 1: cluster config

Create `aws/eks/cluster.yaml` (set `region` to yours):

<!-- file: aws/eks/cluster.yaml -->
```yaml
apiVersion: eksctl.io/v1alpha5
kind: ClusterConfig
metadata:
  name: reflex
  region: us-east-1
  tags:
    project: reflex
  # version omitted = eksctl's current default Kubernetes version

iam:
  withOIDC: true              # needed for IRSA; harmless otherwise

accessConfig:
  authenticationMode: API     # IAM principals are granted access via EKS "access entries"

vpc:
  nat:
    gateway: Single           # one NAT gateway (not one per AZ): cheaper, fine for a lab

addons:
  - name: vpc-cni
    configurationValues: '{"enableNetworkPolicy": "true"}'   # enforce NetworkPolicies (ch. 21)
  - name: coredns
  - name: kube-proxy
  - name: eks-pod-identity-agent
  - name: aws-ebs-csi-driver
    useDefaultPodIdentityAssociations: true    # eksctl creates the IAM role the driver needs
  - name: metrics-server

managedNodeGroups:
  - name: general
    instanceType: t3.medium
    desiredCapacity: 2
    minSize: 2
    maxSize: 3
    volumeSize: 20
    privateNetworking: true   # nodes in private subnets; only load balancers are public
```

```bash
eksctl create cluster -f aws/eks/cluster.yaml      # ~15–20 minutes. Go read the next steps meanwhile.
kubectl config current-context                     # eksctl added and switched to the new context
kubectl get nodes -o wide
kubectl get pods -A
```

eksctl created CloudFormation stacks for the VPC, cluster and nodegroup. Look at them in the
CloudFormation console: that's IaC too, just generated for you.

> If the `metrics-server` addon isn't available in your region/version, remove it from the file
> and install it with `kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml`
> (no `--kubelet-insecure-tls` needed on EKS).

## Step 2: how IAM maps to Kubernetes

```bash
aws eks list-access-entries --cluster-name reflex     # your IAM user/role, as cluster admin
cat ~/.kube/config | grep -A12 "name: .*reflex" | grep -A8 exec   # kubectl calls `aws eks get-token`
```

Every `kubectl` call gets a short-lived token from your IAM identity. EKS checks the
**access entries** to decide which Kubernetes permissions that identity gets. Then normal RBAC applies.

Grant the `reflex-pusher` role from chapter 32 read-only access to one namespace:

```bash
kubectl create namespace reflex
kubectl label ns reflex pod-security.kubernetes.io/enforce=restricted
aws eks create-access-entry --cluster-name reflex --principal-arn arn:aws:iam::$ACCOUNT_ID:role/reflex-pusher
aws eks associate-access-policy --cluster-name reflex --principal-arn arn:aws:iam::$ACCOUNT_ID:role/reflex-pusher \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSViewPolicy \
  --access-scope type=namespace,namespaces=reflex

aws eks update-kubeconfig --name reflex --role-arn arn:aws:iam::$ACCOUNT_ID:role/reflex-pusher --alias reflex-viewer
kubectl --context reflex-viewer -n reflex get pods        # allowed (empty)
kubectl --context reflex-viewer get nodes                 # Forbidden
kubectl --context reflex-viewer -n reflex delete pod x    # Forbidden
```

## Step 3: storage (EBS)

Create `aws/eks/storageclass-gp3.yaml`:

<!-- file: aws/eks/storageclass-gp3.yaml -->
```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: gp3
  annotations:
    storageclass.kubernetes.io/is-default-class: "true"
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer   # create the volume in the AZ where the pod lands
reclaimPolicy: Delete
allowVolumeExpansion: true
parameters:
  type: gp3
  encrypted: "true"
```

```bash
kubectl apply -f aws/eks/storageclass-gp3.yaml
kubectl get storageclass
```

> 🔍 **`WaitForFirstConsumer`:** an EBS volume lives in **one AZ** and can only attach to nodes in
> that AZ. Creating it before the pod is scheduled could put it in the wrong AZ.

## Step 4: AWS Load Balancer Controller (Ingress → ALB)

The controller watches Ingress objects with `ingressClassName: alb` and creates real ALBs. It
needs IAM permissions, which it gets through **EKS Pod Identity**: a Kubernetes ServiceAccount
is mapped to an IAM role, and pods using that ServiceAccount get its temporary credentials.

```bash
curl -fsSLo aws/eks/alb-controller-iam-policy.json \
  https://raw.githubusercontent.com/kubernetes-sigs/aws-load-balancer-controller/main/docs/install/iam_policy.json
less aws/eks/alb-controller-iam-policy.json        # skim: what can it do? (You just downloaded someone else's policy: read before you trust it.)
aws iam create-policy --policy-name AWSLoadBalancerControllerIAMPolicy \
  --policy-document file://aws/eks/alb-controller-iam-policy.json

eksctl create podidentityassociation --cluster reflex --namespace kube-system \
  --service-account-name aws-load-balancer-controller \
  --permission-policy-arns arn:aws:iam::$ACCOUNT_ID:policy/AWSLoadBalancerControllerIAMPolicy

VPC_ID=$(aws eks describe-cluster --name reflex --query cluster.resourcesVpcConfig.vpcId --output text)
helm repo add eks https://aws.github.io/eks-charts && helm repo update
helm install aws-load-balancer-controller eks/aws-load-balancer-controller -n kube-system \
  --set clusterName=reflex --set region=$AWS_REGION --set vpcId=$VPC_ID \
  --set serviceAccount.name=aws-load-balancer-controller
kubectl -n kube-system rollout status deploy aws-load-balancer-controller
```

> 🔍 **Pod Identity vs IRSA:** both give pods IAM roles without static keys. **IRSA** (older,
> still everywhere) uses the cluster's OIDC provider plus an annotated ServiceAccount. **Pod Identity**
> (newer) uses an agent and an association API, with simpler trust policies. Know both names.

## Step 5: deploy your Helm chart

Create `helm/reflex/values-eks.yaml`:

<!-- file: helm/reflex/values-eks.yaml -->
```yaml
image:
  repository: ""      # set with --set image.repository=<registry>/reflex
ingress:
  className: alb
  host: ""            # no domain: match any host on the ALB's DNS name
  annotations:
    alb.ingress.kubernetes.io/scheme: internet-facing
    alb.ingress.kubernetes.io/target-type: ip          # route straight to pod IPs (VPC CNI gives pods real VPC IPs)
    alb.ingress.kubernetes.io/healthcheck-path: /ready
redis:
  storageClass: gp3
```

```bash
helm upgrade --install reflex helm/reflex -n reflex -f helm/reflex/values-eks.yaml \
  --set image.repository=$REGISTRY/reflex --set image.tag=$SHA --wait
kubectl -n reflex get pods,pvc,ingress
kubectl -n reflex get ingress reflex -w      # ADDRESS appears after a minute or two: the ALB's DNS name
```

Open `http://<address>` (DNS can take another minute). Look at the ALB and its target group in the
EC2 console: the targets are your **pod IPs**.

```bash
kubectl get pv     # dynamically provisioned EBS volume...
aws ec2 describe-volumes --filters Name=tag:kubernetes.io/created-for/pvc/name,Values=data-reflex-redis-0 \
  --query 'Volumes[].{id:VolumeId,az:AvailabilityZone,size:Size,type:VolumeType}'   # ...visible in AWS
```

## Step 6: repeat the key drills on real infrastructure

- **Rolling update:** `helm upgrade ... --set image.tag=<new-sha>` and watch the ALB target group
  register and drain pods.
- **Node failure:** terminate one worker instance in the EC2 console. Watch `kubectl get nodes,pods -o wide -w`.
  The managed nodegroup replaces the instance. If Redis was on that node, its EBS volume re-attaches
  only to a node in the **same AZ**.
- **HPA:** generate load against the ALB (`hey -z 2m http://<alb>/api/scores`, or a loop of curls) and `kubectl -n reflex get hpa -w`.
- **NetworkPolicy:** apply your `k8s/base/networkpolicy.yaml` (adjust namespace and labels for the Helm chart's labels)
  and confirm the VPC CNI enforces it.

## Step 7: monitoring on EKS (optional, ~same as ch. 28)

```bash
helm install kps prometheus-community/kube-prometheus-stack -n monitoring --create-namespace \
  -f monitoring/kube-prometheus-stack-values.yaml --set grafana.ingress.enabled=false
kubectl -n monitoring port-forward svc/kps-grafana 3001:80
```

Or try the AWS-native route: the **Amazon CloudWatch Observability** EKS add-on (Container
Insights) and **Amazon Managed Prometheus/Grafana**.

## Step 8: tear down (do it today)

Order matters: delete things that created AWS resources *before* deleting the cluster, or you'll
leave orphaned ALBs and EBS volumes behind.

```bash
helm uninstall reflex -n reflex              # the Ingress deletion makes the controller delete the ALB
kubectl -n reflex delete pvc --all           # reclaimPolicy Delete → EBS volume deleted
helm uninstall kps -n monitoring 2>/dev/null
sleep 60
eksctl delete cluster -f aws/eks/cluster.yaml --disable-nodegroup-eviction --wait
```

Then verify there's nothing left:

```bash
aws elbv2 describe-load-balancers --query 'LoadBalancers[].LoadBalancerName'
aws ec2 describe-volumes --filters Name=status,Values=available --query 'Volumes[].VolumeId'
aws ec2 describe-nat-gateways --filter Name=state,Values=available --query 'NatGateways[].NatGatewayId'
aws cloudformation list-stacks --stack-status-filter CREATE_COMPLETE DELETE_FAILED --query 'StackSummaries[].StackName'
```

## ✅ Checkpoint

The game ran on EKS behind an ALB that the cluster created itself, with Redis on an EBS volume,
and you then deleted everything with nothing left over.

## 🧪 Exercises

1. Rebuild this cluster with Terraform instead of eksctl (chapter 37, exercise 3), including the
   ALB controller as a `helm_release` (chapter 31). Destroy it the same day.
2. Install **Karpenter** and watch it launch a right-sized node when you scale the Deployment past capacity.
3. Install **External Secrets Operator** with Pod Identity, store the Redis password in Secrets
   Manager, and sync it into the `reflex-redis` Secret.
4. Install **Argo CD** and point it at your repo's `helm/reflex` chart. From then on, a merged PR
   *is* the deploy (GitOps).
