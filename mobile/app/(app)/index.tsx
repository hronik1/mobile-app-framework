import { Text, View } from "react-native"

import { useAuth } from "../../src/lib/auth"
import { Button } from "../../src/ui/Button"
import { layout, useColors } from "../../src/ui/theme"

export default function Home() {
  const { session, logout } = useAuth()
  const colors = useColors()
  if (session.status !== "signedIn") return null

  const text = { color: colors.foreground }
  return (
    <View style={layout.screen}>
      <Text accessibilityRole="header" style={[layout.title, text]}>
        Home
      </Text>
      <Text style={text} testID="user-email">
        {session.user.email}
      </Text>
      <Button label="Sign out" onPress={logout} testID="sign-out-button" />
    </View>
  )
}
