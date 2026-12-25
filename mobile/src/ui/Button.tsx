import { Pressable, Text } from "react-native"

import { layout, useColors } from "./theme"

type Props = {
  label: string
  onPress: () => void
  testID: string
  disabled?: boolean
}

export function Button({ label, onPress, testID, disabled = false }: Props) {
  const colors = useColors()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      style={[
        layout.button,
        { backgroundColor: colors.primary, opacity: disabled ? 0.6 : 1 },
      ]}
    >
      <Text style={[layout.buttonLabel, { color: colors.onPrimary }]}>
        {label}
      </Text>
    </Pressable>
  )
}
