# 27. Prometheus and Grafana with Compose

## How Prometheus works

```
  app /metrics  ◄──── scrape every 15s ──── Prometheus ──── PromQL ────► Grafana dashboards
  (text format)                              (time-series DB)  │
                                                               └── alert rules ──► Alertmanager ──► Slack/PagerDuty/email
```

- **Pull model**: Prometheus scrapes HTTP endpoints. Apps just expose `/metrics`.
- Metric types: **counter** (only goes up: requests served), **gauge** (up and down: memory),
  **histogram** (bucketed observations: latency).
- Every series is a metric name + labels: `http_request_duration_seconds_count{route="/api/scores",status="201"}`.

Look at what the app exposes (run it with Compose from ch. 5):

```bash
docker compose up -d
curl -s localhost:3000/metrics | grep -v '^#' | grep -E 'http_request|reflex_' | head -20
```

## Step 1: Prometheus config

Create `monitoring/prometheus/prometheus.yml`:

<!-- file: monitoring/prometheus/prometheus.yml -->
```yaml
global:
  scrape_interval: 15s
  evaluation_interval: 15s     # how often alert rules are evaluated

rule_files:
  - /etc/prometheus/alerts.yml

scrape_configs:
  - job_name: reflex
    static_configs:
      - targets: ["app:3000"]  # Compose service name; path defaults to /metrics
  - job_name: prometheus
    static_configs:
      - targets: ["localhost:9090"]
```

Create `monitoring/prometheus/alerts.yml`:

<!-- file: monitoring/prometheus/alerts.yml -->
```yaml
groups:
  - name: reflex
    rules:
      - alert: ReflexDown
        expr: up{job="reflex"} == 0
        for: 1m                      # must be true for 1m before firing: avoids flapping
        labels:
          severity: critical
        annotations:
          summary: "Reflex target {{ $labels.instance }} is down"
      - alert: ReflexHighErrorRate
        expr: |
          sum(rate(http_request_duration_seconds_count{status=~"5.."}[5m]))
            / sum(rate(http_request_duration_seconds_count[5m])) > 0.05
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "More than 5% of requests are failing"
      - alert: ReflexSlow
        expr: histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m]))) > 0.5
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "p95 latency above 500ms"
```

## Step 2: Grafana provisioning (dashboards as code)

Create `monitoring/grafana/provisioning/datasources/prometheus.yml`:

<!-- file: monitoring/grafana/provisioning/datasources/prometheus.yml -->
```yaml
apiVersion: 1
datasources:
  - name: Prometheus
    uid: prometheus
    type: prometheus
    url: http://prometheus:9090
    isDefault: true
```

Create `monitoring/grafana/provisioning/dashboards/dashboards.yml`:

<!-- file: monitoring/grafana/provisioning/dashboards/dashboards.yml -->
```yaml
apiVersion: 1
providers:
  - name: reflex
    folder: Reflex
    type: file
    options:
      path: /var/lib/grafana/dashboards
```

You'll build the dashboard JSON yourself in step 6, by clicking in the UI and exporting it.
For now, create the empty folder: `mkdir -p monitoring/grafana/dashboards`.

## Step 3: add them to Compose

Add these services to `docker-compose.yml` (under `services:`):

```yaml
  prometheus:
    image: prom/prometheus:v3.5.0
    profiles: ["monitoring"]          # only started with --profile monitoring
    volumes:
      - ./monitoring/prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro
      - ./monitoring/prometheus/alerts.yml:/etc/prometheus/alerts.yml:ro
    ports:
      - "9090:9090"

  grafana:
    image: grafana/grafana:12.1.0
    profiles: ["monitoring"]
    environment:
      GF_SECURITY_ADMIN_PASSWORD: admin   # local lab only
    volumes:
      - ./monitoring/grafana/provisioning:/etc/grafana/provisioning:ro
      - ./monitoring/grafana/dashboards:/var/lib/grafana/dashboards:ro
    ports:
      - "3001:3000"
    depends_on: [prometheus]
```

