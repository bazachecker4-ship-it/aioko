import { useCallback, useEffect, useRef, useState } from "react";

export interface CompassSensorSnapshot {
  hasMagnetometer: boolean;
  hasCompass: boolean;
  needsOrientationPermission: boolean;
  compassDeg: number | null;
  compassCardinal: string;
  pitchDeg: number | null;
  rollDeg: number | null;
  headingJitterDeg: number;
  magneticUt: number | null;
  magneticBaselineUt: number | null;
  magneticDeltaUt: number | null;
  magneticVector: { x: number; y: number; z: number } | null;
  accelVibration: number;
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
 * Passive real-time device compass, magnetometer, and IMU sensor hook.
 * Reads Magnetometer (if supported by browser/hardware), AbsoluteOrientationSensor,
 * DeviceOrientationEvent (including webkitCompassHeading), and DeviceMotionEvent.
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
      needsOrientationPermission:
        typeof devOrient?.requestPermission === "function",
      compassDeg: null,
      compassCardinal: "—",
      pitchDeg: null,
      rollDeg: null,
      headingJitterDeg: 0,
      magneticUt: null,
      magneticBaselineUt: null,
      magneticDeltaUt: null,
      magneticVector: null,
      accelVibration: 0,
      updatedAtMs: Date.now(),
    };
  });

  const baselineUtRef = useRef<number | null>(null);
  const lastHeadingRef = useRef<number | null>(null);
  const jitterEmaRef = useRef<number>(0);

  const requestOrientationPermission = useCallback(async () => {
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
          return true;
        }
        return false;
      }
      return true;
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

    // 1. Real hardware 3-axis Magnetometer (Generic Sensor API, Chromium/Android)
    try {
      const MagCtor = (
        window as unknown as {
          Magnetometer?: new (opts?: { frequency?: number }) => NonNullable<
            typeof magSensor
          >;
        }
      ).Magnetometer;
      if (MagCtor) {
        magSensor = new MagCtor({ frequency: 15 });
        magSensor.onreading = () => {
          if (!alive || !magSensor) return;
          const x = Number(magSensor.x ?? 0);
          const y = Number(magSensor.y ?? 0);
          const z = Number(magSensor.z ?? 0);
          const mag = Math.hypot(x, y, z);
          if (!Number.isFinite(mag) || mag <= 0) return;

          if (baselineUtRef.current === null) {
            baselineUtRef.current = mag;
          } else {
            // Very slow rolling adaptation to ambient Earth field (~45-55 uT)
            // so sudden EM / ferromagnetic spikes stand out as high delta
            baselineUtRef.current =
              baselineUtRef.current * 0.985 + mag * 0.015;
          }
          const delta = Math.abs(mag - baselineUtRef.current);

          // Derive horizontal magnetic compass azimuth when device is roughly level
          const magCompass = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;

          setSnapshot((prev) => ({
            ...prev,
            hasMagnetometer: true,
            magneticUt: Number(mag.toFixed(1)),
            magneticBaselineUt: Number((baselineUtRef.current ?? mag).toFixed(1)),
            magneticDeltaUt: Number(delta.toFixed(1)),
            magneticVector: {
              x: Number(x.toFixed(1)),
              y: Number(y.toFixed(1)),
              z: Number(z.toFixed(1)),
            },
            compassDeg: prev.compassDeg ?? Math.round(magCompass),
            compassCardinal:
              prev.compassDeg !== null
                ? prev.compassCardinal
                : degToCardinal(magCompass),
            updatedAtMs: Date.now(),
          }));
        };
        magSensor.onerror = () => {
          // Hardware permission or unsupported sensor — keep DeviceOrientation fallback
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
      if (now - lastOrientEmit < 75) return;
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
        jitterEmaRef.current = jitterEmaRef.current * 0.8 + diff * 0.2;
      }
      if (heading !== null) {
        lastHeadingRef.current = heading;
      }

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
        headingJitterDeg: Number(jitterEmaRef.current.toFixed(1)),
        updatedAtMs: Date.now(),
      }));
    };

    // 3. Real IMU acceleration vibration energy (helps separate physical hand shake from true EM interference)
    let lastMotionEmit = 0;
    const handleMotion = (ev: DeviceMotionEvent) => {
      if (!alive) return;
      const now = performance.now();
      if (now - lastMotionEmit < 140) return;
      lastMotionEmit = now;
      const acc = ev.acceleration;
      if (!acc) return;
      const mag = Math.hypot(acc.x ?? 0, acc.y ?? 0, acc.z ?? 0);
      setSnapshot((prev) => ({
        ...prev,
        accelVibration: Number(mag.toFixed(2)),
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
  };
}
