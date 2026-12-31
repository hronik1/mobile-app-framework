import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { arch } from "node:os";
import pins from "../deploy-pins.json";
import { SetupError } from "./errors";
import { run } from "./proc";

type Asset = { url: string; sha256: string; member?: string };

const TOOLS: Record<string, Record<string, Asset>> = {
	squawk: {
		x64: {
			url: "https://github.com/sbdchd/squawk/releases/download/v2.76.0/squawk-linux-x64",
			sha256: "c69a8e08f32e27a522cb7bacacda682377ea61ec39ff517a4ed795438551fc80",
		},
		arm64: {
			url: "https://github.com/sbdchd/squawk/releases/download/v2.76.0/squawk-linux-arm64",
			sha256: "81847de21648a5d20821591b7fba383dadb5cbac4912020b2b37cf4438ce2bd3",
		},
	},
	oasdiff: {
		x64: {
			url: "https://github.com/oasdiff/oasdiff/releases/download/v1.46.0/oasdiff_1.46.0_linux_amd64.tar.gz",
			sha256: "f426537c8798109d096d2b72e63b02bfcc1de03f3b732c215032b872f76b39c9",
			member: "oasdiff",
		},
		arm64: {
			url: "https://github.com/oasdiff/oasdiff/releases/download/v1.46.0/oasdiff_1.46.0_linux_arm64.tar.gz",
			sha256: "10b4eaab5e1f43021a9963b9087710b0603c430cb14b24c5897568cffce275a9",
			member: "oasdiff",
		},
	},
};

const PINNED: Record<string, Partial<Record<string, Asset>>> = { ...TOOLS, ...pins };

async function sha256(path: string): Promise<string> {
	return createHash("sha256")
		.update(new Uint8Array(await Bun.file(path).arrayBuffer()))
		.digest("hex");
}

async function move(from: string, to: string, name: string, log: string): Promise<void> {
	const moved = await run(["mv", from, to], { log });
	if (moved.code !== 0) throw new SetupError(`could not move ${name}, see ${log}`);
}

export async function ensureTools(root: string, log: string, names: string[]): Promise<string> {
	const cpu = arch() === "arm64" ? "arm64" : "x64";
	const dir = `${root}/verify-out/tools/linux-${cpu}`;
	mkdirSync(dir, { recursive: true });
	for (const name of names) {
		const asset = PINNED[name]?.[cpu] ?? PINNED[name]?.any;
		if (!asset) throw new SetupError(`no pinned ${name} for ${cpu}`);
		const target = `${dir}/${name}`;
		const stamp = `${dir}/${name}.sha256`;
		if (existsSync(target) && existsSync(stamp) && (await Bun.file(stamp).text()) === asset.sha256) continue;
		const download = `${dir}/${name}.download`;
		const response = await fetch(asset.url);
		if (!response.ok) throw new SetupError(`download of ${name} failed: HTTP ${response.status}`);
		await Bun.write(download, await response.arrayBuffer());
		const digest = await sha256(download);
		if (digest !== asset.sha256) {
			rmSync(download, { force: true });
			throw new SetupError(`${name} download checksum mismatch: got ${digest}`);
		}
		if (asset.member && asset.url.endsWith(".zip")) {
			const unzip = await run(["unzip", "-o", "-q", download, asset.member, "-d", dir], { log });
			if (unzip.code !== 0) throw new SetupError(`could not extract ${name}, see ${log}`);
			rmSync(download, { force: true });
			if (asset.member !== name) await move(`${dir}/${asset.member}`, target, name, log);
		} else if (asset.member) {
			const strip = `--strip-components=${asset.member.split("/").length - 1}`;
			const untar = await run(["tar", "-xzf", download, "-C", dir, strip, asset.member], { log });
			if (untar.code !== 0) throw new SetupError(`could not extract ${name}, see ${log}`);
			rmSync(download, { force: true });
		} else {
			await move(download, target, name, log);
		}
		chmodSync(target, 0o755);
		await Bun.write(stamp, asset.sha256);
	}
	return dir;
}
