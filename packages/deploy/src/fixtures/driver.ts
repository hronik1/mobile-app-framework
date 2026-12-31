import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type DeployDriver, DeployFailureError } from "../../../../packages/deploy/src/contract";

export function createDriver(root: string): DeployDriver {
	const file = join(root, "state.json");
	const read = (): { current: string; previous: string | null } | null =>
		existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
	return {
		plan: async (env) => ({ summary: `plan for ${env}` }),
		infra: async (env) => ({ summary: `infrastructure applied to ${env}` }),
		async promote(env, digest) {
			const old = read();
			if (old === null) writeFileSync(file, JSON.stringify({ current: digest, previous: null }));
			else if (old.current !== digest) writeFileSync(file, JSON.stringify({ current: digest, previous: old.current }));
			return { summary: `${env}: promoted ${digest}` };
		},
		async rollback(env) {
			const old = read();
			if (old === null || old.previous === null) throw new DeployFailureError(`${env}: no previous release`);
			writeFileSync(file, JSON.stringify({ current: old.previous, previous: old.previous }));
			return { summary: `rolled back to ${old.previous}` };
		},
		async status(env) {
			if (env === "broken") throw new Error("driver crashed");
			const state = read();
			if (state === null) return { env, digest: null, rollout: "none", healthy: false };
			return { env, digest: state.current, rollout: "complete", healthy: true };
		},
	};
}
