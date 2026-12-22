/**
 * Tests for the persistent reader snapshot (src/lib/spotify-snapshot.ts):
 *   - lean track mapping + album enrichment
 *   - snapshot assembly / flat de-duped list
 *   - tracks pagination (offset/limit/hasMore, limit clamping)
 *   - summary counts / albumTrackCounts / playlistTrackCounts / trackTotal
 *   - chunked sync cursor loop: summary -> album/playlist chunks -> finalize,
 *     resumable from a dropped call and from a Spotify 401.
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  assembleFlatTracks,
  buildSnapshotSummary,
  enrichAlbumTrack,
  leanTrack,
  normalizeSnapshotData,
  normalizeSyncState,
  paginateSnapshotTracks,
  parseIdsParam,
  parseOffsetLimit,
  pickAlbumTracks,
  pickPlaylistTracks,
  runSnapshotSyncChunk,
  SNAPSHOT_TRACKS_MAX_LIMIT,
  emptySnapshotData,
  type ReaderSnapshotData,
  type SnapshotRow,
  type SnapshotStore,
} from "@/lib/spotify-snapshot";
import type {
  ReaderAlbum,
  ReaderPlaylist,
  ReaderTrack,
  SpotifySession,
} from "@/lib/spotify-reader";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// ──────────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────────

function track(id: string, extra: Partial<ReaderTrack> = {}): ReaderTrack {
  return {
    id,
    uri: `spotify:track:${id}`,
    name: `Track ${id}`,
    artist: "Artist",
    album: `Album ${id}`,
    album_id: `alb-${id}`,
    cover_url: `https://img/${id}.jpg`,
    duration_ms: 200000,
    track_number: 1,
    disc_number: 1,
    ...extra,
  };
}

function album(id: string, name = `Album ${id}`): ReaderAlbum {
  return {
    id,
    name,
    artist: "Artist",
    cover_url: `https://img/${id}.jpg`,
    release_date: "2020-01-01",
    album_type: "album",
    total_tracks: 2,
    added_at: null,
  };
}

function playlist(id: string, name = `Playlist ${id}`): ReaderPlaylist {
  return {
    id,
    name,
    owner: "Me",
    cover_url: null,
    track_count: 2,
    public: true,
    collaborative: false,
    description: null,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function spotifyTrackObj(id: string, albumId = `alb-${id}`) {
  return {
    id,
    uri: `spotify:track:${id}`,
    name: `Track ${id}`,
    type: "track",
    duration_ms: 200000,
    artists: [{ name: "Artist" }],
    album: {
      id: albumId,
      name: `Album ${albumId}`,
      images: [{ url: `https://img/${albumId}.jpg` }],
    },
  };
}

function makeSession(): SpotifySession {
  return {
    token: "token-1",
    refreshedResponse: null,
    refresh: async () => ({ token: null, refreshedResponse: null }),
  };
}

function makeFakeStore() {
  let row: SnapshotRow = { data: null, syncState: null, syncedAt: null };
  let saves = 0;
  const clone = <T,>(v: T): T =>
    v === null || v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
  const store: SnapshotStore = {
    load: async () => ({
      data: clone(row.data),
      syncState: clone(row.syncState),
      syncedAt: row.syncedAt,
    }),
    save: async (_userId, patch) => {
      saves++;
      if (patch.data !== undefined) row.data = clone(patch.data);
      if (patch.syncState !== undefined) row.syncState = clone(patch.syncState);
      if (patch.syncedAt !== undefined) row.syncedAt = patch.syncedAt;
    },
  };
  return {
    store,
    getRow: () => row,
    getSaves: () => saves,
    setRow: (next: SnapshotRow) => {
      row = next;
    },
  };
}

/** Fake Spotify API: 3 saved albums (a1..a3), 2 playlists (p2 is 403). */
function mockSpotifyApi(overrides: { failAlbum?: string; expire?: boolean } = {}) {
  const hits: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    hits.push(url);
    if (overrides.expire) return json({ error: "expired" }, 401);
    if (url.includes("/me/tracks")) {
      return json({
        items: [
          { added_at: "x", track: spotifyTrackObj("l1", "a1") },
          { added_at: "x", track: spotifyTrackObj("l2", "a2") },
        ],
        total: 2,
        next: null,
      });
    }
    if (url.includes("/me/albums")) {
      return json({
        items: [
          {
            added_at: "x",
            album: {
              id: "a1",
              name: "Album a1",
              artists: [{ name: "Artist" }],
              images: [{ url: "https://img/a1.jpg" }],
              total_tracks: 2,
            },
          },
          {
            added_at: "x",
            album: {
              id: "a2",
              name: "Album a2",
              artists: [{ name: "Artist" }],
              images: [{ url: "https://img/a2.jpg" }],
              total_tracks: 1,
            },
          },
          {
            added_at: "x",
            album: {
              id: "a3",
              name: "Album a3",
              artists: [{ name: "Artist" }],
              images: [{ url: "https://img/a3.jpg" }],
              total_tracks: 1,
            },
          },
        ],
        total: 3,
        next: null,
      });
    }
    if (url.includes("/me/playlists")) {
      return json({
        items: [
          { id: "p1", name: "Playlist p1", tracks: { total: 2 } },
          { id: "p2", name: "Playlist p2", tracks: { total: 1 } },
        ],
        total: 2,
        next: null,
      });
    }
    if (url.includes("/me/following")) {
      return json({
        artists: {
          items: [{ id: "ar1", name: "Artist One" }],
          total: 1,
          next: null,
        },
      });
    }
    if (url.includes("/me/player/recently-played")) {
      return json({
        items: [
          { played_at: "2024-05-01T10:00:00Z", track: spotifyTrackObj("r1") },
        ],
      });
    }
    const albumMatch = url.match(/\/albums\/([^/]+)\/tracks/);
    if (albumMatch) {
      const albumId = albumMatch[1];
      if (overrides.failAlbum === albumId) {
        return json({ error: "boom" }, 500);
      }
      if (albumId === "a1") {
        return json({
          items: [spotifyTrackObj("l1", "a1"), spotifyTrackObj("at3", "a1")],
          total: 2,
          next: null,
        });
      }
      return json({
        items: [spotifyTrackObj(`at-${albumId}-1`, albumId)],
        total: 1,
        next: null,
      });
    }
    if (url.includes("/playlists/p2/items") || url.endsWith("/playlists/p2")) {
      return json({ error: "forbidden" }, 403);
    }
    const playlistMatch = url.match(/\/playlists\/([^/]+)\/items/);
    if (playlistMatch) {
      return json({
        items: [
          { item: spotifyTrackObj("at-a1-1", "a1") },
          { item: spotifyTrackObj("pt-3", "px") },
        ],
        total: 2,
        next: null,
      });
    }
    return json({}, 404);
  }) as typeof fetch;
  return hits;
}

