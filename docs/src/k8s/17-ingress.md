# 17. Ingress

One LoadBalancer per Service gets expensive fast. An **Ingress** is an HTTP(S) router: one
entry point routes by **hostname and path** to many Services, and terminates TLS.

- The **Ingress resource** is just rules (YAML).
- An **Ingress controller** is the software that implements them (Traefik, NGINX, HAProxy, AWS
  Load Balancer Controller...). Without a controller, Ingress objects do nothing.

> 📌 **Industry note:** the community `ingress-nginx` controller was retired in 2026, but you'll
> still find it in many clusters. Its Ingress YAML is the same as here, apart from
> controller-specific annotations. The successor API is **Gateway API** (`Gateway` + `HTTPRoute`);
> see the exercise at the end. We'll use **Traefik**, which supports both.

## Step 1: install Traefik

This is your first `helm install`. Chapter 25 explains Helm properly; for now it's
"apt-get for Kubernetes".

```bash
helm repo add traefik https://traefik.github.io/charts
helm repo update
helm install traefik traefik/traefik -n traefik --create-namespace \
  --set service.type=NodePort \
  --set ports.web.nodePort=30080 \
  --set ports.websecure.nodePort=30443
kubectl -n traefik get pods,svc
kubectl get ingressclass          # "traefik"
```

The NodePorts 30080/30443 are what kind maps to your host's 80/443 (ch. 10's `kind-config.yaml`).

## Step 2: an Ingress for the app

Create `k8s/ingress.yaml`:

<!-- file: k8s/ingress.yaml -->
```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: reflex
  namespace: reflex
spec:
  ingressClassName: traefik
  rules:
    - host: reflex.localtest.me     # *.localtest.me resolves to 127.0.0.1: no /etc/hosts editing
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: reflex
                port:
                  name: http
```

```bash
kubectl apply -f k8s/ingress.yaml
kubectl get ingress
curl http://reflex.localtest.me/health
```

Open http://reflex.localtest.me in your browser and play. That's the full path:
**browser → host:80 → kind node:30080 → Traefik → Service reflex → a Ready pod.**

```bash
curl -H "Host: nope.localtest.me" http://localhost/   # 404 from Traefik: no rule matches that host
```

## Step 3: TLS with a self-signed certificate

```bash
openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout /tmp/tls.key -out /tmp/tls.crt -subj "/CN=reflex.localtest.me" \
  -addext "subjectAltName=DNS:reflex.localtest.me"
kubectl create secret tls reflex-tls --cert=/tmp/tls.crt --key=/tmp/tls.key
rm /tmp/tls.key
```

Add under `spec:` in `k8s/ingress.yaml` (sibling of `rules:`):

```yaml
  tls:
    - hosts: [reflex.localtest.me]
      secretName: reflex-tls
```

```bash
kubectl apply -f k8s/ingress.yaml
curl -k https://reflex.localtest.me/health      # -k: trust the self-signed cert
curl -vk https://reflex.localtest.me/health 2>&1 | grep subject
```

> 🔍 **In real life:** **cert-manager** requests and renews free Let's Encrypt certificates
> automatically and stores them as TLS Secrets like this one. On AWS, the ALB can use ACM certificates instead.

## ✅ Checkpoint

http://reflex.localtest.me and https://reflex.localtest.me (with a browser warning) both serve the game.

## 🧪 Exercises

1. Add a second path rule `/api` that points to the same Service, and read the
   `pathType: Prefix` vs `Exact` docs with `kubectl explain ingress.spec.rules.http.paths.pathType`.
2. **Gateway API:** install the CRDs
   (`kubectl apply -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.3.0/standard-install.yaml`),
   upgrade Traefik with `--set providers.kubernetesGateway.enabled=true --reuse-values`, and write an
   `HTTPRoute` that does the same routing. Compare the two YAMLs.
