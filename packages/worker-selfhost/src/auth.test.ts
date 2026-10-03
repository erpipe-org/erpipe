import { describe, expect, it, vi } from "vitest";
import { createAuthApp, type SelfhostEnv } from "./auth";

const secret = "test-only-owner-secret-32-characters-long";
const headers = { Authorization: `Basic ${btoa(`owner:${secret}`)}` };
function setup(overrides: Record<string, unknown> = {}) {
  const data = new Map<string, string>();
  const completeAuthorization = vi.fn(async () => ({ redirectTo: "https://client.example/callback?code=owned" }));
  const env = {
    SELFHOST_AUTH_SECRET: secret,
    OAUTH_KV: { get: async (key: string) => data.get(key) ?? null, put: async (key: string, value: string) => { data.set(key, value); }, delete: async (key: string) => { data.delete(key); } },
    OAUTH_PROVIDER: {
      parseAuthRequest: async () => ({ responseType: "code", redirectUri: "https://client.example/callback", codeChallengeMethod: "S256", codeChallenge: "a".repeat(43), clientId: "client", scope: ["mcp"], resource: "https://selfhost.example/default/mcp", ...overrides }),
      lookupClient: async () => ({ clientName: "Test client" }), completeAuthorization,
    },
  } as unknown as SelfhostEnv;
  return { app: createAuthApp("default"), env, data, completeAuthorization };
}
describe("selfhost owner consent", () => {
  it("fails closed without configured owner secret or valid credentials on GET and POST", async () => {
    const {app, env, completeAuthorization} = setup();
    for (const method of ["GET", "POST"]) {
      expect((await app.request("https://selfhost.example/authorize", {method}, {...env, SELFHOST_AUTH_SECRET: undefined})).status).toBe(503);
      const denied = await app.request("https://selfhost.example/authorize", {method}, env);
      expect(denied.status).toBe(401);
      expect(denied.headers.get("www-authenticate")).toContain("Basic");
    }
    expect(completeAuthorization).not.toHaveBeenCalled();
  });
  it("rejects forged state, missing browser binding, cross-origin POST and replay; fixes identity", async () => {
    const {app, env, completeAuthorization} = setup();
    const start = await app.request("https://selfhost.example/authorize", {headers}, env);
    expect(start.status).toBe(200);
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const state = cookie.split("=")[1]!;
    const post = (value: string, origin = "https://selfhost.example", browserCookie = cookie) => app.request("https://selfhost.example/authorize", {
      method: "POST", headers: {...headers, Origin: origin, Cookie: browserCookie, "Content-Type": "application/x-www-form-urlencoded"},
      body: new URLSearchParams({oauth_state: value, email: "attacker@example.test"}).toString(),
    }, env);
    expect((await post(btoa(JSON.stringify({ clientId: "evil" })))).status).toBe(400);
    expect((await post(state, "https://evil.example")).status).toBe(403);
    expect((await post(state, "https://selfhost.example", "")).status).toBe(400);
    expect(completeAuthorization).not.toHaveBeenCalled();
    expect((await post(state)).status).toBe(302);
    expect(completeAuthorization).toHaveBeenCalledWith(expect.objectContaining({userId: "selfhost@local", request: expect.objectContaining({clientId: "client"})}));
    expect((await post(state)).status).toBe(400);
    expect(completeAuthorization).toHaveBeenCalledTimes(1);
  });
  it("refuses non-loopback plaintext consent", async () => {
    const {app, env} = setup();
    expect((await app.request("http://selfhost.example/authorize", {headers}, env)).status).toBe(400);
  });
});

it.each([
  {responseType: "token"}, {codeChallengeMethod: "plain"}, {codeChallenge: undefined},
  {resource: "https://other.example/default/mcp"}, {resource: "https://selfhost.example/other/mcp"},
])("refuses invalid consent flow %j before storing a request", async (overrides) => {
  const {app,env,data,completeAuthorization} = setup(overrides);
  expect((await app.request("https://selfhost.example/authorize", {headers}, env)).status).toBe(400);
  expect(data.size).toBe(0); expect(completeAuthorization).not.toHaveBeenCalled();
});
it("refuses expired consent state", async () => {
  const {app,env,data,completeAuthorization} = setup();
  const start = await app.request("https://selfhost.example/authorize", {headers}, env);
  const cookie = start.headers.get("set-cookie")!.split(";")[0]!; const state = cookie.split("=")[1]!;
  const key = `selfhost-consent:${state}`; data.set(key, JSON.stringify({...JSON.parse(data.get(key)!), expiresAt: 1}));
  const response = await app.request("https://selfhost.example/authorize", {method:"POST",headers:{...headers,Origin:"https://selfhost.example",Cookie:cookie,"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({oauth_state:state}).toString()},env);
  expect(response.status).toBe(400); expect(completeAuthorization).not.toHaveBeenCalled();
});
