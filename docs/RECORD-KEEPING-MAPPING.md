# Record-keeping mapping: bundle fields → obligations they support

> **Supporting evidence, not conformity.** This page shows which fields in MnemoPay's audit outputs can *support* record-keeping obligations. It is not legal advice and not a conformity assessment. Using MnemoPay does not by itself make a system compliant with anything: you decide whether a regime applies to you, what to log, how long to keep it, and who may see it.

## Where the law stands (as of December 2026)

- **Scope.** The EU AI Act's record-keeping articles apply to **high-risk** AI systems only: Annex I product-safety systems and Annex III uses (employment, credit scoring, essential services, education, biometrics, law enforcement, migration, justice). A general-purpose agent (coding, shopping, payments) is not high-risk by default. It becomes high-risk only when deployed for an Annex III purpose.
- **Dates.** Under the Digital Omnibus on AI (Regulation (EU) 2026/1744), the high-risk obligations, including Arts. 12, 19 and 26, apply from **2 December 2027** for Annex III systems and **2 August 2028** for Annex I systems. The original 2 August 2026 date no longer applies to them. These dates come from secondary sources and from the Act-reproduction pages linked below; the regulation's EUR-Lex text was not retrieved when this page was written.
- **No format is prescribed.** Article 12 requires the *capability* to log events automatically over the system's lifetime and names the purposes the logs must serve. Only remote biometric identification systems (Art. 12(3)) have a minimum field list. Nothing in the Act requires hash chains, Merkle trees or signatures.
- **No harmonised standard yet.** prEN 18229-1, the CEN-CENELEC draft carrying the Art. 12 logging content, was rejected at public enquiry in August 2026. ISO/IEC 24970 (AI system logging) was still at ballot in autumn 2026. There is nothing to claim conformity *to*.

## MnemoPay's two evidence formats

| Format | Produced by | Shape |
|---|---|---|
| **Chain bundle** | `AuditChain.toBundle()` (`@mnemopay/sdk/governance`), the MCP `audit_bundle_export` tool, the Vercel AI SDK middleware | `{ version, built_at, meta, events[], merkle_root }`; each event `{ id, sequence, occurred_at, kind, payload, parent_id?, signature? }` |
| **Article 12-shaped mission bundle** | `buildArticle12Bundle()` from a FiscalGate mission + `MerkleAudit` | `mission.json`, `events.json`, `events.csv`, `chain.txt`, `manifest.json`, plus `bundleSha256` |

The typed action record from `ActionLedger` (`@mnemopay/sdk/governance/action-ledger`) lands in a chain bundle as events and carries `agent_id`, `intent`, `plan`, `risk`, `tools_used`, `memories_used`, `files_accessed`, `sites_visited`, `approvals`, `cost_usd`, `result`, `error`, `started_at`, `ended_at`.

## Mapping

