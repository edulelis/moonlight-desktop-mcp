import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("session_type preserves UTF-8 code points across native command boundaries", async (t) => {
  // Record the exact commands at the bridge boundary without connecting to a host.
  const probe = `
    import { SessionManager } from "./src/session.js";
    const commands = [];
    SessionManager.prototype.send = (_, command) => commands.push(command);
    SessionManager.prototype.status = () => commands.splice(0);
    await import("./src/index.js");
  `;
  const client = new Client({ name: "text-input-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--input-type=module", "--eval", probe],
    cwd: process.cwd(),
  }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: { session_id: "fixture", ...args } });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  for (const text of [
    "x", "a".repeat(2044), "b".repeat(2045), "c".repeat(4096),
    "d".repeat(2043) + "😀é\n", "あ".repeat(4096), "🚀".repeat(2048),
  ]) {
    const queued = await call("session_type", { text });
    assert.equal(queued.byteLength, Buffer.byteLength(text));
    const commands = await call("session_status");
    const pieces = commands.map((command) => {
      assert.match(command, /^text (?:[a-f0-9]{2})+$/);
      assert.ok(Buffer.byteLength(command + "\n") < 4096);
      const bytes = Buffer.from(command.slice(5), "hex");
      assert.ok(bytes.length <= 2044);
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    });
    assert.equal(pieces.join(""), text);
  }
});
