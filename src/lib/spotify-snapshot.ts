/**
 * Spotify reader — persistent snapshot (stored in Supabase `reader_snapshots`).
 *
 * The live reader used to hydrate ~750 endpoints from the browser on every
 * page load (10 minutes). Instead, a Sync job runs server-side in bounded,
 * resumable chunks and writes ONE snapshot row per user. /library then renders
 * from the snapshot (summary + paginated flat tracks + lazy album/playlist
 * track chunks) without touching Spotify.
 *
 * Each POST /api/spotify/snapshot/sync executes ONE time-budgeted chunk
 * (default 45 s, well below Cloudflare's 100 s 524). List reads use parallel
 * offset paging; the summary phase is resumable section-by-section and the
 * album/playlist phases stop picking new ids once the budget is spent, so a
 * chunk always returns quickly with `done: false` and the client simply calls
 * again until `done: true`.
 *
 * This module holds the pure snapshot types/helpers and the chunked sync
 * engine. Persistence lives in src/lib/snapshot-store.ts (Supabase) and the
 * Spotify reads come from src/lib/spotify-reader.ts.
 */

import {
  dedupeById,
  dedupeTracks,
  fetchAlbumTracks,
  fetchFollowedArtistsPage,
  fetchLikedTracksPageBatch,
  fetchPlaylistTracks,
  fetchPlaylistsPageBatch,
  fetchRecentlyPlayed,
  fetchSavedAlbumsPageBatch,
  SPOTIFY_PAGE_CONCURRENCY,
  SpotifyApiError,
  type ReaderAlbum,
  type ReaderArtist,
  type ReaderPlayedTrack,
  type ReaderPlaylist,
  type ReaderTrack,
  type SpotifyFetchOptions,
  type SpotifySession,
} from "./spotify-reader";

// ──────────────────────────────────────────────────────────────────────────────
// Snapshot shapes
// ──────────────────────────────────────────────────────────────────────────────

export interface SnapshotCounts {
  liked: number;
  albums: number;
  playlists: number;
  artists: number;
  recent: number;
}

export interface ReaderSnapshotData {
  counts: SnapshotCounts;
  liked: ReaderTrack[];
  albums: ReaderAlbum[];
  albumTracks: Record<string, ReaderTrack[]>;
  playlists: ReaderPlaylist[];
  playlistTracks: Record<string, ReaderTrack[]>;
  forbiddenPlaylists: Record<string, true>;
  artists: ReaderArtist[];
  recent: ReaderPlayedTrack[];
  /** ISO timestamp of the last COMPLETED sync (null while a sync is running). */
  syncedAt: string | null;
}

export type SnapshotSyncPhase = "summary" | "albums" | "playlists" | "finalize";

/** Sections read during the summary phase, in order. */
export type SnapshotSummarySection =
  | "liked"
  | "albums"
  | "playlists"
  | "artists"
  | "recent";

/**
 * Resumable cursor of the summary phase, persisted in `sync_state.summary`.
 * `section` names the section being read; the matching offset/cursor says
 * where to pick up next call.
 */
export interface SnapshotSummaryProgress {
  section: SnapshotSummarySection | "done";
  likedOffset: number;
  albumsOffset: number;
  playlistsOffset: number;
  artistsAfter: string | null;
  recentDone: boolean;
  /** Totals reported by Spotify per section (0 until known). */
  totals: SnapshotCounts;
}

export interface SnapshotSyncState {
  inProgress: boolean;
  /** Present while the summary phase is still reading the library. */
  summary?: SnapshotSummaryProgress;
  pendingAlbums: string[];
  pendingPlaylists: string[];
  albumDone: number;
  albumTotal: number;
  playlistDone: number;
  playlistTotal: number;
  failedAlbums?: string[];
  failedPlaylists?: string[];
  startedAt?: string;
  /**
   * ISO timestamp until which Spotify's catalog quota is exhausted (from a
   * 429 Retry-After). While in the future the album phase is skipped.
   */
  rateLimitedUntil?: string;
}

export interface SnapshotRow {
  data: ReaderSnapshotData | null;
  syncState: SnapshotSyncState | null;
  syncedAt: string | null;
}

export interface SnapshotStore {
  load(userId: string): Promise<SnapshotRow | null>;
  save(
    userId: string,
    patch: {
      data?: ReaderSnapshotData;
      syncState?: SnapshotSyncState;
      syncedAt?: string | null;
    }
  ): Promise<void>;
}

export interface SnapshotSummary {
  hasSnapshot: boolean;
  counts: SnapshotCounts;
  albums: ReaderAlbum[];
  playlists: ReaderPlaylist[];
  artists: ReaderArtist[];
  recent: ReaderPlayedTrack[];
  forbiddenPlaylists: Record<string, true>;
  albumTrackCounts: Record<string, number>;
  playlistTrackCounts: Record<string, number>;
  trackTotal: number;
  syncedAt: string | null;
  syncInProgress: boolean;
  /** Albums in the snapshot whose track list has not been hydrated yet. */
  pendingAlbumTracks: number;
  /** ISO time until which Spotify's quota blocks album-track hydration. */
  rateLimitedUntil: string | null;
}

