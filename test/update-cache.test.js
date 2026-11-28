import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../server.js", import.meta.url), "utf8");
const accountSource = source.slice(source.indexOf("async function getAccountInfo("), source.indexOf("\nasync function getProjectContext("));

test("an account read from the previous home cannot publish cache state or clear a newer pending read", async () => {
  let release;
  const context = {
    accountCache: null, accountInfoInFlight: null, accountCacheGeneration: 0,
    ACCOUNT_CACHE_MS: 60000, ACCOUNT_STALE_CACHE_MS: 300000,
    readAuthProfile: () => new Promise((resolve) => { release = resolve; }),
    readLatestRateLimits: async () => null, displayPlanName: (value) => value, logError() {}
  };
  const read = vm.runInNewContext(`${accountSource}\ngetAccountInfo`, context);
  const old = read();
  context.accountCacheGeneration += 1;
  const newer = Promise.resolve({ user: { label: "New account" } });
  context.accountInfoInFlight = newer;
  release({ name: "Old account" });
  await assert.rejects(old, (error) => error.status === 409);
  assert.equal(context.accountCache, null);
  assert.equal(context.accountInfoInFlight, newer);
});

test("strict account refresh reports a failure instead of pushing a stale cached snapshot", async () => {
  const cached = { user: { label: "Cached fixture" } };
  const context = {
    accountCache: { value: cached, cachedAt: Date.now() }, accountInfoInFlight: null, accountCacheGeneration: 0,
    ACCOUNT_CACHE_MS: 60000, ACCOUNT_STALE_CACHE_MS: 300000,
    readAuthProfile: async () => { throw new Error("Fixture account unavailable"); }, logError() {}
  };
  const read = vm.runInNewContext(`${accountSource}\ngetAccountInfo`, context);
  assert.equal(await read({ force: true }), cached);
  await assert.rejects(read({ force: true, allowStale: false }), /Fixture account unavailable/);
});

test("incoming Desktop requests invalidate displayed interactions without turning outgoing traffic into notifications", () => {
  const ipcSource = source.slice(source.indexOf("class DesktopCodexIpcClient"), source.indexOf("\nfunction getCodexIpcClient("));
  const notifications = [];
  const Client = vm.runInNewContext(`${ipcSource}\nDesktopCodexIpcClient`, {
    maybeUpdateCodexHomeFromMessage() {}, updateNotifier: { mark: (change) => notifications.push(change) }
  });
  const client = Object.create(Client.prototype);
  client.events = [];
  client.rememberDesktopConversation = () => {};
  client.captureEvent({ type: "request", method: "fixture-approval", params: { conversationId: "selected" } });
  client.captureEvent({ type: "broadcast", method: "fixture-change", params: { conversationId: "selected" } });
  client.captureEvent({ type: "request", direction: "outgoing-request", params: { conversationId: "selected" } });
  client.captureEvent({ type: "response", direction: "incoming-response", params: { conversationId: "selected" } });
  assert.equal(notifications.length, 2);
  assert.ok(notifications.every((change) => change.threadIds[0] === "selected"));
});
