/**
 * Regression tests for the 2026-12-22 review findings:
 *   G4/G5 (#5) — audit-bundle verification was self-certifying: signatures were
 *                strippable, a duplicated tail verified, truncation was invisible.
 *   G6   (#6) — FiscalGate failed open on NaN / negative / Infinity budgets and spends.
 *   G10       — ActionLedger accepted NaN/negative cost and illegal terminal transitions.
 *
 * Every `REPRO` test reproduces a probe from the review and must fail on the
 * pre-fix code (2b50445).
 */
import { describe, it, expect } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  AuditChain,
  verifyBundle,
  signBundle,
  bundleSigningPayload,
  rfc6962MerkleRoot,
  ed25519EventSigner,
  ed25519EventVerifier,
  canonicalize,
  type ChainBundle,
  type ChainBundleV2,
  type ChainEvent,
} from "../../src/governance/audit-chain.js";
import { validateCharter, type Charter } from "../../src/governance/charter.js";
import { runMission, type MissionContext } from "../../src/governance/runtime.js";
import { MockPayments } from "../../src/governance/payments.js";
import { ActionLedger } from "../../src/governance/action-ledger.js";
import { mintDid } from "../../src/identity/did.js";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

// ─── #5 bundle verification ─────────────────────────────────────────────────

/** Rebuild a v1 (legacy) root exactly as the pre-fix code did: hex-concat, odd leaf duplicated. */
function legacyRoot(events: readonly ChainEvent[]): string {
  const h = (s: string) => createHash("sha256").update(s).digest("hex");
  if (events.length === 0) return "";
  let layer = events.map((e) => h(canonicalize(e)));
  while (layer.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < layer.length; i += 2) next.push(h(layer[i]! + (layer[i + 1] ?? layer[i]!)));
    layer = next;
  }
  return layer[0]!;
}

function v2Root(events: readonly ChainEvent[]): string {
  return rfc6962MerkleRoot(events.map((e) => Buffer.from(canonicalize(e), "utf8")));
}

/** A legacy v1 bundle as 1.19.1 produced it. */
function legacyBundle(events: ChainEvent[]): ChainBundle {
  return { version: 1, built_at: "2026-12-22T00:00:00.000Z", meta: {}, events, merkle_root: legacyRoot(events) };
}

