# 16. StatefulSets and storage

Deployments treat pods as interchangeable cattle. Databases need **stable identity** and
**their own persistent disk**. That's a **StatefulSet**:

| | Deployment | StatefulSet |
|---|---|---|
| Pod names | random (`reflex-7d9f-x2k`) | ordered, stable (`redis-0`, `redis-1`) |
| Storage | shared or none | one PVC **per pod**, re-attached when the pod is rescheduled |
| Start/stop order | any | in order (0, 1, 2...) |
| DNS | via Service only | each pod gets its own name via a headless Service |

## Storage vocabulary

- **PersistentVolume (PV)**: an actual piece of storage (an EBS volume, a host directory...).
- **PersistentVolumeClaim (PVC)**: a pod's *request* for storage ("1Gi, ReadWriteOnce").
- **StorageClass**: how PVs get created automatically when a PVC asks (dynamic provisioning).
  kind ships `standard` (local disk); EKS uses `gp3` (EBS).

```bash
kubectl get storageclass
```

## Step 1: Redis config as a mounted file

Create `k8s/redis.yaml`. It's three objects in one file, separated by `---`:

<!-- file: k8s/redis.yaml -->
```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: redis-config
  namespace: reflex
data:
  redis.conf: |
    appendonly yes
    maxmemory 100mb
    maxmemory-policy noeviction
---
# Headless Service: no virtual IP. DNS "redis" returns the pod IPs, and each pod gets
# a stable name: redis-0.redis.reflex.svc.cluster.local
apiVersion: v1
kind: Service
metadata:
  name: redis
  namespace: reflex
spec:
  clusterIP: None
  selector:
    app: redis
  ports:
    - name: redis
      port: 6379
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: redis
  namespace: reflex
spec:
  serviceName: redis          # the headless Service above
  replicas: 1
  selector:
    matchLabels:
      app: redis
  template:
    metadata:
      labels:
        app: redis
    spec:
      containers:
        - name: redis
          image: redis:7-alpine
          command: ["sh", "-c", "exec redis-server /etc/redis/redis.conf --requirepass \"$REDIS_PASSWORD\""]
          env:
            - name: REDIS_PASSWORD
              valueFrom:
                secretKeyRef: { name: redis, key: password }
          ports:
            - name: redis
              containerPort: 6379
          readinessProbe:
            exec:
              command: ["sh", "-c", "redis-cli -a \"$REDIS_PASSWORD\" --no-auth-warning ping | grep -q PONG"]
            periodSeconds: 5
          resources:
            requests: { cpu: 50m, memory: 64Mi }
            limits: { memory: 192Mi }
          volumeMounts:
            - name: data
              mountPath: /data
            - name: config
              mountPath: /etc/redis
      volumes:
        - name: config
          configMap:
            name: redis-config
  # One PVC per pod, named data-redis-0, data-redis-1, ...
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: ["ReadWriteOnce"]
        resources:
          requests:
            storage: 1Gi
```

```bash
kubectl apply -f k8s/redis.yaml
kubectl get sts,pods,pvc,pv
kubectl exec redis-0 -- sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ping'
```

> 🔍 **`exec` in the command:** `sh -c "exec redis-server ..."` replaces the shell with Redis, so
> Redis is PID 1 and gets SIGTERM directly. Same lesson as the Dockerfile's exec form.

## Step 2: point the app at Redis

In `k8s/deployment.yaml`, extend the `env:` list of the `app` container so it reads:

```yaml
          env:
            - name: REDIS_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: redis
                  key: password
            # $(VAR) expands env vars defined earlier in this container (REDIS_HOST comes from envFrom)
            - name: REDIS_URL
              value: redis://:$(REDIS_PASSWORD)@$(REDIS_HOST):6379
```

```bash
kubectl apply -f k8s/deployment.yaml
kubectl rollout status deploy reflex
kubectl logs deploy/reflex | grep redis     # "redis connected"
```

Repeat the experiment from chapter 13:

```bash
kubectl run tmp --rm -it --image=busybox:1.36 --restart=Never -- sh
  wget -qO- --post-data='{"name":"sts","ms":180}' reflex/api/scores
  for i in 1 2 3 4 5 6; do wget -qO- reflex/api/scores; echo; done   # same answer every time
  exit
```

## Step 3: data survives pod death

```bash
kubectl delete pod redis-0
kubectl get pods -w                 # redis-0 comes back with the SAME name...
kubectl get pvc                     # ...and re-attaches the SAME claim
kubectl port-forward svc/reflex 8080:80   # your score is still on the leaderboard
```

Then delete the whole StatefulSet: `kubectl delete sts redis`. Run `kubectl get pvc`:
**the PVC is still there.** Kubernetes never deletes your data implicitly. Re-apply `k8s/redis.yaml`
and the data comes back.

## Step 4: the readiness drill

```bash
kubectl get pods -w           # terminal A
kubectl scale sts redis --replicas=0     # terminal B
```

Within ~10s the app pods go `0/1 READY` but **don't restart** (liveness only checks the process).

```bash
kubectl get endpointslices -l kubernetes.io/service-name=reflex   # no ready endpoints
kubectl scale sts redis --replicas=1
```

They turn `1/1` again by themselves. If liveness had checked Redis, every app pod would have
been restarted, and a database blip would have turned into a full outage plus restart storm.

> 🔍 **Should you run databases in Kubernetes?** You can, and operators (CloudNativePG, Redis
> operators) make it viable. On AWS most teams use managed services (RDS, ElastiCache) for
> production data and keep the cluster stateless. Know both.

## ✅ Checkpoint

One shared leaderboard across all app pods that survives `kubectl delete pod redis-0`.

## 🧪 Exercise

`kubectl get pvc data-redis-0 -o yaml` and find the PV it's bound to. Then find where that PV's
data physically lives (`kubectl get pv <name> -o yaml`, then `docker exec reflex-worker ls <path>`).
