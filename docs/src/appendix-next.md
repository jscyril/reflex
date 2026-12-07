# Where to go next

You've done the core loop. Here's what real teams add on top, roughly in order of how often
you'll meet it at work:

1. **GitOps with Argo CD or Flux**: the cluster pulls its desired state from Git, and CI only
   updates image tags in Git. (ch. 38 exercise 3)
2. **Terraform at scale**: Terragrunt or Terraform Stacks for many environments, policy as code on
   plans (OPA/Conftest, Sentinel), and running Terraform through Atlantis or HCP Terraform.
3. **Secrets management**: External Secrets Operator + AWS Secrets Manager, or Sealed Secrets / SOPS.
4. **cert-manager + external-dns**: automatic TLS certificates and DNS records from Ingress objects.
5. **Logging**: Loki or the EFK/OpenSearch stack; CloudWatch Logs Insights.
6. **Tracing**: OpenTelemetry SDK in the app → Tempo/Jaeger/X-Ray. Add `@opentelemetry/auto-instrumentations-node` to Reflex.
7. **Progressive delivery**: canary and blue/green with Argo Rollouts or Flagger, driven by Prometheus metrics.
8. **Policy as code**: Kyverno or OPA Gatekeeper ("no `latest` tags", "every pod needs resource limits").
9. **Supply-chain security**: sign images with cosign, generate SBOMs with syft, verify at admission.
10. **Service mesh**: Istio, Linkerd or Cilium for mTLS, retries and traffic splitting.
11. **Chaos engineering**: kill things on purpose on a schedule (Chaos Mesh, Litmus, AWS FIS).
12. **Certifications** that match this book: CKA (Kubernetes admin), CKAD, AWS Solutions
    Architect Associate, Terraform Associate.

Good habit: write a short **post-mortem** for every drill you break and fix: what happened, how
you detected it, root cause, fix, and what would prevent it. That's exactly the format teams use
after real incidents.
