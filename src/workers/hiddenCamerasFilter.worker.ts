/// <reference lib="webworker" />

export interface HiddenCameraWorkerInput {
  frameId: number;
  width: number;
  height: number;
  sensitivity: number;
  pixelsBuffer: ArrayBuffer;
}

export interface HiddenCameraTarget {
  cx: number;
  cy: number;
  radius: number;
  kind: "оптика" | "ИК-диод" | "блик";
  confidence: number;
}

export interface HiddenCameraWorkerOutput {
  frameId: number;
  width: number;
  height: number;
  computeMs: number;
  targets: HiddenCameraTarget[];
  overlayBuffer: ArrayBuffer;
}

self.onmessage = (ev: MessageEvent<HiddenCameraWorkerInput>) => {
  const t0 = performance.now();
  const { frameId, width, height, sensitivity, pixelsBuffer } = ev.data;
  const src = new Uint8ClampedArray(pixelsBuffer);
  const out = new Uint8ClampedArray(width * height * 4);
  const luma = new Uint8Array(width * height);
  const irScore = new Float32Array(width * height);

  for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
    const r = src[p];
    const g = src[p + 1];
    const b = src[p + 2];
    luma[i] = (r * 77 + g * 150 + b * 29) >> 8;
    // Near-IR LED emitters recorded by CMOS cameras show characteristic violet/magenta channel bleed
    const magentaBleed = r * 0.65 + b * 0.9 - g * 1.35;
    irScore[i] = magentaBleed > 22 ? magentaBleed : 0;
  }

  const sensNorm = Math.max(0.2, Math.min(1, sensitivity / 100));
  const brightCutoff = Math.round(238 - sensNorm * 32); // 206..232
  const irCutoff = Math.round(78 - sensNorm * 36); // 42..71

  const rawPoints: Array<{
    x: number;
    y: number;
    score: number;
    kind: "оптика" | "ИК-диод" | "блик";
  }> = [];

  // Step 1: Pixel-level specular glint & IR hotspot shading
  for (let y = 3; y < height - 3; y++) {
    const row = y * width;
    for (let x = 3; x < width - 3; x++) {
      const idx = row + x;
      const lum = luma[idx];
      const ir = irScore[idx];
      const p = idx * 4;

      // Annulus surrounding contrast (classic lens pinhole: tiny bright glint centered inside dark glass/iris ring)
      const ringAvg =
        (luma[(y - 3) * width + x] +
          luma[(y + 3) * width + x] +
          luma[row + (x - 3)] +
          luma[row + (x + 3)] +
          luma[(y - 2) * width + (x - 2)] +
          luma[(y + 2) * width + (x + 2)] +
          luma[(y - 2) * width + (x + 2)] +
          luma[(y + 2) * width + (x - 2)]) /
        8;

      const contrast = lum - ringAvg;
      const isIrSpike = ir >= irCutoff && lum > 110;
      const isOpticGlint = lum >= brightCutoff && contrast >= 42;

      if (isIrSpike) {
        out[p] = 255;
        out[p + 1] = 72;
        out[p + 2] = 126;
        out[p + 3] = 225;
        if (x % 2 === 0 && y % 2 === 0) {
          rawPoints.push({
            x,
            y,
            score: Math.min(99, Math.round(ir * 1.15)),
            kind: "ИК-диод",
          });
        }
      } else if (isOpticGlint) {
        const isDarkHousing = ringAvg < 115;
        out[p] = isDarkHousing ? 251 : 56;
        out[p + 1] = isDarkHousing ? 191 : 232;
        out[p + 2] = isDarkHousing ? 36 : 255;
        out[p + 3] = 210;
        if (x % 2 === 0 && y % 2 === 0) {
          rawPoints.push({
            x,
            y,
            score: Math.min(98, Math.round(contrast * 0.9 + (isDarkHousing ? 22 : 0))),
            kind: isDarkHousing ? "оптика" : "блик",
          });
        }
      }
    }
  }

  // Step 2: Cluster adjacent hotspots into discrete candidate optical targets (max 6)
  rawPoints.sort((a, b) => b.score - a.score);
  const targets: HiddenCameraTarget[] = [];
  const minDistSq = Math.pow(Math.max(12, width * 0.08), 2);

  for (const pt of rawPoints) {
    if (targets.length >= 6) break;
    let merged = false;
    for (const t of targets) {
      const dx = t.cx * width - pt.x;
      const dy = t.cy * height - pt.y;
      if (dx * dx + dy * dy < minDistSq) {
        merged = true;
        break;
      }
    }
    if (!merged && pt.score >= Math.round(64 - sensNorm * 22)) {
      targets.push({
        cx: Number((pt.x / width).toFixed(3)),
        cy: Number((pt.y / height).toFixed(3)),
        radius: 0.045,
        kind: pt.kind,
        confidence: pt.score,
      });
    }
  }

  const computeMs = Number((performance.now() - t0).toFixed(1));
  const result: HiddenCameraWorkerOutput = {
    frameId,
    width,
    height,
    computeMs,
    targets,
    overlayBuffer: out.buffer,
  };
  self.postMessage(result, [out.buffer]);
};
