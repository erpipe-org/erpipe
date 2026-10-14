/**
 * Self-host landing and OAuth authorization experience.
 * The production hosted product uses Resend magic-link (closed repo).
 */
import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { mcpPath } from "./routes";
import { renderAuthorizePage, renderErrorPage, renderHomePage } from "./ui";

export type SelfhostEnv = {
  OAUTH_KV: KVNamespace;
  MCP_OBJECT: DurableObjectNamespace;
  CONNECTION_SLUG?: string;
  SELFHOST_AUTH_SECRET?: string;
  OAUTH_PROVIDER: OAuthHelpers;
};

function isAllowedRedirectUri(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  const proto = u.protocol.toLowerCase();
  if (proto === "https:") return Boolean(u.hostname);
  if (proto === "http:") {
    return u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  }
  const blockedSchemes = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);
  if (blockedSchemes.has(proto)) return false;
  return /^[a-z][a-z0-9+.-]*:$/.test(proto);
}

export function createAuthApp(slug: string) {
  const app = new Hono<{ Bindings: SelfhostEnv }>();

  app.use("*", async (c, next) => {
    await next();
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
  });

  app.get("/", (c) => {
    const origin = new URL(c.req.url).origin;
    return c.html(renderHomePage({ endpoint: `${origin}${mcpPath(slug)}`, slug }));
  });

  app.get("/health", (c) =>
    c.json({
      ok: true,
      product: "erpipe-selfhost",
      slug,
      allowPlainPKCE: false,
      mcpPath: mcpPath(slug),
    }),
  );

  // Protect only browser consent. MCP clients still use standard OAuth discovery/token routes.
  app.use("/authorize", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const url = new URL(c.req.url);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      return c.text("Authorization requires HTTPS.", 400);
    }
    const secret = c.env.SELFHOST_AUTH_SECRET;
    if (!secret || secret.length < 32) return c.text("Configure SELFHOST_AUTH_SECRET (at least 32 characters) before authorizing clients.", 503);
    let presented = "";
    try {
      const header = c.req.header("Authorization") ?? "";
      if (header.startsWith("Basic ")) presented = atob(header.slice(6));
    } catch { /* malformed credentials fail closed */ }
    const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
    const [actual, expected] = await Promise.all([digest(presented), digest(`owner:${secret}`)]);
    let difference = 0;
    for (let i = 0; i < expected.length; i++) difference |= actual[i]! ^ expected[i]!;
    if (difference !== 0) {
      c.header("WWW-Authenticate", 'Basic realm="ERPipe owner", charset="UTF-8"');
      return c.text("Instance owner authentication is required.", 401);
    }
    if (c.req.method === "POST" && c.req.header("Origin") !== url.origin) {
      return c.text("Invalid authorization origin.", 403);
    }
    await next();
  });

  app.get("/authorize", async (c) => {
    let oauthReq: AuthRequest;
    try {
      oauthReq = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
      if (oauthReq.responseType !== "code" || !oauthReq.clientId || !oauthReq.redirectUri ||
          oauthReq.codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(oauthReq.codeChallenge ?? "")) {
        throw new Error("Authorization requires a registered client, redirect URI and S256 PKCE code flow.");
      }
      if (!isAllowedRedirectUri(oauthReq.redirectUri)) {
        throw new Error("Redirect URI must use HTTPS, loopback HTTP (localhost/127.0.0.1), or a custom native app scheme.");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Invalid OAuth request.";
      return c.html(renderErrorPage("Authorization request is invalid", message), 400);
    }

    const resourceRaw = oauthReq.resource;
    if (resourceRaw) {
      try {
        const path = new URL(String(resourceRaw)).pathname.replace(/\/+$/, "");
        if (new URL(String(resourceRaw)).origin !== new URL(c.req.url).origin || path !== mcpPath(slug)) {
          return c.html(
            renderErrorPage(
              "Resource does not match",
              `This instance serves ${mcpPath(slug)}, but the client requested ${path}. Check the endpoint in your MCP client.`,
            ),
            400,
          );
        }
      } catch {
        return c.html(
          renderErrorPage(
            "Resource URL is invalid",
            "Check the ERPipe endpoint configured in your MCP client and try again.",
          ),
          400,
        );
      }
    }

    const client = await c.env.OAUTH_PROVIDER.lookupClient(oauthReq.clientId);
    const oauthState = crypto.randomUUID();
    await c.env.OAUTH_KV.put(`selfhost-consent:${oauthState}`, JSON.stringify({ request: oauthReq, expiresAt: Date.now() + 600_000 }), { expirationTtl: 600 });
    const secure = new URL(c.req.url).protocol === "https:" ? "; Secure" : "";
    c.header("Set-Cookie", `erpipe_consent=${oauthState}; Path=/authorize; HttpOnly; SameSite=Strict; Max-Age=600${secure}`);
    return c.html(renderAuthorizePage({ slug, oauthState, request: oauthReq, client }));
  });

  app.post("/authorize", async (c) => {
    const body = await c.req.parseBody();
    const email = "selfhost@local";
    const oauthState = String(body.oauth_state ?? "");

    let oauthReq: AuthRequest;
    try {
      const cookie = c.req.header("Cookie")?.match(/(?:^|;\s*)erpipe_consent=([^;]+)/)?.[1];
      if (!oauthState || cookie !== oauthState) throw new Error("invalid browser binding");
      const raw = await c.env.OAUTH_KV.get(`selfhost-consent:${oauthState}`);
      if (!raw) throw new Error("missing authorization request");
      const saved = JSON.parse(raw) as { request: AuthRequest; expiresAt: number };
      if (!Number.isFinite(saved.expiresAt) || saved.expiresAt <= Date.now()) throw new Error("expired authorization request");
      oauthReq = saved.request;
      await c.env.OAUTH_KV.delete(`selfhost-consent:${oauthState}`);
      const secure = new URL(c.req.url).protocol === "https:" ? "; Secure" : "";
      c.header("Set-Cookie", `erpipe_consent=; Path=/authorize; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
    } catch {
      return c.html(
        renderErrorPage(
          "Authorization session expired",
          "Start the connection again from your MCP client to create a new request.",
        ),
        400,
      );
    }

    if (!oauthReq.resource) {
      const origin = new URL(c.req.url).origin;
      oauthReq.resource = `${origin}${mcpPath(slug)}`;
    }

    try {
      const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
        request: oauthReq,
        userId: email,
        metadata: { email, slug },
        scope: oauthReq.scope ?? [],
        props: {
          userId: email,
          email,
          slug,
          connectionId: `selfhost_${slug}`,
          ownerAuthVersion: 1,
        },
      });
      return c.redirect(redirectTo, 302);
    } catch {
      return c.html(
        renderErrorPage(
          "Connection could not be authorized",
          "Return to your MCP client and start the connection again. If the issue continues, verify this Worker's OAuth configuration.",
        ),
        500,
      );
    }
  });

  return app;
}
