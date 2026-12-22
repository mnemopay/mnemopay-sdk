/**
 * Durable, verified per-tenant governance store for the MCP server.
 *
 * Review 2026-12-22 finding G3: the MCP server built `new ActionLedger()` over
 * an in-memory `AuditChain`, and the active policy defaulted on every start.
 * stdio MCP servers restart per client session, so the audit evidence and any
 * policy the approver set evaporated with the process.
 *
 * Layout (one directory per tenant):
 *   <root>/<tenant>/events.jsonl   AuditChain events, one JSON per line. Written by
 *                                  AuditChain itself ({ path, strict: true }), so an
 *                                  event is on disk before it joins the in-memory
 *                                  chain, and a failed write throws (fail closed).
 *   <root>/<tenant>/chain.log      Append-only running hash, one line per event:
 *                                  `<sequence> <h>` with h_i = sha256(h_{i-1} || leaf_i)
 *                                  and leaf_i = sha256(canonicalize(event_i)).
 *   <root>/<tenant>/lock           Held only for the few milliseconds of one append
 *                                  (or sync). Several processes may share a store --
 *                                  e.g. the agent's MCP server and an approver's
 *                                  server, or two MCP clients on one persist dir.
 *
 * Multi-process: every append runs under the lock and first syncs: events other
 * processes appended since our last look are read, verified against chain.log and
 * added to our in-memory chain, so sequences stay contiguous and every process
 * exports the same chain. Readers (export, policy lookups) sync too.
 *
 * The active policy is not a separate file: it is the `policy` carried by the last
 * `policy.set` event on the verified chain, so policy and evidence cannot disagree,
 * and a policy set in one process applies in every process on its next sync.
 *
 * Verification (on load and on every sync):
 *   - every line parses, sequences are contiguous from 0, ids are unique;
 *   - each event's running hash matches chain.log (an edited, reordered or replaced
 *     event inside the acknowledged chain fails -> refuse to load);
 *   - a difference ONLY at the tail (a writer that crashed or lost power between the
 *     two appends, or mid-line -- or someone appending/deleting tail lines, which
 *     looks the same) is recovered and recorded on the chain as an
 *     `audit.recovered` event, never silently accepted; the server then refuses to
 *     take the policy from the chain until an approver sets it again.
 * Restoring goes through AuditChain.replay() (public, verifying, all-or-nothing).
 *
 * Signing: `<tenant>/signing-key.json` holds an Ed25519 did:mp key (minted on
 * first use) that signs every exported bundle, so edits/truncation AFTER export
 * are detectable when the verifier pins that DID.
 *
 * Limits (stated, not hidden): the signing key and both files live in the same
 * directory, so whoever can write that directory can rewrite everything and
 * re-sign consistently; consistent truncation before export is not detectable
 * without an external anchor. This store detects accidental corruption and naive
 * edits and makes the restart behaviour honest.
 */

import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { AuditChain, canonicalize, sha256Hex } from "../governance/audit-chain.js";
import type { BundleSigningKey, ChainEvent } from "../governance/audit-chain.js";
import { isDid, mintDid, publicKeyMatchesDid } from "../identity/did.js";

const GENESIS = "0".repeat(64);
/** A lock older than this is stale even if its pid looks alive (pid reuse, hung writer). */
const LOCK_STALE_MS = 30_000;
/** An empty / unreadable lock (writer died between create and write) is stale after this. */
const UNREADABLE_LOCK_STALE_MS = 5_000;

export class GovernanceStoreError extends Error {
  constructor(message: string, readonly code: "verification_failed" | "locked" | "io") {
    super(message);
    this.name = "GovernanceStoreError";
  }
}

export interface RecoveryNote {
  /** Events present in events.jsonl but not acknowledged in chain.log (re-acknowledged). */
  unacknowledged_events: number;
  /** Events acknowledged in chain.log whose lines are gone from events.jsonl. */
  missing_events: number;
  /** A partial (unterminated) last line was dropped from events.jsonl or chain.log. */
  torn_line_discarded: boolean;
  /** chain.log head before recovery (evidence of what was acknowledged). */
  previous_head: string;
}

