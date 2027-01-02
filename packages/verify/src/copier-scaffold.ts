import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SetupError } from "./errors";
import type { LayerContext } from "./layers";
import { run } from "./proc";
import type { Outcome } from "./result";

const PROBE = {
	project_name: "Scaffold Probe",
	project_slug: "scaffold-probe",
	bundle_id: "com.scaffold.probe",
	domain: "probe.example.com",
} as const;

const OFF = { push: "none", realtime: "none", llm: "none", web: "false" } as const;

const REQUIRED_FILES = ["RULES.md", ".gitattributes", ".agents/skills/verify-mobile-app-framework/SKILL.md"];

const SECRET_KEYS = [
	"SECRET_KEY",
	"FIRST_SUPERUSER_PASSWORD",
	"POSTGRES_PASSWORD",
	"APP_MIGRATOR_PASSWORD",
	"APP_RUNTIME_PASSWORD",
	"MINIO_ROOT_PASSWORD",
];

export function parseAnswers(text: string): Record<string, string> {
	const values: Record<string, string> = {};
	for (const line of text.split("\n")) {
		const match = /^([A-Za-z_][A-Za-z0-9_]*):(?:\s+(.*))?$/.exec(line);
		if (!match) continue;
		const key = match[1];
		if (key === undefined) throw new SetupError("answers line has no key");
		const raw = match[2];
		if (raw === undefined) throw new SetupError(`.copier-answers.yml: ${key} has no value`);
		let value = raw.trim();
		if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1).replaceAll("''", "'");
		else if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = JSON.parse(value) as string;
		values[key] = value;
	}
	return values;
}

export function parseFeatures(text: string): Record<string, string> {
	const match = /^features:\s*\{(.*)\}\s*$/m.exec(text);
	if (!match) return {};
	const values: Record<string, string> = {};
	const features = match[1];
	if (features === undefined) throw new SetupError("framework.yml features line has no value");
	for (const part of features.split(",")) {
		const pair = /^\s*([a-z_]+):\s*(\S+)\s*$/.exec(part);
		const feature = pair?.[1];
		const choice = pair?.[2];
		if (feature !== undefined && choice !== undefined) values[feature] = choice;
	}
	return values;
}

export function envValues(text: string): Record<string, string> {
	const values: Record<string, string> = {};
	for (const line of text.split("\n")) {
		const match = /^([A-Z_]+)=(.*)$/.exec(line);
		const key = match?.[1];
		const raw = match?.[2];
		if (key !== undefined && raw !== undefined) values[key] = raw.replace(/^"(.*)"$/, "$1");
	}
	return values;
}

export function secretProblems(text: string): string[] {
	const values = envValues(text);
	const problems: string[] = [];
	if (text.includes("changethis")) problems.push(".env still contains changethis");
	const secrets = SECRET_KEYS.map((key) => values[key]);
	for (const [index, key] of SECRET_KEYS.entries()) {
		const secret = secrets[index];
		if (secret === undefined || secret === "") problems.push(`.env has no ${key}`);
	}
	if (new Set(secrets).size !== secrets.length) problems.push(".env secrets are not distinct");
	return problems;
}

export function rotationProblems(before: string, after: string): string[] {
	const oldValues = envValues(before);
	const newValues = envValues(after);
	const problems = secretProblems(after);
	for (const key of SECRET_KEYS) {
		if (oldValues[key] === newValues[key]) problems.push(`init-env --force kept the old ${key}`);
	}
	return problems;
}

type Check = { name: string; problems: string[] };

function read(app: string, file: string): string {
	const path = join(app, file);
	if (!existsSync(path)) throw new SetupError(`copier scaffold: ${file} is missing from the generated app`);
	return readFileSync(path, "utf8");
}

function expectValues(actual: Record<string, string>, expected: Record<string, string>, file: string): string[] {
	return Object.entries(expected)
		.filter(([key, value]) => actual[key] !== value)
		.map(([key, value]) => `${file}: ${key} is ${actual[key] ?? "missing"}, expected ${value}`);
}

function settingsProblems(app: string, push: string): string[] {
	const answers = parseAnswers(read(app, ".copier-answers.yml"));
	const features = parseFeatures(read(app, "framework.yml"));
	return [
		...expectValues(answers, { ...PROBE, ...OFF, push }, ".copier-answers.yml"),
		...expectValues(features, { ...OFF, push }, "framework.yml"),
	];
}

