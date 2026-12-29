# Changelog

## Unreleased — 2026-12-29

- Add the optional macOS shared Desktop launcher, native new-thread notifications, turn-specific interruption and confirmed replies to shared approvals and blocking questions. Limit approval buttons to supported decisions.
- Filter account-visible threads and attached conversations consistently, read live model settings and installed plugin availability, and preserve mixed-format messages and turn durations.
- Open searchable skills with `$` and run `/compact` from the slash menu. Keep image drafts separate across conversations and handle missing file types and in-progress decoding.

- Deliver async question replies and additional messages to the running turn through the shared App Server when Desktop IPC is unavailable. Ask before falling back to the persistent queue and keep drafts on cancellation.

## Unreleased — 2026-12-27

- Clear manual overrides when the selected model and reasoning effort match the conversation again, so a rejected queued message can be retried without reloading.

## Unreleased — 2026-11-28

- Document the 10-second external queue check in Codex CLI `0.171.0-alpha.13.2`, its effect on idle replies and how it differs from Companion’s browser update timing.
- Record shared delivery checks with Desktop `26.1120.41243`. An idle Desktop-created conversation reached the local test model in 55 ms. Queue fallback, Node REPL and a human command denial were verified. The bundled `codex_app` plugin could not start without its Desktop-provided pipe.

## Unreleased — 2026-11-27

- Start the confirmed head entry of an idle shared App Server conversation immediately over its local Unix socket. Preserve the durable queue receipt if acceleration is unavailable or its outcome is uncertain.
- Deliver replies to writer-held local conversations through the Codex App Server queue when Desktop IPC is unavailable. Show queue acknowledgements separately from running turns and preserve the original conversation across ownership changes.
- Stop automatic resubmission after an ambiguous IPC timeout.

## Unreleased — 2026-11-24

- Resume existing local conversations through the bundled App Server when the Desktop IPC socket is missing or refuses the connection before send. Report a conflict when another Codex process holds the writer.

## Unreleased — 2026-11-23

- Preserve a separate completion/interruption duration marker for every turn, including response-only subagents and turns without assistant output. Recover missing start events within a bounded lifecycle scan, and retain markers across refresh and history pagination.

## Unreleased — 2026-11-20

- Replace browser message, conversation-list and account polling with an authenticated SSE connection. Message and list notifications reuse the existing snapshot APIs and current project/search filters; account and quota updates carry complete display snapshots.
- Debounce message refreshes for 400 ms, cap notification waiting at 2 seconds and limit scheduled message reads to one every 2 seconds. Coalesce in-flight updates, retry failed reads, and reload current snapshots after reconnecting or returning to the page.
- Share local file watchers, a 10-second file-stat reconciliation and account refreshes between viewers. Coalesce quota reads to at most once per minute during normal operation, push changed state only, invalidate list caches before notifying, and isolate home changes and stream shutdown.

## Unreleased — 2026-11-16

- Show live per-turn elapsed time from recorded lifecycle timestamps, recover long-running turn starts within bounded history reads, and preserve fixed completion/interruption durations with labeled legacy estimates.

## Unreleased — 2026-11-04

- Increase the lifecycle status backward search limit from 8 MiB to 12 MiB for long-running conversations and subagents.

## Unreleased — 2026-11-01

- Refresh both READMEs with the fork feature summary, recent fixes, macOS server support scope and task ownership implications when restarting.

- Match Desktop subagent names by formatting the last non-root `agent_path` segment before falling back to the nickname, including archived children and session-header fallbacks.

Validation (2026-11-01): syntax checks pass; 174 of 176 tests pass and 2 opt-in CLI integration tests are skipped. Earlier development sessions validated installed-CLI integration and native Desktop title generation locally; these checks and browser validation were not repeated for this update.

- Recover paginated Desktop conversation history across multiple rollout files and date directories, preserving bounded reads and stable cursors when the latest segment grows. Verify session metadata before joining segments.

