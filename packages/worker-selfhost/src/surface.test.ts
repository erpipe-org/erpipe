/**
 * Static surface check: every advertised tool must actually be registered.
 * Guards against phantom tools (advertised via ping/PHASE lists but never
 * server.tool() - registered) — the model_facts regression this test catches.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PHASE1_TOOLS,
  PHASE2_TOOLS,
  PHASE3_TOOLS,
  PHASE4_TOOLS,
} from "@erpipe/core";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(join(__dirname, "index.ts"), "utf8");

function registeredTools(): Set<string> {
  const names = new Set<string>();
  const re = /this\.server\.tool\(\s*"([a-z0-9_]+)"/g;
  for (const match of SOURCE.matchAll(re)) {
    names.add(match[1]!);
  }
  return names;
}

describe("self-host MCP surface", () => {
  it("registers every advertised phase tool plus ping", () => {
    const advertised = [...PHASE1_TOOLS, ...PHASE2_TOOLS, ...PHASE3_TOOLS, ...PHASE4_TOOLS, "ping"];
    const registered = registeredTools();
    const missing = advertised.filter((name) => !registered.has(name));
    expect(missing).toEqual([]);
    expect(registered.size).toBe(advertised.length);
    expect(registered.has("model_facts")).toBe(true);
  });

  it("does not register tools outside the advertised surface", () => {
    const advertised = new Set([...PHASE1_TOOLS, ...PHASE2_TOOLS, ...PHASE3_TOOLS, ...PHASE4_TOOLS, "ping"]);
    for (const name of registeredTools()) {
      expect(advertised.has(name), `unexpected tool ${name}`).toBe(true);
    }
  });
});
