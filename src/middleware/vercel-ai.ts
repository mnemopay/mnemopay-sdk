/**
 * Vercel AI SDK governance middleware.
 *
 * Two entry points, both dependency-free (structural types only, so this file
 * compiles and runs without the `ai` package installed):
 *
 *  1. `governanceMiddleware(opts)` — a `LanguageModelMiddleware` for
 *     `wrapLanguageModel({ model, middleware })`. Before every generate/stream
 *     call it evaluates an `llm_call` action against the policy; after the
 *     model answers it evaluates every tool call the model asked for, removes
 *     the ones the policy blocks (or parks for approval), and tells the model
 *     why in a text part so the agent loop can recover. Every decision is an
 *     `AuditChain` event.
 *
 *  2. `governTools(tools, opts)` — wraps the `execute` of each AI SDK tool so
 *     the same policy is enforced at execution time. This is the layer that
 *     actually stops a side effect; the middleware is the layer that keeps the
 *     model honest and the audit trail complete. Use both.
 *
 * Works with AI SDK v5 (`specificationVersion: "v2"`: `content` parts, tool
 * `input` as a JSON string) and v4 (`middlewareVersion: "v1"`: `toolCalls`
 * with `args`). Streams are filtered part-by-part; a blocked `tool-call` part
 * is replaced by a `text-delta` explaining the refusal.
 *
 * Usage:
 *   import { wrapLanguageModel, generateText, tool } from "ai";
 *   import { openai } from "@ai-sdk/openai";
 *   import { AuditChain, InMemoryApprovalStore, defaultEuAiActPolicy } from "@mnemopay/sdk";
 *   import { governanceMiddleware, governTools } from "@mnemopay/sdk/middleware/vercel-ai";
 *
 *   const chain = new AuditChain({ path: "./audit/agent.jsonl", strict: true });
 *   const approvals = new InMemoryApprovalStore();
 *   const gov = { policy: defaultEuAiActPolicy(), chain, approvals,
 *                 estimateUsd: (name, input) => name === "pay" ? Number((input as any).usd ?? 0) : 0 };
 *
 *   const model = wrapLanguageModel({ model: openai("gpt-4o"), middleware: governanceMiddleware(gov) });
 *   const tools = governTools({ pay: tool({ ... }) }, gov);
 *   await generateText({ model, tools, prompt: "..." });
 */

import { createHash } from "node:crypto";
import {
  compilePolicy,
  evaluateAction,
  InMemoryRateCounter,
  type CompiledPolicy,
  type Policy,
  type PolicyAction,
  type PolicyVerdict,
} from "../governance/policy.js";
import { routeVerdict, type ApprovalStore } from "../governance/approval.js";
import type { AuditChain } from "../governance/audit-chain.js";

// ---------------------------------------------------------------------------
// Options + decisions
// ---------------------------------------------------------------------------

export interface GovernanceDecision {
  /** Which gate produced the decision. */
  stage: "llm_call" | "tool_call" | "tool_execute";
  action: PolicyAction;
  verdict: PolicyVerdict;
  outcome: "allowed" | "blocked" | "pending";
  /** Approval id when `outcome === "pending"`. */
  approval_id?: string;
  reason?: string;
  tool_call_id?: string;
}

export interface GovernanceOptions {
  /** Policy to enforce. A plain `Policy` is compiled once. */
  policy: Policy | CompiledPolicy;
  /** Audit sink. When omitted nothing is recorded (decisions still apply). */
  chain?: AuditChain;
  /**
   * Where `needs_approval` verdicts are parked. Without a store a verdict
   * that needs approval is treated as blocked (fail closed).
   */
  approvals?: ApprovalStore;
  /** Estimated USD cost of a tool call; drives caps/thresholds. Default 0. */
  estimateUsd?: (toolName: string, input: unknown) => number;
  /** Maps a tool name to a policy action kind. Default `tool_call`. */
  kindFor?: (toolName: string, input: unknown) => PolicyAction["kind"];
  /** ISO 2-letter locale for geo rules. */
  locale?: string;
  /** Observer for every decision (logging, metrics, UI). */
  onDecision?: (decision: GovernanceDecision) => void;
  /**
   * When true (default) prompts, tool inputs and outputs are hashed, not
   * stored, in audit events. Set false only for debugging.
   */
  redact?: boolean;
  /** Shared rate counter for `rate_limit` rules. Defaults to a private one. */
  rateCounter?: InMemoryRateCounter;
}

