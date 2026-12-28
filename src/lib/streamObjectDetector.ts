import type { RemoteTrackedEntity } from "../types";

const SCAN_W = 96;
const SCAN_H = 54;

export interface StreamScanState {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  prevLuma: Uint8Array | null;
}

export function createStreamScanState(): StreamScanState | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = SCAN_W;
  canvas.height = SCAN_H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true, alpha: false });
  if (!ctx) return null;
  return { canvas, ctx, prevLuma: null };
}

/**
 * Fast (~1ms) on-device salient contrast & motion detector for secondary/remote
 * WebRTC camera streams (and 5 FPS image fallback) so AR bounding boxes & object
 * labels stay visible even when cloud AI vision is rate-limited or pending.
 */
export function scanVideoForEntities(
  source: HTMLVideoElement | HTMLImageElement,
  state: StreamScanState
): RemoteTrackedEntity[] {
  if (typeof HTMLVideoElement !== "undefined" && source instanceof HTMLVideoElement) {
    if (source.readyState < 2 || source.videoWidth <= 0 || source.videoHeight <= 0) {
      return [];
    }
  } else if (typeof HTMLImageElement !== "undefined" && source instanceof HTMLImageElement) {
    if (!source.complete || source.naturalWidth <= 0 || source.naturalHeight <= 0) {
      return [];
    }
  }

  state.ctx.drawImage(source, 0, 0, SCAN_W, SCAN_H);
  const rgba = state.ctx.getImageData(0, 0, SCAN_W, SCAN_H).data;
  const luma = new Uint8Array(SCAN_W * SCAN_H);
  for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
    luma[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  }

  const prevLuma = state.prevLuma;
  const cols = 8;
  const rows = 5;
  const cellW = Math.floor(SCAN_W / cols);
  const cellH = Math.floor(SCAN_H / rows);

  const candidates: Array<{
    cx: number;
    cy: number;
    w: number;
    h: number;
    score: number;
    moving: boolean;
  }> = [];

  for (let r = 0; r < rows; r++) {
    const y0 = Math.max(1, r * cellH + 1);
    const y1 = Math.min(SCAN_H - 2, (r + 1) * cellH - 1);
    for (let c = 0; c < cols; c++) {
      const x0 = Math.max(1, c * cellW + 1);
      const x1 = Math.min(SCAN_W - 2, (c + 1) * cellW - 1);
      let gradSum = 0;
      let diffSum = 0;
      let count = 0;
      for (let y = y0; y <= y1; y += 2) {
        const rowOff = y * SCAN_W;
        for (let x = x0; x <= x1; x += 2) {
          const idx = rowOff + x;
          const gx = Math.abs(luma[idx + 1] - luma[idx - 1]);
          const gy = Math.abs(luma[idx + SCAN_W] - luma[idx - SCAN_W]);
          gradSum += gx + gy;
          if (prevLuma) {
            diffSum += Math.abs(luma[idx] - prevLuma[idx]);
          }
          count++;
        }
      }
      if (count === 0) continue;
      const avgGrad = gradSum / count;
      const avgDiff = diffSum / count;
      const nx = (c + 0.5) / cols;
      const ny = (r + 0.5) / rows;
      const centerBoost = 1.18 - Math.hypot(nx - 0.5, ny - 0.5) * 0.42;
      const score = (avgGrad * 0.85 + avgDiff * 1.8) * centerBoost;

      if (avgGrad >= 17 || avgDiff >= 12) {
        candidates.push({
          cx: Number(nx.toFixed(3)),
          cy: Number(ny.toFixed(3)),
          w: avgDiff >= 13 ? 0.24 : 0.22,
          h: avgDiff >= 13 ? 0.28 : 0.24,
          score,
          moving: avgDiff >= 13,
        });
      }
    }
  }

  state.prevLuma = luma;
  candidates.sort((a, b) => b.score - a.score);

  const chosen: typeof candidates = [];
  for (let i = 0; i < candidates.length && chosen.length < 4; i++) {
    const cand = candidates[i];
    if (chosen.some((k) => Math.hypot(k.cx - cand.cx, k.cy - cand.cy) < 0.24)) {
      continue;
    }
    chosen.push(cand);
  }

  return chosen.map((c, idx) => ({
    kind: c.moving ? "action" : "object",
    label: c.moving ? "Движение" : `Объект ${idx + 1}`,
    action: c.moving ? "активность" : "в кадре",
    cx: c.cx,
    cy: c.cy,
    w: c.w,
    h: c.h,
  }));
}
