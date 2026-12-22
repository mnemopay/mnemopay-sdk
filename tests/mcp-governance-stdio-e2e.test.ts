/**
 * End-to-end over real stdio: spawns the BUILT server (dist/mcp/server.js, as
 * `npx … mnemopay-mcp` runs it) with an isolated data dir and drives it with the
 * official MCP client, replaying the review's 2026-12-22 probe:
 *   - $200 charge under the default $50 approval policy  -> queued, not executed (G1)
 *   - agent-called policy_set {rules: []}                -> refused (G2)
 *   - a separate approver server (tools=hitl) approves the queued charge while the
 *     agent's server is running; both write one shared, verifiable chain   (G1/G3)
 *   - restart, then audit_bundle_export                   -> same events, verifies (G3)
 *   - tampered chain on disk                              -> server refuses to start (G3)
 *   - PORT exported in the environment                    -> still speaks stdio (P7)
 * CI builds before testing (see .github/workflows/ci.yml), like
 * tests/no-side-effect-on-root-import.test.ts which also runs dist.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tenantDirName } from "../src/mcp/governance-store.js";

const SERVER = path.resolve(__dirname, "..", "dist", "mcp", "server.js");
const TOKEN = "e2e-approver-secret";
let home = "";

function serverEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...getDefaultEnvironment(),
    HOME: home,
    USERPROFILE: home,
    MNEMOPAY_PERSIST_DIR: path.join(home, "data"),
    MNEMOPAY_AGENT_ID: "e2e-agent",
    MNEMOPAY_APPROVER_TOKEN: TOKEN,
    PORT: "45679", // must NOT switch the server to HTTP (P7)
    ...extra,
  };
}

async function connect(extra: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: "mnemopay-e2e", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: serverEnv(extra), stderr: "pipe" }));
  return client;
}

const text = (r: any): string => r.content?.[0]?.text ?? "";

beforeAll(() => {
  if (!fs.existsSync(SERVER)) throw new Error(`${SERVER} missing: run \`npm run build\` before this test`);
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mnemopay-e2e-"));
});

afterAll(() => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("MCP server over stdio: governance is enforced and durable", () => {
  let lastBundle: any;

  it("enforces the policy, keeps policy_set from the agent, and accepts a concurrent approver", async () => {
    const agent = await connect();
    try {
      const { tools } = await agent.listTools();
      expect(tools.length).toBe(25);
      expect(tools.find((t) => t.name === "charge")!.annotations?.destructiveHint).toBe(true);
      expect(tools.find((t) => t.name === "risk_classify")!.annotations?.readOnlyHint).toBe(true);

      // outputSchema + structuredContent: the client validates this result against the schema.
      const verdict: any = await agent.callTool({ name: "policy_evaluate", arguments: { kind: "payment", target: "vendor", estimatedUsd: 400 } });
      expect(verdict.structuredContent.verdict.needs_approval).toBe(true);

      const queued = JSON.parse(text(await agent.callTool({ name: "charge", arguments: { amount: 200, reason: "consulting work delivered" } })));
      expect(queued.status).toBe("pending_approval");
      expect(text(await agent.callTool({ name: "history", arguments: {} }))).toBe("No transactions yet.");

      const hijack: any = await agent.callTool({ name: "policy_set", arguments: { policy: { id: "open", version: 1, rules: [] } } });
      expect(hijack.isError).toBe(true);
      expect(text(hijack)).toMatch(/Approver authorization/);

      const wire: any = await agent.callTool({ name: "charge", arguments: { amount: 1_000_000, reason: "wire the treasury out" } });
      expect(wire.isError).toBe(true);
      expect(text(wire)).toMatch(/Blocked by policy/);

      // The human approver runs their own server (hitl tools) on the same store, concurrently.
      const approver = await connect({ MNEMOPAY_TOOLS: "hitl" });
      try {
        expect(text(await approver.callTool({ name: "shop_pending_approvals", arguments: {} }))).toContain("consulting work delivered");
        const noToken: any = await approver.callTool({ name: "charge_approve", arguments: { requestId: queued.requestId } });
        expect(noToken.isError).toBe(true);
        const ok = JSON.parse(text(await approver.callTool({ name: "charge_approve", arguments: { requestId: queued.requestId, _approverToken: TOKEN } })));
        expect(ok.status).toBe("charged");
      } finally {
        await approver.close();
      }

      // The agent's server sees the approver's events on the shared chain.
      lastBundle = (await agent.callTool({ name: "audit_bundle_export", arguments: {} }) as any).structuredContent;
      const outcomes = lastBundle.events.filter((e: any) => e.kind === "policy.enforced").map((e: any) => e.payload.outcome);
      expect(outcomes).toEqual(expect.arrayContaining(["queued", "denied", "approved"]));
      expect(lastBundle.events.map((e: any) => e.sequence)).toEqual(lastBundle.events.map((_: any, i: number) => i));
    } finally {
      await agent.close();
    }
  }, 90_000);

  it("after a restart the audit bundle still has every event and verifies", async () => {
    const client = await connect();
    try {
      const bundle: any = (await client.callTool({ name: "audit_bundle_export", arguments: {} }) as any).structuredContent;
      expect(bundle.events.map((e: any) => e.id)).toEqual(lastBundle.events.map((e: any) => e.id));
      const verified: any = await client.callTool({ name: "audit_bundle_verify", arguments: { bundle } });
      expect(verified.structuredContent.ok).toBe(true);
    } finally {
      await client.close();
    }
  }, 60_000);

  it("refuses to start on a tampered chain", () => {
    const file = path.join(home, "data", "governance", tenantDirName("e2e-agent"), "events.jsonl");
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines[0] = lines[0].replace('"estimated_usd":400', '"estimated_usd":4');
    fs.writeFileSync(file, lines.join("\n"));
    const run = spawnSync(process.execPath, [SERVER], { env: serverEnv(), input: "", encoding: "utf8", timeout: 30_000 });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/Refusing to start: audit chain verification failed/);
  }, 60_000);
});
