export type Manifest = {
	kind: string;
	metadata: { name: string; annotations?: Record<string, string> };
	spec?: ManifestSpec;
};

type Container = { name: string; image: string };
type PodSpec = { containers?: Container[]; initContainers?: Container[]; enableServiceLinks?: boolean };
type ManifestSpec = { imageName?: string; template?: { spec?: PodSpec } };

export type PoolValues = {
	api: { replicas: number; maxReplicas: number; processes: number; dbPoolSize: number; dbMaxOverflow: number };
	worker: { replicas: number; maxReplicas: number; dbPoolSize: number; dbMaxOverflow: number };
	temporal: { enabled: boolean };
	postgres: { maxConnections: number; overheadConnections: number };
};

const DIGEST_PINNED = /@sha256:[0-9a-f]{64}$/;
const WORKLOADS = ["Deployment", "Rollout", "StatefulSet", "DaemonSet", "Job"];

export function lookupProblems(templates: Record<string, string>): string[] {
	return Object.entries(templates)
		.filter(([, text]) => [...text.matchAll(/\{\{[\s\S]*?\}\}/g)].some(([action]) => /\blookup\b/.test(action)))
		.map(([file]) => `${file} calls lookup, which returns nothing under Argo CD`);
}

function isManifest(value: unknown): value is Manifest {
	if (typeof value !== "object" || value === null || !("kind" in value) || !("metadata" in value)) return false;
	return typeof value.kind === "string" && typeof value.metadata === "object" && value.metadata !== null && "name" in value.metadata;
}

export function parseManifests(yaml: string): Manifest[] {
	const parsed: unknown = Bun.YAML.parse(yaml);
	const documents = (Array.isArray(parsed) ? parsed : [parsed]).filter((doc) => doc !== null);
	return documents.map((doc) => {
		if (!isManifest(doc)) throw new Error(`rendered document has no kind and metadata.name: ${JSON.stringify(doc).slice(0, 200)}`);
		return doc;
	});
}

function images(manifest: Manifest): string[] {
	if (manifest.kind === "Cluster") {
		const image = manifest.spec?.imageName;
		if (!image) throw new Error(`Cluster/${manifest.metadata.name} has no spec.imageName`);
		return [image];
	}
	if (!WORKLOADS.includes(manifest.kind)) return [];
	const pod = manifest.spec?.template?.spec;
	return [...(pod?.initContainers ?? []), ...(pod?.containers ?? [])].map((container) => container.image);
}

export function imageProblems(manifests: Manifest[]): string[] {
	return manifests.flatMap((manifest) =>
		images(manifest)
			.filter((image) => !DIGEST_PINNED.test(image))
			.map((image) => `${manifest.kind}/${manifest.metadata.name} image is not digest-pinned: ${image || "(none)"}`),
	);
}

export function serviceLinkProblems(manifests: Manifest[]): string[] {
	return manifests
		.filter((manifest) => WORKLOADS.includes(manifest.kind) && manifest.spec?.template?.spec?.enableServiceLinks !== false)
		.map((manifest) => `${manifest.kind}/${manifest.metadata.name} needs enableServiceLinks: false, or Service env vars override settings`);
}

const WAVES = [
	{ kind: "Cluster", name: "postgres", wave: "-1", hook: undefined },
	{ kind: "Job", name: "prestart", wave: "0", hook: "Sync" },
	{ kind: "Rollout", name: "api", wave: "1", hook: undefined },
	{ kind: "Deployment", name: "worker", wave: "1", hook: undefined },
] as const;

export function waveProblems(manifests: Manifest[]): string[] {
	return WAVES.flatMap(({ kind, name, wave, hook }) => {
		const found = manifests.find((m) => m.kind === kind && m.metadata.name === name);
		if (!found) return [`${kind}/${name} is not rendered`];
		const actualWave = found.metadata.annotations?.["argocd.argoproj.io/sync-wave"];
		const actualHook = found.metadata.annotations?.["argocd.argoproj.io/hook"];
		if (actualWave === wave && actualHook === hook) return [];
		return [`${kind}/${name} has sync wave ${actualWave} and hook ${actualHook}, expected ${wave} and ${hook}`];
	});
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeValues(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
	const merged = { ...base };
	for (const [key, value] of Object.entries(override)) {
		const previous = merged[key];
		merged[key] = isRecord(previous) && isRecord(value) ? mergeValues(previous, value) : value;
	}
	return merged;
}

export function poolConnections({ api, worker, temporal, postgres }: PoolValues): number {
	const apiPod = api.processes * (api.dbPoolSize + api.dbMaxOverflow);
	const workerPod = worker.dbPoolSize + worker.dbMaxOverflow;
	const apiPods = Math.max(api.replicas, api.maxReplicas) + 1;
	const workerPods = Math.max(worker.replicas, worker.maxReplicas) + (temporal.enabled ? 1 : 0);
	return apiPods * apiPod + workerPods * workerPod + postgres.overheadConnections;
}

export function budgetProblems(env: string, values: PoolValues, imageWorkers: number): string[] {
	const problems: string[] = [];
	if (values.api.processes !== imageWorkers) {
		problems.push(`${env}: api.processes is ${values.api.processes} but backend/Dockerfile starts ${imageWorkers} workers`);
	}
	const total = poolConnections(values);
	if (total > values.postgres.maxConnections) {
		problems.push(`${env}: pool budget ${total} exceeds max_connections ${values.postgres.maxConnections}`);
	}
	return problems;
}
