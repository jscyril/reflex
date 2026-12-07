# 19. Jobs and CronJobs

- **Job**: run pods until a task *completes* (migrations, backfills, one-off scripts).
- **CronJob**: create a Job on a schedule (backups, reports, cleanup).

## Step 1: a one-off Job to seed the leaderboard

Create `k8s/job-seed.yaml`:

<!-- file: k8s/job-seed.yaml -->
```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: seed-scores
  namespace: reflex
spec:
  backoffLimit: 3                 # retry a failing pod up to 3 times, then mark the Job Failed
  ttlSecondsAfterFinished: 600    # garbage-collect the Job 10 min after it finishes
  template:
    spec:
      restartPolicy: Never        # Jobs need Never or OnFailure (never the default "Always")
      containers:
        - name: seed
          image: curlimages/curl:8.11.1
          command:
            - sh
            - -c
            - |
              for s in alice:250 bob:300 carol:280; do
                curl -sf -X POST http://reflex/api/scores -d "{\"name\":\"${s%%:*}\",\"ms\":${s##*:}}" || exit 1
                echo
              done
```

```bash
kubectl apply -f k8s/job-seed.yaml
kubectl get jobs,pods -l job-name=seed-scores
kubectl logs job/seed-scores
kubectl wait --for=condition=complete job/seed-scores --timeout=60s   # what CI uses to wait for a migration
```

> 🔍 Jobs are **immutable** once created. To run it again: `kubectl delete job seed-scores` then apply again.

## Step 2: a failing Job

Change `http://reflex/` to `http://nope/` in the file, then:

```bash
kubectl delete job seed-scores --ignore-not-found
kubectl apply -f k8s/job-seed.yaml
kubectl get pods -l job-name=seed-scores -w     # several pods, each Error, with growing delays between them
kubectl describe job seed-scores                # "BackoffLimitExceeded"
kubectl delete job seed-scores
```

Change the URL back.

## Step 3: a CronJob

Create `k8s/cronjob-report.yaml`:

<!-- file: k8s/cronjob-report.yaml -->
```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: leaderboard-report
  namespace: reflex
spec:
  schedule: "*/2 * * * *"         # every 2 minutes (min hour day-of-month month day-of-week)
  timeZone: "Etc/UTC"
  concurrencyPolicy: Forbid       # skip a run if the previous one is still going
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 1
  jobTemplate:
    spec:
      backoffLimit: 1
      template:
        spec:
          restartPolicy: Never
          containers:
            - name: report
              image: curlimages/curl:8.11.1
              command: ["sh", "-c", "echo \"Top scores at $(date):\"; curl -sf http://reflex/api/scores"]
```

```bash
kubectl apply -f k8s/cronjob-report.yaml
kubectl get cronjob
kubectl create job --from=cronjob/leaderboard-report report-now   # trigger manually, no waiting
kubectl logs job/report-now
kubectl get jobs -w                                # scheduled runs appear every 2 minutes
kubectl patch cronjob leaderboard-report -p '{"spec":{"suspend":true}}'   # pause it
```

## ✅ Checkpoint

You've run a Job to completion, seen one fail with BackoffLimitExceeded, and triggered a
CronJob by hand.

## 🧪 Exercise

Write a CronJob that backs up Redis daily: run `redis-cli -h redis -a "$REDIS_PASSWORD" --rdb /backup/dump.rdb`
into a PVC. Hint: you'll need the Secret as an env var and a `persistentVolumeClaim` volume.
