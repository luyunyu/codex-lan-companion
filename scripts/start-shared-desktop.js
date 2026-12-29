#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AppServerThreadClient } from "../lib/app-server-thread.js";
import { verifiedSharedSocket } from "../lib/shared-app-server.js";

async function liveSocket(home) {
  const endpoint = await verifiedSharedSocket(home);
  if (!endpoint) return null;
  const peer = await AppServerThreadClient.connectShared(endpoint, { home });
  if (!peer) return null;
  await peer.close();
  return endpoint;
}

// On macOS the socket's listening and accepted descriptors share a path.
// Match the peer address to Desktop or one of its helpers, not to our probe.
export function desktopConnection(processes, desktop, endpoint, sockets) {
  const children = new Map();
  const pids = new Set();
  for (const line of processes.split("\n")) {
    const row = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!row) continue;
    const [, pid, parent, command] = row;
    if (command === desktop) pids.add(pid);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(pid);
  }
  const desktopRunning = pids.size > 0;
  if (!desktopRunning || !endpoint) return { desktopRunning, desktopConnected: false };
  if (!sockets) return { desktopRunning, desktopConnected: null };
  for (const pid of pids) for (const child of children.get(pid) || []) pids.add(child);
  const addresses = new Set();
  const peers = [];
  for (const line of sockets.split("\n")) {
    const row = line.match(/^\S+\s+(\d+)\s+.+?\s+unix\s+(0x[0-9a-f]+)\s+\S+\s+(.+)$/i);
    if (!row) continue;
    const [, pid, address, name] = row;
    if (name === endpoint) addresses.add(address);
    if (pids.has(pid) && name.startsWith("->")) peers.push(name.slice(2));
  }
  const desktopConnected = addresses.size ? peers.some((peer) => addresses.has(peer)) : null;
  return { desktopRunning, desktopConnected };
}

// Scope the transport override to one Desktop process. Never replace a
// running Desktop, install a service or terminate a pre-existing server.
export async function startSharedDesktop({ home, desktop, cli, checkOnly = false }) {
  const processes = execFileSync("/bin/ps", ["-ax", "-o", "pid=,ppid=,comm="], { encoding: "utf8" });
  let endpoint = await liveSocket(home);
  let sockets;
  if (checkOnly && endpoint) {
    try {
      sockets = execFileSync("/usr/sbin/lsof", ["-nP", "-U", "-a", "-u", String(process.getuid())],
        { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    } catch { /* Report an unknown connection when macOS restricts inspection. */ }
  }
  const status = desktopConnection(processes, desktop, endpoint, sockets);
  if (checkOnly) return { ...status, sharedServerReachable: Boolean(endpoint) };
  if (status.desktopRunning) throw new Error("Quit Desktop first (Cmd+Q). This launcher will not stop a running session.");
  const env = { ...process.env, CODEX_HOME: home };
  delete env.CODEX_APP_SERVER_FORCE_CLI;
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
  delete env.CODEX_APP_SERVER_WS_URL;
  let server;
  let stopped;
  try {
    if (!endpoint) {
      server = spawn(cli, ["-c", "features.code_mode_host=true", "app-server", "--listen", "unix://"], {
        env, stdio: "ignore", cwd: home
      });
      await once(server, "spawn");
      stopped = once(server, "exit");
      for (let i = 0; i < 100 && server.exitCode == null && !endpoint; i++) {
        await pause(50);
        endpoint = await liveSocket(home);
      }
      if (!endpoint || server.exitCode != null) throw new Error("The local shared App Server could not start.");
    }
    if (/[?#%:\s]/.test(endpoint)) throw new Error("Unsupported socket path for Desktop's WebSocket transport.");
    env.CODEX_APP_SERVER_WS_URL = `ws+unix://localhost${endpoint}:/rpc`;
    const app = spawn(desktop, [], { env, stdio: "ignore", cwd: os.homedir() });
    await once(app, "spawn");
    console.log("Desktop started with a verified local App Server. Leave this terminal open until Desktop exits.");
    const [code] = await once(app, "exit");
    if (code) throw new Error(`Desktop exited with status ${code}.`);
  } finally {
    if (server && stopped && server.exitCode == null) {
      server.kill();
      await stopped;
    }
  }
}

async function main() {
  if (process.platform !== "darwin") throw new Error("This launcher requires macOS.");
  const desktop = ["/Applications/ChatGPT.app/Contents/MacOS/ChatGPT", "/Applications/Codex.app/Contents/MacOS/Codex"].find(existsSync);
  if (!desktop) throw new Error("Install ChatGPT or Codex Desktop under /Applications first.");
  const resources = path.resolve(path.dirname(desktop), "../Resources");
  const cli = process.env.CODEX_CLI || ["codex-cli/CodexCLI.app/Contents/MacOS/codex", "codex"]
    .map((name) => path.join(resources, name)).find(existsSync);
  if (!cli) throw new Error("Cannot locate the bundled Codex CLI.");
  const home = await fs.realpath(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--check")) throw new Error("Usage: npm run desktop:shared [-- --check]");
  const result = await startSharedDesktop({ home, desktop, cli, checkOnly: args.length > 0 });
  if (result) console.log(JSON.stringify(result));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
