export type TrackKind = "person" | "action" | "object";

export interface WorkerTrackState {
  id: number;
  cx: number;
  cy: number;
  vx: number;
  vy: number;
  segCx: number;
  segCy: number;
  segW: number;
  segH: number;
  motionEnergy: number;
  confidence: number;
  outOfFrame: boolean;
}

const GW = 160;
const GH = 90;
const PATCH_W = 11;
const PATCH_H = 11;
const PATCH_LEN = PATCH_W * PATCH_H;

/**
 * Self-contained dedicated per-label Web Worker source.
 * Each active spatial label runs in its OWN OS thread:
 * - Ego-motion compensation (shake/pan removal)
 * - Coarse-to-fine NCC + wide fast-object recovery ring + sub-pixel parabolic fit
 * - Live motion/silhouette segmentation for 'person' and 'action' zones
 * - Zero heap allocations inside the hot tracking loop
 */
const WORKER_SCRIPT = `
const GW = ${GW};
const GH = ${GH};
const PATCH_W = ${PATCH_W};
const PATCH_H = ${PATCH_H};
const PATCH_LEN = ${PATCH_LEN};

const scratch = new Float32Array(PATCH_LEN);
const freshPatch = new Float32Array(PATCH_LEN);
let template = new Float32Array(PATCH_LEN);

let active = false;
let trackId = 0;
let kind = "object";
let cx = 0, cy = 0, w = 16, h = 16;
let vx = 0, vy = 0;
let segCx = 0, segCy = 0, segW = 16, segH = 16;
let motionEnergy = 0;
let confidence = 0;
let patchReady = false;
let blurCoastFrames = 0;
let lostFrames = 0;

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function samplePatch(luma, pxCenter, pyCenter, halfX, halfY, out) {
  let mean = 0;
  let idx = 0;
  for (let py = 0; py < PATCH_H; py++) {
    const fy = (py / (PATCH_H - 1)) * 2 - 1;
    const gy = clamp(Math.round(pyCenter + fy * halfY), 0, GH - 1);
    const rowOff = gy * GW;
    for (let px = 0; px < PATCH_W; px++) {
      const fx = (px / (PATCH_W - 1)) * 2 - 1;
      const gx = clamp(Math.round(pxCenter + fx * halfX), 0, GW - 1);
      const val = luma[rowOff + gx];
      out[idx++] = val;
      mean += val;
    }
  }
  mean /= PATCH_LEN;
  let energy = 0;
  for (let i = 0; i < PATCH_LEN; i++) {
    const d = out[i] - mean;
    out[i] = d;
    energy += d * d;
  }
  const std = Math.sqrt(energy);
  if (std < 14) return false;
  const inv = 1 / std;
  for (let i = 0; i < PATCH_LEN; i++) out[i] *= inv;
  return true;
}

function scorePatch(luma, pxCenter, pyCenter, halfX, halfY) {
  if (!samplePatch(luma, pxCenter, pyCenter, halfX, halfY, scratch)) return -1;
  let dot = 0;
  for (let i = 0; i < PATCH_LEN; i++) dot += template[i] * scratch[i];
  return dot;
}

// Fast local motion segmentation inside tracked person/action box
function segmentMotion(luma, prevLuma, camShiftX, camShiftY, lockStatic) {
  const x0 = clamp(Math.floor(cx - w * 0.52), 0, GW - 1);
  const x1 = clamp(Math.ceil(cx + w * 0.52), 0, GW - 1);
  const y0 = clamp(Math.floor(cy - h * 0.52), 0, GH - 1);
  const y1 = clamp(Math.ceil(cy + h * 0.52), 0, GH - 1);
  const sx = Math.round(camShiftX);
  const sy = Math.round(camShiftY);

  let sumW = 0, sumX = 0, sumY = 0;
  let minMx = x1, maxMx = x0, minMy = y1, maxMy = y0;
  let activeSamples = 0, totalSamples = 0;

  for (let y = y0; y <= y1; y += 2) {
    const py = y - sy;
    if (py < 0 || py >= GH) continue;
    const row = y * GW;
    const pRow = py * GW;
    for (let x = x0; x <= x1; x += 2) {
      const px = x - sx;
      if (px < 0 || px >= GW) continue;
      totalSamples++;
      const d = Math.abs(luma[row + x] - prevLuma[pRow + px]);
      if (d > 16) {
        const wt = d - 14;
        sumW += wt;
        sumX += x * wt;
        sumY += y * wt;
        activeSamples++;
        if (x < minMx) minMx = x;
        if (x > maxMx) maxMx = x;
        if (y < minMy) minMy = y;
        if (y > maxMy) maxMy = y;
      }
    }
  }

  const instEnergy = totalSamples > 0 ? clamp((activeSamples / totalSamples) * 3.2, 0, 1) : 0;
  motionEnergy = motionEnergy * 0.65 + instEnergy * 0.35;

  if (lockStatic && motionEnergy < 0.14) {
    segCx = cx;
    segCy = cy;
    return;
  }

  if (sumW > 55 && activeSamples >= 5) {
    const mCx = sumX / sumW;
    const mCy = sumY / sumW;
    const mW = clamp((maxMx - minMx) + 6, w * 0.48, w * 1.25);
    const mH = clamp((maxMy - minMy) + 6, h * 0.48, h * 1.25);
    const blend = kind === "action" ? 0.35 : 0.16;
    segCx += (mCx - segCx) * blend;
    segCy += (mCy - segCy) * blend;
    segW += (mW - segW) * 0.18;
    segH += (mH - segH) * 0.18;
  } else {
    segCx += (cx - segCx) * 0.18;
    segCy += (cy - segCy) * 0.18;
    segW += (w - segW) * 0.15;
    segH += (h - segH) * 0.15;
  }
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === "clear") {
    active = false;
    patchReady = false;
    confidence = 0;
    lostFrames = 0;
    return;
  }

  if (msg.type === "init") {
    active = true;
    trackId = msg.id;
    kind = msg.kind || "object";
    cx = msg.cx;
    cy = msg.cy;
    w = msg.w;
    h = msg.h;
    if (msg.keepVelocity !== true) {
      vx = 0;
      vy = 0;
      segCx = cx;
      segCy = cy;
      segW = w;
      segH = h;
      motionEnergy = 0;
    }
    confidence = msg.confidence;
    blurCoastFrames = 0;
    lostFrames = 0;
    if (msg.patch) {
      template.set(new Float32Array(msg.patch));
      patchReady = true;
    } else if (msg.noPatchReset !== true) {
      patchReady = false;
    }
    return;
  }

  if (msg.type === "frame") {
    if (!active) {
      self.postMessage({ type: "idle", id: trackId });
      return;
    }

    const luma = new Uint8Array(msg.luma);
    const prevLuma = msg.prevLuma ? new Uint8Array(msg.prevLuma) : null;
    const camShiftX = msg.camShiftX;
    const camShiftY = msg.camShiftY;
    const camSpeed = msg.camSpeed;
    const shakeLevel = msg.shakeLevel;
    const frameDt = msg.frameDt;

    // 1) Ego-motion shift (exit cleanly once center leaves camera frame)
    let outOfFrame = false;
    if (camShiftX !== 0 || camShiftY !== 0) {
      cx += camShiftX;
      cy += camShiftY;
      segCx += camShiftX;
      segCy += camShiftY;
      if (cx < 1 || cx > GW - 1 || cy < 1 || cy > GH - 1) {
        active = false;
        outOfFrame = true;
      }
    }

    const shaking = camSpeed >= 1.2 || shakeLevel > 0.14;
    let lockedStill = false;

    if (!outOfFrame && patchReady) {
      const speed = Math.hypot(vx, vy);
      const isFastObject = speed > 22;
      const predX = speed > 2.5 ? clamp(cx + vx * frameDt, 0, GW - 1) : cx;
      const predY = speed > 2.5 ? clamp(cy + vy * frameDt, 0, GH - 1) : cy;
      const halfX = clamp(w * 0.32, 4, 22);
      const halfY = clamp(h * 0.32, 4, 16);

      const stayScore = scorePatch(luma, cx, cy, halfX, halfY);
      const predScore = (predX !== cx || predY !== cy)
        ? scorePatch(luma, predX, predY, halfX, halfY)
        : stayScore;

      let bestScore = stayScore;
      let scX = cx, scY = cy;
      let bestX = cx, bestY = cy;

      if (predScore > stayScore + 0.025) {
        bestScore = predScore;
        scX = predX;
        scY = predY;
        bestX = predX;
        bestY = predY;
      }

      // Stationary rock-solid lock: webcam compression shimmer gives 0.78..0.96 NCC even when completely still!
      const cameraStill = Math.abs(camShiftX) < 0.02 && Math.abs(camShiftY) < 0.02 && !shaking && camSpeed < 0.35;
      const skipSearch = stayScore >= (cameraStill ? 0.78 : 0.88) && speed < 3.0 && !shaking && camSpeed < 0.35;

      if (!skipSearch) {
        const coarseRange = clamp(Math.round(8 + speed * 0.075 + camSpeed * 1.05), 8, 30);
        const distPenalty = isFastObject || shaking ? 0.0022 : 0.0055;

        for (let dy = -coarseRange; dy <= coarseRange; dy += 2) {
          const gy = clamp(scY + dy, 0, GH - 1);
          for (let dx = -coarseRange; dx <= coarseRange; dx += 2) {
            const gx = clamp(scX + dx, 0, GW - 1);
            const rawS = scorePatch(luma, gx, gy, halfX, halfY);
            const dPred = Math.hypot(gx - scX, gy - scY);
            const pen = rawS - dPred * distPenalty;
            if (pen > bestScore) {
              bestScore = pen;
              bestX = gx;
              bestY = gy;
            }
          }
        }

        // Wide fast-object recovery ring runs off-main-thread without affecting any other label
        if (bestScore < 0.56) {
          const leadX = clamp(predX + vx * frameDt * 0.5, 0, GW - 1);
          const leadY = clamp(predY + vy * frameDt * 0.5, 0, GH - 1);
          for (let dy = -24; dy <= 24; dy += 4) {
            const gy = clamp(leadY + dy, 0, GH - 1);
            for (let dx = -36; dx <= 36; dx += 4) {
              if (Math.abs(leadX + dx - scX) <= coarseRange && Math.abs(gy - scY) <= coarseRange) continue;
              const gx = clamp(leadX + dx, 0, GW - 1);
              const rawS = scorePatch(luma, gx, gy, halfX, halfY);
              if (rawS > bestScore + 0.04) {
                bestScore = rawS;
                bestX = gx;
                bestY = gy;
              }
            }
          }
        }

        const baseX = Math.round(bestX);
        const baseY = Math.round(bestY);
        let peakRaw = scorePatch(luma, baseX, baseY, halfX, halfY);
        let peakX = baseX, peakY = baseY;
        for (let dy = -1; dy <= 1; dy++) {
          const gy = clamp(baseY + dy, 0, GH - 1);
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const gx = clamp(baseX + dx, 0, GW - 1);
            const s = scorePatch(luma, gx, gy, halfX, halfY);
            if (s > peakRaw) {
              peakRaw = s;
              peakX = gx;
              peakY = gy;
            }
          }
        }

        const jumpDist = Math.hypot(peakX - cx, peakY - cy);
        const scoreGain = peakRaw - stayScore;
        const acceptFloor = isFastObject || shaking ? 0.38 : 0.48;
        const moveAllowed =
          peakRaw >= acceptFloor &&
          (stayScore < 0.76 || scoreGain > (shaking ? 0.02 : 0.045) || jumpDist >= (shaking ? 1.1 : 1.5));

        if (moveAllowed) {
          lostFrames = 0;
          const sL = scorePatch(luma, clamp(peakX - 1, 0, GW - 1), peakY, halfX, halfY);
          const sR = scorePatch(luma, clamp(peakX + 1, 0, GW - 1), peakY, halfX, halfY);
          const sU = scorePatch(luma, peakX, clamp(peakY - 1, 0, GH - 1), halfX, halfY);
          const sD = scorePatch(luma, peakX, clamp(peakY + 1, 0, GH - 1), halfX, halfY);

          const denomX = sL - 2 * peakRaw + sR;
          const denomY = sU - 2 * peakRaw + sD;
          const subX = Math.abs(denomX) > 1e-4 ? clamp((0.5 * (sL - sR)) / denomX, -0.45, 0.45) : 0;
          const subY = Math.abs(denomY) > 1e-4 ? clamp((0.5 * (sU - sD)) / denomY, -0.45, 0.45) : 0;

          const dx = peakX + subX - cx;
          const dy = peakY + subY - cy;
          const stepLen = Math.hypot(dx, dy);
          const deadzone = shaking || isFastObject ? 0.28 : stayScore >= 0.75 ? 0.95 : 0.65;

          if (stepLen > deadzone) {
            const alpha = stepLen > 2.8 || isFastObject ? 0.92 : stepLen > 1.4 ? 0.72 : 0.52;
            const beta = stepLen > 3.0 || isFastObject ? 0.30 : 0.14;
            const nextCx = cx + alpha * dx;
            const nextCy = cy + alpha * dy;
            if (nextCx < 1 || nextCx > GW - 1 || nextCy < 1 || nextCy > GH - 1) {
              active = false;
              outOfFrame = true;
            } else {
              cx = nextCx;
              cy = nextCy;
              vx = clamp(vx * 0.58 + (beta * dx) / frameDt, -480, 480);
              vy = clamp(vy * 0.58 + (beta * dy) / frameDt, -480, 480);
              confidence = clamp(confidence * 0.88 + peakRaw * 0.16, 0, 1);
              blurCoastFrames = 0;

              if (peakRaw > 0.84 && stepLen >= 0.9 && stepLen < 8) {
                const rate = peakRaw > 0.92 ? 0.03 : 0.05;
                if (samplePatch(luma, cx, cy, halfX, halfY, freshPatch)) {
                  const keep = 1 - rate;
                  for (let k = 0; k < PATCH_LEN; k++) {
                    template[k] = template[k] * keep + freshPatch[k] * rate;
                  }
                }
              }
            }
          } else {
            vx = 0;
            vy = 0;
            blurCoastFrames = 0;
            lockedStill = cameraStill;
          }
        } else if (peakRaw < 0.44 && stayScore < 0.48) {
          // Object disappeared or was replaced by background — evict swiftly so no ghost labels remain
          lostFrames += 1;
          const maxLost = isFastObject || shaking ? 7 : 4;
          if ((isFastObject || shaking) && blurCoastFrames < 3) {
            const nextCx = cx + vx * frameDt * 0.7;
            const nextCy = cy + vy * frameDt * 0.7;
            if (nextCx < 1 || nextCx > GW - 1 || nextCy < 1 || nextCy > GH - 1) {
              active = false;
              outOfFrame = true;
            } else {
              cx = nextCx;
              cy = nextCy;
              vx *= 0.84;
              vy *= 0.84;
              blurCoastFrames++;
              confidence *= 0.86;
            }
          } else {
            vx *= 0.55;
            vy *= 0.55;
            confidence *= 0.72;
            if (lostFrames >= maxLost || confidence <= 0.18) {
              active = false;
              outOfFrame = true;
              confidence = 0;
            }
          }
        } else {
          lostFrames = 0;
          vx = 0;
          vy = 0;
          blurCoastFrames = 0;
          lockedStill = cameraStill;
          confidence = clamp(Math.max(confidence, stayScore * 0.96), 0, 1);
        }
      } else {
        lostFrames = 0;
        vx = 0;
        vy = 0;
        blurCoastFrames = 0;
        lockedStill = cameraStill;
        confidence = clamp(Math.max(confidence, stayScore * 0.98), 0, 1);
      }

      if (Math.abs(vx) < 2.2) vx = 0;
      if (Math.abs(vy) < 2.2) vy = 0;
    }

    // 2) Live person/action silhouette & motion segmentation in the same dedicated thread
    if (!outOfFrame && prevLuma && (kind === "person" || kind === "action")) {
      segmentMotion(luma, prevLuma, camShiftX, camShiftY, lockedStill);
    } else if (!outOfFrame) {
      segCx = cx;
      segCy = cy;
      segW = w;
      segH = h;
      motionEnergy *= 0.8;
    }

    self.postMessage({
      type: "state",
      id: trackId,
      cx,
      cy,
      vx,
      vy,
      segCx,
      segCy,
      segW,
      segH,
      motionEnergy,
      confidence,
      outOfFrame,
    });
  }
};
`;

