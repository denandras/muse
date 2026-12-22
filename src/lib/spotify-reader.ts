/**
 * Spotify reader — shared helpers for the live, read-only "everything" view.
 *
 * This module is imported by:
 *   - GET /api/spotify/everything
 *   - GET /api/spotify/everything/list
 *   - GET /api/spotify/albums/[id]/tracks
 *   - GET /api/spotify/playlist-tracks
 *   - the reader UI (types + pure helpers only)
 *
 * It contains NO playback code. Everything here only reads your Spotify
 * library and maps it to the flat shapes the reader renders. Every item is
 * opened in Spotify via `https://open.spotify.com/{type}/{id}`.
 *
 * Features:
 *   - Pure data mappers (unit tested in src/test/spotify-reader.test.ts).
 *   - Pagination: list endpoints (/me/tracks, /me/albums, /me/playlists) are
 *     read with parallel offset pages (page 1 learns `total`, the remaining
 *     offsets are fetched concurrently in a bounded pool, order preserved);
 *     cursor-based endpoints (/me/following) and per-album/playlist track
 *     lists follow `next` until the last page.
 *   - Rate limits: HTTP 429 retries honoring Retry-After (bounded).
 *   - Token refresh: a 401 triggers one refresh through the session's
 *     `refresh()` callback, then retries the exact request.
 *   - In-memory cache per user for 5 minutes (module-level Map stored on
 *     globalThis so route bundles in the same server process share it).
 *   - Followed-playlist fallback: `/playlists/{id}/items` 403 → GET
 *     `/playlists/{id}` (`tracks.items`), then `{tracks: [], forbidden: true}`.
 */

import type { NextResponse } from "next/server";

// ──────────────────────────────────────────────────────────────────────────────
// Reader data shapes
// ──────────────────────────────────────────────────────────────────────────────

export interface ReaderTrack {
  id: string;
  /** Optional: stripped from stored snapshot tracks to keep the payload lean. */
  uri?: string | null;
  name: string;
  artist: string;
  album: string;
  album_id: string | null;
  cover_url: string | null;
  duration_ms: number;
  track_number?: number | null;
  disc_number?: number | null;
}

export interface ReaderAlbum {
  id: string;
  name: string;
  artist: string;
  cover_url: string | null;
  release_date: string | null;
  album_type: string | null;
  total_tracks: number | null;
  added_at: string | null;
}

export interface ReaderPlaylist {
  id: string;
  name: string;
  owner: string | null;
  cover_url: string | null;
  track_count: number;
  public: boolean;
  collaborative: boolean;
  description: string | null;
}

export interface ReaderArtist {
  id: string;
  name: string;
  image_url: string | null;
  genres: string[];
  followers: number;
}

export interface ReaderPlayedTrack extends ReaderTrack {
  played_at: string;
}

export type ReaderListType =
  | "liked"
  | "albums"
  | "playlists"
  | "artists"
  | "recent";

export const READER_LIST_TYPES: ReaderListType[] = [
  "liked",
  "albums",
  "playlists",
  "artists",
  "recent",
];

export interface ReaderEverythingResponse {
  counts: {
    liked: number;
    albums: number;
    playlists: number;
    artists: number;
    recent: number;
  };
  liked: { items: ReaderTrack[]; total: number };
  albums: { items: ReaderAlbum[]; total: number };
  playlists: { items: ReaderPlaylist[]; total: number };
  artists: { items: ReaderArtist[]; total: number };
  recent: { items: ReaderPlayedTrack[]; total: number };
  /** Present only when a section failed (non-401) and returned empty. */
  errors?: Record<string, string>;
}

export interface PlaylistTracksResult {
  tracks: ReaderTrack[];
  forbidden: boolean;
  total: number;
}

export interface AlbumTracksResult {
  album_id: string;
  tracks: ReaderTrack[];
  total: number;
}

// ──────────────────────────────────────────────────────────────────────────────
// Pure helpers / mappers
// ──────────────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | null {
  return value && typeof value === "object" ? (value as Json) : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function pickImage(images: unknown): string | null {
  if (!Array.isArray(images) || images.length === 0) return null;
  const first = asRecord(images[0]);
  return asString(first?.url);
}

function joinArtists(artists: unknown): string {
  if (!Array.isArray(artists)) return "";
  const names: string[] = [];
  for (const artist of artists) {
    const name = asString(asRecord(artist)?.name);
    if (name) names.push(name);
  }
  return names.join(", ");
}

/** Link that opens an item in the Spotify app/site. */
export function spotifyOpenUrl(
  type: "track" | "album" | "playlist" | "artist",
  id: string
): string {
  return `https://open.spotify.com/${type}/${id}`;
}

