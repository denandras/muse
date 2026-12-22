/**
 * Reader UI tests for /reader (src/app/reader/page.tsx) — snapshot mode.
 *
 * Mocks the /api/spotify/snapshot/* routes and asserts:
 *   - the page loads from the snapshot summary + paginated tracks only
 *     (no /api/spotify/everything, no per-album / per-playlist fan-out)
 *   - summary counts render and the Everything tab lists the deduped tracks
 *   - every item has an "Open in Spotify" link (target=_blank, rel=noopener)
 *   - albums fetch their stored track chunk lazily on expand (bonus/deluxe)
 *   - forbidden playlists show the Open in Spotify fallback row without a fetch
 *   - there are no Play / Pause / play-everything controls anywhere
 *   - a 401 shows the prominent Reconnect state
 *   - no snapshot → empty-state card + auto-started Sync loop
 *   - the Sync button runs the POST sync loop, shows progress, then reloads
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import LibraryPage from "@/app/reader/page";

const originalFetch = globalThis.fetch;

/** A quota reset ~2 h from now, so the notice always sees a future moment. */
function futureResetIso(): string {
  return new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
}


function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function readerTrack(id: string, name: string, album = "", albumId = "") {
  return {
    id,
    name,
    artist: "Test Artist",
    album,
    album_id: albumId,
    cover_url: null,
    duration_ms: 185000,
  };
}

const ALBUM_ONE = {
  id: "a1",
  name: "Alb One",
  artist: "Test Artist",
  cover_url: null,
  release_date: "2020-01-01",
  album_type: "album",
  total_tracks: 3,
  added_at: null,
};

const PLAYLIST_OWNED = {
  id: "p1",
  name: "Owned Mix",
  owner: "Me",
  cover_url: null,
  track_count: 2,
  public: true,
  collaborative: false,
  description: null,
};

const PLAYLIST_FOLLOWED = {
  id: "p2",
  name: "Followed Mix",
  owner: "Other",
  cover_url: null,
  track_count: 5,
  public: true,
  collaborative: false,
  description: null,
};

const ALL_TRACKS = [
  readerTrack("t1", "Shared Song", "Alb One", "a1"),
  readerTrack("t2", "Liked Only", "Alb Two", "a2"),
  readerTrack("t3", "Bonus Track", "Alb One", "a1"),
  readerTrack("t4", "Deluxe Bonus", "Alb One", "a1"),
  readerTrack("p1t", "Playlist Song", "Pl Alb", "pa"),
];

function snapshotSummary(overrides: Record<string, unknown> = {}) {
  return {
    hasSnapshot: true,
    counts: { liked: 2, albums: 1, playlists: 2, artists: 1, recent: 1 },
    albums: [ALBUM_ONE],
    playlists: [PLAYLIST_OWNED, PLAYLIST_FOLLOWED],
    artists: [
      {
        id: "ar1",
        name: "Followed Artist",
        image_url: null,
        genres: ["indie"],
        followers: 100,
      },
    ],
    recent: [
      {
        ...readerTrack("r1", "Recent Song", "Recent Alb", "ra"),
        played_at: "2024-05-01T10:00:00.000Z",
      },
    ],
    forbiddenPlaylists: { p2: true },
    albumTrackCounts: { a1: 3 },
    playlistTrackCounts: { p1: 2, p2: 0 },
    trackTotal: 5,
    syncedAt: "2024-05-02T10:00:00.000Z",
    syncInProgress: false,
    ...overrides,
  };
}

interface MockOptions {
  expire?: boolean;
  firstSummaryNoSnapshot?: boolean;
  syncResponses?: Array<Record<string, unknown>>;
  /** Gate the Nth sync POST (1-based) until releaseSync() is called. */
  deferSyncCall?: number;
  /** Serve the flat tracks in 3 pages instead of one. */
  pagedTracks?: boolean;
  /** Answer the first N sync POSTs with a Cloudflare-style 524. */
  syncHttpFailures?: number;
  /** Extra fields merged into the snapshot summary response. */
  summaryOverrides?: Record<string, unknown>;
  /** Album track lists are not in the snapshot yet (quota pending). */
  albumTracksMissing?: boolean;
}

