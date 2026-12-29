#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { createReadStream, existsSync, promises as fs } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import qrcode from "qrcode-terminal";
import { readDesktopIpcVersions, desktopRequestEnvelope, desktopStartTurnParams, desktopThreadAvailableBroadcast, desktopSteerTurnParams } from "./lib/desktop-ipc-protocol.js";
import { userInputRequest, validateUserInputAnswers, userInputReplyText, answeredUserInputIds, userInputResolved, userInputAnswered, desktopUserInputState, desktopPendingAsyncInputIds, desktopAsyncInputReplyMode } from "./lib/user-input-requests.js";
import { desktopUserInput } from "./lib/desktop-user-input.js";
import { readAccountThreadIds, readInstalledPlugins, visibleOwnerIds } from "./lib/native-catalog.js";
import { readNativeSkills, assertAvailableSkillReferences } from "./lib/native-skills.js";
import { approvalChoices, approvalResult } from "./lib/approval-decisions.js";
import { verifiedSharedSocket, compactSharedThread, interruptSharedTurn, pendingSharedRequests, respondSharedRequest, readSharedThreadSettings, startSharedQueuedTurn, steerSharedTurn } from "./lib/shared-app-server.js";
import { deliverThreadInput } from "./lib/thread-delivery.js";
import { AppServerThreadClient } from "./lib/app-server-thread.js";
import { readModelCatalog, readRolloutModelSettings, mergeModelSettings, validateModelSettings } from "./lib/model-settings.js";
import { findSkillFiles, projectSkillRoots } from "./lib/skill-discovery.js";
import { projectCatalog, withThreadProjects, threadPage } from "./lib/thread-projects.js";
import { fileBrowserRoots, listProjectDirectory } from "./lib/project-files.js";
import { ThreadStatusReader } from "./lib/thread-status.js";
import { applyTurnTiming, mergeRolloutMessages } from "./lib/rollout-messages.js";
import { stripInjectedUserContext } from "./lib/user-message-content.js";
import { readRolloutHistoryWindow, rolloutHistoryFiles } from "./lib/rollout-history.js";
import { subagentInfo, sidebarThreadPage, childThreads, SessionMetadataReader } from "./lib/subagent-threads.js";
import { UpdateNotifier } from "./lib/update-notifier.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseCliArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const [flag, inlineValue] = arg.split("=", 2);
    const nextValue = () => inlineValue ?? argv[++index];
    if (flag === "--write") {
      console.error("Ignoring deprecated --write; write mode is enabled by default. Use --readonly to disable writes.");
      continue;
    }
    if (flag === "--dev-any-code") {
      console.error("Unsupported option: --dev-any-code. This internal test flag is not valid for Codex LAN Companion.");
      options.help = true;
      options.invalid = true;
      continue;
    }
    if (flag === "--help" || flag === "-h") options.help = true;
    else if (flag === "--host") options.host = nextValue();
    else if (flag === "--port") options.port = nextValue();
    else if (flag === "--token") options.token = nextValue();
    else if (flag === "--password") options.password = nextValue();
    else if (flag === "--codex-home") options.codexHome = nextValue();
    else if (flag === "--ipc-socket") options.ipcSocket = nextValue();
    else if (flag === "--readonly") options.readonly = true;
    else if (flag === "--no-auth") options.noAuth = true;
    else if (arg) {
      console.error(`Unknown option: ${arg}`);
      options.help = true;
      options.invalid = true;
    }
  }
  return options;
}

function printHelp() {
  console.log(`Codex LAN Companion

Usage:
  codex-lan-companion [options]

Options:
  --host <host>          Bind host. Default: 0.0.0.0
  --port <port>          Bind port. Default: 8787
  --password <password>  Friendly access code. Default: generated 6-digit code per launch
  --token <token>        Alias for --password
  --readonly             Disable sending messages to Codex Desktop
  --no-auth              Disable access-code guard
  --codex-home <path>    Codex data directory. Default: ~/.codex
  --ipc-socket <path>    Codex Desktop IPC socket override
  -h, --help             Show this help

Examples:
  codex-lan-companion
  codex-lan-companion --readonly
  codex-lan-companion --port 8790 --password home-only
`);
}

const cli = parseCliArgs(process.argv.slice(2));
if (cli.help) {
  printHelp();
  process.exit(cli.invalid ? 1 : 0);
}

function timestamp() {
  return new Date().toISOString();
}

function logInfo(message = "") {
  if (!message) console.log("");
  else console.log(`[${timestamp()}] ${message}`);
}

function logError(message = "") {
  if (!message) console.error("");
  else console.error(`[${timestamp()}] ${message}`);
}

function logFatalError(label, error) {
  const message = error?.stack || error?.message || String(error);
  logError(`[fatal] ${label}`);
  console.error(message);
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours || parts.length) parts.push(`${hours}h`);
  if (minutes || parts.length) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}

const PROCESS_STARTED_AT_MS = Date.now();
const PROCESS_STARTED_AT_ISO = new Date(PROCESS_STARTED_AT_MS).toISOString();
const SYSTEM_BOOT_AT_MS = PROCESS_STARTED_AT_MS - Math.round(os.uptime() * 1000);
const SYSTEM_BOOT_AT_ISO = new Date(SYSTEM_BOOT_AT_MS).toISOString();
const START_SOURCE = process.env.XPC_SERVICE_NAME ? `launchd:${process.env.XPC_SERVICE_NAME}` : "terminal";
const IS_INTERACTIVE_TTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const SLOW_REQUEST_MS = 1000;
const SLOW_POLL_REQUEST_MS = 5000;
const SLOW_SQL_MS = 750;
const ACCOUNT_CACHE_MS = 60 * 1000;
const ACCOUNT_STALE_CACHE_MS = 5 * 60 * 1000;
const THREADS_CACHE_MS = 8000;
const THREADS_STALE_CACHE_MS = 60 * 1000;
const THREAD_ACCOUNT_CACHE_MS = 5 * 60 * 1000;
const SESSION_ROLLOUT_PATH_CACHE_MS = 5000;
const AUTH_WARN_LOG_INTERVAL_MS = 5 * 60 * 1000;
const authWarnLogState = new Map();
let threadsCache = null;
let sessionRolloutPathCache = null;
let accountInfoInFlight = null;
let threadsInFlight = null;
let threadsCacheGeneration = 0;
let accountCacheGeneration = 0;
let rolloutPathCacheGeneration = 0;

function normalizeLogPath(pathname) {
  return String(pathname || "/").replace(/\/api\/threads\/[0-9a-fA-F-]{20,}\/messages$/, "/api/threads/:id/messages");
}

function shouldLogHttpEvent({ method, pathname, statusCode, level }) {
  if (level !== "warn" || statusCode !== 401) return true;
  const key = `${method} ${normalizeLogPath(pathname)} ${statusCode}`;
  const now = Date.now();
  const state = authWarnLogState.get(key);
  if (!state || now - state.lastLoggedAt >= AUTH_WARN_LOG_INTERVAL_MS) {
    const suppressed = state?.suppressed || 0;
    authWarnLogState.set(key, { lastLoggedAt: now, suppressed: 0 });
    return { suppressed };
  }
  state.suppressed += 1;
  return false;
}

function slowRequestThresholdMs(method, pathname) {
  const normalized = normalizeLogPath(pathname);
  if (method === "GET" && (normalized === "/api/threads" || normalized === "/api/threads/:id/messages" || normalized === "/api/account")) {
    return SLOW_POLL_REQUEST_MS;
  }
  return SLOW_REQUEST_MS;
}

function summarizeSql(sql) {
  return String(sql || "").replace(/\s+/g, " ").trim().slice(0, 180);
}

function clearThreadsCache() {
  threadsCacheGeneration += 1;
  threadsCache = null;
  threadsInFlight = null;
}

process.on("uncaughtException", (error) => {
  logFatalError("Uncaught exception", error);
  process.exit(1);
});

process.on("unhandledRejection", (error) => {
  logFatalError("Unhandled promise rejection", error);
  process.exit(1);
});

const INITIAL_CODEX_HOME = cli.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const CODEX_HOME_FIXED = Boolean(cli.codexHome || process.env.CODEX_LAN_FIXED_CODEX_HOME === "1");
const HOST = cli.host || process.env.HOST || "0.0.0.0";
const PORT = Number(cli.port || process.env.PORT || 8787);
let AUTH_REQUIRED = !cli.noAuth && process.env.CODEX_LAN_NO_AUTH !== "1";
const ACCESS_TOKEN = cli.password || cli.token || process.env.CODEX_LAN_PASSWORD || process.env.CODEX_LAN_TOKEN || String(randomInt(100000, 1000000));
const ALLOW_WRITE = !cli.readonly && process.env.CODEX_LAN_READONLY !== "1";
const LEGACY_CODEX_IPC_SOCKET =
  process.platform === "win32"
    ? String.raw`\\.\pipe\codex-ipc`
    : path.join(os.tmpdir(), "codex-ipc", typeof process.getuid === "function" ? `ipc-${process.getuid()}.sock` : "ipc.sock");
const CODEX_HOME_IPC_SOCKET = process.platform === "win32" ? LEGACY_CODEX_IPC_SOCKET : path.join(INITIAL_CODEX_HOME, "ipc", "ipc.sock");
const CODEX_IPC_SOCKET = cli.ipcSocket || process.env.CODEX_IPC_SOCKET || (existsSync(CODEX_HOME_IPC_SOCKET) ? CODEX_HOME_IPC_SOCKET : LEGACY_CODEX_IPC_SOCKET);
const CODEX_CLI_CANDIDATES = [
  "/Applications/Codex.app/Contents/Resources/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
];
const CODEX_CLI = process.env.CODEX_CLI || CODEX_CLI_CANDIDATES.find((candidate) => existsSync(candidate)) || "codex";
const PUBLIC_DIR = path.join(__dirname, "public");
const GENERATED_IMAGES_DIR = path.join(os.homedir(), ".codex", "generated_images");
const MAX_SEND_IMAGES = 4;
const MAX_SEND_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_SEND_BODY_BYTES = 32 * 1024 * 1024;
const MAX_LOCAL_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MESSAGE_LIMIT = 40;
const MAX_MESSAGE_LIMIT = 1000;
const TAIL_ROLLOUT_MIN_BYTES = 512 * 1024;
const TAIL_ROLLOUT_MAX_BYTES = 4 * 1024 * 1024;
const MIN_SEND_IMAGE_BYTES = 512;
const MIN_SEND_IMAGE_EDGE = 16;
const MAX_SEND_IMAGE_EDGE = 4096;
const MAX_SEND_IMAGE_PIXELS = 12_000_000;
const SUPPORTED_SEND_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ACTIVE_TURN_STALE_MS = 10 * 60 * 1000;
const ACTIVE_STATUS_CACHE_MS = 5000;
const threadStatusReader = new ThreadStatusReader({ staleMs: ACTIVE_TURN_STALE_MS });
const sessionMetadataReader = new SessionMetadataReader();
const IPC_VERSION_BY_METHOD = {
  "thread-follower-start-turn": 1,
  "thread-follower-interrupt-turn": 1,
  "thread-follower-steer-turn": 1,
  "thread-follower-submit-user-input": 1,
  "thread-follower-command-approval-decision": 1,
  "thread-follower-file-approval-decision": 1,
  "thread-follower-permissions-request-approval-response": 1
};
const CODEX_APP_ARCHIVE_CANDIDATES = [
  ...(path.isAbsolute(CODEX_CLI) ? [path.join(path.dirname(CODEX_CLI), "app.asar")] : []),
  "/Applications/ChatGPT.app/Contents/Resources/app.asar",
  "/Applications/Codex.app/Contents/Resources/app.asar"
];

const jsonHeaders = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};

const messageCache = new Map();
const userInputSubmissions = new Set();
const userInputInFlight = new Set();
const recentNotices = [];
let codexIpcClient = null;
const appServerClients = new Map();
const threadSendsInFlight = new Set();
const appServerThreadIds = new Set();
let accountCache = null;
let threadAccountCache = null;
let threadAccountRefreshInFlight = null;
const sqliteQueues = new Map();
let codexHomeState = {
  home: path.resolve(INITIAL_CODEX_HOME),
  version: 1,
  source: "startup",
  fixed: CODEX_HOME_FIXED,
  signature: "",
  checkedAt: 0,
  candidateCheckedAt: 0,
  changedAt: new Date().toISOString()
};

const updateNotifier = new UpdateNotifier({
  getContext: async () => {
    keepIpcWarm();
    return refreshCodexHomeContext({ force: true, source: "events" });
  },
  readAccount: async () => {
    // A read started before the invalidation may already have read old files.
    if (accountInfoInFlight) await accountInfoInFlight.catch(() => {});
    return getAccountInfo({ force: true, allowStale: false });
  },
  invalidate: ({ threads, rollouts }) => {
    if (threads) clearThreadsCache();
    if (rollouts) { rolloutPathCacheGeneration += 1; sessionRolloutPathCache = null; }
  },
  onError: (error) => logError(`[events] ${error?.message || error}`)
});

function trackThreadUpdates(thread, parentId = null) {
  if (!thread?.rolloutPath) return;
  let file;
  try { file = resolveRolloutPath(thread.rolloutPath); } catch { return; }
  const ids = [thread.id, parentId || subagentInfo(thread).parentId].filter(Boolean);
  updateNotifier.track(file, ids);
  const lifecycle = threadStatusReader.cache.get(file);
  if (thread.status?.running && lifecycle) {
    const lastActivity = Math.max(lifecycle.lastEntryAtMs || 0, lifecycle.mtimeMs || 0);
    updateNotifier.setDeadlines(`list:${thread.id}`, [lastActivity + ACTIVE_TURN_STALE_MS + 1], ids);
  } else updateNotifier.setDeadlines(`list:${thread.id}`, []);
}

function trackMessageUpdates(data) {
  trackThreadUpdates(data.thread);
  for (const child of data.thread?.subagents || []) trackThreadUpdates(child, data.thread.id);
  const status = data.status;
  const times = status?.thinking ? [
    status.startedAtMs ? status.startedAtMs + 45001 : NaN,
    Math.max(status.startedAtMs || 0, data.mtimeMs || 0) + ACTIVE_TURN_STALE_MS + 1
  ] : [];
  updateNotifier.setDeadlines(`messages:${data.thread.id}`, times, [data.thread.id]);
}

function rawDebugEventsLimit(value = 80) {
  const limit = Number(value);
  if (!Number.isFinite(limit)) return 80;
  return Math.max(1, Math.min(300, Math.floor(limit)));
}

function sendJson(res, status, body) {
  res.writeHead(status, jsonHeaders);
  res.end(JSON.stringify(body));
}

function sendText(res, status, text) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
}

function requestToken(req, url) {
  const header = req.headers["x-access-token"] || req.headers.authorization;
  if (Array.isArray(header)) return header[0] || "";
  if (typeof header === "string" && header.toLowerCase().startsWith("bearer ")) return header.slice(7);
  if (typeof header === "string") return header;
  return url.searchParams.get("token") || "";
}

function isAuthorized(req, url) {
  if (!AUTH_REQUIRED) return true;
  const token = requestToken(req, url);
  return token === ACCESS_TOKEN;
}

function requireAuthorized(req, res, url) {
  if (isAuthorized(req, url)) return true;
  sendJson(res, 401, { error: "Unauthorized", authRequired: true });
  return false;
}

function loginUrlFor(baseUrl) {
  if (!AUTH_REQUIRED) return baseUrl;
  const url = new URL(baseUrl);
  url.searchParams.set("login", ACCESS_TOKEN);
  return url.toString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSqliteLocked(error) {
  return String(error?.message || error || "").toLowerCase().includes("database is locked");
}

function isSqliteResourceTransient(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return /\b(eagain|emfile|enfile)\b/.test(message);
}

function codexPaths(home = codexHomeState.home) {
  const root = path.resolve(home || INITIAL_CODEX_HOME);
  return {
    home: root,
    stateDb: path.join(root, "state_5.sqlite"),
    logsDb: path.join(root, "logs_2.sqlite"),
    sessionIndex: path.join(root, "session_index.jsonl"),
    sessionsDir: path.join(root, "sessions"),
    archivedSessionsDir: path.join(root, "archived_sessions"),
    authFile: path.join(root, "auth.json")
  };
}

async function findPluginManifests(dir, depth = 0) {
  if (depth > 6) return [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const manifests = [];
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === ".codex-plugin") {
        const manifestPath = path.join(entryPath, "plugin.json");
        if (existsSync(manifestPath)) manifests.push(manifestPath);
      } else {
        manifests.push(...(await findPluginManifests(entryPath, depth + 1)));
      }
    }
  }
  return manifests;
}

function pluginMarketplaceFromManifest(manifestPath, cacheRoot) {
  const relative = path.relative(cacheRoot, manifestPath);
  const [marketplace] = relative.split(path.sep);
  return marketplace && !marketplace.startsWith("..") ? marketplace : "";
}

function compactPluginDescription(value) {
  const firstLine = String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "";
  return firstLine.length > 180 ? `${firstLine.slice(0, 177)}...` : firstLine;
}

function parseSkillMetadata(raw, fallbackName) {
  const text = String(raw || "");
  const frontmatter = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  const meta = {};
  if (frontmatter) {
    for (const line of frontmatter[1].split(/\r?\n/)) {
      const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!match) continue;
      const value = match[2].trim().replace(/^["']|["']$/g, "");
      meta[match[1]] = value;
    }
  }
  const body = frontmatter ? text.slice(frontmatter[0].length) : text;
  const description =
    meta.description ||
    body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("#")) ||
    "";
  return {
    name: String(meta.name || fallbackName || "").trim(),
    description: compactPluginDescription(description)
  };
}

function skillSourceInfo(skillPath, home) {
  const skillsRoot = path.join(home, "skills");
  const pluginCacheRoot = path.join(home, "plugins", "cache");
  const relativeLocal = path.relative(skillsRoot, skillPath);
  if (relativeLocal && !relativeLocal.startsWith("..") && !path.isAbsolute(relativeLocal)) {
    const [scope] = relativeLocal.split(path.sep);
    return {
      key: scope === ".system" ? "system" : "local",
      label: scope === ".system" ? "System" : "Local"
    };
  }
  const relativePlugin = path.relative(pluginCacheRoot, skillPath);
  if (relativePlugin && !relativePlugin.startsWith("..") && !path.isAbsolute(relativePlugin)) {
    const [marketplace, pluginName] = relativePlugin.split(path.sep);
    return {
      key: `plugin:${marketplace}:${pluginName}`,
      label: [marketplace, pluginName].filter(Boolean).join("/")
    };
  }
  const relativeUser = path.relative(path.join(os.homedir(), ".agents", "skills"), skillPath);
  if (relativeUser && !relativeUser.startsWith("..") && !path.isAbsolute(relativeUser)) {
    return { key: "user", label: "User" };
  }
  return { key: "unknown", label: "Unknown" };
}

function mimeTypeForAsset(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return "";
}

