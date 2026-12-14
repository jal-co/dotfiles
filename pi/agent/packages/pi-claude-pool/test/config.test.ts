import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { accountEnv, createOpReader, readSources, resolveAccounts } from "../config.ts";

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-claude-config-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return join(dir, "config.json");
}

test("resolves named environment references without modifying the environment", async (t) => {
  const path = fixture(t);
  writeFileSync(path, JSON.stringify({ accounts: [{ id: "one", tokenEnv: "CLAUDE_POOL_ONE" }] }));
  const env = { CLAUDE_POOL_ONE: "test-token-one" };
  assert.deepEqual(await resolveAccounts(readSources(path), env), [{ id: "one", token: "test-token-one" }]);
  assert.deepEqual(env, { CLAUDE_POOL_ONE: "test-token-one" });
});

test("reads owner-only token files on macOS and Linux", async (t) => {
  const path = fixture(t);
  const tokenFile = join(path, "..", "token");
  writeFileSync(tokenFile, "test-token-one\n", { mode: 0o600 });
  writeFileSync(path, JSON.stringify({ accounts: [{ id: "one", tokenFile }] }));
  assert.equal((await resolveAccounts(readSources(path)))[0].token, "test-token-one");
});

test("rejects readable-by-others token files without echoing their contents", async (t) => {
  const path = fixture(t);
  writeFileSync(path, "private-test-token", { mode: 0o644 });
  await assert.rejects(() => resolveAccounts([{ id: "one", tokenFile: path }]), /private token file/);
});

for (const value of [
  { accounts: [] },
  { accounts: [{ id: "one", token: "do-not-log-this" }] },
  { accounts: [{ id: "one", tokenEnv: "HOME" }] },
  { accounts: [{ id: "one", tokenFile: "relative" }] },
  { accounts: [{ id: "one", tokenEnv: "CLAUDE_POOL_ONE", tokenFile: "/tmp/token" }] },
  { accounts: [{ id: "../one", tokenEnv: "CLAUDE_POOL_ONE" }] },
  { accounts: [{ id: "one", tokenEnv: "CLAUDE_POOL_ONE" }, { id: "one", tokenEnv: "CLAUDE_POOL_TWO" }] },
]) {
  test(`rejects invalid config ${JSON.stringify(value)}`, (t) => {
    const path = fixture(t);
    writeFileSync(path, JSON.stringify(value));
    assert.throws(() => readSources(path), (error: Error) => !error.message.includes("do-not-log-this"));
  });
}

test("does not expose malformed JSON or missing token values", async (t) => {
  const path = fixture(t);
  writeFileSync(path, '{"token":"secret-test-value"');
  assert.throws(() => readSources(path), (error: Error) => !error.message.includes("secret-test-value"));
  await assert.rejects(() => resolveAccounts([{ id: "one", tokenEnv: "CLAUDE_POOL_ONE" }], {}), /Missing/);
});

test("rejects duplicate tokens", async () => {
  await assert.rejects(() => resolveAccounts([
    { id: "one", tokenEnv: "CLAUDE_POOL_ONE" }, { id: "two", tokenEnv: "CLAUDE_POOL_TWO" },
  ], { CLAUDE_POOL_ONE: "same-test-token", CLAUDE_POOL_TWO: "same-test-token" }), /same token/);
});

test("child receives only selected auth and keeps unrelated environment overrides", () => {
  const parent = { CLAUDE_POOL_ONE: "first", CLAUDE_POOL_TWO: "second", ANTHROPIC_API_KEY: "paid-key", HTTPS_PROXY: "proxy" };
  const override = { CLAUDE_CODE_OAUTH_TOKEN: "wrong", ANTHROPIC_BASE_URL: "wrong-host", CLAUDE_POOL_THREE: "third", HTTPS_PROXY: "private-proxy" };
  const env = accountEnv({ id: "one", token: "first" }, override, parent);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "first");
  for (const name of ["CLAUDE_POOL_ONE", "CLAUDE_POOL_TWO", "CLAUDE_POOL_THREE", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) assert.equal(env[name], "");
  assert.equal(env.HTTPS_PROXY, "private-proxy");
  assert.equal(override.CLAUDE_CODE_OAUTH_TOKEN, "wrong");
  assert.equal(parent.CLAUDE_POOL_TWO, "second");
});

test("resolves 1Password references without persisting secret values", async (t) => {
  const path = fixture(t);
  const tokenRef = "op://vault/Claude Sub 1/credential";
  writeFileSync(path, JSON.stringify({ accounts: [{ id: "one", tokenRef }] }));
  const result = await resolveAccounts(readSources(path), {}, async (reference) => {
    assert.equal(reference, tokenRef);
    return "first-op-test-token\n";
  });
  assert.deepEqual(result, [{ id: "one", token: "first-op-test-token" }]);
});

