/** Dedicated machine credential; never accept an arbitrary outbound header map. */
export type CloudflareAccessConfig = Readonly<{
  clientId: string;
  clientSecret: string;
}>;

export type CloudflareAccessHeaders = {
  "CF-Access-Client-Id"?: string;
  "CF-Access-Client-Secret"?: string;
};

export const CLOUDFLARE_ACCESS_VALUE_MAX_LENGTH = 512;

const INVALID_PAIR =
  "Cloudflare Access requires both a Client ID and Client Secret, each 1–512 visible ASCII characters without whitespace or control characters.";

/** Validate runtime input too: TypeScript types do not protect JS/env/API callers. */
export function normalizeCloudflareAccess(input: unknown): CloudflareAccessConfig | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(INVALID_PAIR);
  const { clientId, clientSecret } = input as Record<string, unknown>;
  function value(raw: unknown): string {
    // Reject raw controls before trim: pasted line breaks must never become headers.
    if (typeof raw !== "string" || /[^\x20-\x7e]/.test(raw)) throw new Error(INVALID_PAIR);
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > CLOUDFLARE_ACCESS_VALUE_MAX_LENGTH || /[^\x21-\x7e]/.test(trimmed)) {
      throw new Error(INVALID_PAIR);
    }
    return trimmed;
  }
  // Both old hexadecimal and new cfast_ secrets are supported; Cloudflare authenticates them.
  return Object.freeze({ clientId: value(clientId), clientSecret: value(clientSecret) });
}

export function cloudflareAccessHeaders(input: unknown): CloudflareAccessHeaders {
  const pair = normalizeCloudflareAccess(input);
  return pair
    ? { "CF-Access-Client-Id": pair.clientId, "CF-Access-Client-Secret": pair.clientSecret }
    : {};
}

/** Access redirects may carry credentials even in the path. Return only a static hint. */
export function summarizeOdooRedirectLocation(location: string | null, baseUrl?: string): string {
  if (!location) return "";
  try {
    const url = new URL(location, baseUrl || "https://invalid.invalid");
    const host = url.hostname.toLowerCase();
    if (
      host === "cloudflareaccess.com" ||
      host.endsWith(".cloudflareaccess.com") ||
      url.pathname.includes("/cdn-cgi/access/")
    ) return " to Cloudflare Access login";
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    // Hostnames can also reflect credentials (and URL parsing lowercases them).
    // Keep only known login paths; never echo an upstream-controlled origin.
    const path = ["/", "/web", "/web/login"].includes(url.pathname) ? url.pathname : "";
    return path ? ` to ${path}` : " to another page";
  } catch {
    return "";
  }
}

export const CLOUDFLARE_ACCESS_HINT =
  "Add or replace the Cloudflare Access service token on this connection and include it in a Service Auth policy for the Odoo hostname.";

/** Never reflect configured header values in upstream/parser diagnostics. */
export function redactCloudflareAccessText(text: string, pair?: CloudflareAccessConfig): string {
  if (!pair) return text;
  const variants = new Set<string>();
  for (const value of [pair.clientId, pair.clientSecret]) {
    variants.add(value);
    variants.add(encodeURIComponent(value));
    variants.add(JSON.stringify(value).slice(1, -1));
    variants.add(value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;"));
  }
  for (const value of [...variants].sort((a, b) => b.length - a.length)) {
    text = text.split(value).join("[redacted]");
  }
  return text;
}
