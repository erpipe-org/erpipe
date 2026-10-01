/** Odoo <=19 returns base64 strings; Odoo 20 BinaryValue reads carry content. */
export function binaryBase64(value: unknown): string | null {
  const content = typeof value === "string" ? value
    : value && typeof value === "object" && "content" in value ? value.content : null;
  return typeof content === "string" && content.length > 0 ? content : null;
}
