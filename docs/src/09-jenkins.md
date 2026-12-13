# 9. Jenkins

Jenkins is older than GitHub Actions, self-hosted, and still everywhere in enterprises. Same
ideas, different shape:

| GitHub Actions | Jenkins |
|---|---|
| `.github/workflows/ci.yml` | `Jenkinsfile` |
| workflow / job / step | pipeline / stage / step |
| GitHub-hosted runner | controller + **agents** you run |
| `secrets.X` | Credentials store + `withCredentials` |
| `if:` | `when { }` |
| marketplace actions | plugins |
| `on: pull_request` | Multibranch Pipeline + webhooks |

## Step 1: run Jenkins in Docker

We want Jenkins to run `docker build`, so we give it the docker CLI and mount the host's
Docker socket ("Docker outside of Docker").

Create `jenkins/Dockerfile`:

<!-- file: jenkins/Dockerfile -->
```dockerfile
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
```

Create `jenkins/docker-compose.yml`:

<!-- file: jenkins/docker-compose.yml -->
```yaml
services:
  jenkins:
    build: .
    ports:
      - "8080:8080"
    volumes:
      - jenkins-home:/var/jenkins_home         # all Jenkins state: jobs, plugins, credentials
      - /var/run/docker.sock:/var/run/docker.sock
    group_add:
      - "${DOCKER_GID}"                        # lets the jenkins user use the socket
volumes:
  jenkins-home:
```

```bash
export DOCKER_GID=$(stat -c %g /var/run/docker.sock)
docker compose -f jenkins/docker-compose.yml up -d --build
docker compose -f jenkins/docker-compose.yml exec jenkins docker ps     # works = socket OK
docker compose -f jenkins/docker-compose.yml exec jenkins \
  cat /var/jenkins_home/secrets/initialAdminPassword
```

Open http://localhost:8080, paste the password, choose **Install suggested plugins**, and
create an admin user.

> ⚠️ **Security note:** mounting the Docker socket gives Jenkins root on your machine. Fine for a
> laptop lab. In production you'd use separate build agents (VMs or Kubernetes pods) and tools
> like Kaniko/BuildKit that build images without the socket.

## Step 2: write the Jenkinsfile

Create `Jenkinsfile` in the repo root. Replace `YOUR_DOCKERHUB_USER`.

<!-- file: Jenkinsfile -->
```groovy
pipeline {
  agent any

  environment {
    IMAGE = "docker.io/YOUR_DOCKERHUB_USER/reflex"
    TAG   = "${env.GIT_COMMIT.substring(0, 7)}"
  }

  options {
    timestamps()
    timeout(time: 20, unit: 'MINUTES')
    buildDiscarder(logRotator(numToKeepStr: '20'))
    disableConcurrentBuilds()
  }

  stages {
    stage('Test') {
      // The Dockerfile's "test" stage runs npm test; a failing test fails the build.
      steps { sh 'docker build --target test -t reflex:test-$TAG .' }
    }

    stage('Build') {
      steps { sh 'docker build --build-arg APP_VERSION=$TAG -t $IMAGE:$TAG .' }
    }

    stage('Smoke test') {
      steps {
        // Jenkins itself is in a container, so "localhost:3000" wouldn't reach the app: exec into it instead.
        sh '''
          docker rm -f reflex-smoke 2>/dev/null || true
          docker run -d --name reflex-smoke $IMAGE:$TAG
          for i in $(seq 10); do
            docker exec reflex-smoke wget -qO- localhost:3000/health && exit 0
            sleep 1
          done
          docker logs reflex-smoke; exit 1
        '''
      }
      post { always { sh 'docker rm -f reflex-smoke || true' } }
    }

    stage('Scan') {
      steps {
        sh '''docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy:latest \
              image --exit-code 1 --severity HIGH,CRITICAL --ignore-unfixed $IMAGE:$TAG'''
      }
    }

    stage('Push') {
      when { branch 'main' }
      steps {
        withCredentials([usernamePassword(credentialsId: 'dockerhub',
                                          usernameVariable: 'DH_USER', passwordVariable: 'DH_TOKEN')]) {
          sh '''
            echo "$DH_TOKEN" | docker login -u "$DH_USER" --password-stdin
            docker push $IMAGE:$TAG
          '''
        }
      }
    }
  }

  post {
    always  { sh 'docker image prune -f || true' }
    success { echo "Built $IMAGE:$TAG" }
    failure { echo 'Build failed: open the red stage and read its log.' }
  }
}
```

> 🔍 **Single vs. triple quotes:** `'...'` and `'''...'''` are passed to the shell as-is, so
> `$TAG` is expanded **by the shell** from the environment. `"..."` is a Groovy string, so Groovy
> interpolates it first. Never put secrets in a `"..."` string: Groovy interpolation can leak
> them into logs. Jenkins even warns you about it.

Commit and push the Jenkinsfile.

## Step 3: add the Docker Hub credential

**Manage Jenkins → Credentials → System → Global → Add Credentials**:
- Kind: *Username with password*
- Username: your Docker Hub user; Password: a Docker Hub **access token**
- ID: `dockerhub` (must match `credentialsId` in the Jenkinsfile)

## Step 4: create a Multibranch Pipeline

**New Item → name `reflex` → Multibranch Pipeline**:
- Branch Sources → **Add source → GitHub** (or Git) → repository URL `https://github.com/<you>/reflex.git`
  → **Credentials → Add → Username with password**: your GitHub username + a PAT (read-only
  Contents/Metadata), ID `github`. Without it Jenkins scans anonymously (60 API calls/hour),
  a 1-minute scan burns that fast, and the scan log stalls on "Jenkins-Imposed API Limiter ... Sleeping".
- Build Configuration: by Jenkinsfile, path `Jenkinsfile`
- Scan Multibranch Pipeline Triggers: ✅ Periodically, interval **1 minute**

Save. Jenkins scans the repo, finds `main` (and any branch with a Jenkinsfile), and builds each.
Open `main` → the latest build → **Console Output** and **Pipeline Overview / Stage View**.

> 🔍 **Webhooks vs. polling:** in real setups GitHub sends a webhook to Jenkins on each push.
> Your Jenkins is on localhost, which GitHub can't reach, so we poll. To try webhooks, expose
> Jenkins with `ngrok http 8080` and add `https://<ngrok>/github-webhook/` under the repo's
> Settings → Webhooks.

## Step 5: see `when { branch }` work

```bash
git switch -c jenkins-test && git commit --allow-empty -m "test" && git push -u origin jenkins-test
```

Within a minute Jenkins builds `jenkins-test` too, and **skips** the Push stage. `main` builds push.

## Step 6: compare

Break a test on a branch and push. Both GitHub Actions *and* Jenkins go red. Same pipeline,
two tools. Read both logs side by side.

## ✅ Checkpoint

- The `main` build is green and your Docker Hub repo has a new SHA tag.
- A non-main branch builds but skips Push.

## 🧪 Exercises

1. Add a `parameters { booleanParam(name: 'SKIP_SCAN', defaultValue: false) }` block and a
   `when { not { expression { params.SKIP_SCAN } } }` on the Scan stage. Use **Build with Parameters**.
2. Run Test and Smoke test in **parallel** using a `parallel { stage(...) {...} stage(...) {...} }` block.
3. Back up Jenkins: `docker run --rm -v jenkins_jenkins-home:/data -v $PWD:/backup alpine tar czf /backup/jenkins.tgz /data`.
   (`docker volume ls` for the exact volume name.) Jenkins state is files, and backing it up is your job.

Stop Jenkins when you don't need it: `docker compose -f jenkins/docker-compose.yml stop`.
