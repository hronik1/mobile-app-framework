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

One chart in `ops/deploy/chart/`. Values files per environment: `ops/deploy/values/ci.yaml`, `preprod.yaml`, and `prod.yaml`. Argo CD renders the chart in the cluster, see [Rollout](#rollout).

| Chart object | Maps to | Notes |
| --- | --- | --- |
| Argo Rollouts `Rollout` `api` | `backend` compose service | Backend image. Reads all config from env. New `/healthz` and `/readyz` probes (see below). Canary steps, see [Progressive delivery](#progressive-delivery). |
| `Deployment` `worker` | `worker` compose service | Same backend image, command `python -m app.worker`. No Service. One more Deployment per extra queue. |
| `Job` prestart | `prestart` compose service | Command `bash scripts/prestart.sh`. Runs as an Argo CD `Sync` hook in sync wave 0, after the database (wave -1) and before the pods (wave 1). Argo waits for the Job, so migrations finish before new backend pods roll out. Expand and contract migrations depend on this order. A `PreSync` hook would run before the wave -1 database exists on the first sync. |
| CloudNativePG `Cluster` `postgres` | `db` compose service (`postgres:18`, or `POSTGRES_IMAGE`) | In-cluster only. One primary instance on day one, on a `local-path` volume. Sync wave -1. Set `postgres.enabled: false` for managed Postgres. The operator lives in `cnpg-system`. See Postgres path. |
| `Ingress` | Traefik `proxy` compose service | k3s bundles Traefik. cert-manager issues Let's Encrypt certificates. |
| `Service` `api` | compose service DNS | Cluster DNS name `api`. CloudNativePG creates `postgres-rw`, which points at the primary. The worker has no Service. It receives no requests and polls Postgres. |
| `Secret` | compose env from `.env` | `DATABASE_URL`, `SECRET_KEY`, object storage keys. |
| `Deployment` otel-collector | New compose service | See [Platform services](h-platform-services.md#platform-services). |
| `Deployment` and `Service` flagd, `ConfigMap` flags | New compose service | The Argo CD Application passes `ops/deploy/flags/flags.json` as a `fileParameters` entry, because Helm reads files only inside the chart. flagd mounts the ConfigMap. |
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
| Uploads go to S3-compatible object storage | The template has no upload code. Add storage behind one interface, `Storage`, so the provider can change. See [Object storage](h-platform-services.md#object-storage). |
| Health and readiness endpoints | `GET /api/v1/utils/health-check/` exists but returns `true` without touching the database. Add `/healthz` at the root for liveness, with the same behavior. Add `/readyz`, which runs `SELECT 1`. Keep `/api/v1/utils/health-check/`, because the compose healthcheck and `test-docker-compose.yml` call it. A pod that cannot reach Postgres leaves rotation. |
| Workers scale by row locking | `FOR UPDATE SKIP LOCKED` lets any number of worker replicas claim different rows. |
| Images built in CI, pushed to GHCR, tagged by git SHA | `image.digest` (sha256) in the env's values file selects the version. The chart renders `image: <repo>@<digest>`, so a moved or overwritten tag cannot change what runs. `latest` is not used. |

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
| Pre-prod | k3s on one small VM, in its own AWS account, from the same Terraform module as prod | Every merge to `main` deploys here first. Infra changes apply here first. |
| Production | k3s on one or more VMs | Live app |
| Later | Managed Kubernetes | Values change only |

`./verify deploy`:

1. Create a throwaway k3d cluster with Traefik.
2. Build the backend image and push it to a throwaway local registry, so the chart gets a real digest.
3. Install cert-manager with a self-signed issuer. Let's Encrypt is not reachable from CI.
4. Install Argo CD, Argo Rollouts, and CloudNativePG, push the chart to the local registry, then sync it with `ops/deploy/values/ci.yaml`. There is no Helm release.
5. Wait for the prestart Job, then for backend and worker to be ready.
6. Check `/healthz`, `/readyz`, and `/api/v1/meta` through the ingress.
7. Run the `ops/verify/api` smoke checks through the generated client. This step is not built yet.
8. Set `image.digest` to a second copy of the image and sync. Check the migration Job runs first and no request fails during the canary.
9. Run the rollback drill: abort a failing canary, then roll back by moving the digest. Check the old image serves.
10. Lint the chart: no Helm `lookup`. Argo renders with `helm template`, which has no cluster access, so `lookup` returns nothing and the chart would differ from a plain install.
11. Delete the cluster and registry, also on failure.

`./verify deploy --static` runs the checks that need no cluster: the `lookup` lint, `helm lint` and `helm template`, image digest pins, sync waves, and the connection budget.

### Node provisioning

Terraform, or OpenTofu, creates the VM, DNS records, and firewall. cloud-init installs k3s and sets the join token. See [Clouds](#clouds) for the module layout and the three providers.

### Clouds

Decision: support AWS, GCP, and Azure with Terraform or OpenTofu. AWS is the default.

One module interface, with one implementation per cloud. Only the AWS implementation exists now. Each root module takes the same inputs and returns the same outputs, so an environment differs only in which implementation it calls.

```
infra/terraform/
├── modules/
│   └── aws/       # the only cloud module: EC2 (Graviton), Route 53, S3
├── contract/      # contract.yaml: inputs and outputs every cloud module implements
└── envs/
    └── <env>/     # sandbox, preprod, prod: picks one module, sets region and size
```

| | Inputs | Outputs |
| --- | --- | --- |
| Module interface | `region`, `size`, `arch` (`arm64` or `amd64`), `ssh_public_keys`, `dns_zone` | `node_ip`, kubeconfig fetch command, `bucket`, `cdn_domain`, `dns_name` |

cloud-init is one shared template, rendered with the join token and the k3s version. It is identical on all three clouds. Only the VM, DNS, firewall, and bucket resources differ per cloud.

| Concern | AWS (default) | GCP | Azure |
| --- | --- | --- | --- |
| VM | EC2 on Graviton (arm64), to match arm64 dev machines | Compute Engine, arm64 (Axion) or amd64 | Virtual Machines, arm64 (Cobalt) or amd64 |
| DNS | Route 53 | Cloud DNS | Azure DNS |
| Backups and uploads | S3 | Cloud Storage (GCS) | Azure Blob Storage |
| Managed Postgres, later | RDS for PostgreSQL | Cloud SQL for PostgreSQL | Azure Database for PostgreSQL |

Object storage: each cloud uses its native service. CloudNativePG's Barman Cloud backup supports Amazon S3, Google Cloud Storage, and Azure Blob Storage, in the built-in support and in the Barman Cloud plugin. GCS and Azure Blob are not the S3 API, so the app's upload interface, which the stateless invariants describe as S3-compatible, needs a GCS or Azure Blob client for those clouds. Built-in Barman Cloud support in CloudNativePG is deprecated since 1.26 and removed in 1.32, so use the plugin.

Verification per cloud, stated honestly:

| Cloud | Verified in CI |
| --- | --- |
| AWS | Fully. Real deploy with the prod module, nightly and on PRs that touch `infra/` or `ops/deploy/`, see [Nightly and per-PR cloud verification](d-verification-and-ci.md#nightly-and-per-pr-cloud-verification). |
| GCP, Azure | No module exists. A future module is verified on that cloud before it counts as supported, see below. |

The nightly deploy needs cloud credentials in CI. Use short-lived OIDC federation from GitHub Actions to an AWS role limited to the test resources, not stored access keys. Pre-prod and prod each have their own role, see [Infra rollout](#infra-rollout).

#### Module contract and where it lives

Decision: co-build the multi-cloud Terraform module contract inside this repo, under `infra/terraform/`. It has a hard boundary:

- No references to app code or app names. Inputs and outputs are the table above.
- Its own README and examples under `infra/terraform/`.
- Its own checks: `./verify cloud` and the static checks.

It is proven on AWS first. When a second project needs it, extract it to its own repo with `git filter-repo`, which keeps its history. After that, the framework consumes it by git tag.

Decision: only `infra/terraform/modules/aws/` exists, cleanly modular. No `gcp/` or `azure/` directories are created now. A new cloud is added later as a sibling `modules/<cloud>/`.

**Contract file.** One machine-readable file, `infra/terraform/contract/contract.yaml`, declares the inputs and outputs every cloud module must implement: name, type, required or optional, and description. YAML is picked over JSON because it allows comments and stays readable by hand, and over a Terraform-only spec because a small script and `terraform test` can both read YAML (`yamldecode`).

- A `terraform test` in `infra/terraform/modules/aws/` asserts that the AWS module matches the contract exactly: no missing inputs or outputs, and no extra outputs that the chart consumes.
- The single cloud-neutral contract doc is generated from this file, not handwritten, so it cannot go stale.
- The generated doc states where a new cloud goes: a sibling `modules/<cloud>/` that passes the same contract test and `./verify cloud` on that cloud before it counts as supported.

**Leak lint.** A CI lint fails on AWS-specific identifiers outside `infra/terraform/modules/aws/`. It scans the Helm chart, app code, compose, `mobile/`, the generated clients, and `infra/`. Patterns include:

- `aws_` resources in Terraform
- `AWS_` environment variables
- `arn:aws`
- `amazonaws.com`
- ALB and EBS annotations
- IMDS endpoints (`169.254.169.254`)
- `boto3` imports, and `@aws-sdk/*` imports in TypeScript
- `x-amz-` headers and parameters
- `cloudfront`

A small explicit allowlist covers intentional cases, such as the S3 client inside the `Storage` backend, the CloudFront backend of `UrlSigner`, and the `./verify cloud` probes. The chart consumes only contract outputs. App storage goes only through the `Storage` interface, see [Object storage](h-platform-services.md#object-storage).

The lint is a step in `./verify deploy`, because that layer already checks the chart and needs no cluster for this step. It runs in CI on every PR. It lands in PR 20 with the Terraform module.

PR: 20.

### Cloud infrastructure drift: network and IAM

k3d runs k3s inside Docker on one machine. It has no VPC, no security groups, no IAM, no EBS, and no cloud load balancer. By construction it cannot catch a wrong security group rule, an over-broad IAM policy, or a missing route. `./verify deploy` proves the chart. Only a real cloud deploy proves the cloud. That is what `./verify cloud` is for, see [Nightly and per-PR cloud verification](d-verification-and-ci.md#nightly-and-per-pr-cloud-verification).

#### k3s ports

Inbound rules from the k3s docs ([docs.k3s.io/installation/requirements](https://docs.k3s.io/installation/requirements), "Inbound Rules for K3s Nodes"):

| Protocol | Port | Source | Destination | Description in the docs |
| --- | --- | --- | --- | --- |
| TCP | 2379-2380 | Servers | Servers | Required only for HA with embedded etcd |
| TCP | 6443 | Agents | Servers | K3s supervisor and Kubernetes API Server |
| UDP | 8472 | All nodes | All nodes | Required only for Flannel VXLAN |
| TCP | 10250 | All nodes | All nodes | Kubelet metrics and API |
| UDP | 51820 | All nodes | All nodes | Required only for Flannel WireGuard with IPv4 |
| UDP | 51821 | All nodes | All nodes | Required only for Flannel WireGuard with IPv6 |
| TCP | 5001 | All nodes | All nodes | Required only for the embedded distributed registry (Spegel) |
| TCP | 6443 | All nodes | All nodes | Required only for the embedded distributed registry (Spegel) |

The docs say kubelet traffic runs through a reverse tunnel from agents to the server, and that 10250 between nodes is needed if you use the metrics server. They also warn that the VXLAN port must not be exposed to the world. The same page lists Traefik nowhere, because it is a workload.

Two k3s settings are assumed, not checked: Traefik is the bundled ingress and takes 80 and 443 on the node, and the k3s service load balancer (klipper) is disabled in favor of Traefik. Confirm both in PR 19.

Security group design, AWS:

| Rule | Ports | Source |
| --- | --- | --- |
| Public web | TCP 80, 443 | Internet (0.0.0.0/0) |
| SSH, if used | TCP 22 | Admin CIDR only |
| Kubernetes API | TCP 6443 | The node security group itself (all nodes), admin CIDR if needed |
| Kubelet | TCP 10250 | The node security group itself |
| Flannel VXLAN | UDP 8472 | The node security group itself |
| etcd, HA only | TCP 2379-2380 | Server nodes' security group |

Postgres (5432), flagd, and Temporal (7233) are ClusterIP services. They have no node port and no load balancer, so no security group rule exposes them. The probes below check that this holds.

#### IAM for pods on k3s

k3s has no built-in equivalent of EKS IRSA. Options:

| Option | Tradeoff |
| --- | --- |
| (a) Shared EC2 instance profile | Every pod on the node gets the node's permissions. No per-workload least privilege. |
| (b) Static keys in Secrets | Per-workload, but long-lived keys that leak through backups and logs, and must be rotated by hand. |
| (c) Self-hosted OIDC issuer | The k3s API server signs service-account tokens with a public issuer URL. The issuer's discovery document and JWKS are published to a public S3 bucket. An IAM OIDC provider trusts that issuer. One IAM role per ServiceAccount, assumed with `AssumeRoleWithWebIdentity`. Short-lived credentials, no stored keys. |

Decision: (c), plus IMDSv2 with hop limit 1, so pods cannot fall back to the node role.

How it is wired, from a published k3s walkthrough ([blog.wlami.com, Oct 2026](https://blog.wlami.com/posts/2026-10-30-k3s-aws-oidc/)):

- k3s config drop-in with `kube-apiserver-arg+`: `service-account-issuer=<bucket URL>`, a second `service-account-issuer=https://kubernetes.default.svc.cluster.local`, and `service-account-jwks-uri=<bucket URL>/openid/v1/jwks`. The first issuer signs new tokens. All listed issuers stay accepted, so old tokens keep working. Use the `+` form so the drop-in appends instead of replacing other API server flags.
- No admission webhook is needed. The chart writes a projected `serviceAccountToken` volume with `audience: sts.amazonaws.com`, and sets `AWS_ROLE_ARN` and `AWS_WEB_IDENTITY_TOKEN_FILE`. AWS SDKs read these from the default credential chain. `amazon-eks-pod-identity-webhook` is an alternative that injects them.
- The role trust policy pins `sub` to `system:serviceaccount:<namespace>:<name>` and `aud` to `sts.amazonaws.com`, with `StringEquals`. No wildcards.

Caveats found:

- **Public issuer.** STS must fetch the discovery document and JWKS over HTTPS with a publicly trusted certificate. A public S3 bucket serves both. They are public keys, not secrets.
- **Creation order.** IAM reads the discovery document when the OIDC provider is created. The two objects must exist first.
- **Key rotation and rebuilds.** The JWKS in S3 is a copy. If the cluster's service-account signing key changes, for example after rebuilding the server, STS rejects new tokens until the copy is updated. Existing credentials stay valid for up to an hour. A check compares `kubectl get --raw /openid/v1/jwks` with the S3 copy and alerts on a difference.
- **Bucket deletion.** S3 bucket names are global. If the bucket is deleted while the IAM OIDC provider still trusts its URL, someone else could recreate the name and publish their own key. Delete the OIDC provider before the bucket, and protect both from accidental destroy.
- **Bucket writes.** Anyone who can write the JWKS can make AWS accept their tokens. Only the deploy role may write.
- **Node compromise.** Root on the node can read the signing key and mint tokens for any service account.
- **IMDS hop limit.** AWS docs say a hop limit of 1 can stop containers from reaching instance metadata, because the container adds a hop. EKS Auto Mode sets 1 for this reason. Two things still reach it: pods with `hostNetwork: true`, and processes on the node. Keep the node role minimal, and forbid `hostNetwork` for app pods.
- **k3s restart.** Changing the issuer restarts k3s, a few seconds without an API server. Running pods are not touched.

GCP and Azure equivalents, one line each:

- GCP: Workload Identity Federation. Register the cluster's OIDC issuer in a workload identity pool, uploading the JWKS for a self-hosted cluster ([Google docs](https://cloud.google.com/iam/docs/workload-identity-federation-with-kubernetes)).
- Azure: Microsoft Entra Workload ID. For self-managed clusters, publish the discovery document and JWKS to a public endpoint and set the API server issuer flags ([Azure docs](https://azure.github.io/azure-workload-identity/docs/installation/self-managed-clusters/oidc-issuer.html)).

### Rollout

Decision: three tiers. Git is the source of truth, Argo CD applies it, and a PR is the approval gate for production.

```mermaid
flowchart LR
	pr["PR<br/>./verify, rendered diff per env"] -- merge --> main[main]
	main -- "build image" --> dg["image digest<br/>sha256"]
	dg -- "Kargo commits image.digest to<br/>branch env/preprod" --> pre["pre-prod<br/>Argo tracks env/preprod<br/>canary"]
	pre -- "promotion PR into main sets<br/>image.digest in ops/deploy/values/prod.yaml" --> prod["prod<br/>Argo tracks main<br/>canary"]
```

| Tier | Trigger | What runs | Gate |
| --- | --- | --- | --- |
| PR | Push to a PR branch | `./verify` layers, see [CI](d-verification-and-ci.md#ci). CI renders the chart for each env and posts the diff. | Required checks and review |
| Pre-prod | Merge to `main` | Build and push the image. `./deploy promote preprod <digest>` commits the new `image.digest` to the branch `env/preprod`. Argo CD tracks that branch, so it syncs. The API canary runs, then the deploy job waits for the rollout to be healthy. | None |
| Prod | Merge of a promotion PR into `main` | The PR sets `image.digest` in `ops/deploy/values/prod.yaml`. Argo CD tracks `main`, so it syncs prod. The API canary runs with automatic rollback. | PR review |

**Prod cadence.** On demand at first. Someone, or Kargo, opens the promotion PR when pre-prod looks good. A daily release train or fully continuous promotion changes only the trigger.

**Why a PR is the gate.** GitHub Environment required reviewers and wait timers need Enterprise on private repos. Environment secrets on private repos are not in the Free plan. A PR needs neither.

**Coalescing.** The deploy job uses a `concurrency` group with `cancel-in-progress: true`. Agent-driven repos merge about 30 times a day, so deploys would queue. Cancelling is safe because deployed state lives in git. The newest merge wins.

#### GitOps with Argo CD

- The chart and the values files live in this repo under `ops/deploy/`. Argo CD renders them in the cluster. Nothing rendered is committed.
- Pre-prod state lives on the branch `env/preprod`. A Kargo freight is a commit of `main` plus an image digest. Each pre-prod promotion rebuilds `env/preprod` from that commit's `ops/deploy/`, the chart and values, writes the digest in, then commits and pushes. So `env/preprod` always equals `main`'s deploy config at the freight commit, plus one digest. Nobody edits `env/preprod` by hand, and it is never merged back into `main`. `ops/deploy/values/preprod.yaml` on `main` is the source of truth for pre-prod config. `main` stays protected, and no bot needs a branch-protection bypass.
- Prod state lives on `main`, in `ops/deploy/values/prod.yaml`. It changes only through a promotion PR.
- A digest bump commit changes only `ops/deploy/values/`. The image build workflow on `main` has `paths-ignore: ['ops/deploy/values/**']`, so a prod promotion merge does not trigger a build. Pushes to `env/preprod` never trigger the build. There is no loop.
- The Argo CD UI is read-only for people, enforced by RBAC. A break-glass role can sync, abort, and pause, and its use is audited.
- One repo with an `ops/deploy/` folder, not a separate config repo, so a stack of PRs still lands atomically.
- Argo renders with `helm template`, so there is no Helm release and no `helm rollback`. A lint in `./verify deploy` fails on `lookup`.

#### Four layers

Each layer has one tool and one trigger. A change to one layer never runs another layer's tool.

| Layer | What | Tool | When it applies |
| --- | --- | --- | --- |
| 1. Cloud infra | VM, DNS, firewall, buckets, IAM. cloud-init installs k3s and the Argo CD bootstrap. | Terraform from GitHub Actions. Plan on PR, apply on merge, per env. See [Infra rollout](#infra-rollout). | Infra PRs |
| 2. Cluster platform | cert-manager, CloudNativePG operator, Argo Rollouts, Kargo | Charts managed by Argo CD | Platform version bumps |
| 3. In-cluster data | CloudNativePG `Cluster` and `Database` objects | The app chart, sync wave -1 | Each sync |
| 4. Schema and app | Alembic migration Job, API, worker | The app chart. Migration is a `Sync` hook in wave 0. Pods are wave 1. | Each sync |

#### Progressive delivery

- **Argo Rollouts.** The `api` `Rollout` shifts traffic in canary steps of 10%, 50%, and 100%. An `AnalysisTemplate` queries the metrics that OpenTelemetry already exports, such as error rate and p95 latency, between steps. A failed analysis aborts the rollout and returns traffic to the previous ReplicaSet with no human action. The worker uses a plain rolling update.
- **Kargo.** Kargo watches GHCR for new images and promotes them between stages. A pre-prod promotion commits `image.digest` to `env/preprod`. A prod promotion opens the promotion PR into `main`. Kargo replaces a hand-written promotion script.
- **Migrations during a canary.** The migration runs before any new pod starts. Old and new pods then run against the new schema together, so expand and contract is required. This is the rule in [Changing an existing resource](a-backend-and-data.md#changing-an-existing-resource).

#### Rollback

| Change | Rollback | Rule |
| --- | --- | --- |
| App | Move the image digest back with `./deploy rollback <env>`. Argo syncs the old digest. | Never revert merge commits. Never run Terraform for an app rollback. |
| Schema | Roll forward only. | Expand and contract. A removal ships as a separate, later deploy, after the expand release has soaked. |
| Infra | Roll forward with a new PR. | Same expand and contract. Infra PRs stay separate from app PRs. CI fails a PR that touches both `infra/` and app code. |

**Emergency app rollback.** Use this when a bad release is live and the canary did not catch it:

1. Abort the rollout, or roll back, in Argo.
2. Pause auto-sync for the app.
3. Revert the digest bump commit in `ops/deploy/values/`: on `env/preprod` for pre-prod, on `main` for prod. The revert gets review after the fact.
4. Resume auto-sync.

The rollback drill in `./verify deploy` runs steps 1 to 3 on k3d. The steps are also a runbook in `docs/runbooks/rollback.md`.

PR: 19 for the chart, hooks, and drill. 21 and 22 for `./deploy` and the driver, see [Deploy drivers](#deploy-drivers).

### Infra rollout

Infra changes go to pre-prod first. Pre-prod is a second small environment, built from the same Terraform module as prod, in a separate AWS account.

```
infra/terraform/envs/
├── sandbox/   # nightly ./verify cloud, destroyed after each run
├── preprod/
└── prod/
```

Each env directory holds its state backend (an S3 bucket in that env's account), its variables, and a `revision` file. The file pins the commit of this repo whose `modules/` the env applies. Merging to `main` moves the pre-prod pin. The prod pin moves only through a promotion PR.

1. An infra PR gets the Terraform plans for `preprod` and `prod`, posted by CI.
2. On merge, `./deploy infra preprod` applies to pre-prod.
3. CI runs `./verify cloud --env preprod` (the network and IAM probes) and `./verify e2e` against pre-prod. Then the change soaks.
4. A prod infra promotion PR moves the prod pin. Merging it runs `./deploy infra prod`, then a smoke check.
5. Only then does the app canary for prod run.

A prod promotion that contains both infra and app commits splits itself. `./deploy promote prod` opens the infra-only PR first and the app PR after the infra apply and smoke check pass.

**Parity lint.** `./verify deploy` compares `envs/preprod` and `envs/prod`. Only allowlisted differences pass: node count, instance size, and domain.

**Guardrails.**

| Guardrail | How |
| --- | --- |
| No silent destroy | `./verify deploy` reads `terraform show -json` for each plan and fails on any `delete` or replace action. The PR needs an `allow-destroy` label and a second approval to pass. |
| Stateful resources survive a bad PR | `lifecycle { prevent_destroy = true }` on the state bucket, the OIDC bucket, backup buckets, data volumes, and the DNS zone. S3 versioning on every bucket. Deletion protection on managed databases and load balancers once they exist. |
| Forced replaces do not cause downtime | `create_before_destroy` on replaceable resources. |
| Infra and app stay separate | CI fails a PR that touches both `infra/` and app code. CODEOWNERS covers `infra/`. |
| Emergency infra revert | An `emergency` label lets one on-call approver merge an infra revert. `prevent_destroy` still holds. |
| Risky node changes | Swap the node pool by hand: add the new nodes, drain and remove the old ones in a later PR. Terraform does not replace a live node in place. |

**Runners and credentials.** CI runs on GitHub-hosted runners. AWS access is by OIDC role, one per env. The trust policy for the prod-apply role accepts only the `main` branch. Self-hosted runners with actions-runner-controller are a later option. The Terraform runner is GitHub Actions. Atlantis is a later option.

PR: 23.

### Deploy drivers

Decision: workflows and people reach deploy tooling through one command, `./deploy`. A driver implements it. The framework ships two drivers. An app uses exactly one.

#### The `./deploy` contract

| Command | What it does |
| --- | --- |
| `./deploy plan <env>` | Shows what a deploy would change: the rendered chart diff and the Terraform plan. Writes nothing. |
| `./deploy infra <env>` | Applies Terraform for the env at its pinned revision. |
| `./deploy promote <env> <digest>` | Makes the env serve the image with that digest. |
| `./deploy rollback <env>` | Moves the env back to the previous image. |
| `./deploy status <env>` | Reports what is serving: image, rollout state, health. |

- Each command is idempotent. Running it twice gives the same end state.
- Inputs are explicit arguments. A command reads nothing from the caller's environment except credentials.
- Exit codes match `./verify`: 0 pass, 1 fail, 2 setup error.
- A driver is thin and stateless. Deployed state lives in the values files in git, and Terraform state lives in S3.
- A lint in `./verify deploy` fails if a `run` step in `.github/workflows/deploy*.yml` or `deploy*.yaml` calls anything but `./deploy` and `./verify`. In those workflows, `uses` steps may call only `actions/checkout`, `oven-sh/setup-bun`, `astral-sh/setup-uv`, and `aws-actions/configure-aws-credentials`.

**Conformance test.** One test, run against every driver. It deploys a known image, promotes a second image, rolls back, and checks what is serving after each step through `./deploy status` and `/api/v1/meta`. `actions-argo` runs it on k3d in `./verify deploy`. A commercial driver runs it nightly, against a pre-prod-like environment on a free vendor account. The API key is a CI secret. A vendor change that breaks the driver shows up the next morning.

#### Drivers

| Driver | How it deploys | Cost |
| --- | --- | --- |
| `actions-argo` (default) | GitHub Actions calls `./deploy`. Argo CD syncs, Rollouts runs the canary, Kargo promotes. See [Rollout](#rollout). | Free. Runs in the cluster and in Actions minutes. |
| `octopus` | `./deploy` calls the Octopus API. Octopus owns the release, the environments, and the promotion. The prod gate is an Octopus manual intervention step. | Octopus free tier: 10 projects, 10 machines with Kubernetes targets excluded, and 5 concurrent tasks. Billed per project, not per deploy. Coalescing keeps the app under 5 concurrent tasks. |

Vendor figures are from December 2026. Re-check them before relying on them.

`copier.yml` asks `deploy_driver: actions-argo | octopus`, default `actions-argo`. The answer lands in `framework.yml`. A repo has exactly one driver. A lint rejects the files of a second driver.

**Rejected: Harness.** The free tier is 1,000 units a month, at 1 unit per deploy. Agent-driven repos merge about 30 times a day. With pre-prod deploys and promotions, that is 1,000 to 1,800 deploys a month, over the free tier. A price per deploy is the wrong shape for a template that agents drive.

**Considered for the default driver:**

| Option | Why not |
| --- | --- |
| Flux and Flagger | Comparable GitOps and canary tooling. No UI, and Rollouts and Kargo cover the same ground. A candidate for a later driver. |
| Plain Actions with `helm upgrade --atomic` | No drift correction and no canary. Deployed state sits in Helm release Secrets, not in git. Rollback is `helm rollback`, which can undo more than the image. |

**Where infra lives.** Terraform stays in this repo under `infra/`. A git submodule would put infra and app in different repos, which breaks atomic stacks. CODEOWNERS on `infra/` and the mixed-PR check from [Infra rollout](#infra-rollout) keep the review boundary. After the module is extracted with `git filter-repo`, apps consume it as a pinned `git::https://...?ref=vX` source.

**Future work: changing driver.** `copier update --data deploy_driver=<new>` swaps the driver files. The conformance test proves the new driver. Then cut over pre-prod, then prod, and delete the old driver's config. A migration guide and a test of this path come with the first real migration.

PR: 21 for the contract and conformance test, 22 for `actions-argo`, 24 for `octopus`.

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
