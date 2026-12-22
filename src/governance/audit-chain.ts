/**
 * @mnemopay/sdk — shared event-stream + Merkle-root audit chain.
 *
 * Sister module to `audit.ts`'s `MerkleAudit` (which uses a chained-hash
 * design — each event commits to the previous chain hash). `AuditChain`
 * uses a per-event UUID + parent pointer + tree-Merkle root, which is the
 * shape downstream consumers (mnemopay-code, mnemopay-browser, and the
 * MCP gateway) need for Article 12 bundles where each event has a stable
 * id and event-level signatures.
 *
 * Both are valid audit primitives; this one is optimized for **bundle
 * export** (audit-12 bundles, signed PDFs, per-event signature surface),
 * while `MerkleAudit` is optimized for **streaming verification** (append
 * one, verify the chain).
 *
 * ## Bundle formats
 *
 * - **v2** (default since this release): RFC 6962-style Merkle tree — leaf
 *   hash `SHA-256(0x00 ‖ canonical(event))`, node hash
 *   `SHA-256(0x01 ‖ left ‖ right)` over raw 32-byte digests, and an
 *   unbalanced last subtree is *promoted*, never paired with itself. The
 *   bundle carries `event_count`, `first_sequence` and `last_sequence`, and
 *   may carry an Ed25519 bundle signature (`did:mp` key from
 *   `identity/did.ts`) over {@link bundleSigningPayload}: root, count,
 *   first/last sequence and `built_at`. `meta` is deliberately NOT signed
 *   so an anchor reference can be attached after sealing.
 * - **v1** (legacy, ≤ 1.19.x): hex-string concatenation, odd leaf paired
 *   with itself, no counters, no bundle signature. Still verifies, under a
 *   legacy path that reports `format: "legacy-v1"` and weaker guarantees.
 *
 * What `verifyBundle` can and cannot prove:
 * - Unsigned bundle (either format): internal consistency only. Anyone who
 *   can edit the file can rewrite, drop or append events and recompute the
 *   root. The result says so in `warnings`.
 * - Signed v2 bundle: the exact event set (content, order, count, first and
 *   last sequence) the signer sealed at `built_at`. Pin the signer with
 *   `trustedSigners`, otherwise anyone can re-sign with their own key.
 * - Neither proves the producer didn't seal a bundle that omits events that
 *   happened later, or that this is the latest bundle. Use an external anchor
 *   (`anchor-sink.ts`) for that.
 *
 * Pure module — only node:crypto (+ identity/did.ts, which is node:crypto only).
 */

import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  sign as didSign,
  verify as didVerify,
  isDid,
  publicKeyMatchesDid,
  type Did,
} from "../identity/did.js";

export interface ChainEvent {
  /** UUIDv4. */
  id: string;
  /** Monotonic stream id — useful for log replay + ordering. */
  sequence: number;
  /** ISO-8601 wallclock of emission. */
  occurred_at: string;
  /** Event kind — caller-defined (e.g. `llm.call.start`). */
  kind: string;
  /** Payload — arbitrary JSON-able structure. */
  payload: Record<string, unknown>;
  /** Optional parent — caller-supplied for span correlation. */
  parent_id?: string;
  /** Optional signature over the canonical event bytes (hex/base64). */
  signature?: string;
}

/**
 * An Ed25519 `did:mp` key as returned by `mintDid()` (`identity/did.ts`).
 * `privateKey` is PKCS#8-DER hex and `publicKey` SPKI-DER hex. Never log it.
 */
export interface BundleSigningKey {
  did: Did;
  privateKey: string;
  publicKey: string;
}

/** Public half of a {@link BundleSigningKey} — what a verifier needs. */
export interface BundleVerifyKey {
  did: Did;
  publicKey: string;
}