/**
 * Maps a Spotify track object (full or simplified) to a ReaderTrack.
 * Returns null for local files, episodes, and anything without an id.
 * `albumOverride` lets callers attach album metadata when the Spotify
 * endpoint (e.g. /albums/{id}/tracks) omits the album object.
 */
export function mapSpotifyTrack(
  raw: unknown,
  albumOverride?: {
    id?: string | null;
    name?: string | null;
    cover_url?: string | null;
  }
): ReaderTrack | null {
  const t = asRecord(raw);
  if (!t) return null;
  if (typeof t.type === "string" && t.type !== "track") return null;
  if (t.is_local === true) return null;
  const id = asString(t.id);
  if (!id) return null;

  const album = asRecord(t.album);
  const albumName =
    albumOverride?.name ?? asString(album?.name) ?? "";
  const albumId =
    albumOverride?.id ?? asString(album?.id) ?? null;
  const cover =
    albumOverride?.cover_url ?? pickImage(album?.images) ?? null;

  return {
    id,
    uri: asString(t.uri) ?? `spotify:track:${id}`,
    name: asString(t.name) ?? "",
    artist: joinArtists(t.artists),
    album: albumName,
    album_id: albumId,
    cover_url: cover,
    duration_ms: typeof t.duration_ms === "number" ? t.duration_ms : 0,
    track_number: typeof t.track_number === "number" ? t.track_number : null,
    disc_number: typeof t.disc_number === "number" ? t.disc_number : null,
  };
}

/** Maps one item of GET /me/tracks (`{ added_at, track }`). */
export function mapLikedItem(item: unknown): ReaderTrack | null {
  const row = asRecord(item);
  if (!row) return null;
  return mapSpotifyTrack(row.track ?? row.item);
}

/** Maps one item of GET /me/albums (`{ added_at, album }`). */
export function mapAlbumItem(item: unknown): ReaderAlbum | null {
  const row = asRecord(item);
  if (!row) return null;
  const a = asRecord(row.album) ?? row;
  const id = asString(a.id);
  if (!id) return null;
  return {
    id,
    name: asString(a.name) ?? "",
    artist: joinArtists(a.artists),
    cover_url: pickImage(a.images),
    release_date: asString(a.release_date),
    album_type: asString(a.album_type),
    total_tracks:
      typeof a.total_tracks === "number" ? a.total_tracks : null,
    added_at: asString(row.added_at),
  };
}

/** Maps a Spotify playlist object (from /me/playlists or /playlists/{id}). */
export function mapPlaylist(raw: unknown): ReaderPlaylist | null {
  const pl = asRecord(raw);
  if (!pl) return null;
  const id = asString(pl.id);
  if (!id) return null;
  const owner = asRecord(pl.owner);
  const tracks = asRecord(pl.tracks);
  const items = asRecord(pl.items);
  const trackCount =
    typeof tracks?.total === "number"
      ? tracks.total
      : typeof items?.total === "number"
        ? items.total
        : 0;
  return {
    id,
    name: asString(pl.name) ?? "",
    owner: asString(owner?.display_name) ?? asString(owner?.id),
    cover_url: pickImage(pl.images),
    track_count: trackCount,
    public: pl.public === true,
    collaborative: pl.collaborative === true,
    description: asString(pl.description),
  };
}

/** Maps a Spotify artist object (from /me/following). */
export function mapArtist(raw: unknown): ReaderArtist | null {
  const a = asRecord(raw);
  if (!a) return null;
  const id = asString(a.id);
  if (!id) return null;
  const followers = asRecord(a.followers);
  const genres = Array.isArray(a.genres)
    ? a.genres.filter((g): g is string => typeof g === "string")
    : [];
  return {
    id,
    name: asString(a.name) ?? "",
    image_url: pickImage(a.images),
    genres,
    followers:
      typeof followers?.total === "number" ? followers.total : 0,
  };
}

/** Maps one item of GET /me/player/recently-played. */
export function mapRecentlyPlayedItem(
  item: unknown
): ReaderPlayedTrack | null {
  const row = asRecord(item);
  if (!row) return null;
  const track = mapSpotifyTrack(row.track);
  const playedAt = asString(row.played_at);
  if (!track || !playedAt) return null;
  return { ...track, played_at: playedAt };
}

/**
 * Maps one playlist entry. Handles both the newer `/playlists/{id}/items`
 * shape (`{ item: track }`) and the deprecated `/playlists/{id}`
 * `tracks.items` shape (`{ track }`). Episodes/local files are dropped.
 */
export function mapPlaylistTrackItem(item: unknown): ReaderTrack | null {
  const row = asRecord(item);
  if (!row) return null;
  const raw =
    row.item ??
    row.track ??
    (row.type === "track" ? row : null);
  return mapSpotifyTrack(raw);
}

