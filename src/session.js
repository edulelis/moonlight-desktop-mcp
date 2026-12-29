import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { promises as fs } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import * as zlib from "node:zlib";
import { promisify } from "node:util";

const deflate = promisify(zlib.deflate);
const TERMINAL_EVENTS = ["stage_failed", "connection_error", "bridge_error", "terminated", "exit", "stopping"];
const MAX_SNAPSHOT_BYTES = 96 * 1024 * 1024;
const MAX_ENDED_SESSIONS = 16;

import { getServerInfo } from "./host.js";
import { getAuthenticatedHostStatus, launchApp } from "./pairing.js";
import { applicationDataDirectory, defaultBridgePath } from "./paths.js";
import { cropRgb, diffRgb } from "./vision.js";
import { imageWorkQueue } from "./image-work.js";

export const DESKTOP_APP_ID = 881448767;

export const DESKTOP_STREAM_PROFILES = Object.freeze({
  full_hd: Object.freeze({ width: 1920, height: 1080, fps: 30, bitrate: 20_000 }),
  low_bandwidth: Object.freeze({ width: 1280, height: 720, fps: 30, bitrate: 8_000 }),
});

export const DEFAULT_DESKTOP_STREAM_PROFILE = "full_hd";

export function desktopStreamSettings({ streamProfile = DEFAULT_DESKTOP_STREAM_PROFILE, width, height, fps, bitrate } = {}) {
  const profile = DESKTOP_STREAM_PROFILES[streamProfile];
  if (!profile) throw new Error(`Unknown Desktop stream profile '${streamProfile}'.`);
  return {
    width: width ?? profile.width,
    height: height ?? profile.height,
    fps: fps ?? profile.fps,
    bitrate: bitrate ?? profile.bitrate,
  };
}

export const HEADLESS_DESKTOP_CHANNEL = Object.freeze({
  id: "moonlight-desktop",
  kind: "headless_moonlight_desktop",
  transport: "moonlight_gamestream",
  inputTarget: "remote_desktop",
  localGuiFallback: "refuse",
});

export const HEADLESS_PROVIDER_APP_CHANNEL = Object.freeze({
  id: "moonlight-provider-app",
  kind: "headless_moonlight_provider_app",
  transport: "moonlight_gamestream",
  inputTarget: "remote_provider_app",
  localGuiFallback: "refuse",
});

const sessionRoot = path.join(applicationDataDirectory(), "sessions");

export function sessionTarget(profile) {
  return {
    profileId: profile.id,
    deviceName: profile.deviceName,
    host: {
      address: profile.host.address,
      port: profile.host.port,
    },
  };
}

export function isDesktopSession(session) {
  return session.appId === DESKTOP_APP_ID;
}

export function transportSessionView({ sessionId, state, channel }) {
  return { sessionId, state, channel };
}

export function desktopChannelNextAction({
  nativeBridgeReady,
  pairedTargetCount,
  desktopSessions,
  transportSessions = [],
  launchPreparationInProgress = false,
}) {
  if (!nativeBridgeReady) {
    return "The dedicated headless remote Desktop channel is unavailable because its native Moonlight bridge is not ready. Repair this MCP's local bridge before starting a session; do not fall back to generic GUI computer use.";
  }
  const occupiedSessions = transportSessions.length > 0 ? transportSessions : desktopSessions;
  const stoppingSession = occupiedSessions.find((session) => session.state === "stopping");
  if (stoppingSession) {
    return `Moonlight transport session ${stoppingSession.sessionId} is stopping. Wait for it to end, then call desktop_channel_status again before preflighting or starting a Desktop session.`;
  }
  const nonDesktopSession = occupiedSessions.find((session) => session.channel.id !== HEADLESS_DESKTOP_CHANNEL.id);
  if (nonDesktopSession) {
    return `The Moonlight transport is occupied by this MCP's ${nonDesktopSession.channel.kind} session ${nonDesktopSession.sessionId} (${nonDesktopSession.state}). Call session_status with that sessionId; do not start another Desktop session. Stop it only if it is the owned session the user asked to end.`;
  }
  const activeSession = desktopSessions.find((session) => session.state === "active");
  if (activeSession) return "Call screen_capture with the active Desktop sessionId.";
  if (launchPreparationInProgress) {
    return "A Moonlight transport launch is already being prepared by this MCP. Wait for that session_start call to return or fail, then call desktop_channel_status again before starting another Desktop session.";
  }
  if (occupiedSessions.length > 0) {
    const session = occupiedSessions[0];
    return `The Moonlight transport is occupied by this MCP's ${session.channel.kind} session ${session.sessionId} (${session.state}). Call session_status with that sessionId; do not start another Desktop session. Stop it only if it is the owned session the user asked to end.`;
  }
  if (pairedTargetCount > 0) return "Call session_preflight with a paired profileId.";
  return "Call pairing_begin to create a dedicated paired target.";
}