function brandingProblems(app: string): string[] {
	const problems: string[] = [];
	for (const file of REQUIRED_FILES) {
		if (!existsSync(join(app, file))) problems.push(`generated app is missing ${file}`);
	}
	const env = envValues(read(app, ".env"));
	if (env.PROJECT_NAME !== PROBE.project_name) problems.push(`.env: PROJECT_NAME is ${env.PROJECT_NAME ?? "missing"}`);
	const appJson = read(app, "mobile/app.json");
	for (const [key, value] of [
		["name", PROBE.project_name],
		["slug", PROBE.project_slug],
		["bundleIdentifier", PROBE.bundle_id],
	] as const) {
		if (!appJson.includes(`"${key}": "${value}"`)) problems.push(`mobile/app.json: ${key} is not ${value}`);
	}
	return problems;
}

async function must(cmd: string[], cwd: string, log: string, label: string): Promise<string> {
	const result = await run(cmd, { cwd, log });
	if (result.code !== 0) throw new SetupError(`${label} exited ${result.code}, see ${log}`);
	return result.out;
}

function copierCommand(): string[] {
	if (Bun.which("copier")) return ["copier"];
	if (Bun.which("uvx")) return ["uvx", "--from", "copier", "copier"];
	throw new SetupError("copier not found; install it or install uv so uvx can run it");
}

async function changedFiles(app: string, log: string): Promise<string[]> {
	const out = await must(["git", "status", "--porcelain"], app, log, "git status");
	return out
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => line.slice(3));
}

function unexpectedChanges(changed: string[]): string[] {
	const allowed = new Set([".copier-answers.yml", "framework.yml"]);
	const problems = changed.filter((file) => !allowed.has(file)).map((file) => `feature toggle also changed ${file}`);
	for (const file of allowed) {
		if (!changed.includes(file)) problems.push(`feature toggle did not change ${file}`);
	}
	return problems;
}

function driverProblems(app: string, driver: string): string[] {
	const problems: string[] = [];
	const drivers = join(app, "ops/deploy/drivers");
	const installed = existsSync(drivers) ? readdirSync(drivers).sort() : [];
	if (installed.length !== 1 || installed[0] !== driver) {
		problems.push(`ops/deploy/drivers: expected only ${driver}, found ${installed.length === 0 ? "nothing" : installed.join(", ")}`);
	}
	if (existsSync(join(app, "ops/deploy/driver-templates"))) problems.push("ops/deploy/driver-templates is still present");
	const features = parseFeatures(read(app, "framework.yml"));
	if (features.deploy_driver !== driver) {
		problems.push(`framework.yml: deploy_driver is ${features.deploy_driver ?? "missing"}, expected ${driver}`);
	}
	return problems;
}

async function deployDriverChecks(source: string, parent: string, log: string): Promise<Check[]> {
	const checks: Check[] = [];
	for (const driver of ["actions-argo", "octopus"]) {
		const app = join(parent, `app-${driver}`);
		await must(
			[...copierCommand(), "copy", "--defaults", "--trust", "--vcs-ref=HEAD", "-d", `deploy_driver=${driver}`, resolve(source), app],
			source,
			log,
			`copier copy deploy_driver=${driver}`,
		);
		const problems = driverProblems(app, driver);
		const origin = join(parent, `origin-${driver}.git`);
		for (const args of [
			["init", "-q", "-b", "main"],
			["config", "user.name", "verify"],
			["config", "user.email", "verify@example.com"],
			["config", "commit.gpgsign", "false"],
			["add", "-A"],
			["commit", "-q", "-m", "scaffold"],
		]) {
			await must(["git", ...args], app, log, `git ${args[0]}`);
		}
		await must(["git", "init", "-q", "--bare", origin], parent, log, "git init bare origin");
		const tree = (await must(["git", "rev-parse", "HEAD^{tree}"], source, log, "git rev-parse source tree")).trim();
		const snapshot = (
			await must(
				["git", "-c", "user.name=verify", "-c", "user.email=verify@example.com", "commit-tree", tree, "-m", "snapshot"],
				source,
				log,
				"git commit-tree snapshot",
			)
		).trim();
		await must(["git", "push", "-q", origin, snapshot + ":refs/heads/main"], source, log, "git push snapshot to origin main");
		await must(["git", "remote", "add", "origin", origin], app, log, "git remote add origin");
		await must(["git", "fetch", "-q", "origin"], app, log, "git fetch origin");
		const head = (await must(["git", "rev-parse", "HEAD"], app, log, "git rev-parse HEAD")).trim();
		for (const env of ["sandbox", "preprod", "prod"]) {
			const revision = join(app, "infra/terraform/envs", env, "revision");
			if (!existsSync(revision))
				throw new SetupError("copier scaffold: infra/terraform/envs/" + env + "/revision is missing from the generated app");
			await Bun.write(revision, head + "\n");
		}
		await must(["git", "commit", "-q", "-am", "pin environment revisions to the scaffold commit"], app, log, "git commit revisions");
		await must(["bun", "install", "--frozen-lockfile"], app, log, `bun install in the ${driver} app`);
		const verify = await run(["./verify", "deploy", "--static"], { cwd: app, log });
		if (verify.code !== 0) problems.push(`./verify deploy --static exited ${verify.code} in the ${driver} app, see ${log}`);
		checks.push({ name: `deploy_driver ${driver}`, problems });
	}
	return checks;
}

