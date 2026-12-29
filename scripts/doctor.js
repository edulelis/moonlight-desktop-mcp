#!/usr/bin/env node
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import packageInfo from "../package.json" with { type: "json" };
import { applicationDataDirectory, defaultBridgePath, defaultMoonlightCoreDirectory } from "../src/paths.js";

function commandVersion(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error || result.status !== 0) return null;
  return (result.stdout || result.stderr).trim().split("\n")[0] || "available";
}

function bridgeLoads(bridgePath) {
  // Empty stdin must be rejected before the bridge can contact a host.
  const result = spawnSync(bridgePath, [], {
    input: "", encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
  });
  if (result.error || result.status !== 2) return false;
  try {
    const events = result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    return events.some((event) => event?.type === "configuration_error");
  } catch {
    return false;
  }
}

const strict = process.argv.includes("--strict");
const major = Number(process.versions.node.split(".")[0]);
const platformSupported = ["darwin", "linux", "win32"].includes(process.platform);
const coreDirectory = defaultMoonlightCoreDirectory();
const bridgePath = defaultBridgePath();
const bridgeExists = existsSync(bridgePath);
const loaderFailed = strict && bridgeExists && !bridgeLoads(bridgePath);
const report = {
  name: packageInfo.name,
  version: packageInfo.version,
  platform: process.platform,
  architecture: process.arch,
  node: process.version,
  nodeSupported: major >= 20,
  platformSupported,
  dataDirectory: applicationDataDirectory(),
  moonlightCoreDirectory: coreDirectory,
  moonlightCoreReady: existsSync(`${coreDirectory}/CMakeLists.txt`),
  nativeBridgePath: bridgePath,
  nativeBridgeReady: bridgeExists && !loaderFailed,
  dependencies: {
    git: commandVersion("git", ["--version"]),
    cmake: commandVersion("cmake", ["--version"]),
  },
};
report.readyForDesktop = report.nodeSupported && report.platformSupported && report.nativeBridgeReady;

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`${report.name} ${report.version}`);
  console.log(`Platform: ${report.platform}/${report.architecture} | Node: ${report.node} (${report.nodeSupported ? "supported" : "Node 20+ required"})`);
  console.log(`Data: ${report.dataDirectory}`);
  console.log(`Moonlight core: ${report.moonlightCoreReady ? "ready" : "missing"} (${report.moonlightCoreDirectory})`);
  const bridgeStatus = loaderFailed ? "loader check failed" : report.nativeBridgeReady ? "ready" : "missing";
  console.log(`Native bridge: ${bridgeStatus} (${report.nativeBridgePath})`);
  console.log(`Tools: git ${report.dependencies.git ?? "missing"}; cmake ${report.dependencies.cmake ?? "missing"}`);
  if (!report.moonlightCoreReady) console.log("Next: npm run setup:native");
  else if (!report.nativeBridgeReady) console.log("Next: npm run build:native");
}

if (loaderFailed) console.error("The native bridge failed its startup check. Check executable permissions and required libraries, then rebuild.");
if (strict && !report.readyForDesktop) process.exitCode = 1;
