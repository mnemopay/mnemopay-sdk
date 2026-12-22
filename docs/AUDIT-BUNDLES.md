# AUDIT-BUNDLES — Article 12-shaped evidence in one call

**What this is, and isn't.** The EU AI Act requires high-risk AI systems to be *able* to record events automatically (Art. 12), and providers and deployers to keep the logs they control for at least six months (Arts. 19 and 26(6)). Those obligations apply from **2 Dec 2027** for Annex III systems and **2 Aug 2028** for Annex I systems under the Digital Omnibus, and only to high-risk uses; a general-purpose agent is not high-risk by default. The Act prescribes no log format, hash chain or signature, and no harmonised logging standard exists yet. A MnemoPay bundle is therefore **supporting evidence** for those record-keeping duties, not a conformity assessment. [`RECORD-KEEPING-MAPPING.md`](./RECORD-KEEPING-MAPPING.md) maps each field to the obligation it supports.

MnemoPay produces the bundle directly from a finished FiscalGate mission, with no extra logging code.

`buildArticle12Bundle()` is the single entry point. It returns a set of files (mission metadata, every audit event, a hash-chain digest sequence, a manifest) plus a bundle-wide SHA-256 fingerprint. You write the files to your archive, keep them for your retention period, hand them over when an authority or auditor asks, and re-check integrity later by re-checksumming.

---

## End-to-end example

```ts
import {
  validateCharter,
  runMission,
  MerkleAudit,
  buildArticle12Bundle,
} from "@mnemopay/sdk/governance";
import { writeFile, mkdir } from "node:fs/promises";

const charter = validateCharter({
  name: "weekly-research-digest",
  goal: "Summarize the week's AI agent news.",
  budget: { maxUsd: 5, approvalThresholdUsd: 2 },
  agents: [{ role: "research", model: "claude-sonnet-4-7" }],
  outputs: ["digest.md"],
  compliance: { article12: true },
});

const audit = new MerkleAudit();

const result = await runMission({
  charter,
  payments: yourPayments,
  agents: yourAgents,
  audit: {
    record:   (e, d) => audit.record(e, d),
    finalize: () => audit.finalize(),
  },
});

// One call. Deterministic. No filesystem I/O.
const bundle = buildArticle12Bundle({
  charter,
  result,
  audit,
  retentionMonths: 6,           // default: the Arts. 19 / 26(6) floor; sector law may require longer
  operatorId: "acme-corp-eu",
});

// Persist
await mkdir("./audit-bundles/2026-05-17", { recursive: true });
for (const f of bundle.files) {
  await writeFile(`./audit-bundles/2026-05-17/${f.path}`, f.body);
}

console.log("bundle digest:", bundle.bundleSha256);
// → a3f29c... — record this in your compliance log.
```

The mission ran, MnemoPay recorded each event in the hash chain, and the bundle drops out the other end with checksums. Retention, access and chain-of-custody are still yours (see the last section).

---

## What's in the bundle

`buildArticle12Bundle()` returns an `Article12Bundle`:

```ts
interface Article12Bundle {
  files: Array<{ path: string; body: string; sha256: string }>;
  bundleSha256: string;
}
```

Five files, deterministic order:

| File             | Contents                                                            |
| ---------------- | ------------------------------------------------------------------- |
| `mission.json`   | Charter summary, mission result, retention window, legal basis      |
| `events.json`    | Every audit event in chain order                                    |
| `events.csv`     | Same events flattened for spreadsheet review                        |
| `chain.txt`      | Hash-chain digest sequence — one hash per line                      |
| `manifest.json`  | Per-file SHA-256 + bundle version + retention policy                |

`bundleSha256` is `sha256( sorted("path|sha256\n" for each file) )` — re-derivable at any future date.

`mission.json` includes a `retention.retainUntil` ISO timestamp computed from `retentionMonths` so your archival system knows when (or whether) the record can be deleted. The default is 6 months: the floor in Arts. 19 and 26(6), not a ceiling. Financial-services firms keep these logs under their sector record-keeping rules, and other regimes set longer periods (for example Colorado SB26-189 requires records for at least 3 years).

