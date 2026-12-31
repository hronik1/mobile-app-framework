import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOTS = ["ops/deploy/chart", "backend", "frontend", "mobile", "infra"];
const COMPOSE_DIRS = ["", "ops/deploy", "ops/verify"];
const COMPOSE = /^(docker-)?compose[^/]*\.ya?ml$/;
const SKIP_DIRS = new Set(["node_modules", ".venv", "__pycache__", ".expo", ".terraform", "dist"]);
const AWS_MODULE = "infra/terraform/modules/aws/";

export const LEAK_PATTERNS = [
	"aws_",
	"AWS_",
	"arn:aws",
	"amazonaws.com",
	"alb.ingress.kubernetes.io",
	"ebs.csi.aws.com",
	"169.254.169.254",
	"boto3",
	"@aws-sdk/",
	"x-amz-",
	"cloudfront",
] as const;

const IDENTIFIER_PREFIXES: ReadonlySet<string> = new Set(["aws_", "AWS_", "boto3"]);

export type AllowEntry = { path: string; pattern: (typeof LEAK_PATTERNS)[number] };

const ALLOWLIST: readonly AllowEntry[] = [];

function walk(root: string, rel: string, out: string[]): void {
	for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
		const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
		if (entry.isDirectory()) {
			if (!SKIP_DIRS.has(entry.name)) walk(root, child, out);
		} else if (entry.isFile()) out.push(child);
	}
}

export function leakScanFiles(root: string): string[] {
	const files: string[] = [];
	for (const dir of ROOTS) if (existsSync(join(root, dir))) walk(root, dir, files);
	for (const dir of COMPOSE_DIRS) {
		const abs = join(root, dir);
		if (!existsSync(abs)) continue;
		for (const entry of readdirSync(abs)) {
			const child = dir === "" ? entry : `${dir}/${entry}`;
			if (COMPOSE.test(entry) && statSync(join(root, child)).isFile()) files.push(child);
		}
	}
	return [...new Set(files)].sort();
}

export function leakProblems(files: Record<string, string>, allow: readonly AllowEntry[] = ALLOWLIST): string[] {
	const problems: string[] = [];
	for (const [path, text] of Object.entries(files)) {
		if (path.startsWith(AWS_MODULE)) continue;
		for (const pattern of LEAK_PATTERNS) {
			let hit: boolean;
			if (pattern === "cloudfront") hit = text.toLowerCase().includes(pattern);
			else if (IDENTIFIER_PREFIXES.has(pattern)) hit = new RegExp(`(?<![A-Za-z0-9_])${pattern}`).test(text);
			else hit = text.includes(pattern);
			if (!hit) continue;
			if (allow.some((entry) => entry.path === path && entry.pattern === pattern)) continue;
			problems.push(`${path}: AWS identifier ${pattern}`);
		}
	}
	return problems;
}

export function cloudLeaks(root: string): string[] {
	const files: Record<string, string> = {};
	for (const path of leakScanFiles(root)) {
		const bytes = readFileSync(join(root, path));
		if (bytes.includes(0)) continue;
		files[path] = bytes.toString("utf8");
	}
	return leakProblems(files);
}