/** Maps one track of GET /albums/{id}/tracks, attaching album metadata. */
export function mapAlbumTrack(
  raw: unknown,
  album?: { id?: string | null; name?: string | null; cover_url?: string | null }
): ReaderTrack | null {
  return mapSpotifyTrack(raw, album);
}

/**
 * De-duplicates tracks by Spotify track id, preserving first-seen order.
 * Missing cover/album metadata on the first occurrence is filled in from
 * later duplicates (e.g. a liked song that also appears on a playlist).
 */
export function dedupeTracks(
  tracks: Array<ReaderTrack | null | undefined>
): ReaderTrack[] {
  const byId = new Map<string, ReaderTrack>();
  for (const t of tracks) {
    if (!t || !t.id) continue;
    const existing = byId.get(t.id);
    if (!existing) {
      byId.set(t.id, t);
      continue;
    }
    if (
      (!existing.cover_url && t.cover_url) ||
      (!existing.album && t.album) ||
      (!existing.album_id && t.album_id)
    ) {
      byId.set(t.id, {
        ...existing,
        cover_url: existing.cover_url ?? t.cover_url,
        album: existing.album || t.album,
        album_id: existing.album_id ?? t.album_id,
      });
    }
  }
  return Array.from(byId.values());
}

// ──────────────────────────────────────────────────────────────────────────────
// In-memory cache (per user, ~5 minutes)
// ──────────────────────────────────────────────────────────────────────────────

export const READER_CACHE_TTL_MS = 5 * 60 * 1000;

interface ReaderCacheEntry {
  value: unknown;
  expiresAt: number;
}

type ReaderCacheStore = Map<string, ReaderCacheEntry>;

function cacheStore(): ReaderCacheStore {
  const g = globalThis as unknown as {
    __museReaderCache?: ReaderCacheStore;
  };
  if (!g.__museReaderCache) {
    g.__museReaderCache = new Map<string, ReaderCacheEntry>();
  }
  return g.__museReaderCache;
}

function cacheKey(userId: string, key: string): string {
  return `${userId}:${key}`;
}

export function readerCacheGet<T>(
  userId: string,
  key: string,
  now: number = Date.now()
): T | null {
  const store = cacheStore();
  const k = cacheKey(userId, key);
  const entry = store.get(k);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    store.delete(k);
    return null;
  }
  return entry.value as T;
}

export function readerCacheSet<T>(
  userId: string,
  key: string,
  value: T,
  ttlMs: number = READER_CACHE_TTL_MS,
  now: number = Date.now()
): void {
  cacheStore().set(cacheKey(userId, key), {
    value,
    expiresAt: now + ttlMs,
  });
}

/** Clears cached reader data (all users, or one user when userId is given). */
export function clearReaderCache(userId?: string): void {
  const store = cacheStore();
  if (!userId) {
    store.clear();
    return;
  }
  const prefix = `${userId}:`;
  for (const k of Array.from(store.keys())) {
    if (k.startsWith(prefix)) store.delete(k);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Spotify fetch with 429 retry + 401 refresh
// ──────────────────────────────────────────────────────────────────────────────

export class SpotifyApiError extends Error {
  status: number;
  detail?: string;
  /** Seconds until Spotify says the limit resets (from Retry-After), when known. */
  retryAfterSec?: number;
  /** Spotify's `error.reason` (e.g. QUOTA_EXCEEDED), when present. */
  reason?: string;
  constructor(
    status: number,
    message: string,
    detail?: string,
    extra?: { retryAfterSec?: number; reason?: string }
  ) {
    super(message);
    this.name = "SpotifyApiError";
    this.status = status;
    this.detail = detail;
    if (extra?.retryAfterSec !== undefined) this.retryAfterSec = extra.retryAfterSec;
    if (extra?.reason !== undefined) this.reason = extra.reason;
  }
}

export interface SpotifySession {
  token: string;
  refreshedResponse: NextResponse | null;
  refresh: () => Promise<{
    token: string | null;
    refreshedResponse: NextResponse | null;
  }>;
}

/**
 * Default ceiling for the total Retry-After wait a single request may sleep
 * through. A daily-quota 429 answers with Retry-After ≈ 20 h; sleeping that
 * would hang the request past Cloudflare's 100 s 524 — instead we throw
 * immediately with `retryAfterSec` set and let the caller finalize partially.
 */
export const SPOTIFY_DEFAULT_MAX_RETRY_WAIT_MS = 30_000;

/**
 * Parses a Retry-After header (delta-seconds or HTTP date) into seconds.
 * Returns null when the header is missing or unparseable.
 */
export function parseRetryAfterSec(
  value: string | null | undefined,
  now: number = Date.now()
): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum)) return Math.max(0, asNum);
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) return Math.max(0, (at - now) / 1000);
  return null;
}

