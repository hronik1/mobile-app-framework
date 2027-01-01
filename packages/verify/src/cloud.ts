import { existsSync, readdirSync } from "node:fs";
import {
	type Access,
	checkPlanJson,
	contractFreshness,
	hasModuleTests,
	iamProbeProblems,
	moduleDirs,
	networkProbeProblems,
	parseLiveConfig,
	parsePlanRequest,
	type Reach,
} from "./cloud-checks";
import { isRecord } from "./deploy-checks";
import { SetupError } from "./errors";
import { parityProblems } from "./infra-parity";
import type { LayerContext } from "./layers";
import { run } from "./proc";
import type { Outcome } from "./result";
import { ensureTools } from "./tools";

type StaticCheck = { name: string; problems: () => string[] | Promise<string[]> };

export async function planProblems(ctx: LayerContext): Promise<string[]> {
	const request = parsePlanRequest(ctx.passthrough);
	if (request === undefined) return [];
	const file = Bun.file(request.path.startsWith("/") ? request.path : `${ctx.root}/${request.path}`);
	if (!(await file.exists())) throw new SetupError(`plan JSON ${request.path} does not exist`);
	let plan: unknown;
	try {
		plan = JSON.parse(await file.text());
	} catch {
		throw new SetupError(`plan JSON ${request.path} is not valid JSON`);
	}
	if (!isRecord(plan)) throw new SetupError(`plan JSON ${request.path} is not an object`);
	return checkPlanJson(plan, request.allowed);
}

function moduleChecks(ctx: LayerContext, tools: string, module: string): StaticCheck[] {
	const cwd = `${ctx.root}/${module}`;
	const data = `${ctx.root}/verify-out/cloud/${module.replace(/\//g, "_")}`;
	const step = (name: string, cmd: string[], env?: Record<string, string>): StaticCheck => ({
		name: `${name} ${module}`,
		problems: async () => {
			const result = await run(cmd, { cwd, log: ctx.log, env: { TF_DATA_DIR: data, ...env } });
			return result.code === 0 ? [] : [`${cmd.slice(1).join(" ")} failed: ${result.out.trim().split("\n").slice(0, 6).join(" | ")}`];
		},
	});
	return [
		step("tofu init", [`${tools}/tofu`, "init", "-backend=false", "-input=false"]),
		step("tofu validate", [`${tools}/tofu`, "validate"]),
		...(hasModuleTests(cwd) ? [step("tofu test", [`${tools}/tofu`, "test"])] : []),
		step("tflint", [`${tools}/tflint`, "--chdir=."]),
		step("trivy config", [`${tools}/trivy`, "config", "--quiet", "--exit-code", "1", "."]),
	];
}

export async function cloud(ctx: LayerContext): Promise<Outcome> {
	const checks: StaticCheck[] = [
		{ name: "contract doc fresh", problems: () => contractFreshness(ctx.root) },
		{ name: "plan has no destroy or replace", problems: () => planProblems(ctx) },
		{ name: "preprod and prod parity", problems: () => parityProblems(ctx.root) },
	];
	const modules = moduleDirs(ctx.root);
	if (modules.length > 0) {
		const tools = await ensureTools(ctx.root, ctx.log, ["tofu", "tflint", "trivy"]);
		checks.push(...modules.flatMap((module) => moduleChecks(ctx, tools, module)));
		const envs = ctx.root + "/infra/terraform/envs";
		if (existsSync(envs)) {
			const dirs = readdirSync(envs, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => "infra/terraform/envs/" + entry.name)
				.sort();
			checks.push(...dirs.flatMap((dir) => moduleChecks(ctx, tools, dir)));
		}
	} else if (existsSync(`${ctx.root}/infra/terraform/modules`)) {
		checks.push({ name: "modules present", problems: () => ["infra/terraform/modules has no module directories"] });
	}
	const failures: string[] = [];
	let passed = 0;
	for (const check of checks) {
		const problems = await check.problems();
		if (problems.length === 0) passed++;
		else failures.push(...problems.map((problem) => `${check.name}: ${problem}`));
	}
	if (failures.length > 0) return { kind: "fail", passed, total: checks.length, failures };
	if (ctx.static) return { kind: "pass", passed, total: checks.length, unit: "static checks" };
	parseLiveConfig(ctx.passthrough, process.env);
	throw new SetupError("live cloud probes need the AWS sandbox OIDC role, which is not wired yet");
}

export type ProbeRunner = {
	network: () => Promise<ReadonlyMap<string, Reach>>;
	iam: () => Promise<ReadonlyMap<string, Access>>;
};

export async function runProbes(runner: ProbeRunner): Promise<string[]> {
	return [...networkProbeProblems(await runner.network()), ...iamProbeProblems(await runner.iam())];
}
