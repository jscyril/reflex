# 22. Namespaces, quotas and LimitRanges

Namespaces divide one cluster between teams or environments. On their own they don't stop
one team eating the whole cluster. **ResourceQuota** and **LimitRange** do that.

## Step 1: a quota for the namespace

Create `k8s/quota.yaml`:

<!-- file: k8s/quota.yaml -->
```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: reflex-quota
  namespace: reflex
spec:
  hard:
    requests.cpu: "2"
    requests.memory: 2Gi
    limits.memory: 4Gi
    pods: "20"
    persistentvolumeclaims: "5"
    services.loadbalancers: "0"     # nobody creates surprise cloud load balancers here
---
# Defaults for containers that don't specify resources. Once a quota covers requests/limits,
# pods WITHOUT them are rejected, so give them sane defaults.
apiVersion: v1
kind: LimitRange
metadata:
  name: reflex-defaults
  namespace: reflex
spec:
  limits:
    - type: Container
      defaultRequest: { cpu: 50m, memory: 64Mi }
      default: { memory: 128Mi }
      max: { memory: 1Gi }
```

```bash
kubectl apply -f k8s/quota.yaml
kubectl describe quota reflex-quota        # Used vs Hard
kubectl describe limitrange reflex-defaults
kubectl get pod toolbox -o jsonpath='{.spec.containers[0].resources}'; echo   # empty: it predates the LimitRange
kubectl delete pod toolbox && kubectl apply -f k8s/toolbox.yaml
kubectl get pod toolbox -o jsonpath='{.spec.containers[0].resources}'; echo   # defaults injected
```

## Step 2: hit the quota

```bash
kubectl scale deploy reflex --replicas=30      # (the HPA will fight you; that's fine for a minute)
kubectl get rs                                 # DESIRED 30, CURRENT < 30
kubectl describe rs -l app=reflex | grep -i "exceeded quota" | head -3
kubectl get events --sort-by=.lastTimestamp | grep -i quota | tail -3
```

The HPA brings it back to its range on its own. Also try:

```bash
kubectl expose deploy reflex --name=lb-test --type=LoadBalancer --port=80   # forbidden by quota
```

## Step 3: contexts per namespace

```bash
kubectl config set-context reflex --cluster=kind-reflex --user=kind-reflex --namespace=reflex
kubectl config use-context reflex
kubectl config get-contexts
```

(Tools like `kubectx`/`kubens` make switching contexts and namespaces faster.)

## ✅ Checkpoint

`kubectl describe quota` shows usage, and you've seen a ReplicaSet blocked by "exceeded quota".
