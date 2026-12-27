import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { Stack } from "./compose";
import { SetupError } from "./errors";
import { parseJunit } from "./junit";
import type { LayerContext } from "./layers";
import { findBreakingChanges } from "./openapi-breaking";
import { run } from "./proc";
import type { Outcome } from "./result";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

type Version = [number, number, number];

export function parseVersion(text: string): Version | undefined {
	const match = SEMVER.exec(text);
	if (!match) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(a: Version, b: Version): number {
	for (let i = 0; i < 3; i++) {
		const left = a[i];
		const right = b[i];
		if (left === undefined || right === undefined) throw new Error(`version component ${i} is missing`);
		const diff = left - right;
		if (diff !== 0) return diff;
	}
	return 0;
}

export type Snapshots = { supported: string[]; skipped: string[]; invalid: string[] };

export function selectSnapshots(names: string[], minSupported: string): Snapshots {
	const min = parseVersion(minSupported);
	if (!min) throw new SetupError(`min_supported_app_version '${minSupported}' is not MAJOR.MINOR.PATCH`);
	const result: Snapshots = { supported: [], skipped: [], invalid: [] };
	const versions: { name: string; version: Version }[] = [];
	for (const name of names) {
		if (!name.startsWith("mobile-")) continue;
		const version = parseVersion(name.slice("mobile-".length));
		if (!version) {
			result.invalid.push(name);
			continue;
		}
		versions.push({ name, version });
	}
	versions.sort((a, b) => compare(a.version, b.version));
	for (const { name, version } of versions) {
		(compare(version, min) >= 0 ? result.supported : result.skipped).push(name);
	}
	return result;
}

async function fetchJson(url: string): Promise<unknown> {
	const response = await fetch(url);
	if (!response.ok) throw new SetupError(`GET ${url} returned ${response.status}`);
	return response.json();
}

type Counts = { passed: number; total: number; failures: string[] };

async function runSuite(ctx: LayerContext, junit: string, env: Record<string, string>, label: string): Promise<Counts> {
	rmSync(junit, { force: true });
	const checks = await run(["bun", "test", "ops/verify/api", "--reporter=junit", `--reporter-outfile=${junit}`], {
		cwd: ctx.root,
		log: ctx.log,
		env,
	});
	const file = Bun.file(junit);
	if (!(await file.exists())) {
		return { passed: 0, total: 0, failures: [`${label}: bun test exited ${checks.code}, see ${ctx.log}`] };
	}
	const counts = parseJunit(await file.text());
	const failures = counts.failures.map((failure) => `${label}: ${failure}`);
	if (checks.code !== 0 && failures.length === 0) failures.push(`${label}: bun test exited ${checks.code}, see ${ctx.log}`);
	return { passed: counts.passed, total: counts.total, failures };
}

export async function api(ctx: LayerContext): Promise<Outcome> {
	if (!existsSync(`${ctx.root}/node_modules/axios`)) {
		const install = await run(["bun", "install", "--frozen-lockfile"], { cwd: ctx.root, log: ctx.log });
		if (install.code !== 0) throw new SetupError(`bun install failed, see ${ctx.log}`);
	}
	const out = `${ctx.root}/verify-out`;
	const stack = new Stack(ctx.root, "api", ctx.log);
	const junit = `${out}/api-${stack.project}-junit.xml`;
	mkdirSync(out, { recursive: true });
	try {
		await stack.up(["backend", "mailpit"]);
		const port = (await stack.must(["port", "backend", "8000"], "find the API port")).out.trim();
		const base = `http://${port}`;
		const superuser = stack.env.FIRST_SUPERUSER;
		const superuserPassword = stack.env.FIRST_SUPERUSER_PASSWORD;
		if (!superuser || !superuserPassword) throw new SetupError(".env.example has no FIRST_SUPERUSER or FIRST_SUPERUSER_PASSWORD");
		const env = {
			API_URL: base,
			FIRST_SUPERUSER: superuser,
			FIRST_SUPERUSER_PASSWORD: superuserPassword,
		};

		const meta = await fetchJson(`${base}/api/v1/meta`);
		const minSupported =
			typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>).min_supported_app_version : undefined;
		if (typeof minSupported !== "string") throw new SetupError("GET /api/v1/meta did not return min_supported_app_version");

		const contracts = `${ctx.root}/ops/verify/contracts`;
		const names = existsSync(contracts)
			? readdirSync(contracts, { withFileTypes: true })
					.filter((entry) => entry.isDirectory())
					.map((entry) => entry.name)
			: [];
		const snapshots = selectSnapshots(names, minSupported);
		if (snapshots.invalid.length > 0) {
			return {
				kind: "fail",
				passed: 0,
				total: 0,
				failures: snapshots.invalid.map((name) => `ops/verify/contracts/${name} is not mobile-<MAJOR.MINOR.PATCH>`),
			};
		}

		let passed = 0;
		let total = 0;
		const failures: string[] = [];
		const add = (counts: Counts) => {
			passed += counts.passed;
			total += counts.total;
			failures.push(...counts.failures);
		};

		add(await runSuite(ctx, junit, env, "current client"));

		const live = snapshots.supported.length > 0 ? await fetchJson(`${base}/api/v1/openapi.json`) : undefined;
		for (const name of snapshots.supported) {
			const dir = `${contracts}/${name}`;
			total += 1;
			const snapshot = await Bun.file(`${dir}/openapi.json`).json();
			const breaking = findBreakingChanges(snapshot, live);
			if (breaking.length > 0) failures.push(...breaking.map((change) => `${name} openapi: ${change}`));
			else passed += 1;
			add(await runSuite(ctx, junit, { ...env, API_CLIENT_DIR: `${dir}/client` }, name));
		}

		const checked = ["current client", ...snapshots.supported];
		const skipped = snapshots.skipped.length > 0 ? `, skipped below ${minSupported}: ${snapshots.skipped.join(", ")}` : "";
		if (failures.length > 0) return { kind: "fail", passed, total, failures };
		return { kind: "pass", passed, total, unit: `checks with ${checked.join(", ")}${skipped}` };
	} finally {
		if (existsSync(junit)) copyFileSync(junit, `${out}/api-junit.xml`);
		rmSync(junit, { force: true });
		await stack.down();
	}
}
