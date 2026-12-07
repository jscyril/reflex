# 31. Terraform for Kubernetes and Helm

Terraform providers exist for Kubernetes and Helm too. In real jobs you'll see Terraform used to:

- create the **cluster** itself (EKS/GKE/AKS),
- install **platform add-ons** into it: ingress controllers, the AWS Load Balancer Controller,
  cert-manager, External Secrets, monitoring, Argo CD,
- set up **namespaces, quotas and RBAC** for teams.

Application deploys usually stay with Helm/Kustomize from CI, or GitOps (Argo CD/Flux), not
Terraform. You'll see why at the end. This chapter uses your kind cluster from chapter 10 and your
chart from chapter 26, so make sure `kind get clusters` shows `reflex` and Traefik is installed (ch. 17).

## Step 1: providers

Create `terraform/k8s-kind/versions.tf`:

<!-- file: terraform/k8s-kind/versions.tf -->
```hcl
terraform {
  required_version = ">= 1.10"

  required_providers {
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.0"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 3.0"
    }
  }
}

# Both providers reuse your kubeconfig. Pin the context so a `terraform apply` can never
# land on the wrong cluster just because you switched kubectl contexts.
provider "kubernetes" {
  config_path    = "~/.kube/config"
  config_context = var.kube_context
}

provider "helm" {
  kubernetes = {
    config_path    = "~/.kube/config"
    config_context = var.kube_context
  }
}
```

Create `terraform/k8s-kind/variables.tf`:

<!-- file: terraform/k8s-kind/variables.tf -->
```hcl
variable "kube_context" {
  type    = string
  default = "kind-reflex"
}

variable "image_tag" {
  type    = string
  default = "1.0"
}

variable "host" {
  type    = string
  default = "tf.reflex.localtest.me"
}
```

> 🔍 Providers are configured from your kubeconfig here, which is fine on a laptop. In CI or for
> EKS you'd configure them from the cluster's endpoint and a token instead (e.g. from the
> `aws_eks_cluster` data source and `aws eks get-token`). No kubeconfig file needed.

## Step 2: namespace, quota and a Helm release

Create `terraform/k8s-kind/main.tf`:

<!-- file: terraform/k8s-kind/main.tf -->
```hcl
resource "kubernetes_namespace_v1" "reflex" {
  metadata {
    name = "reflex-tf"
    labels = {
      "pod-security.kubernetes.io/enforce" = "restricted"
      "app.kubernetes.io/managed-by"       = "terraform"
    }
  }
}

# Same as k8s/base/quota.yaml (ch. 22), in HCL instead of YAML.
resource "kubernetes_resource_quota_v1" "reflex" {
  metadata {
    name      = "reflex-quota"
    namespace = kubernetes_namespace_v1.reflex.metadata[0].name
  }
  spec {
    hard = {
      "requests.cpu"           = "2"
      "requests.memory"        = "2Gi"
      "limits.memory"          = "4Gi"
      pods                     = "20"
      "services.loadbalancers" = "0"
    }
  }
}

# Your chart from ch. 26, installed by Terraform instead of `helm install`.
resource "helm_release" "reflex" {
  name      = "reflex"
  chart     = "${path.module}/../../helm/reflex"
  namespace = kubernetes_namespace_v1.reflex.metadata[0].name

  values = [file("${path.module}/../../helm/reflex/values-dev.yaml")]

  set = [
    { name = "image.tag", value = var.image_tag },
    { name = "ingress.host", value = var.host },
  ]

  wait    = true # like `helm --wait`: apply only succeeds once pods are ready
  atomic  = true # roll back automatically if the release fails
  timeout = 300

  depends_on = [kubernetes_resource_quota_v1.reflex] # quota must exist before pods are admitted
}
```

Create `terraform/k8s-kind/outputs.tf`:

<!-- file: terraform/k8s-kind/outputs.tf -->
```hcl
output "url" {
  value = "http://${var.host}"
}

output "release" {
  value = {
    name      = helm_release.reflex.name
    revision  = helm_release.reflex.metadata.revision
    namespace = helm_release.reflex.namespace
    status    = helm_release.reflex.status
  }
}
```

