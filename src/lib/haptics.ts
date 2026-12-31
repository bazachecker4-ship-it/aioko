export type HapticPattern = "tap" | "live" | "alert" | "ping" | "success";

const PATTERNS: Record<HapticPattern, number | number[]> = {
  tap: 10,
  live: [14, 28, 18],
  alert: [26, 40, 26],
  ping: [18, 22, 14],
  success: [12, 20, 22],
};

export function triggerHaptic(pattern: HapticPattern, enabled = true): void {
  if (!enabled || typeof navigator === "undefined" || typeof navigator.vibrate !== "function") {
    return;
  }
  try {
    navigator.vibrate(PATTERNS[pattern]);
  } catch {
    // Ignore Vibration API restrictions when document lacks user gesture
  }
}
