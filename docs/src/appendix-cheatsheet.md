# Cheatsheet

## Docker
```bash
docker build -t img:tag .                 docker build --target test .
docker run -d --name c -p 8080:3000 img   docker exec -it c sh
docker logs -f c                          docker inspect c
docker ps -a                              docker rm -f c
docker images                             docker rmi img:tag
docker system df / prune                  docker history img
docker compose up -d --build              docker compose logs -f svc
docker compose ps / down [-v]             docker compose exec svc sh
```

## kubectl
```bash
kubectl get pods -o wide [-w] [-A] [-l app=x]     kubectl describe pod p
kubectl logs p [-c container] [--previous] [-f]   kubectl exec -it p -- sh
kubectl apply -f file.yaml | -k dir               kubectl diff -f | -k
kubectl delete -f file.yaml                       kubectl port-forward svc/s 8080:80
kubectl rollout status|history|undo|restart deploy/d
kubectl scale deploy d --replicas=3               kubectl set image deploy/d app=img:tag
kubectl get events --sort-by=.lastTimestamp       kubectl top pods|nodes
kubectl explain deploy.spec.strategy              kubectl auth can-i verb resource --as=x
kubectl config get-contexts | use-context c       kubectl config set-context --current --namespace=n
kubectl run tmp --rm -it --image=busybox:1.36 --restart=Never -- sh
kubectl create ... --dry-run=client -o yaml       # generate YAML skeletons
kubectl get endpointslices -l kubernetes.io/service-name=s
kubectl drain node --ignore-daemonsets --delete-emptydir-data / uncordon node
```

## Helm
```bash
helm repo add n url && helm repo update     helm search repo x
helm show values chart                       helm template rel chart -f v.yaml
helm upgrade --install rel chart -n ns -f v.yaml --wait --atomic
helm list -A                                 helm history rel -n ns
helm rollback rel N -n ns                    helm get values|manifest rel -n ns
helm uninstall rel -n ns                     helm lint chart / helm test rel
```

## Terraform
```bash
terraform init [-upgrade] [-backend=false] [-migrate-state]
terraform fmt -recursive | validate | test
terraform plan [-var k=v] [-var-file f] [-out tfplan] [-detailed-exitcode] [-destroy]
terraform apply [tfplan] [-replace=addr] [-target=addr]       terraform destroy
terraform output [-raw name]           terraform console
terraform state list | show addr | mv a b | rm addr | pull
terraform import addr id               terraform plan -generate-config-out=gen.tf
terraform workspace list | new x | select x | delete x
terraform -chdir=dir <cmd>             TF_VAR_name=value terraform plan
```
Blocks: `moved { from to }`, `import { to id }`, `removed { from lifecycle { destroy = false } }`,
`lifecycle { prevent_destroy create_before_destroy ignore_changes replace_triggered_by }`.

## AWS CLI
```bash
aws sts get-caller-identity
aws ecr get-login-password | docker login --username AWS --password-stdin <acct>.dkr.ecr.<region>.amazonaws.com
aws eks update-kubeconfig --name reflex
aws ecs describe-services --cluster c --services s
aws logs tail /ecs/reflex --follow
aws ssm start-session --target i-xxxx
```

## PromQL
```promql
up
rate(http_request_duration_seconds_count[1m])
sum by (route) (rate(http_request_duration_seconds_count[1m]))
histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))
increase(kube_pod_container_status_restarts_total[10m])
```
