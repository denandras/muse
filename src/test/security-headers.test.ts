import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";

async function globalHeaders(): Promise<Record<string, string>> {
  const rules = await nextConfig.headers!();
  const rule = rules.find((r) => r.source === "/:path*");
  expect(rule, "a /:path* header rule must exist").toBeDefined();
  return Object.fromEntries(rule!.headers.map((h) => [h.key.toLowerCase(), h.value]));
}

describe("security headers (next.config.ts)", () => {
  it("applies all five headers to every path", async () => {
    const headers = await globalHeaders();
    expect(Object.keys(headers).sort()).toEqual([
      "content-security-policy",
      "permissions-policy",
      "referrer-policy",
      "x-content-type-options",
      "x-frame-options",
    ]);
  });

  it("locks framing shut", async () => {
    const headers = await globalHeaders();
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  });

  it("keeps nosniff, referrer and permissions policies tight", async () => {
    const headers = await globalHeaders();
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["permissions-policy"]).toBe("camera=(), microphone=(), geolocation=()");
  });

  it("CSP defaults to self and allows the Spotify image CDNs", async () => {
    const csp = (await globalHeaders())["content-security-policy"];
    const directives = Object.fromEntries(
      csp.split(";").map((part) => {
        const trimmed = part.trim();
        const space = trimmed.indexOf(" ");
        return space === -1
          ? [trimmed, ""]
          : [trimmed.slice(0, space), trimmed.slice(space + 1)];
      }),
    );
    expect(directives["default-src"]).toBe("'self'");
    expect(directives["base-uri"]).toBe("'self'");
    expect(directives["form-action"]).toBe("'self'");
    expect(directives["connect-src"]).toBe("'self'");
    expect(directives["img-src"]).toContain("'self'");
    expect(directives["img-src"]).toContain("https://i.scdn.co");
    expect(directives["img-src"]).toContain("https://mosaic.scdn.co");
  });
});
