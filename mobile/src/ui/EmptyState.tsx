import { StyleSheet, View } from "react-native"

import { Button } from "./Button"
import { Text } from "./Text"
import { useTheme } from "./ThemeProvider"

type Props = {
  title: string
  message?: string
  action?: { title: string; onPress: () => void }
  testID?: string
}

export function EmptyState({ title, message, action, testID }: Props) {
  const { spacing } = useTheme()
  return (
    <View
      style={[styles.empty, { gap: spacing.sm, padding: spacing.lg }]}
      testID={testID}
    >
      <Text variant="label">{title}</Text>
      {message ? <Text color="muted-foreground">{message}</Text> : null}
      {action ? <Button {...action} variant="secondary" /> : null}
    </View>
  )
}

const styles = StyleSheet.create({
  empty: { alignItems: "center" },
})
