import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect } from "node:tls";
import { actionsArgoConformance } from "./deploy-argo";
import { isRecord } from "./deploy-checks";
import { Cluster, Fatal, HTTPS_NODE_PORT, waitFor } from "./deploy-cluster";
import { SetupError } from "./errors";
import type { LayerContext } from "./layers";
import { dockerReachable } from "./system";
import { ensureTools } from "./tools";

const NS = "maf";
const HOST = "api.localhost";
const INGRESS_PATHS = ["/healthz", "/readyz", "/api/v1/meta"];
const CANARY_PAUSE = "3s";
const ADDONS = ["cert-manager.yaml", "cnpg.yaml", "argo-rollouts.yaml", "argo-cd.yaml"];
const ADDON_WORKLOADS = [
	["deployment", "kube-system", "traefik"],
	["deployment", "cert-manager", "cert-manager-webhook"],
	["deployment", "cnpg-system", "cnpg-controller-manager"],
	["deployment", "argo-rollouts", "argo-rollouts"],
	["deployment", "argocd", "argocd-repo-server"],
	["deployment", "argocd", "argocd-redis"],
	["statefulset", "argocd", "argocd-application-controller"],
] as const;
const SYNC_SECONDS = 420;
const TRANSIENT_COMPARISON_ERRORS = [
	"rpc error: code = DeadlineExceeded desc = ",
	"rpc error: code = Unavailable desc = ",
	"stream terminated by RST_STREAM",
	"connect: connection refused",
	"error reading from server: EOF",
	"transport is closing",
];

type Meta = { name: string; uid: string; creationTimestamp: string; generation: number };
type Condition = { type: string; status: string; lastTransitionTime: string };
type Pod = {
	metadata: Meta;
	spec: { containers: { image: string }[] };
	status: { containerStatuses?: { ready: boolean; state: { running?: object } }[] };
};
type Rollout = { metadata: Meta; status?: { phase?: string; observedGeneration?: string; currentPodHash?: string; stableRS?: string } };
type OperationState = {
	phase: string;
	message?: string;
	startedAt?: string;
	finishedAt?: string;
	syncResult?: { source?: { helm?: { valuesObject?: { image?: { digest?: string } } } } };
};
type Application = { status?: { operationState?: OperationState } };

export type SyncOperation = {
	phase: string;
	message?: string;
	startedAt?: string;
	finishedAt?: string;
	digest?: string;
};

type SyncAction = { kind: "done" } | { kind: "wait" | "refresh" | "fail"; detail: string };

function transientComparisonError(message: string | undefined): boolean {
	if (message === undefined || !message.startsWith("ComparisonError")) return false;
	return TRANSIENT_COMPARISON_ERRORS.some((marker) => message.includes(marker));
}

function syncAction(
	digest: string,
	operation: SyncOperation | undefined,
	refreshed: string | undefined,
): { action: SyncAction; refreshed: string | undefined } {
	if (operation === undefined || operation.digest !== digest) {
		return { action: { kind: "wait", detail: "sync not started" }, refreshed };
	}
	if (operation.phase === "Succeeded") return { action: { kind: "done" }, refreshed };
	if (operation.phase === "Failed" || operation.phase === "Error") {
		const detail = operation.message === undefined ? operation.phase : operation.message;
		if (!transientComparisonError(operation.message)) return { action: { kind: "fail", detail }, refreshed };
		const attempt = JSON.stringify({ startedAt: operation.startedAt, finishedAt: operation.finishedAt, detail });
		if (refreshed === attempt) return { action: { kind: "wait", detail }, refreshed };
		return { action: { kind: "refresh", detail }, refreshed: attempt };
	}
	const detail = operation.message === undefined ? operation.phase : `${operation.phase}: ${operation.message}`;
	return { action: { kind: "wait", detail }, refreshed };
}

type SyncClock = { now: () => number; sleep: (ms: number) => Promise<void> };

export async function awaitSync(
	digest: string,
	poll: () => Promise<SyncOperation | undefined>,
	refresh: () => Promise<void>,
	clock: SyncClock = { now: () => performance.now(), sleep: (ms) => Bun.sleep(ms) },
): Promise<void> {
	const deadline = clock.now() + SYNC_SECONDS * 1000;
	let refreshed: string | undefined;
	let pending = "sync not started";
	for (;;) {
		try {
			const next = syncAction(digest, await poll(), refreshed);
			if (next.action.kind === "done") return;
			if (next.action.kind === "fail") throw new Fatal(next.action.detail);
			if (next.action.kind === "refresh") await refresh();
			refreshed = next.refreshed;
			pending = next.action.detail;
		} catch (error) {
			if (error instanceof Fatal) throw error;
			pending = String(error);
		}
		if (clock.now() > deadline) {
			throw new Error(`timed out after ${SYNC_SECONDS}s waiting for Argo CD sync of ${digest.slice(0, 19)}: ${pending.slice(-600)}`);
		}
		await clock.sleep(500);
	}
}

