import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLLMContractTests } from "../../../mobile/src/llm/contract";
import { LLMError } from "../../../mobile/src/llm/types";
import { SetupError } from "./errors";
import { LlamaCppHostLLM, mapServerError } from "./llama-cpp-host";
import { downloadModel, type ModelSpec, resolveModel, sha256File } from "./model-cache";

const seen: Record<string, unknown>[] = [];
let delayMs = 20;
function sse(chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	let cancelled = false;
	return new ReadableStream({
		async start(controller) {
			for (const chunk of chunks) {
				await Bun.sleep(delayMs);
				if (cancelled) return;
				controller.enqueue(encoder.encode("data: " + chunk + "\n\n"));
			}
			if (!cancelled) controller.close();
		},
		cancel() {
			cancelled = true;
		},
	});
}
const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/health") return Response.json({ status: "ok" });
		if (url.pathname !== "/completion") return new Response("missing", { status: 404 });
		const body = (await request.json()) as Record<string, unknown>;
		seen.push(body);
		if (body.prompt === "explode") {
			return Response.json({ error: { code: 400, message: "the request exceeds the available context size" } }, { status: 400 });
		}
		const pieces = ["one", " two", " three", " four", " five", " six", " seven", " eight", " nine", " ten"];
		const events = pieces.map((content) => JSON.stringify({ content, stop: false }));
		events.push(JSON.stringify({ content: "", stop: true }));
		return new Response(sse(events), { headers: { "content-type": "text/event-stream" } });
	},
});
const baseUrl = "http://127.0.0.1:" + server.port;
const model = { id: "mock", uri: "/models/mock.gguf" };
afterAll(() => {
	server.stop(true);
});
runLLMContractTests("LlamaCppHostLLM", () => ({
	llm: new LlamaCppHostLLM({ baseUrl }),
	model,
	prompt: "contract prompt",
}));
async function codeOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof LLMError) return error.code;
		throw error;
	}
	throw new Error("expected an LLMError");
}
describe("LlamaCppHostLLM", () => {
	test("streams server tokens and forwards generate options", async () => {
		delayMs = 1;
		const llm = new LlamaCppHostLLM({ baseUrl });
		await llm.load(model);
		const texts: string[] = [];
		for await (const token of llm.generate("hello", {
			maxTokens: 4,
			temperature: 0,
			topP: 0.8,
			seed: 3,
			stop: ["END"],
			jsonSchema: { type: "object" },
		})) {
			texts.push(token.text);
		}
		expect(texts.slice(0, 2)).toEqual(["one", " two"]);
		expect(seen.at(-1)).toMatchObject({
			prompt: "hello",
			stream: true,
			n_predict: 4,
			temperature: 0,
			top_p: 0.8,
			seed: 3,
			stop: ["END"],
			json_schema: { type: "object" },
		});
		await llm.unload();
		delayMs = 20;
	});
	test("a server error response maps to its LLM error code", async () => {
		const llm = new LlamaCppHostLLM({ baseUrl });
		await llm.load(model);
		const iterator = llm.generate("explode")[Symbol.asyncIterator]();
		expect(await codeOf(iterator.next())).toBe("CONTEXT_OVERFLOW");
		await llm.unload();
	});
	test("a missing llama-server binary fails load with MODEL_LOAD_FAILED", async () => {
		const llm = new LlamaCppHostLLM({ serverBin: "/nonexistent/llama-server" });
		expect(await codeOf(llm.load(model))).toBe("MODEL_LOAD_FAILED");
	});
	test("a server that exits during startup fails load", async () => {
		const llm = new LlamaCppHostLLM({ serverBin: "/bin/false", startupTimeoutMs: 5000 });
		expect(await codeOf(llm.load(model))).toBe("MODEL_LOAD_FAILED");
	});
	test("unload stops a spawned server process", async () => {
		const dir = mkdtempSync(join(tmpdir(), "maf-server-"));
		const script = join(dir, "llama-server");
		const lines = [
			"#!/usr/bin/env bash",
			"port=0",
			"while [ $# -gt 0 ]; do",
			'  if [ "$1" = "--port" ]; then port="$2"; fi',
			"  shift",
			"done",
			"exec bun -e \"Bun.serve({ port: Number(process.argv[1]), hostname: '127.0.0.1', fetch: () => Response.json({ status: 'ok' }) })\" \"$port\"",
			"",
		];
		writeFileSync(script, lines.join("\n"), { mode: 0o755 });
		const llm = new LlamaCppHostLLM({ serverBin: script });
		await llm.load(model);
		const pid = llm.pid();
		expect(pid).toBeGreaterThan(0);
		expect(llm.isLoaded()).toBe(true);
		await llm.unload();
		expect(llm.isLoaded()).toBe(false);
		expect(() => process.kill(pid ?? 0, 0)).toThrow();
		rmSync(dir, { recursive: true, force: true });
	});
});
describe("mapServerError", () => {
	test.each([
		["spawn llama-server ENOENT", "MODEL_NOT_FOUND"],
		["llama_model_load: failed to allocate buffer: out of memory", "OUT_OF_MEMORY"],
		["the request exceeds the available context size", "CONTEXT_OVERFLOW"],
		["failed to load model", "MODEL_LOAD_FAILED"],
		["unexpected", "RUNTIME"],
	] as const)("%p becomes %s", (message, code) => {
		expect(mapServerError(new Error(message)).code).toBe(code);
	});
});
describe("model cache", () => {
	const dirs: string[] = [];
	const payload = "gguf-bytes";
	const digest = createHash("sha256").update(payload).digest("hex");
	const fileServer = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request) => {
			const missing = new URL(request.url).pathname === "/missing";
			return new Response(missing ? "no" : payload, { status: missing ? 404 : 200 });
		},
	});
	function spec(sha256 = digest, path = "/model.gguf"): ModelSpec {
		return {
			id: "test-model",
			file: "test-model.gguf",
			url: "http://127.0.0.1:" + fileServer.port + path,
			sha256,
			quantization: "Q4_K_M",
		};
	}
	function dir(): string {
		const created = mkdtempSync(join(tmpdir(), "maf-models-"));
		dirs.push(created);
		return created;
	}
	afterAll(() => {
		fileServer.stop(true);
		for (const d of dirs) rmSync(d, { recursive: true, force: true });
	});
	test("downloads, verifies sha256, and leaves no partial file", async () => {
		const cache = dir();
		const path = await downloadModel(spec(), cache);
		expect(await sha256File(path)).toBe(digest);
		expect(readdirSync(cache)).toEqual(["test-model.gguf"]);
	});
	test("a sha256 mismatch is a setup error and is not cached", async () => {
		const cache = dir();
		await expect(downloadModel(spec("0".repeat(64)), cache)).rejects.toBeInstanceOf(SetupError);
		expect(existsSync(join(cache, "test-model.gguf"))).toBe(false);
		expect(readdirSync(cache)).toEqual([]);
	});
	test("a cached file with the right sha256 is reused without a download", async () => {
		const cache = dir();
		writeFileSync(join(cache, "test-model.gguf"), payload);
		const path = await downloadModel(spec(digest, "/missing"), cache);
		expect(path).toBe(join(cache, "test-model.gguf"));
	});
	test("a cached file with the wrong sha256 is downloaded again", async () => {
		const cache = dir();
		writeFileSync(join(cache, "test-model.gguf"), "corrupt");
		const path = await downloadModel(spec(), cache);
		expect(await sha256File(path)).toBe(digest);
	});
	test("an HTTP error is a setup error", async () => {
		await expect(downloadModel(spec(digest, "/missing"), dir())).rejects.toBeInstanceOf(SetupError);
	});
	test("MAF_LLM_MODEL_PATH overrides the catalog", async () => {
		const cache = dir();
		const local = join(cache, "local.gguf");
		writeFileSync(local, payload);
		const resolved = await resolveModel("qwen2.5-0.5b-instruct-q4_k_m", { MAF_LLM_MODEL_PATH: local });
		expect(resolved).toMatchObject({ id: "local.gguf", path: local, sha256: digest });
		const absent = { MAF_LLM_MODEL_PATH: join(cache, "absent.gguf") };
		await expect(resolveModel("qwen2.5-0.5b-instruct-q4_k_m", absent)).rejects.toBeInstanceOf(SetupError);
	});
	test("an unknown model id is a setup error", async () => {
		await expect(resolveModel("nope", {})).rejects.toBeInstanceOf(SetupError);
	});
});
