export type DeployExitCode = 0 | 1 | 2;

export class DeploySetupError extends Error {}
export class DeployFailureError extends Error {}

export type DeployCommandResult = {
	summary: string;
};

export type DeployStatus = {
	env: string;
	digest: string | null;
	rollout: "none" | "progressing" | "complete" | "failed";
	healthy: boolean;
};

export interface DeployDriver {
	plan(env: string): Promise<DeployCommandResult>;
	infra(env: string): Promise<DeployCommandResult>;
	promote(env: string, digest: string): Promise<DeployCommandResult>;
	rollback(env: string): Promise<DeployCommandResult>;
	status(env: string): Promise<DeployStatus>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function show(value: unknown): string {
	return typeof value === "string" ? JSON.stringify(value) : String(value);
}

export function parseEnv(value: unknown): string {
	if (typeof value !== "string" || !/^[a-z][a-z0-9-]*$/.test(value)) {
		throw new DeploySetupError(`invalid env ${show(value)}: expected a lowercase slug matching ^[a-z][a-z0-9-]*$`);
	}
	return value;
}

export function parseDigest(value: unknown): string {
	const match = typeof value === "string" ? /^(?:[a-zA-Z0-9][a-zA-Z0-9._:/-]*@)?(sha256:[0-9a-f]{64})$/.exec(value) : null;
	const digest = match?.[1];
	if (digest === undefined) {
		throw new DeploySetupError(`invalid digest ${show(value)}: expected sha256:<64 lowercase hex> or <image>@sha256:<64 lowercase hex>`);
	}
	return digest;
}

export function parseCommandResult(value: unknown, command: string): DeployCommandResult {
	if (!isRecord(value) || typeof value.summary !== "string" || value.summary.trim() === "") {
		throw new DeployFailureError(`driver ${command} returned no summary`);
	}
	return { summary: value.summary };
}

export function parseStatus(value: unknown, env: string): DeployStatus {
	if (!isRecord(value)) throw new DeployFailureError(`driver status for ${env} did not return an object`);
	const { digest, rollout, healthy } = value;
	if (value.env !== env) throw new DeployFailureError(`driver status returned env ${show(value.env)}, expected ${env}`);
	if (rollout !== "none" && rollout !== "progressing" && rollout !== "complete" && rollout !== "failed") {
		throw new DeployFailureError(`driver status for ${env} returned invalid rollout ${show(rollout)}`);
	}
	if (typeof healthy !== "boolean") throw new DeployFailureError(`driver status for ${env} returned no boolean healthy field`);
	if (digest === null) {
		if (healthy || rollout !== "none") {
			throw new DeployFailureError(`driver status for ${env} has no digest but reports rollout ${rollout}, healthy ${healthy}`);
		}
		return { env, digest, rollout, healthy };
	}
	try {
		return { env, digest: parseDigest(digest), rollout, healthy };
	} catch (error) {
		throw new DeployFailureError(`driver status for ${env}: ${error instanceof Error ? error.message : String(error)}`);
	}
}
