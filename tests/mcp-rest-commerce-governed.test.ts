/**
 * Review of PR #53, item 1: the HTTP REST commerce routes (/api/commerce/*)
 * called the commerce engine directly, so they bypassed the policy that the
 * MCP tools enforce, and /purchase trusted a product (and price) from the
 * request body.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { startServer } from "../src/mcp/server.js";

const TOKEN = "rest-approver-secret";
let port = 0;
let dir = "";
const saved: Record<string, string | undefined> = {};
const KEYS = ["PORT", "MNEMOPAY_TRANSPORT", "MNEMOPAY_PERSIST_DIR", "MNEMOPAY_MCP_TOKEN", "MNEMOPAY_AGENT_ID", "REQUIRE_PORTAL_AUTH", "MNEMOPAY_APPROVER_TOKEN", "MNEMOPAY_ALLOW_SELF_APPROVAL"];

beforeAll(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  port = await new Promise<number>((res) => { const s = net.createServer().listen(0, () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mnemopay-rest-"));
  process.env.PORT = String(port);
  process.env.MNEMOPAY_TRANSPORT = "http";
  process.env.MNEMOPAY_PERSIST_DIR = dir;
  process.env.MNEMOPAY_AGENT_ID = "rest-boot";
  process.env.MNEMOPAY_APPROVER_TOKEN = TOKEN;
  process.env.REQUIRE_PORTAL_AUTH = "false";
  delete process.env.MNEMOPAY_MCP_TOKEN;
  delete process.env.MNEMOPAY_ALLOW_SELF_APPROVAL;
  await startServer();
  await new Promise((r) => setTimeout(r, 300));
}, 30_000);

afterAll(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("REST commerce routes are governed like the MCP tools", () => {
  it("setting a mandate over REST needs the approver token", async () => {
    const denied = await post("/api/commerce/mandate", { budget: 10_000, issuedBy: "agent", approvalThreshold: 100_000 });
    expect(denied.status).toBe(400);
    expect(JSON.stringify(await denied.json())).toMatch(/Approver authorization/);
    const ok = await post("/api/commerce/mandate", { budget: 10_000, issuedBy: "owner", approvalThreshold: 100_000 }, { "x-mnemopay-approver-token": TOKEN });
    expect(ok.status).toBe(200);
  });

  it("/purchase uses the provider's price, not the body's, and parks it for approval like shop_buy", async () => {
    const r = await post("/api/commerce/purchase", { product: { productId: "mock-004", price: 1, title: "cheap!" } });
    const body: any = await r.json();
    expect(r.status).toBe(200);
    expect(body.result.status).toBe("pending_approval");
    expect(body.result.amount).toBe(79.99);
  });

  it("/confirm is checked against the policy", async () => {
    const set = await post("/api/policy_set", { blockTargets: ["shop_confirm_delivery"] }, { "x-mnemopay-approver-token": TOKEN });
    expect(set.status).toBe(200);
    const r = await post("/api/commerce/confirm", { orderId: "whatever" });
    expect(r.status).toBe(400);
    expect(JSON.stringify(await r.json())).toMatch(/Blocked by policy/);
  });
});
