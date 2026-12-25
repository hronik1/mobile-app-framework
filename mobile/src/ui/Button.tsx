import { Pressable, StyleSheet } from "react-native"

import { Text } from "./Text"
import { useTheme } from "./ThemeProvider"
import { minTouchTarget } from "./touch"

type Props = {
  title: string
  onPress: () => void
  testID?: string
  disabled?: boolean
  variant?: "primary" | "secondary"
  accessibilityLabel?: string
}

export function Button({
  title,
  onPress,
  testID,
  disabled = false,
  variant = "primary",
  accessibilityLabel = title,
}: Props) {
  const { colors, radius, spacing } = useTheme()
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.button,
        {
          minHeight: minTouchTarget(),
          minWidth: minTouchTarget(),
          paddingHorizontal: spacing.lg,
          paddingVertical: spacing.sm,
          borderRadius: radius.md,
          backgroundColor: colors[variant],
          opacity: disabled ? 0.5 : 1,
        },
      ]}
      testID={testID}
    >
      <Text color={`${variant}-foreground`} variant="label">
        {title}
      </Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  button: { alignItems: "center", justifyContent: "center" },
})
