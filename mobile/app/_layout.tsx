import { Stack } from "expo-router"
import { ActivityIndicator, View } from "react-native"

import { configureApi } from "../src/lib/api"
import { AuthProvider, useAuth } from "../src/lib/auth"
import { layout, useColors } from "../src/ui/theme"

configureApi()

export default function RootLayout() {
  return (
    <AuthProvider>
      <Routes />
    </AuthProvider>
  )
}

function Routes() {
  const { session } = useAuth()
  const colors = useColors()
  const background = { backgroundColor: colors.background }

  if (session.status === "restoring") {
    return (
      <View style={[layout.screen, background]}>
        <ActivityIndicator accessibilityLabel="Loading" />
      </View>
    )
  }

  const signedIn = session.status === "signedIn"
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: background }}>
      <Stack.Protected guard={signedIn}>
        <Stack.Screen name="(app)/index" />
      </Stack.Protected>
      <Stack.Protected guard={!signedIn}>
        <Stack.Screen name="login" />
      </Stack.Protected>
    </Stack>
  )
}
