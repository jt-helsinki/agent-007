/** Owner password policy (shared by the setup validation and, for length, Better Auth). Offline checks only. */
export const MIN_PASSWORD_LENGTH = 15
export const MAX_PASSWORD_LENGTH = 128

// A small blocklist of very common passwords that are long enough to pass the length rule. Compared case-insensitively
// with spaces, dashes and underscores removed. This is a floor, not a substitute for a password manager.
const COMMON = [
  'passwordpassword', 'password1234567', 'password12345678', 'passw0rdpassw0rd', '123456789012345', '1234567890123456',
  '12345678901234567890', 'qwertyuiopasdfgh', 'qwertyqwertyqwerty', 'qwertyuiopasdfghjkl', 'iloveyouiloveyou', 'letmeinletmein',
  'welcomewelcome', 'administrator123', 'administratoradmin', 'adminadminadmin', 'abcdefghijklmnop', 'abcdefghijklmnopqrst',
  'correcthorsebatterystaple', 'trustno1trustno1', 'changemechangeme', 'changemechangeme1', 'marketplacemanager', 'marketplace12345',
]
const BLOCKED = new Set(COMMON.map((entry) => normalize(entry)))

function normalize(value: string) {
  return value.toLowerCase().replace(/[\s_-]+/g, '')
}

export type PasswordProblem = 'too_short' | 'too_long' | 'common' | 'same_as_email' | 'repeated_character'

/** Returns the first problem found, or null when the password is acceptable. */
export function passwordProblem(password: string, email: string): PasswordProblem | null {
  if (password.length < MIN_PASSWORD_LENGTH) return 'too_short'
  if (password.length > MAX_PASSWORD_LENGTH) return 'too_long'
  if (new Set(password).size === 1) return 'repeated_character'
  if (password.toLowerCase() === email.toLowerCase()) return 'same_as_email'
  if (BLOCKED.has(normalize(password))) return 'common'
  return null
}
