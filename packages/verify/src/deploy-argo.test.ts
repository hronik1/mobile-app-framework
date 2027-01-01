import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { seedRepository } from "./deploy-argo";

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], { cwd });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

test.each(["full", "shallow"])("seeds a complete deployment repository from a %s checkout", async (kind) => {
	const temp = mkdtempSync(join(tmpdir(), "maf-deploy-seed-"));
	try {
		const source = join(temp, "source");
		mkdirSync(join(source, "packages"), { recursive: true });
		git(source, "init", "-q", "-b", "main");
		git(source, "config", "user.name", "Seed Test");
		git(source, "config", "user.email", "seed@example.com");
		writeFileSync(join(source, "framework.yml"), "first\n");
		writeFileSync(join(source, "packages", "driver.txt"), "driver\n");
		git(source, "add", "-A");
		git(source, "-c", "commit.gpgsign=false", "commit", "-qm", "first");
		writeFileSync(join(source, "framework.yml"), "second\n");
		git(source, "add", "-A");
		git(source, "-c", "commit.gpgsign=false", "commit", "-qm", "second");

		let root = source;
		if (kind === "shallow") {
			root = join(temp, "shallow");
			git(temp, "clone", "-q", "--depth=1", pathToFileURL(source).href, root);
		}
		expect(git(root, "rev-parse", "--is-shallow-repository")).toBe(kind === "shallow" ? "true" : "false");

		const dir = join(temp, "drill");
		mkdirSync(dir);
		await seedRepository(root, dir);
		const bare = join(dir, "git", "repo.git");
		const work = join(dir, "work");
		expect(git(temp, "--git-dir", bare, "show", "refs/heads/main:framework.yml")).toBe("second");
		expect(git(temp, "--git-dir", bare, "rev-list", "--count", "main")).toBe("1");
		expect(git(temp, "--git-dir", bare, "rev-parse", "--is-shallow-repository")).toBe("false");
		expect(git(work, "status", "--porcelain")).toBe("");
		expect(readFileSync(join(work, "packages", "driver.txt"), "utf8")).toBe("driver\n");
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
