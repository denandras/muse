import { NextRequest, NextResponse } from "next/server";
import { COOKIE_NAMES, SECURE, COOKIE_MAX_AGE, signSessionUserId } from "@/lib/auth";
import { clearReaderCache } from "@/lib/spotify-reader";

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const error = searchParams.get("error");

  // Use forwarded host for correct redirect URL on Vercel
  const forwardedHost = request.headers.get("x-forwarded-host");
  const forwardedProto = request.headers.get("x-forwarded-proto") ?? "https";
  const origin = forwardedHost
    ? `${forwardedProto}://${forwardedHost}`
    : new URL(request.url).origin;

  // The state cookie is single-use; every response after it is read clears it.
  const redirect = (path: string) => {
    const res = NextResponse.redirect(new URL(path, origin));
    res.cookies.delete("spotify_oauth_state");
    return res;
  };

  // Verify the authorization was started by this browser before exchanging
  // anything — missing/mismatched state fails closed.
  const state = searchParams.get("state");
  const expectedState = request.cookies.get("spotify_oauth_state")?.value;
  if (!state || !expectedState || state !== expectedState) {
    return redirect("/?spotify_error=state_mismatch");
  }

  if (error) {
    return redirect(`/?spotify_error=${error}`);
  }
  if (!code) {
    return redirect("/?spotify_error=no_code");
  }

  const clientId = process.env.SPOTIFY_CLIENT_ID!;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET!;
  const redirectUri =
    process.env.NODE_ENV === "production"
      ? process.env.SPOTIFY_REDIRECT_URI_PROD!
      : process.env.SPOTIFY_REDIRECT_URI_DEV!;

  // ── Exchange code for tokens ──────────────────────────────────────────────
  const tokenRes = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    }),
  });

  if (!tokenRes.ok) {
    const text = await tokenRes.text();
    console.error("[spotify/callback] Token exchange failed:", tokenRes.status, text);
    return redirect("/?spotify_error=token_exchange");
  }

  const tokens = await tokenRes.json();
  const accessToken: string = tokens.access_token;
  const refreshToken: string = tokens.refresh_token;

  if (!accessToken || !refreshToken) {
    console.error("[spotify/callback] Missing token in exchange response");
    return redirect("/?spotify_error=token_exchange");
  }

  // Fresh authorization — drop any cached reader responses (e.g. a section
  // that failed before the user had the new scopes) so /library reloads live.
  clearReaderCache();

  // ── Set cookies and redirect immediately ───────────────────────────────────
  // NO /v1/me call here — that was causing timeouts on Vercel Hobby (10s limit).
  // The profile fetch and Supabase upsert happen lazily in getCurrentUser
  // when the session is checked on /library.
  const response = NextResponse.redirect(new URL("/library", origin));
  response.cookies.delete("spotify_oauth_state");

  // Set the pending profile cookie — tells getCurrentUser to fetch /v1/me
  // on the first session check and create the user row + spotify_user_id cookie.
  response.cookies.set("spotify_pending_profile", "1", {
    httpOnly: true,
    secure: SECURE,
    sameSite: "lax",
    maxAge: 300, // 5 min
    path: "/",
  });

  response.cookies.set(COOKIE_NAMES.ACCESS_TOKEN, accessToken, {
    httpOnly: true,
    secure: SECURE,
    sameSite: "lax",
    maxAge: tokens.expires_in ?? 3600,
    path: "/",
  });

  response.cookies.set(COOKIE_NAMES.REFRESH_TOKEN, refreshToken, {
    httpOnly: true,
    secure: SECURE,
    sameSite: "lax",
    maxAge: COOKIE_MAX_AGE,
    path: "/",
  });

  // Try to fetch /v1/me with a short timeout to get the user ID and set
  // the long-lived spotify_user_id cookie immediately. If this fails
  // (timeout, rate-limit), the pending_profile path in getCurrentUser
  // will handle it on the next session check.
  try {
    const meRes = await fetch("https://api.spotify.com/v1/me", {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(3000),
    });
    if (meRes.ok) {
      const me = await meRes.json();
      // The identity cookie is a signed credential — never the bare id.
      const signedUserId = me.id ? signSessionUserId(String(me.id)) : null;
      if (signedUserId) {
        response.cookies.set(COOKIE_NAMES.USER_ID, signedUserId, {
          httpOnly: true,
          secure: SECURE,
          sameSite: "lax",
          maxAge: COOKIE_MAX_AGE,
          path: "/",
        });
        // No longer need the pending profile cookie
        response.cookies.delete("spotify_pending_profile");
      }
    }
  } catch {
    // Timeout or error — pending_profile will handle it lazily
  }

  return response;
}