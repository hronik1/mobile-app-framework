import { Platform } from "react-native"

export function minTouchTarget(): number {
  return Platform.OS === "android" ? 48 : 44
}
