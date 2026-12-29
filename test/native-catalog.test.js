import assert from "node:assert/strict";
import { test } from "node:test";
import { readAccountThreadIds, readInstalledPlugins, visibleOwnerIds } from "../lib/native-catalog.js";

function fixture(request) {
  const calls = [];
  class Client {
    async initialize() { calls.push("initialize"); }
    async request(method, params) { calls.push(method); return request(method, params); }
    async close() { calls.push("close"); }
  }
  return { Client, calls };
}

test("native visibility reads account-scoped metadata, including archived children and later pages", async () => {
  const mock = fixture((method, params) => {
    assert.equal(method, "thread/list");
    assert.equal(params.currentAccountOnly, true);
    assert.equal(params.useStateDbOnly, true);
    assert.deepEqual(params.modelProviders, []);
    assert.ok(params.sourceKinds.includes("subAgentThreadSpawn"));
    if (params.archived) return { data: [{ id: "archived-child" }] };
    if (params.cursor === "next") return { data: [{ id: "second" }] };
    return { data: [{ id: "first" }, { id: "hidden", attachedToThreadId: "first" }], nextCursor: "next" };
  });
  assert.deepEqual([...await readAccountThreadIds({}, mock)], ["first", "second", "archived-child"]);
  assert.deepEqual(mock.calls, ["initialize", "thread/list", "thread/list", "thread/list", "close"]);
});

test("invalid thread catalogs and cursor loops never broaden visibility", async () => {
  for (const result of [{}, { data: [], nextCursor: "loop" }]) {
    const mock = fixture(() => result);
    await assert.rejects(readAccountThreadIds({}, mock), /thread catalog/);
    assert.equal(mock.calls.at(-1), "close");
  }
});

test("installed plugin discovery filters disabled, managed and suggested plugins without exposing private metadata", async () => {
  const plugin = { id: "fixture@local", name: "fixture", installed: true, enabled: true, availability: "AVAILABLE",
    source: { path: "/private" }, interface: { displayName: "Fixture", shortDescription: "Demo" } };
  const mock = fixture(() => ({ marketplaces: [{ name: "local", plugins: [
    plugin, { ...plugin, id: "suggested", installed: false }, { ...plugin, id: "off", enabled: false },
    { ...plugin, id: "managed", availability: "DISABLED_BY_ADMIN" }, { ...plugin, id: "unavailable", disabledReason: "disabled" }
  ] }] }));
  assert.deepEqual(await readInstalledPlugins({}, mock), [
    { name: "fixture", uri: "plugin://fixture@local", marketplace: "local", displayName: "Fixture", description: "Demo" }
  ]);
  assert.deepEqual(mock.calls, ["initialize", "plugin/installed", "close"]);
  assert.deepEqual(await readInstalledPlugins({}, fixture(() => ({ marketplaces: [] }))), []);
});

test("only explicit method incompatibility permits the legacy catalog fallback", async () => {
  for (const read of [readAccountThreadIds, readInstalledPlugins]) {
    assert.equal(await read({}, fixture(() => { throw Object.assign(new Error("unsupported"), { rpcCode: -32601 }); })), null);
    await assert.rejects(read({}, fixture(() => { throw new Error("offline"); })), /offline/);
  }
});

test("unlisted empty children inherit visible parents only across matching account boundaries", () => {
  const owners = [
    { id: "root", accountId: "A" },
    { id: "nested", parentId: "child" },
    { id: "child", parentId: "root", accountId: "A" },
    { id: "foreign", parentId: "root", accountId: "B" },
    { id: "foreign-child", parentId: "foreign" },
    { id: "not-empty", parentId: "root", hasUserEvent: 1 },
    { id: "attached", attachedParentId: "root" },
    { id: "orphan", parentId: "missing" },
    { id: "cycle", parentId: "cycle" }
  ];
  const allowed = visibleOwnerIds(owners, new Set(["root", "attached", "orphan"]), { accountId: "A" }, true);
  assert.deepEqual([...allowed], ["root", "child", "nested"]);
  assert.equal(visibleOwnerIds(owners, new Set(), { accountId: "A" }, true).size, 0);
});
