import { promises as fs } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";

function conflict(message) {
  return Object.assign(new Error(message), { status: 409 });
}

function unconfirmed() {
  return Object.assign(new Error("Delivery unconfirmed. Check the conversation before sending again."), { status: 502 });
}

export async function verifiedSharedSocket(home) {
  if (typeof process.getuid !== "function") return null;
  try {
    const directory = path.join(home, "app-server-control");
    const endpoint = await fs.realpath(path.join(directory, "app-server-control.sock"));
    const [socket, ...directories] = await Promise.all([endpoint, home, directory, path.dirname(endpoint)].map((p) => fs.stat(p)));
    const uid = process.getuid();
    if (!socket.isSocket() || socket.uid !== uid || (socket.mode & 0o022)
      || directories.some((dir) => !dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o022))) return null;
    return endpoint;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes(error.code)) return null;
    throw error;
  }
}

// One short-lived peer per operation. Only the interactive request path
// subscribes, and only after verifying Desktop already has the thread active.
async function withSharedThread(home, threadId, run) {
  const endpoint = await verifiedSharedSocket(home);
  if (!endpoint) return null;
  let ws;
  let timer;
  try {
    ws = new WebSocket("ws://localhost/rpc", {
      createConnection: () => net.createConnection(endpoint),
      handshakeTimeout: 800, perMessageDeflate: false, maxPayload: 32 * 1024 * 1024
    });
    // One deadline for the handshake and all RPCs.
    timer = setTimeout(() => ws.terminate(), 1500);
    let pending;
    let seq = 0;
    let observe;
    const connected = new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.on("error", (error) => { reject(error); pending?.reject(error); });
      ws.once("close", () => {
        const error = new Error("Shared App Server disconnected.");
        reject(error);
        pending?.reject(error);
      });
    });
    ws.on("message", (data) => {
      let message;
      try { message = JSON.parse(data); } catch { ws.terminate(); return; }
      if (!message || typeof message !== "object") return;
      if (message.method) {
        if (message.params?.threadId !== threadId) return;
        observe?.(message);
        if (message.method === "serverRequest/resolved" && pending?.responseId != null
          && message.params.requestId === pending.responseId) pending.resolve(true);
        return;
      }
      if (pending?.id == null || message.id !== pending.id) return;
      if (message.error) pending.reject(conflict("Shared App Server declined the request. Refresh the conversation."));
      else pending.resolve(message.result);
    });
    const request = (method, params) => new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error("Shared App Server disconnected."));
      const id = ++seq;
      pending = { id, resolve, reject };
      ws.send(JSON.stringify({ id, method, params }));
    });
    const respond = (responseId, result) => new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(unconfirmed());
      pending = { responseId, resolve, reject: () => reject(unconfirmed()) };
      ws.send(JSON.stringify({ id: responseId, result }));
    });
    try {
      await connected;
    } catch (error) {
      if (["ECONNREFUSED", "ENOENT"].includes(error.code)) return null;
      throw error;
    }
    const hello = await request("initialize", {
      clientInfo: { name: "codex_lan_companion", version: "0.1.0" }, capabilities: { experimentalApi: true }
    });
    if (!hello?.codexHome || await fs.realpath(hello.codexHome) !== await fs.realpath(home)) {
      throw conflict("Shared App Server belongs to a different Codex home.");
    }
    ws.send(JSON.stringify({ method: "initialized" }));
    const { thread } = await request("thread/read", { threadId, includeTurns: false });
    if (thread?.id !== threadId) throw conflict("Shared App Server returned a different thread.");
    return await run(thread, request, { respond, subscribe: (callback) => { observe = callback; } });
  } finally {
    clearTimeout(timer);
    ws?.terminate();
  }
}

export async function readSharedThreadSettings(home, threadId) {
  return withSharedThread(home, threadId, (thread) => {
    if (!["active", "idle"].includes(thread.status?.type)) return null;
    return { model: thread.model, reasoningEffort: thread.reasoningEffort };
  });
}

