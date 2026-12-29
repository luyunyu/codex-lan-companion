import assert from "node:assert/strict";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import {
  compactSharedThread, interruptSharedTurn, pendingSharedRequests, readSharedThreadSettings,
  respondSharedRequest, startSharedQueuedTurn, steerSharedTurn, verifiedSharedSocket
} from "../lib/shared-app-server.js";
import { deliverThreadInput } from "../lib/thread-delivery.js";

async function fixture(t) {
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

  return { home, server };
}

test("shared endpoint discovery rejects writable sockets and directories", { skip: process.platform === "win32" }, async (t) => {
  const { home } = await fixture(t);
  const endpoint = await verifiedSharedSocket(home);
  assert.equal(endpoint, path.join(home, "s"));
  await fs.chmod(endpoint, 0o620);
  assert.equal(await verifiedSharedSocket(home), null);
  await fs.chmod(endpoint, 0o600);
  await fs.chmod(path.join(home, "app-server-control"), 0o720);
  assert.equal(await verifiedSharedSocket(home), null);
});

test("shared delivery starts the idle queue head or steers a verified active turn exactly once", { skip: process.platform === "win32" }, async (t) => {
  const { home, server } = await fixture(t);
  let reportedHome = home;
  let status = "idle";
  let head = "entry";
  let loseResponse = false;
  const starts = [];
  const steers = [];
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
        "thread/queue/start": { turn: { id: "turn" } },
        "turn/steer": { turnId: "turn" }
      }[method];
      if (method === "turn/steer") {
        steers.push(params);
        if (loseResponse) { ws.terminate(); return; }
      }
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

  const input = [{ type: "text", text: "An addition" }];
  const steer = (check = async () => {}) => steerSharedTurn(home, "thread", input, "turn", check);
  await assert.rejects(steer(), { status: 409 });
  status = "active";
  reportedHome = os.tmpdir();
  await assert.rejects(steer(), { status: 409 });
  reportedHome = home;
  await assert.rejects(steer(async () => { throw new Error("Account changed"); }), /Account changed/);
  assert.equal(steers.length, 0);

  const deliver = () => deliverThreadInput({
    threadId: "thread", input, steer: true, allowQueue: true, settings: {},
    assertHome() {}, openLocal: async () => client, steerShared: () => steer(),
    sendDesktop: async () => { throw new Error("no-client-found"); }
  });
  await assert.rejects(deliver(), { status: 502 });
  assert.equal(steers.length, 1);
  loseResponse = false;
  methods.length = 0;
  assert.deepEqual(await deliver(), { mode: "app-server-shared", turnId: "turn" });
  assert.deepEqual(methods, ["initialize", "initialized", "thread/read", "turn/steer"]);
  assert.equal(steers.length, 2);
  assert.equal(steers[1].expectedTurnId, "turn");
  assert.ok(steers[1].clientUserMessageId);
  assert.deepEqual(steers[1].input, input);
  assert.equal(enqueues, 1, "neither shared steering attempt enqueued an entry");
});

test("shared control binds mutations to the matching active turn, or to an idle thread for compaction", { skip: process.platform === "win32" }, async (t) => {
  const { home, server } = await fixture(t);
  const thread = { id: "thread", model: "model", reasoningEffort: "high", status: { type: "notLoaded" } };
  const actions = [];
  let disconnect = false;
  server.on("connection", (ws) => {
    ws.on("message", (data) => {
      const { method, params, id } = JSON.parse(data);
      if (method === "initialized") return;
      const result = {
        initialize: { codexHome: home },
        "thread/read": { thread },
        "thread/turns/list": { data: [{ id: "current", status: "inProgress" }] }
      }[method];
      if (!result) {
        actions.push({ method, params });
        if (disconnect) return ws.terminate();
      }
      ws.send(JSON.stringify({ id, result: result || {} }));
    });
  });

  const check = async () => {};
  const interrupt = (turn = "current", assertHome = check) => interruptSharedTurn(home, "thread", turn, assertHome);
  const compact = (assertHome = check) => compactSharedThread(home, "thread", assertHome);
  const switched = async () => { throw new Error("home changed"); };
  assert.equal(await readSharedThreadSettings(home, "thread"), null);
  assert.equal(await interrupt(), null);
  assert.equal(await compact(), null);
  assert.equal(await pendingSharedRequests(home, "thread", null, check), null);
  thread.status.type = "active";
  assert.deepEqual(await pendingSharedRequests(home, "thread", null, check), []);
  assert.deepEqual(await readSharedThreadSettings(home, "thread"), { model: "model", reasoningEffort: "high" });
  await assert.rejects(compact(), { status: 409 });
  await assert.rejects(interrupt("stale"), { status: 409 });
  await assert.rejects(interrupt("current", switched), /home changed/);
  assert.equal(await interrupt(), "current");
  thread.status.type = "idle";
  await assert.rejects(interrupt(), { status: 409 });
  await assert.rejects(compact(switched), /home changed/);
  assert.equal(await compact(), true);
  disconnect = true;
  await assert.rejects(compact(), { status: 502 });
  assert.deepEqual(actions, [
    { method: "turn/interrupt", params: { threadId: "thread", turnId: "current" } },
    { method: "thread/compact/start", params: { threadId: "thread" } },
    { method: "thread/compact/start", params: { threadId: "thread" } }
  ]);
});

