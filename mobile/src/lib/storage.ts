import * as SecureStore from "expo-secure-store"
import { Platform } from "react-native"

export type KeyValueStorage = {
  read: () => Promise<string | null>
  write: (token: string) => Promise<void>
  clear: () => Promise<void>
}

function secureStorage(key: string): KeyValueStorage {
  return {
    read: () => SecureStore.getItemAsync(key),
    write: (value) => SecureStore.setItemAsync(key, value),
    clear: () => SecureStore.deleteItemAsync(key),
  }
}

function webStorage(key: string): KeyValueStorage {
  let memory: string | null = null
  return {
    read: async () => globalThis.localStorage?.getItem(key) ?? memory,
    write: async (value) => {
      memory = value
      globalThis.localStorage?.setItem(key, value)
    },
    clear: async () => {
      memory = null
      globalThis.localStorage?.removeItem(key)
    },
  }
}

function platformStorage(key: string): KeyValueStorage {
  const secure = secureStorage(key)
  const web = webStorage(key)
  const backend = () => (Platform.OS === "web" ? web : secure)
  return {
    read: () => backend().read(),
    write: (value) => backend().write(value),
    clear: () => backend().clear(),
  }
}

export const tokenStorage = platformStorage("access_token")
export const themeStorage = platformStorage("theme_preference")
