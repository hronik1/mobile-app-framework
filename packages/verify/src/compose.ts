import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { SetupError } from "./errors";
import { type Run, run, stopChildren } from "./proc";
import { dockerReachable } from "./system";

const PLACEHOLDER_SECRET = "changethis";
const ALL_PROFILES = ["--profile", "valkey", "--profile", "observability"];
const SECRET_BYTES = 32;
const RUN_ID_BYTES = 3;
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;

/**
 * A compose stack private to one layer run. It uses its own project name, image
 * tag, and unpublished ports (except one ephemeral port for the API), so it
 * never touches the dev stack, another worktree's run, or a concurrent run in
 * the same worktree.
 */
export class Stack {
	readonly project: string;
	readonly env: Record<string, string>;
	private downPromise: Promise<void> | undefined;

	constructor(
		readonly root: string,
		layer: string,
		readonly log: string,
	) {
		const id = createHash("sha256").update(root).digest("hex").slice(0, 8);
		this.project = `verify-${id}-${layer}-${randomBytes(RUN_ID_BYTES).toString("hex")}`;
		this.env = {
			...stackEnv(root),
			COMPOSE_PROJECT_NAME: this.project,
			VERIFY_BACKEND_IMAGE: `verify-${id}-${layer}-backend:latest`,
		};
	}

	compose(args: string[]): Promise<Run> {
		return run(["docker", "compose", "--env-file", ".env.example", "-f", "compose.yml", "-f", "ops/verify/compose.yml", ...args], {
			cwd: this.root,
			env: this.env,
			log: this.log,
		});
	}

	async must(args: string[], what: string): Promise<Run> {
		const result = await this.compose(args);
		if (result.code !== 0) {
			throw new SetupError(`${what} failed, see ${this.log}`);
		}
		return result;
	}

	/** Build the backend image and start the named services, waiting for health checks. */
	async up(services: string[]): Promise<void> {
		if (!(await dockerReachable())) {
			throw new SetupError("Docker is not reachable. Run ./verify doctor");
		}
		live.add(this);
		installSignalTeardown();
		await this.compose([...ALL_PROFILES, "down", "-v", "--remove-orphans"]);
		await this.must(["build", "backend"], "backend image build");
		await this.must(["up", "-d", "--wait", ...services], `compose up ${services.join(" ")}`);
	}

	/** Remove the stack's containers, volumes, and networks. Runs at most once per stack. */
	down(): Promise<void> {
		this.downPromise ??= this.compose([...ALL_PROFILES, "down", "-v", "--remove-orphans"]).then(() => {
			live.delete(this);
			if (live.size === 0) removeSignalTeardown();
		});
		return this.downPromise;
	}
}

const live = new Set<Stack>();
let handlingSignal = false;

/**
 * On SIGINT or SIGTERM, stop the running commands, tear down every live stack,
 * and exit with 128 plus the signal number. Without this, the default signal
 * exit skips the `finally` blocks that call `down()`.
 */
async function onSignal(signal: keyof typeof SIGNAL_EXIT): Promise<void> {
	if (handlingSignal) return;
	handlingSignal = true;
	await stopChildren();
	await Promise.all([...live].map((stack) => stack.down()));
	process.exit(SIGNAL_EXIT[signal]);
}

const onInterrupt = () => void onSignal("SIGINT");
const onTerminate = () => void onSignal("SIGTERM");

function installSignalTeardown(): void {
	process.on("SIGINT", onInterrupt);
	process.on("SIGTERM", onTerminate);
}

function removeSignalTeardown(): void {
	process.off("SIGINT", onInterrupt);
	process.off("SIGTERM", onTerminate);
}

/** Values from .env.example, with every `changethis` placeholder replaced by a fresh random secret. */
function stackEnv(root: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const raw of readFileSync(`${root}/.env.example`, "utf8").split("\n")) {
		const [, key, quoted] = /^([A-Z0-9_]+)=(.*)$/.exec(raw.trim()) ?? [];
		const value = quoted?.replace(/^"|"$/g, "");
		if (!key || value === undefined || value.includes("${")) continue;
		env[key] = value === PLACEHOLDER_SECRET ? randomBytes(SECRET_BYTES).toString("base64url") : value;
	}
	return env;
}