/** Directory name for a tenant: the id when it is filesystem-safe everywhere, else a hash. */
/**
 * Directory name for a tenant. Always `<lowercase slug>-<hash of the exact id>`:
 * the slug keeps it readable, the hash keeps ids that a case-insensitive
 * filesystem (Windows, macOS) or Windows name rules (trailing dots, reserved
 * names like NUL/CON) would otherwise fold together ("Alice" vs "alice") apart.
 */
export function tenantDirName(tenantId: string): string {
  const slug = tenantId.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 40) || "t";
  return `${slug}-${createHash("sha256").update(tenantId).digest("hex").slice(0, 16)}`;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM: the process exists but belongs to someone else.
    return err?.code === "EPERM";
  }
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

function lockWaitMs(): number {
  const n = Number(process.env.MNEMOPAY_GOVERNANCE_LOCK_WAIT_MS);
  return Number.isFinite(n) && n >= 0 ? n : 5_000;
}

/** Locks this process holds right now (sync code, so at most one at a time per store). */
const heldLocks = new Set<string>();
let exitHookInstalled = false;

function acquireLock(lockPath: string): void {
  const deadline = Date.now() + lockWaitMs();
  let delay = 2;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      } catch (writeErr: any) {
        // Don't leave an empty lock behind for everyone else to wait on.
        try { fs.closeSync(fd); } catch { /* ignore */ }
        try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
        throw new GovernanceStoreError(`cannot write governance lock: ${writeErr?.message || writeErr}`, "io");
      }
      fs.closeSync(fd);
      heldLocks.add(lockPath);
      if (!exitHookInstalled) {
        exitHookInstalled = true;
        process.on("exit", () => {
          for (const l of heldLocks) { try { fs.unlinkSync(l); } catch { /* best effort */ } }
        });
      }
      return;
    } catch (err: any) {
      if (err instanceof GovernanceStoreError) throw err;
      if (err?.code !== "EEXIST") {
        throw new GovernanceStoreError(`cannot create governance lock: ${err?.message || err}`, "io");
      }
    }
    // Someone holds it. Stale if the holder is dead, it is our own pid (we never
    // leave it held between calls), it has been held implausibly long, or it is
    // empty/unreadable for longer than a create-then-write could take.
    let raw = "";
    let ageMs = 0;
    try {
      raw = fs.readFileSync(lockPath, "utf8");
      ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
    } catch {
      continue; // vanished between our create attempt and the read: retry now
    }
    let holder = NaN;
    try { holder = Number(JSON.parse(raw)?.pid); } catch { /* unreadable */ }
    const readable = Number.isInteger(holder) && holder > 0;
    const stale = readable
      ? (holder === process.pid ? !heldLocks.has(lockPath) : !pidAlive(holder) || ageMs > LOCK_STALE_MS)
      : ageMs > UNREADABLE_LOCK_STALE_MS;
    if (stale) {
      try {
        // Only remove the lock we judged stale (not one a racing process just took).
        if (fs.readFileSync(lockPath, "utf8") === raw) fs.unlinkSync(lockPath);
      } catch { /* raced; retry */ }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new GovernanceStoreError(
        `governance store is locked by another MnemoPay process (pid ${holder}) and did not free up in time`,
        "locked",
      );
    }
    sleepMs(delay);
    delay = Math.min(delay * 2, 50);
  }
}

function releaseLock(lockPath: string): void {
  if (!heldLocks.delete(lockPath)) return;
  try { fs.unlinkSync(lockPath); } catch { /* best effort */ }
}

