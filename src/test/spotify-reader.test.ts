/**
 * Unit tests for the Spotify reader helpers (src/lib/spotify-reader.ts).
 *
 * Covers the data mappers, de-dup, cache, rate-limit / token-refresh fetch
 * wrapper, pagination (`next` to last page), the followed-playlist fallback,
 * album-track pagination and the "everything" summary.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import {
  mapSpotifyTrack,
  mapLikedItem,
  mapAlbumItem,
  mapPlaylist,
  mapArtist,
  mapRecentlyPlayedItem,
  mapPlaylistTrackItem,
  mapAlbumTrack,
  dedupeTracks,
  spotifyOpenUrl,
  readerCacheGet,
  readerCacheSet,
  clearReaderCache,
  READER_CACHE_TTL_MS,
  spotifyGetJson,
  parseRetryAfterSec,
  SpotifyApiError,
  fetchAllLikedTracks,
  fetchAllSavedAlbums,
  fetchAllPlaylists,
  fetchAllFollowedArtists,
  fetchRecentlyPlayed,
  fetchAlbumTracks,
  fetchPlaylistTracks,
  fetchEverythingSummary,
  type SpotifySession,
} from "@/lib/spotify-reader";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearReaderCache();
});

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>
) {
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    return Promise.resolve(handler(url, init));
  }) as typeof fetch;
}

function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeSession(
  refreshImpl?: SpotifySession["refresh"]
): SpotifySession & { refreshCalls: number } {
  const session = {
    token: "token-1",
    refreshedResponse: null,
    refreshCalls: 0,
    refresh: async () => {
      session.refreshCalls++;
      if (refreshImpl) return refreshImpl();
      return { token: "token-2", refreshedResponse: null };
    },
  };
  return session;
}

const trackObj = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  uri: `spotify:track:${id}`,
  name: `Track ${id}`,
  type: "track",
  duration_ms: 200000,
  artists: [{ name: `Artist ${id}` }],
  album: {
    id: `alb-${id}`,
    name: `Album ${id}`,
    images: [{ url: `https://img.example/${id}.jpg` }],
  },
  ...extra,
});

// ──────────────────────────────────────────────────────────────────────────────
// Mappers
// ──────────────────────────────────────────────────────────────────────────────

describe("spotify-reader mappers", () => {
  it("maps a liked track item", () => {
    const t = mapLikedItem({
      added_at: "2024-01-01T00:00:00Z",
      track: trackObj("t1"),
    });
    expect(t).toMatchObject({
      id: "t1",
      name: "Track t1",
      artist: "Artist t1",
      album: "Album t1",
      album_id: "alb-t1",
      cover_url: "https://img.example/t1.jpg",
      duration_ms: 200000,
    });
  });

  it("skips episodes, local files and null tracks", () => {
    expect(
      mapSpotifyTrack({ ...trackObj("e1"), type: "episode" })
    ).toBeNull();
    expect(mapSpotifyTrack({ ...trackObj("l1"), is_local: true })).toBeNull();
    expect(mapSpotifyTrack(null)).toBeNull();
    expect(mapLikedItem({ track: null })).toBeNull();
  });

  it("maps a saved album item", () => {
    const a = mapAlbumItem({
      added_at: "2024-02-01T00:00:00Z",
      album: {
        id: "a1",
        name: "Album One",
        album_type: "album",
        release_date: "2020-05-01",
        total_tracks: 12,
        images: [{ url: "https://img/a1.jpg" }],
        artists: [{ name: "Artist A" }, { name: "Artist B" }],
      },
    });
    expect(a).toEqual({
      id: "a1",
      name: "Album One",
      artist: "Artist A, Artist B",
      cover_url: "https://img/a1.jpg",
      release_date: "2020-05-01",
      album_type: "album",
      total_tracks: 12,
      added_at: "2024-02-01T00:00:00Z",
    });
  });

  it("maps a playlist with owner and track count", () => {
    const pl = mapPlaylist({
      id: "p1",
      name: "Chill",
      public: true,
      collaborative: false,
      description: null,
      images: [{ url: "https://img/p1.jpg" }],
      owner: { id: "u1", display_name: "Owner" },
      tracks: { total: 42 },
    });
    expect(pl).toMatchObject({
      id: "p1",
      name: "Chill",
      owner: "Owner",
      track_count: 42,
      cover_url: "https://img/p1.jpg",
      public: true,
    });
  });

  it("maps an artist with genres and followers", () => {
    const a = mapArtist({
      id: "ar1",
      name: "Band",
      genres: ["rock", "indie"],
      followers: { total: 1234 },
      images: [{ url: "https://img/ar1.jpg" }],
    });
    expect(a).toEqual({
      id: "ar1",
      name: "Band",
      image_url: "https://img/ar1.jpg",
      genres: ["rock", "indie"],
      followers: 1234,
    });
  });

  it("maps recently played items with played_at and skips episodes", () => {
    const item = mapRecentlyPlayedItem({
      played_at: "2024-03-01T12:00:00Z",
      track: trackObj("t2"),
    });
    expect(item?.id).toBe("t2");
    expect(item?.played_at).toBe("2024-03-01T12:00:00Z");
    expect(
      mapRecentlyPlayedItem({
        played_at: "2024-03-01T12:00:00Z",
        track: { ...trackObj("ep"), type: "episode" },
      })
    ).toBeNull();
  });

  it("maps playlist entries in both /items and legacy /playlists/{id} shapes", () => {
    const viaItem = mapPlaylistTrackItem({ item: trackObj("t3") });
    const viaTrack = mapPlaylistTrackItem({ track: trackObj("t4") });
    expect(viaItem?.id).toBe("t3");
    expect(viaTrack?.id).toBe("t4");
    expect(mapPlaylistTrackItem({ item: null })).toBeNull();
  });

  it("attaches album metadata in mapAlbumTrack", () => {
    const raw = {
      id: "b1",
      uri: "spotify:track:b1",
      name: "Bonus Track",
      type: "track",
      duration_ms: 150000,
      artists: [{ name: "X" }],
    };
    const t = mapAlbumTrack(raw, {
      id: "alb-1",
      name: "Deluxe",
      cover_url: "https://img/deluxe.jpg",
    });
    expect(t?.album).toBe("Deluxe");
    expect(t?.album_id).toBe("alb-1");
    expect(t?.cover_url).toBe("https://img/deluxe.jpg");
  });

  it("dedupes tracks by Spotify id and merges missing metadata", () => {
    const first = mapSpotifyTrack({
      id: "x",
      name: "Song",
      duration_ms: 1000,
      artists: [{ name: "A" }],
    })!;
    expect(first.cover_url).toBeNull();
    const dup = mapSpotifyTrack(trackObj("x"));
    const out = dedupeTracks([first, dup, null, mapSpotifyTrack(trackObj("y"))]);
    expect(out.map((t) => t.id)).toEqual(["x", "y"]);
    expect(out[0].cover_url).toBe("https://img.example/x.jpg");
    expect(out[0].album).toBe("Album x");
  });

  it("builds open.spotify.com URLs for every item type", () => {
    expect(spotifyOpenUrl("track", "abc")).toBe(
      "https://open.spotify.com/track/abc"
    );
    expect(spotifyOpenUrl("album", "abc")).toBe(
      "https://open.spotify.com/album/abc"
    );
    expect(spotifyOpenUrl("playlist", "abc")).toBe(
      "https://open.spotify.com/playlist/abc"
    );
    expect(spotifyOpenUrl("artist", "abc")).toBe(
      "https://open.spotify.com/artist/abc"
    );
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Cache
// ──────────────────────────────────────────────────────────────────────────────

describe("spotify-reader cache", () => {
  it("stores per-user values and expires after the TTL", () => {
    const t0 = 1_000_000;
    readerCacheSet("u1", "list", { items: [1] }, READER_CACHE_TTL_MS, t0);
    expect(readerCacheGet("u1", "list", t0 + 1000)).toEqual({ items: [1] });
    // other users don't see it
    expect(readerCacheGet("u2", "list", t0 + 1000)).toBeNull();
    // expired after 5 minutes
    expect(
      readerCacheGet("u1", "list", t0 + READER_CACHE_TTL_MS + 1)
    ).toBeNull();
  });

  it("clears one user or everything", () => {
    readerCacheSet("u1", "a", 1);
    readerCacheSet("u2", "a", 2);
    clearReaderCache("u1");
    expect(readerCacheGet("u1", "a")).toBeNull();
    expect(readerCacheGet("u2", "a")).toBe(2);
    clearReaderCache();
    expect(readerCacheGet("u2", "a")).toBeNull();
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// spotifyGetJson (429 retry / 401 refresh)
// ──────────────────────────────────────────────────────────────────────────────

describe("spotifyGetJson", () => {
  it("retries 429 honoring Retry-After, then returns JSON", async () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      if (calls === 1) {
        return json({ error: "rate limited" }, 429, { "retry-after": "0" });
      }
      return json({ ok: true });
    });
    const session = makeSession();
    const data = await spotifyGetJson<{ ok: boolean }>(
      session,
      "https://api.spotify.com/v1/me/tracks"
    );
    expect(calls).toBe(2);
    expect(data.ok).toBe(true);
  });

  it("refreshes on 401 and retries with the new token", async () => {
    const seenTokens: string[] = [];
    mockFetch((url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenTokens.push(headers.Authorization);
      if (seenTokens.length === 1) return json({ error: "expired" }, 401);
      return json({ id: "me" });
    });
    const session = makeSession();
    const data = await spotifyGetJson<{ id: string }>(
      session,
      "https://api.spotify.com/v1/me"
    );
    expect(data.id).toBe("me");
    expect(session.refreshCalls).toBe(1);
    expect(session.token).toBe("token-2");
    expect(seenTokens).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  it("throws SpotifyApiError(401) when refresh fails", async () => {
    mockFetch(() => json({ error: "expired" }, 401));
    const session = makeSession(async () => ({
      token: null,
      refreshedResponse: null,
    }));
    await expect(
      spotifyGetJson(session, "https://api.spotify.com/v1/me")
    ).rejects.toMatchObject({ status: 401 });
  });

  it("throws SpotifyApiError with the upstream status", async () => {
    mockFetch(() => json({ error: "nope" }, 403));
    const session = makeSession();
    await expect(
      spotifyGetJson(session, "https://api.spotify.com/v1/me/following")
    ).rejects.toBeInstanceOf(SpotifyApiError);
  });

  it("throws immediately on a 429 with a huge Retry-After (no sleep) and exposes retryAfterSec/reason", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      mockFetch(() => {
        calls++;
        return json(
          {
            error: {
              status: 429,
              message: "API rate limit exceeded",
              reason: "QUOTA_EXCEEDED",
            },
          },
          429,
          { "retry-after": "7200" }
        );
      });
      const session = makeSession();
      const err = await spotifyGetJson(
        session,
        "https://api.spotify.com/v1/albums/a1/tracks"
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SpotifyApiError);
      const apiErr = err as SpotifyApiError;
      expect(apiErr.status).toBe(429);
      expect(apiErr.retryAfterSec).toBe(7200);
      expect(apiErr.reason).toBe("QUOTA_EXCEEDED");
      expect(apiErr.message).toBe("Spotify rate limit (quota exceeded)");
      expect(calls).toBe(1);
      // Nothing was scheduled on the fake clock → it never slept.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps the cumulative Retry-After sleep across retries", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      mockFetch(() => {
        calls++;
        return json({ reason: "RATE_LIMITED" }, 429, { "retry-after": "2" });
      });
      const session = makeSession();
      const pending = spotifyGetJson(
        session,
        "https://api.spotify.com/v1/me/tracks",
        { maxRetryWaitMs: 5000 }
      );
      const assertion = expect(pending).rejects.toMatchObject({
        status: 429,
        retryAfterSec: 2,
        reason: "RATE_LIMITED",
      });
      await vi.advanceTimersByTimeAsync(2000);
      expect(calls).toBe(2);
      // Two 2 s waits (4 s) fit the 5 s cap; the third would overflow it.
      await vi.advanceTimersByTimeAsync(2000);
      expect(calls).toBe(3);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("parses Retry-After seconds and HTTP dates", () => {
    expect(parseRetryAfterSec("120")).toBe(120);
    expect(parseRetryAfterSec("0")).toBe(0);
    expect(parseRetryAfterSec(null)).toBeNull();
    expect(parseRetryAfterSec("garbage")).toBeNull();
    const now = Date.parse("2026-12-22T20:00:00Z");
    expect(
      Math.round(parseRetryAfterSec("Tue, 22 Dec 2026 20:10:00 GMT", now) ?? -1)
    ).toBe(600);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Pagination + list fetchers
// ──────────────────────────────────────────────────────────────────────────────

describe("spotify-reader list fetchers", () => {
  it("fetches liked pages with parallel offset requests, preserving order", async () => {
    const total = 120; // 3 pages of 50
    const started: string[] = [];
    const gates: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    mockFetch(async (url) => {
      const offset = Number(new URL(url).searchParams.get("offset") ?? "0");
      started.push(`offset=${offset}`);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (offset > 0) {
        // Hold pages 2/3 until both have been requested → proves parallelism.
        await new Promise<void>((resolve) => gates.push(resolve));
      }
      inFlight--;
      const items: unknown[] = [];
      for (let i = offset; i < Math.min(total, offset + 50); i++) {
        items.push({ added_at: "x", track: trackObj(`t${i}`) });
      }
      return json({
        items,
        total,
        next:
          offset + 50 < total
            ? `https://api.spotify.com/v1/me/tracks?limit=50&offset=${offset + 50}`
            : null,
      });
    });

    const pending = fetchAllLikedTracks(makeSession());
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    // Page 1 first (learns `total`), then the remaining offsets together.
    expect(started).toEqual(["offset=0", "offset=50", "offset=100"]);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    for (const release of gates) release();
    const res = await pending;
    expect(res.total).toBe(total);
    expect(res.items.map((t) => t.id)).toEqual(
      Array.from({ length: total }, (_, i) => `t${i}`)
    );
  });

  it("throws instead of returning a short list when a middle page fails", async () => {
    mockFetch((url) => {
      const offset = Number(new URL(url).searchParams.get("offset") ?? "0");
      if (offset === 100) return json({ error: "boom" }, 500);
      const items: unknown[] = [];
      for (let i = offset; i < Math.min(120, offset + 50); i++) {
        items.push({ added_at: "x", track: trackObj(`t${i}`) });
      }
      return json({ items, total: 120, next: null });
    });
    await expect(fetchAllLikedTracks(makeSession())).rejects.toMatchObject({
      status: 500,
    });
  });

  it("retries a 429 page with Retry-After before continuing", async () => {
    let failedOnce = false;
    mockFetch((url) => {
      const offset = Number(new URL(url).searchParams.get("offset") ?? "0");
      if (offset === 50 && !failedOnce) {
        failedOnce = true;
        return json({ error: "rate limited" }, 429, { "retry-after": "0.05" });
      }
      const items: unknown[] = [];
      for (let i = offset; i < Math.min(100, offset + 50); i++) {
        items.push({ added_at: "x", track: trackObj(`t${i}`) });
      }
      return json({ items, total: 100, next: null });
    });
    const res = await fetchAllLikedTracks(makeSession());
    expect(failedOnce).toBe(true);
    expect(res.items).toHaveLength(100);
    expect(res.items[0].id).toBe("t0");
    expect(res.items[99].id).toBe("t99");
  });

  it("fetches saved albums with parallel offset pages", async () => {
    const total = 60; // 50 + 10
    const requested: string[] = [];
    mockFetch((url) => {
      requested.push(url);
      const offset = Number(new URL(url).searchParams.get("offset") ?? "0");
      const items: unknown[] = [];
      for (let i = offset; i < Math.min(total, offset + 50); i++) {
        items.push({
          added_at: "x",
          album: { id: `a${i}`, name: `A${i}`, images: [], artists: [] },
        });
      }
      return json({ items, total, next: null });
    });
    const res = await fetchAllSavedAlbums(makeSession());
    expect(res.total).toBe(total);
    expect(res.items.map((a) => a.id)).toEqual(
      Array.from({ length: total }, (_, i) => `a${i}`)
    );
    expect(
      requested
        .map((u) => new URL(u).searchParams.get("offset"))
        .sort()
    ).toEqual(["0", "50"]);
  });

  it("fetches playlists with parallel offset pages (4 pages)", async () => {
    const total = 151; // 50 + 50 + 50 + 1
    const offsets: string[] = [];
    mockFetch((url) => {
      const offset = Number(new URL(url).searchParams.get("offset") ?? "0");
      offsets.push(String(offset));
      const items: unknown[] = [];
      for (let i = offset; i < Math.min(total, offset + 50); i++) {
        items.push({ id: `p${i}`, name: `P${i}`, tracks: { total: 1 } });
      }
      return json({ items, total, next: null });
    });
    const res = await fetchAllPlaylists(makeSession());
    expect(res.total).toBe(total);
    expect(res.items).toHaveLength(total);
    expect(res.items[0].id).toBe("p0");
    expect(res.items[150].id).toBe("p150");
    expect(offsets.sort((a, b) => Number(a) - Number(b))).toEqual([
      "0",
      "50",
      "100",
      "150",
    ]);
  });

  it("follows `next` for followed artists (nested under artists)", async () => {
    mockFetch((url) => {
      if (url.includes("after=")) {
        return json({
          artists: {
            items: [{ id: "ar2", name: "Second" }],
            total: 2,
            next: null,
          },
        });
      }
      return json({
        artists: {
          items: [{ id: "ar1", name: "First" }],
          total: 2,
          next: "https://api.spotify.com/v1/me/following?type=artist&limit=50&after=x",
        },
      });
    });
    const res = await fetchAllFollowedArtists(makeSession());
    expect(res.items.map((a) => a.id)).toEqual(["ar1", "ar2"]);
  });

  it("maps recently played with played_at", async () => {
    mockFetch(() =>
      json({
        items: [
          { played_at: "2024-04-01T10:00:00Z", track: trackObj("r1") },
          { played_at: "2024-04-01T09:00:00Z", track: trackObj("r2") },
        ],
      })
    );
    const res = await fetchRecentlyPlayed(makeSession());
    expect(res.items.map((t) => t.id)).toEqual(["r1", "r2"]);
    expect(res.items[0].played_at).toBe("2024-04-01T10:00:00Z");
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Album tracks (deluxe/bonus)
// ──────────────────────────────────────────────────────────────────────────────

describe("fetchAlbumTracks", () => {
  it("follows `next` so deluxe/bonus tracks are included", async () => {
    const urls: string[] = [];
    mockFetch((url) => {
      urls.push(url);
      if (url.includes("offset=0")) {
        return json({
          items: [
            { id: "a1t1", name: "One", type: "track", artists: [] },
            { id: "a1t2", name: "Two", type: "track", artists: [] },
          ],
          total: 3,
          next: "https://api.spotify.com/v1/albums/a1/tracks?limit=2&offset=2",
        });
      }
      return json({
        items: [
          { id: "a1t3", name: "Bonus", type: "track", artists: [] },
        ],
        total: 3,
        next: null,
      });
    });
    const res = await fetchAlbumTracks(makeSession(), "a1");
    expect(urls).toHaveLength(2);
    expect(res.album_id).toBe("a1");
    expect(res.tracks.map((t) => t.name)).toEqual(["One", "Two", "Bonus"]);
    expect(res.total).toBe(3);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Playlist tracks with followed-playlist fallback
// ──────────────────────────────────────────────────────────────────────────────

describe("fetchPlaylistTracks", () => {
  it("pages /playlists/{id}/items for owned playlists", async () => {
    mockFetch((url) => {
      if (!url.includes("/items")) return json({}, 404);
      if (url.includes("offset=0")) {
        return json({
          items: [{ item: trackObj("p1") }],
          total: 2,
          next: "https://api.spotify.com/v1/playlists/pl1/items?limit=1&offset=1",
        });
      }
      return json({
        items: [{ item: trackObj("p2") }],
        total: 2,
        next: null,
      });
    });
    const res = await fetchPlaylistTracks(makeSession(), "pl1");
    expect(res.forbidden).toBe(false);
    expect(res.tracks.map((t) => t.id)).toEqual(["p1", "p2"]);
  });

  it("falls back to GET /playlists/{id} tracks.items when /items 403s", async () => {
    mockFetch((url) => {
      if (url.includes("/items")) return json({ error: "forbidden" }, 403);
      if (url.endsWith("/playlists/pl2")) {
        return json({
          id: "pl2",
          tracks: {
            items: [
              { track: trackObj("f1") },
              { track: trackObj("f2") },
            ],
          },
        });
      }
      return json({}, 404);
    });
    const res = await fetchPlaylistTracks(makeSession(), "pl2");
    expect(res.forbidden).toBe(false);
    expect(res.tracks.map((t) => t.id)).toEqual(["f1", "f2"]);
  });

  it("returns { tracks: [], forbidden: true } when both endpoints 403", async () => {
    mockFetch(() => json({ error: "forbidden" }, 403));
    const res = await fetchPlaylistTracks(makeSession(), "pl3");
    expect(res.forbidden).toBe(true);
    expect(res.tracks).toEqual([]);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Everything summary
// ──────────────────────────────────────────────────────────────────────────────

describe("fetchEverythingSummary", () => {
  it("returns counts and first pages for all five sections", async () => {
    mockFetch((url) => {
      if (url.includes("/me/tracks")) {
        return json({
          items: [{ added_at: "x", track: trackObj("l1") }],
          total: 120,
          next: "https://api.spotify.com/v1/me/tracks?offset=50",
        });
      }
      if (url.includes("/me/albums")) {
        return json({
          items: [
            {
              added_at: "x",
              album: { id: "al1", name: "Album", artists: [], images: [] },
            },
          ],
          total: 7,
          next: null,
        });
      }
      if (url.includes("/me/playlists")) {
        return json({
          items: [{ id: "pl1", name: "P", tracks: { total: 3 } }],
          total: 1,
          next: null,
        });
      }
      if (url.includes("/me/following")) {
        return json({
          artists: {
            items: [{ id: "ar1", name: "Artist" }],
            total: 1,
            next: null,
          },
        });
      }
      if (url.includes("/recently-played")) {
        return json({
          items: [
            { played_at: "2024-01-01T00:00:00Z", track: trackObj("rec1") },
          ],
        });
      }
      return json({}, 404);
    });

    const res = await fetchEverythingSummary(makeSession());
    expect(res.counts).toEqual({
      liked: 120,
      albums: 7,
      playlists: 1,
      artists: 1,
      recent: 1,
    });
    expect(res.liked.items).toHaveLength(1);
    expect(res.albums.items[0].id).toBe("al1");
    expect(res.playlists.items[0].id).toBe("pl1");
    expect(res.artists.items[0].id).toBe("ar1");
    expect(res.recent.items[0].id).toBe("rec1");
    expect(res.errors).toBeUndefined();
  });

  it("degrades a 403 section to empty with an error entry (no 401)", async () => {
    mockFetch((url) => {
      if (url.includes("/me/following")) {
        return json({ error: "insufficient scope" }, 403);
      }
      if (url.includes("/me/tracks")) {
        return json({ items: [], total: 0, next: null });
      }
      if (url.includes("/me/albums")) {
        return json({ items: [], total: 0, next: null });
      }
      if (url.includes("/me/playlists")) {
        return json({ items: [], total: 0, next: null });
      }
      if (url.includes("/recently-played")) {
        return json({ items: [] });
      }
      return json({}, 404);
    });
    const res = await fetchEverythingSummary(makeSession());
    expect(res.artists.items).toEqual([]);
    expect(res.errors?.artists).toContain("403");
  });

  it("propagates a 401 so the page can show the Reconnect state", async () => {
    mockFetch(() => json({ error: "expired" }, 401));
    const session = makeSession(async () => ({
      token: null,
      refreshedResponse: null,
    }));
    await expect(fetchEverythingSummary(session)).rejects.toMatchObject({
      status: 401,
    });
  });
});
