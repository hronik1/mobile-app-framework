import type { ReactNode } from "react"
import { ScrollView, StyleSheet } from "react-native"

import { useTheme } from "./ThemeProvider"

type Props = {
  children: ReactNode
  testID?: string
}

export function Screen({ children, testID }: Props) {
  const { colors, spacing } = useTheme()
  return (
    <ScrollView
      contentContainerStyle={[
        styles.content,
        { gap: spacing.md, padding: spacing.xl },
      ]}
      keyboardShouldPersistTaps="handled"
      style={{ backgroundColor: colors.background }}
      testID={testID}
    >
      {children}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: {
    flexGrow: 1,
    justifyContent: "center",
    width: "100%",
    maxWidth: 480,
    alignSelf: "center",
  },
})
