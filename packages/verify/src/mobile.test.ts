import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { LayerContext } from "./layers";
import { type DeviceProbe, type MobileDeps, mobileWith, NO_SIMULATOR, probeDevices, simulatorReady } from "./mobile";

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

	test("the host probe reports missing tools as absent", async () => {
		const probe = await probeDevices();
		expect(simulatorReady(probe)).toBe(false);
	});
});
