const SESSION_ID_KEY = "oko_session_id_v1";

let memorySessionId: string | null = null;

/**
 * Returns a stable per-browser-tab session identifier so each user session gets
 * completely isolated server-side Gemini API clients, rate-limit budgets, and keys.
 */
export function getTabSessionId(): string {
  if (memorySessionId) return memorySessionId;
  try {
    const existing = sessionStorage.getItem(SESSION_ID_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing)) {
      memorySessionId = existing;
      return existing;
    }
    const created =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `s_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`
        : `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    sessionStorage.setItem(SESSION_ID_KEY, created);
    memorySessionId = created;
    return created;
  } catch {
    memorySessionId = `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    return memorySessionId;
  }
}
