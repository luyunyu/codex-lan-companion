import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { readEventStream } from "../public/live-updates.js";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("authenticated SSE invalidates original snapshot APIs, pushes safe account state and resynchronizes on reconnect", { timeout: 15000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "lan-events-api-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
  const record = (payload) => JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload }) + "\n";
  await fs.mkdir(path.join(home, "sessions"));
  const files = ids.map((id) => path.join(home, "sessions", `rollout-${id}.jsonl`));
  const quota = { type: "token_count", rate_limits: { plan_type: "plus", primary: { used_percent: 20, window_minutes: 300 } } };
  for (const [i, file] of files.entries()) await fs.writeFile(file, record({ type: "user_message", message: `Fixture ${i}` }) + record(quota));
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { id_token: "PRIVATE_FIXTURE_TOKEN" } }));
  const sql = ["CREATE TABLE threads (id TEXT, title TEXT, rollout_path TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, updated_at INTEGER, archived INTEGER, preview TEXT, cwd TEXT, model TEXT, source TEXT, project_id TEXT);",
    "CREATE TABLE projects (id TEXT, name TEXT, position INTEGER);", "INSERT INTO projects VALUES ('a', 'Project A', 0), ('b', 'Project B', 1);"];
  for (const [i, id] of ids.entries()) sql.push(`INSERT INTO threads VALUES (${[id, `Thread ${i}`, files[i], Date.now(), Date.now(), 1, 0, "", home, "", "user", i ? "b" : "a"].map(quote).join(",")});`);
  const db = path.join(home, "state_5.sqlite");
  execFileSync("sqlite3", [db, sql.join("\n")]);
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["server.js", "--host", "127.0.0.1", "--port", String(port), "--readonly", "--password", "fixture-code", "--codex-home", home,
    "--ipc-socket", path.join(home, "absent.sock")], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), env: { ...process.env, CODEX_CLI: "/usr/bin/false" }, stdio: ["ignore", "pipe", "pipe"]
  });
  const exited = once(child, "exit");
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  t.after(async () => { child.kill("SIGTERM"); await exited; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base)).ok) break; } catch {} await pause(20); }
  const headers = { "x-access-token": "fixture-code" };
  const get = async (url) => {
    const response = await fetch(base + url, { headers });
    assert.equal(response.status, 200, output);
    return response.json();
  };
  assert.equal((await fetch(`${base}/api/events`)).status, 401);
  const streams = [];
  t.after(async () => { for (const stream of streams) stream.controller.abort(); await Promise.all(streams.map((stream) => stream.pump)); });
  async function connect() {
    const controller = new AbortController();
    const response = await fetch(`${base}/api/events?threadId=${ids[0]}`, { headers, signal: controller.signal });
    assert.equal(response.status, 200, output);
    const events = [];
    const stream = { controller, events, pump: readEventStream(response.body, (event, data) => events.push({ event, data })).catch((error) => {
      if (!controller.signal.aborted) throw error;
    }) };
    streams.push(stream);
    stream.wait = async (name, check = () => true, after = 0) => {
      for (let i = 0; i < 200; i++) {
        const found = events.slice(after).find(({ event, data }) => event === name && check(data));
        if (found) return found.data;
        await pause(10);
      }
      assert.fail(`Missing ${name}: ${JSON.stringify(events)} ${output}`);
    };
    return stream;
  }
  const stream = await connect();
  await stream.wait("ready");
  const account = await stream.wait("account.updated");
  assert.equal(account.usage.primary.usedPercent, 20);
  assert.equal(JSON.stringify(account).includes("PRIVATE_FIXTURE_TOKEN"), false);
  let list = await get(`/api/threads?projectId=a&selectedId=${ids[0]}`);
  assert.deepEqual(list.threads.map((thread) => thread.id), [ids[0]]);
  await get(`/api/threads/${ids[0]}/messages`);
  let after = stream.events.length;
  await fs.appendFile(files[0], record({ type: "agent_message", message: "New fixture response" }));
  await stream.wait("messages.changed", (data) => data.threadId === ids[0], after);
  assert.ok((await get(`/api/threads/${ids[0]}/messages`)).messages.some((message) => message.content === "New fixture response"));
  after = stream.events.length;
  execFileSync("sqlite3", [db, `UPDATE threads SET title = 'Changed title' WHERE id = ${quote(ids[0])};`]);
  await stream.wait("threads.changed", () => true, after);
  list = await get(`/api/threads?projectId=a&selectedId=${ids[0]}`);
  assert.equal(list.threads[0].title, "Changed title", "notification invalidates the old 8-second cache");
  assert.deepEqual(list.threads.map((thread) => thread.id), [ids[0]]);
  after = stream.events.length;
  const claims = Buffer.from(JSON.stringify({ name: "Replacement fixture" })).toString("base64url");
  await fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { id_token: `fixture.${claims}.PRIVATE_SIGNATURE` } }));
  const context = await stream.wait("context.changed", (data) => data.codexHomeVersion > account.codexHomeVersion, after);
  const replacement = await stream.wait("account.updated", (data) => data.codexHomeVersion === context.codexHomeVersion, after);
  assert.equal(replacement.user.label, "Replacement fixture");
  assert.doesNotMatch(JSON.stringify(stream.events), /PRIVATE_FIXTURE_TOKEN|PRIVATE_SIGNATURE|New fixture response/);
  stream.controller.abort();
  await stream.pump;
  await fs.appendFile(files[0], record({ type: "agent_message", message: "While offline" }));
  const reconnected = await connect();
  await reconnected.wait("ready");
  await reconnected.wait("account.updated");
  assert.ok((await get(`/api/threads/${ids[0]}/messages`)).messages.some((message) => message.content === "While offline"));
  assert.equal((await fetch(`${base}/api/interrupt`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ threadId: ids[0] }) })).status, 403);
  child.kill("SIGTERM");
  const [code] = await exited;
  assert.equal(code, 0, "shutdown closes live SSE streams without hitting the force-exit timeout");
});
