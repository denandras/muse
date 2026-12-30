"use client";

import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Disc3,
  Pencil,
} from "lucide-react";
import type { AlbumView, TrackView } from "@/lib/types";
import StarRating from "./StarRating";
import FavoriteToggle from "./FavoriteToggle";
import GenreBadge from "./GenreBadge";
import MoodBadge from "./MoodBadge";
import TrackRow from "./TrackRow";

interface AlbumRowProps {
  album: AlbumView;
  tracks?: TrackView[];
  onRate?: (stars: number | null) => void;
  onRateTrack?: (trackId: string, stars: number | null) => void;
  onToggleFavorite?: (value: boolean) => void;
  onToggleTrackFavorite?: (trackId: string, value: boolean) => void;
  onOpenTrackDetail?: (trackId: string) => void;
  onOpenAlbumDetail?: () => void;
  /** When true, star rating, favorite toggle, edit pencil and album notes are read-only (no interaction). Used on public profile pages. */
  readOnly?: boolean;
}

export default function AlbumRow({
  album,
  tracks = [],
  onRate,
  onToggleFavorite,
  onRateTrack,
  onToggleTrackFavorite,
  onOpenTrackDetail,
  onOpenAlbumDetail,
  readOnly = false,
}: AlbumRowProps) {
  const [expanded, setExpanded] = useState(false);

  // Expandable if there's more than one track, regardless of how
  // Spotify labels the album (album_type "single" can still contain
  // multiple tracks — e.g. a 2-part single).
  const canExpand = tracks.length > 1;

  return (
    <motion.div
      layout
      className="rounded-xl border transition-colors bg-cream/[0.02] hover:bg-cream/[0.04] border-cream/[0.04]"
    >
      {/* Album header */}
      <div
        className={`group flex items-center gap-3 px-3 py-3 ${canExpand ? "cursor-pointer" : ""}`}
        onClick={() => canExpand && setExpanded((v) => !v)}
      >
        {/* Expand chevron — hidden for singles */}
        <div className="flex-shrink-0 w-5">
          {canExpand && (
            <button
              type="button"
              className="text-cream/40 hover:text-cream/80 transition-colors"
              aria-label={expanded ? "Collapse album" : "Expand album"}
            >
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
          )}
        </div>

        {/* Cover */}
        <div className="w-12 h-12 flex-shrink-0 rounded-lg overflow-hidden bg-cream/[0.06]">
          {album.cover_url ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={album.cover_url}
              alt=""
              loading="lazy"
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center">
              <Disc3 size={18} className="text-cream/20" />
            </div>
          )}
        </div>

        {/* Title + artist */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenAlbumDetail?.();
              }}
              className="text-sm font-medium truncate text-left hover:underline text-cream/90"
            >
              {album.title}
            </button>
            {onOpenAlbumDetail && !readOnly && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenAlbumDetail();
                }}
                className="text-cream/20 hover:text-cream/70 transition-colors opacity-0 group-hover:opacity-100"
                title="Edit album details"
              >
                <Pencil size={11} />
              </button>
            )}
          </div>
          <div className="text-xs text-cream/40 truncate">
            {album.artist}
            {album.release_date ? ` · ${album.release_date.slice(0, 4)}` : ""}
            {canExpand ? ` · ${tracks.length} tracks` : ""}
          </div>
        </div>

        {/* Badges */}
        <div className="hidden lg:flex items-center gap-1 flex-shrink-0 max-w-xs overflow-hidden">
          {(album.genres ?? []).slice(0, 2).map((g) => (
            <GenreBadge key={g.id} genre={g} />
          ))}
          {(album.moods ?? []).slice(0, 2).map((m) => (
            <MoodBadge key={m.id} mood={m} />
          ))}
        </div>

        <FavoriteToggle
          isFavorite={album.is_favorite}
          onChange={readOnly ? undefined : onToggleFavorite}
        />
        <StarRating value={album.stars} onChange={readOnly ? undefined : onRate} readOnly={readOnly} />

        {/* Open album in Spotify (external link only — no in-app playback) */}
        {album.spotify_id && (
          <a
            href={`https://open.spotify.com/album/${album.spotify_id}`}
            target="_blank"
            rel="noopener"
            onClick={(e) => e.stopPropagation()}
            className="w-8 h-8 flex-shrink-0 rounded-lg flex items-center justify-center bg-cream/[0.06] hover:bg-cream/[0.12] transition-colors"
            aria-label="Open in Spotify"
            title="Open in Spotify"
          >
            <ExternalLink size={14} className="text-cream/70" />
          </a>
        )}
      </div>

      <AnimatePresence initial={false}>
        {expanded && canExpand && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.15, ease: "easeOut" }}
            className="overflow-hidden"
          >
            <div className="px-3 pb-3 pt-1 flex flex-col gap-2">
              {/* Album-level badges */}
              {album.genres?.length || album.moods?.length ? (
                <div className="flex flex-wrap items-center gap-1.5 pb-1">
                  {(album.genres ?? []).map((g) => (
                    <GenreBadge key={g.id} genre={g} />
                  ))}
                  {(album.moods ?? []).map((m) => (
                    <MoodBadge key={m.id} mood={m} />
                  ))}
                </div>
              ) : null}

              {/* Album notes are the owner's private notes: never shown in read-only (public profile) mode. */}
              {!readOnly && album.notes && (
                <div className="text-xs text-cream/50 italic px-3 py-2 rounded-lg bg-cream/[0.03] border border-cream/[0.04] mb-1">
                  “{album.notes}”
                </div>
              )}

              {/* Tracks inside the album */}
              {tracks.length === 0 ? (
                <div className="text-xs text-cream/30 px-3 py-3">
                  No imported tracks for this album.
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {tracks.map((t, i) => (
                    <TrackRow
                      key={t.id}
                      track={t}
                      readOnly={readOnly}
                      // Album context: use Spotify's track_number (the real
                      // position on the disc). Fallback to 1-based index for
                      // pre-backfill rows where track_number is null.
                      displayNumber={t.track_number ?? i + 1}
                      showAlbumCover={false}
                      onRate={(s) => onRateTrack?.(t.id, s)}
                      onToggleFavorite={(v) =>
                        onToggleTrackFavorite?.(t.id, v)
                      }
                      onOpenDetail={() => onOpenTrackDetail?.(t.id)}
                    />
                  ))}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
