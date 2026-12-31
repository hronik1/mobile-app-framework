import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { api } from "./api";
import { backend } from "./backend";
import { Stack } from "./compose";
import { copierScaffold } from "./copier-scaffold";
import { SetupError } from "./errors";
import type { LayerContext } from "./layers";
import { migrations } from "./migrations";
import { run } from "./proc";
import type { Outcome } from "./result";

const GENERATED = [
	"Snippet",
	"--fields",
	"title:str,body:text=",
	"--belongs-to",
	"Notebook",
	"--many-to-many",
	"Tag",
	"--nest",
	"notebook",
	"--nest",
	"tags",
	"--event",
	"--no-migrate",
	"--no-client",
];

export function stripAutogenerateMarkers(source: string): string {
	return source
		.split("\n")
		.filter((line) => !line.trim().startsWith("# ###"))
		.join("\n");
}

export function migratorUrl(env: Record<string, string>): string {
	const password = env.APP_MIGRATOR_PASSWORD;
	const database = env.POSTGRES_DB;
	if (!password || !database) throw new SetupError(".env.example has no APP_MIGRATOR_PASSWORD or POSTGRES_DB");
	return `postgresql://app_migrator:${encodeURIComponent(password)}@db:5432/${database}`;
}

function linkDependencies(root: string, worktree: string): void {
	for (const dir of ["node_modules", ".venv", "frontend/node_modules", "mobile/node_modules"]) {
		if (existsSync(join(root, dir)) && !existsSync(join(worktree, dir))) {
			symlinkSync(join(root, dir), join(worktree, dir));
		}
	}
}

async function autogenerate(stack: Stack, worktree: string): Promise<void> {
	const versions = join(worktree, "backend/app/alembic/versions");
	const before = new Set(readdirSync(versions));
	let uid = "0:0";
	if (process.getuid !== undefined && process.getgid !== undefined) uid = `${process.getuid()}:${process.getgid()}`;
	await stack.must(
		[
			"run",
			"--rm",
			"--no-deps",
			"--user",
			uid,
			"-v",
			`${worktree}/backend:/app/backend`,
			"-e",
			`DATABASE_URL=${migratorUrl(stack.env)}`,
			"-e",
			"FASTAPI_ENV=development",
			"provision",
			"alembic",
			"revision",
			"--autogenerate",
			"-m",
			"add snippet",
		],
		"alembic autogenerate",
	);
	const added = readdirSync(versions).filter((name) => !before.has(name) && name.endsWith(".py"));
	if (added.length !== 1) {
		throw new SetupError(`autogenerate wrote ${added.length} migration files, expected 1, see ${stack.log}`);
	}
	const addedName = added[0];
	if (addedName === undefined) throw new SetupError("autogenerate wrote no migration file");
	const path = join(versions, addedName);
	writeFileSync(path, stripAutogenerateMarkers(readFileSync(path, "utf8")));
}

function combine(outcomes: Outcome[]): Outcome {
	let passed = 0;
	let total = 0;
	const failures: string[] = [];
	for (const outcome of outcomes) {
		if (outcome.kind === "pass") {
			passed += outcome.passed;
			total += outcome.total;
		} else if (outcome.kind === "fail") {
			passed += outcome.passed;
			total += outcome.total;
			failures.push(...outcome.failures);
		} else {
			return outcome;
		}
	}
	if (failures.length > 0) return { kind: "fail", passed, total, failures };
	return { kind: "pass", passed, total, unit: "checks" };
}

export async function scaffold(ctx: LayerContext): Promise<Outcome> {
	const parent = mkdtempSync(join(tmpdir(), "verify-scaffold-"));
	const worktree = join(parent, "tree");
	let stack: Stack | undefined;
	let added = false;
	try {
		const create = await run(["git", "worktree", "add", "--detach", worktree, "HEAD"], { cwd: ctx.root, log: ctx.log });
		if (create.code !== 0) throw new SetupError(`git worktree add failed, see ${ctx.log}`);
		added = true;
		stack = new Stack(worktree, "scaffold", ctx.log);
		linkDependencies(ctx.root, worktree);
		await stack.up(["db"]);
		await stack.must(["run", "--rm", "--no-deps", "provision"], "provision");
		let uid = "0:0";
		if (process.getuid !== undefined && process.getgid !== undefined) uid = `${process.getuid()}:${process.getgid()}`;
		await stack.must(
			[
				"run",
				"--rm",
				"--no-deps",
				"--user",
				uid,
				"-v",
				`${worktree}/backend:/app/backend`,
				"-e",
				`DATABASE_URL=${migratorUrl(stack.env)}`,
				"provision",
				"alembic",
				"upgrade",
				"head",
			],
			"alembic upgrade head",
		);
		const generated = await run([join(worktree, "scripts/new-resource"), ...GENERATED], { cwd: worktree, log: ctx.log });
		if (generated.code !== 0) {
			return { kind: "fail", passed: 0, total: 1, failures: [`new-resource exited ${generated.code}, see ${ctx.log}`] };
		}
		await autogenerate(stack, worktree);
		const client = await run(["bash", "scripts/generate-client.sh"], { cwd: worktree, log: ctx.log });
		if (client.code !== 0) {
			return { kind: "fail", passed: 1, total: 2, failures: [`generate-client.sh exited ${client.code}, see ${ctx.log}`] };
		}
		await stack.down();
		const inner: LayerContext = { ...ctx, root: worktree };
		const outcomes = [await copierScaffold(ctx), await backend(inner), await migrations(inner), await api(inner)];
		const result = combine(outcomes);
		if (result.kind === "pass") return { ...result, passed: result.passed + 2, total: result.total + 2 };
		return result;
	} finally {
		if (stack) await stack.down();
		if (added) {
			await run(["git", "worktree", "remove", "--force", worktree], { cwd: ctx.root, log: ctx.log });
		}
		rmSync(parent, { recursive: true, force: true });
	}
}
