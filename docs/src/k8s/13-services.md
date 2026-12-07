# 13. Services and DNS

Pods come and go, and their IPs change every time. A **Service** gives a stable virtual IP and
DNS name, and load-balances to whichever pods currently match its **label selector** and are **Ready**.

| Type | Reachable from | Use |
|---|---|---|
| `ClusterIP` (default) | inside the cluster | service-to-service traffic |
| `NodePort` | `<any-node-ip>:30000-32767` | debugging, bare-metal, under Ingress controllers |
| `LoadBalancer` | a cloud load balancer's IP | exposing a service on EKS/GKE/AKS |
| Headless (`clusterIP: None`) | DNS returns pod IPs directly | StatefulSets (ch. 16) |

## Step 1: a ClusterIP Service

Create `k8s/service.yaml`:

<!-- file: k8s/service.yaml -->
```yaml
apiVersion: v1
kind: Service
metadata:
  name: reflex
  namespace: reflex
  labels:
    app: reflex
spec:
  type: ClusterIP
  selector:
    app: reflex          # send traffic to pods with this label...
  ports:
    - name: http
      port: 80           # ...the port clients use on the Service
      targetPort: http   # ...forwarded to the container port NAMED "http" (3000)
```

```bash
kubectl apply -f k8s/service.yaml
kubectl get svc reflex
kubectl get endpointslices -l kubernetes.io/service-name=reflex   # the pod IPs behind it
kubectl port-forward svc/reflex 8080:80      # http://localhost:8080
```

## Step 2: DNS from inside the cluster

```bash
kubectl run tmp --rm -it --image=busybox:1.36 --restart=Never -- sh
  wget -qO- reflex/health                              # same namespace: just the name
  wget -qO- reflex.reflex.svc.cluster.local/health     # fully qualified: <svc>.<ns>.svc.cluster.local
  nslookup reflex
  cat /etc/resolv.conf                                 # how short names get expanded
  exit
```

## Step 3: see the in-memory leaderboard problem

```bash
kubectl run tmp --rm -it --image=busybox:1.36 --restart=Never -- sh
  wget -qO- --post-data='{"name":"k8s","ms":222}' reflex/api/scores
  for i in 1 2 3 4 5 6; do wget -qO- reflex/api/scores; echo; done
  exit
```

Some requests show your score, some show `[]`. Each of the 3 pods keeps its own scores in
memory, and the Service load-balances across them. That's the "stateless app" rule in practice:
**state must live outside the pod.** Chapter 16 fixes it with Redis.

## Step 4: selectors are everything

```bash
kubectl label pod <one-reflex-pod> app=broken --overwrite
kubectl get pods --show-labels
kubectl get endpointslices -l kubernetes.io/service-name=reflex
```

The relabeled pod dropped out of the Service, **and** the Deployment created a replacement
(it now sees only 2 pods with `app=reflex`). The orphan keeps running. Delete it:
`kubectl delete pod -l app=broken`.

## Step 5: NodePort

```bash
kubectl expose deploy reflex --name=reflex-np --type=NodePort --port=80 --target-port=3000
kubectl get svc reflex-np                       # note the 3xxxx port
NODE_IP=$(kubectl get node reflex-worker -o jsonpath='{.status.addresses[0].address}')
curl $NODE_IP:<nodeport>/health                 # works: kind nodes are reachable from your host on Linux
kubectl delete svc reflex-np
```

## Step 6: LoadBalancer (and why it stays Pending here)

```bash
kubectl expose deploy reflex --name=reflex-lb --type=LoadBalancer --port=80 --target-port=3000
kubectl get svc reflex-lb      # EXTERNAL-IP: <pending> forever
kubectl delete svc reflex-lb
```

A cloud controller (AWS, GCP...) provisions the actual load balancer. kind has none, so it stays
Pending. (`cloud-provider-kind` can emulate one if you're curious.) On EKS this gives you a real
AWS load balancer.

## ✅ Checkpoint

You can reach the app via `svc/reflex` from another pod by DNS name, and explain why
relabeling a pod removed it from the Service.