async function readPluginIconDataUrl(manifest, manifestPath) {
  const pluginInterface = manifest.interface && typeof manifest.interface === "object" ? manifest.interface : {};
  const iconValue = String(
    manifest.composerIcon ||
      manifest.icon ||
      manifest.logo ||
      pluginInterface.composerIcon ||
      pluginInterface.icon ||
      pluginInterface.logo ||
      ""
  ).trim();
  if (!iconValue || /^https?:\/\//i.test(iconValue) || iconValue.startsWith("data:")) return "";
  const pluginRoot = path.dirname(path.dirname(manifestPath));
  const iconPath = path.resolve(pluginRoot, iconValue);
  if (!iconPath.startsWith(pluginRoot + path.sep)) return "";
  const mimeType = mimeTypeForAsset(iconPath);
  if (!mimeType) return "";
  try {
    const stat = await fs.stat(iconPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 200 * 1024) return "";
    const data = await fs.readFile(iconPath);
    return `data:${mimeType};base64,${data.toString("base64")}`;
  } catch {
    return "";
  }
}

async function getPlugins() {
  const homeState = await refreshCodexHomeContext({ source: "plugins", force: true });
  const installed = await readInstalledPlugins({ cli: CODEX_CLI, home: homeState.home });
  const enabled = installed && new Set(installed.map((plugin) => plugin.uri));
  const cacheRoot = path.join(homeState.home, "plugins", "cache");
  const manifests = enabled?.size === 0 ? [] : await findPluginManifests(cacheRoot);
  const byUri = new Map();
  for (const manifestPath of manifests) {
    try {
      const raw = await fs.readFile(manifestPath, "utf8");
      const manifest = JSON.parse(raw);
      const name = String(manifest.name || "").trim();
      const marketplace = pluginMarketplaceFromManifest(manifestPath, cacheRoot);
      if (!name || !marketplace) continue;
      const pluginInterface = manifest.interface && typeof manifest.interface === "object" ? manifest.interface : {};
      const displayName = String(pluginInterface.displayName || manifest.displayName || manifest.display_name || manifest.title || name).trim();
      const description = compactPluginDescription(
        pluginInterface.shortDescription ||
          pluginInterface.short_description ||
          manifest.shortDescription ||
          manifest.short_description ||
          manifest.description ||
          pluginInterface.longDescription ||
          ""
      );
      const uri = `plugin://${name}@${marketplace}`;
      if (enabled && !enabled.has(uri)) continue;
      const iconDataUrl = await readPluginIconDataUrl(manifest, manifestPath);
      byUri.set(uri, {
        name,
        displayName,
        description,
        marketplace,
        uri,
        iconDataUrl
      });
    } catch {
      // Ignore stale or partially installed plugin cache entries.
    }
  }
  if ((await refreshCodexHomeContext({ force: true })).version !== homeState.version) {
    throw Object.assign(new Error("Codex account changed. Refresh the plugin list."), { status: 409 });
  }
  // Cache files supply icons only. Fall back to manifests for older CLIs
  // that explicitly reject plugin/installed, never on a valid empty result.
  const plugins = (installed === null ? [...byUri.values()] : installed.map((plugin) => ({
    ...plugin, description: compactPluginDescription(plugin.description), iconDataUrl: byUri.get(plugin.uri)?.iconDataUrl || ""
  }))).sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" }));
  return {
    plugins,
    codexHome: homeState.home,
    codexHomeVersion: homeState.version
  };
}

async function getSkills(threadId, projectId = "") {
  const homeState = await refreshCodexHomeContext({ source: "skills", force: true });
  // Resolve the directory from known conversations, never a browser-supplied path.
  const thread = threadId ? (await getThreads()).find((row) => row.id === threadId) : null;
  if (threadId && !thread) {
    const error = new Error("Thread is not available in the current account");
    error.status = 404;
    throw error;
  }
  const project = !threadId && projectId ? await resolveNewThreadProject(projectId) : null;
  const cwd = threadId ? thread.cwd || "" : project?.rootPaths[0] || process.cwd();
  const projectRoots = await projectSkillRoots(cwd);
  let catalog;
  try {
    catalog = await readNativeSkills({ cli: CODEX_CLI, home: homeState.home, cwd });
  } catch (error) {
    const unavailable = new Error(`Cannot load Codex's enabled skill catalog: ${error.message}`);
    unavailable.status = 503;
    throw unavailable;
  }
  const byUri = new Map();
  for (const skill of catalog) {
    try {
      if (!path.isAbsolute(skill.path)) continue;
      const skillFile = await fs.realpath(skill.path);
      const uri = `skill://${encodeURIComponent(skillFile)}`;
      if (byUri.has(uri)) continue;
      const projectSkill = projectRoots.some((root) => skill.path.startsWith(root + path.sep));
      const source = projectSkill
        ? { key: "project", label: path.dirname(path.dirname(projectRoots.find((root) => skill.path.startsWith(root + path.sep)))) }
        : skillSourceInfo(skill.path, homeState.home);
      byUri.set(uri, {
        name: skill.name,
        displayName: skill.interface?.displayName || skill.name,
        description: compactPluginDescription(skill.description || ""),
        source: source.label,
        scope: source.key,
        // Keep the catalog's exact path: resolving symlinks here can break native matching.
        path: skill.path,
        uri
      });
    } catch {
      // A skill removed after discovery is no longer selectable.
    }
  }
  if ((await refreshCodexHomeContext({ force: true })).version !== homeState.version) {
    throw Object.assign(new Error("Codex account changed. Refresh the skill list."), { status: 409 });
  }
  const skills = [...byUri.values()].sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" }));
  return {
    skills,
    cwd,
    codexHome: homeState.home,
    codexHomeVersion: homeState.version
  };
}

function clearHomeScopedCaches() {
  accountCacheGeneration += 1;
  modelCatalogCache = null;
  rolloutPathCacheGeneration += 1;
  sessionRolloutPathCache = null;
  clearThreadsCache();
  accountCache = null;
  accountInfoInFlight = null;
  threadAccountCache = null;
  threadAccountRefreshInFlight = null;
  threadsCache = null;
  threadsInFlight = null;
  messageCache.clear();
  userInputSubmissions.clear();
  userInputInFlight.clear();
  threadStatusReader.clear();
  sessionMetadataReader.clear();
  recentNotices.splice(0, recentNotices.length);
  codexIpcClient?.clearHomeScopedState?.();
  for (const client of appServerClients.values()) void client.close().catch(() => {});
  appServerClients.clear();
  appServerThreadIds.clear();
}

function normalizeCandidateHome(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const expanded = text.startsWith("~/") ? path.join(os.homedir(), text.slice(2)) : text;
  const normalized = path.resolve(expanded);
  const parts = normalized.split(path.sep);
  const codexIndex = parts.lastIndexOf(".codex");
  if (codexIndex >= 0) return parts.slice(0, codexIndex + 1).join(path.sep) || path.sep;
  if (["state_5.sqlite", "session_index.jsonl", "auth.json"].includes(path.basename(normalized))) return path.dirname(normalized);
  return normalized;
}

function isLikelyCodexHome(home) {
  if (!home || !existsSync(home)) return false;
  const paths = codexPaths(home);
  return existsSync(paths.stateDb) || existsSync(paths.sessionIndex) || existsSync(paths.authFile) || existsSync(path.join(paths.home, "sessions"));
}

function applyCodexHomeCandidate(candidate, source = "unknown") {
  if (codexHomeState.fixed) return false;
  const home = normalizeCandidateHome(candidate);
  if (!isLikelyCodexHome(home)) return false;
  if (home === codexHomeState.home) return false;
  codexHomeState = {
    ...codexHomeState,
    home,
    version: codexHomeState.version + 1,
    source,
    signature: "",
    checkedAt: 0,
    changedAt: new Date().toISOString()
  };
  clearHomeScopedCaches();
  logInfo(`Codex home changed: ${home} (${source})`);
  return true;
}

function extractCodexHomeCandidates(value, depth = 0, seen = new Set(), keyHint = "") {
  if (value == null || depth > 8) return [];
  if (typeof value === "string") {
    const hint = String(keyHint || "").toLowerCase();
    const looksLikeHomeKey = /codex[_-]?home|codexhome|data[_-]?dir|data[_-]?directory/.test(hint);
    const looksLikeCodexPath = value.includes(`${path.sep}.codex`) || value.includes("/.codex") || value.includes("\\.codex");
    if (looksLikeHomeKey || looksLikeCodexPath || ["state_5.sqlite", "session_index.jsonl", "auth.json"].some((name) => value.includes(name))) {
      return [normalizeCandidateHome(value)];
    }
    return [];
  }
  if (typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  const candidates = [];
  if (Array.isArray(value)) {
    for (const item of value) candidates.push(...extractCodexHomeCandidates(item, depth + 1, seen, keyHint));
    return candidates;
  }
  for (const [key, child] of Object.entries(value)) {
    candidates.push(...extractCodexHomeCandidates(child, depth + 1, seen, key));
  }
  return candidates;
}

function maybeUpdateCodexHomeFromMessage(message) {
  for (const candidate of extractCodexHomeCandidates(message)) {
    if (applyCodexHomeCandidate(candidate, "desktop-ipc")) return true;
  }
  return false;
}

async function fileSignature(filePath) {
  try {
    const stat = await fs.stat(filePath);
    return `${filePath}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return `${filePath}:missing`;
  }
}

async function fileMtimeMs(filePath) {
  try {
    return (await fs.stat(filePath)).mtimeMs;
  } catch {
    return 0;
  }
}

async function discoverCodexHomeCandidates() {
  const candidates = new Set([
    INITIAL_CODEX_HOME,
    process.env.CODEX_HOME,
    path.join(os.homedir(), ".codex"),
    ...(process.env.CODEX_LAN_CODEX_HOME_CANDIDATES || "").split(path.delimiter)
  ]);
  try {
    for (const entry of await fs.readdir(os.homedir(), { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(".codex")) {
        candidates.add(path.join(os.homedir(), entry.name));
      }
    }
  } catch {
    // Candidate discovery is best-effort; IPC is the preferred signal.
  }
  const appSupport = path.join(os.homedir(), "Library", "Application Support");
  try {
    for (const entry of await fs.readdir(appSupport, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.toLowerCase().includes("codex")) {
        candidates.add(path.join(appSupport, entry.name));
      }
    }
  } catch {
    // Ignore unavailable platform-specific directories.
  }
  return [...candidates].map(normalizeCandidateHome).filter((candidate) => candidate && isLikelyCodexHome(candidate));
}

async function maybeDiscoverNewCodexHome(now) {
  if (codexHomeState.fixed || now - codexHomeState.candidateCheckedAt < 10000) return false;
  codexHomeState = { ...codexHomeState, candidateCheckedAt: now };
  const currentAuthMtime = await fileMtimeMs(codexPaths().authFile);
  let best = null;
  for (const candidate of await discoverCodexHomeCandidates()) {
    if (candidate === codexHomeState.home) continue;
    const authMtime = await fileMtimeMs(codexPaths(candidate).authFile);
    if (authMtime > currentAuthMtime && (!best || authMtime > best.authMtime)) {
      best = { home: candidate, authMtime };
    }
  }
  return best ? applyCodexHomeCandidate(best.home, "poll-discovery") : false;
}

async function codexHomeSignature(home = codexHomeState.home) {
  const paths = codexPaths(home);
  return fileSignature(paths.authFile);
}

async function refreshCodexHomeContext({ force = false, source = "poll" } = {}) {
  maybeUpdateCodexHomeFromMessage(codexIpcClient?.events?.at(-1)?.message);
  const now = Date.now();
  await maybeDiscoverNewCodexHome(now);
  if (!force && now - codexHomeState.checkedAt < 2000) return codexHomeState;
  const signature = await codexHomeSignature();
  if (codexHomeState.signature && signature !== codexHomeState.signature) {
    codexHomeState = {
      ...codexHomeState,
      version: codexHomeState.version + 1,
      source,
      signature,
      checkedAt: now,
      changedAt: new Date().toISOString()
    };
    clearHomeScopedCaches();
  } else {
    codexHomeState = {
      ...codexHomeState,
      signature,
      checkedAt: now
    };
  }
  return codexHomeState;
}

function runSqlJsonAttempt(sql, dbPath = codexPaths().stateDb) {
  return new Promise((resolve, reject) => {
    execFile("sqlite3", ["-json", "-cmd", ".timeout 5000", dbPath, sql], { maxBuffer: 20 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr || error.message));
        return;
      }
      try {
        resolve(stdout.trim() ? JSON.parse(stdout) : []);
      } catch (parseError) {
        reject(parseError);
      }
    });
  });
}

async function runSqlJsonFromDb(dbPath, sql) {
  const work = async () => {
    let lastError;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await runSqlJsonAttempt(sql, dbPath);
      } catch (error) {
        lastError = error;
        if (!isSqliteLocked(error) && !isSqliteResourceTransient(error)) throw error;
        await sleep(150 * (attempt + 1) + (isSqliteResourceTransient(error) ? 100 : 0));
      }
    }
    throw lastError;
  };
  const queueKey = path.resolve(dbPath);
  const queue = sqliteQueues.get(queueKey) || Promise.resolve();
  const next = queue.then(work, work);
  sqliteQueues.set(queueKey, next.catch(() => {}));
  return next;
}

async function runSqlJson(sql) {
  const { stateDb } = codexPaths((await refreshCodexHomeContext()).home);
  return runSqlJsonFromDb(stateDb, sql);
}

async function readJsonBody(req, limit = 128 * 1024) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > limit) {
      const err = new Error("Request body too large");
      err.status = 413;
      throw err;
    }
  }
  try {
    return body ? JSON.parse(body) : {};
  } catch {
    const err = new Error("Invalid JSON body");
    err.status = 400;
    throw err;
  }
}

class DesktopCodexIpcClient {
  constructor() {
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pending = new Map();
    this.ready = null;
    this.clientId = null;
    this.events = [];
    this.desktopConversationRows = new Map();
    this.protocol = { versions: IPC_VERSION_BY_METHOD, detected: false, source: null };
  }

  async ensureReady() {
    if (this.ready) return this.ready;
    this.ready = this.connect().catch((error) => {
      this.close();
      error.desktopIpcUnavailable = true;
      throw error;
    });
    return this.ready;
  }

  async connect() {
    if (process.platform !== "win32" && !existsSync(CODEX_IPC_SOCKET)) {
      throw Object.assign(new Error(`Codex Desktop IPC socket not found: ${CODEX_IPC_SOCKET}`), { desktopIpcUnavailable: true, status: 503 });
    }
    this.buffer = Buffer.alloc(0);
    this.pending.clear();
    this.clientId = null;
    for (const archivePath of CODEX_APP_ARCHIVE_CANDIDATES) {
      try {
        const versions = await readDesktopIpcVersions(archivePath);
        if (!versions) continue;
        this.protocol = { versions, detected: true, source: archivePath };
        break;
      } catch {
        // Use the legacy protocol when an installed bundle cannot be inspected.
      }
    }

    await new Promise((resolve, reject) => {
      const socket = net.createConnection(CODEX_IPC_SOCKET);
      const fail = (error) => {
        socket.destroy();
        if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
          error.desktopIpcUnavailable = true;
          error.status = 503;
        }
        reject(error);
      };
      socket.once("connect", () => {
        socket.off("error", fail);
        resolve();
      });
      socket.once("error", fail);
      this.socket = socket;
    });

    this.socket.on("data", (chunk) => this.handleData(chunk));
    this.socket.on("error", (error) => this.reset(error));
    this.socket.on("close", () => this.reset(new Error("Codex desktop IPC connection closed")));

    const response = await this.request("initialize", { clientType: "webcontrolui" }, { includeVersion: false });
    if (response.resultType !== "success") {
      throw new Error(response.error || "Codex desktop IPC initialize failed");
    }
    this.clientId = response.result?.clientId || null;
    return response;
  }

  reset(error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      if (error) reject(error);
    }
    this.pending.clear();
    this.ready = null;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.clientId = null;
  }

  close() {
    const socket = this.socket;
    if (socket) {
      socket.removeAllListeners();
      try {
        socket.end();
      } catch {
        // Ignore shutdown errors.
      }
      try {
        socket.destroy();
      } catch {
        // Ignore shutdown errors.
      }
    }
    this.reset();
  }

  encode(message) {
    const payload = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    return Buffer.concat([header, payload]);
  }

  handleData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (this.buffer.length < 4 + length) return;
      const payload = this.buffer.subarray(4, 4 + length).toString("utf8");
      this.buffer = this.buffer.subarray(4 + length);
      try {
        this.handleMessage(JSON.parse(payload));
      } catch {
        // Ignore malformed frames from experimental desktop IPC.
      }
    }
  }

  handleMessage(message) {
    if (message.type !== "response" || !message.requestId) {
      this.captureEvent(message);
      return;
    }
    const pending = this.pending.get(message.requestId);
    if (!pending) {
      this.captureEvent(message);
      return;
    }
    this.pending.delete(message.requestId);
    clearTimeout(pending.timer);
    this.captureEvent({
      ...message,
      direction: "incoming-response",
      method: message.method || pending.method,
      params: pending.params
    });
    if (message.resultType === "error") {
      const error = new Error(message.error || `${message.method || pending.method || "IPC request"} failed`);
      error.ipcMessage = message;
      error.ipcMethod = pending.method;
      error.ipcParams = pending.params;
      pending.reject(error);
      return;
    }
    pending.resolve(message);
  }

  captureEvent(message) {
    if (!message || typeof message !== "object") return;
    maybeUpdateCodexHomeFromMessage(message);
    this.rememberDesktopConversation(message);
    this.events.push({
      timestamp: new Date().toISOString(),
      message
    });
    if (this.events.length > 120) this.events.splice(0, this.events.length - 120);
    if (!message.direction) {
      const id = this.conversationIdFromMessage(message);
      if (id) updateNotifier.mark({ threads: true, threadIds: [id] });
    }
  }

  clearHomeScopedState() {
    this.events = [];
    this.desktopConversationRows.clear();
  }

  conversationIdFromMessage(message) {
    return (
      message?.conversationId ||
      message?.conversation_id ||
      message?.threadId ||
      message?.thread_id ||
      message?.params?.conversationId ||
      message?.params?.conversation_id ||
      message?.params?.threadId ||
      message?.params?.thread_id ||
      message?.params?.conversationState?.id ||
      ""
    );
  }

  rememberDesktopConversation(message) {
    const id = this.conversationIdFromMessage(message);
    if (!id) return;
    const timestampMs = Date.now();
    const key = String(id);
    const existing = this.desktopConversationRows.get(key) || {};
    const title = firstString(message?.params?.conversationState?.title, message?.params?.title, message?.title, existing.title);
    this.desktopConversationRows.set(key, {
      id: key,
      title: title || existing.title || "Desktop conversation",
      rolloutPath: null,
      createdAtMs: existing.createdAtMs || timestampMs,
      updatedAtMs: Math.max(existing.updatedAtMs || 0, timestampMs),
      archived: false,
      preview: existing.preview || "",
      cwd: firstString(message?.params?.conversationState?.cwd, message?.params?.cwd, existing.cwd),
      model: existing.model || "",
      threadSource: message?.params?.conversationState?.threadSource ?? message?.params?.conversationState?.source ?? existing.threadSource,
      source: "desktop-ipc"
    });
    if (this.desktopConversationRows.size > 80) {
      const oldest = [...this.desktopConversationRows.values()].sort((a, b) => (a.updatedAtMs || 0) - (b.updatedAtMs || 0))[0];
      if (oldest?.id) this.desktopConversationRows.delete(oldest.id);
    }
  }

  rawEvents(limit = 80) {
    return this.events.slice(-rawDebugEventsLimit(limit)).map((event, index) => ({
      index,
      timestamp: event.timestamp,
      type: event.message?.type || "",
      method: event.message?.method || "",
      resultType: event.message?.resultType || "",
      requestId: event.message?.requestId || "",
      conversationId:
        event.message?.conversationId ||
        event.message?.conversation_id ||
        event.message?.threadId ||
        event.message?.thread_id ||
        event.message?.params?.conversationId ||
        event.message?.params?.conversation_id ||
        event.message?.params?.threadId ||
        event.message?.params?.thread_id ||
        "",
      summary: compact(redactLargePayloads(event.message), 3000)
    }));
  }

  statusSummary() {
    const followingByHost = new Map();
    const startTurns = [];
    for (const event of this.events) {
      const message = event.message || {};
      if (message.method === "thread-stream-following-changed") {
        const hostId = message.params?.hostId || "local";
        const conversationId = message.params?.conversationId || "";
        if (message.params?.following === true && conversationId) followingByHost.set(hostId, conversationId);
        else if (message.params?.following === false && followingByHost.get(hostId) === conversationId) followingByHost.delete(hostId);
      }
      if (message.method === "thread-follower-start-turn") {
        startTurns.push({
          timestamp: event.timestamp,
          direction: message.direction || "",
          resultType: message.resultType || "",
          error: message.error || null,
          conversationId: this.conversationIdFromMessage(message) || "",
          handledByClientId: message.handledByClientId || null,
          turnId: firstString(message.result?.result?.turn?.id, message.result?.turn?.id, message.result?.turnId)
        });
      }
    }
    return {
      connected: Boolean(this.socket?.writable),
      clientId: this.clientId || null,
      protocol: { source: this.protocol.source, startTurnVersion: this.protocol.versions["thread-follower-start-turn"] },
      following: Object.fromEntries(followingByHost.entries()),
      lastStartTurns: startTurns.slice(-8)
    };
  }

  getRecentConversationIds(maxAgeMs = 15 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    const ids = new Set();
    for (const event of this.events) {
      if (Date.parse(event.timestamp) < cutoff) continue;
      const id = this.conversationIdFromMessage(event.message);
      if (id) ids.add(String(id));
    }
    return ids;
  }

  getDesktopConversationIds() {
    return new Set(this.getDesktopConversationRows().map((row) => row.id));
  }

  getDesktopConversationRows() {
    return [...this.desktopConversationRows.values()].sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
  }

  getRecentConversationRows(maxAgeMs = 15 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    const rowsById = new Map();
    for (const event of this.events) {
      const timestampMs = Date.parse(event.timestamp);
      if (timestampMs < cutoff) continue;
      const id = this.conversationIdFromMessage(event.message);
      if (!id) continue;
      const existing = rowsById.get(String(id)) || {};
      const title = firstString(
        event.message?.params?.conversationState?.title,
        event.message?.params?.title,
        event.message?.title,
        existing.title
      );
      rowsById.set(String(id), {
        id: String(id),
        title: title || "Desktop conversation",
        rolloutPath: null,
        createdAtMs: existing.createdAtMs || timestampMs,
        updatedAtMs: Math.max(existing.updatedAtMs || 0, timestampMs),
        archived: false,
        preview: existing.preview || "",
        cwd: existing.cwd || "",
        model: existing.model || "",
        source: "desktop-ipc"
      });
    }
    return [...rowsById.values()].sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
  }

  hasConversationEvent(threadId, sinceMs = 0) {
    const selectedThreadId = String(threadId || "");
    if (!selectedThreadId) return false;
    return this.events.some((event) => {
      if (sinceMs && Date.parse(event.timestamp) < sinceMs) return false;
      const id =
        event.message?.conversationId ||
        event.message?.conversation_id ||
        event.message?.threadId ||
        event.message?.thread_id ||
        event.message?.params?.conversationId ||
        event.message?.params?.conversation_id ||
        event.message?.params?.threadId ||
        event.message?.params?.thread_id ||
        "";
      return String(id) === selectedThreadId;
    });
  }

  async waitForConversationEvent(threadId, { sinceMs = 0, timeoutMs = 5000 } = {}) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if (this.hasConversationEvent(threadId, sinceMs)) return true;
      await sleep(150);
    }
    return false;
  }

  getRecentInteractionMessages(threadId) {
    const selectedThreadId = String(threadId || "");
    const cutoff = Date.now() - 10 * 60 * 1000;
    return this.events.flatMap((event, index) => {
        if (Date.parse(event.timestamp) < cutoff) return [];
        const payload = event.message?.payload || event.message?.params || event.message;
        const messageThreadId =
          event.message?.conversationId ||
          event.message?.conversation_id ||
          event.message?.threadId ||
          event.message?.thread_id ||
          event.message?.params?.conversationId ||
          event.message?.params?.conversation_id ||
          event.message?.params?.threadId ||
          event.message?.params?.thread_id ||
          "";
        if (selectedThreadId && (!messageThreadId || String(messageThreadId) !== selectedThreadId)) return [];
        const meta = {
          source: "desktop-ipc",
          turnId: event.message?.turnId || event.message?.params?.turnId || null
        };
        const payloads = interactionPayloadsFromIpcMessage(event.message);
        if (!payloads.length && isInteractionPayload(payload)) payloads.push(payload);
        return payloads
          .map((interactionPayload, payloadIndex) => {
            const interaction = messageFromInteractionEvent(event.timestamp, interactionPayload, meta);
            if (!hasDisplayableMessageContent(interaction)) return null;
            return {
              ...interaction,
              lineNumber: 1000000 + index * 20 + payloadIndex,
              requiresDesktopAction: true
            };
          })
          .filter(Boolean);
      })
  }

  getRecentNoticeMessages(threadId) {
    const selectedThreadId = String(threadId || "");
    return this.events
      .map((event, index) => {
        const payload = event.message?.payload || event.message?.params || event.message;
        const messageThreadId =
          event.message?.conversationId ||
          event.message?.conversation_id ||
          event.message?.threadId ||
          event.message?.thread_id ||
          event.message?.params?.conversationId ||
          event.message?.params?.conversation_id ||
          event.message?.params?.threadId ||
          event.message?.params?.thread_id ||
          "";
        if (selectedThreadId && (!messageThreadId || String(messageThreadId) !== selectedThreadId)) return null;
        const notice = messageFromNoticeEvent(event.timestamp, payload, {
          source: "desktop-ipc",
          turnId: event.message?.turnId || event.message?.params?.turnId || null
        });
        if (!hasDisplayableMessageContent(notice)) return null;
        return {
          ...notice,
          lineNumber: 1500000 + index
        };
      })
      .filter(Boolean);
  }

  request(method, params = {}, { includeVersion = true, timeoutMs = 12000 } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.socket?.writable) {
        reject(Object.assign(new Error("Codex desktop IPC is not connected"), { desktopIpcUnavailable: true }));
        return;
      }
      const requestId = randomUUID();
      const message = {
        type: "request",
        requestId,
        sourceClientId: this.clientId || undefined,
        method,
        params
      };
      const envelope = desktopRequestEnvelope(this.protocol, method, params);
      if (envelope.hostId) message.hostId = envelope.hostId;
      if (includeVersion) {
        message.version = envelope.version;
      }
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.captureEvent({
          type: "response",
          direction: "timeout",
          requestId,
          method,
          params,
          resultType: "error",
          error: `${method} timed out`
        });
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer, method, params });
      this.captureEvent({
        ...message,
        direction: "outgoing-request"
      });
      this.socket.write(this.encode(message));
    });
  }

  async startTurn(threadId, text, images = [], settings = {}) {
    await this.ensureReady();
    const input = desktopUserInput(text, images);
    if (Object.keys(settings).length && (this.protocol.versions["thread-follower-start-turn"] ?? 1) >= 2) {
      if (this.protocol.versions["thread-follower-update-thread-settings"] == null) {
        throw Object.assign(new Error("This Desktop version cannot update model settings."), { status: 409 });
      }
      const updated = await this.request("thread-follower-update-thread-settings", {
        hostId: "local", conversationId: threadId, threadSettings: settings
      });
      if (updated.result?.applied !== true) throw Object.assign(new Error("Model settings were not applied. No message was sent."), { status: 409 });
    }
    return this.request("thread-follower-start-turn", desktopStartTurnParams(this.protocol, threadId, input, randomUUID(), settings));
  }

  async findThreadOwner(threadId) {
    await this.ensureReady();
    return this.request("thread-owner-discovery", { hostId: "local", conversationId: threadId });
  }

  async interruptTurn(threadId, expectedTurnId) {
    await this.ensureReady();
    return this.request("thread-follower-interrupt-turn", {
      ...(expectedTurnId && this.protocol.versions["thread-follower-interrupt-turn"] >= 4 ? { expectedTurnId } : {}),
      conversationId: threadId
    });
  }

  notifyThreadAvailable(threadId) {
    if (!this.socket?.writable) return false;
    const message = desktopThreadAvailableBroadcast(this.protocol, threadId, this.clientId);
    if (!message) return false;
    this.socket.write(this.encode(message));
    return true;
  }

  async refreshRecentConversations(hostId = "local") {
    await this.ensureReady();
    return this.request("refresh-recent-conversations-for-host", { hostId }, { timeoutMs: 8000 });
  }

  async setActiveConversation(threadId, active = true, hostId = "local") {
    await this.ensureReady();
    return this.request(
      "set-active-conversation",
      {
        hostId,
        conversationId: threadId,
        active
      },
      { timeoutMs: 8000 }
    );
  }

  async startConversation(text, images = [], project = null, settings = {}) {
    await this.ensureReady();
    const input = desktopUserInput(text, images);
    return this.request(
      "start-conversation",
      {
        hostId: "local",
        input,
        attachments: [],
        cwd: project?.rootPaths[0] || process.cwd(),
        workspaceRoots: project?.rootPaths || [process.cwd()],
        ...(project && !project.id.startsWith("root:") ? { projectAssignment: { projectKind: "local", projectId: project.id } } : {}),
        ...settings,
        collaborationMode: null,
        threadSource: "user",
        approvalsReviewer: "user"
      },
      { timeoutMs: 60000 }
    );
  }
}

function getCodexIpcClient() {
  if (!codexIpcClient) codexIpcClient = new DesktopCodexIpcClient();
  return codexIpcClient;
}

function keepIpcWarm() {
  if (!ALLOW_WRITE) return;
  getCodexIpcClient()
    .ensureReady()
    .catch(() => {
      // The health endpoint should not fail just because Codex Desktop is closed.
    });
}

function sqlString(value) {
  return String(value).replaceAll("'", "''");
}

function decodeJwtPayload(token) {
  if (!token || typeof token !== "string") return null;
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function displayPlanName(plan) {
  const normalized = String(plan || "").trim().toLowerCase();
  if (!normalized) return "";
  const names = {
    free: "Free",
    plus: "Plus",
    pro: "Pro",
    team: "Team",
    enterprise: "Enterprise"
  };
  return names[normalized] || normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

async function readAuthProfile() {
  const { authFile } = codexPaths((await refreshCodexHomeContext()).home);
  if (!existsSync(authFile)) return {};
  const raw = await fs.readFile(authFile, "utf8");
  const auth = JSON.parse(raw);
  const idClaims = decodeJwtPayload(auth.tokens?.id_token) || {};
  const accessClaims = decodeJwtPayload(auth.tokens?.access_token) || {};
  const planClaim =
    idClaims["https://api.openai.com/auth.chatgpt_plan_type"] ||
    accessClaims["https://api.openai.com/auth.chatgpt_plan_type"];
  return {
    name: idClaims.name || accessClaims.name || "",
    email: idClaims.email || accessClaims.email || "",
    sub: idClaims.sub || accessClaims.sub || "",
    authMode: auth.auth_mode || "",
    // Only used server-side to check ownership of rows returned by a local CLI.
    accountId: auth.tokens?.account_id || "",
    userId: accessClaims["https://api.openai.com/auth"]?.chatgpt_user_id
      || idClaims["https://api.openai.com/auth"]?.chatgpt_user_id || "",
    tokenPlan: planClaim || ""
  };
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function extractTelemetryAccount(body) {
  const text = String(body || "");
  const email = text.match(/\buser\.email="([^"]+)"/)?.[1] || "";
  const accountId = text.match(/\buser\.account_id="([^"]+)"/)?.[1] || "";
  if (!email && !accountId) return null;
  return {
    email: normalizeEmail(email),
    accountId: String(accountId || "").trim()
  };
}

async function legacyAccountFilter(logsDb, requested, currentEmail) {
  if (!currentEmail || !existsSync(logsDb)) return null;
  const valuesSql = requested.map((id) => `('${sqlString(id)}')`).join(",");
  // Probe each thread through the indexed thread_id timeline; scanning all telemetry bodies is prohibitively slow on large logs databases.
  const rows = requested.length
    ? await runSqlJsonFromDb(
        logsDb,
        `
          WITH requested(thread_id) AS (VALUES ${valuesSql})
          SELECT requested.thread_id AS threadId,
                 (
                   SELECT logs.feedback_log_body
                   FROM logs
                   WHERE logs.thread_id = requested.thread_id
                     AND logs.target = 'codex_otel.log_only'
                   ORDER BY logs.ts DESC, logs.ts_nanos DESC, logs.id DESC
                   LIMIT 1
                 ) AS body
          FROM requested;
        `
      )
    : [];
  const mappedThreadIds = new Set();
  const allowedThreadIds = new Set();
  for (const row of rows) {
    const account = extractTelemetryAccount(row.body);
    if (!account?.email) continue;
    mappedThreadIds.add(row.threadId);
    if (account.email === currentEmail) allowedThreadIds.add(row.threadId);
  }
  return { mappedThreadIds, allowedThreadIds };
}

async function accountVisibility(homeState, requested) {
  const { home } = homeState;
  const { stateDb, logsDb } = codexPaths(home);
  const profile = await readAuthProfile();
  const columns = existsSync(stateDb) ? await runSqlJsonFromDb(stateDb, "PRAGMA table_info(threads);") : [];
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("creator_account_id") && !names.has("creator_user_id")) return legacyAccountFilter(logsDb, requested, normalizeEmail(profile.email));

  // The CLI's account-scoped list also knows how to handle migrated threads
  // without creator metadata. A signed-out CLI can return *every* account.
  const signedIn = Boolean(profile.accountId || profile.userId || profile.email || profile.authMode === "chatgpt");
  const native = signedIn ? await readAccountThreadIds({ cli: CODEX_CLI, home }) : null;
  const optional = (column) => names.has(column) ? column : "NULL";
  const owners = await runSqlJsonFromDb(stateDb, `
    SELECT id, ${optional("creator_account_id")} AS accountId,
           ${optional("creator_user_id")} AS userId,
           ${optional("attached_thread_parent_id")} AS attachedParentId,
           ${optional("has_user_event")} AS hasUserEvent,
           CASE WHEN json_valid(source) THEN json_extract(source, '$.subagent.thread_spawn.parent_thread_id') END AS parentId
    FROM threads;
  `);
  const mappedThreadIds = new Set([...requested, ...owners.map((row) => row.id)]);
  const allowedThreadIds = visibleOwnerIds(owners, native, profile, signedIn);
  return { mappedThreadIds, allowedThreadIds };
}

async function readThreadAccountFilter(threadIds = []) {
  const scope = await refreshCodexHomeContext({ force: true });
  const requested = [...new Set(threadIds.filter(Boolean))];
  if (!requested.length) return null;
  const cached = threadAccountCache;
  if (cached?.version === scope.version && cached.home === scope.home && Date.now() - cached.cachedAt < THREAD_ACCOUNT_CACHE_MS
    && requested.every((id) => cached.checked.has(id))) return cached.filter;
  if (threadAccountRefreshInFlight) {
    await threadAccountRefreshInFlight;
    return readThreadAccountFilter(requested);
  }
  const checked = new Set([...(cached?.checked || []), ...requested]);
  const work = accountVisibility(scope, [...checked]).then(async (filter) => {
    if ((await refreshCodexHomeContext({ force: true })).version !== scope.version) {
      throw Object.assign(new Error("Codex account changed. Refresh the conversation."), { status: 409 });
    }
    for (const id of filter?.mappedThreadIds || []) checked.add(id);
    threadAccountCache = { home: scope.home, version: scope.version, checked, filter, cachedAt: Date.now() };
    return filter;
  });
  threadAccountRefreshInFlight = work;
  try { return await work; } finally {
    if (threadAccountRefreshInFlight === work) threadAccountRefreshInFlight = null;
  }
}

async function filterRowsForCurrentAccount(rows) {
  const filter = await readThreadAccountFilter(rows.map((row) => row.id));
  if (!filter) return { rows };
  // A selected ID, a historical index row or a Desktop broadcast cannot
  // override an explicit account decision.
  return { rows: rows.filter((row) => !filter.mappedThreadIds.has(row.id) || filter.allowedThreadIds.has(row.id)) };
}

function normalizeRateLimitWindow(limit) {
  if (!limit || typeof limit !== "object") return null;
  const resetsAtSeconds = Number(limit.resets_at);
  const usedPercent = Number(limit.used_percent);
  const windowMinutes = Number(limit.window_minutes);
  return {
    usedPercent: Number.isFinite(usedPercent) ? usedPercent : null,
    windowMinutes: Number.isFinite(windowMinutes) ? windowMinutes : null,
    resetsAtMs: Number.isFinite(resetsAtSeconds) ? resetsAtSeconds * 1000 : null
  };
}

function normalizeRateLimits(rateLimits, updatedAt) {
  if (!rateLimits || typeof rateLimits !== "object") return null;
  const normalized = {
    planType: rateLimits.plan_type || "",
    primary: normalizeRateLimitWindow(rateLimits.primary),
    secondary: normalizeRateLimitWindow(rateLimits.secondary),
    credits:
      rateLimits.credits && typeof rateLimits.credits === "object"
        ? {
            hasCredits: Boolean(rateLimits.credits.has_credits),
            unlimited: Boolean(rateLimits.credits.unlimited),
            balance: Number.isFinite(Number(rateLimits.credits.balance)) ? Number(rateLimits.credits.balance) : null
          }
        : null,
    updatedAt: updatedAt || null
  };
  const hasUsefulUsage =
    Boolean(normalized.planType) ||
    Boolean(normalized.primary) ||
    Boolean(normalized.secondary) ||
    Boolean(normalized.credits?.hasCredits) ||
    Boolean(normalized.credits?.unlimited);
  return hasUsefulUsage ? normalized : null;
}

async function latestRolloutPaths(limit = 8) {
  const { stateDb } = codexPaths((await refreshCodexHomeContext()).home);
  const rows = [];
  const seen = new Set();
  if (existsSync(stateDb)) {
    const stateRows = await runSqlJson(`
      SELECT id, rollout_path AS rolloutPath, updated_at_ms AS updatedAtMs
      FROM threads
      WHERE rollout_path IS NOT NULL
      ORDER BY updated_at_ms DESC, updated_at DESC
      LIMIT 200;
    `);
    const filtered = await filterRowsForCurrentAccount(stateRows);
    for (const row of filtered.rows) {
      const id = String(row.id || "");
      if (id) seen.add(id);
      rows.push(row);
    }
  }
  const indexFiltered = await filterRowsForCurrentAccount(await readSessionIndexRows());
  for (const row of indexFiltered.rows) {
    const id = String(row.id || "");
    if (!row.rolloutPath || seen.has(id)) continue;
    seen.add(id);
    rows.push(row);
  }
  return rows
    .sort((a, b) => (Number(b.updatedAtMs) || 0) - (Number(a.updatedAtMs) || 0))
    .slice(0, Number(limit) || 8)
    .map((row) => {
      try {
        return resolveRolloutPath(row.rolloutPath);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function readLatestRateLimits() {
  const rolloutPaths = await latestRolloutPaths();
  for (const file of rolloutPaths) updateNotifier.track(file);
  for (const rolloutPath of rolloutPaths) {
    if (!existsSync(rolloutPath)) continue;
    const content = await fs.readFile(rolloutPath, "utf8");
    const lines = content.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim();
      if (!line) continue;
      try {
        const entry = JSON.parse(line);
        const rateLimits = entry.type === "event_msg" && entry.payload?.type === "token_count" ? entry.payload.rate_limits : null;
        if (rateLimits) {
          const normalized = normalizeRateLimits(rateLimits, entry.timestamp);
          if (normalized) return normalized;
        }
      } catch {
        // Skip malformed historical lines.
      }
    }
  }
  return null;
}

async function readSessionIndexTitleMap() {
  const { sessionIndex } = codexPaths((await refreshCodexHomeContext()).home);
  if (!existsSync(sessionIndex)) return new Map();
  const content = await fs.readFile(sessionIndex, "utf8");
  const titles = new Map();
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      const id = String(row.id || "");
      const title = String(row.thread_name || row.title || "").trim();
      if (id && title) titles.set(id, title);
    } catch {
      // Ignore malformed historical index lines.
    }
  }
  return titles;
}

async function findSessionRolloutPathsInDir(dir, home, depth = 0) {
  if (depth > 8) return [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const matches = [];
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      matches.push(...(await findSessionRolloutPathsInDir(entryPath, home, depth + 1)));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const id = entry.name.match(/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$/)?.[1];
    if (!id) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = (await fs.stat(entryPath)).mtimeMs;
    } catch {
      // Keep the path even if stat races with Codex writing/removing a file.
    }
    matches.push({ id, rolloutPath: path.relative(home, entryPath), mtimeMs });
  }
  return matches;
}

async function readSessionRolloutPathMap() {
  const generation = rolloutPathCacheGeneration;
  const homeState = await refreshCodexHomeContext();
  const { home, sessionsDir, archivedSessionsDir } = codexPaths(homeState.home);
  const cacheKey = `${homeState.home}:${homeState.version}`;
  const now = Date.now();
  if (sessionRolloutPathCache?.key === cacheKey && now - sessionRolloutPathCache.cachedAt < SESSION_ROLLOUT_PATH_CACHE_MS) {
    return sessionRolloutPathCache.value;
  }
  const rolloutRows = [
    ...(await findSessionRolloutPathsInDir(sessionsDir, home)),
    ...(await findSessionRolloutPathsInDir(archivedSessionsDir, home))
  ];
  const paths = new Map();
  for (const row of rolloutRows) {
    const existing = paths.get(row.id);
    if (!existing || row.mtimeMs >= existing.mtimeMs) paths.set(row.id, row);
  }
  const value = new Map([...paths.entries()].map(([id, row]) => [id, row.rolloutPath]));
  if (generation === rolloutPathCacheGeneration) sessionRolloutPathCache = { key: cacheKey, cachedAt: now, value };
  return value;
}

async function readSessionIndexRows() {
  const { sessionIndex } = codexPaths((await refreshCodexHomeContext()).home);
  if (!existsSync(sessionIndex)) return [];
  const content = await fs.readFile(sessionIndex, "utf8");
  const rolloutPaths = await readSessionRolloutPathMap();
  const rowsById = new Map();
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      const id = String(row.id || "").trim();
      if (!id) continue;
      const title = String(row.thread_name || row.title || "").trim();
      rowsById.set(id, {
        id,
        title: title || "Untitled",
        rolloutPath: rolloutPaths.get(id) || null,
        createdAtMs: null,
        updatedAtMs: Date.parse(row.updated_at),
        archived: false,
        preview: "",
        cwd: typeof row.cwd === "string" ? row.cwd : "",
        model: "",
        threadSource: row.thread_source ?? row.source,
        source: "session-index"
      });
    } catch {
      // Ignore malformed historical index lines.
    }
  }
  return [...rowsById.values()].sort((a, b) => (Number(b.updatedAtMs) || 0) - (Number(a.updatedAtMs) || 0));
}

function displayThreadTitle(row, sessionIndexTitles) {
  const indexedTitle = sessionIndexTitles?.get(String(row.id || ""));
  return indexedTitle || row.title || "Untitled";
}

function isArchivedThread(row) {
  return row?.archived === true || Number(row?.archived) === 1;
}

function isGuardianThread(row) {
  let source = row?.threadSource ?? row?.source;
  if (source === "guardian_review") return true;
  if (typeof source === "string") {
    try {
      source = JSON.parse(source);
    } catch {
      return false;
    }
  }
  return source?.subagent?.other === "guardian";
}

async function getAccountInfo({ force = false, allowStale = true } = {}) {
  const now = Date.now();
  if (!force && accountCache && now - accountCache.cachedAt < ACCOUNT_CACHE_MS) return accountCache.value;
  if (accountInfoInFlight) return accountInfoInFlight;

  const generation = accountCacheGeneration;
  const work = (async () => {
    try {
      const profile = await readAuthProfile();
      const usage = await readLatestRateLimits();
      const plan = usage?.planType || profile.tokenPlan || "";
      const value = {
        user: {
          name: profile.name,
          email: profile.email,
          label: profile.name || profile.email || "Codex"
        },
        plan: {
          type: String(plan || "").toLowerCase(),
          label: displayPlanName(plan)
        },
        usage
      };
      if (generation !== accountCacheGeneration) throw Object.assign(new Error("Codex home changed; refresh account information."), { status: 409 });
      accountCache = { cachedAt: Date.now(), value };
      return value;
    } catch (error) {
      if (allowStale && generation === accountCacheGeneration && accountCache && Date.now() - accountCache.cachedAt < ACCOUNT_STALE_CACHE_MS) {
        logError(`[cache:stale] GET /api/account using cached account after refresh failed: ${error?.message || error}`);
        return accountCache.value;
      }
      throw error;
    } finally {
      if (accountInfoInFlight === work) accountInfoInFlight = null;
    }
  })();
  accountInfoInFlight = work;
  return work;
}

async function getProjectContext() {
  const { home, stateDb } = codexPaths((await refreshCodexHomeContext()).home);
  let globalState = {};
  try {
    globalState = JSON.parse(await fs.readFile(path.join(home, ".codex-global-state.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  let projects = [];
  let databaseAvailable = false;
  let roots = [];
  let memberships = new Map();
  if (existsSync(stateDb)) {
    const tables = await runSqlJsonFromDb(stateDb, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('projects', 'project_roots');");
    if (tables.some((row) => row.name === "projects")) {
      databaseAvailable = true;
      projects = await runSqlJsonFromDb(stateDb, "SELECT id, name FROM projects ORDER BY position, id;");
      if (tables.some((row) => row.name === "project_roots")) roots = await runSqlJsonFromDb(stateDb, "SELECT project_id, path FROM project_roots ORDER BY position;");
    }
    const columns = await runSqlJsonFromDb(stateDb, "PRAGMA table_info(threads);");
    if (columns.some((row) => row.name === "project_id")) {
      const rows = await runSqlJsonFromDb(stateDb, "SELECT id, project_id FROM threads;");
      memberships = new Map(rows.map((row) => [row.id, row.project_id]));
    }
  }
  // Migration keys are scoped to a Desktop host and Codex home.
  globalState["app-server-project-id-by-legacy-project-id-by-host"] = {
    [`local:${home}`]: globalState["app-server-project-id-by-legacy-project-id-by-host"]?.[`local:${home}`] || {}
  };
  return { ...projectCatalog(globalState, projects, roots, { databaseAvailable }), memberships, home };
}

async function resolveNewThreadProject(projectId) {
  const context = await getProjectContext();
  const project = context.projects.find((item) => item.id === projectId && item.rootPaths.length);
  if (!project) {
    const error = new Error("The selected local project is no longer available. Refresh the project list.");
    error.status = 400;
    throw error;
  }
  for (const root of project.rootPaths) {
    if (!(await fs.stat(root).catch(() => null))?.isDirectory()) {
      const error = new Error("The selected project's directory is unavailable.");
      error.status = 409;
      throw error;
    }
  }
  return { ...project, codexHome: context.home };
}

async function getProjectFiles(params) {
  const homeState = await refreshCodexHomeContext({ source: "files", force: true });
  const threadId = params.get("threadId");
  const projectId = params.get("projectId");
  let roots;
  if (threadId) {
    const row = (await getThreads()).find((thread) => thread.id === threadId);
    if (!row) throw Object.assign(new Error("Thread is not available in the current account"), { status: 404 });
    const context = await getProjectContext();
    const [thread] = withThreadProjects([row], context, context.memberships);
    roots = fileBrowserRoots(thread, context.projects);
  } else {
    roots = projectId ? (await resolveNewThreadProject(projectId)).rootPaths : [process.cwd()];
  }
  if (!roots.length) throw Object.assign(new Error("No local project directory is available"), { status: 404 });
  let result;
  try {
    result = await listProjectDirectory(roots, { root: params.get("root") || "0", directory: params.get("directory") || "" });
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) throw Object.assign(new Error("Project directory is unavailable"), { status: 404 });
    if (["EACCES", "EPERM"].includes(error.code)) throw Object.assign(new Error("Project directory cannot be read"), { status: 403 });
    throw error;
  }
  if ((await refreshCodexHomeContext()).version !== homeState.version
    || (params.has("homeVersion") && params.get("homeVersion") !== String(homeState.version))) {
    throw Object.assign(new Error("Codex home changed; refresh the project list"), { status: 409 });
  }
  return result;
}

async function addThreadStatuses(page) {
  let index = 0;
  // Bound I/O concurrency and inspect only the requested page after filtering.
  await Promise.all(Array.from({ length: Math.min(6, page.threads.length) }, async () => {
    while (index < page.threads.length) {
      const thread = page.threads[index++];
      try {
        thread.status = await threadStatusReader.read(resolveRolloutPath(thread.rolloutPath));
      } catch {
        thread.status = { running: null };
      }
    }
  }));
  return page;
}

async function getThreads() {
  // A selected thread must pass the same visibility checks as any other ID.
  const { version } = await refreshCodexHomeContext({ force: true, source: "threads" });
  const scopeKey = String(version);
  const now = Date.now();
  if (threadsCache?.key === scopeKey && now - threadsCache.cachedAt < THREADS_CACHE_MS) return threadsCache.value;
  if (threadsInFlight?.key === scopeKey) return threadsInFlight.promise;

  const promise = loadThreadsUncached({ scopeKey });
  threadsInFlight = { key: scopeKey, promise };
  try {
    return await promise;
  } finally {
    if (threadsInFlight?.promise === promise) threadsInFlight = null;
  }
}

async function hydrateThreadSources(rows) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(6, rows.length) }, async () => {
    while (index < rows.length) {
      const row = rows[index++];
      if (row.threadSource != null || (row.source && !["session-index", "desktop-ipc"].includes(row.source))) continue;
      try {
        const meta = await sessionMetadataReader.read(resolveRolloutPath(row.rolloutPath));
        if (meta.source != null) row.threadSource = meta.source;
      } catch {
        // An unavailable or out-of-home rollout cannot supply source metadata.
      }
    }
  }));
  return rows.filter((row) => !isGuardianThread(row));
}

async function loadThreadsUncached({ scopeKey = "" } = {}) {
  const generation = threadsCacheGeneration;
  const loadStartedAt = Date.now();
  const timings = [];
  const markTiming = (label, startedAt) => timings.push(`${label}=${Date.now() - startedAt}ms`);
  const scope = await refreshCodexHomeContext();
  const { stateDb } = codexPaths(scope.home);
  const appendRecentIpcRows = (rows, excludedIds = new Set()) => {
    const seen = new Set(rows.map((row) => String(row.id || "")));
    const recentRows = codexIpcClient?.getDesktopConversationRows?.() || codexIpcClient?.getRecentConversationRows?.() || [];
    return [
      ...rows,
      ...recentRows.filter((row) => {
        const id = String(row.id || "");
        return (!isArchivedThread(row) || subagentInfo(row).isSubagent) && !isGuardianThread(row) && !excludedIds.has(id) && !seen.has(id) && row.rolloutPath;
      })
    ].sort((a, b) => {
      const updatedA = Number(a.updatedAtMs) || 0;
      const updatedB = Number(b.updatedAtMs) || 0;
      return updatedB - updatedA;
    });
  };
  try {
    let value;
    if (existsSync(stateDb)) {
      let stageStartedAt = Date.now();
      const sessionIndexTitles = await readSessionIndexTitleMap();
      markTiming("sessionIndexTitles", stageStartedAt);
      stageStartedAt = Date.now();
      const columns = new Set((await runSqlJson("PRAGMA table_info(threads);")).map((column) => column.name));
      const rows = await runSqlJson(`
        SELECT id, title, rollout_path AS rolloutPath, created_at_ms AS createdAtMs,
               ${columns.has("attached_thread_parent_id") ? "attached_thread_parent_id" : "NULL"} AS attachedParentId,
               updated_at_ms AS updatedAtMs, archived, preview, cwd, model, source AS threadSource
        FROM threads
        ORDER BY updated_at_ms DESC, updated_at DESC;
      `);
      // Include older internal threads so the index and IPC cannot re-add them.
      const guardianRows = await runSqlJson(`
        SELECT id FROM threads
        WHERE CASE WHEN json_valid(source)
          THEN json_extract(source, '$.subagent.other') = 'guardian'
          ELSE 0 END;
      `);
      markTiming("stateDb", stageStartedAt);
      const excludedIds = new Set([
        ...rows.filter((row) => row.attachedParentId || (isArchivedThread(row) && !subagentInfo(row).isSubagent) || isGuardianThread(row)).map((row) => String(row.id || "")),
        ...guardianRows.map((row) => String(row.id || ""))
      ]);
      const stateRows = rows.filter((row) => !excludedIds.has(String(row.id))).map((row) => ({
        id: row.id,
        title: displayThreadTitle(row, sessionIndexTitles),
        rolloutPath: row.rolloutPath,
        createdAtMs: row.createdAtMs,
        updatedAtMs: row.updatedAtMs,
        archived: Boolean(row.archived),
        preview: row.preview || "",
        cwd: row.cwd || "",
        model: row.model || "",
        threadSource: row.threadSource
      }));
      const seen = new Set(stateRows.map((row) => String(row.id || "")));
      stageStartedAt = Date.now();
      const sessionRows = await readSessionIndexRows();
      markTiming("sessionIndexRows", stageStartedAt);
      const indexRows = sessionRows.filter((row) => !isGuardianThread(row) && !seen.has(String(row.id || "")) && !excludedIds.has(String(row.id || "")));
      stageStartedAt = Date.now();
      value = appendRecentIpcRows([...stateRows, ...indexRows], excludedIds);
      markTiming("appendIpc", stageStartedAt);
    } else {
      let stageStartedAt = Date.now();
      const rows = await readSessionIndexRows();
      markTiming("sessionIndexRows", stageStartedAt);
      stageStartedAt = Date.now();
      value = appendRecentIpcRows(rows.filter((row) => !isGuardianThread(row)));
      markTiming("appendIpc", stageStartedAt);
    }
    const filterStartedAt = Date.now();
    value = (await filterRowsForCurrentAccount(value)).rows;
    markTiming("accountFilter", filterStartedAt);
    value = await hydrateThreadSources(value);
    if ((await refreshCodexHomeContext({ force: true })).version !== scope.version) {
      throw Object.assign(new Error("Codex account changed. Refresh the conversation list."), { status: 409 });
    }
    const elapsedMs = Date.now() - loadStartedAt;
    if (elapsedMs > SLOW_POLL_REQUEST_MS) {
      logInfo(`[threads:slow] loadThreadsUncached ${elapsedMs}ms rows=${value.length} ${timings.join(" ")}`);
    }
    if (generation === threadsCacheGeneration) threadsCache = { key: scopeKey, cachedAt: Date.now(), value };
    return value;
  } catch (error) {
    if (threadsCache?.key === scopeKey && Date.now() - threadsCache.cachedAt < THREADS_STALE_CACHE_MS) {
      logError(`[cache:stale] GET /api/threads using cached threads after refresh failed: ${error?.message || error}`);
      return threadsCache.value;
    }
    throw error;
  }
}

async function findThread(id) {
  const scope = await refreshCodexHomeContext({ force: true });
  const { stateDb } = codexPaths(scope.home);
  if (existsSync(stateDb)) {
    const columns = new Set((await runSqlJsonFromDb(stateDb, "PRAGMA table_info(threads);")).map((column) => column.name));
    const [row] = await runSqlJsonFromDb(stateDb, `
      SELECT id, title, rollout_path AS rolloutPath, updated_at_ms AS updatedAtMs, cwd, archived,
             source AS threadSource, model,
             ${columns.has("reasoning_effort") ? "reasoning_effort" : "NULL"} AS reasoningEffort,
             ${columns.has("attached_thread_parent_id") ? "attached_thread_parent_id" : "NULL"} AS attachedParentId
      FROM threads WHERE id = '${sqlString(id)}' LIMIT 1;
    `);
    if (row) {
      if (row.attachedParentId || isGuardianThread(row) || (isArchivedThread(row) && !subagentInfo(row).isSubagent)) return null;
      if (!(await filterRowsForCurrentAccount([row])).rows.length) return null;
      const title = displayThreadTitle(row, await readSessionIndexTitleMap());
      if ((await refreshCodexHomeContext({ force: true })).version !== scope.version) return null;
      return { ...row, title };
    }
  }
  // Legacy index-only and IPC-only threads use the same filtered catalog.
  const match = (await getThreads()).find((row) => row.id === String(id));
  return match ? { ...match } : null;
}

function resolveRolloutPath(rolloutPath) {
  if (!rolloutPath) return null;
  const { home } = codexPaths();
  const absolute = path.isAbsolute(rolloutPath) ? rolloutPath : path.join(home, rolloutPath);
  const normalized = path.normalize(absolute);
  if (!normalized.startsWith(path.normalize(home + path.sep))) {
    throw new Error("Rollout path is outside CODEX_HOME");
  }
  return normalized;
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      return part.text || part.input_text || part.output_text || "";
    })
    .filter(Boolean)
    .join("\n");
}

function imagesFromContent(content) {
  if (!Array.isArray(content)) return [];
  return content
    .map((part) => {
      const source = part?.source || {};
      if (part?.type === "input_image" && typeof part.image_url === "string" && part.image_url.startsWith("data:image/")) {
        return part.image_url;
      }
      if (part?.type !== "image" || source.type !== "base64" || !source.data || !source.media_type) return null;
      return `data:${source.media_type};base64,${source.data}`;
    })
    .filter(Boolean);
}

function stripCodexDirectives(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => !line.trim().match(/^::[a-zA-Z][\w-]*\{/))
    .join("\n")
    .trim();
}

function compact(value, limit = 6000) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n... truncated ${text.length - limit} chars`;
}

function parseMaybeJsonObject(value) {
  if (!value || typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseMaybeJsonValue(value) {
  if (!value || typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function imageUrlsFromValue(value, images = [], depth = 0, seen = new Set()) {
  if (images.length >= 8 || value == null || depth > 8) return images;
  if (typeof value === "string") {
    if (value.startsWith("data:image/")) images.push(value);
    return images;
  }
  if (typeof value !== "object" || seen.has(value)) return images;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) imageUrlsFromValue(item, images, depth + 1, seen);
    return images;
  }
  const imageUrl = value.image_url || value.imageUrl;
  if (typeof imageUrl === "string" && imageUrl.startsWith("data:image/")) images.push(imageUrl);
  const source = value.source || {};
  if (source.type === "base64" && source.media_type && source.data) {
    images.push(`data:${source.media_type};base64,${source.data}`);
  }
  for (const item of Object.values(value)) imageUrlsFromValue(item, images, depth + 1, seen);
  return images;
}

function imagesFromToolOutput(output) {
  const parsed = parseMaybeJsonValue(output);
  return Array.from(new Set(imageUrlsFromValue(parsed ?? output)));
}

function compactToolOutput(output, images = []) {
  if (images.length) return `[image output: ${images.length} image${images.length === 1 ? "" : "s"}]`;
  const parsed = parseMaybeJsonValue(output);
  if (parsed) return compact(redactLargePayloads(parsed), images.length ? 1800 : 6000);
  return compact(output || "");
}

const INTERACTION_TYPE_PATTERNS = [
  "approval",
  "permission",
  "permissions",
  "elicitation",
  "request_user_input",
  "user_input_request",
  "requestuserinput",
  "terminal_interaction",
  "dynamic_tool_call_request",
  "command_approval",
  "file_approval"
];

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.length) {
      const joined = value
        .map((part) => (typeof part === "string" ? part : ""))
        .filter(Boolean)
        .join(" ");
      if (joined.trim()) return joined.trim();
    }
  }
  return "";
}

function redactLargePayloads(value, depth = 0) {
  if (depth > 5) return "[nested payload]";
  if (typeof value === "string") {
    if (value.length > 240 && /^[A-Za-z0-9+/]+={0,2}$/.test(value)) return `[base64 data ${value.length} chars]`;
    if (value.length > 1200) return `${value.slice(0, 1200)}...`;
    return value;
  }
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactLargePayloads(item, depth + 1));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const normalizedKey = key.toLowerCase();
      if (normalizedKey.includes("image") || normalizedKey.includes("base64") || normalizedKey === "data") {
        if (typeof item === "string") return [key, `[omitted ${item.length} chars]`];
        return [key, "[omitted binary payload]"];
      }
      return [key, redactLargePayloads(item, depth + 1)];
    })
  );
}

