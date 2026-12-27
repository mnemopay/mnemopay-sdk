/**
 * With no MNEMOPAY_MCP_TOKEN the HTTP server served every request: mcpAuth let
 * everything through and portalKeyAuth skips requests that carry no key, so in
 * a production deployment a caller with no credential at all reached the boot
 * agent's tools (charge, settle, refund, memories).
 *
 * In production (NODE_ENV=production) a token-less server now fails closed: a
 * request needs a verified portal key, or a tenant API key on a REST route.
 * Outside production nothing changes, and MNEMOPAY_ALLOW_UNAUTHENTICATED=1 opts out.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { authorizeTokenlessHttp, startServer } from "../src/mcp/server.js";

describe("authorizeTokenlessHttp (pure rules)", () => {
  const anon = { portalKey: false, tenantKey: false, restRoute: true };
  it("outside production an uncredentialed request is still served", () => {
    expect(authorizeTokenlessHttp({ ...anon, production: false })).toBe(true);
    expect(authorizeTokenlessHttp({ ...anon, production: false, restRoute: false })).toBe(true);
  });
  it("in production an uncredentialed request is refused", () => {
    expect(authorizeTokenlessHttp({ ...anon, production: true })).toBe(false);
    expect(authorizeTokenlessHttp({ ...anon, production: true, restRoute: false })).toBe(false);
  });
  it("a verified portal key is a credential on every route", () => {
    expect(authorizeTokenlessHttp({ ...anon, production: true, portalKey: true })).toBe(true);
    expect(authorizeTokenlessHttp({ ...anon, production: true, portalKey: true, restRoute: false })).toBe(true);
  });
  it("a tenant key counts on REST routes only, not on the MCP transport", () => {
    expect(authorizeTokenlessHttp({ ...anon, production: true, tenantKey: true })).toBe(true);
    expect(authorizeTokenlessHttp({ ...anon, production: true, tenantKey: true, restRoute: false })).toBe(false);
  });
  it("explicit opt-out keeps the old open behaviour", () => {
    expect(authorizeTokenlessHttp({ ...anon, production: true, allowUnauthenticated: true })).toBe(true);
    expect(authorizeTokenlessHttp({ ...anon, production: true, allowUnauthenticated: true, restRoute: false })).toBe(true);
  });
});

describe("HTTP in production with no MNEMOPAY_MCP_TOKEN fails closed", () => {
  const PROVISIONER = "provisioner-secret";
  let port = 0;
  let dir = "";
  const saved: Record<string, string | undefined> = {};
  const KEYS = [
    "PORT", "MNEMOPAY_TRANSPORT", "MNEMOPAY_PERSIST_DIR", "MNEMOPAY_MCP_TOKEN", "MNEMOPAY_AGENT_ID",
    "REQUIRE_PORTAL_AUTH", "MNEMOPAY_PROVISIONER_TOKEN", "MNEMOPAY_METERING", "MNEMOPAY_PAYMENT_RAIL",
    "MNEMOPAY_ALLOW_UNAUTHENTICATED", "NODE_ENV",
  ];

  beforeAll(async () => {
    for (const k of KEYS) saved[k] = process.env[k];
    port = await new Promise<number>((res) => { const s = net.createServer().listen(0, () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mnemopay-failclosed-"));
    process.env.PORT = String(port);
    process.env.MNEMOPAY_TRANSPORT = "http";
    process.env.MNEMOPAY_PERSIST_DIR = dir;
    process.env.MNEMOPAY_AGENT_ID = "fc-boot";
    process.env.MNEMOPAY_PROVISIONER_TOKEN = PROVISIONER;
    // Unknown x-api-key values must not be sent to the BizSuite portal from a test.
    process.env.REQUIRE_PORTAL_AUTH = "false";
    process.env.MNEMOPAY_METERING = "1";
    process.env.MNEMOPAY_PAYMENT_RAIL = "mock";
    process.env.NODE_ENV = "production";
    delete process.env.MNEMOPAY_MCP_TOKEN;
    delete process.env.MNEMOPAY_ALLOW_UNAUTHENTICATED;
    await startServer();
    await new Promise((r) => setTimeout(r, 300));
  }, 30_000);

  afterAll(() => {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const get = (route: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${route}`, { headers });
  const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  async function provision(agentId: string) {
    const r = await post("/tenant/provision", { agentId, email: `${agentId}@example.test`, plan: "free", mode: "test" }, { authorization: `Bearer ${PROVISIONER}` });
    expect(r.status).toBe(200);
    const body: any = await r.json();
    expect(body.apiKey).toMatch(/^mp_test_/);
    return body.apiKey as string;
  }

  it("health and .well-known stay open", async () => {
    expect((await get("/health")).status).toBe(200);
    expect((await get("/.well-known/mcp/server-card.json")).status).toBe(200);
  });

  it("a request with no credential is refused on REST, commerce and MCP routes", async () => {
    expect((await post("/api/balance", {})).status).toBe(401);
    expect((await post("/api/charge", { amount: 1, reason: "no creds at all" })).status).toBe(401);
    expect((await get("/api/tools")).status).toBe(401);
    expect((await get("/api/commerce/orders")).status).toBe(401);
    expect((await post("/mcp", {})).status).toBe(401);
  });

  it("an unknown x-api-key is not a credential", async () => {
    const r = await post("/api/balance", {}, { "x-api-key": "mp_test_" + "0".repeat(64) });
    expect(r.status).toBe(401);
  });

  it("a tenant key still works on REST routes, and does not open the MCP transport", async () => {
    const key = await provision("tnt_free_fc000001");
    const r = await post("/api/balance", {}, { "x-api-key": key });
    expect(r.status, JSON.stringify(await r.json())).toBe(200);
    expect((await get("/api/tools", { "x-api-key": key })).status).toBe(200);
    expect((await post("/mcp", {}, { "x-api-key": key })).status).toBe(401);
  });
});
