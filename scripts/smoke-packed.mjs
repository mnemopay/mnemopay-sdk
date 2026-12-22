#!/usr/bin/env node
// Smoke-test the package the way a new user meets it: from a packed tarball,
// installed into an empty project, using the exact commands the README documents.
//
//   npm run build && node scripts/smoke-packed.mjs
//
// Checks:
//   1. `npm install <tarball>` in an empty dir succeeds; prints node_modules size.
//   2. `npx --package=@mnemopay/sdk mnemopay-mcp` answers an MCP `initialize`.
//   3. `npx @mnemopay/sdk` (no bin name) also answers `initialize`; this failed with
//      "could not determine executable to run" before the `sdk` bin alias existed.
//   4. examples/governance-quickstart.mjs runs against the installed package and
//      prints the expected verdicts.
// Exits non-zero on any failure. Spawned processes are stopped by PID only.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const keep = process.argv.includes("--keep");

// On Windows npm/npx are .cmd shims and need a shell; pass one command string there
// (args here are fixed, quote-free literals or temp paths without spaces).
const shellCmd = (cmd, args) => (isWin ? [[cmd, ...args].join(" "), []] : [cmd, args]);

function run(cmd, args, opts = {}) {
  const useShell = opts.shell ?? isWin;
  const [c, a] = useShell ? shellCmd(cmd, args) : [cmd, args];
  const r = spawnSync(c, a, { encoding: "utf8", ...opts, shell: useShell });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout;
}

function dirSizeBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(p);
    else if (entry.isFile()) total += statSync(p).size;
  }
  return total;
}

function stopTree(child) {
  if (child.exitCode !== null || !child.pid) return;
  if (isWin) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
  }
}

/** Launch an MCP stdio server with `npx ...args` and wait for the initialize reply. */
function mcpInitialize(cwd, args, env) {
  return new Promise((resolvePromise, reject) => {
    const [c, a] = shellCmd("npx", args);
    const child = spawn(c, a, { cwd, env, shell: isWin, detached: !isWin, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      stopTree(child);
      reject(new Error(`npx ${args.join(" ")}: no initialize reply in 60s.\nstdout: ${out}\nstderr: ${err}`));
    }, 60_000);
    child.stdout.on("data", (d) => {
      out += d;
      for (const line of out.split("\n")) {
        if (!line.includes('"id":1')) continue;
        try {
          const msg = JSON.parse(line);
          clearTimeout(timer);
          stopTree(child);
          if (msg.result?.serverInfo?.name) resolvePromise(msg.result.serverInfo);
          else reject(new Error(`unexpected initialize reply: ${line}`));
          return;
        } catch { /* partial line */ }
      }
    });
    child.stderr.on("data", (d) => { err += d; });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`npx ${args.join(" ")} exited (${code}) before replying.\nstdout: ${out}\nstderr: ${err}`));
    });
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke-packed", version: "0" } },
    }) + "\n");
  });
}

const work = mkdtempSync(join(tmpdir(), "mnemopay-smoke-"));
let failed = false;
try {
  // 1. Pack and install into an empty project.
  const packOut = run("npm", ["pack", "--json", "--pack-destination", work], { cwd: ROOT });
  const tarball = join(work, JSON.parse(packOut)[0].filename);
  const app = join(work, "app");
  mkdirSync(app);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "smoke-app", version: "1.0.0", private: true }));
  const t0 = Date.now();
  run("npm", ["install", "--no-audit", "--no-fund", tarball], { cwd: app });
  const mb = dirSizeBytes(join(app, "node_modules")) / 1e6;
  console.log(`install: ok in ${((Date.now() - t0) / 1000).toFixed(0)}s, node_modules ${mb.toFixed(1)} MB`);

  const env = { ...process.env, MNEMOPAY_PERSIST_DIR: join(work, "persist") };
  delete env.PORT; // PORT flips the server into HTTP mode

  // 2 + 3. The documented MCP launch commands.
  for (const args of [
    ["--no-install", "--package=@mnemopay/sdk", "mnemopay-mcp"],
    ["--no-install", "@mnemopay/sdk"],
  ]) {
    const info = await mcpInitialize(app, args, env);
    console.log(`npx ${args.slice(1).join(" ")}: ok (${info.name} ${info.version})`);
  }

  // 4. The governance quickstart, run against the installed package.
  copyFileSync(join(ROOT, "examples", "governance-quickstart.mjs"), join(app, "governance-quickstart.mjs"));
  const qs = run(process.execPath, ["governance-quickstart.mjs"], { cwd: app, shell: false, env });
  for (const expected of [
    "wire $1,000,000 -> blocked (no-wire-transfers)",
    "api credits $40 -> executed",
    "vendor invoice $120 -> pending (approve-above-50)",
    "verify(bundle) -> ok (v2, signed: true)",
    "edited event -> FAILED: root_mismatch",
    "truncated -> FAILED: count_mismatch",
    "signature stripped -> FAILED: missing_bundle_signature",
    "re-signed by another key -> FAILED: untrusted_signer",
  ]) {
    if (!qs.includes(expected)) throw new Error(`quickstart output missing "${expected}":\n${qs}`);
  }
  console.log("governance quickstart: ok");
} catch (e) {
  failed = true;
  console.error(String(e?.stack || e));
} finally {
  if (keep) console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
