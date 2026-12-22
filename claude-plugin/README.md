# MnemoPay Claude Code Plugin

Governance and audit tools for agents that take consequential actions: policy verdicts, spend tracking, an opt-in human approval queue for charges (the `hitl` tool group, e.g. `MNEMOPAY_TOOLS=essentials,hitl`), an agent reputation score, and memories with integrity checks. Governance events go into a hash-chained audit log you can export and verify as an EU AI Act Article 12-shaped evidence bundle (supporting evidence, not conformity).

> **Enforcement depends on the server version.** In 1.19.x the MCP `charge`/`settle`/`refund` tools do not consult the active policy (`policy_evaluate` is advisory), the agent can call `policy_set`, and governance events live in memory only, so they are lost when the server restarts. From 2.0.0, money-moving tools are checked against the policy before they run (blocked, or queued for approval), `policy_set` needs `MNEMOPAY_APPROVER_TOKEN` and is disabled without it, and the governance chain is persisted and verified on load.

## Skills

| Skill | Command | What it does |
|-------|---------|-------------|
| charge | `/mnemopay:charge` | Bill agents for API calls or tool usage |
| balance | `/mnemopay:balance` | Check agent balance and financial status |
| shop | `/mnemopay:shop` | Search products, buy with escrow protection |
| fico | `/mnemopay:fico` | Agent Credit Score (300-850) and reputation |
| remember | `/mnemopay:remember` | Store data in hash-chained persistent memory |
| recall | `/mnemopay:recall` | Search and retrieve stored memories |
| history | `/mnemopay:history` | View transaction history and spending |
| settle | `/mnemopay:settle` | Finalize pending transactions, release escrow |

## Setup

The plugin bundles the MnemoPay MCP server. No additional configuration needed — install the plugin and the server runs automatically via `npx -y --package=@mnemopay/sdk mnemopay-mcp`.

### Optional environment variables

For real payment rails (defaults to mock/sandbox):

- `STRIPE_SECRET_KEY` — Stripe payments
- `PAYSTACK_SECRET_KEY` — Paystack payments (NGN)
- `MNEMOPAY_PAYMENT_RAIL` — `stripe`, `paystack`, or `mock`
- `MNEMOPAY_COMMERCE_PROVIDER` — `firecrawl`, `shopify`, or `mock`

## Examples

```
/mnemopay:charge 0.50 for image generation
/mnemopay:balance
/mnemopay:shop wireless headphones under $50
/mnemopay:fico
/mnemopay:remember Jerry prefers Paystack for NGN transactions
/mnemopay:recall payment preferences
/mnemopay:history last 7 days
/mnemopay:settle
```

## License

Apache-2.0
