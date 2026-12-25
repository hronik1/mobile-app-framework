import { Pressable, StyleSheet, View } from "react-native"

import { Text } from "./Text"
import { useTheme } from "./ThemeProvider"
import { minTouchTarget } from "./touch"

type Props = {
  title: string
  subtitle?: string
  onPress?: () => void
  testID?: string
}

export function ListRow({ title, subtitle, onPress, testID }: Props) {
  const { spacing } = useTheme()
  const style = [
    styles.row,
    { minHeight: minTouchTarget(), paddingVertical: spacing.sm },
  ]
  const content = (
    <>
      <Text>{title}</Text>
      {subtitle ? (
        <Text color="muted-foreground" variant="caption">
          {subtitle}
        </Text>
      ) : null}
    </>
  )

  if (!onPress) {
    return (
      <View style={style} testID={testID}>
        {content}
      </View>
    )
  }
  return (
    <Pressable
      accessibilityLabel={[title, subtitle].filter(Boolean).join(", ")}
      accessibilityRole="button"
      onPress={onPress}
      style={style}
      testID={testID}
    >
      {content}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  row: { justifyContent: "center" },
})
