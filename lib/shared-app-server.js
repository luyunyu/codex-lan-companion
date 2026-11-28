import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import WebSocket from "ws";

// The queue entry already exists. Accelerate only the head of an idle queue on
// its current server. Never acquire ownership or submit the input a second time.
export async function startSharedQueuedTurn(home, threadId, queuedSubmissionId, assertHome) {
  if (typeof process.getuid !== "function") return null;
  let ws;
  let timer;
  try {
    const directory = path.join(home, "app-server-control");
    const endpoint = await fs.realpath(path.join(directory, "app-server-control.sock"));
    const [socket, ...directories] = await Promise.all([endpoint, home, directory, path.dirname(endpoint)].map((p) => fs.stat(p)));
    const uid = process.getuid();
    if (!socket.isSocket() || socket.uid !== uid || (socket.mode & 0o022)
      || directories.some((dir) => !dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o022))) return null;

    ws = new WebSocket("ws://localhost/rpc", {
      createConnection: () => net.createConnection(endpoint),
      handshakeTimeout: 800, perMessageDeflate: false, maxPayload: 32 * 1024 * 1024
    });
    // One deadline for the handshake and all RPCs. Terminating this peer
    // leaves the Desktop connection and the already accepted entry intact.
    timer = setTimeout(() => ws.terminate(), 1500);
    let pending;
    let seq = 0;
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
      // Desktop handles server-initiated requests on its own subscription.
      if (!pending || message.method || message.id !== pending.id) return;
      if (message.error) pending.reject(new Error("Shared App Server declined the request."));
      else pending.resolve(message.result);
    });
    const request = (method, params) => new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error("Shared App Server disconnected."));
      const id = ++seq;
      pending = { id, resolve, reject };
      ws.send(JSON.stringify({ id, method, params }));
    });
    await connected;
    const hello = await request("initialize", {
      clientInfo: { name: "codex_lan_companion", version: "0.1.0" }, capabilities: { experimentalApi: true }
    });
    if (!hello?.codexHome || await fs.realpath(hello.codexHome) !== await fs.realpath(home)) return null;
    ws.send(JSON.stringify({ method: "initialized" }));
    const { thread } = await request("thread/read", { threadId, includeTurns: false });
    if (thread?.id !== threadId || thread.status?.type !== "idle") return null;
    const queue = await request("thread/queue/list", { threadId, limit: 1 });
    if (queue?.data?.[0]?.id !== queuedSubmissionId) return null;
    await assertHome();
    const result = await request("thread/queue/start", { threadId, queuedSubmissionId });
    return result?.turn?.id || null;
  } catch {
    // Even a lost start response is safe: the original queue receipt stands.
    return null;
  } finally {
    clearTimeout(timer);
    ws?.terminate();
  }
}