export interface ChainSinkOptions {
  /** Optional signer — called with the canonical event payload before emit. */
  signer?: (payload: string) => string;
  /**
   * Optional Ed25519 key. When set, `toBundle()` / `rollAndExport()` sign
   * every bundle they produce (see {@link signBundle}).
   */
  signingKey?: BundleSigningKey;
  /** Optional fixed sequence start — defaults to 0. */
  sequence_start?: number;
  /**
   * Optional file path. When provided, every `emit()` appends the event as a
   * single JSONL line to that path using `appendFileSync` (best-effort sync;
   * disk failures are logged via `console.warn` and never propagated). The
   * in-memory tail is preserved so `rollMerkleRoot()` / `toBundle()` behave
   * identically to the in-memory-only mode.
   *
   * Replaces the consumer-side `FileAuditChain` shim that several downstream
   * apps (bizsuite-site, mcp-gateway) were carrying as a 25-line subclass.
   */
  path?: string;
  /**
   * Fail closed on disk errors (only meaningful with `path`). When true, a
   * failed mkdir throws from the constructor and a failed append throws from
   * `emit()`; the event is then NOT added to the in-memory chain and its
   * sequence number is not consumed, so memory and disk never disagree.
   * Default false (best-effort, the original behaviour) for back-compat.
   */
  strict?: boolean;
}

export class AuditChain {
  private readonly _events: ChainEvent[] = [];
  private readonly opts: ChainSinkOptions;
  private nextSequence: number;
  /**
   * Per-event cached RFC 6962 leaf hash, SHA-256(0x00 ‖ canonical(event)).
   * Populated at `emit()` so `rollMerkleRoot()` only has to walk the tree.
   * Verifiers (verifyBundle) recompute from scratch because they take an
   * external bundle without this cache.
   */
  private readonly _leafHashes: Buffer[] = [];

  constructor(opts: ChainSinkOptions = {}) {
    this.opts = opts;
    this.nextSequence = opts.sequence_start ?? 0;
    if (opts.path) {
      // Best-effort: ensure the parent directory exists. A failure here
      // (read-only fs, bad path) is logged but does not throw — emit()
      // itself swallows disk failures by the same invariant.
      try {
        mkdirSync(dirname(opts.path), { recursive: true });
      } catch (err) {
        if (opts.strict) throw err;
        console.warn(
          "[mnemopay/governance/audit-chain] mkdir failed for",
          opts.path,
          (err as Error).message,
        );
      }
    }
  }

  /**
   * Append an event. The payload is copied through JSON (so what is hashed is
   * exactly what a JSON transport carries — a `Date` becomes its ISO string,
   * `undefined` fields drop) and the stored event is deep-frozen, so neither
   * the caller's object nor `events()` can drift from the cached leaf hash.
   * The sequence number is consumed only after signing (and, with `strict`,
   * the disk append) succeed, so a throwing signer never leaves a gap.
   */
  emit(kind: string, payload: Record<string, unknown>, parent_id?: string): ChainEvent {
    const draft: ChainEvent = {
      id: randomUUID(),
      sequence: this.nextSequence,
      occurred_at: new Date().toISOString(),
      kind,
      payload: payload === undefined ? payload : (JSON.parse(JSON.stringify(payload)) as Record<string, unknown>),
      ...(parent_id ? { parent_id } : {}),
    };
    if (this.opts.signer) {
      // The signer sees the canonical event WITHOUT a signature field.
      draft.signature = this.opts.signer(canonicalize(draft));
    }
    // The signature (if any) was added AFTER canonicalize, so the leaf hash
    // must re-canonicalize to include it. Match verifyBundle's behavior.
    const leaf = leafHash(canonicalize(draft));
    // Optional file-backed sink — append-only JSONL, written BEFORE the event
    // joins the in-memory chain. Best-effort unless `strict`.
    if (this.opts.path) {
      try {
        appendFileSync(this.opts.path, JSON.stringify(draft) + "\n");
      } catch (err) {
        if (this.opts.strict) throw err;
        console.warn(
          "[mnemopay/governance/audit-chain] disk append failed:",
          (err as Error).message,
        );
      }
    }
    deepFreeze(draft);
    this.nextSequence++;
    this._leafHashes.push(leaf);
    this._events.push(draft);
    return draft;
  }

  events(): readonly ChainEvent[] {
    return this._events;
  }

