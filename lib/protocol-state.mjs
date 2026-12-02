// Protocol continuation data stays in bounded memory and is never part of telemetry.
export class ProtocolTurnStateStore {
  constructor(maxEntries = 512) { this.maxEntries = maxEntries; this.entries = new Map(); }
  key(scope, callId) {
    return JSON.stringify([String(scope.sessionId ?? ''), String(scope.alias ?? ''), scope.protocol, callId]);
  }
  saveTurn(scope, value) {
    if (!scope.alias || scope.sessionId === undefined || scope.sessionId === null) return;
    for (const id of scope.callIds || []) {
      if (!id) continue;
      const key = this.key(scope, id);
      this.entries.delete(key);
      this.entries.set(key, structuredClone(value));
    }
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
  }
  getTurn(scope) {
    if (!scope.alias || scope.sessionId === undefined || scope.sessionId === null) return null;
    for (const id of scope.callIds || []) {
      const key = this.key(scope, id), value = this.entries.get(key);
      if (value) {
        this.entries.delete(key); this.entries.set(key, value);
        return structuredClone(value);
      }
    }
    return null;
  }
  clear() { this.entries.clear(); }
}
export const protocolTurnState = new ProtocolTurnStateStore();