function isInteractionPayload(payload) {
  const input = userInputRequest(payload);
  if (isApprovalDecisionPayload(payload) || (payload?.completed === true && input?.mode !== "async")) return false;
  if (input) return true;
  const toolArguments = parseMaybeJsonObject(payload?.arguments);
  const params = payload?.params || payload?.payload || {};
  if (
    toolArguments?.sandbox_permissions === "require_escalated" ||
    params?.sandbox_permissions === "require_escalated" ||
    params?.sandboxPermissions === "require_escalated" ||
    payload?.sandbox_permissions === "require_escalated" ||
    payload?.sandboxPermissions === "require_escalated"
  ) {
    return true;
  }
  const text = [
    payload?.type,
    payload?.method,
    payload?.name,
    payload?.event,
    payload?.kind,
    payload?.payload?.type,
    payload?.params?.type
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return INTERACTION_TYPE_PATTERNS.some((pattern) => text.includes(pattern));
}

function isApprovalDecisionPayload(payload) {
  const method = String(payload?.method || payload?.name || payload?.type || "").toLowerCase();
  const params = payload?.params || payload?.payload || {};
  return (
    payload?.direction === "outgoing-request" ||
    method.includes("approval-decision") ||
    method.includes("approval_decision") ||
    method.includes("approval-response") ||
    method.includes("approval_response") ||
    ((params?.decision || params?.response) && method.includes("approval"))
  );
}

function interactionTitle(payload) {
  const toolArguments = parseMaybeJsonObject(payload?.arguments);
  if (toolArguments?.sandbox_permissions === "require_escalated") return "Command approval requested";
  const type = String(payload?.type || payload?.method || payload?.name || payload?.kind || "").toLowerCase();
  if (type.includes("command") || type.includes("exec")) return "Command approval requested";
  if (type.includes("apply_patch")) return "Patch approval requested";
  if (type.includes("file")) return "File approval requested";
  if (type.includes("permission")) return "Permission requested";
  if (type.includes("elicitation")) return "Additional information requested";
  if (type.includes("user_input")) return "User input requested";
  if (type.includes("terminal")) return "Terminal interaction requested";
  if (type.includes("tool")) return "Tool interaction requested";
  return "Codex interaction requested";
}

function approvalKindFromPayload(payload) {
  const toolArguments = parseMaybeJsonObject(payload?.arguments);
  const params = payload?.params || payload?.payload || {};
  const type = String(payload?.type || payload?.method || payload?.name || payload?.kind || "").toLowerCase();
  if (
    toolArguments?.sandbox_permissions === "require_escalated" ||
    params?.sandbox_permissions === "require_escalated" ||
    params?.sandboxPermissions === "require_escalated" ||
    payload?.sandbox_permissions === "require_escalated" ||
    payload?.sandboxPermissions === "require_escalated"
  ) {
    return "command";
  }
  if (type.includes("apply_patch") || type.includes("filechange") || type.includes("file_change") || type.includes("file")) return "file";
  if (type.includes("permission")) return "permission";
  if (type.includes("command") || type.includes("exec") || type.includes("terminal")) return "command";
  return "";
}

function interactionContent(payload) {
  const toolArguments = parseMaybeJsonObject(payload?.arguments);
  const params = payload?.params || payload?.payload || toolArguments || {};
  const request = payload?.request || params?.request || {};
  const toolCall = payload?.tool_call || params?.tool_call || params?.toolCall || {};
  const command = firstString(
    payload?.command,
    params?.command,
    toolArguments?.cmd,
    toolArguments?.command,
    request?.command,
    payload?.cmd,
    params?.cmd,
    payload?.program,
    params?.program,
    payload?.execve,
    params?.execve,
    toolCall?.command,
    toolCall?.name
  );
  const pathValue = firstString(
    payload?.path,
    params?.path,
    request?.path,
    payload?.file_path,
    params?.file_path,
    request?.file_path,
    payload?.grant_root,
    params?.grant_root,
    params?.grantRoot
  );
  const prompt = firstString(
    payload?.message,
    params?.message,
    request?.message,
    payload?.prompt,
    params?.prompt,
    payload?.question,
    params?.question,
    request?.question,
    payload?.reason,
    params?.reason,
    toolArguments?.justification,
    params?.justification,
    request?.reason
  );
  const choices = Array.isArray(payload?.available_decisions)
    ? payload.available_decisions
    : Array.isArray(params?.available_decisions)
      ? params.available_decisions
      : Array.isArray(payload?.options)
    ? payload.options
    : Array.isArray(params?.options)
      ? params.options
      : Array.isArray(request?.options)
        ? request.options
        : [];
  const lines = [
    prompt ? `Prompt: ${prompt}` : "",
    command ? `Command: ${command}` : "",
    pathValue ? `Path: ${pathValue}` : "",
    firstString(toolArguments?.workdir, params?.workdir, params?.cwd) ? `Workdir: ${firstString(toolArguments?.workdir, params?.workdir, params?.cwd)}` : "",
    payload?.method === "item/permissions/requestApproval" && params.permissions
      ? `Permissions: ${JSON.stringify(params.permissions)}` : "",
    params.additionalPermissions ? `Additional permissions: ${JSON.stringify(params.additionalPermissions)}` : "",
    choices.length ? `Options: ${choices.map((option) => firstString(option?.label, option?.title, option?.id, option)).filter(Boolean).join(", ")}` : ""
  ].filter(Boolean);
  if (lines.length) return lines.join("\n\n");
  return compact(redactLargePayloads(payload), 2400);
}

function interactionRequestId(payload) {
  const params = payload?.params || payload?.payload || {};
  const request = payload?.request || params?.request || {};
  if (payload?.id === 0) return 0;
  return (
    payload?.request_id ||
    payload?.requestId ||
    payload?.approval_id ||
    payload?.approvalId ||
    payload?.id ||
    payload?.call_id ||
    payload?.callId ||
    params?.request_id ||
    params?.requestId ||
    params?.approval_id ||
    params?.approvalId ||
    params?.id ||
    request?.request_id ||
    request?.requestId ||
    request?.approval_id ||
    request?.approvalId ||
    request?.id ||
    null
  );
}

function collectInteractionPayloads(value, depth = 0, seen = new Set(), results = []) {
  if (!value || typeof value !== "object" || depth > 12 || seen.has(value)) return results;
  seen.add(value);
  if (isInteractionPayload(value) && interactionRequestId(value) != null) results.push(value);
  if (Array.isArray(value)) {
    for (const item of value) collectInteractionPayloads(item, depth + 1, seen, results);
    return results;
  }
  for (const child of Object.values(value)) collectInteractionPayloads(child, depth + 1, seen, results);
  return results;
}

function interactionPayloadsFromIpcMessage(message) {
  const payloads = collectInteractionPayloads(message);
  const seen = new Set();
  const unique = payloads.filter((payload) => {
    const key = `${interactionRequestId(payload) || ""}:${payload?.method || payload?.type || payload?.name || ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const bestPriority = Math.min(...unique.map(interactionPayloadPriority));
  return unique
    .filter((payload) => userInputRequest(payload) || interactionPayloadPriority(payload) === bestPriority || bestPriority > 1)
    .sort((a, b) => interactionPayloadPriority(a) - interactionPayloadPriority(b));
}

function interactionPayloadPriority(payload) {
  const method = String(payload?.method || payload?.type || payload?.name || payload?.kind || "").toLowerCase();
  if (method.includes("requestapproval")) return 0;
  if (method.includes("approval") || method.includes("permission")) return 1;
  return 2;
}

function messageFromInteractionEvent(timestamp, payload, meta = {}) {
  if (!isInteractionPayload(payload)) return null;
  const approvalKind = approvalKindFromPayload(payload);
  const inputRequest = userInputRequest(payload);
  return {
    role: "interaction",
    kind: payload?.type || payload?.method || payload?.name || "interaction",
    timestamp,
    ...meta,
    turnId: firstString(payload?.params?.turnId, payload?.turnId, payload?.turn_id, payload?.internal_chat_message_metadata_passthrough?.turn_id, meta.turnId) || null,
    title: interactionTitle(payload),
    requestId: inputRequest ? String(interactionRequestId(payload) ?? inputRequest.sourceId) : interactionRequestId(payload),
    approvalKind,
    canApprove: Boolean(approvalKind),
    ...(approvalKind ? approvalChoices(payload) : {}),
    ...(inputRequest ? { inputRequest, canRespond: inputRequest.mode === "async" || ["desktop-ipc", "app-server"].includes(meta.source) } : {}),
    content: inputRequest ? inputRequest.questions.map((question) => question.title).join("\n\n") : interactionContent(payload),
    requiresDesktopAction: true
  };
}

function normalizeApprovalCommandForKey(command) {
  const text = String(command || "").trim();
  const shellMatch = text.match(/^\/bin\/(?:zsh|bash|sh)\s+-lc\s+["']([\s\S]+)["']$/);
  if (!shellMatch) return text.replace(/\s+/g, " ");
  return shellMatch[1].replace(/\\"/g, "\"").replace(/\\'/g, "'").replace(/\s+/g, " ").trim();
}

function interactionContentField(content, label) {
  const match = String(content || "").match(new RegExp(`(?:^|\\n)${label}:\\s*([^\\n]+)`, "i"));
  return match?.[1]?.trim() || "";
}

function interactionDedupeKey(message) {
  if (message?.role !== "interaction") return "";
  if (message.inputRequest) return `user-input:${message.inputRequest.mode}:${message.inputRequest.mode === "async" ? message.inputRequest.sourceId : JSON.stringify(message.inputRequest.questions)}`;
  const prompt = interactionContentField(message.content, "Prompt");
  const command = normalizeApprovalCommandForKey(interactionContentField(message.content, "Command"));
  const workdir = interactionContentField(message.content, "Workdir");
  const pathValue = interactionContentField(message.content, "Path");
  const content = String(message.content || "").replace(/\s+/g, " ").trim();
  return [message.approvalKind || "", prompt || content, command, pathValue, workdir].join("\n");
}

function preferredInteractionMessage(existing, candidate) {
  const existingIsLive = ["desktop-ipc", "app-server"].includes(existing?.source);
  const candidateIsLive = ["desktop-ipc", "app-server"].includes(candidate?.source);
  const display = String(candidate?.content || "").length < String(existing?.content || "").length ? candidate : existing;
  const live = candidateIsLive ? candidate : existingIsLive ? existing : null;
  if (!live) return display;
  if (live.source === "app-server" && live.inputRequest?.mode !== "async") return live;
  const inputReplyMode = existing.inputReplyMode === "follow-up" || candidate.inputReplyMode === "follow-up"
    ? "follow-up" : existing.inputReplyMode || candidate.inputReplyMode;
  return {
    ...display,
    source: live.source,
    requestId: live.requestId || display.requestId,
    approvalKind: live.approvalKind || display.approvalKind,
    canApprove: live.canApprove,
    availableDecisions: live.availableDecisions,
    hasAdditionalDecisions: live.hasAdditionalDecisions,
    ...(live.inputRequest ? { inputRequest: live.inputRequest, canRespond: live.canRespond } : {}),
    ...(inputReplyMode ? { inputReplyMode } : {}),
    requiresDesktopAction: Boolean(live.requiresDesktopAction || display.requiresDesktopAction),
    lineNumber: Math.min(existing.lineNumber || candidate.lineNumber || 0, candidate.lineNumber || existing.lineNumber || 0),
    timestamp: display.timestamp || live.timestamp
  };
}

function dedupeInteractionMessages(messages) {
  const byKey = new Map();
  const result = [];
  for (const message of messages) {
    const key = message.source === "app-server" && message.inputRequest?.mode !== "async"
      ? JSON.stringify(["live", message.requestId]) : interactionDedupeKey(message);
    if (!key) {
      result.push(message);
      continue;
    }
    const existingIndex = byKey.get(key);
    if (existingIndex === undefined) {
      byKey.set(key, result.length);
      result.push(message);
      continue;
    }
    result[existingIndex] = preferredInteractionMessage(result[existingIndex], message);
  }
  return result;
}

function messageSortCompare(a, b) {
  if (a.timestamp && b.timestamp) {
    const time = String(a.timestamp).localeCompare(String(b.timestamp));
    if (time) return time;
  }
  if (Number.isSafeInteger(a.sourceOffset) && Number.isSafeInteger(b.sourceOffset)) return a.sourceOffset - b.sourceOffset;
  return (a.lineNumber || 0) - (b.lineNumber || 0);
}

function normalizeMessageLimit(value) {
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit <= 0) return DEFAULT_MESSAGE_LIMIT;
  return Math.min(MAX_MESSAGE_LIMIT, Math.max(20, Math.floor(limit)));
}

function isImportantNoticeMessage(message) {
  if (message?.kind === "error") return true;
  const text = [message?.kind, message?.title, message?.content].filter(Boolean).join(" ").toLowerCase();
  return /\b(error|failed?|limit|quota|rate_limit|usage_limit|plan_limit)\b/.test(text);
}

function shouldAlwaysReturnMessage(message, status = {}) {
  if (!message) return false;
  if (message.requiresDesktopAction) return true;
  if (message.role === "interaction") return Boolean(status.interactionRequired && message.source === "desktop-ipc" && message.canApprove);
  if (message.role === "notice") return isImportantNoticeMessage(message);
  return false;
}

function isLowPriorityHiddenByDefaultMessage(message) {
  if (!message) return false;
  if (message.role === "tool") return true;
  if (message.role === "notice" && !isImportantNoticeMessage(message)) return true;
  return false;
}

function clientMessageKey(message) {
  return [
    message?.id,
    message?.requestId,
    message?.turnId,
    message?.lineNumber,
    message?.role,
    message?.timestamp,
    String(message?.content || "").slice(0, 120)
  ]
    .filter((value) => value !== undefined && value !== null && value !== "")
    .join(":");
}

function limitMessagesForClient(messages, status = {}, limit = DEFAULT_MESSAGE_LIMIT, historyStart = 0) {
  const normalizedLimit = normalizeMessageLimit(limit);
  // Tool calls and outputs never enter the response, including legacy cached data.
  const sorted = (Array.isArray(messages) ? messages : [])
    .filter((message) => ["user", "assistant", "interaction", "notice"].includes(message?.role))
    .slice().sort(messageSortCompare);
  const chat = sorted.filter((message) => message.role === "user" || message.role === "assistant");
  const tail = chat.slice(-normalizedLimit);
  const start = chat.length > normalizedLimit ? sorted.indexOf(tail[0]) : 0;
  const lowPriority = sorted.slice(start).filter(isLowPriorityHiddenByDefaultMessage).slice(-10);
  const recentLowPriorityKeys = new Set(lowPriority.map(clientMessageKey));
  const limited = sorted.filter((message, index) => {
    if (shouldAlwaysReturnMessage(message, status)) return true;
    if (index < start) return false;
    return !isLowPriorityHiddenByDefaultMessage(message) || recentLowPriorityKeys.has(clientMessageKey(message));
  });
  const offsets = tail.map((message) => message.sourceOffset).filter(Number.isSafeInteger);
  const cursor = chat.length > normalizedLimit && offsets.length ? Math.min(...offsets) : historyStart;
  return {
    messages: limited,
    hasMore: cursor > 0,
    nextBefore: cursor > 0 ? cursor : null,
    totalMessages: sorted.length,
    truncated: limited.length !== sorted.length,
    limit: normalizedLimit,
    limitUnit: "chat",
    omittedMessages: Math.max(0, sorted.length - limited.length)
  };
}

const NOTICE_TYPE_PATTERNS = [
  "notice",
  "notification",
  "toast",
  "banner",
  "alert",
  "warning",
  "error",
  "limit",
  "quota",
  "rate_limit",
  "usage_limit",
  "plan_limit"
];

function isNoticePayload(payload) {
  const output = String(payload?.output || "");
  if (payload?.type === "function_call_output" && /Rejected\(|rejected by user|require_escalated/i.test(output)) return true;
  const text = [
    payload?.type,
    payload?.method,
    payload?.name,
    payload?.event,
    payload?.kind,
    payload?.code,
    payload?.errorCode,
    payload?.payload?.type,
    payload?.payload?.code,
    payload?.params?.type,
    payload?.params?.code
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return NOTICE_TYPE_PATTERNS.some((pattern) => text.includes(pattern));
}

function noticeSeverity(payload, fallback = "info") {
  if (payload?.type === "function_call_output" && /Rejected\(|rejected by user/i.test(String(payload?.output || ""))) return "warning";
  const text = [
    fallback,
    payload?.level,
    payload?.severity,
    payload?.type,
    payload?.kind,
    payload?.code,
    payload?.errorCode,
    payload?.resultType,
    payload?.params?.level,
    payload?.payload?.level
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (text.includes("error") || text.includes("fail") || text.includes("limit") || text.includes("quota")) return "error";
  if (text.includes("warn")) return "warning";
  return fallback || "info";
}

function noticeTitle(payload, severity = "info") {
  if (payload?.type === "function_call_output" && /Rejected\(|rejected by user/i.test(String(payload?.output || ""))) return "Approval dismissed";
  const text = [
    payload?.title,
    payload?.params?.title,
    payload?.payload?.title,
    payload?.code,
    payload?.errorCode,
    payload?.type,
    payload?.kind
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (text.includes("limit") || text.includes("quota") || text.includes("rate")) return "Usage limit";
  if (severity === "error") return "Error";
  if (severity === "warning") return "Warning";
  return "Notice";
}

function noticeContent(payload) {
  if (payload?.type === "function_call_output" && payload?.output) return String(payload.output);
  const params = payload?.params || payload?.payload || {};
  const content = firstString(
    payload?.message,
    payload?.error,
    payload?.description,
    payload?.body,
    payload?.text,
    payload?.title,
    params?.message,
    params?.error,
    params?.description,
    params?.body,
    params?.text,
    params?.title
  );
  if (content) return content;
  return compact(redactLargePayloads(payload), 1800);
}

function messageFromNoticeEvent(timestamp, payload, meta = {}) {
  if (/(?:^|_)(?:call|call_output)$/.test(String(payload?.type || ""))) return null;
  if (!isNoticePayload(payload)) return null;
  const severity = noticeSeverity(payload);
  return {
    role: "notice",
    kind: severity,
    timestamp,
    ...meta,
    title: noticeTitle(payload, severity),
    content: noticeContent(payload)
  };
}

function recordNotice(threadId, { severity = "info", title = "", content = "", source = "server" } = {}) {
  if (!threadId || !content) return null;
  const notice = {
    id: randomUUID(),
    threadId: String(threadId),
    timestamp: new Date().toISOString(),
    role: "notice",
    kind: severity,
    title: title || noticeTitle({ type: severity }, severity),
    content: String(content).trim(),
    source,
    lineNumber: 2000000 + recentNotices.length
  };
  recentNotices.push(notice);
  if (recentNotices.length > 120) recentNotices.splice(0, recentNotices.length - 120);
  updateNotifier.mark({ threadIds: [threadId] });
  return notice;
}

function getRecentNoticeMessages(threadId) {
  const selectedThreadId = String(threadId || "");
  return recentNotices
    .filter((notice) => notice.threadId === selectedThreadId)
    .map((notice, index) => ({ ...notice, lineNumber: notice.lineNumber || 2000000 + index }));
}

function messageFromEvent(timestamp, payload, meta = {}) {
  if (payload?.type === "user_message") {
    return {
      role: "user",
      kind: "message",
      timestamp,
      ...meta,
      content: stripCodexDirectives(stripInjectedUserContext(payload.message)),
      images: Array.isArray(payload.images) ? payload.images : [],
      localImages: Array.isArray(payload.local_images) ? payload.local_images : []
    };
  }
  if (payload?.type === "agent_reasoning") {
    return {
      role: "assistant",
      kind: "reasoning",
      phase: "analysis",
      timestamp,
      ...meta,
      content: stripCodexDirectives(payload.text || payload.message)
    };
  }
  if (payload?.type === "agent_message") {
    return {
      role: "assistant",
      kind: "message",
      timestamp,
      ...meta,
      phase: payload.phase || "",
      content: stripCodexDirectives(payload.message)
    };
  }
  return null;
}

function messageFromResponseItem(timestamp, payload) {
  if (payload?.type === "reasoning") {
    const summary = Array.isArray(payload.summary)
      ? payload.summary.filter((part) => part?.type === "summary_text").map((part) => part.text || "").join("\n\n")
      : "";
    return { role: "assistant", kind: "reasoning", phase: "analysis", timestamp, content: stripCodexDirectives(summary) };
  }
  if (payload?.type === "message") {
    if (payload.role !== "user" && payload.role !== "assistant") return null;
    return {
      role: payload.role,
      kind: "message",
      phase: payload.phase || "",
      timestamp,
      content: stripCodexDirectives(payload.role === "user"
        ? stripInjectedUserContext(textFromContent(payload.content))
        : textFromContent(payload.content)),
      images: imagesFromContent(payload.content)
    };
  }
  return null;
}

function hasDisplayableMessageContent(message) {
  return Boolean(message?.content || message?.images?.length || message?.localImages?.length);
}

function isTurnEndEvent(payload) {
  return payload?.type === "task_complete" || payload?.type === "turn_aborted";
}

function createRolloutParseState(stat, nowMs) {
  return {
    eventMessages: [],
    fallbackMessages: [],
    reasoningEvents: [],
    reasoningFallbacks: [],
    interactionMessages: [],
    answeredInputIds: new Set(),
    noticeMessages: [],
    meta: {},
    contextUsage: null,
    lineNumber: 0,
    activeTurn: null,
    latestTurn: null,
    turns: [],
    openTurns: new Map(),
    lastEntryAtMs: Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : nowMs,
    assistantMessagesByTurn: new Map()
  };
}

function parseRolloutLine(line, state, sourceOffset) {
  state.lineNumber += 1;
  if (typeof line === "string" && !line.trim()) return;
  try {
    const entry = typeof line === "string" ? JSON.parse(line) : line;
    const entryAtMs = Date.parse(entry.timestamp);
    if (entry.payload?.type === "user_message" || (entry.payload?.type === "message" && entry.payload.role === "user")) {
      const text = entry.payload.message || textFromContent(entry.payload.content);
      for (const id of answeredUserInputIds(text)) state.answeredInputIds.add(id);
    }
    if (Number.isFinite(entryAtMs)) state.lastEntryAtMs = entryAtMs;
    if (entry.type === "session_meta") {
      state.meta = { ...state.meta, ...(entry.payload || {}) };
      return;
    }
    if (entry.type === "event_msg") {
      if (entry.payload?.type === "token_count") {
        const info = entry.payload.info;
        if (info) {
          const usedTokens = info.last_token_usage?.total_tokens;
          const contextWindow = info.model_context_window;
          state.contextUsage = Number.isFinite(usedTokens) && usedTokens >= 0 && Number.isFinite(contextWindow) && contextWindow > 0
            ? { usedTokens, contextWindow, usedPercent: Math.min(100, usedTokens / contextWindow * 100), updatedAt: entry.timestamp || null }
            : null;
        }
        return;
      }
      if (entry.payload?.type === "task_started") {
        const turn = {
          turnId: entry.payload.turn_id || null,
          startedAtMs: Number(entry.payload.started_at) ? Number(entry.payload.started_at) * 1000 : Date.parse(entry.timestamp),
          status: "inProgress"
        };
        state.activeTurn = turn;
        state.latestTurn = turn;
        if (turn.turnId) state.openTurns.set(turn.turnId, turn);
        return;
      }
      if (isTurnEndEvent(entry.payload)) {
        const turnId = entry.payload.turn_id || state.activeTurn?.turnId || null;
        const explicitDurationMs = entry.payload.duration_ms == null ? NaN : Number(entry.payload.duration_ms);
        const startedAtMs = state.openTurns.get(turnId)?.startedAtMs ?? (state.activeTurn?.turnId === turnId ? state.activeTurn?.startedAtMs : null);
        const completedAtMs = Number(entry.payload.completed_at) ? Number(entry.payload.completed_at) * 1000 : Date.parse(entry.timestamp);
        state.turns.push({
          turnId, startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
          completedAtMs: Number.isFinite(completedAtMs) ? completedAtMs : null,
          durationMs: Number.isFinite(explicitDurationMs) && explicitDurationMs >= 0 ? explicitDurationMs
            : Number.isFinite(startedAtMs) && Number.isFinite(completedAtMs) ? Math.max(0, completedAtMs - startedAtMs) : null,
          status: entry.payload.type === "task_complete" ? "completed" : "interrupted",
          timestamp: entry.timestamp, sourceOffset, lineNumber: state.lineNumber
        });
        if (turnId) state.openTurns.delete(turnId);
        if (!state.latestTurn || state.latestTurn.turnId === turnId) {
          state.latestTurn = { ...(state.latestTurn || { turnId, startedAtMs: null }), status: entry.payload.type === "task_complete" ? "completed" : "interrupted" };
        }
        if (state.activeTurn?.turnId === turnId) state.activeTurn = null;
        return;
      }
      const messageMeta = {
        turnId: state.activeTurn?.turnId || null,
        turnStartedAtMs: state.activeTurn?.startedAtMs || null
      };
      const interaction = messageFromInteractionEvent(entry.timestamp, entry.payload, messageMeta);
      if (hasDisplayableMessageContent(interaction)) {
        state.interactionMessages.push({ ...interaction, lineNumber: state.lineNumber, sourceOffset });
        return;
      }
      const notice = messageFromNoticeEvent(entry.timestamp, entry.payload, messageMeta);
      if (hasDisplayableMessageContent(notice)) {
        state.noticeMessages.push({ ...notice, lineNumber: state.lineNumber, sourceOffset });
        return;
      }
      const msg = messageFromEvent(entry.timestamp, entry.payload, messageMeta);
      if (hasDisplayableMessageContent(msg)) {
        const message = { ...msg, lineNumber: state.lineNumber, sourceOffset };
        if (message.kind === "reasoning") state.reasoningEvents.push(message);
        else state.eventMessages.push(message);
      }
      return;
    }
    if (entry.type === "response_item") {
      if (entry.payload?.type === "function_call_output") state.answeredInputIds.add(entry.payload.call_id);
      const messageMeta = {
        turnId: state.activeTurn?.turnId || null,
        turnStartedAtMs: state.activeTurn?.startedAtMs || null
      };
      const interaction = messageFromInteractionEvent(entry.timestamp, entry.payload, messageMeta);
      if (hasDisplayableMessageContent(interaction)) {
        state.interactionMessages.push({ ...interaction, lineNumber: state.lineNumber, sourceOffset });
        return;
      }
      if (/(?:^|_)(?:call|call_output)$/.test(String(entry.payload?.type || ""))) return;
      const notice = messageFromNoticeEvent(entry.timestamp, entry.payload);
      if (hasDisplayableMessageContent(notice)) {
        state.noticeMessages.push({ ...notice, lineNumber: state.lineNumber, sourceOffset });
        return;
      }
      const msg = messageFromResponseItem(entry.timestamp, entry.payload);
      if (!hasDisplayableMessageContent(msg)) return;
      Object.assign(msg, messageMeta, { turnId: entry.payload.internal_chat_message_metadata_passthrough?.turn_id
        || entry.payload.turn_id || messageMeta.turnId });
      if (msg.kind === "reasoning") state.reasoningFallbacks.push({ ...msg, lineNumber: state.lineNumber, sourceOffset });
      else state.fallbackMessages.push({ ...msg, lineNumber: state.lineNumber, sourceOffset });
    }
  } catch {
    state.fallbackMessages.push({
      role: "system",
      kind: "parse_error",
      timestamp: null,
      lineNumber: state.lineNumber, sourceOffset,
      content: `Could not parse JSONL line ${state.lineNumber}`
    });
  }
}

function rolloutResultFromState({ filePath, stat, nowMs, state, partial = false }) {
  const chatSource = state.eventMessages.length ? (state.fallbackMessages.length ? "mixed" : "event") : "response";
  const chatMessages = mergeRolloutMessages(state.eventMessages, state.fallbackMessages);
  applyTurnTiming(chatMessages, state.turns);
  const activeTurnLastUpdatedAtMs = state.activeTurn
    ? Math.max(state.activeTurn.startedAtMs || 0, state.lastEntryAtMs || 0, Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0)
    : null;
  const activeTurnStale = Boolean(state.activeTurn && nowMs - activeTurnLastUpdatedAtMs > ACTIVE_TURN_STALE_MS);
  const visibleActiveTurn = activeTurnStale ? null : state.activeTurn;
  const inputTurn = state.latestTurn?.status === "completed" ? state.latestTurn : visibleActiveTurn;
  for (const message of state.interactionMessages) {
    const input = message.inputRequest;
    const answered = input && (input.mode === "async"
      ? userInputAnswered(input, state.answeredInputIds)
      : state.answeredInputIds.has(input.callId));
    const targetTurn = input?.mode === "async" ? inputTurn : visibleActiveTurn;
    const currentInputTurn = targetTurn && (message.turnId
      ? message.turnId === targetTurn.turnId
      : !targetTurn.turnId && message.turnStartedAtMs != null && message.turnStartedAtMs === targetTurn.startedAtMs);
    message.requiresDesktopAction = Boolean(!answered && (input ? currentInputTurn : visibleActiveTurn && (!message.turnId || message.turnId === visibleActiveTurn.turnId)));
    if (input?.mode === "async") message.inputReplyMode = inputTurn?.status === "completed" ? "follow-up" : "steer";
  }
  const reasoningMessages = mergeRolloutMessages(state.reasoningEvents, state.reasoningFallbacks);
  const pendingInteractions = state.interactionMessages.filter((message) => message.requiresDesktopAction);
  const activeTurnWaitMs = visibleActiveTurn?.startedAtMs ? nowMs - visibleActiveTurn.startedAtMs : 0;
  return {
    chatSource,
    turns: state.turns,
    meta: state.meta,
    contextUsage: state.contextUsage,
    file: filePath,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    partial,
    status: {
      thinking: Boolean(visibleActiveTurn),
      turnId: visibleActiveTurn?.turnId || null,
      startedAtMs: visibleActiveTurn?.startedAtMs || null,
      interactionRequired: pendingInteractions.length > 0,
      possibleDesktopAttention: Boolean(visibleActiveTurn && pendingInteractions.length === 0 && activeTurnWaitMs > 45_000),
      staleTurn: activeTurnStale,
      staleTurnId: activeTurnStale ? state.activeTurn?.turnId || null : null,
      staleTurnLastUpdatedAtMs: activeTurnStale ? activeTurnLastUpdatedAtMs : null
    },
    messages: dedupeInteractionMessages([...chatMessages, ...reasoningMessages, ...pendingInteractions, ...state.noticeMessages]).sort(messageSortCompare)
  };
}

function mapRolloutHistoryLine(line) {
  try {
    const entry = JSON.parse(line);
    const payload = entry.payload;
    if (entry.type === "session_meta") return entry;
    if (!payload || typeof payload !== "object") return null;
    if (entry.type === "response_item" && payload.type === "reasoning") {
      // Never retain encrypted reasoning while scanning older byte windows.
      return { type: entry.type, timestamp: entry.timestamp, payload: { type: "reasoning", summary: payload.summary } };
    }
    if (entry.type === "response_item" && payload.type === "message") return entry;
    if (entry.type === "event_msg" && ["user_message", "agent_message", "agent_reasoning", "task_started", "task_complete", "turn_aborted", "token_count"].includes(payload.type)) return entry;
    if (!["event_msg", "response_item"].includes(entry.type)) return null;
    if (payload.type === "function_call_output") return { type: entry.type, timestamp: entry.timestamp, payload: { type: payload.type, call_id: payload.call_id } };
    if (isInteractionPayload(payload)) return entry;
    if (messageFromNoticeEvent(entry.timestamp, payload)) return entry;
    return null;
  } catch {
    return null;
  }
}

async function parseRolloutTail(filePath, stat, limit, nowMs, before = null) {
  const normalizedLimit = normalizeMessageLimit(limit);
  const maxBytes = Math.min(TAIL_ROLLOUT_MAX_BYTES, Math.max(TAIL_ROLLOUT_MIN_BYTES, normalizeMessageLimit(limit) * 24 * 1024));
  let entries = [];
  let cursor = before;
  let window;
  let result;
  do {
    window = await readRolloutHistoryWindow(filePath, { before: cursor, size: stat.size, files: stat.historyFiles, maxBytes, mapLine: mapRolloutHistoryLine });
    entries = window.entries.concat(entries);
    const state = createRolloutParseState(stat, nowMs);
    for (const { line, offset } of entries) parseRolloutLine(line, state, offset);
    result = rolloutResultFromState({ filePath, stat, nowMs, state, partial: window.startOffset > 0 });
    cursor = window.startOffset;
  } while (cursor > 0 && result.messages.filter((message) => message.role === "user" || message.role === "assistant").length < normalizedLimit);
  // Recover lifecycle starts only, within a fixed budget, without expanding the
  // displayed message window. This also works across paginated rollout files.
  const missingStarts = result.turns.filter((turn) => turn.durationMs == null);
  let lifecycleCursor = window.startOffset;
  let scanRemaining = 12 * 1024 * 1024;
  while (missingStarts.length && lifecycleCursor > 0 && scanRemaining > 0) {
    const older = await readRolloutHistoryWindow(filePath, {
      before: lifecycleCursor, size: stat.size, files: stat.historyFiles,
      maxBytes: Math.min(maxBytes, scanRemaining),
      mapLine: (line) => {
        try {
          const entry = JSON.parse(line);
          return entry.type === "event_msg" && entry.payload?.type === "task_started" ? entry : null;
        } catch { return null; }
      }
    });
    for (const { line: entry, offset } of older.entries.slice().reverse()) {
      for (let index = missingStarts.length - 1; index >= 0; index--) {
        const turn = missingStarts[index];
        if (offset >= turn.sourceOffset || (turn.turnId && entry.payload.turn_id !== turn.turnId)) continue;
        const start = Number(entry.payload.started_at) ? Number(entry.payload.started_at) * 1000 : Date.parse(entry.timestamp);
        if (!Number.isFinite(start) || !Number.isFinite(turn.completedAtMs)) continue;
        turn.startedAtMs = start;
        turn.durationMs = Math.max(0, turn.completedAtMs - start);
        missingStarts.splice(index, 1);
      }
    }
    const scanned = lifecycleCursor - older.startOffset;
    if (scanned <= 0) break;
    scanRemaining -= scanned;
    lifecycleCursor = older.startOffset;
  }
  applyTurnTiming(result.messages, result.turns);
  if (before == null && result.partial && !result.status.startedAtMs) {
    // The message window may omit task_started; reuse the sidebar's bounded
    // lifecycle reader without retaining or exposing tool records.
    const lifecycle = await threadStatusReader.read(filePath, nowMs);
    if (lifecycle.running === true) {
      result.status.thinking = true;
      result.status.turnId = lifecycle.turnId;
      result.status.startedAtMs = lifecycle.startedAtMs;
    }
  }
  return {
    ...result,
    historyStart: window.startOffset,
    historyFileId: stat.historyFileId || `${stat.dev}:${stat.ino}`
  };
}

async function rolloutHistoryStat(filePath) {
  const files = await rolloutHistoryFiles(filePath);
  const latest = files[files.length - 1];
  return {
    ...latest,
    size: latest.start + latest.size,
    mtimeMs: Math.max(...files.map((file) => file.mtimeMs)),
    historyFiles: files,
    // Changes to earlier segments shift offsets and must reset browser history.
    historyFileId: JSON.stringify(files.map((file, index) => [file.filePath, file.dev, file.ino,
      ...(index < files.length - 1 ? [file.size, file.mtimeMs] : [])]))
  };
}

async function parseRollout(filePath, { limit = DEFAULT_MESSAGE_LIMIT, preferTail = false } = {}) {
  const stat = preferTail ? await rolloutHistoryStat(filePath) : await fs.stat(filePath);
  const signature = `${stat.historyFileId || `${stat.dev}:${stat.ino}`}:${stat.size}:${stat.mtimeMs}:${preferTail ? normalizeMessageLimit(limit) : "full"}`;
  const cached = messageCache.get(filePath);
  const nowMs = Date.now();
  const cachedAgeMs = nowMs - (cached?.cachedAtMs || 0);
  if (cached?.signature === signature && (!cached.result?.status?.thinking || cachedAgeMs < ACTIVE_STATUS_CACHE_MS)) return cached.result;

  if (preferTail) {
    const result = await parseRolloutTail(filePath, stat, limit, nowMs);
    messageCache.set(filePath, { signature, result, cachedAtMs: nowMs });
    return result;
  }

  const state = createRolloutParseState(stat, nowMs);
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    parseRolloutLine(line, state);
  }

  const result = rolloutResultFromState({ filePath, stat, nowMs, state, partial: false });

  messageCache.set(filePath, { signature, result, cachedAtMs: nowMs });
  return result;
}

async function getMessages(id, { limit = DEFAULT_MESSAGE_LIMIT, before = null } = {}) {
  keepIpcWarm();
  const thread = await findThread(id);
  if (!thread) {
    const err = new Error("Thread not found");
    err.status = 404;
    throw err;
  }
  if (before == null) {
    const home = codexPaths().home;
    const rows = await getThreads();
    if (codexPaths().home !== home) {
      const error = new Error("Codex home changed; refresh the conversation.");
      error.status = 409;
      throw error;
    }
    const catalogThread = rows.find((row) => row.id === id);
    if (catalogThread) {
      const info = subagentInfo(catalogThread);
      const child = info.isSubagent ? childThreads([catalogThread], info.parentId)[0] : null;
      Object.assign(thread, { title: child?.title || thread.title,
        parentId: info.parentId, isSubagent: info.isSubagent });
    }
    thread.subagents = (await addThreadStatuses({ threads: childThreads(rows, id) })).threads;
  }
  const localInteractions = (appServerClients.get(id)?.pendingApprovals(id) || []).map((request, index) =>
    messageFromInteractionEvent(request.timestamp, { ...request, requestId: String(request.id) }, { source: "app-server", lineNumber: 1200000 + index })).filter(Boolean);
  const events = (codexIpcClient?.events || []).filter((event) => String(codexIpcClient.conversationIdFromMessage(event.message)) === String(id));
  const desktopInputState = desktopUserInputState(events);
  const pendingDesktopInputs = desktopPendingAsyncInputIds(desktopInputState);
  const pendingInput = (message) => !message.inputRequest
    || (message.source === "app-server" && message.inputRequest.mode === "blocking")
    || (!userInputSubmissions.has(JSON.stringify([codexPaths().home, id, String(message.requestId), message.turnId || ""]))
    && !userInputSubmissions.has(JSON.stringify([codexPaths().home, id, interactionDedupeKey(message)]))
    && !userInputResolved(message.inputRequest, message.requestId, events, desktopInputState));
  const ipcInteractions = [...(codexIpcClient?.getRecentInteractionMessages(id) || []), ...localInteractions].filter(pendingInput);
  const ipcNotices = codexIpcClient?.getRecentNoticeMessages(id) || [];
  const serverNotices = getRecentNoticeMessages(id);
  const liveMessages = [...ipcInteractions, ...ipcNotices, ...serverNotices];
  const rolloutPath = resolveRolloutPath(thread.rolloutPath);
  if (!rolloutPath || !existsSync(rolloutPath)) {
    const messages = dedupeInteractionMessages(liveMessages.filter((message) => message.inputRequest?.mode !== "async"
      || pendingDesktopInputs.has(message.inputRequest.sourceId)).map((message) => message.inputRequest?.mode === "async"
        ? { ...message, inputReplyMode: desktopAsyncInputReplyMode(desktopInputState) } : message)).sort(messageSortCompare);
    const limited = limitMessagesForClient(messages, { thinking: false, interactionRequired: messages.some((message) => message.requiresDesktopAction) }, limit);
    return {
      thread,
      meta: {},
      file: null,
      size: 0,
      mtimeMs: 0,
      status: {
        thinking: false,
        turnId: null,
        startedAtMs: null,
        interactionRequired: messages.some((message) => message.requiresDesktopAction),
        possibleDesktopAttention: false
      },
      ...limited
    };
  }
  if (before != null) {
    const stat = await rolloutHistoryStat(rolloutPath);
    const parsed = await parseRolloutTail(rolloutPath, stat, limit, Date.now(), before);
    // Historical approvals are not actionable; only the current poll supplies them.
    const visible = messageCache.get(rolloutPath)?.result;
    const known = new Set(visible?.historyFileId === stat.historyFileId
      ? visible.messages.filter((m) => m.sourceOffset < Number(before) && m.pairedOffset >= Number(before)).map((m) => m.sourceOffset) : []);
    const messages = parsed.messages.filter((message) => message.role !== "interaction" && !known.has(message.sourceOffset));
    return { thread, ...parsed, ...limitMessagesForClient(messages, {}, limit, parsed.historyStart) };
  }
  const parsed = await parseRollout(rolloutPath, { limit, preferTail: true });
  const owner = appServerClients.get(id)?.active.has(id);
  let shared = null;
  if (!owner && !thread.isSubagent && (parsed.status.thinking || parsed.status.staleTurnId) && ALLOW_WRITE) {
    const { home, version } = await refreshCodexHomeContext({ source: "shared-requests" });
    try {
      shared = await pendingSharedRequests(home, id, parsed.status.turnId || parsed.status.staleTurnId, () => assertSendHome(home, version));
    } catch {
      // A lost subscription must not prevent the user from reading history.
    }
    for (const request of shared || []) {
      const message = messageFromInteractionEvent(request.timestamp, { ...request, requestId: request.id },
        { source: "app-server", lineNumber: 1300000 + liveMessages.length });
      if (message) liveMessages.push(message);
    }
  }
  const status = {
    ...parsed.status,
    ...(shared?.length && parsed.status.staleTurnId ? { thinking: true, turnId: parsed.status.staleTurnId, staleTurn: false } : {}),
    interactionRequired: parsed.status?.interactionRequired || ipcInteractions.some((message) => message.requiresDesktopAction)
  };
  // IPC history is actionable only when the latest rollout also identifies the
  // question as unanswered. Normal output completion keeps that question pending.
  const pendingRolloutInputs = new Map(parsed.messages.filter((message) => message.inputRequest?.mode === "async").map((message) => [message.inputRequest.sourceId, message]));
  const currentLiveMessages = liveMessages.filter((message) => !message.inputRequest
    || (message.inputRequest.mode === "async" ? pendingRolloutInputs.has(message.inputRequest.sourceId)
      : !parsed.status.turnId || !message.turnId || message.turnId === parsed.status.turnId)).map((message) => message.inputRequest?.mode === "async"
        ? { ...message, inputReplyMode: pendingRolloutInputs.get(message.inputRequest.sourceId).inputReplyMode } : message);
  // A tool invocation in the rollout alone is not a live approval. An
  // authoritative App Server snapshot also retires resolved interactions.
  const native = owner || shared !== null;
  const history = parsed.messages.flatMap((message) => {
    if (!message.approvalKind && message.inputRequest?.mode !== "blocking") return [message];
    if (native) return [];
    if (currentLiveMessages.some((live) => interactionDedupeKey(live) === interactionDedupeKey(message))) return [];
    return [{ ...message, canApprove: false, canRespond: false, desktopOnly: true }];
  });
  const live = currentLiveMessages.filter((message) => !native || message.source !== "desktop-ipc"
    || (!message.approvalKind && message.inputRequest?.mode !== "blocking"));
  const messages = dedupeInteractionMessages([...history, ...live].filter(pendingInput)).sort(messageSortCompare);
  status.interactionRequired = messages.some((message) => message.requiresDesktopAction);
  const limited = limitMessagesForClient(messages, status, limit, parsed.historyStart);
  return {
    thread,
    ...parsed,
    status,
    ...limited
  };
}

function normalizeSendImages(images) {
  if (!Array.isArray(images)) return [];
  if (images.length > MAX_SEND_IMAGES) {
    const err = new Error(`Too many images. Maximum is ${MAX_SEND_IMAGES}.`);
    err.status = 400;
    throw err;
  }
  return images.map((image, index) => {
    const mimeType = String(image?.mimeType || "").trim().toLowerCase();
    const data = String(image?.data || "").replace(/^data:[^;]+;base64,/, "");
    const name = String(image?.name || `image-${index + 1}`).slice(0, 120);
    if (!SUPPORTED_SEND_IMAGE_MIME_TYPES.has(mimeType)) {
      const err = new Error("Unsupported image format. Use JPEG, PNG, or WebP.");
      err.status = 400;
      throw err;
    }
    if (!data || data.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) {
      const err = new Error("Invalid image data");
      err.status = 400;
      throw err;
    }
    const bytes = Buffer.from(data, "base64");
    const validation = validateSendImageBytes(bytes, mimeType);
    if (bytes.byteLength > MAX_SEND_IMAGE_BYTES) {
      const err = new Error(`Image is too large. Maximum is ${Math.round(MAX_SEND_IMAGE_BYTES / 1024 / 1024)} MB.`);
      err.status = 400;
      throw err;
    }
    return { name, mimeType, data, size: bytes.byteLength, width: validation.width, height: validation.height };
  });
}

function invalidImage(message = "Invalid image data") {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function validateSendImageBytes(bytes, mimeType) {
  if (!Buffer.isBuffer(bytes) || bytes.byteLength < MIN_SEND_IMAGE_BYTES) {
    throw invalidImage("Invalid image: image data is too small.");
  }
  const dimensions =
    mimeType === "image/jpeg"
      ? jpegDimensions(bytes)
      : mimeType === "image/png"
        ? pngDimensions(bytes)
        : mimeType === "image/webp"
          ? webpDimensions(bytes)
          : null;
  if (!dimensions) {
    throw invalidImage("Invalid image: file content does not match its image type.");
  }
  const { width, height } = dimensions;
  const pixels = width * height;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < MIN_SEND_IMAGE_EDGE ||
    height < MIN_SEND_IMAGE_EDGE ||
    width > MAX_SEND_IMAGE_EDGE ||
    height > MAX_SEND_IMAGE_EDGE ||
    pixels > MAX_SEND_IMAGE_PIXELS
  ) {
    throw invalidImage(
      `Invalid image: dimensions must be ${MIN_SEND_IMAGE_EDGE}-${MAX_SEND_IMAGE_EDGE}px per side and under ${Math.round(MAX_SEND_IMAGE_PIXELS / 1_000_000)}MP.`
    );
  }
  return dimensions;
}

function pngDimensions(bytes) {
  const signature = "89504e470d0a1a0a";
  if (bytes.byteLength < 33 || bytes.subarray(0, 8).toString("hex") !== signature) return null;
  if (bytes.subarray(12, 16).toString("ascii") !== "IHDR") return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return { width, height };
}

function jpegDimensions(bytes) {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return null;
    let marker = bytes[offset + 1];
    while (marker === 0xff) {
      offset += 1;
      marker = bytes[offset + 1];
    }
    offset += 2;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > bytes.byteLength) return null;
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) return null;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (segmentLength < 7) return null;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      return { width, height };
    }
    offset += segmentLength;
  }
  return null;
}

function webpDimensions(bytes) {
  if (bytes.byteLength < 30 || bytes.subarray(0, 4).toString("ascii") !== "RIFF" || bytes.subarray(8, 12).toString("ascii") !== "WEBP") {
    return null;
  }
  const chunk = bytes.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X" && bytes.byteLength >= 30) {
    return {
      width: 1 + bytes.readUIntLE(24, 3),
      height: 1 + bytes.readUIntLE(27, 3)
    };
  }
  if (chunk === "VP8 " && bytes.byteLength >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return {
      width: bytes.readUInt16LE(26) & 0x3fff,
      height: bytes.readUInt16LE(28) & 0x3fff
    };
  }
  if (chunk === "VP8L" && bytes.byteLength >= 25 && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1
    };
  }
  return null;
}

let modelCatalogCache = null;
async function getModels(threadId = "") {
  const { home, version } = await refreshCodexHomeContext({ force: true, source: "models" });
  if (!modelCatalogCache || modelCatalogCache.home !== home || Date.now() - modelCatalogCache.at > 60000) {
    const models = await readModelCatalog({ cli: CODEX_CLI, home, cwd: home });
    if ((await refreshCodexHomeContext({ force: true })).version !== version) throw Object.assign(new Error("Codex home changed; refresh the model list."), { status: 409 });
    modelCatalogCache = { home, at: Date.now(), models };
  }
  const models = modelCatalogCache.models;
  let settings = {};
  if (threadId) {
    const thread = await findThread(threadId);
    if (!thread) throw Object.assign(new Error("Thread not found"), { status: 404 });
    settings = mergeModelSettings({}, thread);
    if (!settings.model || !settings.effort) {
      try {
        const fallback = await readRolloutModelSettings(resolveRolloutPath(thread.rolloutPath));
        settings = mergeModelSettings(fallback, settings);
      } catch {
        // Missing or unreadable rollouts do not prevent catalog discovery.
      }
    }
    try {
      const client = getCodexIpcClient();
      await client.ensureReady();
      if (client.protocol.versions["thread-follower-read-model-settings"] != null) {
        const result = await client.request("thread-follower-read-model-settings", { hostId: "local", conversationId: threadId }, { timeoutMs: 3000 });
        if (result.result?.settings) {
          settings = mergeModelSettings(settings, result.result.settings);
        }
      }
    } catch {
      // A background conversation may have no Desktop owner; retain known metadata.
    }
    try {
      const shared = await readSharedThreadSettings(home, threadId);
      if (shared) settings = mergeModelSettings(settings, shared);
    } catch {
      // The local database remains usable if a shared peer disconnects.
    }
  }
  if ((await refreshCodexHomeContext({ force: true, source: "models" })).version !== version) {
    throw Object.assign(new Error("Codex home changed; refresh the model list."), { status: 409 });
  }
  return { models, settings };
}

async function sendToCodex(text, threadId, images = [], { newThread = false, projectId = "", model, effort,
  steer = false, expectedTurnId, allowQueue = false, answerHome, answerVersion } = {}) {
  const { home, version } = await refreshCodexHomeContext({ source: "send" });
  if (answerHome && (answerHome !== home || (answerVersion != null && answerVersion !== version))) throw Object.assign(new Error("Codex home changed. Refresh the conversation."), { status: 409 });
  if (!ALLOW_WRITE) {
    const err = new Error("Read-only mode is enabled. Restart without --readonly to send messages to Codex Desktop.");
    err.status = 403;
    throw err;
  }
  const trimmed = String(text || "").trim();
  const normalizedImages = normalizeSendImages(images);
  if (!trimmed && !normalizedImages.length) {
    const err = new Error("Message is empty");
    err.status = 400;
    throw err;
  }
  // Question answers are validated individually before adding the question text and reply envelope.
  if (!answerHome && trimmed.length > 12000) {
    const err = new Error("Message is too long");
    err.status = 400;
    throw err;
  }
  if (desktopUserInput(trimmed).some((item) => item.type === "skill")) {
    const skillThreadId = newThread ? null : threadId || (await getThreads())[0]?.id;
    const catalog = await getSkills(skillThreadId, newThread ? projectId : "");
    assertAvailableSkillReferences(trimmed, catalog.skills);
  }
  const settings = !steer && (model != null || effort != null)
    ? validateModelSettings({ model, effort }, (await getModels()).models) : {};
  if (newThread) {
    if (normalizedImages.length) {
      const err = new Error("Starting a new Codex conversation with images from the web is not supported yet. Create the conversation with text first, then send images in the new thread.");
      err.status = 409;
      throw err;
    }
    const project = projectId ? await resolveNewThreadProject(projectId) : null;
    await assertSendHome(home, version);
    const result = await startNewCodexThread(trimmed, project, settings, version);
    threadsCache = null;
    return {
      ok: true,
      mode: result.source || "desktop-ipc",
      threadId: result.threadId,
      images: [],
      turnId: result.turnId,
      fallbackReason: result.fallbackReason || null,
      sent: true,
      sentAt: new Date().toISOString()
    };
  }

  const targetThreadId = threadId || (await getThreads())[0]?.id;
  if (!targetThreadId) {
    const err = new Error("No target thread selected");
    err.status = 400;
    throw err;
  }
  const targetThread = await findThread(targetThreadId);
  if (!targetThread) {
    const err = new Error("Thread not found");
    err.status = 404;
    throw err;
  }

  if (targetThread.isSubagent || (targetThread.threadSource && subagentInfo(targetThread).isSubagent)) {
    throw Object.assign(new Error("Subagent conversations are read-only."), { status: 403 });
  }
  const key = JSON.stringify([home, targetThreadId]);
  if (threadSendsInFlight.has(key)) {
    throw Object.assign(new Error("A message is already being submitted for this conversation."), { status: 409 });
  }
  threadSendsInFlight.add(key);
  try {
    const input = desktopUserInput(trimmed, normalizedImages);
    const localFirst = appServerClients.has(targetThreadId) || (!steer && await isAppServerThread(targetThread));
    const result = await deliverThreadInput({
      threadId: targetThreadId, input, settings, steer, expectedTurnId, allowQueue, localFirst,
      assertHome: () => assertSendHome(home, version),
      steerShared: () => steerSharedTurn(home, targetThreadId, input, expectedTurnId, () => assertSendHome(home, version)),
      startQueuedTurn: (entry) => startSharedQueuedTurn(home, targetThreadId, entry, () => assertSendHome(home, version)),
      sendDesktop: async () => {
        const ipc = getCodexIpcClient();
        await ipc.ensureReady();
        await assertSendHome(home, version);
        const method = steer ? "thread-follower-steer-turn" : "thread-follower-start-turn";
        if (ipc.protocol.detected && ipc.protocol.versions[method] == null) {
          throw Object.assign(new Error("Desktop does not expose the requested send method."), { desktopIpcUnavailable: true });
        }
        return steer ? ipc.request(method, desktopSteerTurnParams(
          targetThreadId, input, randomUUID(), { text: trimmed, cwd: targetThread.cwd }
        )) : ipc.startTurn(targetThreadId, trimmed, normalizedImages, settings);
      },
      openLegacyOwner: async () => {
        const openedAt = Date.now();
        await openCodexUrl(`codex://threads/${encodeURIComponent(targetThreadId)}`);
        await getCodexIpcClient().waitForConversationEvent(targetThreadId, { sinceMs: openedAt, timeoutMs: 6000 });
      },
      validateLocal: async (desktopError) => {
        if (!targetThread.rolloutPath && desktopError && isNoOpenOwnerError(desktopError)) {
          throw Object.assign(new Error("Desktop has no open receiver for this conversation."), { status: 409, needsDesktopOwner: true });
        }
        if (!appServerClients.has(targetThreadId)) {
          await checkLocalThreadFallback(targetThread, home, desktopError || Object.assign(new Error("Cannot verify the local conversation."), { status: 409 }));
        }
      },
      openLocal: async () => {
        await assertSendHome(home, version);
        return getLocalAppServerClient(home, targetThreadId);
      }
    });
    return { ok: true, ...result, threadId: targetThreadId,
      images: normalizedImages.map(({ name, mimeType, size }) => ({ name, mimeType, size })),
      sentAt: new Date().toISOString() };
  } catch (error) {
    if (!error.canQueue && codexPaths().home === home) recordNotice(targetThreadId, { severity: "error", title: "Send failed", content: error.message, source: "send" });
    throw error;
  } finally {
    threadSendsInFlight.delete(key);
  }
}