  /**
   * Rebuild a chain from events that are already persisted (e.g. the JSONL
   * written by `{ path }`), verifying them first. Throws on any problem — no
   * partial restore. The returned chain does NOT re-append the restored events
   * to `options.path`; new `emit()` calls append as usual and continue the
   * sequence after the last restored event.
   *
   * Checks: event shape, unique ids, contiguous integer sequences (starting at
   * `options.sequence_start` when given), optional per-event signatures
   * (`verifyEventSignature`; with `requireSignatures` every event must be
   * signed), and an optional `expectedRoot` (v2 root) to pin the restored set.
   */
  static restore(events: readonly ChainEvent[], options: ChainSinkOptions & RestoreOptions = {}): AuditChain {
    const { verifyEventSignature, requireSignatures, expectedRoot, ...sinkOpts } = options;
    const first = events.length ? events[0]!.sequence : undefined;
    const chain = new AuditChain({ ...sinkOpts, sequence_start: sinkOpts.sequence_start ?? first ?? 0 });
    chain.replay(events, { verifyEventSignature, requireSignatures });
    if (expectedRoot !== undefined && chain.rollMerkleRoot() !== expectedRoot) {
      throw new Error("AuditChain.restore: merkle root does not match expectedRoot");
    }
    return chain;
  }

  /**
   * Append events that already exist elsewhere (another process's appends to
   * the shared JSONL, a restore) after verifying they extend this chain:
   * shape, unique ids, and sequences that continue exactly from the current
   * tail. Nothing is written to `path`. All-or-nothing: throws without
   * changing the chain if any event fails.
   */
  replay(events: readonly ChainEvent[], opts: Omit<RestoreOptions, "expectedRoot"> = {}): void {
    if (opts.requireSignatures && !opts.verifyEventSignature) {
      // Previously accepted unsigned events silently: "require" with no way to check is a caller bug.
      throw new Error("AuditChain.replay: requireSignatures needs verifyEventSignature");
    }
    const seen = new Set(this._events.map((e) => e.id));
    const leaves: Buffer[] = [];
    const copies: ChainEvent[] = [];
    let expected = this.nextSequence;
    events.forEach((ev, i) => {
      if (
        !ev || typeof ev !== "object" || typeof ev.id !== "string" || !ev.id ||
        typeof ev.kind !== "string" || typeof ev.occurred_at !== "string" ||
        !ev.payload || typeof ev.payload !== "object" || Array.isArray(ev.payload) ||
        (ev.signature !== undefined && typeof ev.signature !== "string") ||
        (ev.parent_id !== undefined && typeof ev.parent_id !== "string")
      ) {
        throw new Error(`AuditChain.replay: malformed event at index ${i}`);
      }
      if (seen.has(ev.id)) throw new Error(`AuditChain.replay: duplicate event id ${ev.id} at index ${i}`);
      if (!isSafeInt(ev.sequence) || ev.sequence !== expected) {
        throw new Error(
          `AuditChain.replay: sequence ${String(ev.sequence)} at index ${i}, expected ${expected} (gap, duplicate or reorder)`,
        );
      }
      if (opts.verifyEventSignature) {
        if (!ev.signature) {
          if (opts.requireSignatures) throw new Error(`AuditChain.replay: unsigned event at index ${i}`);
        } else if (!opts.verifyEventSignature(ev)) {
          throw new Error(`AuditChain.replay: bad event signature at index ${i}`);
        }
      }
      seen.add(ev.id);
      const copy = deepFreeze(JSON.parse(JSON.stringify(ev)) as ChainEvent);
      copies.push(copy);
      leaves.push(leafHash(canonicalize(copy)));
      expected++;
    });
    for (let i = 0; i < copies.length; i++) {
      this._events.push(copies[i]!);
      this._leafHashes.push(leaves[i]!);
    }
    this.nextSequence = expected;
  }

