/**
 * Regression tests for the independent review of PR #54 (2026-12-22).
 * Each test reproduces an attack from that review's scripts and failed on
 * 95fa56c before the follow-up fix. Item numbers match the review.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuditChain,
  verifyBundle,
  canonicalize,
  sha256Hex,
  rfc6962MerkleRoot,
  type ChainBundle,
  type ChainBundleV2,
  type ChainEvent,
} from "../../src/governance/audit-chain.js";
import { runMission } from "../../src/governance/runtime.js";
import { ActionLedger } from "../../src/governance/action-ledger.js";
import { mintDid } from "../../src/identity/did.js";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const v2Root = (events: readonly ChainEvent[]) =>
  rfc6962MerkleRoot(events.map((e) => Buffer.from(canonicalize(e), "utf8")));
const legacyRoot = (events: readonly ChainEvent[]) => {
  let l = events.map((e) => sha256Hex(canonicalize(e)));
  while (l.length > 1) {
    const n: string[] = [];
    for (let i = 0; i < l.length; i += 2) n.push(sha256Hex(l[i]! + (l[i + 1] ?? l[i]!)));
    l = n;
  }
  return l[0]!;
};

function signedBundle() {
  const key = mintDid();
  const chain = new AuditChain({ signingKey: key });
  chain.emit("pay", { usd: 10 });
  chain.emit("pay", { usd: 20 });
  chain.emit("pay", { usd: 30 });
  return { key, signed: clone(chain.toBundle({ tenant: "acme" })) as ChainBundleV2 };
}

describe("item 1 (BLOCKER): trustedSigners implies requireSignatures", () => {
  it("REPRO A: edited, signature-stripped, re-rooted v2 bundle with trustedSigners only → fails", () => {
    const { key, signed } = signedBundle();
    const A = clone(signed);
    (A.events[2] as ChainEvent).payload = { usd: 30000 };
    delete A.signature;
    A.merkle_root = v2Root(A.events);
    const r = verifyBundle(A, { trustedSigners: [key.did] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("missing_bundle_signature");
  });

  it("REPRO B: same tamper relabelled as v1 with trustedSigners only → fails", () => {
    const { key, signed } = signedBundle();
    const events = clone(signed.events) as ChainEvent[];
    events[2]!.payload = { usd: 30000 };
    const B: ChainBundle = { version: 1, built_at: signed.built_at, meta: {}, events, merkle_root: legacyRoot(events) };
    const r = verifyBundle(B, { trustedSigners: [key.did] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("missing_bundle_signature");
  });

  it("signature: null with trustedSigners → fails", () => {
    const { key, signed } = signedBundle();
    const N = clone(signed) as unknown as Record<string, unknown>;
    N.signature = null;
    expect(verifyBundle(N as unknown as ChainBundle, { trustedSigners: [key.did] }).ok).toBe(false);
  });

  it("an empty trustedSigners list trusts nobody", () => {
    const { signed } = signedBundle();
    const r = verifyBundle(signed, { trustedSigners: [] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("untrusted_signer");
  });

  it("CONTROL: the untouched signed bundle passes with trustedSigners only", () => {
    const { key, signed } = signedBundle();
    expect(verifyBundle(signed, { trustedSigners: [key.did] })).toMatchObject({ ok: true, signed: true });
  });
});

describe("item 2: a throwing signer or failed strict append does not burn a sequence number", () => {
  it("REPRO: signer throws on the 2nd emit → later bundles still verify and restore", () => {
    let n = 0;
    const c = new AuditChain({ signer: () => { if (++n === 2) throw new Error("HSM timeout"); return "sig" + n; } });
    c.emit("a", {});
    expect(() => c.emit("b", {})).toThrow(/HSM/);
    c.emit("c", {});
    expect(c.events().map((e) => e.sequence)).toEqual([0, 1]);
    expect(verifyBundle(clone(c.toBundle())).ok).toBe(true);
    expect(() => AuditChain.restore(clone(c.events()) as ChainEvent[])).not.toThrow();
  });
});

describe("item 3: the agent cannot change the budget mid-run", () => {
  it("REPRO: agent sets charter.budget.maxUsd = NaN and reports 5000 → not settled", async () => {
    const charter = { name: "m", goal: "g", budget: { maxUsd: 10, approvalThresholdUsd: 1 }, agents: [{ role: "research" as const }], outputs: [] };
    let settled: number | null = null;
    let released = 0;
    const r = await runMission({
      charter,
      payments: { reserve: async () => ({ holdId: "h" }), settle: async (_h, amt) => { settled = amt; }, release: async () => { released++; } },
      agents: {
        run: async (c) => {
          try { (c.budget as { maxUsd: number }).maxUsd = NaN; } catch { /* frozen */ }
          return { spentUsd: 5000, outputs: [] };
        },
      },
      audit: { record: () => {}, finalize: () => "d" },
    });
    expect(r.status).toBe("halted");
    expect(settled).toBeNull();
    expect(released).toBe(1);
    expect(charter.budget.maxUsd).toBe(10); // caller's object untouched
  });

  it("the agent receives a frozen copy, not the caller's charter", async () => {
    const charter = { name: "m", goal: "g", budget: { maxUsd: 10, approvalThresholdUsd: 1 }, agents: [{ role: "research" as const }], outputs: [] };
    let seen: unknown;
    await runMission({
      charter,
      payments: { reserve: async () => ({ holdId: "h" }), settle: async () => {}, release: async () => {} },
      agents: { run: async (c) => { seen = c; return { spentUsd: 1, outputs: [] }; } },
      audit: { record: () => {}, finalize: () => "d" },
    });
    expect(seen).not.toBe(charter);
    expect(Object.isFrozen(seen)).toBe(true);
    expect(Object.isFrozen((seen as typeof charter).budget)).toBe(true);
  });

  it("spentUsd -0 settles 0, not -0", async () => {
    let s: number | null = null;
    await runMission({
      charter: { name: "m", goal: "g", budget: { maxUsd: 10, approvalThresholdUsd: 1 }, agents: [{ role: "research" }], outputs: [] },
      payments: { reserve: async () => ({ holdId: "h" }), settle: async (_h, a) => { s = a; }, release: async () => {} },
      agents: { run: async () => ({ spentUsd: -0, outputs: [] }) },
      audit: { record: () => {}, finalize: () => "d" },
    });
    expect(Object.is(s, 0)).toBe(true);
  });
});

