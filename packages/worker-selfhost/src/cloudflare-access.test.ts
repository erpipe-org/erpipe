import { describe, expect, it } from "vitest";
import { cloudflareAccessFromEnv } from "./cloudflare-access";

describe("self-host Access configuration", () => {
  it("leaves an unconfigured self-host unchanged", () => {
    expect(cloudflareAccessFromEnv({})).toBeUndefined();
  });
  it("reads and normalizes the dedicated pair", () => {
    expect(cloudflareAccessFromEnv({ CF_ACCESS_CLIENT_ID: " fixture.access ", CF_ACCESS_CLIENT_SECRET: " cfast_fixture " })).toEqual({ clientId: "fixture.access", clientSecret: "cfast_fixture" });
  });
  it.each([
    { CF_ACCESS_CLIENT_ID: "fixture.access" },
    { CF_ACCESS_CLIENT_SECRET: "fixture" },
    { CF_ACCESS_CLIENT_ID: "", CF_ACCESS_CLIENT_SECRET: "" },
  ])("fails closed for a partial or empty environment pair", (env) => {
    expect(() => cloudflareAccessFromEnv(env)).toThrow(/Cloudflare Access requires both/);
  });
});
