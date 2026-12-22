import { NextRequest, NextResponse } from "next/server";
import {
  getCurrentUser,
  getValidAccessToken,
  refreshOn401,
  mergeRefreshedCookies,
} from "@/lib/auth";
import { snapshotStore } from "@/lib/snapshot-store";
import { supabaseServer } from "@/lib/supabase-server";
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
 *     counts?, syncedAt? }
 *
 * Body (optional): { cursor?: string | null, restart?: boolean }
 *   - no cursor / null / "continue": starts a fresh sync when nothing is in
 *     progress, or resumes the in-progress sync from `sync_state`.
 *   - restart: true: always starts from the summary phase.
 *
 * Each chunk persists to public.reader_snapshots, so a dropped call resumes
 * on the next POST. The client calls this in a loop until `done`.
 */
export const maxDuration = 300;
export const dynamic = "force-dynamic";

async function dbg(step: string, detail?: unknown) {
  try {
    await supabaseServer
      .from("sync_debug")
      .insert({ step, detail: detail ?? null });
  } catch {
    // debugging aid only
  }
}

export async function POST(request: NextRequest) {
  const t0 = Date.now();
  await dbg("start");
  const auth = await getCurrentUser(request);
  await dbg("auth", { ms: Date.now() - t0, hasAuth: !!auth });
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

  let body: { cursor?: unknown; restart?: unknown } = {};
  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === "object") {
      body = parsed as { cursor?: unknown; restart?: unknown };
    }
  } catch {
    // No body (or invalid JSON) → treat as a continue/start request.
  }
  const cursor = typeof body.cursor === "string" ? body.cursor : null;
  const restart = body.restart === true;

  const session: SpotifySession = {
    token: accessToken,
    refreshedResponse: tokenRefreshResponse,
    refresh: () => refreshOn401(request),
  };

  try {
    await dbg("chunk:begin", { ms: Date.now() - t0, cursor });
    const progress: SyncProgress = await runSnapshotSyncChunk({
      userId: auth.user.id,
      session,
      store: snapshotStore,
      cursor,
      restart,
      log: dbg,
    });
    await dbg("chunk:end", { ms: Date.now() - t0, progress });
    const response = NextResponse.json(progress);
    mergeRefreshedCookies(response, auth.refreshedResponse);
    mergeRefreshedCookies(response, session.refreshedResponse);
    return response;
  } catch (err) {
    await dbg("chunk:error", {
      ms: Date.now() - t0,
      message: err instanceof Error ? err.message : String(err),
    });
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
      "[spotify/snapshot/sync] unexpected error:",
      err instanceof Error ? err.message : err
    );
    return NextResponse.json(
      { error: "Snapshot sync failed" },
      { status: 500 }
    );
  }
}