export class LabelWorkerPool {
  private workers: Array<Worker | null> = [];
  private busy: Uint8Array;
  private idleTimers: Array<number | null> = [];
  private slotKinds: TrackKind[] = [];
  private blobUrl: string | null = null;
  private slotCount: number;
  private maxWorkers: number;
  private supported = typeof Worker !== "undefined" && typeof Blob !== "undefined";
  private onState: (slotIdx: number, state: WorkerTrackState) => void;
  private static readonly IDLE_TERMINATE_MS = 10_000;

  constructor(
    slotCount: number,
    onState: (slotIdx: number, state: WorkerTrackState) => void
  ) {
    this.slotCount = slotCount;
    this.maxWorkers = slotCount;
    this.busy = new Uint8Array(slotCount);
    this.onState = onState;

    for (let i = 0; i < slotCount; i++) {
      this.workers.push(null);
      this.idleTimers.push(null);
      this.slotKinds.push("object");
    }

    if (this.supported) {
      try {
        const blob = new Blob([WORKER_SCRIPT], { type: "application/javascript" });
        this.blobUrl = URL.createObjectURL(blob);
      } catch {
        this.supported = false;
      }
    }
  }

  private cancelIdleTimer(slotIdx: number): void {
    const t = this.idleTimers[slotIdx];
    if (t !== null && typeof window !== "undefined") {
      window.clearTimeout(t);
      this.idleTimers[slotIdx] = null;
    }
  }

