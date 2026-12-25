import { LoginService, type UserPublic, UsersService } from "../client"
import { tokenStorage } from "./storage"

export type SignInResult =
  | { ok: true; user: UserPublic }
  | { ok: false; message: string }

const REJECTED_TOKEN_STATUSES = new Set([400, 401, 403, 404])
const UNREACHABLE = "Cannot reach the server. Try again."

export async function restoreSession(): Promise<UserPublic | null> {
  if (!(await tokenStorage.read())) return null
  const { data, response } = await UsersService.readUserMe({
    throwOnError: false,
  })
  if (data) return data
  if (response && REJECTED_TOKEN_STATUSES.has(response.status)) {
    await tokenStorage.clear()
  }
  return null
}

export async function signIn(
  email: string,
  password: string,
): Promise<SignInResult> {
  const login = await LoginService.loginAccessToken({
    body: { username: email, password },
    throwOnError: false,
  })
  if (!login.data) {
    return { ok: false, message: errorMessage(login.error, login.response) }
  }
  await tokenStorage.write(login.data.access_token)
  const me = await UsersService.readUserMe({ throwOnError: false })
  if (!me.data) {
    await tokenStorage.clear()
    return { ok: false, message: errorMessage(me.error, me.response) }
  }
  return { ok: true, user: me.data }
}

export function signOut(): Promise<void> {
  return tokenStorage.clear()
}

function errorMessage(error: unknown, response: Response | undefined): string {
  if (!response) return UNREACHABLE
  if (
    typeof error === "object" &&
    error !== null &&
    "detail" in error &&
    typeof error.detail === "string"
  ) {
    return error.detail
  }
  return "Sign in failed. Try again."
}
