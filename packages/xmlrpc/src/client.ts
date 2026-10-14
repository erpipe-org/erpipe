import { parseMethodResponse, XmlRpcFault } from "./parse.js";
import { methodCall } from "./serialize.js";
import {
  type CloudflareAccessConfig,
  type CloudflareAccessHeaders,
  cloudflareAccessHeaders,
  CLOUDFLARE_ACCESS_HINT,
  summarizeOdooRedirectLocation,
  normalizeCloudflareAccess,
  redactCloudflareAccessText,
} from "./cloudflare-access.js";

export const XMLRPC_DEFAULT_MAX_RESPONSE_BYTES = 24 * 1024 * 1024;

export type XmlRpcClientOptions = {
  baseUrl: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  cfAccess?: CloudflareAccessConfig;
};

function normalizeXmlRpcBaseUrl(raw: string): string {
  const u = new URL(raw);
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("baseUrl must be http(s)");
  }
  if (u.username || u.password) {
    throw new Error("baseUrl must not include userinfo");
  }
  const cleanPath = u.pathname.replace(/\/+$/, "");
  return `${u.origin}${cleanPath === "/" ? "" : cleanPath}`;
}

async function readBodyCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const cl = res.headers.get("content-length");
  if (cl && Number(cl) > maxBytes) {
    await res.body?.cancel();
    throw new Error(`XML-RPC response Content-Length ${cl} exceeds cap ${maxBytes}`);
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error(`XML-RPC response exceeded ${maxBytes} bytes`);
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
  const text = await res.text();
  const encoded = new TextEncoder().encode(text);
  if (encoded.byteLength > maxBytes) {
    throw new Error(`XML-RPC response exceeded ${maxBytes} bytes`);
  }
  return encoded;
}

export class XmlRpcClient {
  private readonly origin: string;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly accessHeaders: CloudflareAccessHeaders;
  private readonly cfAccess?: CloudflareAccessConfig;

  constructor(opts: XmlRpcClientOptions) {
    this.origin = normalizeXmlRpcBaseUrl(opts.baseUrl);
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxResponseBytes = opts.maxResponseBytes ?? XMLRPC_DEFAULT_MAX_RESPONSE_BYTES;
    this.cfAccess = normalizeCloudflareAccess(opts.cfAccess);
    this.accessHeaders = cloudflareAccessHeaders(this.cfAccess);
  }

  async call(path: string, method: string, params: unknown[]): Promise<unknown> {
    const url = `${this.origin}${path.startsWith("/") ? path : `/${path}`}`;
    const body = methodCall(method, params);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "text/xml",
          Accept: "text/xml",
          ...this.accessHeaders,
        },
        body,
        signal: controller.signal,
        redirect: "manual",
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        const destination = summarizeOdooRedirectLocation(res.headers.get("location"), url);
        throw new Error(
          `XML-RPC HTTP ${res.status} redirect${destination} (redirects are not followed). ${CLOUDFLARE_ACCESS_HINT}`,
        );
      }
      const buf = await readBodyCapped(res, this.maxResponseBytes);
      const text = new TextDecoder().decode(buf);
      if (!res.ok) {
        throw new Error(`XML-RPC HTTP ${res.status}: ${redactCloudflareAccessText(text, this.cfAccess).slice(0, 300)}`);
      }
      return parseMethodResponse(text);
    } catch (e) {
      if (e instanceof XmlRpcFault) {
        if (!this.cfAccess) throw e;
        throw new XmlRpcFault(
          typeof e.faultCode === "string" ? redactCloudflareAccessText(e.faultCode, this.cfAccess) : e.faultCode,
          redactCloudflareAccessText(e.message, this.cfAccess),
        );
      }
      if (e instanceof Error && e.name === "AbortError") {
        throw new Error(`XML-RPC timeout after ${this.timeoutMs}ms`);
      }
      if (this.cfAccess) {
        throw new Error(redactCloudflareAccessText(e instanceof Error ? e.message : "XML-RPC request failed", this.cfAccess));
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}
