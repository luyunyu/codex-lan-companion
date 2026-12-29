// A rollout can switch formats mid-session. Match copies one-to-one across
// formats only, keeping intentional repetitions and the earlier byte cursor.
export function mergeRolloutMessages(events, responses) {
  const candidates = new Map();
  const key = (message) => JSON.stringify([message.turnId, message.role, message.content]);
  for (const message of events) {
    const id = key(message);
    if (!candidates.has(id)) candidates.set(id, []);
    candidates.get(id).push(message);
  }
  const merged = new Map(events.map((event) => [event, event]));
  for (const response of responses) {
    if (!["user", "assistant"].includes(response.role)) continue;
    const matches = candidates.get(key(response));
    const index = matches?.findIndex((event) => {
      if (event.images?.length && response.images?.length && JSON.stringify(event.images) !== JSON.stringify(response.images)) return false;
      return Math.abs(event.lineNumber - response.lineNumber) <= 2
        || Math.abs(Date.parse(event.timestamp) - Date.parse(response.timestamp)) < 2000;
    }) ?? -1;
    if (index === -1) {
      merged.set(response, response);
      continue;
    }
    const [event] = matches.splice(index, 1);
    const first = event.lineNumber < response.lineNumber ? event : response;
    const combined = { ...response, ...event,
      phase: event.phase || response.phase,
      images: event.images?.length ? event.images : response.images,
      timestamp: first.timestamp, sourceOffset: first.sourceOffset, lineNumber: first.lineNumber };
    Object.defineProperty(combined, "pairedOffset", { value: Math.max(event.sourceOffset, response.sourceOffset) });
    merged.set(event, combined);
  }
  return [...merged.values()];
}

// Recover timing even if the first task_started record was outside the page.
export function applyTurnTiming(messages, turns) {
  const assistants = messages.filter((m) => m.role === "assistant" && m.kind === "message")
    .sort((a, b) => a.lineNumber - b.lineNumber);
  let cursor = 0;
  const latest = new Map();
  for (const turn of turns) {
    let unknown;
    while (cursor < assistants.length && assistants[cursor].lineNumber < turn.lineNumber) {
      const message = assistants[cursor++];
      if (message.turnId) latest.set(message.turnId, message);
      else unknown = message;
    }
    const message = latest.get(turn.turnId) || unknown;
    if (message && turn.turnId) latest.set(turn.turnId, message);
    if (message) Object.assign(message, { turnId: turn.turnId, turnStatus: turn.status,
      turnStartedAtMs: turn.startedAtMs, completedAtMs: turn.completedAtMs, durationMs: turn.durationMs });
  }
}
