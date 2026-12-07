# 20. RBAC and pod security

Two separate questions:

1. **RBAC**: *who* (a user, group or ServiceAccount) can do *what* (verbs) to *which*
   resources, *where* (a namespace, or cluster-wide)?
2. **Pod security**: what are pods themselves allowed to do on the node (run as root, mount the
   host filesystem, gain privileges)?

## RBAC objects

| Object | Scope | Purpose |
|---|---|---|
| `Role` | namespace | a set of permissions |
| `ClusterRole` | cluster | permissions cluster-wide, or a reusable template |
| `RoleBinding` | namespace | grant a Role/ClusterRole to subjects **in one namespace** |
| `ClusterRoleBinding` | cluster | grant a ClusterRole **everywhere** |
| `ServiceAccount` | namespace | an identity for pods and automation (CI, controllers) |

## Step 1: a least-privilege deployer identity (what CI should use)

Create `k8s/rbac.yaml`:

<!-- file: k8s/rbac.yaml -->
```yaml
# Identity the app pods run as. The app never calls the k8s API, so don't even mount a token.
apiVersion: v1
kind: ServiceAccount
metadata:
  name: reflex
  namespace: reflex
automountServiceAccountToken: false
---
# Identity for a CI/CD pipeline that only rolls out new images.
apiVersion: v1
kind: ServiceAccount
metadata:
  name: deployer
  namespace: reflex
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: deployer
  namespace: reflex
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list", "watch", "patch", "update"]
  - apiGroups: ["apps"]
    resources: ["replicasets"]
    verbs: ["get", "list", "watch"]
  - apiGroups: [""]            # "" = the core API group (pods, services, secrets...)
    resources: ["pods"]
    verbs: ["get", "list", "watch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: deployer
  namespace: reflex
subjects:
  - kind: ServiceAccount
    name: deployer
    namespace: reflex
roleRef:
  kind: Role
  name: deployer
  apiGroup: rbac.authorization.k8s.io
```

```bash
kubectl apply -f k8s/rbac.yaml
SA=system:serviceaccount:reflex:deployer
kubectl auth can-i patch deployments --as=$SA          # yes
kubectl auth can-i delete pods --as=$SA                # no
kubectl auth can-i get secrets --as=$SA                # no
kubectl auth can-i patch deployments --as=$SA -n default   # no: the Role only applies in reflex
kubectl auth can-i --list --as=$SA
kubectl set image deploy/reflex app=reflex:1.0 --as=$SA     # allowed
kubectl delete pod --all --as=$SA                           # Forbidden
kubectl set image deploy/reflex app=reflex:2.0              # put it back (as yourself)
```

## Step 2: built-in ClusterRoles for humans

```bash
kubectl get clusterroles | grep -E '^(view|edit|admin|cluster-admin) '
kubectl create rolebinding jane-view --clusterrole=view --user=jane
kubectl auth can-i list pods --as=jane         # yes
kubectl auth can-i get secrets --as=jane       # no: "view" excludes secrets on purpose
kubectl auth can-i list pods --as=jane -n kube-system   # no
kubectl delete rolebinding jane-view
```

> 🔍 On EKS, IAM users/roles map to Kubernetes users/groups (EKS **access entries**). Then
> these same RoleBindings decide what they can do. You'll set that up in ch. 38.

## Step 3: run the app as the `reflex` ServiceAccount

In `k8s/deployment.yaml`, at pod level (sibling of `containers:`):

```yaml
      serviceAccountName: reflex
```

## Step 4: Pod Security Standards

Kubernetes has three built-in levels, enforced per namespace by **Pod Security Admission**:
`privileged` (anything goes), `baseline` (blocks obvious escalations), and `restricted` (hardened
best practice). First, see what would break if you turned on `restricted`:

```bash
kubectl label --dry-run=server --overwrite ns reflex pod-security.kubernetes.io/enforce=restricted
```

It lists every violation: runs as root, privilege escalation allowed, capabilities not dropped,
no seccomp profile. Let's fix them.

## Step 5: harden the app

In `k8s/deployment.yaml`, add at **pod** level (sibling of `containers:`):

```yaml
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000              # the image's "node" user. See the note below.
        runAsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
```

And at **container** level (inside the `app` container):

```yaml
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true     # the app never writes to disk; an attacker can't either
            capabilities:
              drop: ["ALL"]
```

> 🔍 **Why `runAsUser: 1000`?** The Dockerfile says `USER node`, a *name*. With `runAsNonRoot`
> the kubelet must verify the user isn't root, and it can't resolve names. Without a numeric
> UID you get `CreateContainerConfigError: image has non-numeric user (node), cannot verify user
> is non-root`. Try removing `runAsUser` to see it for yourself. Some teams use `USER 1000` in the
> Dockerfile for this reason.

## Step 6: harden Redis

In `k8s/redis.yaml`, StatefulSet pod spec (sibling of `containers:`):

```yaml
      securityContext:
        runAsNonRoot: true
        runAsUser: 999          # the "redis" user in the redis:alpine image
        runAsGroup: 999
        fsGroup: 999            # volumes get this group, so Redis can write /data
        seccompProfile:
          type: RuntimeDefault
```

And inside the `redis` container:

```yaml
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
```

## Step 7: harden the Jobs

Add the same pod-level block to `k8s/job-seed.yaml` and `k8s/cronjob-report.yaml` (inside
`template.spec`, sibling of `containers:`), using `runAsUser: 65534` (the conventional "nobody"
user: curl doesn't care who it runs as), and the same container-level block to the curl containers.

## Step 8: enforce it

Add labels to `k8s/namespace.yaml`:

```yaml
metadata:
  name: reflex
  labels:
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/warn: restricted
```

```bash
kubectl apply -f k8s/namespace.yaml -f k8s/deployment.yaml -f k8s/redis.yaml
kubectl rollout status deploy reflex && kubectl rollout status sts redis
kubectl run bad --image=busybox:1.36 -- sleep 3600     # rejected: violates "restricted"
```

## Step 9: a compliant debug toolbox

Quick `kubectl run busybox` pods no longer work in this namespace. Keep a hardened toolbox
instead. Create `k8s/toolbox.yaml`:

<!-- file: k8s/toolbox.yaml -->
```yaml
apiVersion: v1
kind: Pod
metadata:
  name: toolbox
  namespace: reflex
  labels:
    role: toolbox
spec:
  securityContext:
    runAsNonRoot: true
    runAsUser: 65534
    seccompProfile: { type: RuntimeDefault }
  containers:
    - name: toolbox
      image: curlimages/curl:8.11.1
      command: ["sleep", "infinity"]
      securityContext:
        allowPrivilegeEscalation: false
        capabilities: { drop: ["ALL"] }
```

```bash
kubectl apply -f k8s/toolbox.yaml
kubectl exec -it toolbox -- sh
  curl -s reflex/api/scores; echo
  nslookup redis
  exit
```

Use `kubectl exec -it toolbox -- sh` from now on wherever earlier chapters used `kubectl run tmp ... busybox`.

## ✅ Checkpoint

- `kubectl get ns reflex --show-labels` shows `enforce=restricted` and everything in the namespace is Running.
- `kubectl exec deploy/reflex -- id` prints `uid=1000`, and `kubectl exec deploy/reflex -- touch /x` fails (read-only filesystem).

## 🧪 Exercise

Give the `deployer` ServiceAccount a real token (`kubectl create token deployer --duration=1h`)
and build a kubeconfig for it (`kubectl config set-credentials`, `set-context`). Use it to roll
out an image. This is exactly what a CI system's credentials would look like.
