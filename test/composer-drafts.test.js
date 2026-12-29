import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const selection = source.slice(source.indexOf("function selectComposerThread("), source.indexOf("\nfunction t("));
const home = source.slice(source.indexOf("function applyHomeContext("), source.indexOf("\nasync function loadThreads("));

function fixture() {
  const state = { selectedId: "a", composerDrafts: new Map(), codexHomeVersion: 1 };
  const els = { composerInput: { value: "" }, messageList: {} };
  const noop = () => {};
  const context = {
    syncUserInputDialog() {},
    userInputDialog: { reset() {} },
    state, els, filePicker: { close: noop }, closePluginMentionMenu: noop, closeSkillMentionMenu: noop,
    autoResizeComposerInput: noop, clearDraftThread: noop, renderSubagents: noop,
    initProjectPreference: noop, hasActiveDraft: () => false,
    closeContextPanel: noop, renderContextUsage: noop,
    clearSelectedPlugins: noop, clearSelectedSkills: noop, t: (key) => key, escapeHtml: (value) => value
  };
  return { state, input: els.composerInput, ...vm.runInNewContext(`${selection}\n${home}\n({ selectComposerThread, applyHomeContext })`, context) };
}

test("conversation text drafts remain independent, including whitespace and empty edits", () => {
  const ui = fixture();
  ui.input.value = "  draft A\n";
  ui.selectComposerThread("b");
  assert.equal(ui.input.value, "");
  ui.input.value = "draft B";
  ui.selectComposerThread("a");
  assert.equal(ui.input.value, "  draft A\n");
  ui.selectComposerThread("a");
  assert.equal(ui.input.value, "  draft A\n");
  ui.input.value = "";
  ui.selectComposerThread("b");
  assert.equal(ui.input.value, "draft B");
  ui.selectComposerThread("a");
  assert.equal(ui.input.value, "");
});

test("new conversation and read-only child navigation preserve the parent's draft", () => {
  const ui = fixture();
  ui.input.value = "parent draft";
  ui.selectComposerThread("new");
  assert.equal(ui.input.value, "");
  ui.input.value = "new conversation draft";
  ui.selectComposerThread("a");
  ui.selectComposerThread("child");
  assert.equal(ui.input.value, "");
  ui.selectComposerThread("a");
  assert.equal(ui.input.value, "parent draft");
  ui.selectComposerThread("new");
  assert.equal(ui.input.value, "new conversation draft");
});

test("partial thread creation moves unsent text to the created conversation", () => {
  const ui = fixture();
  ui.input.value = "retry this prompt";
  ui.selectComposerThread("created", { moveDraft: true });
  assert.equal(ui.input.value, "retry this prompt");
  assert.equal(ui.state.composerDrafts.has("a"), false);
  ui.selectComposerThread("other");
  ui.selectComposerThread("created");
  assert.equal(ui.input.value, "retry this prompt");
});

test("home changes clear both stored drafts and the current input", () => {
  const ui = fixture();
  ui.input.value = "account A draft";
  ui.selectComposerThread("b");
  ui.input.value = "account A current input";
  assert.equal(ui.applyHomeContext({ codexHomeVersion: 1 }), false);
  assert.equal(ui.input.value, "account A current input");
  assert.equal(ui.applyHomeContext({ codexHomeVersion: 2 }), true);
  assert.equal(ui.input.value, "");
  assert.equal(ui.state.composerDrafts.size, 0);
  ui.selectComposerThread("a");
  assert.equal(ui.input.value, "");
});


test("rich draft snapshots preserve reference positions and exact skill paths", () => {
  const ui = fixture();
  let mentions = [{ type: "skill", name: "sample", path: "/fixture/sample/SKILL.md", label: "$sample", start: 3, end: 10 }];
  ui.input.value = "用它 $sample";
  ui.input.snapshot = () => ({ text: ui.input.value, mentions: structuredClone(mentions) });
  ui.input.restore = (draft) => { ui.input.value = draft.text; mentions = structuredClone(draft.mentions); };
  const saved = ui.input.snapshot();
  ui.selectComposerThread("b");
  mentions = [];
  ui.input.value = "other thread";
  ui.selectComposerThread("a");
  assert.deepEqual(ui.input.snapshot(), saved);
  ui.selectComposerThread("created", { moveDraft: true });
  assert.deepEqual(ui.input.snapshot(), saved);
  assert.equal(ui.state.composerDrafts.has("a"), false);
});


test("existing inline references never reopen completion while typing after them", () => {
  const matches = source.slice(source.indexOf("function pluginMentionMatch("), source.indexOf("\nfunction filteredPlugins("));
  const input = { value: "$sample @Demo more text", selectionStart: 23, getMentions: () => [{ start: 0, end: 7 }, { start: 8, end: 13 }] };
  const api = vm.runInNewContext(`${matches}\n({ pluginMentionMatch, skillMentionMatch })`, { els: { composerInput: input } });
  assert.equal(api.pluginMentionMatch(), null);
  assert.equal(api.skillMentionMatch(), null);
  input.value += " $new";
  input.selectionStart = input.value.length;
  assert.equal(api.skillMentionMatch().query, "new");
  input.value += " @other";
  input.selectionStart = input.value.length;
  assert.equal(api.pluginMentionMatch().query, "other");
});