test("1Password reads are shared between requests and failed reads are not cached", async () => {
  let calls = 0;
  const read = createOpReader(async () => {
    calls++;
    if (calls === 1) throw new Error("op failed: do-not-log-test-secret");
    return "op-test-token";
  });
  const source = [{ id: "one", tokenRef: "op://vault/item/credential" }];
  await assert.rejects(resolveAccounts(source, {}, read), (error: Error) => {
    assert.match(error.message, /1Password token for one/);
    assert.doesNotMatch(error.message, /do-not-log-test-secret/);
    return true;
  });
  const resolved = await Promise.all([resolveAccounts(source, {}, read), resolveAccounts(source, {}, read)]);
  assert.equal(calls, 2);
  assert.equal(resolved[0][0].token, "op-test-token");
  assert.deepEqual(resolved[0], resolved[1]);
});

test("rejects ambiguous and malformed 1Password references", (t) => {
  const path = fixture(t);
  for (const entry of [
    { id: "one", tokenRef: "https://example.com" },
    { id: "one", tokenRef: "op://vault" },
    { id: "one", tokenRef: "op://vault/item/credential\n" },
    { id: "one", tokenRef: "op://vault/item/credential", tokenEnv: "CLAUDE_POOL_ONE" },
  ]) {
    writeFileSync(path, JSON.stringify({ accounts: [entry] }));
    assert.throws(() => readSources(path), /reference|op:\/\//);
  }
});

test("readOpSecret surfaces op stderr, timeout and not-found causes", async () => {
  const { readOpSecret } = await import("../config.ts");
  const dir = mkdtempSync(join(tmpdir(), "fake-op-"));
  const savedPath = process.env.PATH;
  const reference = "op://vault/item/field";
  try {
    writeFileSync(join(dir, "op"), "#!/bin/sh\necho 'first line' >&2\necho '[ERROR] 401 \"vault\" isn'\"'\"'t a vault' >&2\nexit 1\n", { mode: 0o755 });
    process.env.PATH = `${dir}:${savedPath}`;
    await assert.rejects(readOpSecret(reference), (error: Error) => {
      assert.match(error.message, /exit 1/);
      assert.match(error.message, /first line \[ERROR\] 401/);
      assert.ok(error.message.includes(reference));
      return true;
    });

    process.env.PATH = join(dir, "missing");
    await assert.rejects(readOpSecret(reference), /op was not found on PATH/);
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an account whose token cannot be read is skipped while another one works", async () => {
  const sources = [{ id: "one", tokenEnv: "CLAUDE_POOL_ONE" }, { id: "two", tokenEnv: "CLAUDE_POOL_TWO" }];
  assert.deepEqual(await resolveAccounts(sources, { CLAUDE_POOL_TWO: "test-token-two" }), [{ id: "two", token: "test-token-two" }]);
  assert.deepEqual(await resolveAccounts(sources, { CLAUDE_POOL_ONE: "test-token-one", CLAUDE_POOL_TWO: "bad token" }), [{ id: "one", token: "test-token-one" }]);
  await assert.rejects(resolveAccounts(sources, { CLAUDE_POOL_ONE: " " }), (error: Error) => {
    assert.match(error.message, /^No Claude subscription token could be read\. Missing or invalid subscription token for one\. Missing or invalid subscription token for two\.$/);
    return true;
  });
  await assert.rejects(resolveAccounts(sources, { CLAUDE_POOL_ONE: "same-token", CLAUDE_POOL_TWO: "same-token" }), /same token/);
});

test("an empty 1Password read is a failure, so it is read again instead of cached", async () => {
  const values = ["", "op-test-token"];
  let calls = 0;
  const read = createOpReader(async () => values[calls++] ?? "unexpected-extra-read");
  const sources = [{ id: "one", tokenRef: "op://vault/item/credential" }, { id: "two", tokenEnv: "CLAUDE_POOL_TWO" }];
  assert.deepEqual(await resolveAccounts(sources, { CLAUDE_POOL_TWO: "test-token-two" }, read), [{ id: "two", token: "test-token-two" }]);
  assert.deepEqual(await resolveAccounts(sources, { CLAUDE_POOL_TWO: "test-token-two" }, read), [{ id: "one", token: "op-test-token" }, { id: "two", token: "test-token-two" }]);
  await resolveAccounts(sources, { CLAUDE_POOL_TWO: "test-token-two" }, read);
  assert.equal(calls, 2, "a good read is still cached");
});

test("forgetting a rejected reference reads 1Password again, and only that reference", async () => {
  const reads: string[] = [];
  const read = createOpReader(async (reference) => { reads.push(reference); return `token-${reads.length}`; });
  assert.equal(await read("op://vault/one/credential"), "token-1");
  assert.equal(await read("op://vault/two/credential"), "token-2");
  read.forget("op://vault/one/credential");
  assert.equal(await read("op://vault/one/credential"), "token-3");
  assert.equal(await read("op://vault/two/credential"), "token-2");
  assert.equal(reads.length, 3);
});
