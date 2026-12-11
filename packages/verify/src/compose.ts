import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { SetupError } from "./errors";
import { run, type Run } from "./proc";
import { dockerReachable } from "./system";

const PLACEHOLDER_SECRET = "changethis";
const SECRET_BYTES = 32;

/**
 * A compose stack private to one layer run in one worktree. It uses its own
 * project name, image tag, and unpublished ports (except one ephemeral port for
 * the API), so it never touches the dev stack or another worktree's run.
 */
export class Stack {
	readonly project: string;
	readonly env: Record<string, string>;

	constructor(
		readonly root: string,
		layer: string,
		readonly log: string,
	) {
		const id = createHash("sha256").update(root).digest("hex").slice(0, 8);
		this.project = `verify-${id}-${layer}`;
		this.env = {
			...stackEnv(root),
			COMPOSE_PROJECT_NAME: this.project,
			VERIFY_BACKEND_IMAGE: `${this.project}-backend:latest`,
		};
	}

	compose(args: string[]): Promise<Run> {
		return run(
			[
				"docker",
				"compose",
				"--env-file",
				".env.example",
				"-f",
				"compose.yml",
				"-f",
				"ops/verify/compose.yml",
				...args,
			],
			{ cwd: this.root, env: this.env, log: this.log },
		);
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
		await this.compose(["down", "-v", "--remove-orphans"]);
		await this.must(["build", "backend"], "backend image build");
		await this.must(["up", "-d", "--wait", ...services], `compose up ${services.join(" ")}`);
	}

	async down(): Promise<void> {
		await this.compose(["down", "-v", "--remove-orphans"]);
	}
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
