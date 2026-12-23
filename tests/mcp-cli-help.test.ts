// `npx @mnemopay/sdk --help` used to start the stdio server (a silent "hang" in a
// terminal). --help / --version must print and exit.
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { cliInfoRequest, cliUsage } from "../src/mcp/server.js";

const pkg = require("../package.json") as { version: string };

describe("mcp CLI --help / --version", () => {
  it("detects the flags only after the script path", () => {
    expect(cliInfoRequest(["node", "server.js", "--help"])).toBe("help");
    expect(cliInfoRequest(["node", "server.js", "-h"])).toBe("help");
    expect(cliInfoRequest(["node", "server.js", "--version"])).toBe("version");
    expect(cliInfoRequest(["node", "server.js", "-v"])).toBe("version");
    expect(cliInfoRequest(["node", "server.js"])).toBeNull();
    expect(cliInfoRequest(["node", "server.js", "--tools=all", "--http"])).toBeNull();
  });

  it("usage names the bins, the tool groups and the version", () => {
    const u = cliUsage();
    expect(u).toContain(pkg.version);
    expect(u).toContain("mnemopay-mcp");
    expect(u).toContain("--tools=");
    expect(u).toContain("essentials");
    expect(u).toContain("governance");
  });

  const dist = path.join(__dirname, "..", "dist", "mcp", "server.js");
  it.skipIf(!existsSync(dist))("built server prints help and exits without waiting on stdin", () => {
    const r = spawnSync(process.execPath, [dist, "--help"], { encoding: "utf8", timeout: 20_000, input: "" });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Usage:");
    expect(r.stderr).not.toContain("Server started");
    const v = spawnSync(process.execPath, [dist, "--version"], { encoding: "utf8", timeout: 20_000, input: "" });
    expect(v.stdout.trim()).toBe(pkg.version);
  });
});
