# Appendix G: Deployment and scaling

## Deployment and scaling

Goal: start on one VM, then scale out without redesigning the app.

### Orchestrator

| Option | Tradeoff |
| --- | --- |
| k3s | Small single-binary Kubernetes. Bundles Traefik, the `local-path` volume provisioner, and a deploy controller. |
| Kamal | Deploys Docker containers over SSH with zero-downtime restarts. Simplest on one VM. No scheduler, so scaling to several nodes is manual. |
| Docker Swarm | Simple multi-node orchestration. Little development activity and a shrinking ecosystem. |
| Nomad | One binary for scheduling containers and other workloads. HashiCorp changed Nomad to a non-open-source license in 2023. |
| kubeadm | Full upstream Kubernetes. More control-plane components to size and maintain than k3s. |

Decision: k3s in production too.

- Small footprint, so one modest VM runs the control plane and the app.
- Ships with Traefik ingress and local storage, so neither needs a separate install.
- One install script and one binary to operate.
- Conformant Kubernetes, so the same Helm chart runs on EKS, GKE, or AKS later.

Day one is one server node. Agent nodes join later with a join token. A highly available control plane with embedded etcd is a later step. It needs at least three server nodes, because etcd needs a majority to write. A single-node cluster can switch to etcd by restarting with `--cluster-init`.

### Helm chart

One chart in `deploy/chart/`. Values files per environment: `deploy/values/ci.yaml`, `staging.yaml`, and `prod.yaml`.

