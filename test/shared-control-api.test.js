import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AppServerThreadClient } from "../lib/app-server-thread.js";
import { verifiedSharedSocket } from "../lib/shared-app-server.js";

async function until(check) {
  for (let i = 0; i < 120; i++) {
    const value = await check();
    if (value) return value;
    await pause(25);
  }
  assert.fail("Timed out waiting for the shared fixture");
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

// Neither peer uses the actual Desktop, credentials or sessions. Only local
// Responses fixtures are reachable by the model provider. Never grant approval.
for (const approval of [false, true]) test(`shared CLI over HTTP: ${approval ? "cancel a command approval" : "answer a blocking question, interrupt and compact"}`, {
  skip: !process.env.CODEX_LAN_TEST_CLI || process.platform === "win32", timeout: 25000
}, async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "clc-ctrl-")));
  const cli = process.env.CODEX_LAN_TEST_CLI;
  const env = { CODEX_CLI: cli, CODEX_HOME: home, HOME: home, PATH: process.env.PATH, TMPDIR: os.tmpdir() };
  let compacting = false;
  const model = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (!req.url.includes("/responses")) { res.writeHead(404); res.end(); return; }
    if (compacting) {
      const item = { type: "message", id: "summary", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "Summary of the fixture." }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id: "compact", status: "in_progress", output: [] } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: "compact", status: "completed", output: [item] } }
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
      return;
    }
    // Leave the follow-up model call running for the interrupt check.
    if (body.includes("call_fixture")) return;
    const item = { type: "function_call", id: "fc_fixture", call_id: "call_fixture",
      name: approval ? "exec_command" : "request_user_input",
      arguments: JSON.stringify(approval
        ? { cmd: "printf fixture", sandbox_permissions: "require_escalated", justification: "Fixture request" }
        : { questions: [{ id: "scope", header: "Scope", question: "Which one?",
          options: [{ label: "Small", description: "First" }, { label: "Large", description: "Second" }] }] })
    };
    const response = { id: "fixture", object: "response", status: "completed", output: [item] };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response }
    ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  const port = await listen(model);
  await fs.writeFile(path.join(home, "config.toml"), `model = "fixture-model"
model_provider = "fixture"
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
requires_openai_auth = false
`);
  const daemon = spawn(cli, ["app-server", "--listen", "unix://"], { cwd: home, env, stdio: "ignore" });
  const stopped = once(daemon, "exit");
  let owner;
  let companion;
  let exited;
  t.after(async () => {
    companion?.kill();
    await exited;
    await owner?.close();
    model.closeAllConnections();
    model.close();
    daemon.kill();
    const kill = setTimeout(() => daemon.kill("SIGKILL"), 2000);
    await stopped;
    clearTimeout(kill);
    await fs.rm(home, { recursive: true, force: true });
  });
  const endpoint = await until(() => verifiedSharedSocket(home));
  owner = await AppServerThreadClient.connectShared(endpoint, { home, timeoutMs: 5000 });
  owner.closeIfFinished = () => {}; // Desktop remains subscribed after the turn.
  const { thread } = await owner.request("thread/start", {
    cwd: home, runtimeWorkspaceRoots: [home], threadSource: "user", sandbox: "read-only", approvalPolicy: "on-request"
  });
  const threadId = thread.id;
  owner.loaded.add(threadId);
  const { turn } = await owner.request("turn/start", { threadId, input: [{ type: "text", text: "Fixture" }],
    collaborationMode: { mode: "plan", settings: { model: "fixture-model", reasoning_effort: "medium", developer_instructions: null } }
  });
  await until(() => owner.pendingApprovals(threadId).length);

  const probe = net.createServer();
  const webPort = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  companion = spawn(process.execPath, ["server.js", "--host", "127.0.0.1", "--port", String(webPort),
    "--codex-home", home, "--ipc-socket", path.join(home, "missing.sock"), "--password", "fixture-code"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), env, stdio: "ignore"
  });
  exited = once(companion, "exit");
  const base = `http://127.0.0.1:${webPort}`;
  await until(() => fetch(base).then((r) => r.ok, () => false));
  async function api(endpoint, body, status = 200) {
    const response = await fetch(`${base}/api/${endpoint}`, {
      method: body ? "POST" : "GET", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", authorization: "Bearer fixture-code" },
      body: body ? JSON.stringify({ threadId, ...body }) : undefined
    });
    const data = await response.json();
    assert.equal(response.status, status, data.error);
    return data;
  }
  const pending = await until(async () => {
    const page = await api(`threads/${threadId}/messages`);
    return page.messages.find((message) => message.requestId?.startsWith("shared:"));
  });
  assert.equal(pending.turnId, turn.id);
  const target = { requestId: pending.requestId, turnId: turn.id };
  await api("compact", {}, 409);
  await api("interrupt", { expectedTurnId: "stale" }, 409);
  if (approval) {
    assert.equal(pending.canApprove, true);
    assert.equal(pending.approvalKind, "command");
    const decision = pending.availableDecisions.includes("cancel") ? "cancel" : "decline";
    assert.equal((await api("approval", { ...target, approvalKind: "command", decision })).mode, "app-server-shared");
    if (decision === "cancel") await until(() => !owner.active.has(threadId));
  } else {
    assert.equal(pending.canRespond, true);
    assert.equal(pending.inputRequest.mode, "blocking");
    const reply = { ...target, answers: { scope: "Small" } };
    assert.equal((await api("user-input", reply)).ok, true);
    await api("user-input", reply, 409);
  }
  await until(() => !owner.pendingApprovals(threadId).length);
  if (owner.active.has(threadId)) {
    assert.equal((await api("interrupt", { expectedTurnId: turn.id })).mode, "app-server-shared");
    await until(() => !owner.active.has(threadId));
  }
  if (!approval) {
    compacting = true;
    assert.equal((await api("compact", {})).mode, "app-server-shared");
    const compactTurn = await until(async () => {
      const { thread: result } = await owner.request("thread/read", { threadId, includeTurns: true });
      const last = result.turns.at(-1);
      return last?.id !== turn.id && result.status.type === "idle" && last;
    });
    assert.equal(compactTurn.status, "completed");
    assert.ok(compactTurn.items.some((item) => item.type === "contextCompaction"));
  }
});