export interface SnapshotTracksPage {
  items: ReaderTrack[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export interface SyncProgress {
  done: boolean;
  phase: SnapshotSyncPhase;
  albumDone: number;
  albumTotal: number;
  playlistDone: number;
  playlistTotal: number;
  counts?: SnapshotCounts;
  syncedAt?: string;
  /** Human-readable progress line, e.g. "Reading your library (liked 900/1761)…". */
  label?: string;
  /** Overall sync completion, 0–100 (summary 0–30, album/playlist tracks 30–100). */
  percent?: number;
  /** True when the sync finalized without every track list (quota window). */
  incomplete?: boolean;
  pendingAlbums: number;
  pendingPlaylists: number;
  /** ISO time until which Spotify's quota blocks album-track hydration. */
  rateLimitedUntil?: string;
}

// ──────────────────────────────────────────────────────────────────────────────
// Defaults
// ──────────────────────────────────────────────────────────────────────────────

/** Tracks per /api/spotify/snapshot/tracks response (~700 KB for 2000). */
export const SNAPSHOT_TRACKS_DEFAULT_LIMIT = 2000;
export const SNAPSHOT_TRACKS_MAX_LIMIT = 2000;

/** Bounded work per POST /api/spotify/snapshot/sync call. */
export const SYNC_ALBUM_BATCH = 80;
export const SYNC_PLAYLIST_BATCH = 40;
export const SYNC_CONCURRENCY = 6;

/**
 * Wall-clock budget of ONE sync chunk. Cloudflare answers 524 after 100 s,
 * so every chunk must return well below that; when the budget runs out the
 * chunk persists what it has and returns `done: false` (never an error).
 */
export const SYNC_CHUNK_BUDGET_MS = 45_000;

/** Offset pages read per summary paging batch (first page + parallel rest). */
export const SYNC_SUMMARY_BATCH_PAGES = SPOTIFY_PAGE_CONCURRENCY + 1;

/**
 * A 429 whose Retry-After is at least this long is treated as a daily-quota
 * window rather than a transient blip: the album/playlist pool stops, the
 * remaining ids stay pending and the sync finalizes partially.
 */
export const SNAPSHOT_QUOTA_MIN_WAIT_SEC = 60;

/** Wait recorded when a quota 429 carries no usable Retry-After. */
export const SNAPSHOT_QUOTA_FALLBACK_WAIT_SEC = 3600;

/** True when a Spotify error means the daily/catalog quota is exhausted. */
export function isSpotifyQuotaError(err: unknown): err is SpotifyApiError {
  if (!(err instanceof SpotifyApiError) || err.status !== 429) return false;
  if (err.reason === "QUOTA_EXCEEDED") return true;
  return (err.retryAfterSec ?? 0) >= SNAPSHOT_QUOTA_MIN_WAIT_SEC;
}

// ──────────────────────────────────────────────────────────────────────────────
// Pure helpers
// ──────────────────────────────────────────────────────────────────────────────

export function emptyCounts(): SnapshotCounts {
  return { liked: 0, albums: 0, playlists: 0, artists: 0, recent: 0 };
}

export function emptySnapshotData(): ReaderSnapshotData {
  return {
    counts: emptyCounts(),
    liked: [],
    albums: [],
    albumTracks: {},
    playlists: [],
    playlistTracks: {},
    forbiddenPlaylists: {},
    artists: [],
    recent: [],
    syncedAt: null,
  };
}

/** Normalizes a raw jsonb blob from Supabase into a complete snapshot. */
export function normalizeSnapshotData(raw: unknown): ReaderSnapshotData {
  const base = emptySnapshotData();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const r = raw as Record<string, unknown>;
  const countsRaw =
    r.counts && typeof r.counts === "object"
      ? (r.counts as Record<string, unknown>)
      : {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const asArray = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
  const asRecord = <T>(v: unknown): Record<string, T> =>
    v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, T>)
      : {};
  return {
    counts: {
      liked: num(countsRaw.liked),
      albums: num(countsRaw.albums),
      playlists: num(countsRaw.playlists),
      artists: num(countsRaw.artists),
      recent: num(countsRaw.recent),
    },
    liked: asArray<ReaderTrack>(r.liked),
    albums: asArray<ReaderAlbum>(r.albums),
    albumTracks: asRecord<ReaderTrack[]>(r.albumTracks),
    playlists: asArray<ReaderPlaylist>(r.playlists),
    playlistTracks: asRecord<ReaderTrack[]>(r.playlistTracks),
    forbiddenPlaylists: asRecord<true>(r.forbiddenPlaylists),
    artists: asArray<ReaderArtist>(r.artists),
    recent: asArray<ReaderPlayedTrack>(r.recent),
    syncedAt: typeof r.syncedAt === "string" ? r.syncedAt : null,
  };
}

const SUMMARY_SECTIONS: readonly string[] = [
  "liked",
  "albums",
  "playlists",
  "artists",
  "recent",
  "done",
];

export function emptySummaryProgress(): SnapshotSummaryProgress {
  return {
    section: "liked",
    likedOffset: 0,
    albumsOffset: 0,
    playlistsOffset: 0,
    artistsAfter: null,
    recentDone: false,
    totals: emptyCounts(),
  };
}

export function normalizeSummaryProgress(
  raw: unknown
): SnapshotSummaryProgress | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  const totalsRaw =
    r.totals && typeof r.totals === "object" && !Array.isArray(r.totals)
      ? (r.totals as Record<string, unknown>)
      : {};
  const section =
    typeof r.section === "string" && SUMMARY_SECTIONS.includes(r.section)
      ? (r.section as SnapshotSummaryProgress["section"])
      : "liked";
  return {
    section,
    likedOffset: num(r.likedOffset),
    albumsOffset: num(r.albumsOffset),
    playlistsOffset: num(r.playlistsOffset),
    artistsAfter:
      typeof r.artistsAfter === "string" && r.artistsAfter.length > 0
        ? r.artistsAfter
        : null,
    recentDone: r.recentDone === true,
    totals: {
      liked: num(totalsRaw.liked),
      albums: num(totalsRaw.albums),
      playlists: num(totalsRaw.playlists),
      artists: num(totalsRaw.artists),
      recent: num(totalsRaw.recent),
    },
  };
}

export function normalizeSyncState(raw: unknown): SnapshotSyncState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.inProgress !== "boolean") return null;
  const arr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const state: SnapshotSyncState = {
    inProgress: r.inProgress,
    pendingAlbums: arr(r.pendingAlbums),
    pendingPlaylists: arr(r.pendingPlaylists),
    albumDone: num(r.albumDone),
    albumTotal: num(r.albumTotal),
    playlistDone: num(r.playlistDone),
    playlistTotal: num(r.playlistTotal),
  };
  const summary = normalizeSummaryProgress(r.summary);
  if (summary) state.summary = summary;
  const failedAlbums = arr(r.failedAlbums);
  if (failedAlbums.length > 0) state.failedAlbums = failedAlbums;
  const failedPlaylists = arr(r.failedPlaylists);
  if (failedPlaylists.length > 0) state.failedPlaylists = failedPlaylists;
  if (typeof r.startedAt === "string") state.startedAt = r.startedAt;
  if (typeof r.rateLimitedUntil === "string" && r.rateLimitedUntil.length > 0) {
    state.rateLimitedUntil = r.rateLimitedUntil;
  }
  return state;
}

