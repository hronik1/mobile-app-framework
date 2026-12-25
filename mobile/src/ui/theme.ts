import { StyleSheet, useColorScheme } from "react-native"

const light = {
  background: "#ffffff",
  foreground: "#171717",
  primary: "#00766c",
  onPrimary: "#ffffff",
  border: "#8a8a8a",
  destructive: "#b42318",
}

const dark: typeof light = {
  background: "#171717",
  foreground: "#fafafa",
  primary: "#2dd4bf",
  onPrimary: "#042f2e",
  border: "#8a8a8a",
  destructive: "#ff8a80",
}

export function useColors(): typeof light {
  return useColorScheme() === "dark" ? dark : light
}

export const layout = StyleSheet.create({
  screen: {
    flex: 1,
    justifyContent: "center",
    gap: 12,
    padding: 24,
    width: "100%",
    maxWidth: 480,
    alignSelf: "center",
  },
  title: { fontSize: 24, fontWeight: "600" },
  input: { minHeight: 48, borderWidth: 1, borderRadius: 8, padding: 12 },
  button: {
    minHeight: 48,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonLabel: { fontSize: 16, fontWeight: "600" },
})
