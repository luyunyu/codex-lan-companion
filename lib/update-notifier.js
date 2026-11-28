import { watch, promises as fs } from "node:fs";
import path from "node:path";

const METADATA_FILES = new Set(["state_5.sqlite", "state_5.sqlite-wal", "session_index.jsonl", ".codex-global-state.json"]);

// Notifications invalidate snapshots; they never contain conversation content.
// One set of watchers and account reads is shared by all authenticated viewers.
export class UpdateNotifier {
  constructor({ getContext, readAccount, invalidate = () => {}, onError = () => {},
    reconcileMs = 10000, heartbeatMs = 15000, accountIntervalMs = 60000, maxFiles = 1000 }) {
    Object.assign(this, { getContext, readAccount, invalidate, onError, reconcileMs, heartbeatMs, accountIntervalMs, maxFiles });
    this.clients = new Set();
    this.watchers = new Map();
    this.files = new Map();
    this.signatures = new Map();
    this.deadlines = new Map();
    this.context = null;
    this.generation = 0;
    this.accountValue = null;
    this.accountDirty = false;
    this.accountAttemptAt = 0;
    this.accountFailures = 0;
    this.accountRead = null;
    this.contextRead = null;
    this.pending = null;
    this.closed = false;
  }

  async subscribe(res, { threadId = "", authorized = () => true } = {}) {
    if (this.closed) throw Object.assign(new Error("Server is shutting down"), { status: 503 });
    await this.syncContext();
    if (this.closed) throw Object.assign(new Error("Server is shutting down"), { status: 503 });
    if (res.destroyed || res.writableEnded) return;
    if (!authorized()) throw Object.assign(new Error("Unauthorized"), { status: 401 });
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", "x-accel-buffering": "no" });
    res.flushHeaders();
    const client = { res, threadId, authorized, accountSignature: "" };
    this.clients.add(client);
    res.once("close", () => {
      this.clients.delete(client);
      if (!this.clients.size) this.stop();
    });
    this.send(client, "ready", this.scope());
    if (this.accountValue) this.sendAccount(client);
    // Changes while no viewer was connected have no notification history.
    this.accountDirty = true;
    this.start();
    this.scheduleAccount();
  }

  scope() {
    return { codexHome: this.context.home, codexHomeVersion: this.context.version };
  }

  send(client, event, value) {
    if (client.res.destroyed || client.res.writableEnded) return;
    if (!client.authorized()) {
      client.res.end(`event: auth.required\ndata: {}\n\n`);
      return;
    }
    // Invalidation events can be recovered with a GET after reconnecting. Do not
    // retain an unbounded queue or let a slow viewer block the other clients.
    if (client.res.writableLength > 256 * 1024) {
      client.res.destroy();
      return;
    }
    client.res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  }

  broadcast(event, value) {
    for (const client of this.clients) this.send(client, event, value);
  }

