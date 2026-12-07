# 28. Prometheus and Grafana on Kubernetes

On Kubernetes nobody hand-writes `scrape_configs`. The standard is **kube-prometheus-stack**:
one Helm chart that installs the **Prometheus Operator**, Prometheus, Alertmanager, Grafana,
node-exporter (node metrics), kube-state-metrics (object state: "how many pods are Pending?")
and dozens of ready-made dashboards and alerts.

The Operator adds CRDs so monitoring config is just more Kubernetes YAML:

| CRD | Meaning |
|---|---|
| `ServiceMonitor` | "scrape the pods behind Services with these labels, on this port" |
| `PodMonitor` | same, selecting pods directly |
| `PrometheusRule` | alerting/recording rules |
| `Prometheus`, `Alertmanager` | the servers themselves, managed by the operator |

## Step 1: install the stack

Create `monitoring/kube-prometheus-stack-values.yaml`:

<!-- file: monitoring/kube-prometheus-stack-values.yaml -->
```yaml
grafana:
  adminPassword: admin                     # lab only. In real life: grafana.admin.existingSecret
  ingress:
    enabled: true
    ingressClassName: traefik
    hosts: [grafana.localtest.me]
  sidecar:
    dashboards:
      enabled: true                        # load dashboards from ConfigMaps labeled grafana_dashboard=1
      searchNamespace: ALL

prometheus:
  prometheusSpec:
    # By default Prometheus only picks up ServiceMonitors/Rules labeled with this Helm release.
    # false = pick up ALL of them, in every namespace. Simpler for a lab.
    serviceMonitorSelectorNilUsesHelmValues: false
    ruleSelectorNilUsesHelmValues: false
    retention: 2d
    resources:
      requests: { cpu: 100m, memory: 400Mi }

# kind runs these control-plane components bound to localhost, so they can't be scraped.
# On a managed cluster (EKS) you can't scrape them either: AWS runs the control plane.
kubeEtcd:              { enabled: false }
kubeControllerManager: { enabled: false }
kubeScheduler:         { enabled: false }
kubeProxy:             { enabled: false }
```

```bash
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo update
helm install kps prometheus-community/kube-prometheus-stack \
  -n monitoring --create-namespace -f monitoring/kube-prometheus-stack-values.yaml
kubectl -n monitoring get pods -w      # wait until all are Running (a minute or two)
kubectl get crd | grep monitoring.coreos.com
```

> 🔍 **Why no `restricted` Pod Security on `monitoring`?** node-exporter needs `hostNetwork`,
> `hostPID` and host filesystem mounts to read node metrics. Some namespaces legitimately need
> privileges. Isolate them and know why.

## Step 2: look around

Open http://grafana.localtest.me (admin/admin) → **Dashboards**. Explore:
- *Kubernetes / Compute Resources / Namespace (Pods)*: pick `reflex-helm`
- *Node Exporter / Nodes*
- *Kubernetes / Compute Resources / Cluster*

Prometheus and Alertmanager UIs:

```bash
kubectl -n monitoring port-forward svc/kps-kube-prometheus-stack-prometheus 9090 &
kubectl -n monitoring port-forward svc/kps-kube-prometheus-stack-alertmanager 9093 &
```

(If the service names differ: `kubectl -n monitoring get svc`.) In Prometheus → Status → Targets,
everything is UP except the Reflex app, which isn't scraped yet.

## Step 3: scrape Reflex with a ServiceMonitor

Your chart already has the template (ch. 26). Turn it on:

```bash
helm upgrade reflex helm/reflex -n reflex-helm --reuse-values --set metrics.serviceMonitor.enabled=true
kubectl -n reflex-helm get servicemonitor
```

Within ~30s a `serviceMonitor/reflex-helm/reflex/0` target appears in Prometheus → Targets, one
entry per pod. Query `sum by (pod) (rate(http_request_duration_seconds_count[1m]))`. The `pod`
and `namespace` labels were added automatically.

Generate traffic:

```bash
while true; do curl -s http://reflex.localtest.me/api/scores >/dev/null; sleep 0.1; done
```

## Step 4: alerts as a PrometheusRule

Create `monitoring/k8s/reflex-rules.yaml`:

