import { Stack } from "./compose";
import { SetupError } from "./errors";
import type { LayerContext } from "./layers";
import type { Outcome } from "./result";
import { ensureTools } from "./tools";

export type Check = { name: string; ok: boolean; detail: string };

export function parseChecks(output: string): Check[] {
	const checks: Check[] = [];
	for (const raw of output.split("\n")) {
		const line = raw.trimEnd();
		const match = /^(ok\s+|FAIL)\s+(.+)$/.exec(line);
		if (match) {
			const name = match[2];
			if (name === undefined) throw new SetupError(`migration check line has no name: ${line}`);
			checks.push({ name, ok: match[1] !== "FAIL", detail: "" });
		} else if (/^\s{5}\S/.test(raw) && checks.length > 0) {
			const last = checks[checks.length - 1];
			if (last && !last.ok) last.detail = last.detail ? `${last.detail}; ${raw.trim()}` : raw.trim();
		}
	}
	return checks;
}

export async function migrations(ctx: LayerContext): Promise<Outcome> {
	const tools = await ensureTools(ctx.root, ctx.log, ["squawk", "oasdiff"]);
	const stack = new Stack(ctx.root, "migrations", ctx.log);
	try {
		await stack.up(["db"]);
		await stack.must(["run", "--rm", "--no-deps", "provision"], "provision");
		let uid = "0:0";
		if (process.getuid !== undefined && process.getgid !== undefined) uid = `${process.getuid()}:${process.getgid()}`;
		const common = [
			"run",
			"--rm",
			"--no-deps",
			"--user",
			uid,
			"-v",
			`${ctx.root}/backend:/app/backend:ro`,
			"-v",
			`${ctx.root}/ops/verify/contracts:/app/ops/verify/contracts:ro`,
			"-v",
			`${tools}:/tools:ro`,
			"-e",
			"PATH=/tools:/app/.venv/bin:/usr/local/bin:/usr/bin:/bin",
			"-e",
			"PYTHONDONTWRITEBYTECODE=1",
			"-e",
			"FASTAPI_ENV=development",
		];
		const db = await stack.compose([...common, "provision", "python", "scripts/migration_db_checks.py"]);
		const lint = await stack.compose([...common, "provision", "bash", "scripts/check-migrations.sh"]);
		if (lint.code === 2) {
			return { kind: "setup", reason: `squawk or oasdiff missing, see ${ctx.log}` };
		}
		const checks = [...parseChecks(db.out), ...parseChecks(lint.out)];
		if (checks.length === 0) {
			return {
				kind: "fail",
				passed: 0,
				total: 0,
				failures: [`migration checks did not run (exit ${db.code}/${lint.code}), see ${ctx.log}`],
			};
		}
		const failed = checks.filter((c) => !c.ok);
		if (failed.length > 0 || db.code !== 0 || lint.code !== 0) {
			const failures = failed.map((c) => (c.detail ? `${c.name}: ${c.detail}` : c.name));
			if (failures.length === 0) failures.push(`checks exited ${db.code}/${lint.code}, see ${ctx.log}`);
			return { kind: "fail", passed: checks.length - failed.length, total: checks.length, failures };
		}
		return { kind: "pass", passed: checks.length, total: checks.length, unit: "checks" };
	} finally {
		await stack.down();
	}
}
