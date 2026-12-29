import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getAuthenticatedHostStatus } from "../src/pairing.js";
import { DESKTOP_APP_ID, SessionManager } from "../src/session.js";

const profile = { id: "test", deviceName: "Test client", host: { address: "host.invalid", port: 47989 } };
const free = { pairStatus: true, state: "SUNSHINE_SERVER_FREE", currentGame: 0 };
const busy = { ...free, state: "SUNSHINE_SERVER_BUSY", currentGame: DESKTOP_APP_ID };

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t, options = {}) {
  const rootDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "moonlight-release-"));
  t.after(() => fs.rm(rootDirectory, { recursive: true, force: true }));

  // Both control-plane reads and launches are injected. Any real request
  // (including a swallowed /cancel) would affect more than the owned bridge.
  const request = t.mock.method(https, "request", () => { throw new Error("Unexpected HTTPS request"); });
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected HTTP request"); });
  t.after(() => {
    assert.equal(request.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), 0);
  });

  const manager = new SessionManager({
    rootDirectory,
    bridgePath: fileURLToPath(import.meta.url),
    readServerInfo: async () => free, // Apollo's public endpoint always reports free.
    readHostStatus: async () => free,
    releaseTimeoutMs: 40,
    ...options,
  });
  const startBridge = t.mock.method(manager, "startBridge", async () => { throw new Error("Unexpected bridge startup"); });
  t.after(() => assert.equal(startBridge.mock.callCount(), 0));
  return manager;
}

function activeBridge(manager) {
  const child = Object.assign(new EventEmitter(), { pid: 1234, exitCode: null, signalCode: null });
  const commands = [];
  const stopRequested = deferred();
  child.stdin = Object.assign(new EventEmitter(), {
    writable: true,
    end(command) { commands.push(command); stopRequested.resolve(); },
  });
  const session = {
    id: "owned", profileId: profile.id, profile, appId: DESKTOP_APP_ID, appName: "Desktop",
    state: "active", launched: true, launchAttempted: true, child, waiters: [],
  };
  manager.sessions.set(session.id, session);
  child.on("exit", (code, signal) => manager.handleBridgeEvent(session, { type: "exit", code, signal }));
  return {
    session, commands, stopRequested: stopRequested.promise,
    exit() {
      child.exitCode = 0;
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
    },
  };
}

test("concurrent stops wait for the owned bridge, then for authenticated release", async (t) => {
  const firstProbe = deferred();
  let reads = 0;
  const manager = await fixture(t, {
    releaseTimeoutMs: 1500,
    readHostStatus: async () => {
      reads++;
      firstProbe.resolve();
      return reads === 1 ? busy : free;
    },
  });
  const bridge = activeBridge(manager);
  const stops = [manager.stop("owned"), manager.stop("owned")];
  assert.equal(manager.status("owned").state, "stopping");
  await bridge.stopRequested;
  assert.equal(reads, 0);
  bridge.exit();
  await firstProbe.promise;
  assert.equal(manager.status("owned").state, "stopping");
  await assert.rejects(manager.start(profile), /stopping/i);
  const [result, duplicate] = await Promise.all(stops);
  assert.deepEqual(bridge.commands, ["stop\n"]);
  assert.deepEqual(result.hostRelease, { status: "released", currentGame: 0 });
  assert.equal(result.state, "ended");
  assert.deepEqual(duplicate, result);
  assert.deepEqual(manager.list(), []);
});

test("a stuck bridge keeps the transport occupied until its exit is confirmed", async (t) => {
  let probes = 0;
  const manager = await fixture(t, {
    readHostStatus: async () => { probes++; return free; },
  });
  const bridge = activeBridge(manager);
  const signals = [];
  bridge.session.child.kill = (signal) => { signals.push(signal); return true; };

  // Expire both the graceful and forced exit deadlines without waiting in real time.
  const deadlines = t.mock.method(AbortSignal, "timeout", () => {
    const controller = new AbortController();
    queueMicrotask(() => controller.abort());
    return controller.signal;
  });
  await assert.rejects(manager.stop("owned"), /not exited/i);
  deadlines.mock.restore();
  assert.deepEqual(signals, ["SIGKILL"]);
  assert.equal(probes, 0);
  manager.handleBridgeEvent(bridge.session, { type: "connected" });
  assert.equal(manager.status("owned").state, "stopping");
  await assert.rejects(manager.start(profile), /stopping/i);

  bridge.exit();
  const result = await manager.stop("owned");
  assert.equal(result.hostRelease.status, "released");
  assert.equal(probes, 1);
});

for (const [label, status] of [
  ["the same Desktop app", busy],
  ["another app", { ...busy, currentGame: 42 }],
]) {
  test("disconnect leaves a host running " + label + " alone", async (t) => {
    const manager = await fixture(t, { readHostStatus: async () => status });
    const bridge = activeBridge(manager);
    const stopping = manager.stop("owned", { keepRecord: true });
    await bridge.stopRequested;
    bridge.exit();
    const result = await stopping;
    assert.equal(result.hostRelease.status, "busy");
    assert.equal(result.hostRelease.currentGame, status.currentGame);
    assert.deepEqual(manager.status("owned").hostRelease, result.hostRelease);
  });
}