export class GovernanceError extends Error {
  readonly decision: GovernanceDecision;
  constructor(decision: GovernanceDecision) {
    super(
      decision.outcome === "pending"
        ? `MnemoPay governance: ${decision.action.kind} "${decision.action.target}" needs approval (${decision.approval_id ?? "no store"}): ${decision.reason ?? ""}`.trim()
        : `MnemoPay governance: ${decision.action.kind} "${decision.action.target}" blocked: ${decision.reason ?? ""}`.trim(),
    );
    this.name = "GovernanceError";
    this.decision = decision;
  }
}

// ---------------------------------------------------------------------------
// Structural types for the AI SDK (no import of `ai`).
// ---------------------------------------------------------------------------

interface ToolCallPart {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  /** v5 */
  input?: unknown;
  /** v4 */
  args?: unknown;
  [key: string]: unknown;
}

interface GenerateResultLike {
  /** v5 */
  content?: Array<Record<string, unknown>>;
  /** v4 */
  text?: string;
  toolCalls?: ToolCallPart[];
  finishReason?: string;
  [key: string]: unknown;
}

interface StreamResultLike {
  stream: ReadableStream<Record<string, unknown>>;
  [key: string]: unknown;
}

interface ModelLike {
  modelId?: string;
  provider?: string;
  [key: string]: unknown;
}

interface WrapArgs<TResult> {
  doGenerate?: () => PromiseLike<TResult>;
  doStream?: () => PromiseLike<TResult>;
  params: Record<string, unknown>;
  model: ModelLike;
}

export interface GovernanceMiddleware {
  specificationVersion: "v2";
  middlewareVersion: "v1";
  wrapGenerate: (args: WrapArgs<GenerateResultLike>) => Promise<GenerateResultLike>;
  wrapStream: (args: WrapArgs<StreamResultLike>) => Promise<StreamResultLike>;
}

// ---------------------------------------------------------------------------
// Core evaluator shared by middleware + tool wrapper
// ---------------------------------------------------------------------------

class Governor {
  private readonly compiled: CompiledPolicy;
  private readonly rate: InMemoryRateCounter;
  constructor(private readonly opts: GovernanceOptions) {
    this.compiled = "rules" in opts.policy && !("evaluate" in opts.policy) && !isCompiled(opts.policy)
      ? compilePolicy(opts.policy as Policy)
      : (opts.policy as CompiledPolicy);
    this.rate = opts.rateCounter ?? new InMemoryRateCounter();
  }

  get policyId(): string {
    const p = this.compiled as unknown as { id?: string; policy?: { id?: string; version?: number }; version?: number };
    return `${p.id ?? p.policy?.id ?? "policy"}@${p.version ?? p.policy?.version ?? "?"}`;
  }

  decide(stage: GovernanceDecision["stage"], action: PolicyAction, tool_call_id?: string): GovernanceDecision {
    const verdict = evaluateAction(this.compiled, action, { rate_counter: this.rate });
    let decision: GovernanceDecision;
    if ("needs_approval" in verdict) {
      if (this.opts.approvals) {
        const routed = routeVerdict(this.opts.approvals, action, verdict);
        decision = {
          stage, action, verdict, outcome: "pending", tool_call_id,
          approval_id: routed.allowed ? undefined : routed.approval_id,
          reason: verdict.reason,
        };
      } else {
        decision = { stage, action, verdict, outcome: "blocked", tool_call_id, reason: `${verdict.reason} (no approval store configured; failing closed)` };
      }
    } else if (verdict.allowed) {
      decision = { stage, action, verdict, outcome: "allowed", tool_call_id };
    } else {
      decision = { stage, action, verdict, outcome: "blocked", tool_call_id, reason: verdict.reason };
    }
    this.record(decision);
    this.opts.onDecision?.(decision);
    return decision;
  }

  record(decision: GovernanceDecision): void {
    if (!this.opts.chain) return;
    const redact = this.opts.redact !== false;
    this.opts.chain.emit(`governance.${decision.stage}.${decision.outcome}`, {
      policy: this.policyId,
      kind: decision.action.kind,
      target: decision.action.target,
      estimated_usd: decision.action.estimated_usd ?? 0,
      args_sha256: decision.action.args_text ? sha256(decision.action.args_text) : undefined,
      args_text: redact ? undefined : decision.action.args_text,
      matched: "matched_rules" in decision.verdict ? decision.verdict.matched_rules : decision.verdict.matched_rule,
      reason: decision.reason,
      approval_id: decision.approval_id,
      tool_call_id: decision.tool_call_id,
      latency_ns: decision.verdict.latency_ns,
    });
  }

