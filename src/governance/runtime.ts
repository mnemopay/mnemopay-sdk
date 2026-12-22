/**
 * FiscalGate mission runtime. Folded from praetor/packages/core/src/runtime.ts
 * (commit 06a5aec) on 2026-05-06.
 *
 * runMission() is the FiscalGate primitive: every charter run reserves the
 * full budget up-front, runs the agent loop, and only settles the actual
 * spend at the end. Over-budget runs return status=halted with the budget
 * released. Errors return status=error with the budget released.
 *
 * IMPORTANT — the budget check is POST-HOC. `runMission` compares the
 * agent's reported `spentUsd` with `budget.maxUsd` only after `agents.run()`
 * returns. It cannot stop spend that happens inside the agent loop, and on
 * `halted` nothing is clawed back: the hold is released and the overspend is
 * reported. To cap spend as it happens, enforce inside the loop (e.g. route
 * every paid call through `evaluateAction` / a rail that draws from the hold).
 *
 * Fails closed: a budget that is not a finite number >= 0 is refused before
 * anything is reserved, and a `spentUsd` that is not a finite number >= 0 is
 * never settled (status=error, hold released).
 */

import { charterBudgetError, isValidUsdAmount, type Charter } from "./charter.js";

export interface MissionResult {
  charterName: string;
  status: "ok" | "halted" | "error";
  /** Settled spend for `ok`, reported spend for `halted`, 0 for `error`. */
  spentUsd: number;
  outputs: string[];
  auditDigest: string;
  startedAt: string;
  finishedAt: string;
  /** Why the mission ended in `error`, when known. */
  error?: string;
}

export interface MissionContext {
  charter: Charter;
  payments: {
    reserve: (usd: number) => Promise<{ holdId: string }>;
    settle: (holdId: string, usd: number) => Promise<void>;
    release?: (holdId: string) => Promise<void>;
  };
  agents: { run: (charter: Charter, signal?: AbortSignal) => Promise<{ outputs: string[]; spentUsd: number }> };
  audit: { record: (event: string, data: Record<string, unknown>) => void; finalize: () => string };
  signal?: AbortSignal;
}

export async function runMission(ctx: MissionContext): Promise<MissionResult> {
  const startedAt = new Date().toISOString();
  const errorResult = (error: string): MissionResult => ({
    charterName: ctx.charter.name,
    status: "error",
    spentUsd: 0,
    outputs: [],
    auditDigest: ctx.audit.finalize(),
    startedAt,
    finishedAt: new Date().toISOString(),
    error,
  });

  ctx.audit.record("mission.start", { charter: ctx.charter.name, budget: ctx.charter.budget });

  // Fail closed before reserving anything: NaN/negative/Infinity budgets
  // used to sail through and settle whatever the agent reported.
  const budgetError = charterBudgetError(ctx.charter.budget);
  if (budgetError) {
    ctx.audit.record("mission.rejected", { reason: budgetError });
    return errorResult(budgetError);
  }
  if (ctx.signal?.aborted) throw new Error("Mission aborted");

  const hold = await ctx.payments.reserve(ctx.charter.budget.maxUsd);
  ctx.audit.record("budget.reserved", { holdId: hold.holdId, maxUsd: ctx.charter.budget.maxUsd });
  if (ctx.signal?.aborted) {
    // Previously threw here with the hold still outstanding.
    ctx.audit.record("mission.aborted", { holdId: hold.holdId });
    await ctx.payments.release?.(hold.holdId);
    throw new Error("Mission aborted");
  }

  let result;
  try {
    result = await ctx.agents.run(ctx.charter, ctx.signal);
  } catch (e) {
    ctx.audit.record("mission.error", { error: (e as Error).message });
    await ctx.payments.release?.(hold.holdId);
    return errorResult((e as Error).message);
  }

  const spent = result?.spentUsd;
  if (!isValidUsdAmount(spent)) {
    // Never settle NaN / negative / Infinity / non-number spend.
    const msg = `agent reported invalid spentUsd: ${String(spent)}`;
    ctx.audit.record("mission.error", { error: msg, reportedSpentUsd: String(spent) });
    await ctx.payments.release?.(hold.holdId);
    return errorResult(msg);
  }

  if (spent > ctx.charter.budget.maxUsd) {
    ctx.audit.record("budget.exceeded", { spentUsd: spent, maxUsd: ctx.charter.budget.maxUsd });
    await ctx.payments.release?.(hold.holdId);
    return {
      charterName: ctx.charter.name,
      status: "halted",
      spentUsd: spent,
      outputs: result.outputs,
      auditDigest: ctx.audit.finalize(),
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }
  try {
    await ctx.payments.settle(hold.holdId, spent);
  } catch (e) {
    // Never leave the hold outstanding on a failed settle (mirrors the
    // 2026-10-28 mnemopay-computer FiscalGate fix). Release is best-effort; the
    // settle error is what the caller needs, so it is rethrown.
    ctx.audit.record("settle.failed", { holdId: hold.holdId, spentUsd: spent, error: (e as Error).message });
    try {
      await ctx.payments.release?.(hold.holdId);
    } catch {
      /* best-effort */
    }
    throw e;
  }
  ctx.audit.record("mission.complete", { outputs: result.outputs.length, spentUsd: spent });
  return {
    charterName: ctx.charter.name,
    status: "ok",
    spentUsd: spent,
    outputs: result.outputs,
    auditDigest: ctx.audit.finalize(),
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}
