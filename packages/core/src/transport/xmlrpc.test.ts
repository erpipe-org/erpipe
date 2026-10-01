import { afterEach, expect, it, vi } from "vitest";
import { XmlRpcTransport } from "./xmlrpc.js";

afterEach(() => vi.unstubAllGlobals());
it.each(["action_archive", "action_unarchive", "toggle_active"])("rejects standard %s before a legacy XML-RPC mutation", async method => {
  const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
  const transport = new XmlRpcTransport({ url: "https://odoo.example.com", db: "fixture", username: "service", password: "fixture-only" });
  await expect(transport.executeKw("res.partner", method, [[1]])).rejects.toThrow(/gated write/);
  expect(fetcher).not.toHaveBeenCalled();
});
