import { existsSync } from "node:fs";
import { arch, platform } from "node:os";
import type { Features } from "./config";
import { isLayerName, LAYERS, plan } from "./layers";
import { run } from "./proc";
import type { Outcome } from "./result";
import { availableMemoryMb, dockerReachable, freeDiskMb, hasKvm, pinnedVersions } from "./system";

const MIN_COMPOSE = [2, 20] as const;

type Check = { name: string; ok: boolean; detail: string };

function versionAtLeast(version: string, [major, minor]: readonly [number, number]): boolean {
	const [a = 0, b = 0] = version.split(".").map(Number);
	return a > major || (a === major && b >= minor);
}

/** A pin matches when the installed version starts with it, so `3.14` matches `3.14.2`. */
function matchesPin(installed: string, pin: string): boolean {
	return installed === pin || installed.startsWith(`${pin}.`);
}

async function requiredChecks(root: string): Promise<Check[]> {
	const pins = pinnedVersions(root);
	const checks: Check[] = [];
	const bunPin = pins.get("bun");
	checks.push(
		bunPin === undefined
			? { name: "bun", ok: false, detail: "no bun pin in .tool-versions" }
			: { name: "bun", ok: matchesPin(Bun.version, bunPin), detail: `${Bun.version}, pinned ${bunPin}` },
	);
	const docker = await dockerReachable();
	checks.push({ name: "docker", ok: docker !== undefined, detail: docker ? `daemon ${docker}` : "daemon not reachable" });
	const compose = (await run(["docker", "compose", "version", "--short"])).out.trim().replace(/^v/, "");
	const composeOk = /^\d+\.\d+/.test(compose) && versionAtLeast(compose, MIN_COMPOSE);
	checks.push({
		name: "compose",
		ok: composeOk,
		detail: composeOk ? compose : `docker compose ${MIN_COMPOSE.join(".")} or newer not found`,
	});
	return checks;
}

function capabilities(root: string): string[] {
	const memory = availableMemoryMb();
	const mac = platform() === "darwin";
	return [
		`info  arch     ${arch()}`,
		`info  memory   ${(memory / 1024).toFixed(1)} GB available`,
		`info  disk     ${(freeDiskMb(root) / 1024).toFixed(1)} GB free`,
		`info  kvm      ${hasKvm() ? "yes" : "no"}`,
		`info  macos    ${mac ? "yes" : "no"}`,
		`info  js deps  ${existsSync(`${root}/node_modules/axios`) ? "installed" : "not installed, api installs them from bun.lock"}`,
	];
}

function layerTable(features: Features): string[] {
	const memory = availableMemoryMb();
	return Object.keys(LAYERS)
		.filter(isLayerName)
		.map((name) => {
			const decision = plan(name, features, memory);
			const status =
				decision.kind === "run"
					? "can run"
					: decision.outcome.kind === "skip" || decision.outcome.kind === "setup"
						? decision.outcome.reason
						: decision.outcome.kind;
			return `layer ${name.padEnd(11)}${status}`;
		});
}

/** Check the box and print which layers it can run. A missing capability such as KVM is reported, not an error. */
export async function doctor(root: string, features: Features): Promise<Outcome> {
	const checks = await requiredChecks(root);
	for (const check of checks) {
		console.log(`  ${check.ok ? "ok  " : "ERR "}  ${check.name.padEnd(11)}${check.detail}`);
	}
	for (const info of [...capabilities(root), ...layerTable(features)]) console.log(`  ${info}`);
	const failed = checks.filter((c) => !c.ok);
	if (failed.length > 0) {
		return { kind: "setup", reason: failed.map((c) => `${c.name}: ${c.detail}`).join("; ") };
	}
	return { kind: "pass", passed: checks.length, total: checks.length, unit: "required checks" };
}