/**
 * Strips a track down to the fields the reader needs: id, name, artist,
 * album, album_id, cover_url, duration_ms (drops uri/track_number/disc_number
 * so the stored snapshot stays small).
 */
export function leanTrack(track: ReaderTrack): ReaderTrack {
  return {
    id: track.id,
    name: track.name,
    artist: track.artist,
    album: track.album,
    album_id: track.album_id ?? null,
    cover_url: track.cover_url ?? null,
    duration_ms: track.duration_ms ?? 0,
  };
}

export function leanTracks(tracks: Array<ReaderTrack | null | undefined>): ReaderTrack[] {
  const out: ReaderTrack[] = [];
  for (const t of tracks) {
    if (t && t.id) out.push(leanTrack(t));
  }
  return out;
}

export function leanPlayedTrack(track: ReaderPlayedTrack): ReaderPlayedTrack {
  return { ...leanTrack(track), played_at: track.played_at };
}

/** Attaches album metadata to an album track (GET /albums/{id}/tracks omits it). */
export function enrichAlbumTrack(
  track: ReaderTrack,
  album?: ReaderAlbum
): ReaderTrack {
  const lean = leanTrack(track);
  if (!album) return lean;
  return {
    ...lean,
    album: lean.album || album.name,
    album_id: lean.album_id ?? album.id,
    cover_url: lean.cover_url ?? album.cover_url,
  };
}

/**
 * Flat, de-duplicated "Everything" list: liked songs + every album's tracks
 * (in saved-album order) + every playlist's tracks (in playlist order).
 */
export function assembleFlatTracks(
  data: Pick<
    ReaderSnapshotData,
    "liked" | "albums" | "albumTracks" | "playlists" | "playlistTracks"
  > | null
): ReaderTrack[] {
  if (!data) return [];
  const all: ReaderTrack[] = [];
  all.push(...(data.liked ?? []));
  for (const album of data.albums ?? []) {
    const list = data.albumTracks?.[album.id];
    if (list) all.push(...list);
  }
  for (const pl of data.playlists ?? []) {
    const list = data.playlistTracks?.[pl.id];
    if (list) all.push(...list);
  }
  return dedupeTracks(all);
}

/**
 * Runs a bounded worker pool over `items`.
 * When `shouldStop()` returns true, workers stop picking new items (items
 * already in flight finish); `shouldStop` is checked before each pick.
 */
export async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  opts: { shouldStop?: () => boolean } = {}
): Promise<void> {
  let next = 0;
  const stop = opts.shouldStop ?? (() => false);
  const runners: Promise<void>[] = [];
  const count = Math.max(1, Math.min(concurrency, items.length));
  for (let i = 0; i < count; i++) {
    runners.push(
      (async () => {
        for (;;) {
          if (stop()) return;
          const idx = next++;
          if (idx >= items.length) return;
          await worker(items[idx]);
        }
      })()
    );
  }
  await Promise.all(runners);
}

/** Parses a comma-separated `ids` query param (deduped, capped at 200). */
export function parseIdsParam(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 200) break;
  }
  return out;
}

export function parseOffsetLimit(
  offsetRaw: string | null | undefined,
  limitRaw: string | null | undefined
): { offset: number; limit: number } {
  const offsetParsed = offsetRaw ? parseInt(offsetRaw, 10) : 0;
  const offset = Number.isFinite(offsetParsed) && offsetParsed > 0 ? offsetParsed : 0;
  const limitParsed = limitRaw ? parseInt(limitRaw, 10) : NaN;
  const limit =
    Number.isFinite(limitParsed) && limitParsed > 0
      ? Math.min(limitParsed, SNAPSHOT_TRACKS_MAX_LIMIT)
      : SNAPSHOT_TRACKS_DEFAULT_LIMIT;
  return { offset, limit };
}

/** One page of the flat de-duplicated Everything list. */
export function paginateSnapshotTracks(
  data: Pick<
    ReaderSnapshotData,
    "liked" | "albums" | "albumTracks" | "playlists" | "playlistTracks"
  > | null,
  offset: number,
  limit: number
): SnapshotTracksPage {
  const all = assembleFlatTracks(data);
  const safeOffset = Math.max(0, Math.floor(offset) || 0);
  const safeLimit = Math.max(
    1,
    Math.min(Math.floor(limit) || SNAPSHOT_TRACKS_DEFAULT_LIMIT, SNAPSHOT_TRACKS_MAX_LIMIT)
  );
  const items = all.slice(safeOffset, safeOffset + safeLimit);
  const hasMore = safeOffset + items.length < all.length;
  return {
    items,
    total: all.length,
    offset: safeOffset,
    limit: safeLimit,
    hasMore,
  };
}

