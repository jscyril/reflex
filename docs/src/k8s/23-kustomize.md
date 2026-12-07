# 23. Kustomize

You now have a pile of YAML and want **dev** and **prod** variants: different replica counts,
image tags and hostnames, without copy-pasting files. Kustomize (built into `kubectl`) does this
with a **base** plus **overlays** that patch it. No templating language.

## Step 1: restructure the folder

```bash
mkdir -p k8s/base k8s/overlays/dev k8s/overlays/prod k8s/demos
git mv k8s/{namespace,deployment,service,redis,ingress,hpa,pdb,rbac,networkpolicy,quota}.yaml k8s/base/
git mv k8s/configmap.yaml k8s/demos/configmap.yaml.old     # replaced by a generator below
git mv k8s/{pod,sidecar-demo,configfile-demo,oom-demo,toolbox,job-seed,cronjob-report}.yaml k8s/demos/
```

(If `git mv` complains a file isn't tracked, commit first or use plain `mv`.)

Target layout:

```
k8s/
├── kind-config.yaml
├── base/                 everything the app needs, environment-neutral
├── overlays/dev/         small, single replica, dev hostname
├── overlays/prod/        the real thing
└── demos/                scratch pods from earlier chapters
```

## Step 2: check your base Deployment

After chapters 12–20, `k8s/base/deployment.yaml` should look like this. Compare yours line by line
and fix any differences. This is the reference version.

<!-- file: k8s/base/deployment.yaml -->
```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: reflex
  namespace: reflex
  labels:
    app: reflex
spec:
  # no "replicas": the HPA owns the count (ch. 18)
  selector:
    matchLabels:
      app: reflex
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  template:
    metadata:
      labels:
        app: reflex
    spec:
      serviceAccountName: reflex
      terminationGracePeriodSeconds: 30
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app: reflex
      containers:
        - name: app
          image: reflex:1.0
          imagePullPolicy: IfNotPresent
          ports:
            - name: http
              containerPort: 3000
          envFrom:
            - configMapRef:
                name: reflex-config
          env:
            - name: REDIS_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: redis
                  key: password
            - name: REDIS_URL
              value: redis://:$(REDIS_PASSWORD)@$(REDIS_HOST):6379
          startupProbe:
            httpGet: { path: /health, port: http }
            periodSeconds: 2
            failureThreshold: 15
          livenessProbe:
            httpGet: { path: /health, port: http }
            periodSeconds: 10
            failureThreshold: 3
          readinessProbe:
            httpGet: { path: /ready, port: http }
            periodSeconds: 5
            failureThreshold: 2
          resources:
            requests:
              cpu: 50m
              memory: 64Mi
            limits:
              memory: 128Mi
          lifecycle:
            preStop:
              exec:
                command: ["sleep", "5"]
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
```

## Step 3: the base kustomization

Create `k8s/base/kustomization.yaml`:

<!-- file: k8s/base/kustomization.yaml -->
```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - namespace.yaml
  - rbac.yaml
  - deployment.yaml
  - service.yaml
  - redis.yaml
  - ingress.yaml
  - hpa.yaml
  - pdb.yaml
  - networkpolicy.yaml
  - quota.yaml
# Generates the ConfigMap with a content-hash suffix (reflex-config-5f7k2...) and rewrites
# every reference to it. Change a value → new name → the Deployment's pod template changes
# → automatic rolling restart. That fixes the "config change doesn't restart pods" problem from ch. 14.
configMapGenerator:
  - name: reflex-config
    literals:
      - PORT=3000
      - REDIS_HOST=redis
labels:
  - pairs:
      app.kubernetes.io/part-of: reflex
    includeSelectors: false    # never touch selectors: they're immutable on existing Deployments
```

> The TLS block in `ingress.yaml` refers to the `reflex-tls` Secret, which exists only in the
> `reflex` namespace. Remove the `tls:` block from the base and add it back in the prod overlay
> as an exercise, or recreate the Secret in each namespace.

```bash
kubectl kustomize k8s/base | less      # render without applying. Read the output.
```

## Step 4: the dev overlay

Create `k8s/overlays/dev/kustomization.yaml`:

<!-- file: k8s/overlays/dev/kustomization.yaml -->
```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: reflex-dev          # moves EVERYTHING (including the Namespace object) to reflex-dev
resources:
  - ../../base
images:
  - name: reflex
    newTag: "2.0"
patches:
  - target:
      kind: HorizontalPodAutoscaler
      name: reflex
    patch: |
      - op: replace
        path: /spec/minReplicas
        value: 1
      - op: replace
        path: /spec/maxReplicas
        value: 2
  - target:
      kind: Ingress
      name: reflex
    patch: |
      - op: replace
        path: /spec/rules/0/host
        value: dev.reflex.localtest.me
```

## Step 5: the prod overlay

Create `k8s/overlays/prod/kustomization.yaml`:

<!-- file: k8s/overlays/prod/kustomization.yaml -->
```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: reflex
resources:
  - ../../base
images:
  - name: reflex
    newTag: "2.0"              # CI updates this line (kustomize edit set image ...) in a GitOps flow
patches:
  - path: deployment-patch.yaml
```

Create `k8s/overlays/prod/deployment-patch.yaml` (a *strategic merge patch*: a partial object,
matched by kind and name, merged into the base):

<!-- file: k8s/overlays/prod/deployment-patch.yaml -->
```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: reflex
  namespace: reflex        # must match the base object's namespace, or the patch finds no target
spec:
  template:
    spec:
      containers:
        - name: app            # containers are merged by name
          resources:
            requests:
              cpu: 100m
              memory: 96Mi
            limits:
              memory: 192Mi
```

## Step 6: render, diff, apply

```bash
kubectl kustomize k8s/overlays/dev  | grep -E 'namespace:|image:|host:' | sort | uniq -c
kubectl diff -k k8s/overlays/prod          # what WOULD change in the live cluster: use before every apply
kubectl apply -k k8s/overlays/prod         # -k = kustomize

# dev needs its own Secret: Secrets never go through Git
kubectl create namespace reflex-dev --dry-run=client -o yaml | kubectl apply -f -
kubectl -n reflex-dev create secret generic redis --from-literal=password="$(openssl rand -hex 16)"
kubectl apply -k k8s/overlays/dev
kubectl -n reflex-dev get pods
curl http://dev.reflex.localtest.me/health
```

Now change `REDIS_HOST=redis` to anything else in the base, run `kubectl diff -k k8s/overlays/prod`,
and see the ConfigMap name change *and* the Deployment change with it. Revert it.

## ✅ Checkpoint

`kubectl apply -k k8s/overlays/prod` and `-k k8s/overlays/dev` give two independent copies of
the app in two namespaces, at two hostnames.

Clean up dev when done: `kubectl delete -k k8s/overlays/dev`.

## Kustomize vs. Helm (you'll see both at work)

| | Kustomize | Helm |
|---|---|---|
| Approach | patch plain YAML | Go templates + values |
| Packaging/versioning | no | charts, versioned, in repositories |
| Install/upgrade/rollback history | no (`kubectl apply`) | yes (releases) |
| Best for | your own apps, environment variants | distributing software, complex parameterization |

Many teams use both: Helm for third-party software, Kustomize for their own services, or
Kustomize on top of a Helm chart's output.