function wantedUrl(input: unknown): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.toString()
      : (input as Request).url;
}

function mockSnapshotApi(options: MockOptions = {}) {
  const calls: string[] = [];
  const syncBodies: Array<{ cursor?: string | null }> = [];
  let summaryCalls = 0;
  let syncCall = 0;
  let syncAttempts = 0;
  let releaseSync: (() => void) | null = null;
  const syncQueue = options.syncResponses ?? [
    {
      done: true,
      phase: "finalize",
      albumDone: 1,
      albumTotal: 1,
      playlistDone: 2,
      playlistTotal: 2,
      counts: { liked: 2, albums: 1, playlists: 2, artists: 1, recent: 1 },
      syncedAt: "2024-05-02T11:00:00.000Z",
    },
  ];
  const deferredGate = new Promise<void>((resolve) => {
    releaseSync = resolve;
  });

  globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = wantedUrl(input);
    calls.push(url);
    if (options.expire) {
      return jsonResponse(
        { error: "Spotify session expired — please reconnect", sessionExpired: true },
        401
      );
    }
    if (url.startsWith("/api/spotify/snapshot/summary")) {
      summaryCalls++;
      const noSnapshot =
        options.firstSummaryNoSnapshot && summaryCalls === 1;
      return jsonResponse(
        noSnapshot
          ? { ...snapshotSummary(), hasSnapshot: false, syncedAt: null }
          : { ...snapshotSummary(), ...(options.summaryOverrides ?? {}) }
      );
    }
    if (url.startsWith("/api/spotify/snapshot/tracks")) {
      if (options.pagedTracks) {
        const offset = Number(
          new URL(url, "http://x").searchParams.get("offset") ?? "0"
        );
        const slices: Record<number, typeof ALL_TRACKS> = {
          0: ALL_TRACKS.slice(0, 2),
          2000: ALL_TRACKS.slice(2, 4),
          4000: ALL_TRACKS.slice(4),
        };
        const items = slices[offset] ?? [];
        const total = 4001;
        return jsonResponse({
          items,
          total,
          offset,
          limit: 2000,
          hasMore: offset + 2000 < total,
        });
      }
      return jsonResponse({
        items: ALL_TRACKS,
        total: ALL_TRACKS.length,
        offset: 0,
        limit: 2000,
        hasMore: false,
      });
    }
    if (url.startsWith("/api/spotify/snapshot/album-tracks")) {
      if (options.albumTracksMissing) {
        return jsonResponse({ tracksByAlbum: {}, missing: ["a1"] });
      }
      return jsonResponse({
        tracksByAlbum: {
          a1: [
            { ...readerTrack("t1", "Shared Song", "Alb One", "a1"), track_number: 1 },
            { ...readerTrack("t3", "Bonus Track", "Alb One", "a1"), track_number: 2 },
            { ...readerTrack("t4", "Deluxe Bonus", "Alb One", "a1"), track_number: 3 },
          ],
        },
        missing: [],
      });
    }
    if (url.startsWith("/api/spotify/snapshot/playlist-tracks")) {
      if (url.includes("p2")) {
        return jsonResponse({
          tracksByPlaylist: { p2: [] },
          forbidden: { p2: true },
          missing: [],
        });
      }
      return jsonResponse({
        tracksByPlaylist: {
          p1: [
            readerTrack("t2", "Liked Only", "Alb Two", "a2"),
            readerTrack("p1t", "Playlist Song", "Pl Alb", "pa"),
          ],
        },
        forbidden: {},
        missing: [],
      });
    }
    if (url === "/api/spotify/snapshot/sync" && init?.method === "POST") {
      const body = init.body ? (JSON.parse(String(init.body)) as { cursor?: string | null }) : {};
      syncBodies.push(body);
      syncAttempts++;
      if (options.syncHttpFailures && syncAttempts <= options.syncHttpFailures) {
        return new Response("<html><body>524: A timeout occurred</body></html>", {
          status: 524,
          headers: { "content-type": "text/html" },
        });
      }
      const response = syncQueue[Math.min(syncCall, syncQueue.length - 1)];
      syncCall++;
      if (options.deferSyncCall === syncCall) {
        await deferredGate;
      }
      return jsonResponse(response);
    }
    return jsonResponse({ error: "not found" }, 404);
  }) as typeof fetch;

  return {
    calls,
    syncBodies,
    getSummaryCalls: () => summaryCalls,
    getSyncAttempts: () => syncAttempts,
    releaseSync: () => releaseSync?.(),
  };
}

