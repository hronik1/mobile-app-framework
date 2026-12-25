import {
  createContext,
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react"

import type { UserPublic } from "../client"
import { restoreSession, type SignInResult, signIn, signOut } from "./session"

export type Session =
  | { status: "restoring" }
  | { status: "signedOut" }
  | { status: "signedIn"; user: UserPublic }

type Auth = {
  session: Session
  login: (email: string, password: string) => Promise<SignInResult>
  logout: () => Promise<void>
}

const AuthContext = createContext<Auth | null>(null)

function sessionFor(user: UserPublic | null): Session {
  return user ? { status: "signedIn", user } : { status: "signedOut" }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session>({ status: "restoring" })

  useEffect(() => {
    restoreSession()
      .catch(() => null)
      .then((user) => setSession(sessionFor(user)))
  }, [])

  const login = useCallback(async (email: string, password: string) => {
    const result = await signIn(email, password)
    if (result.ok) setSession(sessionFor(result.user))
    return result
  }, [])

  const logout = useCallback(async () => {
    await signOut()
    setSession(sessionFor(null))
  }, [])

  const value = useMemo(
    () => ({ session, login, logout }),
    [session, login, logout],
  )

  return <AuthContext value={value}>{children}</AuthContext>
}

export function useAuth(): Auth {
  const auth = use(AuthContext)
  if (!auth) throw new Error("useAuth requires AuthProvider")
  return auth
}