  private scheduleIdleTerminate(slotIdx: number): void {
    this.cancelIdleTimer(slotIdx);
    if (typeof window === "undefined") return;
    this.idleTimers[slotIdx] = window.setTimeout(() => {
      this.idleTimers[slotIdx] = null;
      const w = this.workers[slotIdx];
      if (!w) return;
      try {
        w.terminate();
      } catch {
        // ignore terminate errors
      }
      this.workers[slotIdx] = null;
      this.busy[slotIdx] = 0;
    }, LabelWorkerPool.IDLE_TERMINATE_MS);
  }

  private ensureWorker(slotIdx: number): Worker | null {
    if (!this.supported || !this.blobUrl || slotIdx < 0 || slotIdx >= this.slotCount) {
      return null;
    }
    this.cancelIdleTimer(slotIdx);
    const existing = this.workers[slotIdx];
    if (existing) return existing;
    if (this.getActiveWorkerCount() >= this.maxWorkers) {
      return null;
    }
    try {
      const w = new Worker(this.blobUrl);
      w.onmessage = (ev: MessageEvent) => {
        this.busy[slotIdx] = 0;
        const d = ev.data;
        if (d && d.type === "state") {
          this.onState(slotIdx, d as WorkerTrackState);
        }
      };
      w.onerror = () => {
        this.busy[slotIdx] = 0;
      };
      this.workers[slotIdx] = w;
      return w;
    } catch {
      return null;
    }
  }

