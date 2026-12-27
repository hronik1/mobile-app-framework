import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { SetupError } from "./errors";
import { type Run, run, stopChildren } from "./proc";

const K3S_IMAGE = "rancher/k3s:v1.33.13-k3s1@sha256:523cfdf26aaef2c3164eefa30a61f5f1dca86d1cf3f1d38beae62ac65905a3ab";
export const HTTPS_NODE_PORT = 30443;
const POLL_MS = 500;
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;

export class Fatal extends Error {}

export async function waitFor(what: string, seconds: number, probe: () => Promise<string | undefined>): Promise<void> {
	const deadline = performance.now() + seconds * 1000;
	for (;;) {
		const pending = await probe().catch((error: unknown) => {
			if (error instanceof Fatal) throw error;
			return String(error);
		});
		if (pending === undefined) return;
		if (performance.now() > deadline) throw new Error(`timed out after ${seconds}s waiting for ${what}: ${pending.slice(-600)}`);
		await Bun.sleep(POLL_MS);
	}
}

function freePorts(): [number, number, number] {
	const listen = () => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const listeners = [listen(), listen(), listen()] as const;
	const ports: [number, number, number] = [listeners[0].port, listeners[1].port, listeners[2].port];
	for (const listener of listeners) listener.stop(true);
	return ports;
}

export class Cluster {
	readonly name: string;
	readonly registry: string;
	readonly dir = mkdtempSync(`${tmpdir()}/maf-deploy-`);
	readonly registryPort: number;
	readonly httpsPort: number;
	private readonly apiPort: number;
	private readonly localImages: string[] = [];
	private downPromise: Promise<void> | undefined;

	constructor(
		private readonly root: string,
		private readonly tools: string,
		private readonly log: string,
	) {
		[this.registryPort, this.httpsPort, this.apiPort] = freePorts();
		this.name = `maf-deploy-${createHash("sha256").update(root).digest("hex").slice(0, 8)}`;
		this.registry = `k3d-${this.name}-reg`;
	}

	async must(cmd: string[], what: string): Promise<string> {
		const result = await this.exec(cmd);
		if (result.code !== 0) throw new Error(`${what} failed: ${result.out.trim().slice(-800)}`);
		return result.out;
	}

	exec(cmd: string[]): Promise<Run> {
		return run(cmd, { cwd: this.root, env: { KUBECONFIG: `${this.dir}/kubeconfig` }, log: this.log });
	}

	helm(args: string[], what: string): Promise<string> {
		return this.must([`${this.tools}/helm`, ...args], what);
	}

	kube(args: string[], what = `kubectl ${args.join(" ")}`): Promise<string> {
		return this.must([`${this.tools}/kubectl`, "--request-timeout=30s", ...args], what);
	}

	async apply(manifest: object, name: string): Promise<void> {
		const file = `${this.dir}/${name}.json`;
		await Bun.write(file, JSON.stringify(manifest));
		await this.kube(["apply", "-f", file]);
	}

	async buildAndPush(tag: string, buildArgs: string[]): Promise<string> {
		const image = `localhost:${this.registryPort}/backend:${tag}`;
		this.localImages.push(image);
		await this.must(["docker", "build", "-t", image, ...buildArgs], `docker build ${tag}`);
		const pushed = await this.must(["docker", "push", image], `docker push ${tag}`);
		const digest = /digest: (sha256:[0-9a-f]{64})/.exec(pushed)?.[1];
		if (!digest) throw new Error(`docker push ${tag} printed no digest`);
		return digest;
	}

	get inClusterRegistry(): string {
		return `${this.registry}:5000`;
	}

	async up(): Promise<void> {
		process.on("SIGINT", this.onInterrupt);
		process.on("SIGTERM", this.onTerminate);
		await this.remove();
		const k3d = `${this.tools}/k3d`;
		const port = `127.0.0.1:${this.registryPort}`;
		const registry = await this.exec([k3d, "registry", "create", this.registry.slice("k3d-".length), "--port", port]);
		if (registry.code !== 0) throw new SetupError(`k3d registry create failed, see ${this.log}`);
		const cluster = await this.exec([
			...[k3d, "cluster", "create", this.name, "--image", K3S_IMAGE, "--registry-use", this.inClusterRegistry],
			...["--k3s-arg", "--flannel-backend=host-gw@server:*", "--k3s-arg", "--disable=metrics-server,servicelb@server:*"],
			...["--api-port", `127.0.0.1:${this.apiPort}`, "--port", `127.0.0.1:${this.httpsPort}:${HTTPS_NODE_PORT}@server:0:direct`],
			...["--kubeconfig-update-default=false", "--kubeconfig-switch-context=false", "--wait", "--timeout", "180s"],
		]);
		if (cluster.code !== 0) throw new SetupError(`k3d cluster create failed, see ${this.log}`);
		await this.must([k3d, "kubeconfig", "write", this.name, "--output", `${this.dir}/kubeconfig`], "k3d kubeconfig write");
		await waitFor("the Kubernetes API", 120, async () => {
			await this.kube(["get", "--raw", "/readyz"]);
			return undefined;
		});
	}

	private async remove(): Promise<void> {
		const k3d = `${this.tools}/k3d`;
		await this.exec([k3d, "registry", "delete", this.registry]);
		await this.exec([k3d, "cluster", "delete", this.name]);
	}

	down(): Promise<void> {
		this.downPromise ??= (async () => {
			await this.remove();
			if (this.localImages.length > 0) await this.exec(["docker", "rmi", ...this.localImages]);
			rmSync(this.dir, { recursive: true, force: true });
			process.off("SIGINT", this.onInterrupt);
			process.off("SIGTERM", this.onTerminate);
		})();
		return this.downPromise;
	}

	private readonly onInterrupt = () => void this.onSignal("SIGINT");
	private readonly onTerminate = () => void this.onSignal("SIGTERM");

	private async onSignal(signal: keyof typeof SIGNAL_EXIT): Promise<void> {
		await stopChildren();
		await this.down();
		process.exit(SIGNAL_EXIT[signal]);
	}
}
