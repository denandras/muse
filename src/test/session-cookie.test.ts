// @vitest-environment node
/**
 * Unit tests for the signed session identity cookie (src/lib/auth.ts).
 *
 * The `spotify_user_id` cookie is the whole session credential; it must carry
 * `<spotify_id>.<hmac-sha256(spotify_id, SESSION_SECRET)>` and an unsigned,
 * forged, tampered or secret-less cookie must resolve to "not logged in".
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const maybeSingle = vi.fn()

vi.mock('@/lib/supabase-server', () => {
  const from = () => ({
    select: () => ({
      eq: () => ({ maybeSingle }),
    }),
    upsert: () => ({
      select: () => ({ single: async () => ({ data: null }) }),
    }),
  })
  return { supabaseServer: { from } }
})

const ORIGINAL_SECRET = process.env.SESSION_SECRET

async function loadAuth() {
  vi.resetModules()
  return import('@/lib/auth')
}

const USER_ROW = {
  id: 'uuid-1',
  spotify_id: 'alice',
  display_name: 'Alice',
  email: null,
  avatar_url: null,
  spotify_product: null,
  profile_public: false,
}

function reqWithCookie(cookie?: string): NextRequest {
  const headers = new Headers()
  if (cookie) headers.set('cookie', `spotify_user_id=${cookie}`)
  return new NextRequest('http://localhost/api/albums', { headers })
}

beforeEach(() => {
  process.env.SESSION_SECRET = 'test-session-secret-not-a-real-one'
  maybeSingle.mockReset()
  maybeSingle.mockResolvedValue({ data: USER_ROW })
})

afterEach(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.SESSION_SECRET
  else process.env.SESSION_SECRET = ORIGINAL_SECRET
})

describe('signSessionUserId / verifySessionUserId', () => {
  it('round-trips a signed id', async () => {
    const { signSessionUserId, verifySessionUserId } = await loadAuth()
    const signed = signSessionUserId('alice')
    expect(signed).toBeTruthy()
    expect(signed!.startsWith('alice.')).toBe(true)
    expect(signed).not.toBe('alice')
    expect(verifySessionUserId(signed)).toBe('alice')
  })

  it('rejects an unsigned (bare) spotify id', async () => {
    const { verifySessionUserId } = await loadAuth()
    expect(verifySessionUserId('alice')).toBeNull()
    expect(verifySessionUserId('')).toBeNull()
    expect(verifySessionUserId(undefined)).toBeNull()
  })

  it('rejects a tampered signature, a swapped id, and garbage', async () => {
    const { signSessionUserId, verifySessionUserId } = await loadAuth()
    const signed = signSessionUserId('alice')!
    const [, sig] = signed.split('.')
    // forged signature
    expect(verifySessionUserId(`alice.${sig.slice(0, -1)}${sig.at(-1) === 'A' ? 'B' : 'A'}`)).toBeNull()
    // signature valid for alice but id swapped to bob
    expect(verifySessionUserId(`bob.${sig}`)).toBeNull()
    // other malformed values
    expect(verifySessionUserId('alice.')).toBeNull()
    expect(verifySessionUserId('.sig')).toBeNull()
    expect(verifySessionUserId('alice.sig.extra')).toBeNull()
  })

  it('rejects a signature made with a different secret', async () => {
    process.env.SESSION_SECRET = 'secret-one'
    const { signSessionUserId, verifySessionUserId } = await loadAuth()
    const signedUnderOldSecret = signSessionUserId('alice')!
    expect(verifySessionUserId(signedUnderOldSecret)).toBe('alice')
    process.env.SESSION_SECRET = 'secret-two'
    expect(verifySessionUserId(signedUnderOldSecret)).toBeNull()
  })
})

describe('fail closed when SESSION_SECRET is unset', () => {
  it('never signs and never verifies without a secret', async () => {
    delete process.env.SESSION_SECRET
    const { signSessionUserId, verifySessionUserId, isSessionSigningConfigured } = await loadAuth()
    expect(isSessionSigningConfigured()).toBe(false)
    expect(signSessionUserId('alice')).toBeNull()
    // even a cookie that was validly signed earlier is rejected
    expect(verifySessionUserId('alice.anything')).toBeNull()
  })

  it('sessionSigningUnavailable returns 503 when unset and null when set', async () => {
    delete process.env.SESSION_SECRET
    const auth = await loadAuth()
    const res = auth.sessionSigningUnavailable()
    expect(res).not.toBeNull()
    expect(res!.status).toBe(503)

    process.env.SESSION_SECRET = 'now-configured'
    expect(auth.sessionSigningUnavailable()).toBeNull()
  })
})

describe('getCurrentUser identity check', () => {
  it('returns null for an unsigned spotify_user_id cookie (the S-30 hole)', async () => {
    const { getCurrentUser } = await loadAuth()
    const result = await getCurrentUser(reqWithCookie('alice'))
    expect(result).toBeNull()
  })

  it('returns null for a forged signature', async () => {
    const { getCurrentUser, signSessionUserId } = await loadAuth()
    const good = signSessionUserId('alice')!
    const forged = good.slice(0, -1) + (good.at(-1) === 'A' ? 'B' : 'A')
    const result = await getCurrentUser(reqWithCookie(forged))
    expect(result).toBeNull()
  })

  it('returns the user for a correctly signed cookie', async () => {
    const { getCurrentUser, signSessionUserId } = await loadAuth()
    const result = await getCurrentUser(reqWithCookie(signSessionUserId('alice')!))
    expect(result).not.toBeNull()
    expect(result!.user.spotify_id).toBe('alice')
  })

  it('returns null when SESSION_SECRET is missing even with a cookie', async () => {
    const { getCurrentUser, signSessionUserId } = await loadAuth()
    const signed = signSessionUserId('alice')!
    expect(signed).toBeTruthy()
    delete process.env.SESSION_SECRET
    const result = await getCurrentUser(reqWithCookie(signed))
    expect(result).toBeNull()
  })
})
