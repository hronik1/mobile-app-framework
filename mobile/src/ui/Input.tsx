import { StyleSheet, TextInput, type TextInputProps, View } from "react-native"

import { Text } from "./Text"
import { useTheme } from "./ThemeProvider"
import { minTouchTarget } from "./touch"

type Props = Omit<TextInputProps, "allowFontScaling" | "style"> & {
  label: string
  error?: string | null
}

export function Input({
  label,
  error,
  accessibilityLabel = label,
  ...props
}: Props) {
  const { colors, radius, spacing, typeScale } = useTheme()
  return (
    <View style={{ gap: spacing.xs }}>
      <Text variant="caption">{label}</Text>
      <TextInput
        {...props}
        accessibilityHint={error ?? undefined}
        accessibilityLabel={accessibilityLabel}
        allowFontScaling
        placeholderTextColor={colors["muted-foreground"]}
        style={[
          styles.input,
          {
            minHeight: minTouchTarget(),
            padding: spacing.md,
            borderRadius: radius.md,
            borderColor: colors[error ? "destructive" : "muted-foreground"],
            color: colors.foreground,
            fontSize: typeScale.body.fontSize,
          },
        ]}
      />
      {error ? (
        <Text accessibilityRole="alert" color="destructive" variant="caption">
          {error}
        </Text>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  input: { borderWidth: 1 },
})
