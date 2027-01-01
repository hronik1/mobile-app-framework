import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyChange, parseChangedFiles, separationProblems } from "./infra-separation";

test("classifies infra, app, and everything else", () => {
	expect(classifyChange("infra/terraform/envs/prod/main.tf")).toBe("infra");
	for (const dir of ["backend", "mobile", "frontend", "web"]) expect(classifyChange(`${dir}/file`)).toBe("app");
	for (const dir of ["ops/deploy/values", "packages/deploy", "packages/verify", "docs", "infrastructure"]) {
		expect(classifyChange(`${dir}/file`)).toBe("other");
	}
});

describe("separationProblems", () => {
	test("passes infra-only, app-only, and deploy-tooling changes", () => {
		expect(separationProblems(["infra/terraform/modules/aws/main.tf", "docs/x.md"])).toEqual([]);
		expect(separationProblems(["backend/app/main.py", "mobile/app.json"])).toEqual([]);
		expect(
			separationProblems(["infra/terraform/modules/aws/main.tf", "ops/deploy/chart/Chart.yaml", "packages/deploy/src/cli.ts"]),
		).toEqual([]);
		expect(separationProblems([])).toEqual([]);
	});

	test("fails a PR that touches both infra and app code, naming the files", () => {
		expect(separationProblems(["infra/terraform/envs/prod/main.tf", "backend/app/api.py", "frontend/src/a.ts"])).toEqual([
			"PR touches both infra/ and app code; split it into an infra PR and an app PR",
			"infra: infra/terraform/envs/prod/main.tf",
			"app: backend/app/api.py",
			"app: frontend/src/a.ts",
		]);
	});
});

describe("parseChangedFiles", () => {
	test("drops blank lines", () => {
		expect(parseChangedFiles("infra/a.tf\n\nbackend/b.py\n")).toEqual(["infra/a.tf", "backend/b.py"]);
	});
});

test("infra-separation CLI checks real git commits and reports exit codes", () => {
	const cli = fileURLToPath(new URL("./infra-separation.ts", import.meta.url));
	const root = mkdtempSync(join(tmpdir(), "maf-separation-"));
	function git(...args: string[]): string {
		const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
		const result = Bun.spawnSync(["git", ...identity, "-c", "core.hooksPath=/dev/null", ...args], { cwd: root });
		if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
		return result.stdout.toString().trim();
	}
	function commit(...files: string[]): string {
		for (const file of files) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), "content\n");
		}
		git("add", "-A");
		git("commit", "-qm", "change");
		return git("rev-parse", "HEAD");
	}
	function run(...args: string[]) {
		const result = Bun.spawnSync([process.execPath, cli, ...args], { cwd: root });
		return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
	}
	try {
		git("init", "-q", "-b", "main");
		const initial = commit("README.md");
		const cases = [
			{ files: ["infra/main.tf"], code: 0 },
			{ files: ["backend/main.py"], code: 0 },
			{ files: ["infra/main.tf", "backend/main.py"], code: 1 },
		];
		for (const { files, code } of cases) {
			git("reset", "--hard", initial);
			commit(...files);
			const result = run(initial);
			expect(result.code).toBe(code);
			if (code === 0) expect(result.stdout).toContain(`${files.length} changed files, no mixed infra and app changes`);
			else for (const file of files) expect(result.stderr).toContain(file);
		}

		const invalid: [string[], string][] = [
			[[], "usage:"],
			[[""], "usage:"],
			[["invalid-base"], "git diff against invalid-base failed"],
			[["0123456789abcdef0123456789abcdef01234567"], "git diff against 0123456789abcdef0123456789abcdef01234567 failed"],
		];
		for (const [args, message] of invalid) {
			const result = run(...args);
			expect(result.code).toBe(2);
			expect(result.stderr).toContain(message);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
