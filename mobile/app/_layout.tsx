import { Stack } from "expo-router"
import { StatusBar } from "expo-status-bar"
import { ActivityIndicator } from "react-native"

import { configureApi } from "../src/lib/api"
import { AuthProvider, useAuth } from "../src/lib/auth"
import { MetaProvider, useUpgrade } from "../src/lib/meta"
import { LLMProvider } from "../src/llm/provider"
import { Screen, ThemeProvider, useTheme } from "../src/ui"

configureApi()

export default function RootLayout() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <MetaProvider>
          <LLMProvider>
            <Routes />
          </LLMProvider>
        </MetaProvider>
      </AuthProvider>
    </ThemeProvider>
  )
}

function Routes() {
  const { session } = useAuth()
  const outdated = useUpgrade() !== null
  const { colors, scheme } = useTheme()

  if (session.status === "restoring" && !outdated) {
    return (
      <Screen>
        <ActivityIndicator
          accessibilityLabel="Loading"
          color={colors.primary}
        />
      </Screen>
    )
  }

  const signedIn = session.status === "signedIn"
  return (
    <>
      <StatusBar style={scheme === "dark" ? "light" : "dark"} />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background },
        }}
      >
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
    </>
  )
}
