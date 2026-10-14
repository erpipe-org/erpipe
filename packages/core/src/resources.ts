import { assertDomainList } from "./domain.js";
import { binaryBase64 } from "./binary.js";
import { FieldPolicy } from "./field-policy.js";
import { type ModelAllowlist, modelOpDenied } from "./model-allowlist.js";
import {
  assertDomainAndOrderAllowed,
  fieldsGet,
  filterFieldsMetadata,
  validateModelName,
} from "./tools/helpers.js";
import { isSensitiveFieldName, selectSmartFields } from "./smart-fields.js";
import type { OdooTransport } from "./transport/types.js";

export const CLOUD_V1_RESOURCES = [
  {
    name: "odoo_models",
    uri: "odoo://models",
    template: false,
    description: "List all available models in the Odoo system",
  },
  {
    name: "odoo_model",
    uri: "odoo://model/{model_name}",
    template: true,
    description: "Get detailed model information including fields",
  },
  {
    name: "odoo_record",
    uri: "odoo://record/{model_name}/{record_id}",
    template: true,
    description: "Get one Odoo record by model and ID",
  },
  {
    name: "odoo_record_field",
    uri: "odoo://record/{model_name}/{record_id}/{field_name}",
    template: true,
    description: "Read one binary field on an Odoo record (bounded; not inlined when over the size cap)",
  },
  {
    name: "odoo_search",
    uri: "odoo://search/{model_name}/{domain}",
    template: true,
    description: "Search Odoo records with a JSON-encoded domain",
  },
] as const;

export type OdooResourceContext = {
  transport: OdooTransport | null;
  fieldPolicy?: FieldPolicy;
  modelAllowlist?: ModelAllowlist;
  instance?: string;
  maxBinaryBytes?: number;
};

const FIELD_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_BINARY_BYTES = 2 * 1024 * 1024;

function asRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (row): row is Record<string, unknown> =>
          typeof row === "object" && row !== null && !Array.isArray(row),
      )
    : [];
}

function pathParts(uri: URL): string[] {
  return uri.pathname
    .split("/")
    .filter(Boolean)
    .map((part) => decodeURIComponent(part));
}

export function parseRecordFieldPath(
  parts: string[],
): { model: string; recordId: number; field: string } | null {
  if (parts.length !== 3) return null;
  const model = parts[0] ?? "";
  const recordId = Number(parts[1]);
  const field = parts[2] ?? "";
  if (!FIELD_NAME_RE.test(field)) return null;
  if (!Number.isInteger(recordId) || recordId < 1) return null;
  try {
    validateModelName(model);
  } catch {
    return null;
  }
  return { model, recordId, field };
}

/** Approximate decoded size of a base64 payload (padding ignored). */
export function estimatedBase64Bytes(value: string): number {
  const padded = value.replace(/\s+/g, "");
  const padding = padded.endsWith("==") ? 2 : padded.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((padded.length * 3) / 4) - padding);
}

/** Parse Odoo `context: { bin_size: true }` size probe result if present. */
export function parseBinSizeProbe(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as { size?: unknown; content?: unknown; data?: unknown };
    if (
      typeof obj.size === "number" &&
      Number.isFinite(obj.size) &&
      obj.content === undefined &&
      obj.data === undefined
    ) {
      return Math.floor(obj.size);
    }
  }
  if (typeof value === "string") {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(b|bytes?|kb|kib|mb|mib|gb|gib)\s*$/i.exec(value);
    if (m) {
      const n = Number.parseFloat(m[1]!);
      const unit = m[2]!.toLowerCase();
      const mult =
        unit === "gb" || unit === "gib"
          ? 1024 * 1024 * 1024
          : unit === "mb" || unit === "mib"
            ? 1024 * 1024
            : unit === "kb" || unit === "kib"
              ? 1024
              : 1;
      return Math.round(n * mult);
    }
  }
  return null;
}

