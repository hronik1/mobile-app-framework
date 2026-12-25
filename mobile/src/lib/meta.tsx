import {
  createContext,
  type ReactNode,
  use,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react"

import type { MetaPublic } from "../client"
import { useAuth } from "./auth"
import { fetchMeta } from "./meta-fetch"
import { type Upgrade, upgradeGate } from "./upgrade"

export type Meta =
  | { status: "loading" }
  | { status: "unavailable" }
  | { status: "ready"; meta: MetaPublic }

const MetaContext = createContext<Meta>({ status: "loading" })

export function MetaProvider({ children }: { children: ReactNode }) {
  const { session } = useAuth()
  const caller =
    session.status === "signedIn" ? session.user.id : session.status
  const [loaded, setLoaded] = useState<{ caller: string; meta: Meta }>()

  useEffect(() => {
    if (caller === "restoring") return
    let superseded = false
    fetchMeta()
      .catch(() => null)
      .then((meta) => {
        if (superseded) return
        setLoaded({
          caller,
          meta: meta ? { status: "ready", meta } : { status: "unavailable" },
        })
      })
    return () => {
      superseded = true
    }
  }, [caller])

  const value: Meta =
    loaded?.caller === caller ? loaded.meta : { status: "loading" }

  return <MetaContext value={value}>{children}</MetaContext>
}

export function useMeta(): Meta {
  return use(MetaContext)
}

export function useUpgrade(): Upgrade | null {
  return useSyncExternalStore(
    upgradeGate.subscribe,
    upgradeGate.get,
    upgradeGate.get,
  )
}