  start() {
    if (this.reconcileTimer || this.closed) return;
    this.installWatchers();
    this.reconcileTimer = setInterval(() => void this.reconcile().catch(this.onError), this.reconcileMs);
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) this.send(client, "ping", {});
    }, this.heartbeatMs);
    this.reconcileTimer.unref?.();
    this.heartbeatTimer.unref?.();
    void this.reconcile().catch(this.onError);
  }

  async syncContext() {
    if (this.contextRead) return this.contextRead;
    const work = (async () => {
      const context = await this.getContext();
      if (this.context?.home === context.home && this.context?.version === context.version) return;
      const changed = Boolean(this.context);
      this.generation += 1;
      this.context = { home: context.home, version: context.version };
      for (const watcher of this.watchers.values()) watcher.close();
      this.watchers.clear();
      this.files.clear();
      this.signatures.clear();
      this.deadlines.clear();
      clearTimeout(this.deadlineTimer);
      clearTimeout(this.accountTimer);
      this.accountTimer = null;
      this.accountValue = null;
      this.accountDirty = true;
      this.accountAttemptAt = 0;
      this.accountFailures = 0;
      this.accountRead = null;
      this.pending = null;
      if (this.clients.size) {
        this.installWatchers();
        if (changed) this.broadcast("context.changed", this.scope());
        this.scheduleAccount();
      }
    })();
    this.contextRead = work;
    try { await work; } finally { if (this.contextRead === work) this.contextRead = null; }
  }

  installWatchers() {
    const home = this.context.home;
    this.watchDirectory(home, false);
    this.watchDirectory(path.join(home, "sessions"), true);
    this.watchDirectory(path.join(home, "archived_sessions"), true);
    // Directory watches survive atomic file replacement. These also cover
    // explicitly tracked files when recursive watches are unavailable.
    for (const file of this.files.keys()) this.watchDirectory(path.dirname(file), false);
  }

  watchDirectory(directory, recursive) {
    if (this.watchers.has(directory)) return;
    const generation = this.generation;
    try {
      const watcher = watch(directory, { recursive }, (_event, filename) => {
        if (generation !== this.generation) return;
        if (!filename) {
          this.mark({ threads: true, rollouts: true, allMessages: true, account: true });
          return;
        }
        this.changed(path.resolve(directory, String(filename)));
      });
      watcher.on("error", () => {
        watcher.close();
        if (this.watchers.get(directory) === watcher) this.watchers.delete(directory);
      });
      this.watchers.set(directory, watcher);
    } catch {
      // Missing/new directories and platforms without recursive watches are
      // covered by tracked-file stat reconciliation and retried later.
    }
  }

  track(filePath, threadIds = []) {
    if (!this.clients.size || !filePath || !this.context) return;
    const file = path.resolve(filePath);
    if (!file.startsWith(this.context.home + path.sep)) return;
    const existing = this.files.get(file) || new Set();
    for (const id of threadIds) if (id) existing.add(String(id));
    this.files.delete(file);
    this.files.set(file, existing);
    this.watchDirectory(path.dirname(file), false);
    while (this.files.size > this.maxFiles) {
      const oldest = this.files.keys().next().value;
      this.files.delete(oldest);
      this.signatures.delete(oldest);
      const directory = path.dirname(oldest);
      if (![this.context.home, path.join(this.context.home, "sessions"), path.join(this.context.home, "archived_sessions")].includes(directory)
        && ![...this.files.keys()].some((item) => path.dirname(item) === directory)) {
        this.watchers.get(directory)?.close();
        this.watchers.delete(directory);
      }
    }
  }

  changed(file) {
    const name = path.basename(file);
    if (file === path.join(this.context.home, "auth.json")) {
      void this.syncContext().catch(this.onError);
    } else if (path.dirname(file) === this.context.home && METADATA_FILES.has(name)) {
      this.mark({ threads: true, rollouts: true, allMessages: true, account: true });
    } else if (name.endsWith(".jsonl") && (this.files.has(file)
      || file.startsWith(path.join(this.context.home, "sessions") + path.sep)
      || file.startsWith(path.join(this.context.home, "archived_sessions") + path.sep))) {
      this.mark({ threads: true, rollouts: !this.files.has(file), threadIds: [...(this.files.get(file) || [])], account: true });
    }
  }

  mark({ threads = false, rollouts = false, threadIds = [], allMessages = false, account = false } = {}) {
    this.invalidate({ threads, rollouts });
    if (!this.clients.size || this.closed) return;
    this.pending ||= { threads: false, allMessages: false, threadIds: new Set() };
    this.pending.threads ||= threads;
    this.pending.allMessages ||= allMessages;
    for (const id of threadIds) this.pending.threadIds.add(String(id));
    if (account) {
      this.accountDirty = true;
      this.scheduleAccount();
    }
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 100);
  }

  flush() {
    this.flushTimer = null;
    const pending = this.pending;
    this.pending = null;
    if (!pending || !this.context) return;
    if (pending.threads) this.broadcast("threads.changed", this.scope());
    for (const client of this.clients) {
      if (client.threadId && (pending.allMessages || pending.threadIds.has(client.threadId))) {
        this.send(client, "messages.changed", { ...this.scope(), threadId: client.threadId });
      }
    }
  }

  scheduleAccount() {
    if (!this.clients.size || !this.accountDirty || this.accountRead || this.accountTimer || this.closed) return;
    const delay = this.accountFailures
      ? Math.min(60000, 1000 * 2 ** Math.min(this.accountFailures - 1, 6))
      : Math.max(0, this.accountAttemptAt + this.accountIntervalMs - Date.now());
    this.accountTimer = setTimeout(() => {
      this.accountTimer = null;
      void this.refreshAccount();
    }, delay);
  }

  async refreshAccount() {
    const generation = this.generation;
    this.accountDirty = false;
    this.accountAttemptAt = Date.now();
    const work = Promise.resolve().then(() => this.readAccount());
    this.accountRead = work;
    try {
      const account = await work;
      if (generation !== this.generation || this.closed) return;
      this.accountFailures = 0;
      this.accountValue = { ...account, ...this.scope() };
      for (const client of this.clients) this.sendAccount(client);
    } catch (error) {
      if (generation !== this.generation || this.closed) return;
      this.accountDirty = true;
      this.accountFailures += 1;
      this.onError(error);
    } finally {
      if (this.accountRead === work) {
        this.accountRead = null;
        this.scheduleAccount();
      }
    }
  }

  sendAccount(client) {
    const signature = JSON.stringify(this.accountValue);
    if (client.accountSignature === signature) return;
    this.send(client, "account.updated", this.accountValue);
    client.accountSignature = signature;
  }

  setDeadlines(key, times, threadIds = []) {
    if (!this.clients.size) return;
    const future = times.filter((time) => Number.isFinite(time) && time > Date.now());
    if (future.length) this.deadlines.set(key, { times: future, threadIds });
    else this.deadlines.delete(key);
    this.scheduleDeadlines();
  }

  scheduleDeadlines() {
    clearTimeout(this.deadlineTimer);
    let next = Infinity;
    for (const { times } of this.deadlines.values()) next = Math.min(next, ...times);
    if (!Number.isFinite(next)) return;
    this.deadlineTimer = setTimeout(() => {
      const now = Date.now();
      for (const [key, item] of this.deadlines) {
        if (item.times.some((time) => time <= now)) this.mark({ threads: true, threadIds: item.threadIds });
        item.times = item.times.filter((time) => time > now);
        if (!item.times.length) this.deadlines.delete(key);
      }
      this.scheduleDeadlines();
    }, Math.min(2147483647, Math.max(1, next - Date.now())));
  }

  async reconcile() {
    if (this.reconciling || !this.clients.size || this.closed) return;
    this.reconciling = true;
    try {
      await this.syncContext();
      this.installWatchers();
      const generation = this.generation;
      const files = [...new Set([...METADATA_FILES, "auth.json"].map((name) => path.join(this.context.home, name)).concat([...this.files.keys()]))];
      let index = 0;
      await Promise.all(Array.from({ length: Math.min(8, files.length) }, async () => {
        while (index < files.length) {
          const file = files[index++];
          const stat = await fs.stat(file).catch(() => null);
          if (generation !== this.generation) return;
          const signature = stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` : "missing";
          const previous = this.signatures.get(file);
          this.signatures.set(file, signature);
          if (previous != null && previous !== signature) this.changed(file);
        }
      }));
    } finally { this.reconciling = false; }
  }

  stop() {
    clearInterval(this.reconcileTimer);
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.flushTimer);
    clearTimeout(this.accountTimer);
    clearTimeout(this.deadlineTimer);
    this.reconcileTimer = this.heartbeatTimer = this.flushTimer = this.accountTimer = null;
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.files.clear();
    this.signatures.clear();
    this.deadlines.clear();
    this.pending = null;
  }

  close() {
    this.closed = true;
    this.stop();
    for (const client of this.clients) client.res.end();
    this.clients.clear();
  }
}
