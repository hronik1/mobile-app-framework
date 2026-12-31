import { createServer } from "node:net";
import {
	DEFAULT_IDLE_TIMEOUT_MS,
	DEFAULT_MAX_TOKENS,
	type GenerateOptions,
	type LLM,
	LLMError,
	type LLMErrorCode,
	type ModelRef,
	type Token,
	validateGenerateOptions,
} from "../../../mobile/src/llm/types";
export type LlamaCppHostOptions = {
	baseUrl?: string;
	serverBin?: string;
	startupTimeoutMs?: number;
	defaultIdleTimeoutMs?: number;
	extraArgs?: string[];
};
type Ending = "ABORTED" | "IDLE_TIMEOUT" | "UNLOADED";
type Deferred = { promise: Promise<void>; resolve: () => void };
type StreamEvent = {
	content?: string;
	stop?: boolean;
	error?: { message?: string };
};
function deferred(): Deferred {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
function messageOf(error: unknown): string {
	if (error instanceof Error) return error.message;
	return typeof error === "string" ? error : String(error);
}
export function mapServerError(error: unknown, fallback: LLMErrorCode = "RUNTIME"): LLMError {
	if (error instanceof LLMError) return error;
	const message = messageOf(error);
	const lower = message.toLowerCase();
	if (lower.includes("enoent") || lower.includes("not found") || lower.includes("no such file")) {
		return new LLMError("MODEL_NOT_FOUND", message, error);
	}
	if (lower.includes("out of memory") || lower.includes("failed to allocate") || /\boom\b/.test(lower)) {
		return new LLMError("OUT_OF_MEMORY", message, error);
	}
	if (lower.includes("context size") || lower.includes("context shift") || (lower.includes("context") && lower.includes("exceed"))) {
		return new LLMError("CONTEXT_OVERFLOW", message, error);
	}
	if (fallback === "MODEL_LOAD_FAILED" || lower.includes("failed to load")) {
		return new LLMError("MODEL_LOAD_FAILED", message, error);
	}
	return new LLMError(fallback, message, error);
}
export function serverBinary(env: Record<string, string | undefined> = process.env): string {
	return env.LLAMA_SERVER_BIN ?? "llama-server";
}
export function findServerBinary(env: Record<string, string | undefined> = process.env): string | null {
	return Bun.which(serverBinary(env));
}
function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() => {
				if (typeof address === "object" && address !== null) resolve(address.port);
				else reject(new LLMError("MODEL_LOAD_FAILED", "probe server has no local address.port"));
			});
		});
	});
}
function requestBody(prompt: string, opts: GenerateOptions): Record<string, unknown> {
	const body: Record<string, unknown> = {
		prompt,
		stream: true,
		n_predict: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
		cache_prompt: true,
	};
	if (opts.temperature !== undefined) body.temperature = opts.temperature;
	if (opts.topP !== undefined) body.top_p = opts.topP;
	if (opts.seed !== undefined) body.seed = opts.seed;
	if (opts.stop !== undefined) body.stop = opts.stop;
	if (opts.grammar !== undefined) body.grammar = opts.grammar;
	if (opts.jsonSchema !== undefined) body.json_schema = opts.jsonSchema;
	return body;
}
class Generation implements AsyncIterable<Token>, AsyncIterator<Token> {
	private started = false;
	private startError: unknown;
	private finished = false;
	private returned = false;
	private ending: Ending | null = null;
	private wake: Deferred | null = null;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;
	private reading = false;
	private queue: string[] = [];
	private emitted = 0;
	private sourceDone = false;
	private sourceError: unknown;
	private claimed = false;
	private controller: AbortController | null = null;
	private idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
	firstTokenAt: number | undefined;
	startedAt = 0;
	predictedTokens = 0;
	constructor(
		private readonly owner: LlamaCppHostLLM,
		private readonly prompt: string,
		private readonly opts: GenerateOptions,
	) {}
	[Symbol.asyncIterator](): AsyncIterator<Token> {
		return this;
	}
	end(reason: Ending): void {
		if (this.finished) return;
		this.ending = reason;
		this.controller?.abort();
		this.wake?.resolve();
	}
	async next(): Promise<IteratorResult<Token>> {
		this.reading = true;
		this.clearIdleTimer();
		try {
			if (this.returned && !this.started) return { done: true, value: undefined };
			if (!this.started) {
				this.started = true;
				try {
					this.begin();
				} catch (error) {
					this.startError = error;
					this.finished = true;
					throw error;
				}
				this.startRequest();
			}
			if (this.startError !== undefined) throw this.startError;
			if (this.finished) return { done: true, value: undefined };
			if (this.ending !== null) throw this.endingError();
			return await this.produce();
		} finally {
			this.reading = false;
			if (!this.finished && this.ending === null && this.emitted > 0) this.startIdleTimer();
		}
	}
	async return(): Promise<IteratorResult<Token>> {
		this.returned = true;
		this.controller?.abort();
		this.finish();
		return { done: true, value: undefined };
	}
	private begin(): void {
		validateGenerateOptions(this.opts);
		if (this.opts.signal?.aborted) throw new LLMError("ABORTED", "Generation was aborted");
		if (!this.owner.isLoaded()) throw new LLMError("NOT_LOADED", "No model is loaded");
		if (!this.owner.claim(this)) throw new LLMError("BUSY", "Another generation is running");
		this.claimed = true;
		this.opts.signal?.addEventListener("abort", this.onAbort, { once: true });
		this.idleTimeoutMs = this.opts.idleTimeoutMs ?? this.owner.idleTimeoutMs();
	}
	private readonly onAbort = () => {
		this.end("ABORTED");
	};
	private startRequest(): void {
		const baseUrl = this.owner.baseUrl();
		if (baseUrl === null) {
			this.sourceError = new LLMError("NOT_LOADED", "No model is loaded");
			this.sourceDone = true;
			return;
		}
		const controller = new AbortController();
		this.controller = controller;
		this.startedAt = performance.now();
		void this.stream(baseUrl, controller.signal);
	}
	private async stream(baseUrl: string, signal: AbortSignal): Promise<void> {
		try {
			const response = await fetch(`${baseUrl}/completion`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(requestBody(this.prompt, this.opts)),
				signal,
			});
			if (!response.ok || response.body === null) {
				const text = await response.text();
				let message = text;
				try {
					const parsed = JSON.parse(text) as { error?: { message?: string } };
					message = parsed.error?.message ?? text;
				} catch {}
				throw new Error(`llama-server HTTP ${response.status}: ${message}`);
			}
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let newline = buffer.indexOf("\n");
				while (newline !== -1) {
					this.handleLine(buffer.slice(0, newline).trim());
					buffer = buffer.slice(newline + 1);
					newline = buffer.indexOf("\n");
				}
			}
			if (buffer.trim().length > 0) this.handleLine(buffer.trim());
		} catch (error) {
			if (!signal.aborted) this.sourceError = error;
		} finally {
			this.sourceDone = true;
			this.wake?.resolve();
		}
	}
	private handleLine(line: string): void {
		if (!line.startsWith("data:")) return;
		let event: StreamEvent;
		try {
			event = JSON.parse(line.slice(5).trim()) as StreamEvent;
		} catch {
			return;
		}
		if (event.error) {
			this.sourceError = new Error(event.error.message ?? "llama-server stream error");
			return;
		}
		if (event.stop) return;
		const text = event.content;
		if (text === undefined || text.length === 0 || this.finished || this.returned) return;
		this.predictedTokens += 1;
		this.firstTokenAt ??= performance.now();
		this.queue.push(text);
		this.wake?.resolve();
	}
	private async produce(): Promise<IteratorResult<Token>> {
		while (true) {
			if (this.returned) return { done: true, value: undefined };
			if (this.ending !== null) throw this.endingError();
			const text = this.queue.shift();
			if (text !== undefined) return this.yield(text);
			if (this.sourceError !== undefined) {
				const error = this.sourceError;
				this.finish();
				throw mapServerError(error);
			}
			if (this.sourceDone) {
				this.finish();
				return { done: true, value: undefined };
			}
			await this.wait();
		}
	}
	private yield(text: string): IteratorResult<Token> {
		const token = { text, index: this.emitted };
		this.emitted += 1;
		return { done: false, value: token };
	}
	private async wait(): Promise<void> {
		const wake = deferred();
		this.wake = wake;
		try {
			await wake.promise;
		} finally {
			if (this.wake === wake) this.wake = null;
		}
	}
	private endingError(): LLMError {
		const reason = this.ending;
		this.ending = null;
		this.finish();
		if (reason === "IDLE_TIMEOUT") {
			return new LLMError("IDLE_TIMEOUT", "No token was read before idleTimeoutMs");
		}
		return new LLMError("ABORTED", "Generation was aborted");
	}
	private startIdleTimer(): void {
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			if (this.reading || this.finished) return;
			this.ending = "IDLE_TIMEOUT";
			this.controller?.abort();
			this.releaseSlot();
		}, this.idleTimeoutMs);
	}
	private clearIdleTimer(): void {
		if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}
	private releaseSlot(): void {
		this.clearIdleTimer();
		this.opts.signal?.removeEventListener("abort", this.onAbort);
		if (this.claimed) this.owner.release(this);
	}
	private finish(): void {
		if (this.finished) return;
		this.finished = true;
		this.wake?.resolve();
		this.releaseSlot();
	}
}
export class LlamaCppHostLLM implements LLM {
	private url: string | null = null;
	private proc: Bun.Subprocess | null = null;
	private active: Generation | null = null;
	private modelPath: string | null = null;
	lastGeneration: Generation | null = null;
	constructor(private readonly options: LlamaCppHostOptions = {}) {
		if (options.baseUrl !== undefined) this.url = options.baseUrl.replace(/\/$/, "");
	}
	async load(model: ModelRef): Promise<void> {
		if (this.options.baseUrl !== undefined) {
			this.modelPath = model.uri;
			await this.waitHealthy();
			return;
		}
		await this.stopServer();
		const bin = findServerBinary(this.options.serverBin === undefined ? process.env : { LLAMA_SERVER_BIN: this.options.serverBin });
		if (bin === null) {
			throw new LLMError("MODEL_LOAD_FAILED", `${serverBinary()} not found on PATH`);
		}
		const port = await freePort();
		const proc = Bun.spawn([bin, "--model", model.uri, "--port", String(port), "--host", "127.0.0.1", ...(this.options.extraArgs ?? [])], {
			stdout: "ignore",
			stderr: "pipe",
		});
		this.proc = proc;
		this.url = `http://127.0.0.1:${port}`;
		this.modelPath = model.uri;
		try {
			await this.waitHealthy();
		} catch (error) {
			const stderr = proc.stderr instanceof ReadableStream ? await new Response(proc.stderr).text().catch(() => "") : "";
			await this.stopServer();
			throw mapServerError(new Error(`${messageOf(error)} ${stderr.slice(-2000)}`.trim()), "MODEL_LOAD_FAILED");
		}
	}
	generate(prompt: string, opts: GenerateOptions = {}): AsyncIterable<Token> {
		const generation = new Generation(this, prompt, opts);
		this.lastGeneration = generation;
		return generation;
	}
	async unload(): Promise<void> {
		this.active?.end("UNLOADED");
		this.active = null;
		if (this.options.baseUrl === undefined) {
			await this.stopServer();
			this.url = null;
		}
		this.modelPath = null;
	}
	pid(): number | undefined {
		return this.proc?.pid;
	}
	loadedModelPath(): string | null {
		return this.modelPath;
	}
	isLoaded(): boolean {
		return this.url !== null && this.modelPath !== null;
	}
	baseUrl(): string | null {
		return this.isLoaded() ? this.url : null;
	}
	claim(generation: Generation): boolean {
		if (this.active !== null) return false;
		this.active = generation;
		return true;
	}
	release(generation: Generation): void {
		if (this.active === generation) this.active = null;
	}
	idleTimeoutMs(): number {
		return this.options.defaultIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
	}
	private async waitHealthy(): Promise<void> {
		const deadline = Date.now() + (this.options.startupTimeoutMs ?? 120000);
		let last = "no response";
		while (Date.now() < deadline) {
			if (this.proc !== null && this.proc.exitCode !== null) {
				throw new Error(`llama-server exited with code ${this.proc.exitCode}`);
			}
			try {
				const response = await fetch(`${this.url}/health`);
				if (response.ok) return;
				last = `health HTTP ${response.status}`;
			} catch (error) {
				last = messageOf(error);
			}
			await Bun.sleep(100);
		}
		throw new Error(`llama-server was not healthy in time: ${last}`);
	}
	private async stopServer(): Promise<void> {
		const proc = this.proc;
		this.proc = null;
		if (proc === null) return;
		if (proc.exitCode === null) {
			proc.kill("SIGTERM");
			const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(5000).then(() => false)]);
			if (!exited) {
				proc.kill("SIGKILL");
				await proc.exited;
			}
		}
	}
}
