import { afterEach, beforeEach, expect, test } from "bun:test";
import { runDriverConformance } from "./conformance";
import type { DeployDriver } from "./contract";
import { createFakeDriver, type FakeDriver } from "./fake-driver";

const A = `sha256:${"a".repeat(64)}`;
const B = `sha256:${"b".repeat(64)}`;
let fake: FakeDriver;

beforeEach(() => {
	fake = createFakeDriver("preprod");
});
afterEach(async () => {
	await fake.close();
});

function run(driver: DeployDriver = fake, metaUrl = fake.metaUrl) {
	return runDriverConformance(driver, { env: "preprod", metaUrl, digestA: `registry.example.com:5000/team/myapp@${A}`, digestB: B });
}

test("fake driver passes conformance and serves the deployed image", async () => {
	expect(await run()).toContain("rollback");
	const response = await fetch(new URL("/api/v1/meta", fake.metaUrl));
	expect(await response.json()).toEqual({ image_digest: A });
	expect((await fake.status("prod")).digest).toBeNull();
});

const bugs: [string, (fake: FakeDriver) => Partial<DeployDriver>, string][] = [
	[
		"promotion",
		(f) => ({ promote: async (env, digest) => (digest === B ? { summary: "ignored" } : f.promote(env, digest)) }),
		"conformance: promote B: status:",
	],
	[
		"rollback",
		(f) => ({
			rollback: async (env) => ((await f.status(env)).digest === null ? f.rollback(env) : { summary: "ignored" }),
		}),
		"conformance: rollback: status:",
	],
	[
		"repeated promotion",
		(f) => {
			let repeated = false;
			return {
				async promote(env, digest) {
					if ((await f.status(env)).digest === B && digest === B) repeated = true;
					return f.promote(env, digest);
				},
				rollback: async (env) => (repeated ? { summary: "previous release lost" } : f.rollback(env)),
			};
		},
		"conformance: rollback:",
	],
	[
		"failed repeated promotion",
		(f) => ({
			async promote(env, digest) {
				if ((await f.status(env)).digest === B && digest === B) throw new Error("already deployed");
				return f.promote(env, digest);
			},
		}),
		"already deployed",
	],
	[
		"invalid input",
		(f) => ({ promote: async (env, digest) => (digest === "myapp:latest" ? { summary: "accepted" } : f.promote(env, digest)) }),
		"expected DeploySetupError",
	],
];

test.each(bugs)("conformance detects broken %s", async (_name, bug, expected) => {
	await expect(run({ ...fake, ...bug(fake) })).rejects.toThrow(expected);
});

test("conformance detects mismatched HTTP metadata", async () => {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ image_digest: B }) });
	try {
		await expect(run(fake, server.url.origin)).rejects.toThrow("conformance: promote A: GET");
	} finally {
		await server.stop(true);
	}
});
