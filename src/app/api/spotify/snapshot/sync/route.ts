import { NextRequest, NextResponse } from "next/server";
import {
  getCurrentUser,
  getValidAccessToken,
  refreshOn401,
  mergeRefreshedCookies,
  sessionSigningUnavailable,
} from "@/lib/auth";
import { snapshotStore } from "@/lib/snapshot-store";
import { SpotifyApiError, type SpotifySession } from "@/lib/spotify-reader";
import {
  runSnapshotSyncChunk,
  type SyncProgress,
} from "@/lib/spotify-snapshot";

/**
 * POST /api/spotify/snapshot/sync
 *
 * Performs ONE bounded chunk of a snapshot sync and returns progress:
 *   { done, phase, albumDone, albumTotal, playlistDone, playlistTotal,
 *     counts?, syncedAt?, incomplete?, pendingAlbums, pendingPlaylists,
 *     rateLimitedUntil? }
 *
 * Body (optional): { cursor?: string | null, restart?: boolean,
 *                    retryAlbumTracks?: boolean }
 *   - no cursor / null / "continue": starts a fresh sync when nothing is in
 *     progress, or resumes the in-progress sync from `sync_state`.
 *   - restart: true: always starts from the summary phase.
 *   - retryAlbumTracks: true: ignore an active quota window and try albums.
 *
 * Each chunk persists to public.reader_snapshots, so a dropped call resumes
 * on the next POST. The client calls this in a loop until `done`.
 *
 * A Spotify 429 with a long Retry-After (daily quota) never sleeps here: the
 * chunk finalizes with whatever it could read (`done: true, incomplete: true`,
 * `rateLimitedUntil` set) and keeps the remaining album/playlist ids pending.
 */
export const maxDuration = 300;
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const signingUnavailable = sessionSigningUnavailable()
  if (signingUnavailable) return signingUnavailable
  const auth = await getCurrentUser(request);
  if (!auth) {
    return NextResponse.json(
      { error: "Spotify session expired — please reconnect", sessionExpired: true },
      { status: 401 }
    );
  }

  const { token: accessToken, refreshedResponse: tokenRefreshResponse } =
    await getValidAccessToken(request);
  if (!accessToken) {
    return NextResponse.json(
      { error: "Spotify session expired — please reconnect", sessionExpired: true },
      { status: 401 }
    );
  }

  let body: {
    cursor?: unknown;
    restart?: unknown;
    retryAlbumTracks?: unknown;
  } = {};
  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === "object") {
      body = parsed as {
        cursor?: unknown;
        restart?: unknown;
        retryAlbumTracks?: unknown;
      };
    }
  } catch {
    // No body (or invalid JSON) → treat as a continue/start request.
  }
  const cursor = typeof body.cursor === "string" ? body.cursor : null;
  const restart = body.restart === true;
  const retryAlbumTracks = body.retryAlbumTracks === true;

  const session: SpotifySession = {
    token: accessToken,
    refreshedResponse: tokenRefreshResponse,
    refresh: () => refreshOn401(request),
  };

  try {
    const progress: SyncProgress = await runSnapshotSyncChunk({
      userId: auth.user.id,
      session,
      store: snapshotStore,
      cursor,
      restart,
      retryAlbumTracks,
    });
    const response = NextResponse.json(progress);
    mergeRefreshedCookies(response, auth.refreshedResponse);
    mergeRefreshedCookies(response, session.refreshedResponse);
    return response;
  } catch (err) {
    if (err instanceof SpotifyApiError) {
      const is401 = err.status === 401;
      const status = is401 ? 401 : err.status === 429 ? 429 : 502;
      const headers: Record<string, string> = {};
      if (err.status === 429 && err.retryAfterSec !== undefined) {
        headers["Retry-After"] = String(Math.ceil(err.retryAfterSec));
      }
      const response = NextResponse.json(
        {
          error: is401
            ? "Spotify session expired — please reconnect"
            : err.message,
          sessionExpired: is401,
          detail: err.detail,
          ...(err.retryAfterSec !== undefined
            ? { retryAfterSec: err.retryAfterSec }
            : {}),
        },
        { status, headers }
      );
      mergeRefreshedCookies(response, auth.refreshedResponse);
      mergeRefreshedCookies(response, session.refreshedResponse);
      return response;
    }
    console.error(
      "[spotify/snapshot/sync] unexpected error:",
      err instanceof Error ? err.message : err
    );
    return NextResponse.json(
      { error: "Snapshot sync failed" },
      { status: 500 }
    );
  }
}
