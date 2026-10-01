// Check the actual runner's result recording without making any Odoo call.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("./smoke-live.mjs", import.meta.url), "utf8");
const helpers = source.slice(source.indexOf("function ok("), source.indexOf("console.log(`Smoke "));
const context = vm.createContext({ steps: [], console: { log() {}, error() {} } });
vm.runInContext(helpers, context);
context.ok("unsuccessful native tool", "success=false", false);
context.ok("successful native tool", "success=true", true);
assert.equal(context.steps[0].pass, false);
assert.equal(context.steps[1].pass, true);
console.log("PASS: smoke runner propagates unsuccessful tool results");
