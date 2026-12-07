# 21. NetworkPolicies

By default **every pod can talk to every other pod** in the cluster, across namespaces. If an
attacker gets into one pod, they can reach your database. NetworkPolicies are firewalls for pods,
selected by labels.

Rules of thumb:
- Policies are **additive allow-lists**. Once *any* policy selects a pod for a direction
  (Ingress/Egress), everything not explicitly allowed in that direction is denied.
- They're enforced by the **CNI plugin**. kind's default CNI (kindnet) enforces them; on EKS you
  enable it in the VPC CNI (or use Calico/Cilium).

## Step 1: prove everything is open

```bash
kubectl exec toolbox -- curl -s --max-time 3 reflex/health; echo
kubectl exec toolbox -- curl -sv --max-time 3 telnet://redis:6379 2>&1 | grep -i connected   # the toolbox can reach Redis!
```

## Step 2: default deny

Create `k8s/networkpolicy.yaml`:

<!-- file: k8s/networkpolicy.yaml -->
```yaml
# 1) Deny all incoming traffic to every pod in the namespace.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-ingress
  namespace: reflex
spec:
  podSelector: {}          # {} = all pods in the namespace
  policyTypes: ["Ingress"]
```

```bash
kubectl apply -f k8s/networkpolicy.yaml
kubectl exec toolbox -- curl -s --max-time 3 reflex/health || echo BLOCKED
curl -s --max-time 3 http://reflex.localtest.me/health || echo BLOCKED     # Traefik is blocked too
```

The kubelet's probes still get through (traffic from the pod's own node is allowed), but
**app → Redis** traffic is now blocked too, so `/ready` starts failing:

```bash
kubectl get pods        # reflex pods 0/1 READY
```

## Step 3: allow exactly what's needed

Append to `k8s/networkpolicy.yaml`:

```yaml
---
# 2) The app accepts traffic from the ingress controller, Prometheus (ch. 28) and pods in this namespace.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: reflex-allow
  namespace: reflex
spec:
  podSelector:
    matchLabels:
      app: reflex
  policyTypes: ["Ingress"]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: traefik
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: monitoring
        - podSelector: {}            # any pod in THIS namespace (jobs, toolbox)
      ports:
        - port: 3000
---
# 3) Redis accepts traffic ONLY from the app pods, only on 6379.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: redis-allow-app
  namespace: reflex
spec:
  podSelector:
    matchLabels:
      app: redis
  policyTypes: ["Ingress"]
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: reflex
      ports:
        - port: 6379
```

> ⚠️ **The classic NetworkPolicy gotcha:** inside one `from:` list, separate items (`- `) are
> **OR**ed. A `namespaceSelector` and a `podSelector` inside the *same* item are **AND**ed.
> One misplaced dash changes "pods labeled X in namespace Y" into "everything in namespace Y,
> plus pods labeled X here".

Note: port `3000` is the **pod's** port, not the Service port 80. Policies see traffic after the Service has translated it.

```bash
kubectl apply -f k8s/networkpolicy.yaml
kubectl get networkpolicy
kubectl get pods                                                   # app pods Ready again
curl -s http://reflex.localtest.me/health; echo                    # Traefik allowed
kubectl exec toolbox -- curl -s --max-time 3 reflex/health; echo   # same namespace allowed
kubectl exec toolbox -- curl -sv --max-time 3 telnet://redis:6379 2>&1 | grep -iE 'connected|timed out'   # timed out
```

## Step 4: (optional) egress

Egress policies restrict where pods can connect *out*. If you add a default-deny **egress**,
remember **DNS**: pods must be allowed to reach kube-dns on UDP/TCP 53, or nothing resolves. Try it:
add `"Egress"` to `default-deny-ingress`'s `policyTypes`, watch everything break, then write a
policy allowing egress to `k8s-app: kube-dns` in `kube-system` on port 53, plus app → redis on 6379.

## ✅ Checkpoint

The game works through the Ingress, but the toolbox can't reach Redis.
