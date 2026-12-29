import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { AppServerThreadClient, createAppServerThread } from "../lib/app-server-thread.js";

const threadId = "01234567-1234-1234-1234-0123456789ab";
const options = { cli: "/mock/codex", home: "/account/home", cwd: "/repo", workspaceRoots: ["/repo", "/shared"], projectId: "project-id", title: "测试项目" };

function fixture({ changeResult = () => {}, respond = true, malformed = false, rejectMethod = "", readPreviews = ["First message"], completeBeforePreview = false } = {}) {
  const requests = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let launch;
  let reads = 0;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    child.emit("close", 0);
  };
  child.kill = close;
  child.stdin = new Writable({ write(chunk, encoding, done) {
    const request = JSON.parse(chunk.toString());
    requests.push(request);
    queueMicrotask(() => {
      if (request.id == null || !respond) return;
      if (malformed) { child.stdout.write("not JSON\n"); return; }
      let result = {};
      if (request.method === "thread/start") {
        result = { cwd: options.cwd, runtimeWorkspaceRoots: options.workspaceRoots, thread: { id: threadId, cwd: options.cwd, projectId: options.projectId } };
        changeResult(result);
      }
      if (request.method === "turn/start") result = { turn: { id: "test-turn" } };
      if (request.method === "thread/read") {
        if (completeBeforePreview && reads === 0) child.stdout.write(`${JSON.stringify({ method: "turn/completed", params: { threadId, turn: { id: "test-turn", status: "completed" } } })}\n`);
        result = { thread: { id: threadId, name: null, preview: readPreviews[Math.min(reads++, readPreviews.length - 1)] } };
      }
      const response = request.method === rejectMethod || (request.method === "thread/read" && result.thread.preview == null)
        ? { id: request.id, error: { message: "project unavailable" } }
        : { id: request.id, result };
      const bytes = Buffer.from(`${JSON.stringify({ method: "thread/started", params: { thread: { id: "unrelated" } } })}\n${JSON.stringify(response)}\n`);
      // Framing must survive split UTF-8 codepoints as well as split JSON records.
      for (let i = 0; i < bytes.length; i++) child.stdout.write(bytes.subarray(i, i + 1));
    });
    done();
  } });
  child.stdin.on("finish", () => queueMicrotask(close));
  return {
    requests,
    emit: (message) => child.stdout.write(`${JSON.stringify(message)}\n`),
    get closed() { return closed; },
    get launch() { return launch; },
    spawnProcess: (...args) => { launch = args; return child; }
  };
}

test("App Server persists a validated project thread, without sending a model turn", async () => {
  const mock = fixture();
  const result = await createAppServerThread(options, mock);
  assert.equal(result.threadId, threadId);
  assert.equal(mock.launch[0], options.cli);
  assert.deepEqual(mock.launch[1], ["app-server"]);
  assert.equal(mock.launch[2].cwd, options.cwd);
  assert.equal(mock.launch[2].env.CODEX_HOME, options.home);
  assert.deepEqual(mock.requests.map((request) => request.method), ["initialize", "initialized", "thread/start", "thread/name/set"]);
  assert.deepEqual(mock.requests[2].params, { cwd: options.cwd, runtimeWorkspaceRoots: options.workspaceRoots, projectId: options.projectId, threadSource: "user" });
  assert.deepEqual(mock.requests[3].params, { threadId, name: options.title });
  assert.equal(mock.requests[2].params.approvalPolicy, undefined);
  assert.equal(mock.requests[2].params.model, undefined);
  assert.equal(mock.closed, true);
});

test("default and legacy root selections omit a synthetic project id", async () => {
  const mock = fixture({ changeResult: (result) => { result.thread.projectId = null; } });
  await createAppServerThread({ ...options, projectId: undefined }, mock);
  assert.equal(Object.hasOwn(mock.requests[2].params, "projectId"), false);
});

test("wrong or unsupported cwd, membership and workspace roots fail before persistence", async () => {
  for (const changeResult of [
    (result) => { result.cwd = "/wrong"; },
    (result) => { result.thread.cwd = "/wrong"; },
    (result) => { delete result.thread.projectId; },
    (result) => { result.thread.projectId = "wrong"; },
    (result) => { delete result.runtimeWorkspaceRoots; },
    (result) => { result.runtimeWorkspaceRoots = ["/repo"]; },
    (result) => { result.runtimeWorkspaceRoots = ["/repo", "/wrong"]; }
  ]) {
    const mock = fixture({ changeResult });
    await assert.rejects(createAppServerThread(options, mock), (error) => {
      assert.match(error.message, /did not preserve/);
      assert.equal(error.threadId, undefined);
      return true;
    });
    assert.equal(mock.requests.some((request) => request.method === "thread/name/set"), false);
    assert.equal(mock.closed, true);
  }
});

