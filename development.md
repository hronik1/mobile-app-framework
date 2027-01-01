# FastAPI Project - Development

## Local Development

For local development, run PostgreSQL and Mailpit with Docker Compose, and run the FastAPI and Vite development servers locally.

Create `.env` from the committed defaults, then start the supporting services:

```bash
cp .env.example .env
docker compose up -d db mailpit
```

Then, from the `backend` directory, install the dependencies and prepare the database:

```bash
uv sync
uv run bash scripts/prestart.sh
```

Start the FastAPI development server:

```bash
uv run fastapi dev
```

In another terminal, from the project root, install the frontend dependencies and start the Vite development server:

```bash
bun install
bun run dev
```

Now you can open these URLs:

Frontend development server: <http://localhost:5173>

Backend API: <http://localhost:8000>

Automatic interactive API documentation with Swagger UI: <http://localhost:8000/docs>

Mailpit: <http://localhost:8025>

The frontend development server uses the backend at `http://localhost:8000`, as configured in `frontend/.env`.

### Frontend Served by FastAPI

Build the frontend from the `frontend` directory:

```bash
bun run build
```

The build is written to `backend/app/frontend` and served by FastAPI at <http://localhost:8000>. Rebuild the frontend after making frontend changes.

## Full Stack with Docker Compose

To run the backend and built frontend in Docker Compose:

```bash
docker compose watch
```

The `prestart` service migrates the database and creates the first superuser. `backend` waits for it to finish.

Now you can open these URLs:

Application, with the frontend and API served by FastAPI: <http://localhost:8000>

Automatic interactive API documentation with Swagger UI: <http://localhost:8000/docs>

Adminer, database web administration: <http://localhost:8080>

Traefik UI, to see how the routes are being handled by the proxy: <http://localhost:8090>

Mailpit: <http://localhost:8025>

Stop a locally running FastAPI server before starting the Compose backend because both use port `8000`.

**Note**: The first time you start the stack, it might take a minute for all the services to be ready. To monitor it, use `docker compose logs`, or `docker compose logs backend` for the backend service.

## Mailpit

