#!/usr/bin/env node
/**
 * MnemoPay Unified MCP Server
 *
 * Exposes MnemoPay SDK methods as MCP tools. Any MCP-compatible client
 * (Claude Desktop, Cursor, Windsurf, OpenClaw, Hermes) gets agent governance
 * (policy verdicts, action ledger, audit bundles) + memory + wallet instantly.
 *
 * Usage:
 *   npx -y --package=@mnemopay/sdk mnemopay-mcp                       # stdio, essentials (default)
 *   npx -y --package=@mnemopay/sdk mnemopay-mcp --tools=all           # all 95 tools
 *   npx -y --package=@mnemopay/sdk mnemopay-mcp --tools=memory,wallet # memory + wallet only
 *   npx -y --package=@mnemopay/sdk mnemopay-mcp --http                # HTTP mode (port from PORT, default 3200)
 *   (`npx -y @mnemopay/sdk` also works from 2.0.0, via the `sdk` bin alias.
 *   For MNEMOPAY_PAYMENT_RAIL=stripe add `--package=stripe`: it is an optional peer.)
 *
 * Tool groups (pass via --tools=... or MNEMOPAY_TOOLS env var):
 *   essentials  governance + memory + wallet + tx   (default — 25 tools)
 *   memory      remember/recall/forget/reinforce/consolidate
 *   wallet      balance/profile/history/logs
 *   tx          charge/settle/refund/dispute/receipt_get
 *   commerce    shop_* + checkout executor
 *   hitl        approval queue (shop + charge requests)
 *   payments    payment_method_* + payout_*
 *   webhooks    webhook_register/list
 *   fico        agent_fico_score/behavioral/anomaly/fraud/reputation (alias: reputation)
 *   security    memory_integrity_check/history_export
 *   governance  charter/policy/risk/action-ledger/audit-bundle tools
 *   identity    KYA identity + scoped capability tokens + kill switch
 *   skills      governed declarative skill policy preview/execution plan
 *   spatial     GridStamp evidence validation/attachment/audit export
 *   agent_os    durable browser/code/computer/skill/brain jobs + operations
 *   organization_admin  members/invitations/policies/agents/limits
 *   operator    processes/approvals/activity/emergency controls
 *   agent       essentials + commerce + hitl + payments + webhooks
 *   all         every tool (95)
 *
 * Environment:
 *   MNEMOPAY_TOOLS      — Comma-separated group list (alternative to --tools)
 *   MNEMOPAY_AGENT_ID   — Agent identifier (default: "mcp-agent")
 *   MNEMOPAY_MODE       — "quick" or "production" (default: "quick")
 *   MNEMO_URL           — Mnemosyne API URL (production mode)
 *   AGENTPAY_URL        — AgentPay API URL (production mode)
 *   MNEMO_API_KEY       — Mnemosyne API key (production mode)
 *   AGENTPAY_API_KEY    — AgentPay API key (production mode)
 *   MNEMOPAY_TRANSPORT  — "http" to serve HTTP (same as --http). PORT alone no longer does.
 *   MNEMOPAY_APPROVER_TOKEN — human approver credential: charge_approve/reject, shop_approve/reject,
 *                          operator_approval_decide and policy_set (give it only to the human)
 *   MNEMOPAY_GOVERNANCE_DIR — where per-tenant audit chains live (default <persist dir>/governance)
 *   MNEMOPAY_GOVERNANCE_PERSIST — "0" keeps governance in memory only (evidence lost on exit)
 *   MNEMOPAY_PAYOUT_FX_USD — USD per unit of the payout rail currency; without it payouts need approval
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { MnemoPay, MnemoPayLite, RateLimiter, constantTimeEqual, AgentCreditScore, MerkleTree, BehavioralEngine, EWMADetector, IdentityRegistry } from "../index.js";
import type { Permission } from "../identity.js";

// Single source of truth for the version the server reports (was hard-coded and stale).
const PKG_VERSION: string = (require("../../package.json") as { version: string }).version;
import { StripeRail, LightningRail, MockRail } from "../rails/index.js";
import { PaystackRail } from "../rails/paystack.js";
import type { PaymentRail } from "../rails/index.js";
import type { RequestContext, FraudConfig } from "../fraud.js";
import { PersistentApprovalQueue } from "../storage/approval-queue.js";
import { WebhookStore, isBlockedWebhookHost } from "../storage/webhooks.js";
import { SQLiteAdapter } from "../recall/persistence/sqlite.js";
import { localEmbed } from "../recall/engine.js";
import {
  ActionLedger,
  attachSpatialEvidence,
  buildRiskPolicy,
  classifyRisk,
  compilePolicy,
  evaluateAction,
  InMemoryRateCounter,
  lintPolicy,
  MerkleAudit,
  fingerprintSpatialEvidence,
  validateCharter,
  verifySpatialEvidence,
  verifyBundle,
} from "../governance/index.js";
import type { ChainBundle, CompiledPolicy, Policy, PolicyAction, PolicyVerdict, SpatialEvidence } from "../governance/index.js";
import { GovernanceStore, GovernanceStoreError, storeBackedChain } from "./governance-store.js";
import { policyForSkill, runSkill } from "../skills/index.js";
import type { MnemoSkill, SkillActRequest, SkillPermissions } from "../skills/index.js";
import * as fs from "fs";

// ─── Security: MCP-level rate limiter ────────────────────────────────────────
// Separate from per-agent fraud rate limits — this guards the MCP server itself.

const MCP_RATE_LIMIT = {
  maxCallsPerMinute: 60,
  maxCallsPerHour: 500,
};

class McpRateLimiter {
  private timestamps: number[] = [];
  check(): void {
    const now = Date.now();
    this.timestamps = this.timestamps.filter(t => now - t < 3_600_000);
    const lastMinute = this.timestamps.filter(t => now - t < 60_000).length;
    if (lastMinute >= MCP_RATE_LIMIT.maxCallsPerMinute) {
      throw new Error("MCP rate limit exceeded: too many calls per minute");
    }
    if (this.timestamps.length >= MCP_RATE_LIMIT.maxCallsPerHour) {
      throw new Error("MCP rate limit exceeded: too many calls per hour");
    }
    this.timestamps.push(now);
  }
}

const mcpLimiter = new McpRateLimiter();

type Agent = MnemoPayLite | MnemoPay;

// ─── Agent initialization ───────────────────────────────────────────────────

/**
 * Resolve the per-process agent config (rail + fraud/metering knobs +
 * persistence dir) ONCE so the boot agent and every per-tenant agent share the
 * exact same posture. Building a fresh PaymentRail per tenant would be wasteful
 * and (for Stripe) re-instantiate a client per tenant, so the rail instance is
 * shared — it's stateless w.r.t. agent id (the agentId is passed per charge via
 * createHold(amount, reason, agentId)). Only the wallet/ledger/memory (keyed by
 * agentId inside MnemoPayLite) differ per tenant.
 */
interface ResolvedAgentConfig {
  mode: "quick" | "production";
  paymentRail?: PaymentRail;
  fraud?: Partial<FraudConfig>;
  recall?: "score" | "vector" | "hybrid";
  debug: boolean;
  openaiApiKey?: string;
  /** Explicit persist dir to enablePersistence() on, or undefined to rely on auto-detect. */
  persistDir?: string;
  /** True when MNEMOPAY_PERSIST_DIR was explicitly set (auto-detect already covers it). */
  persistDirIsEnv: boolean;
}

let _resolvedConfig: ResolvedAgentConfig | null = null;