export function sessionView(session) {
  return {
    channel: isDesktopSession(session) ? HEADLESS_DESKTOP_CHANNEL : HEADLESS_PROVIDER_APP_CHANNEL,
    target: sessionTarget(session.profile),
    sessionId: session.id,
    profileId: session.profileId,
    appId: session.appId,
    appName: session.appName,
    state: session.state,
    width: session.width,
    height: session.height,
    fps: session.fps,
    bitrateKbps: session.bitrate,
    frameSequence: session.frameSequence,
    frameCapturedAt: session.frameCapturedAt,
    lastEvent: session.lastEvent,
    hostRelease: session.hostRelease,
    scratchCleanup: session.scratchCleanup,
    visualBaselineStable: session.visualBaselineStable,
    capturePerformance: session.capturePerformance ? { ...session.capturePerformance } : undefined,
  };
}

function noLineBreaks(value, name) {
  if (String(value).includes("\n") || String(value).includes("\r")) {
    throw new Error(`${name} cannot contain line breaks.`);
  }
  return String(value);
}

function isTransientCaptureStartError(error) {
  return error instanceof Error && /failed to initialize video capture\/encoding/i.test(error.message);
}

function hasAuthenticatedHostState(status) {
  return status.pairStatus === true && Number.isSafeInteger(status.currentGame) && status.currentGame >= 0 &&
    status.currentGameUuid !== null && ["SUNSHINE_SERVER_FREE", "SUNSHINE_SERVER_BUSY"].includes(status.state);
}

function hostIsFree(status) {
  // Apollo can mask the numeric ID of its input-only app. A nonempty app UUID
  // also means Apollo has not finished clearing the running app.
  return status.state === "SUNSHINE_SERVER_FREE" && status.currentGame === 0 && !status.currentGameUuid;
}

function bridgeRunning(child) {
  return Boolean(child?.pid && child.exitCode === null && child.signalCode == null);
}

async function waitForBridgeExit(child, timeoutMs) {
  if (!bridgeRunning(child)) return true;
  try {
    await once(child, "exit", { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error.name !== "AbortError") throw error;
  }
  return !bridgeRunning(child);
}

function crcTable() {
  const table = new Uint32Array(256);
  for (let value = 0; value < 256; value++) {
    let current = value;
    for (let bit = 0; bit < 8; bit++) current = (current >>> 1) ^ (current & 1 ? 0xedb88320 : 0);
    table[value] = current >>> 0;
  }
  return table;
}

const CRC_TABLE = crcTable();

function crc32(buffer) {
  if (zlib.crc32) return zlib.crc32(buffer);
  let current = 0xffffffff;
  for (let index = 0; index < buffer.length; index++) current = CRC_TABLE[(current ^ buffer[index]) & 0xff] ^ (current >>> 8);
  return (current ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBuffer.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 8 + data.length);
  return chunk;
}

function nextPpmToken(buffer, start) {
  let offset = start;
  while (offset < buffer.length) {
    if (buffer[offset] === 0x23) { // # comment
      while (offset < buffer.length && buffer[offset] !== 0x0a) offset++;
    } else if (/\s/.test(String.fromCharCode(buffer[offset]))) {
      offset++;
    } else break;
  }
  const tokenStart = offset;
  while (offset < buffer.length && !/\s/.test(String.fromCharCode(buffer[offset]))) offset++;
  if (tokenStart === offset) throw new Error("Invalid PPM frame header.");
  return { value: buffer.toString("ascii", tokenStart, offset), end: offset };
}

export function ppmToRgb(ppm) {
  const magic = nextPpmToken(ppm, 0);
  const widthToken = nextPpmToken(ppm, magic.end);
  const heightToken = nextPpmToken(ppm, widthToken.end);
  const maximumToken = nextPpmToken(ppm, heightToken.end);
  const width = Number(widthToken.value);
  const height = Number(heightToken.value);
  if (magic.value !== "P6" || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || maximumToken.value !== "255") {
    throw new Error("Invalid RGB PPM frame.");
  }
  let dataOffset = maximumToken.end;
  if (ppm[dataOffset] === 0x0d && ppm[dataOffset + 1] === 0x0a) dataOffset += 2;
  else if (/\s/.test(String.fromCharCode(ppm[dataOffset] ?? 0))) dataOffset++;
  else throw new Error("PPM frame is missing pixel data.");
  const sourceLength = width * height * 3;
  if (!Number.isSafeInteger(sourceLength) || ppm.length < dataOffset + sourceLength) throw new Error("PPM frame is truncated.");

  return { width, height, pixels: Buffer.from(ppm.subarray(dataOffset, dataOffset + sourceLength)) };
}

function pngInput({ width, height, pixels }) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || !Buffer.isBuffer(pixels) || pixels.length !== width * height * 3) {
    throw new Error("Invalid RGB frame.");
  }
  const scanlines = Buffer.allocUnsafe((width * 3 + 1) * height);
  for (let row = 0; row < height; row++) {
    const targetOffset = row * (width * 3 + 1);
    scanlines[targetOffset] = 0;
    pixels.copy(scanlines, targetOffset + 1, row * width * 3, (row + 1) * width * 3);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2; // RGB
  return { width, height, header, scanlines };
}