/** Bytes of `file` from `offset`, split into complete lines + the byte length they cover. */
function readNewLines(file: string, offset: number): { lines: string[]; consumed: number; tornTail: boolean } {
  let buf: Buffer;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      if (size < offset) {
        throw new GovernanceStoreError("audit chain verification failed: a store file shrank under us (truncated by something else)", "verification_failed");
      }
      buf = Buffer.alloc(size - offset);
      if (buf.length) fs.readSync(fd, buf, 0, buf.length, offset);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err: any) {
    if (err instanceof GovernanceStoreError) throw err;
    if (err?.code === "ENOENT") return { lines: [], consumed: 0, tornTail: false };
    throw new GovernanceStoreError(`cannot read governance store: ${err?.message || err}`, "io");
  }
  const lastNl = buf.lastIndexOf(0x0a);
  const complete = lastNl >= 0 ? buf.subarray(0, lastNl + 1) : Buffer.alloc(0);
  const lines = complete.toString("utf8").split("\n").filter((l) => l.length > 0);
  return { lines, consumed: complete.length, tornTail: buf.length > complete.length };
}

function isEvent(x: any): x is ChainEvent {
  return x && typeof x === "object" && typeof x.id === "string" && typeof x.sequence === "number"
    && typeof x.occurred_at === "string" && typeof x.kind === "string"
    && x.payload !== null && typeof x.payload === "object" && !Array.isArray(x.payload);
}

function fail(message: string): never {
  throw new GovernanceStoreError(`audit chain verification failed: ${message}`, "verification_failed");
}

/**
 * The tenant's bundle-signing key: an Ed25519 `did:mp` key minted on first use
 * and kept in `<tenant dir>/signing-key.json` (mode 0600 where the OS honours it).
 * Every MCP audit export is signed with it, so a bundle can be checked against
 * this installation's DID. It lives next to the chain, so it proves "exported by
 * this installation and not altered since" -- not protection against someone who
 * can read and write the governance directory. Never logged or exported.
 * Called with the store lock held, so concurrent processes agree on one key.
 */
function loadOrCreateSigningKey(file: string): BundleSigningKey {
  if (fs.existsSync(file)) {
    let k: Partial<BundleSigningKey> | null = null;
    try { k = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* handled below */ }
    if (!k || typeof k.did !== "string" || !isDid(k.did) || typeof k.privateKey !== "string" ||
        typeof k.publicKey !== "string" || !publicKeyMatchesDid(k.did, k.publicKey)) {
      throw new GovernanceStoreError("governance signing key file is unreadable or invalid (refusing to load)", "verification_failed");
    }
    return { did: k.did, privateKey: k.privateKey, publicKey: k.publicKey };
  }
  const minted = mintDid();
  const key: BundleSigningKey = { did: minted.did, privateKey: minted.privateKey, publicKey: minted.publicKey };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(key), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return key;
}

export class GovernanceStore {
  readonly dir: string;
  readonly chain: AuditChain;
  /** DID whose key signs this tenant's exported bundles (pin it when verifying). */
  readonly signerDid: string;
  /** Set when this process had to recover the stored chain at load (also recorded on the chain). */
  recovered: RecoveryNote | null = null;
  private readonly eventsFile: string;
  private readonly chainFile: string;
  private readonly lockFile: string;
  private head = GENESIS;
  private evOffset = 0;
  private chOffset = 0;
  private closed = false;
  /** Set when the store can no longer be trusted in this process (fail closed until restart). */
  private brokenReason: string | null = null;
  private listeners: Array<(events: readonly ChainEvent[]) => void> = [];

  constructor(root: string, tenantId: string) {
    this.dir = path.join(root, tenantDirName(tenantId));
    this.eventsFile = path.join(this.dir, "events.jsonl");
    this.chainFile = path.join(this.dir, "chain.log");
    this.lockFile = path.join(this.dir, "lock");
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch (err: any) {
      throw new GovernanceStoreError(`cannot create governance dir: ${err?.message || err}`, "io");
    }
    // Under the lock so concurrent first starts agree on one key.
    const key = this.withLock(() => loadOrCreateSigningKey(path.join(this.dir, "signing-key.json")));
    this.signerDid = key.did;
    // Signs every toBundle(); stored events are restored through the public,
    // verifying AuditChain.replay() in syncLocked (never by patching internals).
    this.chain = new AuditChain({ path: this.eventsFile, strict: true, signingKey: key });
    this.withLock(() => this.syncLocked());
  }

