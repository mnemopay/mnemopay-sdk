/**
 * Sign-in code exposure, per deployment mode.
 *
 * server.js reads NODE_ENV / MNEMOPAY_AUTH_RETURN_CODES once at import, so each
 * scenario runs in its own child process (this file re-executes itself with a
 * SCENARIO argument).
 *
 *   production + flag=true  → code never in the response (prod ignores the flag)
 *   production, no flag     → code never in the response
 *   test, no flag           → code never in the response (was returned before:
 *                             `flag || !PROD` leaked codes on every non-prod host)
 *   test + flag=true        → code returned (explicit local-dev / CI opt-in)
 *
 * Also: verify needs the server-issued challenge id; a code alone, or a code
 * against an id the server never issued, mints no session.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SCENARIOS = {
  'prod-flag': { NODE_ENV: 'production', MNEMOPAY_AUTH_RETURN_CODES: 'true', expectCode: false },
  'prod-noflag': { NODE_ENV: 'production', expectCode: false },
  'test-noflag': { NODE_ENV: 'test', expectCode: false },
  'test-flag': { NODE_ENV: 'test', MNEMOPAY_AUTH_RETURN_CODES: 'true', expectCode: true },
};

const scenarioName = process.argv[2];

if (!scenarioName) {
  // Parent: run every scenario in a fresh process.
  for (const name of Object.keys(SCENARIOS)) {
    const r = spawnSync(process.execPath, [__filename, name], { stdio: 'inherit', env: process.env });
    if (r.status !== 0) {
      console.error(`AUTH CODES TEST FAILED in scenario ${name}`);
      process.exit(r.status || 1);
    }
  }
  console.log('server.auth-codes.test.cjs OK');
  process.exit(0);
}

const scenario = SCENARIOS[scenarioName];
if (!scenario) { console.error(`unknown scenario ${scenarioName}`); process.exit(2); }

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), `mnemopay-authcodes-${scenarioName}-`));
const PORT = 6000 + Math.floor(Math.random() * 1000);

process.env.PORT = String(PORT);
process.env.NODE_ENV = scenario.NODE_ENV;
delete process.env.MNEMOPAY_AUTH_RETURN_CODES;
if (scenario.MNEMOPAY_AUTH_RETURN_CODES) process.env.MNEMOPAY_AUTH_RETURN_CODES = scenario.MNEMOPAY_AUTH_RETURN_CODES;
process.env.MNEMOPAY_CONSOLE_STORE_DRIVER = 'json';
process.env.MNEMOPAY_CONSOLE_STORE = path.join(TMP, 'store.json');
process.env.MNEMOPAY_SESSION_SECRET = 'authcodes-test-secret-' + crypto.randomBytes(8).toString('hex');
process.env.MNEMOPAY_SAVE_DEBOUNCE_MS = '0';
process.env.MNEMOPAY_RATE_AUTH_CAPACITY = '1000';
process.env.MNEMOPAY_RATE_GENERAL_CAPACITY = '5000';
process.env.MNEMOPAY_PUBLIC_URL = `http://127.0.0.1:${PORT}`;
// Pretend an email provider is configured and intercept the send: the code a
// real user receives by email is the only legitimate way to obtain it.
process.env.RESEND_API_KEY = 'test-resend-key';
process.env.MNEMOPAY_AUTH_EMAIL_FROM = 'MnemoPay <login@example.test>';
delete process.env.MNEMOPAY_ALLOW_DEV_LOGIN;
const authEmail = require('./auth-email.cjs');
const emailedCodes = [];
authEmail.sendAuthCodeEmail = async ({ to, code }) => {
  emailedCodes.push({ to, code });
  return { delivered: true, provider: 'test-mailbox', id: `mail_${emailedCodes.length}` };
};

const { startServer, shutdown, _internals } = require('./server.js');

function request(method, pathName, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port: PORT, path: pathName, method,
      headers: { 'Content-Type': 'application/json', Connection: 'close', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...headers },
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = buf ? JSON.parse(buf) : null; } catch { parsed = { _raw: buf }; }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function main() {
  await startServer();
  try {
    const email = `codes-${scenarioName}@example.test`;
    const ch = await request('POST', '/api/v1/auth/challenge', { body: { accountId: `acct_${scenarioName}`, email } });
    assert.strictEqual(ch.status, 201, `[${scenarioName}] challenge must be created, got ${ch.status} ${JSON.stringify(ch.body)}`);
    assert(ch.body.challenge.id.startsWith('auth_'), 'server issues a challenge id');

    const raw = JSON.stringify(ch.body);
    const challenge = _internals.authChallenges.get(ch.body.challenge.id);
    assert(challenge && challenge.codeHash, 'challenge stored server-side with a hashed code');
    // The code went out by email (intercepted above) — the one legitimate channel.
    assert.strictEqual(emailedCodes.length, 1, 'exactly one code emailed');
    assert.strictEqual(emailedCodes[0].to, email);
    const realCode = emailedCodes[0].code;
    assert(/^\d{6}$/.test(realCode), 'emailed code is the 6-digit login code');
    assert.strictEqual(ch.body.challenge.delivery?.delivered, true, 'response reports delivery, not the code');

    if (scenario.expectCode) {
      assert.strictEqual(ch.body.challenge.devCode, realCode, `[${scenarioName}] devCode must be returned when explicitly enabled outside production`);
    } else {
      assert.strictEqual(ch.body.challenge.devCode, undefined, `[${scenarioName}] devCode must NOT be in the response: ${raw}`);
      assert(!('devCode' in ch.body.challenge), 'no devCode key at all');
      assert(!raw.includes(realCode), `[${scenarioName}] the emailed login code appears in the HTTP response: ${raw}`);
    }

    // ── Verify requires the server-issued challenge id ─────────────────────
    const sessionsBefore = _internals.consoleSessions.size;

    const noId = await request('POST', '/api/v1/auth/verify', { body: { code: realCode } });
    assert.strictEqual(noId.status, 400, `[${scenarioName}] code without challengeId must be 400, got ${noId.status}`);
    const emailOnly = await request('POST', '/api/v1/auth/verify', { body: { email, accountId: `acct_${scenarioName}`, code: realCode } });
    assert.strictEqual(emailOnly.status, 400, 'email+account+code without challengeId must be 400');
    const forged = await request('POST', '/api/v1/auth/verify', { body: { challengeId: 'auth_' + crypto.randomUUID(), code: realCode } });
    assert.strictEqual(forged.status, 404, 'a challenge id the server never issued must be 404');
    const junkId = await request('POST', '/api/v1/auth/verify', { body: { challengeId: { $ne: null }, code: realCode } });
    assert.strictEqual(junkId.status, 400, 'non-string challengeId must be 400');
    const noCode = await request('POST', '/api/v1/auth/verify', { body: { challengeId: ch.body.challenge.id } });
    assert.strictEqual(noCode.status, 400, 'challengeId without code must be 400');
    assert.strictEqual(_internals.consoleSessions.size, sessionsBefore, 'no session minted by any rejected verify');
    assert.strictEqual(_internals.authChallenges.get(ch.body.challenge.id).attempts, 0, 'rejected requests do not burn attempts on the real challenge');
    for (const [, s] of _internals.consoleSessions) assert.notStrictEqual(s.email, email, 'no session for this email yet');

    // The legitimate pair (server id + emailed code) still signs in.
    const ok = await request('POST', '/api/v1/auth/verify', { body: { challengeId: ch.body.challenge.id, code: realCode } });
    assert.strictEqual(ok.status, 201, `[${scenarioName}] genuine verify must succeed, got ${ok.status} ${JSON.stringify(ok.body)}`);
    assert.strictEqual(_internals.consoleSessions.size, sessionsBefore + 1);

    console.log(`server.auth-codes.test.cjs scenario ${scenarioName} OK`);
  } finally {
    await shutdown('test');
  }
}

main().then(() => process.exit(0), (err) => { console.error(`AUTH CODES TEST FAILED [${scenarioName}]:`, err); process.exit(1); });
