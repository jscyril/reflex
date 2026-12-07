# 18. Autoscaling and PodDisruptionBudgets

## Step 1: install metrics-server

The HPA needs CPU/memory metrics. metrics-server provides them (`kubectl top` uses it too).

```bash
kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml
# kind's kubelets use self-signed certs; tell metrics-server to accept them (lab only)
kubectl -n kube-system patch deploy metrics-server --type=json \
  -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'
kubectl -n kube-system rollout status deploy metrics-server
kubectl top nodes        # may take a minute to have data
kubectl top pods
```

## Step 2: a HorizontalPodAutoscaler

Create `k8s/hpa.yaml`:

<!-- file: k8s/hpa.yaml -->
```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: reflex
  namespace: reflex
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: reflex
  minReplicas: 2
  maxReplicas: 8
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 60     # % of the CPU *request* (50m), so ~30m per pod
  behavior:
    scaleDown:
      stabilizationWindowSeconds: 60 # default is 300; shortened so you see it in the lab
```

> 🔍 **HPA needs requests.** Utilization is measured against `resources.requests.cpu`. No request
> means the HPA can't compute a percentage and does nothing. That's another reason ch. 15 matters.

**Important:** once the HPA owns the replica count, **delete `replicas: 3` from
`k8s/deployment.yaml`**. Otherwise every `kubectl apply` resets the count and fights the HPA.

```bash
kubectl apply -f k8s/deployment.yaml -f k8s/hpa.yaml
kubectl get hpa -w        # leave this running in terminal A
```

## Step 3: generate load

Terminal B:

```bash
kubectl run load --image=busybox:1.36 --restart=Never -- \
  sh -c 'while true; do wget -qO- http://reflex/api/scores >/dev/null; done'
```

Run 2–3 of these (`load2`, `load3`) if CPU doesn't climb. Watch the HPA raise REPLICAS
within a minute or two. Then:

```bash
kubectl delete pod load load2 load3 --ignore-not-found
```

After the stabilization window it scales back down to 2.

## Step 4: spread pods across nodes

If all replicas land on one node and that node dies, you're down. Add at pod-spec level
in `k8s/deployment.yaml` (sibling of `containers:`):

```yaml
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname          # on EKS also: topology.kubernetes.io/zone
          whenUnsatisfiable: ScheduleAnyway            # prefer spreading; DoNotSchedule makes it strict
          labelSelector:
            matchLabels:
              app: reflex
```

```bash
kubectl apply -f k8s/deployment.yaml
kubectl get pods -l app=reflex -o wide     # evenly spread over the workers
```

## Step 5: PodDisruptionBudget

**Voluntary disruptions** (node drains for upgrades, cluster autoscaler scale-downs) respect
PDBs. Involuntary ones (node crash) can't.

Create `k8s/pdb.yaml`:

<!-- file: k8s/pdb.yaml -->
```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: reflex
  namespace: reflex
spec:
  minAvailable: 1         # never voluntarily evict below 1 ready pod
  selector:
    matchLabels:
      app: reflex
```

```bash
kubectl apply -f k8s/pdb.yaml
kubectl get pdb
```

## Step 6: drain a node (what a cluster upgrade does)

```bash
kubectl get pods -o wide -w          # terminal A
kubectl drain reflex-worker --ignore-daemonsets --delete-emptydir-data    # terminal B
```

Pods are evicted one at a time while the PDB allows it, and get rescheduled onto `reflex-worker2`.
Redis moves too. (Its local-path volume is tied to the node, so it may stay Pending; that's a
lesson in itself: on EKS, EBS volumes are tied to an **availability zone**.)

```bash
kubectl get nodes                    # reflex-worker: SchedulingDisabled
kubectl uncordon reflex-worker
```

> If Redis got stuck Pending, it comes back once the node is uncordoned.

## ✅ Checkpoint

You've watched the HPA scale 2 → N → 2, and drained a node without the app going down.

## 🧪 Exercises

1. Set the PDB to `minAvailable: 2` with the HPA at `minReplicas: 2`, then try draining. What happens and why?
2. Look up **Cluster Autoscaler** and **Karpenter**: the HPA adds pods; these add *nodes* when pods are Pending.