type Drill = { cluster: Cluster; values: Record<string, unknown> };

async function get<T>(cluster: Cluster, args: string[]): Promise<T> {
	return JSON.parse(await cluster.kube(["get", ...args, "-o", "json"])) as T;
}

const apiPods = async (cluster: Cluster) =>
	(await get<{ items: Pod[] }>(cluster, ["pods", "-n", NS, "-l", "app.kubernetes.io/component=api"])).items;

const runsDigest = (pod: Pod, digest: string) => pod.spec.containers.some((c) => c.image.endsWith(digest));

async function ingress(drill: Drill, path: string): Promise<number> {
	const response = await fetch(`https://127.0.0.1:${drill.cluster.httpsPort}${path}`, {
		headers: { Host: HOST },
		tls: { rejectUnauthorized: false, serverName: HOST },
		signal: AbortSignal.timeout(5000),
		keepalive: false,
	});
	await response.arrayBuffer();
	return response.status;
}

function servedCertificate(port: number): Promise<string | undefined> {
	return new Promise((resolve, reject) => {
		const socket = connect({ host: "127.0.0.1", port, servername: HOST, rejectUnauthorized: false }, () => {
			resolve(socket.getPeerX509Certificate()?.fingerprint256);
			socket.end();
		});
		socket.on("error", reject);
	});
}

export function certificateMismatch(issued: string, served: string | undefined): string | undefined {
	if (served === undefined || served === "") return "no certificate served";
	return served === issued ? undefined : "another certificate is served";
}

export function issuedCertBase64(secret: unknown): string {
	const data = isRecord(secret) ? secret.data : undefined;
	const cert = isRecord(data) ? data["tls.crt"] : undefined;
	if (typeof cert !== "string" || cert.trim() === "") {
		throw new SetupError("secret api-tls has no tls.crt");
	}
	return cert;
}

async function expectIssuedCertificate(cluster: Cluster): Promise<void> {
	const secret = await get<unknown>(cluster, ["secret", "api-tls", "-n", NS]);
	const issued = new X509Certificate(atob(issuedCertBase64(secret))).fingerprint256;
	await waitFor("Traefik to serve the cert-manager certificate", 60, async () =>
		certificateMismatch(issued, await servedCertificate(cluster.httpsPort)),
	);
}

async function expectIngress(drill: Drill): Promise<void> {
	for (const path of INGRESS_PATHS) {
		await waitFor(`${path} through Traefik`, 60, async () => {
			const status = await ingress(drill, path);
			return status === 200 ? undefined : `HTTP ${status}`;
		});
	}
}

async function withoutFailedRequests(drill: Drill, during: () => Promise<void>): Promise<void> {
	let done = false;
	let sent = 0;
	const failures: string[] = [];
	const traffic = (async () => {
		while (!done) {
			for (const path of ["/healthz", "/readyz"]) {
				const result = await ingress(drill, path).catch((error: unknown) => String(error));
				sent++;
				if (result !== 200) failures.push(`${path} ${result}`);
			}
			await Bun.sleep(100);
		}
	})();
	let stepError: unknown;
	try {
		await during();
	} catch (error) {
		stepError = error;
	} finally {
		done = true;
		await traffic;
	}
	console.log(`        ${sent} requests during the step, ${failures.length} failed`);
	if (stepError !== undefined) throw stepError;
	if (failures.length > 0) throw new Error(`${failures.length}/${sent} requests failed: ${failures.slice(0, 5).join(", ")}`);
}

async function sync(drill: Drill, digest: string): Promise<void> {
	const valuesObject = { ...drill.values, image: { repository: `${drill.cluster.inClusterRegistry}/backend`, digest } };
	const syncOptions = ["CreateNamespace=true"];
	const patch = { spec: { source: { helm: { valuesObject } } }, operation: { sync: { syncOptions } } };
	await drill.cluster.kube(["patch", "application", "maf", "-n", "argocd", "--type", "merge", "-p", JSON.stringify(patch)]);
	await awaitSync(
		digest,
		async () => {
			const operation = (await get<Application>(drill.cluster, ["application", "maf", "-n", "argocd"])).status?.operationState;
			if (operation === undefined) return undefined;
			return { ...operation, digest: operation.syncResult?.source?.helm?.valuesObject?.image?.digest };
		},
		async () => {
			await drill.cluster.kube(["annotate", "application", "maf", "-n", "argocd", "argocd.argoproj.io/refresh=hard", "--overwrite"]);
			const retry = { operation: { sync: { syncOptions } } };
			await drill.cluster.kube(["patch", "application", "maf", "-n", "argocd", "--type", "merge", "-p", JSON.stringify(retry)]);
		},
	);
}

