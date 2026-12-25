import { mock } from "bun:test"

import app from "../app.json"

export const platform = { OS: "web" }
export const keychain = new Map<string, string>()

mock.module("react-native", () => ({ Platform: platform }))
mock.module("expo-constants", () => ({ default: { expoConfig: app.expo } }))
mock.module("expo-secure-store", () => ({
  getItemAsync: async (key: string) => keychain.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    keychain.set(key, value)
  },
  deleteItemAsync: async (key: string) => {
    keychain.delete(key)
  },
}))