function pngImage({ width, height, header }, compressed) {
  return {
    width,
    height,
    png: Buffer.concat([
      Buffer.from("89504e470d0a1a0a", "hex"),
      pngChunk("IHDR", header),
      pngChunk("IDAT", compressed),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  };
}

export function rgbToPng(rgb) {
  const input = pngInput(rgb);
  return pngImage(input, zlib.deflateSync(input.scanlines));
}

async function encodeRgbToPng(rgb) {
  const input = pngInput(rgb);
  // Spending hundreds of milliseconds trying to compress noise buys no useful
  // size reduction. Sample across the frame, then use lossless stored blocks
  // for incompressible pixels; ordinary UI frames use fast compression.
  const sampleSize = Math.min(input.scanlines.length, 16 * 1024);
  const sample = Buffer.allocUnsafe(sampleSize);
  for (let offset = 0; offset < sampleSize; offset += 1024) {
    const length = Math.min(1024, sampleSize - offset);
    const source = Math.floor(offset / sampleSize * Math.max(0, input.scanlines.length - length));
    input.scanlines.copy(sample, offset, source, source + length);
  }
  const level = zlib.deflateSync(sample, { level: 1 }).length >= sampleSize * 0.97 ? 0 : 3;
  return pngImage(input, await deflate(input.scanlines, { level }));
}

export function rgbToPngAsync(rgb, { signal } = {}) {
  return imageWorkQueue.run(() => encodeRgbToPng(typeof rgb === "function" ? rgb() : rgb), { signal });
}

export function ppmToPng(ppm) {
  return rgbToPng(ppmToRgb(ppm));
}

export function isNearlyBlackFrame({ pixels }) {
  // Apollo's virtual display can initially be black except for the cursor.
  // Quiet pixels alone do not prove that its Desktop surface is ready.
  const stride = Math.max(1, Math.ceil(pixels.length / 3 / 8192)) * 3;
  let samples = 0;
  let visible = 0;
  for (let offset = 0; offset < pixels.length; offset += stride) {
    samples++;
    if (pixels[offset] > 16 || pixels[offset + 1] > 16 || pixels[offset + 2] > 16) visible++;
  }
  return samples === 0 || visible / samples < 0.001;
}

export class SessionManager extends EventEmitter {
  constructor({
    bridgePath = defaultBridgePath(),
    rootDirectory = sessionRoot,
    readServerInfo = getServerInfo,
    readHostStatus = getAuthenticatedHostStatus,
    launchRemoteApp = launchApp,
    releaseTimeoutMs = 3_000,
  } = {}) {
    super();
    this.bridgePath = bridgePath;
    this.rootDirectory = rootDirectory;
    this.readServerInfo = readServerInfo;
    this.readHostStatus = readHostStatus;
    this.launchRemoteApp = launchRemoteApp;
    this.releaseTimeoutMs = releaseTimeoutMs;
    this.sessions = new Map();
    this.endedSessions = new Map();
    this.startReservation = null;
    this.shuttingDown = false;
  }

  find(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`No active session named '${sessionId}'.`);
    return session;
  }

  status(sessionId) {
    return this.endedSessions.get(sessionId) ?? sessionView(this.find(sessionId));
  }

  list() {
    return [...this.endedSessions.values(), ...[...this.sessions.values()].map(sessionView)];
  }

  assertAcceptingStarts() {
    if (this.shuttingDown) throw new Error("The Moonlight MCP is shutting down.");
  }

  hasStartReservation() {
    return this.startReservation !== null;
  }

  async start(profile, { appId = DESKTOP_APP_ID, appName = "Desktop", width = DESKTOP_STREAM_PROFILES[DEFAULT_DESKTOP_STREAM_PROFILE].width, height = DESKTOP_STREAM_PROFILES[DEFAULT_DESKTOP_STREAM_PROFILE].height, fps = DESKTOP_STREAM_PROFILES[DEFAULT_DESKTOP_STREAM_PROFILE].fps, bitrate = DESKTOP_STREAM_PROFILES[DEFAULT_DESKTOP_STREAM_PROFILE].bitrate } = {}) {
    this.assertAcceptingStarts();
    const occupiedSession = [...this.sessions.values()].find((session) =>
      ["launching", "starting", "active", "stopping"].includes(session.state));
    if (occupiedSession) {
      throw new Error(`Moonlight transport session '${occupiedSession.id}' is ${occupiedSession.state}. Wait for it to end before starting another session.`);
    }
    if (this.startReservation) {
      throw new Error("A Moonlight transport launch is already being prepared. Wait for it to return or fail before starting another session.");
    }
    this.startReservation = { startedAt: Date.now() };

    try {
      await fs.access(this.bridgePath);
      const serverInfo = await this.readServerInfo(profile.host);
      await this.assertHostFree(profile);
      this.assertAcceptingStarts();

      const id = randomBytes(12).toString("hex");
      const framePath = path.join(this.rootDirectory, id, "latest.ppm");

      const inputKey = randomBytes(16);
      const inputIv = Buffer.alloc(16);
      randomBytes(4).copy(inputIv);
      const session = {
        id,
        profile,
        profileId: profile.id,
        appId,
        appName,
        width,
        height,
        fps,
        bitrate,
        directory: null,
        framePath,
        state: "launching",
        frameSequence: 0,
        frameCapturedAt: null,
        visualBaselineStable: null,
        lastEvent: appId === DESKTOP_APP_ID ? "launching_desktop" : "launching_provider_app",
        waiters: [],
        child: null,
        launchAttempted: false,
        launchPromise: null,
        stopping: false,
        stopPromise: null,
        unexpectedCleanupPromise: null,
        snapshots: new Map(),
        snapshotOrder: [],
        latestSnapshotId: null,
        templates: new Map(),
        captureProtocol: null,
        captureRequestId: 0,
        captureInFlight: null,
        lastCaptureSequence: -1,
        capturePerformance: { captures: 0, pngEncodes: 0, pngCacheHits: 0 },
        inputSequence: -1,
        inputRevision: 0,
      };
      this.sessions.set(id, session);

      try {
        session.launchPromise = this.launchWhenFree(session, { appId, width, height, fps, inputKey, inputIv });
        const launch = await session.launchPromise;
        if (session.stopping) throw new Error("Moonlight transport stopped before it connected.");
        session.state = "starting";
        session.lastEvent = "starting_native_transport";
        await this.startBridge(session, { serverInfo, rtspSessionUrl: launch.rtspSessionUrl, inputKey, inputIv });
        await this.waitFor(session, (event) => event.type === "connected" || TERMINAL_EVENTS.includes(event.type), 25_000);
        if (session.stopping || session.state !== "active") throw new Error(`Moonlight transport did not connect (${session.lastEvent}).`);
        // Apollo can publish several transitional frames while its Desktop
        // capture surface comes up. A frame count alone is not reliable, so
        // attempt to establish two consecutive quiet frames before returning;
        // continuously animated Desktops remain usable and are marked as such.
        await this.waitForVisualBaseline(session);
        if (session.stopping || session.state !== "active") {
          throw new Error("Moonlight transport ended while preparing the Desktop.");
        }
        return sessionView(session);
      } catch (error) {
        await this.stop(id, { keepRecord: true }).catch(() => {});
        throw error;
      } finally {
        inputKey.fill(0);
        inputIv.fill(0);
      }
    } finally {
      this.startReservation = null;
    }
  }

  async assertHostFree(profile) {
    // Apollo's public serverinfo always says FREE, even with an app running.
    const host = await this.readHostStatus(profile);
    if (!hasAuthenticatedHostState(host)) throw new Error("Unable to verify that the Moonlight host is free.");
    if (!hostIsFree(host)) {
      throw new Error("The Moonlight streaming channel is already in use or still releasing an app. Wait for the host to become free.");
    }
  }

  async launchWhenFree(session, options) {
    // Register the session before creating scratch or launching remotely, so
    // shutdown can wait for this work and remove only a directory we created.
    await fs.mkdir(this.rootDirectory, { recursive: true, mode: 0o700 });
    const directory = path.dirname(session.framePath);
    await fs.mkdir(directory, { mode: 0o700 });
    session.directory = directory;
    await fs.chmod(directory, 0o700);

    for (let attempt = 0; ; attempt++) {
      if (attempt > 0 && !session.stopping) await this.assertHostFree(session.profile);
      if (session.stopping) throw new Error("Moonlight transport stopped before launch.");
      try {
        session.launchAttempted = true;
        return await this.launchRemoteApp(session.profile, options);
      } catch (error) {
        if (session.stopping || !isTransientCaptureStartError(error) || attempt === 2) throw error;
        session.lastEvent = `retrying_video_capture_${attempt + 1}`;
        await delay(750 * (attempt + 1));
      }
    }
  }

  async startBridge(session, { serverInfo, rtspSessionUrl, inputKey, inputIv }) {
    const child = spawn(this.bridgePath, [], { stdio: ["pipe", "pipe", "pipe"] });
    session.child = child;
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      let newline;
      while ((newline = stdout.indexOf("\n")) !== -1) {
        const line = stdout.slice(0, newline);
        stdout = stdout.slice(newline + 1);
        try { this.handleBridgeEvent(session, JSON.parse(line)); } catch { /* native diagnostic outside its NDJSON protocol */ }
      }
    });
    child.stderr.resume();
    child.stdin.on("error", (error) => {
      if (!session.stopping) this.handleBridgeEvent(session, { type: "bridge_error", detail: error.message });
    });
    child.on("error", (error) => this.handleBridgeEvent(session, { type: "bridge_error", detail: error.message }));
    child.on("exit", (code, signal) => this.handleBridgeEvent(session, { type: "exit", code, signal }));

    const config = {
      host: session.profile.host.address,
      app_version: serverInfo.appVersion,
      gfe_version: serverInfo.gfeVersion,
      rtsp_url: rtspSessionUrl,
      frame_path: session.framePath,
      input_key_hex: inputKey.toString("hex"),
      input_iv_hex: inputIv.toString("hex"),
      codec_mode_support: serverInfo.codecModeSupport,
      width: session.width,
      height: session.height,
      fps: session.fps,
      bitrate: session.bitrate,
    };
    const payload = `${Object.entries(config).map(([key, value]) => `${key}=${noLineBreaks(value, key)}`).join("\n")}\nstart\n`;
    child.stdin.write(payload);
  }

  handleBridgeEvent(session, event) {
    if (session.state === "ended") return;
    const wasActive = session.state === "active";
    session.lastNativeEvent = event;
    session.lastEvent = event.type;
    if (event.type === "connected" && !session.stopping) session.state = "active";
    if (event.type === "capabilities") session.captureProtocol = event.captureProtocol;
    if (event.type === "input" && Number.isSafeInteger(event.frameSequence) && event.frameSequence >= 0) {
      session.inputSequence = Math.max(session.inputSequence ?? -1, event.frameSequence);
    }
    if (event.type === "frame") {
      session.frameSequence = event.sequence;
      session.width = event.width;
      session.height = event.height;
      session.frameCapturedAt = new Date().toISOString();
    }
    if (["stage_failed", "connection_error", "bridge_error", "terminated"].includes(event.type) && session.state !== "stopping") session.state = "failed";
    if (event.type === "exit" && session.state !== "stopping") session.state = "ended";
    for (const waiter of session.waiters.splice(0)) {
      if (waiter.predicate(event)) waiter.resolve(event);
      else session.waiters.push(waiter);
    }
    this.emit("event", sessionView(session));
    if (wasActive && !session.stopping && ["terminated", "connection_error", "bridge_error", "exit"].includes(event.type)) {
      this.cleanupUnexpected(session, event.type);
    }
  }

  cleanupUnexpected(session, reason) {
    if (session.unexpectedCleanupPromise) return session.unexpectedCleanupPromise;
    session.unexpectedStopReason = reason;
    session.unexpectedCleanupPromise = this.stop(session.id, { keepRecord: true })
      .then((status) => this.emit("event", status))
      .catch(() => {
        session.lastEvent = `cleanup_failed_after_${reason}`;
        this.emit("event", sessionView(session));
      });
    return session.unexpectedCleanupPromise;
  }

  waitFor(session, predicate, timeoutMs) {
    if (session.lastNativeEvent && predicate(session.lastNativeEvent)) return Promise.resolve(session.lastNativeEvent);
    let cancel;
    const waiting = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        session.waiters = session.waiters.filter((waiter) => waiter !== current);
        reject(new Error("Timed out waiting for Moonlight transport startup."));
      }, timeoutMs);
      const current = {
        predicate,
        resolve: (event) => { clearTimeout(timeout); resolve(event); },
      };
      session.waiters.push(current);
      cancel = () => {
        clearTimeout(timeout);
        session.waiters = session.waiters.filter((waiter) => waiter !== current);
      };
    });
    waiting.cancel = cancel;
    return waiting;
  }

  async waitForVisualBaseline(session) {
    let sequence = session.frameSequence;
    let previous = null;
    let stablePairs = 0;
    let lastComparison = null;
    const startedAt = Date.now();
    for (let attempt = 0; attempt < 24; attempt++) {
      const event = await this.waitFor(session, (next) =>
        (next.type === "frame" && next.sequence > sequence) ||
        TERMINAL_EVENTS.includes(next.type), 5_000);
      if (event.type !== "frame") throw new Error(`Moonlight transport ended before its visual baseline was ready (${event.type}).`);
      sequence = event.sequence;
      const current = await this.captureSnapshot(session.id, 500);
      if (previous && Date.now() - startedAt >= 750 && !isNearlyBlackFrame(current)) {
        lastComparison = diffRgb(previous, current, { pixelThreshold: 32 });
        if (lastComparison.changedPixelFraction < 0.003) stablePairs++;
        else stablePairs = 0;
        if (stablePairs >= 2) {
          session.lastEvent = "visual_baseline_ready";
          session.visualBaselineStable = true;
          return current;
        }
      } else stablePairs = 0;
      previous = current;
      // Sample stability over time, not a fixed frame count: metadata can now
      // arrive at 30 fps, independently of expensive RGB publication.
      await delay(100);
    }
    // Games, video, and animated launchers may never have two quiet frames.
    // They are still usable Desktop sessions; expose that fact so callers can
    // scope their visual comparison to a relevant UI region instead of
    // treating a live animated desktop as a failed connection.
    session.lastEvent = "visual_baseline_unstable";
    session.visualBaselineStable = false;
    return previous;
  }

  async requestFrame(session, maxAgeMs, inputRevision) {
    if (session.captureProtocol !== 1) {
      throw new Error("The native bridge does not support on-demand capture. Rebuild it with npm run build:native.");
    }
    if (!session.frameCapturedAt || Date.now() - Date.parse(session.frameCapturedAt) > maxAgeMs || session.frameSequence <= (session.inputSequence ?? -1)) {
      const previousSequence = session.frameSequence;
      const waiting = this.waitFor(session, (next) =>
        (next.type === "frame" && next.sequence > Math.max(previousSequence, session.inputSequence ?? -1)) || TERMINAL_EVENTS.includes(next.type), 4_000);
      // IDR is recovery for a stalled decoder, not the normal screenshot path.
      try {
        if (!session.frameCapturedAt || Date.now() - Date.parse(session.frameCapturedAt) > maxAgeMs) this.send(session.id, "frame");
      } catch (error) { waiting.cancel?.(); throw error; }
      const event = await waiting;
      if (event.type !== "frame") throw new Error("No fresh video frame is available from the Moonlight session.");
      if (event.sequence <= (session.inputSequence ?? -1)) return null;
    }
    if ((session.inputRevision ?? 0) !== inputRevision) return null;
    const inputSequence = session.inputSequence ?? -1;
    const requestId = ++session.captureRequestId;
    const requestedAt = Date.now();
    const waiting = this.waitFor(session, (event) =>
      ((event.type === "capture" || event.type === "capture_error") && event.requestId === requestId) || TERMINAL_EVENTS.includes(event.type), 4_000);
    try { this.send(session.id, `capture ${requestId}`); }
    catch (error) { waiting.cancel?.(); throw error; }
    const reply = await waiting;
    if (reply.type === "capture_error") throw new Error(`Moonlight capture failed: ${reply.detail ?? "native publication failed"}.`);
    if (reply.type !== "capture") throw new Error(`Moonlight transport ended during capture (${reply.type}).`);
    // Native age is measured before the stdout delivery/Node event queue.
    // Counting the full request round trip gives a conservative age bound;
    // delayed replies must never make old pixels appear newly captured.
    const frameCapturedAt = requestedAt - reply.ageMs;
    if (!Number.isSafeInteger(reply.sequence) || reply.sequence < 1 || !Number.isFinite(reply.ageMs) || reply.ageMs < 0 || Date.now() - frameCapturedAt > maxAgeMs) {
      throw new Error("The native bridge returned a stale or invalid capture.");
    }
    // A capture can acknowledge a frame newer than the last throttled
    // frame notification. Input must invalidate that frame too.
    session.lastCaptureSequence = Math.max(session.lastCaptureSequence ?? -1, reply.sequence);
    if ((session.inputRevision ?? 0) !== inputRevision) {
      session.inputSequence = Math.max(session.inputSequence ?? -1, reply.sequence);
      return null;
    }
    if (reply.sequence <= (session.inputSequence ?? -1)) {
      if ((session.inputSequence ?? -1) > inputSequence) return null;
      throw new Error("The native bridge returned a stale or invalid capture.");
    }
    const readStarted = performance.now();
    const rgb = ppmToRgb(await fs.readFile(session.framePath));
    if (Date.now() - frameCapturedAt > maxAgeMs) throw new Error("The published capture expired while reading its pixels.");
    if (rgb.width !== reply.width || rgb.height !== reply.height) throw new Error("Native capture dimensions do not match the published pixels.");
    Object.assign(session.capturePerformance, {
      nativeConversionMs: reply.conversionMs,
      nativePublishMs: reply.publishMs,
      pixelReadMs: performance.now() - readStarted,
      decodedFrameAgeMs: reply.ageMs,
    });
    return { rgb, frameSequence: reply.sequence, frameCapturedAt: new Date(frameCapturedAt).toISOString() };
  }

  async captureSnapshot(sessionId, maxAgeMs = 500) {
    const session = this.find(sessionId);
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 1) throw new Error("maxAgeMs must be a positive number.");
    const usable = (snapshot) => snapshot && snapshot.frameSequence > (session.inputSequence ?? -1) && Date.now() - Date.parse(snapshot.frameCapturedAt) <= maxAgeMs;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (session.state !== "active") throw new Error(`Session '${sessionId}' is not active (${session.state}).`);
      const latest = session.snapshots.get(session.latestSnapshotId);
      if (usable(latest) && latest.frameSequence === session.frameSequence) return latest;

      if (!session.captureInFlight) {
        const started = performance.now();
        const inputRevision = session.inputRevision ?? 0;
        session.capturePerformance ??= { captures: 0, pngEncodes: 0, pngCacheHits: 0 };
        session.captureInFlight = (async () => {
          try {
            const frame = await this.requestFrame(session, maxAgeMs, inputRevision);
            if (session.state !== "active") throw new Error(`Session '${sessionId}' ended during capture.`);
            if (!frame || (session.inputRevision ?? 0) !== inputRevision) return null;
            const snapshot = this.rememberSnapshot(session, frame.rgb, frame);
            session.capturePerformance.captures++;
            session.capturePerformance.captureMs = performance.now() - started;
            return snapshot;
          } finally {
            session.captureInFlight = null;
          }
        })();
      }

      const snapshot = await session.captureInFlight;
      if (usable(snapshot)) return snapshot;
    }
    throw new Error("No fresh video frame is available after the latest input.");
  }

  async snapshotPng(sessionId, snapshotId) {
    const session = this.find(sessionId);
    const signal = this.imageSignal(sessionId);
    session.capturePerformance ??= { captures: 0, pngEncodes: 0, pngCacheHits: 0 };
    const snapshot = this.getSnapshot(sessionId, snapshotId);
    const cached = session.encodedFrame;
    if (cached && cached.width === snapshot.width && cached.height === snapshot.height && cached.pixels.equals(snapshot.pixels)) {
      session.capturePerformance.pngCacheHits++;
      const png = await cached.promise;
      signal.throwIfAborted();
      return png;
    }
    const started = performance.now();
    const encoded = { width: snapshot.width, height: snapshot.height, pixels: snapshot.pixels };
    encoded.promise = rgbToPngAsync(snapshot, { signal }).then((image) => {
      session.capturePerformance.pngEncodeMs = performance.now() - started;
      return image.png;
    }).catch((error) => {
      if (session.encodedFrame === encoded) session.encodedFrame = null;
      throw error;
    });
    session.capturePerformance.pngEncodes++;
    session.encodedFrame = encoded;
    return encoded.promise;
  }

  imageSignal(sessionId) {
    const session = this.find(sessionId);
    if (session.state !== "active") throw new Error(`Session '${sessionId}' is not accepting image work (${session.state}).`);
    session.imageAbortController ??= new AbortController();
    return session.imageAbortController.signal;
  }

  async cropPng(sessionId, snapshotId, region) {
    const signal = this.imageSignal(sessionId);
    const snapshot = this.getSnapshot(sessionId, snapshotId);
    // Queue admission precedes crop allocation, not just zlib compression.
    return rgbToPngAsync(() => cropRgb(snapshot, region), { signal });
  }

  async capture(sessionId, maxAgeMs = 500) {
    const snapshot = await this.captureSnapshot(sessionId, maxAgeMs);
    const png = await this.snapshotPng(sessionId, snapshot.id);
    return { ...sessionView(this.find(sessionId)), width: snapshot.width, height: snapshot.height, frameSequence: snapshot.frameSequence, frameCapturedAt: snapshot.frameCapturedAt, png, snapshotId: snapshot.id, pixels: snapshot.pixels };
  }

  rememberSnapshot(session, rgb, metadata = session) {
    const latest = session.latestSnapshotId ? session.snapshots.get(session.latestSnapshotId) : null;
    if (latest && latest.frameSequence === metadata.frameSequence && latest.width === rgb.width && latest.height === rgb.height) return latest;
    const snapshot = {
      id: `${session.id}-${metadata.frameSequence}-${randomBytes(4).toString("hex")}`,
      width: rgb.width,
      height: rgb.height,
      pixels: rgb.pixels,
      frameSequence: metadata.frameSequence,
      frameCapturedAt: metadata.frameCapturedAt,
    };
    session.snapshots.set(snapshot.id, snapshot);
    session.snapshotOrder.push(snapshot.id);
    session.latestSnapshotId = snapshot.id;
    session.snapshotBytes = (session.snapshotBytes ?? 0) + snapshot.pixels.length;
    while (session.snapshotOrder.length > 1 && (session.snapshotOrder.length > 12 || session.snapshotBytes > MAX_SNAPSHOT_BYTES)) {
      const expired = session.snapshots.get(session.snapshotOrder.shift());
      session.snapshotBytes -= expired.pixels.length;
      session.snapshots.delete(expired.id);
    }
    return snapshot;
  }

  getSnapshot(sessionId, snapshotId) {
    const session = this.find(sessionId);
    const id = snapshotId ?? session.latestSnapshotId;
    if (!id) throw new Error("Capture a screen snapshot before using a vision helper.");
    const snapshot = session.snapshots.get(id);
    if (!snapshot) throw new Error(`No retained screen snapshot named '${id}' for this session.`);
    return snapshot;
  }

  createTemplate(sessionId, snapshotId, frame) {
    const session = this.find(sessionId);
    this.getSnapshot(sessionId, snapshotId);
    const id = `${session.id}-template-${randomBytes(5).toString("hex")}`;
    session.templates.set(id, { id, width: frame.width, height: frame.height, pixels: Buffer.from(frame.pixels), sourceSnapshotId: snapshotId });
    return { id, width: frame.width, height: frame.height, sourceSnapshotId: snapshotId };
  }

  getTemplate(sessionId, templateId) {
    const session = this.find(sessionId);
    const template = session.templates.get(templateId);
    if (!template) throw new Error(`No retained screen template named '${templateId}' for this session.`);
    return template;
  }

  async waitForVisualChange(sessionId, {
    baselineSnapshotId,
    timeoutMs = 5_000,
    minChangedFraction = 0.003,
    pixelThreshold = 32,
    region,
  } = {}) {
    const session = this.find(sessionId);
    if (session.state !== "active") throw new Error(`Session '${sessionId}' is not active (${session.state}).`);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 30_000) throw new Error("timeoutMs must be an integer from 250 through 30000.");
    if (typeof minChangedFraction !== "number" || minChangedFraction <= 0 || minChangedFraction > 1) throw new Error("minChangedFraction must be greater than 0 and at most 1.");
    const baseline = this.getSnapshot(sessionId, baselineSnapshotId);
    const deadline = Date.now() + timeoutMs;
    let sequence = session.frameSequence;
    let current = baseline;
    let comparison = this.diffRegion(baseline, current, { pixelThreshold, region });
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      let event;
      try {
        event = await this.waitFor(session, (next) =>
          (next.type === "frame" && next.sequence > sequence) ||
          TERMINAL_EVENTS.includes(next.type), Math.min(remaining, 1_000));
      } catch {
        this.send(sessionId, "frame");
        continue;
      }
      if (event.type !== "frame") throw new Error(`Moonlight transport ended while waiting for a visual change (${event.type}).`);
      sequence = event.sequence;
      current = await this.captureSnapshot(sessionId, 500);
      comparison = this.diffRegion(baseline, current, { pixelThreshold, region });
      if (comparison.changedPixelFraction >= minChangedFraction) {
        return { changed: true, baseline, current, comparison };
      }
    }
    return { changed: false, baseline, current, comparison, timedOut: true };
  }

  diffRegion(baseline, current, { pixelThreshold, region }) {
    if (!region) return diffRgb(baseline, current, { pixelThreshold });
    const baselineCrop = cropRgb(baseline, region);
    const currentCrop = cropRgb(current, region);
    const comparison = diffRgb(baselineCrop, currentCrop, { pixelThreshold });
    if (comparison.boundingBox) {
      comparison.boundingBox = {
        ...comparison.boundingBox,
        x: comparison.boundingBox.x + baselineCrop.x,
        y: comparison.boundingBox.y + baselineCrop.y,
      };
    }
    return comparison;
  }

  send(sessionId, command) {
    const session = this.find(sessionId);
    if (session.state !== "active" || !session.child?.stdin.writable) throw new Error(`Session '${sessionId}' is not accepting input.`);
    if (/^(mouse|button|key|scroll|text)\s/.test(command)) {
      session.inputSequence = Math.max(session.inputSequence ?? -1, session.frameSequence, session.lastCaptureSequence ?? -1);
      session.inputRevision = (session.inputRevision ?? 0) + 1;
    }
    session.child.stdin.write(`${command}\n`);
    return sessionView(session);
  }

  async stop(sessionId, { keepRecord = false } = {}) {
    const ended = this.endedSessions.get(sessionId);
    if (ended) return ended;
    const session = this.find(sessionId);
    if (session.stopPromise) return session.stopPromise;
    session.stopPromise = this.stopSession(session, { keepRecord });
    try {
      return await session.stopPromise;
    } finally {
      if (session.state !== "ended") session.stopPromise = null;
    }
  }

  async stopAll() {
    this.shuttingDown = true;
    return Promise.all([...this.sessions.keys()].map((id) => this.stop(id, { keepRecord: true })));
  }

  async stopSession(session, { keepRecord }) {
    session.stopping = true;
    session.state = "stopping";
    session.imageAbortController?.abort(new Error(`Session '${session.id}' ended during image processing.`));
    this.handleBridgeEvent(session, { type: "stopping" });

    // A /launch response can arrive after stopping starts. Let that request
    // settle, while start() refuses to start a bridge for a stopping session.
    await session.launchPromise?.catch(() => {});
    const child = session.child;
    if (bridgeRunning(child)) {
      if (child.stdin?.writable) child.stdin.end("stop\n");
      if (!await waitForBridgeExit(child, 5_000)) {
        child.kill("SIGKILL");
        if (!await waitForBridgeExit(child, 2_000)) {
          throw new Error("The local Moonlight transport has not exited.");
        }
      }
    }

    await session.captureInFlight?.catch(() => {});
    if (session.directory) {
      try {
        await fs.rm(session.directory, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        session.scratchCleanup = "failed";
      }
    }
    session.snapshots?.clear();
    session.templates?.clear();
    session.snapshotOrder = [];
    session.snapshotBytes = 0;
    session.latestSnapshotId = null;
    session.encodedFrame = null;
    // Explicit stops report authenticated host release. After stdio shutdown
    // there is no caller to receive that result, and its deadline must not
    // delay the exit once the owned transport and scratch files are gone.
    if (session.launchAttempted && !this.shuttingDown) {
      session.hostRelease = await this.verifyHostRelease(session.profile);
    }
    session.state = "ended";
    session.lastEvent = session.unexpectedStopReason ? `ended_after_${session.unexpectedStopReason}` : "stopped";

    const status = sessionView(session);
    this.sessions.delete(session.id);
    if (keepRecord) {
      this.endedSessions.set(session.id, status);
      if (this.endedSessions.size > MAX_ENDED_SESSIONS) {
        this.endedSessions.delete(this.endedSessions.keys().next().value);
      }
    }
    return status;
  }

  async verifyHostRelease(profile) {
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = setTimeout(() => controller.abort(), this.releaseTimeoutMs);
    let lastStatus;
    try {
      while (!signal.aborted) {
        const host = await this.readHostStatus(profile, { signal }).catch(() => null);
        if (signal.aborted) break;
        lastStatus = host && hasAuthenticatedHostState(host) ? host : null;
        if (lastStatus && hostIsFree(lastStatus)) return { status: "released", currentGame: 0 };
        await delay(100, undefined, { signal });
      }
    } catch {
      if (!signal.aborted) return { status: "unverified" };
    } finally {
      clearTimeout(deadline);
    }
    return lastStatus ? { status: "busy", currentGame: lastStatus.currentGame } : { status: "unverified" };
  }
}
