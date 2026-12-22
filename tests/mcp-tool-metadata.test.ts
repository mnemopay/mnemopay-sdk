/**
 * Review 2026-12-22 #9 (P6): six governance tools had 0 of 28 params described,
 * and no tool had a title, annotations (readOnlyHint / destructiveHint /
 * idempotentHint / openWorldHint) or an outputSchema. Also P7: a bare PORT env
 * var flipped a stdio launch into HTTP.
 */
import { describe, expect, it } from "vitest";
import { listToolDefinitions, resolveTransport, TOOL_GROUPS } from "../src/mcp/server.js";

const tools = listToolDefinitions() as any[];
const byName = new Map(tools.map((t) => [t.name, t]));

describe("#9: every tool is fully described for clients and registries", () => {
  it("covers every tool in every group", () => {
    const grouped = new Set(Object.values(TOOL_GROUPS).flat());
    expect(new Set(tools.map((t) => t.name))).toEqual(grouped);
  });

  it("every parameter of every tool has a description", () => {
    const missing: string[] = [];
    for (const t of tools) {
      for (const [param, schema] of Object.entries<any>(t.inputSchema.properties ?? {})) {
        if (typeof schema.description !== "string" || schema.description.trim().length < 3) missing.push(`${t.name}.${param}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("every tool has a title and all four annotation hints", () => {
    for (const t of tools) {
      expect(typeof t.title, t.name).toBe("string");
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        expect(typeof t.annotations?.[hint], `${t.name}.${hint}`).toBe("boolean");
      }
      // A tool cannot be both read-only and destructive.
      expect(t.annotations.readOnlyHint && t.annotations.destructiveHint, t.name).toBe(false);
    }
  });

  it("money-moving and policy-changing tools are destructive; inspection tools are read-only", () => {
    for (const n of ["charge", "settle", "refund", "payout_create", "shop_buy", "shop_checkout", "forget", "policy_set", "charge_approve"]) {
      expect(byName.get(n).annotations.destructiveHint, n).toBe(true);
      expect(byName.get(n).annotations.readOnlyHint, n).toBe(false);
    }
    for (const n of ["balance", "risk_classify", "audit_bundle_verify", "audit_bundle_export", "policy_lint", "action_list"]) {
      expect(byName.get(n).annotations.readOnlyHint, n).toBe(true);
    }
    // policy_evaluate appends a verdict to the audit chain, so it is not read-only.
    expect(byName.get("policy_evaluate").annotations.readOnlyHint).toBe(false);
  });

  it("governance tools that return stable JSON declare an outputSchema", () => {
    for (const n of ["policy_evaluate", "risk_classify", "policy_lint", "audit_bundle_export", "audit_bundle_verify"]) {
      expect(byName.get(n).outputSchema?.type, n).toBe("object");
    }
  });

  it("charge and policy_set describe the enforcement contract", () => {
    expect(byName.get("charge").description).toMatch(/polic/i);
    expect(byName.get("charge").description).toMatch(/approv/i);
    expect(byName.get("policy_set").description).toMatch(/approver/i);
  });
});

describe("P7: PORT alone no longer switches stdio to HTTP", () => {
  it("stdio unless HTTP is requested explicitly", () => {
    expect(resolveTransport(["node", "server.js"], { PORT: "8080" })).toBe("stdio");
    expect(resolveTransport(["node", "server.js"], {})).toBe("stdio");
    expect(resolveTransport(["node", "server.js", "--http"], {})).toBe("http");
    expect(resolveTransport(["node", "server.js"], { MNEMOPAY_TRANSPORT: "http", PORT: "3200" })).toBe("http");
    expect(resolveTransport(["node", "server.js", "--stdio"], { MNEMOPAY_TRANSPORT: "http" })).toBe("stdio");
  });
});
