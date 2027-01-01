import type { AssistantSettings } from "../types";

const SETTINGS_KEY = "oko_settings_v1";
const DEVICE_TAG_KEY = "oko_device_tag_v1";
const MESH_AUTOJOIN_MIGRATED_KEY = "oko_mesh_autojoin_v1";

function getDeviceTag(): string {
  try {
    const existing = sessionStorage.getItem(DEVICE_TAG_KEY);
    if (existing && /^[A-Z0-9]{2,4}$/.test(existing)) return existing;
    const tag = Math.random().toString(36).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 2) || "01";
    sessionStorage.setItem(DEVICE_TAG_KEY, tag);
    return tag;
  } catch {
    return "01";
  }
}

function defaultDeviceName(): string {
  if (typeof navigator === "undefined") return "Узел";
  const ua = navigator.userAgent || "";
  const tag = getDeviceTag();
  if (/Android/i.test(ua)) return `Android · ${tag}`;
  if (/iPhone|iPad/i.test(ua)) return `iPhone · ${tag}`;
  return `ПК · ${tag}`;
}

function readUrlRoomCode(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = new URLSearchParams(window.location.search).get("room");
    if (!raw) return null;
    const clean = raw.toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 20);
    return clean.length >= 2 ? clean : null;
  } catch {
    return null;
  }
}

export const DEFAULT_SETTINGS: AssistantSettings = {
  videoEnabled: true,
  cardboardMode: false,
  immersionMode: false,
  cardboardEyeGapPx: 36,
  cardboardImmersion: 65,
  eyeSeparationPx: 0,
  hudConvergencePx: 12,
  lensZoom: 1,
  voiceName: "Zephyr",
  facingMode: "environment",
  visionResolution: 320,
  showReticle: true,
  showSubtitles: true,
  showMetrics: true,
  showEdgeRadar: true,
  autoGreeting: true,
  showSpatialLabels: true,
  showFaceMask: false,
  showSkeletons: false,
  showRoomPins: true,
  floorTiltOffsetDeg: 0,
  horizonRollOffsetDeg: 0,
  stereoDepthScale: 1.25,
  faceMaskScale: 1,
  lensDistortion: 0.16,
  stereoCameraOffsetPx: 7,
  gazeInteract: true,
  meshEnabled: true,
  meshRoomCode: "OKO-1",
  meshDeviceName: defaultDeviceName(),
  meshRole: "viewer",
  meshBearingDeg: 0,
  meshSharePreview: true,
  meshShareToAi: true,
  secondaryDeviceId: "",
  bluetoothAudioInputId: "",
  bluetoothAudioOutputId: "",
  activeStreamFilters: [],
  streamFilterSensitivity: 65,
  hapticsEnabled: true,
  wakeLockEnabled: true,
  ecoMode: "auto",
  swarmAutoOffload: true,
  swarmSyncMemory: true,
  anomalySearchMode: true,
  magneticFieldGain: 4,
  emVisionHideVideo: false,
};

