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
  normalizeSummaryProgress,
  overallSyncPercent,
  paginateSnapshotTracks,
  parseIdsParam,
  parseOffsetLimit,
  pickAlbumTracks,
  pickPlaylistTracks,
  runSnapshotSyncChunk,
  summaryProgressFraction,
  SNAPSHOT_TRACKS_MAX_LIMIT,
  SYNC_CHUNK_BUDGET_MS,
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
function mockSpotifyApi(
  overrides: {
    failAlbum?: string;
    expire?: boolean;
    /** Album track endpoint answers 429 QUOTA_EXCEEDED (daily quota). */
    quotaAlbums?: boolean;
    quotaRetryAfterSec?: string;
  } = {}
) {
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
      if (overrides.quotaAlbums) {
        return json(
          {
            error: {
              status: 429,
              message: "API rate limit exceeded",
              reason: "QUOTA_EXCEEDED",
            },
          },
          429,
          { "retry-after": overrides.quotaRetryAfterSec ?? "7200" }
        );
      }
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

  it("stops an album chunk at the 45 s wall-clock deadline (done:false, no error) and resumes", async () => {
    const hits = mockSpotifyApi();
    const fake = makeFakeStore();
    const session = makeSession();

    // Call 1: summary finishes within budget.
    const r1 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      albumBatch: 3,
      playlistBatch: 2,
      concurrency: 1,
      now: () => Date.parse("2024-05-02T10:00:00Z"),
    });
    expect(r1).toMatchObject({ done: false, phase: "summary", albumTotal: 3 });

    // Call 2: the clock advances 30 s per album fetch. After two albums the
    // default 45 s budget is spent: workers stop picking new ids, the chunk
    // persists progress and returns done:false (not an error).
    const baseFetch = globalThis.fetch;
    let clock = Date.parse("2024-05-02T10:00:00Z");
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      if (/\/albums\/[^/]+\/tracks/.test(url)) clock += 30_000;
      return baseFetch(input as Request, init);
    }) as typeof fetch;

    const r2 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: "continue",
      albumBatch: 3,
      playlistBatch: 2,
      concurrency: 1,
      now: () => clock,
    });
    expect(r2.done).toBe(false);
    expect(r2.phase).toBe("albums");
    expect(r2.albumDone).toBe(2);
    expect(r2.albumTotal).toBe(3);
    expect(r2.playlistDone).toBe(0);
    expect(r2.label).toBe("Fetching album tracks 2/3…");

    const row2 = fake.getRow();
    expect(row2.syncState).toMatchObject({
      inProgress: true,
      pendingAlbums: ["a3"],
      pendingPlaylists: ["p1", "p2"],
      albumDone: 2,
    });
    expect(Object.keys(row2.data?.albumTracks ?? {}).sort()).toEqual([
      "a1",
      "a2",
    ]);
    expect(row2.data?.syncedAt).toBeNull();
    // Deadline reached before the playlist pool started → no playlist calls.
    expect(hits.filter((u) => u.includes("/playlists/"))).toHaveLength(0);

    // Call 3 (fresh 45 s budget): resumes and finishes the rest.
    const r3 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: "continue",
      albumBatch: 3,
      playlistBatch: 2,
      concurrency: 2,
      now: () => Date.parse("2024-05-02T11:00:00Z"),
    });
    expect(r3).toMatchObject({
      done: true,
      phase: "finalize",
      albumDone: 3,
      albumTotal: 3,
      playlistDone: 2,
      playlistTotal: 2,
    });
    expect(Object.keys(fake.getRow().data?.albumTracks ?? {}).sort()).toEqual([
      "a1",
      "a2",
      "a3",
    ]);
  });

  it("returns done:false immediately when the budget is already spent", async () => {
    mockSpotifyApi();
    const fake = makeFakeStore();
    const r = await runSnapshotSyncChunk({
      userId: "u1",
      session: makeSession(),
      store: fake.store,
      budgetMs: 0,
      now: () => 1000,
    });
    expect(r.done).toBe(false);
    expect(r.phase).toBe("summary");
    expect(r.label).toBe("Reading your library (liked songs)…");
    expect(fake.getRow().syncState?.summary).toMatchObject({
      section: "liked",
      likedOffset: 0,
    });
    expect(fake.getRow().data?.liked).toEqual([]);
  });

  it("runs out of time mid-summary and resumes from the persisted cursor", async () => {
    const hits: string[] = [];
    const totalLiked = 400; // 8 pages of 50
    const baseFetch = (async (input: unknown) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      hits.push(url);
      if (url.includes("/me/tracks")) {
        const offset = Number(new URL(url).searchParams.get("offset") ?? "0");
        const items: unknown[] = [];
        for (let i = offset; i < Math.min(totalLiked, offset + 50); i++) {
          items.push({ added_at: "x", track: spotifyTrackObj(`l${i}`, "a1") });
        }
        return json({ items, total: totalLiked, next: null });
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
                images: [],
                total_tracks: 1,
              },
            },
          ],
          total: 1,
          next: null,
        });
      }
      if (url.includes("/me/playlists")) {
        return json({
          items: [{ id: "p1", name: "Playlist p1", tracks: { total: 1 } }],
          total: 1,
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
      if (/\/albums\/[^/]+\/tracks/.test(url)) {
        return json({
          items: [spotifyTrackObj("at1", "a1")],
          total: 1,
          next: null,
        });
      }
      if (/\/playlists\/[^/]+\/items/.test(url)) {
        return json({
          items: [{ item: spotifyTrackObj("at1", "a1") }],
          total: 1,
          next: null,
        });
      }
      return json({}, 404);
    }) as typeof fetch;

    const fake = makeFakeStore();
    const session = makeSession();

    // Call 1: each request advances the clock 10 s; budget 45 s, 2 pages per
    // batch → three liked batches complete, then the deadline stops the chunk.
    let clock = 0;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      clock += 10_000;
      return baseFetch(input as Request, init);
    }) as typeof fetch;

    const r1 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      budgetMs: 45_000,
      summaryBatchPages: 2,
      concurrency: 2,
      now: () => clock,
    });
    expect(r1.done).toBe(false);
    expect(r1.phase).toBe("summary");
    expect(r1.label).toBe("Reading your library (liked 300/400)…");

    const row1 = fake.getRow();
    expect(row1.data?.liked).toHaveLength(300);
    expect(row1.data?.liked[0].id).toBe("l0");
    expect(row1.data?.liked[299].id).toBe("l299");
    expect(row1.data?.albums).toEqual([]);
    expect(row1.data?.syncedAt).toBeNull();
    expect(row1.syncedAt).toBeNull();
    expect(row1.syncState).toMatchObject({
      inProgress: true,
      summary: {
        section: "liked",
        likedOffset: 300,
        totals: { liked: 400 },
      },
    });
    expect(hits.some((u) => u.includes("/me/albums"))).toBe(false);
    // Only the 6 pages of the three completed batches were requested.
    expect(hits.filter((u) => u.includes("/me/tracks"))).toHaveLength(6);

    // Call 2: fresh budget, resumes at offset 300 → finishes liked (400 total,
    // in order) and reads the remaining sections, building pending lists.
    clock = 0;
    hits.length = 0;
    globalThis.fetch = baseFetch;
    const r2 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: "continue",
      budgetMs: 45_000,
      summaryBatchPages: 2,
      concurrency: 2,
      now: () => clock,
    });
    expect(r2.done).toBe(false);
    expect(r2.phase).toBe("summary");
    expect(r2.albumTotal).toBe(1);
    expect(r2.playlistTotal).toBe(1);
    const likedOffsets = hits
      .filter((u) => u.includes("/me/tracks"))
      .map((u) => new URL(u).searchParams.get("offset"));
    expect(likedOffsets.sort()).toEqual(["300", "350"]);

    const row2 = fake.getRow();
    expect(row2.data?.liked).toHaveLength(400);
    expect(row2.data?.liked[0].id).toBe("l0");
    expect(row2.data?.liked[399].id).toBe("l399");
    expect(row2.data?.counts).toEqual({
      liked: 400,
      albums: 1,
      playlists: 1,
      artists: 1,
      recent: 1,
    });
    expect(row2.syncState?.summary).toBeUndefined();
    expect(row2.syncState).toMatchObject({
      inProgress: true,
      pendingAlbums: ["a1"],
      pendingPlaylists: ["p1"],
      albumTotal: 1,
      playlistTotal: 1,
    });

    // Call 3: albums + playlists → finalize.
    const r3 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: "continue",
      concurrency: 2,
      now: () => Date.parse("2024-05-02T12:00:00Z"),
    });
    expect(r3).toMatchObject({
      done: true,
      phase: "finalize",
      syncedAt: "2024-05-02T12:00:00.000Z",
    });
  });

  it("throws instead of silently truncating when a summary page fails", async () => {
    const baseFetch = (async (input: unknown) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      if (url.includes("/me/tracks")) {
        const offset = Number(new URL(url).searchParams.get("offset") ?? "0");
        if (offset === 50) return json({ error: "boom" }, 500);
        const items: unknown[] = [];
        for (let i = offset; i < Math.min(120, offset + 50); i++) {
          items.push({ added_at: "x", track: spotifyTrackObj(`l${i}`, "a1") });
        }
        return json({ items, total: 120, next: null });
      }
      return json({ items: [], total: 0, next: null });
    }) as typeof fetch;
    globalThis.fetch = baseFetch;

    const fake = makeFakeStore();
    await expect(
      runSnapshotSyncChunk({
        userId: "u1",
        session: makeSession(),
        store: fake.store,
        now: () => 0,
      })
    ).rejects.toMatchObject({ status: 500 });
    // Nothing truncated was persisted.
    expect(fake.getRow().data).toBeNull();
    expect(fake.getSaves()).toBe(0);

    // Retrying with a working API completes the full 120 liked songs (in order).
    globalThis.fetch = (async (input: unknown) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      if (url.includes("/me/tracks")) {
        const offset = Number(new URL(url).searchParams.get("offset") ?? "0");
        const items: unknown[] = [];
        for (let i = offset; i < Math.min(120, offset + 50); i++) {
          items.push({ added_at: "x", track: spotifyTrackObj(`l${i}`, "a1") });
        }
        return json({ items, total: 120, next: null });
      }
      return json({ items: [], total: 0, next: null });
    }) as typeof fetch;
    const r = await runSnapshotSyncChunk({
      userId: "u1",
      session: makeSession(),
      store: fake.store,
      now: () => 0,
    });
    expect(r.done).toBe(true);
    const liked = fake.getRow().data?.liked ?? [];
    expect(liked).toHaveLength(120);
    expect(liked[0].id).toBe("l0");
    expect(liked[119].id).toBe("l119");
  });

  it("finalizes a partial snapshot when Spotify answers 429 QUOTA_EXCEEDED for album tracks", async () => {
    mockSpotifyApi({ quotaAlbums: true, quotaRetryAfterSec: "7200" });
    const fake = makeFakeStore();
    const session = makeSession();
    const t0 = Date.parse("2026-12-22T19:00:00Z");

    // Call 1: the summary list endpoints still work.
    const r1 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      albumBatch: 5,
      playlistBatch: 5,
      concurrency: 2,
      now: () => t0,
    });
    expect(r1).toMatchObject({
      done: false,
      phase: "summary",
      albumTotal: 3,
      playlistTotal: 2,
    });

    // Call 2: the album phase hits the quota. The pool stops WITHOUT sleeping
    // 7200 s, the ids stay pending, the playlist phase still runs, and the
    // partial snapshot finalizes (done + incomplete, inProgress closed).
    const r2 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: "continue",
      albumBatch: 5,
      playlistBatch: 5,
      concurrency: 2,
      now: () => t0 + 1000,
    });
    const until = new Date(t0 + 1000 + 7200 * 1000).toISOString();
    expect(r2).toMatchObject({
      done: true,
      phase: "finalize",
      incomplete: true,
      pendingAlbums: 3,
      pendingPlaylists: 0,
      rateLimitedUntil: until,
      syncedAt: new Date(t0 + 1000).toISOString(),
    });
    const row2 = fake.getRow();
    expect(row2.syncState).toMatchObject({
      inProgress: false,
      pendingAlbums: ["a1", "a2", "a3"],
      pendingPlaylists: [],
      rateLimitedUntil: until,
    });
    expect(row2.data?.albumTracks).toEqual({});
    // Playlists still hydrated despite the album quota.
    expect(row2.data?.playlistTracks.p1.map((t) => t.id)).toEqual([
      "at-a1-1",
      "pt-3",
    ]);
    expect(row2.data?.forbiddenPlaylists).toEqual({ p2: true });
    expect(row2.data?.syncedAt).toBe(new Date(t0 + 1000).toISOString());

    // The summary endpoint payload reports the pending album tracks + reset.
    const summary = buildSnapshotSummary(
      row2.data,
      row2.syncedAt,
      row2.syncState
    );
    expect(summary.hasSnapshot).toBe(true);
    expect(summary.pendingAlbumTracks).toBe(3);
    expect(summary.rateLimitedUntil).toBe(until);
    expect(summary.syncInProgress).toBe(false);
    expect(summary.trackTotal).toBeGreaterThan(0);

    // Call 3: while the window is in the future a new sync skips the album
    // phase entirely (no Spotify album call) and returns the same window.
    const hits: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      hits.push(url);
      return prevFetch(input as Request, init);
    }) as typeof fetch;
    const r3 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: null,
      albumBatch: 5,
      playlistBatch: 5,
      concurrency: 2,
      now: () => t0 + 60_000,
    });
    expect(r3).toMatchObject({
      done: true,
      incomplete: true,
      pendingAlbums: 3,
      rateLimitedUntil: until,
    });
    expect(hits.some((u) => u.includes("/albums/"))).toBe(false);
    expect(fake.getRow().syncState?.pendingAlbums).toEqual(["a1", "a2", "a3"]);

    // Call 4: after the quota resets (now > rateLimitedUntil) the next sync
    // resumes from pendingAlbums and fills every album track list.
    globalThis.fetch = prevFetch;
    mockSpotifyApi();
    const r4 = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: null,
      albumBatch: 5,
      playlistBatch: 5,
      concurrency: 2,
      now: () => t0 + 7200 * 1000 + 120_000,
    });
    expect(r4).toMatchObject({
      done: true,
      phase: "finalize",
      albumDone: 3,
      albumTotal: 3,
      pendingAlbums: 0,
    });
    expect(r4.incomplete).toBeUndefined();
    const row4 = fake.getRow();
    expect(Object.keys(row4.data?.albumTracks ?? {}).sort()).toEqual([
      "a1",
      "a2",
      "a3",
    ]);
    expect(row4.syncState).toMatchObject({
      inProgress: false,
      pendingAlbums: [],
      pendingPlaylists: [],
    });
    expect(row4.syncState?.rateLimitedUntil).toBeUndefined();
    const summary4 = buildSnapshotSummary(
      row4.data,
      row4.syncedAt,
      row4.syncState
    );
    expect(summary4.pendingAlbumTracks).toBe(0);
    expect(summary4.rateLimitedUntil).toBeNull();
  });

  it("retryAlbumTracks overrides an active quota window", async () => {
    mockSpotifyApi({ quotaAlbums: true, quotaRetryAfterSec: "7200" });
    const fake = makeFakeStore();
    const session = makeSession();
    const t0 = Date.parse("2026-12-22T19:00:00Z");

    await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      albumBatch: 5,
      playlistBatch: 5,
      concurrency: 2,
      now: () => t0,
    });
    await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: "continue",
      albumBatch: 5,
      playlistBatch: 5,
      concurrency: 2,
      now: () => t0 + 1000,
    });

    // Force the album phase inside the window → it calls Spotify again, still
    // quota-limited, and keeps everything pending.
    const hits: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      hits.push(url);
      return prevFetch(input as Request, init);
    }) as typeof fetch;
    const forced = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      cursor: null,
      retryAlbumTracks: true,
      albumBatch: 5,
      playlistBatch: 5,
      concurrency: 2,
      now: () => t0 + 60_000,
    });
    expect(hits.some((u) => u.includes("/albums/"))).toBe(true);
    expect(forced).toMatchObject({
      done: true,
      incomplete: true,
      pendingAlbums: 3,
    });
  });

  it("normalizes the persisted summary cursor safely", () => {
    expect(SYNC_CHUNK_BUDGET_MS).toBe(45_000);
    expect(normalizeSummaryProgress(null)).toBeNull();
    const state = normalizeSyncState({
      inProgress: true,
      pendingAlbums: [],
      pendingPlaylists: [],
      summary: {
        section: "albums",
        likedOffset: 300,
        albumsOffset: 50,
        totals: { liked: 400, albums: 60 },
      },
    });
    expect(state?.summary).toMatchObject({
      section: "albums",
      likedOffset: 300,
      albumsOffset: 50,
      playlistsOffset: 0,
      artistsAfter: null,
      recentDone: false,
      totals: { liked: 400, albums: 60, playlists: 0, artists: 0, recent: 0 },
    });
    // Garbage values degrade to a fresh summary cursor, not a crash.
    expect(
      normalizeSummaryProgress({ section: "bogus", likedOffset: -5 })
    ).toMatchObject({ section: "liked", likedOffset: 0 });
  });

  it("completes a full-size library (1761 liked / 616 albums / 151 playlists / 233 artists) in <50 s chunks", async () => {
    const totalLiked = 1761;
    const totalAlbums = 616;
    const totalPlaylists = 151;
    const totalArtists = 233;
    const totalRecent = 50;

    let clock = 0;
    // Simulated Spotify: 600 ms of wall clock per HTTP request. The clock only
    // advances, so each chunk's measured duration is a conservative bound.
    globalThis.fetch = (async (input: unknown) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      clock += 600;
      const parsed = new URL(url);

      if (parsed.pathname === "/v1/me/tracks") {
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        const items: unknown[] = [];
        for (let i = offset; i < Math.min(totalLiked, offset + 50); i++) {
          items.push({
            added_at: "x",
            track: spotifyTrackObj(`l${i}`, "alb-liked"),
          });
        }
        return json({ items, total: totalLiked, next: null });
      }
      if (parsed.pathname === "/v1/me/albums") {
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        const items: unknown[] = [];
        for (let i = offset; i < Math.min(totalAlbums, offset + 50); i++) {
          items.push({
            added_at: "x",
            album: {
              id: `a${i}`,
              name: `Album ${i}`,
              artists: [{ name: "Artist" }],
              images: [],
              total_tracks: 1,
            },
          });
        }
        return json({ items, total: totalAlbums, next: null });
      }
      if (parsed.pathname === "/v1/me/playlists") {
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        const items: unknown[] = [];
        for (let i = offset; i < Math.min(totalPlaylists, offset + 50); i++) {
          items.push({ id: `p${i}`, name: `Playlist ${i}`, tracks: { total: 1 } });
        }
        return json({ items, total: totalPlaylists, next: null });
      }
      if (parsed.pathname === "/v1/me/following") {
        const after = parsed.searchParams.get("after");
        const start = after ? Number(after.replace("ar", "")) + 1 : 0;
        const items: unknown[] = [];
        const end = Math.min(totalArtists, start + 50);
        for (let i = start; i < end; i++) {
          items.push({ id: `ar${i}`, name: `Artist ${i}` });
        }
        return json({
          artists: {
            items,
            total: totalArtists,
            next:
              end < totalArtists
                ? `https://api.spotify.com/v1/me/following?type=artist&limit=50&after=ar${end - 1}`
                : null,
          },
        });
      }
      if (parsed.pathname === "/v1/me/player/recently-played") {
        const items: unknown[] = [];
        for (let i = 0; i < totalRecent; i++) {
          items.push({
            played_at: "2024-05-01T10:00:00Z",
            track: spotifyTrackObj(`rec${i}`),
          });
        }
        return json({ items });
      }
      const albumMatch = parsed.pathname.match(/^\/v1\/albums\/([^/]+)\/tracks$/);
      if (albumMatch) {
        return json({
          items: [spotifyTrackObj(`at-${albumMatch[1]}`, albumMatch[1])],
          total: 1,
          next: null,
        });
      }
      const playlistMatch = parsed.pathname.match(
        /^\/v1\/playlists\/([^/]+)\/items$/
      );
      if (playlistMatch) {
        return json({
          items: [{ item: spotifyTrackObj(`pt-${playlistMatch[1]}`, "alb-x") }],
          total: 1,
          next: null,
        });
      }
      if (parsed.pathname.startsWith("/v1/playlists/")) {
        return json({ error: "forbidden" }, 403);
      }
      return json({}, 404);
    }) as typeof fetch;

    const fake = makeFakeStore();
    const session = makeSession();
    let cursor: string | null = null;
    const durations: number[] = [];
    let calls = 0;

    for (;;) {
      const startedAt = clock;
      const r = await runSnapshotSyncChunk({
        userId: "u1",
        session,
        store: fake.store,
        cursor,
        concurrency: 6,
        now: () => clock,
      });
      durations.push(clock - startedAt);
      calls++;
      if (r.done) break;
      cursor = "continue";
      if (calls > 40) throw new Error("sync loop did not converge");
    }

    // Every chunk returns well under Cloudflare's 100 s 524 (target < 50 s).
    expect(Math.max(...durations)).toBeLessThan(50_000);
    expect(calls).toBeGreaterThan(1);

    const row = fake.getRow();
    const summary = buildSnapshotSummary(row.data, row.syncedAt, row.syncState);
    expect(summary.hasSnapshot).toBe(true);
    expect(summary.counts).toEqual({
      liked: 1761,
      albums: 616,
      playlists: 151,
      artists: 233,
      recent: 50,
    });
    expect(Object.keys(summary.albumTrackCounts)).toHaveLength(616);
    expect(Object.values(summary.albumTrackCounts).every((n) => n === 1)).toBe(
      true
    );
    expect(Object.keys(summary.playlistTrackCounts)).toHaveLength(151);
    // 1761 liked + 616 album tracks + 151 playlist tracks, all unique ids.
    expect(summary.trackTotal).toBe(1761 + 616 + 151);
    expect(summary.syncInProgress).toBe(false);
  });
});

