import { Text, View } from "react-native"

import { appVersion } from "../../src/lib/api"
import { useAuth } from "../../src/lib/auth"
import { type Meta, useMeta } from "../../src/lib/meta"
import { Button } from "../../src/ui/Button"
import { layout, useColors } from "../../src/ui/theme"

export default function Home() {
  const { session, logout } = useAuth()
  const meta = useMeta()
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
      <Text style={text} testID="app-version">
        App version {appVersion}
      </Text>
      <ServerInfo meta={meta} />
      <Button label="Sign out" onPress={logout} testID="sign-out-button" />
    </View>
  )
}

function ServerInfo({ meta }: { meta: Meta }) {
  const colors = useColors()
  const text = { color: colors.foreground }
  if (meta.status !== "ready") {
    return (
      <Text style={text} testID="meta-status">
        {meta.status === "loading"
          ? "Loading server info"
          : "Server info unavailable"}
      </Text>
    )
  }
  return (
    <View testID="meta">
      <Text style={text}>API {meta.meta.api_version}</Text>
      <Text style={text}>
        Minimum app version {meta.meta.min_supported_app_version}
      </Text>
      {Object.entries(meta.meta.flags).map(([name, value]) => (
        <Text key={name} style={text} testID={`flag-${name}`}>
          {name}: {JSON.stringify(value)}
        </Text>
      ))}
    </View>
  )
}