test("queued repetitions stay visible until each appears in a new rollout record", () => {
  const functions = source.slice(source.indexOf("function normalizedMessageContent("), source.indexOf("\nfunction renderCurrentMessages("));
  const meta = source.slice(source.indexOf("function messageMetaTop("), source.indexOf("\nfunction renderTurnSummary("));
  const state = { pendingMessages: ["one", "two"].map((id) => ({ id, threadId: "a", kind: "pending", role: "user",
    queuedSubmissionId: id, content: "continue", minOffset: 100 })) };
  const { merge, label } = vm.runInNewContext(`${functions}\n${meta}\n({ merge: mergePendingMessages, label: messageMetaTop })`, { state, t: (key) => key });
  const messages = [40, 120, 140].map((sourceOffset) => ({ role: "user", content: "continue", sourceOffset }));
  for (let count = 1; count <= messages.length; count++) {
    const merged = merge({ thread: { id: "a" }, messages: messages.slice(0, count) });
    assert.equal(merged.filter((item) => label(item) === "queuedForOwner").length, 3 - count);
  }
});

test("only an explicit queue offer and confirmation allow resubmitting running input", async () => {
  const send = source.slice(source.indexOf("async function postJson("), source.indexOf("\nfunction recoverCreatedDraft("));
  const state = { selectedId: "a", codexHomeVersion: 1 };
  const requests = [];
  let confirmed = false;
  let offers = 0;
  let status = 409;
  const post = vm.runInNewContext(`${send}\npostThreadInput`, {
    state, t: (key) => key, authHeaders: () => ({}), handleUnauthorized() {},
    window: { confirm: () => { offers++; return confirmed; } },
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      return body.allowQueue ? Response.json({ queuedSubmissionId: "entry" }) : Response.json({ canQueue: true }, { status });
    }
  });
  const body = { threadId: "a", steer: true, message: "Supplement" };
  await assert.rejects(post("/api/send", body), /queueCancelled/);
  assert.deepEqual(requests, [body]);
  confirmed = true;
  assert.equal((await post("/api/send", body)).queuedSubmissionId, "entry");
  assert.deepEqual(requests, [body, body, { ...body, allowQueue: true }]);
  status = 502;
  await assert.rejects(post("/api/send", body), { status: 502 });
  status = 409;
  state.selectedId = "b";
  await assert.rejects(post("/api/send", body), { status: 409 });
  assert.equal(offers, 2);
  assert.equal(requests.length, 5);
});

test("image-only drafts stay with their conversation and home changes invalidate a pending decode", () => {
  const ui = fixture();
  ui.state.imageAttachments = [{ id: "image" }];
  ui.state.imageLoading = {};
  ui.selectComposerThread("b");
  assert.equal(ui.state.imageAttachments.length, 0);
  assert.equal(ui.state.imageLoading, null);
  ui.selectComposerThread("a");
  assert.equal(ui.state.imageAttachments[0].id, "image");
  ui.state.imageLoading = {};
  ui.applyHomeContext({ codexHomeVersion: 2 });
  assert.equal(ui.state.imageLoading, null);
  assert.equal(ui.state.imageAttachments.length, 0);
  assert.equal(ui.state.composerDrafts.size, 0);
});

test("only $ suggests skills, and the filter finds names, sources and descriptions beyond the first 12", () => {
  const matches = source.slice(source.indexOf("function skillMentionMatch("), source.indexOf("\nfunction closePluginMentionMenu("));
  const input = { value: "", selectionStart: 100 };
  const skills = Array.from({ length: 20 }, (_, i) => ({ name: "skill" + i, displayName: "Label " + i, source: "pkg" + i, description: "作用" + i }));
  const state = { skills, skillQuery: "" };
  const api = vm.runInNewContext(`${matches}\n({ skillMentionMatch, filteredSkills })`, { els: { composerInput: input }, state });
  for (const text of ["/", "/compact", "/dir/file", "inline$pkg", "a $test/path"]) {
    input.value = text;
    assert.equal(api.skillMentionMatch(), null);
  }
  input.value = "run $skill19";
  assert.equal(api.skillMentionMatch().query, "skill19");
  assert.equal(api.filteredSkills().length, 20);
  for (const query of ["Skill19", "label 19", "pkg19", "作用19"]) {
    state.skillQuery = query;
    assert.equal(api.filteredSkills()[0], skills[19]);
  }
});

