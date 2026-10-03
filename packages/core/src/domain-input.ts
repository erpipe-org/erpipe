import { z } from "zod";

export const DOMAIN_INPUT_HINT =
  'Pass domain as a native JSON array, e.g. [["id","in",[101,102]]], not a JSON-encoded string. Correct the filter before retrying; do not repeat the malformed input.';

/** Shared MCP contract; strings and conditions objects remain backward compatible. */
export const domainInputSchema = z.union([
  z.array(z.unknown()).describe('Odoo domain array, e.g. [["id","in",[101,102]]]. Prefix operators "|", "&" and "!" are supported.'),
  z.string().describe("Legacy JSON-encoded domain; prefer a native JSON array."),
  z.object({
    conditions: z.array(z.object({
      field: z.string(),
      operator: z.string(),
      value: z.unknown(),
    })),
  }),
  z.null(),
]).optional().describe(DOMAIN_INPUT_HINT);
