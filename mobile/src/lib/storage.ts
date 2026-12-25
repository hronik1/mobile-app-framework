import * as SecureStore from "expo-secure-store"
import { Platform } from "react-native"

export type TokenStorage = {
  read: () => Promise<string | null>
  write: (token: string) => Promise<void>
  clear: () => Promise<void>
}

const KEY = "access_token"

const secureStorage: TokenStorage = {
  read: () => SecureStore.getItemAsync(KEY),
  write: (token) => SecureStore.setItemAsync(KEY, token),
  clear: () => SecureStore.deleteItemAsync(KEY),
}

let memory: string | null = null

const webStorage: TokenStorage = {
  read: async () => globalThis.localStorage?.getItem(KEY) ?? memory,
  write: async (token) => {
    memory = token
    globalThis.localStorage?.setItem(KEY, token)
  },
  clear: async () => {
    memory = null
    globalThis.localStorage?.removeItem(KEY)
  },
}

function backend(): TokenStorage {
  return Platform.OS === "web" ? webStorage : secureStorage
}

export const tokenStorage: TokenStorage = {
  read: () => backend().read(),
  write: (token) => backend().write(token),
  clear: () => backend().clear(),
}
