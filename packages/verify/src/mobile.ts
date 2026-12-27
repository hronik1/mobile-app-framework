import { checkMaestroFlows } from "../../../mobile/scripts/maestro-flows";
import { Stack } from "./compose";
import { SetupError } from "./errors";
import type { LayerContext } from "./layers";
import { type Run, run } from "./proc";
import type { Outcome } from "./result";

export const NO_SIMULATOR = "no booted simulator or maestro CLI (needs macOS or Linux with KVM)";
export const UPGRADE_FLOW = "mobile/.maestro/upgrade-426.yaml";
const SUPPORTED_MIN_VERSION = "1.0.0";
const UPGRADE_MIN_VERSION = "99.0.0";
const DEVICE_API_PORT = 8000;

const PORT_PROXY = [
	"import socket, sys, threading",
	"def pipe(a, b):",
	"    try:",
	"        while data := a.recv(65536): b.sendall(data)",
	"    except OSError: pass",
	"    finally:",
	"        for s in (a, b):",
	"            try: s.shutdown(socket.SHUT_RDWR)",
	"            except OSError: pass",
	"server = socket.create_server(('127.0.0.1', int(sys.argv[1])))",
	"print('ready', flush=True)",
	"while True:",
	"    client, _ = server.accept()",
	"    try: upstream = socket.create_connection(('127.0.0.1', int(sys.argv[2])))",
	"    except OSError:",
	"        client.close()",
	"        continue",
	"    for x, y in ((client, upstream), (upstream, client)): threading.Thread(target=pipe, args=(x, y), daemon=True).start()",
].join("\n");

export type DeviceProbe = {
	maestro: boolean;
	iosBooted: boolean;
	androidBooted: boolean;
};

export type CommandRunner = (cmd: string[]) => Promise<Run>;

export type MobileBackend = {
	email: string;
	password: string;
	setMinVersion: (version: string) => Promise<void>;
	close: () => Promise<void>;
};

