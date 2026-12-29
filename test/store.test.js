import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ProfileStore } from "../src/store.js";

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "moonlight-profile-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return new ProfileStore(directory);
}

test("failed profile replacement leaves the prior file intact and removes private scratch", async (t) => {
  const store = await fixture(t);
  await store.save({ id: "original" });
  const before = await fs.readFile(store.profileFile);
  const replace = t.mock.method(fs, "rename", async (from, to) => {
    assert.equal(path.dirname(from), store.dataDirectory);
    assert.equal(to, store.profileFile);
    assert.notEqual(from, to);
    if (process.platform !== "win32") assert.equal((await fs.stat(from)).mode & 0o777, 0o600);
    throw new Error("fixture replacement failed");
  });
  const rejected = store.save({ id: "rejected" });
  await assert.rejects(rejected, /fixture replacement failed/);
  assert.deepEqual(await fs.readFile(store.profileFile), before);
  assert.deepEqual(await fs.readdir(store.dataDirectory), ["profiles.json"]);
  replace.mock.restore();
  await store.save({ id: "later" });
  assert.deepEqual(await store.readAll(), [{ id: "original" }, { id: "later" }]);
});

test("concurrent profile saves serialize read-modify-write and drain in admission order", async (t) => {
  const store = await fixture(t);
  const other = new ProfileStore(store.dataDirectory);
  const first = store.save({ id: "one", revision: 1 });
  const second = other.save({ id: "two" });
  const third = store.save({ id: "one", revision: 2 });
  const closing = store.close();
  await assert.rejects(store.save({ id: "late" }), /shutting down/);
  await closing;
  assert.deepEqual(await store.readAll(), [{ id: "two" }, { id: "one", revision: 2 }]);
  await Promise.all([first, second, third]);
  if (process.platform !== "win32") assert.equal((await fs.stat(store.profileFile)).mode & 0o777, 0o600);
});

test("stdin EOF drains an admitted profile save before the server exits", async (t) => {
  const store = await fixture(t);
  await store.save({ id: "fixture" });
  // Let the real store prepare a replacement, then hold it across EOF.
  const probe = `
    import fs from "node:fs/promises";
    import { once } from "node:events";
    import { setTimeout as delay } from "node:timers/promises";
    const rename = fs.rename;
    fs.rename = async (...args) => {
      const eof = once(process.stdin, "end");
      console.error("replacement ready");
      await eof;
      await delay(50);
      return rename(...args);
    };
    await import("./src/index.js");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", probe], {
    cwd: new URL("../", import.meta.url),
    env: { ...process.env, MOONLIGHT_MCP_DATA_DIR: store.dataDirectory },
    stdio: ["pipe", "ignore", "pipe"],
    timeout: 8_000,
    killSignal: "SIGKILL",
  });
  const closed = once(child, "close");
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    diagnostics += chunk;
    if (!child.stdin.writableEnded && diagnostics.includes("replacement ready")) child.stdin.end();
  });
  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "profile_wol_configure", arguments: { profile_id: "fixture", mac_address: "02:00:00:00:00:01" } },
  }) + "\n");
  assert.deepEqual(await closed, [0, null], diagnostics);
  assert.match(diagnostics, /stdin EOF/);
  assert.equal((await store.find("fixture")).wakeOnLan.macAddress, "02:00:00:00:00:01");
  assert.deepEqual(await fs.readdir(store.dataDirectory), ["profiles.json"]);
});
