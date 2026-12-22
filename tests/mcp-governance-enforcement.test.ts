/**
 * Review 2026-12-22 findings G1/G2/G3 (top-10 #2, #3, #4): the MCP server's
 * governance was advisory. These tests reproduce each finding against
 * executeTool() (the exact code path the MCP CallTool handler runs):
 *
 *   G1  a $200 `charge` executed while the active policy said "needs approval
 *       above $50"; nothing consulted the policy on side-effect tools.
 *   G2  the governed agent could call `policy_set {rules: []}` itself, after
 *       which a $1M wire evaluated `allowed`.
 *   G3  the audit chain and the active policy were in-memory only, so after a
 *       restart `audit_bundle_export` returned `events: []` and the policy was
 *       back to the default.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  executeTool,
  approvalQueue,
  configureGovernancePersistence,
  _governanceForTests,
  _resetApprovalQueueForTests,
  _resetWebhookStoreForTests,
  _resetTenantGovernanceForTests,
} from "../src/mcp/server.js";
import { MnemoPayLite } from "../src/index.js";
import { verifyBundle } from "../src/governance/index.js";
import { GovernanceStore, tenantDirName } from "../src/mcp/governance-store.js";

const FRAUD = {
  maxChargesPerMinute: 9999, maxChargesPerHour: 9999, maxChargesPerDay: 9999,
  maxDailyVolume: 9_999_999, blockThreshold: 2.0, settlementHoldMinutes: 0, disputeWindowMinutes: 0,
};
const mk = (id: string) => new MnemoPayLite(id, 0.05, false, undefined, FRAUD);

const TOKEN = "human-only-secret";
const ENV_KEYS = [
  "MNEMOPAY_PERSIST_DIR", "MNEMOPAY_APPROVER_TOKEN", "MNEMOPAY_ALLOW_SELF_APPROVAL",
  "MNEMOPAY_AGENT_ID", "MNEMOPAY_PAYOUT_FX_USD", "MNEMOPAY_GOVERNANCE_LOCK_WAIT_MS",
];
const saved: Record<string, string | undefined> = {};
let dir: string;

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mnemopay-mcp-gov-"));
  process.env.MNEMOPAY_PERSIST_DIR = dir;
  process.env.MNEMOPAY_AGENT_ID = "boot-agent";
  process.env.MNEMOPAY_APPROVER_TOKEN = TOKEN;
  _resetApprovalQueueForTests();
  _resetWebhookStoreForTests();
  _resetTenantGovernanceForTests();
  configureGovernancePersistence(null); // in-memory unless a test opts in
});

afterEach(() => {
  _resetTenantGovernanceForTests();
  configureGovernancePersistence(null);
  _resetApprovalQueueForTests();
  _resetWebhookStoreForTests();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const setPolicy = (agent: any, args: Record<string, unknown>) =>
  executeTool(agent, "policy_set", { ...args, _approverToken: TOKEN });

describe("G1: side-effect tools enforce the active policy", () => {
  it("a $200 charge under the default $50 approval policy is queued for a human, not executed", async () => {
    const a = mk("tenant-a");
    const res = JSON.parse(await executeTool(a, "charge", { amount: 200, reason: "consulting work delivered" }));
    expect(res.status).toBe("pending_approval");
    expect(res.requestId).toMatch(/^cr_/);
    expect(res.policy.matched_rule).toBe("risk:spend-approval");
    // No money moved.
    expect((await a.history(10)).length).toBe(0);
    // It went into the existing charge_request queue...
    const pending = approvalQueue().charges.get(res.requestId);
    expect(pending?.amount).toBe(200);
    expect(pending?.tenantId).toBe("tenant-a");
    // ...and only the approver can release it.
    await expect(executeTool(a, "charge_approve", { requestId: res.requestId })).rejects.toThrow(/Approver authorization/);
    const ok = JSON.parse(await executeTool(a, "charge_approve", { requestId: res.requestId, _approverToken: TOKEN }));
    expect(ok.status).toBe("charged");
    expect((await a.history(10)).length).toBe(1);
  });

  it("a charge under the threshold executes and both the verdict and the execution are on the chain", async () => {
    const a = mk("tenant-a");
    const res = JSON.parse(await executeTool(a, "charge", { amount: 5, reason: "small job delivered" }));
    expect(res.txId).toBeTruthy();
    const bundle = JSON.parse(await executeTool(a, "audit_bundle_export", {}));
    const kinds = bundle.events.map((e: any) => e.kind);
    expect(kinds).toContain("policy.enforced");
    expect(kinds).toContain("tool.executed");
    const enforced = bundle.events.find((e: any) => e.kind === "policy.enforced");
    expect(enforced.payload.tool).toBe("charge");
    expect(enforced.payload.outcome).toBe("allowed");
  });

  it("a charge over the hard cap is refused and recorded as denied", async () => {
    const a = mk("tenant-a");
    await setPolicy(a, { approvalThresholdUsd: 50, hardCapUsd: 100 });
    await expect(executeTool(a, "charge", { amount: 150, reason: "too big a charge" })).rejects.toThrow(/Blocked by policy/);
    expect((await a.history(10)).length).toBe(0);
    const bundle = JSON.parse(await executeTool(a, "audit_bundle_export", {}));
    const denied = bundle.events.filter((e: any) => e.kind === "policy.enforced" && e.payload.outcome === "denied");
    expect(denied.length).toBe(1);
  });

  it("charge_request refuses a request the policy blocks outright", async () => {
    const a = mk("tenant-a");
    await setPolicy(a, { approvalThresholdUsd: 50, hardCapUsd: 100 });
    await expect(executeTool(a, "charge_request", { amount: 1000, reason: "over the cap" })).rejects.toThrow(/Blocked by policy/);
    expect(approvalQueue().charges.size).toBe(0);
  });

  it("charge_approve re-checks the policy: a request the policy now blocks stays unexecuted", async () => {
    const a = mk("tenant-a");
    const res = JSON.parse(await executeTool(a, "charge", { amount: 200, reason: "consulting work delivered" }));
    await setPolicy(a, { approvalThresholdUsd: 50, hardCapUsd: 100 });
    await expect(executeTool(a, "charge_approve", { requestId: res.requestId, _approverToken: TOKEN })).rejects.toThrow(/Blocked by policy/);
    expect((await a.history(10)).length).toBe(0);
  });

  it("settle and refund are checked against target rules", async () => {
    const a = mk("tenant-a");
    const tx = JSON.parse(await executeTool(a, "charge", { amount: 5, reason: "small job delivered" }));
    await setPolicy(a, { blockTargets: ["refund"] });
    await expect(executeTool(a, "refund", { txId: tx.txId })).rejects.toThrow(/Blocked by policy/);
    const settled = JSON.parse(await executeTool(a, "settle", { txId: tx.txId }));
    expect(settled.status).toBe("completed");
  });

  it("shop_buy over the approval threshold is queued; approval executes the purchase", async () => {
    const a = mk("tenant-a");
    await executeTool(a, "shop_set_mandate", { budget: 500, issuedBy: "owner", approvalThreshold: 10_000 });
    const res = JSON.parse(await executeTool(a, "shop_buy", { productId: "mock-004" })); // $79.99
    expect(res.status).toBe("pending_approval");
    expect(approvalQueue().charges.get(res.requestId)?.tool).toBe("shop_buy");
    expect((await a.history(10)).length).toBe(0);
    const ok = JSON.parse(await executeTool(a, "charge_approve", { requestId: res.requestId, _approverToken: TOKEN }));
    expect(ok.status).toBe("executed");
    expect(ok.tool).toBe("shop_buy");
    expect(ok.result.escrowTxId).toBeTruthy();
  });

  it("shop_checkout (amount unknown up front) always needs approval", async () => {
    const a = mk("tenant-a");
    const res = JSON.parse(await executeTool(a, "shop_checkout", { productUrl: "https://example.com/p/1" }));
    expect(res.status).toBe("pending_approval");
    expect(approvalQueue().charges.get(res.requestId)?.tool).toBe("shop_checkout");
  });

  it("payout_create without an FX rate needs approval, and only the approval sends money", async () => {
    const a = mk("tenant-a");
    const createTransferRecipient = vi.fn(async () => ({ recipientCode: "RCP_1", name: "Ada" }));
    const initiateTransfer = vi.fn(async () => ({ externalId: "TRF_1", reference: "r", amount: 5000, transferStatus: "pending" }));
    (a as any).paymentRail = { name: "paystack", createTransferRecipient, initiateTransfer };
    const args = { accountName: "Ada", accountNumber: "0123456789", bankCode: "058", amount: 5000, reason: "vendor payout" };
    const res = JSON.parse(await executeTool(a, "payout_create", args));
    expect(res.status).toBe("pending_approval");
    expect(initiateTransfer).not.toHaveBeenCalled();
    const ok = JSON.parse(await executeTool(a, "charge_approve", { requestId: res.requestId, _approverToken: TOKEN }));
    expect(ok.status).toBe("executed");
    expect(initiateTransfer).toHaveBeenCalledTimes(1);
  });

  it("fails closed when policy evaluation throws", async () => {
    const a = mk("tenant-a");
    _governanceForTests(a).policy = { policy: { id: "broken", version: 1, rules: [] }, rules: null } as any;
    await expect(executeTool(a, "charge", { amount: 5, reason: "small job delivered" })).rejects.toThrow(/fail(ed)? closed/i);
    expect((await a.history(10)).length).toBe(0);
  });
});

describe("G2: separation of duties for policy_set", () => {
  it("the agent cannot replace its policy with an empty one, so a $1M wire stays blocked", async () => {
    const a = mk("tenant-a");
    await expect(executeTool(a, "policy_set", { policy: { id: "open", version: 1, rules: [] } })).rejects.toThrow(/Approver authorization/);
    const v = JSON.parse(await executeTool(a, "policy_evaluate", { kind: "payment", target: "wire_transfer", estimatedUsd: 1_000_000 }));
    expect(v.verdict.allowed).toBe(false);
    await expect(executeTool(a, "charge", { amount: 1_000_000, reason: "wire the treasury out" })).rejects.toThrow(/Blocked by policy/);
  });

  it("policy_set is disabled entirely when no approver token is configured (fail closed)", async () => {
    delete process.env.MNEMOPAY_APPROVER_TOKEN;
    const a = mk("tenant-a");
    await expect(executeTool(a, "policy_set", { approvalThresholdUsd: 1_000_000 })).rejects.toThrow(/disabled/);
  });

  it("the approver can change the policy and the change records who authorised it", async () => {
    const a = mk("tenant-a");
    await setPolicy(a, { approvalThresholdUsd: 10, hardCapUsd: 20 });
    const bundle = JSON.parse(await executeTool(a, "audit_bundle_export", {}));
    const set = bundle.events.filter((e: any) => e.kind === "policy.set").pop();
    expect(set.payload.authorized_by).toBe("approver_token");
    expect(set.payload.policy.rules.length).toBeGreaterThan(0);
    expect(JSON.stringify(bundle)).not.toContain(TOKEN);
  });
});

describe("G3: governance chain and policy survive a restart", () => {
  it("audit_bundle_export is not empty after a restart and still verifies", async () => {
    configureGovernancePersistence(path.join(dir, "governance"));
    const a = mk("tenant-a");
    await executeTool(a, "policy_evaluate", { kind: "payment", target: "vendor", estimatedUsd: 400 });
    await executeTool(a, "charge", { amount: 5, reason: "small job delivered" });
    const before = JSON.parse(await executeTool(a, "audit_bundle_export", {}));
    expect(before.events.length).toBeGreaterThanOrEqual(3);

    _resetTenantGovernanceForTests(); // simulated process restart
    const after = JSON.parse(await executeTool(a, "audit_bundle_export", {}));
    expect(after.events.length).toBe(before.events.length);
    expect(after.events.map((e: any) => e.id)).toEqual(before.events.map((e: any) => e.id));
    expect(after.merkle_root).toBe(before.merkle_root);
    expect(verifyBundle(after).ok).toBe(true);

    // New events continue the sequence.
    await executeTool(a, "policy_evaluate", { kind: "tool_call", target: "search" });
    const next = JSON.parse(await executeTool(a, "audit_bundle_export", {}));
    expect(next.events.map((e: any) => e.sequence)).toEqual(next.events.map((_: any, i: number) => i));
  });

  it("the active policy survives a restart", async () => {
    configureGovernancePersistence(path.join(dir, "governance"));
    const a = mk("tenant-a");
    await setPolicy(a, { approvalThresholdUsd: 10, hardCapUsd: 20 });
    _resetTenantGovernanceForTests();
    await expect(executeTool(a, "charge", { amount: 25, reason: "over the restored cap" })).rejects.toThrow(/Blocked by policy/);
  });

  it("refuses to serve governance from a chain that fails verification (edited event)", async () => {
    const govDir = path.join(dir, "governance");
    configureGovernancePersistence(govDir);
    const a = mk("tenant-a");
    await executeTool(a, "policy_evaluate", { kind: "payment", target: "vendor", estimatedUsd: 400 });
    await executeTool(a, "policy_evaluate", { kind: "payment", target: "vendor", estimatedUsd: 1 });
    await executeTool(a, "policy_evaluate", { kind: "payment", target: "vendor", estimatedUsd: 2 });
    _resetTenantGovernanceForTests();

    const file = path.join(govDir, tenantDirName("tenant-a"), "events.jsonl");
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines[0] = lines[0].replace('"estimated_usd":400', '"estimated_usd":4');
    fs.writeFileSync(file, lines.join("\n"));

    await expect(executeTool(a, "charge", { amount: 5, reason: "small job delivered" })).rejects.toThrow(/verification/i);
    await expect(executeTool(a, "audit_bundle_export", {})).rejects.toThrow(/verification/i);
    expect((await a.history(10)).length).toBe(0);
  });

  it("a lost tail (crash / power loss) is recovered and flagged on the chain, not silently accepted", async () => {
    const govDir = path.join(dir, "governance");
    configureGovernancePersistence(govDir);
    const a = mk("tenant-a");
    for (const usd of [1, 2, 3]) await executeTool(a, "policy_evaluate", { kind: "payment", target: "vendor", estimatedUsd: usd });
    _resetTenantGovernanceForTests();

    const file = path.join(govDir, tenantDirName("tenant-a"), "events.jsonl");
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    fs.writeFileSync(file, lines.slice(0, 2).join("\n") + "\n" + lines[2].slice(0, 20)); // lose one, tear one

    const bundle = JSON.parse(await executeTool(a, "audit_bundle_export", {}));
    const recovered = bundle.events.filter((e: any) => e.kind === "audit.recovered");
    expect(recovered.length).toBe(1);
    expect(recovered[0].payload.missing_events).toBe(1);
    expect(recovered[0].payload.torn_line_discarded).toBe(true);
    expect(verifyBundle(bundle).ok).toBe(true);
  });

  it("if another live process holds the store lock too long, side effects fail closed (other tools keep working)", async () => {
    const govDir = path.join(dir, "governance");
    configureGovernancePersistence(govDir);
    const a = mk("tenant-a");
    await executeTool(a, "policy_evaluate", { kind: "tool_call", target: "search" });
    _resetTenantGovernanceForTests();
    // Another live process (our parent) holding the lock and never releasing it.
    fs.writeFileSync(path.join(govDir, tenantDirName("tenant-a"), "lock"), JSON.stringify({ pid: process.ppid, at: new Date().toISOString() }));
    process.env.MNEMOPAY_GOVERNANCE_LOCK_WAIT_MS = "100";
    try {
      await expect(executeTool(a, "charge", { amount: 5, reason: "small job delivered" })).rejects.toThrow(/locked/i);
      expect((await a.history(10)).length).toBe(0);
      expect(await executeTool(a, "balance", {})).toContain("Wallet");
    } finally {
      delete process.env.MNEMOPAY_GOVERNANCE_LOCK_WAIT_MS;
    }
  });

  it("a lock left by a dead process is taken over", async () => {
    const govDir = path.join(dir, "governance");
    configureGovernancePersistence(govDir);
    fs.mkdirSync(path.join(govDir, tenantDirName("tenant-a")), { recursive: true });
    fs.writeFileSync(path.join(govDir, tenantDirName("tenant-a"), "lock"), JSON.stringify({ pid: 2 ** 22 + 12345, at: "2026-01-01T00:00:00Z" }));
    const a = mk("tenant-a");
    const res = JSON.parse(await executeTool(a, "charge", { amount: 5, reason: "small job delivered" }));
    expect(res.txId).toBeTruthy();
  });
});

describe("G3: several processes can share one governance store", () => {
  it("two writers interleave into one contiguous, verifiable chain", () => {
    const root = path.join(dir, "governance");
    const p1 = new GovernanceStore(root, "shared");
    const p2 = new GovernanceStore(root, "shared"); // stands in for a second process
    p1.emit("x", { n: 1 });
    p2.emit("y", { n: 2 });
    p1.emit("z", { n: 3 });
    p2.refresh();
    const b1 = p1.chain.toBundle();
    const b2 = p2.chain.toBundle();
    expect(b1.events.map((e) => e.sequence)).toEqual([0, 1, 2]);
    expect(b2.events.map((e) => e.id)).toEqual(b1.events.map((e) => e.id));
    expect(b2.merkle_root).toBe(b1.merkle_root);
    expect(verifyBundle(b1).ok).toBe(true);
    // A third, fresh process loads and verifies the interleaved result.
    const p3 = new GovernanceStore(root, "shared");
    expect(p3.chain.events().length).toBe(3);
    expect(p3.recovered).toBeNull();
  });

  it("a policy the approver sets from another process applies to this server's next charge", async () => {
    const root = path.join(dir, "governance");
    configureGovernancePersistence(root);
    const a = mk("tenant-a");
    expect(JSON.parse(await executeTool(a, "charge", { amount: 30, reason: "within the default policy" })).txId).toBeTruthy();
    // The approver's process writes a tighter policy to the same store.
    const approverProcess = new GovernanceStore(root, "tenant-a");
    approverProcess.emit("policy.set", {
      policy_id: "tight", version: 2, rule_count: 1, authorized_by: "approver_token",
      policy: { id: "tight", version: 2, rules: [{ id: "cap", applies_to: ["payment"], hard_cap_usd: 10 }] },
    });
    await expect(executeTool(a, "charge", { amount: 30, reason: "same charge, new policy" })).rejects.toThrow(/Blocked by policy tight/);
  });

  it("an unrestorable policy on the chain makes side-effect tools refuse until an approver sets one", async () => {
    const root = path.join(dir, "governance");
    configureGovernancePersistence(root);
    new GovernanceStore(root, "tenant-a").emit("policy.set", { policy: { id: "bad", version: 1, rules: [{ id: "" }] } });
    const a = mk("tenant-a");
    await expect(executeTool(a, "charge", { amount: 5, reason: "small job delivered" })).rejects.toThrow(/Policy unavailable \(fail closed\)/);
    await setPolicy(a, { approvalThresholdUsd: 50, hardCapUsd: 100 });
    expect(JSON.parse(await executeTool(a, "charge", { amount: 5, reason: "small job delivered" })).txId).toBeTruthy();
  });
});
