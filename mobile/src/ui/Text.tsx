import { Text as NativeText, type TextProps } from "react-native"

import { useTheme } from "./ThemeProvider"
import type { ColorName, typeScale } from "./tokens.native"

type Props = Omit<TextProps, "allowFontScaling"> & {
  variant?: keyof typeof typeScale
  color?: ColorName
}

export function Text({
  variant = "body",
  color = "foreground",
  accessibilityRole,
  style,
  ...props
}: Props) {
  const theme = useTheme()
  return (
    <NativeText
      {...props}
      accessibilityRole={
        accessibilityRole ?? (variant === "title" ? "header" : undefined)
      }
      allowFontScaling
      style={[theme.typeScale[variant], { color: theme.colors[color] }, style]}
    />
  )
}