// ──────────────────────────────────────────────────────────────────────────────
// Pure assembly / merge helpers
// ──────────────────────────────────────────────────────────────────────────────

describe("snapshot helpers", () => {
  it("strips stored tracks down to the lean fields and enriches album tracks", () => {
    const lean = leanTrack(track("t1"));
    expect(lean).toEqual({
      id: "t1",
      name: "Track t1",
      artist: "Artist",
      album: "Album t1",
      album_id: "alb-t1",
      cover_url: "https://img/t1.jpg",
      duration_ms: 200000,
    });
    expect("uri" in lean).toBe(false);
    expect("track_number" in lean).toBe(false);
    expect("disc_number" in lean).toBe(false);

    const enriched = enrichAlbumTrack(
      {
        id: "b1",
        name: "Bonus",
        artist: "A",
        album: "",
        album_id: null,
        cover_url: null,
        duration_ms: 1,
      },
      album("a1", "Deluxe")
    );
    expect(enriched.album).toBe("Deluxe");
    expect(enriched.album_id).toBe("a1");
    expect(enriched.cover_url).toBe("https://img/a1.jpg");
  });

  it("normalizes an empty / partial jsonb blob safely", () => {
    expect(normalizeSnapshotData(null).counts).toEqual({
      liked: 0,
      albums: 0,
      playlists: 0,
      artists: 0,
      recent: 0,
    });
    const partial = normalizeSnapshotData({ counts: { liked: 5 } });
    expect(partial.counts.liked).toBe(5);
    expect(partial.albums).toEqual([]);
    expect(partial.albumTracks).toEqual({});
    expect(normalizeSyncState(null)).toBeNull();
    expect(normalizeSyncState({ inProgress: true, pendingAlbums: ["a1"] })).toMatchObject({
      inProgress: true,
      pendingAlbums: ["a1"],
      pendingPlaylists: [],
      albumDone: 0,
    });
  });

  it("assembles a de-duplicated flat list across liked, album and playlist tracks", () => {
    const data: ReaderSnapshotData = {
      ...emptySnapshotData(),
      liked: [track("t1"), track("t2")],
      albums: [album("a1")],
      albumTracks: {
        a1: [track("t1"), track("t3"), track("t4")],
      },
      playlists: [playlist("p1")],
      playlistTracks: {
        p1: [track("t2"), track("p1t"), track("t3")],
      },
      counts: { liked: 2, albums: 1, playlists: 1, artists: 0, recent: 0 },
    };
    const flat = assembleFlatTracks(data);
    expect(flat.map((t) => t.id)).toEqual(["t1", "t2", "t3", "t4", "p1t"]);
    expect(buildSnapshotSummary({ ...data, syncedAt: "2024-05-02T10:00:00Z" })).toMatchObject({
      hasSnapshot: true,
      trackTotal: 5,
      albumTrackCounts: { a1: 3 },
      playlistTrackCounts: { p1: 3 },
      syncedAt: "2024-05-02T10:00:00Z",
    });
  });

  it("paginates the flat list with hasMore and clamps limit/offset", () => {
    const data: ReaderSnapshotData = {
      ...emptySnapshotData(),
      liked: ["1", "2", "3", "4", "5"].map((id) => track(id)),
    };
    const p1 = paginateSnapshotTracks(data, 0, 2);
    expect(p1.items.map((t) => t.id)).toEqual(["1", "2"]);
    expect(p1).toMatchObject({ total: 5, offset: 0, limit: 2, hasMore: true });

    const p2 = paginateSnapshotTracks(data, 2, 2);
    expect(p2.items.map((t) => t.id)).toEqual(["3", "4"]);
    expect(p2.hasMore).toBe(true);

    const p3 = paginateSnapshotTracks(data, 4, 2);
    expect(p3.items.map((t) => t.id)).toEqual(["5"]);
    expect(p3.hasMore).toBe(false);

    const past = paginateSnapshotTracks(data, 50, 2);
    expect(past.items).toEqual([]);
    expect(past.total).toBe(5);
    expect(past.hasMore).toBe(false);

    // No data → empty page, not an error.
    expect(paginateSnapshotTracks(null, 0, 2000)).toMatchObject({
      items: [],
      total: 0,
      hasMore: false,
    });

    expect(parseOffsetLimit(null, null)).toEqual({ offset: 0, limit: 2000 });
    expect(parseOffsetLimit("-5", "99999")).toEqual({
      offset: 0,
      limit: SNAPSHOT_TRACKS_MAX_LIMIT,
    });
    expect(parseOffsetLimit("40", "abc")).toEqual({ offset: 40, limit: 2000 });
  });

  it("picks requested album / playlist tracks and reports missing ids", () => {
    const data: ReaderSnapshotData = {
      ...emptySnapshotData(),
      albums: [album("a1")],
      albumTracks: { a1: [track("t1")] },
      playlists: [playlist("p1"), playlist("p2")],
      playlistTracks: { p1: [track("t2")] },
      forbiddenPlaylists: { p2: true },
    };
    expect(pickAlbumTracks(data, ["a1", "nope"])).toEqual({
      tracksByAlbum: { a1: [track("t1")] },
      missing: ["nope"],
    });
    expect(pickPlaylistTracks(data, ["p1", "p2", "nope"])).toEqual({
      tracksByPlaylist: { p1: [track("t2")], p2: [] },
      forbidden: { p2: true },
      missing: ["nope"],
    });
    expect(parseIdsParam(" a1, a2 ,,a1 ")).toEqual(["a1", "a2"]);
  });

  it("builds an empty summary when there is no snapshot", () => {
    const summary = buildSnapshotSummary(null, null, null);
    expect(summary.hasSnapshot).toBe(false);
    expect(summary.syncedAt).toBeNull();
    expect(summary.trackTotal).toBe(0);
    expect(summary.counts).toEqual({
      liked: 0,
      albums: 0,
      playlists: 0,
      artists: 0,
      recent: 0,
    });
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Chunked sync cursor loop
// ──────────────────────────────────────────────────────────────────────────────

describe("runSnapshotSyncChunk — resumable snapshot sync", () => {
  it("runs summary → album/playlist chunks → finalize across resumable calls", async () => {
    const hits = mockSpotifyApi();
    const fake = makeFakeStore();
    const session = makeSession();
    const summaryHits = () => hits.filter((u) => u.includes("/me/tracks")).length;

    // Call 1: no cursor → summary phase.
    const r1 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      albumBatch: 2,
      playlistBatch: 1,
      concurrency: 2,
      now: () => Date.parse("2024-05-02T10:00:00Z"),
    });
    expect(r1).toMatchObject({
      done: false,
      phase: "summary",
      albumDone: 0,
      albumTotal: 3,
      playlistDone: 0,
      playlistTotal: 2,
    });
    expect(r1.counts).toEqual({
      liked: 2,
      albums: 3,
      playlists: 2,
      artists: 1,
      recent: 1,
    });
    const row1 = fake.getRow();
    expect(row1.data?.liked.map((t) => t.id)).toEqual(["l1", "l2"]);
    expect(row1.data?.albums.map((a) => a.id)).toEqual(["a1", "a2", "a3"]);
    expect(row1.data?.syncedAt).toBeNull();
    expect(row1.syncedAt).toBeNull();
    expect(row1.syncState).toMatchObject({
      inProgress: true,
      pendingAlbums: ["a1", "a2", "a3"],
      pendingPlaylists: ["p1", "p2"],
      albumDone: 0,
      albumTotal: 3,
      playlistDone: 0,
      playlistTotal: 2,
    });
    expect(summaryHits()).toBe(1);

    // Call 2: cursor "continue" → bounded album batch (2) + playlist batch (1).
    const r2 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: "continue",
      albumBatch: 2,
      playlistBatch: 1,
      concurrency: 2,
      now: () => Date.parse("2024-05-02T10:00:00Z"),
    });
    expect(r2).toMatchObject({
      done: false,
      phase: "albums",
      albumDone: 2,
      albumTotal: 3,
      playlistDone: 1,
      playlistTotal: 2,
    });
    const row2 = fake.getRow();
    expect(Object.keys(row2.data?.albumTracks ?? {}).sort()).toEqual(["a1", "a2"]);
    // Album tracks are enriched with album metadata from the saved album list.
    expect(row2.data?.albumTracks.a1[1]).toMatchObject({
      id: "at3",
      album: "Album a1",
      album_id: "a1",
      cover_url: "https://img/a1.jpg",
    });
    expect(row2.data?.playlistTracks.p1.map((t) => t.id)).toEqual([
      "at-a1-1",
      "pt-3",
    ]);
    expect(row2.syncState).toMatchObject({
      pendingAlbums: ["a3"],
      pendingPlaylists: ["p2"],
      albumDone: 2,
      playlistDone: 1,
    });
    // Sync is persisted after each chunk; summary is not re-fetched.
    expect(fake.getSaves()).toBe(2);
    expect(summaryHits()).toBe(1);
    expect(row2.data?.syncedAt).toBeNull();

    // Call 3: final chunk → a3 + forbidden p2 → done + syncedAt.
    const r3 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: "continue",
      albumBatch: 2,
      playlistBatch: 1,
      concurrency: 2,
      now: () => Date.parse("2024-05-02T10:30:00Z"),
    });
    expect(r3).toMatchObject({
      done: true,
      phase: "finalize",
      albumDone: 3,
      albumTotal: 3,
      playlistDone: 2,
      playlistTotal: 2,
      syncedAt: "2024-05-02T10:30:00.000Z",
    });
    const row3 = fake.getRow();
    expect(Object.keys(row3.data?.albumTracks ?? {}).sort()).toEqual([
      "a1",
      "a2",
      "a3",
    ]);
    expect(row3.data?.forbiddenPlaylists).toEqual({ p2: true });
    expect(row3.data?.syncedAt).toBe("2024-05-02T10:30:00.000Z");
    expect(row3.syncedAt).toBe("2024-05-02T10:30:00.000Z");
    expect(row3.syncState).toMatchObject({
      inProgress: false,
      pendingAlbums: [],
      pendingPlaylists: [],
    });
    expect(summaryHits()).toBe(1);

    // The persisted snapshot renders without any Spotify call.
    const summary = buildSnapshotSummary(row3.data, row3.syncedAt, row3.syncState);
    expect(summary.hasSnapshot).toBe(true);
    expect(summary.counts).toEqual({
      liked: 2,
      albums: 3,
      playlists: 2,
      artists: 1,
      recent: 1,
    });
    expect(summary.albumTrackCounts).toEqual({ a1: 2, a2: 1, a3: 1 });
    // liked (l1, l2) + a1 (l1, at3) + a2 (at-a2-1) + a3 (at-a3-1)
    // + p1 (at-a1-1, pt-3) → l1, l2, at3, at-a2-1, at-a3-1, at-a1-1, pt-3
    expect(summary.trackTotal).toBe(7);
    expect(summary.syncInProgress).toBe(false);
  });

  it("resumes from sync_state on a fresh store after a dropped call", async () => {
    mockSpotifyApi();
    const first = makeFakeStore();
    const session = makeSession();

    await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: first.store,
      albumBatch: 1,
      playlistBatch: 1,
      concurrency: 1,
    });
    await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: first.store,
      cursor: "continue",
      albumBatch: 1,
      playlistBatch: 1,
      concurrency: 1,
    });
    expect(first.getRow().syncState).toMatchObject({
      pendingAlbums: ["a2", "a3"],
      pendingPlaylists: ["p2"],
    });

    // "Dropped call": a brand new process loads the persisted row and
    // continues with no cursor — it must NOT restart from the summary.
    const resumed = makeFakeStore();
    resumed.setRow({
      data: JSON.parse(JSON.stringify(first.getRow().data)),
      syncState: JSON.parse(JSON.stringify(first.getRow().syncState)),
      syncedAt: first.getRow().syncedAt,
    });
    const hits: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      hits.push(url);
      return prevFetch(input as Request, init);
    }) as typeof fetch;

    const r = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: resumed.store,
      cursor: null,
      albumBatch: 5,
      playlistBatch: 5,
      concurrency: 2,
      now: () => Date.parse("2024-06-01T00:00:00Z"),
    });
    expect(r.done).toBe(true);
    expect(hits.some((u) => u.includes("/me/tracks"))).toBe(false);
    expect(Object.keys(resumed.getRow().data?.albumTracks ?? {}).sort()).toEqual([
      "a1",
      "a2",
      "a3",
    ]);
  });

  it("rethrows a Spotify 401 and keeps the pending items resumable", async () => {
    mockSpotifyApi();
    const fake = makeFakeStore();
    const session = makeSession();
    await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      albumBatch: 3,
      playlistBatch: 2,
      concurrency: 1,
    });

    // Next chunk: Spotify answers 401 and refresh fails → abort.
    mockSpotifyApi({ expire: true });
    await expect(
      runSnapshotSyncChunk({
        userId: "u1",
        session,
        store: fake.store,
        cursor: "continue",
        albumBatch: 3,
        playlistBatch: 2,
        concurrency: 1,
      })
    ).rejects.toMatchObject({ status: 401 });
    expect(fake.getRow().syncState).toMatchObject({
      inProgress: true,
      pendingAlbums: ["a1", "a2", "a3"],
      pendingPlaylists: ["p1", "p2"],
    });
    expect(fake.getRow().data?.syncedAt).toBeNull();

    // After reconnect the same cursor continues and finishes.
    mockSpotifyApi();
    const done = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: "continue",
      albumBatch: 3,
      playlistBatch: 2,
      concurrency: 2,
      now: () => Date.parse("2024-07-01T00:00:00Z"),
    });
    expect(done.done).toBe(true);
    expect(fake.getRow().data?.syncedAt).toBe("2024-07-01T00:00:00.000Z");
  });

  it("records a single failing album as failed without blocking the rest", async () => {
    mockSpotifyApi({ failAlbum: "a2" });
    const fake = makeFakeStore();
    const session = makeSession();
    await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      albumBatch: 5,
      playlistBatch: 5,
      concurrency: 2,
    });
    const r = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: "continue",
      albumBatch: 5,
      playlistBatch: 5,
      concurrency: 2,
      now: () => Date.parse("2024-08-01T00:00:00Z"),
    });
    expect(r.done).toBe(true);
    const row = fake.getRow();
    expect(row.data?.albumTracks.a1).toBeDefined();
    expect(row.data?.albumTracks.a2).toBeUndefined();
    expect(row.data?.albumTracks.a3).toBeDefined();
    expect(row.syncState?.failedAlbums).toEqual(["a2"]);
    expect(
      pickAlbumTracks(row.data, ["a1", "a2"]).missing
    ).toEqual(["a2"]);
  });
});