test("errors, invalid framing and timeouts reject and close the temporary process", async () => {
  for (const config of [{ rejectMethod: "thread/start" }, { malformed: true }, { respond: false }]) {
    const mock = fixture(config);
    await assert.rejects(createAppServerThread(options, { ...mock, timeoutMs: 30 }), /project unavailable|invalid JSON|timed out/);
    assert.equal(mock.closed, true);
  }
  const mock = fixture({ rejectMethod: "thread/name/set" });
  await assert.rejects(createAppServerThread(options, mock), (error) => error.threadId === threadId);
  assert.equal(mock.closed, true);
});

test("background turns stay connected, route approvals and interrupt, then close to release the writer", async () => {
  const mock = fixture();
  const client = new AppServerThreadClient({ ...options, ...mock });
  try {
    await client.createThread(options);
    const result = await client.startTurn(threadId, [{ type: "text", text: "Test" }]);
    assert.equal(result.turn.id, "test-turn");
    assert.equal(mock.closed, false);
    assert.equal(client.active.get(threadId), "test-turn");
    await client.interrupt(threadId);
    assert.deepEqual(mock.requests.find((request) => request.method === "turn/interrupt").params, { threadId, turnId: "test-turn" });
    mock.emit({ id: 0, method: "item/commandExecution/requestApproval", params: { threadId, command: "test command" } });
    assert.equal(client.pendingApprovals(threadId).length, 1);
    assert.throws(() => client.respondToApproval("other", "0", "accept"), /no longer pending/);
    assert.equal(mock.requests.some((request) => request.id === 0), false);
    const receipt = client.respondToApproval(threadId, "0", "decline");
    assert.equal(client.pendingApprovals(threadId).length, 1);
    assert.throws(() => client.respondToApproval(threadId, "0", "decline"), { status: 409 });
    mock.emit({ method: "serverRequest/resolved", params: { threadId, requestId: 0 } });
    await receipt;
    assert.deepEqual(mock.requests.find((request) => request.id === 0).result, { decision: "decline" });
    assert.equal(client.pendingApprovals(threadId).length, 0);
    mock.emit({ method: "turn/completed", params: { threadId, turn: { id: "test-turn", status: "completed" } } });
    await client.exited;
    assert.equal(client.active.has(threadId), false);
    assert.equal(client.loaded.has(threadId), false);
    assert.equal(mock.closed, true);
    assert.equal(mock.requests.filter((request) => request.method === "turn/start").length, 1);
  } finally { await client.close(); }
});

test("unnamed first turns wait for a readable preview without renaming, resuming or sending twice", async () => {
  const mock = fixture({ readPreviews: [null, "", "  ", "First message"] });
  const client = new AppServerThreadClient({ ...options, ...mock });
  try {
    await client.createThread({ ...options, title: undefined });
    const result = await client.startFirstTurn(threadId, [{ type: "text", text: "First message" }], { model: "fixture-model", effort: "low" });
    assert.equal(result.firstMessagePersisted, true);
    assert.equal(result.turn.id, "test-turn");
    assert.equal(mock.requests.filter((request) => request.method === "thread/read").length, 4);
    assert.equal(mock.requests.filter((request) => request.method === "turn/start").length, 1);
    assert.equal(mock.requests.some((request) => ["thread/name/set", "thread/resume"].includes(request.method)), false);
    assert.equal(mock.requests.find((request) => request.method === "turn/start").params.effort, "low");
    assert.ok(mock.requests.filter((request) => request.method === "thread/read").every((request) => request.params.includeTurns === false));
  } finally { await client.close(); }
});

test("fast first turns release the writer only after their delayed preview has been checked", async () => {
  const mock = fixture({ readPreviews: ["", "First message"], completeBeforePreview: true });
  const client = new AppServerThreadClient({ ...options, ...mock });
  await client.createThread({ ...options, title: undefined });
  const result = await client.startFirstTurn(threadId, [{ type: "text", text: "First message" }]);
  assert.equal(result.firstMessagePersisted, true);
  await client.exited;
  assert.equal(mock.closed, true);
  assert.equal(client.pendingThreadPreviews.size, 0);
});

test("preview errors and missing previews preserve the accepted first turn and bound verification", async () => {
  for (const config of [{ rejectMethod: "thread/read" }, { readPreviews: [""] }]) {
    const mock = fixture(config);
    const client = new AppServerThreadClient({ ...options, ...mock });
    try {
      await client.createThread({ ...options, title: undefined });
      client.timeoutMs = 30;
      const result = await client.startFirstTurn(threadId, [{ type: "text", text: "First message" }]);
      assert.equal(result.firstMessagePersisted, false);
      assert.equal(result.turn.id, "test-turn");
      assert.equal(mock.requests.filter((request) => request.method === "turn/start").length, 1);
      assert.equal(client.pendingThreadPreviews.size, 0);
      assert.equal(mock.closed, false);
    } finally { await client.close(); }
  }
});

