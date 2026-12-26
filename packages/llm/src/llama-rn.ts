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
} from "./types"

export type LlamaRnTokenData = {
  token: string
  content?: string
}

export type LlamaRnCompletionParams = {
  prompt: string
  n_predict?: number
  temperature?: number
  top_p?: number
  seed?: number
  stop?: string[]
  grammar?: string
  json_schema?: string
}

export type LlamaRnCompletionResult = {
  text?: string
  content?: string
  interrupted?: boolean
}

export interface LlamaRnContext {
  completion(
    params: LlamaRnCompletionParams,
    callback?: (data: LlamaRnTokenData) => void,
  ): Promise<LlamaRnCompletionResult>
  stopCompletion(): Promise<void>
  release(): Promise<void>
}

export interface LlamaRnBinding {
  initLlama(params: { model: string }): Promise<LlamaRnContext>
}

export type LlamaRnLLMOptions = {
  binding?: LlamaRnBinding
  defaultIdleTimeoutMs?: number
}

type Ending = "ABORTED" | "IDLE_TIMEOUT" | "UNLOADED"

type Deferred = { promise: Promise<void>; resolve: () => void }

function deferred(): Deferred {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  return String(error)
}

export function mapLlamaError(
  error: unknown,
  fallback: LLMErrorCode = "RUNTIME",
): LLMError {
  if (error instanceof LLMError) return error
  const message = messageOf(error)
  const lower = message.toLowerCase()
  if (
    lower.includes("not found") ||
    lower.includes("could not find") ||
    lower.includes("enoent") ||
    lower.includes("no such file")
  ) {
    return new LLMError("MODEL_NOT_FOUND", message, error)
  }
  if (lower.includes("out of memory") || /\boom\b/.test(lower)) {
    return new LLMError("OUT_OF_MEMORY", message, error)
  }
  if (
    lower.includes("context overflow") ||
    lower.includes("exceeds the available context") ||
    lower.includes("exceed context") ||
    lower.includes("context size") ||
    (lower.includes("context") && lower.includes("exceed"))
  ) {
    return new LLMError("CONTEXT_OVERFLOW", message, error)
  }
  if (
    fallback === "MODEL_LOAD_FAILED" ||
    lower.includes("failed to load") ||
    lower.includes("unable to load model")
  ) {
    return new LLMError("MODEL_LOAD_FAILED", message, error)
  }
  return new LLMError(fallback, message, error)
}

function modelPath(uri: string): string {
  return uri.startsWith("file://") ? uri.slice("file://".length) : uri
}

function isBinding(value: unknown): value is LlamaRnBinding {
  return (
    typeof value === "object" &&
    value !== null &&
    "initLlama" in value &&
    typeof value.initLlama === "function"
  )
}

async function loadDefaultBinding(): Promise<LlamaRnBinding> {
  try {
    const loaded: unknown = await import("llama.rn")
    if (isBinding(loaded)) return loaded
    throw new LLMError("MODEL_LOAD_FAILED", "llama.rn did not export initLlama")
  } catch (error) {
    if (error instanceof LLMError) throw error
    throw new LLMError(
      "MODEL_LOAD_FAILED",
      "llama.rn is not available in this build",
      error,
    )
  }
}

class Generation implements AsyncIterable<Token>, AsyncIterator<Token> {
  private started = false
  private startError: unknown
  private finished = false
  private returned = false
  private ending: Ending | null = null
  private wake: Deferred | null = null
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private reading = false
  private queue: string[] = []
  private emitted = 0
  private sourceDone = false
  private sourceError: unknown
  private claimed = false
  private nativeStarted = false
  private idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS

  constructor(
    private readonly owner: LlamaRnLLM,
    private readonly prompt: string,
    private readonly opts: GenerateOptions,
  ) {}

  [Symbol.asyncIterator](): AsyncIterator<Token> {
    return this
  }

  end(reason: Ending): void {
    if (this.finished) return
    this.ending = reason
    this.stopNative()
    this.wake?.resolve()
  }

  async next(): Promise<IteratorResult<Token>> {
    this.reading = true
    this.clearIdleTimer()
    try {
      if (this.returned && !this.started)
        return { done: true, value: undefined }
      if (!this.started) {
        this.started = true
        try {
          this.begin()
        } catch (error) {
          this.startError = error
          this.finished = true
          throw error
        }
        this.startNative()
      }
      if (this.startError !== undefined) throw this.startError
      if (this.finished) return { done: true, value: undefined }
      if (this.ending !== null) throw this.endingError()
      return await this.produce()
    } finally {
      this.reading = false
      if (!this.finished && this.ending === null && this.emitted > 0) {
        this.startIdleTimer()
      }
    }
  }

  async return(): Promise<IteratorResult<Token>> {
    this.returned = true
    this.stopNative()
    this.finish()
    this.wake?.resolve()
    return { done: true, value: undefined }
  }

  private begin(): void {
    validateGenerateOptions(this.opts)
    if (this.opts.signal?.aborted) {
      throw new LLMError("ABORTED", "Generation was aborted")
    }
    if (!this.owner.isLoaded()) {
      throw new LLMError("NOT_LOADED", "No model is loaded")
    }
    if (!this.owner.claim(this)) {
      throw new LLMError("BUSY", "Another generation is running")
    }
    this.claimed = true
    this.opts.signal?.addEventListener("abort", this.onAbort, { once: true })
    this.idleTimeoutMs = this.opts.idleTimeoutMs ?? this.owner.idleTimeoutMs()
  }

