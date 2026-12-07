# 24. Troubleshooting drills

This chapter is the job. In an interview or an incident, someone says "the app is down" and you
need a method, not luck.

## The method

```
1. kubectl get pods -o wide            what state? restarts? which node?
2. kubectl describe pod <p>            read EVENTS at the bottom
3. kubectl logs <p> [--previous]       --previous = logs from the crashed container
4. kubectl get events --sort-by=.lastTimestamp
5. Work outward: pod → service → endpoints → ingress → DNS → network policy → node
```

## Status cheat-sheet

| Status | Usual cause | Look at |
|---|---|---|
| `Pending` | no node fits (resources, taints, affinity), PVC unbound, quota | `describe pod` events |
| `ImagePullBackOff` / `ErrImagePull` | wrong image/tag, private registry without credentials | `describe pod` |
| `CrashLoopBackOff` | app exits on start: bad config, missing env, bad command | `logs --previous` |
| `CreateContainerConfigError` | missing ConfigMap/Secret/key, non-numeric user + runAsNonRoot | `describe pod` |
| `OOMKilled` (exit 137) | memory limit too low, or a leak | `describe pod` Last State |
| `Running` but `0/1 READY` | readiness failing: a dependency is down | `describe pod`, the app's `/ready` |
| Running, Ready, still no traffic | Service selector/port mismatch, NetworkPolicy, Ingress rule | `get endpointslices` |

## Drills

Do each drill on a clean, working `k8s/overlays/prod`. **Break it, diagnose it using only the
method above, fix it, and write down the commands that found it.** Restore with
`kubectl apply -k k8s/overlays/prod` after each one.

### Drill 1: bad image tag
```bash
kubectl set image deploy/reflex app=reflex:does-not-exist
```
Expected finding: `ErrImagePull`; Events say the image is not found. Old pods keep serving (why?).

### Drill 2: crash on start
```bash
kubectl patch deploy reflex --type=json -p '[{"op":"add","path":"/spec/template/spec/containers/0/command","value":["node","nope.js"]}]'
```
Expected: `CrashLoopBackOff`. `kubectl logs <pod> --previous` shows `Cannot find module`.

### Drill 3: Service with no endpoints
```bash
kubectl patch svc reflex -p '{"spec":{"selector":{"app":"reflx"}}}'
```
Expected: pods are fine but `curl http://reflex.localtest.me` fails. `kubectl get endpointslices
-l kubernetes.io/service-name=reflex` shows no endpoints. Compare `kubectl get svc reflex -o
jsonpath='{.spec.selector}'` with `kubectl get pods --show-labels`.

### Drill 4: wrong targetPort
```bash
kubectl patch svc reflex --type=json -p '[{"op":"replace","path":"/spec/ports/0/targetPort","value":8080}]'
```
Expected: endpoints exist, but connections are refused. From the toolbox: `curl -v reflex`.

### Drill 5: missing Secret
```bash
kubectl get secret redis -o yaml > /tmp/redis-secret.yaml
kubectl delete secret redis
kubectl rollout restart deploy reflex
```
Expected: new pods in `CreateContainerConfigError` (old ones keep running thanks to maxUnavailable: 0).
Restore: `kubectl apply -f /tmp/redis-secret.yaml` (and delete that file afterwards).

### Drill 6: unschedulable
```bash
kubectl patch deploy reflex --type=json -p '[{"op":"replace","path":"/spec/template/spec/containers/0/resources/requests/cpu","value":"50"}]'
```
Expected: new pod `Pending`, "Insufficient cpu" (or a quota error on the ReplicaSet; find out which one wins).

### Drill 7: the database is down
```bash
kubectl scale sts redis --replicas=0
```
Expected: app pods `0/1 READY`, 0 restarts; Ingress returns 503 or "no available server". Explain
why that's the *correct* behavior.

### Drill 8: NetworkPolicy blocks it
```bash
kubectl delete networkpolicy redis-allow-app
```
Expected: same symptoms as Drill 7, but Redis is Running and Ready. How do you tell them apart?
(`kubectl exec deploy/reflex -- timeout 3 node -e "require('net').connect(6379,'redis').on('connect',()=>{console.log('connected');process.exit()})" || echo "can't connect"`)

### Drill 9: DNS
From the toolbox: `nslookup reflex`, `nslookup reflex.reflex.svc.cluster.local`,
`nslookup kubernetes.default`. Then check CoreDNS: `kubectl -n kube-system get pods -l k8s-app=kube-dns`
and `kubectl -n kube-system logs -l k8s-app=kube-dns`.

### Drill 10: node trouble
```bash
docker stop reflex-worker2       # simulate a node dying
kubectl get nodes -w             # NotReady after ~40s
kubectl get pods -o wide -w      # pods on it get replaced after the eviction timeout (~5 min by default)
docker start reflex-worker2
```

## Power tools

```bash
kubectl debug -it <pod> --image=busybox:1.36 --target=app   # ephemeral debug container sharing the pod's process namespace
kubectl debug node/reflex-worker -it --image=busybox:1.36   # a shell on the node (host fs at /host)
kubectl get pod <p> -o yaml | less                          # the truth, including status.conditions
kubectl top pods --sort-by=memory
kubectl events --for pod/<p>                                # newer, focused event view
```

> `kubectl debug` creates pods that won't pass `restricted` Pod Security, so in the `reflex`
> namespace it'll be rejected. That's a real-world trade-off; teams often keep a break-glass
> procedure for it. Try it in the `default` namespace against a test pod.

Also look at **k9s** (`yay -S k9s`): a terminal UI for clusters that many engineers live in.

## ✅ Checkpoint

You've done all 10 drills and can name the root cause from `describe`, `logs` and `endpointslices` alone.
