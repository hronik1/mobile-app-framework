import { describe, expect, test } from "bun:test";
import {
	budgetProblems,
	imageProblems,
	lookupProblems,
	mergeValues,
	parseManifests,
	poolConnections,
	serviceLinkProblems,
	waveProblems,
} from "./deploy-checks";

const PINNED = `repo/app@sha256:${"a".repeat(64)}`;

const values = {
	api: { replicas: 2, maxReplicas: 4, processes: 4, dbPoolSize: 2, dbMaxOverflow: 1 },
	worker: { replicas: 1, maxReplicas: 1, dbPoolSize: 2, dbMaxOverflow: 1 },
	temporal: { enabled: false },
	postgres: { maxConnections: 100, overheadConnections: 24 },
};

function workload(kind: string, name: string, image: string, annotations: Record<string, string> = {}): string {
	return JSON.stringify({ kind, metadata: { name, annotations }, spec: { template: { spec: { containers: [{ name, image }] } } } });
}

describe("lookupProblems", () => {
	test("flags lookup inside a template action, not in prose", () => {
		const problems = lookupProblems({
			"bad.yaml": 'data: {{ (lookup "v1" "Secret" "ns" "x").data }}',
			"ok.yaml": "# lookup is banned\nname: {{ .Values.name }}",
		});
		expect(problems).toEqual([expect.stringContaining("bad.yaml")]);
	});
});

describe("rendered manifests", () => {
	test("rejects tags and missing digests on workloads and the CNPG cluster", () => {
		const manifests = parseManifests(
			[
				workload("Deployment", "ok", PINNED),
				workload("Rollout", "tagged", "repo/app:latest"),
				JSON.stringify({ kind: "Cluster", metadata: { name: "postgres" }, spec: { imageName: "pg:18" } }),
			].join("\n---\n"),
		);
		expect(imageProblems(manifests)).toEqual([expect.stringContaining("Rollout/tagged"), expect.stringContaining("Cluster/postgres")]);
	});

	test("rejects a pod that lets Services inject env vars", () => {
		const manifests = parseManifests(workload("Deployment", "flagd", PINNED));
		expect(serviceLinkProblems(manifests)).toEqual([expect.stringContaining("Deployment/flagd")]);
	});

	test("rejects a document that is not a Kubernetes object", () => {
		expect(() => parseManifests("just: text")).toThrow("no kind");
	});

	test("reports a wrong sync wave and a missing workload", () => {
		const manifests = parseManifests(
			[
				workload("Cluster", "postgres", PINNED, { "argocd.argoproj.io/sync-wave": "-1" }),
				workload("Job", "prestart", PINNED, { "argocd.argoproj.io/sync-wave": "0", "argocd.argoproj.io/hook": "Sync" }),
				workload("Rollout", "api", PINNED, { "argocd.argoproj.io/sync-wave": "0" }),
			].join("\n---\n"),
		);
		expect(waveProblems(manifests)).toEqual([expect.stringContaining("Rollout/api"), "Deployment/worker is not rendered"]);
	});
});

describe("pool budget", () => {
	test("counts every api process, the canary surge pod, and the worker", () => {
		expect(poolConnections(values)).toBe(5 * 12 + 3 + 24);
		expect(poolConnections({ ...values, temporal: { enabled: true } })).toBe(5 * 12 + 2 * 3 + 24);
	});

	test("fails on overflow and on a worker count that differs from the image", () => {
		const big = { ...values, api: { ...values.api, maxReplicas: 8 } };
		expect(budgetProblems("prod", big, 2)).toEqual([expect.stringContaining("workers"), expect.stringContaining("exceeds")]);
		expect(budgetProblems("prod", values, 4)).toEqual([]);
	});

	test("merges values the way Helm layers a values file", () => {
		expect(mergeValues({ api: { replicas: 1, processes: 4 }, host: "" }, { api: { replicas: 2 } })).toEqual({
			api: { replicas: 2, processes: 4 },
			host: "",
		});
	});
});
