import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import registry from "../models.json";
import { SetupError } from "./errors";

export type ModelSpec = { id: string; file: string; url: string; sha256: string; quantization: string };

type CatalogEntry = { id: string; file: string; path: string; sha256: string; quantization: string };

export const SMOKE_MODEL_ID = "qwen2.5-0.5b-instruct-q4_k_m";
export const EVAL_MODEL_ID = "qwen2.5-1.5b-instruct-q4_k_m";

const CATALOG: Record<string, CatalogEntry> = {
	[SMOKE_MODEL_ID]: {
		id: SMOKE_MODEL_ID,
		file: "qwen2.5-0.5b-instruct-q4_k_m.gguf",
		path: "Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/qwen2.5-0.5b-instruct-q4_k_m.gguf",
		sha256: "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
		quantization: "Q4_K_M",
	},
	[EVAL_MODEL_ID]: {
		id: EVAL_MODEL_ID,
		file: "qwen2.5-1.5b-instruct-q4_k_m.gguf",
		path: "Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf",
		sha256: "6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e",
		quantization: "Q4_K_M",
	},
};

function modelBaseUrl(env: Record<string, string | undefined> = process.env): string {
	return (env.MAF_MODEL_BASE_URL ?? registry.baseUrl).replace(/\/$/, "");
}

function catalogModel(id: string, env: Record<string, string | undefined> = process.env): ModelSpec | undefined {
	const entry = CATALOG[id];
	if (!entry) return undefined;
	return {
		id: entry.id,
		file: entry.file,
		url: modelBaseUrl(env) + "/" + entry.path,
		sha256: entry.sha256,
		quantization: entry.quantization,
	};
}

export function modelCacheDir(env: Record<string, string | undefined> = process.env): string {
	return env.MAF_MODEL_CACHE_DIR ?? join(homedir(), ".cache", "maf-models");
}

export async function sha256File(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

export async function downloadModel(spec: ModelSpec, dir: string, fetchImpl: typeof fetch = fetch): Promise<string> {
	mkdirSync(dir, { recursive: true });
	const target = join(dir, spec.file);
	if (existsSync(target) && (await sha256File(target)) === spec.sha256) return target;
	const response = await fetchImpl(spec.url);
	if (!response.ok || response.body === null) throw new SetupError(`download of ${spec.id} failed with HTTP ${response.status}`);
	const temp = `${target}.${process.pid}.part`;
	try {
		const sink = Bun.file(temp).writer();
		for await (const chunk of response.body) sink.write(chunk);
		await sink.end();
		const digest = await sha256File(temp);
		if (digest !== spec.sha256) throw new SetupError(`sha256 mismatch for ${spec.id}: expected ${spec.sha256}, got ${digest}`);
		renameSync(temp, target);
	} finally {
		rmSync(temp, { force: true });
	}
	return target;
}

export type ResolvedModel = { id: string; path: string; sha256?: string; quantization?: string };

export async function resolveModel(defaultId: string, env: Record<string, string | undefined> = process.env): Promise<ResolvedModel> {
	const override = env.MAF_LLM_MODEL_PATH;
	if (override !== undefined && override.length > 0) {
		if (!existsSync(override)) throw new SetupError(`MAF_LLM_MODEL_PATH ${override} does not exist`);
		const known = Object.values(CATALOG).find((spec) => override.endsWith(spec.file));
		const id = known?.id ?? override.split("/").pop() ?? override;
		return { id, path: override, sha256: await sha256File(override), quantization: known?.quantization };
	}
	const id = env.MAF_LLM_MODEL ?? defaultId;
	const spec = catalogModel(id, env);
	if (!spec) throw new SetupError(`unknown model ${id}; known models: ${Object.keys(CATALOG).join(", ")}`);
	const path = await downloadModel(spec, modelCacheDir(env));
	return { id: spec.id, path, sha256: spec.sha256, quantization: spec.quantization };
}
