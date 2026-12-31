import type {
  DeviceCapabilityProfile,
  DevicePerformanceTier,
  MeshNodeTelemetry,
} from "../types";

let cachedHardwareGpu: boolean | null = null;

/**
 * Probes WebGL hardware acceleration once per session (rejects SwiftShader / llvmpipe software renderers).
 */
export function detectHardwareGpu(): boolean {
  if (cachedHardwareGpu !== null) return cachedHardwareGpu;
  if (typeof document === "undefined") {
    cachedHardwareGpu = true;
    return true;
  }
  try {
    const canvas = document.createElement("canvas");
    const gl =
      (canvas.getContext("webgl") as WebGLRenderingContext | null) ||
      (canvas.getContext("experimental-webgl") as WebGLRenderingContext | null);
    if (!gl) {
      cachedHardwareGpu = false;
      return false;
    }
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = dbg
      ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "")
      : String(gl.getParameter(gl.RENDERER) || "");
    const lower = renderer.toLowerCase();
    const isSoftware =
      lower.includes("swiftshader") ||
      lower.includes("llvmpipe") ||
      lower.includes("software") ||
      lower.includes("microsoft basic render");
    cachedHardwareGpu = !isSoftware;
  } catch {
    cachedHardwareGpu = true;
  }
  return cachedHardwareGpu;
}

export interface ComputeDeviceProfileInput {
  ecoActive: boolean;
  networkConstrained: boolean;
  networkType: string | null;
  networkEffectiveType: string | null;
  networkRttMs: number | null;
  networkDownlinkMbps: number | null;
  networkSaveData: boolean;
  networkSignature: string;
  batteryPct: number | null;
  charging: boolean | null;
  isMobileViewport: boolean;
}

export function computeDeviceCapabilityProfile(
  input: ComputeDeviceProfileInput
): DeviceCapabilityProfile {
  const rawCores =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    Number.isFinite(navigator.hardwareConcurrency)
      ? Math.max(1, Math.min(32, Math.round(navigator.hardwareConcurrency)))
      : 4;
  const rawMem =
    typeof navigator !== "undefined" &&
    typeof (navigator as Navigator & { deviceMemory?: number }).deviceMemory ===
      "number" &&
    Number.isFinite(
      (navigator as Navigator & { deviceMemory?: number }).deviceMemory
    )
      ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory!
      : null;
  const hasHardwareGpu = detectHardwareGpu();

  let score = 0;
  // CPU contribution (up to 45 pts)
  score += Math.min(45, rawCores * 5);
  // RAM contribution (up to 35 pts; fallback 18 when browser masks deviceMemory)
  if (rawMem !== null) {
    if (rawMem >= 8) score += 35;
    else if (rawMem >= 6) score += 28;
    else if (rawMem >= 4) score += 22;
    else if (rawMem >= 2) score += 12;
    else score += 4;
  } else {
    score += rawCores >= 8 ? 26 : 18;
  }
  // Hardware GPU vs software rasterizer
  score += hasHardwareGpu ? 20 : 0;
  // Power & thermal headroom
  if (input.charging === true) score += 15;
  else if (typeof input.batteryPct === "number" && input.batteryPct <= 20) score -= 22;
  if (input.ecoActive) score -= 24;
  if (input.networkConstrained) score -= 12;
  if (!input.isMobileViewport && rawCores >= 6) score += 6;

  const powerScore = Math.max(10, Math.min(120, Math.round(score)));

  let tier: DevicePerformanceTier = "balanced";
  if (
    powerScore < 46 ||
    input.ecoActive ||
    !hasHardwareGpu ||
    rawCores <= 2 ||
    (rawMem !== null && rawMem <= 2)
  ) {
    tier = "low";
  } else if (
    powerScore >= 76 &&
    rawCores >= 6 &&
    (rawMem === null || rawMem >= 6) &&
    !input.networkConstrained
  ) {
    tier = "high";
  }

  if (tier === "low") {
    return {
      tier,
      cpuCores: rawCores,
      memoryGb: rawMem,
      hasHardwareGpu,
      powerScore,
      networkType: input.networkType ?? input.networkEffectiveType,
      downlinkMbps: input.networkDownlinkMbps,
      rttMs: input.networkRttMs,
      networkSignature: input.networkSignature,
      maxWorkers: Math.min(4, Math.max(2, rawCores)),
      workerFrameSkip: 1,
      idealCameraWidth: 640,
      idealCameraHeight: 360,
      idealCameraFps: 30,
      visionIntervalScale: input.networkConstrained ? 2.1 : 1.75,
      maxRemoteVideoStreams: 1,
    };
  }

  if (tier === "high") {
    return {
      tier,
      cpuCores: rawCores,
      memoryGb: rawMem,
      hasHardwareGpu,
      powerScore,
      networkType: input.networkType ?? input.networkEffectiveType,
      downlinkMbps: input.networkDownlinkMbps,
      rttMs: input.networkRttMs,
      networkSignature: input.networkSignature,
      maxWorkers: 15,
      workerFrameSkip: 0,
      idealCameraWidth: 960,
      idealCameraHeight: 540,
      idealCameraFps: 60,
      visionIntervalScale: 0.9,
      maxRemoteVideoStreams: 4,
    };
  }

  return {
    tier,
    cpuCores: rawCores,
    memoryGb: rawMem,
    hasHardwareGpu,
    powerScore,
    networkType: input.networkType ?? input.networkEffectiveType,
    downlinkMbps: input.networkDownlinkMbps,
    rttMs: input.networkRttMs,
    networkSignature: input.networkSignature,
    maxWorkers: Math.min(9, Math.max(4, rawCores)),
    workerFrameSkip: 0,
    idealCameraWidth: 960,
    idealCameraHeight: 540,
    idealCameraFps: 45,
    visionIntervalScale: input.networkConstrained ? 1.45 : 1.15,
    maxRemoteVideoStreams: 2,
  };
}

/**
 * Scores a remote mesh node for automatic swarm task distribution (CPU/GPU power, headroom, latency, thermals).
 */
export function scoreMeshComputePeer(node: MeshNodeTelemetry): number {
  if (!node.online || node.nodeId.endsWith("_cam2")) return -1;
  if (node.capabilities?.ai === false) return -1;
  let score = node.computeScore ?? 30;
  const power = node.capabilities?.powerScore;
  if (typeof power === "number" && Number.isFinite(power)) {
    score += power * 0.8;
  } else if (node.capabilities?.tier === "high") {
    score += 75;
  } else if (node.capabilities?.tier === "balanced") {
    score += 45;
  }
  if (node.role === "compute") score += 45;
  if (node.charging === true) score += 18;
  if (node.thermalThrottled) score -= 55;
  if (typeof node.activeTasksCount === "number" && node.activeTasksCount > 0) {
    score -= node.activeTasksCount * 18;
  }
  if (typeof node.p2pLatencyMs === "number" && Number.isFinite(node.p2pLatencyMs)) {
    score -= Math.min(30, node.p2pLatencyMs * 0.12);
  }
  if (node.p2pStatus === "open") score += 10;
  return Math.round(score);
}
