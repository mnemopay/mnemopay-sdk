# MnemoPay Claude Code Plugin

Governance and audit tools for agents that take consequential actions: policy verdicts, spend tracking, an opt-in human approval queue for charges (the `hitl` tool group, e.g. `MNEMOPAY_TOOLS=essentials,hitl`), an agent reputation score, and memories with integrity checks. Governance events go into a hash-chained audit log you can export and verify as an EU AI Act Article 12-shaped evidence bundle (supporting evidence, not conformity).

> **Enforcement (2.0.0).** Money-moving tools (`charge`, `settle`, `refund`, `charge_request`, `payout_create`, `shop_*` purchases) are checked against the active policy before they run and fail closed: blocked calls are refused, calls that need approval are queued as `pending_approval`. `policy_set`, `charge_approve` and `charge_reject` need `MNEMOPAY_APPROVER_TOKEN` and are disabled without it. The governance chain and policy are persisted per tenant and verified on load, and `audit_bundle_export` returns bundles signed with a per-tenant key.
>
> **Changed from 1.19.x:** the policy used to be advisory, the agent could call `policy_set` itself, governance events were lost on restart, and exports were unsigned.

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

Install in Claude Code:

```
/plugin install mnemopay --marketplace mnemopay/mnemopay-sdk
```

The plugin bundles the MnemoPay MCP server. No additional configuration needed — install the plugin and the server runs automatically via `npx -y --package=@mnemopay/sdk mnemopay-mcp`.

### Optional environment variables

For real payment rails (defaults to mock/sandbox):

- `STRIPE_SECRET_KEY` — Stripe payments
- `PAYSTACK_SECRET_KEY` — Paystack payments (NGN)
- `MNEMOPAY_PAYMENT_RAIL` — `stripe`, `paystack`, or `mock`
- `MNEMOPAY_COMMERCE_PROVIDER` — `firecrawl`, `shopify`, or `mock`

With `MNEMOPAY_PAYMENT_RAIL=stripe`, add `"--package=stripe"` before `"mnemopay-mcp"` in `.mcp.json`: since 2.0.0 `stripe` is an optional peer and is not installed with the SDK.

For approvals and policy changes (2.0.0):

- `MNEMOPAY_APPROVER_TOKEN` — the human approver's secret for `policy_set`, `charge_approve`, `charge_reject`. Keep it out of the agent's context: whoever can pass it can approve.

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