<!-- file: monitoring/k8s/reflex-rules.yaml -->
```yaml
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: reflex
  namespace: reflex-helm
spec:
  groups:
    - name: reflex
      rules:
        - alert: ReflexNoReadyPods
          expr: sum(kube_deployment_status_replicas_ready{namespace="reflex-helm", deployment="reflex"}) == 0
          for: 1m
          labels:
            severity: critical
          annotations:
            summary: "Reflex has no ready pods"
        - alert: ReflexPodRestarting
          expr: increase(kube_pod_container_status_restarts_total{namespace="reflex-helm"}[10m]) > 2
          labels:
            severity: warning
          annotations:
            summary: "{{ $labels.pod }} restarted more than twice in 10 minutes"
        - alert: ReflexHighLatency
          expr: histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{namespace="reflex-helm"}[5m]))) > 0.5
          for: 5m
          labels:
            severity: warning
          annotations:
            summary: "Reflex p95 latency above 500ms"
```

Note `kube_deployment_status_replicas_ready` and `kube_pod_container_status_restarts_total`
come from **kube-state-metrics**, not from the app. The cluster tells you about the app's health
from the outside.

```bash
kubectl apply -f monitoring/k8s/reflex-rules.yaml
```

Prometheus → Alerts shows the `reflex` group. Fire one:

```bash
kubectl -n reflex-helm scale sts reflex-redis --replicas=0   # app pods go unready → ReflexNoReadyPods
# watch Prometheus → Alerts, then Alertmanager (localhost:9093)
kubectl -n reflex-helm scale sts reflex-redis --replicas=1
```

## Step 5: your dashboard as a ConfigMap

Reuse the JSON from chapter 27. Grafana's sidecar loads any ConfigMap labeled `grafana_dashboard: "1"`:

```bash
kubectl -n monitoring create configmap reflex-dashboard \
  --from-file=reflex.json=monitoring/grafana/dashboards/reflex.json \
  --dry-run=client -o yaml > monitoring/k8s/reflex-dashboard.yaml
```

Open `monitoring/k8s/reflex-dashboard.yaml` and add under `metadata:`:

```yaml
  labels:
    grafana_dashboard: "1"
```

```bash
kubectl apply -f monitoring/k8s/reflex-dashboard.yaml
```

Refresh Grafana: your "Reflex" dashboard appears. The datasource uid may differ from Compose.
If panels say "datasource not found", edit each panel to use the default Prometheus datasource,
re-export the JSON, and regenerate the ConfigMap.

## Step 6: send alerts somewhere (optional)

Create a free Slack workspace + incoming webhook, then add to your kube-prometheus-stack values:

```yaml
alertmanager:
  config:
    route:
      receiver: slack
      group_by: [alertname, namespace]
      routes:
        - receiver: "null"
          matchers: [alertname = "Watchdog"]   # always-firing heartbeat alert; ignore it
    receivers:
      - name: "null"
      - name: slack
        slack_configs:
          - api_url: https://hooks.slack.com/services/XXX/YYY/ZZZ   # in real life: from a Secret
            channel: "#alerts"
            send_resolved: true
```

`helm upgrade kps prometheus-community/kube-prometheus-stack -n monitoring -f monitoring/kube-prometheus-stack-values.yaml`,
then break Redis again and watch Slack.

## ✅ Checkpoint

- Prometheus scrapes every Reflex pod via the ServiceMonitor.
- `ReflexNoReadyPods` fires when Redis is down and resolves when it's back.
- Your dashboard loads from a ConfigMap.

## 🧪 Exercises

1. Install **Loki** + **Promtail/Alloy** (`grafana/loki-stack` or the `grafana/loki` chart) and query the app's
   logs in Grafana Explore with `{namespace="reflex-helm"}`. Metrics + logs in one place is what
   on-call actually uses.
2. Write a **recording rule** for `sum by (route) (rate(http_request_duration_seconds_count[1m]))`
   named `route:http_requests:rate1m` and use it in the dashboard.
3. Define an **SLO**: "99% of requests under 100ms over 30 days". Write the PromQL for the
   current ratio. Look up "multi-window burn-rate alerts".
