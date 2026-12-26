/**
 * Refunds of money that already moved.
 *
 *  1. A settled Stripe charge is a captured ("succeeded") PaymentIntent. Stripe
 *     refuses `paymentIntents.cancel` on it, so the refund must go through
 *     `refunds.create`. Before this test every refund of a settled Stripe
 *     charge threw from Stripe and left the wallet credited.
 *  2. A disputed charge still holds settled money in the wallet (dispute() only
 *     flags the settlement). refund() on it used to mark the transaction
 *     refunded WITHOUT debiting the wallet or writing a ledger reversal.
 */
import { describe, it, expect } from "vitest";
import { MnemoPay, StripeRail, StripeMPPRail } from "../src/index.js";

interface Call { method: string; args: any[] }

/** Stripe client mock that tracks PaymentIntent state like the real API. */
function makeStripeMock(): { client: any; calls: Call[]; intents: Map<string, any> } {
  const calls: Call[] = [];
  const intents = new Map<string, any>();
  let n = 0;
  const client = {
    paymentIntents: {
      create: async (params: any) => {
        const id = `pi_${++n}`;
        const intent = { id, status: "requires_capture", amount: params.amount, amount_received: 0, latest_charge: null };
        intents.set(id, intent);
        calls.push({ method: "paymentIntents.create", args: [params] });
        return { ...intent };
      },
      retrieve: async (id: string) => {
        calls.push({ method: "paymentIntents.retrieve", args: [id] });
        const intent = intents.get(id);
        if (!intent) throw Object.assign(new Error(`No such payment_intent: ${id}`), { code: "resource_missing" });
        return { ...intent };
      },
      capture: async (id: string, params: any) => {
        calls.push({ method: "paymentIntents.capture", args: [id, params] });
        const intent = intents.get(id)!;
        intent.status = "succeeded";
        intent.amount_received = params.amount_to_capture;
        intent.latest_charge = `ch_${id}`;
        return { ...intent };
      },
      cancel: async (id: string) => {
        calls.push({ method: "paymentIntents.cancel", args: [id] });
        const intent = intents.get(id)!;
        if (intent.status === "succeeded") {
          // Exactly what live Stripe does.
          throw new Error(`You cannot cancel this PaymentIntent because it has a status of succeeded. Only a PaymentIntent with one of the following statuses may be canceled: requires_payment_method, requires_capture, requires_confirmation, requires_action, processing.`);
        }
        intent.status = "canceled";
        return { ...intent };
      },
    },
    refunds: {
      create: async (params: any, options?: any) => {
        calls.push({ method: "refunds.create", args: [params, options] });
        const intent = intents.get(params.payment_intent)!;
        if (intent.status !== "succeeded") throw new Error("This PaymentIntent does not have a successful charge to refund.");
        return { id: `re_${params.payment_intent}`, status: "succeeded", amount: params.amount ?? intent.amount_received, payment_intent: params.payment_intent };
      },
    },
  };
  return { client, calls, intents };
}

function makeAgent(rail: any) {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mnemopay-refund-"));
  const agent = MnemoPay.quick(`agent-${Math.random().toString(36).slice(2)}`, {
    paymentRail: rail,
    fraud: { settlementHoldMinutes: 0 },
  });
  agent.enablePersistence(dir);
  return agent;
}

describe("StripeRail.reversePayment on a settled charge", () => {
  it("refunds a succeeded PaymentIntent via refunds.create (never cancel)", async () => {
    const mock = makeStripeMock();
    const rail = StripeRail.fromClient(mock.client);
    const hold = await rail.createHold(25, "task", "agent-1");
    await rail.capturePayment(hold.externalId, 25);

    const res = await rail.reversePayment(hold.externalId, 25);
    expect(res.status).toBe("refunded");
    expect(res.receiptId).toBe(`re_${hold.externalId}`);
    const methods = mock.calls.map((c) => c.method);
    expect(methods).toContain("refunds.create");
    expect(methods).not.toContain("paymentIntents.cancel");
    const refundCall = mock.calls.find((c) => c.method === "refunds.create")!;
    expect(refundCall.args[0].payment_intent).toBe(hold.externalId);
    // Full refund of what was captured: no partial `amount` override.
    expect(refundCall.args[0].amount).toBeUndefined();
    expect(refundCall.args[1]?.idempotencyKey).toMatch(/^refund_/);
  });

  it("partial refund of a captured charge passes the amount in cents", async () => {
    const mock = makeStripeMock();
    const rail = StripeRail.fromClient(mock.client);
    const hold = await rail.createHold(25, "task", "agent-1");
    await rail.capturePayment(hold.externalId, 25);
    const res = await rail.reversePayment(hold.externalId, 10);
    expect(res.status).toBe("refunded");
    const refundCall = mock.calls.find((c) => c.method === "refunds.create")!;
    expect(refundCall.args[0].amount).toBe(1000);
  });

  it("still cancels an uncaptured hold", async () => {
    const mock = makeStripeMock();
    const rail = StripeRail.fromClient(mock.client);
    const hold = await rail.createHold(25, "task", "agent-1");
    const res = await rail.reversePayment(hold.externalId, 25);
    expect(res.status).toBe("reversed");
    const methods = mock.calls.map((c) => c.method);
    expect(methods).toContain("paymentIntents.cancel");
    expect(methods).not.toContain("refunds.create");
  });

  it("an already-canceled intent reports reversed without calling Stripe again", async () => {
    const mock = makeStripeMock();
    const rail = StripeRail.fromClient(mock.client);
    const hold = await rail.createHold(25, "task", "agent-1");
    await rail.reversePayment(hold.externalId, 25);
    const before = mock.calls.length;
    const res = await rail.reversePayment(hold.externalId, 25);
    expect(res.status).toBe("reversed");
    expect(mock.calls.slice(before).map((c) => c.method)).toEqual(["paymentIntents.retrieve"]);
  });

  it("StripeMPPRail refunds a succeeded intent the same way", async () => {
    const mock = makeStripeMock();
    const rail = StripeMPPRail.fromClient(mock.client);
    const hold = await rail.createHold(25, "task", "agent-1");
    await rail.capturePayment(hold.externalId, 25);
    const res = await rail.reversePayment(hold.externalId, 25);
    expect(res.status).toBe("refunded");
    const methods = mock.calls.map((c) => c.method);
    expect(methods).toContain("refunds.create");
    expect(methods).not.toContain("paymentIntents.cancel");
  });
});