/** Small summary payload for GET /api/spotify/snapshot/summary. */
export function buildSnapshotSummary(
  data: ReaderSnapshotData | null,
  rowSyncedAt?: string | null,
  syncState?: SnapshotSyncState | null
): SnapshotSummary {
  const snapshot = data ?? emptySnapshotData();
  const syncedAt = snapshot.syncedAt ?? rowSyncedAt ?? null;
  const albumTrackCounts: Record<string, number> = {};
  for (const album of snapshot.albums ?? []) {
    albumTrackCounts[album.id] = snapshot.albumTracks?.[album.id]?.length ?? 0;
  }
  for (const [id, list] of Object.entries(snapshot.albumTracks ?? {})) {
    if (!(id in albumTrackCounts)) {
      albumTrackCounts[id] = Array.isArray(list) ? list.length : 0;
    }
  }
  const playlistTrackCounts: Record<string, number> = {};
  for (const pl of snapshot.playlists ?? []) {
    playlistTrackCounts[pl.id] = snapshot.playlistTracks?.[pl.id]?.length ?? 0;
  }
  for (const [id, list] of Object.entries(snapshot.playlistTracks ?? {})) {
    if (!(id in playlistTrackCounts)) {
      playlistTrackCounts[id] = Array.isArray(list) ? list.length : 0;
    }
  }
  const flat = assembleFlatTracks(data);
  const pendingAlbumTracks = (snapshot.albums ?? []).filter(
    (a) => !Array.isArray(snapshot.albumTracks?.[a.id])
  ).length;
  return {
    hasSnapshot: Boolean(syncedAt),
    counts: snapshot.counts,
    albums: snapshot.albums,
    playlists: snapshot.playlists,
    artists: snapshot.artists,
    recent: snapshot.recent,
    forbiddenPlaylists: snapshot.forbiddenPlaylists,
    albumTrackCounts,
    playlistTrackCounts,
    trackTotal: flat.length,
    syncedAt,
    syncInProgress: syncState?.inProgress === true,
    pendingAlbumTracks,
    rateLimitedUntil: syncState?.rateLimitedUntil ?? null,
  };
}

/** Picks requested album tracks out of the snapshot. */
export function pickAlbumTracks(
  data: ReaderSnapshotData | null,
  ids: string[]
): { tracksByAlbum: Record<string, ReaderTrack[]>; missing: string[] } {
  const tracksByAlbum: Record<string, ReaderTrack[]> = {};
  const missing: string[] = [];
  for (const id of ids) {
    const list = data?.albumTracks?.[id];
    if (Array.isArray(list)) tracksByAlbum[id] = list;
    else missing.push(id);
  }
  return { tracksByAlbum, missing };
}

/** Picks requested playlist tracks (and forbidden flags) out of the snapshot. */
export function pickPlaylistTracks(
  data: ReaderSnapshotData | null,
  ids: string[]
): {
  tracksByPlaylist: Record<string, ReaderTrack[]>;
  forbidden: Record<string, true>;
  missing: string[];
} {
  const tracksByPlaylist: Record<string, ReaderTrack[]> = {};
  const forbidden: Record<string, true> = {};
  const missing: string[] = [];
  for (const id of ids) {
    if (data?.forbiddenPlaylists?.[id]) {
      forbidden[id] = true;
      tracksByPlaylist[id] = [];
      continue;
    }
    const list = data?.playlistTracks?.[id];
    if (Array.isArray(list)) tracksByPlaylist[id] = list;
    else missing.push(id);
  }
  return { tracksByPlaylist, forbidden, missing };
}

// ──────────────────────────────────────────────────────────────────────────────
// Sync engine — one time-budgeted, resumable chunk per call
// ──────────────────────────────────────────────────────────────────────────────

/** Human-readable progress line for the summary phase. */
export function summaryProgressLabel(progress: SnapshotSummaryProgress): string {
  const clamp = (done: number, total: number) => Math.min(done, total);
  switch (progress.section) {
    case "liked":
      return progress.totals.liked > 0
        ? `Reading your library (liked ${clamp(
            progress.likedOffset,
            progress.totals.liked
          )}/${progress.totals.liked})…`
        : "Reading your library (liked songs)…";
    case "albums":
      return progress.totals.albums > 0
        ? `Reading your library (saved albums ${clamp(
            progress.albumsOffset,
            progress.totals.albums
          )}/${progress.totals.albums})…`
        : "Reading your library (saved albums)…";
    case "playlists":
      return progress.totals.playlists > 0
        ? `Reading your library (playlists ${clamp(
            progress.playlistsOffset,
            progress.totals.playlists
          )}/${progress.totals.playlists})…`
        : "Reading your library (playlists)…";
    case "artists":
      return progress.totals.artists > 0
        ? `Reading your library (followed artists ${progress.totals.artists})…`
        : "Reading your library (followed artists)…";
    case "recent":
      return "Reading your library (recently played)…";
    case "done":
      return "Reading your library…";
  }
}

/** Share of the overall sync percent spent on reading the library (summary). */
const SUMMARY_STAGE_PERCENT = 30;

const SUMMARY_SECTION_ORDER: readonly SnapshotSummarySection[] = [
  "liked",
  "albums",
  "playlists",
  "artists",
  "recent",
];

function fraction(done: number, total: number): number {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(1, done / total));
}

/** 0..1 completion of the summary phase — each of the five sections counts 1/5. */
export function summaryProgressFraction(
  progress: SnapshotSummaryProgress
): number {
  if (progress.section === "done") return 1;
  const index = SUMMARY_SECTION_ORDER.indexOf(progress.section);
  if (index < 0) return 0;
  let within = 0;
  switch (progress.section) {
    case "liked":
      within = fraction(progress.likedOffset, progress.totals.liked);
      break;
    case "albums":
      within = fraction(progress.albumsOffset, progress.totals.albums);
      break;
    case "playlists":
      within = fraction(progress.playlistsOffset, progress.totals.playlists);
      break;
    // artists (one cursor page at a time) and recent (single page) are too
    // short to measure — they count as done when the section flips.
    default:
      within = 0;
  }
  return (index + within) / SUMMARY_SECTION_ORDER.length;
}

/**
 * Overall sync percent, 0–100: the summary phase fills 0–30 (five equal
 * sections), album + playlist track hydration fills 30–100 by items done.
 */
