import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import { RefreshScheduler, readEventStream, UpdateChannel } from "../public/live-updates.js";

const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function fakeClock() {
  let time = 0;
  let id = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (callback, delay) => { timers.set(++id, { callback, at: time + delay }); return id; },
    clearTimer: (key) => timers.delete(key),
    async advance(ms) {
      const end = time + ms;
      while (true) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        time = next[1].at;
        timers.delete(next[0]);
        next[1].callback();
        await settle();
      }
      time = end;
      await settle();
    }
  };
}

test("message refresh coalesces bursts, caps continuous notification delay and does not poll while idle", async () => {
  const clock = fakeClock();
  const calls = [];
  const refresh = new RefreshScheduler(() => { calls.push(clock.now()); }, { ...clock, wait: 10, maxWait: 30, minInterval: 20 });
  refresh.request();
  await clock.advance(5);
  refresh.request();
  await clock.advance(9);
  assert.deepEqual(calls, []);
  await clock.advance(1);
  assert.deepEqual(calls, [15]);
  for (let i = 0; i < 7; i++) { refresh.request(); await clock.advance(5); }
  assert.deepEqual(calls, [15, 45]);
  await clock.advance(1000);
  assert.deepEqual(calls, [15, 45, 65]);
  await clock.advance(1000);
  assert.equal(calls.length, 3);
});

test("notifications arriving during a request cause one follow-up without overlapping requests", async () => {
  const clock = fakeClock();
  let release;
  let calls = 0;
  const refresh = new RefreshScheduler(async () => {
    calls++;
    if (calls === 1) await new Promise((resolve) => { release = resolve; });
  }, { ...clock, wait: 10, maxWait: 30, minInterval: 20 });
  refresh.request();
  await clock.advance(10);
  for (let i = 0; i < 10; i++) refresh.request();
  await clock.advance(100);
  assert.equal(calls, 1);
  release();
  await settle();
  await clock.advance(0);
  assert.equal(calls, 2);
  await clock.advance(1000);
  assert.equal(calls, 2);
});

test("failed snapshot reads retry without another notification and new events respect the backoff", async () => {
  const clock = fakeClock();
  const calls = [];
  const refresh = new RefreshScheduler(() => { calls.push(clock.now()); return calls.length > 1; }, {
    ...clock, wait: 10, maxWait: 30, minInterval: 0, retryMs: 50
  });
  refresh.request();
  await clock.advance(10);
  refresh.request();
  await clock.advance(49);
  assert.deepEqual(calls, [10]);
  await clock.advance(1);
  assert.deepEqual(calls, [10, 60]);
  await clock.advance(1000);
  assert.equal(calls.length, 2);
});

test("resetting a scope discards old failures but retains a new request made during the old fetch", async () => {
  const clock = fakeClock();
  let reject;
  let calls = 0;
  const errors = [];
  const refresh = new RefreshScheduler(async () => {
    if (++calls === 1) await new Promise((_resolve, fail) => { reject = fail; });
  }, { ...clock, wait: 10, minInterval: 0, onError: (error) => errors.push(error) });
  refresh.request();
  await clock.advance(10);
  refresh.reset();
  refresh.request();
  reject(new Error("old account"));
  await settle();
  await clock.advance(10);
  assert.equal(calls, 2);
  assert.deepEqual(errors, []);
  refresh.reset();
  await clock.advance(10000);
  assert.equal(calls, 2);
});

test("event decoding preserves split UTF-8/CRLF, multiline JSON and ignores incomplete frames", async () => {
  const bytes = new TextEncoder().encode(': heartbeat\r\nevent: account.updated\r\ndata: {"user":\r\ndata: {"label":"中文🙂"}}\r\n\r\nevent: ignored\ndata: {"incomplete":true}');
  const stream = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const events = [];
  await readEventStream(stream, (event, data) => events.push({ event, data }));
  assert.deepEqual(events, [{ event: "account.updated", data: { user: { label: "中文🙂" } } }]);
});

test("a final CR terminates a complete event while an unterminated event is discarded", async () => {
  const events = [];
  await readEventStream(new Response('event: ready\rdata: {}\r\r').body, (event, data) => events.push({ event, data }));
  await readEventStream(new Response('event: ready\ndata: {}\n').body, (event, data) => events.push({ event, data }));
  assert.deepEqual(events, [{ event: "ready", data: {} }]);
});

test("update connections keep credentials in headers, reconnect to refresh snapshots and stop on 401", async () => {
  const requests = [];
  const events = [];
  let unauthorized;
  const denied = new Promise((resolve) => { unauthorized = resolve; });
  const channel = new UpdateChannel({
    url: () => "/api/events?threadId=fixture", headers: () => ({ "x-access-token": "fixture-code" }),
    onEvent: (event) => events.push(event), onUnauthorized: unauthorized, retryMs: 1,
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return requests.length === 1
        ? new Response('event: ready\ndata: {}\n\n', { headers: { "content-type": "text/event-stream" } })
        : new Response("Unauthorized", { status: 401 });
    }
  });
  channel.start();
  try {
    await Promise.race([denied, new Promise((_resolve, reject) => setTimeout(() => reject(new Error("No auth failure")), 1000))]);
    assert.deepEqual(events, ["ready"]);
    assert.equal(requests.length, 2);
    assert.ok(requests.every(({ url, options }) => !url.includes("fixture-code") && options.headers["x-access-token"] === "fixture-code"));
    assert.equal(channel.running, false);
  } finally { channel.stop(); }
});

test("app notifications reload only the selected messages and current project list, while account state renders directly", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const wiring = source.slice(source.indexOf("function installLiveUpdates("), source.indexOf("\ninstallLiveUpdates();"));
  const account = source.slice(source.indexOf("function applyAccountState("), source.indexOf("\nasync function fetchJson("));
  const schedulers = [];
  let channel;
  const rendered = [];
  const reads = [];
  const state = { selectedId: "a", projectFilter: "current", lastMessagesData: {} };
  vm.runInNewContext(`${account}\n${wiring}\ninstallLiveUpdates();`, {
    state, URLSearchParams, DRAFT_THREAD_ID: "draft", shouldSync: () => true,
    RefreshScheduler: class {
      constructor(task) { this.task = task; this.requests = 0; schedulers.push(this); }
      request() { this.requests++; }
      reset() { this.requests = 0; }
    },
    UpdateChannel: class { constructor(options) { channel = options; } },
    authHeaders: () => ({}), applyHomeContext() {}, renderAccount: () => rendered.push(state.account), noteSyncSuccess() {},
    loadThreads: async () => reads.push({ project: state.projectFilter }),
    loadMessages: async () => reads.push({ thread: state.selectedId }),
    window: { addEventListener() {} }, document: { addEventListener() {} }
  });
  channel.onEvent("messages.changed", { threadId: "other" });
  assert.equal(schedulers[0].requests, 0);
  channel.onEvent("messages.changed", { threadId: "a" });
  assert.equal(schedulers[0].requests, 1);
  await schedulers[0].task();
  channel.onEvent("threads.changed", {});
  await schedulers[1].task();
  const snapshot = { user: { label: "Fixture" }, usage: { usedPercent: 20 } };
  channel.onEvent("account.updated", snapshot);
  assert.deepEqual(reads, [{ thread: "a" }, { project: "current" }]);
  assert.equal(rendered[0], snapshot);
  assert.equal(state.account, snapshot);
});
