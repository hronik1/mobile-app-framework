import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDriverConformance } from "../../deploy/src/conformance";
import { loadDeployDriver } from "../../deploy/src/loader";
import { isRecord } from "./deploy-checks";
import type { Cluster } from "./deploy-cluster";
import { SetupError } from "./errors";
import { run } from "./proc";

const INGRESS_HOST = "preprod.localhost";
const INGRESS_HEALTH = 'hs = {}\nhs.status = "Healthy"\nreturn hs\n';

type Background = { stop: () => Promise<void>; kill: () => void };

function background(cmd: string[], cwd: string): Background {
	const proc = Bun.spawn(cmd, { cwd, stdout: "ignore", stderr: "ignore" });
	return {
		kill: () => {
			proc.kill("SIGTERM");
		},
		stop: async () => {
			proc.kill("SIGTERM");
			await proc.exited;
		},
	};
}

function freePort(): number {
	const listener = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { data() {} } });
	const { port } = listener;
	listener.stop(true);
	return port;
}

async function must(cmd: string[], cwd: string): Promise<string> {
	const result = await run(cmd, { cwd });
	if (result.code !== 0) throw new Error(`${cmd.join(" ")} failed: ${result.out.trim().slice(-800)}`);
	return result.out;
}

function replaceOnce(text: string, pattern: RegExp, replacement: string, source: string): string {
	const matches = text.match(new RegExp(pattern.source, "gm")) ?? [];
	if (matches.length !== 1) throw new SetupError(`${source}: expected one match for ${pattern}, found ${matches.length}`);
	return text.replace(new RegExp(pattern.source, "gm"), replacement);
}

function currentContext(kubeconfig: string): string {
	const context = /^current-context:[ \t]*(\S+)[ \t]*$/m.exec(kubeconfig)?.[1];
	if (context === undefined) throw new SetupError("k3d kubeconfig has no current-context");
	return context;
}

function ciSecrets(root: string): Record<string, string> {
	const source = "ops/deploy/values/ci.yaml";
	const parsed: unknown = Bun.YAML.parse(readFileSync(join(root, source), "utf8"));
	const secrets = isRecord(parsed) ? parsed.secrets : undefined;
	const values = isRecord(secrets) ? secrets.values : undefined;
	if (!isRecord(values)) throw new SetupError(`${source}: missing secrets.values`);
	const result: Record<string, string> = {};
	for (const key of ["SECRET_KEY", "FIRST_SUPERUSER", "FIRST_SUPERUSER_PASSWORD"]) {
		const value = values[key];
		if (typeof value !== "string" || value === "") throw new SetupError(`${source}: missing secrets.values.${key}`);
		result[key] = value;
	}
	return result;
}

export async function seedRepository(root: string, dir: string): Promise<void> {
	const bare = join(dir, "git", "repo.git");
	const work = join(dir, "work");
	const archive = join(dir, "source.tar");
	mkdirSync(join(dir, "git"));
	mkdirSync(work);
	await must(["git", "init", "-q", "--bare", "-b", "main", bare], root);
	await must(["git", "archive", "--format=tar", `--output=${archive}`, "HEAD"], root);
	await must(["tar", "-xf", archive, "-C", work], root);
	rmSync(archive);
	await must(["git", "init", "-q", "-b", "main"], work);
	const git = (...args: string[]) => must(["git", ...args], work);
	await git("config", "user.name", "verify deploy");
	await git("config", "user.email", "verify-deploy@example.com");
	await git("config", "commit.gpgsign", "false");
	await git("remote", "add", "origin", bare);
	rmSync(join(work, "packages"), { recursive: true, force: true });
	symlinkSync(join(root, "packages"), join(work, "packages"));
	await git("add", "-A", "-f");
	await git("commit", "-qm", "verify: seed deployment repository");
	await git("push", "-q", "-u", "origin", "main");
}