  public setMaxWorkers(limit: number): void {
    const nextMax = Math.max(1, Math.min(this.slotCount, Math.round(limit)));
    this.maxWorkers = nextMax;
    let active = this.getActiveWorkerCount();
    if (active <= nextMax) return;
    for (let i = this.workers.length - 1; i >= 0 && active > nextMax; i--) {
      const w = this.workers[i];
      if (!w) continue;
      this.cancelIdleTimer(i);
      try {
        w.terminate();
      } catch {
        // ignore terminate errors
      }
      this.workers[i] = null;
      this.busy[i] = 0;
      active--;
    }
  }

  public isAvailable(): boolean {
    return this.supported && this.blobUrl !== null;
  }

  public initSlot(
    slotIdx: number,
    payload: {
      id: number;
      kind: TrackKind;
      cx: number;
      cy: number;
      w: number;
      h: number;
      confidence: number;
      patch: Float32Array | null;
      keepVelocity?: boolean;
      noPatchReset?: boolean;
    }
  ): void {
    const w = this.ensureWorker(slotIdx);
    if (!w) return;
    this.slotKinds[slotIdx] = payload.kind;
    this.busy[slotIdx] = 0;
    if (payload.patch) {
      const copy = payload.patch.slice(0).buffer;
      w.postMessage(
        {
          type: "init",
          id: payload.id,
          kind: payload.kind,
          cx: payload.cx,
          cy: payload.cy,
          w: payload.w,
          h: payload.h,
          confidence: payload.confidence,
          patch: copy,
          keepVelocity: payload.keepVelocity,
          noPatchReset: payload.noPatchReset,
        },
        [copy]
      );
    } else {
      w.postMessage({
        type: "init",
        id: payload.id,
        kind: payload.kind,
        cx: payload.cx,
        cy: payload.cy,
        w: payload.w,
        h: payload.h,
        confidence: payload.confidence,
        patch: null,
        keepVelocity: payload.keepVelocity,
        noPatchReset: payload.noPatchReset,
      });
    }
  }

