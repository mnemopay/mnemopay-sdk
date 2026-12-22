/**
 * Docs that can't rot: the governance quickstart in docs/QUICKSTART.md and the
 * README hero are pinned to examples/governance-quickstart.mjs, and that file is
 * executed here against the BUILT package (dist/), resolved through the package's
 * own `exports` map exactly as a user's `import ... from "@mnemopay/sdk/governance"`
 * would be. CI builds before testing. `npm run smoke:packed` runs the same file
 * against a packed tarball installed in an empty directory.
 *
 * Also pins the MCP launch commands: every documented `npx` form must name a bin
 * the package actually declares (the README and the Claude Code plugin shipped
 * `npx -y @mnemopay/sdk`, which failed with "could not determine executable to
 * run" until the `sdk` bin alias existed).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, it, expect } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8").replace(/\r\n/g, "\n");
const EXAMPLE = "examples/governance-quickstart.mjs";

/** Example body from the import statement on (the header comment is not copied into docs). */
function exampleBody(): string {
  const src = read(EXAMPLE);
  return src.slice(src.indexOf("import {"));
}

describe("governance quickstart (docs pinned to an executed example)", () => {
  it("docs/QUICKSTART.md embeds the example verbatim", () => {
    const doc = read("docs/QUICKSTART.md");
    const begin = doc.indexOf("```js\n", doc.indexOf("<!-- quickstart:begin"));
    const end = doc.indexOf("```\n<!-- quickstart:end -->");
    expect(begin).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(begin);
    expect(doc.slice(begin + "```js\n".length, end)).toBe(exampleBody());
  });

  it("every code line in the README hero excerpt exists in the example", () => {
    const readme = read("README.md");
    const start = readme.indexOf("// Excerpt of examples/governance-quickstart.mjs");
    expect(start).toBeGreaterThan(-1);
    const block = readme.slice(start, readme.indexOf("```", start));
    const norm = (l: string) => l.replace(/\s+\/\/.*$/, "").trim();
    const exampleLines = new Set(exampleBody().split("\n").map(norm));
    const missing = block
      .split("\n")
      .map(norm)
      .filter((l) => l && !l.startsWith("//") && l !== "}" && !exampleLines.has(l));
    expect(missing).toEqual([]);
  });

  it("runs against the built package and prints the documented verdicts", () => {
    expect(existsSync(path.join(ROOT, "dist", "governance", "index.js")), "run `npm run build` first").toBe(true);
    const r = spawnSync(process.execPath, [EXAMPLE], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const lines = r.stdout.trim().split(/\r?\n/);
    expect(lines).toEqual([
      "wire $1,000,000 -> blocked (no-wire-transfers)",
      "api credits $40 -> executed",
      "vendor invoice $120 -> pending (approve-above-50)",
      "vendor invoice $120 -> approved by ops@example.com and executed",
      "bundle: 7 events, signed by our key",
      "verify(bundle) -> ok (v2, signed: true)",
      "edited event -> FAILED: root_mismatch",
      "truncated -> FAILED: count_mismatch",
      "signature stripped -> FAILED: missing_bundle_signature",
      "re-signed by another key -> FAILED: untrusted_signer",
    ]);
  });
});

describe("documented MCP launch commands resolve to a declared bin", () => {
  const pkg = JSON.parse(read("package.json"));

  it("`npx @mnemopay/sdk` has a bin to pick (`sdk`, the unscoped package name) and it is the MCP server", () => {
    expect(pkg.bin.sdk).toBe("dist/mcp/server.js");
    expect(pkg.bin["mnemopay-mcp"]).toBe("dist/mcp/server.js");
  });

  it("the Claude Code plugin launches a declared bin", () => {
    const cfg = JSON.parse(read("claude-plugin/.mcp.json")).mcpServers.mnemopay;
    expect(cfg.command).toBe("npx");
    const pkgArg = cfg.args.find((a: string) => a.startsWith("--package="));
    expect(pkgArg).toBe("--package=@mnemopay/sdk");
    const binName = cfg.args[cfg.args.length - 1];
    expect(Object.keys(pkg.bin)).toContain(binName);
  });

  it("README and QUICKSTART no longer document `npx @mnemopay/sdk init` (the server has no `init`)", () => {
    for (const f of ["README.md", "docs/QUICKSTART.md", "claude-plugin/README.md"]) {
      expect(read(f)).not.toMatch(/npx (-y )?@mnemopay\/sdk init/);
    }
  });
});
