import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { verifySessionUserId } from "@/lib/session-cookie";

/**
 * Next.js 16 proxy (formerly middleware.ts).
 * Defence-in-depth gate for private pages: redirect to / unless the signed
 * session identity cookie verifies. API routes still re-check getCurrentUser.
 */
export default function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Allow Spotify OAuth endpoints without auth
  const isAuthEndpoint =
    pathname === "/api/spotify/auth" || pathname === "/api/spotify/callback";

  if (isAuthEndpoint) {
    return NextResponse.next();
  }

  // Session identity is the signed spotify_user_id cookie, not the short-lived
  // access token (which expires after 1h while the session lives for 30 days).
  if (!verifySessionUserId(request.cookies.get("spotify_user_id")?.value)) {
    return NextResponse.redirect(new URL("/", request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/library/:path*",
    "/genres/:path*",
    "/moods/:path*",
    "/settings/:path*",
    "/playlists/:path*",
    // /profile is deliberately NOT matched: /profile/<spotify_id> is the
    // public share page and must stay reachable without a session.
    "/api/spotify/token",
    "/api/spotify/refresh",
    "/api/spotify/disconnect",
  ],
};
