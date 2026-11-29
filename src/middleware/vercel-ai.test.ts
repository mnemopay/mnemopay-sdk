import { describe, it, expect } from "vitest";
import { governanceMiddleware, governTools, GovernanceError } from "./vercel-ai.js";
import { AuditChain } from "../governance/audit-chain.js";
import { InMemoryApprovalStore } from "../governance/approval.js";
import type { Policy } from "../governance/policy.js";

const policy: Policy = {
  id: "test-vercel",
  version: 1,
  rules: [
    { id: "pay-cap", applies_to: ["tool_call"], target_in: ["pay"], hard_cap_usd: 100, approval_threshold_usd: 20 },
    { id: "no-shell", applies_to: ["tool_call"], target_in: ["shell"], outright_block: true },
    { id: "no-secrets", applies_to: ["tool_call"], arg_pattern_blocks: "sk-[A-Za-z0-9]{8,}" },
  ],
};

const model = { provider: "test", modelId: "fake-1" };
const params = { prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [{ name: "pay" }] };

function v5Result(parts: Array<Record<string, unknown>>) {
  return { content: parts, finishReason: "tool-calls", usage: { inputTokens: 10, outputTokens: 5 } };
}

describe("governanceMiddleware (AI SDK v5 shape)", () => {
  it("keeps allowed tool calls and audits them", async () => {
    const chain = new AuditChain();
    const mw = governanceMiddleware({ policy, chain, estimateUsd: (n, i: any) => (n === "pay" ? Number(i.usd) : 0) });
    const result = await mw.wrapGenerate({
      params, model,
      doGenerate: async () => v5Result([
        { type: "text", text: "paying" },
        { type: "tool-call", toolCallId: "c1", toolName: "pay", input: JSON.stringify({ usd: 5 }) },
      ]),
    });
    expect(result.content?.map((p) => p.type)).toEqual(["text", "tool-call"]);
    const kinds = chain.events().map((e) => e.kind);
    expect(kinds).toContain("governance.llm_call.allowed");
    expect(kinds).toContain("governance.tool_call.allowed");
    expect(kinds).toContain("llm.call.end");
    // redacted by default: no raw prompt in the chain
    const start = chain.events().find((e) => e.kind === "llm.call.start")!;
    expect(start.payload.prompt).toBeUndefined();
    expect(typeof start.payload.prompt_sha256).toBe("string");
  });

  it("removes a tool call over the hard cap and tells the model why", async () => {
    const chain = new AuditChain();
    const decisions: string[] = [];
    const mw = governanceMiddleware({
      policy, chain,
      estimateUsd: (n, i: any) => (n === "pay" ? Number(i.usd) : 0),
      onDecision: (d) => decisions.push(`${d.stage}:${d.outcome}`),
    });
    const result = await mw.wrapGenerate({
      params, model,
      doGenerate: async () => v5Result([
        { type: "tool-call", toolCallId: "c1", toolName: "pay", input: JSON.stringify({ usd: 500 }) },
      ]),
    });
    expect(result.content?.filter((p) => p.type === "tool-call")).toHaveLength(0);
    const text = result.content?.find((p) => p.type === "text") as { text: string };
    expect(text.text).toMatch(/blocked by policy/);
    expect(decisions).toEqual(["llm_call:allowed", "tool_call:blocked"]);
    const blocked = chain.events().find((e) => e.kind === "governance.tool_call.blocked")!;
    expect(blocked.payload.matched).toBe("pay-cap");
    expect(blocked.payload.tool_call_id).toBe("c1");
  });

  it("parks a call over the approval threshold in the approval store", async () => {
    const approvals = new InMemoryApprovalStore();
    const mw = governanceMiddleware({ policy, approvals, estimateUsd: (n, i: any) => (n === "pay" ? Number(i.usd) : 0) });
    const result = await mw.wrapGenerate({
      params, model,
      doGenerate: async () => v5Result([
        { type: "tool-call", toolCallId: "c2", toolName: "pay", input: JSON.stringify({ usd: 50 }) },
      ]),
    });
    const text = result.content?.find((p) => p.type === "text") as { text: string };
    expect(text.text).toMatch(/needs human approval \(request /);
    expect(approvals.pending()).toHaveLength(1);
    expect(approvals.pending()[0].action.target).toBe("pay");
  });

  it("fails closed on needs_approval when no approval store is configured", async () => {
    const chain = new AuditChain();
    const mw = governanceMiddleware({ policy, chain, estimateUsd: () => 50 });
    const result = await mw.wrapGenerate({
      params, model,
      doGenerate: async () => v5Result([{ type: "tool-call", toolCallId: "c3", toolName: "pay", input: "{}" }]),
    });
    expect(result.content?.filter((p) => p.type === "tool-call")).toHaveLength(0);
    expect(chain.events().some((e) => e.kind === "governance.tool_call.blocked")).toBe(true);
  });

  it("blocks on argument patterns (secret in tool input)", async () => {
    const mw = governanceMiddleware({ policy });
    const result = await mw.wrapGenerate({
      params, model,
      doGenerate: async () => v5Result([
        { type: "tool-call", toolCallId: "c4", toolName: "http", input: JSON.stringify({ header: "sk-ABCDEFGH1234" }) },
      ]),
    });
    expect(result.content?.filter((p) => p.type === "tool-call")).toHaveLength(0);
  });

  it("filters blocked tool-call parts out of a stream and drops their follow-ups", async () => {
    const parts = [
      { type: "text-delta", id: "t1", delta: "ok " },
      { type: "tool-call", toolCallId: "s1", toolName: "shell", input: JSON.stringify({ cmd: "rm -rf /" }) },
      { type: "tool-result", toolCallId: "s1", output: "gone" },
      { type: "tool-call", toolCallId: "s2", toolName: "pay", input: JSON.stringify({ usd: 1 }) },
      { type: "finish", finishReason: "tool-calls", usage: { inputTokens: 1, outputTokens: 1 } },
    ];
    const stream = new ReadableStream<Record<string, unknown>>({
      start(c) {
        for (const p of parts) c.enqueue(p);
        c.close();
      },
    });
    const chain = new AuditChain();
    const mw = governanceMiddleware({ policy, chain, estimateUsd: () => 1 });
    const out = await mw.wrapStream({ params, model, doStream: async () => ({ stream }) });
    const seen: Array<Record<string, unknown>> = [];
    const reader = out.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      seen.push(value);
    }
    const toolCalls = seen.filter((p) => p.type === "tool-call").map((p) => p.toolName);
    expect(toolCalls).toEqual(["pay"]);
    expect(seen.some((p) => p.type === "tool-result")).toBe(false);
    expect(seen.some((p) => p.type === "text-delta" && String(p.delta).includes("blocked by policy"))).toBe(true);
    expect(seen.at(-1)?.type).toBe("finish");
    const end = chain.events().find((e) => e.kind === "llm.call.end")!;
    expect(end.payload.tool_calls_removed).toBe(1);
  });

  it("throws GovernanceError when the llm_call itself is blocked", async () => {
    const strict: Policy = {
      id: "no-llm", version: 1,
      rules: [{ id: "deny-model", applies_to: ["llm_call"], target_pattern: "test/.*", outright_block: true }],
    };
    const mw = governanceMiddleware({ policy: strict });
    await expect(mw.wrapGenerate({ params, model, doGenerate: async () => v5Result([]) })).rejects.toBeInstanceOf(GovernanceError);
  });

  it("handles the AI SDK v4 result shape (toolCalls + args)", async () => {
    const mw = governanceMiddleware({ policy });
    const result = await mw.wrapGenerate({
      params, model,
      doGenerate: async () => ({
        text: "running",
        toolCalls: [
          { type: "tool-call", toolCallId: "v1", toolName: "shell", args: JSON.stringify({ cmd: "ls" }) },
          { type: "tool-call", toolCallId: "v2", toolName: "search", args: JSON.stringify({ q: "x" }) },
        ],
        finishReason: "tool-calls",
      }),
    });
    expect(result.toolCalls?.map((t) => t.toolName)).toEqual(["search"]);
    expect(result.text).toMatch(/running\n\[MnemoPay governance\] tool "shell" was blocked/);
  });
});

