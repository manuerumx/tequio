import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { Board } from "../board.js";

export const TOKEN_COOKIE = "tequio_token";
export const WRITE_HEADER = "x-tequio";

/** The board's access token, kept in .board/.server-token (0600) so it survives restarts. */
export function loadOrCreateToken(board: Board): string {
  const path = join(board.root, ".server-token");
  if (existsSync(path)) {
    const token = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(token)) return token;
  }
  const token = randomBytes(32).toString("hex");
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return token;
}

function sameToken(a: string | undefined, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const SIGN_IN_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>Tequio: sign in</title>
<body style="font:15px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px">
<h1 style="font-size:20px">Tequio</h1><p>Open the board with the link that <code>tequio serve</code> printed in your terminal. It includes a one-time token that signs this browser in.</p></body></html>`;

function deny(status: 401 | 403 | 415, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "content-type": "application/json", "content-security-policy": CSP },
  });
}

/**
 * Guards for a localhost server whose actions spend money:
 * - Host must be this server (blocks DNS rebinding).
 * - A token is required: `/?token=…` sets an HttpOnly, SameSite=Strict cookie.
 * - Writes must be same-origin JSON with an X-Tequio header, which a
 *   cross-site page can't send without a CORS preflight this server never answers.
 */
export function security(opts: { token: string; port: () => number }): MiddlewareHandler {
  return async (c, next) => {
    const url = new URL(c.req.url);
    const port = opts.port();
    const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!allowedHosts.includes(url.host)) return deny(403, `Unknown host ${url.host}.`);

    const queryToken = c.req.query("token");
    if (c.req.method === "GET" && url.pathname === "/" && queryToken !== undefined) {
      if (!sameToken(queryToken, opts.token)) return deny(401, "Wrong token. Open the link printed by `tequio serve`.");
      setCookie(c, TOKEN_COOKIE, opts.token, { httpOnly: true, sameSite: "Strict", path: "/" });
      return c.redirect("/", 302);
    }
    if (!sameToken(getCookie(c, TOKEN_COOKIE), opts.token)) {
      if (c.req.method === "GET" && !url.pathname.startsWith("/api/")) {
        // A static page with no script: inline styles are the only thing it needs.
        const csp = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";
        return new Response(SIGN_IN_PAGE, { status: 401, headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": csp } });
      }
      return deny(401, "Not signed in. Open the link printed by `tequio serve`.");
    }

    if (UNSAFE.has(c.req.method)) {
      const origin = c.req.header("origin");
      if (origin && !allowedHosts.some((h) => origin === `http://${h}`)) return deny(403, "Cross-origin request refused.");
      const site = c.req.header("sec-fetch-site");
      if (site && site !== "same-origin") return deny(403, "Cross-site request refused.");
      if (c.req.header(WRITE_HEADER) !== "1") return deny(403, "Missing X-Tequio header.");
      if (!(c.req.header("content-type") ?? "").startsWith("application/json")) return deny(415, "Send JSON.");
    }

    await next();
    c.header("content-security-policy", CSP);
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    c.header("x-frame-options", "DENY");
    if (url.pathname.startsWith("/api/")) c.header("cache-control", "no-store");
    // Asset names carry a content hash; the page itself must be fetched fresh so a rebuild shows.
    else if (url.pathname.startsWith("/assets/")) c.header("cache-control", "public, max-age=31536000, immutable");
    else c.header("cache-control", "no-cache");
  };
}
