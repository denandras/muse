/**
 * Supabase persistence for the reader snapshot (public.reader_snapshots).
 *
 * Accessed only server-side through the service-role client — the table has
 * RLS enabled and a service_role-only policy, so no anon key ever touches it.
 */

import { supabaseServer } from "./supabase-server";
import {
  normalizeSnapshotData,
  normalizeSyncState,
  type ReaderSnapshotData,
  type SnapshotRow,
  type SnapshotStore,
  type SnapshotSyncState,
} from "./spotify-snapshot";

interface RawRow {
  data?: unknown;
  sync_state?: unknown;
  synced_at?: string | null;
}

export async function loadSnapshotRow(
  userId: string
): Promise<SnapshotRow | null> {
  const { data, error } = await supabaseServer
    .from("reader_snapshots")
    .select("data, sync_state, synced_at")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    throw new Error(`reader_snapshots load failed: ${error.message}`);
  }
  if (!data) return null;
  const row = data as RawRow;

  const rawData = row.data;
  const hasData =
    rawData &&
    typeof rawData === "object" &&
    !Array.isArray(rawData) &&
    Object.keys(rawData as Record<string, unknown>).length > 0;

  return {
    data: hasData ? normalizeSnapshotData(rawData) : null,
    syncState: normalizeSyncState(row.sync_state),
    syncedAt: typeof row.synced_at === "string" ? row.synced_at : null,
  };
}

export async function saveSnapshotRow(
  userId: string,
  patch: {
    data?: ReaderSnapshotData;
    syncState?: SnapshotSyncState;
    syncedAt?: string | null;
  }
): Promise<void> {
  const row: Record<string, unknown> = {
    user_id: userId,
    updated_at: new Date().toISOString(),
  };
  if (patch.data !== undefined) row.data = patch.data;
  if (patch.syncState !== undefined) row.sync_state = patch.syncState;
  if (patch.syncedAt !== undefined) row.synced_at = patch.syncedAt;

  const { error } = await supabaseServer
    .from("reader_snapshots")
    .upsert(row, { onConflict: "user_id" });

  if (error) {
    throw new Error(`reader_snapshots save failed: ${error.message}`);
  }
}

/** SnapshotStore bound to the service-role Supabase client. */
export const snapshotStore: SnapshotStore = {
  load: loadSnapshotRow,
  save: saveSnapshotRow,
};
