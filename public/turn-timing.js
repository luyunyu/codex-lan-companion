export function mergeTurnHistory(previous = [], incoming = []) {
  const turns = new Map();
  for (const turn of [...previous, ...incoming]) {
    const key = Number.isSafeInteger(turn.sourceOffset) ? `file:${turn.sourceOffset}` : `${turn.turnId}:${turn.timestamp}`;
    turns.set(key, turn);
  }
  return [...turns.values()].sort((a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0)
    || (a.sourceOffset ?? 0) - (b.sourceOffset ?? 0));
}