async function assertSendHome(home, version) {
  const current = await refreshCodexHomeContext({ source: "send", force: true });
  if (current.home !== home || (version != null && version !== current.version)) {
    throw Object.assign(new Error("Codex home changed; refresh before sending."), { status: 409 });
  }
}

async function checkLocalThreadFallback(thread, home, desktopError) {
  await assertSendHome(home);
  const relative = path.relative(home, resolveRolloutPath(thread.rolloutPath) || home);
  if (!relative.startsWith(`sessions${path.sep}`) || isArchivedThread(thread)) throw desktopError;

  const [filePath, realHome] = await Promise.all([
    fs.realpath(path.join(home, relative)).catch(() => null),
    fs.realpath(home)
  ]);
  if (!filePath?.startsWith(path.join(realHome, "sessions") + path.sep)) throw desktopError;
  const metadata = await sessionMetadataReader.read(filePath);
  if (metadata.id !== thread.id || subagentInfo(metadata).isSubagent || subagentInfo(thread).isSubagent) throw desktopError;
}

function conversationIdFromStartConversation(response) {
  const result = response?.result;
  if (typeof result === "string" && result) return result;
  return firstString(result?.conversationId, result?.threadId, result?.id, response?.conversationId, response?.threadId, response?.id);
}

function turnIdFromStartConversation(response) {
  const result = response?.result;
  return firstString(result?.turn?.id, result?.turnId, result?.turn_id, response?.turnId, response?.turn_id);
}