  /** Called with events other processes appended, after they verified (e.g. to pick up policy.set). */
  onExternalEvents(fn: (events: readonly ChainEvent[]) => void): void {
    this.listeners.push(fn);
  }

  /** Why the store refuses writes, or null when healthy. */
  get unavailableReason(): string | null {
    if (this.closed) return "governance store is closed";
    return this.brokenReason;
  }

  private withLock<T>(fn: () => T): T {
    acquireLock(this.lockFile);
    try {
      return fn();
    } finally {
      releaseLock(this.lockFile);
    }
  }

  /** Bring the in-memory chain up to date with the files (other writers). */
  refresh(): void {
    if (this.unavailableReason) throw new GovernanceStoreError(`audit store unavailable (fail closed): ${this.unavailableReason}`, "io");
    try {
      this.withLock(() => this.syncLocked());
    } catch (err: any) {
      if (err instanceof GovernanceStoreError && err.code === "verification_failed") this.brokenReason = err.message;
      throw err;
    }
  }

  /**
   * Append an event: under the lock, sync first, then events.jsonl (AuditChain
   * strict mode: throws and leaves memory untouched on failure), then the
   * running hash. If the hash append fails the event is on disk but
   * unacknowledged; this process stops writing (fail closed) and the next sync
   * (here after restart, or in another process) re-acknowledges it and records
   * an `audit.recovered` event.
   */
  emit(kind: string, payload: Record<string, unknown>, parent_id?: string): ChainEvent {
    const why = this.unavailableReason;
    if (why) throw new GovernanceStoreError(`audit store unavailable (fail closed): ${why}`, "io");
    try {
      return this.withLock(() => {
        this.syncLocked();
        return this.appendLocked(kind, payload, parent_id);
      });
    } catch (err: any) {
      if (err instanceof GovernanceStoreError && err.code === "verification_failed") this.brokenReason = err.message;
      throw err;
    }
  }

  private appendLocked(kind: string, payload: Record<string, unknown>, parent_id?: string): ChainEvent {
    const event = this.chain.emit(kind, payload, parent_id);
    this.evOffset += Buffer.byteLength(JSON.stringify(event) + "\n");
    const next = sha256Hex(this.head + sha256Hex(canonicalize(event)));
    const line = `${event.sequence} ${next}\n`;
    try {
      fs.appendFileSync(this.chainFile, line);
    } catch (err: any) {
      this.brokenReason = `chain.log append failed: ${err?.message || err}`;
      throw new GovernanceStoreError(`audit store unavailable (fail closed): ${this.brokenReason}`, "io");
    }
    this.chOffset += Buffer.byteLength(line);
    this.head = next;
    return event;
  }

