/** Fails fast when required configuration is missing (implementation plan §3). */
export function databaseUrl(): string {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error('DATABASE_URL is not set. Copy apps/web/.env.example to apps/web/.env and run `pnpm db:up`.')
  }
  return url
}
