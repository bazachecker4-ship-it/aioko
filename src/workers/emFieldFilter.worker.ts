/// <reference lib="webworker" />

export interface EmFieldWorkerInput {
  frameId: number;
  width: number;
  height: number;
  sensitivity: number;
  magneticUt: number | null;
  magneticDeltaUt: number | null;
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
  opticalInterferencePct: number;
  sourcesSummary: string;
  peakCx: number;
  peakCy: number;
  overlayBuffer: ArrayBuffer;
}

self.onmessage = (ev: MessageEvent<EmFieldWorkerInput>) => {
  const t0 = performance.now();
  const {
    frameId,
    width,
    height,
    sensitivity,
    magneticUt,
    magneticDeltaUt,
    compassDeg,
    headingJitterDeg,
    accelVibration,
    bluetoothDevicesCount,
    networkRttMs,
    pixelsBuffer,
  } = ev.data;

  const src = new Uint8ClampedArray(pixelsBuffer);
  const out = new Uint8ClampedArray(width * height * 4);
  const sensNorm = Math.max(0.2, Math.min(1, sensitivity / 100));

  // 1. Real camera rolling-shutter EM banding & high-frequency chroma EMI analysis
  const rowMean = new Float32Array(height);
  const rowChromaNoise = new Float32Array(height);
  for (let y = 0; y < height; y++) {
    let lSum = 0;
    let cNoise = 0;
    const rowOff = y * width * 4;
    for (let x = 1; x < width; x++) {
      const p = rowOff + x * 4;
      const pp = p - 4;
      const r = src[p];
      const g = src[p + 1];
      const b = src[p + 2];
      lSum += (r * 77 + g * 150 + b * 29) >> 8;
      // High-frequency color channel divergence characteristic of EMI / PWM flicker
      const dr = r - src[pp];
      const dg = g - src[pp + 1];
      const db = b - src[pp + 2];
      cNoise += Math.abs(dr - dg) + Math.abs(db - dg);
    }
    rowMean[y] = lSum / Math.max(1, width - 1);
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
    Math.round((avgBand * 4.2 + Math.max(0, avgChroma - 4) * 1.4) * motionDamp * (0.7 + sensNorm * 0.65))
  );

  // 2. Fuse real Magnetometer / Compass anomaly + Bluetooth RF proximity
  let magAnomalyPct = 0;
  if (magneticDeltaUt !== null && Number.isFinite(magneticDeltaUt)) {
    magAnomalyPct = Math.min(100, Math.round(magneticDeltaUt * (3.8 + sensNorm * 2.5)));
  } else if (magneticUt !== null && Number.isFinite(magneticUt)) {
    // Deviation from typical Earth baseline (~48 uT)
    magAnomalyPct = Math.min(100, Math.round(Math.abs(magneticUt - 48) * 2.1));
  }

  const compassAnomalyPct =
    accelVibration < 1.2
      ? Math.min(60, Math.round(headingJitterDeg * 6.5))
      : 0;
  const rfPresenceBoost = Math.min(20, bluetoothDevicesCount * 8);

  const emAnomalyPct = Math.min(
    100,
    Math.round(
      Math.max(
        magAnomalyPct * 0.65 + opticalInterferencePct * 0.35,
        opticalInterferencePct * 0.72 + compassAnomalyPct * 0.45
      ) +
        rfPresenceBoost * 0.35
    )
  );

  // 3. Find spatial peak block in frame & render real-time EM flux field overlay
  const cols = 12;
  const rows = 8;
  const blockEnergy = new Float32Array(cols * rows);
  let maxBlockVal = 0;
  let peakC = Math.floor(cols / 2);
  let peakR = Math.floor(rows / 2);

  for (let y = 1; y < height - 1; y++) {
    const gr = Math.min(rows - 1, Math.floor((y / height) * rows));
    const localTrend = (rowMean[y - 1] + rowMean[y + 1]) * 0.5;
    const rowBand = Math.abs(rowMean[y] - localTrend);
    for (let x = 1; x < width - 1; x++) {
      const gc = Math.min(cols - 1, Math.floor((x / width) * cols));
      const p = (y * width + x) * 4;
      const pp = p - 4;
      const emPix =
        Math.abs(src[p] - src[pp] - (src[p + 1] - src[pp + 1])) +
        rowBand * 3.2;
      blockEnergy[gr * cols + gc] += emPix;
    }
  }

  const cellPx = Math.max(1, (width / cols) * (height / rows));
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const val = blockEnergy[r * cols + c] / cellPx;
      if (val > maxBlockVal) {
        maxBlockVal = val;
        peakC = c;
        peakR = r;
      }
    }
  }

  const peakCx = (peakC + 0.5) / cols;
  const peakCy = (peakR + 0.5) / rows;

  // Render clean subtle EM contour lines + thermal-violet/amber field map around interference cells
  const phase = (frameId * 0.35) % (Math.PI * 2);
  for (let y = 0; y < height; y++) {
    const ny = y / height;
    const gr = Math.min(rows - 1, Math.floor(ny * rows));
    const rowWave = Math.abs(Math.sin(ny * 28 + phase));
    for (let x = 0; x < width; x++) {
      const nx = x / width;
      const gc = Math.min(cols - 1, Math.floor(nx * cols));
      const cellIntensity = Math.min(
        1,
        (blockEnergy[gr * cols + gc] / cellPx) / Math.max(8, 34 - sensNorm * 18)
      );

      const dx = nx - peakCx;
      const dy = ny - peakCy;
      const dist = Math.hypot(dx, dy);
      const ring = Math.max(0, 1 - Math.abs(dist - 0.18) * 32) * (emAnomalyPct / 100);

      const fieldVal = Math.min(
        1,
        cellIntensity * (0.45 + (emAnomalyPct / 100) * 0.55) + ring * 0.75
      );

      if (fieldVal > 0.24) {
        const p = (y * width + x) * 4;
        const isoLine = rowWave > 0.92 ? 1.25 : 0.65;
        if (fieldVal > 0.68) {
          // High EM/interference contour: amber-coral
          out[p] = 251;
          out[p + 1] = 146;
          out[p + 2] = 60;
          out[p + 3] = Math.min(185, Math.round(fieldVal * 155 * isoLine));
        } else {
          // Mid EM flux contour: violet-indigo / cyan
          out[p] = 139;
          out[p + 1] = 92;
          out[p + 2] = 246;
          out[p + 3] = Math.min(145, Math.round(fieldVal * 110 * isoLine));
        }
      }
    }
  }

  const parts: string[] = [];
  if (magneticUt !== null) {
    parts.push(`${magneticUt} мкТл (Δ${magneticDeltaUt ?? 0})`);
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

  const computeMs = Number((performance.now() - t0).toFixed(1));
  const result: EmFieldWorkerOutput = {
    frameId,
    width,
    height,
    computeMs,
    emAnomalyPct,
    opticalInterferencePct,
    sourcesSummary: parts.join(" · ") || "мониторинг поля",
    peakCx,
    peakCy,
    overlayBuffer: out.buffer,
  };
  self.postMessage(result, [out.buffer]);
};