async function activeTurnId(request, threadId, expectedTurnId) {
  const page = await request("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
  const latest = page?.data?.[0];
  if (latest?.status !== "inProgress" || !latest.id || (expectedTurnId && latest.id !== expectedTurnId)) {
    throw conflict("The active turn changed. Refresh the conversation.");
  }
  return latest.id;
}

async function control(request, method, params) {
  try {
    const result = await request(method, params);
    if (result && typeof result === "object" && !Array.isArray(result)) return result;
  } catch (error) {
    if (error.status === 409) throw error;
  }
  throw unconfirmed();
}

export async function interruptSharedTurn(home, threadId, expectedTurnId, assertHome) {
  return withSharedThread(home, threadId, async (thread, request) => {
    if (thread.status?.type === "notLoaded") return null;
    if (thread.status?.type !== "active") throw conflict("No active turn found. Refresh the conversation.");
    const turnId = await activeTurnId(request, threadId, expectedTurnId);
    await assertHome();
    await control(request, "turn/interrupt", { threadId, turnId });
    return turnId;
  });
}

export async function compactSharedThread(home, threadId, assertHome) {
  return withSharedThread(home, threadId, async (thread, request) => {
    if (thread.status?.type === "notLoaded") return null;
    if (thread.status?.type !== "idle") throw conflict("Wait for the current turn to finish before compacting.");
    await assertHome();
    await control(request, "thread/compact/start", { threadId });
    return true;
  });
}

// A missing socket or an unloaded thread means Desktop may be using stdio.
// Once dispatched, a lost receipt must never lead to a second submission.
export async function steerSharedTurn(home, threadId, input, expectedTurnId, assertHome) {
  return withSharedThread(home, threadId, async (thread, request) => {
    if (thread.status?.type === "notLoaded") return null;
    if (thread.status?.type !== "active") throw conflict("No active turn found. Refresh the conversation.");
    if (!expectedTurnId) expectedTurnId = await activeTurnId(request, threadId);
    await assertHome();
    const receipt = await control(request, "turn/steer", { threadId, expectedTurnId, input, clientUserMessageId: randomUUID() });
    if (receipt.turnId !== expectedTurnId) throw unconfirmed();
    return receipt.turnId;
  });
}

// Accelerate only the already accepted head of an idle queue.
export async function startSharedQueuedTurn(home, threadId, queuedSubmissionId, assertHome) {
  try {
    return await withSharedThread(home, threadId, async (thread, request) => {
      if (thread.status?.type !== "idle") return null;
      const queue = await request("thread/queue/list", { threadId, limit: 1 });
      if (queue?.data?.[0]?.id !== queuedSubmissionId) return null;
      await assertHome();
      const result = await request("thread/queue/start", { threadId, queuedSubmissionId });
      return result?.turn?.id || null;
    });
  } catch {
    // Even a lost start response is safe: the original queue receipt stands.
    return null;
  }
}

const interactiveMethods = new Set([
  "item/tool/requestUserInput", "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval", "item/permissions/requestApproval"
]);

// RPC IDs can be zero or reused after a restart. Bind the browser's handle
// to the exact question/command, including thread, turn and item identity.
function browserRequest({ method, id, params }, thread) {
  const digest = createHash("sha256").update(JSON.stringify([id, method, params])).digest("hex");
  const timestamp = new Date(params.startedAtMs ?? (thread.updatedAt * 1000 || Date.now()));
  return { id: `shared:${digest}`, method, params, timestamp: timestamp.toISOString() };
}

// Rejoin only a waiting, loaded thread. Resuming an unloaded thread would
// claim its writer. No RPC responses are sent while collecting the snapshot.
async function withPendingRequests(home, threadId, expectedTurnId, assertHome, reply) {
  return withSharedThread(home, threadId, async (thread, request, { subscribe, respond }) => {
    const flags = thread.status?.activeFlags || [];
    if (thread.status?.type === "notLoaded") return null;
    if (thread.status?.type !== "active" || !flags.some((flag) => ["waitingOnApproval", "waitingOnUserInput"].includes(flag))) {
      return [];
    }
    const pending = new Map();
    const ended = new Set();
    subscribe((message) => {
      const { id, method, params } = message;
      if (method === "serverRequest/resolved") pending.delete(params.requestId);
      if (method === "turn/completed") ended.add(params.turn?.id);
      if (id != null && interactiveMethods.has(method) && params.turnId && params.isBlocking !== false) {
        pending.set(id, message);
      }
    });
    await assertHome();
    const resumed = await request("thread/resume", { threadId, excludeTurns: true });
    if (resumed?.thread?.id !== threadId) throw conflict("Shared App Server resumed a different thread.");
    // Replays can arrive after the resume receipt. Query the active turn on
    // the same connection before inspecting the replayed server requests.
    const turnId = await activeTurnId(request, threadId, expectedTurnId);
    await assertHome();
    if (ended.has(turnId)) return [];
    const matches = [];
    for (const message of pending.values()) {
      if (message.params.turnId !== turnId) continue;
      const current = browserRequest(message, thread);
      if (reply && reply.method === current.method && reply.requestId === current.id) {
        // Validate the browser's decision against this fresh request. Do not
        // await anything between the final check and writing the response.
        const result = reply.buildResult(current);
        if (!result || typeof result !== "object" || result.then) throw conflict("Invalid response.");
        return respond(message.id, result);
      }
      matches.push(current);
    }
    return matches;
  });
}

export function pendingSharedRequests(home, threadId, expectedTurnId, assertHome) {
  return withPendingRequests(home, threadId, expectedTurnId, assertHome);
}

const repliesInFlight = new Set();

export async function respondSharedRequest(home, threadId, expectedTurnId, requestId, method, buildResult, assertHome) {
  // Multiple viewers can otherwise both observe one broadcast resolution
  // for conflicting decisions and each report a successful submission.
  if (repliesInFlight.has(requestId)) throw conflict("This response is already being submitted.");
  repliesInFlight.add(requestId);
  try {
    const confirmed = await withPendingRequests(home, threadId, expectedTurnId, assertHome, { requestId, method, buildResult });
    if (confirmed !== true) throw conflict("This request is no longer pending. Refresh the conversation.");
    return true;
  } finally {
    repliesInFlight.delete(requestId);
  }
}