export function loadSettings(): AssistantSettings {
  const urlRoom = readUrlRoomCode();
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) {
      try {
        localStorage.setItem(MESH_AUTOJOIN_MIGRATED_KEY, "1");
      } catch {
        // ignore
      }
      return urlRoom
        ? { ...DEFAULT_SETTINGS, meshEnabled: true, meshRoomCode: urlRoom }
        : DEFAULT_SETTINGS;
    }
    const parsed = JSON.parse(raw) as Partial<AssistantSettings>;
    let migratedAutoJoin = false;
    try {
      if (!localStorage.getItem(MESH_AUTOJOIN_MIGRATED_KEY)) {
        localStorage.setItem(MESH_AUTOJOIN_MIGRATED_KEY, "1");
        migratedAutoJoin = true;
      }
    } catch {
      // ignore
    }
    const storedRoom =
      typeof parsed.meshRoomCode === "string"
        ? parsed.meshRoomCode.toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 20)
        : "";
    return {
      videoEnabled:
        typeof parsed.videoEnabled === "boolean"
          ? parsed.videoEnabled
          : DEFAULT_SETTINGS.videoEnabled,
      cardboardMode: Boolean(parsed.cardboardMode),
      immersionMode: Boolean(parsed.immersionMode),
      cardboardEyeGapPx:
        typeof parsed.cardboardEyeGapPx === "number" &&
        Number.isFinite(parsed.cardboardEyeGapPx)
          ? Math.max(0, Math.min(140, Math.round(parsed.cardboardEyeGapPx)))
          : DEFAULT_SETTINGS.cardboardEyeGapPx,
      cardboardImmersion:
        typeof parsed.cardboardImmersion === "number" &&
        Number.isFinite(parsed.cardboardImmersion)
          ? Math.max(0, Math.min(100, Math.round(parsed.cardboardImmersion)))
          : DEFAULT_SETTINGS.cardboardImmersion,
      eyeSeparationPx:
        typeof parsed.eyeSeparationPx === "number"
          ? Math.max(-48, Math.min(48, parsed.eyeSeparationPx))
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
        ["Zephyr", "Kore", "Puck", "Charon", "Fenrir", "Orus"].includes(parsed.voiceName)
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
      showEdgeRadar:
        typeof parsed.showEdgeRadar === "boolean"
          ? parsed.showEdgeRadar
          : DEFAULT_SETTINGS.showEdgeRadar,
      autoGreeting:
        typeof parsed.autoGreeting === "boolean"
          ? parsed.autoGreeting
          : DEFAULT_SETTINGS.autoGreeting,
      showSpatialLabels:
        typeof parsed.showSpatialLabels === "boolean"
          ? parsed.showSpatialLabels
          : DEFAULT_SETTINGS.showSpatialLabels,
      showFaceMask: false,
      showSkeletons: false,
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
      meshEnabled:
        urlRoom || migratedAutoJoin
          ? true
          : typeof parsed.meshEnabled === "boolean"
            ? parsed.meshEnabled
            : DEFAULT_SETTINGS.meshEnabled,
      meshRoomCode: urlRoom || (storedRoom.length >= 2 ? storedRoom : DEFAULT_SETTINGS.meshRoomCode),
      meshDeviceName: (() => {
        const rawName =
          typeof parsed.meshDeviceName === "string" ? parsed.meshDeviceName.trim() : "";
        if (
          !rawName ||
          rawName === "Android" ||
          rawName === "iPhone/iPad" ||
          rawName === "Компьютер" ||
          rawName === "Узел"
        ) {
          return DEFAULT_SETTINGS.meshDeviceName;
        }
        return rawName.slice(0, 32);
      })(),
      meshRole:
        parsed.meshRole === "sensor" ||
        parsed.meshRole === "compute" ||
        parsed.meshRole === "beacon"
          ? parsed.meshRole
          : "viewer",
      meshBearingDeg:
        typeof parsed.meshBearingDeg === "number" && Number.isFinite(parsed.meshBearingDeg)
          ? Math.max(-180, Math.min(180, Math.round(parsed.meshBearingDeg)))
          : DEFAULT_SETTINGS.meshBearingDeg,
      meshSharePreview:
        typeof parsed.meshSharePreview === "boolean"
          ? parsed.meshSharePreview
          : DEFAULT_SETTINGS.meshSharePreview,
      meshShareToAi:
        typeof parsed.meshShareToAi === "boolean"
          ? parsed.meshShareToAi
          : DEFAULT_SETTINGS.meshShareToAi,
      secondaryDeviceId:
        typeof parsed.secondaryDeviceId === "string"
          ? parsed.secondaryDeviceId.slice(0, 128)
          : "",
      bluetoothAudioInputId:
        typeof parsed.bluetoothAudioInputId === "string"
          ? parsed.bluetoothAudioInputId.slice(0, 128)
          : "",
      bluetoothAudioOutputId:
        typeof parsed.bluetoothAudioOutputId === "string"
          ? parsed.bluetoothAudioOutputId.slice(0, 128)
          : "",
      activeStreamFilters: Array.isArray(parsed.activeStreamFilters)
        ? parsed.activeStreamFilters.filter(
            (id): id is AssistantSettings["activeStreamFilters"][number] =>
              id === "hidden-objects" ||
              id === "hidden-cameras" ||
              id === "em-field" ||
              id === "em-vision"
          )
        : DEFAULT_SETTINGS.activeStreamFilters,
      streamFilterSensitivity:
        typeof parsed.streamFilterSensitivity === "number" &&
        Number.isFinite(parsed.streamFilterSensitivity)
          ? Math.max(20, Math.min(100, Math.round(parsed.streamFilterSensitivity)))
          : DEFAULT_SETTINGS.streamFilterSensitivity,
      hapticsEnabled:
        typeof parsed.hapticsEnabled === "boolean"
          ? parsed.hapticsEnabled
          : DEFAULT_SETTINGS.hapticsEnabled,
      wakeLockEnabled:
        typeof parsed.wakeLockEnabled === "boolean"
          ? parsed.wakeLockEnabled
          : DEFAULT_SETTINGS.wakeLockEnabled,
      ecoMode:
        parsed.ecoMode === "off" || parsed.ecoMode === "force" ? parsed.ecoMode : "auto",
      swarmAutoOffload:
        typeof parsed.swarmAutoOffload === "boolean"
          ? parsed.swarmAutoOffload
          : DEFAULT_SETTINGS.swarmAutoOffload,
      swarmSyncMemory:
        typeof parsed.swarmSyncMemory === "boolean"
          ? parsed.swarmSyncMemory
          : DEFAULT_SETTINGS.swarmSyncMemory,
      anomalySearchMode:
        typeof parsed.anomalySearchMode === "boolean"
          ? parsed.anomalySearchMode
          : DEFAULT_SETTINGS.anomalySearchMode,
      magneticFieldGain:
        typeof parsed.magneticFieldGain === "number" &&
        Number.isFinite(parsed.magneticFieldGain)
          ? Math.max(1, Math.min(10, Math.round(parsed.magneticFieldGain)))
          : DEFAULT_SETTINGS.magneticFieldGain,
      emVisionHideVideo:
        typeof parsed.emVisionHideVideo === "boolean"
          ? parsed.emVisionHideVideo
          : DEFAULT_SETTINGS.emVisionHideVideo,
    };
  } catch {
    return urlRoom
      ? { ...DEFAULT_SETTINGS, meshEnabled: true, meshRoomCode: urlRoom }
      : DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: AssistantSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage errors
  }
}
