import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { LLM } from "../../../mobile/src/llm/types";
import { SetupError } from "./errors";
import type { LayerContext } from "./layers";
import { findServerBinary, LlamaCppHostLLM, serverBinary } from "./llama-cpp-host";
import { EVAL_MODEL_ID, type ResolvedModel, resolveModel } from "./model-cache";
import { run } from "./proc";
import type { Outcome } from "./result";

const EVAL_TASKS = ["todo-extract", "injection"];
const EVAL_SEED = 1;
const REGRESSION_TOLERANCE = 0.02;
const MAX_TOKENS = 160;
type Row = { input: string; expected: unknown };
type Task = {
	name: string;
	promptVersion: string;
	buildPrompt: (input: string) => string;
	jsonSchema?: object;
	checks: Record<string, (output: string, row: Row) => number>;
	thresholds: Record<string, number>;
	baseline: Record<string, number>;
	rows: Row[];
};
export type CheckResult = {
	task: string;
	check: string;
	rate: number;
	bar: number;
	baseline: number;
	status: "ok" | "below bar" | "regression";
};
type TaskResult = {
	task: string;
	cases: number;
	passRate: number;
	checks: CheckResult[];
};
export type EvalReport = {
	model: string;
	quantization: string;
	sha256: string;
	modelBytes: number;
	seed: number;
	gitSha: string;
	promptVersions: Record<string, string>;
	tokensPerSecond: number;
	timeToFirstTokenMs: number;
	peakMemoryMb: number;
	tasks: TaskResult[];
};
function readRates(dir: string, name: string, file: string): Record<string, number> {
	const value: unknown = JSON.parse(readFileSync(join(dir, file), "utf8"));
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new SetupError(`evals/${name}/${file} must be an object of check rates`);
	}
	for (const [check, rate] of Object.entries(value)) {
		if (typeof rate !== "number" || !Number.isFinite(rate)) {
			throw new SetupError(`evals/${name}/${file} rate for ${check} is not a number`);
		}
	}
	return value as Record<string, number>;
}
async function loadTask(root: string, name: string): Promise<Task> {
	const dir = join(root, "evals", name);
	for (const file of ["cases.jsonl", "scorer.ts", "prompt.ts", "thresholds.json", "baseline.json"]) {
		if (!existsSync(join(dir, file))) throw new SetupError(`evals/${name}/${file} is missing`);
	}
	const checks = ((await import(join(dir, "scorer.ts"))) as { checks: Task["checks"] }).checks;
	const thresholds = readRates(dir, name, "thresholds.json");
	const baseline = readRates(dir, name, "baseline.json");
	for (const [file, rates] of [
		["thresholds.json", thresholds],
		["baseline.json", baseline],
	] as const) {
		const missing = Object.keys(checks).filter((check) => !(check in rates));
		const extra = Object.keys(rates).filter((check) => !(check in checks));
		if (missing.length > 0 || extra.length > 0) {
			throw new SetupError(
				`evals/${name}/${file} does not match the scorer checks: missing [${missing.join(", ")}], unknown [${extra.join(", ")}]`,
			);
		}
	}
	const prompt = (await import(join(dir, "prompt.ts"))) as {
		PROMPT_VERSION: string;
		buildPrompt: (input: string) => string;
		JSON_SCHEMA?: object;
	};
	const rows = readFileSync(join(dir, "cases.jsonl"), "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Row);
	return {
		name,
		promptVersion: prompt.PROMPT_VERSION,
		buildPrompt: prompt.buildPrompt,
		jsonSchema: prompt.JSON_SCHEMA,
		checks,
		thresholds,
		baseline,
		rows,
	};
}
function peakRssMb(pid: number | undefined): number {
	if (pid === undefined) return 0;
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const hwm = /VmHWM:\s+(\d+) kB/.exec(status);
		return hwm ? Number(hwm[1]) / 1024 : 0;
	} catch {
		return 0;
	}
}
export function judge(task: string, check: string, rate: number, bar: number, baseline: number): CheckResult {
	const rounded = Math.round(rate * 10000) / 10000;
	let status: CheckResult["status"] = "ok";
	if (rounded < bar) status = "below bar";
	else if (rounded < baseline - REGRESSION_TOLERANCE - 1e-9) status = "regression";
	return { task, check, rate: rounded, bar, baseline, status };
}
export async function runEval(
	root: string,
	llm: LLM,
	model: ResolvedModel,
	tasks = EVAL_TASKS,
	pid: () => number | undefined = () => undefined,
): Promise<EvalReport> {
	const results: TaskResult[] = [];
	const promptVersions: Record<string, string> = {};
	let tokens = 0;
	let decodeMs = 0;
	let ttftTotal = 0;
	let generations = 0;
	let peak = 0;
	for (const name of tasks) {
		const task = await loadTask(root, name);
		promptVersions[name] = task.promptVersion;
		const sums: Record<string, number> = Object.fromEntries(Object.keys(task.checks).map((check) => [check, 0]));
		let passedCases = 0;
		for (const row of task.rows) {
			const started = performance.now();
			let first: number | undefined;
			let count = 0;
			let text = "";
			for await (const token of llm.generate(task.buildPrompt(row.input), {
				temperature: 0,
				seed: EVAL_SEED,
				maxTokens: MAX_TOKENS,
				jsonSchema: task.jsonSchema,
			})) {
				first ??= performance.now();
				count += 1;
				text += token.text;
			}
			const ended = performance.now();
			if (first !== undefined) {
				ttftTotal += first - started;
				decodeMs += ended - first;
				tokens += Math.max(count - 1, 0);
				generations += 1;
			}
			peak = Math.max(peak, peakRssMb(pid()));
			let allPassed = true;
			for (const [check, score] of Object.entries(task.checks)) {
				const value = score(text, row);
				const previous = sums[check];
				if (previous === undefined) throw new SetupError(`evals: missing total for check ${check}`);
				sums[check] = previous + value;
				if (value < 1) allPassed = false;
			}
			if (allPassed) passedCases += 1;
		}
		const checks = Object.entries(sums).map(([check, sum]) =>
			judge(
				name,
				check,
				task.rows.length === 0 ? 0 : sum / task.rows.length,
				task.thresholds[check] as number,
				task.baseline[check] as number,
			),
		);
		const passRate = task.rows.length === 0 ? 0 : passedCases / task.rows.length;
		results.push({
			task: name,
			cases: task.rows.length,
			passRate: Math.round(passRate * 10000) / 10000,
			checks,
		});
	}
	const git = await run(["git", "rev-parse", "--short", "HEAD"], { cwd: root });
	return {
		model: model.id,
		quantization: model.quantization ?? "unknown",
		sha256: model.sha256 ?? "unknown",
		modelBytes: existsSync(model.path) ? statSync(model.path).size : 0,
		seed: EVAL_SEED,
		gitSha: git.code === 0 ? git.out.trim() : "unknown",
		promptVersions,
		tokensPerSecond: decodeMs > 0 ? Math.round((tokens / decodeMs) * 1000 * 100) / 100 : 0,
		timeToFirstTokenMs: generations > 0 ? Math.round((ttftTotal / generations) * 10) / 10 : 0,
		peakMemoryMb: Math.round(peak),
		tasks: results,
	};
}
export function formatEval(report: EvalReport): string {
	const lines: string[] = [];
	for (const task of report.tasks) {
		lines.push(`llm-eval ${task.task}  model=${report.model}  cases=${task.cases}`);
		for (const check of task.checks) {
			const delta = check.rate - check.baseline;
			const note = check.status === "ok" ? "ok" : `FAIL ${check.status}${delta < 0 ? `, ${(delta * 100).toFixed(1)} vs baseline` : ""}`;
			lines.push(
				`  ${check.check.padEnd(20)} ${check.rate.toFixed(2)}  (bar ${check.bar.toFixed(2)}, baseline ${check.baseline.toFixed(2)})  ${note}`,
			);
		}
	}
	return lines.join("\n");
}
function markdownReport(report: EvalReport): string {
	const path = "packages/verify/templates/llm-eval.md.tmpl";
	let template: string;
	try {
		template = readFileSync(new URL("../templates/llm-eval.md.tmpl", import.meta.url), "utf8");
	} catch (error) {
		throw new SetupError(`cannot read ${path}: ${String(error)}`);
	}
	const rows: string[] = [];
	for (const task of report.tasks) {
		for (const check of task.checks) {
			rows.push(
				`| ${task.task} | ${task.cases} | ${check.check} | ${check.rate.toFixed(2)} | ${check.bar.toFixed(2)} | ${check.baseline.toFixed(2)} | ${check.status} |`,
			);
		}
		rows.push(`| ${task.task} | ${task.cases} | all checks | ${task.passRate.toFixed(2)} | | | |`);
	}
	const values = new Map<string, string>([
		["model", String(report.model)],
		["quantization", String(report.quantization)],
		["sha256", String(report.sha256)],
		["modelBytes", String(report.modelBytes)],
		["seed", String(report.seed)],
		["gitSha", String(report.gitSha)],
		["tokensPerSecond", String(report.tokensPerSecond)],
		["timeToFirstTokenMs", String(report.timeToFirstTokenMs)],
		["peakMemoryMb", String(report.peakMemoryMb)],
		[
			"promptVersions",
			Object.entries(report.promptVersions)
				.map(([task, version]) => `- prompt version ${task}: ${version}`)
				.join("\n"),
		],
		["rows", rows.join("\n")],
	]);
	for (const key of values.keys()) {
		if (!template.includes(`{{${key}}}`)) throw new SetupError(`${path} is missing placeholder {{${key}}}`);
	}
	return template.replace(
		/^[{][{](promptVersions|rows)[}][}]\n|[{][{](\w+)[}][}]/gm,
		(_, block: string | undefined, inline: string | undefined) => {
			const key = block === undefined ? inline : block;
			if (key === undefined) throw new SetupError(`${path} has an invalid placeholder`);
			const value = values.get(key);
			if (value === undefined) throw new SetupError(`${path} has unknown placeholder {{${key}}}`);
			if (block === undefined) return value;
			return value.length === 0 ? value : `${value}\n`;
		},
	);
}
export async function writeReport(root: string, report: EvalReport): Promise<string> {
	const dir = join(root, "verify-out", "llm-eval");
	mkdirSync(dir, { recursive: true });
	const base = join(dir, report.model.replace(/[^A-Za-z0-9._-]/g, "_"));
	await Bun.write(`${base}.json`, `${JSON.stringify(report, null, "\t")}\n`);
	await Bun.write(`${base}.md`, markdownReport(report));
	return base;
}
export function evalOutcome(report: EvalReport, base: string): Outcome {
	const checks = report.tasks.flatMap((task) => task.checks);
	const failed = checks.filter((check) => check.status !== "ok");
	if (failed.length > 0) {
		return {
			kind: "regression",
			detail: `${failed.map((check) => `${check.task}.${check.check} ${check.status}`).join(", ")}; report ${base}.md`,
		};
	}
	return {
		kind: "pass",
		passed: checks.length,
		total: checks.length,
		unit: "checks",
	};
}
export async function llmEval(ctx: LayerContext): Promise<Outcome> {
	if (findServerBinary() === null) {
		throw new SetupError(
			`${serverBinary()} not found. Install a llama.cpp release build and put llama-server on PATH, or set LLAMA_SERVER_BIN`,
		);
	}
	const model = await resolveModel(EVAL_MODEL_ID);
	const llm = new LlamaCppHostLLM();
	await llm.load({ id: model.id, uri: model.path });
	try {
		const report = await runEval(ctx.root, llm, model, EVAL_TASKS, () => llm.pid());
		const base = await writeReport(ctx.root, report);
		console.log(formatEval(report));
		return evalOutcome(report, base);
	} finally {
		await llm.unload();
	}
}