| Obligation (what it asks for) | Fields that can support it | Gaps you must fill |
|---|---|---|
| **EU AI Act Art. 12(1)**: the system technically allows automatic recording of events over its lifetime | Every governed step emits an event with `occurred_at` and a monotonic `sequence` (chain bundle) or `ts` (mission bundle) without extra logging code. | Only steps that pass through MnemoPay are recorded. A tool call that bypasses your gate leaves no trace. "Lifetime" needs a persisted chain (`AuditChain({ path, strict: true })`); the default chain is in memory, and the MCP server's governance chain is in memory in 1.19.x. |
| **Art. 12(2)(a)**: events relevant to identifying situations that may present a risk (Art. 79(1)) or a substantial modification | Policy verdict events carrying the matched rule id and reason (`blocked`, `needs_approval`), emitted by the Vercel AI middleware, the MCP governance tools, or your own gate; `policy.set` events with policy id and version; `risk` on action records; `classifyRisk` tier. | Which situations count as risk for *your* system is your risk-management decision (Art. 9). Model or system changes are only recorded if you emit an event for them. |
| **Art. 12(2)(b)**: events that facilitate post-market monitoring (Art. 72) | Chain bundles over time: verdict counts per rule, approvals vs. rejections, `cost_usd`, `error` on failed actions. | Aggregation and the post-market monitoring plan itself are yours. |
| **Art. 12(2)(c)**: events that support deployers monitoring operation (Art. 26(5)) | Approval requests and decisions (`approval_id`, `status`, `decided_by`, `decided_at`, notes); `action.executed` events; `meta.agent` / `operator` in the bundle. | `decided_by` is a free string in `InMemoryApprovalStore`; bind it to an authenticated identity in your approver channel. |
| **Art. 12(3)**: minimum fields for remote biometric identification systems | Not covered. MnemoPay has no notion of reference databases or biometric matches. | Out of scope. |
| **Art. 19(1) / Art. 26(6)**: providers and deployers keep the logs under their control for a period appropriate to the purpose, **at least six months**, subject to data-protection law | `mission.json` → `retention.months`, `retention.retainUntil`; `manifest.json` → `retentionMonths`. JSONL chains (`path` option) are append-only files you can archive. | MnemoPay does not store, rotate, delete or legally hold anything for you. Retention, deletion after `retainUntil`, and GDPR minimisation are your archive policy. Prompts and tool inputs are hashed, not stored, by the Vercel AI middleware unless you pass `redact: false`. |
| **Art. 19(2) / 26(6)**: financial institutions keep the logs as part of their financial-services documentation | Same fields; bundles are plain JSON/CSV you can file into existing records systems. | Sector retention periods (often years) apply instead of the six-month floor. |
| **Integrity of the record** (not required by the Act; supports Art. 12's traceability purpose and Art. 15 robustness expectations) | `merkle_root` + `verifyBundle()` (chain bundle); `chain.txt` + `MerkleAudit.verify()`; per-file SHA-256 + `bundleSha256` (mission bundle). An edited event fails verification. | Not detected from the bundle alone: dropping events from the end, or someone who edits an event and recomputes the root. Events are unsigned unless you pass a `signer`. Anchor `merkle_root` / `bundleSha256` with a party you do not control to get evidence others can rely on. |
| **UK FCA, Personal AI agents (30 Nov 2026)**: good practice is to "record an AI agent's identity, authority and actions" (no new rules) | Identity: `agent_id`, `meta.agent`, optional DID from `@mnemopay/sdk/identity`. Authority: the policy id/version and matched rule on each verdict, approval records. Actions: `action.executed` events, action records. | The FCA page sets no format or retention period; existing SM&CR and Consumer Duty rules apply. |
| **Colorado SB26-189**: developers and deployers retain records needed to demonstrate compliance for **at least 3 years** | Set `retentionMonths: 36` on mission bundles; archive chain JSONL for the same period. | What must be in the records is defined by the act and the Colorado AG's rules, not by MnemoPay. |

## Sources

- EU AI Act text as reproduced at artificialintelligenceact.eu: [Art. 12](https://artificialintelligenceact.eu/article/12/), [Art. 19](https://artificialintelligenceact.eu/article/19/), [Art. 26](https://artificialintelligenceact.eu/article/26/) (these pages show the Omnibus dates).
- Digital Omnibus dates: [Gibson Dunn, 27 May 2026](https://www.gibsondunn.com/eu-ai-act-omnibus-agreement-postponed-high-risk-deadlines-and-other-key-changes/); [regulation-ai.eu Omnibus page](https://www.regulation-ai.eu/en/omnibus/). Secondary sources; sources disagree on the formal adoption date.
- Standards status: [AI Standardisation Watch, Ed. 16, Sept 2026](https://krogrules.com/news/edition-16-september-2026) (secondary).
- [FCA, "Personal AI agents: good practice and areas for improvement", 30 Nov 2026](https://www.fca.org.uk/publications/good-and-poor-practice/personal-ai-agents).
- [Colorado General Assembly, SB26-189](https://leg.colorado.gov/bills/sb26-189).

Last reviewed: 2026-12-22. Regulation moves; check the dates before relying on them.