test("a stalled authenticated probe is aborted and never reported as a release", { timeout: 2000 }, async (t) => {
  let aborted = false;
  const manager = await fixture(t, {
    readHostStatus: async (_, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
    }),
  });
  const bridge = activeBridge(manager);
  const stopping = manager.stop("owned");
  await bridge.stopRequested;
  bridge.exit();
  const result = await stopping;
  assert.equal(aborted, true);
  assert.deepEqual(result.hostRelease, { status: "unverified" });
});

test("a failed read and an unpaired idle reply are retried within one release deadline", async (t) => {
  const probes = [];
  const manager = await fixture(t, {
    releaseTimeoutMs: 1500,
    readHostStatus: async (_, { signal }) => {
      probes.push(signal);
      if (probes.length === 1) throw new Error("Transient connection reset");
      if (probes.length === 2) return { ...free, pairStatus: false };
      return free;
    },
  });
  const bridge = activeBridge(manager);
  const stopping = manager.stop("owned");
  await bridge.stopRequested;
  bridge.exit();
  const result = await stopping;
  assert.equal(probes.length, 3);
  assert.equal(new Set(probes).size, 1);
  assert.deepEqual(result.hostRelease, { status: "released", currentGame: 0 });
});

test("unexpected bridge exit preserves an unverified release without leaking errors", async (t) => {
  const manager = await fixture(t, {
    readHostStatus: async () => { throw new Error("sensitive control-plane error"); },
  });
  const bridge = activeBridge(manager);
  bridge.exit();
  await bridge.session.unexpectedCleanupPromise;
  const result = manager.status("owned");
  assert.equal(result.hostRelease.status, "unverified");
  assert.doesNotMatch(JSON.stringify(result), /sensitive control-plane error/);
});

test("an authenticated app UUID prevents a false release even if Apollo masks the game ID", async (t) => {
  const manager = await fixture(t, { readHostStatus: async () => ({ ...free, currentGameUuid: "app-uuid" }) });
  const bridge = activeBridge(manager);
  const stopping = manager.stop("owned");
  await bridge.stopRequested;
  bridge.exit();
  const result = await stopping;
  assert.notEqual(result.hostRelease.status, "released");
});

test("launch requires a paired, unambiguously free authenticated channel", async (t) => {
  let status;
  let launches = 0;
  const manager = await fixture(t, {
    readHostStatus: async () => status,
    launchRemoteApp: async () => { launches++; throw new Error("Unexpected launch"); },
  });
  for (status of [
    busy,
    { ...busy, currentGame: 42 },
    { ...busy, currentGame: 0 },
    { ...free, pairStatus: false },
    { ...free, currentGame: null },
    { ...free, currentGame: 42 },
    { ...free, currentGameUuid: "app-uuid" },
    { ...free, currentGameUuid: null },
  ]) {
    await assert.rejects(manager.start(profile));
    assert.equal(launches, 0);
    assert.equal(manager.hasStartReservation(), false);
    assert.deepEqual(manager.list(), []);
    assert.deepEqual(await fs.readdir(manager.rootDirectory), []);
  }
});

test("a different client occupying Desktop during capture retry prevents a second launch", async (t) => {
  let launches = 0;
  const manager = await fixture(t, {
    readHostStatus: async () => launches === 0 ? free : busy,
    launchRemoteApp: async () => {
      launches++;
      throw new Error("Failed to initialize video capture/encoding. Is a display connected and turned on?");
    },
  });
  await assert.rejects(manager.start(profile), /in use|busy|occupied/i);
  assert.equal(launches, 1);
});

test("stop during launch drains the late response and cannot resurrect a transport", { timeout: 3000 }, async (t) => {
  const sent = deferred();
  const response = deferred();
  const manager = await fixture(t, {
    launchRemoteApp: async () => { sent.resolve(); return response.promise; },
  });
  const rejected = assert.rejects(manager.start(profile), /stop|cancel|interrupt/i);
  await sent.promise;
  const [{ sessionId }] = manager.list();
  const stopping = manager.stop(sessionId);
  assert.equal(manager.status(sessionId).state, "stopping");
  response.resolve({ rtspSessionUrl: "rtsp://host.invalid" });
  const result = await stopping;
  await rejected;
  assert.equal(result.hostRelease.status, "released");
  assert.equal(manager.hasStartReservation(), false);
  assert.deepEqual(manager.list(), []);
});

test("shutdown rejects a start whose preparation outlasts shutdown", async (t) => {
  const probeEntered = deferred();
  const probe = deferred();
  let launches = 0;
  const manager = await fixture(t, {
    readHostStatus: async () => {
      probeEntered.resolve();
      return probe.promise;
    },
    launchRemoteApp: async () => { launches++; },
  });

  const startup = manager.start(profile);
  const rejected = assert.rejects(startup, /shutting down/);
  await probeEntered.promise;
  assert.deepEqual(await manager.stopAll(), []);
  probe.resolve(free);
  await rejected;
  await assert.rejects(manager.start(profile), /shutting down/);
  assert.equal(launches, 0);
  assert.deepEqual(await fs.readdir(manager.rootDirectory), []);
});

