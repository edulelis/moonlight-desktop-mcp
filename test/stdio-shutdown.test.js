import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

// Keep the real stdio server alive as an owned bridge would. No profile,
// network request, or native process is needed to exercise client disconnects.
const probe = `
  import { setTimeout as delay } from "node:timers/promises";
  import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
  import { SessionManager } from "./src/session.js";
  import { ProfileStore } from "./src/store.js";

  const trigger = process.argv[1];
  if (trigger === "preflight") {
    ProfileStore.prototype.find = async () => {
      process.emit("SIGTERM");
      return { host: { address: "host.invalid", port: 47989 } };
    };
    globalThis.fetch = async () => {
      console.error("unexpected host probe");
      throw new Error("Unexpected HTTP request");
    };
  }
  const activity = setInterval(() => {}, 10_000);
  SessionManager.prototype.stopAll = async function () {
    console.error("cleanup started");
    await delay(25);
    clearInterval(activity);
    if (trigger === "failure") throw new Error("sensitive cleanup details");
    console.error("cleanup finished");
  };

  let transport;
  const start = StdioServerTransport.prototype.start;
  StdioServerTransport.prototype.start = function () {
    transport = this;
    return start.call(this);
  };
  await import("./src/index.js");
  if (trigger === "transport close") await transport.close();
  if (trigger === "signals") {
    process.emit("SIGTERM");
    process.emit("SIGINT");
  }
`;

async function runProbe(trigger) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", probe, trigger], {
    cwd: new URL("../", import.meta.url),
    env: { ...process.env, MOONLIGHT_MCP_DATA_DIR: path.join(os.tmpdir(), randomUUID()) },
    stdio: ["pipe", "ignore", "pipe"],
    timeout: 8_000,
    killSignal: "SIGKILL",
  });
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { diagnostics += chunk; });
  const closed = once(child, "close");
  if (trigger === "stdin EOF" || trigger === "failure") child.stdin.end();
  if (trigger === "preflight") {
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "session_preflight", arguments: { profile_id: "fixture" } },
    }) + "\n");
  }
  const [code, signal] = await closed;
  assert.equal(signal, null, diagnostics);
  return { code, diagnostics };
}

for (const trigger of ["stdin EOF", "transport close", "signals"]) {
  test(`stdio shutdown drains owned sessions once on ${trigger}`, async () => {
    const { code, diagnostics } = await runProbe(trigger);
    assert.equal(code, 0, diagnostics);
    assert.deepEqual(diagnostics.match(/cleanup (?:started|finished)/g), ["cleanup started", "cleanup finished"], diagnostics);
  });
}

test("shutdown during profile loading prevents the pending preflight from probing the host", async () => {
  const { code, diagnostics } = await runProbe("preflight");
  assert.equal(code, 0, diagnostics);
  assert.match(diagnostics, /cleanup finished/);
  assert.doesNotMatch(diagnostics, /unexpected host probe/);
});

test("failed shutdown reports a nonzero exit without disclosing cleanup details", async () => {
  const { code, diagnostics } = await runProbe("failure");
  assert.equal(code, 1, diagnostics);
  assert.match(diagnostics, /could not complete shutdown/);
  assert.doesNotMatch(diagnostics, /sensitive cleanup details/);
});
