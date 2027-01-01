import { SetupError } from "./errors";

const INFRA_PREFIX = "infra/";
const APP_PREFIXES = ["backend/", "mobile/", "frontend/", "web/"] as const;

export type ChangeClass = "infra" | "app" | "other";

export function classifyChange(path: string): ChangeClass {
	if (path.startsWith(INFRA_PREFIX)) return "infra";
	if (APP_PREFIXES.some((prefix) => path.startsWith(prefix))) return "app";
	return "other";
}

export function separationProblems(paths: readonly string[]): string[] {
	const infra = paths.filter((path) => classifyChange(path) === "infra");
	const app = paths.filter((path) => classifyChange(path) === "app");
	if (infra.length === 0 || app.length === 0) return [];
	return [
		`PR touches both infra/ and app code; split it into an infra PR and an app PR`,
		...infra.map((path) => `infra: ${path}`),
		...app.map((path) => `app: ${path}`),
	];
}

export function parseChangedFiles(text: string): string[] {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

async function changedFiles(base: string): Promise<string[]> {
	const proc = Bun.spawn(["git", "diff", "--name-only", "--no-renames", `${base}...HEAD`], { stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new SetupError(`git diff against ${base} failed: ${err.trim()}`);
	return parseChangedFiles(out);
}

if (import.meta.main) {
	const base = process.argv[2];
	if (base === undefined || base.trim() === "") {
		console.error("usage: bun packages/verify/src/infra-separation.ts <base-sha>");
		process.exit(2);
	}
	try {
		const files = await changedFiles(base);
		const problems = separationProblems(files);
		if (problems.length > 0) {
			for (const problem of problems) console.error(problem);
			process.exit(1);
		}
		console.log(`infra/app separation: ${files.length} changed files, no mixed infra and app changes`);
	} catch (error) {
		if (!(error instanceof SetupError)) throw error;
		console.error(error.message);
		process.exit(2);
	}
}
