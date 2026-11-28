import assert from "node:assert/strict";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { startSharedQueuedTurn } from "../lib/shared-app-server.js";
import { deliverThreadInput } from "../lib/thread-delivery.js";

test("shared delivery starts only the accepted head entry on its idle owner", { skip: process.platform === "win32" }, async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "clc-ws-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, "app-server-control");
  await fs.mkdir(dir, { mode: 0o700 });
  const httpServer = http.createServer();
  const server = new WebSocketServer({ server: httpServer, path: "/rpc" });
  const socket = path.join(dir, "app-server-control.sock");
  // A separate private target matches the CLI's symlink on macOS.
  const target = path.join(home, "s");
  httpServer.listen(target);
  await once(httpServer, "listening");
  await fs.chmod(target, 0o600);
  await fs.symlink(target, socket);
  t.after(async () => {
    for (const ws of server.clients) ws.terminate();
    server.close();
    await new Promise((resolve) => httpServer.close(resolve));
  });

  let reportedHome = home;
  let status = "idle";
  let head = "entry";
  let loseResponse = false;
  const starts = [];
  const methods = [];
  server.on("connection", (ws) => {
    ws.on("message", (data) => {
      const { method, id, params } = JSON.parse(data);
      methods.push(method);
      if (method === "initialized") return;
      const result = {
        initialize: { codexHome: reportedHome },
        "thread/read": { thread: { id: "thread", status: { type: status } } },
        "thread/queue/list": { data: [{ id: head }] },
        "thread/queue/start": { turn: { id: "turn" } }
      }[method];
      if (method === "thread/queue/start") {
        starts.push(params);
        if (loseResponse) { ws.terminate(); return; }
      }
      ws.send(JSON.stringify({ id, result }));
    });
  });

  const wake = (check = async () => {}) => startSharedQueuedTurn(home, "thread", "entry", check);
  assert.equal(await wake(), "turn");
  assert.deepEqual(methods, ["initialize", "initialized", "thread/read", "thread/queue/list", "thread/queue/start"]);
  assert.deepEqual(starts, [{ threadId: "thread", queuedSubmissionId: "entry" }]);
  for (status of ["active", "notLoaded", "systemError"]) assert.equal(await wake(), null);
  status = "idle";
  head = "older-entry";
  assert.equal(await wake(), null);
  head = "entry";
  reportedHome = os.tmpdir();
  assert.equal(await wake(), null);
  reportedHome = home;
  assert.equal(await wake(async () => { throw new Error("Account changed"); }), null);
  assert.equal(starts.length, 1);

  loseResponse = true;
  let enqueues = 0;
  const client = {
    active: new Map(), close: async () => {},
    resumeThread: async () => { throw new Error("thread already has an active writer"); },
    queueTurn: async () => { enqueues++; return "entry"; }
  };
  const result = await deliverThreadInput({
    threadId: "thread", input: [{ type: "text", text: "fixture" }], settings: {},
    localFirst: true, assertHome() {}, openLocal: async () => client,
    sendDesktop: async () => { throw new Error("no-client-found"); },
    startQueuedTurn: () => wake()
  });
  assert.deepEqual(result, { mode: "app-server-queue", queuedSubmissionId: "entry", turnId: null });
  assert.equal(enqueues, 1);
  assert.equal(starts.length, 2);
  assert.equal(await startSharedQueuedTurn(path.join(home, "missing"), "thread", "entry", async () => {}), null);
});
