/**
 * Reader UI smoke tests for /library (src/app/library/page.tsx).
 *
 * Mocks the /api/spotify/* routes and asserts:
 *   - summary counts render
 *   - the default Everything tab lists tracks across liked + album + playlist
 *     sources, de-duplicated by Spotify track id
 *   - every item has an "Open in Spotify" link (target=_blank, rel=noopener)
 *     using https://open.spotify.com/{type}/{id}
 *   - albums expand to their tracks including bonus/deluxe entries
 *   - followed (forbidden) playlists show the Open in Spotify fallback row
 *   - there are no Play / Pause / Play all controls anywhere
 *   - a 401 from /api/spotify/everything shows the prominent Reconnect state
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import LibraryPage from "@/app/library/page";

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function readerTrack(
  id: string,
  name: string,
  album = "",
  albumId = ""
) {
  return {
    id,
    uri: `spotify:track:${id}`,
    name,
    artist: "Test Artist",
    album,
    album_id: albumId,
    cover_url: null,
    duration_ms: 185000,
  };
}

function mockReaderApi(overrides: { expire?: boolean } = {}) {
  const wanted = (input: unknown) =>
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : (input as Request).url;

  globalThis.fetch = vi.fn(async (input: unknown) => {
    const url = wanted(input);
    if (overrides.expire) {
      return jsonResponse(
        { error: "Spotify session expired — please reconnect", sessionExpired: true },
        401
      );
    }
    if (url === "/api/spotify/everything") {
      return jsonResponse({
        counts: {
          liked: 2,
          albums: 1,
          playlists: 2,
          artists: 1,
          recent: 1,
        },
        liked: {
          items: [
            readerTrack("t1", "Shared Song", "Alb One", "a1"),
            readerTrack("t2", "Liked Only", "Alb Two", "a2"),
          ],
          total: 2,
        },
        albums: {
          items: [
            {
              id: "a1",
              name: "Alb One",
              artist: "Test Artist",
              cover_url: null,
              release_date: "2020-01-01",
              album_type: "album",
              total_tracks: 3,
              added_at: null,
            },
          ],
          total: 1,
        },
        playlists: {
          items: [
            {
              id: "p1",
              name: "Owned Mix",
              owner: "Me",
              cover_url: null,
              track_count: 2,
              public: true,
              collaborative: false,
              description: null,
            },
            {
              id: "p2",
              name: "Followed Mix",
              owner: "Other",
              cover_url: null,
              track_count: 5,
              public: true,
              collaborative: false,
              description: null,
            },
          ],
          total: 2,
        },
        artists: {
          items: [
            {
              id: "ar1",
              name: "Followed Artist",
              image_url: null,
              genres: ["indie"],
              followers: 100,
            },
          ],
          total: 1,
        },
        recent: {
          items: [
            {
              ...readerTrack("r1", "Recent Song", "Recent Alb", "ra"),
              played_at: "2024-05-01T10:00:00.000Z",
            },
          ],
          total: 1,
        },
      });
    }
    if (url.includes("/api/spotify/albums/a1/tracks")) {
      return jsonResponse({
        album_id: "a1",
        tracks: [
          { ...readerTrack("t1", "Shared Song"), track_number: 1, disc_number: 1 },
          { ...readerTrack("t3", "Bonus Track"), track_number: 2, disc_number: 1 },
          { ...readerTrack("t4", "Deluxe Bonus"), track_number: 3, disc_number: 1 },
        ],
        total: 3,
      });
    }
    if (url.includes("/api/spotify/playlist-tracks?playlist_id=p1")) {
      return jsonResponse({
        tracks: [
          readerTrack("t2", "Liked Only", "Alb Two", "a2"),
          readerTrack("p1t", "Playlist Song", "Pl Alb", "pa"),
        ],
        forbidden: false,
        followed: false,
        total: 2,
      });
    }
    if (url.includes("/api/spotify/playlist-tracks?playlist_id=p2")) {
      return jsonResponse({ tracks: [], forbidden: true, followed: true, total: 0 });
    }
    return jsonResponse({ error: "not found" }, 404);
  }) as typeof fetch;
}

beforeEach(() => {
  mockReaderApi();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("LibraryPage — Spotify reader", () => {
  it("shows counts, deduped everything list, Open-in-Spotify links, and no play controls", async () => {
    render(<LibraryPage />);

    await screen.findByText("2 liked");
    expect(screen.getByText("1 albums")).toBeInTheDocument();
    expect(screen.getByText("2 playlists")).toBeInTheDocument();
    expect(screen.getByText("1 artists")).toBeInTheDocument();
    expect(screen.getByText("1 recently played")).toBeInTheDocument();

    // Wait for background album + playlist track hydration.
    await waitFor(() => {
      expect(screen.getByText("Bonus Track")).toBeInTheDocument();
      expect(screen.getByText("Deluxe Bonus")).toBeInTheDocument();
      expect(screen.getByText("Playlist Song")).toBeInTheDocument();
    });

    // Everything tab: liked + album tracks + playlist tracks, deduped by id.
    expect(screen.getAllByText("Shared Song")).toHaveLength(1);
    expect(screen.getAllByText("Liked Only")).toHaveLength(1);

    // Every row has an Open in Spotify link opening open.spotify.com in a new tab.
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
  });

  it("expands albums with bonus tracks, shows forbidden-playlist fallback, artists and recent", async () => {
    render(<LibraryPage />);
    await screen.findByText("2 liked");
    await waitFor(() =>
      expect(screen.getByText("Playlist Song")).toBeInTheDocument()
    );

    // Albums tab
    fireEvent.click(screen.getByRole("tab", { name: "Albums" }));
    const albumName = await screen.findByText("Alb One");
    expect(albumName).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Expand album" }));
    expect(await screen.findByText("Bonus Track")).toBeInTheDocument();
    expect(screen.getByText("Deluxe Bonus")).toBeInTheDocument();

    // Playlists tab — followed playlist returns forbidden → fallback row
    fireEvent.click(screen.getByRole("tab", { name: "Playlists" }));
    expect(await screen.findByText("Followed Mix")).toBeInTheDocument();
    const expandButtons = screen.getAllByRole("button", {
      name: "Expand playlist",
    });
    expect(expandButtons).toHaveLength(2);
    fireEvent.click(expandButtons[1]);
    expect(
      await screen.findByText(/followed playlist/i)
    ).toBeInTheDocument();
    const playlistLinks = screen
      .getAllByRole("link", { name: "Open in Spotify" })
      .map((a) => a.getAttribute("href"));
    expect(playlistLinks).toContain("https://open.spotify.com/playlist/p2");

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

  it("shows the prominent Spotify session expired + Reconnect state on 401", async () => {
    mockReaderApi({ expire: true });
    render(<LibraryPage />);
    expect(
      await screen.findByText("Spotify session expired")
    ).toBeInTheDocument();
    const reconnect = screen.getByRole("link", { name: /Reconnect Spotify/i });
    expect(reconnect.getAttribute("href")).toBe("/api/spotify/auth");
    expect(screen.getByText(/couldn't be refreshed/i)).toBeInTheDocument();
  });
});