function resolveAgentConfig(): ResolvedAgentConfig {
  if (_resolvedConfig) return _resolvedConfig;
  const mode = (process.env.MNEMOPAY_MODE || "quick") === "production" ? "production" : "quick";

  if (mode === "production") {
    _resolvedConfig = { mode, debug: process.env.DEBUG === "true", persistDirIsEnv: false };
    return _resolvedConfig;
  }

  // ── Payment rail selection ────────────────────────────────────────────────
  // Set MNEMOPAY_PAYMENT_RAIL to "stripe", "paystack", or "lightning".
  // Defaults to MockRail when no rail/keys are configured (backwards compatible).
  const railName = (process.env.MNEMOPAY_PAYMENT_RAIL || "mock").toLowerCase();
  let paymentRail: PaymentRail;

  switch (railName) {
    case "stripe": {
      const key = process.env.STRIPE_SECRET_KEY;
      if (!key) throw new Error("STRIPE_SECRET_KEY required when MNEMOPAY_PAYMENT_RAIL=stripe");
      const currency = process.env.STRIPE_CURRENCY || "usd";
      paymentRail = new StripeRail(key, currency);
      break;
    }
    case "paystack": {
      const key = process.env.PAYSTACK_SECRET_KEY;
      if (!key) throw new Error("PAYSTACK_SECRET_KEY required when MNEMOPAY_PAYMENT_RAIL=paystack");
      const currency = (process.env.PAYSTACK_CURRENCY || "NGN") as any;
      paymentRail = new PaystackRail(key, { currency });
      break;
    }
    case "lightning": {
      const url = process.env.LIGHTNING_LND_URL;
      const macaroon = process.env.LIGHTNING_MACAROON;
      if (!url || !macaroon) throw new Error("LIGHTNING_LND_URL and LIGHTNING_MACAROON required when MNEMOPAY_PAYMENT_RAIL=lightning");
      const btcPrice = Number(process.env.LIGHTNING_BTC_PRICE) || 60000;
      paymentRail = new LightningRail(url, macaroon, btcPrice);
      break;
    }
    default:
      paymentRail = new MockRail();
  }

  const recall = (process.env.MNEMOPAY_RECALL as "score" | "vector" | "hybrid") || undefined;

  // ── Fraud / metering config from env ──────────────────────────────────────
  // The stock FraudGuard defaults (30-min settlement hold, 0.75 block threshold,
  // 5 charges/min) are tuned for adversarial third-party marketplace escrow and
  // BREAK first-party metering (immediate per-LLM-call settle, rapid identical
  // micro-charges). A metering deploy sets MNEMOPAY_METERING=1 to relax all of
  // them; individual knobs can still be overridden via env. Receipt shape is
  // unchanged — only the risk gate differs.
  const metering =
    process.env.MNEMOPAY_METERING === "1" || process.env.MNEMOPAY_METERING === "true";
  const numEnv = (name: string): number | undefined => {
    const v = process.env[name];
    if (v === undefined || v === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const fraudConfig: Partial<FraudConfig> = {};
  if (metering) {
    fraudConfig.settlementHoldMinutes = 0;
    fraudConfig.blockThreshold = 1.01; // never hard-block first-party metering
    fraudConfig.maxChargesPerMinute = 10_000;
    fraudConfig.maxChargesPerHour = 100_000;
    fraudConfig.maxChargesPerDay = 1_000_000;
    fraudConfig.maxDailyVolume = 1_000_000;
  }
  // Per-knob env overrides (apply on top of, or instead of, the metering preset).
  const holdMin = numEnv("MNEMOPAY_SETTLEMENT_HOLD_MINUTES");
  if (holdMin !== undefined) fraudConfig.settlementHoldMinutes = holdMin;
  const blockThr = numEnv("MNEMOPAY_BLOCK_THRESHOLD");
  if (blockThr !== undefined) fraudConfig.blockThreshold = blockThr;
  const maxPerMin = numEnv("MNEMOPAY_MAX_CHARGES_PER_MINUTE");
  if (maxPerMin !== undefined) fraudConfig.maxChargesPerMinute = maxPerMin;

  // Enable file persistence — always on by default.
  // Priority: MNEMOPAY_PERSIST_DIR env > Fly.io /data > ~/.mnemopay/data
  const persistDir =
    process.env.MNEMOPAY_PERSIST_DIR ||
    (process.env.FLY_APP_NAME ? "/data" : undefined) ||
    require("path").join(require("os").homedir(), ".mnemopay", "data");

  _resolvedConfig = {
    mode,
    paymentRail,
    fraud: Object.keys(fraudConfig).length > 0 ? fraudConfig : undefined,
    recall,
    debug: process.env.DEBUG === "true",
    openaiApiKey: process.env.OPENAI_API_KEY,
    persistDir,
    persistDirIsEnv: Boolean(process.env.MNEMOPAY_PERSIST_DIR),
  };
  return _resolvedConfig;
}

/**
 * Build a single agent for a given agent id using the shared resolved config.
 * The boot agent and every per-tenant agent come through here so they're
 * identical except for their agent id (which keys the wallet/ledger/memory and
 * the on-disk `${agentId}.json` persistence file).
 */
function buildAgentFor(agentId: string, opts: { sandbox?: boolean } = {}): Agent {
  const cfg = resolveAgentConfig();

  if (cfg.mode === "production") {
    return MnemoPay.create({
      agentId,
      mnemoUrl: process.env.MNEMO_URL || "http://localhost:8100",
      agentpayUrl: process.env.AGENTPAY_URL || "http://localhost:3100",
      mnemoApiKey: process.env.MNEMO_API_KEY,
      agentpayApiKey: process.env.AGENTPAY_API_KEY,
      debug: cfg.debug,
    });
  }

  const agent = MnemoPay.quick(agentId, {
    debug: cfg.debug,
    recall: cfg.recall,
    openaiApiKey: cfg.openaiApiKey,
    // A sandbox (test-mode) tenant never touches the process's real rail: its
    // charges escrow on an in-memory MockRail, so a free sandbox key cannot
    // create objects on a live Stripe account.
    paymentRail: opts.sandbox ? new MockRail() : cfg.paymentRail,
    fraud: cfg.fraud,
  });

  // Each tenant persists to its own `${agentId}.json` under the shared dir.
  // When MNEMOPAY_PERSIST_DIR is set, MnemoPayLite already auto-enables it in
  // its constructor — so we only call enablePersistence for the fallback dirs.
  if (!cfg.persistDirIsEnv && cfg.persistDir) {
    (agent as MnemoPayLite).enablePersistence(cfg.persistDir);
  }

  return agent;
}

function createAgent(): Agent {
  return buildAgentFor(process.env.MNEMOPAY_AGENT_ID || "mcp-agent");
}

// ─── Per-tenant agent registry (multi-tenant wallet routing) ─────────────────
//
// One shared substrate, but each charge/settle/ledger entry is scoped to the
// CALLING tenant's own agent id (sent via the `X-MnemoPay-Agent` header on the
// REST/HTTP path, or the `_agentId` param on a direct MCP call). We lazily
// build one MnemoPayLite per tenant id — each is its own wallet + double-entry
// ledger + memory bank + `${agentId}.json` persistence file, so tenant A's
// money and memories are physically isolated from tenant B's. No per-request
// identity → the boot agent is used (existing single-tenant callers unchanged).
//
// Agent ids are validated to a safe charset to keep them filesystem-safe (they
// become a persistence filename) and prevent traversal.

const TENANT_AGENT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Ids that would collide with non-wallet files living in the same data dir
 * (`<dir>/tenant-keys.json` is the API-key store).
 */
const RESERVED_TENANT_IDS = new Set(["tenant-keys", "approvals", "webhooks"]);

export function isValidTenantAgentId(id: string): boolean {
  return TENANT_AGENT_ID_RE.test(id) && !id.includes("..") && !RESERVED_TENANT_IDS.has(id.toLowerCase());
}

// ─── Tenant helpers (isolation of approvals / governance / webhooks / commerce) ──
//
// The wallet-level AgentRegistry above isolates money and memory per tenant.
// Everything below used to be one process-global singleton shared by every
// tenant (audit S1). Each piece is now keyed by the acting agent's id.

function defaultTenantId(): string {
  return process.env.MNEMOPAY_AGENT_ID || "mcp-agent";
}

/** The tenant (agent id) a tool call is acting for. */
function tenantIdOf(agent: Agent): string {
  return String((agent as any)?.agentId || defaultTenantId());
}

/**
 * Does `entryTenant` (stored on a queue row / subscription) belong to `acting`?
 * Rows written before tenant scoping have no owner and belong to the default
 * (boot) tenant only.
 */
function tenantOwns(entryTenant: string | null | undefined, acting: string): boolean {
  return (entryTenant ?? defaultTenantId()) === acting;
}

// ─── Human-approval separation (audit S2) ────────────────────────────────────
//
// charge_approve / charge_reject / shop_approve / shop_reject were ordinary
// tools, so the very agent that raised a request could approve it, which makes
// "human in the loop" decorative. They now need a credential the agent does not
// hold:
//   MNEMOPAY_APPROVER_TOKEN set  -> caller must present it (arg `_approverToken`,
//                                   or `X-MnemoPay-Approver-Token` on the REST API).
//   unset                        -> the approval tools are DISABLED (fail closed),
//                                   unless MNEMOPAY_ALLOW_SELF_APPROVAL=1 is set to
//                                   knowingly keep the old single-user behaviour.
// Give the token to the human-facing client only, never to the agent runtime.
export function requireApprover(args: Record<string, any>): void {
  const token = process.env.MNEMOPAY_APPROVER_TOKEN;
  if (token) {
    const provided = typeof args?._approverToken === "string" ? args._approverToken : "";
    if (!constantTimeEqual(provided, token)) {
      throw new Error("Approver authorization required: a valid approver token is needed for approval tools");
    }
    return;
  }
  if (process.env.MNEMOPAY_ALLOW_SELF_APPROVAL === "1") return;
  throw new Error(
    "Approval tools are disabled: set MNEMOPAY_APPROVER_TOKEN (and give it only to the human approver) " +
    "or MNEMOPAY_ALLOW_SELF_APPROVAL=1 to let the calling agent approve its own requests",
  );
}

export class AgentRegistry {
  private readonly cache = new Map<string, Agent>();
  /** Cap the number of distinct tenant agents held in-process (DoS guard). */
  static readonly MAX_TENANTS = 10_000;

  /**
   * @param isSandbox tells whether a tenant id belongs to a test-mode (sandbox)
   *   tenant; those get an in-memory MockRail instead of the process rail.
   */
  constructor(private readonly bootAgent: Agent, private readonly isSandbox?: (agentId: string) => boolean) {}

  /** The process boot agent (fallback when no per-request identity is given). */
  get boot(): Agent {
    return this.bootAgent;
  }

  /**
   * Resolve the agent for a request. `requestedAgentId` is the value from the
   * `X-MnemoPay-Agent` header / `_agentId` param. Empty/undefined → boot agent.
   * A request id equal to the boot agent's id also returns the boot agent (so
   * the boot wallet is never duplicated).
   */
  resolve(requestedAgentId?: string | null): Agent {
    const id = (requestedAgentId ?? "").trim();
    if (!id) return this.bootAgent;
    if (id === (this.bootAgent as any).agentId) return this.bootAgent;
    if (!isValidTenantAgentId(id)) {
      throw new Error("Invalid X-MnemoPay-Agent id");
    }
    let agent = this.cache.get(id);
    if (!agent) {
      if (this.cache.size >= AgentRegistry.MAX_TENANTS) {
        throw new Error("Too many tenant agents in-process");
      }
      agent = buildAgentFor(id, { sandbox: this.isSandbox?.(id) === true });
      this.cache.set(id, agent);
    }
    return agent;
  }

  tenantIds(): string[] {
    return [...this.cache.keys()];
  }
}

// ─── Client IP for rate limiting (audit D3) ──────────────────────────────────
/**
 * Identify the client WITHOUT trusting client-supplied headers. The leftmost
 * X-Forwarded-For entry (and X-Real-IP) are whatever the client wrote, so
 * keying rate limits on them let anyone choose a fresh bucket per request.
 * Each trusted proxy appends the address it saw, so the believable entry is
 * counted from the RIGHT: with N trusted hops it is XFF[len - N].
 *   MNEMOPAY_TRUSTED_PROXY_HOPS   proxies in front of us that append to XFF
 *                                 (default 1; 0 = ignore XFF, use the socket).
 *   MNEMOPAY_TRUST_FLY_CLIENT_IP=1 honour `fly-client-ip` (only safe when Fly's
 *                                 edge is the sole way in; spoofable elsewhere).
 */
export function clientIpFromRequest(req: any, opts: { trustedProxyHops?: number; trustFlyClientIp?: boolean } = {}): string {
  const rawHops = opts.trustedProxyHops ?? process.env.MNEMOPAY_TRUSTED_PROXY_HOPS;
  const parsed = rawHops === undefined || rawHops === "" ? 1 : Number.parseInt(String(rawHops), 10);
  const hops = Number.isInteger(parsed) && parsed >= 0 ? parsed : 1;
  const trustFly = opts.trustFlyClientIp ?? process.env.MNEMOPAY_TRUST_FLY_CLIENT_IP === "1";
  const headers = req?.headers || {};
  if (trustFly) {
    const fly = String(headers["fly-client-ip"] || "").trim();
    if (fly) return fly;
  }
  if (hops > 0) {
    const raw = headers["x-forwarded-for"];
    const parts = String(Array.isArray(raw) ? raw.join(",") : raw || "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length >= hops) return parts[parts.length - hops];
  }
  return req?.socket?.remoteAddress || "unknown";
}

// ─── Tenant API-key store (self-serve provisioning) ──────────────────────────
//
// The multi-tenant AgentRegistry above already scopes wallet/ledger/memory by
// agent id (the `X-MnemoPay-Agent` header). What it does NOT do is decide WHO is
// allowed to act as a given tenant — that gate lived entirely in the BizSuite
// portal (`/portal/verify-key`). For self-serve sign-up that is the broken link:
// the site emails a customer an `mp_…` key the substrate never minted and cannot
// validate, so the very first charge 403s.
//
// TenantKeyStore closes that loop WITHOUT inventing a parallel tenancy system:
// it is a thin authn layer that maps an opaque API key → an existing tenant
// agent id. The wallet itself is still the AgentRegistry's per-agent
// MnemoPayLite. A key is provisioned by the guarded `/tenant/provision` route
// and persisted as a salted SHA-256 hash (never the raw key) to
// `${persistDir}/tenant-keys.json`, alongside the per-tenant `${agentId}.json`
// wallet files. On every `/api/*` request the key is looked up here; a hit
// authenticates the caller AND resolves the acting agent id, so the emitted key
// authenticates subsequent /api/charge calls for exactly that tenant's wallet.
//
// Backward-compatible: when no tenant key matches, auth falls through to the
// existing portal check / Bearer MNEMOPAY_MCP_TOKEN path unchanged.

interface TenantKeyRecord {
  /** SHA-256(salt + apiKey), hex. The raw key is never stored. */
  keyHash: string;
  agentId: string;
  plan?: string;
  email?: string;
  createdAt: string;
  /** test = sandbox tenant (MockRail); live = the process rail. Absent on keys minted before 2.0.1. */
  mode?: "test" | "live";
  /** Set when a key is revoked; lookups then miss. */
  revokedAt?: string;
}

interface TenantKeyStoreFile {
  version: 1;
  /** Per-store random salt so a leaked file can't be rainbow-tabled offline. */
  salt: string;
  records: TenantKeyRecord[];
}

export class TenantKeyStore {
  private file: TenantKeyStoreFile;
  private readonly path: string | null;

  /** @param dir directory to persist `tenant-keys.json` into, or null for in-memory only (tests). */
  constructor(dir: string | null) {
    this.path = dir ? require("path").join(dir, "tenant-keys.json") : null;
    this.file = this.load();
  }

  private load(): TenantKeyStoreFile {
    if (this.path && fs.existsSync(this.path)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.path, "utf8")) as TenantKeyStoreFile;
        if (parsed && parsed.version === 1 && Array.isArray(parsed.records) && typeof parsed.salt === "string") {
          return parsed;
        }
        console.error("[mnemopay-mcp] tenant-keys.json malformed — starting a fresh store");
      } catch (err: any) {
        console.error(`[mnemopay-mcp] failed to read tenant-keys.json (${err?.message || err}); starting fresh`);
      }
    }
    return { version: 1, salt: require("crypto").randomBytes(16).toString("hex"), records: [] };
  }

  private persist(): void {
    if (!this.path) return;
    try {
      fs.mkdirSync(require("path").dirname(this.path), { recursive: true });
      // Write-then-rename for crash-safety; keys file is small so this is cheap.
      const tmp = `${this.path}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.file, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.path);
    } catch (err: any) {
      console.error(`[mnemopay-mcp] failed to persist tenant-keys.json: ${err?.message || err}`);
    }
  }

  private hash(apiKey: string): string {
    return require("crypto").createHash("sha256").update(this.file.salt + apiKey).digest("hex");
  }

  /** Number of active (non-revoked) keys — for diagnostics/tests. */
  size(): number {
    return this.file.records.filter(r => !r.revokedAt).length;
  }

  /**
   * Look up the tenant a key authenticates as. Constant-time over all stored
   * hashes so a present/absent key can't be timed apart. Returns null on miss
   * or if the matched key is revoked.
   */
  lookup(apiKey: string): TenantKeyRecord | null {
    if (!apiKey) return null;
    const h = this.hash(apiKey);
    let match: TenantKeyRecord | null = null;
    for (const rec of this.file.records) {
      // constantTimeEqual short-circuits on length mismatch but both are 64-hex.
      if (constantTimeEqual(rec.keyHash, h) && !rec.revokedAt) match = rec;
    }
    return match;
  }

  /** First active record for an agent id, or null. */
  private activeForAgent(agentId: string): TenantKeyRecord | null {
    return this.file.records.find(r => r.agentId === agentId && !r.revokedAt) || null;
  }

  /** Mode of the tenant's active key ("test" = sandbox), or undefined when it has none. */
  modeForAgent(agentId: string): "test" | "live" | undefined {
    return this.activeForAgent(agentId)?.mode;
  }

  /**
   * Mint (or idempotently return) a working API key for a tenant.
   *
   * Idempotency: provisioning is driven by a Stripe webhook that can fire more
   * than once for the same checkout. The caller derives a STABLE agentId from
   * (email, plan); if that agent already has an active key we return the SAME
   * key rather than minting a second one — so webhook retries never email a
   * second, divergent key or orphan a wallet. The raw key is only knowable at
   * first mint, so on the idempotent path `apiKey` is returned as null and the
   * caller relies on its own persisted copy (e.g. Stripe session metadata).
   *
   * @param mode "test" | "live" — chooses the key prefix (mp_test_ / mp_live_).
   */
  mint(opts: { agentId: string; plan?: string; email?: string; mode: "test" | "live" }): {
    agentId: string;
    apiKey: string | null;
    created: boolean;
  } {
    const { agentId, plan, email, mode } = opts;
    if (!isValidTenantAgentId(agentId)) {
      throw new Error("Invalid tenant agentId");
    }
    const existing = this.activeForAgent(agentId);
    if (existing) {
      return { agentId, apiKey: null, created: false };
    }
    const prefix = mode === "live" ? "mp_live_" : "mp_test_";
    const apiKey = prefix + require("crypto").randomBytes(32).toString("hex");
    this.file.records.push({
      keyHash: this.hash(apiKey),
      agentId,
      plan,
      email,
      createdAt: new Date().toISOString(),
      mode,
    });
    this.persist();
    return { agentId, apiKey, created: true };
  }

  /** Revoke every active key for an agent id. Returns count revoked. */
  revokeAgent(agentId: string): number {
    let n = 0;
    const now = new Date().toISOString();
    for (const rec of this.file.records) {
      if (rec.agentId === agentId && !rec.revokedAt) {
        rec.revokedAt = now;
        n++;
      }
    }
    if (n) this.persist();
    return n;
  }
}

/**
 * Pull the per-request acting agent id out of MCP tool-call args. On the direct
 * MCP path the calling tenant supplies an optional `_agentId` arg; on the
 * REST/HTTP path it arrives as the `X-MnemoPay-Agent` header (resolved before
 * this is reached). Returns undefined when no id was supplied so the boot agent
 * is used — keeping single-tenant callers byte-for-byte unchanged.
 */
export function agentIdFromArgs(args: Record<string, any> | undefined): string | undefined {
  const id = args && typeof args._agentId === "string" ? args._agentId.trim() : "";
  return id || undefined;
}

/**
 * Which tenant may this caller act as? (audit S1 follow-up)
 *
 * A tenant API key PINS the tenant. But the `X-MnemoPay-Agent` header / `_agentId`
 * arg also selects a tenant, and with no MNEMOPAY_MCP_TOKEN a caller could skip
 * the key entirely and name any tenant. Choosing a tenant other than the boot
 * agent therefore needs a credential: a pinning tenant key (`pinned`), or a
 * `credentialed` caller (operator bearer token verified, or a valid portal key).
 * `allowAnonymous` (MNEMOPAY_ALLOW_ANON_TENANT_SELECTION=1) restores the old open behaviour.
 * Returns the id to hand to AgentRegistry.resolve().
 */
export function authorizeTenantSelection(opts: {
  requested?: string | null;
  bootId: string;
  pinned?: string;
  credentialed: boolean;
  allowAnonymous?: boolean;
}): string | undefined {
  if (opts.pinned) return opts.pinned;
  const requested = (opts.requested ?? "").trim();
  if (!requested) return undefined;
  if (requested === opts.bootId || opts.credentialed || opts.allowAnonymous) return requested;
  throw new Error("Tenant selection requires a tenant API key or the operator token");
}

const anonTenantSelectionAllowed = (): boolean => process.env.MNEMOPAY_ALLOW_ANON_TENANT_SELECTION === "1";
// True only in HTTP mode with no MNEMOPAY_MCP_TOKEN: there the MCP transport has no
// caller identity at all, so `_agentId` must not reach other tenants. (stdio is a
// local trusted process; with a token set the bearer already authenticates the caller.)
let _httpAnonymous = false;

/**
 * HTTP mode with no MNEMOPAY_MCP_TOKEN: may this request reach the tools?
 *
 * Outside production the server stays open (local development, as before). In
 * production it fails closed: with no token `mcpAuth` used to call next() for
 * every request and `portalKeyAuth` skips requests that carry no key, so a
 * caller with no credential at all reached the boot agent's charge / settle /
 * refund / memory tools. The caller now needs a verified portal key, or a
 * tenant API key on a REST route (`/api/*`, where the key pins its own tenant).
 * A tenant key does not open the MCP transport (`/mcp`, `/messages`): there it
 * would act as the boot agent. `allowUnauthenticated`
 * (MNEMOPAY_ALLOW_UNAUTHENTICATED=1) restores the open behaviour on purpose.
 */
export function authorizeTokenlessHttp(opts: {
  production: boolean;
  allowUnauthenticated?: boolean;
  portalKey: boolean;
  tenantKey: boolean;
  restRoute: boolean;
}): boolean {
  if (!opts.production || opts.allowUnauthenticated) return true;
  return opts.portalKey || (opts.tenantKey && opts.restRoute);
}

// ─── Brain bridge (read-only) ────────────────────────────────────────────────
// When MNEMOPAY_BRAIN_PATH points at a SQLite file, recall queries ALSO scan
// that corpus under the fixed agentId "brain" and merge hits into the
// response with `source: "brain"`. This is the operator-mode hook that lets a
// shared knowledge base bleed into per-agent recall without giving the agent
// write access. Disabled by default; opens lazily on first hit.

const BRAIN_AGENT_ID = "brain";
let brainAdapter: SQLiteAdapter | null = null;
let brainAdapterTried = false;

function getBrainAdapter(): SQLiteAdapter | null {
  if (brainAdapterTried) return brainAdapter;
  brainAdapterTried = true;
  const brainPath = process.env.MNEMOPAY_BRAIN_PATH;
  if (!brainPath) return null;
  try {
    if (!fs.existsSync(brainPath)) {
      console.error(
        `[mnemopay-mcp] MNEMOPAY_BRAIN_PATH=${brainPath} does not exist; brain bridge disabled.`,
      );
      return null;
    }
    brainAdapter = new SQLiteAdapter({ dbPath: brainPath, readOnly: true });
    console.error(`[mnemopay-mcp] Brain bridge enabled (read-only): ${brainPath}`);
    return brainAdapter;
  } catch (err: any) {
    console.error(
      `[mnemopay-mcp] Failed to open brain bridge at ${brainPath}: ${err?.message || err}`,
    );
    return null;
  }
}

// ─── Tool group registry ────────────────────────────────────────────────────
// Users select tool groups via --tools=<csv> or MNEMOPAY_TOOLS env var to
// control MCP context weight. Default = "essentials": governance + memory +
// wallet + tx (25 of 95 tools). Governance is in the default because it is what
// the package is for, and every governance tool runs locally with no API keys.

export const TOOL_GROUPS: Record<string, string[]> = {
  memory: ["remember", "recall", "forget", "reinforce", "consolidate"],
  wallet: ["balance", "profile", "history", "logs"],
  tx: ["charge", "settle", "refund", "dispute", "receipt_get"],
  commerce: [
    "shop_set_mandate", "shop_search", "shop_buy",
    "shop_confirm_delivery", "shop_orders", "shop_checkout",
  ],
  hitl: [
    "shop_pending_approvals", "shop_approve", "shop_reject",
    "charge_request", "charge_approve", "charge_reject",
  ],
  payments: [
    "payment_method_add", "payment_method_list", "payment_method_remove",
    "payout_create", "payout_status",
  ],
  webhooks: ["webhook_register", "webhook_list"],
  fico: [
    "agent_fico_score", "behavioral_analysis",
    "anomaly_check", "fraud_stats", "reputation",
  ],
  security: ["memory_integrity_check", "history_export"],
  governance: [
    "charter_validate",
    "policy_lint", "policy_set", "policy_evaluate", "risk_classify",
    "action_begin", "action_update", "action_end", "action_list",
    "audit_bundle_export", "audit_bundle_verify",
  ],
  identity: [
    "identity_create", "identity_get",
    "capability_issue", "capability_validate", "capability_list", "capability_revoke",
    "identity_killswitch",
  ],
  skills: ["skill_policy_preview", "skill_run_plan"],
  spatial: ["spatial_evidence_verify", "spatial_evidence_attach", "spatial_audit_export"],
  agent_os: [
    "agent_os_job_create", "agent_os_jobs", "agent_os_job_retry", "agent_os_job_cancel",
    "agent_os_alerts", "agent_os_usage", "agent_os_audit_export",
  ],
  organization_admin: [
    "organization_get", "organization_members", "organization_member_add", "organization_member_update",
    "organization_member_remove", "organization_invitations", "organization_invite", "organization_invite_revoke",
    "organization_policies", "organization_policy_create", "organization_policy_update", "organization_policy_delete",
    "organization_agents", "organization_agent_create", "organization_agent_update", "organization_agent_delete",
    "organization_limits_update",
  ],
  operator: [
    "operator_processes", "operator_process_get", "operator_process_pause", "operator_process_resume",
    "operator_process_estop", "operator_approvals", "operator_approval_decide", "operator_activity",
  ],
};

const GROUP_ALIASES: Record<string, string[]> = {
  essentials: ["governance", "memory", "wallet", "tx"],
  agent: ["memory", "wallet", "tx", "commerce", "hitl", "payments", "webhooks", "governance", "identity", "skills", "spatial", "agent_os"],
  reputation: ["fico"],
  all: Object.keys(TOOL_GROUPS),
};

export function resolveToolFilter(spec: string | undefined): Set<string> {
  const raw = (spec ?? "essentials").trim().toLowerCase();
  if (!raw) return resolveToolFilter("essentials");
  const requested = raw.split(",").map(s => s.trim()).filter(Boolean);
  const allowed = new Set<string>();
  for (const token of requested) {
    if (GROUP_ALIASES[token]) {
      for (const g of GROUP_ALIASES[token]) TOOL_GROUPS[g].forEach(t => allowed.add(t));
    } else if (TOOL_GROUPS[token]) {
      TOOL_GROUPS[token].forEach(t => allowed.add(t));
    } else {
      console.error(`[mnemopay-mcp] Unknown tool group: "${token}" (ignored). Valid: ${[...Object.keys(GROUP_ALIASES), ...Object.keys(TOOL_GROUPS)].join(", ")}`);
    }
  }
  if (allowed.size === 0) {
    GROUP_ALIASES.essentials.forEach(g => TOOL_GROUPS[g].forEach(t => allowed.add(t)));
  }
  return allowed;
}

/**
 * stdio unless HTTP is asked for explicitly (review P7). A bare PORT env var
 * used to flip a stdio launch into HTTP, so any shell or PaaS exporting PORT
 * made the MCP client hang waiting on stdio. PORT now only sets the HTTP port.
 */
export function resolveTransport(argv: string[], env: NodeJS.ProcessEnv): "http" | "stdio" {
  if (argv.includes("--stdio")) return "stdio";
  if (argv.includes("--http")) return "http";
  return (env.MNEMOPAY_TRANSPORT || "").toLowerCase() === "http" ? "http" : "stdio";
}

/**
 * `--help` / `--version` must answer and exit. Without this, `npx @mnemopay/sdk --help`
 * started the stdio server, which in a terminal looks like a hang waiting on stdin.
 */
export function cliInfoRequest(argv: string[]): "help" | "version" | null {
  const args = argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) return "help";
  if (args.includes("--version") || args.includes("-v")) return "version";
  return null;
}

export function cliUsage(): string {
  return [
    `mnemopay-mcp ${PKG_VERSION}: MnemoPay MCP server (governance, memory, wallet)`,
    "",
    "Usage:",
    "  npx -y --package=@mnemopay/sdk mnemopay-mcp [options]",
    "  npx -y @mnemopay/sdk [options]",
    "",
    "Options:",
    "  --tools=<groups>   comma-separated tool groups (default: essentials)",
    `                     groups: ${Object.keys(TOOL_GROUPS).concat(Object.keys(GROUP_ALIASES)).join(", ")}`,
    "  --http             serve HTTP instead of stdio (port from PORT, default 3200)",
    "  --stdio            force stdio (the default)",
    "  -h, --help         show this help",
    "  -v, --version      print the version",
    "",
    "Started without --help it speaks MCP over stdio: add it to an MCP client, e.g.",
    "  claude mcp add mnemopay -s user -- npx -y --package=@mnemopay/sdk mnemopay-mcp",
    "",
    "Environment: MNEMOPAY_TOOLS, MNEMOPAY_PERSIST_DIR, MNEMOPAY_APPROVER_TOKEN, MNEMOPAY_TRANSPORT.",
    "Docs: https://github.com/mnemopay/mnemopay-sdk#readme",
  ].join("\n");
}

function getToolFilterSpec(argv: string[]): string | undefined {
  const flagEq = argv.find(a => a.startsWith("--tools="));
  if (flagEq) return flagEq.slice("--tools=".length);
  const flagIdx = argv.indexOf("--tools");
  if (flagIdx !== -1 && argv[flagIdx + 1]) return argv[flagIdx + 1];
  return process.env.MNEMOPAY_TOOLS;
}

// ─── Guide resources ────────────────────────────────────────────────────────
// Tutorial prose that used to live in tool descriptions. Agents read these
// on demand via resources/read when they need the full context. This keeps
// tools/list lean (invocation signatures only).

const GUIDES: Record<string, { name: string; description: string; body: string }> = {
  "guide/tx": {
    name: "Guide: Transactions",
    description: "charge / settle / refund mechanics, reputation effects, dispute window",
    body: [
      "# Transactions",
      "",
      "**charge(amount, reason)** — opens an escrow held pending settlement.",
      "- Max charge = $500 × agent reputation. Call only AFTER delivering value.",
      "- Returns a txId for later settle/refund/dispute.",
      "",
      "**settle(txId, counterpartyId?)** — finalizes the escrow:",
      "- Moves funds to the agent wallet.",
      "- Boosts reputation +0.01.",
      "- Reinforces recently-accessed memories +0.05 (the learning feedback loop).",
      "- If `requireCounterparty` is enabled for this agent, a *different* agent ID must confirm.",
      "",
      "**refund(txId)** — reverses a transaction:",
      "- If already settled, withdraws funds and docks reputation -0.05.",
      "- Recovery cost: ~5 successful settlements to earn back a refund.",
      "",
      "**dispute(txId, reason)** — opens a dispute inside the 24h window. Freezes the tx until resolved.",
    ].join("\n"),
  },
  "guide/commerce": {
    name: "Guide: Commerce",
    description: "Shopping mandates, escrow-backed purchase, delivery confirmation",
    body: [
      "# Commerce",
      "",
      "The commerce flow is mandate-gated — the agent cannot buy anything without a mandate",
      "issued by the user. The mandate protects the user's money.",
      "",
      "## 1. shop_set_mandate",
      "Required first call. Defines:",
      "- `budget` (USD, total cap)",
      "- `maxPerItem` (defaults to budget)",
      "- `categories` / `blockedCategories`",
      "- `allowedMerchants` (merchant domain allow-list)",
      "- `approvalThreshold` — purchases above this require HITL approval",
      "- `issuedBy` — user name or ID who authorized the mandate (audit trail)",
      "",
      "## 2. shop_search(query, filters)",
      "Searches within the active mandate. Considers agent memory for past preferences.",
      "",
      "## 3. shop_buy(productId)",
      "Escrows funds — money is NOT released until `shop_confirm_delivery`. If the",
      "purchase fails at the provider level, escrow is automatically refunded.",
      "",
      "## 4. shop_confirm_delivery(orderId)",
      "Releases escrow to the merchant. Call only when the user confirms physical receipt.",
      "",
      "Use `shop_orders` to view status and remaining budget at any time.",
    ].join("\n"),
  },
  "guide/hitl": {
    name: "Guide: Human-in-the-loop",
    description: "Approval queues for purchases and charge requests",
    body: [
      "# Human-in-the-loop (HITL)",
      "",
      "Two approval queues run in parallel:",
      "",
      "## Shop approvals",
      "Triggered when a purchase exceeds `approvalThreshold` in the shopping mandate.",
      "- `shop_pending_approvals` — list items awaiting review",
      "- `shop_approve(orderId)` — escrow funds + execute",
      "- `shop_reject(orderId)` — cancel, no funds move",
      "- Items expire after 10 minutes.",
      "",
      "## Charge request approvals",
      "Unlike `charge()` (which runs immediately), `charge_request()` queues the",
      "payment for the user to review.",
      "- `charge_request(amount, reason)` — returns a requestId",
      "- `charge_approve(requestId)` — executes the real charge",
      "- `charge_reject(requestId)` — drops it, no money moves",
    ].join("\n"),
  },
  "guide/fico": {
    name: "Guide: Agent FICO & behavioral finance",
    description: "Credit score model, behavioral analysis, anomaly detection",
    body: [
      "# Agent FICO (300-850)",
      "",
      "Computed from five factors:",
      "1. Payment history (35%) — settlement rate, on-time rate",
      "2. Credit utilization (30%) — outstanding escrows vs budget cap",
      "3. Account age (15%) — time since agent creation",
      "4. Behavior diversity (10%) — variety of merchants/categories",
      "5. Fraud record (10%) — flags, disputes lost, warnings",
      "",
      "Returns: `score`, `rating` (Exceptional/Very Good/Good/Fair/Poor), `feeRate`,",
      "`trustLevel`, and `hitlRequired` (forces approval queues below threshold).",
      "",
      "# behavioral_analysis(amount, ...)",
      "",
      "Applies prospect theory (Kahneman & Tversky 1992) and mental accounting",
      "(Thaler & Benartzi 2004). Returns:",
      "- Prospect theory value function output",
      "- Cooling-off recommendation (delay in hours) based on monthlyIncome ratio",
      "- Loss framing vs an active savings goal if provided",
      "",
      "# anomaly_check(amount)",
      "",
      "EWMA streaming detector (Roberts 1959, Lucas & Saccucci 1990). Returns",
      "`normal` / `warning` / `critical`. Call inline before executing large charges.",
    ].join("\n"),
  },
  "guide/webhooks": {
    name: "Guide: Webhooks",
    description: "Event types and payload format for webhook_register",
    body: [
      "# Webhooks",
      "",
      "`webhook_register(url, events)` subscribes a callback URL to lifecycle events.",
      "Subscriptions are persisted to SQLite; the delivery loop drains pending",
      "deliveries every ~2s with exponential backoff (1s, 2s, 4s, 8s, 16s, 32s)",
      "up to 6 attempts before the delivery is marked `dead`.",
      "",
      "Event types:",
      "- `charge.success` — charge accepted into escrow",
      "- `charge.failed`  — charge rejected (reputation cap, fraud, mandate breach)",
      "- `settle`         — escrow released, funds moved",
      "- `refund`         — transaction reversed",
      "- `transfer.success` — Paystack payout completed",
      "- `transfer.failed`  — Paystack payout failed",
      "- `*` — subscribe to all events",
      "",
      "Payloads are JSON with `event`, `timestamp` (ms), and event-specific fields.",
      "",
      "Signature: each POST carries `X-MnemoPay-Signature: t=<unix-seconds>,v1=<hex>`",
      "where `v1 = HMAC-SHA256(secret, t + '.' + body)`. Reject requests where",
      "`now - t > 300s` to defend against replay. The signing secret is returned",
      "ONCE from `webhook_register` — store it before the call returns.",
    ].join("\n"),
  },
  "guide/checkout": {
    name: "Guide: Browser checkout executor",
    description: "Buyer profile env vars and merchant support for shop_checkout",
    body: [
      "# shop_checkout",
      "",
      "Browser-automates a real purchase on a merchant website: navigates to the",
      "product URL, adds to cart, fills shipping/payment, submits.",
      "",
      "## Supported merchants",
      "- **Shopify** — native detection, optimized selectors",
      "- **Other** — falls back to a generic checkout heuristic",
      "",
      "## Required env (buyer profile)",
      "Set these before calling `shop_checkout`:",
      "- `MNEMOPAY_BUYER_EMAIL`",
      "- `MNEMOPAY_BUYER_NAME`",
      "- `MNEMOPAY_BUYER_ADDRESS1`, `MNEMOPAY_BUYER_CITY`, `MNEMOPAY_BUYER_STATE`, `MNEMOPAY_BUYER_ZIP`, `MNEMOPAY_BUYER_COUNTRY`",
      "- `MNEMOPAY_BUYER_CARD_NUMBER`, `MNEMOPAY_BUYER_CARD_EXP`, `MNEMOPAY_BUYER_CARD_CVC`",
      "",
      "## Options",
      "- `headless` (default true) — set false to watch the run",
      "- `screenshotDir` — save debug screenshots at each checkout step",
    ].join("\n"),
  },
};

// ─── Tool definitions ───────────────────────────────────────────────────────

const TOOL_DEFS = [
  {
    name: "remember",
    description:
      "Save a fact, preference, or outcome the agent should still know in later sessions. Importance (0-1) is auto-scored from the content when omitted; tags help later recall. Returns { id, status: \"stored\" }; keep the id for reinforce or forget.",
    inputSchema: {
      type: "object" as const,
      properties: {
        content: { type: "string", description: "What to remember", maxLength: 100000 },
        importance: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Importance score (0-1). Auto-scored if omitted.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional tags for categorization",
        },
      },
      required: ["content"],
    },
  },
  {
    name: "recall",
    description:
      "Recall top memories. Semantic search if query provided, else importance-ranked.",
    inputSchema: {
      type: "object" as const,
      properties: {
        query: {
          type: "string",
          description: "Semantic search query (optional). When provided, returns memories most similar to this query.",
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: 50,
          default: 5,
          description: "Number of memories to recall (default: 5)",
        },
      },
    },
  },
  {
    name: "forget",
    description: "Permanently delete a memory by ID.",
    inputSchema: {
      type: "object" as const,
      properties: {
        id: { type: "string", description: "Memory ID to delete" },
      },
      required: ["id"],
    },
  },
  {
    name: "reinforce",
    description: "Boost a memory's importance after it yielded a good outcome.",
    inputSchema: {
      type: "object" as const,
      properties: {
        id: { type: "string", description: "Memory ID to reinforce" },
        boost: {
          type: "number",
          minimum: 0.01,
          maximum: 0.5,
          default: 0.1,
          description: "Importance boost (default: 0.1)",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "consolidate",
    description: "Housekeeping: permanently delete memories whose decayed score (importance weighted by age and how often they were recalled) has fallen below the prune threshold. Takes no input and returns how many were pruned. Use forget instead to remove one specific memory.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  {
    name: "charge",
    description:
      "Create an escrow charge for delivered work (max $500 × reputation). Enforced against the active policy before any money moves: a charge the policy blocks is refused; one over the approval threshold is NOT executed but queued for a human (returns { status: \"pending_approval\", requestId }; the approver releases it with charge_approve). Otherwise returns { txId, amount, status }. See mnemopay://guide/tx.",
    inputSchema: {
      type: "object" as const,
      properties: {
        amount: {
          type: "number",
          minimum: 0.01,
          maximum: 500,
          description: "Amount in USD",
        },
        reason: {
          type: "string",
          minLength: 5,
          description: "Clear description of value delivered",
        },
      },
      required: ["amount", "reason"],
    },
  },
  {
    name: "settle",
    description:
      "Finalize a pending escrow. Releases funds, +0.01 reputation. Checked against the active policy's target rules (block lists, rate limits) first. See mnemopay://guide/tx.",
    inputSchema: {
      type: "object" as const,
      properties: {
        txId: { type: "string", description: "Transaction ID from charge" },
        counterpartyId: { type: "string", description: "Counter-party agent ID (required when requireCounterparty is enabled)" },
      },
      required: ["txId"],
    },
  },
  {
    name: "refund",
    description: "Refund a transaction. Docks reputation -0.05 if already settled. Checked against the active policy's target rules first.",
    inputSchema: {
      type: "object" as const,
      properties: {
        txId: { type: "string", description: "Transaction ID to refund" },
      },
      required: ["txId"],
    },
  },
  {
    name: "balance",
    description: "Check wallet balance and reputation score.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  {
    name: "profile",
    description: "One-call snapshot of this agent: { id, reputation, wallet, memoriesCount, transactionsCount }. Use balance for just the money, reputation for the full trust report, history for individual transactions.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  {
    name: "logs",
    description: "Raw audit trail of memory, payment, and fraud events (e.g. memory:stored, payment:pending, payment:completed, payment:refunded, fraud:flagged), one timestamped line per event, up to `limit` (default 20). Use history for a transaction-only view.",
    inputSchema: {
      type: "object" as const,
      properties: {
        limit: { type: "number", default: 20, description: "Number of entries" },
      },
    },
  },
  {
    name: "history",
    description: "List this agent's transactions (pending, completed, refunded, disputed) as one line each: amount, status, reason; up to `limit` (default 10). Use receipt_get for the full detail of one transaction.",
    inputSchema: {
      type: "object" as const,
      properties: {
        limit: { type: "number", default: 10, description: "Number of transactions" },
      },
    },
  },
  {
    name: "reputation",
    description: "Reputation report: score, tier, settlement rate, memory stats.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  {
    name: "dispute",
    description: "Dispute a settled tx within 24h window. Freezes it pending resolution.",
    inputSchema: {
      type: "object" as const,
      properties: {
        txId: { type: "string", description: "Transaction ID to dispute" },
        reason: { type: "string", minLength: 10, description: "Detailed reason for the dispute" },
      },
      required: ["txId", "reason"],
    },
  },
  {
    name: "fraud_stats",
    description: "Fraud stats: tracked/flagged/blocked agents, open disputes, fees.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  // ── Commerce tools ───────────────────────────────────────────────────
  {
    name: "shop_set_mandate",
    description:
      "Set shopping mandate (budget + restrictions). Required before shop_search/buy. See mnemopay://guide/commerce.",
    inputSchema: {
      type: "object" as const,
      properties: {
        budget: { type: "number", minimum: 0.01, description: "Total budget in USD" },
        maxPerItem: { type: "number", description: "Max spend per item (defaults to budget)" },
        categories: { type: "array", items: { type: "string" }, description: "Allowed categories (empty = any)" },
        blockedCategories: { type: "array", items: { type: "string" }, description: "Blocked categories" },
        allowedMerchants: { type: "array", items: { type: "string" }, description: "Allowed merchant domains" },
        approvalThreshold: { type: "number", description: "Purchases above this amount require user confirmation" },
        issuedBy: { type: "string", description: "Who authorized this mandate (user name or ID)" },
      },
      required: ["budget", "issuedBy"],
    },
  },
  {
    name: "shop_search",
    description: "Search products within the active mandate (budget/category/merchant filtered).",
    inputSchema: {
      type: "object" as const,
      properties: {
        query: { type: "string", description: "What to search for (e.g. 'USB-C cable under $15')" },
        maxPrice: { type: "number", description: "Maximum price filter" },
        category: { type: "string", description: "Category filter" },
        sortBy: { type: "string", enum: ["price_asc", "price_desc", "rating", "relevance"], description: "Sort order" },
        limit: { type: "number", minimum: 1, maximum: 20, description: "Max results (default: 10)" },
      },
      required: ["query"],
    },
  },
  {
    name: "shop_buy",
    description: "Purchase a product; funds held in escrow until shop_confirm_delivery. Enforced against the active policy at the product price: blocked purchases are refused, purchases over the approval threshold are queued for a human (charge_approve) instead of executing.",
    inputSchema: {
      type: "object" as const,
      properties: {
        productId: { type: "string", description: "Product ID from search results" },
        deliveryInstructions: { type: "string", description: "Shipping address or delivery notes" },
      },
      required: ["productId"],
    },
  },
  {
    name: "shop_confirm_delivery",
    description: "Confirm delivery and release escrow to the merchant.",
    inputSchema: {
      type: "object" as const,
      properties: {
        orderId: { type: "string", description: "Order ID to confirm delivery for" },
      },
      required: ["orderId"],
    },
  },
  {
    name: "shop_orders",
    description: "List orders with status, remaining budget, and purchase history.",
    inputSchema: {
      type: "object" as const,
      properties: {
        status: { type: "string", description: "Filter by status: purchased, delivered, cancelled" },
      },
    },
  },
  // ── Approval / HITL tools ──────────────────────────────────────────────────
  {
    name: "shop_pending_approvals",
    description: "List purchases/charges pending approval. Expire in 10 min.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  {
    name: "shop_approve",
    description: "Approve a pending purchase. Escrows funds and executes.",
    inputSchema: {
      type: "object" as const,
      properties: {
        orderId: { type: "string", description: "Order ID from shop_pending_approvals" },
      },
      required: ["orderId"],
    },
  },
  {
    name: "shop_reject",
    description: "Reject a pending purchase. Order cancelled, no funds move.",
    inputSchema: {
      type: "object" as const,
      properties: {
        orderId: { type: "string", description: "Order ID to reject" },
      },
      required: ["orderId"],
    },
  },
  {
    name: "charge_request",
    description: "Queue a charge for a human approver (charge_approve / charge_reject). Refused up front if the active policy blocks it outright.",
    inputSchema: {
      type: "object" as const,
      properties: {
        amount: { type: "number", description: "Amount in USD" },
        reason: { type: "string", description: "Why the charge is needed" },
      },
      required: ["amount", "reason"],
    },
  },
  {
    name: "charge_approve",
    description: "Approver only (needs the approver token). Release a queued request: a charge_request, or a charge / shop_buy / shop_checkout / payout_create the policy parked for approval. The policy is re-checked first; a request it now blocks is refused and stays pending.",
    inputSchema: {
      type: "object" as const,
      properties: {
        requestId: { type: "string", description: "Request ID from charge_request" },
      },
      required: ["requestId"],
    },
  },
  {
    name: "charge_reject",
    description: "Approver only (needs the approver token). Drop a queued request; nothing executes and no money moves.",
    inputSchema: {
      type: "object" as const,
      properties: {
        requestId: { type: "string", description: "Request ID to reject" },
      },
      required: ["requestId"],
    },
  },
  // ── Payment method management ─────────────────────────────────────────────
  {
    name: "payment_method_add",
    description: "Create Stripe customer + SetupIntent. Returns client_secret. Stripe rail only.",
    inputSchema: {
      type: "object" as const,
      properties: {
        email: { type: "string", description: "Customer email" },
        name: { type: "string", description: "Customer name (optional)" },
      },
      required: ["email"],
    },
  },
  {
    name: "payment_method_list",
    description: "List saved payment methods for a Stripe customer.",
    inputSchema: {
      type: "object" as const,
      properties: {
        customerId: { type: "string", description: "Stripe customer ID (cus_...)" },
      },
      required: ["customerId"],
    },
  },
  {
    name: "payment_method_remove",
    description: "Detach a payment method from a Stripe customer.",
    inputSchema: {
      type: "object" as const,
      properties: {
        paymentMethodId: { type: "string", description: "Payment method ID (pm_...)" },
      },
      required: ["paymentMethodId"],
    },
  },
  // ── Payouts (Paystack) ─────────────────────────────────────────────────────
  {
    name: "payout_create",
    description: "Initiate a Paystack bank payout (creates recipient + transfer). Paystack rail only. Enforced against the active policy; amounts are in the rail currency, so unless MNEMOPAY_PAYOUT_FX_USD gives the USD rate every payout is queued for a human (charge_approve).",
    inputSchema: {
      type: "object" as const,
      properties: {
        accountName: { type: "string", description: "Recipient's name" },
        accountNumber: { type: "string", description: "Bank account number" },
        bankCode: { type: "string", description: "Bank code (e.g., '058' for GTBank)" },
        amount: { type: "number", description: "Amount in NGN" },
        reason: { type: "string", description: "Reason for the transfer" },
      },
      required: ["accountName", "accountNumber", "bankCode", "amount", "reason"],
    },
  },
  {
    name: "payout_status",
    description: "Check Paystack payout status by transfer code.",
    inputSchema: {
      type: "object" as const,
      properties: {
        transferCode: { type: "string", description: "Transfer code from payout_create (e.g., TRF_...)" },
      },
      required: ["transferCode"],
    },
  },
  // ── Webhooks ──────────────────────────────────────────────────────────────
  {
    name: "webhook_register",
    description: "Register a webhook URL for payment events. See mnemopay://guide/webhooks for event types.",
    inputSchema: {
      type: "object" as const,
      properties: {
        url: { type: "string", description: "Callback URL to receive events" },
        events: {
          type: "array",
          items: { type: "string" },
          description: "Event types to subscribe to: charge.success, charge.failed, settle, refund, transfer.success, transfer.failed",
        },
      },
      required: ["url", "events"],
    },
  },
  {
    name: "webhook_list",
    description: "List registered webhook subscriptions.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  // ── Receipts & Export ─────────────────────────────────────────────────────
  {
    name: "receipt_get",
    description: "Get a printable receipt for one transaction by txId: date, agent, amount, status, reason, and payment rail, plus platform fee, net amount, and external reference when present. Fails if the txId is unknown.",
    inputSchema: {
      type: "object" as const,
      properties: {
        txId: { type: "string", description: "Transaction ID" },
      },
      required: ["txId"],
    },
  },
  {
    name: "history_export",
    description: "Export full tx history as JSON or CSV.",
    inputSchema: {
      type: "object" as const,
      properties: {
        format: { type: "string", enum: ["json", "csv"], description: "Export format (default: json)" },
        limit: { type: "number", description: "Max transactions (default: all)" },
      },
    },
  },
  // ── Agent FICO ─────────────────────────────────────────────────────────────
  {
    name: "agent_fico_score",
    description:
      "Compute Agent FICO score (300-850). Returns score, tier, fee rate. See mnemopay://guide/fico.",
    inputSchema: {
      type: "object" as const,
      properties: {
        budgetCap: {
          type: "number",
          minimum: 1,
          description: "Agent's budget cap for utilization calculation (default: 10000)",
        },
        fraudFlags: { type: "number", minimum: 0, description: "Number of fraud flags (default: 0)" },
        disputeCount: { type: "number", minimum: 0, description: "Total disputes filed (default: 0)" },
        disputesLost: { type: "number", minimum: 0, description: "Disputes lost (default: 0)" },
        warnings: { type: "number", minimum: 0, description: "Fraud warnings (default: 0)" },
      },
    },
  },
  // ── Behavioral Finance ─────────────────────────────────────────────────────
  {
    name: "behavioral_analysis",
    description:
      "Analyze a spending amount (prospect theory, cooling-off, loss framing). See mnemopay://guide/fico.",
    inputSchema: {
      type: "object" as const,
      properties: {
        amount: { type: "number", description: "The spending amount to analyze" },
        monthlyIncome: {
          type: "number",
          minimum: 1,
          description: "Agent's monthly income/budget for cooling-off calculation",
        },
        goalName: { type: "string", description: "Savings goal name for loss framing" },
        goalTarget: { type: "number", description: "Savings goal target amount" },
        goalCurrent: { type: "number", description: "Current savings toward goal" },
        goalMonthlySavings: { type: "number", description: "Monthly savings rate" },
      },
      required: ["amount"],
    },
  },
  // ── Memory Integrity ───────────────────────────────────────────────────────
  {
    name: "memory_integrity_check",
    description:
      "SHA-256 Merkle integrity check over memories. Returns root hash, leaf count, tamper status.",
    inputSchema: {
      type: "object" as const,
      properties: {
        snapshotHash: {
          type: "string",
          description: "Previous snapshot hash to compare against (optional — omit for first check)",
        },
      },
    },
  },
  // ── Checkout Executor ──────────────────────────────────────────────────────
  {
    name: "shop_checkout",
    description:
      "Browser-automated checkout on a merchant URL with the configured card. The total is unknown up front, so every call is queued for a human approver (charge_approve) unless the policy blocks it outright. See mnemopay://guide/checkout for env setup.",
    inputSchema: {
      type: "object" as const,
      properties: {
        productUrl: { type: "string", description: "Full URL of the product to purchase" },
        headless: { type: "boolean", description: "Run browser in headless mode (default: true)" },
        screenshotDir: { type: "string", description: "Directory to save debug screenshots" },
      },
      required: ["productUrl"],
    },
  },
  // ── Anomaly Detection ──────────────────────────────────────────────────────
  {
    name: "anomaly_check",
    description: "EWMA streaming anomaly check on a tx amount. Returns normal/warning/critical.",
    inputSchema: {
      type: "object" as const,
      properties: {
        amount: { type: "number", description: "Transaction amount to check" },
      },
      required: ["amount"],
    },
  },
  // Governance and action-evidence tools
  {
    name: "charter_validate",
    description: "Validate an agent mission charter (name, goal, budget, agents, outputs) before a run starts. Returns { valid: true, charter }; fails with the reason when a required field is missing or malformed.",
    inputSchema: {
      type: "object" as const,
      properties: {
        charter: { type: "object", description: "Charter object containing name, goal, budget, agents, and outputs" },
      },
      required: ["charter"],
    },
  },
  {
    name: "policy_lint",
    description: "Check a governance policy for invalid, contradictory, or unreachable rules without activating it. Returns { ok, issues[] } where each issue has a severity and message. Use before policy_set.",
    inputSchema: {
      type: "object" as const,
      properties: { policy: { type: "object", description: "MnemoPay governance policy" } },
      required: ["policy"],
    },
  },
  {
    name: "policy_set",
    description: "Approver only: every change needs the approver token (MNEMOPAY_APPROVER_TOKEN), so the governed agent cannot loosen its own policy. Activates the policy that charge / settle / refund / shop_* / payout_create are enforced against and policy_evaluate reports on. Pass a full policy, or omit it and give approvalThresholdUsd / hardCapUsd / blockTargets to build the default risk policy. Refuses a policy that fails lint. Recorded on the audit chain (with the full policy) and restored from it on restart.",
    inputSchema: {
      type: "object" as const,
      properties: {
        policy: { type: "object", description: "Custom MnemoPay policy" },
        approvalThresholdUsd: { type: "number", minimum: 0, description: "Default-policy approval threshold" },
        hardCapUsd: { type: "number", minimum: 0, description: "Default-policy hard cap" },
        blockTargets: { type: "array", items: { type: "string" }, description: "Targets blocked by the default policy" },
      },
    },
  },
  {
    name: "policy_evaluate",
    description: "Dry-run check of a proposed action (tool call, model call, HTTP request, file write, payment) against the active policy. Returns a verdict: { allowed: true } | { allowed: false, reason, matched_rule } | { needs_approval: true, reason, matched_rule }, plus a risk level, and appends it to the audit chain. MnemoPay's own money-moving tools are enforced automatically; use this for actions outside this server.",
    inputSchema: {
      type: "object" as const,
      properties: {
        kind: { type: "string", enum: ["tool_call", "llm_call", "http_request", "file_write", "payment"] },
        target: { type: "string" },
        estimatedUsd: { type: "number", minimum: 0 },
        argsText: { type: "string" },
        locale: { type: "string" },
      },
      required: ["kind", "target"],
    },
  },
  {
    name: "risk_classify",
    description: "Classify a proposed action as low, medium, high, or critical risk with a short rationale. Read-only: does not consult the policy or write to the audit chain (use policy_evaluate for a verdict).",
    inputSchema: {
      type: "object" as const,
      properties: {
        kind: { type: "string", enum: ["tool_call", "llm_call", "http_request", "file_write", "payment"] },
        target: { type: "string" },
        estimatedUsd: { type: "number", minimum: 0 },
        argsText: { type: "string" },
        locale: { type: "string" },
      },
      required: ["kind", "target"],
    },
  },
  {
    name: "action_begin",
    description: "Open an action-ledger record when the agent starts a consequential task: intent, plan, and risk (classified automatically if omitted). Returns the record with its actionId for action_update and action_end.",
    inputSchema: {
      type: "object" as const,
      properties: {
        agentId: { type: "string" },
        intent: { type: "string" },
        plan: { type: "string" },
        risk: { type: "string", enum: ["low", "medium", "high", "critical"] },
      },
      required: ["intent"],
    },
  },
  {
    name: "action_update",
    description: "Add evidence to an open action record: tools used, memories used, files accessed, sites visited, cost, revised plan, or rollback notes. Set executing: true when the action starts running.",
    inputSchema: {
      type: "object" as const,
      properties: {
        actionId: { type: "string" },
        toolsUsed: { type: "array", items: { type: "string" } },
        memoriesUsed: { type: "array", items: { type: "string" } },
        filesAccessed: { type: "array", items: { type: "string" } },
        sitesVisited: { type: "array", items: { type: "string" } },
        costUsd: { type: "number", minimum: 0 },
        plan: { type: "string" },
        rollback: { type: "string" },
        executing: { type: "boolean" },
      },
      required: ["actionId"],
    },
  },
  {
    name: "action_end",
    description: "Close an action record with its outcome: completed (with result), failed or blocked (with error), or rolled_back. Closed records are part of the exportable audit bundle.",
    inputSchema: {
      type: "object" as const,
      properties: {
        actionId: { type: "string" },
        status: { type: "string", enum: ["completed", "failed", "blocked", "rolled_back"] },
        result: { type: "string" },
        error: { type: "string" },
      },
      required: ["actionId", "status"],
    },
  },
  {
    name: "action_list",
    description: "List action-ledger records and their lifecycle evidence, optionally for one agentId.",
    inputSchema: {
      type: "object" as const,
      properties: { agentId: { type: "string" } },
    },
  },
  {
    name: "audit_bundle_export",
    description: "Export everything recorded so far (policy verdicts, enforcement decisions, executed side effects, action records) as a v2 audit bundle (RFC 6962 Merkle root, event count, first/last sequence), shaped for Article 12-style record keeping. With durable governance (the default for the server) the bundle is signed with this installation's Ed25519 key (signature.did): edits, drops, appends or truncation after export are then detectable by audit_bundle_verify. The key is stored next to the chain, so the signature does not protect against someone who can write the governance directory, and it does not prove completeness without an external anchor. With MNEMOPAY_GOVERNANCE_PERSIST=0 the bundle is unsigned and proves internal consistency only.",
    inputSchema: {
      type: "object" as const,
      properties: { meta: { type: "object", description: "Optional bundle metadata" } },
    },
  },
  {
    name: "audit_bundle_verify",
    description: "Verify an audit bundle (v2, or legacy v1): sequence contiguity, event count, RFC 6962 Merkle root, and the Ed25519 bundle signature. By default the signer is pinned to this server's own export key, so a bundle whose events were edited, dropped, appended or cut from the end -- and then re-rooted, re-signed with another key, or stripped of its signature -- fails. Returns { ok, format, signed, signer, warnings } or { ok: false, reason }. It cannot detect a bundle re-signed with this server's own key (the key lives in its governance directory) and does not prove the bundle is the latest or complete history without an external anchor. Pass trustedSigners to check a bundle from another installation.",
    inputSchema: {
      type: "object" as const,
      properties: {
        bundle: { type: "object", description: "Bundle returned by audit_bundle_export" },
        trustedSigners: {
          type: "array",
          items: { type: "string" },
          description: "Accepted signers (did:mp DIDs or SPKI hex public keys); defaults to this server's export key. Any list requires a signature.",
        },
      },
      required: ["bundle"],
    },
  },
  // Identity and capability controls
  {
    name: "identity_create",
    description: "Create a KYA agent identity. Private key material is never returned.",
    inputSchema: {
      type: "object" as const,
      properties: {
        agentId: { type: "string" },
        ownerId: { type: "string" },
        ownerEmail: { type: "string" },
        displayName: { type: "string" },
        capabilities: { type: "array", items: { type: "string" } },
        ownerType: { type: "string", enum: ["individual", "organization"] },
        ownerCountry: { type: "string" },
      },
      required: ["agentId", "ownerId", "ownerEmail"],
    },
  },
  {
    name: "identity_get",
    description: "Get public KYA identity information and active capability-token count.",
    inputSchema: {
      type: "object" as const,
      properties: { agentId: { type: "string" } },
      required: ["agentId"],
    },
  },
  {
    name: "capability_issue",
    description: "Issue a scoped, expiring capability token to an existing agent identity.",
    inputSchema: {
      type: "object" as const,
      properties: {
        agentId: { type: "string" },
        permissions: { type: "array", items: { type: "string", enum: ["charge", "settle", "refund", "remember", "recall", "transfer", "subscribe", "credit", "sign", "admin"] } },
        maxAmount: { type: "number", minimum: 0 },
        maxTotalSpend: { type: "number", minimum: 0 },
        allowedCounterparties: { type: "array", items: { type: "string" } },
        allowedCategories: { type: "array", items: { type: "string" } },
        expiresInMinutes: { type: "number", minimum: 1 },
        issuedBy: { type: "string" },
      },
      required: ["agentId", "permissions"],
    },
  },
  {
    name: "capability_validate",
    description: "Validate a capability token for an action, amount, and optional counterparty.",
    inputSchema: {
      type: "object" as const,
      properties: {
        tokenId: { type: "string" },
        action: { type: "string", enum: ["charge", "settle", "refund", "remember", "recall", "transfer", "subscribe", "credit", "sign", "admin"] },
        amount: { type: "number", minimum: 0 },
        counterpartyId: { type: "string" },
      },
      required: ["tokenId", "action"],
    },
  },
  {
    name: "capability_list",
    description: "List active capability tokens for an agent.",
    inputSchema: {
      type: "object" as const,
      properties: { agentId: { type: "string" } },
      required: ["agentId"],
    },
  },
  {
    name: "capability_revoke",
    description: "Immediately revoke one capability token.",
    inputSchema: {
      type: "object" as const,
      properties: { tokenId: { type: "string" } },
      required: ["tokenId"],
    },
  },
  {
    name: "identity_killswitch",
    description: "Emergency stop: immediately revoke every active capability token for one agent.",
    inputSchema: {
      type: "object" as const,
      properties: { agentId: { type: "string" }, reason: { type: "string" } },
      required: ["agentId", "reason"],
    },
  },
  // Governed declarative skills
  {
    name: "skill_policy_preview",
    description: "Compile and preview the policy derived from a governed skill's declared permissions.",
    inputSchema: {
      type: "object" as const,
      properties: {
        skillId: { type: "string" },
        permissions: { type: "object" },
      },
      required: ["skillId", "permissions"],
    },
  },
  {
    name: "skill_run_plan",
    description: "Run a declarative sequence of proposed actions through MnemoSkills governance without executing external side effects.",
    inputSchema: {
      type: "object" as const,
      properties: {
        skillId: { type: "string" },
        name: { type: "string" },
        purpose: { type: "string" },
        version: { type: "string" },
        owner: { type: "string" },
        permissions: { type: "object" },
        actions: { type: "array", items: { type: "object" } },
        agentId: { type: "string" },
      },
      required: ["skillId", "purpose", "permissions", "actions"],
    },
  },
  {
    name: "spatial_evidence_verify",
    description: "Validate a GridStamp spatial-proof or SPZ evidence envelope before attachment.",
    inputSchema: {
      type: "object" as const,
      properties: { evidence: { type: "object" } },
      required: ["evidence"],
    },
  },
  {
    name: "spatial_evidence_attach",
    description: "Fail-closed attachment of GridStamp evidence to MnemoPay's spatial audit chain.",
    inputSchema: {
      type: "object" as const,
      properties: { evidence: { type: "object" } },
      required: ["evidence"],
    },
  },
  {
    name: "spatial_audit_export",
    description: "Export and verify the current spatial evidence audit chain.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  // Durable Agent OS jobs and operator controls
  {
    name: "agent_os_job_create",
    description: "Submit an isolated browser, code, computer, skill, or brain job to the configured MnemoPay Agent OS gateway.",
    inputSchema: {
      type: "object" as const,
      properties: {
        type: { type: "string", enum: ["brain.recall", "brain.remember", "browser.run", "code.run", "computer.run", "skill.run"] },
        agentId: { type: "string" },
        payload: { type: "object" },
        maxAttempts: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["type", "agentId", "payload"],
    },
  },
  {
    name: "agent_os_jobs",
    description: "List durable Agent OS jobs for the configured organization.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  {
    name: "agent_os_job_retry",
    description: "Retry a failed or cancelled Agent OS job.",
    inputSchema: {
      type: "object" as const,
      properties: { jobId: { type: "string" } },
      required: ["jobId"],
    },
  },
  {
    name: "agent_os_job_cancel",
    description: "Cancel a queued or running Agent OS job.",
    inputSchema: {
      type: "object" as const,
      properties: { jobId: { type: "string" } },
      required: ["jobId"],
    },
  },
  {
    name: "agent_os_alerts",
    description: "List Agent OS operational alerts for the configured organization.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  {
    name: "agent_os_usage",
    description: "Read organization-scoped Agent OS usage and limits.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  {
    name: "agent_os_audit_export",
    description: "Export the organization-scoped Agent OS audit log.",
    inputSchema: { type: "object" as const, properties: {} },
  },
  { name: "organization_get", description: "Read the configured Agent OS organization.", inputSchema: { type: "object" as const, properties: {} } },
  { name: "organization_members", description: "List organization members and roles.", inputSchema: { type: "object" as const, properties: {} } },
  { name: "organization_member_add", description: "Add an organization member.", inputSchema: { type: "object" as const, properties: { identity: { type: "string" }, role: { type: "string", enum: ["owner", "admin", "operator", "approver", "viewer", "worker"] } }, required: ["identity", "role"] } },
  { name: "organization_member_update", description: "Update an organization member role.", inputSchema: { type: "object" as const, properties: { identity: { type: "string" }, role: { type: "string", enum: ["owner", "admin", "operator", "approver", "viewer", "worker"] } }, required: ["identity", "role"] } },
  { name: "organization_member_remove", description: "Remove an organization member.", inputSchema: { type: "object" as const, properties: { identity: { type: "string" } }, required: ["identity"] } },
  { name: "organization_invitations", description: "List organization invitations.", inputSchema: { type: "object" as const, properties: {} } },
  { name: "organization_invite", description: "Invite a member to the organization.", inputSchema: { type: "object" as const, properties: { email: { type: "string" }, role: { type: "string", enum: ["admin", "operator", "approver", "viewer", "worker"] }, expiresInHours: { type: "integer", minimum: 1, maximum: 720 } }, required: ["email", "role"] } },
  { name: "organization_invite_revoke", description: "Revoke a pending organization invitation.", inputSchema: { type: "object" as const, properties: { invitationId: { type: "string" } }, required: ["invitationId"] } },
  { name: "organization_policies", description: "List organization policies.", inputSchema: { type: "object" as const, properties: {} } },
  { name: "organization_policy_create", description: "Create an organization policy.", inputSchema: { type: "object" as const, properties: { name: { type: "string" }, rules: { type: "object" }, active: { type: "boolean" } }, required: ["name", "rules"] } },
  { name: "organization_policy_update", description: "Update an organization policy.", inputSchema: { type: "object" as const, properties: { policyId: { type: "string" }, name: { type: "string" }, rules: { type: "object" }, active: { type: "boolean" } }, required: ["policyId"] } },
  { name: "organization_policy_delete", description: "Delete an organization policy.", inputSchema: { type: "object" as const, properties: { policyId: { type: "string" } }, required: ["policyId"] } },
  { name: "organization_agents", description: "List organization agents.", inputSchema: { type: "object" as const, properties: {} } },
  { name: "organization_agent_create", description: "Create a governed organization agent.", inputSchema: { type: "object" as const, properties: { agentId: { type: "string" }, name: { type: "string" }, monthlyBudgetUsd: { type: "number", minimum: 0 }, policyId: { type: "string" } }, required: ["agentId", "name"] } },
  { name: "organization_agent_update", description: "Update a governed organization agent.", inputSchema: { type: "object" as const, properties: { id: { type: "string" }, name: { type: "string" }, status: { type: "string", enum: ["active", "paused", "disabled"] }, monthlyBudgetUsd: { type: "number", minimum: 0 }, policyId: { type: ["string", "null"] } }, required: ["id"] } },
  { name: "organization_agent_delete", description: "Delete a governed organization agent.", inputSchema: { type: "object" as const, properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "organization_limits_update", description: "Operator-only update of organization agent, job, and browser budget limits.", inputSchema: { type: "object" as const, properties: { agentLimit: { type: "integer", minimum: 1 }, monthlyJobLimit: { type: "integer", minimum: 1 }, monthlyBrowserBudgetUsd: { type: "number", minimum: 0 } } } },
  { name: "operator_processes", description: "List managed Agent OS processes.", inputSchema: { type: "object" as const, properties: {} } },
  { name: "operator_process_get", description: "Read one managed Agent OS process.", inputSchema: { type: "object" as const, properties: { processId: { type: "string" } }, required: ["processId"] } },
  { name: "operator_process_pause", description: "Pause one managed Agent OS process.", inputSchema: { type: "object" as const, properties: { processId: { type: "string" } }, required: ["processId"] } },
  { name: "operator_process_resume", description: "Resume one managed Agent OS process.", inputSchema: { type: "object" as const, properties: { processId: { type: "string" } }, required: ["processId"] } },
  { name: "operator_process_estop", description: "Emergency-stop one managed Agent OS process.", inputSchema: { type: "object" as const, properties: { processId: { type: "string" } }, required: ["processId"] } },
  { name: "operator_approvals", description: "List pending Agent OS approvals.", inputSchema: { type: "object" as const, properties: {} } },
  { name: "operator_approval_decide", description: "Approve or reject an Agent OS approval request.", inputSchema: { type: "object" as const, properties: { approvalId: { type: "string" }, decision: { type: "string", enum: ["approve", "reject"] }, decidedBy: { type: "string" }, notes: { type: "string" } }, required: ["approvalId", "decision", "decidedBy"] } },
  { name: "operator_activity", description: "List Agent OS operator activity.", inputSchema: { type: "object" as const, properties: { limit: { type: "integer", minimum: 1, maximum: 1000 }, processId: { type: "string" } } } },
];

// ─── Tool metadata: titles + MCP annotations + output schemas (review #9) ──────
// Annotations are hints for clients (e.g. confirm before destructive calls);
// enforcement does not depend on them. openWorldHint marks tools that reach an
// external system (payment rail, merchant, gateway, webhook target).

interface ToolHints {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
}
const READ: ToolHints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const ADD: ToolHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
const ADD_IDEMPOTENT: ToolHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
const DESTROY: ToolHints = { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
const DESTROY_IDEMPOTENT: ToolHints = { readOnlyHint: false, destructiveHint: true, idempotentHint: true };

/** name -> [title, hints, openWorld] */
export const TOOL_META: Record<string, [string, ToolHints, boolean]> = {
  remember: ["Remember a fact", ADD, false],
  recall: ["Recall memories", READ, false],
  forget: ["Delete a memory", DESTROY_IDEMPOTENT, false],
  reinforce: ["Reinforce a memory", ADD, false],
  consolidate: ["Prune stale memories", DESTROY, false],
  charge: ["Charge (policy-enforced)", DESTROY, true],
  settle: ["Settle an escrow charge", DESTROY, true],
  refund: ["Refund a transaction", DESTROY, true],
  balance: ["Wallet balance", READ, false],
  profile: ["Agent profile", READ, false],
  logs: ["Audit log lines", READ, false],
  history: ["Transaction history", READ, false],
  reputation: ["Reputation report", READ, false],
  dispute: ["Dispute a transaction", DESTROY, true],
  fraud_stats: ["Fraud statistics", READ, false],
  shop_set_mandate: ["Set shopping mandate", DESTROY_IDEMPOTENT, false],
  shop_search: ["Search products", READ, true],
  shop_buy: ["Buy a product (policy-enforced)", DESTROY, true],
  shop_confirm_delivery: ["Confirm delivery and release escrow", DESTROY, true],
  shop_orders: ["List orders", READ, false],
  shop_pending_approvals: ["List pending approvals", READ, false],
  shop_approve: ["Approve a purchase (approver only)", DESTROY, true],
  shop_reject: ["Reject a purchase (approver only)", DESTROY_IDEMPOTENT, false],
  charge_request: ["Request a charge approval", ADD, false],
  charge_approve: ["Approve a queued request (approver only)", DESTROY, true],
  charge_reject: ["Reject a queued request (approver only)", DESTROY_IDEMPOTENT, false],
  payment_method_add: ["Add a payment method", ADD, true],
  payment_method_list: ["List payment methods", READ, true],
  payment_method_remove: ["Remove a payment method", DESTROY_IDEMPOTENT, true],
  payout_create: ["Bank payout (policy-enforced)", DESTROY, true],
  payout_status: ["Payout status", READ, true],
  webhook_register: ["Register a webhook", ADD, true],
  webhook_list: ["List webhooks", READ, false],
  receipt_get: ["Transaction receipt", READ, false],
  history_export: ["Export transaction history", READ, false],
  agent_fico_score: ["Agent credit score", READ, false],
  behavioral_analysis: ["Behavioral spend analysis", READ, false],
  memory_integrity_check: ["Memory integrity check", READ, false],
  shop_checkout: ["Browser checkout (policy-enforced)", DESTROY, true],
  anomaly_check: ["Spend anomaly check", ADD, false],
  charter_validate: ["Validate a mission charter", READ, false],
  policy_lint: ["Lint a policy", READ, false],
  policy_set: ["Set the active policy (approver only)", DESTROY_IDEMPOTENT, false],
  policy_evaluate: ["Evaluate an action against the policy", ADD, false],
  risk_classify: ["Classify action risk", READ, false],
  action_begin: ["Open an action record", ADD, false],
  action_update: ["Add evidence to an action record", ADD, false],
  action_end: ["Close an action record", ADD, false],
  action_list: ["List action records", READ, false],
  audit_bundle_export: ["Export the audit bundle", READ, false],
  audit_bundle_verify: ["Verify an audit bundle", READ, false],
  identity_create: ["Create an agent identity", ADD, false],
  identity_get: ["Get an agent identity", READ, false],
  capability_issue: ["Issue a capability token", ADD, false],
  capability_validate: ["Validate a capability token", READ, false],
  capability_list: ["List capability tokens", READ, false],
  capability_revoke: ["Revoke a capability token", DESTROY_IDEMPOTENT, false],
  identity_killswitch: ["Revoke all of an agent's tokens", DESTROY_IDEMPOTENT, false],
  skill_policy_preview: ["Preview a skill's policy", READ, false],
  skill_run_plan: ["Dry-run a skill plan", ADD, false],
  spatial_evidence_verify: ["Verify spatial evidence", READ, false],
  spatial_evidence_attach: ["Attach spatial evidence", ADD, false],
  spatial_audit_export: ["Export the spatial audit chain", READ, false],
  agent_os_job_create: ["Create an Agent OS job", ADD, true],
  agent_os_jobs: ["List Agent OS jobs", READ, true],
  agent_os_job_retry: ["Retry an Agent OS job", ADD, true],
  agent_os_job_cancel: ["Cancel an Agent OS job", DESTROY_IDEMPOTENT, true],
  agent_os_alerts: ["Agent OS alerts", READ, true],
  agent_os_usage: ["Agent OS usage", READ, true],
  agent_os_audit_export: ["Export the Agent OS audit log", READ, true],
  organization_get: ["Get the organization", READ, true],
  organization_members: ["List organization members", READ, true],
  organization_member_add: ["Add an organization member", ADD, true],
  organization_member_update: ["Change a member's role", DESTROY_IDEMPOTENT, true],
  organization_member_remove: ["Remove an organization member", DESTROY_IDEMPOTENT, true],
  organization_invitations: ["List invitations", READ, true],
  organization_invite: ["Invite a member", ADD, true],
  organization_invite_revoke: ["Revoke an invitation", DESTROY_IDEMPOTENT, true],
  organization_policies: ["List organization policies", READ, true],
  organization_policy_create: ["Create an organization policy", ADD, true],
  organization_policy_update: ["Update an organization policy", DESTROY_IDEMPOTENT, true],
  organization_policy_delete: ["Delete an organization policy", DESTROY_IDEMPOTENT, true],
  organization_agents: ["List organization agents", READ, true],
  organization_agent_create: ["Create an organization agent", ADD, true],
  organization_agent_update: ["Update an organization agent", DESTROY_IDEMPOTENT, true],
  organization_agent_delete: ["Delete an organization agent", DESTROY_IDEMPOTENT, true],
  organization_limits_update: ["Update organization limits", DESTROY_IDEMPOTENT, true],
  operator_processes: ["List managed processes", READ, true],
  operator_process_get: ["Get a managed process", READ, true],
  operator_process_pause: ["Pause a managed process", DESTROY_IDEMPOTENT, true],
  operator_process_resume: ["Resume a managed process", ADD_IDEMPOTENT, true],
  operator_process_estop: ["Emergency-stop a process", DESTROY_IDEMPOTENT, true],
  operator_approvals: ["List operator approvals", READ, true],
  operator_approval_decide: ["Decide an operator approval (approver only)", DESTROY, true],
  operator_activity: ["Operator activity log", READ, true],
};

/**
 * Output schemas for tools whose result is a stable JSON object. Kept
 * permissive (extra properties allowed) so clients that validate
 * structuredContent never reject a valid result.
 */
const OUTPUT_SCHEMAS: Record<string, Record<string, unknown>> = {
  policy_evaluate: {
    type: "object",
    properties: {
      action: { type: "object", description: "The action that was evaluated" },
      risk: { type: "object", description: "Risk tier: { level, rationale }" },
      verdict: { type: "object", description: "{ allowed } | { allowed: false, reason, matched_rule } | { needs_approval, reason, matched_rule }" },
      policy: { type: "string", description: "Id of the active policy" },
    },
    required: ["action", "risk", "verdict", "policy"],
  },
  risk_classify: {
    type: "object",
    properties: {
      action: { type: "object", description: "The action that was classified" },
      risk: { type: "object", description: "{ level: low|medium|high|critical, rationale }" },
    },
    required: ["action", "risk"],
  },
  policy_lint: {
    type: "object",
    properties: {
      policy_id: { type: "string", description: "Id of the linted policy" },
      ok: { type: "boolean", description: "False when any issue has severity error" },
      issues: { type: "array", description: "Issues found: { rule_id, field, severity, message }", items: { type: "object" } },
    },
    required: ["ok", "issues"],
  },
  audit_bundle_export: {
    type: "object",
    properties: {
      version: { type: "number", description: "Bundle format version" },
      built_at: { type: "string", description: "ISO-8601 time the bundle was built" },
      meta: { type: "object", description: "Caller-supplied metadata" },
      events: { type: "array", description: "Audit events in sequence order", items: { type: "object" } },
      merkle_root: { type: "string", description: "Merkle root over the events" },
      event_count: { type: "number", description: "Number of events (v2)" },
      signature: { type: "object", description: "Ed25519 bundle signature { alg, did, public_key, value } when signed" },
    },
    required: ["events", "merkle_root"],
  },
  audit_bundle_verify: {
    type: "object",
    properties: {
      ok: { type: "boolean", description: "True when every requested check passed" },
      reason: { type: "string", description: "Why verification failed (e.g. root_mismatch, untrusted_signer, missing_bundle_signature)" },
      index: { type: "number", description: "Index of the failing event, when known" },
      format: { type: "string", description: "v2 or legacy-v1" },
      signed: { type: "boolean", description: "True only when a bundle-level Ed25519 signature verified" },
      signer: { type: "string", description: "Signer DID when signed" },
      warnings: { type: "array", items: { type: "string" }, description: "What ok:true does not prove" },
    },
    required: ["ok"],
  },
};

const ACTION_PARAMS: Record<string, string> = {
  kind: "Action type: tool_call, llm_call, http_request, file_write or payment",
  target: "Tool name, model id, URL or file path the action is aimed at (matched by target rules)",
  estimatedUsd: "Estimated cost in USD; compared with hard caps and approval thresholds",
  argsText: "Action arguments as text; matched by the policy's argument block patterns",
  locale: "ISO 3166 two-letter country code of the affected user (e.g. DE), for locale rules",
};

/** Descriptions for parameters that are declared without one in TOOL_DEFS. */
const PARAM_DESCRIPTIONS: Record<string, Record<string, string>> = {
  policy_evaluate: ACTION_PARAMS,
  risk_classify: ACTION_PARAMS,
  action_begin: {
    agentId: "Agent the action belongs to (defaults to this server's agent id)",
    intent: "What the user or caller asked for, in one sentence",
    plan: "The agent's plan for carrying it out",
    risk: "Risk tier; classified automatically from the intent and plan when omitted",
  },
  action_update: {
    actionId: "Id returned by action_begin",
    toolsUsed: "Tool ids invoked so far (merged, de-duplicated)",
    memoriesUsed: "Memory ids read while deciding or executing",
    filesAccessed: "File paths read or written",
    sitesVisited: "URLs visited",
    costUsd: "Additional USD cost to add to the action's total",
    plan: "Revised plan, replacing the previous one",
    rollback: "How to undo this action, if it is reversible",
    executing: "Set true when the action starts running",
  },
  action_end: {
    actionId: "Id returned by action_begin",
    status: "Final status: completed, failed, blocked or rolled_back",
    result: "Outcome summary (for completed / rolled_back)",
    error: "Error or block reason (for failed / blocked)",
  },
  action_list: { agentId: "Only list actions for this agent id (all when omitted)" },
  identity_create: {
    agentId: "Id of the agent identity to create",
    ownerId: "Id of the person or organization accountable for the agent",
    ownerEmail: "Owner contact email",
    displayName: "Human-readable agent name",
    capabilities: "Capabilities the agent declares (free-form labels)",
    ownerType: "Whether the owner is an individual or an organization",
    ownerCountry: "Owner's ISO 3166 two-letter country code",
  },
  identity_get: { agentId: "Agent identity to look up" },
  capability_issue: {
    agentId: "Existing agent identity that receives the token",
    permissions: "Actions the token allows",
    maxAmount: "Maximum USD per single action",
    maxTotalSpend: "Maximum USD across the token's lifetime",
    allowedCounterparties: "Agent ids the token may transact with (any when omitted)",
    allowedCategories: "Spend categories the token is limited to (any when omitted)",
    expiresInMinutes: "Lifetime in minutes",
    issuedBy: "Who issued the token (recorded for audit)",
  },
  capability_validate: {
    tokenId: "Capability token id",
    action: "Action to check the token for",
    amount: "USD amount of the action, checked against the token's limits",
    counterpartyId: "Counterparty agent id, checked against the token's allow-list",
  },
  capability_list: { agentId: "Agent whose active tokens to list" },
  capability_revoke: { tokenId: "Capability token id to revoke" },
  identity_killswitch: {
    agentId: "Agent whose tokens are all revoked",
    reason: "Why the kill switch was used (recorded on the audit chain)",
  },
  skill_policy_preview: {
    skillId: "Skill id",
    permissions: "The skill's declared permissions (tools, hosts, spend limits, ...)",
  },
  skill_run_plan: {
    skillId: "Skill id",
    name: "Human-readable skill name (defaults to skillId)",
    purpose: "What the skill is for; recorded as the action intent",
    version: "Skill version (default 1.0.0)",
    owner: "Skill owner (default mcp-operator)",
    permissions: "The skill's declared permissions (tools, hosts, spend limits, ...)",
    actions: "Proposed actions to evaluate in order; evaluation stops at the first one not allowed",
    agentId: "Agent running the skill (defaults to this server's agent id)",
  },
  spatial_evidence_verify: { evidence: "GridStamp spatial-proof or SPZ evidence envelope" },
  spatial_evidence_attach: { evidence: "GridStamp spatial-proof or SPZ evidence envelope (verified before it is attached)" },
  agent_os_job_create: {
    type: "Job type",
    agentId: "Agent the job runs as",
    payload: "Job input; shape depends on the job type",
    maxAttempts: "Retries before the job is marked failed (default 3)",
  },
  agent_os_job_retry: { jobId: "Agent OS job id" },
  agent_os_job_cancel: { jobId: "Agent OS job id" },
  organization_member_add: { identity: "Member identity (email or id)", role: "Role to grant" },
  organization_member_update: { identity: "Member identity (email or id)", role: "New role" },
  organization_member_remove: { identity: "Member identity (email or id)" },
  organization_invite: {
    email: "Email address to invite",
    role: "Role the invitee will get",
    expiresInHours: "Hours until the invitation expires (default 168)",
  },
  organization_invite_revoke: { invitationId: "Invitation id" },
  organization_policy_create: {
    name: "Policy name",
    rules: "Policy rules object (gateway policy format)",
    active: "Whether the policy is active (default true)",
  },
  organization_policy_update: {
    policyId: "Policy id",
    name: "New policy name",
    rules: "Replacement rules object",
    active: "Activate or deactivate the policy",
  },
  organization_policy_delete: { policyId: "Policy id" },
  organization_agent_create: {
    agentId: "Agent id",
    name: "Agent display name",
    monthlyBudgetUsd: "Monthly budget in USD (default 100)",
    policyId: "Organization policy to attach",
  },
  organization_agent_update: {
    id: "Organization agent record id",
    name: "New display name",
    status: "active, paused or disabled",
    monthlyBudgetUsd: "New monthly budget in USD",
    policyId: "Organization policy to attach, or null to detach",
  },
  organization_agent_delete: { id: "Organization agent record id" },
  organization_limits_update: {
    agentLimit: "Maximum number of agents",
    monthlyJobLimit: "Maximum jobs per month",
    monthlyBrowserBudgetUsd: "Monthly browser-job budget in USD",
  },
  operator_process_get: { processId: "Managed process id" },
  operator_process_pause: { processId: "Managed process id" },
  operator_process_resume: { processId: "Managed process id" },
  operator_process_estop: { processId: "Managed process id" },
  operator_approval_decide: {
    approvalId: "Approval request id",
    decision: "approve or reject",
    decidedBy: "Who decided (recorded for audit)",
    notes: "Optional notes for the record",
  },
  operator_activity: {
    limit: "Maximum entries to return (1-1000)",
    processId: "Only show activity for this process",
  },
};

function withParamDescriptions<T extends { name: string; inputSchema: any }>(t: T): T {
  const extra = PARAM_DESCRIPTIONS[t.name];
  const props = t.inputSchema?.properties;
  if (!extra || !props) return t;
  const properties: Record<string, any> = {};
  for (const [k, v] of Object.entries<any>(props)) {
    properties[k] = v.description || !extra[k] ? v : { ...v, description: extra[k] };
  }
  return { ...t, inputSchema: { ...t.inputSchema, properties } };
}

const TOOLS = TOOL_DEFS.map(withParamDescriptions).map((t) => {
  const meta = TOOL_META[t.name];
  return {
    ...t,
    ...(meta ? {
      title: meta[0],
      annotations: { title: meta[0], ...meta[1], openWorldHint: meta[2] },
    } : {}),
    ...(OUTPUT_SCHEMAS[t.name] ? { outputSchema: OUTPUT_SCHEMAS[t.name] } : {}),
  };
});

/** Exposed for tests / tooling: the tool list exactly as tools/list serves it. */
export function listToolDefinitions(): typeof TOOLS {
  return TOOLS;
}

/** MCP CallTool result; tools with an outputSchema also return structuredContent. */
function toolResult(name: string, text: string): { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown> } {
  if (OUTPUT_SCHEMAS[name]) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { content: [{ type: "text", text }], structuredContent: parsed };
      }
    } catch { /* fall through to text-only */ }
  }
  return { content: [{ type: "text", text }] };
}

// ─── Tool execution ─────────────────────────────────────────────────────────

export async function executeTool(agent: Agent, name: string, args: Record<string, any>): Promise<string> {
  return runTool(agent, name, args, {});
}

async function runTool(agent: Agent, name: string, args: Record<string, any>, ctx: RunContext): Promise<string> {
  // Per-tenant governance state (ledger, audit chain, identities/capability
  // tokens, policy, rate counter, spatial audit). Lazily created.
  const gov = tenantGovernance(agent);
  const me = tenantIdOf(agent);
  switch (name) {
    case "remember": {
      const opts: any = {};
      if (args.importance !== undefined) opts.importance = args.importance;
      if (args.tags) opts.tags = args.tags;
      const id = await agent.remember(args.content, Object.keys(opts).length ? opts : undefined);
      return JSON.stringify({ id, status: "stored" });
    }

    case "recall": {
      const limit = args.limit ?? 5;
      const memories = args.query
        ? await agent.recall(args.query, limit)
        : await agent.recall(limit);

      // Optional read-only bridge into the shared brain corpus. Only active
      // when MNEMOPAY_BRAIN_PATH is set and the file exists. The agent's own
      // memories stay primary; brain hits are appended with a source flag so
      // the caller can tell them apart.
      const brain = getBrainAdapter();
      let brainHits: Array<{ id: string; content: string; score: number; source: "brain" }> = [];
      if (brain && args.query) {
        try {
          const queryVec = localEmbed(String(args.query));
          const hits = await brain.search(BRAIN_AGENT_ID, queryVec, limit);
          brainHits = hits.map((h) => ({
            id: h.id,
            content: h.content,
            score: h.score,
            source: "brain" as const,
          }));
        } catch (err: any) {
          console.error(
            `[mnemopay-mcp] brain bridge search failed (non-fatal): ${err?.message || err}`,
          );
        }
      }

      if (memories.length === 0 && brainHits.length === 0) return "No memories found.";

      // When the brain bridge is inactive, keep the legacy text format so
      // existing consumers (and tests) don't break.
      if (brainHits.length === 0) {
        return memories
          .map((m, i) => `${i + 1}. [score:${m.score.toFixed(2)}, importance:${m.importance.toFixed(2)}] ${m.content}`)
          .join("\n");
      }

      // With brain hits in the mix, return structured JSON so the caller
      // can tell which corpus each hit came from.
      return JSON.stringify({
        agent: memories.map((m) => ({
          id: m.id,
          content: m.content,
          score: m.score,
          importance: m.importance,
          source: "agent" as const,
        })),
        brain: brainHits,
      });
    }

    case "forget": {
      const deleted = await agent.forget(args.id);
      return deleted ? `Memory ${args.id} deleted.` : `Memory ${args.id} not found.`;
    }

    case "reinforce": {
      await agent.reinforce(args.id, args.boost ?? 0.1);
      return `Memory ${args.id} reinforced by +${args.boost ?? 0.1}`;
    }

    case "consolidate": {
      const pruned = await agent.consolidate();
      return `Consolidated: pruned ${pruned} stale memories.`;
    }

    case "charge": {
      const amount = requirePositiveAmount(args.amount);
      let parked: string | null;
      try {
        parked = governSideEffect(gov, me, {
          tool: "charge",
          action: { kind: "payment", target: "charge", estimated_usd: amount, args_text: String(args.reason ?? "") },
          queue: { tool: "charge", amount, reason: String(args.reason ?? "") },
        }, ctx);
      } catch (err: any) {
        fireWebhook("charge.failed", {
          amount, reason: args.reason, error: err?.message || String(err), errorCode: "policy",
          rail: (agent as any).paymentRail?.name, agentId: (agent as any).agentId,
        });
        throw err;
      }
      if (parked) return parked;
      let tx;
      try {
        tx = await agent.charge(amount, args.reason);
      } catch (err: any) {
        recordOutcome(gov, "tool.failed", { tool: "charge", error: err?.message || String(err) });
        fireWebhook("charge.failed", {
          amount: args.amount,
          reason: args.reason,
          error: err?.message || String(err),
          errorCode: err?.code,
          rail: (agent as any).paymentRail?.name,
          agentId: (agent as any).agentId,
        });
        throw err;
      }
      recordOutcome(gov, "tool.executed", { tool: "charge", tx_id: tx.id, amount: tx.amount, status: tx.status });
      fireWebhook("charge.success", { txId: tx.id, amount: tx.amount, status: tx.status, reason: tx.reason, agentId: (agent as any).agentId });
      return JSON.stringify({ txId: tx.id, amount: tx.amount, status: tx.status, reason: tx.reason });
    }

    case "settle": {
      // Amount rules were enforced when the money entered escrow (charge /
      // charge_approve); settle is checked against target rules (blocks, rate limits).
      governSideEffect(gov, me, {
        tool: "settle",
        action: { kind: "payment", target: "settle", args_text: `txId=${String(args.txId ?? "")}` },
      }, ctx);
      let tx;
      try {
        tx = await agent.settle(args.txId, args.counterpartyId);
      } catch (err: any) {
        recordOutcome(gov, "tool.failed", { tool: "settle", tx_id: args.txId, error: err?.message || String(err) });
        fireWebhook("settle.failed", {
          txId: args.txId,
          counterpartyId: args.counterpartyId,
          error: err?.message || String(err),
          errorCode: err?.code,
          rail: (agent as any).paymentRail?.name,
          agentId: (agent as any).agentId,
        });
        throw err;
      }
      recordOutcome(gov, "tool.executed", { tool: "settle", tx_id: tx.id, amount: tx.amount, status: tx.status });
      fireWebhook("settle", { txId: tx.id, amount: tx.amount, status: tx.status, rail: (agent as any).paymentRail?.name, agentId: (agent as any).agentId });
      return JSON.stringify({ txId: tx.id, amount: tx.amount, status: tx.status, rail: (agent as any).paymentRail?.name });
    }

    case "refund": {
      governSideEffect(gov, me, {
        tool: "refund",
        action: { kind: "payment", target: "refund", args_text: `txId=${String(args.txId ?? "")}` },
      }, ctx);
      let tx;
      try {
        tx = await agent.refund(args.txId);
      } catch (err: any) {
        recordOutcome(gov, "tool.failed", { tool: "refund", tx_id: args.txId, error: err?.message || String(err) });
        fireWebhook("refund.failed", {
          txId: args.txId,
          error: err?.message || String(err),
          errorCode: err?.code,
          rail: (agent as any).paymentRail?.name,
          agentId: (agent as any).agentId,
        });
        throw err;
      }
      recordOutcome(gov, "tool.executed", { tool: "refund", tx_id: tx.id, status: tx.status });
      fireWebhook("refund", { txId: tx.id, status: tx.status, agentId: (agent as any).agentId });
      return JSON.stringify({ txId: tx.id, status: tx.status });
    }

    case "balance": {
      const bal = await agent.balance();
      return `Wallet: $${bal.wallet.toFixed(2)} | Reputation: ${bal.reputation.toFixed(2)}`;
    }

    case "profile": {
      const p = await agent.profile();
      return JSON.stringify(p, null, 2);
    }

    case "logs": {
      const entries = await agent.logs(args.limit ?? 20);
      return entries.map((e) => `[${e.createdAt.toISOString()}] ${e.action}: ${JSON.stringify(e.details)}`).join("\n");
    }

    case "history": {
      const txns = await agent.history(args.limit ?? 10);
      if (txns.length === 0) return "No transactions yet.";
      return txns.map((t) => `$${t.amount.toFixed(2)} — ${t.status} — ${t.reason}`).join("\n");
    }

    case "reputation": {
      const rep = await agent.reputation();
      return JSON.stringify(rep, null, 2);
    }

    case "dispute": {
      if (!("dispute" in agent)) throw new Error("Disputes only available in quick mode");
      const d = await (agent as MnemoPayLite).dispute(args.txId, args.reason);
      return JSON.stringify({ disputeId: d.id, txId: d.txId, status: d.status, reason: d.reason });
    }

    case "fraud_stats": {
      if (!("fraud" in agent)) throw new Error("Fraud stats only available in quick mode");
      const stats = (agent as MnemoPayLite).fraud.stats();
      return JSON.stringify(stats, null, 2);
    }

    // ── Commerce tools ───────────────────────────────────────────────────

    case "shop_set_mandate": {
      const commerce = await getCommerceEngine(agent);
      commerce.setMandate({
        budget: args.budget,
        maxPerItem: args.maxPerItem,
        categories: args.categories,
        blockedCategories: args.blockedCategories,
        allowedMerchants: args.allowedMerchants,
        approvalThreshold: args.approvalThreshold,
        issuedBy: args.issuedBy,
      });
      return JSON.stringify({
        status: "mandate_set",
        budget: args.budget,
        remainingBudget: commerce.remainingBudget,
        categories: args.categories ?? "any",
      });
    }

    case "shop_search": {
      const commerce = await getCommerceEngine(agent);
      const results = await commerce.search(args.query, {
        maxPrice: args.maxPrice,
        category: args.category,
        sortBy: args.sortBy,
        limit: args.limit,
      });
      if (results.length === 0) return "No products found matching your criteria.";
      return results.map((p: any, i: number) =>
        `${i + 1}. ${p.title} — $${p.price.toFixed(2)} from ${p.merchant}` +
        (p.rating ? ` (${p.rating}★, ${p.reviewCount} reviews)` : "") +
        (p.freeShipping ? " [Free shipping]" : "") +
        `\n   ID: ${p.productId}`
      ).join("\n\n") + `\n\nRemaining budget: $${commerce.remainingBudget.toFixed(2)}`;
    }

    case "shop_buy": {
      const commerce = await getCommerceEngine(agent);
      // Look up the product by ID from a fresh search
      const product = await commerce["provider"].getProduct(args.productId);
      if (!product) throw new Error(`Product not found: ${args.productId}`);
      const price = Number(product.price);
      const parked = governSideEffect(gov, me, {
        tool: "shop_buy",
        action: {
          kind: "payment",
          target: "shop_buy",
          estimated_usd: price,
          args_text: `${product.title ?? ""} ${product.merchantDomain ?? product.merchant ?? ""}`.trim(),
        },
        // NaN price -> the policy denies (invalid_amount) before this is ever queued.
        queue: {
          tool: "shop_buy",
          amount: price,
          reason: `shop_buy: ${product.title ?? args.productId}`,
          // productTitle/productUrl/price are a snapshot for the approver's view; on
          // approval the price is re-fetched and refused if it exceeds `amount`.
          toolArgs: {
            ...parkableArgs(args, ["productId", "deliveryInstructions"]),
            productTitle: product.title, productUrl: product.url, price,
          },
        },
      }, ctx);
      if (parked) return parked;
      let order;
      try {
        order = await commerce.purchase(product, args.deliveryInstructions);
      } catch (err: any) {
        recordOutcome(gov, "tool.failed", { tool: "shop_buy", product_id: args.productId, error: err?.message || String(err) });
        throw err;
      }
      recordOutcome(gov, "tool.executed", { tool: "shop_buy", product_id: args.productId, order_id: order.id, status: order.status, escrow_tx_id: order.txId });
      if (order.status === "cancelled") {
        return `Order cancelled: ${order.failureReason}`;
      }

      // With a real provider the purchase still needs a browser checkout on the
      // merchant site, paid with the configured card. That used to run here
      // automatically, so the card was charged an amount the policy never saw.
      // It is now a separate step: shop_checkout, which always needs approval.
      const providerName = commerce["provider"]?.name;
      if (product.url && (providerName === "firecrawl" || providerName === "shopify")) {
        return JSON.stringify({
          orderId: order.id,
          product: order.product.title,
          price: order.product.price,
          status: order.status,
          escrowTxId: order.txId,
          checkout: {
            required: true,
            tool: "shop_checkout",
            productUrl: product.url,
            message: "Funds are in escrow. Completing the merchant checkout charges the configured card, so it is a separate shop_checkout call that a human approver must release.",
          },
          remainingBudget: commerce.remainingBudget,
        });
      }

      return JSON.stringify({
        orderId: order.id,
        product: order.product.title,
        price: order.product.price,
        status: order.status,
        escrowTxId: order.txId,
        message: "Funds held in escrow. Will be released when you confirm delivery.",
        remainingBudget: commerce.remainingBudget,
      });
    }

    case "shop_confirm_delivery": {
      // Releases escrow to the merchant: checked against target rules like settle.
      governSideEffect(gov, me, {
        tool: "shop_confirm_delivery",
        action: { kind: "payment", target: "shop_confirm_delivery", args_text: `orderId=${String(args.orderId ?? "")}` },
      }, ctx);
      const commerce = await getCommerceEngine(agent);
      let order;
      try {
        order = await commerce.confirmDelivery(args.orderId);
      } catch (err: any) {
        recordOutcome(gov, "tool.failed", { tool: "shop_confirm_delivery", order_id: args.orderId, error: err?.message || String(err) });
        throw err;
      }
      recordOutcome(gov, "tool.executed", { tool: "shop_confirm_delivery", order_id: order.id, status: order.status });
      return JSON.stringify({
        orderId: order.id,
        product: order.product.title,
        status: order.status,
        message: "Delivery confirmed. Escrow released. Merchant paid.",
      });
    }

    case "shop_orders": {
      const commerce = await getCommerceEngine(agent);
      const orders = commerce.listOrders(args.status);
      const summary = commerce.spendingSummary();
      if (orders.length === 0) return "No orders yet.";
      const list = orders.map((o: any) =>
        `• ${o.product.title} — $${o.product.price.toFixed(2)} [${o.status}]` +
        (o.trackingUrl ? ` Track: ${o.trackingUrl}` : "")
      ).join("\n");
      return `${list}\n\nSpent: $${summary.totalSpent.toFixed(2)} | Remaining: $${summary.remainingBudget.toFixed(2)} | Orders: ${summary.orderCount}`;
    }

    // ── Approval / HITL handlers ───────────────────────────────────────────

    case "shop_pending_approvals": {
      const queue = approvalQueue();
      queue.refreshCharges(); // requests queued by other processes on this store
      const shopApprovals = Array.from(queue.shopApprovals.entries())
        .filter(([, entry]) => tenantOwns(entry.tenantId, me))
        .map(([id, entry]) => ({
          orderId: id,
          product: entry.order?.product?.title,
          price: entry.order?.product?.price,
          merchant: entry.order?.product?.merchant,
          waitingSince: new Date(entry.createdAt).toISOString(),
          expiresIn: Math.max(0, Math.round((600_000 - (Date.now() - entry.createdAt)) / 1000)) + "s",
        }));
      const chargeRequests = Array.from(queue.charges.entries())
        .filter(([, entry]) => tenantOwns(entry.tenantId, me))
        .map(([id, entry]) => ({
          requestId: id,
          tool: entry.tool ?? "charge",
          amount: entry.amount,
          reason: entry.reason,
          ...(approvalDetails(entry) ? { details: approvalDetails(entry) } : {}),
          waitingSince: new Date(entry.createdAt).toISOString(),
          expiresIn: Math.max(0, Math.round((600_000 - (Date.now() - entry.createdAt)) / 1000)) + "s",
        }));
      if (shopApprovals.length === 0 && chargeRequests.length === 0) {
        return "No pending approvals.";
      }
      return JSON.stringify({ shopApprovals, chargeRequests }, null, 2);
    }

    case "shop_approve": {
      requireApprover(args);
      const queue = approvalQueue();
      const entry = queue.shopApprovals.get(args.orderId);
      // Another tenant's order is reported as missing, not as forbidden (no existence oracle).
      if (!entry || !tenantOwns(entry.tenantId, me)) throw new Error(`No pending approval for order ${args.orderId}`);
      entry.resolve(true);
      queue.removeShopApproval(args.orderId);
      return JSON.stringify({ status: "approved", orderId: args.orderId, message: "Purchase approved. Escrow and purchase executing." });
    }

    case "shop_reject": {
      requireApprover(args);
      const queue = approvalQueue();
      const entry = queue.shopApprovals.get(args.orderId);
      if (!entry || !tenantOwns(entry.tenantId, me)) throw new Error(`No pending approval for order ${args.orderId}`);
      entry.resolve(false);
      queue.removeShopApproval(args.orderId);
      return JSON.stringify({ status: "rejected", orderId: args.orderId, message: "Purchase rejected. No money moved." });
    }

    case "charge_request": {
      // Fail closed on a malformed amount before it is queued.
      const amount = requirePositiveAmount(args.amount);
      // Only a deny refuses here (no point queueing what the policy blocks);
      // anything else is queued for the approver, which is what was asked for.
      const parked = governSideEffect(gov, me, {
        tool: "charge_request",
        action: { kind: "payment", target: "charge", estimated_usd: amount, args_text: String(args.reason ?? "") },
        queue: { tool: "charge", amount, reason: String(args.reason ?? ""), context: args.context, payOptions: args.payOptions },
        alwaysQueue: true,
      }, {});
      return parked!;
    }

    case "charge_approve": {
      requireApprover(args);
      const queue = approvalQueue();
      queue.refreshCharges(); // may have been queued (or already released) by another process
      const pending = queue.charges.get(args.requestId);
      if (!pending || !tenantOwns(pending.tenantId, me)) throw new Error(`No pending charge request ${args.requestId}`);
      if (isExpired(pending)) {
        queue.removeCharge(args.requestId);
        recordOutcome(gov, "tool.executed", { tool: "charge_approve", request_id: args.requestId, outcome: "expired" });
        throw new Error(`Request ${args.requestId} expired (older than 10 minutes) and was dropped; nothing was executed`);
      }
      const releaseOnce = () => {
        // Removed only after the policy re-check passes; a concurrent approve loses here.
        if (!queue.removeCharge(args.requestId)) throw new Error(`No pending charge request ${args.requestId}`);
      };
      const parkedTool = pending.tool ?? "charge";
      if (parkedTool !== "charge") {
        if (!PARKABLE_TOOLS.has(parkedTool)) throw new Error(`Pending request ${args.requestId} names an unsupported tool`);
        // Re-runs the parked tool: its policy check re-evaluates (a deny still
        // refuses and leaves the request pending), then it executes.
        const out = await runTool(agent, parkedTool, { ...(pending.toolArgs ?? {}) }, {
          approvedRequestId: args.requestId,
          onApproved: releaseOnce,
          approvedMaxUsd: pending.amount > 0 ? pending.amount : undefined,
        });
        let result: unknown = out;
        try { result = JSON.parse(out); } catch { /* plain-text result */ }
        return JSON.stringify({ status: "executed", requestId: args.requestId, tool: parkedTool, result });
      }
      // Re-check the policy at approval time: a deny (e.g. the policy was tightened
      // since the request was queued) refuses and leaves the request pending.
      governSideEffect(gov, me, {
        tool: "charge",
        action: { kind: "payment", target: "charge", estimated_usd: pending.amount, args_text: String(pending.reason ?? "") },
      }, { approvedRequestId: args.requestId, onApproved: releaseOnce, approvedMaxUsd: pending.amount });
      const req = pending;
      // Execute the real charge
      let tx;
      try {
        tx = await agent.charge(req.amount, req.reason, req.context, req.payOptions);
      } catch (err: any) {
        recordOutcome(gov, "tool.failed", { tool: "charge", request_id: args.requestId, error: err?.message || String(err) });
        fireWebhook("charge.failed", {
          amount: req.amount,
          reason: req.reason,
          hitlRequestId: args.requestId,
          error: err?.message || String(err),
          errorCode: err?.code,
          rail: (agent as any).paymentRail?.name,
          agentId: (agent as any).agentId,
        });
        throw err;
      }
      recordOutcome(gov, "tool.executed", { tool: "charge", request_id: args.requestId, tx_id: tx.id, amount: tx.amount, status: tx.status });
      fireWebhook("charge.success", { txId: tx.id, amount: tx.amount, status: tx.status, reason: req.reason, hitlRequestId: args.requestId, agentId: (agent as any).agentId });
      return JSON.stringify({
        status: "charged",
        requestId: args.requestId,
        txId: tx.id,
        amount: tx.amount,
        reason: req.reason,
        rail: (agent as any).paymentRail?.name,
        message: "Charge executed. Funds held in escrow. Use settle() to finalize.",
      });
    }

    case "charge_reject": {
      requireApprover(args);
      const queue = approvalQueue();
      queue.refreshCharges();
      const pending = queue.charges.get(args.requestId);
      if (!pending || !tenantOwns(pending.tenantId, me)) throw new Error(`No pending charge request ${args.requestId}`);
      const req = queue.removeCharge(args.requestId);
      if (!req) throw new Error(`No pending charge request ${args.requestId}`);
      if (isExpired(req)) {
        recordOutcome(gov, "tool.executed", { tool: "charge_reject", request_id: args.requestId, outcome: "expired" });
        return JSON.stringify({ status: "expired", requestId: args.requestId, message: "Request had already expired; dropped. No money moved." });
      }
      recordOutcome(gov, "tool.executed", { tool: "charge_reject", request_id: args.requestId, rejected_tool: req.tool ?? "charge" });
      return JSON.stringify({
        status: "rejected",
        requestId: args.requestId,
        message: `Charge of $${req.amount.toFixed(2)} for "${req.reason}" rejected. No money moved.`,
      });
    }

    // ── Payment method management ─────────────────────────────────────────

    case "payment_method_add": {
      const rail = (agent as any).paymentRail;
      if (!rail || rail.name !== "stripe") throw new Error("payment_method_add requires Stripe rail. Set MNEMOPAY_PAYMENT_RAIL=stripe");
      const customer = await rail.createCustomer(args.email, args.name);
      const setup = await rail.createSetupIntent(customer.customerId);
      return JSON.stringify({
        customerId: customer.customerId,
        setupIntentId: setup.setupIntentId,
        clientSecret: setup.clientSecret,
        message: "Use this clientSecret with Stripe.js to collect the card. Then pass customerId + paymentMethodId to charge().",
      });
    }

    case "payment_method_list": {
      const rail = (agent as any).paymentRail;
      if (!rail || rail.name !== "stripe") throw new Error("payment_method_list requires Stripe rail");
      const stripe = (rail as any).stripe;
      const methods = await stripe.paymentMethods.list({ customer: args.customerId, type: "card" });
      const cards = methods.data.map((pm: any) => ({
        id: pm.id,
        brand: pm.card?.brand,
        last4: pm.card?.last4,
        expMonth: pm.card?.exp_month,
        expYear: pm.card?.exp_year,
      }));
      if (cards.length === 0) return "No saved payment methods.";
      return JSON.stringify(cards, null, 2);
    }

    case "payment_method_remove": {
      const rail = (agent as any).paymentRail;
      if (!rail || rail.name !== "stripe") throw new Error("payment_method_remove requires Stripe rail");
      const stripe = (rail as any).stripe;
      await stripe.paymentMethods.detach(args.paymentMethodId);
      return JSON.stringify({ status: "removed", paymentMethodId: args.paymentMethodId });
    }

    // ── Receipts & Export ────────────────────────────────────────────────

    case "receipt_get": {
      const txHistory = await agent.history(10000);
      const tx = txHistory.find((t: any) => t.id === args.txId);
      if (!tx) throw new Error(`Transaction ${args.txId} not found`);
      const profile = await agent.profile();
      const receipt = [
        "═══════════════════════════════════════",
        "           MNEMOPAY RECEIPT            ",
        "═══════════════════════════════════════",
        `Transaction ID: ${tx.id}`,
        `Date:           ${tx.createdAt}`,
        `Agent:          ${tx.agentId || profile.id}`,
        `Amount:         $${tx.amount.toFixed(2)}`,
        `Status:         ${tx.status}`,
        `Reason:         ${tx.reason || "N/A"}`,
        tx.platformFee ? `Platform Fee:   $${tx.platformFee.toFixed(2)}` : null,
        tx.netAmount ? `Net Amount:     $${tx.netAmount.toFixed(2)}` : null,
        tx.externalId ? `External Ref:   ${tx.externalId}` : null,
        `Rail:           ${(agent as any).paymentRail?.name || "mock"}`,
        "═══════════════════════════════════════",
      ].filter(Boolean).join("\n");
      return receipt;
    }

    case "history_export": {
      const format = args.format || "json";
      const limit = args.limit || 10000;
      const txHistory = await agent.history(limit);
      if (format === "csv") {
        const railName = (agent as any).paymentRail?.name || "mock";
        const headers = "id,date,amount,status,reason,rail,externalId,platformFee,netAmount";
        const rows = txHistory.map((tx: any) =>
          [tx.id, tx.createdAt, tx.amount, tx.status, `"${(tx.reason || "").replace(/"/g, '""')}"`, railName, tx.externalId || "", tx.platformFee || "", tx.netAmount || ""].join(",")
        );
        return [headers, ...rows].join("\n");
      }
      return JSON.stringify(txHistory, null, 2);
    }

    // ── Agent FICO ─────────────────────────────────────────────────────────

    case "agent_fico_score": {
      const fico = new AgentCreditScore();
      const txHistory = await agent.history(1000);
      const profile = await agent.profile();
      const result = fico.compute({
        transactions: txHistory.map((tx: any) => ({
          id: tx.id,
          amount: tx.amount,
          status: tx.status,
          reason: tx.reason || "",
          createdAt: new Date(tx.createdAt),
          settledAt: tx.settledAt ? new Date(tx.settledAt) : undefined,
          counterparty: tx.counterparty,
        })),
        createdAt: new Date(Date.now() - 86400000 * 30),
        fraudFlags: args.fraudFlags ?? 0,
        disputeCount: args.disputeCount ?? 0,
        disputesLost: args.disputesLost ?? 0,
        warnings: args.warnings ?? 0,
        budgetCap: args.budgetCap ?? 10000,
        memoriesCount: profile.memoriesCount ?? 0,
      });
      return JSON.stringify(result, null, 2);
    }

    // ── Behavioral Finance ─────────────────────────────────────────────────

    case "behavioral_analysis": {
      const behavioral = new BehavioralEngine();
      const prospect = behavioral.prospectValue(args.amount);
      const analysis: any = { prospect };

      if (args.monthlyIncome) {
        analysis.coolingOff = behavioral.coolingOff(args.amount, args.monthlyIncome);
      }

      if (args.goalName && args.goalTarget && args.goalCurrent !== undefined && args.goalMonthlySavings) {
        analysis.lossFrame = behavioral.lossFrame(args.amount, {
          name: args.goalName,
          target: args.goalTarget,
          current: args.goalCurrent,
          monthlySavings: args.goalMonthlySavings,
        });
      }

      return JSON.stringify(analysis, null, 2);
    }

    // ── Memory Integrity ─────────────────────────────────────────────────

    case "memory_integrity_check": {
      const tree = gov.merkleTree;
      if (!tree || tree.size === 0) {
        // Build tree from current memories
        const memories = await agent.recall(50);
        for (const m of memories) {
          tree.addLeaf(m.id, m.content);
        }
      }
      const snapshot = tree.snapshot();
      const result: any = {
        rootHash: snapshot.rootHash,
        leafCount: snapshot.leafCount,
        snapshotHash: snapshot.snapshotHash,
      };
      if (args.snapshotHash) {
        const check = tree.detectTampering({
          rootHash: args.snapshotHash,
          leafCount: snapshot.leafCount,
          snapshotHash: args.snapshotHash,
          timestamp: new Date().toISOString(),
        });
        result.tampering = check;
      }
      return JSON.stringify(result, null, 2);
    }

    // ── Anomaly Detection ────────────────────────────────────────────────

    case "anomaly_check": {
      const result = gov.ewma.update(args.amount);
      return JSON.stringify(result, null, 2);
    }

    case "charter_validate": {
      const charter = validateCharter(args.charter);
      return JSON.stringify({ valid: true, charter }, null, 2);
    }

    case "policy_lint": {
      return JSON.stringify(lintPolicy(args.policy as Policy), null, 2);
    }

    case "policy_set": {
      // Separation of duties (review G2): the governed agent must not be able to
      // rewrite its own policy, so every change -- loosening or tightening -- needs
      // the approver credential (same gate as charge_approve).
      requireApprover(args);
      const policy = snapshotPolicy(args.policy
        ? args.policy
        : buildRiskPolicy({
            approvalThresholdUsd: args.approvalThresholdUsd,
            hardCapUsd: args.hardCapUsd,
            blockTargets: args.blockTargets,
          }));
      const report = lintOrThrow(policy);
      const compiled = compilePolicy(policy);
      // The chain carries the full policy: it is what is restored on restart.
      // Recorded first; if the write fails the active policy is unchanged.
      gov.emit("policy.set", {
        policy_id: policy.id,
        version: policy.version,
        rule_count: policy.rules.length,
        policy: policy as unknown as Record<string, unknown>,
        authorized_by: process.env.MNEMOPAY_APPROVER_TOKEN ? "approver_token" : "self_approval_env",
      });
      gov.policy = compiled;
      gov.policyError = null;
      return JSON.stringify({ active: true, policy, lint: report }, null, 2);
    }

    case "policy_evaluate": {
      gov.sync(); // evaluate against the latest policy, including one set by another process
      if (gov.policyError) throw new Error(`Policy unavailable (fail closed): ${gov.policyError}`);
      const action = policyActionFromArgs(args);
      const risk = classifyRisk(action);
      // A dry run: reads the rate limits but does not use them up (only real attempts count).
      const verdict = evaluateAction(gov.policy, action, { rate_counter: peekCounter(gov.rateCounter) });
      gov.ledger.auditChain().emit("policy.evaluated", { action, risk, verdict });
      return JSON.stringify({ action, risk, verdict, policy: gov.policy.policy.id }, null, 2);
    }

    case "risk_classify": {
      const action = policyActionFromArgs(args);
      return JSON.stringify({ action, risk: classifyRisk(action) }, null, 2);
    }

    case "action_begin": {
      const risk = args.risk ?? classifyRisk({
        kind: "tool_call",
        target: args.intent,
        args_text: args.plan,
      }).level;
      const record = gov.ledger.begin({
        agent_id: args.agentId || process.env.MNEMOPAY_AGENT_ID || "mcp-agent",
        intent: args.intent,
        plan: args.plan,
        risk,
      });
      return JSON.stringify(record, null, 2);
    }

    case "action_update": {
      const record = gov.ledger.update(args.actionId, {
        tools_used: args.toolsUsed,
        memories_used: args.memoriesUsed,
        files_accessed: args.filesAccessed,
        sites_visited: args.sitesVisited,
        cost_usd: args.costUsd,
        plan: args.plan,
        rollback: args.rollback,
      });
      if (args.executing) gov.ledger.markExecuting(args.actionId);
      return JSON.stringify(gov.ledger.get(record.id), null, 2);
    }

    case "action_end": {
      const record =
        args.status === "completed" ? gov.ledger.complete(args.actionId, args.result) :
        args.status === "failed" ? gov.ledger.fail(args.actionId, args.error || "Action failed") :
        args.status === "blocked" ? gov.ledger.block(args.actionId, args.error || "Action blocked") :
        gov.ledger.rollBack(args.actionId, args.result);
      return JSON.stringify(record, null, 2);
    }

    case "action_list": {
      return JSON.stringify(gov.ledger.list(args.agentId), null, 2);
    }

    case "audit_bundle_export": {
      return JSON.stringify(gov.ledger.auditChain().toBundle(args.meta || {}), null, 2);
    }

    case "audit_bundle_verify": {
      // Pin the signer: by default this tenant's own export key (so a re-signed or
      // signature-stripped bundle fails); an explicit trustedSigners list overrides.
      // With no durable store (in-memory mode) there is no key to pin.
      const pinned = Array.isArray(args.trustedSigners)
        ? (args.trustedSigners as unknown[]).filter((x): x is string => typeof x === "string")
        : gov.store ? [gov.store.signerDid] : undefined;
      return JSON.stringify(verifyBundle(args.bundle as ChainBundle, pinned ? { trustedSigners: pinned } : {}), null, 2);
    }

    case "identity_create": {
      gov.identity.createIdentity(args.agentId, args.ownerId, args.ownerEmail, {
        displayName: args.displayName,
        capabilities: args.capabilities,
        ownerType: args.ownerType,
        ownerCountry: args.ownerCountry,
      });
      const identity = gov.identity.getIdentity(args.agentId);
      gov.ledger.auditChain().emit("identity.created", { agent_id: args.agentId, owner_id: args.ownerId });
      return JSON.stringify(identity, null, 2);
    }

    case "identity_get": {
      const identity = gov.identity.getIdentity(args.agentId);
      if (!identity) throw new Error(`Unknown agent: ${args.agentId}`);
      return JSON.stringify({ identity, activeTokenCount: gov.identity.listActiveTokens(args.agentId).length }, null, 2);
    }

    case "capability_issue": {
      const token = gov.identity.issueToken(args.agentId, args.permissions as Permission[], {
        maxAmount: args.maxAmount,
        maxTotalSpend: args.maxTotalSpend,
        allowedCounterparties: args.allowedCounterparties,
        allowedCategories: args.allowedCategories,
        expiresInMinutes: args.expiresInMinutes,
        issuedBy: args.issuedBy,
      });
      gov.ledger.auditChain().emit("capability.issued", {
        token_id: token.id, agent_id: token.agentId, permissions: token.permissions, expires_at: token.expiresAt,
      });
      return JSON.stringify(token, null, 2);
    }

    case "capability_validate": {
      return JSON.stringify(gov.identity.validateToken(
        args.tokenId, args.action as Permission, args.amount, args.counterpartyId,
      ), null, 2);
    }

    case "capability_list": {
      return JSON.stringify(gov.identity.listActiveTokens(args.agentId), null, 2);
    }

    case "capability_revoke": {
      gov.identity.revokeToken(args.tokenId);
      gov.ledger.auditChain().emit("capability.revoked", { token_id: args.tokenId });
      return JSON.stringify({ revoked: true, tokenId: args.tokenId }, null, 2);
    }

    case "identity_killswitch": {
      const revoked = gov.identity.revokeAllTokens(args.agentId);
      gov.ledger.auditChain().emit("identity.killswitch", {
        agent_id: args.agentId, reason: args.reason, revoked_tokens: revoked,
      });
      return JSON.stringify({ agentId: args.agentId, revokedTokens: revoked, status: "halted", reason: args.reason }, null, 2);
    }

    case "skill_policy_preview": {
      const skill = declarativeSkill({
        skillId: args.skillId, purpose: `Preview policy for ${args.skillId}`, permissions: args.permissions, actions: [],
      });
      return JSON.stringify(policyForSkill(skill).policy, null, 2);
    }

    case "skill_run_plan": {
      const skill = declarativeSkill(args);
      const result = await runSkill(skill, { actions: args.actions }, {
        agent_id: args.agentId || process.env.MNEMOPAY_AGENT_ID || "mcp-agent",
        ledger: gov.ledger,
      });
      return JSON.stringify({
        ok: result.ok, output: result.output, error: result.error, action_id: result.action_id,
        pending_approval_id: result.pending_approval_id, action: result.ledger.get(result.action_id),
      }, null, 2);
    }

    case "spatial_evidence_verify": {
      const verification = verifySpatialEvidence(args.evidence);
      const fingerprint = verification.ok
        ? fingerprintSpatialEvidence(args.evidence as SpatialEvidence)
        : undefined;
      return JSON.stringify({ verification, fingerprint }, null, 2);
    }

    case "spatial_evidence_attach": {
      const result = attachSpatialEvidence(gov.spatialAudit, args.evidence as SpatialEvidence);
      gov.ledger.auditChain().emit("spatial.evidence.attached", {
        kind: args.evidence.kind,
        fingerprint: result.fingerprint,
      });
      return JSON.stringify({
        attached: true,
        fingerprint: result.fingerprint,
        auditDigest: gov.spatialAudit.finalize(),
        eventCount: gov.spatialAudit.getEvents().length,
      }, null, 2);
    }

    case "spatial_audit_export": {
      return JSON.stringify({
        verified: gov.spatialAudit.verify(),
        auditDigest: gov.spatialAudit.finalize(),
        ...gov.spatialAudit.toJSON(),
      }, null, 2);
    }

    case "agent_os_job_create": {
      const response = await agentOsRequest("POST", "/jobs", {
        type: args.type,
        agent_id: args.agentId,
        payload: args.payload,
        max_attempts: args.maxAttempts ?? 3,
      });
      gov.ledger.auditChain().emit("agent_os.job.created", {
        type: args.type,
        agent_id: args.agentId,
      });
      return JSON.stringify(response, null, 2);
    }

    case "agent_os_jobs":
      return JSON.stringify(await agentOsRequest("GET", "/jobs"), null, 2);

    case "agent_os_job_retry": {
      const response = await agentOsRequest("POST", `/jobs/${encodeURIComponent(args.jobId)}/retry`);
      gov.ledger.auditChain().emit("agent_os.job.retried", { job_id: args.jobId });
      return JSON.stringify(response, null, 2);
    }

    case "agent_os_job_cancel": {
      const response = await agentOsRequest("POST", `/jobs/${encodeURIComponent(args.jobId)}/cancel`);
      gov.ledger.auditChain().emit("agent_os.job.cancelled", { job_id: args.jobId });
      return JSON.stringify(response, null, 2);
    }

    case "agent_os_alerts":
      return JSON.stringify(await agentOsRequest("GET", "/alerts"), null, 2);

    case "agent_os_usage":
      return JSON.stringify(await agentOsRequest("GET", "/usage"), null, 2);

    case "agent_os_audit_export":
      return JSON.stringify(await agentOsRequest("GET", "/audit-export"), null, 2);

    case "organization_get":
      return JSON.stringify(await agentOsRequest("GET", ""), null, 2);
    case "organization_members":
      return JSON.stringify(await agentOsRequest("GET", "/members"), null, 2);
    case "organization_member_add":
      return JSON.stringify(await agentOsRequest("POST", "/members", { identity: args.identity, role: args.role }), null, 2);
    case "organization_member_update":
      return JSON.stringify(await agentOsRequest("PATCH", `/members/${encodeURIComponent(args.identity)}`, { role: args.role }), null, 2);
    case "organization_member_remove":
      return JSON.stringify(await agentOsRequest("DELETE", `/members/${encodeURIComponent(args.identity)}`), null, 2);
    case "organization_invitations":
      return JSON.stringify(await agentOsRequest("GET", "/invitations"), null, 2);
    case "organization_invite":
      return JSON.stringify(await agentOsRequest("POST", "/invitations", {
        email: args.email, role: args.role, expires_in_hours: args.expiresInHours ?? 168,
      }), null, 2);
    case "organization_invite_revoke":
      return JSON.stringify(await agentOsRequest("DELETE", `/invitations/${encodeURIComponent(args.invitationId)}`), null, 2);
    case "organization_policies":
      return JSON.stringify(await agentOsRequest("GET", "/policies"), null, 2);
    case "organization_policy_create":
      return JSON.stringify(await agentOsRequest("POST", "/policies", {
        name: args.name, rules: args.rules, active: args.active ?? true,
      }), null, 2);
    case "organization_policy_update":
      return JSON.stringify(await agentOsRequest("PATCH", `/policies/${encodeURIComponent(args.policyId)}`, compactObject({
        name: args.name, rules: args.rules, active: args.active,
      })), null, 2);
    case "organization_policy_delete":
      return JSON.stringify(await agentOsRequest("DELETE", `/policies/${encodeURIComponent(args.policyId)}`), null, 2);
    case "organization_agents":
      return JSON.stringify(await agentOsRequest("GET", "/agents"), null, 2);
    case "organization_agent_create":
      return JSON.stringify(await agentOsRequest("POST", "/agents", compactObject({
        agent_id: args.agentId, name: args.name, monthly_budget_usd: args.monthlyBudgetUsd ?? 100, policy_id: args.policyId,
      })), null, 2);
    case "organization_agent_update":
      return JSON.stringify(await agentOsRequest("PATCH", `/agents/${encodeURIComponent(args.id)}`, compactObject({
        name: args.name, status: args.status, monthly_budget_usd: args.monthlyBudgetUsd, policy_id: args.policyId,
      })), null, 2);
    case "organization_agent_delete":
      return JSON.stringify(await agentOsRequest("DELETE", `/agents/${encodeURIComponent(args.id)}`), null, 2);
    case "organization_limits_update":
      return JSON.stringify(await operatorPlatformRequest("PATCH", "/operator-limits", compactObject({
        agent_limit: args.agentLimit, monthly_job_limit: args.monthlyJobLimit,
        monthly_browser_budget_usd: args.monthlyBrowserBudgetUsd,
      })), null, 2);

    case "operator_processes":
      return JSON.stringify(await operatorRequest("GET", "/processes"), null, 2);
    case "operator_process_get":
      return JSON.stringify(await operatorRequest("GET", `/processes/${encodeURIComponent(args.processId)}`), null, 2);
    case "operator_process_pause":
      return JSON.stringify(await operatorRequest("POST", `/processes/${encodeURIComponent(args.processId)}/pause`), null, 2);
    case "operator_process_resume":
      return JSON.stringify(await operatorRequest("POST", `/processes/${encodeURIComponent(args.processId)}/resume`), null, 2);
    case "operator_process_estop": {
      const result = await operatorRequest("POST", `/processes/${encodeURIComponent(args.processId)}/estop`);
      gov.ledger.auditChain().emit("operator.process.estop", { process_id: args.processId });
      return JSON.stringify(result, null, 2);
    }
    case "operator_approvals":
      return JSON.stringify(await operatorRequest("GET", "/approvals"), null, 2);
    case "operator_approval_decide": {
      // Deciding an approval is a human act: same credential as charge_approve (audit S2).
      requireApprover(args);
      const result = await operatorRequest("POST", `/approvals/${encodeURIComponent(args.approvalId)}/decision`, compactObject({
        decision: args.decision, decided_by: args.decidedBy, notes: args.notes,
      }));
      gov.ledger.auditChain().emit("operator.approval.decided", {
        approval_id: args.approvalId, decision: args.decision, decided_by: args.decidedBy,
      });
      return JSON.stringify(result, null, 2);
    }
    case "operator_activity": {
      const query = new URLSearchParams(compactObject({
        limit: args.limit?.toString(), process_id: args.processId,
      }) as Record<string, string>).toString();
      return JSON.stringify(await operatorRequest("GET", `/activity${query ? `?${query}` : ""}`), null, 2);
    }

    // ── Payouts (Paystack) ──────────────────────────────────────────────

    case "payout_create": {
      const rail = (agent as any).paymentRail;
      if (!rail || rail.name !== "paystack") throw new Error("payout_create requires Paystack rail. Set MNEMOPAY_PAYMENT_RAIL=paystack");
      const payoutAmount = requirePositiveAmount(args.amount);
      // Policy amounts are USD; payouts are in the rail currency (NGN). Without a
      // configured rate the USD value is unknown, so the payout needs approval.
      const fx = Number(process.env.MNEMOPAY_PAYOUT_FX_USD);
      const usd = Number.isFinite(fx) && fx > 0 ? payoutAmount * fx : undefined;
      const parked = governSideEffect(gov, me, {
        tool: "payout_create",
        action: {
          kind: "payment",
          target: "payout_create",
          ...(usd !== undefined ? { estimated_usd: usd } : {}),
          args_text: `${String(args.bankCode ?? "")} ${String(args.accountName ?? "")} ${String(args.reason ?? "")}`.trim(),
        },
        amountUnknown: usd === undefined,
        queue: {
          tool: "payout_create",
          amount: usd ?? 0,
          reason: `payout of ${payoutAmount} (rail currency) to ${String(args.accountName ?? "")}: ${String(args.reason ?? "")}`,
          toolArgs: parkableArgs(args, ["accountName", "accountNumber", "bankCode", "amount", "reason"]),
        },
      }, ctx);
      if (parked) return parked;
      let recipient;
      let transfer;
      try {
        recipient = await rail.createTransferRecipient(
          args.accountName,
          args.accountNumber,
          args.bankCode,
        );
        transfer = await rail.initiateTransfer(
          recipient.recipientCode,
          args.amount,
          args.reason,
          (agent as any).agentId,
        );
      } catch (err: any) {
        fireWebhook("transfer.failed", {
          amount: args.amount,
          reason: args.reason,
          accountName: args.accountName,
          accountNumber: args.accountNumber,
          bankCode: args.bankCode,
          recipientCode: recipient?.recipientCode,
          stage: recipient ? "initiate_transfer" : "create_recipient",
          error: err?.message || String(err),
          errorCode: err?.code,
          rail: "paystack",
          agentId: (agent as any).agentId,
        });
        recordOutcome(gov, "tool.failed", { tool: "payout_create", stage: recipient ? "initiate_transfer" : "create_recipient", error: err?.message || String(err) });
        throw err;
      }
      recordOutcome(gov, "tool.executed", { tool: "payout_create", transfer_code: transfer.externalId, amount: transfer.amount, transfer_status: transfer.transferStatus });
      fireWebhook("transfer.success", {
        transferCode: transfer.externalId,
        reference: transfer.reference,
        amount: transfer.amount,
        recipientCode: recipient.recipientCode,
        recipientName: recipient.name,
        transferStatus: transfer.transferStatus,
        agentId: (agent as any).agentId,
      });
      return JSON.stringify({
        status: "initiated",
        transferCode: transfer.externalId,
        reference: transfer.reference,
        amount: transfer.amount,
        recipientCode: recipient.recipientCode,
        recipientName: recipient.name,
        transferStatus: transfer.transferStatus,
      }, null, 2);
    }

    case "payout_status": {
      const rail = (agent as any).paymentRail;
      if (!rail || rail.name !== "paystack") throw new Error("payout_status requires Paystack rail");
      const response = await rail.request("GET", `/transfer/verify/${encodeURIComponent(args.transferCode)}`);
      return JSON.stringify({
        transferCode: args.transferCode,
        status: response.data?.status ?? "unknown",
        amount: response.data?.amount ? response.data.amount / 100 : null,
        recipient: response.data?.recipient?.details?.account_name,
        createdAt: response.data?.createdAt,
        updatedAt: response.data?.updatedAt,
      }, null, 2);
    }

    // ── Webhooks ────────────────────────────────────────────────────────

    case "webhook_register": {
      const webhookUrl = String(args.url || "");
      const allowLocal = process.env.MNEMOPAY_WEBHOOK_ALLOW_LOCAL === "1";
      try {
        const parsed = new URL(webhookUrl);
        if (parsed.protocol !== "https:" && !(allowLocal && parsed.protocol === "http:")) {
          throw new Error("Webhook URL must use HTTPS");
        }
        if (parsed.username || parsed.password) {
          throw new Error("Webhook URL must not contain credentials");
        }
        if (!allowLocal && isBlockedWebhookHost(parsed.hostname)) {
          throw new Error("Webhook URL must not point to private/local addresses");
        }
      } catch (e: any) {
        return JSON.stringify({ error: e.message || "Invalid webhook URL" });
      }
      const events = Array.isArray(args.events) ? args.events : [];
      const sub = webhookStore().register(webhookUrl, events, me);
      return JSON.stringify({
        webhookId: sub.id,
        url: sub.url,
        events: sub.events,
        signingSecret: sub.secret,
        status: "registered",
        message: "Store the signing secret — it will not be shown again. Verify the X-MnemoPay-Signature header (HMAC-SHA256, format `t=<ts>,v1=<hex>`).",
      });
    }

    case "webhook_list": {
      // Only this tenant's subscriptions (signing secrets are never listed).
      const hooks = webhookStore().list(me).map(w => ({
        webhookId: w.id,
        url: w.url,
        events: w.events,
        createdAt: new Date(w.createdAt).toISOString(),
      }));
      if (hooks.length === 0) return "No webhooks registered.";
      return JSON.stringify(hooks, null, 2);
    }

    case "shop_checkout": {
      // A real card checkout on an arbitrary URL: the total is unknown until the
      // merchant computes it, so it always needs approval (a deny still refuses).
      const parked = governSideEffect(gov, me, {
        tool: "shop_checkout",
        action: { kind: "payment", target: "shop_checkout", args_text: String(args.productUrl ?? "") },
        amountUnknown: true,
        queue: {
          tool: "shop_checkout",
          amount: 0,
          reason: `browser checkout: ${String(args.productUrl ?? "")}`,
          toolArgs: parkableArgs(args, ["productUrl", "headless", "screenshotDir"]),
        },
      }, ctx);
      if (parked) return parked;
      const { CheckoutExecutor } = await import("../commerce/checkout/index.js");
      const { loadProfileFromEnv } = await import("../commerce/checkout/profile.js");
      const profile = loadProfileFromEnv();
      if (!profile) {
        throw new Error(
          "Buyer profile not configured. Set MNEMOPAY_BUYER_NAME, MNEMOPAY_BUYER_EMAIL, " +
          "MNEMOPAY_BUYER_ADDRESS_LINE1, MNEMOPAY_BUYER_ADDRESS_CITY, MNEMOPAY_BUYER_ADDRESS_STATE, " +
          "MNEMOPAY_BUYER_ADDRESS_ZIP, MNEMOPAY_BUYER_ADDRESS_COUNTRY env vars."
        );
      }
      const executor = new CheckoutExecutor({
        profile,
        headless: args.headless ?? true,
        screenshotDir: args.screenshotDir,
      });
      let result;
      try {
        result = await executor.checkout(args.productUrl);
      } catch (err: any) {
        recordOutcome(gov, "tool.failed", { tool: "shop_checkout", error: err?.message || String(err) });
        throw err;
      }
      recordOutcome(gov, "tool.executed", { tool: "shop_checkout", success: result.success, order_id: result.orderId, total_charged: result.totalCharged });
      return JSON.stringify({
        success: result.success,
        orderId: result.orderId,
        totalCharged: result.totalCharged,
        confirmationUrl: result.confirmationUrl,
        steps: result.steps,
        elapsedMs: result.elapsedMs,
        failureReason: result.failureReason,
        screenshots: result.screenshots,
      }, null, 2);
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ── Per-tenant governance state ──────────────────────────────────────────────
// One bundle per acting agent id (audit S1: these were process-global, so one
// tenant could mint/revoke another's capability tokens, rewrite the shared
// policy, read the shared audit chain). Members are created on first use.

//
// Durability (review G3): when a governance root is configured (startServer does
// this; see resolveGovernanceRoot), each tenant's audit chain is a verified,
// append-only store on disk and the active policy is the last `policy.set` on
// that chain, so both survive restarts. With no root (library use of
// executeTool, tests, the Smithery sandbox) governance stays in-memory.

let _governanceRoot: string | null = null;

/** Where per-tenant governance stores live; null = in-memory (no persistence). */
export function configureGovernancePersistence(root: string | null): void {
  _governanceRoot = root;
}

/**
 * Governance root for startServer: MNEMOPAY_GOVERNANCE_DIR, else
 * `<persist dir>/governance`. MNEMOPAY_GOVERNANCE_PERSIST=0 opts out (in-memory,
 * the pre-1.20 behaviour) and is logged, since evidence then dies with the process.
 */
export function resolveGovernanceRoot(env: NodeJS.ProcessEnv, persistDir?: string): string | null {
  if (env.MNEMOPAY_GOVERNANCE_PERSIST === "0" || env.MNEMOPAY_GOVERNANCE_PERSIST === "false") return null;
  if (env.MNEMOPAY_GOVERNANCE_DIR) return env.MNEMOPAY_GOVERNANCE_DIR;
  const base = persistDir || env.MNEMOPAY_PERSIST_DIR || require("path").join(require("os").homedir(), ".mnemopay", "data");
  return require("path").join(base, "governance");
}

/** Validate + snapshot a policy (JSON round trip, so later caller mutation cannot change it). */
function snapshotPolicy(input: unknown): Policy {
  const p = input as Policy;
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("Invalid policy: expected an object");
  if (typeof p.id !== "string" || !p.id) throw new Error("Invalid policy: id must be a non-empty string");
  if (typeof p.version !== "number" || !Number.isFinite(p.version)) throw new Error("Invalid policy: version must be a number");
  if (!Array.isArray(p.rules) || p.rules.some((r) => !r || typeof r !== "object" || Array.isArray(r))) {
    throw new Error("Invalid policy: rules must be an array of rule objects");
  }
  return JSON.parse(JSON.stringify(p)) as Policy;
}

function lintOrThrow(policy: Policy): ReturnType<typeof lintPolicy> {
  const report = lintPolicy(policy);
  if (!report.ok) {
    const errors = report.issues.filter(i => i.severity === "error").map(i => i.message);
    throw new Error(`Policy failed lint: ${errors.join("; ")}`);
  }
  return report;
}

class TenantGovernance {
  private _ledger?: ActionLedger;
  private _identity?: IdentityRegistry;
  private _rate?: InMemoryRateCounter;
  private _spatial?: MerkleAudit;
  private _tree?: MerkleTree;
  private _ewma?: EWMADetector;
  private _lastPrune = Date.now();
  /** Durable store, or null when governance is in-memory. */
  readonly store: GovernanceStore | null = null;
  /** The persisted store could not be loaded: governance tools and side-effect tools refuse. */
  readonly loadError: string | null = null;
  readonly loadErrorCode: GovernanceStoreError["code"] | null = null;
  /** The persisted policy could not be restored: side-effect tools refuse until policy_set. */
  policyError: string | null = null;
  /** A side effect ran but its outcome could not be recorded: further side effects refuse. */
  postExecFailure: string | null = null;
  policy: CompiledPolicy = compilePolicy(buildRiskPolicy());

  constructor(tenantId: string, root: string | null) {
    if (!root) return;
    try {
      this.store = new GovernanceStore(root, tenantId);
    } catch (err: any) {
      this.loadError = err?.message || String(err);
      this.loadErrorCode = err instanceof GovernanceStoreError ? err.code : "io";
      return;
    }
    this.adoptPolicyFromChain();
    // A policy set by another process sharing this store (e.g. the approver's
    // server) applies here as soon as we sync.
    this.store.onExternalEvents((events) => {
      if (events.some((e) => e.kind === "policy.set" || e.kind === "audit.recovered")) this.adoptPolicyFromChain();
    });
  }

  /**
   * The active policy is the last `policy.set` on the chain -- unless an
   * `audit.recovered` event that re-acknowledged or lost events comes after it.
   * Such a recovery means events were appended without acknowledgement or cut
   * from the tail (a crash, or someone editing the files), so a policy.set in
   * or before that gap is not trusted either way: neither a forged appended one
   * nor an older, looser one exposed by deleting a newer one. Side-effect tools
   * then refuse until an approver sets the policy again (fail closed).
   */
  private adoptPolicyFromChain(): void {
    const events = this.store!.chain.events();
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!;
      if (e.kind === "policy.set") { this.adoptPolicy(e.payload); return; }
      if (e.kind === "audit.recovered") {
        const p = e.payload as { unacknowledged_events?: number; missing_events?: number };
        if ((p.unacknowledged_events ?? 0) > 0 || (p.missing_events ?? 0) > 0) {
          this.policyError =
            `the audit chain tail was recovered (${p.unacknowledged_events ?? 0} unacknowledged, ${p.missing_events ?? 0} missing events), ` +
            "so the policy on the chain is not trusted until an approver sets it again with policy_set";
          return;
        }
      }
    }
    // No policy.set at all: the built-in default applies.
  }

  private adoptPolicy(payload: Record<string, unknown> | null): void {
    if (!payload) return;
    try {
      const policy = snapshotPolicy(payload.policy);
      lintOrThrow(policy);
      this.policy = compilePolicy(policy);
      this.policyError = null;
    } catch (err: any) {
      this.policyError = `the persisted policy could not be restored (${err?.message || err})`;
    }
  }

  /** Pick up events (and policy changes) other processes wrote. Throws -> callers fail closed. */
  sync(): void {
    if (this.loadError) throw new Error(`Governance unavailable (fail closed): ${this.loadError}`);
    this.store?.refresh();
  }

  /** Why side-effect tools must refuse for this tenant, or null when governance is healthy. */
  get unavailable(): string | null {
    return this.loadError ?? this.store?.unavailableReason ?? this.postExecFailure ?? null;
  }

  get ledger(): ActionLedger {
    if (this.loadError) throw new Error(`Governance unavailable (fail closed): ${this.loadError}`);
    return (this._ledger ??= new ActionLedger(this.store ? storeBackedChain(this.store) : undefined));
  }

  /** Append to this tenant's audit chain (durable when persisted; throws on failure). */
  emit(kind: string, payload: Record<string, unknown>): void {
    this.ledger.auditChain().emit(kind, payload);
  }

  get identity(): IdentityRegistry { return (this._identity ??= new IdentityRegistry()); }
  get rateCounter(): InMemoryRateCounter {
    const counter = (this._rate ??= new InMemoryRateCounter());
    // Bound memory in long-lived servers: drop timestamps older than the longest window.
    const now = Date.now();
    if (now - this._lastPrune > 60_000) {
      this._lastPrune = now;
      counter.prune(now - 3_600_000);
    }
    return counter;
  }
  get spatialAudit(): MerkleAudit { return (this._spatial ??= new MerkleAudit()); }
  get merkleTree(): MerkleTree { return (this._tree ??= new MerkleTree()); }
  get ewma(): EWMADetector { return (this._ewma ??= new EWMADetector(0.15, 2.5, 3.5, 10)); }

  close(): void {
    this.store?.close();
  }
}

const _tenantGovernance = new Map<string, TenantGovernance>();

function tenantGovernance(agent: Agent): TenantGovernance {
  const id = tenantIdOf(agent);
  let g = _tenantGovernance.get(id);
  // A store locked by another live process may be free on a later call; retry those.
  if (g && g.loadErrorCode === "locked") {
    _tenantGovernance.delete(id);
    g = undefined;
  }
  if (!g) {
    g = new TenantGovernance(id, _governanceRoot);
    _tenantGovernance.set(id, g);
  }
  return g;
}

/** Test-only: the governance state executeTool uses for this agent's tenant. */
export function _governanceForTests(agent: Agent): TenantGovernance {
  return tenantGovernance(agent);
}

/** Test-only: the commerce engine shop_* tools use for this agent's tenant. */
export function _commerceEngineForTests(agent: Agent): Promise<any> {
  return getCommerceEngine(agent);
}

/** Test-only: drop all per-tenant governance state (closes stores, like a restart). */
export function _resetTenantGovernanceForTests(): void {
  for (const g of _tenantGovernance.values()) g.close();
  _tenantGovernance.clear();
  _commerceEngines.clear();
}

// ── Policy enforcement on side-effect tools (review G1) ──────────────────────
//
// Every tool that moves money or commits a purchase is evaluated against the
// tenant's active policy at the tool boundary, before anything executes:
//   denied          -> refused (error), recorded as `policy.enforced` outcome "denied"
//   needs_approval  -> parked in the existing charge_request approval queue, recorded
//                      as "queued"; the approver releases it with charge_approve
//   allowed         -> recorded as "allowed", then executed; the result is recorded
//                      as `tool.executed` / `tool.failed`
// Fail closed: if governance is unavailable, the policy could not be restored, the
// evaluation throws, or the decision cannot be written to the audit chain, the
// side effect does not run.

/** Internal call context: set when charge_approve releases a parked call. */
interface RunContext {
  approvedRequestId?: string;
  /** Runs once the policy re-check passes, before execution (removes the queue entry). */
  onApproved?: () => void;
  /** USD amount the approver approved; a re-evaluated amount above it is refused. */
  approvedMaxUsd?: number;
}

/**
 * A view of a rate counter that reads but never records. Used for dry runs
 * (policy_evaluate), which must not use up the caller's rate budget.
 */
const NO_RATE_LIMITS = {
  observe() { /* not an attempt */ },
  countWithin: () => 0,
  prune() { /* no-op */ },
} as unknown as InMemoryRateCounter;

function peekCounter(counter: InMemoryRateCounter): InMemoryRateCounter {
  return {
    observe() { /* not an attempt */ },
    countWithin: (key: string, windowMs: number, atMs: number) => counter.countWithin(key, windowMs, atMs),
    prune() { /* no-op */ },
  } as unknown as InMemoryRateCounter;
}

interface GovernedCall {
  tool: string;
  action: PolicyAction;
  /** How to park the call if it needs approval. Omitted -> needs_approval is refused. */
  queue?: {
    tool: string;
    amount: number;
    reason: string;
    toolArgs?: Record<string, unknown>;
    context?: any;
    payOptions?: any;
  };
  /** The spend is not known up front: an `allowed` verdict still needs approval. */
  amountUnknown?: boolean;
  /** Queue even when allowed (charge_request): only a deny refuses. */
  alwaysQueue?: boolean;
}

/** Tools that charge_approve may release from the queue besides a plain charge. */
const PARKABLE_TOOLS = new Set(["shop_buy", "shop_checkout", "payout_create"]);

function verdictSummary(v: PolicyVerdict): Record<string, unknown> {
  if ("needs_approval" in v) return { needs_approval: true, reason: v.reason, matched_rule: v.matched_rule };
  if (v.allowed) return { allowed: true, matched_rules: v.matched_rules };
  return { allowed: false, reason: v.reason, matched_rule: v.matched_rule };
}

/**
 * Enforce the policy for one side-effect call. Returns null when the caller
 * should go ahead and execute; returns a JSON response when the call was
 * parked for approval; throws when the call is refused.
 */
function governSideEffect(gov: TenantGovernance, me: string, call: GovernedCall, ctx: RunContext): string | null {
  const unavailable = gov.unavailable;
  if (unavailable) {
    throw new Error(`Governance unavailable (fail closed): ${unavailable}. ${call.tool} was not executed`);
  }
  try {
    gov.sync(); // the policy may have been changed by another process on this store
  } catch (err: any) {
    throw new Error(`Governance unavailable (fail closed): ${err?.message || err}. ${call.tool} was not executed`);
  }
  if (gov.policyError) {
    throw new Error(`Policy unavailable (fail closed): ${gov.policyError}. ${call.tool} was not executed; an approver can policy_set a new policy`);
  }
  let verdict: PolicyVerdict;
  try {
    // Approval re-checks skip rate limits: the agent's attempt was rate-checked
    // (and counted) when it was made; the approver releasing it is not a new attempt.
    const counter = ctx.approvedRequestId ? NO_RATE_LIMITS : gov.rateCounter;
    verdict = evaluateAction(gov.policy, call.action, { rate_counter: counter });
  } catch (err: any) {
    const message = err?.message || String(err);
    try { gov.emit("policy.enforced", { tool: call.tool, action: call.action, outcome: "error", error: message }); } catch { /* refusing anyway */ }
    throw new Error(`Policy evaluation failed, so ${call.tool} was refused (fail closed): ${message}`);
  }
  const policyId = gov.policy?.policy?.id ?? "unknown";
  const base = { tool: call.tool, action: call.action, policy: policyId, verdict: verdictSummary(verdict) };

  if (!("needs_approval" in verdict) && verdict.allowed === false) {
    gov.emit("policy.enforced", { ...base, outcome: "denied", ...(ctx.approvedRequestId ? { request_id: ctx.approvedRequestId } : {}) });
    throw new Error(`Blocked by policy ${policyId}: ${verdict.reason} (rule ${verdict.matched_rule}); ${call.tool} was not executed`);
  }

  // An approval covers the amount the approver saw. If the re-evaluated amount
  // grew (e.g. a product's price rose after the request was queued), refuse and
  // leave the request pending for the approver to reject.
  const est = call.action.estimated_usd;
  if (ctx.approvedRequestId && ctx.approvedMaxUsd !== undefined && typeof est === "number" && est > ctx.approvedMaxUsd + 0.005) {
    gov.emit("policy.enforced", { ...base, outcome: "denied", request_id: ctx.approvedRequestId, note: "amount_exceeds_approval", approved_usd: ctx.approvedMaxUsd });
    throw new Error(
      `${call.tool} now costs ${est.toFixed(2)} USD, which exceeds the approved ${ctx.approvedMaxUsd.toFixed(2)} USD; ` +
      "it was not executed (reject this request and ask for a new approval)",
    );
  }

  const needsApproval = "needs_approval" in verdict || !!call.amountUnknown || !!call.alwaysQueue;
  if (ctx.approvedRequestId) {
    ctx.onApproved?.();
    gov.emit("policy.enforced", { ...base, outcome: "approved", request_id: ctx.approvedRequestId });
    return null;
  }
  if (!needsApproval) {
    gov.emit("policy.enforced", { ...base, outcome: "allowed" });
    return null;
  }
  if (!call.queue) {
    gov.emit("policy.enforced", { ...base, outcome: "denied", note: "needs approval but this tool has no approval path" });
    throw new Error(`Policy ${policyId} requires approval for ${call.tool}, which has no approval path; it was not executed`);
  }

  const requestId = `cr_${Date.now()}_${require("crypto").randomBytes(4).toString("hex")}`;
  const why = "needs_approval" in verdict
    ? { matched_rule: verdict.matched_rule, reason: verdict.reason }
    : call.alwaysQueue
      ? { matched_rule: null, reason: "explicit_request" }
      : { matched_rule: null, reason: "amount_unknown" };
  // Record first: if the decision cannot be written, nothing is queued.
  gov.emit("policy.enforced", { ...base, outcome: "queued", request_id: requestId, ...why });
  approvalQueue().addCharge({
    id: requestId,
    amount: call.queue.amount,
    reason: call.queue.reason,
    context: call.queue.context,
    payOptions: call.queue.payOptions,
    createdAt: Date.now(),
    tenantId: me,
    tool: call.queue.tool,
    ...(call.queue.toolArgs ? { toolArgs: call.queue.toolArgs } : {}),
  });
  return JSON.stringify({
    status: "pending_approval",
    requestId,
    tool: call.queue.tool,
    amount: call.queue.amount,
    reason: call.queue.reason,
    policy: { id: policyId, ...why },
    message: `${call.queue.tool} queued for approval (nothing executed). A human approver must call charge_approve("${requestId}") with the approver token.`,
    expiresIn: "10 minutes",
  });
}

/** Record a side effect's outcome. Never throws: the effect already happened. */
function recordOutcome(gov: TenantGovernance, kind: "tool.executed" | "tool.failed", payload: Record<string, unknown>): void {
  try {
    gov.emit(kind, payload);
  } catch (err: any) {
    gov.postExecFailure = `could not record ${kind} for ${String(payload.tool)}: ${err?.message || err}`;
    console.error(`[mnemopay-mcp] ${gov.postExecFailure}; further side-effect tools will refuse until restart`);
  }
}

/** Queued requests expire after 10 minutes (the sweep also drops them every minute). */
const APPROVAL_TTL_MS = 600_000;
function isExpired(entry: { createdAt: number }): boolean {
  return Date.now() - entry.createdAt > APPROVAL_TTL_MS;
}

/** What the approver needs to see to judge a parked call (shown by shop_pending_approvals). */
function approvalDetails(entry: { tool?: string; toolArgs?: Record<string, unknown> }): Record<string, unknown> | undefined {
  const a = entry.toolArgs ?? {};
  switch (entry.tool) {
    case "payout_create":
      return {
        accountName: a.accountName, accountNumber: a.accountNumber, bankCode: a.bankCode,
        nativeAmount: a.amount, currency: process.env.PAYSTACK_CURRENCY || "NGN", reason: a.reason,
      };
    case "shop_buy":
      return { productId: a.productId, productTitle: a.productTitle, productUrl: a.productUrl, price: a.price, deliveryInstructions: a.deliveryInstructions };
    case "shop_checkout":
      return { productUrl: a.productUrl, note: "card total unknown until the merchant computes it" };
    default:
      return undefined;
  }
}

/** Arguments safe to persist for a parked call (no credentials / routing fields). */
function parkableArgs(args: Record<string, any>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (args[k] !== undefined) out[k] = args[k];
  return out;
}

function requirePositiveAmount(amount: unknown): number {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    throw new Error("Amount must be a positive finite number");
  }
  return amount;
}

async function agentOsRequest(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  suffix: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const baseUrl = process.env.MNEMOPAY_GATEWAY_URL?.trim().replace(/\/+$/, "");
  const orgId = process.env.MNEMOPAY_ORG_ID?.trim();
  const orgKey = process.env.MNEMOPAY_ORG_API_KEY?.trim();
  const identity = process.env.MNEMOPAY_IDENTITY?.trim() || process.env.MNEMOPAY_AGENT_ID?.trim();
  if (!baseUrl?.startsWith("https://") || !orgId || !orgKey || !identity) {
    throw new Error(
      "Agent OS gateway is not configured. Set an HTTPS MNEMOPAY_GATEWAY_URL, MNEMOPAY_ORG_ID, MNEMOPAY_ORG_API_KEY, and MNEMOPAY_IDENTITY.",
    );
  }

  return gatewayRequest(
    `${baseUrl}/api/v1/platform/organizations/${encodeURIComponent(orgId)}${suffix}`,
    method,
    {
      authorization: `Bearer ${orgKey}`,
      "x-mnemopay-identity": identity,
    },
    body,
  );
}

async function operatorPlatformRequest(
  method: "PATCH",
  suffix: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const baseUrl = gatewayBaseUrl();
  const orgId = process.env.MNEMOPAY_ORG_ID?.trim();
  const operatorKey = process.env.MNEMOPAY_OPERATOR_API_KEY?.trim();
  if (!orgId || !operatorKey) {
    throw new Error("Agent OS operator is not configured. Set MNEMOPAY_ORG_ID and MNEMOPAY_OPERATOR_API_KEY.");
  }
  return gatewayRequest(
    `${baseUrl}/api/v1/platform/organizations/${encodeURIComponent(orgId)}${suffix}`,
    method,
    { authorization: `Bearer ${operatorKey}` },
    body,
  );
}

async function operatorRequest(
  method: "GET" | "POST",
  suffix: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const operatorKey = process.env.MNEMOPAY_OPERATOR_API_KEY?.trim();
  if (!operatorKey) throw new Error("Agent OS operator is not configured. Set MNEMOPAY_OPERATOR_API_KEY.");
  return gatewayRequest(
    `${gatewayBaseUrl()}/api/v1/operator${suffix}`,
    method,
    { authorization: `Bearer ${operatorKey}` },
    body,
  );
}

function gatewayBaseUrl(): string {
  const baseUrl = process.env.MNEMOPAY_GATEWAY_URL?.trim().replace(/\/+$/, "");
  if (!baseUrl?.startsWith("https://")) {
    throw new Error("Agent OS gateway is not configured. Set an HTTPS MNEMOPAY_GATEWAY_URL.");
  }
  return baseUrl;
}

async function gatewayRequest(
  url: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  headers: Record<string, string>,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(url, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { text };
  }
  if (!response.ok) {
    throw new Error(`Agent OS gateway returned ${response.status}: ${text.slice(0, 500)}`);
  }
  return parsed;
}

function compactObject(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function policyActionFromArgs(args: Record<string, any>): PolicyAction {
  return {
    kind: args.kind,
    target: args.target,
    ...(args.estimatedUsd !== undefined ? { estimated_usd: args.estimatedUsd } : {}),
    ...(args.argsText ? { args_text: args.argsText } : {}),
    ...(args.locale ? { locale: args.locale } : {}),
  };
}

function declarativeSkill(args: Record<string, any>): MnemoSkill<{ actions: SkillActRequest[] }, {
  grants: Array<SkillActRequest & { grant: unknown }>;
}> {
  const permissions = args.permissions as SkillPermissions;
  const actions = (args.actions ?? []) as SkillActRequest[];
  return {
    id: args.skillId,
    name: args.name || args.skillId,
    purpose: args.purpose,
    version: args.version || "1.0.0",
    owner: args.owner || "mcp-operator",
    permissions,
    run(ctx) {
      const grants = [];
      for (const action of actions) {
        const grant = ctx.act(action);
        grants.push({ ...action, grant });
        if (!grant.allowed) break;
      }
      return { grants };
    },
  };
}

// ── Approval queues (HITL) ──────────────────────────────────────────────────
// Backed by SQLite — `pod restart drops pending approvals` was a hard blocker
// for fintech buyers. PersistentApprovalQueue mirrors the Maps to disk and
// rehydrates on startup. See src/storage/approval-queue.ts.
//
// Tests that want a clean queue should pass MNEMOPAY_PERSIST_DIR=<tmpdir>
// or wipe ~/.mnemopay/approvals.db between runs.

let _approvalQueue: PersistentApprovalQueue | null = null;
export function approvalQueue(): PersistentApprovalQueue {
  if (!_approvalQueue) _approvalQueue = new PersistentApprovalQueue();
  return _approvalQueue;
}

// Test-only: reset the queue singleton (used by suite tear-down).
export function _resetApprovalQueueForTests(): void {
  try {
    _approvalQueue?.close();
  } catch {
    /* ignore */
  }
  _approvalQueue = null;
}

// ── Webhook registry ───────────────────────────────────────────────────────
// Backed by SQLite via WebhookStore. Subscriptions persist across restarts;
// deliveries enqueue + retry with exponential backoff; HMAC-SHA256 signing.

let _webhookStore: WebhookStore | null = null;
let _webhookPumpStarted = false;
export function webhookStore(): WebhookStore {
  if (!_webhookStore) {
    _webhookStore = new WebhookStore({ legacyTenantId: defaultTenantId() });
    if (!_webhookPumpStarted) {
      _webhookPumpStarted = true;
      // Drain pending deliveries every 2s. unref so we never block process exit.
      setInterval(() => {
        _webhookStore?.pumpOnce().catch((err) => {
          console.error(`[mnemopay-mcp] webhook pump error: ${err?.message || err}`);
        });
      }, 2000).unref?.();
    }
  }
  return _webhookStore;
}

// Test-only: reset the webhook store singleton.
export function _resetWebhookStoreForTests(): void {
  try {
    _webhookStore?.close();
  } catch {
    /* ignore */
  }
  _webhookStore = null;
  _webhookPumpStarted = false;
}

/** Convenience: fire if a store is open. Never throws; never blocks the caller. */
function fireWebhook(event: string, payload: any): void {
  try {
    // Deliver ONLY to the owning tenant's subscriptions (audit S3: a "*" hook
    // registered by tenant A used to receive tenant B's charge/settle events).
    const tenant = typeof payload?.agentId === "string" && payload.agentId ? payload.agentId : defaultTenantId();
    webhookStore().fire(event, payload, tenant);
  } catch (err: any) {
    console.error(`[mnemopay-mcp] webhook fire failed: ${err?.message || err}`);
  }
}

// Auto-expire pending approvals after 10 minutes — runs only when a queue
// has been instantiated, so module load alone doesn't open the DB.
setInterval(() => {
  if (_approvalQueue) {
    _approvalQueue.expireOlderThan(600_000);
  }
}, 60_000).unref?.();

// ── Commerce singleton ──────────────────────────────────────────────────────

// One engine per tenant (audit S1: a single engine was created with the FIRST
// caller's agent, so every later tenant's shop_* calls spent tenant #1's wallet
// and mandate). Holds the promise so concurrent first calls share one build.
const _commerceEngines = new Map<string, Promise<any>>();

function getCommerceEngine(agent: Agent): Promise<any> {
  const tenant = tenantIdOf(agent);
  let pending = _commerceEngines.get(tenant);
  if (!pending) {
    pending = buildCommerceEngine(agent, tenant);
    _commerceEngines.set(tenant, pending);
    pending.catch(() => { _commerceEngines.delete(tenant); });
  }
  return pending;
}

async function buildCommerceEngine(agent: Agent, tenant: string): Promise<any> {
  let engine: any;
  {
    const { CommerceEngine } = await import("../commerce.js");

    // ── Commerce provider selection ──────────────────────────────────────
    // Set MNEMOPAY_COMMERCE_PROVIDER to "firecrawl", "shopify", or "mock".
    const providerName = (process.env.MNEMOPAY_COMMERCE_PROVIDER || "mock").toLowerCase();
    let provider: any;

    switch (providerName) {
      case "firecrawl": {
        const { FirecrawlProvider } = await import("../commerce/providers/firecrawl.js");
        const apiKey = process.env.FIRECRAWL_API_KEY;
        if (!apiKey) throw new Error("FIRECRAWL_API_KEY required when MNEMOPAY_COMMERCE_PROVIDER=firecrawl");
        provider = new FirecrawlProvider({ apiKey });
        break;
      }
      case "shopify": {
        const { ShopifyProvider } = await import("../commerce/providers/shopify.js");
        const domain = process.env.SHOPIFY_STORE_DOMAIN;
        const token = process.env.SHOPIFY_STOREFRONT_TOKEN;
        if (!domain || !token) throw new Error("SHOPIFY_STORE_DOMAIN and SHOPIFY_STOREFRONT_TOKEN required when MNEMOPAY_COMMERCE_PROVIDER=shopify");
        provider = new ShopifyProvider({ storeDomain: domain, storefrontToken: token });
        break;
      }
      default:
        provider = undefined; // CommerceEngine uses MockCommerceProvider
    }

    engine = new CommerceEngine(agent, provider);

    // ── Wire approval callback (HITL) ────────────────────────────────────
    engine.onApprovalRequired(async (order: any) => {
      // Queue the order for user approval instead of auto-approving.
      // Persist alongside the in-memory resolver so a pod restart leaves the
      // order visible to the operator (the original Promise is dead, but the
      // operator can shop_reject to release any downstream state).
      return new Promise<boolean>((resolve) => {
        approvalQueue().addShopApproval({
          orderId: order.id,
          order,
          createdAt: Date.now(),
          tenantId: tenant,
          resolve,
        });
      });
    });
  }
  return engine;
}

// ─── Server setup ───────────────────────────────────────────────────────────

export async function startServer(): Promise<void> {
  const agent = createAgent();

  // Self-serve API-key store: maps a minted `mp_…` key → its tenant agent id.
  // Persisted alongside the per-tenant wallet files so a restart keeps keys
  // valid. Lives only on the HTTP path (the `/tenant/provision` route +
  // `/api/*` auth). In production mode there is no local persist dir, so the
  // store is in-memory and provisioning is unavailable (production routes
  // tenancy through the upstream services).
  const cfg = resolveAgentConfig();
  const tenantKeys = new TenantKeyStore(cfg.persistDir ?? null);

  // Multi-tenant wallet routing: one boot agent + a lazily-built per-tenant
  // agent (own wallet/ledger/memory/persistence file). When a request carries
  // no identity, registry.resolve() returns the boot agent unchanged. Tenants
  // whose key was minted in test mode (free sandbox) run on a MockRail.
  const registry = new AgentRegistry(agent, (id) => tenantKeys.modeForAgent(id) === "test");

  // Durable governance (review G3): audit chain + active policy per tenant on disk.
  const governanceRoot = resolveGovernanceRoot(process.env, cfg.persistDir);
  configureGovernancePersistence(governanceRoot);
  if (!governanceRoot) {
    console.error("[mnemopay-mcp] WARNING: MNEMOPAY_GOVERNANCE_PERSIST=0 -- the audit chain and policy are in-memory and are lost when this process exits");
  } else {
    // Load + verify the boot tenant's chain now, so a tampered or corrupt chain
    // stops the server here instead of surfacing on the first tool call.
    const bootGov = tenantGovernance(agent);
    if (bootGov.loadError && bootGov.loadErrorCode !== "locked") {
      throw new Error(
        `Refusing to start: ${bootGov.loadError}. The stored chain is left untouched as evidence under ` +
        `${governanceRoot}; move that tenant's directory aside to start a new chain.`,
      );
    }
    if (bootGov.loadErrorCode === "locked") {
      console.error(`[mnemopay-mcp] WARNING: ${bootGov.loadError} Governance and side-effect tools will refuse in this process.`);
    }
    if (bootGov.store) {
      console.error(`[mnemopay-mcp] audit bundles for ${tenantIdOf(agent)} are signed by ${bootGov.store.signerDid} (pin this DID when verifying)`);
    }
    if (bootGov.store?.recovered) {
      console.error(`[mnemopay-mcp] WARNING: audit chain tail was recovered after an unclean shutdown (recorded on the chain as audit.recovered): ${JSON.stringify(bootGov.store.recovered)}`);
    }
    if (bootGov.policyError) {
      console.error(`[mnemopay-mcp] WARNING: ${bootGov.policyError}; side-effect tools refuse until an approver calls policy_set`);
    }
  }

  const allowedTools = resolveToolFilter(getToolFilterSpec(process.argv));
  const filteredTools = TOOLS.filter(t => allowedTools.has(t.name));
  console.error(`[mnemopay-mcp] Tool filter: ${filteredTools.length}/${TOOLS.length} tools exposed`);

  const server = new Server(
    { name: "mnemopay", version: PKG_VERSION },
    { capabilities: { tools: {}, resources: {}, prompts: {} } }
  );

  // ── Tools ───────────────────────────────────────────────────────────────

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: filteredTools,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      // Security: block tools outside the active filter
      if (!allowedTools.has(name)) {
        throw new Error(`Tool "${name}" is disabled — start server with --tools including this group`);
      }

      // Security: MCP-level rate limiting (prevents tool call flooding)
      mcpLimiter.check();

      // Security: API key auth when MNEMOPAY_API_KEY is set
      // Uses constant-time comparison to prevent timing attacks
      const requiredKey = process.env.MNEMOPAY_API_KEY;
      if (requiredKey) {
        const providedKey = (request as any).params?._apiKey || process.env.MNEMOPAY_CLIENT_KEY || "";
        if (!constantTimeEqual(providedKey, requiredKey)) {
          return {
            content: [{ type: "text", text: "Error: Unauthorized — invalid API key" }],
            isError: true,
          };
        }
      }

      // Multi-tenant routing: per-request acting agent from optional `_agentId`
      // arg. No id → boot agent (single-tenant behavior unchanged). Invalid /
      // traversal ids are rejected inside registry.resolve().
      const actingAgent = registry.resolve(
        authorizeTenantSelection({
          requested: agentIdFromArgs(args ?? {}),
          bootId: String((agent as any).agentId),
          credentialed: !_httpAnonymous,
          allowAnonymous: anonTenantSelectionAllowed(),
        }),
      );
      const result = await executeTool(actingAgent, name, args ?? {});
      return toolResult(name, result);
    } catch (err: any) {
      // Security: sanitize error messages — never leak internal state
      const safeMessage = (err.message || "Unknown error")
        .replace(/[\r\n]/g, " ")               // prevent header injection
        .replace(/\/[^\s]+/g, "[path]")        // strip file paths
        .replace(/[a-f0-9-]{36}/gi, "[id]")    // strip UUIDs
        .replace(/\$[\d.]+/g, "[amount]")       // strip dollar amounts from errors
        .slice(0, 200);                          // cap length
      return {
        content: [{ type: "text", text: `Error: ${safeMessage}` }],
        isError: true,
      };
    }
  });

  // ── Resources ───────────────────────────────────────────────────────────

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: "mnemopay://health",
        name: "Agent Health",
        description: "Current agent profile, wallet, reputation, and memory stats",
        mimeType: "application/json",
      },
      {
        uri: "mnemopay://memories",
        name: "All Memories",
        description: "Top 20 memories ranked by composite score",
        mimeType: "text/plain",
      },
      ...Object.entries(GUIDES).map(([slug, g]) => ({
        uri: `mnemopay://${slug}`,
        name: g.name,
        description: g.description,
        mimeType: "text/markdown",
      })),
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;

    if (uri === "mnemopay://health") {
      const profile = await agent.profile();
      return {
        contents: [{ uri, mimeType: "application/json", text: JSON.stringify(profile, null, 2) }],
      };
    }

    if (uri === "mnemopay://memories") {
      const memories = await agent.recall(20);
      const text = memories.length === 0
        ? "No memories stored."
        : memories
            .map((m, i) => `${i + 1}. [${m.importance.toFixed(2)}] ${m.content}`)
            .join("\n");
      return { contents: [{ uri, mimeType: "text/plain", text }] };
    }

    const slug = uri.replace(/^mnemopay:\/\//, "");
    if (GUIDES[slug]) {
      return { contents: [{ uri, mimeType: "text/markdown", text: GUIDES[slug].body }] };
    }

    throw new Error(`Unknown resource: ${uri}`);
  });

  // ── Prompts ─────────────────────────────────────────────────────────────

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: "recall-and-decide",
        description:
          "Recall all relevant memories, analyze them, and make a decision. " +
          "Includes the agent's current reputation and wallet status.",
        arguments: [
          { name: "question", description: "The decision or question to address", required: true },
        ],
      },
      {
        name: "agent-status-report",
        description: "Generate a full status report of the agent's memory health and financial state.",
      },
      {
        name: "session-start",
        description:
          "Load memory context at the beginning of a session. " +
          "Recalls relevant memories from prior sessions. " +
          "Call this at the start of every Claude Code session.",
        arguments: [
          { name: "context", description: "Optional topic or task to focus memory recall on", required: false },
        ],
      },
      {
        name: "session-end",
        description:
          "Consolidate memory and save a session summary before stopping. " +
          "Prunes stale memories, stores a summary, and forces a disk save. " +
          "Call this before every session end.",
        arguments: [
          { name: "summary", description: "A brief summary of what was accomplished this session", required: false },
        ],
      },
    ],
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    if (name === "recall-and-decide") {
      const memories = await agent.recall(10);
      const profile = await agent.profile();
      const memoryBlock = memories.length === 0
        ? "No memories available."
        : memories.map((m, i) => `${i + 1}. [${m.score.toFixed(2)}] ${m.content}`).join("\n");

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Question: ${args?.question || "What should I do next?"}`,
                "",
                "## Agent Status",
                `Reputation: ${profile.reputation} | Wallet: $${profile.wallet} | Memories: ${profile.memoriesCount}`,
                "",
                "## Relevant Memories",
                memoryBlock,
                "",
                "Based on these memories and the agent's current state, provide your analysis and recommendation.",
                "If you take an action that delivers value, use the charge tool to invoice for it.",
              ].join("\n"),
            },
          },
        ],
      };
    }

    if (name === "agent-status-report") {
      const profile = await agent.profile();
      const memories = await agent.recall(10);
      const recent = await agent.history(5);

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "## Agent Status Report",
                "",
                `Agent: ${profile.id}`,
                `Reputation: ${profile.reputation.toFixed(2)}`,
                `Wallet: $${profile.wallet.toFixed(2)}`,
                `Memories: ${profile.memoriesCount}`,
                `Transactions: ${profile.transactionsCount}`,
                "",
                "## Top Memories",
                ...memories.map((m, i) => `${i + 1}. [${m.importance.toFixed(2)}] ${m.content}`),
                "",
                "## Recent Transactions",
                ...(recent.length === 0
                  ? ["No transactions yet."]
                  : recent.map((t) => `$${t.amount.toFixed(2)} — ${t.status} — ${t.reason}`)),
                "",
                "Analyze this agent's health: memory quality, financial performance, reputation trajectory.",
              ].join("\n"),
            },
          },
        ],
      };
    }

    if (name === "session-start") {
      const query = args?.context as string | undefined;
      const memories = query ? await agent.recall(query, 10) : await agent.recall(10);
      const profile = await agent.profile();
      const memoryBlock =
        memories.length === 0
          ? "No memories found from previous sessions."
          : memories
              .map((m, i) => `${i + 1}. [score:${m.score.toFixed(2)}, importance:${m.importance.toFixed(2)}] ${m.content}`)
              .join("\n");

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "## Session Start — Memory Context",
                "",
                `Agent: ${profile.id} | Memories: ${profile.memoriesCount} | Reputation: ${profile.reputation.toFixed(2)}`,
                "",
                "## Recalled Memories",
                memoryBlock,
                "",
                "Use this context to inform your responses. When you learn new important information this session, call the remember tool.",
              ].join("\n"),
            },
          },
        ],
      };
    }

    if (name === "session-end") {
      const summary = args?.summary as string | undefined;
      const result = await (agent as any).onSessionEnd(summary);
      const profile = await agent.profile();
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "## Session End — Complete",
                "",
                `Memories pruned: ${result.pruned}`,
                `Session summary stored: ${result.memorized ? "yes" : "no"}`,
                `Remaining memories: ${profile.memoriesCount}`,
                "",
                summary ? `Summary recorded: "${summary}"` : "No summary provided.",
                "",
                "Memory store has been consolidated and saved to disk.",
              ].join("\n"),
            },
          },
        ],
      };
    }

    throw new Error(`Unknown prompt: ${name}`);
  });

  // ── Start ───────────────────────────────────────────────────────────────

  const useHttp = resolveTransport(process.argv, process.env) === "http";
  if (!useHttp && process.env.PORT && !process.argv.includes("--stdio")) {
    console.error("[mnemopay-mcp] PORT is set but --http was not passed: staying in stdio mode (pass --http or MNEMOPAY_TRANSPORT=http for HTTP)");
  }

  if (useHttp) {
    const express = (await import("express")).default;
    const { SSEServerTransport } = await import(
      "@modelcontextprotocol/sdk/server/sse.js"
    );

    const app = express();
    app.use(express.json());

    // ── Rate limiting middleware ──────────────────────────────────────────
    const rateLimiter = new RateLimiter({
      maxRequests: parseInt(process.env.MNEMOPAY_RATE_LIMIT || "60", 10),
      windowMs: 60_000,
      maxPaymentRequests: parseInt(process.env.MNEMOPAY_PAYMENT_RATE_LIMIT || "10", 10),
      paymentWindowMs: 60_000,
    });

    // Cleanup stale rate limit entries every 5 minutes
    setInterval(() => rateLimiter.cleanup(), 300_000);

    const getClientIp = clientIpFromRequest;

    app.use((req: any, res: any, next: any) => {
      const ip = getClientIp(req);
      // Store IP on request for downstream use
      req.clientIp = ip;

      const { allowed, remaining, retryAfterMs } = rateLimiter.check(ip);
      res.setHeader("X-RateLimit-Remaining", remaining);
      if (!allowed) {
        res.setHeader("Retry-After", Math.ceil((retryAfterMs || 60000) / 1000));
        res.status(429).json({ error: "Rate limit exceeded", retryAfterMs });
        return;
      }
      next();
    });

    const transports: Record<string, InstanceType<typeof SSEServerTransport>> = {};

    // ── Portal API Key Verification ──────────────────────────────────────
    const PORTAL_URL = process.env.PORTAL_URL || "https://getbizsuite.com";
    try {
      const pu = new URL(PORTAL_URL);
      if (pu.protocol !== "https:" && process.env.NODE_ENV === "production") {
        throw new Error("PORTAL_URL must use HTTPS in production");
      }
    } catch (e: any) {
      if (process.env.NODE_ENV === "production") {
        console.error(`[mnemopay-mcp] FATAL: Invalid PORTAL_URL: ${e.message}`);
        process.exit(1);
      }
    }
    const REQUIRE_PORTAL_AUTH = process.env.REQUIRE_PORTAL_AUTH !== "false";

    async function portalKeyAuth(req: any, res: any, next: any) {
      if (req.path === "/health" || req.path.startsWith("/.well-known")) return next();

      const apiKey = req.headers["x-api-key"] || req.query.key;
      if (!apiKey) return next(); // Fall through to existing mcpAuth if no portal key

      // Self-serve keys minted by this substrate's /tenant/provision route are
      // validated LOCALLY (no round-trip to the BizSuite portal). A hit both
      // authenticates the caller and pins the acting tenant agent id, so the
      // emitted key alone is enough to make a scoped, authenticated charge.
      // This runs whether or not the BizSuite portal check is on: with
      // REQUIRE_PORTAL_AUTH=false the local keys used to be ignored entirely,
      // so every self-serve key got 401 on its first call.
      const tenantRec = tenantKeys.lookup(String(apiKey));
      if (tenantRec) {
        req._tenantAgentId = tenantRec.agentId;
        req._localTenantKey = true;
        return next();
      }
      if (!REQUIRE_PORTAL_AUTH) return next();

      try {
        const resp = await fetch(`${PORTAL_URL}/portal/verify-key`, {
          headers: { "x-api-key": apiKey }
        });
        const data = await resp.json() as { valid: boolean; within_limits?: boolean; error?: string };
        if (!data.valid) { res.status(403).json({ error: data.error || "Invalid API key" }); return; }
        if (!data.within_limits) { res.status(429).json({ error: "Usage limit exceeded. Upgrade at getbizsuite.com/developers/" }); return; }
        req._portalKey = { apiKey, valid: data.valid, within_limits: data.within_limits };
        next();
      } catch {
        res.status(503).json({ error: "Auth service unavailable" });
        return;
      }
    }

    app.use(portalKeyAuth);

    app.get("/health", (_req, res) => {
      res.json({
        status: "ok",
        mode: process.env.MNEMOPAY_MODE || "quick",
        rail: (agent as any).paymentRail?.name || "mock",
      });
    });

    // Operational info — surfaces the live payment rail so callers can
    // confirm the server is on a real rail (not the in-memory MockRail).
    app.get("/api/info", (_req, res) => {
      res.json({
        name: "MnemoPay MCP",
        version: PKG_VERSION,
        mode: process.env.MNEMOPAY_MODE || "quick",
        rail: (agent as any).paymentRail?.name || "mock",
        currency: process.env.STRIPE_CURRENCY || "usd",
      });
    });

    // A2A Agent Card — makes this agent discoverable by other agents
    app.get("/.well-known/agent.json", (_req, res) => {
      res.json(agent.agentCard(
        process.env.MNEMOPAY_URL || `http://localhost:${process.env.PORT || 3200}`,
        process.env.MNEMOPAY_CONTACT,
      ));
    });

    // Smithery MCP Server Card — enables registry discovery without scanning
    app.get("/.well-known/mcp/server-card.json", (_req, res) => {
      res.json({
        serverInfo: { name: "MnemoPay", version: PKG_VERSION },
        authentication: { required: false },
        tools: TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        resources: [],
        prompts: [],
      });
    });

    // ── Authentication for SSE/HTTP endpoints ────────────────────────────
    const MCP_AUTH_TOKEN = process.env.MNEMOPAY_MCP_TOKEN;
    // With no token, production fails closed unless explicitly opted out (see authorizeTokenlessHttp).
    const isProduction = process.env.NODE_ENV === "production";
    const allowUnauthenticated = process.env.MNEMOPAY_ALLOW_UNAUTHENTICATED === "1";
    if (!MCP_AUTH_TOKEN) {
      if (isProduction && !allowUnauthenticated) {
        console.error(
          "[mnemopay-mcp] WARNING: MNEMOPAY_MCP_TOKEN not set — NODE_ENV=production, so requests without a tenant API key " +
          "or portal key get 401. Set MNEMOPAY_MCP_TOKEN, or MNEMOPAY_ALLOW_UNAUTHENTICATED=1 to serve them anyway",
        );
      } else {
        console.error("[mnemopay-mcp] WARNING: MNEMOPAY_MCP_TOKEN not set — SSE endpoints are unauthenticated");
      }
    }

    _httpAnonymous = !MCP_AUTH_TOKEN;

    function mcpAuth(req: any, res: any, next: any) {
      if (!MCP_AUTH_TOKEN) {
        const allowed = authorizeTokenlessHttp({
          production: isProduction,
          allowUnauthenticated,
          portalKey: !!req._portalKey,
          tenantKey: !!req._localTenantKey,
          restRoute: String(req.path || "").startsWith("/api/"),
        });
        if (!allowed) {
          res.status(401).json({ error: "Unauthorized" });
          return;
        }
        next();
        return;
      }
      const auth = req.headers.authorization;
      if (!auth || !constantTimeEqual(auth, `Bearer ${MCP_AUTH_TOKEN}`)) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      req._operatorAuthed = true;
      next();
    }

    // /api/:tool also accepts a self-serve tenant key (x-api-key) in place of the
    // operator bearer. The key pins its own tenant (see actingAgentFor), and it
    // may not reach the tools that act with this server's own credentials:
    // Stripe customer/payment-method management and the Agent OS / organization
    // / operator tools (those use the operator's org keys, not the tenant's).
    const TENANT_KEY_BLOCKED_TOOLS = new Set(
      ["payments", "agent_os", "organization_admin", "operator"].flatMap((g) => TOOL_GROUPS[g]),
    );
    function apiAuth(req: any, res: any, next: any) {
      if (req._localTenantKey) {
        if (TENANT_KEY_BLOCKED_TOOLS.has(req.params?.tool)) {
          res.status(403).json({ error: `A tenant API key cannot call ${req.params.tool}` });
          return;
        }
        next();
        return;
      }
      mcpAuth(req, res, next);
    }

    // ── Tenant provisioning (self-serve buy-path) ───────────────────────
    // Guarded by a dedicated provisioner secret — NOT the per-tenant keys and
    // NOT the MCP bearer. Only the site's Stripe webhook (holding
    // MNEMOPAY_PROVISIONER_TOKEN) may mint tenants. Mints (or idempotently
    // returns) a working `mp_…` key bound to a stable tenant agent id; that key
    // then authenticates /api/charge for the tenant's own wallet.
    const PROVISIONER_TOKEN = process.env.MNEMOPAY_PROVISIONER_TOKEN;
    if (!PROVISIONER_TOKEN) {
      console.error(
        "[mnemopay-mcp] MNEMOPAY_PROVISIONER_TOKEN not set — /tenant/provision is DISABLED (returns 503)",
      );
    }

    function provisionerAuth(req: any, res: any, next: any): void {
      if (!PROVISIONER_TOKEN) {
        res.status(503).json({ error: "Provisioning disabled — MNEMOPAY_PROVISIONER_TOKEN not configured" });
        return;
      }
      const auth = req.headers.authorization || "";
      if (!constantTimeEqual(auth, `Bearer ${PROVISIONER_TOKEN}`)) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      next();
    }

    const substratePublicUrl =
      process.env.MNEMOPAY_URL ||
      (process.env.FLY_APP_NAME ? `https://${process.env.FLY_APP_NAME}.fly.dev` : `http://localhost:${process.env.PORT || 3200}`);

    app.post("/tenant/provision", provisionerAuth, (req: any, res: any) => {
      try {
        const body = req.body || {};
        const agentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
        if (!agentId) {
          res.status(400).json({ error: "agentId is required" });
          return;
        }
        if (!isValidTenantAgentId(agentId)) {
          res.status(400).json({ error: "Invalid agentId (must match ^[A-Za-z0-9._:-]{1,128}$, no '..')" });
          return;
        }
        // Key mode follows the rail/Stripe posture: a live Stripe rail mints
        // mp_live_ keys, anything else mints mp_test_. Callers may force it with
        // body.mode for an explicit test/live split independent of the rail.
        const railIsLive =
          (process.env.MNEMOPAY_PAYMENT_RAIL || "").toLowerCase() === "stripe" &&
          /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY || "");
        const mode: "test" | "live" = body.mode === "live" || body.mode === "test"
          ? body.mode
          : railIsLive ? "live" : "test";

        const minted = tenantKeys.mint({
          agentId,
          plan: typeof body.plan === "string" ? body.plan : undefined,
          email: typeof body.email === "string" ? body.email : undefined,
          mode,
        });

        // Warm the wallet so the tenant exists in the registry immediately
        // (the first charge would lazily build it anyway; doing it here surfaces
        // any tenant-cap error at provision time instead of first-call time).
        try { registry.resolve(agentId); } catch { /* cap guard — non-fatal */ }

        res.json({
          ok: true,
          agentId: minted.agentId,
          apiKey: minted.apiKey, // null on idempotent re-provision (already minted)
          created: minted.created,
          substrateUrl: substratePublicUrl,
          agentHeader: "X-MnemoPay-Agent",
          mode,
        });
      } catch (err: any) {
        res.status(400).json({ ok: false, error: err?.message || "provision failed" });
      }
    });

    // ── Streamable HTTP transport (modern MCP, used by Smithery) ────────
    const { StreamableHTTPServerTransport } = await import(
      "@modelcontextprotocol/sdk/server/streamableHttp.js"
    );
    const streamTransports: Record<string, InstanceType<typeof StreamableHTTPServerTransport>> = {};

    app.post("/mcp", mcpAuth, async (req: any, res: any) => {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      if (sessionId && streamTransports[sessionId]) {
        // Existing session — forward message
        await streamTransports[sessionId].handleRequest(req, res, req.body);
        return;
      }
      // New session
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() });
      const sid = (transport as any).sessionId || crypto.randomUUID();
      streamTransports[sid] = transport;
      transport.onclose = async () => {
        delete streamTransports[sid];
      };
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      console.error(`[mnemopay-mcp] Streamable HTTP session: ${sid}`);
    });

    app.get("/mcp", mcpAuth, async (req: any, res: any) => {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      if (sessionId && streamTransports[sessionId]) {
        await streamTransports[sessionId].handleRequest(req, res);
        return;
      }
      // Legacy SSE fallback
      const transport = new SSEServerTransport("/messages", res);
      transports[transport.sessionId] = transport;
      transport.onclose = async () => {
        delete transports[transport.sessionId];
        try {
          await (agent as any).onSessionEnd();
        } catch (err) {
          console.error("[mnemopay-mcp] onclose session-end error:", err);
        }
      };
      await server.connect(transport);
      console.error(`[mnemopay-mcp] SSE session: ${transport.sessionId}`);
    });

    app.delete("/mcp", mcpAuth, async (req: any, res: any) => {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      if (sessionId && streamTransports[sessionId]) {
        await streamTransports[sessionId].handleRequest(req, res);
        delete streamTransports[sessionId];
        return;
      }
      res.status(404).json({ error: "Session not found" });
    });

    app.post("/messages", mcpAuth, async (req: any, res: any) => {
      const sessionId = req.query.sessionId as string;
      if (!sessionId || typeof sessionId !== "string" || sessionId.length > 128) {
        res.status(400).json({ error: "Invalid session ID" });
        return;
      }
      const transport = transports[sessionId];
      if (!transport) { res.status(404).json({ error: "Session not found" }); return; }
      await transport.handlePostMessage(req, res, req.body);
    });

    // ── REST API ─────────────────────────────────────────────────────────
    // Every MnemoPay tool as a simple POST endpoint.
    // Works from any client: browser, React Native, curl, other agents.

    // CORS for browser/mobile access
    app.use("/api", (req: any, res: any, next: any) => {
      // CORS: restrict to configured origins only. Default blocks cross-origin to prevent CSRF on payment APIs.
      const allowedOrigin = process.env.MNEMOPAY_CORS_ORIGIN || "";
      res.setHeader("Access-Control-Allow-Origin", allowedOrigin || "null");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Frame-Options", "DENY");
      if (req.method === "OPTIONS") { res.status(204).end(); return; }
      next();
    });

    // Tool discovery
    app.get("/api/tools", mcpAuth, (_req: any, res: any) => {
      res.json({
        tools: TOOLS.map(t => ({ name: t.name, description: t.description })),
        version: "0.9.3",
      });
    });

    // Resolve the acting tenant for a REST request (see precedence above).
    function actingAgentFor(req: any): Agent {
      const rawAgentHeader = req.headers["x-mnemopay-agent"];
      const headerAgentId: string | undefined = Array.isArray(rawAgentHeader) ? rawAgentHeader[0] : rawAgentHeader;
      return registry.resolve(
        authorizeTenantSelection({
          requested: headerAgentId,
          bootId: String((agent as any).agentId),
          pinned: req._tenantAgentId,
          credentialed: !!req._operatorAuthed || !!req._portalKey,
          allowAnonymous: anonTenantSelectionAllowed(),
        }),
      );
    }

    // Generic tool executor: POST /api/:tool
    app.post("/api/:tool", apiAuth, async (req: any, res: any) => {
      const toolName = req.params.tool;
      const validTools = TOOLS.map(t => t.name);
      if (!validTools.includes(toolName)) {
        res.status(404).json({ error: `Unknown tool: ${toolName}` });
        return;
      }
      const start = Date.now();
      try {
        // Multi-tenant routing. Precedence:
        //   1. A locally-minted tenant key PINS its own agent id (set by
        //      portalKeyAuth). The key alone determines the wallet — a caller
        //      cannot point someone else's key at a different tenant via the
        //      header.
        //   2. Otherwise the `X-MnemoPay-Agent` header selects the tenant
        //      (portal-key / Bearer path — unchanged).
        //   3. Absent → boot agent.
        // Invalid/traversal ids throw (caught below → 400). Header may arrive as
        // a string or string[].
        const actingAgent = actingAgentFor(req);
        // The approver token (human-only credential) may arrive as a header so it
        // never has to pass through the agent's own tool arguments.
        const toolArgs: Record<string, any> = { ...(req.body ?? {}) };
        const approverHdr = req.headers["x-mnemopay-approver-token"];
        if (approverHdr) toolArgs._approverToken = Array.isArray(approverHdr) ? approverHdr[0] : approverHdr;
        const result = await executeTool(actingAgent, toolName, toolArgs);
        // Log usage to portal
        if (req._portalKey?.apiKey) {
          fetch(`${PORTAL_URL}/portal/log-usage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ api_key: req._portalKey.apiKey, product: "mnemopay", tool: toolName, response_ms: Date.now() - start }),
          }).catch(() => {});
        }
        try {
          res.json({ ok: true, tool: toolName, result: JSON.parse(result) });
        } catch {
          res.json({ ok: true, tool: toolName, result });
        }
      } catch (err: any) {
        res.status(400).json({ ok: false, tool: toolName, error: err.message });
      }
    });

    // ── Commerce REST endpoints ──────────────────────────────────────────
    // Higher-level shopping flows on top of the core tools.

    // These routes share the per-tenant engine the shop_* MCP tools use, and
    // every money-moving route goes through the same governed tool code
    // (review of PR #53: they used to call the engine directly, bypassing the
    // policy, and /purchase trusted a product + price from the request body).
    async function getCommerce(req: any) {
      return getCommerceEngine(actingAgentFor(req));
    }

    function approverArgs(req: any, body: Record<string, any>): Record<string, any> {
      const hdr = req.headers["x-mnemopay-approver-token"];
      return hdr ? { ...body, _approverToken: Array.isArray(hdr) ? hdr[0] : hdr } : { ...body };
    }

    function parsed(result: string): unknown {
      try { return JSON.parse(result); } catch { return result; }
    }

    // A mandate sets the shopping budget and limits: a human decision, so it
    // needs the approver credential (X-MnemoPay-Approver-Token).
    app.post("/api/commerce/mandate", mcpAuth, async (req: any, res: any) => {
      try {
        const body = approverArgs(req, req.body ?? {});
        requireApprover(body);
        const acting = actingAgentFor(req);
        await executeTool(acting, "shop_set_mandate", req.body ?? {});
        const commerce = await getCommerceEngine(acting);
        res.json({ ok: true, mandate: commerce.getMandate(), remainingBudget: commerce.remainingBudget });
      } catch (err: any) {
        res.status(400).json({ ok: false, error: err.message });
      }
    });

    app.post("/api/commerce/search", mcpAuth, async (req: any, res: any) => {
      try {
        const commerce = await getCommerce(req);
        const results = await commerce.search(req.body.query, req.body.options);
        res.json({ ok: true, results, remainingBudget: commerce.remainingBudget });
      } catch (err: any) {
        res.status(400).json({ ok: false, error: err.message });
      }
    });

    // Only the product id is taken from the body; price and details come from
    // the provider, and the purchase is policy-enforced exactly like shop_buy.
    app.post("/api/commerce/purchase", mcpAuth, async (req: any, res: any) => {
      try {
        const body = req.body ?? {};
        const productId = typeof body.productId === "string" ? body.productId : body.product?.productId;
        if (typeof productId !== "string" || !productId) throw new Error("productId is required");
        const result = await executeTool(actingAgentFor(req), "shop_buy", {
          productId,
          ...(body.deliveryInstructions !== undefined ? { deliveryInstructions: body.deliveryInstructions } : {}),
        });
        res.json({ ok: true, result: parsed(result) });
      } catch (err: any) {
        res.status(400).json({ ok: false, error: err.message });
      }
    });

    app.post("/api/commerce/confirm", mcpAuth, async (req: any, res: any) => {
      try {
        const result = await executeTool(actingAgentFor(req), "shop_confirm_delivery", { orderId: req.body?.orderId });
        res.json({ ok: true, result: parsed(result) });
      } catch (err: any) {
        res.status(400).json({ ok: false, error: err.message });
      }
    });

    app.post("/api/commerce/cancel", mcpAuth, async (req: any, res: any) => {
      try {
        const commerce = await getCommerce(req);
        const order = await commerce.cancelOrder(req.body.orderId, req.body.reason);
        res.json({ ok: true, order });
      } catch (err: any) {
        res.status(400).json({ ok: false, error: err.message });
      }
    });

    app.get("/api/commerce/orders", mcpAuth, async (req: any, res: any) => {
      try {
        const commerce = await getCommerce(req);
        const status = req.query.status as string | undefined;
        const orders = commerce.listOrders(status);
        res.json({ ok: true, orders, summary: commerce.spendingSummary() });
      } catch (err: any) {
        res.status(400).json({ ok: false, error: err.message });
      }
    });

    const port = parseInt(process.env.PORT || "3200", 10);
    app.listen(port, () => {
      console.error(`[mnemopay] Server on port ${port} — MCP: /mcp | REST: /api/:tool | Commerce: /api/commerce/*`);
    });
  } else {
    const transport = new StdioServerTransport();
    process.on("exit", () => {
      if ("_saveToDisk" in agent) (agent as any)._saveToDisk();
    });
    await server.connect(transport);
    console.error("[mnemopay-mcp] Server started (stdio mode)");
  }
}

// ─── Smithery sandbox — allows tool scanning without real credentials ──────

export default function createSandboxServer(): Server {
  const agent = MnemoPay.quick("smithery-sandbox");

  // Sandbox honors MNEMOPAY_TOOLS but defaults to "all" so Smithery
  // can scan the full surface during indexing.
  const allowedTools = resolveToolFilter(process.env.MNEMOPAY_TOOLS ?? "all");
  const filteredTools = TOOLS.filter(t => allowedTools.has(t.name));

  const server = new Server(
    { name: "mnemopay", version: PKG_VERSION },
    { capabilities: { tools: {}, resources: {}, prompts: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: filteredTools }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    if (!allowedTools.has(name)) {
      return { content: [{ type: "text", text: `Error: Tool "${name}" is disabled` }], isError: true };
    }
    const result = await executeTool(agent, name, args ?? {});
    return toolResult(name, result);
  });

  return server;
}

const infoRequest = require.main === module ? cliInfoRequest(process.argv) : null;
if (infoRequest === "help") {
  process.stdout.write(cliUsage() + "\n");
} else if (infoRequest === "version") {
  process.stdout.write(PKG_VERSION + "\n");
} else if (require.main === module) {
  startServer().catch((err) => {
    console.error("Failed to start MCP server:", err);
    process.exit(1);
  });
}