```bash
docker compose --profile monitoring up -d
```

## Step 4: explore Prometheus

Open http://localhost:9090.

- **Status → Targets**: both `UP`. (If `reflex` is down, check the target name matches the Compose service.)
- **Alerts**: three rules, inactive.

Generate traffic in another terminal:

```bash
while true; do
  curl -s localhost:3000/api/scores >/dev/null
  curl -s -X POST localhost:3000/api/scores -d "{\"name\":\"bot\",\"ms\":$((RANDOM % 400 + 150))}" >/dev/null
  curl -s localhost:3000/nope >/dev/null
  sleep 0.2
done
```

Run these in the **Query** tab (switch to the **Graph** view):

```promql
up                                                     # 1 = scrape succeeded
http_request_duration_seconds_count                    # raw counters: only ever go up
rate(http_request_duration_seconds_count[1m])          # per-second rate: what you actually graph
sum by (route) (rate(http_request_duration_seconds_count[1m]))
sum by (status) (rate(http_request_duration_seconds_count[1m]))
histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))   # p95 latency
increase(reflex_scores_submitted_total[5m])            # scores in the last 5 minutes
process_resident_memory_bytes / 1024 / 1024            # memory in MiB
```

> 🔍 **Never graph a raw counter.** It only goes up and resets to 0 on restart. `rate()` turns it
> into "per second" and handles resets. This is the #1 PromQL mistake.

## Step 5: fire an alert

```bash
docker compose stop app
```

Watch **Alerts**: `ReflexDown` goes *Pending* (condition true, waiting out `for: 1m`), then
*Firing*. `docker compose start app` and it resolves. (Routing alerts to Slack/email is
Alertmanager's job. You'll get it for free with the stack in chapter 28.)

## Step 6: build a dashboard in Grafana

Open http://localhost:3001 (admin/admin). **Dashboards → New → New dashboard → Add visualization → Prometheus**.

Create these panels (one query each; set the unit under *Standard options → Unit*):

| Panel title | Query | Unit | Legend |
|---|---|---|---|
| Requests per second | `sum by (route) (rate(http_request_duration_seconds_count[1m]))` | requests/sec | `{{route}}` |
| p95 latency | `histogram_quantile(0.95, sum by (le, route) (rate(http_request_duration_seconds_bucket[5m])))` | seconds | `{{route}}` |
| 5xx error ratio | `sum(rate(http_request_duration_seconds_count{status=~"5.."}[5m])) / sum(rate(http_request_duration_seconds_count[5m]))` | percent (0.0-1.0) | |
| Scores per minute | `sum(rate(reflex_scores_submitted_total[1m])) * 60` | short | |
| Memory per instance | `process_resident_memory_bytes` | bytes | `{{instance}}` |
| Event loop lag p99 | `nodejs_eventloop_lag_p99_seconds` | seconds | `{{instance}}` |

Save it as "Reflex". Then **make it code**: dashboard **Settings (gear) → JSON Model**, copy all
of it, and save it as `monitoring/grafana/dashboards/reflex.json`. Delete the dashboard in the
UI, then `docker compose --profile monitoring restart grafana`: it comes back from the file, in
the "Reflex" folder.

> 🔍 **Why dashboards as code?** UI-built dashboards get lost when Grafana is rebuilt, and
> nobody can review changes to them. JSON in Git gets versioned, code-reviewed and provisioned
> automatically, and you'll reuse this exact file on Kubernetes next chapter.

## Step 7: the four golden signals

Your dashboard now covers Google SRE's **golden signals**: **latency** (p95), **traffic**
(req/s), **errors** (5xx ratio) and **saturation** (memory, event-loop lag). When someone asks
"how would you monitor a service?", start there.

## ✅ Checkpoint

Prometheus shows both targets UP, `ReflexDown` fired and resolved, and your dashboard
reloads from `monitoring/grafana/dashboards/reflex.json`.

`docker compose --profile monitoring down` when done.
