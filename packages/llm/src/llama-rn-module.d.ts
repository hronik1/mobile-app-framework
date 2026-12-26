declare module "llama.rn" {
  export function initLlama(params: { model: string }): Promise<{
    completion(
      params: {
        prompt: string
        n_predict?: number
        temperature?: number
        top_p?: number
        seed?: number
        stop?: string[]
        grammar?: string
        json_schema?: string
      },
      callback?: (data: { token: string; content?: string }) => void,
    ): Promise<unknown>
    stopCompletion(): Promise<void>
    release(): Promise<void>
  }>
}
