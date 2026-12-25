const APP_VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})([-+][0-9A-Za-z.+-]*)?$/

export function isOlder(version: string, minimum: string): boolean {
  const have = APP_VERSION.exec(version)
  const need = APP_VERSION.exec(minimum)
  if (!have || !need) return false
  for (const part of [1, 2, 3]) {
    const difference = Number(have[part]) - Number(need[part])
    if (difference !== 0) return difference < 0
  }
  return false
}
