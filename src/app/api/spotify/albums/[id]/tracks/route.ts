import { NextRequest, NextResponse } from "next/server";
import {
  getCurrentUser,
  getValidAccessToken,
  refreshOn401,
  mergeRefreshedCookies,
  sessionSigningUnavailable,
} from "@/lib/auth";
import {
  fetchAlbumTracks,
  readerCacheGet,
  readerCacheSet,
  SpotifyApiError,
  type AlbumTracksResult,
  type SpotifySession,
} from "@/lib/spotify-reader";

/**
 * GET /api/spotify/albums/[id]/tracks
 *
 * Returns every track of one album via GET /albums/{id}/tracks, following
 * `next` to the last page — so deluxe/bonus tracks are included. Cached
 * in-memory per user for 5 minutes.
 */
export const maxDuration = 60;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const signingUnavailable = sessionSigningUnavailable()
  if (signingUnavailable) return signingUnavailable
  const auth = await getCurrentUser(request);
  if (!auth) {
    return NextResponse.json(
      { error: "Spotify session expired — please reconnect", sessionExpired: true },
      { status: 401 }
    );
  }

  const { id } = await params;
  if (!id) {
    return NextResponse.json({ error: "album id is required" }, { status: 400 });
  }

  const { token: accessToken, refreshedResponse: tokenRefreshResponse } =
    await getValidAccessToken(request);
  if (!accessToken) {
    return NextResponse.json(
      { error: "Spotify session expired — please reconnect", sessionExpired: true },
      { status: 401 }
    );
  }

  const cacheKey = `album-tracks:${id}`;
  const cached = readerCacheGet<AlbumTracksResult>(auth.user.id, cacheKey);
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
    const result = await fetchAlbumTracks(session, id);
    readerCacheSet(auth.user.id, cacheKey, result);
    const response = NextResponse.json(result);
    mergeRefreshedCookies(response, auth.refreshedResponse);
    mergeRefreshedCookies(response, session.refreshedResponse);
    return response;
  } catch (err) {
    if (err instanceof SpotifyApiError) {
      const is401 = err.status === 401;
      const status = is401
        ? 401
        : err.status === 429
          ? 429
          : err.status === 404
            ? 404
            : 502;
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
      "[spotify/albums/tracks] unexpected error:",
      err instanceof Error ? err.message : err
    );
    return NextResponse.json(
      { error: "Failed to load album tracks from Spotify" },
      { status: 500 }
    );
  }
}