async function modelsPayload(
  transport: OdooTransport,
  allowlist?: ModelAllowlist,
): Promise<Record<string, unknown>> {
  try {
    const rawIds = await transport.executeKw("ir.model", "search", [[]], {});
    const ids = Array.isArray(rawIds)
      ? rawIds.filter((id): id is number => Number.isInteger(id))
      : [];
    if (!ids.length) {
      return { model_names: [], models_details: {}, error: "No models found" };
    }
    const rows = asRecords(
      await transport.executeKw("ir.model", "read", [ids, ["model", "name"]], {}),
    );
    let modelNames = rows
      .map((row) => row.model)
      .filter((model): model is string => typeof model === "string")
      .sort();
    let modelsDetails = Object.fromEntries(
      rows
        .filter((row) => typeof row.model === "string")
        .map((row) => [row.model as string, { name: row.name ?? "" }]),
    );
    if (allowlist && !allowlist.isOpen()) {
      const listed = new Set(allowlist.listedModels());
      modelNames = modelNames.filter((model) => listed.has(model));
      modelsDetails = Object.fromEntries(
        Object.entries(modelsDetails).filter(([model]) => listed.has(model)),
      );
    }
    return { model_names: modelNames, models_details: modelsDetails };
  } catch (error) {
    return {
      model_names: [],
      models_details: {},
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function readBinaryField(
  transport: OdooTransport,
  opts: {
    instance: string;
    model: string;
    recordId: number;
    field: string;
    fieldPolicy: FieldPolicy;
    maxBytes: number;
  },
): Promise<Record<string, unknown>> {
  if (isSensitiveFieldName(opts.field)) {
    return { error: `field policy denies read of sensitive field ${opts.field}` };
  }
  const [, redacted] = opts.fieldPolicy.filterFields(opts.instance, opts.model, [opts.field]);
  if (redacted.length) {
    return { error: `field policy denies read of ${opts.field}` };
  }
  const meta = await fieldsGet(transport, opts.model);
  const field =
    opts.model === "ir.attachment" &&
    opts.field === "datas" &&
    (await transport.serverVersion()).major >= 20
      ? "raw"
      : opts.field;
  const fieldMeta = Object.hasOwn(meta, field) ? meta[field] : undefined;
  const fieldType =
    fieldMeta && typeof fieldMeta === "object"
      ? String((fieldMeta as { type?: unknown }).type ?? "")
      : "";
  if (fieldType !== "binary") {
    return { error: `field ${opts.field} is not binary` };
  }
  // Probe size first with context.bin_size = true so real Odoo servers do not
  // serialize multi-MB base64 blobs when over maxBytes.
  const probeRows = asRecords(
    await transport.executeKw(opts.model, "read", [[opts.recordId], [field]], {
      context: { bin_size: true },
    }),
  );
  if (!probeRows.length) {
    return { error: `Record not found: ${opts.model} ID ${opts.recordId}` };
  }
  let value = probeRows[0]![field];
  if (value == null || value === false) {
    return {
      model: opts.model,
      id: opts.recordId,
      field: opts.field,
      value: null,
      datas_included: false,
    };
  }
  const probedBytes = parseBinSizeProbe(value);
  if (probedBytes !== null) {
    if (probedBytes > opts.maxBytes) {
      return {
        model: opts.model,
        id: opts.recordId,
        field: opts.field,
        omitted: true,
        reason: "size_cap",
        estimated_bytes: probedBytes,
        max_bytes: opts.maxBytes,
        datas_included: false,
      };
    }
    const fullRows = asRecords(
      await transport.executeKw(opts.model, "read", [[opts.recordId], [field]], {}),
    );
    if (!fullRows.length) {
      return { error: `Record not found: ${opts.model} ID ${opts.recordId}` };
    }
    value = fullRows[0]![field];
  }
  const raw = binaryBase64(value);
  if (value == null || value === false) {
    return {
      model: opts.model,
      id: opts.recordId,
      field: opts.field,
      value: null,
      datas_included: false,
    };
  }
  if (typeof raw !== "string") {
    return { error: `binary field ${opts.field} returned a non-string value` };
  }
  const estimated = estimatedBase64Bytes(raw);
  if (estimated > opts.maxBytes) {
    return {
      model: opts.model,
      id: opts.recordId,
      field: opts.field,
      omitted: true,
      reason: "size_cap",
      estimated_bytes: estimated,
      max_bytes: opts.maxBytes,
      datas_included: false,
    };
  }
  return {
    model: opts.model,
    id: opts.recordId,
    field: opts.field,
    datas: raw,
    estimated_bytes: estimated,
    datas_included: true,
  };
}

async function resourceFields(transport: OdooTransport, model: string, policy: FieldPolicy, instance: string): Promise<string[]> {
  const fields = selectSmartFields(await fieldsGet(transport, model));
  return policy.filterFields(instance, model, fields)[0];
}

/** Read a D14 odoo:// resource (plus optional binary field segment). */
export async function readCloudV1Resource(uri: URL, context: OdooResourceContext): Promise<string> {
  const transport = context.transport;
  if (!transport) {
    return JSON.stringify({ error: "Odoo connection is not configured" }, null, 2);
  }
  const parts = pathParts(uri);
  const instance = context.instance ?? "default";
  const fieldPolicy = context.fieldPolicy ?? new FieldPolicy();
  const maxBinaryBytes = Math.max(1, context.maxBinaryBytes ?? DEFAULT_BINARY_BYTES);

  if (uri.hostname === "models" && parts.length === 0) {
    return JSON.stringify(await modelsPayload(transport, context.modelAllowlist), null, 2);
  }

  try {
    const model = parts[0] ?? "";
    validateModelName(model);
    const denied = modelOpDenied(context.modelAllowlist, model, "read");
    if (denied) return JSON.stringify(denied, null, 2);

    if (uri.hostname === "model" && parts.length === 1) {
      const rows = asRecords(
        await transport.executeKw("ir.model", "search_read", [[["model", "=", model]]], {
          fields: ["name", "model"],
        }),
      );
      const info = rows[0] ?? { error: `Model ${model} not found` };
      const rawFields = await fieldsGet(transport, model);
      const filteredFields = Object.fromEntries(
        Object.entries(filterFieldsMetadata(rawFields, fieldPolicy, instance, model)).filter(
          ([k]) => !isSensitiveFieldName(k),
        ),
      );
      return JSON.stringify({ ...info, fields: filteredFields }, null, 2);
    }

    if (uri.hostname === "record" && parts.length === 3) {
      const parsed = parseRecordFieldPath(parts);
      if (!parsed) throw new Error("invalid record field resource URI");
      return JSON.stringify(
        await readBinaryField(transport, {
          instance,
          model: parsed.model,
          recordId: parsed.recordId,
          field: parsed.field,
          fieldPolicy,
          maxBytes: maxBinaryBytes,
        }),
        null,
        2,
      );
    }

    if (uri.hostname === "record" && parts.length === 2) {
      const recordId = Number(parts[1]);
      if (!Number.isInteger(recordId) || recordId < 1) {
        throw new Error("record_id must be greater than 0");
      }
      const fields = await resourceFields(transport, model, fieldPolicy, instance);
      const rows = asRecords(await transport.executeKw(model, "read", [[recordId]], { fields }));
      if (!rows.length) {
        return JSON.stringify({ error: `Record not found: ${model} ID ${parts[1]}` }, null, 2);
      }
      const [record, redacted] = fieldPolicy.redactRecord(instance, model, rows[0]!);
      if (redacted.length) record._redacted_fields = redacted;
      return JSON.stringify(record, null, 2);
    }

    if (uri.hostname === "search" && parts.length >= 2) {
      const domain = JSON.parse(parts.slice(1).join("/")) as unknown;
      assertDomainList(domain);
      assertDomainAndOrderAllowed(
        model,
        domain as unknown[],
        null,
        fieldPolicy,
        instance,
        context.modelAllowlist,
      );
      const rows = asRecords(
        await transport.executeKw(model, "search_read", [domain], { limit: 10, fields: await resourceFields(transport, model, fieldPolicy, instance) }),
      );
      const [records, redacted] = fieldPolicy.redactRecords(instance, model, rows);
      return JSON.stringify(
        redacted.length ? { results: records, _redacted_fields: redacted } : records,
        null,
        2,
      );
    }

    throw new Error(`Unsupported Odoo resource URI: ${uri.href}`);
  } catch (error) {
    return JSON.stringify(
      { error: error instanceof Error ? error.message : String(error) },
      null,
      2,
    );
  }
}
