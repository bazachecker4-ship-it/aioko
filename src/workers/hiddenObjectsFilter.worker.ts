/// <reference lib="webworker" />

export interface HiddenObjectWorkerInput {
  frameId: number;
  width: number;
  height: number;
  sensitivity: number;
  pixelsBuffer: ArrayBuffer;
}

export interface HiddenObjectBox {
  cx: number;
  cy: number;
  w: number;
  h: number;
  score: number;
  kind: "контур" | "тень";
}

export interface HiddenObjectWorkerOutput {
  frameId: number;
  width: number;
  height: number;
  computeMs: number;
  objects: HiddenObjectBox[];
  overlayBuffer: ArrayBuffer;
}

self.onmessage = (ev: MessageEvent<HiddenObjectWorkerInput>) => {
  const t0 = performance.now();
  const { frameId, width, height, sensitivity, pixelsBuffer } = ev.data;
  const src = new Uint8ClampedArray(pixelsBuffer);
  const out = new Uint8ClampedArray(width * height * 4);
  const luma = new Uint8Array(width * height);

  for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
    luma[i] = (src[p] * 77 + src[p + 1] * 150 + src[p + 2] * 29) >> 8;
  }

  const sensNorm = Math.max(0.2, Math.min(1, sensitivity / 100));
  const edgeThreshold = Math.round(58 - sensNorm * 34); // 24..51

  // Divide into 8x6 spatial sectors to cluster concealed high-contrast / shadow-hidden shapes
  const gridCols = 8;
  const gridRows = 6;
  const sectorEnergy = new Float32Array(gridCols * gridRows);
  const sectorDark = new Float32Array(gridCols * gridRows);

  for (let y = 1; y < height - 1; y++) {
    const rowOff = y * width;
    const prevOff = rowOff - width;
    const nextOff = rowOff + width;
    const gr = Math.min(gridRows - 1, Math.floor((y / height) * gridRows));

    for (let x = 1; x < width - 1; x++) {
      const idx = rowOff + x;
      const gx =
        -luma[prevOff + x - 1] +
        luma[prevOff + x + 1] -
        2 * luma[rowOff + x - 1] +
        2 * luma[rowOff + x + 1] -
        luma[nextOff + x - 1] +
        luma[nextOff + x + 1];
      const gy =
        -luma[prevOff + x - 1] -
        2 * luma[prevOff + x] -
        luma[prevOff + x + 1] +
        luma[nextOff + x - 1] +
        2 * luma[nextOff + x] +
        luma[nextOff + x + 1];

      const grad = Math.min(255, (Math.abs(gx) + Math.abs(gy)) >> 2);
      const val = luma[idx];

      // Enhance hidden details inside dark shadows using local micro-contrast
      const avgNeighbors =
        (luma[rowOff + x - 1] +
          luma[rowOff + x + 1] +
          luma[prevOff + x] +
          luma[nextOff + x]) >>
        2;
      const localRelief = Math.abs(val - avgNeighbors);
      const isDarkRegion = val < 72;

      const p = idx * 4;
      if (grad >= edgeThreshold || (isDarkRegion && localRelief >= Math.max(8, edgeThreshold >> 2))) {
        const gc = Math.min(gridCols - 1, Math.floor((x / width) * gridCols));
        const sIdx = gr * gridCols + gc;
        const boost = Math.min(255, grad * 1.45 + localRelief * 2.2);
        sectorEnergy[sIdx] += boost;
        if (isDarkRegion) sectorDark[sIdx] += 1;

        if (isDarkRegion) {
          // Concealed shadow detail: luminous electric cyan
          out[p] = 34;
          out[p + 1] = Math.min(255, 175 + (boost >> 2));
          out[p + 2] = 255;
          out[p + 3] = Math.min(215, 70 + (boost >> 1));
        } else {
          // Structural contour anomaly: crisp amber-teal wireframe
          out[p] = Math.min(255, 50 + (grad >> 1));
          out[p + 1] = 240;
          out[p + 2] = 195;
          out[p + 3] = Math.min(185, Math.max(36, boost >> 1));
        }
      }
    }
  }

  const pixelsPerSector = Math.max(1, (width / gridCols) * (height / gridRows));
  const minScore = 24 - sensNorm * 12;
  const candidates: Array<HiddenObjectBox & { raw: number }> = [];

  for (let r = 0; r < gridRows; r++) {
    for (let c = 0; c < gridCols; c++) {
      const sIdx = r * gridCols + c;
      const density = sectorEnergy[sIdx] / pixelsPerSector;
      if (density >= minScore) {
        const darkRatio = sectorDark[sIdx] / pixelsPerSector;
        candidates.push({
          cx: (c + 0.5) / gridCols,
          cy: (r + 0.5) / gridRows,
          w: 1.18 / gridCols,
          h: 1.18 / gridRows,
          score: Math.min(99, Math.round(density * 1.6)),
          kind: darkRatio > 0.08 ? "тень" : "контур",
          raw: density,
        });
      }
    }
  }

  candidates.sort((a, b) => b.raw - a.raw);
  const objects: HiddenObjectBox[] = [];
  for (const cand of candidates) {
    if (objects.length >= 5) break;
    const tooClose = objects.some(
      (o) => Math.abs(o.cx - cand.cx) < 0.14 && Math.abs(o.cy - cand.cy) < 0.16
    );
    if (!tooClose) {
      objects.push({
        cx: cand.cx,
        cy: cand.cy,
        w: cand.w,
        h: cand.h,
        score: cand.score,
        kind: cand.kind,
      });
    }
  }

  const computeMs = Number((performance.now() - t0).toFixed(1));
  const result: HiddenObjectWorkerOutput = {
    frameId,
    width,
    height,
    computeMs,
    objects,
    overlayBuffer: out.buffer,
  };
  self.postMessage(result, [out.buffer]);
};