> 🔍 Notice the `_v1` suffixes (`kubernetes_namespace_v1`): they map to the Kubernetes API version.
> Also notice `metadata[0].name`: nested blocks are lists in this provider, even when there's only one.

## Step 3: apply

```bash
cd terraform/k8s-kind
terraform init
terraform plan
terraform apply
kubectl get ns reflex-tf --show-labels
kubectl -n reflex-tf get all,resourcequota
helm list -n reflex-tf                  # Terraform-installed releases are normal Helm releases
curl -s $(terraform output -raw url)/health
terraform output release
```

## Step 4: upgrades and drift, Kubernetes edition

```bash
terraform apply -var image_tag=2.0      # helm upgrade under the hood; revision 2
helm history reflex -n reflex-tf
```

Now drift: change things behind Terraform's back.

```bash
kubectl label ns reflex-tf pod-security.kubernetes.io/enforce=privileged --overwrite
terraform plan            # Terraform wants to set it back to restricted
kubectl -n reflex-tf scale deploy reflex --replicas=3
terraform plan            # no changes! Why?
```

The Helm provider compares **release values**, not live objects. Changes made with `kubectl`
to resources *inside* a release are invisible to it. (Kubernetes resources managed directly by
the kubernetes provider, like the namespace, *are* compared.) Put the replicas back with
`kubectl -n reflex-tf scale deploy reflex --replicas=1`.

## Step 5: import a release you installed by hand

Your Traefik release from chapter 17 was installed with plain `helm install`. Bring it under Terraform.
Add to `main.tf`:

```hcl
import {
  to = helm_release.traefik
  id = "traefik/traefik" # <namespace>/<release name>
}

resource "helm_release" "traefik" {
  name       = "traefik"
  namespace  = "traefik"
  repository = "https://traefik.github.io/charts"
  chart      = "traefik"

  set = [
    { name = "service.type", value = "NodePort" },
    { name = "ports.web.nodePort", value = "30080" },
    { name = "ports.websecure.nodePort", value = "30443" },
  ]
}
```

```bash
terraform plan     # 1 to import. If it also shows changes, compare with `helm get values traefik -n traefik`
terraform apply
```

Then pin the chart: add `version = "<the version from helm list -n traefik>"` so a future apply doesn't
silently upgrade it. **Unpinned charts in Terraform are a classic outage cause.**

## Step 6: destroy, carefully

```bash
terraform state rm helm_release.traefik    # stop managing Traefik, but don't uninstall it
terraform destroy                           # removes the reflex release, the quota and the namespace
```

## When *not* to use Terraform for Kubernetes

- **Apps that deploy many times a day.** A Terraform run per deploy is slow and locks state;
  CI + Helm or GitOps fits better.
- **Cluster and in-cluster resources in the same configuration.** The Kubernetes provider
  needs the cluster to exist *at plan time*. Creating the cluster and configuring it in one apply
  leads to chicken-and-egg errors. The usual fix is two root modules (two states): `cluster/` then `platform/`.
- **CRDs with `kubernetes_manifest`.** It needs the CRD installed when you *plan*, so "install
  the operator and create its custom resources" can't happen in one apply.

## ✅ Checkpoint

`terraform apply` creates a restricted namespace with a quota and installs your chart, and you've
seen why the Helm provider doesn't notice `kubectl scale`.

## 🧪 Exercises

1. Install kube-prometheus-stack with a `helm_release`, passing `monitoring/kube-prometheus-stack-values.yaml`
   through `values = [file(...)]`. Pin `version`.
2. Create the `deployer` ServiceAccount, Role and RoleBinding from chapter 20 with
   `kubernetes_service_account_v1`, `kubernetes_role_v1` and `kubernetes_role_binding_v1`.
3. Turn this folder into a module with `namespace` and `host` inputs, and instantiate it twice.
