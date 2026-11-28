import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverThreadInput } from "../lib/thread-delivery.js";

function fixture(overrides = {}) {
  const calls = [];
  const client = {
    active: new Map(),
    resumeThread: async () => { calls.push("resume"); throw new Error("thread already has an active writer"); },
    queueTurn: async (id, input) => { calls.push(["queue", id, input]); return "queued-id"; },
    startTurn: async () => { calls.push("start"); return { turn: { id: "local-turn" } }; },
    close: async () => { calls.push("close"); },
    ...overrides
  };
  const send = (options) => deliverThreadInput({
    threadId: "thread", input: [{ type: "text", text: "Hello" }], settings: {}, assertHome: async () => {},
    openLocal: async () => client, sendDesktop: async () => { calls.push("desktop"); throw new Error("no-client-found"); }, ...options
  });
  return { calls, send };
}

for (const localFirst of [true, false]) {
  test(`either route order can deliver to the writer's queue (localFirst=${localFirst})`, async () => {
    const { send, calls } = fixture();
    const result = await send({ localFirst });
    assert.deepEqual(result, { mode: "app-server-queue", queuedSubmissionId: "queued-id", turnId: null });
    assert.deepEqual(calls, [...(localFirst ? ["resume", "desktop"] : ["desktop", "resume"]), ["queue", "thread", [{ type: "text", text: "Hello" }]], "close"]);
  });
  test(`uncertain Desktop send never submits through another route (localFirst=${localFirst})`, async () => {
    const { send, calls } = fixture();
    await assert.rejects(send({ localFirst, sendDesktop: async () => { throw new Error("thread-follower-start-turn timed out"); } }), /timed out/);
    assert.deepEqual(calls, localFirst ? ["resume", "close"] : []);
  });
}

test("a known Desktop owner accepts exactly once after ownership moved", async () => {
  const { send, calls } = fixture();
  const result = await send({ localFirst: true, sendDesktop: async () => ({ result: { result: { turn: { id: "turn" } } } }) });
  assert.deepEqual(result, { mode: "desktop-ipc", turnId: "turn" });
  assert.deepEqual(calls, ["resume", "close"]);
});

test("only a confirmed writer conflict can enqueue", async () => {
  const { send, calls } = fixture({ resumeThread: async () => { throw new Error("database is locked"); } });
  await assert.rejects(send({ localFirst: true }), /database is locked/);
  assert.deepEqual(calls, ["close"]);
});

test("explicit model overrides never disappear into the queue", async () => {
  const { send, calls } = fixture();
  await assert.rejects(send({ settings: { model: "selected" } }), { status: 409 });
  assert.deepEqual(calls, ["desktop", "resume", "close"]);
});

test("home changes before queue submission stop delivery", async () => {
  const { send, calls } = fixture();
  let checks = 0;
  await assert.rejects(send({ assertHome: async () => { if (++checks === 2) throw new Error("home changed"); } }), /home changed/);
  assert.deepEqual(calls, ["desktop", "resume", "close"]);
});

test("uncertain local start and queue receipts are never retried", async () => {
  for (const method of ["queueTurn", "startTurn"]) {
    let attempted = 0;
    const { send } = fixture({ ...(method === "startTurn" && { resumeThread: async () => {} }),
      [method]: async () => { attempted++; throw new Error("connection closed"); } });
    await assert.rejects(send({ localFirst: true }), /connection closed/);
    assert.equal(attempted, 1);
  }
});

test("legacy IPC-only conversation can still open its Desktop receiver", async () => {
  const { send } = fixture();
  let opened = false;
  const result = await send({
    sendDesktop: async () => {
      if (!opened) throw new Error("no-client-found");
      return { result: { turnId: "legacy-turn" } };
    },
    openLocal: async () => { throw Object.assign(new Error("IPC only"), { needsDesktopOwner: true }); },
    openLegacyOwner: async () => { opened = true; }
  });
  assert.deepEqual(result, { mode: "desktop-ipc", turnId: "legacy-turn" });
});
