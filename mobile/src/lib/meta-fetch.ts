import { type MetaPublic, MetaService } from "../client"
import { appVersion } from "./api"
import { upgradeGate } from "./upgrade"
import { isOlder } from "./version"

export async function fetchMeta(): Promise<MetaPublic | null> {
  const { data } = await MetaService.readMeta({ throwOnError: false })
  if (!data) return null
  if (isOlder(appVersion, data.min_supported_app_version)) {
    upgradeGate.require(data.min_supported_app_version)
  }
  return data
}