async function getLocalAppServerClient(home = codexPaths().home, threadId = "") {
  let client = appServerClients.get(threadId);
  if (client?.closing) await client.exited;
  if (!client || client.closed || client.failure) {
    if (client) await client.close();
    if (codexPaths().home !== home) throw Object.assign(new Error("Codex home changed; refresh before sending."), { status: 409 });
    const options = {
      cli: CODEX_CLI, home, cwd: process.cwd(),
      onChange: (id) => {
        if (id && codexPaths().home === home) updateNotifier.mark({ threads: true, threadIds: [id] });
      },
      onNotice: (id, content) => {
        if (codexPaths().home === home) recordNotice(id, { severity: "error", title: "Codex execution failed", content, source: "app-server" });
      }
    };
    // New conversations start on Desktop's own server when possible, so
    // Desktop receives thread/started without a synthetic unarchive event.
    const endpoint = !threadId && await verifiedSharedSocket(home);
    if (endpoint) client = await AppServerThreadClient.connectShared(endpoint, options);
    if (!client || client.failure || client.closed) client = new AppServerThreadClient(options);
    if (threadId) {
      appServerClients.set(threadId, client);
      const registered = client;
      void client.exited.then(() => { if (appServerClients.get(threadId) === registered) appServerClients.delete(threadId); });
    }
  }
  return client;
}

