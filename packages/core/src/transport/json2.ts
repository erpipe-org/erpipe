import { OdooError } from "../errors.js";
import { cloudflareAccessHeaders, CLOUDFLARE_ACCESS_HINT, summarizeOdooRedirectLocation, redactCloudflareAccessText } from "@erpipe/odoo-xmlrpc";
import { validateMethodName, validateModelName } from "../tools/helpers.js";
import { type CloudflareAccessConfig, normalizeCloudflareAccess } from "./cloudflare-access.js";
import { json2PositionalArgNames } from "./json2-map.js";
import type { OdooTransport, OdooVersion } from "./types.js";
import { assertSafeOdooUrl, normalizeOdooOrigin } from "./url-policy.js";

export type Json2Config = {
  url: string;
  db: string;
  apiKey: string;
  locale?: string;
  json2DbHeader?: boolean;
  timeoutMs?: number;
  maxResponseBytes?: number;
  allowHttp?: boolean;
  allowLoopback?: boolean;
  cfAccess?: CloudflareAccessConfig;
};

const DEFAULT_TIMEOUT = 30_000;
/** HTTP body cap; must fit ABS_MAX_ATTACHMENT_BYTES as JSON + base64 (~15 MiB → ~20 MiB). */
export const JSON2_DEFAULT_MAX_RESPONSE_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_BYTES = JSON2_DEFAULT_MAX_RESPONSE_BYTES;

function redactSecret(text: string, secret?: string): string {
  if (!secret || !text) return text;
  const variants = new Set<string>([
    secret,
    encodeURIComponent(secret),
    JSON.stringify(secret).slice(1, -1),
  ]);
  let out = text;
  for (const v of [...variants].filter(Boolean).sort((a, b) => b.length - a.length)) {
    out = out.split(v).join("[redacted]");
  }
  return out;
}

function redactTransportText(
  text: string,
  cfAccess?: CloudflareAccessConfig,
  apiKey?: string,
): string {
  return redactSecret(redactCloudflareAccessText(text, cfAccess), apiKey);
}

/** Origin+path only — Access login URLs carry tokens in the query. */
export function summarizeJson2RedirectLocation(
  location: string | null,
  baseUrl?: string,
): string {
  return summarizeOdooRedirectLocation(location, baseUrl);
}

export function json2HttpFailure(
  url: string,
  status: number,
  location: string | null,
  bodyText: string,
  cfAccess?: CloudflareAccessConfig,
  apiKey?: string,
): OdooError {
  bodyText = redactTransportText(bodyText, cfAccess, apiKey);
  url = redactTransportText(url, cfAccess, apiKey);
  if (status === 401 || status === 403) {
    return new OdooError(
      "AUTH_FAILED",
      `JSON-2 ${url} failed HTTP ${status}: ${bodyText.slice(0, 500)}`,
    );
  }
  if (status >= 300 && status < 400) {
    const dest = redactTransportText(summarizeJson2RedirectLocation(location, url), cfAccess, apiKey);
    return new OdooError(
      "TRANSPORT_ERROR",
      `JSON-2 ${url} HTTP ${status} redirect${dest} (redirects are not followed). Check the Odoo URL. ${CLOUDFLARE_ACCESS_HINT}`,
    );
  }
  return new OdooError(
    "TRANSPORT_ERROR",
    `JSON-2 ${url} failed HTTP ${status}: ${bodyText.slice(0, 500)}`,
  );
}

export function buildJson2Payload(
  method: string,
  args: unknown[],
  kwargs: Record<string, unknown> = {},
  major = 19,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...kwargs };
  if (!args.length) return payload;

  const argNames = json2PositionalArgNames(method, major);
  if (!argNames) {
    throw new OdooError(
      "TRANSPORT_ERROR",
      `JSON-2 requires keyword args for method ${method}; positional only mapped for common ORM methods.`,
      `Call ${method} with keyword args (kwargs={...}) instead of positional args.`,
    );
  }
  if (args.length > argNames.length) {
    throw new OdooError(
      "TRANSPORT_ERROR",
      `Too many positional args for ${method}: max ${argNames.length}, got ${args.length}.`,
    );
  }
  for (let i = 0; i < args.length; i++) {
    const name = argNames[i]!;
    if (Object.hasOwn(payload, name)) {
      throw new OdooError(
        "TRANSPORT_ERROR",
        `Argument ${name} passed both positionally and as keyword for ${method}.`,
      );
    }
    payload[name] = args[i];
  }
  return payload;
}

export class Json2Transport implements OdooTransport {
  readonly kind = "json2" as const;
  private readonly origin: string;
  private readonly db: string;
  private readonly apiKey: string;
  private readonly locale?: string;
  private readonly json2DbHeader: boolean;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly cfAccess?: CloudflareAccessConfig;
  private versionCache: OdooVersion | null = null;