test("slash menu only suggests compact at the start and sends a separate request for idle conversations", async () => {
  const compact = source.slice(source.indexOf("function updateCommandMenu("), source.indexOf("\nfunction renderModelControls("));
  const state = { selectedId: "thread", codexHomeVersion: 1, config: { allowWrite: true }, imageAttachments: [], composerDrafts: new Map(), threadStatus: null, composerBusy: false };
  const els = { commandMenu: {}, composerInput: {}, sendStatus: {} };
  let fail = false;
  const requests = [];
  const api = vm.runInNewContext(`${compact}\n({ updateCommandMenu, compactConversation })`, {
    state, els, DRAFT_THREAD_ID: "draft", isSubagentView: () => false, t: (key) => key, renderComposerMode() {},
    refreshSoon() {}, shouldRefocusComposer: () => false,
    postJson: async (url, body) => { requests.push([url, body.threadId]); if (fail) throw Object.assign(new Error("offline"), { desktopOnly: fail === "desktop" }); }
  });
  for (const value of ["/", "/co", "/compact", "a /co", "/path", "/compact/test", "$skill", ""]) {
    els.composerInput.value = value;
    api.updateCommandMenu();
    assert.equal(els.commandMenu.hidden, !["/", "/co", "/compact"].includes(value));
  }
  els.composerInput.value = "/compact";
  for (const options of [{ selectedId: "draft" }, { threadStatus: { thinking: true } }, { imageAttachments: [{}] }, { config: { allowWrite: false } }, { composerBusy: true }]) {
    const previous = { ...state };
    Object.assign(state, options);
    await api.compactConversation();
    Object.assign(state, previous);
    assert.equal(requests.length, 0);
    assert.equal(els.composerInput.value, "/compact");
  }
  fail = true;
  await api.compactConversation();
  assert.equal(els.composerInput.value, "/compact");
  assert.equal(els.sendStatus.textContent, "compactFailed");
  fail = "desktop";
  await api.compactConversation();
  assert.equal(els.sendStatus.textContent, "compactDesktopOnly");
  assert.equal(els.composerInput.value, "/compact");
  fail = false;
  await api.compactConversation();
  assert.deepEqual(requests, Array(3).fill(["/api/compact", "thread"]));
  assert.equal(els.composerInput.value, "");
  assert.equal(els.sendStatus.textContent, "compactStarted");
});

test("Photos and Files use separate pickers and reject unsupported files explicitly", async () => {
  const functions = source.slice(source.indexOf("function mimeTypeForFile("), source.indexOf("\nfunction renderImageAttachments("));
  const els = { imageInput: {}, imageFileInput: { removeAttribute(name) { delete this[name]; }, accept: "image/*" } };
  const api = vm.runInNewContext(`${functions}\n({ configureImageInput, mimeTypeForFile, fileToImageAttachment })`, {
    els, IMAGE_INPUT_ACCEPT: "image/*", t: (key) => key
  });
  api.configureImageInput();
  assert.equal(els.imageInput.accept, "image/*");
  assert.equal(els.imageFileInput.accept, undefined);
  assert.equal(api.mimeTypeForFile({ type: "application/octet-stream", name: "photo.PNG" }), "image/png");
  await assert.rejects(api.fileToImageAttachment({ name: "note.txt", type: "text/plain" }), /imageUnsupported/);
});

test("a late image conversion cannot attach to a different draft", async () => {
  const add = source.slice(source.indexOf("async function addImageFiles("), source.indexOf("\nfunction visibleThreads("));
  const state = { selectedId: "one", imageAttachments: [] };
  const els = { composerInput: {}, sendStatus: {} };
  let resolve;
  const addImageFiles = vm.runInNewContext(`${add}\naddImageFiles`, {
    state, els, DRAFT_THREAD_ID: "draft", isSubagentView: () => false, MAX_IMAGE_ATTACHMENTS: 4, t: (key) => key,
    fileToImageAttachment: () => new Promise((done) => { resolve = done; }), renderComposerMode() {}, renderImageAttachments() {}
  });
  const pending = addImageFiles([{}]);
  assert.ok(state.imageLoading);
  state.selectedId = "two";
  state.imageLoading = null;
  els.sendStatus.textContent = "fresh draft";
  resolve({ id: "image" });
  await pending;
  assert.equal(state.imageAttachments.length, 0);
  assert.equal(els.sendStatus.textContent, "fresh draft");
});

test("approval actions respect available decisions and desktop-only requests", () => {
  const actions = source.slice(source.indexOf("function renderApprovalActions("), source.indexOf("\nfunction isImportantNotice("));
  const state = { selectedId: "thread", config: { allowWrite: true }, approvalSubmissions: {} };
  const render = vm.runInNewContext(`${actions}\nrenderApprovalActions`, {
    state, isSubagentView: () => false, t: (key) => key, escapeHtml: String
  });
  const message = { role: "interaction", canApprove: true, requestId: "0", turnId: "active", availableDecisions: ["accept", "cancel"], hasAdditionalDecisions: true };
  const html = render(message);
  assert.match(html, /data-turn-id="active"/);
  assert.match(html, /data-decision="accept"/);
  assert.match(html, /data-decision="cancel"/);
  assert.match(html, /approvalMore/);
  assert.doesNotMatch(html, /acceptForSession|decline/);
  for (const options of [{ desktopOnly: true }, { availableDecisions: [] }]) {
    assert.match(render({ ...message, ...options }), /approvalDesktop/);
    assert.doesNotMatch(render({ ...message, ...options }), /button/);
  }
  state.config.allowWrite = false;
  assert.equal(render(message), "");
});
