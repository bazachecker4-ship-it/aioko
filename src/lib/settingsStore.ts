import type { AssistantSettings } from "../types";

const SETTINGS_KEY = "oko_settings_v1";

export const DEFAULT_SETTINGS: AssistantSettings = {
  cardboardMode: false,
  eyeSeparationPx: 0,
  hudConvergencePx: 12,
  lensZoom: 1,
  voiceName: "Zephyr",
  facingMode: "environment",
  visionResolution: 320,
  showReticle: true,
  showSubtitles: true,
  showMetrics: true,
  autoGreeting: true,
  showSpatialLabels: true,
  showFaceMask: true,
  showSkeletons: true,
  showRoomPins: true,
  floorTiltOffsetDeg: 0,
  horizonRollOffsetDeg: 0,
  stereoDepthScale: 1.25,
  faceMaskScale: 1,
  lensDistortion: 0.16,
  stereoCameraOffsetPx: 7,
  gazeInteract: true,
};

export function loadSettings(): AssistantSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AssistantSettings>;
    return {
      cardboardMode: Boolean(parsed.cardboardMode),
      eyeSeparationPx:
        typeof parsed.eyeSeparationPx === "number"
          ? Math.max(-24, Math.min(24, parsed.eyeSeparationPx))
          : DEFAULT_SETTINGS.eyeSeparationPx,
      hudConvergencePx:
        typeof parsed.hudConvergencePx === "number"
          ? Math.max(-24, Math.min(32, parsed.hudConvergencePx))
          : DEFAULT_SETTINGS.hudConvergencePx,
      lensZoom:
        typeof parsed.lensZoom === "number"
          ? Math.max(0.85, Math.min(1.25, parsed.lensZoom))
          : DEFAULT_SETTINGS.lensZoom,
      voiceName:
        parsed.voiceName &&
        ["Zephyr", "Kore", "Puck", "Charon", "Fenrir"].includes(parsed.voiceName)
          ? parsed.voiceName
          : DEFAULT_SETTINGS.voiceName,
      facingMode: parsed.facingMode === "user" ? "user" : "environment",
      visionResolution:
        parsed.visionResolution === 256 ||
        parsed.visionResolution === 320 ||
        parsed.visionResolution === 512
          ? parsed.visionResolution
          : DEFAULT_SETTINGS.visionResolution,
      showReticle:
        typeof parsed.showReticle === "boolean"
          ? parsed.showReticle
          : DEFAULT_SETTINGS.showReticle,
      showSubtitles:
        typeof parsed.showSubtitles === "boolean"
          ? parsed.showSubtitles
          : DEFAULT_SETTINGS.showSubtitles,
      showMetrics:
        typeof parsed.showMetrics === "boolean"
          ? parsed.showMetrics
          : DEFAULT_SETTINGS.showMetrics,
      autoGreeting:
        typeof parsed.autoGreeting === "boolean"
          ? parsed.autoGreeting
          : DEFAULT_SETTINGS.autoGreeting,
      showSpatialLabels:
        typeof parsed.showSpatialLabels === "boolean"
          ? parsed.showSpatialLabels
          : DEFAULT_SETTINGS.showSpatialLabels,
      showFaceMask:
        typeof parsed.showFaceMask === "boolean"
          ? parsed.showFaceMask
          : DEFAULT_SETTINGS.showFaceMask,
      showSkeletons:
        typeof parsed.showSkeletons === "boolean"
          ? parsed.showSkeletons
          : DEFAULT_SETTINGS.showSkeletons,
      showRoomPins:
        typeof parsed.showRoomPins === "boolean"
          ? parsed.showRoomPins
          : DEFAULT_SETTINGS.showRoomPins,
      floorTiltOffsetDeg:
        typeof parsed.floorTiltOffsetDeg === "number" &&
        Number.isFinite(parsed.floorTiltOffsetDeg)
          ? Math.max(-25, Math.min(25, parsed.floorTiltOffsetDeg))
          : DEFAULT_SETTINGS.floorTiltOffsetDeg,
      horizonRollOffsetDeg:
        typeof parsed.horizonRollOffsetDeg === "number" &&
        Number.isFinite(parsed.horizonRollOffsetDeg)
          ? Math.max(-15, Math.min(15, parsed.horizonRollOffsetDeg))
          : DEFAULT_SETTINGS.horizonRollOffsetDeg,
      stereoDepthScale:
        typeof parsed.stereoDepthScale === "number" &&
        Number.isFinite(parsed.stereoDepthScale)
          ? Math.max(0.4, Math.min(2, parsed.stereoDepthScale))
          : DEFAULT_SETTINGS.stereoDepthScale,
      faceMaskScale:
        typeof parsed.faceMaskScale === "number" &&
        Number.isFinite(parsed.faceMaskScale)
          ? Math.max(0.7, Math.min(1.4, parsed.faceMaskScale))
          : DEFAULT_SETTINGS.faceMaskScale,
      lensDistortion:
        typeof parsed.lensDistortion === "number" &&
        Number.isFinite(parsed.lensDistortion)
          ? Math.max(0, Math.min(0.35, parsed.lensDistortion))
          : DEFAULT_SETTINGS.lensDistortion,
      stereoCameraOffsetPx:
        typeof parsed.stereoCameraOffsetPx === "number" &&
        Number.isFinite(parsed.stereoCameraOffsetPx)
          ? Math.max(0, Math.min(20, parsed.stereoCameraOffsetPx))
          : DEFAULT_SETTINGS.stereoCameraOffsetPx,
      gazeInteract:
        typeof parsed.gazeInteract === "boolean"
          ? parsed.gazeInteract
          : DEFAULT_SETTINGS.gazeInteract,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: AssistantSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage errors
  }
}