async function isAppServerThread(thread) {
  if (appServerThreadIds.has(thread.id)) return true;
  const filePath = resolveRolloutPath(thread.rolloutPath);
  return (await sessionMetadataReader.read(filePath)).originator === "codex_lan_companion";
}

async function startNewCodexThread(text, project = null, settings = {}, version) {
  const home = codexPaths().home;
  if (project?.codexHome && project.codexHome !== home) {
    const error = new Error("Codex home changed; refresh the project list before sending.");
    error.status = 409;
    throw error;
  }
  const client = getCodexIpcClient();
  try {
    await client.ensureReady();
  } catch {
    return startNewCodexThreadViaAppServer(text, project, home, settings, version);
  }
  // Modern Desktop has removed the legacy creation method. Do not wait for
  // request discovery to time out when the installed protocol proves it absent.
  if (client.protocol.detected && client.protocol.versions["thread-follower-start-turn"] !== 1
    && !Object.hasOwn(client.protocol.versions, "start-conversation")) {
    return startNewCodexThreadViaAppServer(text, project, home, settings, version);
  }
  try {
    await assertSendHome(home, version);
    const response = await client.startConversation(text, [], project, settings);
    const threadId = conversationIdFromStartConversation(response);
    if (!threadId) throw new Error("Codex Desktop did not confirm the new conversation ID. Check Desktop before sending again.");
    return { threadId, turnId: turnIdFromStartConversation(response), source: "desktop-ipc" };
  } catch (error) {
    // A timeout can hide successful creation; never retry that request.
    if (!/^(no-client-found|request-version-mismatch|method-not-found)$/.test(error.message || "")) throw error;
    return startNewCodexThreadViaAppServer(text, project, home, settings, version);
  }
}

