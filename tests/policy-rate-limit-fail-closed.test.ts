/**
 * Review 2026-12-22 finding G7: a `rate_limit` rule evaluated without a
 * rate counter was silently skipped (max 1/minute -> [true, true, true]),
 * and the counter recorded attempts that a LATER rule in the same evaluation
 * then blocked, so blocked attempts used up the caller's budget.
 */
import { describe, expect, it } from "vitest";
import { compilePolicy, evaluateAction, InMemoryRateCounter } from "../src/governance/policy.js";
import type { Policy } from "../src/governance/policy.js";

const rateOnly: Policy = {
  id: "rate", version: 1,
  rules: [{ id: "one-per-minute", applies_to: ["tool_call"], rate_limit: { window: "minute", max: 1 } }],
};

describe("G7: rate_limit fails closed and counts only attempts that get through", () => {
  it("a rate_limit rule with no counter blocks instead of being ignored", () => {
    const compiled = compilePolicy(rateOnly);
    const results = [1, 2, 3].map(() => evaluateAction(compiled, { kind: "tool_call", target: "search" }));
    for (const v of results) {
      expect("allowed" in v && v.allowed).toBe(false);
      if ("reason" in v) expect(v.reason).toBe("rate_limit_unenforceable");
    }
  });

  it("with a counter the limit still works: [allowed, blocked, blocked]", () => {
    const compiled = compilePolicy(rateOnly);
    const counter = new InMemoryRateCounter();
    const allowed = [1, 2, 3].map(() => {
      const v = evaluateAction(compiled, { kind: "tool_call", target: "search" }, { rate_counter: counter });
      return "allowed" in v && v.allowed === true;
    });
    expect(allowed).toEqual([true, false, false]);
  });

  it("attempts blocked by a later rule do not consume the rate budget", () => {
    const compiled = compilePolicy({
      id: "rate+block", version: 1,
      rules: [
        { id: "two-per-minute", applies_to: ["tool_call"], rate_limit: { window: "minute", max: 2 } },
        { id: "no-secrets", applies_to: ["tool_call"], arg_pattern_blocks: "SECRET" },
      ],
    });
    const counter = new InMemoryRateCounter();
    const at = new Date("2026-12-22T12:00:00Z");
    const ev = (args_text: string) =>
      evaluateAction(compiled, { kind: "tool_call", target: "send", args_text, at }, { rate_counter: counter });
    for (let i = 0; i < 3; i++) {
      const v = ev("SECRET token");
      if ("reason" in v) expect(v.reason).toBe("arg_pattern");
    }
    const ok1 = ev("hello");
    const ok2 = ev("hello");
    const third = ev("hello");
    expect("allowed" in ok1 && ok1.allowed).toBe(true);
    expect("allowed" in ok2 && ok2.allowed).toBe(true);
    if ("reason" in third) expect(third.reason).toBe("rate_limit");
    expect("allowed" in third && third.allowed).toBe(false);
  });

  it("needs_approval attempts do count (they may still go ahead)", () => {
    const compiled = compilePolicy({
      id: "rate+approval", version: 1,
      rules: [
        { id: "one-per-minute", applies_to: ["payment"], rate_limit: { window: "minute", max: 1 } },
        { id: "approve-over-10", applies_to: ["payment"], approval_threshold_usd: 10 },
      ],
    });
    const counter = new InMemoryRateCounter();
    const at = new Date("2026-12-22T12:00:00Z");
    const first = evaluateAction(compiled, { kind: "payment", target: "pay", estimated_usd: 50, at }, { rate_counter: counter });
    expect("needs_approval" in first).toBe(true);
    const second = evaluateAction(compiled, { kind: "payment", target: "pay", estimated_usd: 5, at }, { rate_counter: counter });
    if ("reason" in second) expect(second.reason).toBe("rate_limit");
  });
});
