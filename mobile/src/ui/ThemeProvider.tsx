import {
  createContext,
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react"
import { useColorScheme } from "react-native"

import { themeStorage } from "../lib/storage"
import {
  type ColorName,
  type ColorScheme,
  colors,
  radius,
  spacing,
  typeScale,
} from "./tokens.native"

export const THEME_PREFERENCES = ["system", "light", "dark"] as const

export type ThemePreference = (typeof THEME_PREFERENCES)[number]

type Theme = {
  scheme: ColorScheme
  colors: Record<ColorName, string>
  spacing: typeof spacing
  radius: typeof radius
  typeScale: typeof typeScale
  preference: ThemePreference
  setPreference: (preference: ThemePreference) => void
}

const ThemeContext = createContext<Theme | null>(null)

function isPreference(value: string | null): value is ThemePreference {
  return THEME_PREFERENCES.some((preference) => preference === value)
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const system = useColorScheme()
  const [preference, setState] = useState<ThemePreference>("system")

  useEffect(() => {
    themeStorage
      .read()
      .then((stored) => {
        if (isPreference(stored)) setState(stored)
      })
      .catch(() => undefined)
  }, [])

  const setPreference = useCallback((next: ThemePreference) => {
    setState(next)
    themeStorage.write(next).catch(() => undefined)
  }, [])

  const systemScheme = system === "dark" ? "dark" : "light"
  const scheme = preference === "system" ? systemScheme : preference
  const theme = useMemo(
    () => ({
      scheme,
      colors: colors[scheme],
      spacing,
      radius,
      typeScale,
      preference,
      setPreference,
    }),
    [scheme, preference, setPreference],
  )

  return <ThemeContext value={theme}>{children}</ThemeContext>
}

export function useTheme(): Theme {
  const theme = use(ThemeContext)
  if (!theme) throw new Error("useTheme requires ThemeProvider")
  return theme
}