async function healthy(drill: Drill, digest: string): Promise<void> {
	await waitFor("api Rollout Healthy on the new revision", 240, async () => {
		const rollout = await get<Rollout>(drill.cluster, ["rollout", "api", "-n", NS]);
		const status = rollout.status;
		const settled =
			status?.phase === "Healthy" &&
			status.observedGeneration === String(rollout.metadata.generation) &&
			status.currentPodHash === status.stableRS;
		if (!settled) return JSON.stringify(status);
		const pods = await apiPods(drill.cluster);
		return pods.every((pod) => runsDigest(pod, digest) && pod.status.containerStatuses?.every((c) => c.ready))
			? undefined
			: "api pods still changing";
	});
	await drill.cluster.kube(["rollout", "status", "deployment/worker", "-n", NS, "--timeout=180s"]);
}

async function installAddons(cluster: Cluster, manifests: string): Promise<void> {
	for (const namespace of ["argocd", "argo-rollouts"]) await cluster.kube(["create", "namespace", namespace]);
	for (const file of ADDONS) {
		const namespace = file.startsWith("argo-") ? ["-n", file === "argo-cd.yaml" ? "argocd" : "argo-rollouts"] : [];
		await cluster.kube(["apply", "--server-side", ...namespace, "-f", `${manifests}/${file}`], `install ${file}`);
	}
	await cluster.kube(["set", "env", "deployment/argocd-repo-server", "-n", "argocd", "ARGOCD_GPG_ENABLED=false"]);
	for (const [kind, namespace, name] of ADDON_WORKLOADS) {
		await waitFor(`${kind} ${namespace}/${name}`, 300, async () => {
			await cluster.kube(["rollout", "status", `${kind}/${name}`, "-n", namespace, "--timeout=10s"]);
			return undefined;
		});
	}
	const nodePort = { spec: { type: "NodePort", ports: [{ port: 443, nodePort: HTTPS_NODE_PORT }] } };
	await cluster.kube(["patch", "service", "traefik", "-n", "kube-system", "-p", JSON.stringify(nodePort)]);
}

export function chartVersion(chartYaml: string): string {
	const parsed: unknown = Bun.YAML.parse(chartYaml);
	const version = isRecord(parsed) ? parsed.version : undefined;
	if (typeof version !== "string" || version.trim() === "") {
		throw new SetupError("ops/deploy/chart/Chart.yaml has no version field");
	}
	return version.trim();
}

async function createApplication(cluster: Cluster, root: string): Promise<void> {
	await cluster.helm(["package", "ops/deploy/chart", "--destination", cluster.dir], "helm package");
	const version = chartVersion(readFileSync(`${root}/ops/deploy/chart/Chart.yaml`, "utf8"));
	const repository = `oci://localhost:${cluster.registryPort}/charts`;
	await cluster.helm(["push", `${cluster.dir}/maf-${version}.tgz`, repository, "--plain-http"], "helm push");
	await waitFor("cert-manager to accept the selfsigned ClusterIssuer", 120, async () => {
		const issuer = { apiVersion: "cert-manager.io/v1", kind: "ClusterIssuer", metadata: { name: "selfsigned" }, spec: { selfSigned: {} } };
		await cluster.apply(issuer, "issuer");
		return undefined;
	});
	const source = { repoURL: `${cluster.inClusterRegistry}/charts`, chart: "maf", targetRevision: version, helm: { releaseName: "maf" } };
	await cluster.apply(
		{
			apiVersion: "v1",
			kind: "List",
			items: [
				{
					apiVersion: "v1",
					kind: "Secret",
					metadata: { name: "maf-charts", namespace: "argocd", labels: { "argocd.argoproj.io/secret-type": "repository" } },
					stringData: { type: "helm", name: "maf-charts", url: source.repoURL, enableOCI: "true", insecureOCIForceHttp: "true" },
				},
				{
					apiVersion: "argoproj.io/v1alpha1",
					kind: "AppProject",
					metadata: { name: "default", namespace: "argocd" },
					spec: {
						sourceRepos: ["*"],
						destinations: [{ server: "*", namespace: "*" }],
						clusterResourceWhitelist: [{ group: "*", kind: "*" }],
					},
				},
				{
					apiVersion: "argoproj.io/v1alpha1",
					kind: "Application",
					metadata: { name: "maf", namespace: "argocd" },
					spec: {
						project: "default",
						source,
						destination: { name: "in-cluster", namespace: NS },
						syncPolicy: { syncOptions: ["CreateNamespace=true"] },
					},
				},
			],
		},
		"application",
	);
}