- Leave App Server-created conversations unnamed and announce them only after their first-message preview is readable, allowing Desktop to generate titles through its existing discovery flow. Bound preview verification, handle temporarily unreadable lazy threads, and preserve accepted sends without retrying the message or issuing a companion-owned title-generation request.

- Render question replies in chat as readable question/answer pairs with preserved custom text and line breaks, hiding protocol JSON and IDs without changing stored messages or reply matching.

- Keep the latest unanswered async questions after final output and normal turn completion. Late answers start a follow-up turn; answered, dismissed, canceled and earlier-turn requests remain filtered.

- Preserve unchanged project option nodes and avoid redundant selection assignments during thread refreshes, preventing background polling from repeatedly rebuilding mobile native project pickers.

- Follow the system light/dark appearance in the main UI, including live changes, messages, composer controls and pickers.

- Add question dialogs for async and blocking user-input requests, including custom answers, option quoting, preserved drafts and exact pending-request responses. Allow composer editing and active-turn follow-ups while running; keep model controls locked and show Stop when the composer is empty.

- Show per-conversation context usage between plan usage and model selection, with expandable token counts, window capacity and report time from the latest local token event.

- Show the inherited model name before the localized Use current label in the model selector.

- Add Close beside Later in question dialogs. Remember hidden questions in browser storage across reloads without answering them; keep Later temporary and allow new questions.

- Recover subagent lifecycle status beyond the latest 512 KiB with a bounded 8 MiB backward search; include idle/unknown children in header counts instead of displaying only zero running/completed counts.

- Prevent first-load question dialogs from replaying Desktop-answered or older-turn questions. Match async replies using call IDs, reconcile Desktop snapshots and revisioned patches, and require current-turn evidence before treating IPC history as actionable.

- Allow holding a folder for 500 ms or pressing Shift+Enter in the file picker to insert its path; retain click-to-browse navigation and cancel holds on movement, scrolling or dismissal.

- Keep message-view thinking feedback during quiet active turns instead of clearing it after about 10 seconds; reuse sidebar lifecycle status when the message window omits the turn start, while retaining completion, interruption and stale-turn handling.
- Add a brief loading animation and duplicate-click protection to Refresh; keep its icon centered on mobile by removing native padding and preventing button shrinkage.
- Report an actionable conflict when an App Server writer conflict falls back to Desktop IPC without an available receiver, retaining both errors as the cause and recording a bounded diagnostic. Recheck Codex home before fallback delivery. Document the Codex remote handoff limitation; this does not resolve Remote-held conversation ownership.

## Fork update — 2026-10-25

Based on upstream `de6ada9`. This fork update covers project-aware navigation, message history and rendering, subagent views, native skill/plugin input, composer drafts, model controls and App Server creation compatibility. Package version remains `0.1.0`; no npm release is made.

Validation: syntax checks pass; 109 automated tests pass and 2 opt-in CLI integration tests are skipped. Browser and live creation/skill checks were performed during development on the local machine; compatibility with other Desktop builds is not guaranteed.

- Handle non-JSON API errors without exposing JSON parser failures; show a restart hint when a stale running server lacks the file browser endpoint, retaining authentication error handling.

- Use Enter for line breaks on mobile, including landscape, and require the send button to submit messages; preserve desktop Enter-to-send behavior.

- Add an on-demand, Finder-style column file picker with directory breadcrumbs, multi-root selection, worktree handling and caret insertion of plain file paths. Bound directory reads, enforce authentication and root/symlink boundaries, and ignore stale responses. Move account/plan usage beside the model controls. Validate desktop and 375px layouts, path insertion and undo using a simulated conversation.

- Recover conversation reasoning effort from recent turn metadata when Desktop omits it, expand bounded lookback for long turns, and refresh the displayed effort without inventing a model default.

- Show remaining plan quota percentages instead of consumed usage, preserving unknown values as unavailable.

