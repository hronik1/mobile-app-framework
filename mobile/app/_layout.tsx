import { Stack } from "expo-router"
import { ActivityIndicator, View } from "react-native"

import { configureApi } from "../src/lib/api"
import { AuthProvider, useAuth } from "../src/lib/auth"
import { MetaProvider, useUpgrade } from "../src/lib/meta"
import { layout, useColors } from "../src/ui/theme"

configureApi()

export default function RootLayout() {
  return (
    <AuthProvider>
      <MetaProvider>
        <Routes />
      </MetaProvider>
    </AuthProvider>
  )
}

function Routes() {
  const { session } = useAuth()
  const outdated = useUpgrade() !== null
  const colors = useColors()
  const background = { backgroundColor: colors.background }

  if (session.status === "restoring" && !outdated) {
    return (
      <View style={[layout.screen, background]}>
        <ActivityIndicator accessibilityLabel="Loading" />
      </View>
    )
  }

  const signedIn = session.status === "signedIn"
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: background }}>
      <Stack.Protected guard={outdated}>
        <Stack.Screen name="upgrade" />
      </Stack.Protected>
      <Stack.Protected guard={!outdated && signedIn}>
        <Stack.Screen name="(app)/index" />
      </Stack.Protected>
      <Stack.Protected guard={!outdated && !signedIn}>
        <Stack.Screen name="login" />
      </Stack.Protected>
    </Stack>
  )
}
