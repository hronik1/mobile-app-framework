import { readdirSync, readFileSync } from "node:fs";
import { planProblems } from "./cloud";
import { cloudLeaks } from "./cloud-leak";
import {
	budgetProblems,
	checkDeployPackageTypes,
	checkDeployWorkflows,
	checkSingleDeployDriver,
	imageProblems,
	isRecord,
	lookupProblems,
	mergeValues,
	type PoolValues,
	parseManifests,
	runDeployPackageTests,
	serviceLinkProblems,
	waveProblems,
} from "./deploy-checks";
import { drill } from "./deploy-drill";
import { octopusLive, parseOctopusLiveRequest } from "./deploy-octopus";
import { SetupError } from "./errors";
import { parityProblems } from "./infra-parity";
import type { LayerContext } from "./layers";
import { run } from "./proc";
import type { Outcome } from "./result";
import { ensureTools } from "./tools";

const CHART = "ops/deploy/chart";
const ENVS = ["ci", "preprod", "prod"] as const;
const OPTIONAL = ["--set", "valkey.enabled=true", "--set", "temporal.enabled=true", "--set", "hpa.enabled=true"];
const DIGEST = `sha256:${"0".repeat(64)}`;

const NEGATIVE = [
	{ name: "missing digest", set: "image.digest=", error: "image.digest is required" },
	{ name: "latest digest", set: "image.digest=latest", error: "image.digest must match" },
	{ name: "pool budget overflow", set: "api.maxReplicas=20", error: "connection pool budget" },
	{ name: "no existing secret", set: "secrets.create=false,secrets.existingSecret=", error: "secrets.existingSecret is required" },
] as const;

function readValues(path: string): Record<string, unknown> {
	const parsed: unknown = Bun.YAML.parse(readFileSync(path, "utf8"));
	if (!isRecord(parsed)) throw new SetupError(`${path} is not a YAML mapping`);
	return parsed;
}

function isPoolValues(value: Record<string, unknown>): value is Record<string, unknown> & PoolValues {
	const numbers = (section: string, keys: string[]) => {
		const found = value[section];
		return isRecord(found) && keys.every((key) => typeof found[key] === "number");
	};
	return (
		numbers("api", ["replicas", "maxReplicas", "processes", "dbPoolSize", "dbMaxOverflow"]) &&
		numbers("worker", ["replicas", "maxReplicas", "dbPoolSize", "dbMaxOverflow"]) &&
		numbers("postgres", ["maxConnections", "overheadConnections"]) &&
		isRecord(value.temporal)
	);
}

type StaticCheck = { name: string; problems: () => string[] | Promise<string[]> };

function staticChecks(ctx: LayerContext, helm: string): StaticCheck[] {
	const template = (env: string, extra: readonly string[]) =>
		run([helm, "template", "maf", CHART, "--namespace", "maf", "-f", `ops/deploy/values/${env}.yaml`, ...extra], {
			cwd: ctx.root,
		});
	const render = async (env: string, extra: readonly string[]) => {
		const result = await template(env, extra);
		if (result.code !== 0) return [`helm template ${env} failed: ${result.out.trim()}`];
		const manifests = parseManifests(result.out);
		return [...imageProblems(manifests), ...serviceLinkProblems(manifests), ...waveProblems(manifests)];
	};
	const workers = /"--workers", "(\d+)"/.exec(readFileSync(`${ctx.root}/backend/Dockerfile`, "utf8"))?.[1];
	if (workers === undefined) throw new SetupError("backend/Dockerfile has no --workers value");
	const imageWorkers = Number(workers);
	const variants = [...ENVS.map((env) => ({ env, label: env, extra: [] })), { env: "ci", label: "ci + optional", extra: OPTIONAL }];

	return [
		{ name: "one deploy driver", problems: () => checkSingleDeployDriver(ctx.root) },
		{ name: "preprod and prod parity", problems: () => parityProblems(ctx.root) },
		{ name: "plan has no destroy or replace", problems: () => planProblems(ctx) },
		{ name: "deploy workflows", problems: () => checkDeployWorkflows(ctx.root) },
		{ name: "packages/deploy tests", problems: () => runDeployPackageTests(ctx.root, ctx.log) },
		{ name: "packages/deploy types", problems: () => checkDeployPackageTypes(ctx.root, ctx.log) },
		{ name: "no AWS identifiers outside the AWS module", problems: () => cloudLeaks(ctx.root) },
		{
			name: "no lookup in templates",
			problems: () => {
				const dir = `${ctx.root}/${CHART}/templates`;
				return lookupProblems(Object.fromEntries(readdirSync(dir).map((file) => [file, readFileSync(`${dir}/${file}`, "utf8")])));
			},
		},
		...variants.map(({ env, label, extra }) => ({
			name: `lint and render ${label}`,
			problems: async () => {
				const args = [helm, "lint", CHART, "-f", `ops/deploy/values/${env}.yaml`, ...extra];
				const lint = await run(args, { cwd: ctx.root, log: ctx.log });
				return [...(lint.code === 0 ? [] : [`helm lint ${label} failed: ${lint.out.trim()}`]), ...(await render(env, extra))];
			},
		})),
		...ENVS.map((env) => ({
			name: `pool budget ${env}`,
			problems: () => {
				const merged = mergeValues(readValues(`${ctx.root}/${CHART}/values.yaml`), readValues(`${ctx.root}/ops/deploy/values/${env}.yaml`));
				if (!isPoolValues(merged)) return [`${env}: values lack the pool budget numbers`];
				return budgetProblems(env, merged, imageWorkers);
			},
		})),
		...NEGATIVE.map(({ name, set, error }) => ({
			name: `render rejects ${name}`,
			problems: async () => {
				const result = await template("ci", ["--set", `image.digest=${DIGEST}`, "--set", set]);
				if (result.code !== 0 && result.out.includes(error)) return [];
				return [`${name}: expected helm to fail with "${error}", got exit ${result.code}`];
			},
		})),
	];
}

export async function deploy(ctx: LayerContext): Promise<Outcome> {
	const octopus = parseOctopusLiveRequest(ctx.passthrough);
	if (octopus.live) return octopusLive(ctx, octopus);
	const tools = await ensureTools(ctx.root, ctx.log, ["helm"]);
	const checks = staticChecks(ctx, `${tools}/helm`);
	const failures: string[] = [];
	let passed = 0;
	for (const check of checks) {
		const problems = await check.problems();
		if (problems.length === 0) passed++;
		else failures.push(...problems.map((problem) => `${check.name}: ${problem}`));
	}
	if (failures.length > 0) return { kind: "fail", passed, total: checks.length, failures };
	if (ctx.static) return { kind: "pass", passed, total: checks.length, unit: "static checks" };
	const live = await drill(ctx);
	const total = checks.length + live.total;
	if (live.failures.length > 0) return { kind: "fail", passed: passed + live.passed, total, failures: live.failures };
	return { kind: "pass", passed: passed + live.passed, total, unit: "static and live checks" };
}
