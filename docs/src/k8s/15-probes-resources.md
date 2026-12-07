# 15. Probes, resources and QoS

Two things every production Deployment has and every tutorial skips: **health probes** and
**resource requests/limits**.

## Probes

| Probe | Question | On failure |
|---|---|---|
| `startupProbe` | has it finished starting? | keeps checking; liveness/readiness wait until it passes |
| `livenessProbe` | is it alive (not deadlocked)? | **container is restarted** |
| `readinessProbe` | can it serve traffic right now? | **removed from Service endpoints** (no restart) |

## Step 1: add probes

In `k8s/deployment.yaml`, add to the `app` container:

```yaml
          startupProbe:
            httpGet: { path: /health, port: http }
            periodSeconds: 2
            failureThreshold: 15        # up to 30s to start before liveness takes over
          livenessProbe:
            httpGet: { path: /health, port: http }   # process-only check: never a dependency
            periodSeconds: 10
            failureThreshold: 3
          readinessProbe:
            httpGet: { path: /ready, port: http }    # dependency-aware check
            periodSeconds: 5
            failureThreshold: 2
```

```bash
kubectl apply -f k8s/deployment.yaml
kubectl describe pod -l app=reflex | grep -A3 -E 'Liveness|Readiness|Startup'
```

## Step 2: watch a liveness failure

Temporarily change the liveness path to `/nope` and apply.

```bash
kubectl get pods -w      # RESTARTS climbs every ~30s
kubectl describe pod <pod>   # Events: "Liveness probe failed: HTTP probe failed with statuscode: 404"
```

Fix the path back to `/health` and apply. (The readiness drill comes in chapter 16, once there's
a Redis to break.)

## Resources

- **requests**: what the scheduler *reserves* on a node. Decides **where** a pod fits.
- **limits**: the hard ceiling. Over the **memory** limit → the container is **OOMKilled**. Over the
  **CPU** limit → it's **throttled** (slowed down, not killed).

## Step 3: add resources

Add to the `app` container:

```yaml
          resources:
            requests:
              cpu: 50m          # 50 millicores = 5% of one CPU core
              memory: 64Mi
            limits:
              memory: 128Mi     # memory limit: yes. CPU limit: deliberately none (see below)
```

> 🔍 **Why no CPU limit?** CPU limits cause throttling even when the node has idle CPU, which
> shows up as mysterious latency. Many teams set CPU *requests* (for scheduling and fairness)
> and memory *limits* (memory can't be throttled, only killed). You'll find both opinions
> at work; know the trade-off.

```bash
kubectl apply -f k8s/deployment.yaml
kubectl describe node reflex-worker | grep -A8 "Allocated resources"
kubectl get pod -l app=reflex -o jsonpath='{.items[0].status.qosClass}'; echo   # Burstable
```

## QoS classes (who gets killed first under node memory pressure)

| Class | When | Eviction order |
|---|---|---|
| `Guaranteed` | every container has requests == limits for CPU *and* memory | last |
| `Burstable` | some requests/limits set | middle |
| `BestEffort` | nothing set | **first** |

## Step 4: OOMKilled on purpose

Create `k8s/oom-demo.yaml`:

<!-- file: k8s/oom-demo.yaml -->
```yaml
apiVersion: v1
kind: Pod
metadata:
  name: oom-demo
  namespace: reflex
spec:
  restartPolicy: Never
  containers:
    - name: hog
      image: reflex:1.0          # reuse our image: it has node
      imagePullPolicy: IfNotPresent
      command: ["node", "-e", "const a=[]; setInterval(() => a.push(Buffer.alloc(10e6, 1)), 100)"]
      resources:
        limits:
          memory: 64Mi
```

```bash
kubectl apply -f k8s/oom-demo.yaml
kubectl get pod oom-demo -w            # Running → OOMKilled
kubectl describe pod oom-demo | grep -A3 "Last State\|State:"   # Reason: OOMKilled, Exit Code: 137
kubectl delete -f k8s/oom-demo.yaml
```

Exit code **137** = 128 + 9 (SIGKILL). You'll see it in incident channels. Now you know it.

## Step 5: Pending because nothing fits

```bash
kubectl run greedy --image=busybox:1.36 --overrides='{"spec":{"containers":[{"name":"greedy","image":"busybox:1.36","command":["sleep","3600"],"resources":{"requests":{"cpu":"100"}}}]}}'
kubectl get pod greedy               # Pending
kubectl describe pod greedy          # "0/3 nodes are available: ... Insufficient cpu"
kubectl delete pod greedy
```

## Step 6: graceful shutdown on rollout

When a pod is deleted, two things happen *in parallel*: it's removed from Service endpoints, and
it gets SIGTERM. If the app exits before every node's kube-proxy has stopped routing to it, a few
requests fail. The standard fix is a short pause before SIGTERM. Add to the `app` container:

```yaml
          lifecycle:
            preStop:
              exec:
                command: ["sleep", "5"]   # let endpoint removal propagate before SIGTERM
```

And at pod level (sibling of `containers:`):

```yaml
      terminationGracePeriodSeconds: 30   # total budget for preStop + shutdown before SIGKILL
```

## ✅ Checkpoint

`kubectl describe pod` shows all three probes and the resources; you've seen a liveness restart,
an OOMKill (exit 137) and an unschedulable Pending pod.
