import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runDriverConformance } from "../../deploy/src/conformance";
import { type DeployDriver, DeploySetupError, isRecord, parseDigest } from "../../deploy/src/contract";
import { SetupError } from "./errors";
import type { LayerContext } from "./layers";
import type { Outcome } from "./result";
import { ensureTools } from "./tools";

const CREDENTIALS = ["OCTOPUS_URL", "OCTOPUS_API_KEY"] as const;
const REQUIRED = [
	"OCTOPUS_URL",
	"OCTOPUS_API_KEY",
	"OCTOPUS_SPACE_ID",
	"OCTOPUS_PROJECT_ID",
	"DEPLOY_PREPROD_META_URL",
	"OCTOPUS_CONFORMANCE_DIGEST_A",
	"OCTOPUS_CONFORMANCE_DIGEST_B",
] as const;
const MODULES = ["ops/deploy/drivers/octopus/index.ts", "ops/deploy/driver-templates/octopus/index.ts"];

export type OctopusLiveRequest = { live: boolean; require: boolean };

export function parseOctopusLiveRequest(passthrough: readonly string[]): OctopusLiveRequest {
	const unknown = passthrough.filter((arg) => arg !== "--octopus-live" && arg !== "--require-octopus");
	if (unknown.length > 0) {
		throw new SetupError(`./verify deploy: unknown argument ${unknown.join(" ")}; supported: --octopus-live, --require-octopus`);
	}
	const live = passthrough.includes("--octopus-live");
	const require = passthrough.includes("--require-octopus");
	if (require && !live) throw new SetupError("./verify deploy: --require-octopus needs --octopus-live");
	return { live, require };
}

function present(env: Record<string, string | undefined>, name: string): boolean {
	const value = env[name];
	return value !== undefined && value.trim() !== "";
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function loadOctopus(root: string): Promise<DeployDriver> {
	const relative = MODULES.find((candidate) => existsSync(join(root, candidate)));
	if (relative === undefined) throw new SetupError(`no octopus driver found; expected one of ${MODULES.join(", ")}`);
	const path = join(root, relative);
	const mod: unknown = await import(pathToFileURL(path).href);
	if (!isRecord(mod) || typeof mod.createDriver !== "function") {
		throw new SetupError(`${relative}: expected an exported createDriver(repoRoot) function`);
	}
	const driver: unknown = await mod.createDriver(root);
	const methods = ["plan", "infra", "promote", "rollback", "status"];
	if (!isRecord(driver) || !methods.every((method) => typeof driver[method] === "function")) {
		throw new SetupError(`${relative}: createDriver must return a driver with ${methods.join(", ")} methods`);
	}
	return driver as unknown as DeployDriver;
}

export async function octopusLive(ctx: LayerContext, request: OctopusLiveRequest): Promise<Outcome> {
	const env = process.env;
	if (!CREDENTIALS.some((name) => present(env, name))) {
		const reason = `${CREDENTIALS.join(" and ")} are not set`;
		if (request.require) return { kind: "setup", reason: `octopus live conformance required, but ${reason}` };
		return { kind: "skip", reason: `octopus live conformance: ${reason}`, required: false };
	}
	const missing = REQUIRED.filter((name) => !present(env, name));
	if (missing.length > 0) return { kind: "setup", reason: `octopus live conformance: ${missing.join(", ")} missing or empty` };
	try {
		const digestA = parseDigest(env.OCTOPUS_CONFORMANCE_DIGEST_A);
		const digestB = parseDigest(env.OCTOPUS_CONFORMANCE_DIGEST_B);
		const metaUrl = env.DEPLOY_PREPROD_META_URL;
		if (metaUrl === undefined) throw new SetupError("octopus live conformance: DEPLOY_PREPROD_META_URL missing or empty");
		const driver = await loadOctopus(ctx.root);
		const tools = await ensureTools(ctx.root, ctx.log, ["helm", "tofu"]);
		const path = env.PATH;
		process.env.PATH = path === undefined || path === "" ? tools : `${tools}${delimiter}${path}`;
		try {
			const steps = await runDriverConformance(driver, { env: "preprod", metaUrl, digestA, digestB });
			return { kind: "pass", passed: steps.length, total: steps.length, unit: "octopus conformance steps" };
		} finally {
			if (path === undefined) delete process.env.PATH;
			else process.env.PATH = path;
		}
	} catch (error) {
		if (error instanceof SetupError || error instanceof DeploySetupError) return { kind: "setup", reason: message(error) };
		return { kind: "fail", passed: 0, total: 1, failures: [`octopus live conformance: ${message(error)}`] };
	}
}
