import { userInputRequest, validateUserInputAnswers } from "./user-input-requests.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

async function samePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const canonical = async (value) => fs.realpath(value).catch(() => path.resolve(value));
  return (await canonical(left)) === (await canonical(right));
}

// A conversation runs locally without navigating the Desktop UI. The process
// exits after its turn finishes, releasing the cross-process writer lock.
export class AppServerThreadClient {
  constructor({ cli, home, cwd, spawnProcess = spawn, timeoutMs = 30000, onNotice = () => {}, onChange = () => {} }) {
    this.timeoutMs = timeoutMs;
    this.onNotice = onNotice;
    this.onChange = onChange;
    this.pending = new Map();
    this.approvals = new Map();
    this.loaded = new Set();
    this.active = new Map();
    this.pendingThreadPreviews = new Set();
    this.closed = false;
    this.closing = false;
    this.failure = null;
    this.nextId = 0;
    const env = { ...process.env, CODEX_HOME: home };
    // Keep this client's identity stable when launched from another Codex task.
    delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
    this.child = spawnProcess(cli, ["app-server"], {
      cwd, env, stdio: ["pipe", "pipe", "pipe"]
    });
    this.exited = new Promise((resolve) => this.child.once("close", () => {
      this.closed = true;
      this.fail(new Error("Codex app-server connection closed."));
      resolve();
    }));
    this.child.on("error", (error) => this.fail(error));
    this.child.stdin.on("error", (error) => this.fail(error));
    this.child.stderr.resume();
    let chunks = [];
    let size = 0;
    this.child.stdout.on("data", (chunk) => {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        size += part.length;
        // Queue acknowledgements can echo all four image attachments.
        if (size > 32 * 1024 * 1024) {
          this.fail(new Error("Codex app-server response exceeded the size limit."));
          return;
        }
        chunks.push(part);
        if (end < 0) return;
        const line = Buffer.concat(chunks, size).toString("utf8");
        start = end + 1;
        chunks = [];
        size = 0;
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line);
          if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error();
          this.handleMessage(message);
        } catch {
          this.fail(new Error("Codex app-server returned an invalid JSON response."));
          return;
        }
      }
    });
  }

  fail(error) {
    if (this.failure) return;
    this.failure = error;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
    if (!this.closing) for (const id of this.active.keys()) this.onNotice(id, error.message);
    for (const id of new Set([...this.active.keys(), ...this.loaded])) this.onChange(id);
    this.active.clear();
    this.loaded.clear();
    this.approvals.clear();
    if (!this.closed && !this.closing) void this.close();
  }

  write(message) {
    if (this.failure) throw this.failure;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params, { timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error(`Codex app-server ${method} timed out. Check the conversation before sending again.`);
        error.status = 504;
        reject(error);
        this.closeIfFinished();
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  handleMessage(message) {
    if (message.method && message.id != null) {
      if (/^item\/(commandExecution|fileChange|permissions)\/requestApproval$/.test(message.method) || message.method === "item/tool/requestUserInput") {
        this.approvals.set(String(message.id), { ...message, timestamp: new Date().toISOString() });
        this.onChange(message.params?.threadId);
      } else {
        // Unsupported interactive tools receive an explicit error, never automatic approval.
        this.write({ id: message.id, error: { code: -32601, message: "This interaction is not supported by the LAN companion. Ask the user in a normal message." } });
      }
      return;
    }
    if (message.method) {
      const params = message.params || {};
      const id = params.threadId;
      if (message.method === "turn/started" && id) this.active.set(id, params.turn?.id);
      if (message.method === "serverRequest/resolved") {
        const request = this.approvals.get(String(params.requestId));
        this.approvals.delete(String(params.requestId));
        this.onChange(id || request?.params?.threadId);
      }
      if (message.method === "turn/completed" && id) {
        this.active.delete(id);
        for (const [key, request] of this.approvals) if (request.params.threadId === id) this.approvals.delete(key);
        if (params.turn?.error?.message) this.onNotice(id, params.turn.error.message);
        // Unsubscribe alone retains the writer in current CLI builds.
        this.finished = true;
        this.closeIfFinished();
      }
      if (id && ["turn/started", "turn/completed"].includes(message.method)) this.onChange(id);
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(Object.assign(new Error(`Codex app-server: ${String(message.error.message || "request failed").slice(0, 500)}`), { rpcCode: message.error.code }));
    else pending.resolve(message.result);
    this.closeIfFinished();
  }

  closeIfFinished() {
    if (this.finished && !this.active.size && !this.pending.size && !this.pendingThreadPreviews.size) void this.close();
  }

  async initialize() {
    this.ready ||= this.request("initialize", {
      clientInfo: { name: "codex_lan_companion", version: "0.1.0" },
      capabilities: { experimentalApi: true }
    }).then(() => this.write({ method: "initialized" }));
    await this.ready;
  }

  async createThread({ cwd, workspaceRoots, projectId, title }) {
    await this.initialize();
    const result = await this.request("thread/start", {
      cwd,
      runtimeWorkspaceRoots: workspaceRoots,
      ...(projectId ? { projectId } : {}),
      threadSource: "user"
    });
    const threadId = result?.thread?.id || "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
      throw new Error("Codex app-server did not return a valid thread id.");
    }
    if (!(await samePath(result.cwd, cwd)) || !(await samePath(result.thread.cwd, cwd))) {
      throw new Error("Codex app-server did not preserve the selected working directory. No message was sent.");
    }
    if (projectId && result.thread.projectId !== projectId) {
      throw new Error("Codex app-server did not preserve the selected project assignment. No message was sent.");
    }
    const actualRoots = result.runtimeWorkspaceRoots;
    if (!Array.isArray(actualRoots) || actualRoots.length !== workspaceRoots.length
      || !(await Promise.all(workspaceRoots.map((root, index) => samePath(actualRoots[index], root)))).every(Boolean)) {
      throw new Error("Codex app-server did not preserve the selected workspace roots. No message was sent.");
    }
    // Leave new conversations unnamed so Desktop can generate their titles.
    // Explicit names also materialize otherwise lazy threads for metadata-only callers.
    if (title != null) {
      try { await this.request("thread/name/set", { threadId, name: title }); } catch (error) {
        error.threadId = threadId;
        throw error;
      }
    }
    this.loaded.add(threadId);
    return { threadId };
  }

  async resumeThread(threadId) {
    await this.initialize();
    if (this.loaded.has(threadId)) return;
    await this.request("thread/resume", { threadId, excludeTurns: true });
    this.loaded.add(threadId);
  }

  async queueTurn(threadId, input) {
    const clientUserMessageId = randomUUID();
    let result;
    try {
      result = await this.request("thread/queue/add", { threadId, input, clientUserMessageId });
    } catch (error) {
      if (error.rpcCode === -32601 || (error.rpcCode === -32600 && /unknown variant.*thread\/queue\/add/i.test(error.message))) {
        throw Object.assign(new Error("Another Codex process holds this conversation and the installed CLI does not support queued messages."), { status: 409, needsDesktopOwner: true, cause: error });
      }
      throw error;
    }
    const queued = result?.queuedSubmission;
    if (!queued?.id || queued.clientUserMessageId !== clientUserMessageId) {
      throw Object.assign(new Error("Codex did not confirm the queued message. Check the conversation before sending again."), { status: 502 });
    }
    return queued.id;
  }

  async startTurn(threadId, input, settings = {}) {
    await this.resumeThread(threadId);
    this.active.set(threadId, null);
    try {
      const result = await this.request("turn/start", { threadId, input, clientUserMessageId: randomUUID(), ...settings });
      if (this.active.has(threadId)) this.active.set(threadId, result.turn?.id);
      return result;
    } catch (error) {
      // A timeout can hide acceptance; keep the process alive for notifications.
      if (error.status !== 504) {
        this.active.delete(threadId);
        await this.close();
      }
      throw error;
    }
  }

  async startFirstTurn(threadId, input, settings = {}) {
    // A fast turn can finish before its preview is readable. Keep the connection
    // alive until Desktop's title-generation input has been checked.
    this.pendingThreadPreviews.add(threadId);
    try {
      const result = await this.startTurn(threadId, input, settings);
      const deadline = Date.now() + Math.min(this.timeoutMs, 10000);
      while (Date.now() < deadline) {
        try {
          const { thread } = await this.request("thread/read", { threadId, includeTurns: false }, { timeoutMs: deadline - Date.now() });
          if (thread?.preview?.trim()) return { ...result, firstMessagePersisted: true };
        } catch {
          // Lazy threads can still be unreadable just after turn/start succeeds.
          // Verification must not turn an accepted send into a failure.
          if (this.closed || this.closing || this.failure) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return { ...result, firstMessagePersisted: false };
    } finally {
      this.pendingThreadPreviews.delete(threadId);
      this.closeIfFinished();
    }
  }

  async steerTurn(threadId, input) {
    const expectedTurnId = this.active.get(threadId);
    if (!expectedTurnId) throw Object.assign(new Error("No active turn found."), { status: 409 });
    return this.request("turn/steer", { threadId, input, expectedTurnId });
  }

  respondToUserInput(threadId, requestId, response) {
    const request = this.approvals.get(String(requestId));
    if (!request || request.params?.threadId !== threadId || request.method !== "item/tool/requestUserInput") {
      throw Object.assign(new Error("Input request is no longer pending."), { status: 409 });
    }
    const parsed = userInputRequest(request);
    if (!parsed) throw Object.assign(new Error("Invalid input request."), { status: 400 });
    const answers = Object.fromEntries(Object.entries(response.answers || {}).map(([id, value]) => [id, value?.answers?.[0]]));
    validateUserInputAnswers(parsed, answers);
    this.write({ id: request.id, result: response });
    this.approvals.delete(String(requestId));
  }

  async interrupt(threadId) {
    const turnId = this.active.get(threadId);
    if (!turnId) throw Object.assign(new Error("No active turn found."), { status: 409 });
    await this.request("turn/interrupt", { threadId, turnId });
  }

  pendingApprovals(threadId) {
    return [...this.approvals.values()].filter((request) => request.params?.threadId === threadId);
  }

  respondToApproval(threadId, requestId, decision) {
    const request = this.approvals.get(String(requestId));
    if (!request || request.params?.threadId !== threadId) throw Object.assign(new Error("Approval request is no longer pending."), { status: 409 });
    if (request.method === "item/tool/requestUserInput") throw Object.assign(new Error("Use the user-input response endpoint."), { status: 400 });
    if (!["accept", "decline", "acceptForSession"].includes(decision)) throw new Error("Unknown approval decision");
    const result = request.method === "item/permissions/requestApproval"
      ? { permissions: decision === "decline" ? {} : request.params.permissions, scope: decision === "acceptForSession" ? "session" : "turn" }
      : { decision };
    this.write({ id: request.id, result });
    this.approvals.delete(String(requestId));
  }

  async close() {
    if (this.closing) return this.exited;
    this.closing = true;
    this.child.stdin.end();
    const killTimer = setTimeout(() => { if (!this.closed) this.child.kill("SIGKILL"); }, 2000);
    await this.exited;
    clearTimeout(killTimer);
  }
}

export async function createAppServerThread(options, runtime = {}) {
  const client = new AppServerThreadClient({ ...options, ...runtime });
  try { return await client.createThread(options); } finally { await client.close(); }
}