[Mailpit](https://mailpit.axllent.org) captures emails sent during local development instead of delivering them. The local backend connects to it at `localhost:1025`, and the Compose backend connects to the `mailpit` service. Captured emails are available at <http://localhost:8025>.

## Observability

The backend and the worker export traces and metrics to an OpenTelemetry Collector when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. The `observability` profile starts the collector and Grafana (`grafana/otel-lgtm`). It is off by default, so set both:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 docker compose --profile observability watch
```

Grafana is at <http://localhost:3000>. Logs stay on stdout: read them with `docker compose logs`. To send telemetry elsewhere, change the exporter in `ops/otel/collector.yaml`.

## Feature flags

The `flagd` service serves `ops/deploy/flags/flags.json` to the backend, and `GET /api/v1/meta` returns the public flags. flagd reloads the file when you edit it. To add a flag, see [backend/README.md](backend/README.md#feature-flags).

To make older app builds update, set `MIN_SUPPORTED_APP_VERSION` to a `MAJOR.MINOR.PATCH` version. The backend answers 426 to a request whose `X-App-Version` header is lower.

## Workflows

Temporal is off by default. The `temporal` profile starts a development Temporal server and the `workflow-worker`. To let the backend and the outbox worker start workflows, also set `TEMPORAL_ENABLED`:

```bash
TEMPORAL_ENABLED=true docker compose --profile temporal watch
```

The development server keeps its state in memory, so a restart loses all workflows. To write and start workflows, see [backend/README.md](backend/README.md#workflows).

## Object storage and cache

Compose runs MinIO and creates the `app` bucket. Set `MINIO_ROOT_PASSWORD` in `.env`, with at least 8 characters. The MinIO console is at <http://localhost:9001> (user `minioadmin`). A phone cannot reach `localhost`, so set `S3_PUBLIC_ENDPOINT_URL` and publish port 9000 on your LAN address to test uploads from a device.

Valkey is off by default. To add it and to use the APIs, see [backend/README.md](backend/README.md#cache).

## Deployment

`./deploy <plan|infra|rollback|status> <env>` and `./deploy promote <env> <digest>` run the driver named by `features.deploy_driver` in `framework.yml`. Add `--json` for machine-readable output. The driver lives in `ops/deploy/drivers/<name>/index.ts` and exports `createDriver(repoRoot)`, which returns a `DeployDriver` from `packages/deploy/src/contract.ts`.

The `actions-argo` driver reads and updates deployment state on the `origin` remote, or in the local repository when no remote exists. Set git `user.name` and `user.email`, or the corresponding `GIT_AUTHOR_*` and `GIT_COMMITTER_*` environment variables, before creating deployment commits. Production promotions and rollbacks open pull requests against `main`. To verify a live environment, set `DEPLOY_PREPROD_META_URL` or `DEPLOY_PROD_META_URL` to its base URL. Set `DEPLOY_PREPROD_KUBE_CONTEXT` or `DEPLOY_PROD_KUBE_CONTEXT` to its kubeconfig context to also check Argo CD and the Rollout.

`runDriverConformance` in `packages/deploy/src/conformance.ts` checks a driver against an environment with no release. The environment's `/api/v1/meta` endpoint must return the serving image as `image_digest`.

### GitHub Actions deployment

`.github/workflows/deploy.yml` renders a read-only Helm plan for each environment on every pull request. Pushes to `main` report the status of both environments, except pushes that change only `ops/deploy/values/`. Kargo promotes newly published images to pre-prod. Run the workflow manually to execute `plan`, `infra`, `promote`, `rollback`, or `status`. Commands that change deployment state run only when the workflow is dispatched from `main`.

Set the repository variables `DEPLOY_PREPROD_META_URL` and `DEPLOY_PROD_META_URL` to the base URLs of the environments to check live health. For `infra`, set `AWS_ROLE_ARN_PREPROD`, `AWS_ROLE_ARN_PROD`, and `AWS_REGION` to configure the OIDC roles and AWS region. Pass `--pinned-tools` to `./deploy` to use the checksum-verified Linux tools pinned for `./verify`.

### Argo CD and Kargo setup

Before applying the manifests, replace `https://github.com/mobile-app-framework/mobile-app-framework.git` in `ops/deploy/argo/` and `ops/deploy/kargo/` with your repository URL. Set the image repository in `ops/deploy/kargo/warehouse.yaml` and both Kargo stages to match `image.repository` in `ops/deploy/chart/values.yaml`. Publish backend images with the full Git commit SHA as the tag. The Kargo manifests target Kargo v1.12.

1. In each environment's cluster, apply `ops/deploy/argo/project.yaml`, then create the `maf-secrets` Secret in namespace `app`.
2. Adjust the `developers` and `deployers` groups in `ops/deploy/argo/rbac.yaml` to match your identity provider, then apply that file.
3. Apply `ops/deploy/argo/app-preprod.yaml` in the pre-prod cluster. Apply `ops/deploy/argo/app-prod.yaml` in the production cluster.
4. Install Kargo in the pre-prod cluster and apply `ops/deploy/kargo/project.yaml`. If the `ProjectConfig` fails because Kargo is still creating the `maf` namespace, repeat the command.
5. Create a repository credentials Secret in the Kargo `maf` namespace with label `kargo.akuity.io/cred-type: git`. Then apply `warehouse.yaml`, `stage-preprod.yaml`, and `stage-prod.yaml` from `ops/deploy/kargo/` in that order.

For rollback instructions, see [Roll back an application release](ops/deploy/ROLLBACK.md).

## Docker Compose Files and Environment Variables

The main `compose.yml` file contains the configuration shared by the whole stack. Docker Compose loads it automatically.

The `compose.override.yml` file adds local development settings, such as mounting the source code as a volume. Docker Compose also loads it automatically and applies it on top of `compose.yml`.

The backend reads local settings from the `.env` file. Docker Compose also uses it for variable interpolation and passes the settings each container needs.

After changing variables, make sure you restart the stack:

```bash
docker compose watch
```

## The `.env` File

`.env` is gitignored. Create it from the committed `.env.example`:

```bash
cp .env.example .env
```

`.env.example` contains local development defaults, passwords, and other configuration. Its hostnames use `localhost` for processes running on your machine. Docker Compose overrides hostnames such as the database and SMTP server with their Compose service names.

Do not store deployment secrets in `.env`.

## Pre-commit Hooks and Code Linting

The project uses [prek](https://prek.j178.dev/), a modern alternative to [pre-commit](https://pre-commit.com/), for code linting and formatting.

You can find a file `.pre-commit-config.yaml` with configurations at the root of the project.

### Install `prek` to Run Automatically

`prek` is already part of the dependencies of the project.

From the project root, install the Git hook so that `prek` runs automatically before each commit:

```bash
uv run prek install -f
```

The `-f` flag forces the installation, in case there was already a `pre-commit` hook previously installed.

Now whenever you try to commit, for example with:

```bash
git commit
```

`prek` will check and format the code you are about to commit. If it modifies any files, add those files to Git again before committing.

### Run `prek` Manually

You can also run `prek` manually on all files from the project root:

```bash
uv run prek run --all-files
```
