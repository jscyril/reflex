# 11. Pods and kubectl

A **Pod** is the smallest thing Kubernetes runs: one or more containers sharing a network
namespace (same IP, `localhost` between them) and volumes. You'll rarely create bare pods in
real life (Deployments create them for you), but you need to understand them first.

## Step 1: imperative (quick and dirty)

```bash
kubectl run reflex --image=reflex:1.0 --port=3000
kubectl get pods
kubectl get pods -o wide            # which node, which IP
kubectl describe pod reflex         # read the Events section at the bottom: always look there first
kubectl logs reflex
kubectl exec -it reflex -- sh       # then: wget -qO- localhost:3000/health ; exit
kubectl port-forward pod/reflex 3000:3000   # http://localhost:3000, Ctrl-C to stop
kubectl delete pod reflex
```

## Step 2: declarative (how you'll always do it)

Generate a starting YAML instead of writing from scratch:

```bash
kubectl run reflex --image=reflex:1.0 --port=3000 --dry-run=client -o yaml
```

Create `k8s/pod.yaml`:

<!-- file: k8s/pod.yaml -->
```yaml
apiVersion: v1          # API group/version of this object type
kind: Pod               # object type
metadata:
  name: reflex
  labels:               # key/values used to SELECT objects. Services and Deployments find pods by label.
    app: reflex
spec:
  containers:
    - name: app
      image: reflex:1.0
      imagePullPolicy: IfNotPresent   # use the image kind loaded; don't try to pull
      ports:
        - containerPort: 3000
      env:
        - name: APP_VERSION
          value: "pod-demo"
```

```bash
kubectl apply -f k8s/pod.yaml
kubectl get pod reflex -o yaml | less     # the full object: your spec + defaults + status
kubectl get pods --show-labels
kubectl get pods -l app=reflex            # select by label
```

> 🔍 **Every k8s object has four top-level fields:** `apiVersion`, `kind`, `metadata`, `spec`.
> Kubernetes adds `status`. You write spec, controllers write status.

## Step 3: pods are mortal

```bash
kubectl delete pod reflex
kubectl get pods        # gone, and nothing brings it back
```

Nobody recreates a bare pod. That's what Deployments are for (next chapter).

## Step 4: multi-container pod (sidecar pattern)

Create `k8s/sidecar-demo.yaml`:

<!-- file: k8s/sidecar-demo.yaml -->
```yaml
apiVersion: v1
kind: Pod
metadata:
  name: sidecar-demo
spec:
  containers:
    - name: app
      image: reflex:1.0
      imagePullPolicy: IfNotPresent
    - name: poller            # shares the pod's network: localhost:3000 is the app container
      image: busybox:1.36
      command: ["sh", "-c", "while true; do wget -qO- localhost:3000/health; echo; sleep 5; done"]
```

```bash
kubectl apply -f k8s/sidecar-demo.yaml
kubectl get pod sidecar-demo          # READY 2/2
kubectl logs sidecar-demo -c poller   # -c picks the container
kubectl delete -f k8s/sidecar-demo.yaml
```

Real sidecars: log shippers, service-mesh proxies (Envoy/Istio), secret fetchers.

## kubectl output tricks you'll use daily

```bash
kubectl get pods -o wide
kubectl get pods -o name
kubectl get pod <p> -o jsonpath='{.status.podIP}'
kubectl get pods -o custom-columns=NAME:.metadata.name,NODE:.spec.nodeName,IP:.status.podIP
kubectl get pods -w                         # watch for changes
kubectl get events --sort-by=.lastTimestamp
```

## ✅ Checkpoint

You can create a pod from YAML, get its logs, exec into it, port-forward to it, and say why
you shouldn't run bare pods in production.