beforeEach(() => {
  mockSnapshotApi();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("LibraryPage — snapshot reader", () => {
  it("renders counts and the deduped Everything list from the snapshot only (no live fan-out)", async () => {
    const api = mockSnapshotApi();
    render(<LibraryPage />);

    await screen.findByText("2 liked");
    expect(screen.getByText("1 albums")).toBeInTheDocument();
    expect(screen.getByText("2 playlists")).toBeInTheDocument();
    expect(screen.getByText("1 artists")).toBeInTheDocument();
    expect(screen.getByText("1 recently played")).toBeInTheDocument();
    expect(screen.getByText(/Synced /)).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText("Bonus Track")).toBeInTheDocument();
      expect(screen.getByText("Deluxe Bonus")).toBeInTheDocument();
      expect(screen.getByText("Playlist Song")).toBeInTheDocument();
    });

    expect(screen.getAllByText("Shared Song")).toHaveLength(1);
    expect(screen.getAllByText("Liked Only")).toHaveLength(1);

    // 5 deduped tracks = 5 row links on the Everything tab.
    const links = screen.getAllByRole("link", { name: "Open in Spotify" });
    expect(links).toHaveLength(5);
    for (const link of links) {
      expect(link.getAttribute("href")).toMatch(
        /^https:\/\/open\.spotify\.com\/(track|album|playlist|artist)\//
      );
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener");
    }

    // No playback controls anywhere in the reader.
    expect(screen.queryByRole("button", { name: "Play" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
    expect(screen.queryByText(/play all/i)).toBeNull();

    // Only snapshot endpoints were called — a handful, no live fan-out.
    expect(api.calls.length).toBeLessThanOrEqual(4);
    for (const url of api.calls) {
      expect(url.startsWith("/api/spotify/snapshot/")).toBe(true);
    }
    expect(api.calls.some((u) => u.includes("/api/spotify/everything"))).toBe(false);
    expect(api.calls.some((u) => u.includes("/api/spotify/albums/"))).toBe(false);
    expect(api.calls.some((u) => u.includes("/api/spotify/playlist-tracks"))).toBe(false);
  });

  it("expands albums lazily with bonus tracks, shows forbidden-playlist fallback, artists and recent", async () => {
    const api = mockSnapshotApi();
    render(<LibraryPage />);
    await screen.findByText("2 liked");
    await waitFor(() =>
      expect(screen.getByText("Playlist Song")).toBeInTheDocument()
    );

    // Albums tab — tracks are fetched on expand, not on load.
    const beforeExpand = api.calls.length;
    fireEvent.click(screen.getByRole("tab", { name: "Albums" }));
    const albumName = await screen.findByText("Alb One");
    expect(albumName).toBeInTheDocument();
    expect(api.calls.length).toBe(beforeExpand);
    fireEvent.click(screen.getByRole("button", { name: "Expand album" }));
    expect(await screen.findByText("Bonus Track")).toBeInTheDocument();
    expect(screen.getByText("Deluxe Bonus")).toBeInTheDocument();
    expect(
      api.calls.some((u) => u.startsWith("/api/spotify/snapshot/album-tracks"))
    ).toBe(true);

    // Playlists tab — followed playlist is forbidden in the snapshot → fallback row
    fireEvent.click(screen.getByRole("tab", { name: "Playlists" }));
    expect(await screen.findByText("Followed Mix")).toBeInTheDocument();
    const expandButtons = screen.getAllByRole("button", {
      name: "Expand playlist",
    });
    expect(expandButtons).toHaveLength(2);
    const callsBeforeForbidden = api.calls.length;
    fireEvent.click(expandButtons[1]);
    expect(await screen.findByText(/followed playlist/i)).toBeInTheDocument();
    // No playlist-tracks request needed for a snapshot-forbidden playlist.
    expect(api.calls.length).toBe(callsBeforeForbidden);
    const playlistLinks = screen
      .getAllByRole("link", { name: "Open in Spotify" })
      .map((a) => a.getAttribute("href"));
    expect(playlistLinks).toContain("https://open.spotify.com/playlist/p2");

    // Owned playlist expands from its snapshot chunk.
    fireEvent.click(expandButtons[0]);
    expect(await screen.findByText("Playlist Song")).toBeInTheDocument();

    // Artists tab
    fireEvent.click(screen.getByRole("tab", { name: "Artists" }));
    expect(await screen.findByText("Followed Artist")).toBeInTheDocument();
    expect(
      screen
        .getAllByRole("link", { name: "Open in Spotify" })
        .map((a) => a.getAttribute("href"))
    ).toContain("https://open.spotify.com/artist/ar1");

    // Recently played tab
    fireEvent.click(screen.getByRole("tab", { name: "Recently played" }));
    expect(await screen.findByText("Recent Song")).toBeInTheDocument();
    expect(
      screen
        .getAllByRole("link", { name: "Open in Spotify" })
        .map((a) => a.getAttribute("href"))
    ).toContain("https://open.spotify.com/track/r1");
  });

  it("loads the Everything list page by page from /snapshot/tracks", async () => {
    const api = mockSnapshotApi({ pagedTracks: true });
    render(<LibraryPage />);

    await screen.findByText("2 liked");
    await waitFor(() => {
      expect(screen.getByText("Playlist Song")).toBeInTheDocument();
    });
    expect(screen.getByText("Shared Song")).toBeInTheDocument();
    expect(screen.getByText("Bonus Track")).toBeInTheDocument();
    expect(screen.getByText("Deluxe Bonus")).toBeInTheDocument();
    expect(screen.getByText("5 tracks")).toBeInTheDocument();

    const trackCalls = api.calls.filter((u) =>
      u.startsWith("/api/spotify/snapshot/tracks")
    );
    expect(trackCalls).toEqual([
      "/api/spotify/snapshot/tracks?offset=0&limit=2000",
      "/api/spotify/snapshot/tracks?offset=2000&limit=2000",
      "/api/spotify/snapshot/tracks?offset=4000&limit=2000",
    ]);
  });

  it("shows the prominent Spotify session expired + Reconnect state on 401", async () => {
    mockSnapshotApi({ expire: true });
    render(<LibraryPage />);
    expect(
      await screen.findByText("Spotify session expired")
    ).toBeInTheDocument();
    const reconnect = screen.getByRole("link", { name: /Reconnect Spotify/i });
    expect(reconnect.getAttribute("href")).toBe("/api/spotify/auth");
    expect(screen.getByText(/couldn't be refreshed/i)).toBeInTheDocument();
  });

  it("shows the no-snapshot empty state and auto-starts the sync loop once", async () => {
    const api = mockSnapshotApi({
      firstSummaryNoSnapshot: true,
      deferSyncCall: 1,
      syncResponses: [
        {
          done: false,
          phase: "summary",
          albumDone: 0,
          albumTotal: 1,
          playlistDone: 0,
          playlistTotal: 2,
          counts: { liked: 2, albums: 1, playlists: 2, artists: 1, recent: 1 },
        },
        {
          done: false,
          phase: "albums",
          albumDone: 1,
          albumTotal: 1,
          playlistDone: 2,
          playlistTotal: 2,
        },
        {
          done: true,
          phase: "finalize",
          albumDone: 1,
          albumTotal: 1,
          playlistDone: 2,
          playlistTotal: 2,
          syncedAt: "2024-05-02T11:00:00.000Z",
        },
      ],
    });
    render(<LibraryPage />);

    // Empty-state card stays while the first sync chunk is in flight.
    await waitFor(() =>
      expect(
        screen.getByText("No snapshot yet — Sync your Spotify library")
      ).toBeInTheDocument()
    );
    await waitFor(() => expect(api.syncBodies[0]).toEqual({ cursor: null }));
    expect(api.getSummaryCalls()).toBe(1);

    api.releaseSync();

    // Auto-sync finished and the snapshot reloaded → counts render.
    await screen.findByText("2 liked");
    expect(api.syncBodies[1]).toEqual({ cursor: "continue" });
    expect(api.syncBodies[2]).toEqual({ cursor: "continue" });
    expect(api.syncBodies).toHaveLength(3);
    expect(api.getSummaryCalls()).toBe(2);
  });

  it("shows a percentage and progress bar while the first sync runs", async () => {
    const api = mockSnapshotApi({
      firstSummaryNoSnapshot: true,
      deferSyncCall: 2,
      syncResponses: [
        {
          done: false,
          phase: "summary",
          albumDone: 0,
          albumTotal: 1,
          playlistDone: 0,
          playlistTotal: 2,
          label: "Reading your library (liked 900/1761)…",
          percent: 7,
        },
        {
          done: true,
          phase: "finalize",
          albumDone: 1,
          albumTotal: 1,
          playlistDone: 2,
          playlistTotal: 2,
          percent: 100,
          syncedAt: "2024-05-02T11:00:00.000Z",
        },
      ],
    });
    render(<LibraryPage />);

    const bar = await screen.findByRole("progressbar", {
      name: "Sync progress",
    });
    expect(bar).toHaveAttribute("aria-valuenow", "7");
    expect(screen.getByText("7%")).toBeInTheDocument();
    expect(
      screen.getByText("No snapshot yet — Sync your Spotify library")
    ).toBeInTheDocument();

    api.releaseSync();
    await screen.findByText("2 liked");
  });

  it("Sync button runs the POST loop, shows album progress and reloads after done", async () => {
    const api = mockSnapshotApi({
      deferSyncCall: 2,
      syncResponses: [
        {
          done: false,
          phase: "albums",
          albumDone: 240,
          albumTotal: 616,
          playlistDone: 10,
          playlistTotal: 151,
        },
        {
          done: true,
          phase: "finalize",
          albumDone: 616,
          albumTotal: 616,
          playlistDone: 151,
          playlistTotal: 151,
          syncedAt: "2024-05-02T12:00:00.000Z",
        },
      ],
    });
    render(<LibraryPage />);
    await screen.findByText("2 liked");
    const summaryBefore = api.getSummaryCalls();

    const syncButton = screen.getByRole("button", {
      name: "Sync Spotify library",
    });
    fireEvent.click(syncButton);

    // In-flight: progress text visible, button disabled.
    expect(await screen.findByText("Syncing albums 240/616…")).toBeInTheDocument();
    expect(syncButton).toBeDisabled();
    expect(api.syncBodies[0]).toEqual({ cursor: null });

    api.releaseSync();

    await waitFor(() => expect(api.getSummaryCalls()).toBe(summaryBefore + 1));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Sync Spotify library" })
      ).not.toBeDisabled()
    );
    expect(api.syncBodies[1]).toEqual({ cursor: "continue" });
  });

  it("shows the summary-phase progress label (Reading your library…) while the summary runs", async () => {
    const api = mockSnapshotApi({
      deferSyncCall: 2,
      syncResponses: [
        {
          done: false,
          phase: "summary",
          albumDone: 0,
          albumTotal: 0,
          playlistDone: 0,
          playlistTotal: 0,
          label: "Reading your library (liked 900/1761)…",
        },
        {
          done: false,
          phase: "summary",
          albumDone: 0,
          albumTotal: 616,
          playlistDone: 0,
          playlistTotal: 151,
          label: "Reading your library (saved albums 200/616)…",
        },
        {
          done: true,
          phase: "finalize",
          albumDone: 616,
          albumTotal: 616,
          playlistDone: 151,
          playlistTotal: 151,
          syncedAt: "2024-05-02T14:00:00.000Z",
        },
      ],
    });
    render(<LibraryPage />);
    await screen.findByText("2 liked");

    fireEvent.click(
      screen.getByRole("button", { name: "Sync Spotify library" })
    );
    expect(
      await screen.findByText("Reading your library (liked 900/1761)…")
    ).toBeInTheDocument();

    api.releaseSync();
    await waitFor(() => expect(api.getSummaryCalls()).toBe(2));
  });

  it("falls back to 'Reading your library…' for a summary chunk without a label", async () => {
    const api = mockSnapshotApi({
      deferSyncCall: 2,
      syncResponses: [
        {
          done: false,
          phase: "summary",
          albumDone: 0,
          albumTotal: 0,
          playlistDone: 0,
          playlistTotal: 0,
        },
        {
          done: false,
          phase: "summary",
          albumDone: 0,
          albumTotal: 1,
          playlistDone: 0,
          playlistTotal: 2,
        },
        {
          done: true,
          phase: "finalize",
          albumDone: 1,
          albumTotal: 1,
          playlistDone: 2,
          playlistTotal: 2,
          syncedAt: "2024-05-02T14:00:00.000Z",
        },
      ],
    });
    render(<LibraryPage />);
    await screen.findByText("2 liked");
    fireEvent.click(
      screen.getByRole("button", { name: "Sync Spotify library" })
    );
    expect(
      await screen.findByText("Reading your library…")
    ).toBeInTheDocument();
    api.releaseSync();
    await waitFor(() => expect(api.getSummaryCalls()).toBe(2));
  });

  it("keeps looping when a chunk 524s once and succeeds on retry", async () => {
    vi.useFakeTimers();
    try {
      const api = mockSnapshotApi({
        syncHttpFailures: 1,
        syncResponses: [
          {
            done: true,
            phase: "finalize",
            albumDone: 1,
            albumTotal: 1,
            playlistDone: 2,
            playlistTotal: 2,
            syncedAt: "2024-05-02T15:00:00.000Z",
          },
        ],
      });
      render(<LibraryPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("2 liked")).toBeInTheDocument();
      const summaryBefore = api.getSummaryCalls();

      fireEvent.click(
        screen.getByRole("button", { name: "Sync Spotify library" })
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(api.getSyncAttempts()).toBe(1);

      // Retry after the 2 s backoff succeeds → summary reloads, button re-enabled.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(api.getSyncAttempts()).toBe(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(api.getSummaryCalls()).toBe(summaryBefore + 1);
      expect(
        screen.getByRole("button", { name: "Sync Spotify library" })
      ).not.toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a failing chunk 3 times (2 s backoff) before showing Sync failed", async () => {
    vi.useFakeTimers();
    try {
      const api = mockSnapshotApi({ syncHttpFailures: 99 });
      render(<LibraryPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("2 liked")).toBeInTheDocument();

      fireEvent.click(
        screen.getByRole("button", { name: "Sync Spotify library" })
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(api.getSyncAttempts()).toBe(1);

      // Still waiting inside the 2 s backoff.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(api.getSyncAttempts()).toBe(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(api.getSyncAttempts()).toBe(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(api.getSyncAttempts()).toBe(3);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("Sync failed (524)")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Sync Spotify library" })
      ).not.toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says 'tomorrow at HH:MM' when the quota reset falls on the next day", async () => {
    const tomorrowNoon = new Date();
    tomorrowNoon.setDate(tomorrowNoon.getDate() + 1);
    tomorrowNoon.setHours(12, 0, 0, 0);
    mockSnapshotApi({
      summaryOverrides: {
        pendingAlbumTracks: 1,
        rateLimitedUntil: tomorrowNoon.toISOString(),
      },
    });
    render(<LibraryPage />);
    await screen.findByText("2 liked");

    const notice = await screen.findByRole("status");
    expect(notice.textContent).toContain("Spotify resets tomorrow at 12:00");
  });

  it("answers 'press Sync again later' when the stored reset time is already past", async () => {
    mockSnapshotApi({
      summaryOverrides: {
        pendingAlbumTracks: 1,
        rateLimitedUntil: "2024-05-03T14:10:00.000Z",
      },
    });
    render(<LibraryPage />);
    await screen.findByText("2 liked");

    const notice = await screen.findByRole("status");
    expect(notice.textContent).toContain(
      "Press Sync again later to fill them in."
    );
  });

  it("shows a calm quota notice with the reset time when album track lists are pending", async () => {
    mockSnapshotApi({
      summaryOverrides: {
        pendingAlbumTracks: 1,
        rateLimitedUntil: futureResetIso(),
      },
    });
    render(<LibraryPage />);
    await screen.findByText("2 liked");

    const notice = await screen.findByRole("status");
    expect(notice.textContent).toContain(
      "Spotify quota reached — album track lists are pending (1/1)."
    );
    expect(notice.textContent).toMatch(
      /Spotify resets (at \d{2}:\d{2}|tomorrow at \d{2}:\d{2}) — press Sync then to fill them in\./
    );
    // Calm notice, not an error state.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Sync failed/i)).toBeNull();
    // The Everything list still renders from the snapshot.
    await waitFor(() =>
      expect(screen.getByText("Playlist Song")).toBeInTheDocument()
    );
  });

  it("pressing Sync inside an active quota window returns done+incomplete, keeps the notice and does not loop", async () => {
    const api = mockSnapshotApi({
      summaryOverrides: {
        pendingAlbumTracks: 1,
        rateLimitedUntil: futureResetIso(),
      },
      syncResponses: [
        {
          done: true,
          phase: "finalize",
          incomplete: true,
          pendingAlbums: 1,
          pendingPlaylists: 0,
          rateLimitedUntil: futureResetIso(),
          albumDone: 0,
          albumTotal: 1,
          playlistDone: 2,
          playlistTotal: 2,
          syncedAt: "2024-05-02T16:00:00.000Z",
        },
      ],
    });
    render(<LibraryPage />);
    await screen.findByText("2 liked");
    const summaryBefore = api.getSummaryCalls();

    fireEvent.click(
      screen.getByRole("button", { name: "Sync Spotify library" })
    );
    await waitFor(() => expect(api.getSummaryCalls()).toBe(summaryBefore + 1));

    // One POST (done:true) → the loop stops, the button re-enables and the
    // notice is still there with the same reset time.
    expect(api.getSyncAttempts()).toBe(1);
    expect(
      screen.getByRole("button", { name: "Sync Spotify library" })
    ).not.toBeDisabled();
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("Spotify quota reached");
    expect(notice.textContent).toMatch(
      /Spotify resets (at \d{2}:\d{2}|tomorrow at \d{2}:\d{2})/
    );
    expect(screen.queryByText(/Sync failed/i)).toBeNull();
  });

  it("shows a pending-quota row (not an error) when an album's track list is missing", async () => {
    mockSnapshotApi({
      summaryOverrides: {
        pendingAlbumTracks: 1,
        rateLimitedUntil: futureResetIso(),
        albumTrackCounts: { a1: 0 },
      },
      albumTracksMissing: true,
    });
    render(<LibraryPage />);
    await screen.findByText("2 liked");

    fireEvent.click(screen.getByRole("tab", { name: "Albums" }));
    await screen.findByText("Alb One");
    fireEvent.click(screen.getByRole("button", { name: "Expand album" }));

    expect(
      await screen.findByText(
        /Track list pending — Spotify quota \(resets (at \d{2}:\d{2}|tomorrow at \d{2}:\d{2})\)/
      )
    ).toBeInTheDocument();
    expect(
      screen
        .getAllByRole("link", { name: "Open in Spotify" })
        .map((a) => a.getAttribute("href"))
    ).toContain("https://open.spotify.com/album/a1");
    // Not the generic error fallback.
    expect(screen.queryByText(/couldn't be listed/i)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
