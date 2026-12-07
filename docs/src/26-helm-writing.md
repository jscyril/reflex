# 26. Writing your own chart

Now you'll package Reflex as a Helm chart: one install command gives you the app, Redis,
Ingress, HPA, PDB and (optionally) monitoring, configurable per environment.

## Step 1: scaffold and look

```bash
helm create /tmp/scaffold && find /tmp/scaffold -type f    # see what helm generates
```

Read `/tmp/scaffold/templates/deployment.yaml` and `_helpers.tpl`. We'll write ours from scratch,
smaller, so you understand every line. Delete the scaffold when you're done reading it.

Final layout:

```
helm/reflex/
├── Chart.yaml
├── values.yaml
├── templates/
│   ├── _helpers.tpl
│   ├── NOTES.txt
│   ├── serviceaccount.yaml
│   ├── secret.yaml
│   ├── deployment.yaml
│   ├── service.yaml
│   ├── ingress.yaml
│   ├── hpa.yaml
│   ├── pdb.yaml
│   ├── redis.yaml
│   ├── servicemonitor.yaml
│   └── tests/test-connection.yaml
```

## Step 2: Chart.yaml

<!-- file: helm/reflex/Chart.yaml -->
```yaml
apiVersion: v2
name: reflex
description: Reaction-time game with a Redis leaderboard
type: application
version: 0.1.0        # the CHART's version: bump it when templates/values change
appVersion: "1.0"     # the APP's version: used as the default image tag
```

## Step 3: values.yaml (the chart's interface)

<!-- file: helm/reflex/values.yaml -->
```yaml
image:
  repository: reflex
  tag: ""                  # empty = use Chart.appVersion
  pullPolicy: IfNotPresent

replicaCount: 2            # ignored when autoscaling.enabled

service:
  type: ClusterIP
  port: 80

ingress:
  enabled: true
  className: traefik
  annotations: {}
  host: reflex.localtest.me
  tls: []                  # e.g. [{secretName: reflex-tls, hosts: [reflex.localtest.me]}]

resources:
  requests:
    cpu: 50m
    memory: 64Mi
  limits:
    memory: 128Mi

autoscaling:
  enabled: true
  minReplicas: 2
  maxReplicas: 8
  targetCPUUtilizationPercentage: 60

pdb:
  enabled: true
  minAvailable: 1

redis:
  enabled: true            # false = app keeps scores in memory
  image: redis:7-alpine
  storage: 1Gi
  storageClass: ""         # "" = the cluster's default StorageClass
  resources:
    requests:
      cpu: 50m
      memory: 64Mi
    limits:
      memory: 192Mi

metrics:
  serviceMonitor:
    enabled: false         # needs the Prometheus Operator CRDs (ch. 28)
    labels: {}

podSecurityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  seccompProfile:
    type: RuntimeDefault

securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities:
    drop: ["ALL"]
```

## Step 4: helpers

