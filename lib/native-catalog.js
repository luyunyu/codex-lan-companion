import { AppServerThreadClient } from "./app-server-thread.js";

// Only metadata requests belong here. Never resume, subscribe to or start a thread.
async function withCatalog({ cli, home }, Client, read) {
  const client = new Client({ cli, home, cwd: home, timeoutMs: 15000 });
  try {
    await client.initialize();
    return await read(client);
  } finally {
    await client.close();
  }
}

function methodUnavailable(error) {
  return error.rpcCode === -32601 || (error.rpcCode === -32600 && /unknown (variant|field)/i.test(error.message));
}

export async function readAccountThreadIds(options, { Client = AppServerThreadClient } = {}) {
  return withCatalog(options, Client, async (client) => {
    const ids = new Set();
    // Include archived children so they remain accessible from their parent.
    // The companion still applies its own archive, attachment and Guardian rules.
    for (const archived of [false, true]) {
      const seen = new Set();
      let cursor = null;
      do {
        let page;
        try {
          page = await client.request("thread/list", {
            currentAccountOnly: true, useStateDbOnly: true, modelProviders: [],
            sourceKinds: ["cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview",
              "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown"],
            limit: 100, cursor, archived
          });
        } catch (error) {
          if (methodUnavailable(error)) return null;
          throw error;
        }
        if (!Array.isArray(page?.data)) throw new Error("Codex returned an invalid thread catalog.");
        for (const item of page.data) {
          if (typeof item?.id === "string" && !item.attachedToThreadId) ids.add(item.id);
        }
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) throw new Error("Codex repeated a thread catalog cursor.");
        seen.add(cursor);
      } while (cursor);
    }
    return ids;
  });
}

// The CLI can return uninstalled suggestions and disabled or managed entries.
// A valid empty catalog must never fall back to stale cache directories.
export async function readInstalledPlugins(options, { Client = AppServerThreadClient } = {}) {
  return withCatalog(options, Client, async (client) => {
    let result;
    try {
      result = await client.request("plugin/installed", {});
    } catch (error) {
      if (methodUnavailable(error)) return null;
      throw error;
    }
    if (!Array.isArray(result?.marketplaces)) throw new Error("Codex returned an invalid plugin catalog.");
    const plugins = new Map();
    for (const market of result.marketplaces) {
      if (!Array.isArray(market.plugins)) continue;
      for (const plugin of market.plugins) {
        if (plugin.installed !== true || plugin.enabled !== true || plugin.disabledReason
          || (plugin.availability && plugin.availability !== "AVAILABLE")) continue;
        if (!plugin.name || !market.name) continue;
        const uri = `plugin://${plugin.id || `${plugin.name}@${market.name}`}`;
        plugins.set(uri, { name: plugin.name, displayName: plugin.interface?.displayName || plugin.name,
          description: plugin.interface?.shortDescription || plugin.interface?.longDescription || "",
          marketplace: market.name, uri });
      }
    }
    return [...plugins.values()];
  });
}

// Ordinary thread/list pages omit spawned threads without a first user event,
// even with sourceKinds set. A verified parent can cover its empty descendants
// only when their creator metadata agrees. Do not query once per parent.
export function visibleOwnerIds(owners, native, profile, signedIn) {
  const visible = new Set();
  const children = new Map();
  for (const { id, accountId, userId, parentId, hasUserEvent, attachedParentId } of owners) {
    if (attachedParentId) continue;
    if (accountId && profile.accountId && accountId !== profile.accountId) continue;
    if (userId && profile.userId && userId !== profile.userId) continue;
    if (!native || (parentId && !native.has(id))) {
      if ((accountId && !profile.accountId) || (userId && !profile.userId)) continue;
      if (!native && signedIn && !accountId && !userId) continue;
    }
    if (native && !native.has(id) && (!parentId || hasUserEvent)) continue;
    if (!parentId) visible.add(id);
    else {
      if (!children.has(parentId)) children.set(parentId, []);
      children.get(parentId).push(id);
    }
  }
  // Set iteration visits newly added descendants. Cycles with no root stay hidden.
  for (const id of visible) for (const child of children.get(id) || []) visible.add(child);
  return visible;
}
