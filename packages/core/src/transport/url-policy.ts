/** SSRF-ish checks for stored Odoo base URL (insert-time + fetch-time). */

export function normalizeOdooOrigin(raw: string): string {
  const u = new URL(raw);
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("odoo_url must be http(s)");
  }
  // Production cloud requires https; self-host may use http for local Odoo
  if (u.username || u.password) {
    throw new Error("odoo_url must not include userinfo");
  }
  // Strip path/query — origin only
  return u.origin;
}

/** True for IPv4 dotted-quad hostnames. */
function isIPv4Literal(host: string): boolean {
  return /^\d+\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * True for IPv6 hostnames as returned by URL.hostname
 * (often without brackets, e.g. "::1" or "fe80::1").
 */
function isIPv6Literal(host: string): boolean {
  if (host.startsWith("[") && host.endsWith("]")) {
    return host.includes(":");
  }
  // Unbracketed IPv6 always contains ":" and is not a hostname with port
  // (URL.hostname never includes port).
  return host.includes(":");
}

function ipv4FromHextets(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/** Eight hextets. A dotted IPv4 tail is the last two. Returns null if the literal is not 8 words. */
function expandIPv6(host: string): number[] | null {
  let h = host;
  const dotted = h.match(/^(.*):(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const octets = [dotted[2], dotted[3], dotted[4], dotted[5]].map(Number);
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    h = `${dotted[1]}:${hi}:${lo}`;
  }
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const words: number[] = [];
    for (const part of side.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      words.push(Number.parseInt(part, 16));
    }
    return words;
  };
  const left = parseSide(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b, c] = parts as [number, number, number, number];
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local / cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 (IETF protocol assignments)
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 (TEST-NET-1)
    (a === 192 && b === 168) || // 192.168.0.0/16
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 (benchmarking)
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 (TEST-NET-2)
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 (TEST-NET-3)
    a >= 224 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  );
}

/**
 * Block private / link-local / loopback / unique-local / transition IPv6.
 * Local loopback (::1) is allowed separately for self-host (same as 127.0.0.1).
 */
function isBlockedIPv6(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") {
    return false; // loopback handled via allowLoopback in assertSafeOdooUrl
  }
  // Unspecified
  if (h === "::" || h === "0:0:0:0:0:0:0:0") {
    return true;
  }
  const words = expandIPv6(h);
  if (!words) {
    return true;
  }
  const [w0, w1, w2, w3, w4, w5, w6, w7] = words as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // Loopback ::1
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0 && w7 === 1) {
    return false;
  }
  // IPv4-compatible IPv6 ::/96 (including ::, ::a.b.c.d)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return true;
  }
  // IPv4-mapped ::ffff:0:0/96
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
    if (isPrivateIPv4(ipv4FromHextets(w6, w7))) return true;
  }
  // IPv4-translated ::ffff:0:0:0/96 and NAT64 well-known 64:ff9b::/96
  const translated =
    w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xffff && w5 === 0;
  const nat64 =
    w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0;
  if ((translated || nat64) && isPrivateIPv4(ipv4FromHextets(w6, w7))) {
    return true;
  }
  // NAT64 local-use 64:ff9b:1::/48 (RFC 8215)
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0x0001) {
    return true;
  }
  // Discard-only 100::/64 (RFC 6666)
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) {
    return true;
  }
  // Teredo 2001:0000::/32 (RFC 4380)
  if (w0 === 0x2001 && w1 === 0x0000) {
    return true;
  }
  // Documentation 2001:db8::/32 (RFC 3849)
  if (w0 === 0x2001 && w1 === 0x0db8) {
    return true;
  }
  // 6to4 2002::/16 (RFC 3056 / RFC 7526)
  if (w0 === 0x2002) {
    return true;
  }
  // Unique local fc00::/7 (fc.. / fd..)
  if ((w0 & 0xfe00) === 0xfc00) {
    return true;
  }
  // Link-local fe80::/10
  if ((w0 & 0xffc0) === 0xfe80) {
    return true;
  }
  // Site-local deprecated fec0::/10
  if ((w0 & 0xffc0) === 0xfec0) {
    return true;
  }
  // Multicast ff00::/8
  if ((w0 & 0xff00) === 0xff00) {
    return true;
  }
  return false;
}

export function assertSafeOdooUrl(
  origin: string,
  { allowHttp = true, allowLoopback = true }: { allowHttp?: boolean; allowLoopback?: boolean } = {},
): void {
  const u = new URL(origin);
  if (u.protocol === "http:" && !allowHttp) {
    throw new Error("odoo_url must be https");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("odoo_url must be http(s)");
  }
  if (u.username || u.password) {
    throw new Error("odoo_url must not include userinfo");
  }
  const host = u.hostname.toLowerCase();
  const isLoopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1" ||
    host === "[0:0:0:0:0:0:0:1]" ||
    host === "0:0:0:0:0:0:0:1";
  if (isLoopback) {
    if (!allowLoopback) {
      throw new Error("odoo_url must not target loopback addresses");
    }
    return;
  }
  if (isIPv4Literal(host)) {
    if (isPrivateIPv4(host)) {
      throw new Error("odoo_url must not target private/link-local IPs");
    }
    return;
  }
  if (isIPv6Literal(host)) {
    if (isBlockedIPv6(host)) {
      throw new Error("odoo_url must not target private/link-local IPs");
    }
    // Public IPv6 literals are allowed for self-host (cloud routing blocks all IP literals)
  }
}