test("shared requests require an identical live replay, explicit response and matching resolution", { skip: process.platform === "win32" }, async (t) => {
  const { home, server } = await fixture(t);
  const thread = { id: "thread", status: { type: "active", activeFlags: ["waitingOnApproval", "waitingOnUserInput"] } };
  const params = { threadId: "thread", turnId: "turn", itemId: "item" };
  const question = { id: 0, method: "item/tool/requestUserInput", params: { ...params, isBlocking: true, questions: [{ id: "q", question: "Pick?" }] } };
  const command = { id: "rpc", method: "item/commandExecution/requestApproval", params: { ...params, command: "fixture" } };
  const resolved = (requestId, threadId = "thread") => ({ method: "serverRequest/resolved", params: { requestId, threadId } });
  const replies = [];
  let resolvedAlready = false;
  let lostReceipt = false;
  server.on("connection", (ws) => {
    const send = (value) => ws.send(JSON.stringify(value));
    ws.on("message", (data) => {
      const message = JSON.parse(data);
      const { method, id } = message;
      if (method === "initialized") return;
      if (!method) {
        replies.push(message);
        send(resolved(id, "foreign"));
        send(resolved("other"));
        if (lostReceipt) ws.close();
        else send(resolved(id));
        return;
      }
      const result = {
        initialize: { codexHome: home },
        "thread/read": { thread },
        "thread/resume": { thread },
        "thread/turns/list": { data: [{ id: "turn", status: "inProgress" }] }
      }[method];
      send({ id, result });
      if (method === "thread/resume") {
        assert.deepEqual(message.params, { threadId: "thread", excludeTurns: true });
        send(question);
        send(command);
        send({ ...command, id: "other-thread", params: { ...params, threadId: "other" } });
        send({ ...command, id: "stale", params: { ...params, turnId: "old" } });
        send({ ...question, id: "nonblocking", params: { ...params, isBlocking: false } });
        send({ method: "item/tool/call", id: "unsupported", params });
        if (resolvedAlready) send(resolved(question.id));
      }
    });
  });

  const check = async () => {};
  const snapshot = () => pendingSharedRequests(home, "thread", "turn", check);
  const [first, second, ...rest] = await snapshot();
  assert.match(first.id, /^shared:/);
  assert.equal(first.method, question.method);
  assert.equal(second.method, command.method);
  assert.deepEqual(rest, []);
  assert.equal((await snapshot())[0].id, first.id);
  const answer = { answers: { q: { answers: ["A"] } } };
  const reply = (current, result, turnId = "turn", assertHome = check) =>
    respondSharedRequest(home, "thread", turnId, current.id, current.method, result, assertHome);
  await assert.rejects(reply(first, () => answer, "stale"), { status: 409 });
  await assert.rejects(reply({ ...first, method: command.method }, () => answer), { status: 409 });
  question.params.questions[0].question = "Changed";
  await assert.rejects(reply(first, () => answer), { status: 409 });
  question.params.questions[0].question = "Pick?";
  let checks = 0;
  await assert.rejects(reply(first, () => answer, "turn", async () => {
    if (++checks === 2) throw new Error("home changed");
  }), /home changed/);
  await assert.rejects(reply(first, () => { throw new Error("invalid answer"); }), /invalid answer/);
  assert.deepEqual(replies, []);
  const submission = reply(first, (request) => {
    assert.deepEqual(request.params, question.params);
    return answer;
  });
  await assert.rejects(reply(first, () => answer), { status: 409 });
  assert.equal(await submission, true);
  resolvedAlready = true;
  assert.deepEqual((await snapshot()).map((item) => item.id), [second.id]);
  await assert.rejects(reply(first, () => answer), { status: 409 });
  lostReceipt = true;
  await assert.rejects(reply(second, () => ({ decision: "decline" })), { status: 502 });
  assert.deepEqual(replies, [{ id: 0, result: answer }, { id: "rpc", result: { decision: "decline" } }]);
});