export async function copierScaffold(ctx: LayerContext): Promise<Outcome> {
	const parent = mkdtempSync(join(tmpdir(), "verify-copier-"));
	const source = join(parent, "source");
	const app = join(parent, "app");
	const checks: Check[] = [];
	let added = false;
	try {
		const create = await run(["git", "worktree", "add", "--detach", source, "HEAD"], { cwd: ctx.root, log: ctx.log });
		if (create.code !== 0) throw new SetupError(`git worktree add for the copier source failed, see ${ctx.log}`);
		added = true;
		const data = Object.entries({ ...OFF, ...PROBE }).flatMap(([key, value]) => ["-d", `${key}=${value}`]);
		await must(
			[...copierCommand(), "copy", "--defaults", "--trust", "--vcs-ref=HEAD", ...data, resolve(source), app],
			ctx.root,
			ctx.log,
			"copier copy",
		);
		checks.push({ name: "generated files", problems: [...settingsProblems(app, "none"), ...brandingProblems(app)] });
		checks.push({ name: "secrets", problems: secretProblems(read(app, ".env")) });

		for (const args of [
			["init", "-q"],
			["config", "user.name", "verify"],
			["config", "user.email", "verify@example.com"],
			["config", "commit.gpgsign", "false"],
			["add", "-A"],
			["commit", "-q", "-m", "scaffold"],
		]) {
			await must(["git", ...args], app, ctx.log, `git ${args[0]}`);
		}

		const initial = read(app, ".env");
		await must(["./scripts/init-env"], app, ctx.log, "init-env");
		const kept = read(app, ".env");
		checks.push({ name: "init-env idempotent", problems: kept === initial ? [] : ["init-env changed an existing .env"] });
		await must(["./scripts/init-env", "--force"], app, ctx.log, "init-env --force");
		checks.push({ name: "init-env --force", problems: rotationProblems(kept, read(app, ".env")) });
		const dirty = await changedFiles(app, ctx.log);
		checks.push({
			name: "init-env leaves git clean",
			problems: dirty.length === 0 ? [] : [`init-env changed tracked files: ${dirty.join(", ")}`],
		});

		await must(["./scripts/enable-feature", "push"], app, ctx.log, "enable-feature push");
		checks.push({
			name: "enable push",
			problems: [...settingsProblems(app, "expo"), ...unexpectedChanges(await changedFiles(app, ctx.log))],
		});
		await must(["git", "commit", "-q", "-am", "enable push"], app, ctx.log, "git commit");

		await must(["./scripts/disable-feature", "push"], app, ctx.log, "disable-feature push");
		checks.push({
			name: "disable push",
			problems: [...settingsProblems(app, "none"), ...unexpectedChanges(await changedFiles(app, ctx.log))],
		});

		await must(["./verify", "doctor"], app, ctx.log, "./verify doctor in the generated app");
		checks.push({ name: "generated doctor", problems: [] });
		await must(["uv", "run", "python", "scripts/test_scaffold_scripts.py"], app, ctx.log, "scaffold script tests in the generated app");
		checks.push({ name: "generated script tests", problems: [] });

		checks.push(...(await deployDriverChecks(source, parent, ctx.log)));
	} finally {
		if (added) await run(["git", "worktree", "remove", "--force", source], { cwd: ctx.root, log: ctx.log });
		rmSync(parent, { recursive: true, force: true });
	}
	const failures = checks.flatMap((check) => check.problems);
	const passed = checks.filter((check) => check.problems.length === 0).length;
	if (failures.length > 0) return { kind: "fail", passed, total: checks.length, failures };
	return { kind: "pass", passed, total: checks.length, unit: "checks" };
}
