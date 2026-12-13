import { randomBytes } from 'node:crypto'
import { z } from 'zod'

const Env = z.object({
  PORT: z.coerce.number().default(4000),
  /** Atlas connection string. Must be a replica set for transactions and change streams. */
  MONGODB_URI: z.string({ error: 'MONGODB_URI is missing. Copy .env.example to .env and fill it in.' }).min(1),
  /** Database name inside the cluster, so the API never writes to another app's database */
  MONGODB_DB: z.string().default('queueless'),
  WEB_ORIGIN: z.string().default('http://localhost:5173'),
  /** Seed the demo organisations when the database has none */
  SEED_IF_EMPTY: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  NODE_ENV: z.string().default('development'),
  /** HS256 key for access tokens, at least 32 characters */
  JWT_SECRET: z.string().min(32).optional(),
  /** Password for the seeded demo accounts */
  DEMO_PASSWORD: z.string().min(8).default('queueless-demo'),
  /** Google sign-in (AUTH-02). Leave both unset to hide the Google button. */
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  /** Must match an Authorized redirect URI in Google Cloud Console */
  GOOGLE_REDIRECT_URI: z.string().optional(),
})

const parsed = Env.safeParse(process.env)
if (!parsed.success) {
  console.error(`Invalid environment: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
  process.exit(1)
}
if (!parsed.data.JWT_SECRET && parsed.data.NODE_ENV !== 'development') {
  console.error('JWT_SECRET is required outside development')
  process.exit(1)
}

export const config = {
  ...parsed.data,
  // In development a random key is fine: access tokens last 15 min and the
  // web app silently refreshes them after a restart.
  JWT_SECRET: parsed.data.JWT_SECRET ?? randomBytes(32).toString('base64url'),
  // Through the Vite proxy, so cookies are set on the web app's origin
  GOOGLE_REDIRECT_URI: parsed.data.GOOGLE_REDIRECT_URI ?? `${parsed.data.WEB_ORIGIN}/api/auth/google/callback`,
}
export const googleEnabled = !!(config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET)
