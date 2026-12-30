/**
 * Public profile privacy tests (finding S-37).
 *
 * The share link /profile/<spotify_id> needs no session, so whatever the page
 * hands to the client explorer is published to anyone with the link. These
 * tests pin the curated payload down:
 *   - album notes, track is_liked, genre spotify_playlist_id and internal
 *     user_id never reach the client component (neither selected nor mapped)
 *   - AlbumRow renders album notes only in the owner's (non-readOnly) view, so
 *     the public profile cannot show them even if a note slipped through
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { ReactElement } from "react";
import AlbumRow from "@/components/AlbumRow";
import ProfileMusicExplorer from "@/app/profile/[userId]/ProfileMusicExplorer";

const mocks = vi.hoisted(() => {
  const state = {
    selects: [] as Array<{ table: string; fields: string }>,
    user: null as Record<string, unknown> | null,
    rows: {} as Record<string, Record<string, unknown>[]>,
  };

  function builder(table: string) {
    const st: { fields: string; opts?: { count?: string; head?: boolean } } = {
      fields: "",
    };
    const result = () => {
      if (table === "users") return { data: state.user, error: null, count: null };
      if (st.opts?.count || st.opts?.head) {
        return {
          data: null,
          error: null,
          count: (state.rows[table] ?? []).length,
        };
      }
      return { data: state.rows[table] ?? [], error: null, count: null };
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b: any = {
      select(fields: string, opts?: { count?: string; head?: boolean }) {
        st.fields = fields;
        st.opts = opts;
        state.selects.push({ table, fields });
        return b;
      },
      eq() {
        return b;
      },
      order() {
        return b;
      },
      range() {
        return b;
      },
      single() {
        return Promise.resolve({ data: state.user, error: null });
      },
      then(onFulfilled: unknown, onRejected: unknown) {
        return Promise.resolve(result()).then(
          onFulfilled as (v: unknown) => unknown,
          onRejected as (e: unknown) => unknown
        );
      },
    };
    return b;
  }

  return { state, builder };
});

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { from: (table: string) => mocks.builder(table) },
}));

vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: ({
      href,
      children,
      ...rest
    }: { href: string; children?: unknown } & Record<string, unknown>) =>
      React.createElement("a", { href, ...rest }, children as never),
  };
});

import PublicProfilePage from "@/app/profile/[userId]/page";

const OWNER_UUID = "internal-user-uuid-0f1e";
const GENRE_ID = "genre-uuid-1";
const MOOD_ID = "mood-uuid-1";
const ALBUM_UUID = "album-uuid-1";
const TRACK_UUID_1 = "track-uuid-1";
const TRACK_UUID_2 = "track-uuid-2";

function seedProfile() {
  mocks.state.selects = [];
  mocks.state.user = {
    id: OWNER_UUID,
    display_name: "Test Owner",
    avatar_url: null,
    profile_public: true,
  };
  mocks.state.rows = {
    genres: [
      {
        id: GENRE_ID,
        user_id: OWNER_UUID,
        name: "Rock",
        parent_id: null,
        depth: 0,
        sort_order: 0,
        spotify_playlist_id: "spotify-playlist-secret",
        track_genres: [{ track_id: TRACK_UUID_1 }],
      },
    ],
    moods: [
      {
        id: MOOD_ID,
        user_id: OWNER_UUID,
        name: "Calm",
        color: "#aabbcc",
        sort_order: 0,
        track_moods: [{ track_id: TRACK_UUID_1 }],
      },
    ],
    tracks: [
      {
        id: TRACK_UUID_1,
        spotify_id: "track-spotify-1",
        spotify_uri: "spotify:track:track-spotify-1",
        title: "Public Track One",
        artist: "Test Artist",
        album_title: "Public Album",
        album_spotify_id: "album-spotify-1",
        album_cover_url: null,
        duration_ms: 210000,
        track_number: 1,
        disc_number: 1,
        is_liked: true,
        is_favorite: false,
        stars: 4,
        musical_key: "Am",
        notes: "track secret note",
        added_at: "2024-01-02T00:00:00.000Z",
        updated_at: "2024-01-02T00:00:00.000Z",
        track_genres: [
          {
            genre_id: GENRE_ID,
            genres: {
              id: GENRE_ID,
              name: "Rock",
              parent_id: null,
              depth: 0,
              sort_order: 0,
            },
          },
        ],
        track_moods: [
          {
            mood_id: MOOD_ID,
            moods: { id: MOOD_ID, name: "Calm", color: "#aabbcc", sort_order: 0 },
          },
        ],
      },
      {
        id: TRACK_UUID_2,
        spotify_id: "track-spotify-2",
        spotify_uri: "spotify:track:track-spotify-2",
        title: "Public Track Two",
        artist: "Test Artist",
        album_title: "Public Album",
        album_spotify_id: "album-spotify-1",
        album_cover_url: null,
        duration_ms: 190000,
        track_number: 2,
        disc_number: 1,
        is_liked: false,
        is_favorite: false,
        stars: null,
        musical_key: null,
        notes: null,
        added_at: "2024-01-01T00:00:00.000Z",
        updated_at: "2024-01-01T00:00:00.000Z",
        track_genres: [],
        track_moods: [],
      },
    ],
    albums: [
      {
        id: ALBUM_UUID,
        spotify_id: "album-spotify-1",
        spotify_uri: "spotify:album:album-spotify-1",
        title: "Public Album",
        artist: "Test Artist",
        cover_url: null,
        release_date: "2020-01-01",
        album_type: "album",
        stars: 5,
        notes: "PRIVATE ALBUM NOTE",
        is_favorite: true,
        added_at: "2024-01-01T00:00:00.000Z",
        updated_at: "2024-01-01T00:00:00.000Z",
        album_genres: [
          {
            genre_id: GENRE_ID,
            genres: {
              id: GENRE_ID,
              name: "Rock",
              parent_id: null,
              depth: 0,
              sort_order: 0,
            },
          },
        ],
        album_moods: [],
      },
    ],
  };
}

function findExplorerProps(node: unknown): Record<string, unknown> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findExplorerProps(child);
      if (found) return found;
    }
    return null;
  }
  if (typeof node !== "object") return null;
  const el = node as { props?: Record<string, unknown> };
  const props = el.props;
  if (!props) return null;
  if (
    Array.isArray(props.tracks) &&
    Array.isArray(props.albums) &&
    Array.isArray(props.genres) &&
    Array.isArray(props.moods)
  ) {
    return props;
  }
  return findExplorerProps(props.children);
}

beforeEach(() => {
  seedProfile();
});

describe("public profile page — curated payload", () => {
  it("hands the client explorer no album notes, is_liked, spotify_playlist_id or user_id", async () => {
    const element = (await PublicProfilePage({
      params: Promise.resolve({ userId: "owner-spotify-id" }),
    })) as ReactElement;

    const props = findExplorerProps(element);
    expect(props).not.toBeNull();

    const albums = props!.albums as Array<Record<string, unknown>>;
    const tracks = props!.tracks as Array<Record<string, unknown>>;
    const genres = props!.genres as Array<Record<string, unknown>>;
    const moods = props!.moods as Array<Record<string, unknown>>;

    // The curated data itself is intact.
    expect(albums).toHaveLength(1);
    expect(albums[0].title).toBe("Public Album");
    expect(tracks).toHaveLength(2);
    expect(genres[0].name).toBe("Rock");
    expect(moods[0].name).toBe("Calm");

    // Private columns are not on the objects at all.
    expect("notes" in albums[0]).toBe(false);
    expect("notes" in tracks[0]).toBe(false);
    expect("is_liked" in tracks[0]).toBe(false);
    expect("user_id" in genres[0]).toBe(false);
    expect("spotify_playlist_id" in genres[0]).toBe(false);
    expect("user_id" in moods[0]).toBe(false);

    // Nothing private is serialized anywhere in the RSC payload.
    const serialized = JSON.stringify(props);
    expect(serialized).not.toContain('"notes"');
    expect(serialized).not.toContain("is_liked");
    expect(serialized).not.toContain("spotify_playlist_id");
    expect(serialized).not.toContain("user_id");
    expect(serialized).not.toContain("PRIVATE ALBUM NOTE");
    expect(serialized).not.toContain("track secret note");
    expect(serialized).not.toContain("spotify-playlist-secret");
    expect(serialized).not.toContain(OWNER_UUID);
  });

  it("never selects the private columns from Supabase", async () => {
    seedProfile();
    await PublicProfilePage({
      params: Promise.resolve({ userId: "owner-spotify-id" }),
    });

    const fieldsFor = (table: string) =>
      mocks.state.selects
        .filter((s) => s.table === table)
        .map((s) => s.fields)
        .join(" | ");

    expect(fieldsFor("albums")).not.toContain("notes");
    expect(fieldsFor("tracks")).not.toContain("is_liked");
    expect(fieldsFor("tracks")).not.toContain("notes");
    expect(fieldsFor("genres")).not.toContain("spotify_playlist_id");
    expect(fieldsFor("genres")).not.toContain("user_id");
    expect(fieldsFor("moods")).not.toContain("user_id");
  });

  it("renders the public profile without the owner's album notes", async () => {
    const element = (await PublicProfilePage({
      params: Promise.resolve({ userId: "owner-spotify-id" }),
    })) as ReactElement;

    const { container } = render(element);
    expect(screen.getByText("Test Owner")).toBeInTheDocument();
    expect(screen.getByText("Public Album")).toBeInTheDocument();

    // Expand the album row — the only place album notes could render.
    fireEvent.click(screen.getByRole("button", { name: "Expand album" }));

    expect(screen.queryByText(/PRIVATE ALBUM NOTE/)).not.toBeInTheDocument();
    expect(container.innerHTML).not.toContain('"notes"');
    expect(container.innerHTML).not.toContain("PRIVATE ALBUM NOTE");
    expect(container.innerHTML).not.toContain("is_liked");
  });
});

describe("AlbumRow — notes are owner-only", () => {
  const albumBase = {
    id: ALBUM_UUID,
    spotify_id: "album-spotify-1",
    spotify_uri: "spotify:album:album-spotify-1",
    title: "Owner Album",
    artist: "Test Artist",
    cover_url: null,
    release_date: "2020-01-01",
    album_type: "album",
    stars: 4,
    notes: "OWNER ALBUM NOTE",
    is_favorite: false,
    added_at: "2024-01-01T00:00:00.000Z",
    updated_at: "2024-01-01T00:00:00.000Z",
    genres: [],
    moods: [],
  };

  const albumTracks = [
    {
      id: TRACK_UUID_1,
      spotify_id: "track-spotify-1",
      spotify_uri: "spotify:track:track-spotify-1",
      title: "Owner Track One",
      artist: "Test Artist",
      album_title: "Owner Album",
      album_spotify_id: "album-spotify-1",
      album_cover_url: null,
      duration_ms: 200000,
      track_number: 1,
      disc_number: 1,
      is_favorite: false,
      stars: null,
      musical_key: null,
      added_at: "2024-01-01T00:00:00.000Z",
      updated_at: "2024-01-01T00:00:00.000Z",
      genres: [],
      moods: [],
    },
    {
      id: TRACK_UUID_2,
      spotify_id: "track-spotify-2",
      spotify_uri: "spotify:track:track-spotify-2",
      title: "Owner Track Two",
      artist: "Test Artist",
      album_title: "Owner Album",
      album_spotify_id: "album-spotify-1",
      album_cover_url: null,
      duration_ms: 200000,
      track_number: 2,
      disc_number: 1,
      is_favorite: false,
      stars: null,
      musical_key: null,
      added_at: "2024-01-01T00:00:00.000Z",
      updated_at: "2024-01-01T00:00:00.000Z",
      genres: [],
      moods: [],
    },
  ];

  it("shows album notes in the owner's (non-readOnly) library view", () => {
    render(<AlbumRow album={albumBase} tracks={albumTracks} />);
    fireEvent.click(screen.getByRole("button", { name: "Expand album" }));
    expect(
      screen.getByText("“OWNER ALBUM NOTE”")
    ).toBeInTheDocument();
  });

  it("hides album notes in readOnly mode even when a note is present", () => {
    render(<AlbumRow album={albumBase} tracks={albumTracks} readOnly />);
    fireEvent.click(screen.getByRole("button", { name: "Expand album" }));
    expect(screen.getByText("Owner Track One")).toBeInTheDocument();
    expect(screen.queryByText(/OWNER ALBUM NOTE/)).not.toBeInTheDocument();
  });

  it("public explorer never renders album notes handed to it by a caller", () => {
    render(
      <ProfileMusicExplorer
        tracks={albumTracks}
        albums={[albumBase]}
        genres={[]}
        moods={[]}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand album" }));
    expect(screen.queryByText(/OWNER ALBUM NOTE/)).not.toBeInTheDocument();
  });
});
