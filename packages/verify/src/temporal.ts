import { mkdirSync } from "node:fs";

export function workflowTestMounts(root: string): string[] {
	const cache = `${root}/verify-out/tools/temporal`;
	mkdirSync(cache, { recursive: true });
	return [
		"-v",
		`${root}/ops/verify/workflow-histories:/app/ops/verify/workflow-histories:ro`,
		"-v",
		`${cache}:/app/verify-out/tools/temporal`,
	];
}