export async function actionsArgoConformance(
	cluster: Cluster,
	root: string,
	tools: string,
	digests: { a: string; b: string },
): Promise<string[]> {
	const dir = mkdtempSync(join(tmpdir(), "maf-actions-argo-k3d-"));
	const work = join(dir, "work");
	const servers: Background[] = [];
	let proxy: ReturnType<typeof Bun.serve> | undefined;
	const saved = new Map<string, string | undefined>();
	const setEnv = (key: string, value: string) => {
		if (!saved.has(key)) saved.set(key, process.env[key]);
		process.env[key] = value;
	};
	const onExit = () => {
		for (const server of servers) server.kill();
		rmSync(dir, { recursive: true, force: true });
	};
	process.on("exit", onExit);
	try {
		await seedRepository(root, dir);
		const git = (...args: string[]) => must(["git", ...args], work);

		const preprodPath = "ops/deploy/values/preprod.yaml";
		let preprod = readFileSync(join(work, preprodPath), "utf8");
		preprod = replaceOnce(preprod, /^ {2}host: preprod\.example\.com$/, `  host: ${INGRESS_HOST}`, preprodPath);
		preprod = replaceOnce(preprod, /^ {2}clusterIssuer: letsencrypt$/, "  clusterIssuer: selfsigned", preprodPath);
		preprod = replaceOnce(preprod, /^ {4}pause: 15s$/, "    pause: 3s", preprodPath);
		writeFileSync(join(work, preprodPath), preprod);
		const chartPath = "ops/deploy/chart/values.yaml";
		writeFileSync(
			join(work, chartPath),
			replaceOnce(
				readFileSync(join(work, chartPath), "utf8"),
				/^ {2}repository: .*$/,
				`  repository: ${cluster.inClusterRegistry}/backend`,
				chartPath,
			),
		);
		const infra = join(work, "infra/terraform/envs/preprod");
		mkdirSync(infra, { recursive: true });
		writeFileSync(join(infra, "main.tf"), 'resource "terraform_data" "conformance" {}\n');
		rmSync(join(infra, "backend.tf"), { force: true });
		await git("add", "-A");
		await git("commit", "-qm", "verify: point preprod at the k3d registry");
		writeFileSync(join(infra, "revision"), `${(await git("rev-parse", "HEAD")).trim()}\n`);
		await git("add", "-A");
		await git("commit", "-qm", "verify: pin preprod to the seeded revision");
		await git("push", "-q", "origin", "main");

		const gitPort = freePort();
		const repoUrl = `git://host.k3d.internal:${gitPort}/repo.git`;
		servers.push(
			background(
				["git", "daemon", "--reuseaddr", "--export-all", "--listen=0.0.0.0", `--port=${gitPort}`, `--base-path=${join(dir, "git")}`],
				root,
			),
		);

		await cluster.kube(["apply", "-f", join(root, "ops/deploy/argo/project.yaml")]);
		await cluster.kube([
			"patch",
			"appproject",
			"maf",
			"-n",
			"argocd",
			"--type",
			"merge",
			"-p",
			JSON.stringify({ spec: { sourceRepos: [repoUrl] } }),
		]);
		await cluster.kube(["apply", "-f", join(root, "ops/deploy/argo/app-preprod.yaml")]);
		await cluster.kube([
			"patch",
			"application",
			"maf-preprod",
			"-n",
			"argocd",
			"--type",
			"merge",
			"-p",
			JSON.stringify({ spec: { source: { repoURL: repoUrl } } }),
		]);
		await cluster.apply(
			{
				apiVersion: "v1",
				kind: "Secret",
				metadata: { name: "maf-secrets", namespace: "app" },
				stringData: ciSecrets(root),
			},
			"maf-secrets",
		);
		await cluster.kube([
			"patch",
			"configmap",
			"argocd-cm",
			"-n",
			"argocd",
			"--type",
			"merge",
			"-p",
			JSON.stringify({
				data: {
					"timeout.reconciliation": "10s",
					"resource.customizations.health.networking.k8s.io_Ingress": INGRESS_HEALTH,
				},
			}),
		]);
		await cluster.kube(["rollout", "restart", "statefulset/argocd-application-controller", "-n", "argocd"]);
		await cluster.kube(["rollout", "status", "statefulset/argocd-application-controller", "-n", "argocd", "--timeout=180s"]);

		const context = currentContext(readFileSync(join(cluster.dir, "kubeconfig"), "utf8"));
		proxy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const path = new URL(request.url).pathname;
				try {
					const response = await fetch(`https://127.0.0.1:${cluster.httpsPort}${path}`, {
						headers: { Host: INGRESS_HOST },
						tls: { rejectUnauthorized: false, serverName: INGRESS_HOST },
						signal: AbortSignal.timeout(10_000),
						keepalive: false,
					});
					const contentType = response.headers.get("content-type");
					return new Response(await response.arrayBuffer(), {
						status: response.status,
						headers: contentType === null ? {} : { "content-type": contentType },
					});
				} catch (error) {
					return new Response(error instanceof Error ? error.message : String(error), { status: 502 });
				}
			},
		});

		const bin = join(dir, "bin");
		mkdirSync(bin);
		for (const tool of ["helm", "kubectl", "tofu"]) await must(["ln", "-s", join(tools, tool), join(bin, tool)], root);
		const path = process.env.PATH;
		setEnv("PATH", path === undefined ? bin : `${bin}:${path}`);
		setEnv("KUBECONFIG", join(cluster.dir, "kubeconfig"));
		setEnv("DEPLOY_PREPROD_KUBE_CONTEXT", context);
		const metaUrl = `http://127.0.0.1:${proxy.port}`;
		setEnv("DEPLOY_PREPROD_META_URL", metaUrl);

		const driver = await loadDeployDriver(work);
		return await runDriverConformance(driver, { env: "preprod", metaUrl, digestA: digests.a, digestB: digests.b });
	} finally {
		process.off("exit", onExit);
		if (proxy !== undefined) await proxy.stop(true);
		for (const server of servers) await server.stop();
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
}
