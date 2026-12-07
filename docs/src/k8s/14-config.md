# 14. ConfigMaps and Secrets

Same image, different config per environment (ch. 1). In Kubernetes:

- **ConfigMap**: non-sensitive config (hostnames, feature flags, whole config files).
- **Secret**: sensitive values (passwords, tokens, TLS keys). Same mechanics as a ConfigMap,
  but kept out of `kubectl describe` output, can be encrypted at rest in etcd, and
  access-controlled separately with RBAC.

Both can be consumed as **environment variables** or as **files in a volume**.

## Step 1: a ConfigMap

Create `k8s/configmap.yaml`:

<!-- file: k8s/configmap.yaml -->
```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: reflex-config
  namespace: reflex
data:
  PORT: "3000"          # values are always strings: quote numbers
  REDIS_HOST: redis     # the Redis Service you'll create in chapter 16
```

```bash
kubectl apply -f k8s/configmap.yaml
kubectl get configmap reflex-config -o yaml
```

## Step 2: consume it as env vars

In `k8s/deployment.yaml`, add to the `app` container (same level as `ports:`):

```yaml
          envFrom:
            - configMapRef:
                name: reflex-config     # every key becomes an env var
```

```bash
kubectl apply -f k8s/deployment.yaml
kubectl exec deploy/reflex -- env | grep -E 'PORT|REDIS'
```

## Step 3: config changes don't reach running pods (by themselves)

```bash
kubectl patch configmap reflex-config -p '{"data":{"REDIS_HOST":"changed"}}'
kubectl exec deploy/reflex -- env | grep REDIS_HOST     # still "redis"
kubectl rollout restart deploy reflex
kubectl rollout status deploy reflex
kubectl exec deploy/reflex -- env | grep REDIS_HOST     # now "changed"
kubectl apply -f k8s/configmap.yaml                     # put it back
kubectl rollout restart deploy reflex
```

> 🔍 **Why:** env vars are set when the container starts. ConfigMaps mounted as *files* do update
> in place (after up to ~1 minute), but most apps only read config at startup anyway. The common
> fix is putting a hash of the config in the pod template, so a config change triggers a
> rollout. Kustomize (ch. 23) and Helm (ch. 26) both do this for you.

## Step 4: a Secret (created imperatively, never committed)

```bash
kubectl create secret generic redis \
  --from-literal=password="$(openssl rand -hex 16)"
kubectl get secret redis -o yaml                          # data.password is base64...
kubectl get secret redis -o jsonpath='{.data.password}' | base64 -d; echo   # ...which is NOT encryption
kubectl describe secret redis                             # describe hides the value
```

> ⚠️ **Base64 is encoding, not encryption.** Anyone who can `get secrets` in the namespace can
> read them. Never commit Secret YAML to Git. Real-world options:
> - **External Secrets Operator** syncing from AWS Secrets Manager / SSM Parameter Store (most common on AWS)
> - **Sealed Secrets** (encrypted YAML that's safe to commit)
> - **SOPS** (encrypts values in files, used with Helm/Kustomize/Flux)

## Step 5: consume a single Secret key as an env var

Add to the `app` container in `k8s/deployment.yaml`:

```yaml
          env:
            - name: REDIS_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: redis
                  key: password
```

```bash
kubectl apply -f k8s/deployment.yaml
kubectl exec deploy/reflex -- sh -c 'echo ${#REDIS_PASSWORD} chars'   # prove it's there without printing it
```

The app doesn't use Redis yet. Chapter 16 adds Redis and builds `REDIS_URL` from these two values.

## Step 6: mount config as files

Try this in a scratch pod. Create `k8s/configfile-demo.yaml`:

<!-- file: k8s/configfile-demo.yaml -->
```yaml
apiVersion: v1
kind: Pod
metadata:
  name: configfile-demo
  namespace: reflex
spec:
  containers:
    - name: demo
      image: busybox:1.36
      command: ["sh", "-c", "ls -l /etc/config /etc/secret; cat /etc/config/REDIS_HOST; sleep 3600"]
      volumeMounts:
        - name: config
          mountPath: /etc/config
        - name: secret
          mountPath: /etc/secret
          readOnly: true
  volumes:
    - name: config
      configMap:
        name: reflex-config     # each key becomes a file
    - name: secret
      secret:
        secretName: redis
```

```bash
kubectl apply -f k8s/configfile-demo.yaml
kubectl logs configfile-demo
kubectl delete -f k8s/configfile-demo.yaml
```

You'll mount a real config file (`redis.conf`) this way in chapter 16.

## ✅ Checkpoint

The app pods have `PORT`, `REDIS_HOST` and `REDIS_PASSWORD` in their environment, and the
password isn't in any file in your repo.

## 🧪 Exercise

Make a pod reference a ConfigMap that doesn't exist. What status does it get?
(`CreateContainerConfigError`: memorize that one.) What if you add `optional: true` to the reference?
