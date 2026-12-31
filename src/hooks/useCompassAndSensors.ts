import { useCallback, useEffect, useRef, useState } from "react";

export interface CompassSensorSnapshot {
  hasMagnetometer: boolean;
  hasCompass: boolean;
  hasImu: boolean;
  needsOrientationPermission: boolean;
  compassDeg: number | null;
  compassCardinal: string;
  pitchDeg: number | null;
  rollDeg: number | null;
  headingJitterDeg: number;
  magneticUt: number | null;
  magneticBaselineUt: number | null;
  magneticFastBaselineUt: number | null;
  magneticDeltaUt: number | null;
  magneticMicroUt: number | null;
  magneticVector: { x: number; y: number; z: number } | null;
  vectorTiltDeg: number | null;
  accelVibration: number;
  microVibrationJerk: number;
  gyroRateDegS: number;
  sampleRateHz: number;
  updatedAtMs: number;
}

const CARDINALS = ["С", "СВ", "В", "ЮВ", "Ю", "ЮЗ", "З", "СЗ"] as const;

export function degToCardinal(deg: number | null): string {
  if (deg === null || !Number.isFinite(deg)) return "—";
  const norm = ((deg % 360) + 360) % 360;
  return CARDINALS[Math.round(norm / 45) % 8];
}

function shortestAngleDiff(a: number, b: number): number {
  let d = ((a - b + 180) % 360 + 360) % 360 - 180;
  if (d === -180) d = 180;
  return Math.abs(d);
}

/**
 * High-sensitivity real-time magnetometer, compass, gyroscope, and IMU sensor hook.
 * Reads hardware 3-axis Magnetometer (Generic Sensor API, up to 30Hz),
 * DeviceOrientationEvent (including webkitCompassHeading), and DeviceMotionEvent.
 * Tracks both slow ambient drift and sub-microtesla micro-variations (magneticMicroUt)
 * plus 3D field vector angular deflection (vectorTiltDeg).
 */
