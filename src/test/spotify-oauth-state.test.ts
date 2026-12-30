// @vitest-environment node
/**
 * Unit tests for the OAuth `state` CSRF check (S-33).
 *
 * `auth` must mint a random state, put it in the authorize URL and store it in
 * the httpOnly `spotify_oauth_state` cookie; `callback` must fail closed with
 * `state_mismatch` (and no token exchange) when that state is missing or does
 * not match, and must clear the cookie on both failure and success.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/supabase-server', () => {
  const from = () => ({
    select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }),
    upsert: () => ({ select: () => ({ single: async () => ({ data: null }) }) }),
  })
  return { supabaseServer: { from } }
})

vi.mock('@/lib/spotify-reader', () => ({
  clearReaderCache: vi.fn(),
}))

const ORIGINAL_ENV = { ...process.env }
const realFetch = globalThis.fetch

beforeEach(() => {
  vi.resetModules()
  process.env.SPOTIFY_CLIENT_ID = 'client-id'
  process.env.SPOTIFY_CLIENT_SECRET = 'client-secret'
  process.env.SPOTIFY_REDIRECT_URI_DEV = 'http://localhost/api/spotify/callback'
  process.env.SESSION_SECRET = 'test-session-secret-not-a-real-one'
})

afterEach(() => {
  globalThis.fetch = realFetch
  process.env = { ...ORIGINAL_ENV }
})

describe('GET /api/spotify/auth', () => {
  it('sends a state in the authorize URL and stores it in an httpOnly cookie', async () => {
    const { GET } = await import('@/app/api/spotify/auth/route')
    const res = await GET()

    const location = new URL(res.headers.get('location')!)
    const state = location.searchParams.get('state')
    expect(state).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    )

    const cookie = res.cookies.get('spotify_oauth_state')
    expect(cookie?.value).toBe(state)
    expect(res.headers.get('set-cookie')).toContain('HttpOnly')
    expect(res.headers.get('set-cookie')).toContain('Max-Age=600')
  })
})

describe('GET /api/spotify/callback state verification', () => {
  function callbackRequest(query: string, stateCookie?: string) {
    const headers = new Headers()
    if (stateCookie !== undefined) {
      headers.set('cookie', `spotify_oauth_state=${stateCookie}`)
    }
    return new NextRequest(`http://localhost/api/spotify/callback?${query}`, { headers })
  }

  it('rejects a missing state cookie without exchanging the code', async () => {
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const { GET } = await import('@/app/api/spotify/callback/route')

    const res = await GET(callbackRequest('code=bogus&state=some-state'))
    expect(res.headers.get('location')).toBe(
      'http://localhost/?spotify_error=state_mismatch'
    )
    expect(res.cookies.get('spotify_oauth_state')?.value).toBe('')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a mismatched state without exchanging the code', async () => {
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const { GET } = await import('@/app/api/spotify/callback/route')

    const res = await GET(callbackRequest('code=bogus&state=other-state', 'mine-state'))
    expect(res.headers.get('location')).toBe(
      'http://localhost/?spotify_error=state_mismatch'
    )
    expect(res.cookies.get('spotify_oauth_state')?.value).toBe('')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a missing state param even when the cookie is present', async () => {
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const { GET } = await import('@/app/api/spotify/callback/route')

    const res = await GET(callbackRequest('code=bogus', 'mine-state'))
    expect(res.headers.get('location')).toBe(
      'http://localhost/?spotify_error=state_mismatch'
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('exchanges the code on a matching state and clears the state cookie', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url)
      if (u.includes('/api/token')) {
        return new Response(
          JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 }),
          { status: 200 }
        )
      }
      return new Response('nope', { status: 500 })
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const { GET } = await import('@/app/api/spotify/callback/route')

    const res = await GET(callbackRequest('code=good-code&state=mine-state', 'mine-state'))
    expect(res.headers.get('location')).toBe('http://localhost/library')
    expect(res.cookies.get('spotify_oauth_state')?.value).toBe('')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(String(fetchMock.mock.calls[0][0])).toContain('accounts.spotify.com/api/token')
    expect(String(fetchMock.mock.calls[1][0])).toContain('api.spotify.com/v1/me')
  })
})
