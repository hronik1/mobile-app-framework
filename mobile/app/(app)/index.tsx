import { AssistantCard } from "../../src/components/AssistantCard"
import { ItemsCard } from "../../src/components/ItemsCard"
import { appVersion } from "../../src/lib/api"
import { useAuth } from "../../src/lib/auth"
import { type Meta, useMeta } from "../../src/lib/meta"
import {
  Button,
  Card,
  EmptyState,
  ListRow,
  Screen,
  Text,
  THEME_PREFERENCES,
  useTheme,
} from "../../src/ui"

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
      <Appearance />
      <ItemsCard />
      <AssistantCard />
      <Button onPress={logout} testID="sign-out-button" title="Sign out" />
    </Screen>
  )
}

function Appearance() {
  const { preference, setPreference } = useTheme()
  const next =
    THEME_PREFERENCES[
      (THEME_PREFERENCES.indexOf(preference) + 1) % THEME_PREFERENCES.length
    ] ?? "system"
  return (
    <ListRow
      onPress={() => setPreference(next)}
      subtitle={preference}
      testID="appearance-row"
      title="Appearance"
    />
  )
}

function ServerInfo({ meta }: { meta: Meta }) {
  if (meta.status !== "ready") {
    return (
      <EmptyState
        testID="meta-status"
        title={
          meta.status === "loading"
            ? "Loading server info"
            : "Server info unavailable"
        }
      />
    )
  }
  return (
    <Card testID="meta">
      <Text>API {meta.meta.api_version}</Text>
      <Text>Minimum app version {meta.meta.min_supported_app_version}</Text>
      {Object.entries(meta.meta.flags).map(([name, value]) => (
        <Text key={name} testID={`flag-${name}`}>
          {name}: {JSON.stringify(value)}
        </Text>
      ))}
    </Card>
  )
}
