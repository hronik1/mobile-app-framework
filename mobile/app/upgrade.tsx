import { Text, View } from "react-native"

import { appVersion } from "../src/lib/api"
import { useUpgrade } from "../src/lib/meta"
import { layout, useColors } from "../src/ui/theme"

export default function UpgradeRequired() {
  const upgrade = useUpgrade()
  const colors = useColors()
  const text = { color: colors.foreground }

  return (
    <View style={layout.screen} testID="upgrade-screen">
      <Text accessibilityRole="header" style={[layout.title, text]}>
        Update required
      </Text>
      <Text style={text}>
        Version {appVersion} is no longer supported. Install the latest version
        to continue.
      </Text>
      {upgrade?.minimumVersion ? (
        <Text style={text} testID="minimum-version">
          Minimum version: {upgrade.minimumVersion}
        </Text>
      ) : null}
    </View>
  )
}