`templates/_helpers.tpl` holds named templates (files starting with `_` aren't rendered as objects):

<!-- file: helm/reflex/templates/_helpers.tpl -->
```
{{/* Resource name prefix: the release name, or release-chart if they differ. Max 63 chars (DNS limit). */}}
{{- define "reflex.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{/* Labels on every object. Recommended keys: https://kubernetes.io/docs/concepts/overview/working-with-objects/common-labels/ */}}
{{- define "reflex.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/version: {{ .Values.image.tag | default .Chart.AppVersion | quote }}
{{ include "reflex.selectorLabels" . }}
{{- end -}}

{{/* Selector labels: must never change after the first install (selectors are immutable). */}}
{{- define "reflex.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}
```

> 🔍 **Template syntax crash course:** `{{ .Values.x }}` inserts a value. `{{-` / `-}}` trim
> whitespace on that side. `|` pipes into functions (`quote`, `default`, `toYaml`, `nindent`).
> `include "name" .` renders a named template with the current context `.`.

## Step 5: ServiceAccount and Redis password Secret

<!-- file: helm/reflex/templates/serviceaccount.yaml -->
```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: {{ include "reflex.fullname" . }}
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
automountServiceAccountToken: false
```

<!-- file: helm/reflex/templates/secret.yaml -->
```yaml
{{- if .Values.redis.enabled }}
{{- $name := printf "%s-redis" (include "reflex.fullname" .) }}
{{- /* Reuse the existing password on upgrade; otherwise every upgrade would generate a new one and break Redis auth. */}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace $name }}
apiVersion: v1
kind: Secret
metadata:
  name: {{ $name }}
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
type: Opaque
data:
  password: {{ if $existing }}{{ index $existing.data "password" }}{{ else }}{{ randAlphaNum 32 | b64enc }}{{ end }}
{{- end }}
```

> 🔍 **`lookup`** queries the live cluster at install time. It returns nothing during
> `helm template`, so the rendered password changes every time you run `helm template`. That's
> expected.

## Step 6: the Deployment

<!-- file: helm/reflex/templates/deployment.yaml -->
```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "reflex.fullname" . }}
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
spec:
  {{- if not .Values.autoscaling.enabled }}
  replicas: {{ .Values.replicaCount }}
  {{- end }}
  selector:
    matchLabels:
      {{- include "reflex.selectorLabels" . | nindent 6 }}
  strategy:
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  template:
    metadata:
      labels:
        {{- include "reflex.selectorLabels" . | nindent 8 }}
    spec:
      serviceAccountName: {{ include "reflex.fullname" . }}
      securityContext:
        {{- toYaml .Values.podSecurityContext | nindent 8 }}
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              {{- include "reflex.selectorLabels" . | nindent 14 }}
      containers:
        - name: app
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}"
          imagePullPolicy: {{ .Values.image.pullPolicy }}
          ports:
            - name: http
              containerPort: 3000
          env:
            - name: APP_VERSION
              value: {{ .Values.image.tag | default .Chart.AppVersion | quote }}
            {{- if .Values.redis.enabled }}
            - name: REDIS_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: {{ include "reflex.fullname" . }}-redis
                  key: password
            - name: REDIS_URL
              value: "redis://:$(REDIS_PASSWORD)@{{ include "reflex.fullname" . }}-redis:6379"
            {{- end }}
          startupProbe:
            httpGet: { path: /health, port: http }
            periodSeconds: 2
            failureThreshold: 15
          livenessProbe:
            httpGet: { path: /health, port: http }
            periodSeconds: 10
          readinessProbe:
            httpGet: { path: /ready, port: http }
            periodSeconds: 5
            failureThreshold: 2
          lifecycle:
            preStop:
              exec:
                command: ["sleep", "5"]
          resources:
            {{- toYaml .Values.resources | nindent 12 }}
          securityContext:
            {{- toYaml .Values.securityContext | nindent 12 }}
```

## Step 7: Service, Ingress, HPA, PDB

<!-- file: helm/reflex/templates/service.yaml -->
```yaml
apiVersion: v1
kind: Service
metadata:
  name: {{ include "reflex.fullname" . }}
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
spec:
  type: {{ .Values.service.type }}
  selector:
    {{- include "reflex.selectorLabels" . | nindent 4 }}
  ports:
    - name: http
      port: {{ .Values.service.port }}
      targetPort: http
```

<!-- file: helm/reflex/templates/ingress.yaml -->
```yaml
{{- if .Values.ingress.enabled }}
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: {{ include "reflex.fullname" . }}
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
  {{- with .Values.ingress.annotations }}
  annotations:
    {{- toYaml . | nindent 4 }}
  {{- end }}
spec:
  ingressClassName: {{ .Values.ingress.className }}
  {{- with .Values.ingress.tls }}
  tls:
    {{- toYaml . | nindent 4 }}
  {{- end }}
  rules:
    - {{- with .Values.ingress.host }}
      host: {{ . }}
      {{- end }}
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: {{ include "reflex.fullname" . }}
                port:
                  name: http
{{- end }}
```

> 🔍 **`with`** both checks that a value is non-empty *and* changes `.` to that value inside
> the block. Here, an empty `host` (used on EKS with no domain) means the rule matches any host.

<!-- file: helm/reflex/templates/hpa.yaml -->
```yaml
{{- if .Values.autoscaling.enabled }}
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: {{ include "reflex.fullname" . }}
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: {{ include "reflex.fullname" . }}
  minReplicas: {{ .Values.autoscaling.minReplicas }}
  maxReplicas: {{ .Values.autoscaling.maxReplicas }}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: {{ .Values.autoscaling.targetCPUUtilizationPercentage }}
{{- end }}
```

<!-- file: helm/reflex/templates/pdb.yaml -->
```yaml
{{- if .Values.pdb.enabled }}
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: {{ include "reflex.fullname" . }}
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
spec:
  minAvailable: {{ .Values.pdb.minAvailable }}
  selector:
    matchLabels:
      {{- include "reflex.selectorLabels" . | nindent 6 }}
{{- end }}
```

## Step 8: Redis

<!-- file: helm/reflex/templates/redis.yaml -->
```yaml
{{- if .Values.redis.enabled }}
{{- $name := printf "%s-redis" (include "reflex.fullname" .) }}
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ $name }}
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
data:
  redis.conf: |
    appendonly yes
    maxmemory 100mb
    maxmemory-policy noeviction
---
apiVersion: v1
kind: Service
metadata:
  name: {{ $name }}
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
spec:
  clusterIP: None
  selector:
    app.kubernetes.io/name: {{ $name }}
    app.kubernetes.io/instance: {{ .Release.Name }}
  ports:
    - name: redis
      port: 6379
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: {{ $name }}
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
spec:
  serviceName: {{ $name }}
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: {{ $name }}
      app.kubernetes.io/instance: {{ .Release.Name }}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: {{ $name }}
        app.kubernetes.io/instance: {{ .Release.Name }}
      annotations:
        # Changes when redis.conf changes → pod template changes → Redis restarts with the new config.
        checksum/config: {{ .Values.redis | toJson | sha256sum }}
    spec:
      securityContext:
        runAsNonRoot: true
        runAsUser: 999
        runAsGroup: 999
        fsGroup: 999
        seccompProfile: { type: RuntimeDefault }
      containers:
        - name: redis
          image: {{ .Values.redis.image }}
          command: ["sh", "-c", "exec redis-server /etc/redis/redis.conf --requirepass \"$REDIS_PASSWORD\""]
          env:
            - name: REDIS_PASSWORD
              valueFrom:
                secretKeyRef: { name: {{ $name }}, key: password }
          ports:
            - name: redis
              containerPort: 6379
          readinessProbe:
            exec:
              command: ["sh", "-c", "redis-cli -a \"$REDIS_PASSWORD\" --no-auth-warning ping | grep -q PONG"]
            periodSeconds: 5
          resources:
            {{- toYaml .Values.redis.resources | nindent 12 }}
          securityContext:
            {{- toYaml .Values.securityContext | nindent 12 }}
          volumeMounts:
            - { name: data, mountPath: /data }
            - { name: config, mountPath: /etc/redis }
      volumes:
        - name: config
          configMap:
            name: {{ $name }}
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: ["ReadWriteOnce"]
        {{- with .Values.redis.storageClass }}
        storageClassName: {{ . }}
        {{- end }}
        resources:
          requests:
            storage: {{ .Values.redis.storage }}
{{- end }}
```

## Step 9: ServiceMonitor (used in ch. 28), NOTES and a test

<!-- file: helm/reflex/templates/servicemonitor.yaml -->
```yaml
{{- if .Values.metrics.serviceMonitor.enabled }}
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: {{ include "reflex.fullname" . }}
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
    {{- with .Values.metrics.serviceMonitor.labels }}
    {{- toYaml . | nindent 4 }}
    {{- end }}
spec:
  selector:
    matchLabels:
      {{- include "reflex.selectorLabels" . | nindent 6 }}
  endpoints:
    - port: http
      path: /metrics
      interval: 15s
{{- end }}
```

<!-- file: helm/reflex/templates/NOTES.txt -->
```
Reflex {{ .Values.image.tag | default .Chart.AppVersion }} is deployed as release "{{ .Release.Name }}" in namespace "{{ .Release.Namespace }}".
{{- if and .Values.ingress.enabled .Values.ingress.host }}

Open: http://{{ .Values.ingress.host }}
{{- else }}

Try: kubectl -n {{ .Release.Namespace }} port-forward svc/{{ include "reflex.fullname" . }} 8080:{{ .Values.service.port }}
{{- end }}
```

<!-- file: helm/reflex/templates/tests/test-connection.yaml -->
```yaml
apiVersion: v1
kind: Pod
metadata:
  name: {{ include "reflex.fullname" . }}-test
  labels:
    {{- include "reflex.labels" . | nindent 4 }}
  annotations:
    "helm.sh/hook": test
    "helm.sh/hook-delete-policy": before-hook-creation,hook-succeeded
spec:
  restartPolicy: Never
  securityContext:
    runAsNonRoot: true
    runAsUser: 65534
    seccompProfile: { type: RuntimeDefault }
  containers:
    - name: curl
      image: curlimages/curl:8.11.1
      command: ["curl", "-sf", "http://{{ include "reflex.fullname" . }}:{{ .Values.service.port }}/ready"]
      securityContext:
        allowPrivilegeEscalation: false
        capabilities: { drop: ["ALL"] }
```

## Step 10: lint, render, install

Tear down the Kustomize version first so the two don't fight over names:

```bash
kubectl delete -k k8s/overlays/prod     # this deletes the reflex namespace itself, and everything in it, PVCs included
```

```bash
helm lint helm/reflex
helm template reflex helm/reflex | less                       # read it!
helm template reflex helm/reflex --set redis.enabled=false | grep -c redis   # conditional rendering

kubectl create namespace reflex-helm
kubectl label ns reflex-helm pod-security.kubernetes.io/enforce=restricted
helm install reflex helm/reflex -n reflex-helm
kubectl -n reflex-helm get all,pvc,secret
helm test reflex -n reflex-helm
curl http://reflex.localtest.me/health
```

## Step 11: upgrade and roll back with a real image change

```bash
helm upgrade reflex helm/reflex -n reflex-helm --set image.tag=2.0 --wait
curl -s http://reflex.localtest.me/health          # version 2.0
helm history reflex -n reflex-helm
helm rollback reflex 1 -n reflex-helm --wait
curl -s http://reflex.localtest.me/health          # version 1.0

# prove the Redis password survives upgrades (the lookup trick)
kubectl -n reflex-helm get secret reflex-redis -o jsonpath='{.data.password}'; echo
helm upgrade reflex helm/reflex -n reflex-helm --reuse-values
kubectl -n reflex-helm get secret reflex-redis -o jsonpath='{.data.password}'; echo   # identical
```

## Step 12: per-environment values files

Create `helm/reflex/values-dev.yaml`:

<!-- file: helm/reflex/values-dev.yaml -->
```yaml
autoscaling:
  enabled: false
replicaCount: 1
pdb:
  enabled: false
ingress:
  host: dev.reflex.localtest.me
```

```bash
helm install reflex-dev helm/reflex -n reflex-dev --create-namespace -f helm/reflex/values-dev.yaml
curl http://dev.reflex.localtest.me/health
helm uninstall reflex-dev -n reflex-dev
```

## Step 13: CI validates the chart

Add this job to `.github/workflows/ci.yml`, and add it to the build job's `needs:`
(`needs: [test, validate-manifests]`):

```yaml
  validate-manifests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: azure/setup-helm@v4
      - name: Lint the Helm chart
        run: helm lint helm/reflex
      - name: Validate rendered manifests against Kubernetes schemas
        run: |
          { helm template reflex helm/reflex; kubectl kustomize k8s/overlays/prod; } > rendered.yaml
          docker run --rm -v "$PWD:/w" ghcr.io/yannh/kubeconform:latest \
            -strict -summary -ignore-missing-schemas /w/rendered.yaml
```

`kubeconform` checks every object against the official Kubernetes API schemas: typos like
`contianers:` or a wrong `apiVersion` fail the PR instead of the deploy.

## Step 14: Jenkins deploys with Helm

Add a parameter and a final stage to your `Jenkinsfile`:

```groovy
  parameters {
    booleanParam(name: 'DEPLOY', defaultValue: false, description: 'Helm-deploy to kind after pushing')
  }
```

```groovy
    stage('Deploy to kind') {
      when { allOf { branch 'main'; expression { params.DEPLOY } } }
      steps {
        withCredentials([file(credentialsId: 'kind-kubeconfig', variable: 'KUBECONFIG')]) {
          sh '''helm upgrade --install reflex helm/reflex -n reflex-helm --create-namespace \
                  --set image.repository=$IMAGE --set image.tag=$TAG \
                  --set image.pullPolicy=Always --wait --atomic --timeout 5m'''
        }
      }
    }
```

Then wire up access from the Jenkins container to the kind cluster:

```bash
docker network connect kind jenkins-jenkins-1        # check the name with: docker ps
kind get kubeconfig --name reflex --internal > /tmp/kind-internal.yaml   # uses reflex-control-plane:6443
```

In Jenkins: **Credentials → Add → Secret file**, upload `/tmp/kind-internal.yaml`, ID
`kind-kubeconfig`. Then `rm /tmp/kind-internal.yaml`. Run the `main` branch with **Build with
Parameters → DEPLOY ✅**. Because the image is now pulled from Docker Hub (not `kind load`), make
the Docker Hub repo public, or add an `imagePullSecret`.

## ✅ Checkpoint

`helm install reflex helm/reflex` deploys the entire app, `helm test` passes, and upgrades
keep the Redis password and data.

## 🧪 Exercises

1. Add `podAnnotations: {}` to values and render it into the pod template with `with`/`toYaml`.
2. Add a `values.schema.json` so `helm install --set autoscaling.minReplicas=banana` fails validation.
3. Package and push the chart to GHCR as OCI:
   `helm package helm/reflex && helm push reflex-0.1.0.tgz oci://ghcr.io/<you>/charts`.
