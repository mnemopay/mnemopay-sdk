/**
 * Independent review of PR #53 (2026-12-22): regression tests for the holes it
 * found in the first version of MCP governance enforcement.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// #4: shop_buy must never drive the real-card browser checkout on its own.
const checkoutSpy = vi.fn(async () => ({ success: true, orderId: "EXT-1", totalCharged: 4999, steps: [], elapsedMs: 1 }));
vi.mock("../src/commerce/checkout/index.js", () => ({
  CheckoutExecutor: class { checkout = checkoutSpy; },
}));
vi.mock("../src/commerce/checkout/profile.js", () => ({
  loadProfileFromEnv: () => ({ name: "Buyer", email: "b@example.com" }),
}));

import {
  executeTool,
  approvalQueue,
  configureGovernancePersistence,
  listToolDefinitions,
  _commerceEngineForTests,
  _resetApprovalQueueForTests,
  _resetWebhookStoreForTests,
  _resetTenantGovernanceForTests,
} from "../src/mcp/server.js";
import { GovernanceStore, tenantDirName } from "../src/mcp/governance-store.js";
import { MnemoPayLite } from "../src/index.js";
import { AuditChain, signBundle } from "../src/governance/audit-chain.js";
import { mintDid } from "../src/identity/did.js";

const FRAUD = {
  maxChargesPerMinute: 9999, maxChargesPerHour: 9999, maxChargesPerDay: 9999,
  maxDailyVolume: 9_999_999, blockThreshold: 2.0, settlementHoldMinutes: 0, disputeWindowMinutes: 0,
};
const mk = (id: string) => new MnemoPayLite(id, 0.05, false, undefined, FRAUD);
const TOKEN = "human-only-secret";
const ENV_KEYS = ["MNEMOPAY_PERSIST_DIR", "MNEMOPAY_APPROVER_TOKEN", "MNEMOPAY_ALLOW_SELF_APPROVAL", "MNEMOPAY_AGENT_ID", "MNEMOPAY_PAYOUT_FX_USD", "MNEMOPAY_GOVERNANCE_LOCK_WAIT_MS", "PAYSTACK_CURRENCY"];
const saved: Record<string, string | undefined> = {};
let dir: string;

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mnemopay-rv-"));
  process.env.MNEMOPAY_PERSIST_DIR = dir;
  process.env.MNEMOPAY_AGENT_ID = "boot-agent";
  process.env.MNEMOPAY_APPROVER_TOKEN = TOKEN;
  _resetApprovalQueueForTests();
  _resetWebhookStoreForTests();
  _resetTenantGovernanceForTests();
  configureGovernancePersistence(null);
  checkoutSpy.mockClear();
});

afterEach(() => {
  _resetTenantGovernanceForTests();
  configureGovernancePersistence(null);
  _resetApprovalQueueForTests();
  _resetWebhookStoreForTests();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const approve = (a: any, requestId: string) => executeTool(a, "charge_approve", { requestId, _approverToken: TOKEN });
const setPolicy = (a: any, args: Record<string, unknown>) => executeTool(a, "policy_set", { ...args, _approverToken: TOKEN });

describe("#2: an approval covers the amount that was approved, not whatever the price is later", () => {
  it("a parked shop_buy whose price rose after queueing is refused at approval", async () => {
    const a = mk("tenant-a");
    await executeTool(a, "shop_set_mandate", { budget: 10_000, issuedBy: "owner", approvalThreshold: 100_000 });
    const parked = JSON.parse(await executeTool(a, "shop_buy", { productId: "mock-004" })); // $79.99
    expect(parked.status).toBe("pending_approval");
    const engine = await _commerceEngineForTests(a);
    const original = engine.provider.getProduct.bind(engine.provider);
    engine.provider.getProduct = async (id: string) => ({ ...(await original(id)), price: 200 });
    await expect(approve(a, parked.requestId)).rejects.toThrow(/exceeds the approved/);
    expect((await a.history(10)).length).toBe(0);
  });
});

describe("#3: the approver sees what they are approving", () => {
  it("a parked payout shows account number, bank code and the native amount + currency", async () => {
    const a = mk("tenant-a");
    (a as any).paymentRail = { name: "paystack", createTransferRecipient: vi.fn(), initiateTransfer: vi.fn() };
    await executeTool(a, "payout_create", { accountName: "Ada", accountNumber: "0123456789", bankCode: "058", amount: 5000, reason: "vendor payout" });
    const list = JSON.parse(await executeTool(a, "shop_pending_approvals", {}));
    const d = list.chargeRequests[0].details;
    expect(d).toMatchObject({ accountName: "Ada", accountNumber: "0123456789", bankCode: "058", nativeAmount: 5000, currency: "NGN" });
  });

  it("a parked shop_buy shows the product title, url and price", async () => {
    const a = mk("tenant-a");
    await executeTool(a, "shop_set_mandate", { budget: 10_000, issuedBy: "owner", approvalThreshold: 100_000 });
    await executeTool(a, "shop_buy", { productId: "mock-004" });
    const list = JSON.parse(await executeTool(a, "shop_pending_approvals", {}));
    expect(list.chargeRequests[0].details).toMatchObject({ productId: "mock-004", productTitle: "Mechanical Keyboard", productUrl: "https://example.com/keyboard", price: 79.99 });
  });
});

describe("#4: shop_buy never runs the real-card browser checkout by itself", () => {
  it("even with a real provider and a buyer profile, checkout is left to the approval-gated shop_checkout", async () => {
    const a = mk("tenant-a");
    await executeTool(a, "shop_set_mandate", { budget: 10_000, issuedBy: "owner", approvalThreshold: 100_000 });
    const engine = await _commerceEngineForTests(a);
    Object.defineProperty(engine.provider, "name", { value: "shopify", configurable: true });
    const res = JSON.parse(await executeTool(a, "shop_buy", { productId: "mock-001" })); // $9.99, allowed
    expect(checkoutSpy).not.toHaveBeenCalled();
    expect(res.checkout).toMatchObject({ required: true, tool: "shop_checkout", productUrl: "https://example.com/usbc" });
  });
});

describe("#5: crash recovery never silently changes the active policy", () => {
  async function tightThenRestart() {
    const root = path.join(dir, "governance");
    configureGovernancePersistence(root);
    const a = mk("tenant-a");
    await setPolicy(a, { approvalThresholdUsd: 5, hardCapUsd: 10 });
    await executeTool(a, "policy_evaluate", { kind: "tool_call", target: "search" });
    _resetTenantGovernanceForTests();
    return { a, file: path.join(root, tenantDirName("tenant-a"), "events.jsonl") };
  }

  it("a forged policy.set appended without a chain.log entry is not adopted: side effects fail closed", async () => {
    const { a, file } = await tightThenRestart();
    const n = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length;
    const forged = { id: "forged-1", sequence: n, occurred_at: new Date().toISOString(), kind: "policy.set", payload: { policy: { id: "LOOSE", version: 9, rules: [] }, authorized_by: "approver_token" } };
    fs.appendFileSync(file, JSON.stringify(forged) + "\n");
    await expect(executeTool(a, "charge", { amount: 100, reason: "would pass a LOOSE policy" })).rejects.toThrow(/Policy unavailable \(fail closed\)/);
    await expect(executeTool(a, "policy_evaluate", { kind: "payment", target: "x", estimatedUsd: 500 })).rejects.toThrow(/Policy unavailable/);
    expect((await a.history(10)).length).toBe(0);
    // An approver re-setting the policy restores service.
    await setPolicy(a, { approvalThresholdUsd: 5, hardCapUsd: 10 });
    await expect(executeTool(a, "charge", { amount: 100, reason: "still over the cap" })).rejects.toThrow(/Blocked by policy/);
  });

  it("deleting the acknowledged tail (the tightening policy.set) does not revert to the older policy", async () => {
    const { a, file } = await tightThenRestart();
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    fs.writeFileSync(file, ""); // every acknowledged event gone, incl. the tight policy.set
    expect(lines.length).toBeGreaterThan(0);
    await expect(executeTool(a, "charge", { amount: 40, reason: "fine under the default policy" })).rejects.toThrow(/Policy unavailable \(fail closed\)/);
  });
});

describe("#7: lock files", () => {
  it("an empty lock older than a few seconds (crash between create and write) is stale", () => {
    const root = path.join(dir, "governance");
    new GovernanceStore(root, "t").close();
    const lock = path.join(root, tenantDirName("t"), "lock");
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    process.env.MNEMOPAY_GOVERNANCE_LOCK_WAIT_MS = "200";
    expect(() => new GovernanceStore(root, "t").emit("x", {})).not.toThrow();
  });

  it("a fresh empty lock (writer mid-create) is still respected", () => {
    const root = path.join(dir, "governance");
    new GovernanceStore(root, "t").close();
    fs.writeFileSync(path.join(root, tenantDirName("t"), "lock"), "");
    process.env.MNEMOPAY_GOVERNANCE_LOCK_WAIT_MS = "100";
    expect(() => new GovernanceStore(root, "t")).toThrow(/locked/);
  });
});

describe("#8: tenant directory names", () => {
  it("ids differing only by case, trailing dots or reserved names never share a store", () => {
    const names = ["Alice", "alice", "alice.", "nul", "...", "CON", "a:b", "a_b"].map(tenantDirName);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
    for (const n of names) {
      expect(n).toMatch(/^[a-z0-9_-]+$/);
      expect(n).not.toMatch(/^(con|prn|aux|nul|com\d|lpt\d)$/);
    }
    const root = path.join(dir, "governance");
    new GovernanceStore(root, "alice").emit("x", { secret: "alice-event" });
    expect(new GovernanceStore(root, "Alice").chain.events().length).toBe(0);
  });
});

describe("#9: an expired request cannot be approved", () => {
  it("charge_approve refuses (and drops) a request older than 10 minutes", async () => {
    const a = mk("tenant-a");
    const parked = JSON.parse(await executeTool(a, "charge", { amount: 200, reason: "consulting work delivered" }));
    (approvalQueue() as any).db.prepare("UPDATE pending_charges SET created_at = ? WHERE id = ?").run(Date.now() - 11 * 60_000, parked.requestId);
    await expect(approve(a, parked.requestId)).rejects.toThrow(/expired/);
    expect((await a.history(10)).length).toBe(0);
    approvalQueue().refreshCharges();
    expect(approvalQueue().charges.has(parked.requestId)).toBe(false);
  });
});

describe("#10: dry runs and approval re-checks do not use up rate limits", () => {
  const ratePolicy = (extra: Record<string, unknown> = {}) => ({
    policy: { id: "rate", version: 1, rules: [{ id: "one-per-minute", applies_to: ["payment"], rate_limit: { window: "minute", max: 1 } }, { id: "approve-over-10", applies_to: ["payment"], approval_threshold_usd: 10, ...extra }] },
  });

  it("policy_evaluate (a dry run) does not count toward the limit", async () => {
    const a = mk("tenant-a");
    await setPolicy(a, ratePolicy());
    for (let i = 0; i < 3; i++) await executeTool(a, "policy_evaluate", { kind: "payment", target: "charge", estimatedUsd: 5 });
    expect(JSON.parse(await executeTool(a, "charge", { amount: 5, reason: "first real charge" })).txId).toBeTruthy();
  });

  it("the approval re-check of a queued charge is not blocked by the attempt that queued it", async () => {
    const a = mk("tenant-a");
    await setPolicy(a, ratePolicy());
    const parked = JSON.parse(await executeTool(a, "charge", { amount: 20, reason: "needs approval" }));
    expect(parked.status).toBe("pending_approval");
    expect(JSON.parse(await approve(a, parked.requestId)).status).toBe("charged");
  });
});

describe("tool descriptions are accurate about what verification proves", () => {
  it("audit_bundle_export / verify do not promise tamper or removal detection", () => {
    const tools = listToolDefinitions() as any[];
    const exp = tools.find((t) => t.name === "audit_bundle_export").description;
    const ver = tools.find((t) => t.name === "audit_bundle_verify").description;
    for (const d of [exp, ver]) expect(d).not.toMatch(/altered, removed, or reordered/);
    expect(exp).toMatch(/signed/i);
    expect(exp).toMatch(/does not protect|not prove completeness/i);
    expect(ver).toMatch(/cannot detect/i);
  });
});

describe("signed MCP exports (bundle v2)", () => {
  it("exports are signed with a key persisted per tenant and verify pins that signer", async () => {
    const root = path.join(dir, "governance");
    configureGovernancePersistence(root);
    const a = mk("tenant-a");
    for (const usd of [1, 2, 3]) await executeTool(a, "policy_evaluate", { kind: "payment", target: "vendor", estimatedUsd: usd });
    const bundle = JSON.parse(await executeTool(a, "audit_bundle_export", {}));
    expect(bundle.version).toBe(2);
    expect(bundle.signature?.did).toMatch(/^did:mp:/);
    const ok = JSON.parse(await executeTool(a, "audit_bundle_verify", { bundle }));
    expect(ok).toMatchObject({ ok: true, signed: true, signer: bundle.signature.did });

    // Same key after a restart.
    _resetTenantGovernanceForTests();
    const again = JSON.parse(await executeTool(a, "audit_bundle_export", {}));
    expect(again.signature.did).toBe(bundle.signature.did);
    expect(JSON.stringify(again)).not.toMatch(/privateKey/);

    // Drop the last event and re-root it: unsigned copy fails the pinned verify.
    const truncated = AuditChain.restore(bundle.events.slice(0, -1)).toBundle();
    expect(JSON.parse(await executeTool(a, "audit_bundle_verify", { bundle: truncated }))).toMatchObject({ ok: false, reason: "missing_bundle_signature" });
    // Re-signed with someone else's key: fails as untrusted.
    const other = mintDid();
    const resigned = signBundle(truncated, { did: other.did, privateKey: other.privateKey, publicKey: other.publicKey });
    expect(JSON.parse(await executeTool(a, "audit_bundle_verify", { bundle: resigned }))).toMatchObject({ ok: false, reason: "untrusted_signer" });
  });

  it("without durable governance the export is unsigned and says so", async () => {
    const a = mk("tenant-a");
    await executeTool(a, "policy_evaluate", { kind: "tool_call", target: "search" });
    const bundle = JSON.parse(await executeTool(a, "audit_bundle_export", {}));
    expect(bundle.signature).toBeUndefined();
    const res = JSON.parse(await executeTool(a, "audit_bundle_verify", { bundle }));
    expect(res.ok).toBe(true);
    expect(res.signed).toBe(false);
    expect(res.warnings.join(" ")).toMatch(/UNSIGNED/);
  });
});
