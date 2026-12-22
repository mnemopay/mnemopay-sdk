# QUICKSTART: govern one agent action, end to end

Policy → blocked action → human approval → audit bundle → verify. Runs offline, no API keys, no money moves.

The code below is [`examples/governance-quickstart.mjs`](../examples/governance-quickstart.mjs), copied verbatim. CI runs that file from the repo and from a freshly packed tarball, and a test fails if this page and the file drift apart.

---

## 1. Install

```bash
mkdir governed-agent && cd governed-agent
npm init -y
npm install @mnemopay/sdk
```

Node 22 or newer. No signup and no infrastructure.

---

## 2. Run it

Save this as `governance-quickstart.mjs` and run `node governance-quickstart.mjs`.

<!-- quickstart:begin (verbatim from examples/governance-quickstart.mjs; tests/examples-governance-quickstart.test.ts enforces it) -->
```js
import {
  compilePolicy,
  lintPolicy,
  evaluateAction,
  InMemoryApprovalStore,
  routeVerdict,
  AuditChain,
  verifyBundle,
} from "@mnemopay/sdk/governance";

// 1. A policy you own. Rules are checked in order; the first block wins.
const policyDoc = {
  id: "quickstart-payments",
  version: 1,
  rules: [
    { id: "no-wire-transfers", applies_to: ["payment"], target_in: ["wire_transfer"], outright_block: true },
    { id: "hard-cap-1000", applies_to: ["payment"], hard_cap_usd: 1000 },
    { id: "approve-above-50", applies_to: ["payment"], approval_threshold_usd: 50 },
  ],
};
const lint = lintPolicy(policyDoc);
if (!lint.ok) throw new Error("policy has errors: " + JSON.stringify(lint.issues));
const policy = compilePolicy(policyDoc);

const chain = new AuditChain(); // pass { path: "./audit/agent.jsonl", strict: true } to persist
const approvals = new InMemoryApprovalStore();
chain.emit("policy.set", { policy_id: policyDoc.id, version: policyDoc.version });

// 2. The gate your agent's side-effect tools go through.
function gate(action, run) {
  const verdict = evaluateAction(policy, action);
  const routed = routeVerdict(approvals, action, verdict);
  chain.emit("policy.verdict", {
    action,
    verdict: "needs_approval" in verdict ? "needs_approval" : verdict.allowed ? "allowed" : "blocked",
    rule: "matched_rule" in verdict ? verdict.matched_rule : null,
    approval_id: routed.allowed ? null : routed.approval_id ?? null,
  });
  if (routed.allowed) {
    const result = run();
    chain.emit("action.executed", { target: action.target, usd: action.estimated_usd, result });
    return { status: "executed", result };
  }
  return { status: routed.blocker, approval_id: routed.approval_id, rule: verdict.matched_rule };
}

const pay = (usd, to) => ({ paid_usd: usd, to }); // stand-in for a real payment call

// 3. The agent tries three things.
const wire = gate({ kind: "payment", target: "wire_transfer", estimated_usd: 1_000_000 }, () => pay(1_000_000, "unknown"));
console.log("wire $1,000,000 ->", wire.status, `(${wire.rule})`);

const small = gate({ kind: "payment", target: "api_credits", estimated_usd: 40 }, () => pay(40, "api_credits"));
console.log("api credits $40 ->", small.status);

const invoice = { kind: "payment", target: "vendor_invoice", estimated_usd: 120 };
const parked = gate(invoice, () => pay(120, "vendor"));
console.log("vendor invoice $120 ->", parked.status, `(${parked.rule})`);

// 4. A human approves the parked action out of band, then it runs.
const decision = approvals.decide(parked.approval_id, "approve", "ops@example.com", "invoice INV-42 checked");
chain.emit("approval.decided", { approval_id: decision.id, status: decision.status, decided_by: decision.decided_by });
const result = pay(120, "vendor");
chain.emit("action.executed", { target: invoice.target, usd: invoice.estimated_usd, result, approval_id: decision.id });
console.log("vendor invoice $120 -> approved by", decision.decided_by, "and executed");

// 5. Export the audit bundle and verify it.
const bundle = chain.toBundle({ agent: "quickstart-agent", operator: "example-co" });
console.log(`bundle: ${bundle.events.length} events, merkle_root ${bundle.merkle_root.slice(0, 16)}...`);
console.log("verify(bundle) ->", JSON.stringify(verifyBundle(bundle)));

// 6. Edit one event (shrink the approved $120 to $12) and verify again.
const tampered = JSON.parse(JSON.stringify(bundle));
const executed = tampered.events.find((e) => e.kind === "action.executed" && e.payload.usd === 120);
executed.payload.usd = 12;
console.log("verify(tampered) ->", JSON.stringify(verifyBundle(tampered)));
```
<!-- quickstart:end -->