async function startNewCodexThreadViaAppServer(text, project = null, home = codexPaths().home, settings = {}, version) {
  const startedAt = Date.now();
  const assertHome = async () => {
    const current = await refreshCodexHomeContext({ source: "new-thread", force: true });
    if (current.home !== home || (version != null && current.version !== version)) {
      const error = new Error("Codex home changed; refresh before sending. No message was sent.");
      error.status = 409;
      throw error;
    }
  };
  let threadId = "";
  let client;
  let firstMessagePersisted = false;
  try {
    await assertHome();
    client = await getLocalAppServerClient(home);
    await assertHome();
    const created = await client.createThread({
      cwd: project?.rootPaths[0] || process.cwd(),
      workspaceRoots: project?.rootPaths || [process.cwd()],
      projectId: project && !project.id.startsWith("root:") ? project.id : undefined
    });
    threadId = created.threadId;
    appServerClients.set(threadId, client);
    const registered = client;
    void client.exited.then(() => {
      if (appServerClients.get(threadId) !== registered) return;
      appServerClients.delete(threadId);
      if (firstMessagePersisted) notifyDesktopThreadAvailable(threadId, home);
    });
    appServerThreadIds.add(threadId);
    threadAccountCache = null;
    threadsCache = null;
    const createdAt = Date.now();
    await assertHome();
    const response = await client.startFirstTurn(threadId, desktopUserInput(text), settings);
    firstMessagePersisted = response.firstMessagePersisted === true;
    threadAccountCache = null;
    if (firstMessagePersisted) notifyDesktopThreadAvailable(threadId, home);
    logInfo(`[new-thread] app-server create=${createdAt - startedAt}ms submit=${Date.now() - createdAt}ms total=${Date.now() - startedAt}ms previewReady=${firstMessagePersisted}`);
    return { threadId, turnId: response.turn?.id || null, source: client.socket ? "app-server-shared" : "app-server" };
  } catch (error) {
    if (client && (error.status !== 504 || !threadId)) await client.close();
    if (codexPaths().home === home && (version == null || codexHomeState.version === version) && (threadId || error.threadId)) {
      error.threadId = threadId || error.threadId;
      error.status ||= 503;
      error.message = `The conversation was created, but its first message could not be confirmed. Check its messages before sending again. ${error.message}`;
    } else {
      delete error.threadId;
    }
    throw error;
  }
}

function notifyDesktopThreadAvailable(threadId, home) {
  if (codexPaths().home !== home) return;
  try {
    if (codexIpcClient?.notifyThreadAvailable(threadId)) logInfo("[desktop:list-refresh] Thread metadata notification sent.");
  } catch {
    // List notification is best effort and must never fail or delay a send.
    logInfo("[desktop:list-refresh] Desktop list notification unavailable; waiting for its normal sync.");
  }
}

async function openCodexUrl(url) {
  await new Promise((resolve, reject) => {
    const args = String(url || "").startsWith("codex://") ? ["-b", "com.openai.codex", url] : [url];
    execFile("open", args, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function isNoOpenOwnerError(error) {
  const message = String(error?.message || "");
  return message === "no-client-found" || message.includes("thread-role-timeout");
}

async function writableThread(threadId) {
  if (!ALLOW_WRITE) throw Object.assign(new Error("Read-only mode is enabled."), { status: 403 });
  if (!threadId || typeof threadId !== "string") throw Object.assign(new Error("Select a conversation."), { status: 400 });
  const { home, version } = await refreshCodexHomeContext({ force: true, source: "control" });
  const thread = await findThread(threadId);
  if (!thread) throw Object.assign(new Error("Thread not found"), { status: 404 });
  if (isArchivedThread(thread) || subagentInfo(thread).isSubagent) {
    throw Object.assign(new Error("This conversation is read-only."), { status: 403 });
  }
  const assertHome = () => assertSendHome(home, version);
  await assertHome();
  return { home, thread, assertHome };
}

async function compactCodex(threadId) {
  const { home, thread, assertHome } = await writableThread(threadId);
  const key = JSON.stringify([home, threadId]);
  if (threadSendsInFlight.has(key) || appServerClients.get(threadId)?.active.has(threadId)) {
    throw Object.assign(new Error("Wait for the current turn to finish before compacting."), { status: 409 });
  }
  threadSendsInFlight.add(key);
  let client;
  try {
    await checkLocalThreadFallback(thread, home, Object.assign(new Error("Cannot verify the local conversation."), { status: 409 }));
    if (await compactSharedThread(home, threadId, assertHome)) {
      return { ok: true, threadId, mode: "app-server-shared" };
    }
    await assertHome();
    client = await getLocalAppServerClient(home, threadId);
    try {
      await client.resumeThread(threadId);
    } catch (error) {
      if (/already has an active writer/i.test(error.message)) {
        throw Object.assign(new Error("Use /compact in Desktop or start Desktop in shared mode."), { status: 409, desktopOnly: true });
      }
      throw error;
    }
    await assertHome();
    await client.compact(threadId);
    return { ok: true, threadId, mode: "app-server" };
  } finally {
    threadSendsInFlight.delete(key);
    if (client && !client.active.size && !client.pendingThreadPreviews.size) await client.close();
  }
}

async function interruptCodex(threadId, expectedTurnId) {
  const { home, assertHome } = await writableThread(threadId);
  const local = appServerClients.get(threadId);
  let mode;
  if (local?.active.has(threadId)) {
    if (expectedTurnId && local.active.get(threadId) !== expectedTurnId) {
      throw Object.assign(new Error("The active turn changed. Refresh the conversation."), { status: 409 });
    }
    await local.interrupt(threadId);
    mode = "app-server";
  } else if (await interruptSharedTurn(home, threadId, expectedTurnId, assertHome)) {
    mode = "app-server-shared";
  } else {
    const ipc = getCodexIpcClient();
    try {
      await ipc.ensureReady();
      if (ipc.protocol.detected && ipc.protocol.versions["thread-follower-interrupt-turn"] == null) {
        throw Object.assign(new Error("Unsupported"), { desktopIpcUnavailable: true });
      }
      await assertHome();
      await ipc.interruptTurn(threadId, expectedTurnId);
      mode = "desktop-ipc";
    } catch (error) {
      if (!isNoOpenOwnerError(error) && !error.desktopIpcUnavailable) throw error;
      throw Object.assign(new Error("Stop this task in Desktop or start Desktop in shared mode."), { status: 409 });
    }
  }
  return { ok: true, mode, threadId, interruptedAt: new Date().toISOString() };
}

function normalizeApprovalDecision(value) {
  const text = String(value || "").trim();
  if (["accept", "approve", "yes", "true"].includes(text)) return "accept";
  if (["acceptForSession", "approve-for-session", "always", "session"].includes(text)) return "acceptForSession";
  if (["decline", "deny", "no", "false"].includes(text)) return "decline";
  if (text === "cancel") return "cancel";
  const err = new Error("Unknown approval decision");
  err.status = 400;
  throw err;
}

function approvalDecisionCandidates(value) {
  const normalized = normalizeApprovalDecision(value);
  if (normalized === "accept") return ["accept", "approve"];
  if (normalized === "acceptForSession") return ["acceptForSession", "approve_for_session", "approveForSession", "accept_for_session"];
  if (normalized === "decline") return ["decline", "deny"];
  return [normalized];
}

function approvalDecisionCandidatesForRequest(value, liveRequest) {
  const normalized = normalizeApprovalDecision(value);
  const options = Array.isArray(liveRequest?.availableDecisions) ? liveRequest.availableDecisions : [];
  const matches = options
    .map((option) => (typeof option === "string" ? option : firstString(option?.id, option?.value, option?.action, option?.label, option?.title)))
    .filter(Boolean)
    .filter((option) => {
      try {
        return normalizeApprovalDecision(option) === normalized;
      } catch {
        return false;
      }
    });
  return [...new Set([...matches, ...approvalDecisionCandidates(value)])];
}

function approvalKindFromMethod(method) {
  const text = String(method || "").toLowerCase();
  if (text.includes("file")) return "file";
  if (text.includes("permission")) return "permission";
  if (text.includes("command") || text.includes("execution") || text.includes("exec") || text.includes("terminal")) return "command";
  return "";
}

function approvalMethodForKind(kind) {
  if (kind === "file") return "thread-follower-file-approval-decision";
  if (kind === "permission") return "thread-follower-permissions-request-approval-response";
  return "thread-follower-command-approval-decision";
}

function approvalMethodCandidatesForKind(kind) {
  if (kind === "file") {
    return [
      { method: "thread-follower-file-approval-decision", mode: "follower" },
      { method: "reply-with-file-change-approval-decision", mode: "direct" }
    ];
  }
  if (kind === "permission") {
    return [
      { method: "thread-follower-permissions-request-approval-response", mode: "follower" },
      { method: "reply-with-permissions-request-approval-response", mode: "direct" }
    ];
  }
  return [
    { method: "thread-follower-command-approval-decision", mode: "follower" },
    { method: "reply-with-command-execution-approval-decision", mode: "direct" }
  ];
}

function approvalAvailableDecisions(payload) {
  const params = payload?.params || payload?.payload || {};
  const request = payload?.request || params?.request || {};
  return (
    (Array.isArray(payload?.available_decisions) && payload.available_decisions) ||
    (Array.isArray(payload?.availableDecisions) && payload.availableDecisions) ||
    (Array.isArray(params?.available_decisions) && params.available_decisions) ||
    (Array.isArray(params?.availableDecisions) && params.availableDecisions) ||
    (Array.isArray(request?.available_decisions) && request.available_decisions) ||
    (Array.isArray(request?.availableDecisions) && request.availableDecisions) ||
    (Array.isArray(payload?.options) && payload.options) ||
    (Array.isArray(params?.options) && params.options) ||
    (Array.isArray(request?.options) && request.options) ||
    []
  );
}

function visitObjects(value, visitor, depth = 0, seen = new Set()) {
  if (!value || typeof value !== "object" || depth > 10 || seen.has(value)) return null;
  seen.add(value);
  const result = visitor(value);
  if (result) return result;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = visitObjects(item, visitor, depth + 1, seen);
      if (found) return found;
    }
    return null;
  }
  for (const child of Object.values(value)) {
    const found = visitObjects(child, visitor, depth + 1, seen);
    if (found) return found;
  }
  return null;
}

function findLiveApprovalRequest(threadId, fallbackRequestId) {
  const selectedThreadId = String(threadId || "");
  const fallback = String(fallbackRequestId || "");
  const events = codexIpcClient?.events || [];
  const candidates = [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    const messageThreadId =
      event.message?.conversationId ||
      event.message?.conversation_id ||
      event.message?.threadId ||
      event.message?.thread_id ||
      event.message?.params?.conversationId ||
      event.message?.params?.conversation_id ||
      event.message?.params?.threadId ||
      event.message?.params?.thread_id ||
      "";
    if (selectedThreadId && (!messageThreadId || String(messageThreadId) !== selectedThreadId)) continue;
    const found = interactionPayloadsFromIpcMessage(event.message)
      .map((object) => {
        const methodText = String(object.method || object.type || object.name || "");
        const id = interactionRequestId(object);
        const kind = approvalKindFromPayload(object) || approvalKindFromMethod(methodText);
        if (!id || !kind) return null;
        return {
          requestId: id,
          kind,
          method: methodText,
          availableDecisions: approvalAvailableDecisions(object),
          priority: interactionPayloadPriority(object)
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.priority - b.priority);
    candidates.push(...found);
  }
  return candidates.find((candidate) => fallback && candidate.requestId === fallback) || candidates[0] || null;
}

async function respondToApproval({ threadId, requestId, turnId, decision, approvalKind } = {}) {
  const { home, assertHome } = await writableThread(threadId);
  if (requestId == null || !String(requestId)) throw Object.assign(new Error("Select a pending request."), { status: 400 });
  const normalizedDecision = normalizeApprovalDecision(decision);
  const targetThreadId = threadId;
  const receipt = (mode) => ({ ok: true, mode, threadId, requestId, decision: normalizedDecision, approvalKind, decidedAt: new Date().toISOString() });
  const localClient = appServerClients.get(threadId);
  const local = localClient?.pendingApprovals(threadId).find((request) => String(request.id) === String(requestId));
  if (local) {
    if (local.params.turnId && local.params.turnId !== turnId) throw Object.assign(new Error("The approval turn changed."), { status: 409 });
    await localClient.respondToApproval(threadId, requestId, normalizedDecision);
    return receipt("app-server");
  }
  if (String(requestId).startsWith("shared:")) {
    const method = { command: "item/commandExecution/requestApproval", file: "item/fileChange/requestApproval",
      permission: "item/permissions/requestApproval" }[approvalKind];
    if (!method || !turnId) throw Object.assign(new Error("Refresh the pending approval."), { status: 409 });
    await respondSharedRequest(home, threadId, turnId, requestId, method, (request) => approvalResult(request, normalizedDecision), assertHome);
    return receipt("app-server-shared");
  }
  const liveRequest = findLiveApprovalRequest(threadId, requestId);
  if (!liveRequest || String(liveRequest.requestId) !== String(requestId)) {
    throw Object.assign(new Error("Approval is no longer pending. Refresh the conversation."), { status: 409 });
  }
  const ipc = getCodexIpcClient();
  await ipc.ensureReady();
  await assertHome();
  const decisionCandidates = approvalDecisionCandidatesForRequest(decision, liveRequest);
  const resolvedRequestId = liveRequest?.requestId || String(requestId || "");
  const resolvedKind = liveRequest?.kind || String(approvalKind || "command");
  if (!resolvedRequestId) {
    const err = new Error("No approval request id found");
    err.status = 400;
    throw err;
  }

  const methodCandidates = approvalMethodCandidatesForKind(resolvedKind);
  const paramsForDecision = (candidate, mode) => {
    const base =
      resolvedKind === "permission"
        ? { conversationId: targetThreadId, requestId: resolvedRequestId, response: candidate }
        : { conversationId: targetThreadId, requestId: resolvedRequestId, decision: candidate };
    return mode === "follower" ? { hostId: "local", ...base } : base;
  };
  try {
    let lastError = null;
    for (const { method, mode } of methodCandidates) {
      for (const candidate of decisionCandidates) {
        try {
          await ipc.request(method, paramsForDecision(candidate, mode));
          lastError = null;
          break;
        } catch (error) {
          if (!/^(no-client-found|request-version-mismatch|method-not-found|invalid-params)$/.test(error.message)) throw error;
          lastError = error;
        }
      }
      if (!lastError) break;
    }
    if (lastError) throw lastError;
  } catch (error) {
    recordNotice(targetThreadId, {
      severity: "error",
      title: "Approval failed",
      content: `${error.message || "Codex Desktop rejected the approval decision."}\n\nMethods: ${methodCandidates.map((item) => item.method).join(", ")}\n\nRequest: ${resolvedRequestId}\n\nTried: ${decisionCandidates.join(", ")}`,
      source: "approval"
    });
    throw error;
  }
  return {
    ok: true,
    mode: "desktop-ipc",
    threadId: targetThreadId,
    requestId: resolvedRequestId,
    decision: normalizedDecision,
    approvalKind: resolvedKind,
    decidedAt: new Date().toISOString()
  };
}

async function respondToUserInput({ threadId, requestId, turnId, answers, allowQueue } = {}) {
  if (!ALLOW_WRITE) throw Object.assign(new Error("Read-only mode is enabled."), { status: 403 });
  if (typeof threadId !== "string" || typeof requestId !== "string" || !threadId || !requestId) {
    throw Object.assign(new Error("Select a conversation and a pending input request."), { status: 400 });
  }
  const scope = await refreshCodexHomeContext({ source: "user-input", force: true });
  const home = codexPaths().home;
  const key = JSON.stringify([home, threadId, requestId]);
  if (userInputInFlight.has(key)) throw Object.assign(new Error("This answer was already submitted or is being submitted."), { status: 409 });
  userInputInFlight.add(key);
  try {
    const data = await getMessages(threadId);
    const message = data.messages.find((message) => String(message.requestId) === requestId && message.inputRequest && message.canRespond && message.requiresDesktopAction);
    if (!message || data.thread?.isSubagent || (turnId && message.turnId && turnId !== message.turnId) || codexPaths().home !== home) throw Object.assign(new Error("This input request is no longer pending. Refresh the conversation."), { status: 409 });
    const submittedKey = JSON.stringify([home, threadId, requestId, message.turnId || ""]);
    if (userInputSubmissions.has(submittedKey)) throw Object.assign(new Error("This answer was already submitted."), { status: 409 });
    const request = message.inputRequest;
    const validated = validateUserInputAnswers(request, answers);
    let delivery;
    if (request.mode === "blocking") {
      const response = { answers: Object.fromEntries(Object.entries(validated).map(([id, answer]) => [id, { answers: [answer] }])) };
      if (requestId.startsWith("shared:")) {
        await respondSharedRequest(home, threadId, message.turnId, requestId, "item/tool/requestUserInput", (current) => {
          validateUserInputAnswers(userInputRequest(current), answers);
          return response;
        }, () => assertSendHome(home, scope?.version));
      } else if (message.source === "app-server") {
        await assertSendHome(home, scope?.version);
        const localClient = appServerClients.get(threadId);
        if (!localClient) throw Object.assign(new Error("Input request is no longer pending."), { status: 409 });
        await localClient.respondToUserInput(threadId, requestId, response);
      } else {
        const ipc = getCodexIpcClient();
        await ipc.ensureReady();
        await assertSendHome(home, scope?.version);
        await ipc.request("thread-follower-submit-user-input", { hostId: "local", conversationId: threadId, requestId, response });
      }
    } else {
      const steer = message.inputReplyMode !== "follow-up";
      delivery = await sendToCodex(userInputReplyText(request, validated), threadId, [], {
        answerHome: home, answerVersion: scope?.version, steer, expectedTurnId: steer ? message.turnId || data.status?.turnId : undefined, allowQueue: allowQueue === true
      });
    }
    userInputSubmissions.add(submittedKey);
    if (request.mode === "async") userInputSubmissions.add(JSON.stringify([home, threadId, interactionDedupeKey(message)]));
    return { ok: true, threadId, requestId, ...(delivery?.queuedSubmissionId ? { queuedSubmissionId: delivery.queuedSubmissionId } : {}) };
  } finally {
    userInputInFlight.delete(key);
  }
}

async function serveStatic(res, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, requested));
  if (!filePath.startsWith(path.normalize(PUBLIC_DIR + path.sep))) {
    sendText(res, 403, "Forbidden");
    return;
  }
  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath);
    const types = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".png": "image/png",
      ".svg": "image/svg+xml"
    };
    res.writeHead(200, {
      "content-type": types[ext] || "application/octet-stream",
      "cache-control": "no-store, must-revalidate"
    });
    res.end(data);
  } catch {
    sendText(res, 404, "Not found");
  }
}