export function useCompassAndSensors(enabled: boolean) {
  const [snapshot, setSnapshot] = useState<CompassSensorSnapshot>(() => {
    const devOrient =
      typeof window !== "undefined"
        ? (window.DeviceOrientationEvent as unknown as {
            requestPermission?: () => Promise<string>;
          })
        : undefined;
    return {
      hasMagnetometer:
        typeof window !== "undefined" && "Magnetometer" in window,
      hasCompass: typeof window !== "undefined" && "DeviceOrientationEvent" in window,
      hasImu: typeof window !== "undefined" && "DeviceMotionEvent" in window,
      needsOrientationPermission:
        typeof devOrient?.requestPermission === "function",
      compassDeg: null,
      compassCardinal: "—",
      pitchDeg: null,
      rollDeg: null,
      headingJitterDeg: 0,
      magneticUt: null,
      magneticBaselineUt: null,
      magneticFastBaselineUt: null,
      magneticDeltaUt: null,
      magneticMicroUt: null,
      magneticVector: null,
      vectorTiltDeg: null,
      accelVibration: 0,
      microVibrationJerk: 0,
      gyroRateDegS: 0,
      sampleRateHz: 0,
      updatedAtMs: Date.now(),
    };
  });

  const baselineUtRef = useRef<number | null>(null);
  const fastBaselineUtRef = useRef<number | null>(null);
  const baselineVecRef = useRef<{ x: number; y: number; z: number } | null>(null);
  const latestVecRef = useRef<{ x: number; y: number; z: number; mag: number } | null>(null);
  const lastHeadingRef = useRef<number | null>(null);
  const jitterEmaRef = useRef<number>(0);
  const prevAccelMagRef = useRef<number | null>(null);
  const jerkEmaRef = useRef<number>(0);
  const sampleCountRef = useRef<number>(0);
  const sampleWindowStartRef = useRef<number>(performance.now());

  const recalibrateBaseline = useCallback(() => {
    const cur = latestVecRef.current;
    if (cur && cur.mag > 0) {
      baselineUtRef.current = cur.mag;
      fastBaselineUtRef.current = cur.mag;
      baselineVecRef.current = { x: cur.x, y: cur.y, z: cur.z };
      setSnapshot((prev) => ({
        ...prev,
        magneticBaselineUt: Number(cur.mag.toFixed(2)),
        magneticFastBaselineUt: Number(cur.mag.toFixed(2)),
        magneticDeltaUt: 0,
        magneticMicroUt: 0,
        vectorTiltDeg: 0,
        headingJitterDeg: 0,
        updatedAtMs: Date.now(),
      }));
    } else {
      baselineUtRef.current = null;
      fastBaselineUtRef.current = null;
      baselineVecRef.current = null;
      jitterEmaRef.current = 0;
      jerkEmaRef.current = 0;
      setSnapshot((prev) => ({
        ...prev,
        magneticDeltaUt: prev.magneticDeltaUt !== null ? 0 : null,
        magneticMicroUt: prev.magneticMicroUt !== null ? 0 : null,
        vectorTiltDeg: prev.vectorTiltDeg !== null ? 0 : null,
        headingJitterDeg: 0,
        microVibrationJerk: 0,
        updatedAtMs: Date.now(),
      }));
    }
  }, []);

  const requestOrientationPermission = useCallback(async () => {
    let granted = true;
    try {
      const devOrient = window.DeviceOrientationEvent as unknown as {
        requestPermission?: () => Promise<string>;
      };
      if (typeof devOrient?.requestPermission === "function") {
        const res = await devOrient.requestPermission();
        if (res === "granted") {
          setSnapshot((prev) => ({
            ...prev,
            needsOrientationPermission: false,
            hasCompass: true,
          }));
        } else {
          granted = false;
        }
      }
      const devMotion = window.DeviceMotionEvent as unknown as {
        requestPermission?: () => Promise<string>;
      };
      if (typeof devMotion?.requestPermission === "function") {
        const mRes = await devMotion.requestPermission().catch(() => "denied");
        if (mRes === "granted") {
          setSnapshot((prev) => ({ ...prev, hasImu: true }));
        }
      }
      return granted;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let magSensor: {
      x?: number;
      y?: number;
      z?: number;
      start?: () => void;
      stop?: () => void;
      onreading?: (() => void) | null;
      onerror?: ((e: unknown) => void) | null;
    } | null = null;

    sampleCountRef.current = 0;
    sampleWindowStartRef.current = performance.now();

    const recordSampleRate = (): number | null => {
      sampleCountRef.current += 1;
      const now = performance.now();
      const elapsed = now - sampleWindowStartRef.current;
      if (elapsed >= 1000) {
        const hz = Math.round((sampleCountRef.current * 1000) / elapsed);
        sampleCountRef.current = 0;
        sampleWindowStartRef.current = now;
        return hz;
      }
      return null;
    };

    // 1. Real hardware 3-axis Magnetometer (Generic Sensor API, Chromium/Android, 30Hz)
    let lastMagUiEmit = 0;
    try {
      const MagCtor = (
        window as unknown as {
          Magnetometer?: new (opts?: { frequency?: number }) => NonNullable<
            typeof magSensor
          >;
        }
      ).Magnetometer;
      if (MagCtor) {
        magSensor = new MagCtor({ frequency: 30 });
        magSensor.onreading = () => {
          if (!alive || !magSensor) return;
          const x = Number(magSensor.x ?? 0);
          const y = Number(magSensor.y ?? 0);
          const z = Number(magSensor.z ?? 0);
          const mag = Math.hypot(x, y, z);
          if (!Number.isFinite(mag) || mag <= 0) return;

          latestVecRef.current = { x, y, z, mag };

          if (baselineUtRef.current === null) {
            baselineUtRef.current = mag;
          } else {
            // Very slow rolling ambient baseline (~8-12s tau) so sustained EM/ferromagnetic anomalies stand out
            baselineUtRef.current =
              baselineUtRef.current * 0.992 + mag * 0.008;
          }

          if (fastBaselineUtRef.current === null) {
            fastBaselineUtRef.current = mag;
          } else {
            // Fast baseline (~0.4s tau) isolates instantaneous micro-variations & bursts
            fastBaselineUtRef.current =
              fastBaselineUtRef.current * 0.84 + mag * 0.16;
          }

          if (!baselineVecRef.current) {
            baselineVecRef.current = { x, y, z };
          } else {
            baselineVecRef.current = {
              x: baselineVecRef.current.x * 0.99 + x * 0.01,
              y: baselineVecRef.current.y * 0.99 + y * 0.01,
              z: baselineVecRef.current.z * 0.99 + z * 0.01,
            };
          }

          const delta = Math.abs(mag - baselineUtRef.current);
          const micro = Math.abs(mag - fastBaselineUtRef.current);

          const refVec = baselineVecRef.current;
          const refMag = Math.hypot(refVec.x, refVec.y, refVec.z);
          let tiltDeg = 0;
          if (refMag > 0.001) {
            const cosTheta = Math.max(
              -1,
              Math.min(1, (x * refVec.x + y * refVec.y + z * refVec.z) / (mag * refMag))
            );
            tiltDeg = (Math.acos(cosTheta) * 180) / Math.PI;
          }

          const magCompass = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
          const hz = recordSampleRate();

          const now = performance.now();
          if (now - lastMagUiEmit < 32 && micro < 0.08) return;
          lastMagUiEmit = now;

          setSnapshot((prev) => ({
            ...prev,
            hasMagnetometer: true,
            magneticUt: Number(mag.toFixed(2)),
            magneticBaselineUt: Number((baselineUtRef.current ?? mag).toFixed(2)),
            magneticFastBaselineUt: Number((fastBaselineUtRef.current ?? mag).toFixed(2)),
            magneticDeltaUt: Number(delta.toFixed(2)),
            magneticMicroUt: Number(micro.toFixed(3)),
            magneticVector: {
              x: Number(x.toFixed(2)),
              y: Number(y.toFixed(2)),
              z: Number(z.toFixed(2)),
            },
            vectorTiltDeg: Number(tiltDeg.toFixed(2)),
            compassDeg: prev.compassDeg ?? Math.round(magCompass),
            compassCardinal:
              prev.compassDeg !== null
                ? prev.compassCardinal
                : degToCardinal(magCompass),
            sampleRateHz: hz ?? prev.sampleRateHz,
            updatedAtMs: Date.now(),
          }));
        };
        magSensor.onerror = () => {
          if (!alive) return;
          setSnapshot((prev) => ({ ...prev, hasMagnetometer: false }));
        };
        magSensor.start?.();
      }
    } catch {
      magSensor = null;
    }

    // 2. DeviceOrientation compass (deviceorientationabsolute preferred, fallback to deviceorientation)
    let lastOrientEmit = 0;
    const handleOrient = (ev: DeviceOrientationEvent) => {
      if (!alive) return;
      const now = performance.now();
      if (now - lastOrientEmit < 45) return;
      lastOrientEmit = now;

      const webkitHeading = (
        ev as DeviceOrientationEvent & { webkitCompassHeading?: number }
      ).webkitCompassHeading;

      let heading: number | null = null;
      if (typeof webkitHeading === "number" && Number.isFinite(webkitHeading)) {
        heading = ((webkitHeading % 360) + 360) % 360;
      } else if (typeof ev.alpha === "number" && Number.isFinite(ev.alpha)) {
        heading = ((360 - ev.alpha) % 360 + 360) % 360;
      }

      if (heading !== null && lastHeadingRef.current !== null) {
        const diff = shortestAngleDiff(heading, lastHeadingRef.current);
        jitterEmaRef.current = jitterEmaRef.current * 0.72 + diff * 0.28;
      }
      if (heading !== null) {
        lastHeadingRef.current = heading;
      }

      const hz = !magSensor ? recordSampleRate() : null;

      setSnapshot((prev) => ({
        ...prev,
        hasCompass: heading !== null ? true : prev.hasCompass,
        needsOrientationPermission: false,
        compassDeg: heading !== null ? Math.round(heading) : prev.compassDeg,
        compassCardinal:
          heading !== null ? degToCardinal(heading) : prev.compassCardinal,
        pitchDeg:
          typeof ev.beta === "number" && Number.isFinite(ev.beta)
            ? Math.round(ev.beta)
            : prev.pitchDeg,
        rollDeg:
          typeof ev.gamma === "number" && Number.isFinite(ev.gamma)
            ? Math.round(ev.gamma)
            : prev.rollDeg,
        headingJitterDeg: Number(jitterEmaRef.current.toFixed(2)),
        sampleRateHz: hz ?? prev.sampleRateHz,
        updatedAtMs: Date.now(),
      }));
    };

    // 3. Real IMU acceleration vibration + micro-jerk + gyroscope angular velocity
    let lastMotionEmit = 0;
    const handleMotion = (ev: DeviceMotionEvent) => {
      if (!alive) return;
      const now = performance.now();
      if (now - lastMotionEmit < 55) return;
      lastMotionEmit = now;

      const acc = ev.acceleration || ev.accelerationIncludingGravity;
      const rot = ev.rotationRate;
      const gyroRate = rot
        ? Math.hypot(rot.alpha ?? 0, rot.beta ?? 0, rot.gamma ?? 0)
        : 0;

      if (!acc) return;
      const mag = ev.acceleration
        ? Math.hypot(acc.x ?? 0, acc.y ?? 0, acc.z ?? 0)
        : Math.abs(Math.hypot(acc.x ?? 0, acc.y ?? 0, acc.z ?? 0) - 9.81);

      if (prevAccelMagRef.current !== null) {
        const dAcc = Math.abs(mag - prevAccelMagRef.current);
        jerkEmaRef.current = jerkEmaRef.current * 0.65 + dAcc * 0.35;
      }
      prevAccelMagRef.current = mag;

      setSnapshot((prev) => ({
        ...prev,
        hasImu: true,
        accelVibration: Number(mag.toFixed(3)),
        microVibrationJerk: Number(jerkEmaRef.current.toFixed(3)),
        gyroRateDegS: Number(gyroRate.toFixed(1)),
        updatedAtMs: Date.now(),
      }));
    };

    window.addEventListener("deviceorientationabsolute" as keyof WindowEventMap, handleOrient as EventListener);
    window.addEventListener("deviceorientation", handleOrient);
    window.addEventListener("devicemotion", handleMotion);

    return () => {
      alive = false;
      window.removeEventListener("deviceorientationabsolute" as keyof WindowEventMap, handleOrient as EventListener);
      window.removeEventListener("deviceorientation", handleOrient);
      window.removeEventListener("devicemotion", handleMotion);
      try {
        magSensor?.stop?.();
      } catch {
        // ignore
      }
    };
  }, [enabled]);

  return {
    snapshot,
    requestOrientationPermission,
    recalibrateBaseline,
  };
}
