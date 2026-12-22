// Governance quickstart: policy -> blocked action -> approval -> audit bundle -> verify.
//
//   npm install @mnemopay/sdk
//   node governance-quickstart.mjs
//
// Runs offline. No API keys, no money moves. CI runs this exact file (from the repo
// and from a packed tarball), so if it stops working the build fails.
//
// What this shows, honestly:
// - MnemoPay does not intercept your agent's tools by itself. The gate is the
//   `gate()` function below: your code calls evaluateAction() before acting and
//   refuses when the verdict says so.
// - verifyBundle() proves the bundle is internally consistent (an edited event no
//   longer matches the Merkle root). It does not prove who produced the bundle:
//   someone who edits an event AND recomputes the root passes. For evidence a third
//   party can trust, sign events (AuditChain's `signer` option) and anchor the root
//   outside your own systems (see docs/AUDIT-BUNDLES.md).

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
