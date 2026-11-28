import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

const source = await fs.readFile(new URL("../public/app.js", import.meta.url), "utf8");
const format = source.slice(source.indexOf("function formatDuration("), source.indexOf("\nfunction renderApprovalActions("));
const helpers = source.slice(source.indexOf("function messageMetaTop("), source.indexOf("\nfunction normalizedMessageContent("));

test("live timer survives reload, uses the turn start across steering, and changes threads", () => {
  const node = {};
  const state = { threadStatus: { thinking: true, startedAtMs: 1000 } };
  const timer = vm.runInNewContext(`${format}\n${helpers}\nupdateTurnElapsed`, {
    state, els: { messageList: { querySelector: () => node } },
    Date: { now: () => 66000 }, t: (key, values) => `${key}:${values.duration}`
  });
  timer();
  assert.equal(node.textContent, "turnElapsed:1m5s");
  state.threadStatus = { thinking: true, startedAtMs: 60000 };
  timer();
  assert.equal(node.textContent, "turnElapsed:6s");
  state.threadStatus = { thinking: true, startedAtMs: null };
  timer();
  assert.equal(node.textContent, "");
});

test("finished durations stay fixed and legacy estimates are marked", () => {
  const meta = vm.runInNewContext(`${format}\n${helpers}\nmessageMetaTop`, {
    t: (key, values) => values ? `${key}:${values.duration}` : key
  });
  assert.equal(meta({ role: "assistant", durationMs: 0 }), "turnDuration:0s");
  assert.equal(meta({ role: "assistant", durationMs: 15000, turnStatus: "interrupted" }), "turnInterrupted · turnDuration:15s");
  assert.equal(meta({ role: "assistant", timestamp: "2026-11-16T00:00:10Z" }, { timestamp: "2026-11-16T00:00:00Z" }), "turnDuration:estimatedDuration:10s");
});

test("completed and interrupted turns have a permanent summary independent of assistant messages", () => {
  const render = vm.runInNewContext(`${format}\n${helpers}\nrenderTurnSummary`, {
    escapeHtml: (value) => value,
    t: (key, values) => values ? `${key}:${values.duration}` : key
  });
  assert.match(render({ status: "completed", durationMs: 83000, sourceOffset: 42 }), /turnCompleted.*turnDuration:1m23s/);
  assert.match(render({ status: "interrupted", durationMs: 12000 }), /turnInterrupted.*turnDuration:12s/);
  assert.match(render({ status: "completed", durationMs: null }), /turnTimingUnavailable/);
});

test("historical turn summaries merge without duplicates or overwriting other turns", async () => {
  const { mergeTurnHistory } = await import("../public/turn-timing.js");
  const previous = [{ sourceOffset: 1, durationMs: 1000 }, { sourceOffset: 2, durationMs: null }];
  const incoming = [{ sourceOffset: 2, durationMs: 2000 }, { sourceOffset: 3, durationMs: 3000 }];
  assert.deepEqual(mergeTurnHistory(previous, incoming).map((turn) => turn.durationMs), [1000, 2000, 3000]);
});

test("a finished child conversation renders its summary even without assistant messages", () => {
  const renderer = source.slice(source.indexOf("function renderMessages("), source.indexOf("\nfunction usageLine("));
  const els = { threadTitle: {}, threadMeta: {}, messageList: {} };
  const state = { selectedId: "child", threads: [], selectedThread: { title: "Child" }, expandedNotices: {} };
  const render = vm.runInNewContext(`${format}\n${helpers}\n${renderer}\nrenderMessages`, {
    state, els, DRAFT_THREAD_ID: "draft", escapeHtml: (value) => value,
    t: (key, values) => values ? `${key}:${values.duration}` : key,
    renderContextUsage() {}, syncUserInputDialog() {}, renderSubagents() {}, updateScrollToBottomButton() {},
    mergePendingMessages: (data) => data.messages, isVisibleMessage: () => true
  });
  // No live timer node exists for a completed turn.
  els.messageList.querySelector = () => null;
  render({ messages: [], status: { thinking: false }, turns: [{ status: "completed", durationMs: 83000, sourceOffset: 42 }] });
  assert.match(els.messageList.innerHTML, /turn-summary.*turnCompleted.*turnDuration:1m23s/);
  assert.doesNotMatch(els.messageList.innerHTML, /empty-state|thinking-message/);
});
