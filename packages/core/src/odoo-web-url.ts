/**
 * Best-effort Odoo 17+ web client URLs for write confirmation.
 * Never throw — callers must not fail an already-executed write.
 */

import type { OdooTransport } from "./transport/types.js";

export function joinOdooWebRecordUrl(
  baseUrl: unknown,
  model: string,
  id: number,
): string | null {
  if (typeof baseUrl !== "string") return null;
  const trimmed = baseUrl.trim();
  if (!trimmed) return null;
  if (!Number.isInteger(id) || id < 1) return null;
  if (!/^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(model)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return `${url.origin}/odoo/${model}/${id}`;
  } catch {
    return null;
  }
}

export async function fetchWebBaseUrl(transport: OdooTransport): Promise<string | null> {
  try {
    const method = (await transport.serverVersion()).major >= 20 ? "get_str" : "get_param";
    const raw =
      transport.kind === "json2"
        ? await transport.executeKw("ir.config_parameter", method, [], {
            key: "web.base.url",
          })
        : await transport.executeKw("ir.config_parameter", method, ["web.base.url"]);
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function recordIdsFromWriteResult(
  operation: string,
  recordIds: number[] | null | undefined,
  result: unknown,
): number[] {
  if (operation === "unlink") return [];
  if (operation === "write") {
    return (recordIds ?? []).filter((id) => Number.isInteger(id) && id > 0);
  }
  if (operation !== "create") return [];
  if (typeof result === "number" && Number.isInteger(result) && result > 0) return [result];
  if (Array.isArray(result)) {
    return result.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0);
  }
  return [];
}

export function odooWebRecordUrls(
  baseUrl: string | null | undefined,
  model: string,
  ids: number[],
): string[] {
  if (!baseUrl) return [];
  const urls: string[] = [];
  for (const id of ids) {
    const url = joinOdooWebRecordUrl(baseUrl, model, id);
    if (url) urls.push(url);
  }
  return urls;
}

/** Best-effort; never throws. Call after the write has already succeeded. */
export async function attachOdooWebUrls(
  transport: OdooTransport,
  payload: Record<string, unknown>,
  operation: string,
  model: string,
  recordIds: number[] | null | undefined,
  result: unknown,
): Promise<void> {
  try {
    const ids = recordIdsFromWriteResult(operation, recordIds, result);
    if (!ids.length) return;
    const base = await fetchWebBaseUrl(transport);
    const webUrls = odooWebRecordUrls(base, model, ids);
    if (webUrls.length) payload.web_urls = webUrls;
  } catch {
    // Write already succeeded — omit URLs rather than failing confirmation.
  }
}
