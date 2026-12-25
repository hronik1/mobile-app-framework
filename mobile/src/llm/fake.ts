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

export type FakeResponse = { match: string | RegExp; tokens: string[] }

export type FakeGenerateError = {
  code: LLMErrorCode
  afterTokens?: number
  match?: string | RegExp
}

export type FakeLLMOptions = {
  responses?: FakeResponse[]
  defaultTokens?: string[]
  tokenDelayMs?: number
  defaultIdleTimeoutMs?: number
  loadError?: LLMErrorCode
  generateError?: FakeGenerateError
}

type Ending = "ABORTED" | "IDLE_TIMEOUT" | "UNLOADED"

type Deferred = {
  promise: Promise<void>
  resolve: () => void
}

function deferred(): Deferred {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function matches(match: string | RegExp, prompt: string): boolean {
  if (typeof match === "string") return prompt.includes(match)
  match.lastIndex = 0
  return match.test(prompt)
}

function longestStopPrefix(text: string, stops: string[]): number {
  let longest = 0
  for (const stop of stops) {
    for (
      let length = Math.min(stop.length - 1, text.length);
      length > longest;
      length--
    ) {
      if (text.endsWith(stop.slice(0, length))) {
        longest = length
        break
      }
    }
  }
  return longest
}

function earliestStop(text: string, stops: string[]): number {
  let at = -1
  for (const stop of stops) {
    const found = text.indexOf(stop)
    if (found !== -1 && (at === -1 || found < at)) at = found
  }
  return at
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
  private pending = ""
  private emitted = 0
  private index = 0
  private tokens: string[] = []
  private limit = DEFAULT_MAX_TOKENS
  private stops: string[] = []
  private idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS
  private injected: FakeGenerateError | undefined

  constructor(
    private readonly owner: FakeLLM,
    private readonly prompt: string,
    private readonly opts: GenerateOptions,
  ) {}

  [Symbol.asyncIterator](): AsyncIterator<Token> {
    return this
  }

  end(reason: Ending): void {
    if (this.finished) return
    this.ending = reason
    this.wake?.resolve()
  }

  async next(): Promise<IteratorResult<Token>> {
    this.reading = true
    this.clearIdleTimer()
    try {
      if (!this.started) {
        this.started = true
        try {
          this.begin()
        } catch (error) {
          this.startError = error
          this.finished = true
          throw error
        }
      }
      if (this.startError !== undefined) throw this.startError
      if (this.finished) {
        if (this.ending === "IDLE_TIMEOUT") {
          this.ending = null
          throw new LLMError(
            "IDLE_TIMEOUT",
            "No token was read before idleTimeoutMs",
          )
        }
        return { done: true, value: undefined }
      }
      if (this.ending !== null) throw this.endingError()
      return await this.produce()
    } finally {
      this.reading = false
      if (!this.finished && this.ending === null && this.emitted > 0)
        this.startIdleTimer()
    }
  }

  async return(): Promise<IteratorResult<Token>> {
    this.returned = true
    this.finish()
    return { done: true, value: undefined }
  }

  private begin(): void {
    validateGenerateOptions(this.opts)
    if (this.opts.signal?.aborted)
      throw new LLMError("ABORTED", "Generation was aborted")
    if (!this.owner.isLoaded())
      throw new LLMError("NOT_LOADED", "No model is loaded")
    if (!this.owner.claim(this))
      throw new LLMError("BUSY", "Another generation is running")
    this.opts.signal?.addEventListener("abort", this.onAbort, { once: true })
    this.tokens = this.owner.tokensFor(this.prompt)
    this.limit = this.opts.maxTokens ?? DEFAULT_MAX_TOKENS
    this.stops = (this.opts.stop ?? []).filter((stop) => stop.length > 0)
    this.idleTimeoutMs = this.opts.idleTimeoutMs ?? this.owner.idleTimeoutMs()
    const injected = this.owner.injectedError()
    if (
      injected &&
      (injected.match === undefined || matches(injected.match, this.prompt))
    ) {
      this.injected = injected
    }
  }

  private readonly onAbort = () => {
    this.end("ABORTED")
  }

  private async produce(): Promise<IteratorResult<Token>> {
    while (true) {
      if (this.injected && this.emitted >= (this.injected.afterTokens ?? 0)) {
        const code = this.injected.code
        this.finish()
        throw new LLMError(code, `Injected ${code}`)
      }
      if (this.index >= this.tokens.length || this.emitted >= this.limit) {
        const tail = this.pending
        this.pending = ""
        if (tail.length > 0 && this.emitted < this.limit)
          return this.yield(tail)
        this.finish()
        return { done: true, value: undefined }
      }
      await this.delay()
      if (this.returned) return { done: true, value: undefined }
      if (this.ending !== null) throw this.endingError()
      this.pending += this.tokens[this.index] ?? ""
      this.index += 1
      const stopAt = earliestStop(this.pending, this.stops)
      if (stopAt !== -1) {
        const head = this.pending.slice(0, stopAt)
        this.pending = ""
        if (head.length > 0) return this.yield(head)
        this.finish()
        return { done: true, value: undefined }
      }
      const held = longestStopPrefix(this.pending, this.stops)
      const ready = this.pending.slice(0, this.pending.length - held)
      this.pending = this.pending.slice(this.pending.length - held)
      if (ready.length > 0) return this.yield(ready)
    }
  }

  private yield(text: string): IteratorResult<Token> {
    const token = { text, index: this.emitted }
    this.emitted += 1
    return { done: false, value: token }
  }

  private async delay(): Promise<void> {
    const ms = this.owner.tokenDelayMs()
    if (ms <= 0) return
    const wake = deferred()
    this.wake = wake
    const timer = setTimeout(wake.resolve, ms)
    try {
      await wake.promise
    } finally {
      clearTimeout(timer)
      this.wake = null
    }
  }

  private endingError(): LLMError {
    const reason = this.ending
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
      this.release()
    }, this.idleTimeoutMs)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  private release(): void {
    this.clearIdleTimer()
    this.opts.signal?.removeEventListener("abort", this.onAbort)
    this.owner.release(this)
  }

  private finish(): void {
    if (this.finished) return
    this.finished = true
    this.release()
  }
}

export class FakeLLM implements LLM {
  private loaded = false
  private active: Generation | null = null

  constructor(private readonly options: FakeLLMOptions = {}) {}

  async load(_model: ModelRef): Promise<void> {
    if (this.options.loadError) {
      throw new LLMError(
        this.options.loadError,
        `Injected ${this.options.loadError}`,
      )
    }
    this.loaded = true
  }

  generate(prompt: string, opts: GenerateOptions = {}): AsyncIterable<Token> {
    return new Generation(this, prompt, opts)
  }

  async unload(): Promise<void> {
    this.active?.end("UNLOADED")
    this.active = null
    this.loaded = false
  }

  isLoaded(): boolean {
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

  tokensFor(prompt: string): string[] {
    const hit = this.options.responses?.find((response) =>
      matches(response.match, prompt),
    )
    return (
      hit?.tokens ??
      this.options.defaultTokens ?? ["Hello", " from", " FakeLLM", "."]
    )
  }

  tokenDelayMs(): number {
    return this.options.tokenDelayMs ?? 0
  }

  idleTimeoutMs(): number {
    return this.options.defaultIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  }

  injectedError(): FakeGenerateError | undefined {
    return this.options.generateError
  }
}
