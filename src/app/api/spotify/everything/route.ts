import { NextRequest, NextResponse } from "next/server";
import {
  getCurrentUser,
  getValidAccessToken,
  refreshOn401,
  mergeRefreshedCookies,
  sessionSigningUnavailable,
} from "@/lib/auth";
import {
  fetchEverythingSummary,
  readerCacheGet,
  readerCacheSet,
  SpotifyApiError,
  type ReaderEverythingResponse,
  type SpotifySession,
} from "@/lib/spotify-reader";

/**
 * GET /api/spotify/everything
 *
 * Live, read-only Spotify reader summary (no DB import involved):
 *   - counts: liked songs, saved albums, playlists, followed artists, recently played
 *   - first 50 liked songs and first 50 saved albums
 *   - all playlists, all followed artists, recently played (up to 50)
 *
 * Cached in-memory per user for 5 minutes. Returns 401 with
 * `{ error, sessionExpired: true }` when the Spotify session is dead so the
 * /library page can show its Reconnect state.
 */
export const maxDuration = 60;

const CACHE_KEY = "everything";

export async function GET(request: NextRequest) {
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

  const cached = readerCacheGet<ReaderEverythingResponse>(auth.user.id, CACHE_KEY);
  if (cached) {
    const response = NextResponse.json(cached);
    mergeRefreshedCookies(response, auth.refreshedResponse);
    mergeRefreshedCookies(response, tokenRefreshResponse);
    return response;
  }

  const session: SpotifySession = {
    token: accessToken,
    refreshedResponse: tokenRefreshResponse,
    refresh: () => refreshOn401(request),
  };

  try {
    const payload = await fetchEverythingSummary(session);
    // Only cache complete responses — a section that failed (e.g. missing
    // scope before a reconnect) should be retried after re-authenticating.
    if (!payload.errors) {
      readerCacheSet(auth.user.id, CACHE_KEY, payload);
    }
    const response = NextResponse.json(payload);
    mergeRefreshedCookies(response, auth.refreshedResponse);
    mergeRefreshedCookies(response, session.refreshedResponse);
    return response;
  } catch (err) {
    if (err instanceof SpotifyApiError) {
      const is401 = err.status === 401;
      const status = is401 ? 401 : err.status === 429 ? 429 : 502;
      const response = NextResponse.json(
        {
          error: is401
            ? "Spotify session expired — please reconnect"
            : err.message,
          sessionExpired: is401,
          detail: err.detail,
        },
        { status }
      );
      mergeRefreshedCookies(response, auth.refreshedResponse);
      mergeRefreshedCookies(response, session.refreshedResponse);
      return response;
    }
    console.error(
      "[spotify/everything] unexpected error:",
      err instanceof Error ? err.message : err
    );
    return NextResponse.json(
      { error: "Failed to load your Spotify library" },
      { status: 500 }
    );
  }
}
