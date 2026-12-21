import { existsSync, readFileSync, statfsSync } from "node:fs";
import { freemem } from "node:os";
import { run } from "./proc";

const BYTES_PER_MB = 1024 * 1024;

/** Memory the box can give a layer now, in MB. Linux reads MemAvailable, which counts reclaimable cache. */
export function availableMemoryMb(): number {
	if (existsSync("/proc/meminfo")) {
		const kb = /MemAvailable:\s+(\d+) kB/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1];
		if (kb) return Math.floor(Number(kb) / 1024);
	}
	return Math.floor(freemem() / BYTES_PER_MB);
}

export function freeDiskMb(path: string): number {
	const stats = statfsSync(path);
	return Math.floor((stats.bavail * stats.bsize) / BYTES_PER_MB);
}

export function hasKvm(): boolean {
	return existsSync("/dev/kvm");
}

/** Pinned tool versions from .tool-versions (mise format: `<tool> <version>`). */
export function pinnedVersions(root: string): Map<string, string> {
	const pins = new Map<string, string>();
	const path = `${root}/.tool-versions`;
	if (!existsSync(path)) return pins;
	for (const raw of readFileSync(path, "utf8").split("\n")) {
		const [tool, version] = raw.replace(/#.*/, "").trim().split(/\s+/);
		if (tool && version) pins.set(tool, version);
	}
	return pins;
}

/** The daemon version, or undefined when the daemon is unreachable. */
export async function dockerReachable(): Promise<string | undefined> {
	// `docker info` exits 0 with an empty version when the daemon is unreachable. `docker version` exits 1.
	const version = await run(["docker", "version", "--format", "{{.Server.Version}}"]);
	const text = version.out.trim();
	return version.code === 0 && /^\d/.test(text) ? text : undefined;
}
