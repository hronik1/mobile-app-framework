import { type Dirent, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type DeployDriver, DeploySetupError, isRecord } from "./contract";

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isDriver(value: unknown): value is DeployDriver {
	return isRecord(value) && ["plan", "infra", "promote", "rollback", "status"].every((method) => typeof value[method] === "function");
}

export async function loadDeployDriver(repoRoot: string): Promise<DeployDriver> {
	const configPath = join(repoRoot, "framework.yml");
	let config: unknown;
	try {
		config = Bun.YAML.parse(readFileSync(configPath, "utf8"));
	} catch (error) {
		throw new DeploySetupError(`cannot read ${configPath}: ${message(error)}`);
	}
	if (!isRecord(config) || !isRecord(config.features)) {
		throw new DeploySetupError(`${configPath}: expected a top-level features map`);
	}
	const declared = config.features.deploy_driver;
	if (typeof declared !== "string" || !/^[a-z][a-z0-9-]*$/.test(declared)) {
		throw new DeploySetupError(`${configPath}: features.deploy_driver is missing or invalid; expected a lowercase driver name`);
	}

	const dir = join(repoRoot, "ops/deploy/drivers");
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			throw new DeploySetupError(
				`no deploy driver installed in ${dir}; expected driver "${declared}" from framework.yml features.deploy_driver`,
			);
		}
		throw new DeploySetupError(`cannot read ${dir}: ${message(error)}`);
	}
	const drivers: string[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) {
			throw new DeploySetupError(`${join(dir, entry.name)}: expected a driver directory (symbolic links are not supported)`);
		}
		drivers.push(entry.name);
	}
	const name = drivers[0];
	if (name === undefined) {
		throw new DeploySetupError(
			`no deploy driver installed in ${dir}; expected driver "${declared}" from framework.yml features.deploy_driver`,
		);
	}
	if (drivers.length > 1)
		throw new DeploySetupError(`${dir}: expected one deploy driver, found ${drivers.length}: ${drivers.sort().join(", ")}`);
	if (name !== declared) {
		throw new DeploySetupError(`${join(dir, name)}: driver does not match framework.yml features.deploy_driver "${declared}"`);
	}

	const entry = join(dir, name, "index.ts");
	try {
		if (!lstatSync(entry).isFile()) throw new DeploySetupError(`${entry}: expected a driver module file`);
		const mod: unknown = await import(pathToFileURL(entry).href);
		if (!isRecord(mod) || typeof mod.createDriver !== "function") {
			throw new DeploySetupError(`${entry}: expected an exported createDriver(repoRoot) function`);
		}
		const driver: unknown = await mod.createDriver(repoRoot);
		if (!isDriver(driver)) {
			throw new DeploySetupError(`${entry}: createDriver must return a driver with plan, infra, promote, rollback, and status methods`);
		}
		return driver;
	} catch (error) {
		if (error instanceof DeploySetupError) throw error;
		throw new DeploySetupError(`cannot load deploy driver ${entry}: ${message(error)}`);
	}
}
