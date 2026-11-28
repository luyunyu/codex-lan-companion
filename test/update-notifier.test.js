import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { UpdateNotifier } from "../lib/update-notifier.js";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await pause(10); }
  assert.fail("Timed out waiting for fixture notification");
}
class Response extends EventEmitter {
  constructor() { super(); this.frames = []; this.writableLength = 0; }
  writeHead(status, headers) { this.status = status; this.headers = headers; }
  flushHeaders() {}
  write(frame) { this.frames.push(frame); return true; }
  end(frame) { if (frame) this.write(frame); this.writableEnded = true; this.emit("close"); }
  destroy() { this.destroyed = true; this.emit("close"); }
  events(name) {
    return this.frames.filter((frame) => frame.startsWith(`event: ${name}\n`))
      .map((frame) => JSON.parse(frame.split("\ndata: ")[1].trim()));
  }
}
async function fixture(t, options = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "lan-notify-"));
  await fs.mkdir(path.join(home, "sessions"));
  const invalidations = [];
  const notifier = new UpdateNotifier({
    getContext: async () => ({ home, version: 1 }),
    readAccount: async () => ({ user: { label: "Fixture" }, usage: { primary: { usedPercent: 20 } } }),
    invalidate: (change) => invalidations.push(change),
    accountIntervalMs: 20, reconcileMs: 100000, heartbeatMs: 100000, ...options
  });
  t.after(() => { notifier.close(); return fs.rm(home, { recursive: true, force: true }); });
  const res = new Response();
  await notifier.subscribe(res, { threadId: "selected" });
  return { notifier, res, home, invalidations };
}

test("viewers share account reads, receive complete snapshots and unchanged state is not rebroadcast", async (t) => {
  let calls = 0;
  let used = 20;
  const { notifier, res } = await fixture(t, { readAccount: async () => { calls++; return { user: { label: "Fixture" }, usage: { usedPercent: used } }; } });
  await until(() => res.events("account.updated").length === 1);
  const second = new Response();
  await notifier.subscribe(second, { threadId: "another" });
  assert.equal(calls, 1);
  assert.deepEqual(second.events("account.updated"), res.events("account.updated"));
  notifier.mark({ account: true });
  await until(() => calls === 2);
  await pause(5);
  assert.equal(res.events("account.updated").length, 1);
  used = 35;
  notifier.mark({ account: true });
  await until(() => res.events("account.updated").length === 2);
  assert.equal(second.events("account.updated").at(-1).usage.usedPercent, 35);
  assert.equal(calls, 3);
});

test("message notifications target the selected thread and invalidate cache before list notification", async (t) => {
  const { notifier, res, invalidations } = await fixture(t);
  const second = new Response();
  await notifier.subscribe(second, { threadId: "another" });
  notifier.mark({ threads: true, threadIds: ["selected"] });
  notifier.mark({ threads: true, threadIds: ["selected"] });
  assert.ok(invalidations.some((change) => change.threads));
  notifier.flush();
  assert.equal(res.events("threads.changed").length, 1);
  assert.equal(second.events("threads.changed").length, 1);
  assert.deepEqual(res.events("messages.changed").map((item) => item.threadId), ["selected"]);
  assert.equal(second.events("messages.changed").length, 0);
});

test("a blocked account read does not delay invalidation delivery and old-home results cannot leak", async (t) => {
  let release;
  let version = 1;
  let calls = 0;
  const { notifier, res, home } = await fixture(t, {
    readAccount: async () => {
      if (++calls === 1) return new Promise((resolve) => { release = resolve; });
      return { user: { label: "New account" } };
    }
  });
  notifier.getContext = async () => ({ home, version });
  await until(() => Boolean(release));
  notifier.mark({ threadIds: ["selected"] });
  notifier.flush();
  assert.equal(res.events("messages.changed").length, 1);
  version = 2;
  await notifier.syncContext();
  await until(() => res.events("account.updated").length === 1);
  release({ user: { label: "Old account" } });
  await pause(10);
  assert.equal(res.events("account.updated").length, 1);
  assert.equal(res.events("account.updated")[0].user.label, "New account");
  assert.equal(res.events("context.changed")[0].codexHomeVersion, 2);
});

test("failed account refreshes retain state and schedule a retry without requiring a new change", async (t) => {
  let fail = false;
  const { notifier, res } = await fixture(t, { readAccount: async () => {
    if (fail) throw new Error("Fixture read failure");
    return { user: { label: "Last good state" } };
  } });
  await until(() => res.events("account.updated").length === 1);
  fail = true;
  await notifier.refreshAccount();
  assert.equal(notifier.accountDirty, true);
  assert.ok(notifier.accountTimer);
  assert.equal(res.events("account.updated").length, 1);
  fail = false;
  clearTimeout(notifier.accountTimer);
  notifier.accountTimer = null;
  await notifier.refreshAccount();
  assert.equal(notifier.accountFailures, 0);
  assert.equal(notifier.accountDirty, false);
});

test("filesystem changes and atomic replacement refresh the thread and parent; stat reconciliation covers missed watches", async (t) => {
  const { notifier, res, home } = await fixture(t);
  const file = path.join(home, "sessions", "rollout-fixture.jsonl");
  await fs.writeFile(file, "fixture\n");
  notifier.track(file, ["child", "selected"]);
  await until(() => !notifier.reconciling);
  await notifier.reconcile();
  await pause(120);
  const before = res.events("messages.changed").length;
  await fs.appendFile(file, "append\n");
  await until(() => res.events("messages.changed").length > before);
  const replaced = res.events("messages.changed").length;
  await fs.rename(file, file + ".old");
  await fs.writeFile(file, "replacement\n");
  await until(() => res.events("messages.changed").length > replaced);
  await notifier.reconcile();
  for (const watcher of notifier.watchers.values()) watcher.close();
  notifier.watchers.clear();
  notifier.installWatchers = () => {};
  notifier.watchDirectory = () => {};
  await fs.appendFile(file, "missed\n");
  const missed = res.events("messages.changed").length;
  await notifier.reconcile();
  notifier.flush();
  assert.ok(res.events("messages.changed").length > missed);
});

test("authorization changes close existing streams, slow clients are dropped and the last disconnect releases watchers", async (t) => {
  const { notifier, res } = await fixture(t);
  let allowed = true;
  const anonymous = new Response();
  await notifier.subscribe(anonymous, { authorized: () => allowed });
  allowed = false;
  notifier.broadcast("threads.changed", notifier.scope());
  assert.equal(anonymous.writableEnded, true);
  assert.equal(anonymous.events("auth.required").length, 1);
  res.writableLength = 300000;
  notifier.broadcast("threads.changed", notifier.scope());
  assert.equal(res.destroyed, true);
  assert.equal(notifier.clients.size, 0);
  assert.equal(notifier.watchers.size, 0);
  assert.equal(notifier.reconcileTimer, null);
});

test("time-based lifecycle expiry emits a one-shot invalidation without business polling", async (t) => {
  const { notifier, res } = await fixture(t);
  notifier.setDeadlines("turn", [Date.now() + 10], ["selected"]);
  await until(() => notifier.deadlines.size === 0);
  notifier.flush();
  assert.equal(res.events("messages.changed").length, 1);
});
