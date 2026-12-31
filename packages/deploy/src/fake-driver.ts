import { type DeployDriver, DeployFailureError, type DeployStatus, parseDigest, parseEnv } from "./contract";

type Release = {
	current: string;
	previous: string | null;
	rolledBack: boolean;
};

export type FakeDriver = DeployDriver & {
	metaUrl: string;
	close: () => Promise<void>;
};

export function createFakeDriver(metaEnv: string): FakeDriver {
	parseEnv(metaEnv);
	const releases = new Map<string, Release>();

	function status(env: string): DeployStatus {
		parseEnv(env);
		const release = releases.get(env);
		if (release === undefined) return { env, digest: null, rollout: "none", healthy: false };
		return { env, digest: release.current, rollout: "complete", healthy: true };
	}

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (request.method !== "GET" || new URL(request.url).pathname !== "/api/v1/meta") {
				return new Response("not found", { status: 404 });
			}
			const release = releases.get(metaEnv);
			if (release === undefined) return new Response("no image deployed", { status: 503 });
			return Response.json({ image_digest: release.current });
		},
	});

	return {
		metaUrl: server.url.origin,
		async close() {
			await server.stop(true);
		},
		async plan(env) {
			const current = status(env);
			return { summary: current.digest === null ? `${env}: no image deployed` : `${env}: serving ${current.digest}` };
		},
		async infra(env) {
			parseEnv(env);
			return { summary: `${env}: infrastructure applied` };
		},
		async promote(env, digest) {
			parseEnv(env);
			const next = parseDigest(digest);
			const release = releases.get(env);
			if (release === undefined) {
				releases.set(env, { current: next, previous: null, rolledBack: false });
			} else if (release.current !== next) {
				releases.set(env, { current: next, previous: release.current, rolledBack: false });
			}
			return { summary: `${env}: promoted ${next}` };
		},
		async rollback(env) {
			parseEnv(env);
			const release = releases.get(env);
			if (release === undefined || release.previous === null) {
				throw new DeployFailureError(`${env}: no previous release to roll back to`);
			}
			if (!release.rolledBack) {
				releases.set(env, { current: release.previous, previous: release.previous, rolledBack: true });
			}
			return { summary: `${env}: rolled back to ${release.previous}` };
		},
		async status(env) {
			return status(env);
		},
	};
}
