import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser, mergeRefreshedCookies, sessionSigningUnavailable } from "@/lib/auth";
import { loadSnapshotRow } from "@/lib/snapshot-store";
import {
  paginateSnapshotTracks,
  parseOffsetLimit,
} from "@/lib/spotify-snapshot";

/**
 * GET /api/spotify/snapshot/tracks?offset=0&limit=2000
 *
 * One page of the flat, de-duplicated "Everything" track list from the
 * persisted snapshot (liked + all album tracks + all playlist tracks).
 * Paginated so each response stays well under Vercel's 4.5 MB cap.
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

  const params = request.nextUrl.searchParams;
  const { offset, limit } = parseOffsetLimit(
    params.get("offset"),
    params.get("limit")
  );

  try {
    const row = await loadSnapshotRow(auth.user.id);
    const page = paginateSnapshotTracks(row?.data ?? null, offset, limit);
    const response = NextResponse.json(page);
    mergeRefreshedCookies(response, auth.refreshedResponse);
    return response;
  } catch (err) {
    console.error(
      "[spotify/snapshot/tracks] error:",
      err instanceof Error ? err.message : err
    );
    return NextResponse.json(
      { error: "Failed to load snapshot tracks" },
      { status: 500 }
    );
  }
}
