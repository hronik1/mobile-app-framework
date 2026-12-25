export type ModelRef = {
  id: string
  uri: string
  sha256?: string
}

export type GenerateOptions = {
  maxTokens?: number
  temperature?: number
  topP?: number
  seed?: number
  stop?: string[]
  grammar?: string
  jsonSchema?: object
  signal?: AbortSignal
  idleTimeoutMs?: number
}

export type Token = { text: string; index: number }

export type LLMErrorCode =
  | "MODEL_NOT_FOUND"
  | "MODEL_LOAD_FAILED"
  | "NOT_LOADED"
  | "OUT_OF_MEMORY"
  | "CONTEXT_OVERFLOW"
  | "ABORTED"
  | "BUSY"
  | "IDLE_TIMEOUT"
  | "RUNTIME"

export class LLMError extends Error {
  readonly code: LLMErrorCode
  override readonly cause?: unknown

  constructor(code: LLMErrorCode, message: string, cause?: unknown) {
    super(message, { cause })
    this.name = "LLMError"
    this.code = code
    this.cause = cause
  }
}

export interface LLM {
  load(model: ModelRef): Promise<void>
  generate(prompt: string, opts?: GenerateOptions): AsyncIterable<Token>
  unload(): Promise<void>
}

export const DEFAULT_MAX_TOKENS = 256
export const DEFAULT_IDLE_TIMEOUT_MS = 30000

export function validateGenerateOptions(opts: GenerateOptions = {}): void {
  if (opts.grammar !== undefined && opts.jsonSchema !== undefined) {
    throw new LLMError("RUNTIME", "Set grammar or jsonSchema, not both")
  }
  if (
    opts.maxTokens !== undefined &&
    (!Number.isInteger(opts.maxTokens) || opts.maxTokens <= 0)
  ) {
    throw new LLMError("RUNTIME", "maxTokens must be a positive integer")
  }
  if (
    opts.idleTimeoutMs !== undefined &&
    (!Number.isFinite(opts.idleTimeoutMs) || opts.idleTimeoutMs <= 0)
  ) {
    throw new LLMError("RUNTIME", "idleTimeoutMs must be a positive number")
  }
}
