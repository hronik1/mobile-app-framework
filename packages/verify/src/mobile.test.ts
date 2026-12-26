import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { LayerContext } from "./layers";
import { type CommandRunner, type DeviceProbe, type MobileDeps, mobileWith, NO_SIMULATOR, probeDevices, simulatorReady } from "./mobile";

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

function deps(probe: DeviceProbe, code = 0): MobileDeps & { runs: number } {
	const state = {
		runs: 0,
		probe: async () => probe,
		maestroTest: async () => {
			state.runs += 1;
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
			passed: 2,
			total: 2,
			unit: "checks",
		});
		expect(d.runs).toBe(1);
	});

	test("fails when maestro fails", async () => {
		const d = deps({ maestro: true, iosBooted: true, androidBooted: false }, 1);
		expect(await mobileWith(ctx, d)).toEqual({
			kind: "fail",
			passed: 1,
			total: 2,
			failures: ["maestro test exited 1, see /dev/null"],
		});
	});
});

describe("probeDevices", () => {
	test("reports not ready when no tools or simulators are present", async () => {
		const probe = await probeDevices(fixture({}));
		expect(probe).toEqual({ maestro: false, iosBooted: false, androidBooted: false });
		expect(simulatorReady(probe)).toBe(false);
	});

	test("reports ready when an iOS simulator is booted and maestro is present", async () => {
		const probe = await probeDevices(
			fixture({
				maestro: ok("2.0.0\n"),
				xcrun: ok(iosBooted),
			}),
		);
		expect(probe).toEqual({ maestro: true, iosBooted: true, androidBooted: false });
		expect(simulatorReady(probe)).toBe(true);
	});

	test("reports ready when an Android emulator is online and maestro is present", async () => {
		const probe = await probeDevices(
			fixture({
				maestro: ok("2.0.0\n"),
				adb: ok(androidOnline),
			}),
		);
		expect(probe).toEqual({ maestro: true, iosBooted: false, androidBooted: true });
		expect(simulatorReady(probe)).toBe(true);
	});

	test("reports not ready when a simulator is booted but maestro is missing", async () => {
		const probe = await probeDevices(
			fixture({
				xcrun: ok(iosBooted),
				adb: ok(androidOnline),
			}),
		);
		expect(probe).toEqual({ maestro: false, iosBooted: true, androidBooted: true });
		expect(simulatorReady(probe)).toBe(false);
	});
});
