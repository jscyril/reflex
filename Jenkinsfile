pipeline {
  agent any

  environment {
    IMAGE = "docker.io/jscyril1/reflex"
    TAG = "${env.GIT_COMMIT.substring(0, 7)}"
  }

  parameters {
    booleanParam(name: 'SKIP_SCAN', defaultValue: false, description: 'Skip the Trivy scan')
  }

  options {
    timestamps()
    timeout(time: 20, unit: 'MINUTES')
    buildDiscarder(logRotator(numToKeepStr: '20'))
    disableConcurrentBuilds()
  }

  stages {
    stage('Build') {
      steps { sh 'docker build --build-arg APP_VERSION=$TAG -t $IMAGE:$TAG .' }
    }

    stage('Verify') {
      parallel {
        stage('Test') {
          steps { sh 'docker build --target test -t reflex:test-$TAG .' }
        }
        stage('Smoke Test') {
          steps {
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
      }
    }

    stage('Scan') {
      when { not { expression { params.SKIP_SCAN } } }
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
    always { sh 'docker image prune -f || true' }
    success { echo "Built $IMAGE:$TAG" }
    failure { echo 'Build failed: open the red stage and read its log.' }
  }
}
