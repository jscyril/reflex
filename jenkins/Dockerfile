FROM jenkins/jenkins:lts-jdk21
USER root
# docker CLI (talks to the host daemon through the mounted socket), plus kubectl and helm for later
RUN apt-get update && apt-get install -y --no-install-recommends docker-cli curl \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/$(curl -fsSL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl" \
 && chmod +x /usr/local/bin/kubectl \
 && curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash
USER jenkins
# Preinstall the plugins the pipeline needs
RUN jenkins-plugin-cli --plugins workflow-aggregator git github-branch-source \
    credentials-binding timestamper pipeline-stage-view