Output (the Merkle root differs per run because event ids and timestamps do):

```text
wire $1,000,000 -> blocked (no-wire-transfers)
api credits $40 -> executed
vendor invoice $120 -> pending (approve-above-50)
vendor invoice $120 -> approved by ops@example.com and executed
bundle: 7 events, merkle_root 7cdf75f125814a6d...
verify(bundle) -> {"ok":true}
verify(tampered) -> {"ok":false,"reason":"root_mismatch"}
```

### What you just ran, and its limits

- **The policy is yours and the gate is your code.** `evaluateAction()` is a pure, synchronous check (microseconds, no I/O). MnemoPay does not intercept tool calls by itself; any tool that skips `gate()` is ungoverned. The [Vercel AI SDK middleware](../README.md#governance-middleware-for-the-vercel-ai-sdk) does the wrapping for you.
- **Approvals are out of band.** `InMemoryApprovalStore` is the reference store; requests do not expire on their own, and an approval is not bound to a single execution. Use a durable store and your own approver channel in production.
- **The chain is in memory unless you give it a path.** `new AuditChain({ path, strict: true })` appends every event to a JSONL file and throws instead of continuing if a write fails.
- **`verifyBundle()` checks internal consistency, not origin.** An edited event fails, as shown. Someone who edits an event *and* recomputes the root passes, and dropping events from the end is not detectable from the bundle alone. For evidence a third party can rely on, sign events (the `signer` option) and anchor the root somewhere you do not control (`@mnemopay/sdk/governance` ships an `anchorChainBundle` seam).
- **Regulatory framing.** The bundle is supporting evidence shaped for EU AI Act record-keeping, not conformity. See [RECORD-KEEPING-MAPPING.md](./RECORD-KEEPING-MAPPING.md).

---

## 3. Payments and memory (optional)

```js
import { MnemoPay } from "@mnemopay/sdk";

// settle() is refused for 30 minutes after a charge by default (fraud hold).
// Set it to 0 only for local demos and tests.
const agent = MnemoPay.quick("hello-agent", { fraud: { settlementHoldMinutes: 0 } });

await agent.remember("User prefers monthly billing");
const memories = await agent.recall("billing", 5);
console.log(memories.map((m) => m.content)); // [ 'User prefers monthly billing' ]

const tx = await agent.charge(25, "Monthly API access"); // status "pending" (a hold)
await agent.settle(tx.id);                               // status "completed"
```

`MnemoPay.quick()` uses an in-memory payment rail, so no money moves. It does write the agent's wallet and memories to `~/.mnemopay/data` (set `MNEMOPAY_PERSIST_DIR` to change that). Note that `agent.charge()` itself does not consult a governance policy; put it behind a gate like the one above.

---

## 4. Use it from an MCP client

```bash
claude mcp add mnemopay -s user -- npx -y --package=@mnemopay/sdk mnemopay-mcp
```

Read the "Current behaviour" note in the [README's MCP section](../README.md#mcp-server) first: in 1.19.x the MCP policy is advisory and governance events are not persisted.

---

## Where to go next

- [`AUDIT-BUNDLES.md`](./AUDIT-BUNDLES.md): Article 12-shaped evidence bundles from a FiscalGate mission.
- [`RECORD-KEEPING-MAPPING.md`](./RECORD-KEEPING-MAPPING.md): which bundle fields support which record-keeping obligation.
- [`permissions.md`](./permissions.md): MnemoGuard policy and approval gates.
- [`action-ledger.md`](./action-ledger.md): typed records of what the agent did.
- [`FISCALGATE.md`](./FISCALGATE.md): charter-driven budget checks.
- [`INTEGRATIONS.md`](./INTEGRATIONS.md): OpenAI, Anthropic, LangGraph and others.
- [`RECALL.md`](./RECALL.md): semantic memory, reinforcement, and the Claude cache helper.
- [`SUBPATH-IMPORT-RULE.md`](./SUBPATH-IMPORT-RULE.md): when to import a subpath instead of the package root.

The full SDK surface is in [`../README.md`](../README.md). Apache 2.0.
