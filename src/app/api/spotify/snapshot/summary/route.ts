import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser, mergeRefreshedCookies, sessionSigningUnavailable } from "@/lib/auth";
import { loadSnapshotRow } from "@/lib/snapshot-store";
import { buildSnapshotSummary } from "@/lib/spotify-snapshot";

/**
 * GET /api/spotify/snapshot/summary
 *
 * Fast, small response read from the persisted snapshot row
 * (public.reader_snapshots): counts, albums, playlists, artists, recent,
 * forbiddenPlaylists, per-album/per-playlist track counts, trackTotal,
 * syncedAt and hasSnapshot. Never calls Spotify.
 *
 * Returns 401 `{ error, sessionExpired: true }` when the session is dead.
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

  try {
    const row = await loadSnapshotRow(auth.user.id);
    const summary = buildSnapshotSummary(
      row?.data ?? null,
      row?.syncedAt ?? null,
      row?.syncState ?? null
    );
    const response = NextResponse.json(summary);
    mergeRefreshedCookies(response, auth.refreshedResponse);
    return response;
  } catch (err) {
    console.error(
      "[spotify/snapshot/summary] error:",
      err instanceof Error ? err.message : err
    );
    return NextResponse.json(
      { error: "Failed to load the reader snapshot" },
      { status: 500 }
    );
  }
}