  emit(kind: string, payload: Record<string, unknown>): void {
    this.opts.chain?.emit(kind, payload);
  }

  toolAction(toolName: string, input: unknown): PolicyAction {
    const args_text = typeof input === "string" ? input : safeJson(input);
    return {
      kind: this.opts.kindFor?.(toolName, input) ?? "tool_call",
      target: toolName,
      estimated_usd: this.opts.estimateUsd?.(toolName, input) ?? 0,
      args_text,
      locale: this.opts.locale,
    };
  }
}

function isCompiled(p: unknown): boolean {
  // compilePolicy() output carries pre-compiled matchers; a raw Policy is just {id, version, rules}.
  if (!p || typeof p !== "object") return false;
  const keys = Object.keys(p as object);
  return keys.some((k) => k !== "id" && k !== "version" && k !== "rules");
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

function toolInput(part: ToolCallPart): unknown {
  const raw = part.input !== undefined ? part.input : part.args;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function refusalText(d: GovernanceDecision): string {
  const what = `tool "${d.action.target}"`;
  if (d.outcome === "pending") {
    return `[MnemoPay governance] ${what} was not executed: it needs human approval (request ${d.approval_id ?? "n/a"}). Reason: ${d.reason ?? "policy"}. Do not retry it; tell the user it is awaiting approval.`;
  }
  return `[MnemoPay governance] ${what} was blocked by policy. Reason: ${d.reason ?? "policy"}. Do not retry it; choose another course of action or ask the user.`;
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

export function governanceMiddleware(opts: GovernanceOptions): GovernanceMiddleware {
  const gov = new Governor(opts);
  const redact = opts.redact !== false;

  function llmGate(model: ModelLike, params: Record<string, unknown>, mode: "generate" | "stream"): void {
    const target = `${model.provider ?? "unknown"}/${model.modelId ?? "unknown"}`;
    const prompt = params.prompt ?? params.messages;
    const action: PolicyAction = { kind: "llm_call", target, estimated_usd: 0, locale: opts.locale };
    const d = gov.decide("llm_call", action);
    gov.emit("llm.call.start", {
      policy: gov.policyId,
      mode,
      model: target,
      prompt_sha256: sha256(safeJson(prompt)),
      prompt: redact ? undefined : prompt,
      tools: Array.isArray(params.tools) ? (params.tools as Array<{ name?: string }>).map((t) => t.name).filter(Boolean) : undefined,
    });
    if (d.outcome !== "allowed") throw new GovernanceError(d);
  }

  function filterToolCall(part: ToolCallPart): { keep: true } | { keep: false; text: string } {
    const d = gov.decide("tool_call", gov.toolAction(part.toolName, toolInput(part)), part.toolCallId);
    if (d.outcome === "allowed") return { keep: true };
    return { keep: false, text: refusalText(d) };
  }

  return {
    specificationVersion: "v2",
    middlewareVersion: "v1",

    async wrapGenerate({ doGenerate, params, model }) {
      llmGate(model, params, "generate");
      if (!doGenerate) throw new Error("governanceMiddleware: doGenerate missing");
      const result = await doGenerate();
      const refusals: string[] = [];

      if (Array.isArray(result.content)) {
        // AI SDK v5
        const kept: Array<Record<string, unknown>> = [];
        for (const part of result.content) {
          if (part.type === "tool-call") {
            const f = filterToolCall(part as unknown as ToolCallPart);
            if (f.keep) kept.push(part);
            else refusals.push(f.text);
          } else {
            kept.push(part);
          }
        }
        for (const text of refusals) kept.push({ type: "text", text });
        result.content = kept;
      } else if (Array.isArray(result.toolCalls)) {
        // AI SDK v4
        const kept: ToolCallPart[] = [];
        for (const tc of result.toolCalls) {
          const f = filterToolCall(tc);
          if (f.keep) kept.push(tc);
          else refusals.push(f.text);
        }
        result.toolCalls = kept;
        if (refusals.length) result.text = `${result.text ?? ""}${result.text ? "\n" : ""}${refusals.join("\n")}`;
      }

      const usage = (result.usage ?? {}) as Record<string, unknown>;
      gov.emit("llm.call.end", {
        policy: gov.policyId,
        model: `${model.provider ?? "unknown"}/${model.modelId ?? "unknown"}`,
        finish_reason: result.finishReason,
        usage,
        tool_calls_removed: refusals.length,
        response_sha256: sha256(safeJson(result.content ?? { text: result.text, toolCalls: result.toolCalls })),
      });
      return result;
    },

    async wrapStream({ doStream, params, model }) {
      llmGate(model, params, "stream");
      if (!doStream) throw new Error("governanceMiddleware: doStream missing");
      const result = await doStream();
      const blockedIds = new Set<string>();
      let removed = 0;

      const transform = new TransformStream<Record<string, unknown>, Record<string, unknown>>({
        transform(part, controller) {
          const type = part.type as string | undefined;
          const id = (part.toolCallId ?? part.id) as string | undefined;
          if (type === "tool-call") {
            const f = filterToolCall(part as unknown as ToolCallPart);
            if (f.keep) {
              controller.enqueue(part);
            } else {
              removed += 1;
              if (id) blockedIds.add(id);
              controller.enqueue({ type: "text-start", id: `gov-${id ?? removed}` });
              controller.enqueue({ type: "text-delta", id: `gov-${id ?? removed}`, delta: f.text, textDelta: f.text });
              controller.enqueue({ type: "text-end", id: `gov-${id ?? removed}` });
            }
            return;
          }
          if (id && blockedIds.has(id) && (type === "tool-result" || type?.startsWith("tool-input"))) return;
          if (type === "finish") {
            gov.emit("llm.call.end", {
              policy: gov.policyId,
              model: `${model.provider ?? "unknown"}/${model.modelId ?? "unknown"}`,
              mode: "stream",
              finish_reason: part.finishReason,
              usage: part.usage ?? part.totalUsage,
              tool_calls_removed: removed,
            });
          }
          controller.enqueue(part);
        },
      });

      return { ...result, stream: result.stream.pipeThrough(transform) };
    },
  };
}

// ---------------------------------------------------------------------------
// Tool wrapper (execution-time enforcement)
// ---------------------------------------------------------------------------

interface ToolLike {
  execute?: (input: unknown, ctx?: unknown) => unknown;
  [key: string]: unknown;
}

export interface GovernToolsOptions extends GovernanceOptions {
  /**
   * What a blocked/pending call returns to the model. Default `"result"`:
   * the tool resolves to `{ error: "...", governance: {...} }` so the agent
   * loop continues. `"throw"` raises `GovernanceError` instead.
   */
  onBlocked?: "result" | "throw";
}

/**
 * Wrap every tool's `execute` so the policy is enforced when the call would
 * actually run. Tools without `execute` (client-side tools) are passed through.
 */
export function governTools<T extends Record<string, ToolLike>>(tools: T, opts: GovernToolsOptions): T {
  const gov = new Governor(opts);
  const redact = opts.redact !== false;
  const out: Record<string, ToolLike> = {};
  for (const [name, t] of Object.entries(tools)) {
    if (typeof t.execute !== "function") {
      out[name] = t;
      continue;
    }
    const original = t.execute.bind(t);
    out[name] = {
      ...t,
      async execute(input: unknown, ctx?: unknown) {
        const callId = (ctx as { toolCallId?: string } | undefined)?.toolCallId;
        const d = gov.decide("tool_execute", gov.toolAction(name, input), callId);
        if (d.outcome !== "allowed") {
          if (opts.onBlocked === "throw") throw new GovernanceError(d);
          return {
            error: refusalText(d),
            governance: { outcome: d.outcome, reason: d.reason, approval_id: d.approval_id },
          };
        }
        const started = Date.now();
        try {
          const result = await original(input, ctx);
          gov.emit("tool.execute.end", {
            policy: gov.policyId,
            tool: name,
            tool_call_id: callId,
            ms: Date.now() - started,
            result_sha256: sha256(safeJson(result)),
            result: redact ? undefined : result,
          });
          return result;
        } catch (err) {
          gov.emit("tool.execute.error", {
            policy: gov.policyId,
            tool: name,
            tool_call_id: callId,
            ms: Date.now() - started,
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      },
    };
  }
  return out as T;
}
