import { isDeepStrictEqual } from "node:util";
import {
	type DeployDriver,
	DeployFailureError,
	DeploySetupError,
	isRecord,
	parseCommandResult,
	parseDigest,
	parseEnv,
	parseStatus,
} from "./contract";

type DriverConformanceOptions = {
	env: string;
	metaUrl: string;
	digestA: string;
	digestB: string;
};

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function runDriverConformance(driver: DeployDriver, options: DriverConformanceOptions): Promise<string[]> {
	const env = parseEnv(options.env);
	const a = parseDigest(options.digestA);
	const b = parseDigest(options.digestB);
	if (a === b) throw new DeploySetupError("conformance requires two different digests");
	let url: URL;
	try {
		url = new URL(options.metaUrl);
	} catch {
		throw new DeploySetupError(`invalid metaUrl ${JSON.stringify(options.metaUrl)}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new DeploySetupError(`invalid metaUrl ${JSON.stringify(options.metaUrl)}: expected http or https`);
	}
	const endpoint = `${url.href.replace(/\/+$/, "")}/api/v1/meta`;
	const completed: string[] = [];

	async function step(name: string, action: () => Promise<void>) {
		try {
			await action();
		} catch (error) {
			throw new DeployFailureError(`conformance: ${name}: ${message(error)}`, { cause: error });
		}
		completed.push(name);
	}

	const command = async (name: string, action: Promise<unknown>) => {
		parseCommandResult(await action, name);
	};

	async function serving(expected: string) {
		const status = parseStatus(await driver.status(env), env);
		if (status.digest !== expected || !status.healthy || status.rollout !== "complete") {
			throw new DeployFailureError(
				`status: expected ${expected}, rollout complete and healthy; got ${status.digest === null ? "no image" : status.digest}, rollout ${status.rollout}, healthy ${status.healthy}`,
			);
		}
		const response = await fetch(endpoint, { signal: AbortSignal.timeout(10_000) });
		if (!response.ok) throw new DeployFailureError(`GET ${endpoint} returned HTTP ${response.status}`);
		let body: unknown;
		try {
			body = await response.json();
		} catch (error) {
			throw new DeployFailureError(`GET ${endpoint} did not return JSON: ${message(error)}`);
		}
		if (!isRecord(body) || typeof body.image_digest !== "string") {
			throw new DeployFailureError(`GET ${endpoint} returned no image_digest`);
		}
		const actual = parseDigest(body.image_digest);
		if (actual !== expected) throw new DeployFailureError(`GET ${endpoint}: expected ${expected}, got ${actual}`);
	}

	async function rejected(action: () => Promise<unknown>, type: typeof DeploySetupError | typeof DeployFailureError) {
		const succeeded = Symbol();
		const error: unknown = await Promise.resolve()
			.then(action)
			.then(
				() => succeeded,
				(failure: unknown) => failure,
			);
		if (error === succeeded) throw new DeployFailureError(`expected ${type.name}, but the command succeeded`);
		if (!(error instanceof type)) {
			throw new DeployFailureError(
				`expected ${type.name}, got ${error instanceof Error ? error.constructor.name : typeof error}: ${message(error)}`,
			);
		}
	}

	async function invalidPromotions() {
		await rejected(() => driver.promote(env, "myapp:latest"), DeploySetupError);
		await rejected(() => driver.promote("", a), DeploySetupError);
	}

	async function unchanged(action: () => Promise<void>) {
		const before = parseStatus(await driver.status(env), env);
		await action();
		const after = parseStatus(await driver.status(env), env);
		if (!isDeepStrictEqual(before, after)) {
			throw new DeployFailureError(`status changed from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
		}
	}

	await step("rollback with no release", async () => {
		const initial = parseStatus(await driver.status(env), env);
		if (initial.digest !== null) {
			throw new DeployFailureError(`${env} already serves ${initial.digest}; conformance requires an environment with no release`);
		}
		await rejected(() => driver.rollback(env), DeployFailureError);
	});
	await step("reject invalid promotions", () => unchanged(invalidPromotions));
	await step("plan", () => unchanged(() => command("plan", driver.plan(env))));
	await step("infra", async () => {
		await command("infra", driver.infra(env));
		await unchanged(() => command("infra", driver.infra(env)));
	});
	const promotion = (digest: string) => async () => {
		await command("promote", driver.promote(env, digest));
		await serving(parseDigest(digest));
	};
	await step("promote A", promotion(options.digestA));
	await step("repeat promote A", promotion(options.digestA));
	await step("reject invalid promotions on a deployed environment", async () => {
		await unchanged(invalidPromotions);
		await serving(a);
	});
	await step("promote B", promotion(options.digestB));
	await step("repeat commands on B", async () => {
		await promotion(options.digestB)();
		await command("plan", driver.plan(env));
		await command("infra", driver.infra(env));
		await serving(b);
	});
	const rollback = async () => {
		await command("rollback", driver.rollback(env));
		await serving(a);
	};
	await step("rollback", rollback);
	await step("repeat rollback", rollback);
	return completed;
}