export function overallSyncPercent(args: {
  phase: SnapshotSyncPhase;
  done?: boolean;
  summaryFraction?: number;
  albumDone: number;
  albumTotal: number;
  playlistDone: number;
  playlistTotal: number;
}): number {
  if (args.done) return 100;
  if (args.phase === "finalize") return 100;
  if (args.phase === "summary") {
    return Math.max(
      0,
      Math.min(
        SUMMARY_STAGE_PERCENT,
        Math.floor((args.summaryFraction ?? 0) * SUMMARY_STAGE_PERCENT)
      )
    );
  }
  const total = args.albumTotal + args.playlistTotal;
  const done = Math.min(args.albumDone + args.playlistDone, total);
  if (total <= 0) return SUMMARY_STAGE_PERCENT;
  const span = 100 - SUMMARY_STAGE_PERCENT;
  return (
    SUMMARY_STAGE_PERCENT + Math.min(span, Math.floor((span * done) / total))
  );
}

export interface RunSyncChunkArgs {
  userId: string;
  session: SpotifySession;
  store: SnapshotStore;
  /**
   * Cursor from the previous call. Absent/null/"continue" resumes an
   * in-progress sync from `sync_state` (crash-safe); it starts from the
   * summary phase when no sync is in progress.
   */
  cursor?: string | null;
  /** Force a fresh sync even if a previous one was left in progress. */
  restart?: boolean;
  albumBatch?: number;
  playlistBatch?: number;
  concurrency?: number;
  now?: () => number;
  fetchOpts?: SpotifyFetchOptions;
  /** Wall-clock budget for this chunk (default SYNC_CHUNK_BUDGET_MS = 45 s). */
  budgetMs?: number;
  /** Offset pages per summary paging batch (default SYNC_SUMMARY_BATCH_PAGES). */
  summaryBatchPages?: number;
  /**
   * Ignore an active `rateLimitedUntil` quota window and try the album phase
   * again (e.g. a manual "Retry album tracks" press right after a quota reset).
   */
  retryAlbumTracks?: boolean;
  /** Debug breadcrumb sink (no-op in production paths that do not pass it). */
  log?: (step: string, detail?: unknown) => Promise<void> | void;
}

/**
 * Performs ONE wall-clock-budgeted chunk of a snapshot sync and returns
 * progress. Never throws on "out of time": it persists what is done and
 * returns `{ done: false, ... }`, so the client keeps looping.
 *
 *  - summary phase: resumable section-by-section read of liked songs (parallel
 *    offset pages), saved albums, playlists, followed artists and recently
 *    played. Progress lives in `sync_state.summary`; once all five sections
 *    are in `data`, `pendingAlbums` / `pendingPlaylists` are built.
 *  - albums / playlists phases: hydrate up to `albumBatch` albums and
 *    `playlistBatch` playlists, but workers stop picking new items once the
 *    budget is spent; merge into data, persist, return progress.
 *  - finalize: when nothing is pending, stamp syncedAt and mark done.
 *
 * Every chunk persists, so a dropped call simply resumes from sync_state on
 * the next POST. A 401 from Spotify rethrows (state stays resumable).
 */
