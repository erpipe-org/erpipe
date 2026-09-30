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

export type XmlRpcClientOptions = {
  baseUrl: string;
  timeoutMs?: number;
  cfAccess?: CloudflareAccessConfig;
};

export class XmlRpcClient {
  private readonly origin: string;
  private readonly timeoutMs: number;
  private readonly accessHeaders: CloudflareAccessHeaders;
  private readonly cfAccess?: CloudflareAccessConfig;

  constructor(opts: XmlRpcClientOptions) {
    this.origin = opts.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 30_000;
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
      const text = await res.text();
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