/** Extracts Spotify's `reason` (e.g. QUOTA_EXCEEDED) out of a 429 body. */
function parseSpotifyReason(bodyText: string): string | undefined {
  if (!bodyText) return undefined;
  try {
    const body = JSON.parse(bodyText) as Record<string, unknown>;
    const err = body.error;
    if (err && typeof err === "object") {
      const reason = (err as Record<string, unknown>).reason;
      if (typeof reason === "string" && reason.length > 0) return reason;
    }
    if (typeof body.reason === "string" && body.reason.length > 0) return body.reason;
  } catch {
    // non-JSON body — no reason available
  }
  return undefined;
}

export interface SpotifyFetchOptions {
  maxRetries?: number;
  maxPages?: number;
  /**
   * Cap on the total Retry-After sleep a single request may wait through
   * (default SPOTIFY_DEFAULT_MAX_RETRY_WAIT_MS = 30 s). A longer wait throws
   * SpotifyApiError(429) immediately instead of sleeping.
   */
  maxRetryWaitMs?: number;
  fetchImpl?: typeof fetch;
  /** Debug hook: called after every HTTP attempt (status or transport error). */
  onResponse?: (info: {
    url: string;
    status: number | null;
    ms: number;
    attempt: number;
    retryAfter: string | null;
    error?: string;
  }) => void;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * GET a Spotify Web API URL as JSON.
 *  - 429: waits Retry-After seconds and retries (bounded by maxRetries,
 *    default 5), but never sleeps longer than `maxRetryWaitMs` in total
 *    (default 30 s). A larger Retry-After (e.g. a daily-quota 20 h window)
 *    throws SpotifyApiError(429) immediately with `retryAfterSec`/`reason`
 *    set — callers decide how to degrade.
 *  - 401: refreshes the token once via session.refresh() and retries; if the
 *    refresh fails (or the retry 401s again) throws SpotifyApiError(401).
 *  - other non-OK: throws SpotifyApiError(status).
 */
export async function spotifyGetJson<T>(
  session: SpotifySession,
  url: string,
  opts: SpotifyFetchOptions = {}
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 5;
  const maxRetryWaitMs = Math.max(
    0,
    opts.maxRetryWaitMs ?? SPOTIFY_DEFAULT_MAX_RETRY_WAIT_MS
  );
  const fetchImpl = opts.fetchImpl ?? fetch;
  let attempts = 0;
  let refreshed = false;
  let sleptMs = 0;

  for (;;) {
    const t0 = Date.now();
    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${session.token}` },
        cache: "no-store",
      });
    } catch (err) {
      opts.onResponse?.({
        url,
        status: null,
        ms: Date.now() - t0,
        attempt: attempts,
        retryAfter: null,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    opts.onResponse?.({
      url,
      status: res.status,
      ms: Date.now() - t0,
      attempt: attempts,
      retryAfter: res.headers.get("retry-after"),
    });

    if (res.status === 429) {
      const retryAfterHeader = res.headers.get("retry-after");
      const bodyText = await res.text().catch(() => "");
      const reason = parseSpotifyReason(bodyText);
      const retryAfterSec = parseRetryAfterSec(retryAfterHeader);
      const waitMs =
        retryAfterSec !== null
          ? Math.max(100, Math.ceil(retryAfterSec * 1000))
          : 1000;
      const detail = bodyText.slice(0, 200) || undefined;
      const extra = {
        retryAfterSec: retryAfterSec ?? undefined,
        reason,
      };
      // Never sleep a huge Retry-After (e.g. daily-quota ≈ 20 h): that would
      // hang past Cloudflare's 524. Throw now so the caller can degrade.
      if (waitMs > maxRetryWaitMs || sleptMs + waitMs > maxRetryWaitMs) {
        throw new SpotifyApiError(
          429,
          "Spotify rate limit (quota exceeded)",
          detail,
          extra
        );
      }
      if (attempts >= maxRetries) {
        throw new SpotifyApiError(
          429,
          `Spotify rate limit exceeded after ${attempts + 1} attempts`,
          detail,
          extra
        );
      }
      attempts++;
      sleptMs += waitMs;
      await sleep(waitMs);
      continue;
    }

    if (res.status === 401) {
      if (!refreshed) {
        refreshed = true;
        const next = await session.refresh();
        if (next.token) {
          session.token = next.token;
          if (next.refreshedResponse) {
            session.refreshedResponse = next.refreshedResponse;
          }
          continue;
        }
      }
      throw new SpotifyApiError(
        401,
        "Spotify session expired — please reconnect"
      );
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new SpotifyApiError(
        res.status,
        `Spotify API error ${res.status}`,
        text.slice(0, 200)
      );
    }

    return (await res.json()) as T;
  }
}

export interface PageExtraction {
  items: unknown[];
  next?: string | null;
  total?: number;
}

/**
 * Fetches a paginated Spotify collection, following `next` until the last
 * page (bounded by maxPages). `extract` pulls the items/next/total out of
 * each page (needed because /me/following nests them under `artists`).
 */
export async function spotifyGetAllPages(
  session: SpotifySession,
  firstUrl: string,
  extract: (page: unknown) => PageExtraction,
  opts: SpotifyFetchOptions = {}
): Promise<{ items: unknown[]; total: number; pages: number }> {
  const maxPages = opts.maxPages ?? 200;
  const items: unknown[] = [];
  let url: string | null = firstUrl;
  let pages = 0;
  let reportedTotal: number | null = null;

  while (url && pages < maxPages) {
    const page = await spotifyGetJson<unknown>(session, url, opts);
    const part = extract(page);
    items.push(...part.items);
    if (typeof part.total === "number") reportedTotal = part.total;
    pages++;
    url = part.next ?? null;
    if (part.items.length === 0 && !part.next) break;
  }

  return {
    items,
    total: reportedTotal ?? items.length,
    pages,
  };
}

function standardPageExtract(page: unknown): PageExtraction {
  const p = asRecord(page);
  const items = Array.isArray(p?.items) ? (p?.items as unknown[]) : [];
  const next = asString(p?.next);
  const total = typeof p?.total === "number" ? p.total : undefined;
  return { items, next, total };
}

// ──────────────────────────────────────────────────────────────────────────────
// Parallel offset paging (limit/offset endpoints)
// ──────────────────────────────────────────────────────────────────────────────

export const SPOTIFY_PAGE_LIMIT = 50;
export const SPOTIFY_PAGE_CONCURRENCY = 5;

export interface OffsetPageBatchResult<T> {
  items: T[];
  /** Collection total reported by Spotify (falls back to items seen). */
  total: number;
  /** Offset to continue reading from; >= total once `done`. */
  nextOffset: number;
  done: boolean;
}

export interface OffsetPagingSpec<T> {
  /** Builds the page URL for a given offset. */
  urlFor: (offset: number) => string;
  /** Extracts items/next/total out of a raw page. */
  extract: (page: unknown) => PageExtraction;
  /** Maps one raw item (return null to drop it). */
  map: (raw: unknown) => T | null;
  pageSize?: number;
  concurrency?: number;
  startOffset?: number;
  /** Maximum pages to request in this call (default: all remaining). */
  maxPages?: number;
  opts?: SpotifyFetchOptions;
}

/** Bounded worker pool that preserves result order. */
async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners: Promise<void>[] = [];
  const count = Math.max(1, Math.min(concurrency, items.length));
  for (let i = 0; i < count; i++) {
    runners.push(
      (async () => {
        for (;;) {
          const idx = next++;
          if (idx >= items.length) return;
          results[idx] = await worker(items[idx], idx);
        }
      })()
    );
  }
  await Promise.all(runners);
  return results;
}

/**
 * Fetches one bounded batch of offset pages, starting at `startOffset`.
 *
 * The page at `startOffset` is fetched first to learn `total`; the remaining
 * offsets of the batch are then requested CONCURRENTLY through a bounded pool
 * and the items are concatenated in offset order. Every page goes through
 * `spotifyGetJson`, so 429 Retry-After / 401 token refresh apply per page.
 * A page that fails (after its retries) rejects the whole batch — callers
 * never get a silently truncated list back.
 */
export async function spotifyGetOffsetPageBatch<T>(
  session: SpotifySession,
  spec: OffsetPagingSpec<T>
): Promise<OffsetPageBatchResult<T>> {
  const pageSize = Math.max(1, Math.floor(spec.pageSize ?? SPOTIFY_PAGE_LIMIT));
  const concurrency = Math.max(
    1,
    Math.floor(spec.concurrency ?? SPOTIFY_PAGE_CONCURRENCY)
  );
  const startOffset = Math.max(0, Math.floor(spec.startOffset ?? 0));
  const maxPages =
    spec.maxPages && spec.maxPages > 0
      ? Math.max(1, Math.floor(spec.maxPages))
      : Infinity;
  const fetchOpts = spec.opts ?? {};

  const mapPage = (rawItems: unknown[]): T[] => {
    const out: T[] = [];
    for (const raw of rawItems) {
      const mapped = spec.map(raw);
      if (mapped) out.push(mapped);
    }
    return out;
  };

  // First page of this batch: also reports the collection total.
  const firstPage = await spotifyGetJson<unknown>(
    session,
    spec.urlFor(startOffset),
    fetchOpts
  );
  const firstPart = spec.extract(firstPage);
  const hasTotal = typeof firstPart.total === "number";
  const total = hasTotal
    ? (firstPart.total as number)
    : startOffset + firstPart.items.length;

  const chunks: T[][] = [mapPage(firstPart.items)];

  if (hasTotal && total > startOffset) {
    const remainingPages = Math.ceil((total - startOffset) / pageSize);
    const batchPages = Math.min(remainingPages, maxPages);
    const offsets: number[] = [];
    for (let i = 1; i < batchPages; i++) {
      offsets.push(startOffset + i * pageSize);
    }
    if (offsets.length > 0) {
      const rest = await mapPool(offsets, concurrency, async (offset) => {
        const page = await spotifyGetJson<unknown>(
          session,
          spec.urlFor(offset),
          fetchOpts
        );
        return mapPage(spec.extract(page).items);
      });
      chunks.push(...rest);
    }
  }

  const pagesFetched = chunks.length;
  const nextOffset = startOffset + pagesFetched * pageSize;
  const done = !hasTotal || nextOffset >= total;

  return {
    items: chunks.flat(),
    total,
    nextOffset,
    done,
  };
}

/** First-wins de-dupe by `id`, preserving order. */
export function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (!item || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

// ──────────────────────────────────────────────────────────────────────────────
// Section fetchers (all Spotify Web API reads)
// ──────────────────────────────────────────────────────────────────────────────

const API = "https://api.spotify.com/v1";

/** First page of liked songs (used by /everything for an instant paint). */
export async function fetchLikedFirstPage(
  session: SpotifySession,
  opts: SpotifyFetchOptions = {}
): Promise<{ items: ReaderTrack[]; total: number }> {
  const page = await spotifyGetJson<unknown>(
    session,
    `${API}/me/tracks?limit=50&offset=0`,
    opts
  );
  const part = standardPageExtract(page);
  const items = dedupeTracks(part.items.map(mapLikedItem));
  return { items, total: part.total ?? items.length };
}

export interface ListPageBatchOptions {
  /** Offset to start reading from (default 0). */
  offset?: number;
  /** Max pages to request in this call (default: all remaining pages). */
  maxPages?: number;
  /** Parallel page requests (default SPOTIFY_PAGE_CONCURRENCY). */
  concurrency?: number;
  fetchOpts?: SpotifyFetchOptions;
}

export interface ListPageBatch<T> {
  items: T[];
  total: number;
  nextOffset: number;
  done: boolean;
}

/** One bounded, parallel batch of liked songs starting at `offset`. */
export async function fetchLikedTracksPageBatch(
  session: SpotifySession,
  options: ListPageBatchOptions = {}
): Promise<ListPageBatch<ReaderTrack>> {
  return spotifyGetOffsetPageBatch<ReaderTrack>(session, {
    urlFor: (offset) =>
      `${API}/me/tracks?limit=${SPOTIFY_PAGE_LIMIT}&offset=${offset}`,
    extract: standardPageExtract,
    map: mapLikedItem,
    startOffset: options.offset,
    maxPages: options.maxPages,
    concurrency: options.concurrency,
    opts: options.fetchOpts,
  });
}

/** One bounded, parallel batch of saved albums starting at `offset`. */
export async function fetchSavedAlbumsPageBatch(
  session: SpotifySession,
  options: ListPageBatchOptions = {}
): Promise<ListPageBatch<ReaderAlbum>> {
  return spotifyGetOffsetPageBatch<ReaderAlbum>(session, {
    urlFor: (offset) =>
      `${API}/me/albums?limit=${SPOTIFY_PAGE_LIMIT}&offset=${offset}`,
    extract: standardPageExtract,
    map: mapAlbumItem,
    startOffset: options.offset,
    maxPages: options.maxPages,
    concurrency: options.concurrency,
    opts: options.fetchOpts,
  });
}

/** One bounded, parallel batch of playlists starting at `offset`. */
export async function fetchPlaylistsPageBatch(
  session: SpotifySession,
  options: ListPageBatchOptions = {}
): Promise<ListPageBatch<ReaderPlaylist>> {
  return spotifyGetOffsetPageBatch<ReaderPlaylist>(session, {
    urlFor: (offset) =>
      `${API}/me/playlists?limit=${SPOTIFY_PAGE_LIMIT}&offset=${offset}`,
    extract: standardPageExtract,
    map: mapPlaylist,
    startOffset: options.offset,
    maxPages: options.maxPages,
    concurrency: options.concurrency,
    opts: options.fetchOpts,
  });
}

/** All liked songs, fetched with parallel offset pages (order preserved). */
export async function fetchAllLikedTracks(
  session: SpotifySession,
  opts: SpotifyFetchOptions = {}
): Promise<{ items: ReaderTrack[]; total: number }> {
  const res = await fetchLikedTracksPageBatch(session, { fetchOpts: opts });
  return { items: dedupeTracks(res.items), total: res.total };
}

/** First page of saved albums. */
export async function fetchSavedAlbumsFirstPage(
  session: SpotifySession,
  opts: SpotifyFetchOptions = {}
): Promise<{ items: ReaderAlbum[]; total: number }> {
  const page = await spotifyGetJson<unknown>(
    session,
    `${API}/me/albums?limit=50&offset=0`,
    opts
  );
  const part = standardPageExtract(page);
  const items = dedupeById(
    part.items
      .map(mapAlbumItem)
      .filter((a): a is ReaderAlbum => a !== null)
  );
  return { items, total: part.total ?? items.length };
}

/** All saved albums, fetched with parallel offset pages (order preserved). */
export async function fetchAllSavedAlbums(
  session: SpotifySession,
  opts: SpotifyFetchOptions = {}
): Promise<{ items: ReaderAlbum[]; total: number }> {
  const res = await fetchSavedAlbumsPageBatch(session, { fetchOpts: opts });
  return { items: dedupeById(res.items), total: res.total };
}

/** All playlists (owned + followed), fetched with parallel offset pages. */
export async function fetchAllPlaylists(
  session: SpotifySession,
  opts: SpotifyFetchOptions = {}
): Promise<{ items: ReaderPlaylist[]; total: number }> {
  const res = await fetchPlaylistsPageBatch(session, { fetchOpts: opts });
  return { items: dedupeById(res.items), total: res.total };
}

export interface FollowedArtistsPage {
  items: ReaderArtist[];
  total: number;
  /** Cursor for the next page (null on the last page). */
  nextAfter: string | null;
}

/**
 * One page of followed artists. /me/following is cursor-paginated (`after`),
 * so pages cannot be requested in parallel — it is only a handful of pages.
 */
export async function fetchFollowedArtistsPage(
  session: SpotifySession,
  after?: string | null,
  opts: SpotifyFetchOptions = {}
): Promise<FollowedArtistsPage> {
  const url = `${API}/me/following?type=artist&limit=50${
    after ? `&after=${encodeURIComponent(after)}` : ""
  }`;
  const page = await spotifyGetJson<unknown>(session, url, opts);
  const p = asRecord(page);
  const artists = asRecord(p?.artists);
  const rawItems = Array.isArray(artists?.items)
    ? (artists?.items as unknown[])
    : [];
  const items = dedupeById(
    rawItems
      .map(mapArtist)
      .filter((a): a is ReaderArtist => a !== null)
  );
  const next = asString(artists?.next);
  let nextAfter: string | null = null;
  if (next) {
    try {
      nextAfter = new URL(next).searchParams.get("after");
    } catch {
      nextAfter = null;
    }
    if (!nextAfter) {
      for (let i = rawItems.length - 1; i >= 0 && !nextAfter; i--) {
        nextAfter = asString(asRecord(rawItems[i])?.id);
      }
    }
  }
  const total =
    typeof artists?.total === "number" ? artists.total : items.length;
  return { items, total, nextAfter };
}

/** All followed artists, following the `after` cursor to the last page. */
export async function fetchAllFollowedArtists(
  session: SpotifySession,
  opts: SpotifyFetchOptions = {}
): Promise<{ items: ReaderArtist[]; total: number }> {
  const seen = new Set<string>();
  const items: ReaderArtist[] = [];
  let after: string | null = null;
  let total = 0;
  for (let pages = 0; pages < 200; pages++) {
    const res = await fetchFollowedArtistsPage(session, after, opts);
    for (const a of res.items) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      items.push(a);
    }
    total = res.total || total;
    if (!res.nextAfter || res.nextAfter === after) break;
    after = res.nextAfter;
  }
  return { items, total: total || items.length };
}

/** Recently played tracks (max 50, newest first, as Spotify returns them). */
export async function fetchRecentlyPlayed(
  session: SpotifySession,
  opts: SpotifyFetchOptions = {}
): Promise<{ items: ReaderPlayedTrack[]; total: number }> {
  const page = await spotifyGetJson<unknown>(
    session,
    `${API}/me/player/recently-played?limit=50`,
    opts
  );
  const part = standardPageExtract(page);
  const items: ReaderPlayedTrack[] = [];
  for (const raw of part.items) {
    const t = mapRecentlyPlayedItem(raw);
    if (t) items.push(t);
  }
  return { items, total: items.length };
}

/** All tracks of one album, following `next` (includes deluxe/bonus tracks). */
export async function fetchAlbumTracks(
  session: SpotifySession,
  albumId: string,
  opts: SpotifyFetchOptions = {}
): Promise<AlbumTracksResult> {
  const res = await spotifyGetAllPages(
    session,
    `${API}/albums/${encodeURIComponent(albumId)}/tracks?limit=50&offset=0`,
    standardPageExtract,
    opts
  );
  const tracks: ReaderTrack[] = [];
  for (const raw of res.items) {
    const t = mapAlbumTrack(raw);
    if (t) tracks.push(t);
  }
  return { album_id: albumId, tracks, total: res.total || tracks.length };
}

/**
 * All tracks of one playlist.
 *
 * Spotify's newer `GET /playlists/{id}/items` only works for playlists the
 * user owns or collaborates on — followed playlists answer 403. When that
 * happens we fall back to `GET /playlists/{id}`, whose deprecated
 * `tracks.items` field still carries the first page of tracks. If both
 * endpoints answer 403, returns `{ tracks: [], forbidden: true, total: 0 }`
 * so the UI can show an "Open in Spotify" fallback row instead of an error.
 */
export async function fetchPlaylistTracks(
  session: SpotifySession,
  playlistId: string,
  opts: SpotifyFetchOptions = {}
): Promise<PlaylistTracksResult> {
  const encoded = encodeURIComponent(playlistId);
  const firstUrl = `${API}/playlists/${encoded}/items?limit=100&offset=0`;

  // 1) Owned/collaborative path: /items, paged until the last page.
  try {
    const res = await spotifyGetAllPages(
      session,
      firstUrl,
      standardPageExtract,
      opts
    );
    const tracks: ReaderTrack[] = [];
    for (const raw of res.items) {
      const t = mapPlaylistTrackItem(raw);
      if (t) tracks.push(t);
    }
    return { tracks, forbidden: false, total: res.total || tracks.length };
  } catch (err) {
    if (!(err instanceof SpotifyApiError) || err.status !== 403) {
      throw err;
    }
  }

  // 2) Followed-playlist fallback: GET /playlists/{id} → tracks.items.
  try {
    const data = await spotifyGetJson<unknown>(
      session,
      `${API}/playlists/${encoded}`,
      opts
    );
    const p = asRecord(data);
    const inner = asRecord(p?.tracks) ?? asRecord(p?.items);
    const list = Array.isArray(inner?.items)
      ? (inner?.items as unknown[])
      : [];
    const tracks: ReaderTrack[] = [];
    for (const raw of list) {
      const t = mapPlaylistTrackItem(raw);
      if (t) tracks.push(t);
    }
    return { tracks, forbidden: false, total: tracks.length };
  } catch (err) {
    if (err instanceof SpotifyApiError && err.status === 403) {
      return { tracks: [], forbidden: true, total: 0 };
    }
    throw err;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Everything summary (counts + first page(s))
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Fetches the summary payload for /library:
 *   - counts + first 50 liked songs / saved albums
 *   - all playlists and followed artists
 *   - recently played (up to 50)
 *
 * A 401 from any section is rethrown so the route can surface the
 * "session expired → Reconnect" state. Any other per-section failure
 * (e.g. a missing scope answering 403) degrades to an empty section with
 * an entry in `errors` instead of failing the whole page.
 */
export async function fetchEverythingSummary(
  session: SpotifySession,
  opts: SpotifyFetchOptions = {}
): Promise<ReaderEverythingResponse> {
  const errors: Record<string, string> = {};

  const section = async <T>(
    name: string,
    fn: () => Promise<T>,
    fallback: T
  ): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof SpotifyApiError && err.status === 401) throw err;
      errors[name] =
        err instanceof Error ? err.message : "Spotify request failed";
      return fallback;
    }
  };

  const [liked, albums, playlists, artists, recent] = await Promise.all([
    section(
      "liked",
      () => fetchLikedFirstPage(session, opts),
      { items: [], total: 0 }
    ),
    section(
      "albums",
      () => fetchSavedAlbumsFirstPage(session, opts),
      { items: [], total: 0 }
    ),
    section(
      "playlists",
      () => fetchAllPlaylists(session, opts),
      { items: [], total: 0 }
    ),
    section(
      "artists",
      () => fetchAllFollowedArtists(session, opts),
      { items: [], total: 0 }
    ),
    section(
      "recent",
      () => fetchRecentlyPlayed(session, opts),
      { items: [], total: 0 }
    ),
  ]);

  const payload: ReaderEverythingResponse = {
    counts: {
      liked: liked.total,
      albums: albums.total,
      playlists: playlists.total,
      artists: artists.total,
      recent: recent.total,
    },
    liked,
    albums,
    playlists,
    artists,
    recent,
  };
  if (Object.keys(errors).length > 0) payload.errors = errors;
  return payload;
}

/** Fetches the full list for one tab/list type. */
export async function fetchReaderList(
  session: SpotifySession,
  type: ReaderListType,
  opts: SpotifyFetchOptions = {}
): Promise<{ items: unknown[]; total: number }> {
  switch (type) {
    case "liked":
      return fetchAllLikedTracks(session, opts);
    case "albums":
      return fetchAllSavedAlbums(session, opts);
    case "playlists":
      return fetchAllPlaylists(session, opts);
    case "artists":
      return fetchAllFollowedArtists(session, opts);
    case "recent":
      return fetchRecentlyPlayed(session, opts);
  }
}
