/// <reference lib="webworker" />

export interface EmHotspot {
  cx: number;
  cy: number;
  intensity: number; // 0..100
  excessPct: number; // how many % above surrounding ambient field
  kind: "emi" | "banding" | "spike" | "rf";
}

export interface EmFieldWorkerInput {
  frameId: number;
  width: number;
  height: number;
  sensitivity: number;
  magneticGain?: number;
  includeVisionContours?: boolean;
  magneticUt: number | null;
  magneticDeltaUt: number | null;
  magneticMicroUt?: number | null;
  vectorTiltDeg?: number | null;
  compassDeg: number | null;
  headingJitterDeg: number;
  accelVibration: number;
  bluetoothDevicesCount: number;
  networkRttMs: number | null;
  pixelsBuffer: ArrayBuffer;
}

export interface EmFieldWorkerOutput {
  frameId: number;
  width: number;
  height: number;
  computeMs: number;
  emAnomalyPct: number;
  ambientEmPct: number;
  opticalInterferencePct: number;
  spikeDetected: boolean;
  spikeStrength: number; // 0..100
  hotspots: EmHotspot[];
  sourcesSummary: string;
  peakCx: number;
  peakCy: number;
  overlayBuffer: ArrayBuffer;
  visionContourBuffer?: ArrayBuffer;
}

// Rolling baselines persisted in worker thread for true temporal spike detection
let baselineEmPct = 10;
let baselineEmVar = 16;
let prevBlockEnergy: Float32Array | null = null;
let prevW = 0;
let prevH = 0;

