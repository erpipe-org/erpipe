import {
  normalizeCloudflareAccess as normalizePair,
  type CloudflareAccessConfig,
} from "@erpipe/odoo-xmlrpc";
import { OdooError } from "../errors.js";

export type { CloudflareAccessConfig } from "@erpipe/odoo-xmlrpc";

/** Core errors retain the transport contract; validation messages never contain inputs. */
export function normalizeCloudflareAccess(input: unknown): CloudflareAccessConfig | undefined {
  try {
    return normalizePair(input);
  } catch {
    throw new OdooError(
      "TRANSPORT_ERROR",
      "Cloudflare Access requires both a Client ID and Client Secret, each 1–512 visible ASCII characters without whitespace or control characters.",
    );
  }
}
