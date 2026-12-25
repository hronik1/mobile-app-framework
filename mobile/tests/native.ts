import { mock } from "bun:test"

import app from "../app.json"

export const platform = { OS: "web" }
export const appearance: { scheme: "light" | "dark" } = { scheme: "light" }
export const announced: string[] = []
export const keychain = new Map<string, string>()

mock.module("react-native", () => ({
  Platform: platform,
  AccessibilityInfo: {
    announceForAccessibility: (message: string) => announced.push(message),
  },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: <T>(styles: T) => styles },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
  useColorScheme: () => appearance.scheme,
}))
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
