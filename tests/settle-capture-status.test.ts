/**
 * settle() must not credit the wallet when the payment rail says the payment
 * did not go through.
 *
 * Before this test, settle() captured on the rail, stored whatever status came
 * back on tx.externalStatus, and then moved the net amount into the wallet
 * regardless. Paystack reports "failed"/"abandoned" for a declined or
 * abandoned checkout and Lightning reports "pending" for an unpaid invoice —
 * every one of those credited real wallet balance for money that never
 * arrived.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  MnemoPay,
  PaystackRail,
  LightningRail,
  RailCaptureError,
  isRailCaptureSettled,
  type PaymentRail,
  type PaymentRailResult,
} from "../src/index.js";

/** Minimal rail whose capture reports a configurable status. */
function railReporting(captureStatus: string): PaymentRail {
  let n = 0;
  return {
    name: "fake",
    async createHold(): Promise<PaymentRailResult> {
      return { externalId: `hold_${++n}`, status: "held" };
    },
    async capturePayment(externalId: string): Promise<PaymentRailResult> {
      return { externalId, status: captureStatus };
    },
    async reversePayment(externalId: string): Promise<PaymentRailResult> {
      return { externalId, status: "reversed" };
    },
  };
}

// MnemoPayLite only stores externalId (and therefore only talks to the rail on
// settle) when persistence is on. Point it at a scratch dir.
function makeAgent(rail: PaymentRail) {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mnemopay-capture-"));
  const agent = MnemoPay.quick(`agent-${Math.random().toString(36).slice(2)}`, {
    paymentRail: rail,
    fraud: { settlementHoldMinutes: 0 },
  });
  agent.enablePersistence(dir);
  return agent;
}

describe("isRailCaptureSettled", () => {
  it("accepts the terminal success statuses every bundled rail emits", () => {
    for (const s of ["captured", "succeeded", "success", "settled", "paid", "completed", "complete", "SUCCEEDED"]) {
      expect(isRailCaptureSettled(s), s).toBe(true);
    }
  });

  it("rejects failure, pending and unknown statuses", () => {
    for (const s of ["failed", "abandoned", "pending", "reversed", "requires_payment_method", "processing", "", undefined, null]) {
      expect(isRailCaptureSettled(s as any), String(s)).toBe(false);
    }
  });
});

describe("settle() — rail reports the payment did not happen", () => {
  it.each([
    ["Paystack-style 'failed'", "failed"],
    ["Paystack-style 'abandoned'", "abandoned"],
    ["Lightning-style unpaid invoice 'pending'", "pending"],
    ["Stripe-style 'requires_payment_method'", "requires_payment_method"],
  ])("%s: wallet is NOT credited and the charge stays pending", async (_label, status) => {
    const agent = makeAgent(railReporting(status));
    try {
      const tx = await agent.charge(40, "paid task");
      await expect(agent.settle(tx.id)).rejects.toBeInstanceOf(RailCaptureError);

      const bal = await agent.balance();
      expect(bal.wallet).toBe(0);
      const [after] = (await agent.history(5)).filter((t) => t.id === tx.id);
      expect(after.status).toBe("pending");
      expect(after.externalStatus).toBe(status);
      // Nothing was settled in the ledger and it still balances.
      const summary = await agent.verifyLedger();
      expect(summary.balanced).toBe(true);
      expect((await agent.reputation()).settledCount).toBe(0);
    } finally {
      agent.destroy();
    }
  });

  // The success status each bundled rail actually returns: MockRail/Lightning/x402
  // "captured", Stripe "succeeded", Paystack "success", AP2 "settled".
  it.each(["captured", "succeeded", "success", "settled"])(
    "a rail reporting %s settles and credits the wallet",
    async (okStatus) => {
      const agent = makeAgent(railReporting(okStatus));
      try {
        const tx = await agent.charge(25, "paid work");
        const settled = await agent.settle(tx.id);
        expect(settled.status).toBe("completed");
        expect(settled.externalStatus).toBe(okStatus);
        expect(settled.netAmount).toBeGreaterThan(0);
        expect((await agent.balance()).wallet).toBeCloseTo(settled.netAmount!, 2);
      } finally {
        agent.destroy();
      }
    },
  );

  it("a confirmed capture still credits the wallet exactly once", async () => {
    const agent = makeAgent(railReporting("captured"));
    try {
      const tx = await agent.charge(40, "paid task");
      const settled = await agent.settle(tx.id);
      expect(settled.status).toBe("completed");
      const bal = await agent.balance();
      expect(bal.wallet).toBeCloseTo(settled.netAmount!, 2);
      expect(bal.wallet).toBeGreaterThan(0);
    } finally {
      agent.destroy();
    }
  });

  it("the unconfirmed charge can be settled later once the rail confirms", async () => {
    let status = "pending";
    const rail: PaymentRail = {
      ...railReporting("pending"),
      async capturePayment(externalId: string) {
        return { externalId, status };
      },
    };
    const agent = makeAgent(rail);
    try {
      const tx = await agent.charge(10, "invoice");
      await expect(agent.settle(tx.id)).rejects.toThrow(/pending/);
      expect((await agent.balance()).wallet).toBe(0);
      status = "captured";
      const settled = await agent.settle(tx.id);
      expect(settled.status).toBe("completed");
      expect((await agent.balance()).wallet).toBeCloseTo(settled.netAmount!, 2);
    } finally {
      agent.destroy();
    }
  });
});

describe("settle() with the real PaystackRail and LightningRail", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("Paystack verify says 'failed' → RailCaptureError, wallet untouched", async () => {
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.includes("/transaction/initialize")) {
        return new Response(JSON.stringify({ status: true, data: { authorization_url: "https://checkout.paystack.com/x", access_code: "ac_x" } }), { status: 200 });
      }
      if (u.includes("/transaction/verify/")) {
        return new Response(JSON.stringify({ status: true, data: { status: "failed", amount: 4000, currency: "NGN", gateway_response: "Declined" } }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${u}`);
    }) as any;

    const rail = new PaystackRail("sk_test_fake", { currency: "NGN" });
    const agent = makeAgent(rail);
    try {
      const tx = await agent.charge(40, "ride");
      const err = await agent.settle(tx.id).catch((e) => e);
      expect(err).toBeInstanceOf(RailCaptureError);
      expect(err.railName).toBe("paystack");
      expect((await agent.balance()).wallet).toBe(0);
      expect((await agent.history(5)).find((t) => t.id === tx.id)?.status).toBe("pending");
    } finally {
      agent.destroy();
    }
  });

  it("Lightning invoice not settled → RailCaptureError, wallet untouched", async () => {
    globalThis.fetch = (async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith("/v1/invoices") && init?.method === "POST") {
        return new Response(JSON.stringify({ r_hash: "abc+/=", payment_request: "lnbc1..." }), { status: 200 });
      }
      if (u.includes("/v1/invoice/")) {
        return new Response(JSON.stringify({ settled: false, payment_request: "lnbc1..." }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${u}`);
    }) as any;

    const rail = new LightningRail("https://lnd.example.com", "deadbeef", 60000);
    const agent = makeAgent(rail);
    try {
      const tx = await agent.charge(12, "l402 call");
      const err = await agent.settle(tx.id).catch((e) => e);
      expect(err).toBeInstanceOf(RailCaptureError);
      expect(err.railName).toBe("lightning");
      expect((await agent.balance()).wallet).toBe(0);
      expect((await agent.history(5)).find((t) => t.id === tx.id)?.status).toBe("pending");
    } finally {
      agent.destroy();
    }
  });
});
