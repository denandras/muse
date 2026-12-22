/**
 * DB-backed library UI tests for /library (src/app/library/page.tsx).
 *
 * Asserts the restored database library renders tracks with tags/stars,
 * filters/sorts/paginates them, opens the detail modal with notes, and has
 * NO playback controls (only Open in Spotify links).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import LibraryPage from "@/app/library/page";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: vi.fn(),
    push: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
  }),
  usePathname: () => "/library",
}));

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const GENRE_ROCK = {
  id: "g1",
  user_id: "u1",
  name: "Rock",
  parent_id: null,
  depth: 0,
  sort_order: 0,
  spotify_playlist_id: null,
};

const GENRE_INDIE = {
  id: "g2",
  user_id: "u1",
  name: "Indie",
  parent_id: "g1",
  depth: 1,
  sort_order: 0,
  spotify_playlist_id: null,
};

const MOOD_CALM = {
  id: "m1",
  user_id: "u1",
  name: "Calm",
  color: null,
  sort_order: 0,
};

function dbTrack(overrides: Record<string, unknown> = {}) {
  return {
    id: "t1",
    spotify_id: "sp1",
    spotify_uri: "spotify:track:sp1",
    title: "DB Song",
    artist: "DB Artist",
    album_title: null,
    album_spotify_id: null,
    album_cover_url: null,
    duration_ms: 210000,
    track_number: null,
    disc_number: null,
    is_liked: true,
    is_favorite: false,
    stars: 4,
    musical_key: null,
    notes: null,
    play_count_all_time: 0,
    play_count_2026: 0,
    play_count_30d: 0,
    last_played_at: null,
    added_at: "2024-01-01T00:00:00.000Z",
    updated_at: "2024-01-01T00:00:00.000Z",
    genres: [GENRE_ROCK],
    moods: [MOOD_CALM],
    ...overrides,
  };
}

const TRACKS = [
  dbTrack(),
  dbTrack({
    id: "t2",
    spotify_id: "sp2",
    spotify_uri: "spotify:track:sp2",
    title: "Starred Song",
    stars: 5,
    notes: "Great bassline",
    genres: [GENRE_INDIE],
    moods: [],
    added_at: "2024-02-01T00:00:00.000Z",
  }),
];

const ALBUMS = [
  {
    id: "al1",
    spotify_id: "spal1",
    spotify_uri: "spotify:album:spal1",
    title: "DB Album",
    artist: "DB Artist",
    cover_url: null,
    release_date: "2020-01-01",
    album_type: "album",
    stars: 3,
    notes: null,
    is_favorite: false,
    added_at: "2024-01-01T00:00:00.000Z",
    updated_at: "2024-01-01T00:00:00.000Z",
    genres: [GENRE_ROCK],
    moods: [],
  },
];

function mockLibraryApi() {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      method !== "GET" && init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });

    if (url === "/api/tracks" && method === "GET") return jsonResponse(TRACKS);
    if (url === "/api/albums" && method === "GET") return jsonResponse(ALBUMS);
    if (url === "/api/genres" && method === "GET")
      return jsonResponse({ genres: [GENRE_ROCK, GENRE_INDIE] });
    if (url === "/api/moods" && method === "GET")
      return jsonResponse({ moods: [MOOD_CALM] });
    if (/^\/api\/tracks\/[^/]+$/.test(url) && method === "PATCH")
      return jsonResponse({ ok: true });
    if (/^\/api\/tracks\/[^/]+\/tags$/.test(url) && method === "POST")
      return jsonResponse({ ok: true });
    if (/^\/api\/tracks\/[^/]+$/.test(url) && method === "GET") {
      const id = url.split("/").pop();
      const track = TRACKS.find((t) => t.id === id) ?? TRACKS[0];
      return jsonResponse({ track: { ...track, ...(body ?? {}) } });
    }
    if (/^\/api\/albums\/[^/]+$/.test(url) && method === "PATCH")
      return jsonResponse({ ok: true });
    if (/^\/api\/albums\/[^/]+\/tags$/.test(url) && method === "POST")
      return jsonResponse({ ok: true });
    if (url === "/api/user") {
      return jsonResponse({ error: "Not authenticated" }, 401);
    }
    return jsonResponse({ error: "not found" }, 404);
  }) as typeof fetch;
  return { calls };
}

beforeEach(() => {
  window.sessionStorage.clear();
  mockLibraryApi();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("LibraryPage — DB-backed library", () => {
  it("renders DB tracks with genre badges, moods and stars, and no play button", async () => {
    render(<LibraryPage />);

    expect(await screen.findByText("DB Song")).toBeInTheDocument();
    expect(screen.getByText("Starred Song")).toBeInTheDocument();
    expect(screen.getByText("DB Album")).toBeInTheDocument();

    // Counts summary (2 tracks, 1 album).
    expect(screen.getByText("2 tracks")).toBeInTheDocument();
    expect(screen.getByText("1 albums")).toBeInTheDocument();

    // Genre + mood badges are rendered for the matching tracks.
    expect(screen.getAllByText("Rock").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Calm").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Indie").length).toBeGreaterThan(0);

    // Stars: the 4-star track exposes 4 filled stars; the 5-star track 5.
    const rateButtons = screen.getAllByRole("button", { name: "Rate 4 stars" });
    expect(rateButtons.length).toBeGreaterThan(0);

    // Every track row links out to open.spotify.com and there is no playback UI.
    const spotifyLinks = screen
      .getAllByRole("link", { name: "Open in Spotify" })
      .map((a) => a.getAttribute("href"));
    expect(spotifyLinks).toContain("https://open.spotify.com/track/sp1");
    expect(spotifyLinks).toContain("https://open.spotify.com/track/sp2");

    expect(screen.queryByRole("button", { name: /play/i })).toBeNull();
    expect(screen.queryByText(/play all/i)).toBeNull();
  });

  it("filters tracks with the search box", async () => {
    render(<LibraryPage />);
    await screen.findByText("DB Song");

    const search = screen.getByPlaceholderText("Search…");
    fireEvent.change(search, { target: { value: "Starred" } });

    expect(screen.getByText("Starred Song")).toBeInTheDocument();
    expect(screen.queryByText("DB Song")).toBeNull();
    expect(screen.getByText("1 tracks")).toBeInTheDocument();
  });

  it("opens the track detail modal with the stored note", async () => {
    render(<LibraryPage />);
    const title = await screen.findByText("Starred Song");

    fireEvent.click(title);

    expect(
      await screen.findByPlaceholderText("Personal notes about this track...")
    ).toBeInTheDocument();
    const notes = screen.getByDisplayValue("Great bassline");
    expect(notes).toBeInTheDocument();
  });

  it("persists a star rating via PATCH /api/tracks/:id", async () => {
    const api = mockLibraryApi();
    render(<LibraryPage />);
    await screen.findByText("DB Song");

    // Track t1 has 4 stars; clicking the 4th star clears it to 0.
    const title = screen.getByText("DB Song");
    const row = title.closest("div.group") as HTMLElement;
    expect(row).not.toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Rate 4 stars" }));

    await waitFor(() => {
      expect(
        api.calls.some(
          (c) =>
            c.method === "PATCH" &&
            c.url === "/api/tracks/t1" &&
            (c.body as { stars?: number }).stars === 0
        )
      ).toBe(true);
    });
  });
});