  public clearSlot(slotIdx: number): void {
    if (slotIdx < 0 || slotIdx >= this.slotCount) return;
    this.busy[slotIdx] = 0;
    const w = this.workers[slotIdx];
    if (!w) return;
    w.postMessage({ type: "clear" });
    this.scheduleIdleTerminate(slotIdx);
  }

  /** Sends frame independently to a single label's dedicated worker; skips if busy (zero backlog!). */
  public dispatchFrame(
    slotIdx: number,
    luma: Uint8Array,
    prevLuma: Uint8Array | null,
    camShiftX: number,
    camShiftY: number,
    camSpeed: number,
    shakeLevel: number,
    frameDt: number
  ): void {
    const w = this.workers[slotIdx];
    if (!w || this.busy[slotIdx]) return;
    this.busy[slotIdx] = 1;

    const lumaCopy = luma.slice(0).buffer;
    const needsPrev =
      prevLuma !== null &&
      (this.slotKinds[slotIdx] === "person" || this.slotKinds[slotIdx] === "action");
    if (needsPrev && prevLuma) {
      const prevCopy = prevLuma.slice(0).buffer;
      w.postMessage(
        {
          type: "frame",
          luma: lumaCopy,
          prevLuma: prevCopy,
          camShiftX,
          camShiftY,
          camSpeed,
          shakeLevel,
          frameDt,
        },
        [lumaCopy, prevCopy]
      );
    } else {
      w.postMessage(
        {
          type: "frame",
          luma: lumaCopy,
          prevLuma: null,
          camShiftX,
          camShiftY,
          camSpeed,
          shakeLevel,
          frameDt,
        },
        [lumaCopy]
      );
    }
  }

  public getActiveWorkerCount(): number {
    let count = 0;
    for (let i = 0; i < this.workers.length; i++) {
      if (this.workers[i]) count++;
    }
    return count;
  }

  public dispose(): void {
    for (let i = 0; i < this.workers.length; i++) {
      this.cancelIdleTimer(i);
      try {
        this.workers[i]?.terminate();
      } catch {
        // ignore terminate errors
      }
      this.workers[i] = null;
      this.busy[i] = 0;
    }
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
  }
}