export type MobileDeps = {
	probe: () => Promise<DeviceProbe>;
	startBackend: (ctx: LayerContext, probe: DeviceProbe) => Promise<MobileBackend>;
	maestroTest: (ctx: LayerContext, args: string[]) => Promise<{ code: number }>;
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

export function maestroArgs(flow: string, env: Record<string, string>, passthrough: string[] = []): string[] {
	return ["maestro", "test", ...Object.entries(env).flatMap(([key, value]) => ["-e", key + "=" + value]), flow, ...passthrough];
}

export async function exposeApiPort(probe: DeviceProbe, port: string, log: string): Promise<() => Promise<void>> {
	const stops: (() => Promise<void>)[] = [];
	if (probe.androidBooted) {
		const reversed = await run(["adb", "reverse", "tcp:" + DEVICE_API_PORT, "tcp:" + port], { log });
		if (reversed.code !== 0) throw new SetupError("adb reverse to the backend port failed, see " + log);
		stops.push(async () => {
			await run(["adb", "reverse", "--remove", "tcp:" + DEVICE_API_PORT]);
		});
	}
	if (probe.iosBooted && port !== String(DEVICE_API_PORT)) {
		const proxy = Bun.spawn(["python3", "-c", PORT_PROXY, String(DEVICE_API_PORT), port], {
			stdout: "pipe",
			stderr: "ignore",
		});
		const reader = proxy.stdout.getReader();
		const first = await Promise.race([reader.read(), proxy.exited.then(() => ({ value: undefined }))]);
		reader.releaseLock();
		const ready = new TextDecoder().decode(first.value ?? new Uint8Array());
		if (!ready.startsWith("ready")) {
			proxy.kill();
			await proxy.exited;
			throw new SetupError("could not forward 127.0.0.1:" + DEVICE_API_PORT + " to the backend port " + port);
		}
		stops.push(async () => {
			proxy.kill();
			await proxy.exited;
		});
	}
	return async () => {
		for (const stop of stops) await stop();
	};
}

async function startBackend(ctx: LayerContext, probe: DeviceProbe): Promise<MobileBackend> {
	const stack = new Stack(ctx.root, "mobile", ctx.log);
	let stopForward: () => Promise<void> = async () => {};
	try {
		stack.env.MIN_SUPPORTED_APP_VERSION = SUPPORTED_MIN_VERSION;
		await stack.up(["db", "backend", "mailpit"]);
		const port = (await stack.must(["port", "backend", "8000"], "find the API port")).out.trim();
		stopForward = await exposeApiPort(probe, port.split(":").pop() ?? port, ctx.log);
	} catch (error) {
		await stopForward();
		await stack.down();
		throw error;
	}
	const superuser = stack.env.FIRST_SUPERUSER;
	const superuserPassword = stack.env.FIRST_SUPERUSER_PASSWORD;
	if (!superuser || !superuserPassword) throw new SetupError(".env.example has no FIRST_SUPERUSER or FIRST_SUPERUSER_PASSWORD");
	return {
		email: superuser,
		password: superuserPassword,
		setMinVersion: async (version) => {
			if (stack.env.MIN_SUPPORTED_APP_VERSION === version) return;
			stack.env.MIN_SUPPORTED_APP_VERSION = version;
			await stack.must(["up", "-d", "--wait", "--no-deps", "backend"], "restart the backend with MIN_SUPPORTED_APP_VERSION " + version);
			await stopForward();
			const next = (await stack.must(["port", "backend", "8000"], "find the API port")).out.trim();
			stopForward = await exposeApiPort(probe, next.split(":").pop() ?? next, ctx.log);
		},
		close: async () => {
			await stopForward();
			await stack.down();
		},
	};
}

async function maestroTest(ctx: LayerContext, args: string[]): Promise<{ code: number }> {
	return run(args, {
		cwd: ctx.root,
		log: ctx.log,
		env: { EXPO_PUBLIC_LLM: "fake" },
	});
}

export const hostDeps: MobileDeps = { probe: probeDevices, startBackend, maestroTest };

export async function mobileWith(ctx: LayerContext, deps: MobileDeps): Promise<Outcome> {
	const flows = checkMaestroFlows(ctx.root + "/mobile");
	if (flows.problems.length > 0) {
		return { kind: "fail", passed: 0, total: 1, failures: flows.problems };
	}
	const probe = await deps.probe();
	if (!simulatorReady(probe)) {
		return { kind: "skip", reason: NO_SIMULATOR, required: true };
	}
	const backend = await deps.startBackend(ctx, probe);
	try {
		const env = {
			EMAIL: backend.email,
			PASSWORD: backend.password,
			ITEM_TITLE: "mobile item " + Date.now(),
		};
		const supported = flows.files.filter((file) => "mobile/.maestro/" + file !== UPGRADE_FLOW);
		const runs: { flow: string; code: number }[] = [];
		for (const file of supported) {
			const flow = "mobile/.maestro/" + file;
			runs.push({ flow, code: (await deps.maestroTest(ctx, maestroArgs(flow, env, ctx.passthrough))).code });
		}
		if (flows.files.some((file) => "mobile/.maestro/" + file === UPGRADE_FLOW)) {
			await backend.setMinVersion(UPGRADE_MIN_VERSION);
			runs.push({ flow: UPGRADE_FLOW, code: (await deps.maestroTest(ctx, maestroArgs(UPGRADE_FLOW, env, ctx.passthrough))).code });
		}
		const failed = runs.filter((r) => r.code !== 0);
		const total = 1 + runs.length;
		if (failed.length > 0) {
			return {
				kind: "fail",
				passed: total - failed.length,
				total,
				failures: failed.map((r) => r.flow + ": maestro test exited " + r.code + ", see " + ctx.log),
			};
		}
		return { kind: "pass", passed: total, total, unit: "checks" };
	} finally {
		await backend.close();
	}
}

export function mobile(ctx: LayerContext): Promise<Outcome> {
	return mobileWith(ctx, hostDeps);
}
