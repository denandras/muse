"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  Disc3,
  ExternalLink,
  ListMusic,
  Loader2,
  Music,
  RefreshCw,
  Search,
  Users,
  X,
} from "lucide-react";
import {
  dedupeTracks,
  spotifyOpenUrl,
  type ReaderAlbum,
  type ReaderArtist,
  type ReaderEverythingResponse,
  type ReaderPlayedTrack,
  type ReaderPlaylist,
  type ReaderTrack,
} from "@/lib/spotify-reader";

/**
 * /library — the Spotify reader.
 *
 * Lists everything in the owner's Spotify (liked songs, saved albums with
 * every track including deluxe/bonus, playlists with their tracks, followed
 * artists, recently played) with NO in-app playback: every row just opens
 * in Spotify (https://open.spotify.com/{type}/{id}).
 *
 * Data is read live from the Spotify Web API through /api/spotify/everything
 * (and its list / album-tracks / playlist-tracks routes), cached in-memory
 * server-side for 5 minutes, and filtered client-side by the search box.
 */

type Tab = "everything" | "albums" | "playlists" | "artists" | "recent";
type Status = "loading" | "ready" | "expired" | "error";

interface ListResponse<T> {
  items: T[];
  total: number;
}

const PAGE_CHUNK = 200;

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "everything", label: "Everything" },
  { id: "albums", label: "Albums" },
  { id: "playlists", label: "Playlists" },
  { id: "artists", label: "Artists" },
  { id: "recent", label: "Recently played" },
];

