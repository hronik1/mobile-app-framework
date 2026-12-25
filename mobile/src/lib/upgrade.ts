export type Upgrade = { minimumVersion: string | null }

let current: Upgrade | null = null
const listeners = new Set<() => void>()

export const upgradeGate = {
  get: (): Upgrade | null => current,
  require(minimumVersion: string | null): void {
    const next = minimumVersion ?? current?.minimumVersion ?? null
    if (current && current.minimumVersion === next) return
    current = { minimumVersion: next }
    for (const listener of listeners) listener()
  },
  reset(): void {
    current = null
    for (const listener of listeners) listener()
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
}