describe("#5 REPRO: signature strip + recomputed root", () => {
  it("REPRO (legacy v1): edited event with its signature deleted no longer passes when requireSignatures is on", () => {
    const key = mintDid();
    const chain = new AuditChain({ signer: ed25519EventSigner(key) });
    chain.emit("payment", { amount: 10 });
    chain.emit("payment", { amount: 20 });
    const events = clone(chain.events()) as ChainEvent[];
    // attacker: edit event 1, drop its signature, re-root (legacy algorithm)
    events[1] = { ...events[1]!, payload: { amount: 20000 } };
    delete events[1]!.signature;
    const forged = legacyBundle(events);
    const verifier = ed25519EventVerifier(key);

    // Before the fix this returned {ok:true}. It still does without the option
    // (back-compat), but the result must now say so loudly.
    const lax = verifyBundle(forged, { verifyEventSignature: verifier });
    expect(lax.ok).toBe(true);
    expect(lax.warnings.join(" ")).toMatch(/unsigned/i);
    expect(lax.warnings.join(" ")).toMatch(/legacy/i);

    const strict = verifyBundle(forged, { verifyEventSignature: verifier, requireSignatures: true });
    expect(strict.ok).toBe(false);
  });

  it("REPRO (v2): stripping the bundle signature and re-rooting fails under requireSignatures", () => {
    const key = mintDid();
    const chain = new AuditChain({ signingKey: key });
    chain.emit("payment", { amount: 10 });
    chain.emit("payment", { amount: 20 });
    const sealed = chain.toBundle();
    expect(verifyBundle(sealed, { requireSignatures: true, trustedSigners: [key.did] }).ok).toBe(true);

    const forged = clone(sealed) as ChainBundleV2;
    (forged.events[1] as ChainEvent).payload = { amount: 20000 };
    forged.merkle_root = v2Root(forged.events);
    delete forged.signature;
    const r = verifyBundle(forged, { requireSignatures: true, trustedSigners: [key.did] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("missing_bundle_signature");
  });

  it("v2: editing an event and re-rooting while KEEPING the signature fails (signature covers the root)", () => {
    const key = mintDid();
    const chain = new AuditChain({ signingKey: key });
    chain.emit("payment", { amount: 10 });
    const forged = clone(chain.toBundle()) as ChainBundleV2;
    (forged.events[0] as ChainEvent).payload = { amount: 99 };
    forged.merkle_root = v2Root(forged.events);
    const r = verifyBundle(forged);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("bad_bundle_signature");
  });

  it("v2: a bundle re-signed by an attacker's own key fails when the signer is pinned", () => {
    const key = mintDid();
    const attacker = mintDid();
    const chain = new AuditChain({ signingKey: key });
    chain.emit("payment", { amount: 10 });
    const forged = clone(chain.toBundle()) as ChainBundleV2;
    (forged.events[0] as ChainEvent).payload = { amount: 99 };
    forged.merkle_root = v2Root(forged.events);
    delete forged.signature;
    const resigned = signBundle(forged, attacker);
    // Valid signature, wrong signer:
    const unpinned = verifyBundle(resigned, { requireSignatures: true });
    expect(unpinned.ok).toBe(true);
    expect(unpinned.warnings.join(" ")).toMatch(/not pinned/i);
    const pinned = verifyBundle(resigned, { requireSignatures: true, trustedSigners: [key.did] });
    expect(pinned.ok).toBe(false);
    if (!pinned.ok) expect(pinned.reason).toBe("untrusted_signer");
  });

  it("requireSignatures + verifyEventSignature: an unsigned event is a failure, not a skip", () => {
    const key = mintDid();
    const chain = new AuditChain({ signer: ed25519EventSigner(key), signingKey: key });
    chain.emit("a", { v: 1 });
    chain.emit("b", { v: 2 });
    const b = clone(chain.toBundle()) as ChainBundleV2;
    delete (b.events[0] as ChainEvent).signature;
    b.merkle_root = v2Root(b.events);
    const resigned = signBundle({ ...b, signature: undefined }, key); // owner re-signs: bundle sig valid
    const r = verifyBundle(resigned, {
      requireSignatures: true,
      trustedSigners: [key.did],
      verifyEventSignature: ed25519EventVerifier(key),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("missing_event_signature");
      expect(r.index).toBe(0);
    }
  });

  it("legacy v1 bundles can never satisfy requireSignatures", () => {
    const chain = new AuditChain();
    chain.emit("a", { v: 1 });
    const events = clone(chain.events()) as ChainEvent[];
    const r = verifyBundle(legacyBundle(events), { requireSignatures: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("missing_bundle_signature");
  });
});

describe("#5 REPRO: duplicated tail (odd-leaf duplication, CVE-2012-2459 pattern)", () => {
  it("REPRO (legacy v1): duplicating the last of 3 events keeps the legacy root but now fails the sequence check", () => {
    const chain = new AuditChain();
    chain.emit("a", { v: 1 });
    chain.emit("b", { v: 2 });
    chain.emit("c", { v: 3 });
    const events = clone(chain.events()) as ChainEvent[];
    const original = legacyBundle(events);
    const dup = { ...original, events: [...events, events[2]!] };
    // Same legacy root — this is the attack:
    expect(legacyRoot(dup.events)).toBe(original.merkle_root);
    expect(verifyBundle(original).ok).toBe(true);
    const r = verifyBundle(dup);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("sequence_not_contiguous");
  });

  it("v2 root: [a,b,c] and [a,b,c,c] have different roots (no odd-leaf duplication)", () => {
    const leaves = ["a", "b", "c"].map((s) => Buffer.from(s));
    expect(rfc6962MerkleRoot(leaves)).not.toBe(rfc6962MerkleRoot([...leaves, leaves[2]!]));
  });

  it("v2: duplicated tail fails even when the attacker re-roots and fixes the counters", () => {
    const chain = new AuditChain();
    chain.emit("a", { v: 1 });
    chain.emit("b", { v: 2 });
    chain.emit("c", { v: 3 });
    const b = clone(chain.toBundle()) as ChainBundleV2;
    b.events = [...b.events, b.events[2]!];
    b.event_count = 4;
    b.last_sequence = 3;
    b.merkle_root = v2Root(b.events);
    const r = verifyBundle(b);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("sequence_not_contiguous");
  });
});

describe("#5 REPRO: truncation", () => {
  it("REPRO: dropping the tail of a SIGNED v2 bundle and re-rooting is detected", () => {
    const key = mintDid();
    const chain = new AuditChain({ signingKey: key });
    chain.emit("a", { v: 1 });
    chain.emit("b", { v: 2 });
    chain.emit("c", { v: 3 });
    const sealed = chain.toBundle();
    // keep counters, drop event → count mismatch
    const t1 = clone(sealed) as ChainBundleV2;
    t1.events = t1.events.slice(0, 2);
    t1.merkle_root = v2Root(t1.events);
    const r1 = verifyBundle(t1);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe("count_mismatch");
    // fix counters too → signature no longer matches the signed count/root
    const t2 = { ...t1, event_count: 2, last_sequence: 1 };
    const r2 = verifyBundle(t2);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe("bad_bundle_signature");
  });

  it("the signed payload commits to merkle_root, event_count, first/last sequence and built_at", () => {
    const key = mintDid();
    const chain = new AuditChain({ signingKey: key, sequence_start: 7 });
    chain.emit("a", {});
    chain.emit("b", {});
    const b = chain.toBundle();
    const payload = JSON.parse(bundleSigningPayload(b));
    expect(payload).toEqual({
      type: "mnemopay.audit-chain.bundle",
      version: 2,
      merkle_root: b.merkle_root,
      event_count: 2,
      first_sequence: 7,
      last_sequence: 8,
      built_at: b.built_at,
    });
  });

  it("an UNSIGNED v2 bundle says truncation is undetectable", () => {
    const chain = new AuditChain();
    chain.emit("a", {});
    const r = verifyBundle(chain.toBundle());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.format).toBe("v2");
      expect(r.signed).toBe(false);
      expect(r.warnings.join(" ")).toMatch(/truncat/i);
    }
  });
});

describe("#5 RFC 6962 Merkle tree (known-answer vectors from the Certificate Transparency test suite)", () => {
  const leaves = ["", "00", "10", "2021", "3031", "40414243", "5051525354555657", "606162636465666768696a6b6c6d6e6f"].map(
    (h) => Buffer.from(h, "hex"),
  );
  const roots = [
    "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
    "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
    "aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77",
    "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
    "4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4",
    "76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef",
    "ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c",
    "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
  ];
  for (let n = 1; n <= 8; n++) {
    it(`root of first ${n} leaves`, () => {
      expect(rfc6962MerkleRoot(leaves.slice(0, n))).toBe(roots[n - 1]);
    });
  }
});

describe("#5 compatibility", () => {
  it("the AgentAudit-anchored v1 fixture still verifies, under the legacy path with a warning", () => {
    const fixture = JSON.parse(
      readFileSync(join(__dirname, "..", "fixtures", "agentaudit-anchor", "v1", "bundle.json"), "utf8"),
    );
    const r = verifyBundle(fixture);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.format).toBe("legacy-v1");
      expect(r.warnings.join(" ")).toMatch(/legacy/i);
    }
  });

  it("unknown versions fail closed", () => {
    const r = verifyBundle({ version: 3, built_at: "", meta: {}, events: [], merkle_root: "" } as unknown as ChainBundle);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("unsupported_version");
  });

  it("an old (1.19.1) verifier would reject a v2 bundle — fails closed, not open", () => {
    const chain = new AuditChain();
    chain.emit("a", { v: 1 });
    chain.emit("b", { v: 2 });
    const b = chain.toBundle();
    expect(legacyRoot(b.events)).not.toBe(b.merkle_root);
  });

  it("signed v2 bundles survive a JSON round-trip and attachAnchorReference-style meta edits", () => {
    const key = mintDid();
    const chain = new AuditChain({ signingKey: key });
    chain.emit("a", { note: "café", n: 1.5e-7, missing: undefined });
    const b = clone(chain.toBundle());
    b.meta = { ...b.meta, anchor: { chain: "x", txHash: "y", rootCommitment: b.merkle_root } };
    const r = verifyBundle(b, { requireSignatures: true, trustedSigners: [key.publicKey] });
    expect(r).toMatchObject({ ok: true, format: "v2", signed: true, signer: key.did });
  });
});

describe("#5 cross-runtime: TS and Python produce/verify the same v2 format", () => {
  for (const name of ["ts-signed.json", "py-signed.json"]) {
    const load = () =>
      JSON.parse(readFileSync(join(__dirname, "..", "fixtures", "audit-chain-v2", name), "utf8")) as {
        key: { did: `did:mp:${string}`; public_key: string };
        expected_merkle_root: string;
        bundle: ChainBundleV2;
      };

    it(`${name} verifies with requireSignatures, pinned signer and per-event Ed25519 checks`, () => {
      const fx = load();
      const r = verifyBundle(fx.bundle, {
        requireSignatures: true,
        trustedSigners: [fx.key.did],
        verifyEventSignature: ed25519EventVerifier({ did: fx.key.did, publicKey: fx.key.public_key }),
      });
      expect(r).toMatchObject({ ok: true, format: "v2", signed: true, signer: fx.key.did });
      expect(fx.bundle.merkle_root).toBe(fx.expected_merkle_root);
      expect(v2Root(fx.bundle.events)).toBe(fx.expected_merkle_root);
    });

    it(`${name}: tampering + re-rooting is rejected`, () => {
      const fx = load();
      (fx.bundle.events[0] as ChainEvent).payload = { ...fx.bundle.events[0]!.payload, tampered: true };
      fx.bundle.merkle_root = v2Root(fx.bundle.events);
      const r = verifyBundle(fx.bundle, { requireSignatures: true, trustedSigners: [fx.key.did] });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("bad_bundle_signature");
    });
  }
});

describe("#5 AuditChain.restore / replay (public, verifying restore API)", () => {
  it("restores a persisted JSONL chain, verifies, and continues the sequence without re-appending", () => {
    const dir = mkdtempSync(join(tmpdir(), "auditfix-restore-"));
    const path = join(dir, "events.jsonl");
    try {
      const a = new AuditChain({ path, strict: true });
      a.emit("x", { v: 1 });
      a.emit("y", { v: 2 });
      const root = a.rollMerkleRoot();
      const persisted = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as ChainEvent);

      const b = AuditChain.restore(persisted, { path, strict: true, expectedRoot: root });
      expect(b.rollMerkleRoot()).toBe(root);
      expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2); // nothing re-appended
      expect(b.emit("z", {}).sequence).toBe(2);
      expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(3);
      expect(verifyBundle(b.toBundle()).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses gaps, duplicates, reorders, a wrong expectedRoot and bad signatures — all or nothing", () => {
    const key = mintDid();
    const src = new AuditChain({ signer: ed25519EventSigner(key) });
    for (let i = 0; i < 4; i++) src.emit("e", { i });
    const ev = clone(src.events()) as ChainEvent[];
    expect(() => AuditChain.restore([ev[0]!, ev[2]!])).toThrow(/sequence/);
    expect(() => AuditChain.restore([ev[0]!, ev[1]!, ev[1]!])).toThrow(/duplicate|sequence/);
    expect(() => AuditChain.restore([ev[1]!, ev[0]!])).toThrow(/sequence/);
    expect(() => AuditChain.restore(ev, { expectedRoot: "00" })).toThrow(/expectedRoot/);
    const tampered = clone(ev);
    tampered[2]!.payload = { i: 99 };
    expect(() => AuditChain.restore(tampered, { verifyEventSignature: ed25519EventVerifier(key) })).toThrow(/signature/);
    expect(AuditChain.restore(ev, { verifyEventSignature: ed25519EventVerifier(key) }).events()).toHaveLength(4);

    const c = AuditChain.restore(ev.slice(0, 2));
    expect(() => c.replay([ev[3]!])).toThrow(/sequence/);
    expect(c.events()).toHaveLength(2); // unchanged after a refused replay
    c.replay(ev.slice(2));
    expect(c.rollMerkleRoot()).toBe(src.rollMerkleRoot());
  });

  it("compat: a chain whose private leaf cache was filled with legacy hex hashes (PR #53 restore path) still rolls the correct v2 root", () => {
    const src = new AuditChain();
    src.emit("a", { v: 1 });
    src.emit("b", { v: 2 });
    src.emit("c", { v: 3 });
    const restored = new AuditChain();
    const internals = restored as unknown as { _events: ChainEvent[]; _leafHashes: unknown[]; nextSequence: number };
    for (const e of src.events()) {
      internals._events.push(e);
      internals._leafHashes.push(createHash("sha256").update(canonicalize(e)).digest("hex"));
    }
    internals.nextSequence = 3;
    expect(restored.rollMerkleRoot()).toBe(src.rollMerkleRoot());
    expect(verifyBundle(restored.toBundle()).ok).toBe(true);
  });
});

// ─── #6 FiscalGate ──────────────────────────────────────────────────────────

const charter = (budget: Partial<Charter["budget"]>): Charter => ({
  name: "m",
  goal: "g",
  budget: { maxUsd: 10, approvalThresholdUsd: 1, ...budget } as Charter["budget"],
  agents: [{ role: "research" }],
  outputs: [],
});

function ctx(c: Charter, spentUsd: number, extra: Partial<MissionContext> = {}) {
  const payments = new MockPayments();
  const calls = { reserve: [] as number[], settle: [] as number[], release: 0 };
  const ctxObj: MissionContext = {
    charter: c,
    payments: {
      reserve: async (usd) => { calls.reserve.push(usd); return payments.reserve(usd); },
      settle: async (id, usd) => { calls.settle.push(usd); return payments.settle(id); },
      release: async (id) => { calls.release++; return payments.release(id); },
    },
    agents: { run: async () => ({ outputs: ["o"], spentUsd }) },
    audit: { record: () => {}, finalize: () => "digest" },
    ...extra,
  };
  return { ctxObj, calls, payments };
}

describe("#6 REPRO: validateCharter fail-open", () => {
  for (const bad of [NaN, -5, Infinity, -Infinity]) {
    it(`REPRO: rejects budget.maxUsd = ${bad}`, () => {
      expect(() => validateCharter(charter({ maxUsd: bad }))).toThrow(/maxUsd/);
    });
  }
  it("rejects a NaN / negative approvalThresholdUsd and perToolMaxUsd", () => {
    expect(() => validateCharter(charter({ approvalThresholdUsd: NaN }))).toThrow(/approvalThresholdUsd/);
    expect(() => validateCharter(charter({ approvalThresholdUsd: -1 }))).toThrow(/approvalThresholdUsd/);
    expect(() => validateCharter(charter({ perToolMaxUsd: Infinity }))).toThrow(/perToolMaxUsd/);
  });
  it("still accepts a zero budget and an omitted perToolMaxUsd", () => {
    expect(() => validateCharter(charter({ maxUsd: 0, approvalThresholdUsd: 0 }))).not.toThrow();
  });
});

describe("#6 REPRO: runMission fail-open", () => {
  it("REPRO: max=10, spent=NaN → error, nothing settled, hold released", async () => {
    const { ctxObj, calls, payments } = ctx(charter({ maxUsd: 10 }), NaN);
    const r = await runMission(ctxObj);
    expect(r.status).toBe("error");
    expect(calls.settle).toEqual([]);
    expect(payments.getHolds().size).toBe(0);
    expect(Number.isFinite(r.spentUsd)).toBe(true);
    expect(r.error).toMatch(/spentUsd/);
  });

  it("REPRO: max=NaN, spent=1e9 → error, never reserves or settles", async () => {
    const { ctxObj, calls } = ctx(charter({ maxUsd: NaN }), 1e9);
    const r = await runMission(ctxObj);
    expect(r.status).toBe("error");
    expect(calls.reserve).toEqual([]);
    expect(calls.settle).toEqual([]);
  });

  it("REPRO: max=10, spent=-50 → error, nothing settled", async () => {
    const { ctxObj, calls, payments } = ctx(charter({ maxUsd: 10 }), -50);
    const r = await runMission(ctxObj);
    expect(r.status).toBe("error");
    expect(calls.settle).toEqual([]);
    expect(payments.getHolds().size).toBe(0);
  });

  it("max=Infinity is refused before reserving", async () => {
    const { ctxObj, calls } = ctx(charter({ maxUsd: Infinity }), 5);
    expect((await runMission(ctxObj)).status).toBe("error");
    expect(calls.reserve).toEqual([]);
  });

  it("REPRO: an abort after reserve() releases the hold before throwing", async () => {
    const ac = new AbortController();
    const payments = new MockPayments();
    let released = 0;
    const p = runMission({
      charter: charter({ maxUsd: 10 }),
      payments: {
        reserve: async (usd) => { const h = await payments.reserve(usd); ac.abort(); return h; },
        settle: async (id) => payments.settle(id),
        release: async (id) => { released++; return payments.release(id); },
      },
      agents: { run: async () => ({ outputs: [], spentUsd: 1 }) },
      audit: { record: () => {}, finalize: () => "d" },
      signal: ac.signal,
    });
    await expect(p).rejects.toThrow(/aborted/);
    expect(released).toBe(1);
    expect(payments.getHolds().size).toBe(0);
  });

  it("a throwing settle() releases the hold, then rethrows", async () => {
    const payments = new MockPayments();
    let released = 0;
    const p = runMission({
      charter: charter({ maxUsd: 10 }),
      payments: {
        reserve: async (usd) => payments.reserve(usd),
        settle: async () => { throw new Error("rail down"); },
        release: async (id) => { released++; return payments.release(id); },
      },
      agents: { run: async () => ({ outputs: [], spentUsd: 3 }) },
      audit: { record: () => {}, finalize: () => "d" },
    });
    await expect(p).rejects.toThrow(/rail down/);
    expect(released).toBe(1);
    expect(payments.getHolds().size).toBe(0);
  });

  it("CONTROL: a valid in-budget run still settles and returns ok", async () => {
    const { ctxObj, calls } = ctx(charter({ maxUsd: 10 }), 4);
    const r = await runMission(ctxObj);
    expect(r.status).toBe("ok");
    expect(calls.settle).toEqual([4]);
  });
});

// ─── G10 ActionLedger ───────────────────────────────────────────────────────

describe("G10 REPRO: ActionLedger cost + terminal-state guards", () => {
  it("REPRO: update(NaN) and update(-100) are rejected and cost stays finite", () => {
    const l = new ActionLedger();
    const { id } = l.begin({ agent_id: "a", intent: "x" });
    l.update(id, { cost_usd: 1 });
    expect(() => l.update(id, { cost_usd: NaN })).toThrow(/cost_usd/);
    expect(() => l.update(id, { cost_usd: -100 })).toThrow(/cost_usd/);
    expect(() => l.update(id, { cost_usd: Infinity })).toThrow(/cost_usd/);
    expect(l.get(id)!.cost_usd).toBe(1);
  });

  it("REPRO: complete() then fail() is rejected and the status stays completed", () => {
    const l = new ActionLedger();
    const { id } = l.begin({ agent_id: "a", intent: "x" });
    l.complete(id, "done");
    const before = l.events().length;
    expect(() => l.fail(id, "late")).toThrow(/terminal/);
    expect(() => l.complete(id)).toThrow(/terminal/);
    expect(() => l.markExecuting(id)).toThrow(/terminal/);
    expect(() => l.update(id, { cost_usd: 1 })).toThrow(/terminal/);
    expect(l.get(id)!.status).toBe("completed");
    expect(l.events().length).toBe(before); // nothing emitted for refused transitions
  });

  it("rolling back a completed or failed action is still allowed (undo), but only once", () => {
    const l = new ActionLedger();
    const a = l.begin({ agent_id: "a", intent: "x" });
    l.complete(a.id);
    expect(l.rollBack(a.id, "undone").status).toBe("rolled_back");
    expect(() => l.rollBack(a.id)).toThrow(/terminal/);
    const b = l.begin({ agent_id: "a", intent: "y" });
    l.block(b.id, "policy");
    expect(() => l.rollBack(b.id)).toThrow(/terminal/);
  });
});
