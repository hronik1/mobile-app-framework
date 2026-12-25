import type { ReactNode } from "react"
import { StyleSheet, View } from "react-native"

import { useTheme } from "./ThemeProvider"

type Props = {
  children: ReactNode
  testID?: string
}

export function Card({ children, testID }: Props) {
  const { colors, radius, spacing } = useTheme()
  return (
    <View
      style={[
        styles.card,
        {
          gap: spacing.sm,
          padding: spacing.lg,
          borderRadius: radius.lg,
          backgroundColor: colors.card,
          borderColor: colors.border,
        },
      ]}
      testID={testID}
    >
      {children}
    </View>
  )
}

const styles = StyleSheet.create({
  card: { borderWidth: 1 },
})
