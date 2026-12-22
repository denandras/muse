"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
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
import { spotifyOpenUrl, type ReaderTrack } from "@/lib/spotify-reader";
import type {
  SnapshotSummary,
  SnapshotTracksPage,
  SyncProgress,
} from "@/lib/spotify-snapshot";

/**
 * /reader — the Spotify reader, rendered from the persisted Supabase
 * snapshot (public.reader_snapshots) instead of hydrating ~750 Spotify
 * endpoints from the browser on every load.
 *
 * On mount: GET /api/spotify/snapshot/summary (small, fast). If a snapshot
 * exists the reader paints immediately, the Everything list is loaded
 * page-by-page from /api/spotify/snapshot/tracks, and Albums / Playlists
 * fetch their track chunks lazily when a row is expanded.
 *
 * The Sync button runs POST /api/spotify/snapshot/sync in a loop (one bounded
 * server-side chunk per call, resumable, persisted after every chunk) until
 * the snapshot is complete, then reloads the summary + tracks.
 *
 * No in-app playback: every row opens in Spotify.
 */

type Tab = "everything" | "albums" | "playlists" | "artists" | "recent";
type Status = "loading" | "ready" | "empty" | "expired" | "error";

const PAGE_CHUNK = 200;
const TRACKS_PAGE_LIMIT = 2000;
const TRACKS_PAGE_CONCURRENCY = 4;
/** POST /api/spotify/snapshot/sync attempts per chunk before giving up. */
const SYNC_MAX_ATTEMPTS = 3;
/** Backoff between retries of a failed sync chunk (e.g. a Cloudflare 524). */
const SYNC_RETRY_DELAY_MS = 2000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function formatSyncedAt(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Human phrasing for a quota reset moment, in the viewer's local time:
 * "at 16:10" (today), "tomorrow at 16:10", or "Thu 25 Dec at 16:10".
 * Empty when the moment is missing, invalid or already past.
 */
function formatResetTime(
  iso: string | null | undefined,
  now: Date = new Date()
): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getTime() <= now.getTime()) return "";
  const time = d.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const dayStart = (x: Date) =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const dayDiff = Math.round(
    (dayStart(d) - dayStart(now)) / (24 * 60 * 60 * 1000)
  );
  if (dayDiff <= 0) return `at ${time}`;
  if (dayDiff === 1) return `tomorrow at ${time}`;
  const date = d.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  return `${date} at ${time}`;
}

function syncProgressPercent(progress: SyncProgress | null): number {
  if (!progress) return 0;
  if (typeof progress.percent === "number" && Number.isFinite(progress.percent)) {
    return Math.max(0, Math.min(100, Math.round(progress.percent)));
  }
  return progress.done ? 100 : 0;
}

function syncProgressLabel(progress: SyncProgress | null): string {
  if (!progress) return "Connecting to Spotify…";
  if (progress.label) return progress.label;
  switch (progress.phase) {
    case "summary":
      return "Reading your library…";
    case "albums":
      if (progress.albumDone >= progress.albumTotal && progress.playlistTotal > 0) {
        return `Syncing playlists ${progress.playlistDone}/${progress.playlistTotal}…`;
      }
      return `Syncing albums ${progress.albumDone}/${progress.albumTotal}…`;
    case "playlists":
      return `Syncing playlists ${progress.playlistDone}/${progress.playlistTotal}…`;
    case "finalize":
      return "Finishing sync…";
  }
}

