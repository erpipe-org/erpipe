/**
 * Per-connection model operation allowlist.
 * Empty document = open (current behavior). Non-empty = listed models + listed ops only.
 */

import { validateModelName } from "./tools/helpers.js";

export type ModelOp = "read" | "create" | "write" | "unlink";

export type ModelAllowlistFlags = {
  read: boolean;
  create: boolean;
  write: boolean;
  unlink: boolean;
};

export type ModelAllowlistEntry = { model: string } & ModelAllowlistFlags;

export type ModelAllowlistDoc = {
  models?: unknown;
};

export type ModelAllowlistDenial = {
  success: false;
  code: "MODEL_ALLOWLIST_DENIED" | "MODEL_ALLOWLIST_UNAVAILABLE";
  error: string;
  model: string;
};

function asBool(value: unknown): boolean {
  return value === true;
}

export class ModelAllowlist {
  private readonly byModel: Map<string, ModelAllowlistFlags>;
  private readonly unavailableMessage: string | null;
  private readonly configured: boolean;

  constructor(
    entries: ModelAllowlistEntry[] = [],
    unavailableMessage: string | null = null,
    configured = entries.length > 0,
  ) {
    this.unavailableMessage = unavailableMessage;
    this.configured = configured;
    this.byModel = new Map();
    for (const entry of entries) {
      if (!entry.read && !entry.create && !entry.write && !entry.unlink) {
        continue;
      }
      this.byModel.set(entry.model, {
        read: entry.read,
        create: entry.create,
        write: entry.write,
        unlink: entry.unlink,
      });
    }
  }

  static open(): ModelAllowlist {
    return new ModelAllowlist([], null, false);
  }

  /** Fail closed when stored JSON cannot be parsed. Denies every model/op. */
  static unavailable(message: string): ModelAllowlist {
    return new ModelAllowlist([], message, true);
  }

  /** Parse a document. Throws on malformed input (callers must fail closed). */
  static fromDoc(doc: ModelAllowlistDoc | null | undefined): ModelAllowlist {
    if (doc == null) return ModelAllowlist.open();
    if (typeof doc !== "object" || Array.isArray(doc)) {
      throw new Error("invalid model allowlist document");
    }
    if (doc.models == null) return ModelAllowlist.open();
    if (!Array.isArray(doc.models)) {
      throw new Error("invalid model allowlist document");
    }
    const entries: ModelAllowlistEntry[] = [];
    for (const raw of doc.models) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("invalid model allowlist document");
      }
      const row = raw as Record<string, unknown>;
      const model = typeof row.model === "string" ? row.model.trim() : "";
      if (!model) continue;
      validateModelName(model);
      entries.push({
        model,
        read: asBool(row.read),
        create: asBool(row.create),
        write: asBool(row.write),
        unlink: asBool(row.unlink),
      });
    }
    return new ModelAllowlist(entries, null, true);
  }

  isOpen(): boolean {
    return this.unavailableMessage == null && !this.configured && this.byModel.size === 0;
  }

  listedModels(): string[] {
    return [...this.byModel.keys()].sort();
  }

  toDoc(): { models: ModelAllowlistEntry[] } {
    return {
      models: this.listedModels().map((model) => {
        const flags = this.byModel.get(model)!;
        return { model, ...flags };
      }),
    };
  }

  allows(model: string, op: ModelOp): boolean {
    if (this.unavailableMessage) return false;
    if (this.isOpen()) return true;
    const flags = this.byModel.get(model);
    if (!flags) return false;
    return flags[op] === true;
  }

  /** execute_method: model must be listed when the allowlist is active. */
  allowsModel(model: string): boolean {
    if (this.unavailableMessage) return false;
    if (this.isOpen()) return true;
    return this.byModel.has(model);
  }

  deny(model: string, op: ModelOp): ModelAllowlistDenial | null {
    if (this.unavailableMessage) {
      return {
        success: false,
        code: "MODEL_ALLOWLIST_UNAVAILABLE",
        error: this.unavailableMessage,
        model,
      };
    }
    if (this.allows(model, op)) return null;
    return {
      success: false,
      code: "MODEL_ALLOWLIST_DENIED",
      error: `model allowlist denies ${op} on ${model}`,
      model,
    };
  }

  denyModel(model: string): ModelAllowlistDenial | null {
    if (this.unavailableMessage) {
      return {
        success: false,
        code: "MODEL_ALLOWLIST_UNAVAILABLE",
        error: this.unavailableMessage,
        model,
      };
    }
    if (this.allowsModel(model)) return null;
    return {
      success: false,
      code: "MODEL_ALLOWLIST_DENIED",
      error: `model ${model} is not in the connection model allowlist`,
      model,
    };
  }
}

export function modelOpDenied(
  allowlist: ModelAllowlist | undefined,
  model: string,
  op: ModelOp | "method",
): ModelAllowlistDenial | null {
  if (!allowlist) return null;
  if (op === "method") return allowlist.denyModel(model);
  return allowlist.deny(model, op);
}
