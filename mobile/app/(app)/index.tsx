import { View } from "react-native"

import { appVersion } from "../../src/lib/api"
import { useAuth } from "../../src/lib/auth"
import { type Meta, useMeta } from "../../src/lib/meta"
import { Button, Screen, Text } from "../../src/ui"

export default function Home() {
  const { session, logout } = useAuth()
  const meta = useMeta()
  if (session.status !== "signedIn") return null

  return (
    <Screen>
      <Text variant="title">Home</Text>
      <Text testID="user-email">{session.user.email}</Text>
      <Text color="muted-foreground" testID="app-version">
        App version {appVersion}
      </Text>
      <ServerInfo meta={meta} />
      <Button onPress={logout} testID="sign-out-button" title="Sign out" />
    </Screen>
  )
}

function ServerInfo({ meta }: { meta: Meta }) {
  if (meta.status !== "ready") {
    return (
      <Text color="muted-foreground" testID="meta-status">
        {meta.status === "loading"
          ? "Loading server info"
          : "Server info unavailable"}
      </Text>
    )
  }
  return (
    <View testID="meta">
      <Text>API {meta.meta.api_version}</Text>
      <Text>Minimum app version {meta.meta.min_supported_app_version}</Text>
      {Object.entries(meta.meta.flags).map(([name, value]) => (
        <Text key={name} testID={`flag-${name}`}>
          {name}: {JSON.stringify(value)}
        </Text>
      ))}
    </View>
  )
}