- Restore disabled composer input and insertion controls while a conversation is running, keeping stop available.
- Render the empty composer hint outside the editable content so clicks place the caret at the input start.
- Add model and reasoning effort selectors backed by the local Codex catalog, applying choices with the next message for existing and new conversations.

- Notify Desktop of newly available background threads after persistence and completion, refreshing sidebar metadata without activating a conversation or waiting on removed refresh requests.

- Load enabled skills from Codex App Server’s cwd-scoped catalog instead of scanning every cached plugin. Reject stale skill references before sending, preserve native catalog paths for symlink matching, and report catalog failures explicitly.

- Show skill and plugin references inline in blue, preserve them in conversation drafts and sent messages, support `$` skill completion, and send native skill/mention input items through Desktop IPC instead of an appended English/JSON skill prompt.

- Keep unsent composer text per conversation within the current page, restore it across conversation switches, and clear drafts on account changes.

- Fix new-conversation sends when Desktop no longer handles `start-conversation`: create and validate a persisted App Server thread with its selected directory, workspace roots and project membership, then execute its turns silently through App Server without Desktop navigation or removed refresh/activation calls. Close completed connections to release writer locks and route subsequent sends, interruptions and approvals through the matching connection. Preserve the created thread on partial failure and avoid automatic retries after ambiguous creation timeouts.

- Hide standalone injected skill instructions from message display and pagination without changing original conversation records or sent skill references.

- Hide subagents from sidebar results, show running/completed counts with child conversation navigation and a parent back button, preserve parent drafts and history, and move Refresh beside Skills. Include archived children in the parent's view and keep child conversations view-only.

- Fill message pages across byte windows until 40 displayable messages are found or history is exhausted; show loaded chat-message counts separately from notices.

- Exclude tool calls and outputs from message responses, default to 40 user/assistant messages, and distinguish readable reasoning summaries, progress and final answers.

- Add backward message pagination with stable byte cursors, preserving loaded history and scroll position during polling.

- Show running conversation badges from bounded local lifecycle reads, updated with each list poll.

- Hide injected AGENTS.md instructions, environment context and Page UI context stored as user messages, preserving actual prompts.

- Remember the sidebar project filter in LocalStorage for initial loading, polling and new conversation defaults; show project names without paths in the creation picker.

- Resolve Desktop project assignments and workspace hints when SQLite project membership has not been populated.

- Use user-only chat bubbles, hide internal message roles, and render Markdown with safe links and literal HTML.

- Show conversation project membership and add project filtering and server-side search.
- Page conversation responses in batches of 50, refresh the loaded window, and remove the 500-row SQLite cutoff.
- Select an existing local project for new conversations, passing its workspace and membership to Desktop IPC and using its skills in drafts.

- Load project skills using the selected conversation's working directory, including ancestor directories, worktrees and symlinked skill folders.
- Refresh skills and clear selected skills when switching conversations; ignore stale skill responses.
- Preserve same-name skills by file path, display their sources and include exact `SKILL.md` paths in sent references.

## 0.1.0

Initial public release.

- View Codex Desktop conversations from another device on the same LAN.
- Mobile-friendly conversation list, drawer behavior, and message view.
- Near-real-time conversation refresh with thinking/status indicators.
- Writable by default for sending messages from the web UI to Codex Desktop, with optional `--readonly` mode.
- Plugin picker, skill picker, image attachments, interruption support, and approval display where detectable.
- Account and local plan-usage display when available from Codex local state.
- Short 6-digit access code and terminal QR sign-in for local browser access.
- Documentation screenshots for desktop and mobile browser UI.
- macOS LaunchAgent install/uninstall commands for running the companion as a background service.
- Clear fatal startup logs for port conflicts, permission errors, uncaught exceptions, and unhandled promise rejections.

Compatibility note: this release was verified only with Codex Desktop `26.601.21317` on macOS. Codex Desktop local storage and IPC are private implementation details and may change in future builds.
