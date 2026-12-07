# 25. Using other people's charts

**Helm** is the package manager for Kubernetes.

- **Chart**: a package of templated Kubernetes YAML plus default `values.yaml`.
- **Values**: the knobs. Defaults from the chart, overridden by your `-f my-values.yaml` / `--set`.
- **Release**: one installed instance of a chart in a namespace, with a revision history.
- **Repository**: where charts are published (an HTTP index, or an OCI registry like GHCR/ECR).

You already used it for Traefik. Now properly, with `podinfo` (a small demo app used for exactly this).

## Step 1: find and inspect a chart

```bash
helm repo add podinfo https://stefanprodan.github.io/podinfo
helm repo update
helm search repo podinfo
helm show chart podinfo/podinfo
helm show values podinfo/podinfo | less      # ALWAYS read the values before installing anything
```

## Step 2: install with your own values

Create `helm/podinfo-values.yaml`:

<!-- file: helm/podinfo-values.yaml -->
```yaml
replicaCount: 2
ui:
  message: "Hello from my values file"
ingress:
  enabled: true
  className: traefik
  hosts:
    - host: podinfo.localtest.me
      paths:
        - path: /
          pathType: Prefix
resources:
  requests:
    cpu: 10m
    memory: 32Mi
```

```bash
helm install demo podinfo/podinfo -n demo --create-namespace -f helm/podinfo-values.yaml
helm list -A
kubectl -n demo get all
curl http://podinfo.localtest.me
```

## Step 3: upgrade, history, rollback

```bash
helm upgrade demo podinfo/podinfo -n demo -f helm/podinfo-values.yaml --set ui.message="v2 message"
helm history demo -n demo
curl -s http://podinfo.localtest.me | grep message
helm rollback demo 1 -n demo
helm history demo -n demo          # rollback creates a NEW revision (3) that equals revision 1
```

## Step 4: see what Helm actually did

```bash
helm get values demo -n demo           # the values YOU supplied
helm get values demo -n demo --all     # merged with defaults
helm get manifest demo -n demo | less  # the rendered YAML that was applied
kubectl -n demo get secrets -l owner=helm   # release history is stored as Secrets in the namespace
```

## Step 5: render without installing

```bash
helm template demo podinfo/podinfo -f helm/podinfo-values.yaml | less
helm upgrade demo podinfo/podinfo -n demo -f helm/podinfo-values.yaml --dry-run=server   # validate against the cluster
```

Install the `helm-diff` plugin and you get a `kubectl diff` equivalent:

```bash
helm plugin install https://github.com/databus23/helm-diff
helm diff upgrade demo podinfo/podinfo -n demo -f helm/podinfo-values.yaml --set replicaCount=3
```

## Step 6: OCI charts

Many charts are now published to container registries instead of HTTP repos:

```bash
helm show chart oci://ghcr.io/stefanprodan/charts/podinfo
```

## Step 7: clean up

```bash
helm uninstall demo -n demo
kubectl delete ns demo
```

## Flags you'll use in pipelines

| Flag | Meaning |
|---|---|
| `upgrade --install` | install if missing, else upgrade: idempotent, the standard CI command |
| `--wait` | wait until resources are ready |
| `--atomic` | if the upgrade fails, roll back automatically |
| `--timeout 5m` | how long `--wait` waits |
| `--version 1.2.3` | pin the **chart** version: always do this in automation |

## ✅ Checkpoint

You've installed, upgraded, rolled back and uninstalled a release, and can show its rendered manifest.
