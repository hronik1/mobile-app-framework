import { checkMaestroFlows } from "../../../mobile/scripts/maestro-flows";
import type { LayerContext } from "./layers";
import { type Run, run } from "./proc";
import type { Outcome } from "./result";

export const NO_SIMULATOR = "no booted simulator or maestro CLI (needs macOS or Linux with KVM)";

export type DeviceProbe = {
	maestro: boolean;
	iosBooted: boolean;
	androidBooted: boolean;
};

export type CommandRunner = (cmd: string[]) => Promise<Run>;

export type MobileDeps = {
	probe: () => Promise<DeviceProbe>;
	maestroTest: (ctx: LayerContext) => Promise<{ code: number }>;
};

async function output(exec: CommandRunner, cmd: string[]): Promise<string | null> {
	const result = await exec(cmd);
	return result.code === 0 ? result.out : null;
}

export async function probeDevices(exec: CommandRunner = run): Promise<DeviceProbe> {
	const [maestro, ios, android] = await Promise.all([
		output(exec, ["maestro", "--version"]),
		output(exec, ["xcrun", "simctl", "list", "devices", "booted"]),
		output(exec, ["adb", "devices"]),
	]);
	return {
		maestro: maestro !== null,
		iosBooted: ios !== null && /\(Booted\)/.test(ios),
		androidBooted: android !== null && /^\S+\tdevice$/m.test(android),
	};
}

export function simulatorReady(probe: DeviceProbe): boolean {
	return probe.maestro && (probe.iosBooted || probe.androidBooted);
}

async function maestroTest(ctx: LayerContext): Promise<{ code: number }> {
	return run(["maestro", "test", "mobile/.maestro", ...ctx.passthrough], {
		cwd: ctx.root,
		log: ctx.log,
		env: { EXPO_PUBLIC_LLM: "fake" },
	});
}

export const hostDeps: MobileDeps = { probe: probeDevices, maestroTest };

export async function mobileWith(ctx: LayerContext, deps: MobileDeps): Promise<Outcome> {
	const flows = checkMaestroFlows(`${ctx.root}/mobile`);
	if (flows.problems.length > 0) {
		return { kind: "fail", passed: 0, total: 1, failures: flows.problems };
	}
	if (!simulatorReady(await deps.probe())) {
		return { kind: "skip", reason: NO_SIMULATOR, required: true };
	}
	const result = await deps.maestroTest(ctx);
	if (result.code !== 0) {
		return {
			kind: "fail",
			passed: 1,
			total: 2,
			failures: [`maestro test exited ${result.code}, see ${ctx.log}`],
		};
	}
	return { kind: "pass", passed: 2, total: 2, unit: "checks" };
}

export function mobile(ctx: LayerContext): Promise<Outcome> {
	return mobileWith(ctx, hostDeps);
}