  /** Read and verify what other writers appended; recover a crashed writer's tail. Lock held. */
  private syncLocked(): void {
    const ev = readNewLines(this.eventsFile, this.evOffset);
    const ch = readNewLines(this.chainFile, this.chOffset);
    if (ev.lines.length === 0 && ch.lines.length === 0 && !ev.tornTail && !ch.tornTail) return;

    const base = this.chain.events().length;
    const seen = new Set(this.chain.events().map((e) => e.id));
    const fresh: ChainEvent[] = [];
    for (let i = 0; i < ev.lines.length; i++) {
      let parsed: unknown;
      try { parsed = JSON.parse(ev.lines[i]!); } catch { fail(`event ${base + i} is not valid JSON`); }
      if (!isEvent(parsed)) fail(`event ${base + i} is not an audit event`);
      if (parsed.sequence !== base + i) fail(`sequence ${parsed.sequence} at position ${base + i} (gap, reorder or duplicate)`);
      if (seen.has(parsed.id)) fail(`duplicate event id at position ${base + i}`);
      seen.add(parsed.id);
      fresh.push(parsed);
    }
    const acked: string[] = [];
    for (let i = 0; i < ch.lines.length; i++) {
      const m = /^(\d+) ([0-9a-f]{64})$/.exec(ch.lines[i]!);
      if (!m || Number(m[1]) !== base + i) fail(`chain.log entry ${base + i} is malformed`);
      acked.push(m[2]!);
    }

    const running: string[] = [];
    let h = this.head;
    for (const e of fresh) {
      h = sha256Hex(h + sha256Hex(canonicalize(e)));
      running.push(h);
    }
    const common = Math.min(running.length, acked.length);
    for (let i = 0; i < common; i++) {
      if (running[i] !== acked[i]) {
        fail(`event ${base + i} does not match its acknowledged hash (edited, reordered or replaced)`);
      }
    }

    const unacknowledged = running.length - common;
    const missing = acked.length - common;
    const torn = ev.tornTail || ch.tornTail;
    const previousHead = acked.length ? acked[acked.length - 1]! : this.head;

    // Adopt the verified events through AuditChain's public, all-or-nothing
    // replay (it re-checks shape, unique ids and contiguous sequences).
    if (fresh.length) {
      try {
        this.chain.replay(fresh);
      } catch (err: any) {
        fail(`replay rejected the stored events (${err?.message || err})`);
      }
    }
    this.head = running.length ? running[running.length - 1]! : this.head;
    this.evOffset += ev.consumed;
    this.chOffset += ch.consumed;

    if (unacknowledged > 0 || missing > 0 || torn) {
      // A writer died between (or during) its two appends. Rewrite both files to
      // the verified events + their hashes, then record the gap on the chain.
      const all = this.chain.events();
      let hh = GENESIS;
      const hashes = all.map((e) => (hh = sha256Hex(hh + sha256Hex(canonicalize(e)))));
      this.atomicWrite(this.eventsFile, all.map((e) => JSON.stringify(e) + "\n").join(""));
      this.atomicWrite(this.chainFile, hashes.map((r, i) => `${i} ${r}\n`).join(""));
      this.evOffset = fs.statSync(this.eventsFile).size;
      this.chOffset = fs.statSync(this.chainFile).size;
      const note: RecoveryNote = {
        unacknowledged_events: unacknowledged,
        missing_events: missing,
        torn_line_discarded: torn,
        previous_head: previousHead,
      };
      this.recovered = note;
      fresh.push(this.appendLocked("audit.recovered", { ...note }));
    }

    if (fresh.length && this.listeners.length) {
      for (const fn of this.listeners) fn(fresh);
    }
  }

  private atomicWrite(file: string, content: string): void {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content);
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (err: any) {
        // Windows: AV / indexer can hold the target briefly.
        if (attempt >= 5 || (err?.code !== "EPERM" && err?.code !== "EBUSY")) throw err;
        sleepMs(50);
      }
    }
  }

  /** Latest `policy.set` event's payload on the chain, or null. */
  lastPolicySet(): Record<string, unknown> | null {
    const events = this.chain.events();
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.kind === "policy.set") return events[i]!.payload;
    }
    return null;
  }

  close(): void {
    this.closed = true;
  }
}

/**
 * AuditChain facade handed to ActionLedger: emits go through the store (sync +
 * events.jsonl + chain.log); reads (events, root, bundle) sync first so they
 * include other processes' events.
 */
export function storeBackedChain(store: GovernanceStore): AuditChain {
  const chain = store.chain;
  const syncing = new Set(["events", "rollMerkleRoot", "toBundle", "rollAndExport"]);
  return new Proxy(chain, {
    get(target, prop, receiver) {
      if (prop === "emit") {
        return (kind: string, payload: Record<string, unknown>, parent_id?: string) => store.emit(kind, payload, parent_id);
      }
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      if (typeof prop === "string" && syncing.has(prop)) {
        return (...args: unknown[]) => {
          store.refresh();
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return v.bind(target);
    },
  });
}