type Job = { metadata: Meta; status: { startTime: string; completionTime?: string } };

async function expectMigrationBefore(cluster: Cluster, what: string[]): Promise<Job> {
	const job = await get<Job>(cluster, ["job", "prestart", "-n", NS]);
	const done = job.status.completionTime;
	if (!done) throw new Error("prestart Job did not complete");
	for (const workload of what) {
		const found = await get<{ metadata: Meta }>(cluster, [workload, "-n", NS]);
		if (found.metadata.creationTimestamp < done) throw new Error(`${workload} was created before the migration Job finished`);
	}
	return job;
}

async function firstSync(drill: Drill, digest: string): Promise<void> {
	await sync(drill, digest);
	await healthy(drill, digest);
	const job = await expectMigrationBefore(drill.cluster, ["rollout/api", "deployment/worker"]);
	const postgres = await get<{ status: { conditions: Condition[] } }>(drill.cluster, ["cluster.postgresql.cnpg.io", "postgres", "-n", NS]);
	const ready = postgres.status.conditions.find((c) => c.type === "Ready");
	if (ready?.status !== "True" || ready.lastTransitionTime > job.status.startTime) {
		throw new Error(`prestart started ${job.status.startTime} before Postgres was ready: ${JSON.stringify(ready)}`);
	}
	await drill.cluster.kube(["get", "secret", "postgres-app", "-n", NS]);
	const query = "select extname from pg_extension where extname = 'uuid-ossp'";
	const extension = await drill.cluster.kube(["exec", "-n", NS, "postgres-1", "-c", "postgres", "--", "psql", "-d", "app", "-tAc", query]);
	if (!extension.includes("uuid-ossp")) throw new Error("uuid-ossp is not installed in the app database");
	await expectIssuedCertificate(drill.cluster);
	await expectIngress(drill);
}

async function upgrade(drill: Drill, digest: string): Promise<void> {
	const before = await get<Job>(drill.cluster, ["job", "prestart", "-n", NS]);
	await withoutFailedRequests(drill, async () => {
		await sync(drill, digest);
		await healthy(drill, digest);
	});
	const rollout = await get<Rollout>(drill.cluster, ["rollout", "api", "-n", NS]);
	const job = await expectMigrationBefore(drill.cluster, [`replicaset/api-${rollout.status?.currentPodHash}`]);
	if (job.metadata.uid === before.metadata.uid) throw new Error("the migration Job did not run again for the new digest");
	const events = await drill.cluster.kube(["get", "events", "-n", NS, "--field-selector", "involvedObject.kind=Rollout", "-o", "json"]);
	for (const weight of [10, 50, 100]) {
		if (!events.includes(`(setWeight: ${weight})`)) throw new Error(`no canary event for setWeight ${weight}`);
	}
	await expectIngress(drill);
}

async function rollback(drill: Drill, good: string, broken: string): Promise<void> {
	await withoutFailedRequests(drill, async () => {
		await sync(drill, broken);
		await waitFor("the broken canary to stall unready or be promoted", 180, async () => {
			const canary = (await apiPods(drill.cluster)).filter((pod) => runsDigest(pod, broken));
			const stuck = canary.some((pod) => pod.status.containerStatuses?.some((c) => c.state.running && !c.ready));
			if (stuck || canary.length === 0) return stuck ? undefined : `${canary.length} canary pods`;
			const current = (await get<Rollout>(drill.cluster, ["rollout", "api", "-n", NS])).status;
			const promoted = current?.phase === "Healthy" || current?.currentPodHash === current?.stableRS;
			return promoted ? undefined : `${canary.length} canary pods, not promoted yet`;
		});
		await Bun.sleep(10_000);
		const rollout = await get<Rollout>(drill.cluster, ["rollout", "api", "-n", NS]);
		if (rollout.status?.phase === "Healthy" || rollout.status?.currentPodHash === rollout.status?.stableRS) {
			throw new Error(`the broken revision was promoted: ${JSON.stringify(rollout.status)}`);
		}
		const abort = ["patch", "rollout", "api", "-n", NS, "--subresource=status", "--type=merge", "-p", '{"status":{"abort":true}}'];
		await drill.cluster.kube(abort);
		await waitFor("the abort to remove the canary", 180, async () => {
			const phase = (await get<Rollout>(drill.cluster, ["rollout", "api", "-n", NS])).status?.phase;
			const pods = await apiPods(drill.cluster);
			const serving = pods.every((pod) => runsDigest(pod, good) && pod.status.containerStatuses?.every((c) => c.ready));
			return phase === "Degraded" && serving ? undefined : `phase ${phase}, ${pods.length} pods`;
		});
		await sync(drill, good);
		await healthy(drill, good);
	});
	await expectIngress(drill);
}

