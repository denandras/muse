import { NextRequest, NextResponse } from "next/server";
import {
  getCurrentUser,
  getValidAccessToken,
  refreshOn401,
  mergeRefreshedCookies,
  sessionSigningUnavailable,
} from "@/lib/auth";
import {
  fetchPlaylistTracks,
  readerCacheGet,
  readerCacheSet,
  SpotifyApiError,
  type PlaylistTracksResult,
  type SpotifySession,
} from "@/lib/spotify-reader";

/**
 * GET /api/spotify/playlist-tracks?playlist_id=xxx
 *
 * Returns every track of one Spotify playlist, read-only:
 *
 *  1. GET /playlists/{id}/items (paged with limit=100&offset=… until `next`
 *     is null). Works for playlists the user owns or collaborates on.
 *  2. If that answers 403 (followed playlist), fall back to GET
 *     /playlists/{id} whose deprecated `tracks.items` field still returns
 *     tracks.
 *  3. If BOTH answer 403, return `{ tracks: [], forbidden: true }` (HTTP
 *     200) so the UI shows an "Open in Spotify" fallback row — never a 500.
 *
 * Cached in-memory per user for 5 minutes.
 */
export const maxDuration = 120;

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

  const playlistId = request.nextUrl.searchParams.get("playlist_id");
  if (!playlistId) {
    return NextResponse.json(
      { error: "playlist_id query param is required" },
      { status: 400 }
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

  const cacheKey = `playlist-tracks:${playlistId}`;
  const cached = readerCacheGet<PlaylistTracksResult>(auth.user.id, cacheKey);
  if (cached) {
    const response = NextResponse.json({
      tracks: cached.tracks,
      forbidden: cached.forbidden,
      followed: cached.forbidden,
      total: cached.total,
    });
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
    const result = await fetchPlaylistTracks(session, playlistId);
    readerCacheSet(auth.user.id, cacheKey, result);
    const response = NextResponse.json({
      tracks: result.tracks,
      forbidden: result.forbidden,
      followed: result.forbidden,
      total: result.total,
    });
    mergeRefreshedCookies(response, auth.refreshedResponse);
    mergeRefreshedCookies(response, session.refreshedResponse);
    return response;
  } catch (err) {
    if (err instanceof SpotifyApiError) {
      // A single playlist's 403 must never surface as a 500. Both the /items
      // and /playlists/{id} fallback already 403ing is handled inside
      // fetchPlaylistTracks (returns forbidden: true); any other 403 still
      // degrades to a forbidden result with HTTP 200.
      if (err.status === 403) {
        const forbiddenResponse = NextResponse.json({
          tracks: [],
          forbidden: true,
          followed: true,
          total: 0,
        });
        mergeRefreshedCookies(forbiddenResponse, auth.refreshedResponse);
        mergeRefreshedCookies(forbiddenResponse, session.refreshedResponse);
        return forbiddenResponse;
      }
      const is401 = err.status === 401;
      const status = is401 ? 401 : err.status === 429 ? 429 : err.status === 404 ? 404 : 502;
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
      "[playlist-tracks] unexpected error:",
      err instanceof Error ? err.message : err
    );
    return NextResponse.json(
      { error: "Failed to load playlist tracks from Spotify" },
      { status: 500 }
    );
  }
}
