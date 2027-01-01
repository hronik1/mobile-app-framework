import { existsSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ensureTools } from "../../verify/src/tools";
import {
	type DeployCommandResult,
	type DeployDriver,
	type DeployExitCode,
	DeploySetupError,
	type DeployStatus,
	parseCommandResult,
	parseDigest,
	parseEnv,
	parseStatus,
} from "./contract";
import { loadDeployDriver } from "./loader";

const USAGE = `usage: ./deploy <plan|infra|rollback|status> <env> [--json] [--root <dir>] [--pinned-tools]
       ./deploy promote <env> <digest> [--json] [--root <dir>] [--pinned-tools]
       ./deploy --help

digest: sha256:<64 lowercase hex> or <image>@sha256:<64 lowercase hex>
--root: repository directory (default: the repository containing ./deploy)
--pinned-tools: download and use the checksum-verified tools in packages/verify/deploy-pins.json`;

type DeployCliDeps = {
	repoRoot: string;
	stdout: (text: string) => void;
	stderr: (text: string) => void;
	loadDriver?: (repoRoot: string) => Promise<DeployDriver>;
};

export async function runDeployCli(argv: readonly string[], deps: DeployCliDeps): Promise<DeployExitCode> {
	const json = argv.includes("--json");
	try {
		if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
			deps.stdout(USAGE);
			return 0;
		}
		const parse = () =>
			parseArgs({
				args: [...argv],
				allowPositionals: true,
				strict: true,
				tokens: true,
				options: { json: { type: "boolean" }, root: { type: "string" }, "pinned-tools": { type: "boolean" } },
			});
		let parsed: ReturnType<typeof parse>;
		try {
			parsed = parse();
		} catch (error) {
			throw new DeploySetupError(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
		}
		const flags = parsed.tokens.flatMap((token) => (token.kind === "option" ? [token.name] : []));
		if (new Set(flags).size !== flags.length) throw new DeploySetupError("each option may be given only once");
		const [command, envArg, digestArg] = parsed.positionals;
		if (command !== "plan" && command !== "infra" && command !== "promote" && command !== "rollback" && command !== "status") {
			throw new DeploySetupError(command === undefined ? USAGE : `unknown command ${command}\n${USAGE}`);
		}
		if (parsed.positionals.length !== (command === "promote" ? 3 : 2)) {
			throw new DeploySetupError(`wrong number of arguments for ${command}\n${USAGE}`);
		}
		const env = parseEnv(envArg);
		const digest = command === "promote" ? parseDigest(digestArg) : undefined;
		let repoRoot = deps.repoRoot;
		if (parsed.values.root !== undefined) {
			if (parsed.values.root === "" || parsed.values.root.startsWith("--")) throw new DeploySetupError("--root requires a directory");
			repoRoot = resolve(parsed.values.root);
		}
		if (parsed.values["pinned-tools"]) {
			const source = resolve(import.meta.dir, "../../..");
			const names =
				command === "infra"
					? ["tofu"]
					: command === "plan"
						? existsSync(resolve(repoRoot, "infra/terraform/envs", env))
							? ["helm", "tofu"]
							: ["helm"]
						: ["kubectl"];
			try {
				const tools = await ensureTools(source, resolve(source, "verify-out/deploy-tools.log"), names);
				const path = process.env.PATH;
				process.env.PATH = path === undefined ? tools : tools + delimiter + path;
			} catch (error) {
				throw new DeploySetupError(`cannot install pinned deploy tools: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		const driver = await (deps.loadDriver === undefined ? loadDeployDriver : deps.loadDriver)(repoRoot);
		let result: DeployCommandResult | DeployStatus;
		let text: string;
		if (command === "status") {
			const status = parseStatus(await driver.status(env), env);
			result = status;
			text = `${env}: ${status.digest === null ? "no image" : status.digest}; rollout ${status.rollout}; ${status.healthy ? "healthy" : "not healthy"}`;
		} else {
			const raw = command === "promote" ? await driver.promote(env, parseDigest(digest)) : await driver[command](env);
			result = parseCommandResult(raw, command);
			text = result.summary;
		}
		deps.stdout(json ? JSON.stringify({ command, env, result }) : text);
		return 0;
	} catch (error) {
		const code: DeployExitCode = error instanceof DeploySetupError ? 2 : 1;
		const message = error instanceof Error ? error.message : String(error);
		if (json) deps.stdout(JSON.stringify({ error: { message, exitCode: code } }));
		else deps.stderr(`deploy  ${code === 2 ? "SETUP" : "FAIL"}  ${message}`);
		return code;
	}
}

if (import.meta.main) {
	process.exitCode = await runDeployCli(process.argv.slice(2), {
		repoRoot: resolve(import.meta.dir, "../../.."),
		stdout: (text) => console.log(text),
		stderr: (text) => console.error(text),
	});
}