self.onmessage = (ev: MessageEvent<EmFieldWorkerInput>) => {
  const t0 = performance.now();
  const {
    frameId,
    width,
    height,
    sensitivity,
    magneticGain = 4,
    includeVisionContours = false,
    magneticUt,
    magneticDeltaUt,
    magneticMicroUt = null,
    vectorTiltDeg = null,
    compassDeg,
    headingJitterDeg,
    accelVibration,
    bluetoothDevicesCount,
    networkRttMs,
    pixelsBuffer,
  } = ev.data;

  const src = new Uint8ClampedArray(pixelsBuffer);
  const out = new Uint8ClampedArray(width * height * 4);
  const contourOut = includeVisionContours
    ? new Uint8ClampedArray(width * height * 4)
    : null;
  const sensNorm = Math.max(0.2, Math.min(1, sensitivity / 100));
  const gainFactor = Math.max(0.5, Math.min(2.5, 0.55 + magneticGain * 0.2));

  // 1. Grayscale luma + real camera rolling-shutter EM banding & high-frequency chroma EMI analysis
  const luma = new Float32Array(width * height);
  const rowMean = new Float32Array(height);
  const rowChromaNoise = new Float32Array(height);

  for (let y = 0; y < height; y++) {
    let lSum = 0;
    let cNoise = 0;
    const rowOff = y * width * 4;
    const lRow = y * width;
    for (let x = 0; x < width; x++) {
      const p = rowOff + x * 4;
      const r = src[p];
      const g = src[p + 1];
      const b = src[p + 2];
      const lum = (r * 77 + g * 150 + b * 29) >> 8;
      luma[lRow + x] = lum;
      lSum += lum;
      if (x > 0) {
        const pp = p - 4;
        const dr = r - src[pp];
        const dg = g - src[pp + 1];
        const db = b - src[pp + 2];
        cNoise += Math.abs(dr - dg) + Math.abs(db - dg);
      }
    }
    rowMean[y] = lSum / Math.max(1, width);
    rowChromaNoise[y] = cNoise / Math.max(1, width - 1);
  }

  let bandOscillation = 0;
  let chromaSpike = 0;
  for (let y = 2; y < height - 2; y++) {
    const localTrend = (rowMean[y - 2] + rowMean[y + 2]) * 0.5;
    bandOscillation += Math.abs(rowMean[y] - localTrend);
    chromaSpike += rowChromaNoise[y];
  }
  const avgBand = bandOscillation / Math.max(1, height - 4);
  const avgChroma = chromaSpike / Math.max(1, height - 4);

  // Dampen false motion contribution when hand is moving rapidly
  const motionDamp = Math.max(0.35, 1 - Math.min(0.65, accelVibration * 0.12));
  const opticalInterferencePct = Math.min(
    100,
    Math.round(
      (avgBand * 4.4 + Math.max(0, avgChroma - 3.6) * 1.45) *
        motionDamp *
        (0.65 + sensNorm * 0.7) *
        Math.min(1.6, gainFactor)
    )
  );

  // 2. Fuse real Magnetometer / Vector Tilt / Micro-Variations / Compass jitter + BLE RF presence
  let magAnomalyPct = 0;
  if (magneticDeltaUt !== null && Number.isFinite(magneticDeltaUt)) {
    const microBoost =
      magneticMicroUt !== null && Number.isFinite(magneticMicroUt)
        ? magneticMicroUt * 18 * gainFactor
        : 0;
    const tiltBoost =
      vectorTiltDeg !== null && Number.isFinite(vectorTiltDeg)
        ? vectorTiltDeg * 2.2 * gainFactor
        : 0;
    magAnomalyPct = Math.min(
      100,
      Math.round(
        magneticDeltaUt * (3.6 + sensNorm * 2.8) * gainFactor +
          microBoost * 0.55 +
          tiltBoost * 0.4
      )
    );
  } else if (magneticUt !== null && Number.isFinite(magneticUt)) {
    // Deviation from typical Earth baseline (~48 uT)
    magAnomalyPct = Math.min(
      100,
      Math.round(Math.abs(magneticUt - 48) * 2.1 * gainFactor)
    );
  }

  const compassAnomalyPct =
    accelVibration < 1.3
      ? Math.min(65, Math.round(headingJitterDeg * 6.5 * Math.min(1.5, gainFactor)))
      : 0;
  const rfPresenceBoost = Math.min(22, bluetoothDevicesCount * 7);

  const emAnomalyPct = Math.min(
    100,
    Math.round(
      Math.max(
        magAnomalyPct * 0.68 + opticalInterferencePct * 0.32,
        opticalInterferencePct * 0.72 + compassAnomalyPct * 0.45
      ) +
        rfPresenceBoost * 0.32
    )
  );

  // 3. Spatial grid energy + temporal burst delta across 12x8 cells
  const cols = 12;
  const rows = 8;
  const totalCells = cols * rows;
  const blockEnergy = new Float32Array(totalCells);
  const blockBand = new Float32Array(totalCells);
  const blockEdge = new Float32Array(totalCells);
  const cellPx = Math.max(1, (width / cols) * (height / rows));

  for (let y = 1; y < height - 1; y++) {
    const gr = Math.min(rows - 1, Math.floor((y / height) * rows));
    const localTrend = (rowMean[y - 1] + rowMean[y + 1]) * 0.5;
    const rowBand = Math.abs(rowMean[y] - localTrend);
    const lRow = y * width;
    for (let x = 1; x < width - 1; x++) {
      const gc = Math.min(cols - 1, Math.floor((x / width) * cols));
      const idx = gr * cols + gc;
      const p = (lRow + x) * 4;
      const pp = p - 4;
      const emPix = Math.abs(src[p] - src[pp] - (src[p + 1] - src[pp + 1]));
      const gx = luma[lRow + x + 1] - luma[lRow + x - 1];
      const gy = luma[lRow + width + x] - luma[lRow - width + x];
      const grad = Math.abs(gx) + Math.abs(gy);
      blockEnergy[idx] += emPix + rowBand * 3.1;
      blockBand[idx] += rowBand;
      blockEdge[idx] += grad;
    }
  }

  let maxBlockVal = 0;
  let peakC = Math.floor(cols / 2);
  let peakR = Math.floor(rows / 2);
  const blockSpike = new Float32Array(totalCells);

  if (!prevBlockEnergy || prevW !== width || prevH !== height) {
    prevBlockEnergy = new Float32Array(totalCells);
    for (let i = 0; i < totalCells; i++) {
      prevBlockEnergy[i] = blockEnergy[i] / cellPx;
    }
    prevW = width;
    prevH = height;
  }

  const cellScores = new Float32Array(totalCells);
  const invCellDenom = 1 / Math.max(8, 30 - sensNorm * 16);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const val = blockEnergy[i] / cellPx;
      const prevVal = prevBlockEnergy[i];
      const deltaBurst = Math.max(0, val - prevVal) * motionDamp;
      blockSpike[i] = deltaBurst;
      // Smooth temporal baseline per cell
      prevBlockEnergy[i] = prevVal * 0.8 + val * 0.2;

      if (val > maxBlockVal) {
        maxBlockVal = val;
        peakC = c;
        peakR = r;
      }

      const normIntensity = Math.min(100, val * invCellDenom * 100);
      const burstBoost = Math.min(100, deltaBurst * (4.5 + sensNorm * 4));
      cellScores[i] = Math.max(normIntensity, burstBoost);
    }
  }

  // Real surrounding ambient baseline: mean of calmest 75% of cells in frame
  const sortedScores = Array.from(cellScores).sort((a, b) => a - b);
  const calmCount = Math.max(1, Math.floor(totalCells * 0.75));
  let calmSum = 0;
  for (let i = 0; i < calmCount; i++) calmSum += sortedScores[i];
  const ambientEmPct = Math.min(100, Math.round(calmSum / calmCount));

  const candidateHotspots: Array<EmHotspot & { rawScore: number }> = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const score = Math.round(cellScores[i]);
      const excessPct = Math.round(score - ambientEmPct);
      const bandAvg = blockBand[i] / cellPx;
      const deltaBurst = blockSpike[i];
      const burstBoost = Math.min(100, Math.round(deltaBurst * (4.5 + sensNorm * 4)));
      // Require cell to meaningfully exceed surrounding ambient field (>= +10%)
      if (excessPct >= 10 && score >= Math.round(28 - sensNorm * 12)) {
        const kind: EmHotspot["kind"] =
          burstBoost >= 48 && deltaBurst > 2.8
            ? "spike"
            : bandAvg > 2.0
              ? "banding"
              : "emi";
        candidateHotspots.push({
          cx: (c + 0.5) / cols,
          cy: (r + 0.5) / rows,
          intensity: score,
          excessPct,
          kind,
          rawScore: excessPct + score * 0.25,
        });
      }
    }
  }

  // Non-maximum suppression so hotspots stay crisp and separated
  candidateHotspots.sort((a, b) => b.rawScore - a.rawScore);
  const hotspots: EmHotspot[] = [];
  for (const cand of candidateHotspots) {
    if (hotspots.length >= 6) break;
    const tooClose = hotspots.some(
      (h) => Math.hypot(h.cx - cand.cx, h.cy - cand.cy) < 0.18
    );
    if (!tooClose) {
      hotspots.push({
        cx: cand.cx,
        cy: cand.cy,
        intensity: cand.intensity,
        excessPct: cand.excessPct,
        kind: cand.kind,
      });
    }
  }

  const peakCx = (peakC + 0.5) / cols;
  const peakCy = (peakR + 0.5) / rows;

  // 4. Statistical spike detection using rolling Z-score over combined EM intensity
  const diffFromBase = emAnomalyPct - baselineEmPct;
  const stdEst = Math.sqrt(Math.max(9, baselineEmVar));
  const zScore = diffFromBase / stdEst;
  const microSpikeTrigger =
    magneticMicroUt !== null &&
    magneticMicroUt * gainFactor > Math.max(0.18, 0.72 - sensNorm * 0.45);
  const opticalBurstTrigger =
    hotspots.some((h) => h.kind === "spike" && h.intensity >= 65) && emAnomalyPct >= 26;

  const spikeDetected =
    frameId > 6 &&
    ((zScore >= 2.25 - sensNorm * 0.55 && diffFromBase >= 11) ||
      microSpikeTrigger ||
      opticalBurstTrigger);
  const spikeStrength = Math.min(
    100,
    Math.max(
      0,
      Math.round(
        Math.max(
          diffFromBase * 2.2,
          microSpikeTrigger && magneticMicroUt !== null ? magneticMicroUt * 65 * gainFactor : 0,
          opticalBurstTrigger ? hotspots[0]?.intensity ?? 0 : 0
        )
      )
    )
  );

  // Update rolling baseline slower during active spikes so sustained anomalies stay visible
  const adapt = spikeDetected ? 0.015 : 0.06;
  baselineEmPct = baselineEmPct * (1 - adapt) + emAnomalyPct * adapt;
  baselineEmVar =
    baselineEmVar * (1 - adapt) + diffFromBase * diffFromBase * adapt;

  // 5. Render classic EM field overlay buffer (for "em-field") + real physical edge-induction buffer (for "em-vision")
  const phase = (frameId * 0.32) % (Math.PI * 2);
  const invCellNorm = 1 / Math.max(8, 34 - sensNorm * 18);

  for (let y = 0; y < height; y++) {
    const ny = y / height;
    const gr = Math.min(rows - 1, Math.floor(ny * rows));
    const rowWave = Math.abs(Math.sin(ny * 28 + phase));
    const lRow = y * width;
    const isInnerY = y > 0 && y < height - 1;

    for (let x = 0; x < width; x++) {
      const nx = x / width;
      const gc = Math.min(cols - 1, Math.floor(nx * cols));
      const cIdx = gr * cols + gc;
      const cellIntensity = Math.min(1, (blockEnergy[cIdx] / cellPx) * invCellNorm);
      const cellBurst = Math.min(1, blockSpike[cIdx] / 9);

      const dx = nx - peakCx;
      const dy = ny - peakCy;
      const dist = Math.hypot(dx, dy);
      const ring = Math.max(0, 1 - Math.abs(dist - 0.18) * 32) * (emAnomalyPct / 100);
      const fieldVal = Math.min(
        1,
        cellIntensity * (0.45 + (emAnomalyPct / 100) * 0.55) + ring * 0.75
      );

      const p = (lRow + x) * 4;

      if (fieldVal > 0.24) {
        const isoLine = rowWave > 0.92 ? 1.25 : 0.65;
        if (fieldVal > 0.68 || cellBurst > 0.55) {
          out[p] = 251;
          out[p + 1] = 146;
          out[p + 2] = 60;
          out[p + 3] = Math.min(185, Math.round(fieldVal * 155 * isoLine));
        } else {
          out[p] = 139;
          out[p + 1] = 92;
          out[p + 2] = 246;
          out[p + 3] = Math.min(145, Math.round(fieldVal * 110 * isoLine));
        }
      }

      // True world-silhouette EM contour buffer (Sobel luma edges modulated by local real EMI & spike energy)
      if (contourOut && isInnerY && x > 0 && x < width - 1) {
        const gx =
          luma[lRow - width + x + 1] +
          2 * luma[lRow + x + 1] +
          luma[lRow + width + x + 1] -
          (luma[lRow - width + x - 1] +
            2 * luma[lRow + x - 1] +
            luma[lRow + width + x - 1]);
        const gy =
          luma[lRow + width + x - 1] +
          2 * luma[lRow + width + x] +
          luma[lRow + width + x + 1] -
          (luma[lRow - width + x - 1] +
            2 * luma[lRow - width + x] +
            luma[lRow - width + x + 1]);
        const edgeMag = Math.min(255, Math.sqrt(gx * gx + gy * gy) * 0.65);

        const edgeThr = Math.max(12, 34 - sensNorm * 16);
        const energyBoost = Math.min(1, cellIntensity * 0.8 + cellBurst * 0.7);
        if (edgeMag > edgeThr) {
          const eNorm = Math.min(1, (edgeMag - edgeThr) / 110);
          // Shift color from cool electromagnetic cyan/teal -> electric violet -> anomaly amber/rose
          const heat = Math.min(1, energyBoost * 0.75 + (emAnomalyPct / 100) * 0.45);
          if (heat > 0.7 || cellBurst > 0.48) {
            contourOut[p] = 255;
            contourOut[p + 1] = Math.round(135 - heat * 55);
            contourOut[p + 2] = 72;
          } else if (heat > 0.36) {
            contourOut[p] = Math.round(64 + heat * 110);
            contourOut[p + 1] = Math.round(190 - heat * 60);
            contourOut[p + 2] = 255;
          } else {
            contourOut[p] = 28;
            contourOut[p + 1] = Math.round(196 + eNorm * 55);
            contourOut[p + 2] = Math.round(218 + eNorm * 35);
          }
          contourOut[p + 3] = Math.min(
            245,
            Math.round((0.28 + eNorm * 0.62 + heat * 0.35) * 255)
          );
        } else if (cellIntensity > 0.38 || cellBurst > 0.35) {
          // Soft ambient induction glow inside real active EMI zones
          const aura = Math.min(1, Math.max((cellIntensity - 0.38) * 1.4, cellBurst));
          if (cellBurst > 0.42) {
            contourOut[p] = 251;
            contourOut[p + 1] = 113;
            contourOut[p + 2] = 133;
            contourOut[p + 3] = Math.round(aura * 92);
          } else {
            contourOut[p] = 56;
            contourOut[p + 1] = 189;
            contourOut[p + 2] = 248;
            contourOut[p + 3] = Math.round(aura * 54);
          }
        }
      }
    }
  }

  const parts: string[] = [];
  if (magneticUt !== null) {
    parts.push(`${magneticUt} мкТл (Δ${magneticDeltaUt ?? 0})`);
  }
  if (magneticMicroUt !== null && magneticMicroUt >= 0.05) {
    parts.push(`микро ${magneticMicroUt.toFixed(2)}`);
  }
  if (compassDeg !== null) {
    parts.push(`азимут ${compassDeg}°`);
  }
  if (opticalInterferencePct > 12) {
    parts.push(`наводки ${opticalInterferencePct}%`);
  }
  if (bluetoothDevicesCount > 0) {
    parts.push(`BLE ${bluetoothDevicesCount}`);
  }
  if (networkRttMs !== null) {
    parts.push(`сеть ${networkRttMs}мс`);
  }
  if (spikeDetected) {
    parts.push(`ВСПЛЕСК ${spikeStrength}%`);
  }

  const computeMs = Number((performance.now() - t0).toFixed(1));
  const result: EmFieldWorkerOutput = {
    frameId,
    width,
    height,
    computeMs,
    emAnomalyPct,
    ambientEmPct,
    opticalInterferencePct,
    spikeDetected,
    spikeStrength,
    hotspots,
    sourcesSummary: parts.join(" · ") || "мониторинг поля",
    peakCx,
    peakCy,
    overlayBuffer: out.buffer,
    visionContourBuffer: contourOut ? contourOut.buffer : undefined,
  };
  const transfers: Transferable[] = [out.buffer];
  if (contourOut) transfers.push(contourOut.buffer);
  self.postMessage(result, transfers);
};