export default function LibraryPage() {
  const [status, setStatus] = useState<Status>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [summary, setSummary] = useState<SnapshotSummary | null>(null);
  const [flatTracks, setFlatTracks] = useState<ReaderTrack[]>([]);
  const [flatTotal, setFlatTotal] = useState(0);
  const [tracksLoading, setTracksLoading] = useState(false);

  const [albumTracks, setAlbumTracks] = useState<Record<string, ReaderTrack[]>>(
    {}
  );
  const [playlistTracks, setPlaylistTracks] = useState<
    Record<string, ReaderTrack[]>
  >({});
  const [forbiddenPlaylists, setForbiddenPlaylists] = useState<
    Record<string, true>
  >({});
  const [loadingAlbums, setLoadingAlbums] = useState<Record<string, boolean>>(
    {}
  );
  /** Albums whose track list is not in the snapshot yet (quota pending). */
  const [pendingAlbumIds, setPendingAlbumIds] = useState<
    Record<string, boolean>
  >({});
  const [loadingPlaylists, setLoadingPlaylists] = useState<
    Record<string, boolean>
  >({});

  const [syncing, setSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const autoSyncRef = useRef(false);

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

  // ── Sync loop: POST one bounded chunk at a time until done ────────────────
  const runSync = useCallback(async () => {
    setSyncing(true);
    setSyncError(null);
    setSyncProgress(null);
    try {
      let cursor: string | null = null;
      for (;;) {
        let progress: SyncProgress | null = null;
        let failure: string | null = null;

        // Retry the same chunk a couple of times (2 s backoff) before giving
        // up — a transient Cloudflare 524 or network blip should not abort a
        // long resumable sync.
        for (let attempt = 1; attempt <= SYNC_MAX_ATTEMPTS; attempt++) {
          let res: Response;
          try {
            res = await fetch("/api/spotify/snapshot/sync", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ cursor }),
            });
          } catch {
            failure = "Could not reach the server while syncing.";
            if (attempt < SYNC_MAX_ATTEMPTS) {
              await sleep(SYNC_RETRY_DELAY_MS);
              continue;
            }
            break;
          }

          if (res.status === 401) {
            setStatus("expired");
            return;
          }

          if (!res.ok) {
            const body = (await res.json().catch(() => null)) as {
              error?: string;
            } | null;
            failure = body?.error ?? `Sync failed (${res.status})`;
            if (attempt < SYNC_MAX_ATTEMPTS) {
              await sleep(SYNC_RETRY_DELAY_MS);
              continue;
            }
            break;
          }

          try {
            progress = (await res.json()) as SyncProgress;
            failure = null;
            break;
          } catch {
            failure = "Could not read the sync response.";
            if (attempt < SYNC_MAX_ATTEMPTS) {
              await sleep(SYNC_RETRY_DELAY_MS);
              continue;
            }
            break;
          }
        }

        if (!progress) {
          setSyncError(failure ?? "Sync failed");
          return;
        }

        setSyncProgress(progress);
        if (progress.done) break;
        cursor = "continue";
      }
      // Fresh snapshot written — reload summary + tracks.
      setReloadTick((n) => n + 1);
    } finally {
      setSyncing(false);
    }
  }, []);

  useEffect(() => {
    setVisibleCount(PAGE_CHUNK);
  }, [tab, search]);

  // ── Initial load: snapshot summary + paginated flat tracks ────────────────
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const aborted = () => signal.aborted;

    async function load() {
      setStatus("loading");
      setErrorMessage(null);
      setFlatTracks([]);
      setFlatTotal(0);
      setAlbumTracks({});
      setPlaylistTracks({});
      setForbiddenPlaylists({});
      setLoadingAlbums({});
      setPendingAlbumIds({});
      setLoadingPlaylists({});

      let snapshotSummary: SnapshotSummary;
      try {
        const res = await fetch("/api/spotify/snapshot/summary", {
          cache: "no-store",
          signal,
        });
        if (res.status === 401) {
          if (!aborted()) setStatus("expired");
          return;
        }
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          if (!aborted()) {
            setStatus("error");
            setErrorMessage(
              body?.error ?? `Snapshot API error ${res.status}`
            );
          }
          return;
        }
        snapshotSummary = (await res.json()) as SnapshotSummary;
      } catch (err) {
        if (aborted() || (err as Error)?.name === "AbortError") return;
        setStatus("error");
        setErrorMessage("Could not reach the server.");
        return;
      }

      if (aborted()) return;

      setSummary(snapshotSummary);
      setForbiddenPlaylists(snapshotSummary.forbiddenPlaylists ?? {});

      if (!snapshotSummary.hasSnapshot) {
        setStatus("empty");
        // Auto-start the sync loop once; the user only sees progress.
        if (!autoSyncRef.current) {
          autoSyncRef.current = true;
          void runSync();
        }
        return;
      }

      setStatus("ready");
      setFlatTotal(snapshotSummary.trackTotal ?? 0);
      setTracksLoading(true);

      // Load the flat, de-duplicated Everything list page by page: page 0
      // paints immediately, the remaining pages are fetched in small ordered
      // batches (a handful of calls total).
      try {
        const fetchPage = async (
          offset: number
        ): Promise<SnapshotTracksPage | "expired" | null> => {
          const res = await fetch(
            `/api/spotify/snapshot/tracks?offset=${offset}&limit=${TRACKS_PAGE_LIMIT}`,
            { cache: "no-store", signal }
          );
          if (res.status === 401) return "expired";
          if (!res.ok) return null;
          return (await res.json()) as SnapshotTracksPage;
        };

        const first = await fetchPage(0);
        if (aborted()) return;
        if (first === "expired") {
          setStatus("expired");
          return;
        }
        if (first) {
          setFlatTracks(first.items);
          setFlatTotal(first.total);
          if (first.hasMore && first.items.length > 0) {
            const pageCount = Math.ceil(first.total / TRACKS_PAGE_LIMIT);
            const offsets: number[] = [];
            for (let p = 1; p < pageCount; p++) {
              offsets.push(p * TRACKS_PAGE_LIMIT);
            }
            for (
              let i = 0;
              i < offsets.length;
              i += TRACKS_PAGE_CONCURRENCY
            ) {
              const batch = offsets.slice(i, i + TRACKS_PAGE_CONCURRENCY);
              const pages = await Promise.all(batch.map((o) => fetchPage(o)));
              if (aborted()) return;
              if (pages.some((pg) => pg === "expired")) {
                setStatus("expired");
                return;
              }
              for (const pg of pages) {
                if (pg && pg !== "expired" && pg.items.length > 0) {
                  setFlatTracks((prev) => [...prev, ...pg.items]);
                }
              }
            }
          }
        }
      } catch (err) {
        if (aborted() || (err as Error)?.name === "AbortError") return;
        /* keep whatever pages loaded */
      } finally {
        if (!aborted()) setTracksLoading(false);
      }
    }

    void load();

    return () => controller.abort();
  }, [reloadTick, runSync]);

  // ── Lazy track chunks for expanded albums / playlists ─────────────────────
  const ensureAlbumTracks = useCallback(async (albumId: string) => {
    setLoadingAlbums((prev) => ({ ...prev, [albumId]: true }));
    try {
      const res = await fetch(
        `/api/spotify/snapshot/album-tracks?ids=${encodeURIComponent(albumId)}`,
        { cache: "no-store" }
      );
      if (res.status === 401) {
        setStatus("expired");
        return;
      }
      if (res.ok) {
        const body = (await res.json()) as {
          tracksByAlbum?: Record<string, ReaderTrack[]>;
          missing?: string[];
        };
        const tracks = body.tracksByAlbum?.[albumId];
        if (tracks === undefined || body.missing?.includes(albumId)) {
          // Not hydrated yet (Spotify quota) — keep it marked pending.
          setPendingAlbumIds((prev) => ({ ...prev, [albumId]: true }));
        } else {
          setAlbumTracks((prev) => ({ ...prev, [albumId]: tracks }));
        }
      } else {
        setAlbumTracks((prev) => ({ ...prev, [albumId]: [] }));
      }
    } catch {
      setAlbumTracks((prev) => ({ ...prev, [albumId]: [] }));
    } finally {
      setLoadingAlbums((prev) => {
        const next = { ...prev };
        delete next[albumId];
        return next;
      });
    }
  }, []);

  const ensurePlaylistTracks = useCallback(async (playlistId: string) => {
    setLoadingPlaylists((prev) => ({ ...prev, [playlistId]: true }));
    try {
      const res = await fetch(
        `/api/spotify/snapshot/playlist-tracks?ids=${encodeURIComponent(playlistId)}`,
        { cache: "no-store" }
      );
      if (res.status === 401) {
        setStatus("expired");
        return;
      }
      if (res.ok) {
        const body = (await res.json()) as {
          tracksByPlaylist?: Record<string, ReaderTrack[]>;
          forbidden?: Record<string, true>;
        };
        if (body.forbidden?.[playlistId]) {
          setForbiddenPlaylists((prev) => ({ ...prev, [playlistId]: true }));
          setPlaylistTracks((prev) => ({ ...prev, [playlistId]: [] }));
        } else {
          const tracks = body.tracksByPlaylist?.[playlistId] ?? [];
          setPlaylistTracks((prev) => ({ ...prev, [playlistId]: tracks }));
        }
      } else {
        setPlaylistTracks((prev) => ({ ...prev, [playlistId]: [] }));
      }
    } catch {
      setPlaylistTracks((prev) => ({ ...prev, [playlistId]: [] }));
    } finally {
      setLoadingPlaylists((prev) => {
        const next = { ...prev };
        delete next[playlistId];
        return next;
      });
    }
  }, []);

  const toggleAlbum = (albumId: string) => {
    const nextOpen = !expandedAlbums[albumId];
    setExpandedAlbums((prev) => ({ ...prev, [albumId]: nextOpen }));
    if (
      nextOpen &&
      albumTracks[albumId] === undefined &&
      !loadingAlbums[albumId] &&
      !pendingAlbumIds[albumId]
    ) {
      void ensureAlbumTracks(albumId);
    }
  };

  const togglePlaylist = (playlistId: string) => {
    const nextOpen = !expandedPlaylists[playlistId];
    setExpandedPlaylists((prev) => ({ ...prev, [playlistId]: nextOpen }));
    const forbidden =
      !!forbiddenPlaylists[playlistId] ||
      !!summary?.forbiddenPlaylists?.[playlistId];
    if (
      nextOpen &&
      !forbidden &&
      playlistTracks[playlistId] === undefined &&
      !loadingPlaylists[playlistId]
    ) {
      void ensurePlaylistTracks(playlistId);
    }
  };

  const counts = summary?.counts ?? {
    liked: 0,
    albums: 0,
    playlists: 0,
    artists: 0,
    recent: 0,
  };
  const albums = summary?.albums ?? [];
  const playlists = summary?.playlists ?? [];
  const artists = summary?.artists ?? [];
  const recent = summary?.recent ?? [];
  const albumTrackCounts = summary?.albumTrackCounts ?? {};
  const playlistTrackCounts = summary?.playlistTrackCounts ?? {};
  const pendingAlbumTracks = summary?.pendingAlbumTracks ?? 0;
  const albumsTotal = albums.length || counts.albums;
  const quotaResetAt =
    summary?.rateLimitedUntil ?? syncProgress?.rateLimitedUntil ?? null;
  const quotaResetLabel = formatResetTime(quotaResetAt);
  const resetHint = quotaResetLabel ? ` (resets ${quotaResetLabel})` : "";

  const q = search.trim().toLowerCase();
  const matches = useCallback(
    (hay: string) => !q || hay.toLowerCase().includes(q),
    [q]
  );

  // Flat, de-duplicated list — already de-duped server-side in the snapshot.
  const everythingTracks = flatTracks;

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
    () => artists.filter((a) => matches(`${a.name} ${a.genres.join(" ")}`)),
    [artists, matches]
  );
  const filteredRecent = useMemo(
    () =>
      recent.filter((t) => matches(`${t.name} ${t.artist} ${t.album}`)),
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

  // ── No snapshot yet — auto-started sync with progress ────────────────────
  if (status === "empty" || !summary) {
    return (
      <div className="flex items-center justify-center p-6 min-h-[60vh]">
        <div className="w-full max-w-md rounded-2xl bg-cream/[0.03] border border-cream/[0.08] p-6 flex flex-col items-center gap-4 text-center">
          <div>
            <h1 className="text-lg font-semibold text-cream">
              No snapshot yet — Sync your Spotify library
            </h1>
            <p className="text-sm text-cream/50 mt-1">
              The first sync reads your whole library once and stores it. After
              that, this page loads instantly.
            </p>
          </div>
          {syncing && (
            <div className="w-full flex flex-col gap-2">
              <div className="flex items-center gap-2 text-sm text-cream/60">
                <Loader2 size={14} className="animate-spin flex-shrink-0" />
                <span className="flex-1 text-left">
                  {syncProgressLabel(syncProgress)}
                </span>
                <span className="text-xs font-medium tabular-nums text-spotify flex-shrink-0">
                  {syncProgressPercent(syncProgress)}%
                </span>
              </div>
              <SyncProgressTrack percent={syncProgressPercent(syncProgress)} />
            </div>
          )}
          {syncError && !syncing && (
            <div className="text-xs text-warning-light flex items-center gap-1.5">
              <AlertCircle size={13} />
              {syncError}
            </div>
          )}
          <button
            type="button"
            onClick={() => void runSync()}
            disabled={syncing}
            className="inline-flex items-center justify-center gap-2 h-11 px-5 rounded-xl bg-spotify text-base text-sm font-semibold hover:bg-spotify-hover transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
          >
            <RefreshCw size={15} className={syncing ? "animate-spin" : ""} />
            {syncing ? "Syncing…" : "Sync"}
          </button>
        </div>
      </div>
    );
  }

  const syncedLabel = formatSyncedAt(summary.syncedAt);

  return (
    <div className="max-w-6xl mx-auto p-4 sm:p-6 flex flex-col gap-4">
      {/* Search + Sync + summary counts */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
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
          <button
            type="button"
            onClick={() => void runSync()}
            disabled={syncing}
            aria-label="Sync Spotify library"
            title="Sync Spotify library"
            className="inline-flex items-center justify-center gap-1.5 h-10 px-3.5 rounded-xl bg-cream/[0.06] hover:bg-cream/[0.1] border border-cream/[0.08] text-sm text-cream/80 hover:text-cream transition-colors disabled:opacity-60 disabled:cursor-not-allowed flex-shrink-0"
          >
            <RefreshCw size={14} className={syncing ? "animate-spin" : ""} />
            <span>{syncing ? "Syncing…" : "Sync"}</span>
          </button>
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
          {syncedLabel && (
            <>
              <span className="text-cream/20">·</span>
              <span className="text-cream/30">Synced {syncedLabel}</span>
            </>
          )}
          {syncing && (
            <span className="ml-2 inline-flex items-center gap-1.5 text-cream/40">
              <Loader2 size={11} className="animate-spin" />
              {syncProgressLabel(syncProgress)}
              <span className="tabular-nums text-spotify">
                {syncProgressPercent(syncProgress)}%
              </span>
            </span>
          )}
          {syncError && !syncing && (
            <span className="ml-2 inline-flex items-center gap-1.5 text-warning-light/80">
              <AlertCircle size={11} />
              {syncError}
            </span>
          )}
        </div>
      </div>

      {/* Calm quota notice — album track lists still pending after a 429 */}
      {pendingAlbumTracks > 0 && (
        <div
          role="status"
          className="rounded-xl bg-cream/[0.03] border border-cream/[0.06] px-3.5 py-2.5 text-xs text-cream/60"
        >
          Spotify quota reached — album track lists are pending (
          {`${pendingAlbumTracks}/${albumsTotal}`}).{" "}
          {quotaResetLabel
            ? `Spotify resets ${quotaResetLabel} — press Sync then to fill them in.`
            : "Press Sync again later to fill them in."}
        </div>
      )}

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
            {(tracksLoading && filteredEverything.length === 0
              ? flatTotal
              : filteredEverything.length
            ).toLocaleString()}{" "}
            track
            {(tracksLoading && filteredEverything.length === 0
              ? flatTotal
              : filteredEverything.length) === 1
              ? ""
              : "s"}
            {tracksLoading ? " (loading…)" : ""}
          </div>
          {filteredEverything.length === 0 ? (
            <EmptyState
              label={
                tracksLoading
                  ? "Loading tracks from your snapshot…"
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
                const loadingTracks = loadingAlbums[album.id] === true;
                const storedCount = albumTrackCounts[album.id];
                return (
                  <div
                    key={album.id}
                    className="rounded-xl bg-cream/[0.02] border border-cream/[0.04] overflow-hidden"
                  >
                    <div className="flex items-center gap-3 px-3 py-2.5 hover:bg-cream/[0.04] transition-colors">
                      <button
                        type="button"
                        onClick={() => toggleAlbum(album.id)}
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
                        onClick={() => toggleAlbum(album.id)}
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
                        onClick={() => toggleAlbum(album.id)}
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
                            : storedCount
                              ? ` · ${storedCount} tracks`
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
                                  cover_url: t.cover_url ?? album.cover_url,
                                }}
                                index={i + 1}
                                showCover={false}
                              />
                            ))
                          )
                        ) : loadingTracks ? (
                          <div className="flex items-center gap-2 py-3 text-xs text-cream/40">
                            <Loader2 size={13} className="animate-spin" />
                            Loading album tracks…
                          </div>
                        ) : pendingAlbumIds[album.id] ? (
                          <FallbackRow
                            label={`Track list pending — Spotify quota${resetHint}`}
                            href={spotifyOpenUrl("album", album.id)}
                          />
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
                const loadingTracks = loadingPlaylists[pl.id] === true;
                return (
                  <div
                    key={pl.id}
                    className="rounded-xl bg-cream/[0.02] border border-cream/[0.04] overflow-hidden"
                  >
                    <div className="flex items-center gap-3 px-3 py-2.5 hover:bg-cream/[0.04] transition-colors">
                      <button
                        type="button"
                        onClick={() => togglePlaylist(pl.id)}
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
                        onClick={() => togglePlaylist(pl.id)}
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
                            <ListMusic size={18} className="text-cream/20" />
                          </div>
                        )}
                      </div>
                      <div
                        className="flex-1 min-w-0 cursor-pointer"
                        onClick={() => togglePlaylist(pl.id)}
                      >
                        <div className="text-sm font-medium text-cream/90 truncate">
                          {pl.name}
                        </div>
                        <div className="text-xs text-cream/40 truncate">
                          {playlistTrackCounts[pl.id] ?? pl.track_count} tracks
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
                            <Loader2 size={13} className="animate-spin" />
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
                    <SpotifyLink href={spotifyOpenUrl("artist", artist.id)} />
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

function SyncProgressTrack({ percent }: { percent: number }) {
  return (
    <div
      role="progressbar"
      aria-label="Sync progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className="w-full h-1.5 rounded-full bg-cream/[0.08] overflow-hidden"
    >
      <div
        className="h-full rounded-full bg-spotify transition-[width] duration-500 ease-out"
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}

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
