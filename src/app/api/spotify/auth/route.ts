import { NextResponse } from "next/server";

// Reader-only scopes: Muse lists your Spotify library and opens every item
// in Spotify. No streaming / playback / library-modify scopes.
const SCOPES = [
  "user-library-read",
  "user-read-private",
  "user-read-email",
  "playlist-read-private",
  "playlist-read-collaborative",
  "user-follow-read",
  "user-read-recently-played",
].join(" ");

export async function GET() {
  const clientId = process.env.SPOTIFY_CLIENT_ID!;
  // Use the environment-appropriate redirect URI. In production
  // (NODE_ENV=production) we use the public domain; in dev, localhost.
  const redirectUri =
    process.env.NODE_ENV === "production"
      ? process.env.SPOTIFY_REDIRECT_URI_PROD!
      : process.env.SPOTIFY_REDIRECT_URI_DEV!;

  // CSRF nonce: the callback only trusts this authorization if the state
  // Spotify echoes back matches the httpOnly cookie set here.
  const state = crypto.randomUUID();

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    state,
    // show_dialog forces Spotify to always show the consent screen,
    // which ensures a fresh authorization even if the user is already
    // logged in to Spotify with a stale session.
    show_dialog: "true",
  });

  const response = NextResponse.redirect(
    `https://accounts.spotify.com/authorize?${params.toString()}`
  );

  // Clear stale tokens before re-authenticating, but KEEP the spotify_user_id
  // cookie — the user's identity doesn't change between re-auths, and keeping
  // it means the session stays valid even if /v1/me is rate-limited during
  // the callback.
  response.cookies.set("spotify_oauth_state", state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 600,
    path: "/",
  });

  response.cookies.delete("spotify_access_token");
  response.cookies.delete("spotify_refresh_token");
  response.cookies.delete("spotify_pending_profile");

  return response;
}