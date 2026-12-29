import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HEADLESS_PROVIDER_APP_CHANNEL } from "../src/session.js";

test("desktop_channel_status reports an occupied transport without exposing provider details", async (t) => {
  // Seed the local session map and keep the real list-to-MCP projection.
  const server = `
    import { SessionManager } from "./src/session.js";
    const list = SessionManager.prototype.list;
    SessionManager.prototype.list = function () {
      this.sessions.set("owned", {
        id: "owned", state: "stopping", waiters: [], appId: 42, appName: "Private provider",
        profileId: "fixture",
        profile: { id: "fixture", deviceName: "Fixture", host: { address: "host.invalid", port: 47989 } },
      });
      return list.call(this);
    };
    await import("./src/index.js");
  `;
  const client = new Client({ name: "channel-status-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--input-type=module", "--eval", server],
    cwd: process.cwd(),
    env: { ...getDefaultEnvironment(), MOONLIGHT_MCP_DATA_DIR: path.join(os.tmpdir(), randomUUID()) },
  });
  t.after(() => client.close());
  await client.connect(transport);

  const result = await client.callTool({ name: "desktop_channel_status", arguments: {} });
  assert.ok(!result.isError, result.content[0].text);
  const status = JSON.parse(result.content[0].text);
  assert.deepEqual(status.activeSessions, []);
  assert.equal(status.readiness.activeTransportSessionCount, 1);
  assert.deepEqual(status.transportSessions, [
    { sessionId: "owned", state: "stopping", channel: HEADLESS_PROVIDER_APP_CHANNEL },
  ]);
  assert.doesNotMatch(result.content[0].text, /Private provider|host\.invalid/);
});