  /** Roll the v2 (RFC 6962-style) Merkle root over emitted events. Empty stream → "". */
  rollMerkleRoot(): string {
    if (this._events.length === 0) return "";
    // The leaf cache is an optimisation only: any entry that is not a 32-byte
    // digest (e.g. written by code that predates v2 and patched internals) is
    // recomputed from its event, so the root always reflects the events.
    const cache = this._leafHashes as unknown[];
    const leaves = this._events.map((ev, i) => {
      const c = cache[i];
      return Buffer.isBuffer(c) && c.length === 32 ? c : leafHash(canonicalize(ev));
    });
    return merkleTreeHash(leaves, 0, leaves.length).toString("hex");
  }

  /**
   * Materialize the canonical v2 bundle object (consumed by the Article 12
   * zip writer). Signed when the chain was constructed with `signingKey`.
   */
  toBundle<TMeta extends Record<string, unknown> = Record<string, unknown>>(
    meta: TMeta = {} as TMeta,
  ): ChainBundleV2<TMeta> {
    const events = this._events.slice();
    const bundle: ChainBundleV2<TMeta> = {
      version: 2,
      built_at: new Date().toISOString(),
      meta,
      events,
      merkle_root: this.rollMerkleRoot(),
      event_count: events.length,
      first_sequence: events.length ? events[0]!.sequence : null,
      last_sequence: events.length ? events[events.length - 1]!.sequence : null,
    };
    return this.opts.signingKey ? signBundle(bundle, this.opts.signingKey) : bundle;
  }

  /**
   * Roll the full bundle and write it to `pathOut` as a single JSON document.
   * Useful for offline Article-12 export when the rolling JSONL is the live
   * stream and a snapshot bundle is what the regulator actually receives.
   *
   * Returns the bundle that was written.
   */
  rollAndExport<TMeta extends Record<string, unknown> = Record<string, unknown>>(
    args: { pathOut: string; meta?: TMeta },
  ): ChainBundleV2<TMeta> {
    const bundle = this.toBundle<TMeta>(args.meta ?? ({} as TMeta));
    try {
      mkdirSync(dirname(args.pathOut), { recursive: true });
    } catch {
      /* best-effort */
    }
    writeFileSync(args.pathOut, JSON.stringify(bundle, null, 2));
    return bundle;
  }
}

/** Verification options for {@link AuditChain.restore} / {@link AuditChain.replay}. */
export interface RestoreOptions {
  verifyEventSignature?: (event: ChainEvent) => boolean;
  /** With `verifyEventSignature`: reject unsigned events instead of skipping them. */
  requireSignatures?: boolean;
  /** v2 root the restored events must roll up to. */
  expectedRoot?: string;
}

/** Legacy (≤ 1.19.x) bundle: unsigned, no counters, odd-leaf-duplicating root. */
export interface ChainBundleV1<TMeta extends Record<string, unknown> = Record<string, unknown>> {
  version: 1;
  built_at: string;
  meta: TMeta;
  events: readonly ChainEvent[];
  merkle_root: string;
}

/** Ed25519 signature over {@link bundleSigningPayload}. */
export interface BundleSignature {
  alg: "Ed25519";
  /** Signer's `did:mp` identifier; self-certifies `public_key`. */
  did: Did;
  /** SPKI-DER hex Ed25519 public key. */
  public_key: string;
  /** Base64 signature. */
  value: string;
}

export interface ChainBundleV2<TMeta extends Record<string, unknown> = Record<string, unknown>> {
  version: 2;
  built_at: string;
  /** Not covered by the root or the signature — free to grow (e.g. `meta.anchor`). */
  meta: TMeta;
  events: readonly ChainEvent[];
  merkle_root: string;
  event_count: number;
  first_sequence: number | null;
  last_sequence: number | null;
  signature?: BundleSignature;
}

export type ChainBundle<TMeta extends Record<string, unknown> = Record<string, unknown>> =
  | ChainBundleV1<TMeta>
  | ChainBundleV2<TMeta>;

/** Stable JSON canonicalisation: sorted keys, no whitespace. */
export function canonicalize(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((item) => canonicalize(item)).join(",") + "]";
  const obj = value as Record<string, unknown>;
  // Match JSON transport semantics: undefined object properties disappear,
  // while undefined array entries become null. Otherwise a bundle can verify
  // in memory but fail after JSON.stringify/parse.
  const keys = Object.keys(obj).filter((key) => obj[key] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(obj[k])).join(",") + "}";
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

// ─── RFC 6962 Merkle tree (v2) ─────────────────────────────────────────────

const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);