describe("sync percent helpers", () => {
  it("splits the summary phase into 0–30 % and hydration into 30–100 %", () => {
    const base = {
      albumDone: 0,
      albumTotal: 0,
      playlistDone: 0,
      playlistTotal: 0,
    };
    expect(
      overallSyncPercent({ ...base, phase: "summary", summaryFraction: 0 })
    ).toBe(0);
    expect(
      overallSyncPercent({ ...base, phase: "summary", summaryFraction: 0.5 })
    ).toBe(15);
    expect(
      overallSyncPercent({ ...base, phase: "summary", summaryFraction: 1 })
    ).toBe(30);

    // 24 of 61 hydrated items → 30 + floor(70 * 24/61) = 57.
    expect(
      overallSyncPercent({
        phase: "albums",
        albumDone: 24,
        albumTotal: 61,
        playlistDone: 0,
        playlistTotal: 0,
      })
    ).toBe(57);
    expect(
      overallSyncPercent({
        phase: "playlists",
        albumDone: 61,
        albumTotal: 61,
        playlistDone: 4,
        playlistTotal: 10,
      })
    ).toBe(30 + Math.floor((70 * 65) / 71));
    expect(
      overallSyncPercent({
        phase: "albums",
        albumDone: 61,
        albumTotal: 61,
        playlistDone: 10,
        playlistTotal: 10,
      })
    ).toBe(100);
    expect(
      overallSyncPercent({
        phase: "finalize",
        done: true,
        albumDone: 61,
        albumTotal: 61,
        playlistDone: 10,
        playlistTotal: 10,
      })
    ).toBe(100);
  });

  it("measures the summary phase as five equal sections", () => {
    const empty = {
      section: "liked" as const,
      likedOffset: 0,
      albumsOffset: 0,
      playlistsOffset: 0,
      artistsAfter: null,
      recentDone: false,
      totals: { liked: 1000, albums: 500, playlists: 100, artists: 50, recent: 50 },
    };
    expect(summaryProgressFraction(empty)).toBe(0);
    expect(
      summaryProgressFraction({ ...empty, likedOffset: 500 })
    ).toBeCloseTo(0.1);
    expect(
      summaryProgressFraction({ ...empty, section: "albums", likedOffset: 1000 })
    ).toBeCloseTo(0.2);
    expect(
      summaryProgressFraction({
        ...empty,
        section: "done",
        likedOffset: 1000,
      })
    ).toBe(1);
  });

  it("a real sync loop carries a percent that only grows and ends at 100", async () => {
    mockSpotifyApi();
    const fake = makeFakeStore();
    const session = makeSession();
    const now = () => Date.parse("2024-05-02T10:00:00Z");

    const percents: number[] = [];
    let r = await runSnapshotSyncChunk({
      userId: "u1",
      session,
      store: fake.store,
      albumBatch: 1,
      playlistBatch: 1,
      concurrency: 1,
      now,
    });
    for (let calls = 0; calls < 20; calls++) {
      expect(typeof r.percent).toBe("number");
      percents.push(r.percent as number);
      if (r.done) break;
      r = await runSnapshotSyncChunk({
        userId: "u1",
        session,
        store: fake.store,
        cursor: "continue",
        albumBatch: 1,
        playlistBatch: 1,
        concurrency: 1,
        now,
      });
    }

    expect(percents.length).toBeGreaterThan(2);
    expect(percents[0]).toBeLessThanOrEqual(30);
    for (let i = 1; i < percents.length; i++) {
      expect(percents[i]).toBeGreaterThanOrEqual(percents[i - 1]);
    }
    expect(percents[percents.length - 1]).toBe(100);
  });
});
