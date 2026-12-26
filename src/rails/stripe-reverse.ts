/**
 * Reverse a Stripe PaymentIntent, whatever state it is in.
 *
 * Stripe has two different operations for "give the money back":
 *   - `paymentIntents.cancel`  — releases an UNCAPTURED hold
 *     (requires_capture / requires_payment_method / ...). It throws on a
 *     captured intent: "You cannot cancel this PaymentIntent because it has a
 *     status of succeeded".
 *   - `refunds.create`         — returns money for a CAPTURED (succeeded)
 *     intent, i.e. a settled MnemoPay charge.
 *
 * `reversePayment()` used to call `cancel` unconditionally, so refunding any
 * settled Stripe charge threw. Shared by StripeRail and StripeMPPRail.
 */

import type { PaymentRailResult } from "./index.js";

export async function reverseStripePaymentIntent(
  stripe: any,
  externalId: string,
  amount: number,
): Promise<PaymentRailResult> {
  const intent = await stripe.paymentIntents.retrieve(externalId);
  const status: string | undefined = intent?.status;

  if (status === "succeeded") {
    const requestedCents = Math.round(amount * 100);
    const receivedCents = typeof intent.amount_received === "number" && intent.amount_received > 0
      ? intent.amount_received
      : requestedCents;
    const params: Record<string, unknown> = { payment_intent: externalId };
    // Omit `amount` for a full refund; Stripe rejects an amount above what
    // was captured, so a partial refund is capped at the captured total.
    const partial = requestedCents > 0 && requestedCents < receivedCents;
    if (partial) params.amount = requestedCents;
    const refundCents = partial ? requestedCents : receivedCents;

    const refund = await stripe.refunds.create(params, {
      idempotencyKey: `refund_${externalId}_${refundCents}`,
    });
    const refundStatus: string = refund?.status ?? "pending";
    if (refundStatus === "failed" || refundStatus === "canceled") {
      throw new Error(
        `Stripe refund ${refund?.id ?? ""} for ${externalId} ${refundStatus}` +
        (refund?.failure_reason ? ` (${refund.failure_reason})` : ""),
      );
    }
    return {
      externalId,
      // "pending" refunds complete asynchronously at the bank; the charge is
      // already reversed from Stripe's point of view.
      status: refundStatus === "succeeded" ? "refunded" : "refund_pending",
      receiptId: refund?.id,
    };
  }

  if (status === "canceled") {
    return { externalId, status: "reversed" };
  }

  const canceled = await stripe.paymentIntents.cancel(externalId);
  return {
    externalId: canceled.id ?? externalId,
    status: canceled.status === "canceled" ? "reversed" : canceled.status,
  };
}