describe("item 4: ActionLedger never changes state when the chain append fails", () => {
  it("REPRO: strict append fails on complete() → status unchanged, retry works", () => {
    const dir = mkdtempSync(join(tmpdir(), "auditfix-ledger-"));
    const path = join(dir, "a.jsonl");
    try {
      const chain = new AuditChain({ path, strict: true });
      const L = new ActionLedger(chain);
      const a = L.begin({ agent_id: "x", intent: "pay" });
      rmSync(path);
      mkdirSync(path); // appends now fail
      expect(() => L.complete(a.id, "done")).toThrow();
      expect(L.get(a.id)!.status).toBe("planned");
      expect(L.get(a.id)!.ended_at).toBeUndefined();
      expect(() => L.update(a.id, { cost_usd: 1 })).toThrow();
      expect(L.get(a.id)!.cost_usd).toBe(0);
      expect(() => L.begin({ agent_id: "x", intent: "other" })).toThrow();
      expect(L.list()).toHaveLength(1);
      rmSync(path, { recursive: true });
      expect(L.complete(a.id, "done").status).toBe("completed");
      expect(chain.events().map((e) => e.kind)).toEqual(["action.begin", "action.end"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("item 7: malformed events return malformed_bundle instead of throwing", () => {
  for (const events of [[null], [42], ["x"], [{ id: "a" }]]) {
    it(`events = ${JSON.stringify(events)}`, () => {
      const { signed } = signedBundle();
      const r = verifyBundle({ ...signed, events } as unknown as ChainBundle);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(["malformed_bundle", "sequence_not_contiguous"]).toContain(r.reason);
    });
  }
  it("events: [null] specifically → malformed_bundle", () => {
    const { signed } = signedBundle();
    const r = verifyBundle({ ...signed, events: [null] } as unknown as ChainBundle);
    expect(r).toMatchObject({ ok: false, reason: "malformed_bundle" });
  });
});

describe("item 9: payloads are copied at emit", () => {
  it("REPRO: a Date payload verifies after a JSON round-trip", () => {
    const c = new AuditChain();
    c.emit("x", { at: new Date(0) });
    expect(verifyBundle(c.toBundle()).ok).toBe(true);
    expect(verifyBundle(clone(c.toBundle())).ok).toBe(true);
  });
  it("REPRO: mutating the caller's payload after emit does not change the record or break the root", () => {
    const c = new AuditChain();
    const p = { usd: 1 };
    c.emit("x", p);
    p.usd = 999;
    expect(c.events()[0]!.payload).toEqual({ usd: 1 });
    expect(verifyBundle(clone(c.toBundle())).ok).toBe(true);
  });
  it("stored events are frozen, so in-process edits cannot desync the cached leaf", () => {
    const c = new AuditChain();
    c.emit("x", { usd: 1 });
    expect(Object.isFrozen(c.events()[0])).toBe(true);
    expect(Object.isFrozen(c.events()[0]!.payload)).toBe(true);
  });
});

describe("item 10: ledger approval + cost edge cases", () => {
  it("REPRO: resolveApproval after the action is terminal is refused", () => {
    const L = new ActionLedger();
    const b = L.begin({ agent_id: "x", intent: "p" });
    L.awaitApproval(b.id, "ap1");
    L.block(b.id, "no");
    expect(() => L.resolveApproval(b.id, "ap1", "approved", "mallory")).toThrow(/terminal/);
    expect(L.get(b.id)!.approvals[0]!.status).toBe("pending");
  });
  it("REPRO: a running total that overflows to Infinity is refused", () => {
    const L = new ActionLedger();
    const c = L.begin({ agent_id: "x", intent: "p" });
    L.update(c.id, { cost_usd: 1e308 });
    expect(() => L.update(c.id, { cost_usd: 1e308 })).toThrow(/cost_usd/);
    expect(L.get(c.id)!.cost_usd).toBe(1e308);
  });
  it("cost_usd: null is ignored (as before), not an error", () => {
    const L = new ActionLedger();
    const c = L.begin({ agent_id: "x", intent: "p" });
    expect(() => L.update(c.id, { cost_usd: null as unknown as number })).not.toThrow();
    expect(L.get(c.id)!.cost_usd).toBe(0);
  });
});

describe("item 11: restore(requireSignatures) without a verifier throws", () => {
  it("REPRO", () => {
    const c = new AuditChain();
    c.emit("a", {});
    expect(() => AuditChain.restore(clone(c.events()) as ChainEvent[], { requireSignatures: true })).toThrow(/verifyEventSignature/);
  });
});

describe("item 6: cross-runtime key order (UTF-16 code units)", () => {
  it("TS sorts emoji keys before U+E000–U+FFFF keys (UTF-16 order), and the shared fixtures verify", () => {
    expect(canonicalize({ "￿": 1, "\u{1F600}": 2, "": 3 })).toBe('{"\u{1F600}":2,"":3,"￿":1}');
    for (const name of ["ts-signed.json", "py-signed.json"]) {
      const fx = JSON.parse(readFileSync(join(__dirname, "..", "fixtures", "audit-chain-v2", name), "utf8"));
      const keys = JSON.stringify(fx.bundle.events);
      expect(keys).toContain("\u{1F600}");
      expect(keys).toContain("￿");
      expect(verifyBundle(fx.bundle, { trustedSigners: [fx.key.did] }).ok).toBe(true);
    }
  });
});