| Chart object | Maps to | Notes |
| --- | --- | --- |
| `Deployment` `api` | `backend` compose service | Backend image. Reads all config from env. New `/healthz` and `/readyz` probes (see below). |
| `Deployment` `worker` | `worker` compose service | Same backend image, command `python -m app.worker`. No Service. One more Deployment per extra queue. |
| `Job` prestart | `prestart` compose service | Command `bash scripts/prestart.sh`. Runs as a Helm `pre-install,pre-upgrade` hook. Helm waits for hooks, so migrations finish before new backend pods roll out. Expand and contract migrations depend on this order. |
| CloudNativePG `Cluster` `postgres` | `db` compose service (`postgres:18`, or `POSTGRES_IMAGE`) | In-cluster only. One primary instance on day one, on a `local-path` volume. Set `postgres.enabled: false` for managed Postgres. The operator lives in `cnpg-system`. See Postgres path. |
| `Ingress` | Traefik `proxy` compose service | k3s bundles Traefik. cert-manager issues Let's Encrypt certificates. |
| `Service` `api` | compose service DNS | Cluster DNS name `api`. CloudNativePG creates `postgres-rw`, which points at the primary. The worker has no Service. It receives no requests and polls Postgres. |
| `Secret` | compose env from `.env` | `DATABASE_URL`, `SECRET_KEY`, object storage keys. |
| `Deployment` otel-collector | New compose service | See [Platform services](h-platform-services.md#platform-services). |
| `Deployment` and `Service` flagd, `ConfigMap` flags | New compose service | The deploy passes `deploy/flags/flags.json` with `--set-file`, because Helm reads files only inside the chart. flagd mounts the ConfigMap. |
| Temporal server, UI, `temporal-schema` Job, `workflow-worker` | New compose services | Only with workflows. See [Durable workflows](b-async-and-workflows.md#durable-workflows). |
| OpenSearch | New | v1.1, only with `search: opensearch`. |
| Valkey | New, optional | Off until the backend runs more than one replica. No persistence. |
| `HorizontalPodAutoscaler` | none | Optional, off by default. |

The web build is static files. The backend image contains it. `backend/Dockerfile` builds `frontend/` and copies the output to `backend/app/frontend`, and `app.frontend()` in `backend/app/main.py` serves it. It stays there, behind the same hostname. The alternative is an object storage bucket with a CDN, later.

### Stateless invariants

Every backend and worker pod can restart, move to another node, or be replaced by a new replica without losing state.

| Invariant | How |
| --- | --- |
| Config comes only from env | `backend/app/core/config.py` reads settings with pydantic-settings. Keep it that way. |
| No state on local disk | Pods have no persistent volumes. |
| Uploads go to S3-compatible object storage | The template has no upload code. Add storage behind one interface, `put`, `get`, `delete`, and signed URLs, so the provider can change. |
| Health and readiness endpoints | `GET /api/v1/utils/health-check/` exists but returns `true` without touching the database. Add `/healthz` at the root for liveness, with the same behavior. Add `/readyz`, which runs `SELECT 1`. Keep `/api/v1/utils/health-check/`, because the compose healthcheck and `test-docker-compose.yml` call it. A pod that cannot reach Postgres leaves rotation. |
| Workers scale by row locking | `FOR UPDATE SKIP LOCKED` lets any number of worker replicas claim different rows. |
| Images built in CI, pushed to GHCR, tagged by git SHA | `values.image.tag` selects the version. Tags are immutable. `latest` is not used. |

Graceful shutdown: on `SIGTERM`, the pod fails `/readyz`, finishes in-flight requests, then exits. The worker finishes its current batch and stops claiming rows. The workflow worker stops polling and lets running activities finish. Kubernetes defaults give 30 seconds (`terminationGracePeriodSeconds`). Set `preStop` and `--timeout-graceful-shutdown` so the drain fits in that window.

### Postgres path

| Stage | Where Postgres runs | Backups |
| --- | --- | --- |
| Day one | In the cluster, CloudNativePG `Cluster` with one primary instance, on a `local-path` volume | See options below |
| Later | Managed Postgres from the cloud provider | Provider backups and point-in-time recovery |
| Switch | Set `postgres.enabled: false` and put the managed `DATABASE_URL` in the Secret. No app change. | |

Backup options for in-cluster Postgres:

| Option | What it gives | Cost |
| --- | --- | --- |
| `pg_dump` CronJob to object storage | Daily logical dumps. Restore is a full `pg_restore`. | Simple. Loses data since the last dump. No point-in-time recovery. |
| CloudNativePG operator | Continuous WAL archiving to object storage, point-in-time recovery, replicas, failover | One operator to install and learn. |

Decision: CloudNativePG for in-cluster Postgres, because the day-one database sits on one disk and needs point-in-time recovery. If the app plans to move to managed Postgres within weeks, the `pg_dump` CronJob is enough for that period.

### Service discovery

| Caller | How it finds the API |
| --- | --- |
| Mobile | At build time. `EXPO_PUBLIC_API_URL` is set per EAS build profile. One stable hostname per environment, behind DNS and TLS. No runtime discovery. |
| Web | At build time. Vite reads `VITE_API_URL`. |
| API and workers inside the cluster | Kubernetes Service DNS: `api`, `postgres-rw`, `flagd`, and `temporal-frontend`. The workers poll and have no Service. No extra discovery layer. |

`GET /api/v1/meta` returns `min_supported_app_version`, the current API version, and feature flags. The app calls it at launch. Below the minimum version, the app shows an update screen, and the backend rejects requests from old builds with 426. This is the minimum-version rule from [Changing an existing resource](a-backend-and-data.md#changing-an-existing-resource).

### Environments

| Environment | Platform | Purpose |
| --- | --- | --- |
| Local dev | Docker compose, unchanged | Fast inner loop |
| CI | k3d, a k3s cluster in Docker | `./verify deploy` |
| Production | k3s on one or more VMs | Live app |
| Later | Managed Kubernetes | Values change only |

`./verify deploy`:

1. Create a throwaway k3d cluster with Traefik.
2. Build the backend image and load it into the cluster.
3. Install cert-manager with a self-signed issuer. Let's Encrypt is not reachable from CI.
4. `helm install` with `deploy/values/ci.yaml`.
5. Wait for the prestart Job, then for backend and worker to be ready.
6. Check `/healthz`, `/readyz`, and `/api/v1/meta` through the ingress.
7. Run the `verify/api` smoke checks through the generated client.
8. Upgrade to a second copy of the image with a new tag. Check the migration Job runs first and no request fails during the rolling update.
9. Delete the cluster, also on failure.

### Node provisioning

Terraform, or OpenTofu, creates the VM, DNS records, and firewall. cloud-init installs k3s and sets the join token. See [Clouds](#clouds) for the module layout and the three providers.

### Clouds

Decision: support AWS, GCP, and Azure with Terraform or OpenTofu. AWS is the default.

One module interface, three implementations. Each root module takes the same inputs and returns the same outputs, so an environment differs only in which implementation it calls.

```
infra/terraform/
├── modules/
│   ├── aws/       # EC2 (Graviton), Route 53, S3
│   ├── gcp/       # Compute Engine, Cloud DNS, GCS
│   └── azure/     # Virtual Machines, Azure DNS, Blob
└── envs/
    └── <env>/     # picks one module, sets region and size
```

| | Inputs | Outputs |
| --- | --- | --- |
| Module interface | `region`, `size`, `arch` (`arm64` or `amd64`), `ssh_public_keys`, `dns_zone` | `node_ip`, kubeconfig fetch command, `bucket`, `dns_name` |

cloud-init is one shared template, rendered with the join token and the k3s version. It is identical on all three clouds. Only the VM, DNS, firewall, and bucket resources differ per cloud.

| Concern | AWS (default) | GCP | Azure |
| --- | --- | --- | --- |
| VM | EC2 on Graviton (arm64), to match Brent's M-series Mac | Compute Engine, arm64 (Axion) or amd64 | Virtual Machines, arm64 (Cobalt) or amd64 |
| DNS | Route 53 | Cloud DNS | Azure DNS |
| Backups and uploads | S3 | Cloud Storage (GCS) | Azure Blob Storage |
| Managed Postgres, later | RDS for PostgreSQL | Cloud SQL for PostgreSQL | Azure Database for PostgreSQL |

Object storage: each cloud uses its native service. CloudNativePG's Barman Cloud backup supports Amazon S3, Google Cloud Storage, and Azure Blob Storage, in the built-in support and in the Barman Cloud plugin. GCS and Azure Blob are not the S3 API, so the app's upload interface, which the stateless invariants describe as S3-compatible, needs a GCS or Azure Blob client for those clouds. Built-in Barman Cloud support in CloudNativePG is deprecated since 1.26 and removed in 1.32, so use the plugin.

Verification per cloud, stated honestly:

| Cloud | Verified in CI |
| --- | --- |
| AWS | Fully. Nightly real deploy with the prod module, see [Nightly real deploy](d-verification-and-ci.md#nightly-real-deploy). |
| GCP, Azure | `terraform validate` and `terraform plan` only. No real deploy, so drift in provider behavior or cloud-init on these clouds is found only when someone deploys there. |

The nightly deploy needs cloud credentials in CI. Use short-lived OIDC federation from GitHub Actions to an AWS role limited to the test resources, not stored access keys.

PR: 20.

### Deploy flow

1. CI builds the backend image and pushes `ghcr.io/<org>/<app>:<sha>`.
2. `helm upgrade --install` with `--set image.tag=<sha>`, using a kubeconfig limited to the app namespace. At first a person runs this step.
3. The prestart Job runs migrations. If it fails, Helm stops and the old backend keeps serving.
4. The backend and worker roll out one pod at a time with zero unavailable pods.

Rollback: `helm rollback` returns the app to the previous image. The database rolls forward only, per the rollback policy in [Changing an existing resource](a-backend-and-data.md#changing-an-existing-resource). So an image rollback is safe only while the last migration was additive.

### Scaling ladder

The outbox limit below is an estimate, not a measurement.

| Step | Change | Why move to the next step |
| --- | --- | --- |
| 1 | One VM running k3s, Postgres in the cluster | VM CPU or memory runs out |
| 2 | Resize the VM | Largest VM the provider offers |
| 3 | More backend replicas on the same node, optional HPA | Node capacity runs out. Postgres on the same node competes for it. |
| 4 | Externalize Postgres to managed Postgres | Provider takes over backups and failover |
| 5 | Add agent nodes | One control-plane server node is still a single point of failure |
| 6 | HA control plane, three server nodes with embedded etcd | Control plane survives one server failure. Running the control plane is still our job. |
| 7 | Move to managed Kubernetes | Provider runs the control plane |

Separately from nodes, the outbox as a queue should hold up to hundreds of events per second. Beyond that, polling and table growth push toward a broker, as in [Later transports](b-async-and-workflows.md#later-transports). Workflows run on Temporal, which has its own limits. `./verify async` can add a throughput check later.