function formatDuration(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return "0:00";
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function formatPlayedAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Runs `worker` over `items` with a bounded concurrency pool. */
async function runPool<T>(
  items: T[],
  concurrency: number,
  isCancelled: () => boolean,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const runners: Promise<void>[] = [];
  for (let i = 0; i < Math.min(concurrency, items.length); i++) {
    runners.push(
      (async () => {
        while (!isCancelled()) {
          const idx = next++;
          if (idx >= items.length) return;
          await worker(items[idx]);
        }
      })()
    );
  }
  await Promise.all(runners);
}

export default function LibraryPage() {
  const [status, setStatus] = useState<Status>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [counts, setCounts] = useState({
    liked: 0,
    albums: 0,
    playlists: 0,
    artists: 0,
    recent: 0,
  });
  const [liked, setLiked] = useState<ReaderTrack[]>([]);
  const [albums, setAlbums] = useState<ReaderAlbum[]>([]);
  const [playlists, setPlaylists] = useState<ReaderPlaylist[]>([]);
  const [artists, setArtists] = useState<ReaderArtist[]>([]);
  const [recent, setRecent] = useState<ReaderPlayedTrack[]>([]);

  const [albumTracks, setAlbumTracks] = useState<Record<string, ReaderTrack[]>>(
    {}
  );
  const [playlistTracks, setPlaylistTracks] = useState<
    Record<string, ReaderTrack[]>
  >({});
  const [forbiddenPlaylists, setForbiddenPlaylists] = useState<
    Record<string, boolean>
  >({});
  const [hydrate, setHydrate] = useState({
    albumDone: 0,
    albumTotal: 0,
    playlistDone: 0,
    playlistTotal: 0,
    active: false,
  });

  const [tab, setTab] = useState<Tab>("everything");
  const [search, setSearch] = useState("");
  const [expandedAlbums, setExpandedAlbums] = useState<Record<string, boolean>>(
    {}
  );
  const [expandedPlaylists, setExpandedPlaylists] = useState<
    Record<string, boolean>
  >({});
  const [visibleCount, setVisibleCount] = useState(PAGE_CHUNK);

  const reload = useCallback(() => setReloadTick((n) => n + 1), []);

  useEffect(() => {
    setVisibleCount(PAGE_CHUNK);
  }, [tab, search]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const isCancelled = () => signal.aborted;

    // Buffers so hundreds of background track fetches don't re-render per item.
    let pendingAlbumTracks: Record<string, ReaderTrack[]> = {};
    let pendingPlaylistTracks: Record<string, ReaderTrack[]> = {};
    let albumDone = 0;
    let playlistDone = 0;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushNow = () => {
      if (isCancelled()) return;
      if (Object.keys(pendingAlbumTracks).length > 0) {
        const patch = pendingAlbumTracks;
        pendingAlbumTracks = {};
        setAlbumTracks((prev) => ({ ...prev, ...patch }));
      }
      if (Object.keys(pendingPlaylistTracks).length > 0) {
        const patch = pendingPlaylistTracks;
        pendingPlaylistTracks = {};
        setPlaylistTracks((prev) => ({ ...prev, ...patch }));
      }
      setHydrate((prev) => ({
        ...prev,
        albumDone,
        playlistDone,
      }));
    };

    const scheduleFlush = () => {
      if (flushTimer || isCancelled()) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flushNow();
      }, 150);
    };

    async function loadAll() {
      setStatus("loading");
      setErrorMessage(null);
      setAlbumTracks({});
      setPlaylistTracks({});
      setForbiddenPlaylists({});
      setHydrate({
        albumDone: 0,
        albumTotal: 0,
        playlistDone: 0,
        playlistTotal: 0,
        active: false,
      });

      let data: ReaderEverythingResponse;
      try {
        const res = await fetch("/api/spotify/everything", {
          cache: "no-store",
          signal,
        });
        if (res.status === 401) {
          if (!isCancelled()) setStatus("expired");
          return;
        }
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          if (!isCancelled()) {
            setStatus("error");
            setErrorMessage(
              body?.error ?? `Spotify API error ${res.status}`
            );
          }
          return;
        }
        data = (await res.json()) as ReaderEverythingResponse;
      } catch (err) {
        if (isCancelled() || (err as Error)?.name === "AbortError") return;
        setStatus("error");
        setErrorMessage("Could not reach the server.");
        return;
      }

      if (isCancelled()) return;

      let likedItems = data.liked.items;
      let albumItems = data.albums.items;
      const playlistItems = data.playlists.items;

      setCounts(data.counts);
      setLiked(likedItems);
      setAlbums(albumItems);
      setPlaylists(playlistItems);
      setArtists(data.artists.items);
      setRecent(data.recent.items);
      setStatus("ready");

      // Fetch the remaining liked / saved-album pages (each list route
      // follows Spotify's `next` to the last page and caches per user).
      if (data.liked.total > likedItems.length) {
        try {
          const r = await fetch("/api/spotify/everything/list?type=liked", {
            cache: "no-store",
            signal,
          });
          if (r.status === 401) {
            if (!isCancelled()) setStatus("expired");
            return;
          }
          if (r.ok) {
            const body = (await r.json()) as ListResponse<ReaderTrack>;
            likedItems = body.items;
            if (!isCancelled()) setLiked(body.items);
          }
        } catch {
          /* keep first page */
        }
      }

      if (data.albums.total > albumItems.length) {
        try {
          const r = await fetch("/api/spotify/everything/list?type=albums", {
            cache: "no-store",
            signal,
          });
          if (r.status === 401) {
            if (!isCancelled()) setStatus("expired");
            return;
          }
          if (r.ok) {
            const body = (await r.json()) as ListResponse<ReaderAlbum>;
            albumItems = body.items;
            if (!isCancelled()) setAlbums(body.items);
          }
        } catch {
          /* keep first page */
        }
      }

      if (isCancelled()) return;

      // Background hydration: every album's tracks (incl. bonus/deluxe) and
      // every playlist's tracks. Everything is cached server-side 5 min.
      const totalToHydrate = albumItems.length + playlistItems.length;
      if (totalToHydrate === 0) return;
      setHydrate({
        albumDone: 0,
        albumTotal: albumItems.length,
        playlistDone: 0,
        playlistTotal: playlistItems.length,
        active: true,
      });

      let expired = false;

      const hydrateAlbums = runPool(
        albumItems,
        4,
        () => isCancelled() || expired,
        async (album) => {
          try {
            const r = await fetch(
              `/api/spotify/albums/${encodeURIComponent(album.id)}/tracks`,
              { cache: "no-store", signal }
            );
            if (r.status === 401) {
              expired = true;
              if (!isCancelled()) setStatus("expired");
              return;
            }
            if (r.ok) {
              const body = (await r.json()) as { tracks: ReaderTrack[] };
              const enriched = (body.tracks ?? []).map((t) => ({
                ...t,
                album: t.album || album.name,
                album_id: t.album_id ?? album.id,
                cover_url: t.cover_url ?? album.cover_url,
              }));
              if (!isCancelled()) {
                pendingAlbumTracks[album.id] = enriched;
              }
            }
          } catch {
            /* one album failing shouldn't stop the rest */
          } finally {
            albumDone++;
            scheduleFlush();
          }
        }
      );

      const hydratePlaylists = runPool(
        playlistItems,
        4,
        () => isCancelled() || expired,
        async (pl) => {
          try {
            const r = await fetch(
              `/api/spotify/playlist-tracks?playlist_id=${encodeURIComponent(pl.id)}`,
              { cache: "no-store", signal }
            );
            if (r.status === 401) {
              expired = true;
              if (!isCancelled()) setStatus("expired");
              return;
            }
            if (r.ok) {
              const body = (await r.json()) as {
                tracks?: ReaderTrack[];
                forbidden?: boolean;
              };
              if (!isCancelled()) {
                if (body.forbidden) {
                  setForbiddenPlaylists((prev) => ({
                    ...prev,
                    [pl.id]: true,
                  }));
                } else {
                  pendingPlaylistTracks[pl.id] = body.tracks ?? [];
                }
              }
            }
          } catch {
            /* one playlist failing shouldn't stop the rest */
          } finally {
            playlistDone++;
            scheduleFlush();
          }
        }
      );

      await Promise.all([hydrateAlbums, hydratePlaylists]);
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      flushNow();
      if (!isCancelled()) {
        setHydrate((prev) => ({
          ...prev,
          albumDone,
          playlistDone,
          active: false,
        }));
      }
    }

    void loadAll();

    return () => {
      controller.abort();
      if (flushTimer) clearTimeout(flushTimer);
    };
  }, [reloadTick]);

  const q = search.trim().toLowerCase();
  const matches = useCallback(
    (hay: string) => !q || hay.toLowerCase().includes(q),
    [q]
  );

  // Flat, de-duplicated list across liked + album tracks + playlist tracks.
  const everythingTracks = useMemo<ReaderTrack[]>(() => {
    const all: ReaderTrack[] = [];
    all.push(...liked);
    for (const album of albums) {
      const list = albumTracks[album.id];
      if (list) all.push(...list);
    }
    for (const pl of playlists) {
      const list = playlistTracks[pl.id];
      if (list) all.push(...list);
    }
    return dedupeTracks(all);
  }, [liked, albums, albumTracks, playlists, playlistTracks]);

  const filteredEverything = useMemo(
    () =>
      everythingTracks.filter((t) =>
        matches(`${t.name} ${t.artist} ${t.album}`)
      ),
    [everythingTracks, matches]
  );

  const filteredAlbums = useMemo(
    () => albums.filter((a) => matches(`${a.name} ${a.artist}`)),
    [albums, matches]
  );
  const filteredPlaylists = useMemo(
    () =>
      playlists.filter((p) => matches(`${p.name} ${p.owner ?? ""}`)),
    [playlists, matches]
  );
  const filteredArtists = useMemo(
    () =>
      artists.filter((a) =>
        matches(`${a.name} ${a.genres.join(" ")}`)
      ),
    [artists, matches]
  );
  const filteredRecent = useMemo(
    () =>
      recent.filter((t) =>
        matches(`${t.name} ${t.artist} ${t.album}`)
      ),
    [recent, matches]
  );

  const showMore = useCallback(() => setVisibleCount((n) => n + PAGE_CHUNK), []);

  // ── Session expired state ────────────────────────────────────────────────
  if (status === "expired") {
    return (
      <div className="flex items-center justify-center p-6 min-h-[60vh]">
        <div className="w-full max-w-md rounded-2xl bg-warning/[0.06] border border-warning/30 p-6 flex flex-col items-center gap-4 text-center">
          <AlertCircle size={28} className="text-warning" />
          <div>
            <h1 className="text-lg font-semibold text-cream">
              Spotify session expired
            </h1>
            <p className="text-sm text-cream/50 mt-1">
              Your Spotify token couldn&apos;t be refreshed. Reconnect to load
              your Spotify library.
            </p>
          </div>
          <a
            href="/api/spotify/auth"
            className="inline-flex items-center justify-center gap-2 h-11 px-5 rounded-xl bg-spotify text-base text-sm font-semibold hover:bg-spotify-hover transition-colors"
          >
            Reconnect Spotify
          </a>
        </div>
      </div>
    );
  }

  if (status === "loading") {
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="animate-spin text-cream/40" size={24} />
      </div>
    );
  }

  if (status === "error") {
    return (
      <div className="p-6 max-w-xl mx-auto">
        <div className="rounded-2xl bg-warning/10 border border-warning/30 px-5 py-5 text-sm text-warning-light flex flex-col gap-3">
          <div className="flex items-center gap-2 font-medium">
            <AlertCircle size={18} />
            Couldn&apos;t load your Spotify library
          </div>
          <div className="text-warning-light/80">{errorMessage}</div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={reload}
              className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg bg-cream/[0.08] text-cream/80 hover:bg-cream/[0.12] transition-colors"
            >
              <RefreshCw size={14} />
              Retry
            </button>
            <a
              href="/api/spotify/auth"
              className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg bg-spotify text-base text-sm font-medium hover:bg-spotify-hover transition-colors"
            >
              Reconnect Spotify
            </a>
          </div>
        </div>
      </div>
    );
  }

  const hydrateInProgress =
    hydrate.active &&
    (hydrate.albumDone < hydrate.albumTotal ||
      hydrate.playlistDone < hydrate.playlistTotal);

  return (
    <div className="max-w-6xl mx-auto p-4 sm:p-6 flex flex-col gap-4">
      {/* Search + summary counts */}
      <div className="flex flex-col gap-2">
        <div className="relative">
          <Search
            size={16}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-cream/30 pointer-events-none"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search your Spotify…"
            aria-label="Search your Spotify"
            className="w-full h-10 pl-9 pr-9 rounded-xl bg-cream/[0.04] border border-cream/[0.06] text-sm text-cream/90 placeholder:text-cream/30 focus:outline-none focus:border-cream/20 transition-colors"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-cream/30 hover:text-cream/70 transition-colors"
              aria-label="Clear search"
            >
              <X size={15} />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-cream/50">
          <span>{counts.liked} liked</span>
          <span className="text-cream/20">·</span>
          <span>{counts.albums} albums</span>
          <span className="text-cream/20">·</span>
          <span>{counts.playlists} playlists</span>
          <span className="text-cream/20">·</span>
          <span>{counts.artists} artists</span>
          <span className="text-cream/20">·</span>
          <span>{counts.recent} recently played</span>
          {hydrateInProgress && (
            <span className="ml-2 inline-flex items-center gap-1.5 text-cream/30">
              <Loader2 size={11} className="animate-spin" />
              Loading tracks… albums {hydrate.albumDone}/{hydrate.albumTotal}
              {hydrate.playlistTotal > 0
                ? ` · playlists ${hydrate.playlistDone}/${hydrate.playlistTotal}`
                : ""}
            </span>
          )}
        </div>
      </div>

      {/* Tabs */}
      <div
        className="flex items-center gap-1 border-b border-cream/[0.06] pb-1 overflow-x-auto"
        role="tablist"
        aria-label="Spotify library sections"
      >
        {TABS.map((t) => {
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(t.id)}
              className={`inline-flex items-center gap-1.5 h-9 px-3 rounded-t-lg text-sm whitespace-nowrap transition-colors flex-shrink-0 ${
                active
                  ? "bg-cream/[0.06] text-cream border-b-2 border-spotify"
                  : "text-cream/50 hover:text-cream/90 hover:bg-cream/[0.03]"
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {/* Everything — flat, searchable list of all tracks */}
      {tab === "everything" && (
        <section className="flex flex-col gap-1.5">
          <div className="text-xs text-cream/40">
            {filteredEverything.length.toLocaleString()} track
            {filteredEverything.length === 1 ? "" : "s"}
            {hydrateInProgress ? " (loading more…)" : ""}
          </div>
          {filteredEverything.length === 0 ? (
            <EmptyState
              label={
                hydrateInProgress
                  ? "Loading tracks from your Spotify…"
                  : "No tracks match your search."
              }
            />
          ) : (
            <>
              {filteredEverything.slice(0, visibleCount).map((t, i) => (
                <ReaderTrackRow key={t.id} track={t} index={i + 1} />
              ))}
              <ShowMore
                shown={Math.min(visibleCount, filteredEverything.length)}
                total={filteredEverything.length}
                onMore={showMore}
              />
            </>
          )}
        </section>
      )}

      {/* Albums — each expands to its tracks incl. deluxe/bonus */}
      {tab === "albums" && (
        <section className="flex flex-col gap-1.5">
          <div className="text-xs text-cream/40">
            {filteredAlbums.length.toLocaleString()} album
            {filteredAlbums.length === 1 ? "" : "s"}
          </div>
          {filteredAlbums.length === 0 ? (
            <EmptyState label="No albums match your search." />
          ) : (
            <>
              {filteredAlbums.slice(0, visibleCount).map((album) => {
                const expanded = !!expandedAlbums[album.id];
                const tracks = albumTracks[album.id];
                const loadingTracks = tracks === undefined && hydrateInProgress;
                return (
                  <div
                    key={album.id}
                    className="rounded-xl bg-cream/[0.02] border border-cream/[0.04] overflow-hidden"
                  >
                    <div className="flex items-center gap-3 px-3 py-2.5 hover:bg-cream/[0.04] transition-colors">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedAlbums((prev) => ({
                            ...prev,
                            [album.id]: !prev[album.id],
                          }))
                        }
                        aria-label={
                          expanded ? "Collapse album" : "Expand album"
                        }
                        aria-expanded={expanded}
                        className="text-cream/40 hover:text-cream/80 transition-colors flex-shrink-0"
                      >
                        {expanded ? (
                          <ChevronDown size={14} />
                        ) : (
                          <ChevronRight size={14} />
                        )}
                      </button>
                      <div
                        className="w-11 h-11 rounded-lg overflow-hidden bg-cream/[0.06] flex-shrink-0 cursor-pointer"
                        onClick={() =>
                          setExpandedAlbums((prev) => ({
                            ...prev,
                            [album.id]: !prev[album.id],
                          }))
                        }
                      >
                        {album.cover_url ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={album.cover_url}
                            alt=""
                            loading="lazy"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center">
                            <Disc3 size={18} className="text-cream/20" />
                          </div>
                        )}
                      </div>
                      <div
                        className="flex-1 min-w-0 cursor-pointer"
                        onClick={() =>
                          setExpandedAlbums((prev) => ({
                            ...prev,
                            [album.id]: !prev[album.id],
                          }))
                        }
                      >
                        <div className="text-sm font-medium text-cream/90 truncate">
                          {album.name}
                        </div>
                        <div className="text-xs text-cream/40 truncate">
                          {album.artist}
                          {album.release_date
                            ? ` · ${album.release_date.slice(0, 4)}`
                            : ""}
                          {tracks
                            ? ` · ${tracks.length} tracks`
                            : album.total_tracks
                              ? ` · ${album.total_tracks} tracks`
                              : ""}
                          {album.album_type && album.album_type !== "album"
                            ? ` · ${album.album_type}`
                            : ""}
                        </div>
                      </div>
                      <SpotifyLink
                        href={spotifyOpenUrl("album", album.id)}
                      />
                    </div>

                    {expanded && (
                      <div className="px-3 pb-3 pt-1 border-t border-cream/[0.04] flex flex-col gap-1.5">
                        {tracks !== undefined ? (
                          tracks.length === 0 ? (
                            <FallbackRow
                              label="No tracks returned for this album."
                              href={spotifyOpenUrl("album", album.id)}
                            />
                          ) : (
                            tracks.map((t, i) => (
                              <ReaderTrackRow
                                key={`${t.id}-${i}`}
                                track={{
                                  ...t,
                                  album: t.album || album.name,
                                  album_id: t.album_id ?? album.id,
                                  cover_url:
                                    t.cover_url ?? album.cover_url,
                                }}
                                index={t.track_number ?? i + 1}
                                showCover={false}
                              />
                            ))
                          )
                        ) : loadingTracks ? (
                          <div className="flex items-center gap-2 py-3 text-xs text-cream/40">
                            <Loader2
                              size={13}
                              className="animate-spin"
                            />
                            Loading album tracks…
                          </div>
                        ) : (
                          <FallbackRow
                            label="Album tracks couldn't be listed — open in Spotify to see every track."
                            href={spotifyOpenUrl("album", album.id)}
                          />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              <ShowMore
                shown={Math.min(visibleCount, filteredAlbums.length)}
                total={filteredAlbums.length}
                onMore={showMore}
              />
            </>
          )}
        </section>
      )}

      {/* Playlists — each expands to its tracks */}
      {tab === "playlists" && (
        <section className="flex flex-col gap-1.5">
          <div className="text-xs text-cream/40">
            {filteredPlaylists.length.toLocaleString()} playlist
            {filteredPlaylists.length === 1 ? "" : "s"}
          </div>
          {filteredPlaylists.length === 0 ? (
            <EmptyState label="No playlists match your search." />
          ) : (
            <>
              {filteredPlaylists.slice(0, visibleCount).map((pl) => {
                const expanded = !!expandedPlaylists[pl.id];
                const tracks = playlistTracks[pl.id];
                const forbidden = !!forbiddenPlaylists[pl.id];
                const loadingTracks =
                  tracks === undefined && !forbidden && hydrateInProgress;
                return (
                  <div
                    key={pl.id}
                    className="rounded-xl bg-cream/[0.02] border border-cream/[0.04] overflow-hidden"
                  >
                    <div className="flex items-center gap-3 px-3 py-2.5 hover:bg-cream/[0.04] transition-colors">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedPlaylists((prev) => ({
                            ...prev,
                            [pl.id]: !prev[pl.id],
                          }))
                        }
                        aria-label={
                          expanded ? "Collapse playlist" : "Expand playlist"
                        }
                        aria-expanded={expanded}
                        className="text-cream/40 hover:text-cream/80 transition-colors flex-shrink-0"
                      >
                        {expanded ? (
                          <ChevronDown size={14} />
                        ) : (
                          <ChevronRight size={14} />
                        )}
                      </button>
                      <div
                        className="w-11 h-11 rounded-lg overflow-hidden bg-cream/[0.06] flex-shrink-0 cursor-pointer"
                        onClick={() =>
                          setExpandedPlaylists((prev) => ({
                            ...prev,
                            [pl.id]: !prev[pl.id],
                          }))
                        }
                      >
                        {pl.cover_url ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={pl.cover_url}
                            alt=""
                            loading="lazy"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center">
                            <ListMusic
                              size={18}
                              className="text-cream/20"
                            />
                          </div>
                        )}
                      </div>
                      <div
                        className="flex-1 min-w-0 cursor-pointer"
                        onClick={() =>
                          setExpandedPlaylists((prev) => ({
                            ...prev,
                            [pl.id]: !prev[pl.id],
                          }))
                        }
                      >
                        <div className="text-sm font-medium text-cream/90 truncate">
                          {pl.name}
                        </div>
                        <div className="text-xs text-cream/40 truncate">
                          {pl.track_count} tracks
                          {pl.owner ? ` · by ${pl.owner}` : ""}
                          {pl.public ? "" : " · Private"}
                        </div>
                      </div>
                      <SpotifyLink
                        href={spotifyOpenUrl("playlist", pl.id)}
                      />
                    </div>

                    {expanded && (
                      <div className="px-3 pb-3 pt-1 border-t border-cream/[0.04] flex flex-col gap-1.5">
                        {forbidden ? (
                          <FallbackRow
                            label="Spotify doesn't expose tracks for this playlist (followed playlist)."
                            href={spotifyOpenUrl("playlist", pl.id)}
                          />
                        ) : tracks !== undefined ? (
                          tracks.length === 0 ? (
                            <FallbackRow
                              label="No tracks returned for this playlist."
                              href={spotifyOpenUrl("playlist", pl.id)}
                            />
                          ) : (
                            tracks.map((t, i) => (
                              <ReaderTrackRow
                                key={`${t.id}-${i}`}
                                track={t}
                                index={i + 1}
                              />
                            ))
                          )
                        ) : loadingTracks ? (
                          <div className="flex items-center gap-2 py-3 text-xs text-cream/40">
                            <Loader2
                              size={13}
                              className="animate-spin"
                            />
                            Loading playlist tracks…
                          </div>
                        ) : (
                          <FallbackRow
                            label="Playlist tracks couldn't be listed — open in Spotify to see every track."
                            href={spotifyOpenUrl("playlist", pl.id)}
                          />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              <ShowMore
                shown={Math.min(visibleCount, filteredPlaylists.length)}
                total={filteredPlaylists.length}
                onMore={showMore}
              />
            </>
          )}
        </section>
      )}

      {/* Followed artists */}
      {tab === "artists" && (
        <section className="flex flex-col gap-1.5">
          <div className="text-xs text-cream/40">
            {filteredArtists.length.toLocaleString()} artist
            {filteredArtists.length === 1 ? "" : "s"}
          </div>
          {filteredArtists.length === 0 ? (
            <EmptyState label="No followed artists match your search." />
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
                {filteredArtists.slice(0, visibleCount).map((artist) => (
                  <div
                    key={artist.id}
                    className="flex items-center gap-3 px-3 py-2.5 rounded-xl bg-cream/[0.02] hover:bg-cream/[0.05] border border-cream/[0.04] transition-colors"
                  >
                    <div className="w-10 h-10 rounded-full overflow-hidden bg-cream/[0.06] flex-shrink-0">
                      {artist.image_url ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={artist.image_url}
                          alt=""
                          loading="lazy"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center">
                          <Users size={16} className="text-cream/20" />
                        </div>
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-cream/90 truncate">
                        {artist.name}
                      </div>
                      <div className="text-xs text-cream/40 truncate">
                        {artist.genres.slice(0, 3).join(", ")}
                        {artist.genres.length > 0 && artist.followers > 0
                          ? " · "
                          : ""}
                        {artist.followers > 0
                          ? `${artist.followers.toLocaleString()} followers`
                          : ""}
                      </div>
                    </div>
                    <SpotifyLink
                      href={spotifyOpenUrl("artist", artist.id)}
                    />
                  </div>
                ))}
              </div>
              <ShowMore
                shown={Math.min(visibleCount, filteredArtists.length)}
                total={filteredArtists.length}
                onMore={showMore}
              />
            </>
          )}
        </section>
      )}

      {/* Recently played */}
      {tab === "recent" && (
        <section className="flex flex-col gap-1.5">
          <div className="text-xs text-cream/40">
            {filteredRecent.length.toLocaleString()} recently played
          </div>
          {filteredRecent.length === 0 ? (
            <EmptyState label="No recently played tracks match your search." />
          ) : (
            <>
              {filteredRecent.slice(0, visibleCount).map((t, i) => (
                <ReaderTrackRow
                  key={`${t.id}-${t.played_at}-${i}`}
                  track={t}
                  playedAt={t.played_at}
                />
              ))}
              <ShowMore
                shown={Math.min(visibleCount, filteredRecent.length)}
                total={filteredRecent.length}
                onMore={showMore}
              />
            </>
          )}
        </section>
      )}
    </div>
  );
}

// ── Reader row components ────────────────────────────────────────────────────

function SpotifyLink({
  href,
  label = "Open in Spotify",
}: {
  href: string;
  label?: string;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener"
      onClick={(e) => e.stopPropagation()}
      aria-label={label}
      title={label}
      className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg bg-cream/[0.06] hover:bg-spotify/20 border border-cream/[0.06] hover:border-spotify/40 text-xs text-cream/70 hover:text-cream transition-colors flex-shrink-0"
    >
      <ExternalLink size={13} />
      <span className="hidden sm:inline">{label}</span>
    </a>
  );
}

function ReaderTrackRow({
  track,
  index,
  showCover = true,
  playedAt,
}: {
  track: ReaderTrack;
  index?: number;
  showCover?: boolean;
  playedAt?: string;
}) {
  return (
    <div className="flex items-center gap-3 px-3 py-2 rounded-xl bg-cream/[0.02] hover:bg-cream/[0.05] border border-cream/[0.04] transition-colors">
      {index != null && (
        <span className="w-5 flex-shrink-0 text-right text-xs text-cream/30 tabular-nums select-none">
          {index}
        </span>
      )}
      {showCover && (
        <div className="w-10 h-10 flex-shrink-0 rounded-lg overflow-hidden bg-cream/[0.06]">
          {track.cover_url ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={track.cover_url}
              alt=""
              loading="lazy"
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center">
              <Music size={14} className="text-cream/20" />
            </div>
          )}
        </div>
      )}
      <div className="flex-1 min-w-0">
        <div className="text-sm text-cream/90 truncate">
          {track.name || "Untitled"}
        </div>
        <div className="text-xs text-cream/40 truncate">
          {track.artist}
          {track.album ? ` · ${track.album}` : ""}
          {playedAt ? ` · played ${formatPlayedAt(playedAt)}` : ""}
        </div>
      </div>
      <span className="hidden sm:inline text-xs text-cream/30 tabular-nums flex-shrink-0">
        {formatDuration(track.duration_ms)}
      </span>
      <SpotifyLink href={spotifyOpenUrl("track", track.id)} />
    </div>
  );
}

function FallbackRow({ label, href }: { label: string; href: string }) {
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-3 rounded-xl bg-cream/[0.02] border border-cream/[0.04]">
      <span className="text-xs text-cream/40">{label}</span>
      <SpotifyLink href={href} />
    </div>
  );
}

function ShowMore({
  shown,
  total,
  onMore,
}: {
  shown: number;
  total: number;
  onMore: () => void;
}) {
  if (shown >= total) return null;
  return (
    <button
      type="button"
      onClick={onMore}
      className="self-center mt-2 inline-flex items-center gap-1.5 h-9 px-4 rounded-xl bg-cream/[0.04] border border-cream/[0.06] text-xs text-cream/60 hover:bg-cream/[0.08] hover:text-cream/90 transition-colors"
    >
      Show more ({total - shown} remaining)
    </button>
  );
}

function EmptyState({ label }: { label: string }) {
  return (
    <div className="text-center py-10 text-sm text-cream/30 rounded-xl bg-cream/[0.02] border border-cream/[0.04]">
      {label}
    </div>
  );
}
