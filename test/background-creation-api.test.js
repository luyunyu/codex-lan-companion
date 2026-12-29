import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import WebSocket from "ws";
import { AppServerThreadClient } from "../lib/app-server-thread.js";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// All sessions, credentials and model responses are disposable fixtures. No cloud calls.
test("real CLI creates, resumes and delivers queued replies to both Desktop- and Companion-origin conversations", {
  skip: !process.env.CODEX_LAN_TEST_CLI, timeout: 55000
}, async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "clc-background-api-")));
  const cwd = path.join(home, "项目 空格");
  const shared = path.join(home, "shared");
  const bin = path.join(home, "bin");
  await Promise.all([fs.mkdir(cwd), fs.mkdir(shared), fs.mkdir(bin)]);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(cwd, ".git"));
  await fs.writeFile(path.join(home, "AGENTS.md"), "GLOBAL_BACKGROUND_INSTRUCTION\n");
  await fs.writeFile(path.join(cwd, "AGENTS.md"), "PROJECT_BACKGROUND_INSTRUCTION\n");
  const openMarker = path.join(home, "open-called");
  await fs.writeFile(path.join(bin, "open"), `#!/bin/sh\ntouch '${openMarker}'\n`, { mode: 0o755 });

  let releaseActiveTurn;
  const activeTurnGate = new Promise((resolve) => { releaseActiveTurn = resolve; });
  t.after(releaseActiveTurn);
  let releaseSharedTurn;
  const sharedTurnGate = new Promise((resolve) => { releaseSharedTurn = resolve; });
  t.after(releaseSharedTurn);
  let askedSharedQuestion = false;
  const modelInputs = [];
  const model = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    modelInputs.push(JSON.parse(body));
    if (body.includes("Hold the fixture turn")) await activeTurnGate;
    if (body.includes("Hold shared turn")) {
      if (!askedSharedQuestion) {
        askedSharedQuestion = true;
        const item = { type: "function_call", id: "fc_question", call_id: "call_question", name: "request_user_input_async",
          arguments: JSON.stringify({ questions: [{ title: "Which fixture?" }] }) };
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of [
          { type: "response.created", response: { id: "question", status: "in_progress", output: [] } },
          { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { id: "question", status: "completed", output: [item] } }
        ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
        res.end();
        return;
      }
      await sharedTurnGate;
    }
    const item = { id: "fixture-message", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Fixture reply" }] };
    const response = { id: "fixture-response", object: "response", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "Fixture reply" },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response }
    ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  t.after(() => new Promise((resolve) => model.close(resolve)));
  await fs.writeFile(path.join(home, "config.toml"), `model = "fixture-model"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "Fixture"\nbase_url = "http://127.0.0.1:${model.address().port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n`);

  const cli = process.env.CODEX_LAN_TEST_CLI;
  const fixtureCli = path.join(bin, "codex");
  await fs.symlink(path.resolve(cli), fixtureCli);
  async function installDesktopBundle(name, source) {
    const code = Buffer.from(source);
    const header = Buffer.from(JSON.stringify({
      files: { ".vite": { files: { build: { files: { [name]: { size: code.length, offset: "0" } } } } } }
    }));
    const prefix = Buffer.alloc(16);
    prefix.writeUInt32LE(header.length + 8, 4);
    prefix.writeUInt32LE(header.length, 12);
    await fs.writeFile(path.join(bin, "app.asar"), Buffer.concat([prefix, header, code]));
  }
  await installDesktopBundle("src-fixture.js", '{"thread-follower-start-turn":2,"thread-unarchived":1}');
  const seed = new AppServerThreadClient({ cli, home, cwd });
  await seed.initialize();
  const project = await seed.request("project/create", { idempotencyKey: "background-fixture", name: "Fixture project", roots: [{ path: cwd }, { path: shared }] });
  await seed.close();

  const methods = [];
  const broadcasts = [];
  const sockets = new Set();
  const ipcPath = path.join(home, "desktop.sock");
  const ipc = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
        const size = buffer.readUInt32LE(0);
        const message = JSON.parse(buffer.subarray(4, 4 + size).toString());
        buffer = buffer.subarray(4 + size);
        if (message.type === "broadcast") { broadcasts.push(message); continue; }
        methods.push(message.method);
        if (message.method !== "initialize") continue; // Removed methods deliberately never respond.
        const payload = Buffer.from(JSON.stringify({ type: "response", requestId: message.requestId, resultType: "success", result: { clientId: "fixture-desktop" } }));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(payload.length);
        socket.write(Buffer.concat([header, payload]));
      }
    });
  });
  ipc.listen(ipcPath);
  await once(ipc, "listening");
  t.after(() => { for (const socket of sockets) socket.destroy(); return new Promise((resolve) => ipc.close(resolve)); });

  let child;
  let exited;
  let base;
  let output = "";
  const stop = async () => { if (child) { child.kill("SIGTERM"); await exited; child = null; } };
  t.after(stop);
  async function start(readonly = false, socketPath = ipcPath) {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ["server.js", "--host", "127.0.0.1", "--port", String(port), "--codex-home", home,
      "--ipc-socket", socketPath, "--password", "fixture-code", ...(readonly ? ["--readonly"] : [])], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { ...process.env, CODEX_CLI: fixtureCli, PATH: `${bin}:${process.env.PATH}` }, stdio: ["ignore", "pipe", "pipe"]
    });
    exited = once(child, "exit");
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(base)).ok) return; } catch {}
      await pause(20);
    }
    assert.fail(`Fixture service did not start: ${output}`);
  }
  async function post(body, authorized = true, endpoint = "/api/send") {
    let response;
    try {
      response = await fetch(`${base}${endpoint}`, { method: "POST", signal: AbortSignal.timeout(6000),
        headers: { "content-type": "application/json", ...(authorized ? { Authorization: "Bearer fixture-code" } : {}) }, body: JSON.stringify(body) });
    } catch (error) { assert.fail(`${error.message}; IPC methods: ${methods.join(",")}; ${output.slice(-1800)}`); }
    return { status: response.status, data: await response.json() };
  }
  async function waitForReply(id, prompt) {
    for (let i = 0; i < 200; i++) {
      const response = await fetch(`${base}/api/threads/${id}/messages`, { headers: { Authorization: "Bearer fixture-code" } });
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data));
      const submitted = data.messages.findIndex((message) => message.role === "user" && message.content === prompt);
      if (submitted >= 0 && !data.status?.thinking && data.messages.slice(submitted + 1)
        .some((message) => message.role === "assistant" && message.content === "Fixture reply")) return data;
      await pause(20);
    }
    assert.fail(`Fixture reply did not complete: ${output.slice(-3000)}`);
  }
  await start();
  assert.equal((await post({ newThread: true, message: "Fixture prompt", projectId: project.project.id }, false)).status, 401);
  const began = Date.now();
  const first = await post({ newThread: true, message: "Fixture prompt", projectId: project.project.id });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.mode, "app-server");
  const creationMs = Date.now() - began;
  assert.ok(creationMs < 5000, "Creation should not wait for removed Desktop methods");
  t.diagnostic(`Isolated creation and first-turn submission: ${creationMs}ms`);
  const messages = await waitForReply(first.data.threadId, "Fixture prompt");
  assert.equal(messages.thread.cwd, cwd);
  assert.equal(messages.messages.some((message) => message.title === "Desktop refresh delayed"), false);
  assert.ok(JSON.stringify(modelInputs[0]).includes("PROJECT_BACKGROUND_INSTRUCTION"));
  assert.ok(JSON.stringify(modelInputs[0]).includes("GLOBAL_BACKGROUND_INSTRUCTION"));
  assert.deepEqual(methods, ["initialize"]);
  assert.ok(broadcasts.some((message) => message.method === "thread-unarchived" && message.params.conversationId === first.data.threadId));
  assert.equal(await fs.stat(openMarker).catch(() => null), null);

  // Completed tasks release the creator's writer before manual Desktop access.
  const inspector = new AppServerThreadClient({ cli, home, cwd });
  t.after(() => inspector.close());
  for (let i = 0; ; i++) {
    try { await inspector.resumeThread(first.data.threadId); break; } catch (error) {
      if (i >= 50 || !/active writer/.test(error.message)) throw error;
      await pause(20);
    }
  }
  const read = await inspector.request("thread/read", { threadId: first.data.threadId, includeTurns: true });
  assert.equal(read.thread.projectId, project.project.id);
  assert.equal(read.thread.name, null);
  assert.equal(read.thread.preview, "Fixture prompt");
  assert.equal(modelInputs.length, 1, "The companion must not generate a title with another model request");
  const firstRecord = JSON.parse((await fs.readFile(read.thread.path, "utf8")).split("\n")[0]);
  assert.equal(firstRecord.payload.originator, "codex_lan_companion");
  await inspector.close();
  await stop();
  await start();
  const second = await post({ threadId: first.data.threadId, message: "Second fixture prompt" });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.mode, "app-server");
  for (let i = 0; i < 200 && modelInputs.length < 2; i++) await pause(20);
  assert.equal(modelInputs.length, 2);
  assert.equal(await fs.stat(openMarker).catch(() => null), null);
  await stop();
  await start(true);
  assert.equal((await post({ threadId: first.data.threadId }, true, "/api/compact")).status, 403);
  assert.equal((await post({ threadId: first.data.threadId }, false, "/api/compact")).status, 401);
  assert.equal((await post({ newThread: true, message: "Read-only fixture", projectId: project.project.id })).status, 403);
  assert.equal((await post({ threadId: first.data.threadId, message: "Read-only reply" })).status, 403);
  assert.equal(modelInputs.length, 2);
  await stop();

  const desktop = new AppServerThreadClient({ cli, home, cwd });
  t.after(() => desktop.close());
  desktop.ready = desktop.request("initialize", {
    clientInfo: { name: "codex_desktop", version: "1.0.0" },
    capabilities: { experimentalApi: true }
  }).then(() => desktop.write({ method: "initialized" }));
  const desktopThread = await desktop.createThread({ cwd, workspaceRoots: [cwd] });
  await desktop.startFirstTurn(desktopThread.threadId, [{ type: "text", text: "Desktop fixture" }]);
  await desktop.exited;

  const stalePath = path.join(home, "stale.sock");
  const abandoned = net.createServer();
  abandoned.listen(stalePath);
  await once(abandoned, "listening");
  const movedPath = path.join(home, "moved.sock");
  await fs.rename(stalePath, movedPath);
  await new Promise((resolve) => abandoned.close(resolve));
  assert.equal((await fs.stat(movedPath)).isSocket(), true);

  const writer = new AppServerThreadClient({ cli, home, cwd });
  t.after(() => writer.close());
  await writer.resumeThread(desktopThread.threadId);
  const desktopRead = await writer.request("thread/read", { threadId: desktopThread.threadId, includeTurns: false });
  const desktopHeader = JSON.parse((await fs.readFile(desktopRead.thread.path, "utf8")).split("\n")[0]);
  assert.equal(desktopHeader.payload.originator, "codex_desktop");
  await start(false, movedPath);
  const otherWriter = new AppServerThreadClient({ cli, home, cwd });
  t.after(() => otherWriter.close());
  await otherWriter.resumeThread(first.data.threadId);
  // Keep the external owner alive across its active turn and the queued follow-up.
  otherWriter.closeIfFinished = () => {};
  await otherWriter.startTurn(first.data.threadId, [{ type: "text", text: "Hold the fixture turn" }]);
  const cases = [
    { threadId: desktopThread.threadId, message: "Reply to the Desktop writer" },
    { threadId: first.data.threadId, message: "Reply after ownership moved", steer: true, allowQueue: true }
  ];
  const compact = await post({ threadId: desktopThread.threadId }, true, "/api/compact");
  assert.equal(compact.status, 409);
  assert.equal(compact.data.desktopOnly, true);
  const unavailable = await post({ ...cases[1], allowQueue: false });
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.data.canQueue, true);
  assert.deepEqual((await otherWriter.request("thread/queue/list", { threadId: first.data.threadId })).data, []);
  const receipts = await Promise.all(cases.map((body) => post(body)));
  for (const [index, receipt] of receipts.entries()) {
    assert.equal(receipt.status, 200, JSON.stringify(receipt.data));
    assert.equal(receipt.data.threadId, cases[index].threadId);
    assert.equal(receipt.data.mode, "app-server-queue");
    assert.ok(receipt.data.queuedSubmissionId);
    assert.equal(receipt.data.turnId, null);
  }
  // The writer polls the persistent queue. Restart the submitter before the
  // poll and verify execution and persisted history, not just an RPC receipt.
  await stop();
  releaseActiveTurn();
  await writer.exited;
  const deadline = Date.now() + 22000;
  while ((modelInputs.length < 6 || otherWriter.active.size) && Date.now() < deadline) await pause(50);
  assert.equal(modelInputs.length, 6);
  await installDesktopBundle("app-server-host.js", 'const queue = "thread/queue/add";');
  await start();
  for (const { threadId, message } of cases) {
    const data = await waitForReply(threadId, message);
    assert.equal(data.messages.filter((item) => item.role === "user" && item.content === message).length, 1);
    assert.ok(data.messages.filter((item) => item.content === "Fixture reply").length >= 2);
  }

  // The same Companion-origin conversation is now idle, still owned by
  // another process, and the upgraded Desktop exposes no follower methods.
  delete otherWriter.closeIfFinished;
  const idle = await post({ threadId: first.data.threadId, message: "Continue the idle Companion conversation" });
  assert.equal(idle.status, 200, JSON.stringify(idle.data));
  assert.equal(idle.data.mode, "app-server-queue");
  await otherWriter.exited;
  const continued = await waitForReply(first.data.threadId, "Continue the idle Companion conversation");
  assert.equal(continued.messages.filter((item) => item.content === "Continue the idle Companion conversation").length, 1);

  const fallback = await post({ threadId: desktopThread.threadId, message: "IPC fallback fixture" });
  assert.equal(fallback.status, 200, JSON.stringify(fallback.data));
  assert.equal(fallback.data.threadId, desktopThread.threadId);
  assert.equal(fallback.data.mode, "app-server");
  await waitForReply(desktopThread.threadId, "IPC fallback fixture");
  assert.equal(modelInputs.length, 8, "The new input is submitted exactly once");
  assert.ok(JSON.stringify(modelInputs.at(-1)).includes("IPC fallback fixture"));
  assert.ok(methods.every((method) => method === "initialize"), "Skip removed mutation methods on a connected modern Desktop");
  assert.equal(await fs.stat(openMarker).catch(() => null), null);

  // An independent subscriber owns an idle thread on the shared CLI. Verify
  // the normal HTTP entry point starts it on that subscriber's server.
  const daemon = spawn(cli, ["app-server", "--listen", "unix://"], {
    cwd, env: { ...process.env, CODEX_HOME: home }, stdio: "ignore"
  });
  const stopped = once(daemon, "exit");
  let owner;
  t.after(async () => { owner?.terminate(); daemon.kill(); await stopped; });
  const endpoint = path.join(home, "app-server-control", "app-server-control.sock");
  let socket;
  for (let i = 0; i < 100 && !socket; i++) {
    socket = await fs.realpath(endpoint).catch(() => null);
    if (!socket) await pause(20);
  }
  assert.ok(socket);
  owner = new WebSocket("ws://localhost/rpc", { createConnection: () => net.createConnection(socket) });
  await once(owner, "open");
  let seq = 0;
  async function ownerRequest(method, params) {
    const id = ++seq;
    const response = new Promise((resolve, reject) => {
      const receive = (frame) => {
        const message = JSON.parse(frame);
        if (message.method || message.id !== id) return;
        owner.off("message", receive);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      };
      owner.on("message", receive);
    });
    owner.send(JSON.stringify({ id, method, params }));
    return response;
  }
  await ownerRequest("initialize", { clientInfo: { name: "companion_fixture", version: "test" }, capabilities: { experimentalApi: true } });
  owner.send(JSON.stringify({ method: "initialized" }));
  await ownerRequest("thread/resume", { threadId: first.data.threadId, excludeTurns: true });
  const ownerTurns = [];
  owner.on("message", (frame) => {
    const { method, params } = JSON.parse(frame);
    if (method === "turn/started" && params.threadId === first.data.threadId) ownerTurns.push(params.turn.id);
  });
  const sharedPrompt = "Continue through the shared App Server";
  const reply = await post({ threadId: first.data.threadId, message: sharedPrompt });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.equal(reply.data.mode, "app-server-shared");
  await waitForReply(first.data.threadId, sharedPrompt);
  assert.deepEqual(ownerTurns, [reply.data.turnId]);
  assert.equal(modelInputs.length, 9);

  const threadId = first.data.threadId;
  const { turn } = await ownerRequest("turn/start", { threadId, input: [{ type: "text", text: "Hold shared turn" }] });
  try {
    let question;
    for (let i = 0; i < 100 && !question; i++) {
      const response = await fetch(`${base}/api/threads/${threadId}/messages`, { headers: { Authorization: "Bearer fixture-code" } });
      question = (await response.json()).messages.find((message) => message.inputRequest);
      if (!question) await pause(40);
    }
    assert.equal(question?.inputReplyMode, "steer");
    const stale = await post({ threadId, message: "Stale supplement", steer: true, expectedTurnId: reply.data.turnId, allowQueue: true });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.canQueue, undefined);
    const answer = await post({ threadId, requestId: question.requestId,
      answers: { [question.inputRequest.questions[0].id]: "Shared answer" } }, true, "/api/user-input");
    assert.equal(answer.status, 200, JSON.stringify(answer.data));
    assert.equal(answer.data.queuedSubmissionId, undefined);
    const image = await fs.readFile(new URL("../docs/assets/phone-thread-list.png", import.meta.url));
    const supplement = await post({ threadId, message: "Shared supplement", steer: true,
      images: [{ name: "fixture.png", mimeType: "image/png", data: image.toString("base64") }] });
    assert.equal(supplement.status, 200, JSON.stringify(supplement.data));
    assert.equal(supplement.data.mode, "app-server-shared");
    assert.equal(supplement.data.turnId, turn.id);
    assert.deepEqual((await ownerRequest("thread/queue/list", { threadId })).data, []);
  } finally {
    releaseSharedTurn();
  }
  await waitForReply(threadId, "Shared supplement");
  assert.deepEqual(ownerTurns, [reply.data.turnId, turn.id]);
  assert.ok(!JSON.stringify(modelInputs.at(-1)).includes("Stale supplement"));
  assert.ok(JSON.stringify(modelInputs.at(-1)).includes("Shared answer"));
  assert.ok(JSON.stringify(modelInputs.at(-1)).includes("Shared supplement"));
  assert.ok(modelInputs.at(-1).input.some((item) => Array.isArray(item.content)
    && item.content.some((part) => part.type === "input_image")));

  const announced = new Set();
  owner.on("message", (frame) => {
    const message = JSON.parse(frame);
    if (message.method === "thread/started") announced.add(message.params.thread.id);
  });
  const created = await post({ newThread: true, message: "Shared creation fixture", projectId: project.project.id });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.mode, "app-server-shared");
  await waitForReply(created.data.threadId, "Shared creation fixture");
  assert.ok(announced.has(created.data.threadId), "Desktop receives the shared thread announcement");
});
