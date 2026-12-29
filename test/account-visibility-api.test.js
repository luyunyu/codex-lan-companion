import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("same-home account switches invalidate all thread entry points and respect native visibility", { skip: process.platform === "win32" }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "companion-scope-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const ids = Array.from({ length: 6 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
  const cli = path.join(home, "cli");
  const auth = (account) => fs.writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { account_id: account } }));
  await auth("account-a");
  // Deliberately include foreign and attached IDs. A stale native response cannot
  // override explicit metadata, nor can a matching creator override a native denial.
  await fs.writeFile(cli, `#!/usr/bin/env node
const fs = require("node:fs");
const home = process.env.CODEX_HOME;
const ids = ${JSON.stringify(ids)};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  const account = JSON.parse(fs.readFileSync(home + "/auth.json")).tokens.account_id;
  let result = {};
  if (method === "thread/list" && params.currentAccountOnly) {
    const visible = account === "account-a" ? [0, 1, 2, 4] : [0, 1, 4];
    result = { data: params.archived ? [] : visible.map((i) => ({ id: ids[i] })) };
  } else if (method === "model/list") result = { data: [{ model: "catalog-" + account }] };
  else if (method === "plugin/installed") result = { marketplaces: [] };
  console.log(JSON.stringify({ id, result }));
});
`, { mode: 0o755 });
  await fs.mkdir(path.join(home, "sessions"));
  const cache = path.join(home, "plugins", "cache", "local", "stale", "1", ".codex-plugin");
  await fs.mkdir(cache, { recursive: true });
  await fs.writeFile(path.join(cache, "plugin.json"), '{"name":"stale"}');
  const quote = (value) => value == null ? "NULL" : `'${String(value).replaceAll("'", "''")}'`;
  const sql = [`CREATE TABLE threads (id TEXT, title TEXT, rollout_path TEXT, created_at_ms INTEGER, updated_at_ms INTEGER,
    updated_at INTEGER, archived INTEGER, preview TEXT, cwd TEXT, model TEXT, source TEXT, reasoning_effort TEXT,
    creator_account_id TEXT, attached_thread_parent_id TEXT);`];
  for (const [index, id] of ids.entries()) {
    const file = `sessions/rollout-${id}.jsonl`;
    await fs.writeFile(path.join(home, file), JSON.stringify({ type: "turn_context", payload: { model: "old", effort: "low" } }) + "\n");
    if (index === 5) continue;
    const owner = ["account-a", "account-b", null, "account-a", "account-a"][index];
    const values = [id, "Fixture", file, 10, 10, 10, 0, "", home, "db-model", "user", "high", owner, index === 4 ? ids[0] : null];
    sql.push(`INSERT INTO threads VALUES (${values.map(quote).join(",")});`);
  }
  execFileSync("sqlite3", [path.join(home, "state_5.sqlite"), sql.join("\n")]);
  await fs.writeFile(path.join(home, "session_index.jsonl"), ids.map((id) => JSON.stringify({ id, thread_name: "indexed" })).join("\n"));
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["server.js", "--host", "127.0.0.1", "--port", String(port),
    "--codex-home", home, "--readonly", "--password", "fixture-code", "--ipc-socket", path.join(home, "missing.sock")], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), env: { ...process.env, CODEX_CLI: cli }, stdio: "ignore"
  });
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base)).ok) break; } catch {}
    await pause(20);
  }
  const get = async (endpoint, status = 200) => {
    const response = await fetch(base + endpoint, { headers: { "x-access-token": "fixture-code" } });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const first = await get(`/api/threads?selectedId=${ids[1]}`);
  assert.deepEqual(first.threads.map((thread) => thread.id).sort(), [ids[0], ids[2]]);
  assert.equal(first.selectedThread, null);
  assert.doesNotMatch(JSON.stringify(first), /account-[ab]/);
  for (const index of [1, 3, 4, 5]) await get(`/api/threads/${ids[index]}/messages`, 404);
  await get(`/api/project-files?threadId=${ids[1]}`, 404);
  await get(`/api/skills?threadId=${ids[1]}`, 404);
  const model = await get(`/api/models?threadId=${ids[0]}`);
  assert.deepEqual(model.settings, { model: "db-model", effort: "high" });
  assert.equal(model.models[0].model, "catalog-account-a");
  assert.deepEqual((await get("/api/plugins")).plugins, []);
  await auth("account-b");
  await get(`/api/threads/${ids[0]}/messages`, 404);
  await get(`/api/models?threadId=${ids[0]}`, 404);
  const second = await get(`/api/threads?selectedId=${ids[0]}`);
  assert.deepEqual(second.threads.map((thread) => thread.id), [ids[1]]);
  assert.equal(second.selectedThread, null);
  assert.ok(second.codexHomeVersion > first.codexHomeVersion);
  assert.equal((await get(`/api/models?threadId=${ids[1]}`)).models[0].model, "catalog-account-b");
  await fs.unlink(path.join(home, "auth.json"));
  const anonymous = await get("/api/threads");
  assert.deepEqual(anonymous.threads.map((thread) => thread.id), [ids[2]]);
});
