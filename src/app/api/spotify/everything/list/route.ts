import { NextRequest, NextResponse } from "next/server";
import {
  getCurrentUser,
  getValidAccessToken,
  refreshOn401,
  mergeRefreshedCookies,
  sessionSigningUnavailable,
} from "@/lib/auth";
import {
  fetchReaderList,
  READER_LIST_TYPES,
  readerCacheGet,
  readerCacheSet,
  SpotifyApiError,
  type ReaderListType,
  type SpotifySession,
} from "@/lib/spotify-reader";

/**
 * GET /api/spotify/everything/list?type=liked|albums|playlists|artists|recent
 *     &offset=0&limit=…
 *
 * Returns the full list for one reader tab. The underlying Spotify fetch
 * follows `next` to the last page (cached per user for 5 minutes), then the
 * response is sliced by `offset`/`limit` for optional client pagination.
 * With no `offset`/`limit`, the whole list is returned.
 */
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const typeParam = request.nextUrl.searchParams.get("type") ?? "";
  if (!READER_LIST_TYPES.includes(typeParam as ReaderListType)) {
    return NextResponse.json(
      {
        error: `type must be one of: ${READER_LIST_TYPES.join(", ")}`,
      },
      { status: 400 }
    );
  }
  const type = typeParam as ReaderListType;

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

  const cacheKey = `list:${type}`;
  let full = readerCacheGet<{ items: unknown[]; total: number }>(
    auth.user.id,
    cacheKey
  );

  const session: SpotifySession = {
    token: accessToken,
    refreshedResponse: tokenRefreshResponse,
    refresh: () => refreshOn401(request),
  };

  if (!full) {
    try {
      full = await fetchReaderList(session, type);
      readerCacheSet(auth.user.id, cacheKey, full);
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
        `[spotify/everything/list:${type}] unexpected error:`,
        err instanceof Error ? err.message : err
      );
      return NextResponse.json(
        { error: `Failed to load ${type} from Spotify` },
        { status: 500 }
      );
    }
  }

  const offsetRaw = request.nextUrl.searchParams.get("offset");
  const limitRaw = request.nextUrl.searchParams.get("limit");
  const offset = Math.max(
    0,
    offsetRaw ? parseInt(offsetRaw, 10) || 0 : 0
  );
  const limit = limitRaw ? parseInt(limitRaw, 10) : NaN;
  const hasLimit = Number.isFinite(limit) && limit > 0;

  const all = Array.isArray(full.items) ? full.items : [];
  const items = hasLimit
    ? all.slice(offset, offset + limit)
    : all.slice(offset);
  const nextOffset = offset + items.length;
  const hasMore = nextOffset < all.length;

  const response = NextResponse.json({
    type,
    items,
    total: all.length,
    spotifyTotal: full.total,
    offset,
    hasMore,
    nextOffset: hasMore ? nextOffset : null,
  });
  mergeRefreshedCookies(response, auth.refreshedResponse);
  mergeRefreshedCookies(response, session.refreshedResponse);
  return response;
}
