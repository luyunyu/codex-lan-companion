// A dirty snapshot is fetched at most once concurrently. Notifications received
// during a fetch survive it, and continuous notifications cannot starve reads.
export class RefreshScheduler {
  constructor(task, { wait = 400, maxWait = 2000, minInterval = 2000, retryMs = 1000,
    maxRetryMs = 30000, enabled = () => true, onError = () => {},
    now = Date.now, setTimer = (callback, delay) => setTimeout(callback, delay), clearTimer = (timer) => clearTimeout(timer) } = {}) {
    Object.assign(this, { task, wait, maxWait, minInterval, retryMs, maxRetryMs, enabled, onError, now, setTimer, clearTimer });
    this.dirty = false;
    this.running = false;
    this.firstAt = null;
    this.lastStartedAt = -Infinity;
    this.retryAt = 0;
    this.failures = 0;
    this.generation = 0;
  }

  request({ immediate = false, delay = this.wait } = {}) {
    if (!this.enabled()) return;
    this.dirty = true;
    this.firstAt ??= this.now();
    if (!this.running) this.schedule(immediate ? 0 : delay);
  }

  schedule(delay = this.wait) {
    this.clearTimer(this.timer);
    const now = this.now();
    const at = Math.max(this.retryAt, this.lastStartedAt + this.minInterval,
      Math.min(now + delay, this.firstAt + this.maxWait));
    this.timer = this.setTimer(() => { this.timer = null; void this.run(); }, Math.max(0, at - now));
  }

  async run() {
    if (!this.dirty || !this.enabled() || this.running) return;
    const generation = this.generation;
    this.running = true;
    this.dirty = false;
    this.firstAt = null;
    this.lastStartedAt = this.now();
    let succeeded = false;
    try { succeeded = (await this.task()) !== false; }
    catch (error) { if (generation === this.generation) this.onError(error); }
    finally {
      this.running = false;
      if (generation === this.generation && !succeeded && this.enabled()) {
        this.failures += 1;
        this.retryAt = this.now() + Math.min(this.maxRetryMs, this.retryMs * 2 ** Math.min(this.failures - 1, 6));
        this.dirty = true;
        this.firstAt ??= this.now();
      } else if (generation === this.generation) {
        this.failures = 0;
        this.retryAt = 0;
      }
      if (this.dirty && this.enabled()) this.schedule();
    }
  }

  reset() {
    this.generation += 1;
    this.clearTimer(this.timer);
    this.timer = null;
    this.dirty = false;
    this.firstAt = null;
    this.lastStartedAt = -Infinity;
    this.retryAt = 0;
    this.failures = 0;
  }
}

// Parse event frames independently of network chunks, including split UTF-8 and
// CRLF boundaries. Incomplete frames are discarded when a connection ends.
export async function readEventStream(stream, onEvent, onActivity = () => {}) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data = [];
  let eventSize = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (!done) onActivity();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (buffer.length + eventSize > 1024 * 1024) throw new Error("Update event exceeded the size limit");
      while (true) {
        const end = buffer.search(/[\r\n]/);
        if (end < 0 || (!done && buffer[end] === "\r" && end === buffer.length - 1)) break;
        const line = buffer.slice(0, end);
        const length = buffer[end] === "\r" && buffer[end + 1] === "\n" ? 2 : 1;
        buffer = buffer.slice(end + length);
        if (!line) {
          if (data.length) onEvent(event, JSON.parse(data.join("\n")));
          event = "message";
          data = [];
          eventSize = 0;
        } else if (!line.startsWith(":")) {
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          const text = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
          if (field === "event") event = text;
          if (field === "data") { data.push(text); eventSize += text.length; }
        }
      }
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class UpdateChannel {
  constructor({ url, headers, onEvent, onUnauthorized, onError = () => {}, fetchImpl = (url, options) => fetch(url, options),
    retryMs = 1000, maxRetryMs = 30000, idleMs = 45000 }) {
    Object.assign(this, { url, headers, onEvent, onUnauthorized, onError, fetchImpl, retryMs, maxRetryMs, idleMs });
    this.running = false;
    this.generation = 0;
    this.failures = 0;
  }

  start() {
    if (this.running) return;
    this.running = true;
    void this.connect();
  }

  restart() {
    this.stop();
    this.start();
  }

  stop() {
    this.running = false;
    this.generation += 1;
    clearTimeout(this.retryTimer);
    clearTimeout(this.idleTimer);
    this.controller?.abort();
  }

  async connect() {
    if (!this.running) return;
    const generation = ++this.generation;
    const controller = new AbortController();
    this.controller = controller;
    const activity = () => {
      if (generation !== this.generation || !this.running) return;
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => controller.abort(), this.idleMs);
    };
    activity();
    try {
      const response = await this.fetchImpl(this.url(), {
        cache: "no-store", headers: { Accept: "text/event-stream", ...this.headers() }, signal: controller.signal
      });
      if (generation !== this.generation) { await response.body?.cancel(); return; }
      if (response.status === 401) { await response.body?.cancel(); this.stop(); this.onUnauthorized(); return; }
      if (!response.ok || !response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body) {
        await response.body?.cancel();
        throw new Error(`Update connection failed (${response.status})`);
      }
      await readEventStream(response.body, (event, data) => {
        if (generation !== this.generation) return;
        if (event === "auth.required") { this.stop(); this.onUnauthorized(); return; }
        if (event === "ready") this.failures = 0;
        this.onEvent(event, data);
      }, activity);
      throw new Error("Update connection closed");
    } catch (error) {
      if (generation !== this.generation || !this.running) return;
      this.onError(error);
      const delay = Math.min(this.maxRetryMs, this.retryMs * 2 ** Math.min(this.failures++, 6));
      this.retryTimer = setTimeout(() => void this.connect(), delay);
    } finally {
      if (generation === this.generation) {
        clearTimeout(this.idleTimer);
        controller.abort();
      }
    }
  }
}
