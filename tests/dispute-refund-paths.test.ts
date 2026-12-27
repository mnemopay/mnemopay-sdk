/**
 * The two ways a disputed charge gets refunded must do the same bookkeeping.
 *
 * `refund()` on a disputed charge already debited the wallet, wrote the ledger
 * reversal and closed the dispute (tests/refund-settled-and-disputed.test.ts).
 * `resolveDispute(id, "refund")` did NOT: it debited the wallet only — no rail
 * reversal, no ledger entry — so the payer never got the money back and the
 * ledger no longer matched the wallet. It now delegates to `refund()`.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { MnemoPay, MnemoPayLite } from "../src/index.js";
import type { FraudConfig } from "../src/index.js";
import { MockRail } from "../src/rails/index.js";
import type { PaymentRailResult } from "../src/rails/index.js";

const FRAUD: Partial<FraudConfig> = { platformFeeRate: 0, settlementHoldMinutes: 0, disputeWindowMinutes: 1440 };

/** MockRail that records reversals and can be told to fail them. */
class RecordingRail extends MockRail {
  reversed: Array<{ externalId: string; amount: number }> = [];
  failReversal = false;

  async reversePayment(externalId: string, amount: number): Promise<PaymentRailResult> {
    if (this.failReversal) throw new Error("rail unavailable");
    this.reversed.push({ externalId, amount });
    return super.reversePayment(externalId, amount);
  }
}

describe("refund() of a disputed transaction announces the closed dispute", () => {
  it("emits payment:refunded and dispute:resolved, and audits both", async () => {
    const agent = MnemoPay.quick("dispute-refund-events", { fraud: FRAUD });
    const events: string[] = [];
    agent.on("payment:refunded", () => events.push("payment:refunded"));
    agent.on("dispute:resolved", (e: any) => events.push(`dispute:resolved:${e.outcome}`));

    const tx = await agent.charge(20, "Service");
    await agent.settle(tx.id);
    const dispute = await agent.dispute(tx.id, "Wrong item delivered");
    await agent.refund(tx.id);

    expect(events).toEqual(["payment:refunded", "dispute:resolved:refund"]);
    const audit = await agent.logs(200);
    const resolved = audit.find((e) => e.action === "dispute:resolved");
    expect(resolved?.details).toMatchObject({ disputeId: dispute.id, outcome: "refund", txId: tx.id });
  });

  it("is not subject to the refund window (the dispute itself was filed inside it)", async () => {
    const agent = MnemoPay.quick("dispute-refund-window", { fraud: FRAUD });
    const tx = await agent.charge(30, "Service");
    await agent.settle(tx.id);
    await agent.dispute(tx.id, "Filed in time, answered late");

    // The dispute outlives the window before it is answered.
    const buffered = (agent as any)._recentTxBuffer.find((t: any) => t.id === tx.id);
    buffered.completedAt = new Date(Date.now() - 2 * 1440 * 60_000);

    const refunded = await agent.refund(tx.id);
    expect(refunded.status).toBe("refunded");
    expect((await agent.balance()).wallet).toBe(0);
  });
});