describe("agent.refund() of a settled Stripe charge", () => {
  it("succeeds end to end and takes the net amount back out of the wallet", async () => {
    const mock = makeStripeMock();
    const agent = makeAgent(StripeRail.fromClient(mock.client));
    try {
      const tx = await agent.charge(50, "settled then refunded");
      const settled = await agent.settle(tx.id);
      expect((await agent.balance()).wallet).toBeCloseTo(settled.netAmount!, 2);

      const refunded = await agent.refund(tx.id);
      expect(refunded.status).toBe("refunded");
      expect(refunded.externalStatus).toBe("refunded");
      expect((await agent.balance()).wallet).toBe(0);
      expect(mock.calls.map((c) => c.method)).toContain("refunds.create");
      expect((await agent.verifyLedger()).balanced).toBe(true);
    } finally {
      agent.destroy();
    }
  });
});

describe("agent.refund() of a DISPUTED charge", () => {
  it("debits the wallet, reverses the ledger and closes the dispute", async () => {
    const mock = makeStripeMock();
    const agent = makeAgent(StripeRail.fromClient(mock.client));
    try {
      const tx = await agent.charge(80, "disputed later");
      const settled = await agent.settle(tx.id);
      const net = settled.netAmount!;
      expect((await agent.balance()).wallet).toBeCloseTo(net, 2);

      const dispute = await agent.dispute(tx.id, "service was not delivered as described");
      expect(dispute.status).toBe("open");
      // Filing a dispute does not move money.
      expect((await agent.balance()).wallet).toBeCloseTo(net, 2);
      const ledgerAfterDispute = (await agent.ledgerBalance()).balance;

      const refunded = await agent.refund(tx.id);
      expect(refunded.status).toBe("refunded");
      expect((await agent.balance()).wallet).toBe(0);

      // The ledger carries the reversal, not just the status flip: the agent
      // account drops by exactly the net amount that was credited at settle.
      const entries = await agent.ledgerEntries(tx.id);
      expect(entries.some((e) => /refund/i.test(e.description))).toBe(true);
      expect((await agent.verifyLedger()).balanced).toBe(true);
      const ledgerAfterRefund = (await agent.ledgerBalance()).balance;
      expect(ledgerAfterDispute - ledgerAfterRefund).toBeCloseTo(net, 2);

      // The open dispute is resolved as refunded so fraud state matches the money.
      const after = agent.fraud.getDispute(dispute.id);
      expect(after?.status).toBe("resolved_refunded");

      // Stripe side: a captured charge was refunded, not cancelled.
      expect(mock.calls.map((c) => c.method)).toContain("refunds.create");
      expect(mock.calls.map((c) => c.method)).not.toContain("paymentIntents.cancel");
    } finally {
      agent.destroy();
    }
  });

  it("without a rail (MockRail) the disputed refund still debits the wallet", async () => {
    const agent = MnemoPay.quick("mock-disputed-refund", { fraud: { settlementHoldMinutes: 0 } });
    const tx = await agent.charge(30, "x");
    const settled = await agent.settle(tx.id);
    await agent.dispute(tx.id, "a valid dispute reason here");
    expect((await agent.balance()).wallet).toBeCloseTo(settled.netAmount!, 2);
    const refunded = await agent.refund(tx.id);
    expect(refunded.status).toBe("refunded");
    expect((await agent.balance()).wallet).toBe(0);
    expect((await agent.reputation()).refundCount).toBe(1);
  });
});