export async function runSnapshotSyncChunk(
  args: RunSyncChunkArgs
): Promise<SyncProgress> {
  const {
    userId,
    session,
    store,
    albumBatch = SYNC_ALBUM_BATCH,
    playlistBatch = SYNC_PLAYLIST_BATCH,
    concurrency = SYNC_CONCURRENCY,
    now = () => Date.now(),
    fetchOpts = {},
    budgetMs = SYNC_CHUNK_BUDGET_MS,
    summaryBatchPages = SYNC_SUMMARY_BATCH_PAGES,
  } = args;

  // Wall-clock deadline for this chunk — well below Cloudflare's 100 s 524.
  const deadline = now() + budgetMs;
  const log = args.log ?? (() => {});
  const loggedFetchOpts: SpotifyFetchOptions = args.log
    ? {
        ...fetchOpts,
        onResponse: (info) => {
          void log("http", info);
        },
      }
    : fetchOpts;
  await log("chunk:load:start");
  const row = await store.load(userId);
  await log("chunk:load:end", {
    hasRow: !!row,
    hasData: !!row?.data,
    albums: row?.data?.albums?.length ?? 0,
    state: row?.syncState ?? null,
  });
  const existingState = normalizeSyncState(row?.syncState);
  const hasPendingWork = (s: SnapshotSyncState | null) =>
    !!s && (s.pendingAlbums.length > 0 || s.pendingPlaylists.length > 0);
  const shouldStartFresh =
    args.restart === true ||
    args.cursor === "start" ||
    !existingState ||
    !row?.data ||
    // A partially finalized sync (quota window: inProgress false, pending ids
    // kept) must RESUME from the pending lists, not restart from the summary.
    (existingState.inProgress !== true && !hasPendingWork(existingState));

  if (shouldStartFresh) {
    // Carry an active quota window into the fresh state so a new sync does
    // not poke the quota-limited catalog endpoints again.
    const carriedUntil =
      existingState?.rateLimitedUntil &&
      Date.parse(existingState.rateLimitedUntil) > now()
        ? existingState.rateLimitedUntil
        : undefined;
    return runSummaryPhase({
      userId,
      session,
      store,
      now,
      deadline,
      fetchOpts,
      summaryBatchPages,
      fresh: true,
      data: null,
      state: null,
      rateLimitedUntil: carriedUntil,
    });
  }

  const state = existingState!;
  if (state.summary) {
    // Summary phase in progress (possibly with section "done" if a previous
    // call stopped right after the last section) → resume it.
    return runSummaryPhase({
      userId,
      session,
      store,
      now,
      deadline,
      fetchOpts,
      summaryBatchPages,
      fresh: false,
      data: row!.data,
      state,
    });
  }

  const data = row!.data!;
  const nextState: SnapshotSyncState = {
    ...state,
    pendingAlbums: [...state.pendingAlbums],
    pendingPlaylists: [...state.pendingPlaylists],
  };
  delete nextState.summary;

  const deadlineReached = () => now() >= deadline;

  let albumTracks = { ...(data.albumTracks ?? {}) };
  let playlistTracks = { ...(data.playlistTracks ?? {}) };
  let forbiddenPlaylists = { ...(data.forbiddenPlaylists ?? {}) };
  const failedAlbums = [...(nextState.failedAlbums ?? [])];
  const failedPlaylists = [...(nextState.failedPlaylists ?? [])];
  let fatal: SpotifyApiError | null = null;

  const persist = async (
    finalData: ReaderSnapshotData,
    finalState: SnapshotSyncState
  ) => {
    await store.save(userId, {
      data: finalData,
      syncState: finalState,
      syncedAt: finalData.syncedAt,
    });
  };

  // ── Quota window ───────────────────────────────────────────────────────────
  // While `rateLimitedUntil` is in the future Spotify's catalog quota is spent:
  // skip the album phase completely (no pointless 429s) and go straight to
  // playlists/finalize. `retryAlbumTracks` overrides the window.
  const storedUntilMs = nextState.rateLimitedUntil
    ? Date.parse(nextState.rateLimitedUntil)
    : NaN;
  const quotaWindowActive =
    args.retryAlbumTracks !== true &&
    Number.isFinite(storedUntilMs) &&
    storedUntilMs > now();
  let albumBlockedByQuota = quotaWindowActive;
  let albumQuotaHit = false;

  const quotaWaitSec = (err: SpotifyApiError) =>
    err.retryAfterSec !== undefined && Number.isFinite(err.retryAfterSec)
      ? err.retryAfterSec
      : SNAPSHOT_QUOTA_FALLBACK_WAIT_SEC;

  const recordQuota = (err: SpotifyApiError): string => {
    const waitSec = quotaWaitSec(err);
    const until = new Date(now() + waitSec * 1000).toISOString();
    nextState.rateLimitedUntil = until;
    return until;
  };

  // ── Album chunk ────────────────────────────────────────────────────────────
  const albumSlice = quotaWindowActive
    ? []
    : nextState.pendingAlbums.slice(0, albumBatch);
  await log("chunk:phase", {
    phase: albumSlice.length > 0 ? "albums" : "playlists",
    albumSlice: albumSlice.length,
    pendingAlbums: nextState.pendingAlbums.length,
    albumTracksKeys: Object.keys(albumTracks).length,
    quotaWindowActive,
  });
  if (quotaWindowActive) {
    await log("album:quota-skip", {
      until: nextState.rateLimitedUntil,
      pendingAlbums: nextState.pendingAlbums.length,
    });
  }
  if (albumSlice.length > 0) {
    const albumsById = new Map(data.albums.map((a) => [a.id, a]));
    const attempted = new Set<string>();
    await runPool(
      albumSlice,
      concurrency,
      async (albumId) => {
        if (fatal || albumQuotaHit) return;
        const itemStart = now();
        try {
          await log("album:start", { albumId });
          const res = await fetchAlbumTracks(session, albumId, loggedFetchOpts);
          const album = albumsById.get(albumId);
          albumTracks[albumId] = res.tracks.map((t) =>
            enrichAlbumTrack(t, album)
          );
          attempted.add(albumId);
          await log("album:done", {
            albumId,
            ms: now() - itemStart,
            tracks: res.tracks.length,
          });
        } catch (err) {
          if (err instanceof SpotifyApiError && err.status === 401) {
            fatal = err;
            return;
          }
          if (isSpotifyQuotaError(err)) {
            // Quota exhausted: stop the pool, leave this id (and the rest) in
            // pendingAlbums so the next sync after the reset fills them in.
            if (!albumQuotaHit) {
              albumQuotaHit = true;
              albumBlockedByQuota = true;
              const until = recordQuota(err);
              await log("album:quota", {
                albumId,
                waitSec: quotaWaitSec(err),
                until,
              });
            }
            return;
          }
          attempted.add(albumId);
          failedAlbums.push(albumId);
        }
      },
      {
        shouldStop: () =>
          fatal !== null || albumQuotaHit || deadlineReached(),
      }
    );
    await log("chunk:albumpool:end", {
      attempted: attempted.size,
      failed: failedAlbums.length,
      quotaHit: albumQuotaHit,
      overBudget: deadlineReached(),
      msLeft: deadline - now(),
    });
    nextState.pendingAlbums = nextState.pendingAlbums.filter(
      (id) => !attempted.has(id)
    );
    nextState.albumDone += attempted.size;
  }

  // ── Playlist chunk ─────────────────────────────────────────────────────────
  // Playlists are not quota-limited, so they still hydrate when the album
  // phase stopped on a quota 429.
  let playlistQuotaHit = false;
  if (!fatal && !deadlineReached()) {
    const playlistSlice = nextState.pendingPlaylists.slice(0, playlistBatch);
    if (playlistSlice.length > 0) {
      const attempted = new Set<string>();
      await runPool(
        playlistSlice,
        concurrency,
        async (plId) => {
          if (fatal || playlistQuotaHit) return;
          try {
            const res = await fetchPlaylistTracks(session, plId, loggedFetchOpts);
            if (res.forbidden) {
              forbiddenPlaylists[plId] = true;
              playlistTracks[plId] = [];
            } else {
              playlistTracks[plId] = leanTracks(res.tracks);
            }
            attempted.add(plId);
          } catch (err) {
            if (err instanceof SpotifyApiError && err.status === 401) {
              fatal = err;
              return;
            }
            if (isSpotifyQuotaError(err)) {
              if (!playlistQuotaHit) {
                playlistQuotaHit = true;
                const until = recordQuota(err);
                await log("playlist:quota", {
                  playlistId: plId,
                  waitSec: quotaWaitSec(err),
                  until,
                });
              }
              return;
            }
            attempted.add(plId);
            failedPlaylists.push(plId);
          }
        },
        {
          shouldStop: () =>
            fatal !== null || playlistQuotaHit || deadlineReached(),
        }
      );
      nextState.pendingPlaylists = nextState.pendingPlaylists.filter(
        (id) => !attempted.has(id)
      );
      nextState.playlistDone += attempted.size;
    }
  }

  // An expired quota window that this chunk actually cleared is dropped; an
  // active one (or a fresh quota hit) stays persisted for the next sync.
  if (!albumBlockedByQuota && !playlistQuotaHit && !fatal) {
    delete nextState.rateLimitedUntil;
  }

  if (failedAlbums.length > 0) nextState.failedAlbums = failedAlbums;
  else delete nextState.failedAlbums;
  if (failedPlaylists.length > 0) nextState.failedPlaylists = failedPlaylists;
  else delete nextState.failedPlaylists;

  const mergedData: ReaderSnapshotData = {
    ...data,
    albumTracks,
    playlistTracks,
    forbiddenPlaylists,
  };

  if (fatal) {
    // Persist whatever completed before the 401 so the next call resumes.
    await store.save(userId, { data: mergedData, syncState: nextState });
    throw fatal;
  }

  const albumPending = nextState.pendingAlbums.length > 0;
  const playlistPending = nextState.pendingPlaylists.length > 0;
  const allDone = !albumPending && !playlistPending;
  // Everything still pending is blocked by the quota window → nothing more can
  // be done right now: finalize the partial snapshot (usable lists + playlists).
  const nothingElseToDo =
    (albumPending ? albumBlockedByQuota : true) &&
    (playlistPending ? playlistQuotaHit : true);

  if (allDone || nothingElseToDo) {
    const iso = new Date(now()).toISOString();
    const incomplete = albumPending || playlistPending;
    const finalData: ReaderSnapshotData = { ...mergedData, syncedAt: iso };
    const finalState: SnapshotSyncState = { ...nextState, inProgress: false };
    await persist(finalData, finalState);
    return {
      done: true,
      phase: "finalize",
      albumDone: finalState.albumDone,
      albumTotal: finalState.albumTotal,
      playlistDone: finalState.playlistDone,
      playlistTotal: finalState.playlistTotal,
      counts: finalData.counts,
      syncedAt: iso,
      ...(incomplete ? { incomplete: true } : {}),
      pendingAlbums: finalState.pendingAlbums.length,
      pendingPlaylists: finalState.pendingPlaylists.length,
      ...(finalState.rateLimitedUntil
        ? { rateLimitedUntil: finalState.rateLimitedUntil }
        : {}),
      label: incomplete ? "Finishing partial sync…" : "Finishing sync…",
      percent: 100,
    };
  }

  await log("chunk:save:start", { albumTracksKeys: Object.keys(albumTracks).length });
  await store.save(userId, { data: mergedData, syncState: nextState });
  await log("chunk:save:end");
  const albumsToContinue = albumPending && !albumBlockedByQuota;
  const phase: SnapshotSyncPhase = albumsToContinue ? "albums" : "playlists";
  return {
    done: false,
    phase,
    albumDone: nextState.albumDone,
    albumTotal: nextState.albumTotal,
    playlistDone: nextState.playlistDone,
    playlistTotal: nextState.playlistTotal,
    counts: mergedData.counts,
    pendingAlbums: nextState.pendingAlbums.length,
    pendingPlaylists: nextState.pendingPlaylists.length,
    ...(nextState.rateLimitedUntil
      ? { rateLimitedUntil: nextState.rateLimitedUntil }
      : {}),
    label:
      phase === "albums"
        ? `Fetching album tracks ${nextState.albumDone}/${nextState.albumTotal}…`
        : `Fetching playlist tracks ${nextState.playlistDone}/${nextState.playlistTotal}…`,
    percent: overallSyncPercent({
      phase,
      albumDone: nextState.albumDone,
      albumTotal: nextState.albumTotal,
      playlistDone: nextState.playlistDone,
      playlistTotal: nextState.playlistTotal,
    }),
  };
}

