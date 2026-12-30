// @vitest-environment node
/**
 * Unit tests for the Next.js 16 proxy gate (src/proxy.ts).
 *
 * The gate must redirect unauthenticated requests to private paths back to /
 * and let a validly signed session cookie through. A bare (unsigned) cookie
 * must not pass.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import proxy, { config } from '@/proxy'
import { signSessionUserId } from '@/lib/session-cookie'

const ORIGINAL_SECRET = process.env.SESSION_SECRET

function req(path: string, cookie?: string): NextRequest {
  const headers = new Headers()
  if (cookie) headers.set('cookie', cookie)
  return new NextRequest(`https://muse.denandras.cloud${path}`, { headers })
}

beforeEach(() => {
  process.env.SESSION_SECRET = 'test-session-secret-not-a-real-one'
})

afterEach(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.SESSION_SECRET
  else process.env.SESSION_SECRET = ORIGINAL_SECRET
})

describe('proxy gate', () => {
  it.each(['/library', '/genres', '/moods', '/settings', '/playlists'])(
    'redirects %s to / without a session cookie',
    (path) => {
      const res = proxy(req(path))
      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://muse.denandras.cloud/')
    }
  )

  it('rejects an unsigned or tampered spotify_user_id cookie', () => {
    expect(proxy(req('/library', 'spotify_user_id=alice')).status).toBe(307)
    expect(proxy(req('/library', 'spotify_user_id=alice.not-a-sig')).status).toBe(307)
  })

  it('allows a validly signed session cookie', () => {
    const signed = signSessionUserId('alice')!
    const res = proxy(req('/library', `spotify_user_id=${signed}`))
    expect(res.headers.get('x-middleware-next')).toBe('1')
  })

  it('fails closed when SESSION_SECRET is unset', () => {
    const signed = signSessionUserId('alice')!
    delete process.env.SESSION_SECRET
    const res = proxy(req('/library', `spotify_user_id=${signed}`))
    expect(res.status).toBe(307)
  })

  it('matches the private pages and API gates but not the public profile', () => {
    const matcher = config.matcher.join(' ')
    for (const path of ['/library', '/genres', '/moods', '/settings', '/playlists']) {
      expect(matcher).toContain(path)
    }
    expect(matcher).not.toContain('/profile')
  })
})
