import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser, mergeRefreshedCookies, sessionSigningUnavailable } from "@/lib/auth";
import { loadSnapshotRow } from "@/lib/snapshot-store";
import { parseIdsParam, pickAlbumTracks } from "@/lib/spotify-snapshot";

/**
 * GET /api/spotify/snapshot/album-tracks?ids=a,b,c
 *
 * Returns the stored track lists (incl. deluxe/bonus) for the requested
 * album ids, plus any ids that are not in the snapshot. Never calls Spotify.
 */
export const dynamic = "force-dynamic";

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

  const ids = parseIdsParam(request.nextUrl.searchParams.get("ids"));
  if (ids.length === 0) {
    return NextResponse.json(
      { error: "ids query param is required" },
      { status: 400 }
    );
  }

  try {
    const row = await loadSnapshotRow(auth.user.id);
    const result = pickAlbumTracks(row?.data ?? null, ids);
    const response = NextResponse.json(result);
    mergeRefreshedCookies(response, auth.refreshedResponse);
    return response;
  } catch (err) {
    console.error(
      "[spotify/snapshot/album-tracks] error:",
      err instanceof Error ? err.message : err
    );
    return NextResponse.json(
      { error: "Failed to load snapshot album tracks" },
      { status: 500 }
    );
  }
}