async function serveLocalImage(res, filePath) {
  const normalized = path.resolve(String(filePath || ""));
  const root = path.resolve(GENERATED_IMAGES_DIR);
  if (!normalized.startsWith(root + path.sep)) {
    sendText(res, 403, "Forbidden");
    return;
  }
  const mimeType = mimeTypeForAsset(normalized);
  if (!["image/png", "image/jpeg", "image/webp", "image/svg+xml"].includes(mimeType)) {
    sendText(res, 415, "Unsupported image type");
    return;
  }
  try {
    const stat = await fs.stat(normalized);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_LOCAL_IMAGE_BYTES) {
      sendText(res, 404, "Not found");
      return;
    }
    const data = await fs.readFile(normalized);
    res.writeHead(200, {
      "content-type": mimeType,
      "cache-control": "no-store, must-revalidate"
    });
    res.end(data);
  } catch {
    sendText(res, 404, "Not found");
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const requestStartedAt = performance.now();
  const requestMethod = req.method || "UNKNOWN";
  res.once("finish", () => {
    if (url.pathname === "/api/events" && res.statusCode === 200) return;
    const durationMs = Math.round(performance.now() - requestStartedAt);
    if (res.statusCode >= 400 || durationMs >= slowRequestThresholdMs(requestMethod, url.pathname)) {
      const level = res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "slow";
      const message = `[http:${level}] ${requestMethod} ${url.pathname} ${res.statusCode} ${durationMs}ms`;
      const logDecision = shouldLogHttpEvent({ method: requestMethod, pathname: url.pathname, statusCode: res.statusCode, level });
      if (!logDecision) return;
      const suppressed = typeof logDecision === "object" && logDecision.suppressed ? ` (suppressed ${logDecision.suppressed} similar)` : "";
      if (res.statusCode >= 500) logError(`${message}${suppressed}`);
      else logInfo(`${message}${suppressed}`);
    }
  });
  try {
    if (req.method === "GET" && url.pathname === "/api/events") {
      if (!requireAuthorized(req, res, url)) return;
      const threadId = url.searchParams.get("threadId") || "";
      if (threadId && !/^[0-9a-fA-F-]{20,}$/.test(threadId)) throw Object.assign(new Error("Invalid thread id"), { status: 400 });
      await updateNotifier.subscribe(res, { threadId, authorized: () => isAuthorized(req, url) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/local-image") {
      if (!requireAuthorized(req, res, url)) return;
      await serveLocalImage(res, url.searchParams.get("path"));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      if (!requireAuthorized(req, res, url)) return;
      keepIpcWarm();
      const homeState = await refreshCodexHomeContext({ force: true, source: "health" });
      sendJson(res, 200, {
        ok: true,
        codexHome: homeState.home,
        codexHomeVersion: homeState.version,
        codexHomeSource: homeState.source,
        codexHomeFixed: homeState.fixed,
        codexHomeChangedAt: homeState.changedAt,
        codexIpcSocket: CODEX_IPC_SOCKET,
        authRequired: AUTH_REQUIRED,
        allowWrite: ALLOW_WRITE,
        now: new Date().toISOString()
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/debug/events") {
      if (!requireAuthorized(req, res, url)) return;
      keepIpcWarm();
      const homeState = await refreshCodexHomeContext({ force: true, source: "debug" });
      sendJson(res, 200, {
        ok: true,
        codexHome: homeState.home,
        codexHomeVersion: homeState.version,
        codexHomeSource: homeState.source,
        ipcConnected: Boolean(codexIpcClient?.socket?.writable),
        clientId: codexIpcClient?.clientId || null,
        eventCount: codexIpcClient?.events?.length || 0,
        events: codexIpcClient?.rawEvents(url.searchParams.get("limit")) || []
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/debug/status") {
      if (!requireAuthorized(req, res, url)) return;
      keepIpcWarm();
      const homeState = await refreshCodexHomeContext({ force: true, source: "debug-status" });
      sendJson(res, 200, {
        ok: true,
        codexHome: homeState.home,
        codexHomeVersion: homeState.version,
        codexHomeSource: homeState.source,
        ipc: codexIpcClient?.statusSummary() || {
          connected: false,
          clientId: null,
          following: {},
          lastStartTurns: []
        },
        now: new Date().toISOString()
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/send") {
      if (!requireAuthorized(req, res, url)) return;
      const body = await readJsonBody(req, MAX_SEND_BODY_BYTES);
      const result = await sendToCodex(body.message, body.threadId, body.images, {
        newThread: Boolean(body.newThread), projectId: body.projectId, model: body.model, effort: body.effort,
        steer: body.steer === true, expectedTurnId: typeof body.expectedTurnId === "string" ? body.expectedTurnId : undefined, allowQueue: body.allowQueue === true
      });
      updateNotifier.mark({ threads: true, threadIds: [result.threadId] });
      sendJson(res, 200, result);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/new-thread") {
      if (!requireAuthorized(req, res, url)) return;
      sendJson(res, 200, {
        ok: true,
        mode: "local-draft",
        draft: true,
        createdAt: new Date().toISOString()
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/compact") {
      if (!requireAuthorized(req, res, url)) return;
      const body = await readJsonBody(req);
      const result = await compactCodex(body.threadId);
      updateNotifier.mark({ threads: true, threadIds: [result.threadId] });
      sendJson(res, 200, result);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/interrupt") {
      if (!requireAuthorized(req, res, url)) return;
      const body = await readJsonBody(req);
      const result = await interruptCodex(body.threadId, typeof body.expectedTurnId === "string" ? body.expectedTurnId : undefined);
      updateNotifier.mark({ threads: true, threadIds: [body.threadId || result.threadId] });
      sendJson(res, 200, result);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/user-input") {
      if (!requireAuthorized(req, res, url)) return;
      const body = await readJsonBody(req);
      const result = await respondToUserInput(body);
      updateNotifier.mark({ threads: true, threadIds: [body.threadId] });
      sendJson(res, 200, result);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/approval") {
      if (!requireAuthorized(req, res, url)) return;
      const body = await readJsonBody(req);
      const result = await respondToApproval(body);
      updateNotifier.mark({ threads: true, threadIds: [body.threadId || result.threadId] });
      sendJson(res, 200, result);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/account") {
      if (!requireAuthorized(req, res, url)) return;
      const homeState = await refreshCodexHomeContext({ force: true, source: "account" });
      const account = await getAccountInfo();
      if ((await refreshCodexHomeContext()).version !== homeState.version) throw Object.assign(new Error("Codex home changed; refresh account information."), { status: 409 });
      sendJson(res, 200, { ...account, codexHome: homeState.home, codexHomeVersion: homeState.version });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/models") {
      if (!requireAuthorized(req, res, url)) return;
      sendJson(res, 200, await getModels(url.searchParams.get("threadId") || ""));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/plugins") {
      if (!requireAuthorized(req, res, url)) return;
      sendJson(res, 200, await getPlugins());
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/project-files") {
      if (!requireAuthorized(req, res, url)) return;
      sendJson(res, 200, await getProjectFiles(url.searchParams));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/skills") {
      if (!requireAuthorized(req, res, url)) return;
      sendJson(res, 200, await getSkills(url.searchParams.get("threadId"), url.searchParams.get("projectId")));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/threads") {
      if (!requireAuthorized(req, res, url)) return;
      const homeState = await refreshCodexHomeContext({ force: true, source: "threads" });
      const rows = await getThreads();
      const context = await getProjectContext();
      const pageOptions = {
        offset: url.searchParams.get("offset"), limit: url.searchParams.get("limit"),
        query: url.searchParams.get("q"), projectId: url.searchParams.get("projectId"), selectedId: url.searchParams.get("selectedId")
      };
      const page = await addThreadStatuses(sidebarThreadPage(withThreadProjects(rows, context, context.memberships), pageOptions, threadPage));
      const currentHome = await refreshCodexHomeContext();
      const homeChanged = currentHome.version !== homeState.version;
      if (!homeChanged) {
        for (const thread of page.threads) trackThreadUpdates(thread);
        trackThreadUpdates(page.selectedThread);
      }
      sendJson(res, 200, {
        ...(homeChanged ? threadPage([], pageOptions) : page),
        projects: homeChanged ? [] : context.projects,
        codexHome: currentHome.home,
        codexHomeVersion: currentHome.version
      });
      return;
    }
    const match = url.pathname.match(/^\/api\/threads\/([0-9a-fA-F-]{20,})\/messages$/);
    if (req.method === "GET" && match) {
      if (!requireAuthorized(req, res, url)) return;
      const homeState = await refreshCodexHomeContext({ force: true, source: "messages" });
      const data = await getMessages(match[1], { limit: url.searchParams.get("limit"), before: url.searchParams.get("before") });
      if ((await refreshCodexHomeContext()).version !== homeState.version) {
        const error = new Error("Codex home changed; refresh the conversation.");
        error.status = 409;
        throw error;
      }
      if (url.searchParams.get("before") == null) trackMessageUpdates(data);
      sendJson(res, 200, data);
      return;
    }
    if (req.method !== "GET") {
      sendText(res, 405, "Method not allowed");
      return;
    }
    await serveStatic(res, decodeURIComponent(url.pathname));
  } catch (error) {
    if (!error.canQueue) logError(`[http:error] ${requestMethod} ${url.pathname}: ${error?.stack || error?.message || String(error)}`);
    if (res.headersSent) { res.destroy(); return; }
    sendJson(res, error.status || 500, { error: error.message || "Internal server error",
      ...(error.desktopOnly ? { desktopOnly: true } : {}),
      ...(error.threadId ? { threadId: error.threadId } : {}), ...(error.canQueue ? { canQueue: true } : {}) });
  }
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  updateNotifier.close();
  logInfo(`[shutdown] Received ${signal}; closing HTTP server and IPC client.`);
  const closeServer = new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close((error) => {
      if (error) logFatalError("HTTP server close failed", error);
      resolve();
    });
  });
  const timeout = setTimeout(() => {
    logError("[shutdown] Close timeout reached; forcing exit.");
    process.exit(1);
  }, 5000);
  timeout.unref?.();
  try {
    codexIpcClient?.close?.();
  } catch (error) {
    logFatalError("IPC client close failed", error);
  }
  await Promise.all([...appServerClients.values()].map((client) => client.close()));
  await closeServer;
  clearTimeout(timeout);
  logInfo("[shutdown] Complete.");
  process.exit(0);
}

server.on("error", (error) => {
  if (error?.code === "EADDRINUSE") {
    logError(`[fatal] Cannot start Codex LAN Companion: ${HOST}:${PORT} is already in use.`);
    logError("Stop the existing service first, choose another --port, or run:");
    logError(`  lsof -nP -iTCP:${PORT} -sTCP:LISTEN`);
    logError("  codex-lan-companion-uninstall-service");
  } else if (error?.code === "EACCES") {
    logError(`[fatal] Cannot start Codex LAN Companion: permission denied for ${HOST}:${PORT}.`);
    logError("Choose a different --host/--port or check local firewall and permission settings.");
  } else {
    logFatalError("HTTP server failed to start", error);
  }
  process.exit(1);
});

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});

process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});

server.listen(PORT, HOST, () => {
  const localUrl = `http://127.0.0.1:${PORT}/`;
  const lanUrls = Object.values(os.networkInterfaces())
    .flat()
    .filter((entry) => entry && entry.family === "IPv4" && !entry.internal)
    .map((entry) => `http://${entry.address}:${PORT}/`);
  const primaryUrl = lanUrls[0] || localUrl;
  const printRuntimeUrls = () => {
    logInfo(`Local:  ${localUrl}`);
    for (const lanUrl of lanUrls) logInfo(`LAN:    ${lanUrl}`);
  };
  const printQr = () => {
    if (!IS_INTERACTIVE_TTY) return;
    console.log("");
    if (AUTH_REQUIRED) console.log("QR:     opens the LAN page and signs in automatically");
    else console.log("QR:     opens the LAN page");
    qrcode.generate(loginUrlFor(primaryUrl), { small: true });
  };

  logInfo("Codex LAN Companion is running");
  logInfo(`Boot:   ${SYSTEM_BOOT_AT_ISO} (${formatDuration(PROCESS_STARTED_AT_MS - SYSTEM_BOOT_AT_MS)} ago)`);
  logInfo(`Start:  ${PROCESS_STARTED_AT_ISO}`);
  logInfo(`Origin: ${START_SOURCE}${IS_INTERACTIVE_TTY ? " · interactive terminal" : " · background service"}`);
  printRuntimeUrls();
  if (AUTH_REQUIRED) logInfo(`Access code: ${ACCESS_TOKEN}`);
  logInfo(
    `Mode:   ${ALLOW_WRITE ? "write enabled" : "read-only"}${
      AUTH_REQUIRED ? " · access-code protected" : " · auth disabled"
    }`
  );
  logInfo(`Data:   ${codexHomeState.home}${codexHomeState.fixed ? " (fixed)" : " (dynamic)"}`);
  if (IS_INTERACTIVE_TTY) {
    logInfo("Type:   qr, url, code, no-auth, auth, or help + Enter for runtime commands");
    printQr();
  }

  if (IS_INTERACTIVE_TTY) {
    const terminal = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "" });
    terminal.on("line", (line) => {
      const command = line.trim().toLowerCase();
      if (command === "qr") printQr();
      else if (command === "no-auth") {
        AUTH_REQUIRED = false;
        console.log("Access-code auth disabled. Existing and new browser sessions can access the LAN page without a code.");
        console.log("Type auth + Enter to enable access-code auth again.");
      } else if (command === "auth") {
        AUTH_REQUIRED = true;
        console.log("Access-code auth enabled.");
        console.log(`Access code: ${ACCESS_TOKEN}`);
        printQr();
      } else if (command === "url") {
        console.log(`Local:  ${localUrl}`);
        for (const lanUrl of lanUrls) console.log(`LAN:    ${lanUrl}`);
      } else if (command === "code") {
        console.log(`Access code: ${ACCESS_TOKEN}`);
        if (!AUTH_REQUIRED) console.log("Access-code auth is currently disabled.");
      } else if (command === "help" || command === "?") {
        console.log("Commands: qr, url, code, no-auth, auth, help");
      } else if (command) {
        console.log("Unknown command. Type help for available commands.");
      }
    });
  }
});
