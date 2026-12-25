import Constants from "expo-constants"

import { client } from "../client/client.gen"
import { tokenStorage } from "./storage"

export const apiUrl = process.env.EXPO_PUBLIC_API_URL ?? "http://localhost:8000"

export const appVersion = Constants.expoConfig?.version ?? "0.0.0"

export function configureApi(): void {
  client.setConfig({
    baseUrl: apiUrl,
    auth: async () => (await tokenStorage.read()) ?? undefined,
    headers: { "X-App-Version": appVersion },
  })
}