function leafHash(data: string | Uint8Array): Buffer {
  return createHash("sha256").update(LEAF_PREFIX).update(data).digest();
}

function nodeHash(left: Buffer, right: Buffer): Buffer {
  return createHash("sha256").update(NODE_PREFIX).update(left).update(right).digest();
}

/** RFC 6962 §2.1 MTH over pre-hashed leaves[lo, hi). Requires hi > lo. */
function merkleTreeHash(leaves: readonly Buffer[], lo: number, hi: number): Buffer {
  const n = hi - lo;
  if (n === 1) return leaves[lo]!;
  // k = largest power of two strictly less than n
  let k = 1;
  while (k * 2 < n) k *= 2;
  return nodeHash(merkleTreeHash(leaves, lo, lo + k), merkleTreeHash(leaves, lo + k, hi));
}

/**
 * RFC 6962 Merkle Tree Hash of raw leaf inputs, hex. Exposed for independent
 * verifiers and known-answer tests. Empty input → "" (not SHA-256("")),
 * matching the bundle convention that an empty stream has no root.
 */
export function rfc6962MerkleRoot(leafInputs: readonly Uint8Array[]): string {
  if (leafInputs.length === 0) return "";
  const leaves = leafInputs.map((d) => leafHash(d));
  return merkleTreeHash(leaves, 0, leaves.length).toString("hex");
}

/** Legacy v1 root: hex-string concatenation, odd leaf paired with itself. */
function legacyV1Root(events: readonly ChainEvent[]): string {
  if (events.length === 0) return "";
  let layer = events.map((e) => sha256Hex(canonicalize(e)));
  while (layer.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      const a = layer[i]!;
      const b = layer[i + 1] ?? a;
      next.push(sha256Hex(a + b));
    }
    layer = next;
  }
  return layer[0]!;
}

function v2Root(events: readonly ChainEvent[]): string {
  if (events.length === 0) return "";
  const leaves = events.map((e) => leafHash(canonicalize(e)));
  return merkleTreeHash(leaves, 0, leaves.length).toString("hex");
}

// ─── Signing ───────────────────────────────────────────────────────────────

/**
 * The exact bytes (UTF-8 of this string) an Ed25519 bundle signature covers.
 * Committing to `event_count` and `last_sequence` is what makes truncation of
 * a signed bundle detectable.
 */
export function bundleSigningPayload(bundle: ChainBundleV2): string {
  return canonicalize({
    type: "mnemopay.audit-chain.bundle",
    version: 2,
    merkle_root: bundle.merkle_root,
    event_count: bundle.event_count,
    first_sequence: bundle.first_sequence,
    last_sequence: bundle.last_sequence,
    built_at: bundle.built_at,
  });
}

/** Return a copy of a v2 bundle carrying an Ed25519 signature by `key`. */
export function signBundle<TMeta extends Record<string, unknown>>(
  bundle: ChainBundleV2<TMeta>,
  key: BundleSigningKey,
): ChainBundleV2<TMeta> {
  if (bundle.version !== 2) throw new Error("signBundle: only v2 bundles can be signed");
  if (!publicKeyMatchesDid(key.did, key.publicKey)) {
    throw new Error("signBundle: publicKey does not self-certify did");
  }
  const { signature: _drop, ...unsigned } = bundle;
  return {
    ...unsigned,
    signature: {
      alg: "Ed25519",
      did: key.did,
      public_key: key.publicKey,
      value: didSign(key.did, key.privateKey, bundleSigningPayload(bundle)),
    },
  };
}

/** Per-event signer for `ChainSinkOptions.signer`, backed by a `did:mp` key. */
export function ed25519EventSigner(key: BundleSigningKey): (payload: string) => string {
  return (payload) => didSign(key.did, key.privateKey, payload);
}

/**
 * Per-event verifier for `VerifyBundleOptions.verifyEventSignature`: checks
 * the event's signature against `canonical(event without signature)`.
 */