describe("governTools", () => {
  it("enforces at execution time and returns a structured refusal by default", async () => {
    const chain = new AuditChain();
    let ran = 0;
    const tools = governTools(
      {
        pay: { description: "pay", execute: async (input: any) => { ran += 1; return { paid: input.usd }; } },
        shell: { description: "shell", execute: async () => { ran += 1; return "ok"; } },
        clientOnly: { description: "no execute" },
      },
      { policy, chain, estimateUsd: (n, i: any) => (n === "pay" ? Number(i.usd) : 0) },
    );
    const ok = await tools.pay.execute!({ usd: 5 }, { toolCallId: "e1" });
    expect(ok).toEqual({ paid: 5 });
    const refused = (await tools.shell.execute!({ cmd: "ls" }, { toolCallId: "e2" })) as { error: string; governance: { outcome: string } };
    expect(refused.governance.outcome).toBe("blocked");
    expect(refused.error).toMatch(/blocked by policy/);
    expect(ran).toBe(1);
    expect(tools.clientOnly.execute).toBeUndefined();
    const kinds = chain.events().map((e) => e.kind);
    expect(kinds).toContain("governance.tool_execute.allowed");
    expect(kinds).toContain("tool.execute.end");
    expect(kinds).toContain("governance.tool_execute.blocked");
  });

  it("can throw instead", async () => {
    const tools = governTools({ shell: { execute: async () => "ok" } }, { policy, onBlocked: "throw" });
    await expect(tools.shell.execute!({})).rejects.toBeInstanceOf(GovernanceError);
  });

  it("records tool errors without swallowing them", async () => {
    const chain = new AuditChain();
    const tools = governTools({ search: { execute: async () => { throw new Error("upstream down"); } } }, { policy, chain });
    await expect(tools.search.execute!({ q: "x" })).rejects.toThrow("upstream down");
    const err = chain.events().find((e) => e.kind === "tool.execute.error")!;
    expect(err.payload.error).toBe("upstream down");
  });
});
