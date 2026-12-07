# 12. Deployments, rollouts and rollbacks

**Deployment** → manages **ReplicaSets** → which manage **Pods**.

- The ReplicaSet keeps N identical pods running (self-healing, scaling).
- The Deployment creates a *new* ReplicaSet for each new version and shifts pods over gradually
  (rolling update), keeping old ReplicaSets around for rollback.

## Step 1: a namespace for the app

Create `k8s/namespace.yaml`:

<!-- file: k8s/namespace.yaml -->
```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: reflex
```

```bash
kubectl apply -f k8s/namespace.yaml
kubectl config set-context --current --namespace=reflex   # make it the default for kubectl
```

## Step 2: the Deployment

Create `k8s/deployment.yaml`:

<!-- file: k8s/deployment.yaml -->
```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: reflex
  namespace: reflex
  labels:
    app: reflex
spec:
  replicas: 3
  selector:                 # which pods this Deployment owns. Must match the template labels below.
    matchLabels:
      app: reflex
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1           # at most 1 extra pod above `replicas` during an update
      maxUnavailable: 0     # never go below `replicas` ready pods: zero-downtime
  template:                 # the pod template: same shape as a Pod's metadata+spec
    metadata:
      labels:
        app: reflex
    spec:
      containers:
        - name: app
          image: reflex:1.0
          imagePullPolicy: IfNotPresent
          ports:
            - name: http
              containerPort: 3000
```

```bash
kubectl apply -f k8s/deployment.yaml
kubectl get deploy,rs,pods            # see all three layers
kubectl get pods -o wide              # spread across both workers
```

Notice the pod names: `reflex-<replicaset-hash>-<random>`.

## Step 3: self-healing and scaling

```bash
kubectl delete pod -l app=reflex --wait=false   # kill them all...
kubectl get pods -w                             # ...and watch new ones appear. Ctrl-C.

kubectl scale deploy reflex --replicas=5
kubectl get pods
kubectl scale deploy reflex --replicas=3        # (imperative: your YAML still says 3, so they agree)
```

> 🔍 **Imperative vs declarative drift:** if you `kubectl scale` to 5 but the YAML says 3, the
> next `kubectl apply` puts it back to 3. In real teams, **Git is the source of truth** and
> manual changes are only for emergencies. That idea, taken all the way, is GitOps (Argo CD, Flux).

## Step 4: a rolling update

Build version 2 and load it:

```bash
docker build -t reflex:2.0 --build-arg APP_VERSION=2.0 .
kind load docker-image reflex:2.0 --name reflex
```

In terminal A, watch:

```bash
kubectl get pods -w
```

In terminal B, change `image: reflex:1.0` → `image: reflex:2.0` in `k8s/deployment.yaml`, then:

```bash
kubectl apply -f k8s/deployment.yaml
kubectl annotate deploy reflex kubernetes.io/change-cause="upgrade to 2.0" --overwrite
kubectl rollout status deploy reflex       # blocks until done: CI uses this to know a deploy succeeded
kubectl get rs                             # old RS scaled to 0, new RS at 3
kubectl rollout history deploy reflex
```

Watch terminal A: one new pod starts, becomes ready, one old pod terminates. Repeat until done.

## Step 5: roll back

```bash
kubectl rollout undo deploy reflex                 # back to the previous revision
kubectl rollout history deploy reflex
kubectl rollout undo deploy reflex --to-revision=2 # or a specific one
```

## Step 6: a broken deploy (this happens at work)

```bash
kubectl set image deploy/reflex app=reflex:9.9     # an image that doesn't exist
kubectl rollout status deploy reflex --timeout=60s # times out
kubectl get pods                                   # one pod in ErrImagePull / ImagePullBackOff
```

Notice **the 3 old pods are still running and serving**. With `maxUnavailable: 0`, a bad
image never takes the app down. That's why rolling-update settings matter.

```bash
kubectl describe pod <the-broken-pod>   # Events: "Failed to pull image ... not found"
kubectl rollout undo deploy reflex
```

Then make the YAML match reality again (`image: reflex:2.0`) and `kubectl apply` it.

## Step 7: other useful rollout commands

```bash
kubectl rollout restart deploy reflex   # recreate all pods (e.g. to pick up a changed ConfigMap/Secret)
kubectl rollout pause deploy reflex     # batch several changes, then:
kubectl rollout resume deploy reflex
```

## ✅ Checkpoint

You've done a zero-downtime rolling update, a rollback, and survived a bad image with no outage.

## 🧪 Exercises

1. Set `maxSurge: 0, maxUnavailable: 1` and roll between 1.0 and 2.0. What's the trade-off?
2. Try `strategy: type: Recreate`. When would you want downtime on purpose? (Hint: two
   versions that can't run side by side, e.g. an incompatible database schema.)
3. Run `kubectl get rs` after many rollouts. Find `revisionHistoryLimit` with `kubectl explain`.
