# 10. Concepts and a local cluster

## What Kubernetes actually does

You tell Kubernetes the **desired state** ("3 copies of reflex:1.0, reachable on port 80").
Controllers loop forever, comparing desired state to actual state and fixing the difference.
A pod dies → a new one starts. A node dies → its pods get rescheduled elsewhere. This
**reconciliation loop** is the one idea everything else hangs off.

## Architecture in one picture

```
            ┌──────────── control plane ─────────────┐
 kubectl ──►│ kube-apiserver ◄──► etcd (all state)   │
            │ scheduler   (which node gets a pod?)   │
            │ controller-manager (reconcile loops)   │
            └───────────────▲────────────────────────┘
                            │ watches / reports
        ┌───────────────────┼────────────────────┐
   ┌────┴─────┐        ┌────┴─────┐         ┌────┴─────┐
   │ worker 1 │        │ worker 2 │         │ worker 3 │
   │ kubelet  │        │ kubelet  │         │ kubelet  │  runs pods via containerd
   │ kube-proxy│       │ kube-proxy│        │ kube-proxy│  service networking
   │ [pods]   │        │ [pods]   │         │ [pods]   │
   └──────────┘        └──────────┘         └──────────┘
```

Everything, including `kubectl`, talks only to the **API server**. Every object you create
is a YAML/JSON document stored in **etcd**.

## Step 1: create a 3-node cluster with kind

kind = "Kubernetes IN Docker": each node is a Docker container. Create `k8s/kind-config.yaml`:

<!-- file: k8s/kind-config.yaml -->
```yaml
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
name: reflex
nodes:
  - role: control-plane
    # Forward host ports 80/443 to NodePorts 30080/30443 inside the cluster (used for Ingress in ch. 17).
    extraPortMappings:
      - containerPort: 30080
        hostPort: 80
      - containerPort: 30443
        hostPort: 443
  - role: worker
  - role: worker
```

```bash
kind create cluster --config k8s/kind-config.yaml
```

> If port 80 or 443 is already used on your machine, change `hostPort` to 8080/8443 and use
> those ports in chapter 17.

## Step 2: look around

```bash
kubectl cluster-info
kubectl get nodes -o wide                  # 1 control-plane + 2 workers
docker ps                                  # ...which are just containers
kubectl get pods -A                        # -A = all namespaces: the system components ARE pods
kubectl get namespaces
kubectl api-resources | less               # every object type the API knows
kubectl explain deployment.spec.strategy   # built-in docs for any field. Use this constantly.
```

## Step 3: kubeconfig and contexts

```bash
cat ~/.kube/config                # clusters, users, contexts
kubectl config get-contexts
kubectl config current-context    # kind-reflex
```

A **context** = cluster + user + default namespace. When you have several clusters (kind, EKS,
work), `kubectl config use-context <name>` switches between them. **Always check which context
you're on before running anything destructive.** People have deleted production this way.

## Step 4: load your image into the cluster

kind nodes can't see images on your laptop's Docker. Load it in:

```bash
docker build -t reflex:1.0 --build-arg APP_VERSION=1.0 .
kind load docker-image reflex:1.0 --name reflex
```

(In the cloud, nodes pull from a registry instead. That's chapter 38.)

## ✅ Checkpoint

`kubectl get nodes` shows 3 `Ready` nodes, and you can explain what the API server, etcd,
scheduler and kubelet each do.

Commit `k8s/kind-config.yaml`. From here on, all Kubernetes YAML lives under `k8s/`.