export function ed25519EventVerifier(key: BundleVerifyKey): (event: ChainEvent) => boolean {
  return (event) => {
    if (!event.signature) return false;
    const { signature, ...rest } = event;
    return didVerify(key.did, signature, canonicalize(rest), key.publicKey);
  };
}

// ─── Verification ──────────────────────────────────────────────────────────

export interface VerifyBundleOptions {
  /** Re-verify each per-event signature. */
  verifyEventSignature?: (event: ChainEvent) => boolean;
  /**
   * Fail unless the bundle carries a valid Ed25519 bundle signature (so v1
   * bundles always fail), and — when `verifyEventSignature` is given — unless
   * every event carries a signature. Default **false** for back-compat: the
   * MCP `audit_bundle_export` tool and `toBundle()` without a `signingKey`
   * produce unsigned bundles. Without it, an unsigned bundle still returns
   * `ok: true` but with explicit `warnings`.
   */
  requireSignatures?: boolean;
  /**
   * Accept only these signers — each entry a `did:mp:` DID or an SPKI-DER hex
   * public key. Passing it (even `[]`) implies `requireSignatures: true`, so a
   * stripped signature or a v1 relabel cannot bypass the pin. Without it a
   * valid signature only proves *some* key signed; the result then warns
   * `signer not pinned`.
   */
  trustedSigners?: readonly string[];
}

export type VerifyBundleFailure =
  | "root_mismatch"
  | "bad_event_signature"
  | "missing_event_signature"
  | "missing_bundle_signature"
  | "bad_bundle_signature"
  | "untrusted_signer"
  | "sequence_not_contiguous"
  | "count_mismatch"
  | "unsupported_version"
  | "malformed_bundle";

export type BundleFormat = "v2" | "legacy-v1";

export type VerifyBundleResult =
  | {
      ok: true;
      format: BundleFormat;
      /** True only when a bundle-level Ed25519 signature verified. */
      signed: boolean;
      /** Signer DID when `signed`. */
      signer?: Did;
      /** Human-readable limits of what `ok: true` proves. Empty only for a signed, pinned v2 bundle. */
      warnings: string[];
    }
  | {
      ok: false;
      reason: VerifyBundleFailure;
      index?: number;
      format?: BundleFormat;
      warnings: string[];
    };

const WARN_UNSIGNED =
  "UNSIGNED: no bundle-level signature. ok:true proves internal consistency only — anyone who can edit this file can change, drop, append or truncate events and recompute merkle_root. Sign with AuditChain({ signingKey }) and verify with requireSignatures: true.";
const WARN_LEGACY =
  "LEGACY v1 bundle (weaker guarantees): no signature, no event count, odd-leaf-duplicating Merkle tree without leaf/node domain separation. Re-export with a current SDK for a v2 bundle.";
const WARN_UNPINNED =
  "Signer not pinned: the signature is valid for the key embedded in the bundle, which anyone can replace. Pass trustedSigners to prove WHO signed.";
const WARN_UNANCHORED =
  "Signed bundles prove what the signer sealed at built_at, not that it is the latest or complete history; anchor the root externally for that.";

