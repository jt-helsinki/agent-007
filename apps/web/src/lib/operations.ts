// Display helpers of the Settings and operations screen (task OPS02). Pure.

/** "12 seconds", "5 minutes", "3 hours", "2 days": the age of something, rounded down to its natural unit. */
export function formatAgeSeconds(seconds: number): string {
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`
  if (seconds < 60) return plural(Math.max(0, Math.floor(seconds)), 'second')
  if (seconds < 3600) return plural(Math.floor(seconds / 60), 'minute')
  if (seconds < 86400) return plural(Math.floor(seconds / 3600), 'hour')
  return plural(Math.floor(seconds / 86400), 'day')
}

/** Sizes up to GB with one decimal from MB up. */
export function formatStorageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export const CHAT_ID_RE = /^-?\d{1,20}$/