  private readonly onAbort = () => {
    this.end("ABORTED")
  }

  private startNative(): void {
    const context = this.owner.context()
    if (!context) {
      this.sourceError = new LLMError("NOT_LOADED", "No model is loaded")
      this.sourceDone = true
      return
    }
    const params: LlamaRnCompletionParams = {
      prompt: this.prompt,
      n_predict: this.opts.maxTokens ?? DEFAULT_MAX_TOKENS,
    }
    if (this.opts.temperature !== undefined)
      params.temperature = this.opts.temperature
    if (this.opts.topP !== undefined) params.top_p = this.opts.topP
    if (this.opts.seed !== undefined) params.seed = this.opts.seed
    if (this.opts.stop !== undefined) params.stop = this.opts.stop
    if (this.opts.grammar !== undefined) params.grammar = this.opts.grammar
    if (this.opts.jsonSchema !== undefined) {
      params.json_schema = JSON.stringify(this.opts.jsonSchema)
    }
    this.nativeStarted = true
    void context
      .completion(params, (data) => {
        const text = data.token.length > 0 ? data.token : (data.content ?? "")
        if (text.length === 0 || this.finished || this.returned) return
        this.queue.push(text)
        this.wake?.resolve()
      })
      .then(() => {
        this.sourceDone = true
        this.wake?.resolve()
      })
      .catch((error: unknown) => {
        this.sourceError = error
        this.sourceDone = true
        this.wake?.resolve()
      })
  }

  private stopNative(): void {
    if (!this.nativeStarted || !this.owner.owns(this)) return
    const context = this.owner.context()
    if (!context) return
    void context.stopCompletion().catch(() => undefined)
  }

  private async produce(): Promise<IteratorResult<Token>> {
    while (true) {
      if (this.returned) return { done: true, value: undefined }
      if (this.ending !== null) throw this.endingError()
      const text = this.queue.shift()
      if (text !== undefined) {
        if (this.emitted >= (this.opts.maxTokens ?? DEFAULT_MAX_TOKENS)) {
          this.finish()
          return { done: true, value: undefined }
        }
        return this.yield(text)
      }
      if (this.sourceError !== undefined) {
        const error = this.sourceError
        this.finish()
        throw mapLlamaError(error)
      }
      if (this.sourceDone) {
        this.finish()
        return { done: true, value: undefined }
      }
      await this.wait()
    }
  }

  private yield(text: string): IteratorResult<Token> {
    const token = { text, index: this.emitted }
    this.emitted += 1
    return { done: false, value: token }
  }

  private async wait(): Promise<void> {
    const wake = deferred()
    this.wake = wake
    try {
      await wake.promise
    } finally {
      if (this.wake === wake) this.wake = null
    }
  }

  private endingError(): LLMError {
    const reason = this.ending
    this.ending = null
    this.finish()
    if (reason === "IDLE_TIMEOUT") {
      return new LLMError(
        "IDLE_TIMEOUT",
        "No token was read before idleTimeoutMs",
      )
    }
    return new LLMError("ABORTED", "Generation was aborted")
  }

  private startIdleTimer(): void {
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.reading || this.finished) return
      this.ending = "IDLE_TIMEOUT"
      this.stopNative()
      this.releaseSlot()
    }, this.idleTimeoutMs)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  private releaseSlot(): void {
    this.clearIdleTimer()
    this.opts.signal?.removeEventListener("abort", this.onAbort)
    if (this.claimed) this.owner.release(this)
  }

  private finish(): void {
    if (this.finished) return
    this.finished = true
    this.wake?.resolve()
    this.releaseSlot()
  }
}

export class LlamaRnLLM implements LLM {
  private loaded: LlamaRnContext | null = null
  private active: Generation | null = null
  private binding: LlamaRnBinding | undefined

  constructor(private readonly options: LlamaRnLLMOptions = {}) {
    this.binding = options.binding
  }

  async load(model: ModelRef): Promise<void> {
    await this.unload()
    try {
      const binding = this.binding ?? (await loadDefaultBinding())
      this.binding = binding
      this.loaded = await binding.initLlama({ model: modelPath(model.uri) })
    } catch (error) {
      this.loaded = null
      throw mapLlamaError(error, "MODEL_LOAD_FAILED")
    }
  }

  generate(prompt: string, opts: GenerateOptions = {}): AsyncIterable<Token> {
    return new Generation(this, prompt, opts)
  }

  async unload(): Promise<void> {
    const active = this.active
    active?.end("UNLOADED")
    this.active = null
    const context = this.loaded
    this.loaded = null
    if (!context) return
    await context.stopCompletion().catch(() => undefined)
    await context.release().catch(() => undefined)
  }

  isLoaded(): boolean {
    return this.loaded !== null
  }

  context(): LlamaRnContext | null {
    return this.loaded
  }

  claim(generation: Generation): boolean {
    if (this.active !== null) return false
    this.active = generation
    return true
  }

  release(generation: Generation): void {
    if (this.active === generation) this.active = null
  }

  owns(generation: object): boolean {
    return this.active === generation
  }

  idleTimeoutMs(): number {
    return this.options.defaultIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  }
}
