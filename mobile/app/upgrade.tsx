import { appVersion } from "../src/lib/api"
import { useUpgrade } from "../src/lib/meta"
import { Screen, Text } from "../src/ui"

export default function UpgradeRequired() {
  const upgrade = useUpgrade()

  return (
    <Screen testID="upgrade-screen">
      <Text variant="title">Update required</Text>
      <Text>
        Version {appVersion} is no longer supported. Install the latest version
        to continue.
      </Text>
      {upgrade?.minimumVersion ? (
        <Text testID="minimum-version">
          Minimum version: {upgrade.minimumVersion}
        </Text>
      ) : null}
    </Screen>
  )
}
