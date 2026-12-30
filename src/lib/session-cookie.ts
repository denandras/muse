import { createHmac, timingSafeEqual } from 'node:crypto'

// ── Signed session identity ──────────────────────────────────────────────────
// The `spotify_user_id` cookie is the whole session credential, and a Spotify
// user id is public (the app itself publishes it via /profile/<spotify_id>).
// The cookie therefore carries `<spotify_id>.<hmac_sha256(spotify_id)>` and is
// only trusted after the signature verifies. SESSION_SECRET is a server-only
// env var (never NEXT_PUBLIC_*). No secret → no identity (fail closed).
//
// Kept free of Next/Supabase imports so both the API auth layer (src/lib/auth.ts)
// and the proxy gate (src/proxy.ts) can verify the same cookie.

const SESSION_SECRET_ENV = 'SESSION_SECRET'
const SESSION_HMAC_CONTEXT = 'muse-session-v1:'

function sessionSecret(): string | null {
  const secret = process.env[SESSION_SECRET_ENV]
  return typeof secret === 'string' && secret.length > 0 ? secret : null
}

/** True when the server is configured to sign session identity cookies. */
export function isSessionSigningConfigured(): boolean {
  return sessionSecret() !== null
}

function sessionSignature(spotifyId: string): string | null {
  const secret = sessionSecret()
  if (!secret) return null
  return createHmac('sha256', secret)
    .update(SESSION_HMAC_CONTEXT + spotifyId)
    .digest('base64url')
}

/**
 * Signs a Spotify user id for storage in the `spotify_user_id` cookie:
 * `<id>.<hmac-sha256(id, SESSION_SECRET)>`. Returns null when SESSION_SECRET
 * is unset (callers must not set an unsigned cookie).
 */
export function signSessionUserId(spotifyId: string): string | null {
  if (!spotifyId) return null
  const sig = sessionSignature(spotifyId)
  if (!sig) return null
  return `${spotifyId}.${sig}`
}

/**
 * Verifies the `spotify_user_id` cookie value and returns the Spotify id it
 * vouches for, or null when the cookie is missing, malformed, unsigned, or
 * carries a bad signature (or when SESSION_SECRET is unset — fail closed).
 */
export function verifySessionUserId(cookieValue: string | undefined | null): string | null {
  if (!cookieValue) return null
  if (!sessionSecret()) return null
  const dot = cookieValue.lastIndexOf('.')
  if (dot <= 0 || dot === cookieValue.length - 1) return null
  const spotifyId = cookieValue.slice(0, dot)
  const presented = cookieValue.slice(dot + 1)
  const expected = sessionSignature(spotifyId)
  if (!expected) return null
  const a = Buffer.from(presented, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return null
  if (!timingSafeEqual(a, b)) return null
  return spotifyId
}