async function diagnose(cluster: Cluster): Promise<void> {
	for (const args of [
		["get", "pods,jobs,rollouts,clusters.postgresql.cnpg.io,ingress", "-A", "-o", "wide"],
		["get", "application", "maf", "-n", "argocd", "-o", "yaml"],
		["get", "application", "maf-preprod", "-n", "argocd", "-o", "yaml"],
		["get", "events", "-n", NS, "--sort-by=.lastTimestamp"],
		["get", "events", "-n", "app", "--sort-by=.lastTimestamp"],
		["logs", "-n", NS, "job/prestart", "--tail=60"],
		["logs", "-n", NS, "deployment/flagd", "--previous", "--tail=20"],
		["logs", "-n", NS, "-l", "app.kubernetes.io/component=api", "--tail=60", "--prefix"],
	]) {
		await cluster.kube(args).catch(() => "");
	}
}

export async function drill(ctx: LayerContext): Promise<{ passed: number; total: number; failures: string[] }> {
	if (!(await dockerReachable())) throw new SetupError("Docker is not reachable. Run ./verify doctor");
	const tools = await ensureTools(ctx.root, ctx.log, ["helm", "kubectl", "k3d", "tofu", ...ADDONS]);
	const cluster = new Cluster(ctx.root, tools, ctx.log);
	const parsed: unknown = Bun.YAML.parse(readFileSync(`${ctx.root}/ops/deploy/values/ci.yaml`, "utf8"));
	if (!isRecord(parsed) || !isRecord(parsed.api)) throw new SetupError("ops/deploy/values/ci.yaml has no api section");
	const state: Drill = { cluster, values: { ...parsed, api: { ...parsed.api, canary: { pause: CANARY_PAUSE } } } };

	let v1 = "";
	let v2 = "";
	let broken = "";
	const steps: [string, () => Promise<void>][] = [
		["create k3d cluster and registry", () => cluster.up()],
		[
			"build and push three backend images",
			async () => {
				const build = ["-f", "backend/Dockerfile", "."];
				v1 = await cluster.buildAndPush("v1", build);
				v2 = await cluster.buildAndPush("v2", ["--label", "maf.verify=v2", ...build]);
				const from = `localhost:${cluster.registryPort}/backend:v1`;
				await Bun.write(`${cluster.dir}/broken/Dockerfile`, `FROM ${from}\nCMD ["sleep", "infinity"]\n`);
				broken = await cluster.buildAndPush("broken", [`${cluster.dir}/broken`]);
				if (new Set([v1, v2, broken]).size !== 3) throw new Error("the three images do not have distinct digests");
			},
		],
		["install Traefik, cert-manager, CloudNativePG, Argo Rollouts, Argo CD", () => installAddons(cluster, tools)],
		["publish the chart and create the Argo CD Application", () => createApplication(cluster, ctx.root)],
		["sync: waves, Postgres, migration, ingress over TLS", () => firstSync(state, v1)],
		["canary upgrade with no failed requests", () => upgrade(state, v2)],
		["abort a broken canary, roll back the digest", () => rollback(state, v2, broken)],
		[
			"actions-argo driver conformance through Git, Argo CD, and Rollouts",
			async () => {
				await actionsArgoConformance(cluster, ctx.root, tools, { a: v1, b: v2 });
			},
		],
	];

	let passed = 0;
	const failures: string[] = [];
	try {
		for (const [name, step] of steps) {
			const started = performance.now();
			try {
				await step();
			} catch (error) {
				if (error instanceof SetupError) throw error;
				failures.push(`${name}: ${error instanceof Error ? error.message : String(error)} (see ${ctx.log})`);
				await diagnose(cluster);
				break;
			}
			passed++;
			console.log(`  ok    ${name}  ${((performance.now() - started) / 1000).toFixed(1)}s`);
		}
	} finally {
		await cluster.down();
	}
	return { passed, total: steps.length, failures };
}
