/**
 * Review of PR #53, item 6: once evaluateAction fails closed on a rate_limit
 * rule without a counter, runSkill (which passed none) blocked every action
 * governed by such a rule, e.g. the EU AI Act preset's llm_call rate cap.
 */
import { describe, expect, it } from "vitest";
import { runSkill, type MnemoSkill } from "../src/skills/skill.js";
import { EU_AI_ACT_POLICY_V1 } from "../src/governance/policies/eu-ai-act.js";
import { InMemoryRateCounter } from "../src/governance/policy.js";

const llmSkill = (calls: number): MnemoSkill => ({
  id: "s", name: "s", purpose: "p", version: "1.0.0", owner: "o",
  permissions: { spend_limit_usd: 100 },
  run(ctx: any) {
    let last: any;
    for (let i = 0; i < calls; i++) { last = ctx.act({ kind: "llm_call", target: "claude" }); if (!last.allowed) break; }
    return last;
  },
} as MnemoSkill);

describe("runSkill rate limits", () => {
  it("an extraPolicy rate_limit is enforced with a default counter instead of blocking everything", async () => {
    const r = await runSkill(llmSkill(1), {}, { extraPolicy: EU_AI_ACT_POLICY_V1 });
    expect(r.ok).toBe(true);
    expect((r.output as any).allowed).toBe(true);
  });

  it("a shared rateCounter carries the limit across runs", async () => {
    const rateCounter = new InMemoryRateCounter();
    const first = await runSkill(llmSkill(60), {}, { extraPolicy: EU_AI_ACT_POLICY_V1, rateCounter });
    expect((first.output as any).allowed).toBe(true);
    const second = await runSkill(llmSkill(1), {}, { extraPolicy: EU_AI_ACT_POLICY_V1, rateCounter });
    expect((second.output as any)?.allowed ?? false).toBe(false);
  });
});