test("stop during baseline cannot return an ended session as a successful start", async (t) => {
  const rootDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "moonlight-baseline-stop-"));
  t.after(() => fs.rm(rootDirectory, { recursive: true, force: true }));
  const manager = new SessionManager({
    rootDirectory,
    bridgePath: fileURLToPath(import.meta.url),
    readServerInfo: async () => free,
    readHostStatus: async () => free,
    launchRemoteApp: async () => ({ rtspSessionUrl: "rtsp://host.invalid" }),
  });
  const baselineEntered = deferred();
  const baseline = deferred();
  t.mock.method(manager, "startBridge", async (session) => {
    manager.handleBridgeEvent(session, { type: "connected" });
  });
  t.mock.method(manager, "waitForVisualBaseline", () => {
    baselineEntered.resolve();
    return baseline.promise;
  });
  const startup = manager.start(profile);
  const rejected = assert.rejects(startup, /ended while preparing/);
  await baselineEntered.promise;
  const [{ sessionId }] = manager.list();
  await manager.stop(sessionId);
  baseline.resolve();
  await rejected;
  assert.deepEqual(manager.list(), []);
});

test("stopping removes only owned scratch and retains a status without captured pixels", async (t) => {
  const manager = await fixture(t);
  const bridge = activeBridge(manager);
  const directory = await fs.mkdtemp(path.join(manager.rootDirectory, "owned-"));
  const latest = path.join(directory, "latest.ppm");
  const neighbor = path.join(manager.rootDirectory, "other-session.ppm");
  await fs.writeFile(latest, "fake frame");
  await fs.writeFile(neighbor, "separate session");
  const pixels = Buffer.from("fake pixels");
  Object.assign(bridge.session, {
    directory,
    framePath: latest,
    snapshots: new Map([["snapshot", { pixels }]]),
    templates: new Map([["template", { pixels }]]),
    encodedFrame: { pixels },
  });

  const stopping = manager.stop("owned", { keepRecord: true });
  await bridge.stopRequested;
  assert.equal(await fs.readFile(latest, "utf8"), "fake frame");
  bridge.exit();
  const result = await stopping;
  await assert.rejects(fs.access(directory), { code: "ENOENT" });
  assert.equal(await fs.readFile(neighbor, "utf8"), "separate session");
  assert.deepEqual(manager.status("owned"), result);
  assert.deepEqual(await manager.stop("owned"), result);
  assert.throws(() => manager.getSnapshot("owned", "snapshot"), /No active session/);
  assert.equal(bridge.session.snapshots.size, 0);
  assert.equal(bridge.session.templates.size, 0);
  assert.equal(bridge.session.encodedFrame, null);
});

test("shutdown releases owned scratch without waiting for an unneeded host probe", async (t) => {
  let probes = 0;
  const manager = await fixture(t, {
    readHostStatus: async () => { probes++; return busy; },
  });
  const bridge = activeBridge(manager);
  const directory = await fs.mkdtemp(path.join(manager.rootDirectory, "shutdown-"));
  bridge.session.directory = directory;
  await fs.writeFile(path.join(directory, "latest.ppm"), "fake frame");

  const shutdown = manager.stopAll();
  await bridge.stopRequested;
  bridge.exit();
  const [result] = await shutdown;
  assert.equal(result.state, "ended");
  assert.equal(probes, 0);
  await assert.rejects(fs.access(directory), { code: "ENOENT" });
});

function fakeServerInfo(t, respond) {
  t.mock.method(https, "request", (options, onResponse) => {
    assert.match(options.path, /^\/serverinfo\?/);
    const request = new EventEmitter();
    request.end = () => {
      const response = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding() {} });
      onResponse(response);
      respond(response);
    };
    return request;
  });
}

test("authenticated XML keeps the app UUID and never turns malformed game IDs into zero", async (t) => {
  let game;
  fakeServerInfo(t, (response) => {
    response.emit("data", '<root status_code="200"><PairStatus>1</PairStatus><state>SUNSHINE_SERVER_FREE</state>' +
      game + "<currentgameuuid>app-uuid</currentgameuuid></root>");
    response.emit("end");
  });
  for (game of ["", "<currentgame>bad</currentgame>", "<currentgame>9007199254740992</currentgame>"]) {
    const status = await getAuthenticatedHostStatus(profile);
    assert.equal(status.currentGame, null);
    assert.equal(status.currentGameUuid, "app-uuid");
  }
});

test("an interrupted authenticated response cannot leave cleanup pending", { timeout: 2000 }, async (t) => {
  fakeServerInfo(t, (response) => {
    response.emit("data", '<root status_code="200"><PairStatus>1</PairStatus>');
    response.emit("aborted");
    response.emit("close");
  });
  await assert.rejects(getAuthenticatedHostStatus(profile));
});
