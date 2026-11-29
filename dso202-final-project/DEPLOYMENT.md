# SpendWise on Kubernetes: Deployment Documentation

**Project:** DSO202 Final Project: SpendWise expense tracker
**Cluster:** k3s, multi-node, multi-architecture (1 x86 laptop + 3 Raspberry Pis) over a Tailscale network
**Delivery:** GitOps with Argo CD (App of Apps + ApplicationSet), Helm charts
**Observability:** Prometheus, Grafana, prometheus-adapter, metrics-server

This document describes how the application is actually deployed: the infrastructure, every Kubernetes object used and why, how a change gets from Git to the cluster, and how to operate and troubleshoot it. For the original phase-by-phase lab guide, written for kind, see [`instruction.md`](instruction.md).

---

## Contents

1. [Application overview](#1-application-overview)
2. [Infrastructure](#2-infrastructure)
3. [Container images](#3-container-images)
4. [Repository layout](#4-repository-layout)
5. [GitOps delivery with Argo CD](#5-gitops-delivery-with-argo-cd)
6. [Helm charts](#6-helm-charts)
7. [Kubernetes objects used and why](#7-kubernetes-objects-used-and-why)
8. [Networking and Ingress](#8-networking-and-ingress)
9. [Configuration and Secrets](#9-configuration-and-secrets)
10. [Storage](#10-storage)
11. [Scheduling and placement](#11-scheduling-and-placement)
12. [Health checks, self-healing and zero-downtime rollouts](#12-health-checks-self-healing-and-zero-downtime-rollouts)
13. [Autoscaling](#13-autoscaling)
14. [Monitoring](#14-monitoring)
15. [Security](#15-security)
16. [Build and deploy runbook](#16-build-and-deploy-runbook)
17. [Day-2 operations](#17-day-2-operations)
18. [Troubleshooting: problems we hit and their fixes](#18-troubleshooting-problems-we-hit-and-their-fixes)
19. [Changes made outside Git](#19-changes-made-outside-git)
20. [High availability, limitations and future work](#20-high-availability-limitations-and-future-work)

---

## 1. Application overview

SpendWise is a personal-finance application built as **microservices**:

| Component | Count | Technology |
|---|---|---|
| Back-end microservices | 16 | Node.js 22 (auth, user, expense, income, category, budget, recurring, goal, analytics, notification, report, search, currency, audit, ai, file) |
| API Gateway | 1 | Node.js, which checks the JWT, applies rate limits and routes to the services |
| Frontend | 1 | React single-page app served by unprivileged NGINX |
| **Deployments in total** | **18** | |

Supporting platform: **PostgreSQL** (one database per service), **RabbitMQ** (domain events), **Redis** (cache and rate limiting) and **Mailpit** (captures outgoing e-mail).

**How a request flows:**

```
Browser ──► Ingress (NGINX) ──► /api → api-gateway ──► expense-service ──► PostgreSQL (expenses DB)
                              └► /    → frontend                │
                                                                └─ outbox → RabbitMQ ──► budget, analytics,
                                                                                         notification, ai, audit
```

Each service owns its own database. Services never read another service's tables. Cross-service updates travel as events through RabbitMQ: a topic exchange, with one queue per consumer plus retries and a dead-letter queue.

---

## 2. Infrastructure

### 2.1 Cluster: k3s

**k3s** is a lightweight, fully conformant Kubernetes distribution. It was chosen over kind because kind runs every "node" as a container on one machine, so it cannot spread a cluster across several computers. One laptop alone did not have enough RAM for about 45 pods plus monitoring.

| Node | Role | Hardware | Arch | Tailscale IP |
|---|---|---|---|---|
| `server` | control-plane + worker | x86 laptop, 8 cores, 16 GB | amd64 | 100.72.36.73 |
| `pi-1` | worker | Raspberry Pi, 4 cores, 4 GB | arm64 | 100.108.43.96 |
| `pi-2` | worker | Raspberry Pi, 4 cores, 4 GB | arm64 | 100.117.39.97 |
| `pi-3` | worker | Raspberry Pi, 4 cores, 4 GB | arm64 | 100.105.135.73 |

Node labels in use:

| Label | On | Purpose |
|---|---|---|
| `node-role.kubernetes.io/worker=worker` | all | Display only: shows `worker` in `kubectl get nodes` |
| `spendwise/node-index=1` | `server` | Selects the node that holds the stateful workloads (Postgres, RabbitMQ, file/report storage) |
| `kubernetes.io/arch` | all (automatic) | `amd64` or `arm64`, set by the kubelet |
| `kubernetes.io/hostname` | all (automatic) | Used to pin Argo CD and ingress-nginx to `server` |

k3s built-ins that were **disabled** in `/etc/rancher/k3s/config.yaml` on the server:

```yaml
disable:
  - traefik          # we use ingress-nginx instead
  - metrics-server   # deployed by Argo CD instead, so Git is the only owner
```

k3s built-ins that **are used**: the `local-path` StorageClass (node-local volumes), **ServiceLB** (klipper-lb, which gives `LoadBalancer` Services an address on every node), CoreDNS and Flannel (the pod network).

### 2.2 Node network: Tailscale

The laptops and Pis move between networks (hotspot, home Wi-Fi, university Wi-Fi), so their LAN IPs change, and university Wi-Fi often blocks device-to-device traffic. **Tailscale**, a WireGuard mesh VPN, gives every node a **stable `100.x.y.z` address** that works across any network, with encrypted traffic between nodes.

k3s is configured to use only the Tailscale interface:

```bash
# server
curl -sfL https://get.k3s.io | sh -s - server \
  --node-ip 100.72.36.73 --advertise-address 100.72.36.73 --tls-san 100.72.36.73 \
  --flannel-iface tailscale0 --disable traefik --write-kubeconfig-mode 644

# each worker: use the node's OWN IP via $(tailscale ip -4), never a copied value
curl -sfL https://get.k3s.io | K3S_URL=https://100.72.36.73:6443 K3S_TOKEN='<token>' \
  sh -s - agent --node-ip $(tailscale ip -4) --flannel-iface tailscale0
```

Raspberry Pi prerequisite: add `cgroup_memory=1 cgroup_enable=memory` to `/boot/firmware/cmdline.txt` and reboot. Without it the kubelet cannot enforce memory limits.

Ports used between nodes (all inside Tailscale): 6443/TCP for the API server, 10250/TCP for the kubelet, 8472/UDP for Flannel VXLAN.

---

## 3. Container images

| Item | Value |
|---|---|
| Registry | Docker Hub, public repositories |
| Naming | `khemraj9815/<service>:<tag>`, for example `khemraj9815/expense-service:v1.0.0` |
| Architectures | **multi-arch**: `linux/amd64` + `linux/arm64` behind one tag |
| Build script | [`scripts/build-push.sh`](scripts/build-push.sh) |
| Build context | **the repository root**. Dockerfiles copy `shared/common` and the npm lockfile from there |

```bash
bash scripts/build-push.sh all                    # all 18 images
TAG=v1.0.1 bash scripts/build-push.sh frontend    # one image, new tag
```

**Why multi-arch.** The Pis are arm64 and the laptop is amd64. An image built only for x86 crashes on a Pi with `exec format error`. With `docker buildx --platform linux/amd64,linux/arm64`, Docker Hub stores an **image index** (manifest list). When a node pulls the tag, its container runtime (containerd) picks the variant matching its own CPU. The Deployment YAML is identical everywhere.

**Dockerfile design (every service):** multi-stage build (manifests, then deps, then runtime), production dependencies only, `node:22-alpine` base, runs as the non-root `node` user, `tini` as PID 1 for correct signal handling, and a built-in `HEALTHCHECK`.

**Tagging rule.** Never reuse a tag for different code. The charts use `imagePullPolicy: IfNotPresent`, so a node that already has `v1.0.0` keeps its cached copy. Every release gets a new tag, and that tag change in Git is what triggers the rollout.

---

## 4. Repository layout

```
k8s_applicaion/                         ← repository root (GitHub: Rynorbu/k8s_applicaion)
├── services/<name>/                    ← 17 Node.js services (source + Dockerfile)
├── frontend/                           ← React app (source + Dockerfile)
├── shared/common/                      ← shared library used by every service
└── dso202-final-project/
    ├── DEPLOYMENT.md                   ← this document
    ├── instruction.md                  ← original lab guide (kind)
    ├── argocd/
    │   ├── project.yaml                ← AppProject: allowed repos and namespaces
    │   ├── root-app.yaml               ← App of Apps: the only Application applied by hand
    │   └── apps/                       ← child Applications + ApplicationSet
    ├── charts/
    │   ├── microservice/               ← ONE reusable chart for all 18 workloads
    │   ├── platform/                   ← Postgres, RabbitMQ, Redis, Mailpit, ConfigMap, Ingress
    │   └── monitoring-extras/          ← Grafana dashboards + PrometheusRule
    ├── values/
    │   ├── platform.yaml
    │   └── services/<name>.yaml        ← 18 files, one per service
    ├── monitoring/                     ← values for kube-prometheus-stack, prometheus-adapter, metrics-server
    ├── loadtest/k6-job.yaml            ← in-cluster load generator for the HPA demo
    └── scripts/                        ← build-push.sh, create-secrets.sh, release.sh, …
```

---

## 5. GitOps delivery with Argo CD

### 5.1 Principle

**Git is the single source of truth.** Nobody runs `kubectl apply` or `helm install` for the application. A change is a Git commit, and Argo CD pulls the repository, renders the manifests and makes the cluster match. Argo CD runs on `server` and checks Git every 3 minutes.

```
edit values/chart → git commit → git push → Argo CD detects the change → renders Helm → applies → cluster matches Git
```

Every Application uses `syncPolicy.automated` with:
- **`prune: true`:** objects removed from Git are deleted from the cluster.
- **`selfHeal: true`:** manual changes in the cluster (`kubectl edit`, `kubectl scale`) are reverted to what Git says.
- **retry with backoff:** up to 10 attempts, so ordering problems settle by themselves.

### 5.2 App of Apps and sync waves

Only **one** Application is created by hand: `spendwise-root`. It points at `argocd/apps/` and creates everything else. **Sync waves** order the rollout so that dependencies come first:

| Wave | Application | Installs | Why this order |
|---|---|---|---|
| −3 | `metrics-server` | resource metrics API (`metrics.k8s.io`) | CPU/memory HPAs need it |
| −2 | `monitoring` | kube-prometheus-stack: Prometheus Operator, Prometheus, Grafana, kube-state-metrics, node-exporter, **CRDs** | creates the `ServiceMonitor` and `PrometheusRule` types that later charts use |
| −1 | `prometheus-adapter` | custom/external metrics APIs | the custom-metric HPAs need it |
| −1 | `monitoring-extras` | 3 Grafana dashboards, alert rules | needs the CRDs from wave −2 |
| 0 | `platform` | Postgres, RabbitMQ, Redis, Mailpit, ConfigMap, Ingress | the services depend on these |
| 1 | `spendwise-services` (ApplicationSet) | 18 service Applications | last |

Result: **24 Applications** (root + 5 + 18), all `Synced` and `Healthy`.

### 5.3 ApplicationSet: one Application per service

`argocd/apps/services-appset.yaml` uses the **git files generator**. It lists `values/services/*.yaml` and generates one Application per file, all using the same chart:

```yaml
generators:
  - git:
      files: [{ path: dso202-final-project/values/services/*.yaml }]
template:
  metadata: { name: '{{ trimSuffix ".yaml" .path.filename }}' }
  spec:
    source:
      path: dso202-final-project/charts/microservice
      helm: { valueFiles: ['../../values/services/{{ .path.filename }}'] }
```

Adding a 19th service means adding **one values file**. Each service is an **independent Application and Helm release**, with its own sync status, health and history, so a bad change to one service affects only that service.

### 5.4 Argo CD objects

| Object | Name | Why |
|---|---|---|
| `AppProject` | `spendwise` | Security boundary: which Git and Helm repositories may be used, and which namespaces may be deployed to |
| `Application` | `spendwise-root` + 5 children + 18 generated | One unit of delivery each: source (repo/path/chart) and destination (cluster/namespace) |
| `ApplicationSet` | `spendwise-services` | Generates the 18 service Applications from the values files |

---

## 6. Helm charts

Argo CD does not replace Helm. **Argo CD runs `helm template` internally** and applies the output. Helm provides packaging and reuse; Argo CD provides delivery and reconciliation.

| Chart | Type | Releases | Contents |
|---|---|---|---|
| `charts/microservice` | own | **18** | Deployment, Service, HPA, PDB, PVC, ServiceMonitor, `helm test` Pod |
| `charts/platform` | own | 1 | Postgres and RabbitMQ StatefulSets, Redis, Mailpit, ConfigMaps, Services, Ingresses, ServiceMonitors |
| `charts/monitoring-extras` | own | 1 | Grafana dashboard ConfigMap, PrometheusRule |
| kube-prometheus-stack | external (prometheus-community) | 1 | Prometheus Operator, Prometheus, Grafana, exporters, CRDs |
| prometheus-adapter | external | 1 | custom/external metrics API |
| metrics-server | external (kubernetes-sigs) | 1 | resource metrics API |

### 6.1 One shared chart, many values files

`charts/microservice` contains everything common to all services **once**: probes, security context, init container, rollout strategy, topology spread, ServiceMonitor, and how `DATABASE_URL` is built. Each `values/services/<name>.yaml` holds only what differs:

```yaml
# values/services/expense-service.yaml
image: { repository: khemraj9815/expense-service, tag: v1.0.0 }
port: 4003
database: expenses
autoscaling:
  enabled: true
  minReplicas: 2
  maxReplicas: 8
  cpu: { enabled: true, averageUtilization: 80 }
  podsMetrics: [{ name: http_requests_per_second, averageValue: "5" }]
resources:
  requests: { cpu: 100m, memory: 96Mi }
  limits:   { cpu: "1",  memory: 320Mi }
```

**Blast radius:** changing a **values file** affects one service. Changing the **chart templates** affects all 18, so chart changes must be linted and rendered against every values file first (see §16.1). `values.schema.json` rejects invalid values, such as `replicaCount: 50` or `port: 99999`, at lint, template and sync time.

---

## 7. Kubernetes objects used and why

### 7.1 Summary table

| Object | API group | Where | Count | Why it is used |
|---|---|---|---|---|
| **Namespace** | core | `spendwise`, `monitoring`, `argocd`, `ingress-nginx`, `kube-system` | 5 | Isolation and organisation; scope for Secrets, quotas and RBAC; the AppProject allows only these |
| **Deployment** | apps | 18 services + Redis + Mailpit + monitoring + Argo CD | 20 in `spendwise` | **Stateless** workloads: declarative replicas, rolling updates, automatic replacement of failed pods |
| **ReplicaSet** | apps | created by Deployments | | Keeps N identical pods running; one per Deployment revision, which is what makes `kubectl rollout undo` possible |
| **StatefulSet** | apps | `postgres`, `rabbitmq`, Prometheus, Alertmanager, Argo CD controller | 2 in `spendwise` | **Stateful** workloads: stable pod name (`postgres-0`), stable DNS, **one PVC per pod** that follows the pod |
| **DaemonSet** | apps | node-exporter, `svclb-ingress-nginx` | | Runs exactly one pod on **every node**: host metrics and the load-balancer port binding |
| **Pod** | core | everything; plus the `helm test` Pod | 27 in `spendwise` | The smallest deployable unit; `postgres-0` has 2 containers (Postgres + exporter sidecar) |
| **Job** | batch | Helm hooks, the k6 load test | | Run-to-completion tasks (admission cert creation, load generation) |
| **Service (ClusterIP)** | core | one per service + platform | 24 in `spendwise` | Stable virtual IP and DNS name (`expense-service:4003`) in front of changing pod IPs; load balances across replicas |
| **Service (headless)** | core | `postgres-headless`, `rabbitmq-headless` | 2 | `clusterIP: None`; gives StatefulSet pods stable per-pod DNS (`postgres-0.postgres-headless`) |
| **Service (LoadBalancer)** | core | `ingress-nginx-controller` | 1 | External entry point; on k3s, ServiceLB exposes it on ports 80/443 of every node |
| **Ingress** | networking.k8s.io | `spendwise`, `mailpit`, `monitoring-grafana`, `monitoring-prometheus` | 4 | Host- and path-based HTTP routing through one entry point |
| **IngressClass** | networking.k8s.io | `nginx` | 1 | Binds Ingress objects to the ingress-nginx controller |
| **ConfigMap** | core | `spendwise-config`, `postgres-init`, Grafana dashboards | 3+ | Non-secret configuration shared by all services; the DB init script; dashboard JSON |
| **Secret** | core | `spendwise-secrets`, `grafana-admin` | 2 | Passwords, JWT signing key, internal token. **Created by script, never stored in Git** |
| **PersistentVolumeClaim** | core | Postgres, RabbitMQ, file-service, report-service, Prometheus, Grafana | 6 | Requests durable storage that survives pod restarts |
| **PersistentVolume** | core | created dynamically by `local-path` | 6 | The actual disk space on a node |
| **StorageClass** | storage.k8s.io | `local-path` (k3s default) | 1 | Dynamic provisioning: a PVC automatically creates a PV |
| **HorizontalPodAutoscaler** | autoscaling/v2 | api-gateway, expense-service, analytics-service | 3 | Scales replicas on CPU **and custom metrics** (request rate, queue depth) |
| **PodDisruptionBudget** | policy | services with ≥ 2 replicas | 5 | Keeps `minAvailable: 1` during voluntary disruptions (node drain, upgrade) |
| **ServiceAccount** | core | per namespace and component | | Pod identity; app pods set `automountServiceAccountToken: false` |
| **APIService** | apiregistration | `metrics.k8s.io`, `custom.metrics.k8s.io`, `external.metrics.k8s.io` | 3 | Registers metrics-server and prometheus-adapter as extensions of the Kubernetes API, which the HPA reads |
| **CustomResourceDefinition** | apiextensions | Prometheus Operator, Argo CD | | Adds new object types: `ServiceMonitor`, `PrometheusRule`, `Prometheus`, `Application`, … |
| **ServiceMonitor** (CRD) | monitoring.coreos.com | one per service + Postgres + RabbitMQ | 19 | Declares *what Prometheus should scrape*; the Operator turns it into scrape config |
| **PrometheusRule** (CRD) | monitoring.coreos.com | `spendwise-alerts` | 1 | Alert rules kept in Git |
| **Application / ApplicationSet / AppProject** (CRDs) | argoproj.io | `argocd` | 24 / 1 / 1 | GitOps delivery (§5.4) |
| **ValidatingWebhookConfiguration** | admissionregistration | `ingress-nginx-admission` | 1 | ingress-nginx validates every Ingress before the API server accepts it |
| **Node** | core | `server`, `pi-1..3` | 4 | The machines; labels and taints control scheduling |

### 7.2 Why a Deployment vs a StatefulSet

| | Deployment (services, Redis) | StatefulSet (Postgres, RabbitMQ) |
|---|---|---|
| Pod names | random (`expense-service-5cc58bc466-c46xt`) | stable (`postgres-0`) |
| Storage | none, or one shared PVC | `volumeClaimTemplates`: one PVC per pod (`data-postgres-0`), re-attached to the same pod |
| Network identity | Service only | headless Service gives stable per-pod DNS |
| Start/stop order | parallel | ordered (0, 1, 2 …) |
| Used for | stateless code; any replica can serve any request | data that must survive and stay attached to one identity |

The Postgres StatefulSet also sets `persistentVolumeClaimRetentionPolicy.whenDeleted: Retain`, so **deleting the StatefulSet does not delete the data**.

### 7.3 What one microservice consists of

Rendered from `charts/microservice` for each service:

```
Deployment  expense-service          → ReplicaSet → Pods (initContainer wait-for-dependencies + app container)
Service     expense-service:4003     → ClusterIP in front of the pods
HPA         expense-service          → (only if autoscaling.enabled)
PDB         expense-service          → (if replicas ≥ 2)  minAvailable: 1
PVC         <svc>-data               → (only file-service, report-service)
ServiceMonitor expense-service       → Prometheus scrapes /metrics every 15s
Pod         <svc>-test-health        → `helm test`: calls /health/ready
```

---

## 8. Networking and Ingress

### 8.1 Layers

```
Browser  http://spendwise.localtest.me/api/expenses
   │   /etc/hosts → 127.0.0.1 (on the server) or 100.72.36.73 (from another tailnet device)
   ▼
svclb-ingress-nginx pod (DaemonSet, every node)  — host ports 80/443          ← k3s ServiceLB
   ▼
Service ingress-nginx-controller (LoadBalancer)  EXTERNAL-IP = all 4 node IPs
   ▼
ingress-nginx controller pod (on server) — matches HOST + PATH from the Ingress objects
   ▼                                   ▼
/api, /docs → Service api-gateway      / → Service frontend         (ClusterIP)
   ▼
api-gateway → expense-service:4003 → postgres:5432 / rabbitmq:5672 / redis:6379   (cluster DNS)
   ▲
pod-to-pod traffic between nodes: Flannel VXLAN over the Tailscale interface (tailscale0)
```

### 8.2 Ingress rules

| Host | Path | Backend | Defined in |
|---|---|---|---|
| `spendwise.localtest.me` | `/api` | `api-gateway:8080` | `charts/platform/templates/ingress.yaml` |
| | `/docs` | `api-gateway:8080` (Swagger UI) | |
| | `/` | `frontend:8080` | |
| `mail.localtest.me` | `/` | `mailpit:8025` | same |
| `grafana.localtest.me` | `/` | Grafana | `monitoring/kube-prometheus-stack.values.yaml` |
| `prometheus.localtest.me` | `/` | Prometheus | same |

- **Host-based routing:** one controller and one address serve four sites, chosen by the HTTP `Host` header.
- **Path-based routing:** `pathType: Prefix`, and the longest match wins, so `/api/expenses` goes to the gateway.
- **Same origin for frontend and API:** no CORS, no API URL baked into the frontend image.
- **Annotations:** `proxy-body-size: 6m` (uploads), `limit-rps: "100"` (rate limit per client IP).
- The controller balances **directly across pod IPs** (EndpointSlices), so new or moved pods are picked up within seconds. Pods that fail readiness are removed automatically.

`*.localtest.me` names should resolve to `127.0.0.1`, but the local network DNS strips those answers, so add them to the hosts file:

```bash
# on the server laptop
echo "127.0.0.1 spendwise.localtest.me grafana.localtest.me prometheus.localtest.me mail.localtest.me" | sudo tee -a /etc/hosts
# on another device in the tailnet
echo "100.72.36.73 spendwise.localtest.me grafana.localtest.me prometheus.localtest.me mail.localtest.me" | sudo tee -a /etc/hosts
```

### 8.3 Service discovery

Services find each other by **DNS names** that CoreDNS resolves: `http://auth-service:4001`, `postgres:5432`, `rabbitmq:5672`, `redis:6379`. Pod IPs change on every restart; Service names never do. This only works **inside one cluster**, which is why every node must belong to the same k3s cluster.

---

## 9. Configuration and Secrets

| Object | Contents | Source |
|---|---|---|
| ConfigMap `spendwise-config` | Non-secret settings shared by all services (environment, log level, service URLs, `OTEL_SDK_DISABLED=true`) | `charts/platform`, in Git |
| ConfigMap `postgres-init` | `01-create-databases.sh`: creates 16 databases and 16 login roles, and revokes `CONNECT` from `PUBLIC` | `charts/platform/files/`, in Git |
| Secret `spendwise-secrets` (9 keys) | internal API token, RS256 JWT private key, service DB password, Postgres password, RabbitMQ user/password, Redis password, Anthropic API key (optional), SMTP password | `scripts/create-secrets.sh`, **not in Git** |
| Secret `grafana-admin` | Grafana admin user/password | `scripts/create-secrets.sh`, **not in Git** |

The chart builds `DATABASE_URL=postgres://<db>_svc:<password>@postgres:5432/<db>` from the `database:` value, so each service can only log in to **its own** database.

**Why Secrets are not in Git:** base64 is an encoding, not encryption, so a committed Secret is a published password. The production fix is **Sealed Secrets** or the **External Secrets Operator**, so that encrypted secrets *can* live in Git.

> ⚠️ Do not delete and recreate `spendwise-secrets` on a running cluster. New database passwords would no longer match the existing database, and a new JWT key logs every user out.

A ConfigMap change is synced by Argo CD, but running pods only read environment variables at start, so restart them to pick it up: `kubectl -n spendwise rollout restart deploy`.

---

## 10. Storage

| PVC | Size | Used by | Node |
|---|---|---|---|
| `data-postgres-0` | 5 Gi | PostgreSQL (all 16 databases) | server |
| `data-rabbitmq-0` | 2 Gi | RabbitMQ (durable queues) | server |
| `file-service-data` | 2 Gi | uploaded files | server |
| `report-service-data` | 2 Gi | generated PDF/XLSX reports | server |
| `prometheus-…-0` | 5 Gi | metrics, 3-day retention | server |
| `monitoring-grafana` | 1 Gi | Grafana settings | server |

**StorageClass `local-path`** (the k3s default) creates a directory on the disk of the node where the pod first runs, with `WaitForFirstConsumer` binding. Consequences:
- The volume is **tied to that node** (ReadWriteOnce, with node affinity on the PV). A pod using it can only run on that node.
- That is why the stateful workloads are **pinned to `server`** (§11), which keeps the data off the Pis' slow and wear-prone SD cards.
- It is also why **report-service runs one replica**: a ReadWriteOnce volume cannot be shared by pods on different nodes.

---

## 11. Scheduling and placement

The **scheduler** picks a node for every pod. The charts steer it with these rules:

| Mechanism | Applied to | Effect |
|---|---|---|
| `nodeSelector: spendwise/node-index: "1"` | Postgres, RabbitMQ (`statefulNodeSelector`), file-service, report-service | Always on `server`, together with their data |
| `nodeSelector: kubernetes.io/hostname: server` | Argo CD (patched), ingress-nginx (Helm value) | Control and entry point on the always-on laptop |
| `topologySpreadConstraints` (`maxSkew: 1`, `topologyKey: kubernetes.io/hostname`, `ScheduleAnyway`) | all 18 services | Replicas of one service go to **different nodes**, so losing a node does not take the service down. Soft rule: if nodes are full, it still schedules |
| Resource **requests** | every container | The scheduler only places a pod where the requested CPU and memory are free |
| **Taints** (automatic) | e.g. `disk-pressure`, `unreachable`, `unschedulable` (cordon) | Keep new pods away from unhealthy or cordoned nodes |
| Multi-arch images | all images | Pods can land on amd64 or arm64 nodes; the runtime pulls the matching variant |

The control-plane node is **not tainted**, so it also runs application pods. With only four nodes, the laptop's capacity is needed.

Which component decides what:
- The **scheduler** decides *which node*.
- The **kubelet and containerd** on that node decide *which image architecture* to pull.
- **Argo CD** decides nothing about placement; it only applies what Git says.

---

## 12. Health checks, self-healing and zero-downtime rollouts

### 12.1 Probes (every service)

| Probe | Endpoint | What happens on failure |
|---|---|---|
| `startupProbe` | `/health/live` | Gives the app up to 2 minutes (40 × 3 s) for first-start database migrations before the other probes start |
| `livenessProbe` | `/health/live` | **Container restarted.** Fixes a hung process |
| `readinessProbe` | `/health/ready`, which checks the DB, broker and Redis | **Pod removed from Service endpoints.** No traffic reaches it until its dependencies are back |

### 12.2 Init container

`wait-for-dependencies` (busybox) blocks until `postgres:5432`, `rabbitmq:5672` and `redis:6379` accept TCP connections, so a fresh install converges without a storm of `CrashLoopBackOff`. A pod stuck in `Init:0/1` therefore means it cannot reach one of these. Its logs say which one.

### 12.3 Rolling updates

```yaml
strategy: { type: RollingUpdate, rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } }
```

A new pod must become **Ready** before an old pod is removed. A broken image never becomes Ready, so the rollout stops and **the old version keeps serving**. Argo CD shows the app as `Progressing` and then `Degraded`.

### 12.4 Self-healing at every level

| Failure | Who repairs it | How |
|---|---|---|
| Container crashes or hangs | kubelet | restart (liveness probe, restart policy) |
| Pod deleted | ReplicaSet / StatefulSet controller | creates a replacement |
| Node goes down | node controller + scheduler | after about 5 min (`unreachable` taint) pods are recreated on healthy nodes |
| Someone edits a resource by hand | Argo CD `selfHeal` | reverts it to Git |
| Node drained for maintenance | PodDisruptionBudget | eviction blocked if it would leave 0 ready replicas |

---

## 13. Autoscaling

### 13.1 Metrics pipeline

```
service /metrics ──► Prometheus (ServiceMonitor, every 15s)
                         │
                         ├──► prometheus-adapter ──► custom.metrics.k8s.io   (per-pod metrics)
                         │                       └─► external.metrics.k8s.io (queue depth)
kubelet/cAdvisor ──► metrics-server ──────────────► metrics.k8s.io           (CPU, memory)
                                                            │
                                           HorizontalPodAutoscaler controller
```

### 13.2 HPAs

| Service | Min–Max | Metrics | Reasoning |
|---|---|---|---|
| `api-gateway` | 2–6 | **`http_requests_per_second`** (custom, target 10/pod) + CPU 80% | every request passes through it |
| `expense-service` | 2–8 | **`http_requests_per_second`** (custom, target 5/pod) + CPU 80% | busiest write path: one expense fans out to 5 consumers |
| `analytics-service` | 1–5 | **`rabbitmq_queue_messages_ready`** (external, queue `analytics-service.events`, target 20/pod) + CPU 80% | scales on **backlog**, not CPU: an event-driven consumer |

`http_requests_per_second` is derived by prometheus-adapter as `sum(rate(http_request_duration_seconds_count[1m])) by (pod)`.

**Behaviour:** scale up immediately (up to +2 pods per 30 s); scale down slowly (120 s stabilisation, −1 pod per 60 s) to avoid flapping.

**Why not report-service:** it stores files on a ReadWriteOnce volume, so a second replica on another node could not read them. Making it scalable requires object storage (§20).

**Finding:** a custom metric only exists after the service has handled its first request. On an idle cluster the HPA reports `<unknown>` and `ScalingActive=False`, which Argo CD shows as `Degraded`, until there is traffic. The CPU metric still works as a fallback.

### 13.3 Load test

`loadtest/k6-job.yaml` runs k6 **inside the cluster** as a Job, generating steady traffic against the gateway. Watch the HPAs scale while it runs:

```bash
kubectl apply -f loadtest/k6-job.yaml
kubectl -n spendwise get hpa -w
```

---

## 14. Monitoring

| Component | Role |
|---|---|
| **Prometheus Operator** | Watches `ServiceMonitor`/`PrometheusRule` CRDs and generates Prometheus configuration |
| **Prometheus** | Scrapes and stores metrics: 47 targets, 15 s interval, 3-day retention |
| **Grafana** | Dashboards; login from the `grafana-admin` Secret |
| **kube-state-metrics** | Metrics about Kubernetes objects: replicas, pod phases, HPA status |
| **node-exporter** (DaemonSet) | Hardware metrics per node: CPU, memory, disk, network for the laptop and each Pi |
| **postgres-exporter** (sidecar in `postgres-0`) | Database metrics |
| **RabbitMQ Prometheus plugin** | Queue depth, publish/consume rates |
| **metrics-server** | CPU/memory for `kubectl top` and the HPAs |
| **prometheus-adapter** | Exposes Prometheus metrics to the HPAs |

Dashboards (from `charts/monitoring-extras`, provisioned as ConfigMaps):

| Dashboard | URL | Shows |
|---|---|---|
| SpendWise · Application | `/d/spendwise-app` | request rate, errors, latency per service, events |
| SpendWise · Infrastructure | `/d/spendwise-infra` | node CPU/memory, pods per node, Postgres |
| SpendWise · Autoscaling | `/d/spendwise-hpa` | HPA replicas versus targets, custom metrics |

Access: Grafana at http://grafana.localtest.me, Prometheus at http://prometheus.localtest.me (the Query page is empty until you enter PromQL). Useful checks: **Status → Target health** (all targets `UP`) and **Alerts**.

Logging and tracing are **out of scope**: tracing is disabled with `OTEL_SDK_DISABLED=true`, and logs are read with `kubectl logs`.

---

## 15. Security

| Measure | Where |
|---|---|
| Non-root containers (`runAsNonRoot`, UID 1000), `allowPrivilegeEscalation: false` | every service |
| **Read-only root filesystem**, all Linux capabilities dropped | every service |
| `seccompProfile: RuntimeDefault` | every service |
| `automountServiceAccountToken: false` | app pods have no Kubernetes API credentials |
| **Database-per-service** with one login role each; `CONNECT` revoked from `PUBLIC` | Postgres init script |
| JWT (RS256) checked at the gateway; internal service-to-service token | api-gateway, `spendwise-secrets` |
| Ingress rate limit (100 req/s per client IP) and body-size limit | Ingress annotations |
| Secrets created out-of-band, **never in Git** | `create-secrets.sh` |
| AppProject restricts which repos and namespaces Argo CD may use | `argocd/project.yaml` |
| Node traffic encrypted (WireGuard) and private to the tailnet | Tailscale |
| Minimal images (alpine, production deps only), `tini` as PID 1 | Dockerfiles |

---

## 16. Build and deploy runbook

Run from `dso202-final-project/` unless noted. `kubectl` uses the `k3s` context.

### 16.1 Validate the charts (before any chart change)

```bash
for f in values/services/*.yaml; do
  helm lint charts/microservice -f "$f" --strict >/dev/null && echo "ok   $f" || echo "FAIL $f"
done
helm lint --strict charts/platform -f values/platform.yaml
helm lint --strict charts/monitoring-extras
helm template expense-service charts/microservice -f values/services/expense-service.yaml | less
```

### 16.2 First-time setup (in order)

```bash
# 1. Cluster: k3s server + agents over Tailscale (§2)
kubectl get nodes -o wide                       # 4 nodes Ready, each with its own 100.x IP

# 2. Labels
kubectl label node server spendwise/node-index=1
kubectl label node server pi-1 pi-2 pi-3 node-role.kubernetes.io/worker=worker

# 3. Images: multi-arch, on Docker Hub
bash scripts/build-push.sh all

# 4. Ingress controller (pinned to server)
helm upgrade --install ingress-nginx ingress-nginx --repo https://kubernetes.github.io/ingress-nginx \
  -n ingress-nginx --create-namespace --set controller.nodeSelector."kubernetes\.io/hostname"=server

# 5. Secrets (outside Git)
bash scripts/create-secrets.sh

# 6. Argo CD (pinned to server)
kubectl create namespace argocd
kubectl apply -n argocd --server-side --force-conflicts \
  -f https://raw.githubusercontent.com/argoproj/argo-cd/v3.5.6/manifests/install.yaml
for d in $(kubectl -n argocd get deploy,statefulset -o name); do
  kubectl -n argocd patch $d --type merge -p '{"spec":{"template":{"spec":{"nodeSelector":{"kubernetes.io/hostname":"server"}}}}}'
done

# 7. Push all changes to GitHub, then bootstrap GitOps (the only manual apply)
kubectl apply -f argocd/project.yaml
kubectl apply -f argocd/root-app.yaml
kubectl -n argocd get applications -w            # 24 apps → Synced / Healthy (10–15 min first time)
```

Argo CD UI: `kubectl port-forward svc/argocd-server -n argocd 8080:443`, then https://localhost:8080. User `admin`; the initial password is in the `argocd-initial-admin-secret` Secret.

---

## 17. Day-2 operations

### Release a new version of one service

```bash
TAG=v1.0.1 bash scripts/build-push.sh expense-service
sed -i 's/^  tag: .*/  tag: v1.0.1/' values/services/expense-service.yaml
git commit -am "deploy(expense-service): v1.0.1" && git push
# Argo CD syncs ONLY expense-service; rolling update with zero downtime
```

### Roll back

```bash
git revert HEAD && git push          # GitOps rollback: Git stays the source of truth
```

Argo CD's UI **Rollback** is refused while auto-sync is on, by design.

### Scale

Change `replicaCount` or the HPA `minReplicas`/`maxReplicas` in the values file and push. `kubectl scale` is reverted by self-heal, and the HPA owns the replica count of autoscaled services.

### Stop and start the cluster

```bash
# stop: Pis first, then the server
sudo /usr/local/bin/k3s-killall.sh
# start: server first, then the Pis
sudo systemctl start k3s          # server
sudo systemctl start k3s-agent    # each Pi
```

State (etcd/SQLite on the server), volumes and Secrets survive. Pods recover within 5–10 minutes.

### Useful commands

```bash
kubectl get nodes -o wide
kubectl -n argocd get applications
kubectl get pods -A -o wide --sort-by=.spec.nodeName
kubectl -n spendwise get hpa
kubectl top nodes ; kubectl top pods -A --sort-by=memory
kubectl -n spendwise logs deploy/expense-service -f
kubectl -n spendwise describe pod <pod>              # Events at the bottom explain most problems
```

---

## 18. Troubleshooting: problems we hit and their fixes

| Symptom | Cause | Fix |
|---|---|---|
| `COPY … not found` during `docker build` | Build run inside `services/<svc>/` instead of the repository root | Run from the root: `docker build -f services/<svc>/Dockerfile .`, or use `build-push.sh` |
| `kubectl` → `connection refused 127.0.0.1:<random port>` | kubeconfig pointed at an old kind cluster | Merge `/etc/rancher/k3s/k3s.yaml` as context `k3s`; `kubectl config use-context k3s` |
| Pods never scheduled on a worker | `node.kubernetes.io/disk-pressure` taint (disk 96% full) | Free disk space (to under about 85%) or adjust kubelet eviction thresholds |
| Several nodes show **the same INTERNAL-IP** | `--node-ip` copied from another machine | Rejoin with `--node-ip $(tailscale ip -4)`; delete the stale node object |
| `Failed to find memory cgroup` on a Pi | cgroup memory disabled in the kernel command line | Add `cgroup_memory=1 cgroup_enable=memory` to `/boot/firmware/cmdline.txt`, reboot |
| `exec format error` on a Pi | x86-only image | Rebuild multi-arch (`build-push.sh`) |
| Duplicate or stale nodes (`raspberrypi`, `workernode2`) | Pi renamed or rejoined; old Node object left behind | `kubectl delete node <old>`; give each Pi a unique hostname **before** joining |
| Pods on one Pi stuck in `Init:0/1`, "waiting for redis" | Pod network broken between two specific nodes (stale Flannel state after many re-joins) | Restart `k3s-agent` on both nodes; temporarily `kubectl cordon` the bad node |
| `monitoring` app: `context deadline exceeded` | kube-prometheus-stack too large to render within Argo CD's 60 s default on a slow network | Raise the repo-server timeout to 300 s, then hard refresh |
| `no matches for kind "ServiceMonitor"` | Prometheus CRDs not installed yet (consequence of the timeout above) | Let `monitoring` (wave −2) sync first; re-sync the others |
| Every Ingress rejected: `x509: certificate signed by unknown authority` | ingress-nginx admission webhook certificate mismatch after a double install | `helm upgrade --reuse-values` (regenerates and patches the cert) + restart the controller |
| `ImagePullBackOff`, `lookup registry-1.docker.io: Try again` | Flaky upstream DNS on the local network | Delete the pod to retry |
| Node flapping Ready/NotReady | `k3s-agent` on a Pi crashing (power, heat or memory) | Check `vcgencmd get_throttled`, `journalctl -u k3s-agent`; use a proper PSU and cooling |
| HPA `<unknown>` and app `Degraded` | No traffic yet, so the custom metric series doesn't exist | Use the app or run the k6 load test |
| `spendwise.localtest.me` not resolving | Network DNS strips `127.0.0.1` answers; browser secure DNS skips `/etc/hosts` | Add a hosts entry; turn off secure DNS in the browser; clear its DNS cache |
| Laptop out of memory | Browser tabs (≈ 7.5 GB, Grafana with auto-refresh) rather than Kubernetes (≈ 3.5 GB) | Close or reload heavy tabs; lower the Grafana refresh rate |

---

## 19. Changes made outside Git

These are cluster-setup steps. They are **not** reconciled by Argo CD and must be repeated on a new cluster:

| Change | Command / file |
|---|---|
| k3s: traefik and metrics-server disabled | `/etc/rancher/k3s/config.yaml` on the server |
| Node labels (`spendwise/node-index=1`, worker role) | `kubectl label node …` |
| Argo CD installed and pinned to `server` | `install.yaml` + `kubectl patch` loop (lost if `install.yaml` is re-applied) |
| Argo CD repo-server timeout raised to 300 s | `argocd-cmd-params-cm` + `ARGOCD_EXEC_TIMEOUT=300s` on `argocd-repo-server` |
| ingress-nginx installed with Helm, pinned to `server` | `helm upgrade --install ingress-nginx …` |
| Secrets | `scripts/create-secrets.sh` |
| Hosts entries | `/etc/hosts` on each client machine |

Improvement: manage Argo CD itself (with a Kustomize patch for the nodeSelector and timeout) and ingress-nginx as Argo CD Applications, so these also live in Git.

---

## 20. High availability, limitations and future work

**What is highly available**
- Services with 2+ replicas are spread across nodes (topology spread) and protected by PDBs. Losing one Pi does not stop them.
- Failed pods and lost nodes are replaced automatically; manual drift is reverted by Argo CD.
- Rolling updates never reduce capacity (`maxUnavailable: 0`).

**Single points of failure (known limitations)**
- **`server` holds the control plane, Postgres, RabbitMQ, the ingress controller and Argo CD.** If the laptop goes down, the whole application stops. Fix: 3 control-plane nodes (k3s embedded etcd HA) and network or replicated storage (Longhorn, a managed database).
- **`local-path` volumes are node-bound**, so stateful pods cannot fail over to another node.
- **report-service and file-service run one replica** because of ReadWriteOnce storage. Fix: object storage (S3/MinIO).
- Raspberry Pis: 4 GB RAM each, SD-card storage, sensitive to power supply and heat.
- Resource headroom on the laptop is limited (shared with the desktop and browser).

**Future work**
- **TLS** with cert-manager (the chart already supports `ingress.tls.enabled`).
- **Sealed Secrets / External Secrets** so secrets can live in Git.
- **Gateway API** (`Gateway` + `HTTPRoute`) to replace ingress-nginx, which is in maintenance mode.
- CI pipeline: build multi-arch images on push and bump the tag in Git automatically (`.github/workflows/ci-cd.yml` is the starting point).
- **NetworkPolicies** to restrict pod-to-pod traffic to the required paths.
- Centralised logging (Loki) and tracing (OpenTelemetry).
- Kustomize overlays for dev/prod and for patching third-party manifests.