  constructor(config: Json2Config) {
    this.origin = normalizeOdooOrigin(config.url);
    assertSafeOdooUrl(this.origin, {
      allowHttp: config.allowHttp ?? true,
      allowLoopback: config.allowLoopback ?? true,
    });
    this.db = config.db;
    this.apiKey = config.apiKey;
    this.locale = config.locale;
    this.json2DbHeader = config.json2DbHeader ?? true;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT;
    this.maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_BYTES;
    this.cfAccess = normalizeCloudflareAccess(config.cfAccess);
  }

  async connect(): Promise<void> {
    await this.executeKw("res.users", "context_get", []);
  }

  async serverVersion(): Promise<OdooVersion> {
    if (this.versionCache) return this.versionCache;
    // This public Odoo web route uses JSON-RPC even when ORM calls use JSON-2.
    // Do not turn a failed probe into a fabricated Odoo 19 version.
    const response = await this.fetchJson(`${this.origin}/web/webclient/version_info`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cloudflareAccessHeaders(this.cfAccess) },
      body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: {}, id: 1 }),
    });
    const result = response && typeof response === "object" && "result" in response
      ? (response as { result: unknown }).result : null;
    const raw = result && typeof result === "object" && "server_version" in result
      ? (result as { server_version: unknown }).server_version : null;
    if (typeof raw !== "string" || !parseVersion(raw).major) {
      throw new OdooError("TRANSPORT_ERROR", "Odoo returned an invalid version response.");
    }
    this.versionCache = parseVersion(raw);
    return this.versionCache;
  }

  async executeKw(
    model: string,
    method: string,
    args: unknown[],
    kwargs: Record<string, unknown> = {},
  ): Promise<unknown> {
    validateModelName(model);
    validateMethodName(method);
    let merged = { ...kwargs };
    if (this.locale) {
      const ctx =
        typeof merged.context === "object" && merged.context !== null
          ? { ...(merged.context as Record<string, unknown>) }
          : {};
      if (ctx.lang === undefined) {
        ctx.lang = this.locale;
        merged = { ...merged, context: ctx };
      }
    }
    const major = method === "read_group" && args.length ? (await this.serverVersion()).major : 19;
    const payload = buildJson2Payload(method, args, merged, major);
    const endpoint = `${this.origin}/json/2/${model}/${method}`;
    return this.fetchJson(endpoint, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify(payload),
    });
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...cloudflareAccessHeaders(this.cfAccess),
    };
    if (this.json2DbHeader && this.db) {
      headers["X-Odoo-Database"] = this.db;
    }
    return headers;
  }

  private async fetchJson(url: string, init: RequestInit): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        ...init,
        signal: controller.signal,
        redirect: "manual",
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        throw json2HttpFailure(url, res.status, res.headers.get("location"), "", this.cfAccess, this.apiKey);
      }
      const buf = await readBodyCapped(res, this.maxResponseBytes);
      const text = new TextDecoder().decode(buf);
      if (!res.ok) {
        throw json2HttpFailure(url, res.status, res.headers.get("location"), text, this.cfAccess, this.apiKey);
      }
      if (!text) return null;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new OdooError(
          "TRANSPORT_ERROR",
          `JSON-2 returned invalid JSON: ${redactTransportText(text, this.cfAccess, this.apiKey).slice(0, 200)}`,
        );
      }
    } catch (e) {
      if (e instanceof OdooError) {
        const redactedMsg = redactTransportText(e.message, this.cfAccess, this.apiKey);
        if (redactedMsg !== e.message) {
          throw new OdooError(e.code, redactedMsg, e.hint);
        }
        throw e;
      }
      if (e instanceof Error && e.name === "AbortError") {
        throw new OdooError("TIMEOUT", `JSON-2 request timed out after ${this.timeoutMs}ms`);
      }
      throw new OdooError(
        "CONNECTION_FAILED",
        redactTransportText(e instanceof Error ? e.message : String(e), this.cfAccess, this.apiKey),
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

function parseVersion(raw: string): OdooVersion {
  const m = raw.match(/(\d+)\.(\d+)/);
  if (!m) return { major: 0, minor: 0, raw };
  return { major: Number(m[1]), minor: Number(m[2]), raw };
}

async function readBodyCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const cl = res.headers.get("content-length");
  if (cl && Number(cl) > maxBytes) {
    await res.body?.cancel();
    throw new OdooError("LIMIT_EXCEEDED", `Response Content-Length ${cl} exceeds cap ${maxBytes}`);
  }
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new OdooError("LIMIT_EXCEEDED", `Response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
