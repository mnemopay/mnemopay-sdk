/**
 * The self-serve buy path end to end over HTTP, configured like production
 * (operator bearer set, REQUIRE_PORTAL_AUTH=false):
 *   POST /tenant/provision  -> mints an mp_ key
 *   POST /api/charge with only x-api-key -> 200 on that tenant's wallet
 *
 * Before the fix, REQUIRE_PORTAL_AUTH=false skipped the tenant-key lookup and
 * /api/:tool demanded the operator bearer, so every minted key got 401.
 * Runs on the MockRail; sandbox (test-mode) tenants are forced onto it anyway.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { startServer } from "../src/mcp/server.js";

const OPERATOR = "operator-bearer-secret";
const PROVISIONER = "provisioner-secret";
let port = 0;
let dir = "";
const saved: Record<string, string | undefined> = {};
const KEYS = [
  "PORT", "MNEMOPAY_TRANSPORT", "MNEMOPAY_PERSIST_DIR", "MNEMOPAY_MCP_TOKEN", "MNEMOPAY_AGENT_ID",
  "REQUIRE_PORTAL_AUTH", "MNEMOPAY_PROVISIONER_TOKEN", "MNEMOPAY_METERING", "MNEMOPAY_PAYMENT_RAIL",
];

beforeAll(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  port = await new Promise<number>((res) => { const s = net.createServer().listen(0, () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mnemopay-tenantkey-"));
  process.env.PORT = String(port);
  process.env.MNEMOPAY_TRANSPORT = "http";
  process.env.MNEMOPAY_PERSIST_DIR = dir;
  process.env.MNEMOPAY_AGENT_ID = "tk-boot";
  process.env.MNEMOPAY_MCP_TOKEN = OPERATOR;
  process.env.MNEMOPAY_PROVISIONER_TOKEN = PROVISIONER;
  process.env.REQUIRE_PORTAL_AUTH = "false";
  process.env.MNEMOPAY_METERING = "1";
  process.env.MNEMOPAY_PAYMENT_RAIL = "mock";
  await startServer();
  await new Promise((r) => setTimeout(r, 300));
}, 30_000);

afterAll(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

async function provision(agentId: string, mode: "test" | "live") {
  const r = await post("/tenant/provision", { agentId, email: `${agentId}@example.test`, plan: "free", mode }, { authorization: `Bearer ${PROVISIONER}` });
  expect(r.status).toBe(200);
  const body: any = await r.json();
  expect(body.apiKey).toMatch(mode === "live" ? /^mp_live_/ : /^mp_test_/);
  return body.apiKey as string;
}

describe("self-serve tenant keys over HTTP", () => {
  it("provisioning needs the provisioner token", async () => {
    const r = await post("/tenant/provision", { agentId: "tnt_free_nope" }, { authorization: `Bearer ${OPERATOR}` });
    expect(r.status).toBe(401);
  });

  it("a minted key alone makes the quickstart charge on its own tenant", async () => {
    const key = await provision("tnt_free_aaaa000001", "test");
    // The exact call the site's quickstart shows: x-api-key + X-MnemoPay-Agent, no bearer.
    const r = await post("/api/charge", { amount: 0.49, reason: "first charge" }, { "x-api-key": key, "X-MnemoPay-Agent": "tnt_free_aaaa000001" });
    const body: any = await r.json();
    expect(r.status, JSON.stringify(body)).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.result.amount).toBe(0.49);

    const hist: any = await (await post("/api/history", {}, { "x-api-key": key })).json();
    expect(String(hist.result)).toContain("first charge");
  });

  it("the key pins its tenant: naming another tenant in the header does not reach it", async () => {
    const keyA = await provision("tnt_free_pin_a", "test");
    await provision("tnt_free_pin_b", "test");
    await post("/api/charge", { amount: 1.25, reason: "belongs to A" }, { "x-api-key": keyA, "X-MnemoPay-Agent": "tnt_free_pin_b" });
    const asB: any = await (await post("/api/history", {}, { authorization: `Bearer ${OPERATOR}`, "X-MnemoPay-Agent": "tnt_free_pin_b" })).json();
    expect(String(asB.result)).not.toContain("belongs to A");
  });

  it("a sandbox (test-mode) tenant runs on the MockRail", async () => {
    const key = await provision("tnt_free_rail01", "test");
    const r: any = await (await post("/api/charge", { amount: 2, reason: "rail check charge" }, { "x-api-key": key })).json();
    const receipt: any = await (await post("/api/receipt_get", { txId: r.result.txId }, { "x-api-key": key })).json();
    expect(String(receipt.result)).toMatch(/Rail:\s+mock/);
  });

  it("unknown keys and bearer-less calls are still refused", async () => {
    expect((await post("/api/charge", { amount: 1, reason: "no creds at all" })).status).toBe(401);
    expect((await post("/api/charge", { amount: 1, reason: "bogus key here" }, { "x-api-key": "mp_test_" + "0".repeat(64) })).status).toBe(401);
  });

  it("a tenant key cannot call tools that act with the server's own credentials", async () => {
    const key = await provision("tnt_free_block1", "test");
    for (const tool of ["payment_method_list", "organization_members", "operator_processes", "agent_os_jobs"]) {
      const r = await post(`/api/${tool}`, {}, { "x-api-key": key });
      expect(r.status, tool).toBe(403);
    }
  });

  it("the operator bearer still works as before", async () => {
    const r = await post("/api/balance", {}, { authorization: `Bearer ${OPERATOR}` });
    expect(r.status).toBe(200);
  });
});