/**
 * Summary phase: reads liked songs, saved albums, playlists, followed artists
 * and recently played into `data`, resumably.
 *
 * Progress (`section` + per-section offset/cursor) is persisted in
 * `sync_state.summary` whenever the wall-clock budget runs out, so the next
 * call picks up exactly where this one stopped instead of starting over.
 * When all five sections are in `data`, the pending album/playlist lists are
 * built and the phase moves on (albums → playlists → finalize).
 */
async function runSummaryPhase(args: {
  userId: string;
  session: SpotifySession;
  store: SnapshotStore;
  now: () => number;
  deadline: number;
  fetchOpts: SpotifyFetchOptions;
  summaryBatchPages: number;
  fresh: boolean;
  data: ReaderSnapshotData | null;
  state: SnapshotSyncState | null;
  /** Active quota window carried into a fresh state (ISO). */
  rateLimitedUntil?: string;
}): Promise<SyncProgress> {
  const {
    userId,
    session,
    store,
    now,
    deadline,
    fetchOpts,
    summaryBatchPages,
    fresh,
  } = args;

  const data: ReaderSnapshotData =
    fresh || !args.data ? emptySnapshotData() : args.data;

  let state: SnapshotSyncState;
  if (fresh || !args.state) {
    state = {
      inProgress: true,
      pendingAlbums: [],
      pendingPlaylists: [],
      albumDone: 0,
      albumTotal: 0,
      playlistDone: 0,
      playlistTotal: 0,
      startedAt: new Date(now()).toISOString(),
      summary: emptySummaryProgress(),
    };
    if (args.rateLimitedUntil) {
      state.rateLimitedUntil = args.rateLimitedUntil;
    }
  } else {
    state = { ...args.state };
  }

  const progress: SnapshotSummaryProgress = {
    ...(state.summary ?? emptySummaryProgress()),
    totals: { ...(state.summary?.totals ?? emptyCounts()) },
  };

  const maxPages = Math.max(1, Math.floor(summaryBatchPages));
  const outOfTime = () => now() >= deadline;

  const progressResponse = (): SyncProgress => ({
    done: false,
    phase: "summary",
    albumDone: state.albumDone,
    albumTotal: state.albumTotal,
    playlistDone: state.playlistDone,
    playlistTotal: state.playlistTotal,
    counts: data.counts,
    label: summaryProgressLabel(progress),
    percent: overallSyncPercent({
      phase: "summary",
      summaryFraction: summaryProgressFraction(progress),
      albumDone: state.albumDone,
      albumTotal: state.albumTotal,
      playlistDone: state.playlistDone,
      playlistTotal: state.playlistTotal,
    }),
    pendingAlbums: state.pendingAlbums.length,
    pendingPlaylists: state.pendingPlaylists.length,
    ...(state.rateLimitedUntil
      ? { rateLimitedUntil: state.rateLimitedUntil }
      : {}),
  });

  /** Out of time: persist everything read so far and ask for another chunk. */
  const persistPartial = async (): Promise<SyncProgress> => {
    state.summary = progress;
    data.counts = { ...progress.totals };
    await store.save(userId, {
      data,
      syncState: state,
      syncedAt: data.syncedAt,
    });
    return progressResponse();
  };

  // ── liked songs (parallel offset pages) ────────────────────────────────────
  if (progress.section === "liked") {
    for (;;) {
      if (outOfTime()) return persistPartial();
      const batch = await fetchLikedTracksPageBatch(session, {
        offset: progress.likedOffset,
        maxPages,
        fetchOpts,
      });
      data.liked.push(...leanTracks(batch.items));
      progress.totals.liked = batch.total;
      progress.likedOffset = batch.nextOffset;
      if (batch.done) {
        data.liked = dedupeTracks(data.liked);
        progress.section = "albums";
        break;
      }
    }
  }

  // ── saved albums (parallel offset pages) ───────────────────────────────────
  if (progress.section === "albums") {
    for (;;) {
      if (outOfTime()) return persistPartial();
      const batch = await fetchSavedAlbumsPageBatch(session, {
        offset: progress.albumsOffset,
        maxPages,
        fetchOpts,
      });
      data.albums.push(...batch.items);
      progress.totals.albums = batch.total;
      progress.albumsOffset = batch.nextOffset;
      if (batch.done) {
        data.albums = dedupeById(data.albums);
        progress.section = "playlists";
        break;
      }
    }
  }

  // ── playlists (parallel offset pages) ──────────────────────────────────────
  if (progress.section === "playlists") {
    for (;;) {
      if (outOfTime()) return persistPartial();
      const batch = await fetchPlaylistsPageBatch(session, {
        offset: progress.playlistsOffset,
        maxPages,
        fetchOpts,
      });
      data.playlists.push(...batch.items);
      progress.totals.playlists = batch.total;
      progress.playlistsOffset = batch.nextOffset;
      if (batch.done) {
        data.playlists = dedupeById(data.playlists);
        progress.section = "artists";
        break;
      }
    }
  }

  // ── followed artists (`after` cursor, a handful of pages) ──────────────────
  if (progress.section === "artists") {
    for (;;) {
      if (outOfTime()) return persistPartial();
      const page = await fetchFollowedArtistsPage(
        session,
        progress.artistsAfter,
        fetchOpts
      );
      data.artists.push(...page.items);
      progress.totals.artists = page.total;
      if (
        !page.nextAfter ||
        page.nextAfter === progress.artistsAfter ||
        page.items.length === 0
      ) {
        data.artists = dedupeById(data.artists);
        progress.section = "recent";
        break;
      }
      progress.artistsAfter = page.nextAfter;
    }
  }

  // ── recently played (single page) ──────────────────────────────────────────
  if (progress.section === "recent" && !progress.recentDone) {
    if (outOfTime()) return persistPartial();
    const res = await fetchRecentlyPlayed(session, fetchOpts);
    data.recent.push(...res.items.map(leanPlayedTrack));
    progress.totals.recent = res.items.length;
    progress.recentDone = true;
  }

  // ── All five sections are in `data` → build pending lists ──────────────────
  data.counts = { ...progress.totals };
  const albumIds = data.albums.map((a) => a.id);
  const playlistIds = data.playlists.map((p) => p.id);
  state.pendingAlbums = albumIds;
  state.pendingPlaylists = playlistIds;
  state.albumDone = 0;
  state.albumTotal = albumIds.length;
  state.playlistDone = 0;
  state.playlistTotal = playlistIds.length;
  delete state.summary;

  if (albumIds.length === 0 && playlistIds.length === 0) {
    const iso = new Date(now()).toISOString();
    const finalData: ReaderSnapshotData = { ...data, syncedAt: iso };
    const finalState: SnapshotSyncState = { ...state, inProgress: false };
    await store.save(userId, {
      data: finalData,
      syncState: finalState,
      syncedAt: iso,
    });
    return {
      done: true,
      phase: "finalize",
      albumDone: 0,
      albumTotal: 0,
      playlistDone: 0,
      playlistTotal: 0,
      counts: finalData.counts,
      syncedAt: iso,
      pendingAlbums: 0,
      pendingPlaylists: 0,
      ...(finalState.rateLimitedUntil
        ? { rateLimitedUntil: finalState.rateLimitedUntil }
        : {}),
      label: "Finishing sync…",
      percent: 100,
    };
  }

  await store.save(userId, { data, syncState: state, syncedAt: null });
  return {
    done: false,
    phase: "summary",
    albumDone: 0,
    albumTotal: state.albumTotal,
    playlistDone: 0,
    playlistTotal: state.playlistTotal,
    counts: data.counts,
    pendingAlbums: state.pendingAlbums.length,
    pendingPlaylists: state.pendingPlaylists.length,
    ...(state.rateLimitedUntil
      ? { rateLimitedUntil: state.rateLimitedUntil }
      : {}),
    label: "Reading your library (track lists next)…",
    percent: overallSyncPercent({
      phase: "summary",
      summaryFraction: 1,
      albumDone: 0,
      albumTotal: state.albumTotal,
      playlistDone: 0,
      playlistTotal: state.playlistTotal,
    }),
  };
}
