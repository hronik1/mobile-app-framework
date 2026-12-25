import { useEffect } from "react"
import { AccessibilityInfo, Platform, View } from "react-native"

import { Button } from "./Button"
import { Text } from "./Text"
import { useTheme } from "./ThemeProvider"

type Props = {
  message: string
  onDismiss: () => void
  testID?: string
}

export function Toast({ message, onDismiss, testID }: Props) {
  const { colors, radius, spacing } = useTheme()

  useEffect(() => {
    if (Platform.OS === "ios") {
      AccessibilityInfo.announceForAccessibility(message)
    }
  }, [message])

  return (
    <View
      accessibilityLiveRegion="polite"
      accessibilityRole="alert"
      style={{
        gap: spacing.sm,
        padding: spacing.md,
        borderRadius: radius.md,
        backgroundColor: colors.muted,
      }}
      testID={testID}
    >
      <Text>{message}</Text>
      <Button onPress={onDismiss} title="Dismiss" variant="secondary" />
    </View>
  )
}