// Opt-in integration uses a disposable CODEX_HOME, without credentials or model requests.
test("installed CLI persists project membership, cwd and roots across process exit", { skip: !process.env.CODEX_LAN_TEST_CLI }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "clc-thread-integration-"));
  const cwd = path.join(home, "项目 空格");
  const shared = path.join(home, "shared");
  await fs.mkdir(cwd);
  await fs.mkdir(shared);
  const cli = process.env.CODEX_LAN_TEST_CLI;
  async function rpc(method, params) {
    const child = spawn(cli, ["app-server"], { cwd, env: { ...process.env, CODEX_HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
    const pending = new Map();
    let id = 0;
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      const message = JSON.parse(line);
      const callback = pending.get(message.id);
      if (!callback || message.method) return;
      pending.delete(message.id);
      if (message.error) callback.reject(new Error(message.error.message));
      else callback.resolve(message.result);
    });
    child.stderr.resume();
    const exit = new Promise((resolve) => child.once("close", resolve));
    const timer = setTimeout(() => { for (const callback of pending.values()) callback.reject(new Error("CLI probe timed out")); child.kill("SIGKILL"); }, 10000);
    const request = (method, params) => new Promise((resolve, reject) => {
      const requestId = ++id;
      pending.set(requestId, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id: requestId, method, params })}\n`);
    });
    try {
      await request("initialize", { clientInfo: { name: "clc_test", version: "0.1.0" }, capabilities: { experimentalApi: true } });
      child.stdin.write('{"method":"initialized"}\n');
      return await request(method, params);
    } finally {
      child.stdin.end();
      await exit;
      clearTimeout(timer);
    }
  }
  try {
    const created = await rpc("project/create", { idempotencyKey: "clc-test", name: "Test", roots: [{ path: cwd }, { path: shared }] });
    const projectId = created.project.id;
    const result = await createAppServerThread({ cli, home, cwd, workspaceRoots: [cwd, shared], projectId, title: "Persistence test" });
    const read = await rpc("thread/read", { threadId: result.threadId, includeTurns: true });
    assert.equal(read.thread.projectId, projectId);
    assert.equal(await fs.realpath(read.thread.cwd), await fs.realpath(cwd));
    assert.equal(read.thread.name, "Persistence test");
    assert.deepEqual(read.thread.turns, []);
    const resumed = await rpc("thread/resume", { threadId: result.threadId });
    assert.deepEqual(resumed.runtimeWorkspaceRoots, [cwd, shared]);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});


test("App Server sends model and effort overrides without changing permission settings", async () => {
  const mock = fixture();
  const client = new AppServerThreadClient({ ...options, ...mock });
  try {
    await client.startTurn(threadId, [{ type: "text", text: "Test" }], { model: "fixture-model", effort: "high" });
    const params = mock.requests.find((request) => request.method === "turn/start").params;
    assert.equal(params.model, "fixture-model");
    assert.equal(params.effort, "high");
    assert.equal(Object.hasOwn(params, "approvalPolicy"), false);
    assert.equal(Object.hasOwn(params, "sandboxPolicy"), false);
  } finally { await client.close(); }
});

test("native user-input requests stay pending, accept custom answers and resolve on the owning connection", async () => {
  const mock = fixture();
  const client = new AppServerThreadClient({ ...options, ...mock });
  try {
    await client.startTurn(threadId, [{ type: "text", text: "fixture" }]);
    mock.emit({ id: 0, method: "item/tool/requestUserInput", params: { threadId, turnId: "test-turn", questions: [{ id: "scope", question: "Pick scope", options: [{ label: "Small" }] }] } });
    assert.equal(client.pendingApprovals(threadId).length, 1);
    assert.throws(() => client.respondToApproval(threadId, "0", "accept"), /user-input/);
    assert.throws(() => client.respondToUserInput("other", "0", { answers: {} }), { status: 409 });
    assert.throws(() => client.respondToUserInput(threadId, "0", { answers: {} }), { status: 400 });
    const receipt = client.respondToUserInput(threadId, "0", { answers: { scope: { answers: ["Small, with extra detail"] } } });
    mock.emit({ method: "serverRequest/resolved", params: { threadId, requestId: 0 } });
    await receipt;
    assert.equal(client.pendingApprovals(threadId).length, 0);
    assert.equal(mock.requests.at(-1).id, 0);
    assert.equal(mock.requests.at(-1).result.answers.scope.answers[0], "Small, with extra detail");
    await client.steerTurn(threadId, [{ type: "text", text: "More context" }]);
    assert.equal(mock.requests.at(-1).method, "turn/steer");
    assert.equal(mock.requests.at(-1).params.expectedTurnId, "test-turn");
    mock.emit({ id: 8, method: "item/tool/requestUserInput", params: { threadId, questions: [] } });
    mock.emit({ method: "serverRequest/resolved", params: { requestId: 8 } });
    assert.equal(client.pendingApprovals(threadId).length, 0);
    client.active.clear();
    await assert.rejects(client.steerTurn(threadId, []), { status: 409 });
  } finally { await client.close(); }
});

test("queue receipts must confirm the exact client message and queue entry", async () => {
  const client = new AppServerThreadClient({ ...options, ...fixture() });
  const input = [{ type: "text", text: "continue" }, { type: "image", url: "data:image/png;base64,fixture" }];
  try {
    client.request = async (method, params) => {
      assert.equal(method, "thread/queue/add");
      assert.equal(params.threadId, threadId);
      assert.deepEqual(params.input, input);
      return { queuedSubmission: { id: "entry", clientUserMessageId: params.clientUserMessageId } };
    };
    assert.equal(await client.queueTurn(threadId, input), "entry");
    client.request = async () => ({ queuedSubmission: { id: "entry", clientUserMessageId: "different" } });
    await assert.rejects(client.queueTurn(threadId, input), { status: 502 });
    client.request = async () => { throw Object.assign(new Error("Method not found"), { rpcCode: -32601 }); };
    await assert.rejects(client.queueTurn(threadId, input), { status: 409, needsDesktopOwner: true });
  } finally {
    await client.close();
  }
});

test("native approvals honor the actual choices and require confirmation", async () => {
  const mock = fixture();
  const client = new AppServerThreadClient({ ...options, ...mock, timeoutMs: 50 });
  try {
    mock.emit({ id: 10, method: "item/commandExecution/requestApproval",
      params: { threadId, availableDecisions: ["accept", { acceptWithExecpolicyAmendment: {} }, "cancel"] } });
    assert.throws(() => client.respondToApproval(threadId, "10", "acceptForSession"), { status: 409 });
    assert.throws(() => client.respondToApproval(threadId, "10", "decline"), { status: 409 });
    const result = client.respondToApproval(threadId, "10", "cancel");
    assert.deepEqual(mock.requests.at(-1).result, { decision: "cancel" });
    mock.emit({ method: "serverRequest/resolved", params: { threadId: "other", requestId: 10 } });
    await assert.rejects(result, { status: 502 });
    assert.equal(client.pendingApprovals(threadId).length, 1);
    mock.emit({ method: "serverRequest/resolved", params: { threadId, requestId: 10 } });
    assert.equal(client.pendingApprovals(threadId).length, 0);
  } finally { await client.close(); }
});

test("local compaction does not send chat and holds the connection until completion", async () => {
  const mock = fixture();
  const client = new AppServerThreadClient({ ...options, ...mock });
  try {
    await client.compact(threadId);
    assert.equal(mock.requests.at(-1).method, "thread/compact/start");
    assert.equal(client.active.has(threadId), true);
    await assert.rejects(client.compact(threadId), { status: 409 });
    mock.emit({ method: "turn/started", params: { threadId, turn: { id: "compact" } } });
    mock.emit({ method: "turn/completed", params: { threadId, turn: { id: "compact" } } });
    await client.exited;
    assert.equal(mock.requests.some((item) => item.method === "turn/start"), false);
  } finally { await client.close(); }
});

test("file and permission decisions remain bound to their own native requests", async () => {
  const mock = fixture();
  const client = new AppServerThreadClient({ ...options, ...mock });
  try {
    const grants = { fileSystem: { read: ["/fixture"], write: null } };
    const cases = [
      ["fileChange", "decline", { decision: "decline" }],
      ["permissions", "decline", { permissions: {}, scope: "turn" }],
      ["permissions", "accept", { permissions: grants, scope: "turn" }],
      ["permissions", "acceptForSession", { permissions: grants, scope: "session" }]
    ];
    for (const [id, [kind, decision, expected]] of cases.entries()) {
      const params = { threadId, turnId: "fixture", ...(kind === "permissions" && { permissions: grants }) };
      mock.emit({ id, method: `item/${kind}/requestApproval`, params });
      const receipt = client.respondToApproval(threadId, String(id), decision);
      assert.deepEqual(mock.requests.at(-1), { id, result: expected });
      mock.emit({ method: "serverRequest/resolved", params: { threadId, requestId: id } });
      await receipt;
    }
  } finally { await client.close(); }
});
