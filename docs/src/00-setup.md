# 0. Set up your machine

Install these tools. Commands are for Arch Linux (`pacman`/`yay`); each tool's site has
instructions for other systems.

| Tool | What for | Install (Arch) | Check |
|---|---|---|---|
| git | version control | `sudo pacman -S git` | `git --version` |
| Node.js 22+ | run the app locally | `sudo pacman -S nodejs npm` (or `fnm`) | `node -v` |
| Docker + Compose | containers | `sudo pacman -S docker docker-compose docker-buildx` | `docker version` |
| kubectl | talk to Kubernetes | `sudo pacman -S kubectl` | `kubectl version --client` |
| kind | Kubernetes in Docker | `yay -S kind-bin` | `kind version` |
| helm | Kubernetes package manager | `sudo pacman -S helm` | `helm version` |
| gh | GitHub CLI | `sudo pacman -S github-cli` | `gh --version` |
| aws CLI v2 | AWS | `sudo pacman -S aws-cli-v2` | `aws --version` |
| terraform | infrastructure as code | `yay -S terraform` (or `opentofu`) | `terraform version` |
| tflint | Terraform linter | `yay -S tflint-bin` | `tflint --version` |
| eksctl | create EKS clusters | `yay -S eksctl-bin` | `eksctl version` |
| jq | parse JSON in shell | `sudo pacman -S jq` | `jq --version` |

## Docker without sudo

```bash
sudo systemctl enable --now docker
sudo usermod -aG docker $USER
newgrp docker            # or log out and back in
docker run --rm hello-world
```

> 🔍 **Why:** the `docker` group lets you talk to the Docker daemon socket
> (`/var/run/docker.sock`). Being in that group is effectively root on the machine: anyone who
> can start containers can mount `/` into one. Remember that when you see the socket mounted
> into Jenkins in chapter 9.

## Shell quality of life (optional but you'll thank yourself)

Add to `~/.zshrc`:

```bash
source <(kubectl completion zsh)
alias k=kubectl
compdef k=kubectl
export KUBE_EDITOR=nvim   # or code --wait, nano...
```

## Accounts you'll need

- **GitHub** (free): chapters 7–8.
- **Docker Hub** (free): chapter 6.
- **AWS** (needs a card): chapters 32+. Don't create it until you get there.

## ✅ Checkpoint

Every "Check" command in the table prints a version, and `docker run --rm hello-world` prints
"Hello from Docker!".
