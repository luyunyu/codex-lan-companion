import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { test } from "node:test";
import { desktopConnection, startSharedDesktop } from "../scripts/start-shared-desktop.js";

test("shared launcher starts a private CLI, passes a usable local endpoint and cleans up after Desktop", {
  skip: !process.env.CODEX_LAN_TEST_CLI || process.platform !== "darwin", timeout: 15000
}, async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "clc-launch-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const desktop = path.join(home, "desktop-fixture");
  const options = { home, desktop, cli: process.env.CODEX_LAN_TEST_CLI };
  await fs.writeFile(desktop, `#!/usr/bin/env node
const WebSocket = require(${JSON.stringify(createRequire(import.meta.url).resolve("ws"))});
const ws = new WebSocket(process.env.CODEX_APP_SERVER_WS_URL);
const timer = setTimeout(() => process.exit(2), 4000);
ws.on("open", () => ws.send(JSON.stringify({ id: 1, method: "initialize",
  params: { clientInfo: { name: "fixture", version: "1" } } })));
ws.on("message", (data) => {
  const reply = JSON.parse(data);
  if (reply.id !== 1) return;
  if (reply.result?.codexHome !== process.env.CODEX_HOME) process.exit(3);
  clearTimeout(timer);
  ws.close();
});
`, { mode: 0o700 });
  const status = () => startSharedDesktop({ ...options, checkOnly: true });
  assert.deepEqual(await status(), { desktopRunning: false, desktopConnected: false, sharedServerReachable: false });
  await startSharedDesktop(options);
  assert.equal((await status()).sharedServerReachable, false);
});

test("a reachable server does not prove that Desktop is connected", () => {
  const processes = "  12 1 /Applications/ChatGPT\n13 12 /Helper With Spaces\n14 1 /unrelated";
  const inspect = (sockets) => desktopConnection(processes, "/Applications/ChatGPT", "/private/test", sockets);
  const server = "codex 42 user 21u unix 0xaea 0t0 /private/test\n";
  assert.equal(inspect(server + "node 14 user 1u unix 0x13 0t0 ->0xaea").desktopConnected, false);
  assert.equal(inspect(server + "Codex 13 user 1u unix 0x13 0t0 ->0xaea").desktopConnected, true);
  assert.equal(inspect(null).desktopConnected, null);
});
