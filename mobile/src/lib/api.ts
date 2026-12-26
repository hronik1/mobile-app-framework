import Constants from "expo-constants"

import { attachTraceparent } from "../api/traceparent"
import { client } from "../client/client.gen"
import { tokenStorage } from "./storage"
import { upgradeGate } from "./upgrade"

export const apiUrl = process.env.EXPO_PUBLIC_API_URL ?? "http://localhost:8000"

export const appVersion = Constants.expoConfig?.version ?? "0.0.0"

async function detectUpgrade(response: Response): Promise<Response> {
  if (response.status === 426) {
    upgradeGate.require(await minimumVersion(response.clone()))
  }
  return response
}

async function minimumVersion(response: Response): Promise<string | null> {
  const body: unknown = await response.json().catch(() => null)
  if (
    typeof body === "object" &&
    body !== null &&
    "min_supported_app_version" in body &&
    typeof body.min_supported_app_version === "string"
  ) {
    return body.min_supported_app_version
  }
  return null
}

export function configureApi(): void {
  client.setConfig({
    baseUrl: apiUrl,
    auth: async () => (await tokenStorage.read()) ?? undefined,
    headers: { "X-App-Version": appVersion },
  })
  if (!client.interceptors.request.exists(attachTraceparent)) {
    client.interceptors.request.use(attachTraceparent)
  }
  if (!client.interceptors.response.exists(detectUpgrade)) {
    client.interceptors.response.use(detectUpgrade)
  }
}
