"use client";

import { ExternalLink, Music, Check, Pencil } from "lucide-react";
import { motion } from "framer-motion";
import type { TrackView } from "@/lib/types";
import StarRating from "./StarRating";
import FavoriteToggle from "./FavoriteToggle";
import GenreBadge from "./GenreBadge";
import MoodBadge from "./MoodBadge";

/**
 * Track display-number scheme (see also src/lib/types.ts → Track).
 *
 * Every track has TWO numbers:
 *
 * 1. Stable identifier — `track.id` (DB UUID).
 *    Used as the React key and for dedup / equality checks; never displayed.
 *
 * 2. Display number — `displayNumber` prop (1-based, human-visible).
 *    Context-dependent: `track_number` inside an album, or a 1-based list
 *    position in a standalone track list.
 *
 * Playback was removed: Muse is a Spotify reader. The only action on the
 * right is "Open in Spotify" (an external link), never an in-app Play button.
 */
interface TrackRowProps {
  track: TrackView;
  /** 1-based display number shown to the left of the title. Omit to hide. */
  displayNumber?: number;
  onRate?: (stars: number | null) => void;
  onToggleFavorite?: (value: boolean) => void;
  onOpenDetail?: () => void;
  showAlbumCover?: boolean;
  indent?: number;
  readOnly?: boolean;
  /** Show the "In Liked Songs" badge. Default true; set false on the Liked page. */
  showLikedBadge?: boolean;
}

export default function TrackRow({
  track,
  displayNumber,
  onRate,
  onToggleFavorite,
  onOpenDetail,
  showAlbumCover = true,
  indent = 0,
  readOnly = false,
  showLikedBadge = true,
}: TrackRowProps) {
  return (
    <motion.div
      layout
      className="group rounded-xl bg-cream/[0.02] hover:bg-cream/[0.05] border border-cream/[0.04] transition-colors"
      style={{ marginLeft: indent * 24 }}
    >
      <div className="flex items-center gap-2 px-3 py-2.5">
        {/* Display number (1-based, context-dependent — see docblock above) */}
        {displayNumber != null && (
          <span className="w-5 flex-shrink-0 text-right text-xs text-cream/30 tabular-nums select-none">
            {displayNumber}
          </span>
        )}

        {/* Album cover thumbnail */}
        {showAlbumCover && (
          <div className="w-10 h-10 flex-shrink-0 rounded-lg overflow-hidden bg-cream/[0.06]">
            {track.album_cover_url ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={track.album_cover_url}
                alt=""
                loading="lazy"
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full flex items-center justify-center">
                <Music size={14} className="text-cream/20" />
              </div>
            )}
          </div>
        )}

        {/* Title + artist */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenDetail?.();
              }}
              className={`text-sm font-medium truncate text-left hover:underline min-w-0 text-cream/90 ${
                readOnly ? "cursor-default hover:no-underline" : ""
              }`}
              disabled={readOnly && !onOpenDetail}
            >
              {track.title}
            </button>
            {track.is_liked && showLikedBadge && (
              <span className="inline-flex items-center gap-0.5 text-[10px] text-success/80 font-medium flex-shrink-0">
                <Check size={11} className="text-success" strokeWidth={2.5} />
              </span>
            )}
            {!readOnly && onOpenDetail && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenDetail();
                }}
                className="text-cream/20 hover:text-cream/70 transition-colors opacity-0 group-hover:opacity-100 flex-shrink-0"
                title="Edit details"
              >
                <Pencil size={11} />
              </button>
            )}
          </div>
          <div className="text-xs text-cream/40 truncate">
            {track.artist}
            {track.album_title ? ` · ${track.album_title}` : ""}
          </div>
        </div>

        {/* Badges (hidden on narrow) */}
        <div className="hidden lg:flex items-center gap-1 flex-shrink-0 max-w-xs overflow-hidden">
          {(track.genres ?? []).slice(0, 2).map((g) => (
            <GenreBadge key={g.id} genre={g} />
          ))}
          {(track.moods ?? []).slice(0, 2).map((m) => (
            <MoodBadge key={m.id} mood={m} />
          ))}
        </div>

        {/* Musical key */}
        {track.musical_key && (
          <span className="hidden sm:inline-flex text-[11px] text-cream/40 font-mono px-2 py-0.5 rounded bg-cream/[0.04] flex-shrink-0">
            {track.musical_key}
          </span>
        )}

        {/* Favorite (left of stars) */}
        <FavoriteToggle
          isFavorite={track.is_favorite}
          onChange={readOnly ? undefined : onToggleFavorite}
          readOnly={readOnly}
        />

        {/* Stars */}
        <StarRating value={track.stars} onChange={readOnly ? undefined : onRate} readOnly={readOnly} />

        {/* Open in Spotify (external link only — no in-app playback) */}
        {track.spotify_id && (
          <a
            href={`https://open.spotify.com/track/${track.spotify_id}`}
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
    </motion.div>
  );
}
