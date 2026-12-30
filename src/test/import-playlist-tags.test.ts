// @vitest-environment node
/**
 * Security regression tests for S-38:
 * POST /api/spotify/import-playlist must verify that every genre/mood id in
 * the request belongs to the calling user before writing any junction rows,
 * and must reject malformed playlist ids without calling Spotify.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const USER_ID = 'user-a'
const PLAYLIST_ID = '37i9dQZF1DXcBWIGoYBM5M'

interface UpsertCall {
  table: string
  rows: any[]
}

const db = {
  tracks: new Map<string, any>(),
  genres: [] as any[],
  moods: [] as any[],
  sync_state: new Map<string, any>(),
  track_genres: [] as any[],
  track_moods: [] as any[],
  upserts: [] as UpsertCall[],
}

function resetDb() {
  db.tracks = new Map()
  db.genres = [
    { id: 'genre-own', user_id: USER_ID },
    { id: 'genre-other', user_id: 'user-b' },
  ]
  db.moods = [
    { id: 'mood-own', user_id: USER_ID },
    { id: 'mood-other', user_id: 'user-b' },
  ]
  db.sync_state = new Map()
  db.track_genres = []
  db.track_moods = []
  db.upserts = []
}

/** Minimal thenable Supabase builder covering the shapes this route uses. */
function makeSupabase() {
  const from = (table: string) => {
    const state = { eq: {} as Record<string, any>, in: {} as Record<string, any[]>, cols: '*' as string, single: false }
    const rows = (): any[] => {
      if (table === 'tracks') return Array.from(db.tracks.values())
      if (table === 'sync_state') return Array.from(db.sync_state.values())
      return (db as any)[table] ?? []
    }
    const builder: any = {
      select(cols?: string) {
        state.cols = cols ?? '*'
        return builder
      },
      eq(col: string, val: any) {
        state.eq[col] = val
        return builder
      },
      in(col: string, vals: any[]) {
        state.in[col] = vals
        return builder
      },
      maybeSingle() {
        state.single = true
        return builder
      },
      async upsert(input: any | any[], _opts?: any) {
        const arr = Array.isArray(input) ? input : [input]
        db.upserts.push({ table, rows: arr })
        if (table === 'tracks') {
          for (const r of arr) {
            const id = r.id ?? `track-${r.spotify_id}`
            db.tracks.set(r.spotify_id, { ...r, id })
          }
        } else if (table === 'sync_state') {
          for (const r of arr) db.sync_state.set(r.user_id, { ...(db.sync_state.get(r.user_id) ?? {}), ...r })
        } else if (table === 'track_genres') {
          db.track_genres.push(...arr)
        } else if (table === 'track_moods') {
          db.track_moods.push(...arr)
        }
        return { data: null, error: null }
      },
      async then(resolve: any) {
        let out = rows()
        for (const [col, val] of Object.entries(state.eq)) {
          out = out.filter((r) => r[col] === val)
        }
        for (const [col, vals] of Object.entries(state.in)) {
          out = out.filter((r) => vals.includes(r[col]))
        }
        if (state.cols !== '*') {
          const cols = state.cols.split(',').map((c) => c.trim())
          out = out.map((r: any) => {
            const o: any = {}
            for (const c of cols) o[c] = r[c]
            return o
          })
        }
        return resolve({ data: state.single ? out[0] ?? null : out, error: null })
      },
    }
    return builder
  }
  return { from }
}

vi.mock('@/lib/supabase-server', () => ({ supabaseServer: { from: () => ({}) } }))

vi.mock('@/lib/auth', () => ({
  sessionSigningUnavailable: () => null,
  getCurrentUser: async () => ({
    user: { id: USER_ID, spotify_id: 'alice' },
    supabase: makeSupabase(),
    accessToken: 'at',
    refreshedResponse: null,
  }),
  getValidAccessToken: async () => ({ token: 'at', refreshedResponse: null }),
  refreshOn401: async () => ({ token: null, refreshedResponse: null }),
  mergeRefreshedCookies: () => {},
}))

const realFetch = globalThis.fetch
let fetchMock: ReturnType<typeof vi.fn>

function request(body: unknown) {
  return new NextRequest('http://localhost/api/spotify/import-playlist', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  resetDb()
  vi.resetModules()
  fetchMock = vi.fn(async () =>
    new Response(
      JSON.stringify({
        items: [
          {
            added_at: '2024-01-01T00:00:00Z',
            item: {
              id: 't1',
              uri: 'spotify:track:t1',
              name: 'Track 1',
              type: 'track',
              duration_ms: 180000,
              artists: [{ name: 'Artist' }],
              album: { id: 'alb1', name: 'Album', images: [] },
            },
          },
        ],
        total: 1,
        next: null,
        offset: 0,
      }),
      { status: 200 }
    )
  )
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
})

describe('POST /api/spotify/import-playlist tag ownership', () => {
  it('404s on a genre id owned by another user and writes nothing', async () => {
    const { POST } = await import('@/app/api/spotify/import-playlist/route')
    const res = await POST(request({ playlist_id: PLAYLIST_ID, genreIds: ['genre-other'] }))
    expect(res.status).toBe(404)
    const json = await res.json()
    expect(json.detail.invalid).toEqual(['genre-other'])
    expect(db.upserts).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('404s on an unknown genre uuid and writes nothing', async () => {
    const { POST } = await import('@/app/api/spotify/import-playlist/route')
    const res = await POST(
      request({
        playlist_id: PLAYLIST_ID,
        genreIds: ['00000000-0000-0000-0000-000000000000'],
      })
    )
    expect(res.status).toBe(404)
    expect(db.upserts).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('404s on a mood id owned by another user and writes nothing', async () => {
    const { POST } = await import('@/app/api/spotify/import-playlist/route')
    const res = await POST(request({ playlist_id: PLAYLIST_ID, moodIds: ['mood-other'] }))
    expect(res.status).toBe(404)
    const json = await res.json()
    expect(json.detail.invalid).toEqual(['mood-other'])
    expect(db.upserts).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a malformed playlist id before calling Spotify', async () => {
    const { POST } = await import('@/app/api/spotify/import-playlist/route')
    const res = await POST(request({ playlist_id: '../playlists/x' }))
    expect(res.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects more than 50 tag ids', async () => {
    const { POST } = await import('@/app/api/spotify/import-playlist/route')
    const ids = Array.from({ length: 51 }, (_, i) => `g-${i}`)
    const res = await POST(request({ playlist_id: PLAYLIST_ID, genreIds: ids }))
    expect(res.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('imports and tags when genre/mood belong to the caller', async () => {
    const { POST } = await import('@/app/api/spotify/import-playlist/route')
    const res = await POST(
      request({
        playlist_id: PLAYLIST_ID,
        genreIds: ['genre-own', 123, null, 'genre-own'],
        moodIds: ['mood-own'],
      })
    )
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.imported).toBe(1)
    expect(json.taggedWith).toEqual({ genres: 1, moods: 1 })
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      `https://api.spotify.com/v1/playlists/${PLAYLIST_ID}/items?limit=100&offset=0`
    )
    expect(db.track_genres).toEqual([{ track_id: 'track-t1', genre_id: 'genre-own' }])
    expect(db.track_moods).toEqual([{ track_id: 'track-t1', mood_id: 'mood-own' }])
  })
})
