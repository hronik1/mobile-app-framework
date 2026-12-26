import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { LayerContext } from "./layers";
import {
	type CommandRunner,
	type DeviceProbe,
	type MobileBackend,
	type MobileDeps,
	maestroArgs,
	mobileWith,
	NO_SIMULATOR,
	probeDevices,
	simulatorReady,
	UPGRADE_FLOW,
} from "./mobile";

const ctx: LayerContext = {
	root: resolve(import.meta.dir, "../../.."),
	log: "/dev/null",
	passthrough: [],
	features: {
		async: "outbox+workflows",
		web: true,
		search: "none",
		cache: "in-process",
		flags: "flagd",
		observability: "otlp",
		llm: "llama.rn",
		push: "expo",
		realtime: "postgres",
		deploy_driver: "actions-argo",
	},
	real: false,
};

type Call = { args: string[]; minVersion: string };

function deps(
	probe: DeviceProbe,
	code = 0,
): MobileDeps & {
	runs: number;
	calls: Call[];
	versions: string[];
	closed: number;
	backends: number;
} {
	const state = {
		runs: 0,
		calls: [] as Call[],
		versions: [] as string[],
		closed: 0,
		backends: 0,
		probe: async () => probe,
		startBackend: async (): Promise<MobileBackend> => {
			state.backends += 1;
			return {
				email: "admin@example.com",
				password: "secret",
				setMinVersion: async (version) => {
					state.versions.push(version);
				},
				close: async () => {
					state.closed += 1;
				},
			};
		},
		maestroTest: async (_ctx: LayerContext, args: string[]) => {
			state.runs += 1;
			state.calls.push({ args, minVersion: state.versions.at(-1) ?? "" });
			return { code };
		},
	};
	return state;
}

const missing = { code: 127, out: "command not found" };
const ok = (out: string) => ({ code: 0, out });

const iosBooted = `== Devices ==
-- iOS 18.0 --
    iPhone 16 (A1B2C3D4-0000-0000-0000-000000000000) (Booted)
`;
const androidOnline = `List of devices attached
emulator-5554\tdevice

`;

function fixture(outputs: Record<string, { code: number; out: string }>): CommandRunner {
	return async (cmd) => outputs[cmd[0] ?? ""] ?? missing;
}

describe("./verify mobile", () => {
	test("skips as required when no simulator is booted", async () => {
		const d = deps({ maestro: true, iosBooted: false, androidBooted: false });
		expect(await mobileWith(ctx, d)).toEqual({
			kind: "skip",
			reason: NO_SIMULATOR,
			required: true,
		});
		expect(d.runs).toBe(0);
	});

	test("skips as required when a simulator is booted but maestro is missing", async () => {
		const d = deps({ maestro: false, iosBooted: true, androidBooted: false });
		expect(await mobileWith(ctx, d)).toEqual({
			kind: "skip",
			reason: NO_SIMULATOR,
			required: true,
		});
	});

	test("runs maestro when a booted simulator and maestro are present", async () => {
		const d = deps({ maestro: true, iosBooted: false, androidBooted: true });
		expect(await mobileWith(ctx, d)).toEqual({
			kind: "pass",
			passed: 4,
			total: 4,
			unit: "checks",
		});
		expect(d.runs).toBe(3);
	});

	test("fails when maestro fails", async () => {
		const d = deps({ maestro: true, iosBooted: true, androidBooted: false }, 1);
		expect(await mobileWith(ctx, d)).toEqual({
			kind: "fail",
			passed: 1,
			total: 4,
			failures: [
				"mobile/.maestro/assistant-fake-llm.yaml: maestro test exited 1, see /dev/null",
				"mobile/.maestro/login-and-items.yaml: maestro test exited 1, see /dev/null",
				"mobile/.maestro/upgrade-426.yaml: maestro test exited 1, see /dev/null",
			],
		});
		expect(d.closed).toBe(1);
	});

	test("starts no backend when no simulator is booted", async () => {
		const d = deps({ maestro: true, iosBooted: false, androidBooted: false });
		await mobileWith(ctx, d);
		expect(d.backends).toBe(0);
	});

	test("passes EMAIL, PASSWORD, and ITEM_TITLE to every flow", async () => {
		const d = deps({ maestro: true, iosBooted: true, androidBooted: false });
		await mobileWith(ctx, d);
		expect(d.calls.map((call) => call.args.find((arg) => arg.endsWith(".yaml")))).toEqual([
			"mobile/.maestro/assistant-fake-llm.yaml",
			"mobile/.maestro/login-and-items.yaml",
			UPGRADE_FLOW,
		]);
		for (const call of d.calls) {
			expect(call.args.slice(0, 2)).toEqual(["maestro", "test"]);
			expect(call.args).toContain("EMAIL=admin@example.com");
			expect(call.args).toContain("PASSWORD=secret");
			expect(call.args.some((arg) => arg.startsWith("ITEM_TITLE=mobile item "))).toBe(true);
		}
		expect(d.closed).toBe(1);
	});

	test("runs the 426 flow alone against a backend that requires a newer app", async () => {
		const d = deps({ maestro: true, iosBooted: false, androidBooted: true });
		await mobileWith(ctx, d);
		expect(d.versions).toEqual(["99.0.0"]);
		expect(d.calls.map((call) => [call.args.find((arg) => arg.endsWith(".yaml")), call.minVersion])).toEqual([
			["mobile/.maestro/assistant-fake-llm.yaml", ""],
			["mobile/.maestro/login-and-items.yaml", ""],
			[UPGRADE_FLOW, "99.0.0"],
		]);
	});

	test("builds maestro arguments with one -e per variable", () => {
		expect(maestroArgs("f.yaml", { EMAIL: "a", PASSWORD: "b" }, ["--debug"])).toEqual([
			"maestro",
			"test",
			"-e",
			"EMAIL=a",
			"-e",
			"PASSWORD=b",
			"f.yaml",
			"--debug",
		]);
	});
});

describe("probeDevices", () => {
	test("reports not ready when no tools or simulators are present", async () => {
		const probe = await probeDevices(fixture({}));
		expect(probe).toEqual({
			maestro: false,
			iosBooted: false,
			androidBooted: false,
		});
		expect(simulatorReady(probe)).toBe(false);
	});

	test("reports ready when an iOS simulator is booted and maestro is present", async () => {
		const probe = await probeDevices(
			fixture({
				maestro: ok("2.0.0\n"),
				xcrun: ok(iosBooted),
			}),
		);
		expect(probe).toEqual({
			maestro: true,
			iosBooted: true,
			androidBooted: false,
		});
		expect(simulatorReady(probe)).toBe(true);
	});

	test("reports ready when an Android emulator is online and maestro is present", async () => {
		const probe = await probeDevices(
			fixture({
				maestro: ok("2.0.0\n"),
				adb: ok(androidOnline),
			}),
		);
		expect(probe).toEqual({
			maestro: true,
			iosBooted: false,
			androidBooted: true,
		});
		expect(simulatorReady(probe)).toBe(true);
	});

	test("reports not ready when a simulator is booted but maestro is missing", async () => {
		const probe = await probeDevices(
			fixture({
				xcrun: ok(iosBooted),
				adb: ok(androidOnline),
			}),
		);
		expect(probe).toEqual({
			maestro: false,
			iosBooted: true,
			androidBooted: true,
		});
		expect(simulatorReady(probe)).toBe(false);
	});
});