describe("resolveDispute(id, 'refund') does the full refund", () => {
  let dir: string;
  const live: MnemoPayLite[] = [];

  /** Persistence on, so the transaction keeps its rail id (in-memory agents drop it). */
  function persistedAgent(id: string, rail: RecordingRail): MnemoPayLite {
    const agent = MnemoPay.quick(id, { fraud: FRAUD, paymentRail: rail });
    agent.enablePersistence(dir);
    live.push(agent);
    return agent;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mnemopay-dispute-refund-"));
  });

  afterEach(() => {
    while (live.length) live.pop()!.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes the ledger reversal and keeps the ledger balanced", async () => {
    const agent = MnemoPay.quick("dispute-resolve-ledger", { fraud: FRAUD });
    const tx = await agent.charge(100, "Service");
    await agent.settle(tx.id);
    const dispute = await agent.dispute(tx.id, "Bad quality work");
    const ledgerBefore = (await agent.ledgerBalance()).balance;

    const resolved = await agent.resolveDispute(dispute.id, "refund");
    expect(resolved.status).toBe("resolved_refunded");

    expect((await agent.balance()).wallet).toBe(0);
    expect(ledgerBefore - (await agent.ledgerBalance()).balance).toBe(100);
    expect((await agent.verifyLedger()).balanced).toBe(true);
    expect((await agent.ledgerEntries(tx.id)).some((e) => /refund/i.test(e.description))).toBe(true);
    const history = await agent.history(1);
    expect(history[0].status).toBe("refunded");
    expect(agent.fraud.stats().openDisputes).toBe(0);

    // Nothing is left to resolve, and nothing is debited twice.
    await expect(agent.resolveDispute(dispute.id, "refund")).rejects.toThrow(/already resolved_refunded/);
    await expect(agent.refund(tx.id)).rejects.toThrow(/already refunded/);
    expect((await agent.balance()).wallet).toBe(0);
  });

  it("emits payment:refunded as well as dispute:resolved", async () => {
    const agent = MnemoPay.quick("dispute-resolve-events", { fraud: FRAUD });
    const events: string[] = [];
    agent.on("payment:refunded", () => events.push("payment:refunded"));
    agent.on("dispute:resolved", (e: any) => events.push(`dispute:resolved:${e.outcome}`));
    const tx = await agent.charge(10, "Service");
    await agent.settle(tx.id);
    const dispute = await agent.dispute(tx.id, "Not as described");
    await agent.resolveDispute(dispute.id, "refund");
    expect(events).toEqual(["payment:refunded", "dispute:resolved:refund"]);
  });

  it("returns the money on the rail", async () => {
    const rail = new RecordingRail();
    const agent = persistedAgent("dispute-resolve-rail", rail);
    const tx = await agent.charge(40, "Service");
    expect(tx.externalId).toBeTruthy();
    await agent.settle(tx.id);
    const dispute = await agent.dispute(tx.id, "Never delivered");
    expect(rail.reversed).toHaveLength(0);

    await agent.resolveDispute(dispute.id, "refund");

    expect(rail.reversed).toEqual([{ externalId: tx.externalId, amount: 40 }]);
    expect((await agent.balance()).wallet).toBe(0);
  });

  it("leaves the dispute open and the wallet untouched when the rail fails, and can be retried", async () => {
    const rail = new RecordingRail();
    const agent = persistedAgent("dispute-resolve-rail-fail", rail);
    const tx = await agent.charge(40, "Service");
    await agent.settle(tx.id);
    const dispute = await agent.dispute(tx.id, "Never delivered");

    rail.failReversal = true;
    await expect(agent.resolveDispute(dispute.id, "refund")).rejects.toThrow("rail unavailable");
    expect(agent.fraud.getDispute(dispute.id)?.status).toBe("open");
    expect((await agent.balance()).wallet).toBe(40);

    rail.failReversal = false;
    const resolved = await agent.resolveDispute(dispute.id, "refund");
    expect(resolved.status).toBe("resolved_refunded");
    expect(rail.reversed).toHaveLength(1);
    expect((await agent.balance()).wallet).toBe(0);
  });

  it("uphold is unchanged: the wallet keeps the money and the charge is completed again", async () => {
    const agent = MnemoPay.quick("dispute-resolve-uphold", { fraud: FRAUD });
    const tx = await agent.charge(50, "Good service");
    await agent.settle(tx.id);
    const dispute = await agent.dispute(tx.id, "Frivolous complaint here");
    const resolved = await agent.resolveDispute(dispute.id, "uphold");
    expect(resolved.status).toBe("resolved_upheld");
    expect((await agent.balance()).wallet).toBe(50);
    expect((await agent.history(1))[0].status).toBe("completed");
  });
});