function fail(
  reason: VerifyBundleFailure,
  warnings: string[],
  format?: BundleFormat,
  index?: number,
): VerifyBundleResult {
  return {
    ok: false,
    reason,
    ...(index !== undefined ? { index } : {}),
    ...(format ? { format } : {}),
    warnings,
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

function isSafeInt(x: unknown): x is number {
  return typeof x === "number" && Number.isSafeInteger(x);
}

/** events[i].sequence must be a safe integer equal to events[0].sequence + i. */
function contiguityError(events: readonly ChainEvent[]): number | null {
  for (let i = 0; i < events.length; i++) {
    const s = events[i]!.sequence;
    if (!isSafeInt(s)) return i;
    if (i > 0 && s !== events[0]!.sequence + i) return i;
  }
  return null;
}

/**
 * Verify an external chain bundle.
 *   1. Check the format version (unknown → fail closed).
 *   2. Check sequences are contiguous (and, for v2, match the declared counters).
 *   3. Recompute the Merkle root (v2: RFC 6962; v1: legacy algorithm).
 *   4. Verify the bundle signature (v2), and pin the signer if asked.
 *   5. Optionally re-verify each per-event signature.
 *
 * `ok: true` always comes with `format`, `signed` and `warnings` saying what
 * it does NOT prove. Callers that need tamper-evidence against whoever holds
 * the file must pass `requireSignatures: true` and `trustedSigners`.
 */
export function verifyBundle(bundle: ChainBundle, options: VerifyBundleOptions = {}): VerifyBundleResult {
  const warnings: string[] = [];
  if (!bundle || typeof bundle !== "object" || !Array.isArray(bundle.events) || typeof bundle.merkle_root !== "string") {
    return fail("malformed_bundle", warnings);
  }
  const version = (bundle as { version?: unknown }).version;
  if (version !== 1 && version !== 2) return fail("unsupported_version", warnings);
  const format: BundleFormat = version === 2 ? "v2" : "legacy-v1";
  const events = bundle.events;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i] as unknown;
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) return fail("malformed_bundle", warnings, format, i);
  }
  const gap = contiguityError(events);
  if (gap !== null) return fail("sequence_not_contiguous", warnings, format, gap);

  let signed = false;
  let signer: Did | undefined;
  // Pinning a signer only makes sense if a signature is required: otherwise an
  // attacker just strips the signature (or relabels the bundle v1) and the
  // pin is never consulted. trustedSigners therefore implies requireSignatures.
  const requireSignatures = options.requireSignatures === true || options.trustedSigners !== undefined;

  if (bundle.version === 2) {
    const first = events.length ? events[0]!.sequence : null;
    const last = events.length ? events[events.length - 1]!.sequence : null;
    if (bundle.event_count !== events.length || bundle.first_sequence !== first || bundle.last_sequence !== last) {
      return fail("count_mismatch", warnings, format);
    }
    if (v2Root(events) !== bundle.merkle_root) return fail("root_mismatch", warnings, format);

    const sig = bundle.signature;
    if (sig !== undefined) {
      if (
        !sig ||
        sig.alg !== "Ed25519" ||
        typeof sig.did !== "string" ||
        !isDid(sig.did) ||
        typeof sig.public_key !== "string" ||
        typeof sig.value !== "string" ||
        !didVerify(sig.did, sig.value, bundleSigningPayload(bundle), sig.public_key)
      ) {
        return fail("bad_bundle_signature", warnings, format);
      }
      if (options.trustedSigners) {
        const trusted = options.trustedSigners.some(
          (t) => t === sig.did || t.toLowerCase() === sig.public_key.toLowerCase(),
        );
        if (!trusted) return fail("untrusted_signer", warnings, format);
      } else {
        warnings.push(WARN_UNPINNED);
      }
      signed = true;
      signer = sig.did;
      warnings.push(WARN_UNANCHORED);
    } else if (requireSignatures) {
      return fail("missing_bundle_signature", warnings, format);
    } else {
      warnings.push(WARN_UNSIGNED);
    }
  } else {
    if (legacyV1Root(events) !== bundle.merkle_root) return fail("root_mismatch", [WARN_LEGACY], format);
    if (requireSignatures) return fail("missing_bundle_signature", [WARN_LEGACY], format);
    warnings.push(WARN_LEGACY, WARN_UNSIGNED);
  }

  if (options.verifyEventSignature) {
    let unsignedEvents = 0;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      if (!ev.signature) {
        if (requireSignatures) return fail("missing_event_signature", warnings, format, i);
        unsignedEvents++;
        continue;
      }
      if (!options.verifyEventSignature(ev)) return fail("bad_event_signature", warnings, format, i);
    }
    if (unsignedEvents > 0) {
      warnings.push(
        `${unsignedEvents} event(s) carry no per-event signature and were not signature-checked; pass requireSignatures: true to reject them.`,
      );
    }
  }

  return { ok: true, format, signed, ...(signer ? { signer } : {}), warnings };
}