`retention.legalBasis` is a plain-language label, not a legal opinion. From 2.0.0 it reads "Supporting evidence for EU AI Act Article 12 record-keeping (retention under Arts. 19 and 26(6): at least six months). Not a conformity assessment." (1.19.x and earlier wrote "EU AI Act Article 12 — automatic logging requirement".) Because it is inside `mission.json`, the change alters `bundleSha256` for otherwise identical input.

---

## Verifying a bundle later

```ts
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

async function verifyBundle(dir: string, expectedDigest: string) {
  const manifest = JSON.parse(await readFile(`${dir}/manifest.json`, "utf8"));
  for (const { path, sha256 } of manifest.files) {
    const body = await readFile(`${dir}/${path}`, "utf8");
    const actual = createHash("sha256").update(body).digest("hex");
    if (actual !== sha256) throw new Error(`tampered: ${path}`);
  }
  // Bundle-wide digest re-derivation. The digest also covers manifest.json itself,
  // which manifest.files cannot list, so add it here.
  const manifestBody = await readFile(`${dir}/manifest.json`, "utf8");
  const entries = [
    ...manifest.files,
    { path: "manifest.json", sha256: createHash("sha256").update(manifestBody).digest("hex") },
  ];
  const recomputed = createHash("sha256").update(
    entries
      .sort((a: any, b: any) => a.path.localeCompare(b.path))
      .map((f: any) => `${f.path}|${f.sha256}`)
      .join("\n")
  ).digest("hex");
  if (recomputed !== expectedDigest) throw new Error("bundle digest mismatch");
}
```

(Earlier versions of this page left `manifest.json` out of the recomputation, so the check failed on every genuine bundle.)

The chain in `chain.txt` is the audit-side proof: every event in `events.json` re-hashes to the next entry, so editing a recorded event breaks the chain at that event and `MerkleAudit.fromJSON({ events, chain }).verify()` returns `false`. Know the limits:

- **Truncation is not detectable from the bundle alone.** Dropping events from the end leaves a shorter chain that still verifies. Record `bundleSha256` (or the last chain hash) somewhere outside your own control if you need to detect that.
- **Whoever holds the data can regenerate a consistent chain.** Nothing in this mission bundle is signed, so the chain shows the contents are self-consistent, not who produced them. If you need signed evidence, record the mission's events in an `AuditChain({ signingKey })` as well (2.0.0+): its v2 bundles carry an Ed25519 signature, and `verifyBundle(bundle, { trustedSigners: [did] })` rejects edited, truncated, unsigned and re-signed copies. See [QUICKSTART](./QUICKSTART.md).
- **`mission.json`'s `chainVerified` is computed in-process.** Re-verify from `events.json` + `chain.txt` (as above) rather than trusting the flag.

---

## What the bundle does not do for you

The bundle is **evidence**, not the obligation itself. You're still responsible for:

- **Classification**. Whether your system is high-risk at all (Annex I / Annex III) decides whether Arts. 12, 19 and 26 apply.
- **Retention**. Persist the bundle for at least `retentionMonths`, longer where sector law requires. Cold storage is fine.
- **Access**. Authorities can request logs; have a documented process.
- **Chain-of-custody**. Store `bundleSha256` somewhere a third party can rely on (a signed log, a transparency service, an on-chain anchor). MnemoPay's hash chain proves the contents are self-consistent, not the chain-of-custody.

MnemoPay's role ends at "the bundle is deterministic, re-checkable, and reproducible from the mission record." Everything downstream is your archive policy.

---

## Related

- [`FISCALGATE.md`](./FISCALGATE.md) — how the audit chain is built during a mission.
- [`src/governance/article12.ts`](../src/governance/article12.ts) — full implementation, ~140 LOC.
- [`src/governance/audit.ts`](../src/governance/audit.ts) — `MerkleAudit` class.
