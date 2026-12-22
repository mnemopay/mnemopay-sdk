# Examples

Runnable snippets for `@mnemopay/sdk`. All examples use `npx tsx` from the repo root.

| # | File | What it shows |
|---|------|----------------|
| **00** | **[governance-quickstart.mjs](./governance-quickstart.mjs)** | **Policy -> blocked action -> approval -> audit bundle -> verify. Run with `node` after `npm run build`; CI runs it.** |
| 01 | [01-quick-start.ts](./01-quick-start.ts) | Memory + charge + settle in 5 lines |
| 02 | [02-openai-middleware.ts](./02-openai-middleware.ts) | OpenAI client with auto-recall |
| 03 | [03-anthropic-middleware.ts](./03-anthropic-middleware.ts) | Anthropic client with auto-recall |
| 04 | [04-langgraph-agent.ts](./04-langgraph-agent.ts) | LangGraph tools |
| 05 | [05-agents-hiring-agents.ts](./05-agents-hiring-agents.ts) | Multi-agent payments |
| 06 | [06-production.ts](./06-production.ts) | Production-shaped setup |
| 07 | [07-recall-anchor.ts](./07-recall-anchor.ts) | Ed25519 memory anchoring |
| **08** | **[08-invoice-collector.ts](./08-invoice-collector.ts)** | **Governed skill + approvals + action ledger** |
| 10 | [10-usage-loop.ts](./10-usage-loop.ts) | Repeated real work loop to build reputation/credit history |
| 11 | [11-claude-cache-benchmark.ts](./11-claude-cache-benchmark.ts) | Claude prompt cache savings benchmark (40-60%+ bill reduction on recall-heavy sessions) |
| **12** | **[12-swarm-catalog-demo.ts](./12-swarm-catalog-demo.ts)** | **Catalog → Swarm → audit JSONL → ledger receipt** |

## Invoice Collector (recommended for trust stack demo)

```bash
npx tsx examples/08-invoice-collector.ts
```

Shows MnemoSkills permissions, policy approval gates, and Merkle-backed action ledger — the pattern for any agent that touches money.

See also: [docs/permissions.md](../docs/permissions.md) · [docs/action-ledger.md](../docs/action-ledger.md)
