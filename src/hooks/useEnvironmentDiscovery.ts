import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type LightingLevel = "темно" | "сумерки" | "помещение" | "ярко" | "неизвестно";

export interface EnvironmentSnapshot {
  online: boolean;
  networkType: string;
  downlinkMbps: number | null;
  rttMs: number | null;
  saveData: boolean;
  lightingLevel: LightingLevel;
  lumaPct: number | null;
  lux: number | null;
  batteryPct: number | null;
  charging: boolean | null;
  motionState: "неподвижно" | "движение";
  geoStatus: "unsupported" | "prompt" | "granted" | "denied" | "active";
  coords: { lat: number; lon: number; accuracyM: number } | null;
  updatedAtMs: number;
}

interface UseEnvironmentDiscoveryOptions {
  sampleCameraFrame?: () => { data: string } | null;
  cameraActive?: boolean;
  onNotice?: (text: string, kind?: "system" | "person" | "error") => void;
}

type NetworkConnectionLike = {
  effectiveType?: string;
  type?: string;
  downlink?: number;
  rtt?: number;
  saveData?: boolean;
  addEventListener?: (t: string, cb: () => void) => void;
  removeEventListener?: (t: string, cb: () => void) => void;
};

function classifyLuma(lumaPct: number): LightingLevel {
  if (lumaPct < 16) return "темно";
  if (lumaPct < 36) return "сумерки";
  if (lumaPct < 72) return "помещение";
  return "ярко";
}

function classifyLux(lux: number): LightingLevel {
  if (lux < 15) return "темно";
  if (lux < 80) return "сумерки";
  if (lux < 650) return "помещение";
  return "ярко";
}

/**
 * Passive automatic environment discovery hook.
 * Reads real browser/device environment telemetry: network link, ambient lighting,
 * battery state, motion stability, and opt-in/pre-granted geolocation.
 */
export function useEnvironmentDiscovery({
  sampleCameraFrame,
  cameraActive = false,
  onNotice,
}: UseEnvironmentDiscoveryOptions = {}) {
  const [snapshot, setSnapshot] = useState<EnvironmentSnapshot>(() => ({
    online: typeof navigator !== "undefined" ? navigator.onLine : true,
    networkType: "неизвестно",
    downlinkMbps: null,
    rttMs: null,
    saveData: false,
    lightingLevel: "неизвестно",
    lumaPct: null,
    lux: null,
    batteryPct: null,
    charging: null,
    motionState: "неподвижно",
    geoStatus:
      typeof navigator !== "undefined" && "geolocation" in navigator
        ? "prompt"
        : "unsupported",
    coords: null,
    updatedAtMs: Date.now(),
  }));

  const sampleFrameRef = useRef(sampleCameraFrame);
  sampleFrameRef.current = sampleCameraFrame;
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;
  const lumaCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const geoWatchIdRef = useRef<number | null>(null);

  // 1. Network connectivity & quality
  useEffect(() => {
    const nav = navigator as Navigator & { connection?: NetworkConnectionLike };
    const conn = nav.connection;
    const syncNetwork = () => {
      setSnapshot((prev) => ({
        ...prev,
        online: navigator.onLine,
        networkType: conn?.type || conn?.effectiveType || (navigator.onLine ? "online" : "offline"),
        downlinkMbps:
          typeof conn?.downlink === "number" && Number.isFinite(conn.downlink)
            ? Number(conn.downlink.toFixed(1))
            : null,
        rttMs:
          typeof conn?.rtt === "number" && Number.isFinite(conn.rtt)
            ? Math.round(conn.rtt)
            : null,
        saveData: Boolean(conn?.saveData),
        updatedAtMs: Date.now(),
      }));
    };
    syncNetwork();
    window.addEventListener("online", syncNetwork);
    window.addEventListener("offline", syncNetwork);
    conn?.addEventListener?.("change", syncNetwork);
    return () => {
      window.removeEventListener("online", syncNetwork);
      window.removeEventListener("offline", syncNetwork);
      conn?.removeEventListener?.("change", syncNetwork);
    };
  }, []);

  // 2. Battery & power telemetry
  useEffect(() => {
    const nav = navigator as Navigator & {
      getBattery?: () => Promise<{
        level: number;
        charging: boolean;
        addEventListener?: (t: string, cb: () => void) => void;
        removeEventListener?: (t: string, cb: () => void) => void;
      }>;
    };
    if (typeof nav.getBattery !== "function") return;
    let alive = true;
    let bat: Awaited<ReturnType<NonNullable<typeof nav.getBattery>>> | null = null;
    const sync = () => {
      if (!bat || !alive) return;
      setSnapshot((prev) => ({
        ...prev,
        batteryPct: Math.round(bat!.level * 100),
        charging: bat!.charging,
        updatedAtMs: Date.now(),
      }));
    };
    nav
      .getBattery()
      .then((b) => {
        if (!alive) return;
        bat = b;
        sync();
        b.addEventListener?.("levelchange", sync);
        b.addEventListener?.("chargingchange", sync);
      })
      .catch(() => {
        // ignore unsupported
      });
    return () => {
      alive = false;
      bat?.removeEventListener?.("levelchange", sync);
      bat?.removeEventListener?.("chargingchange", sync);
    };
  }, []);

  // 3. Motion stability detector (passive devicemotion when supported)
  useEffect(() => {
    let lastMovingAt = 0;
    const onMotion = (ev: DeviceMotionEvent) => {
      const acc = ev.acceleration;
      if (!acc) return;
      const mag = Math.hypot(acc.x ?? 0, acc.y ?? 0, acc.z ?? 0);
      const now = Date.now();
      if (mag > 0.85) {
        lastMovingAt = now;
        setSnapshot((prev) =>
          prev.motionState === "движение" ? prev : { ...prev, motionState: "движение", updatedAtMs: now }
        );
      } else if (now - lastMovingAt > 2500) {
        setSnapshot((prev) =>
          prev.motionState === "неподвижно" ? prev : { ...prev, motionState: "неподвижно", updatedAtMs: now }
        );
      }
    };
    window.addEventListener("devicemotion", onMotion);
    return () => window.removeEventListener("devicemotion", onMotion);
  }, []);

  // 4. Ambient light sensor (when available) + real camera luminance sampling
  useEffect(() => {
    let sensor: { start?: () => void; stop?: () => void; illuminance?: number; onreading?: (() => void) | null } | null = null;
    try {
      const Ctor = (window as unknown as { AmbientLightSensor?: new () => typeof sensor }).AmbientLightSensor;
      if (Ctor) {
        sensor = new Ctor();
        if (sensor) {
          sensor.onreading = () => {
            const lux = typeof sensor?.illuminance === "number" ? Math.round(sensor.illuminance) : null;
            if (lux !== null) {
              setSnapshot((prev) => ({
                ...prev,
                lux,
                lightingLevel: classifyLux(lux),
                updatedAtMs: Date.now(),
              }));
            }
          };
          sensor.start?.();
        }
      }
    } catch {
      sensor = null;
    }

    if (!cameraActive) {
      return () => {
        try {
          sensor?.stop?.();
        } catch {
          // ignore
        }
      };
    }

    let cancelled = false;
    const sampleLuminance = () => {
      if (cancelled || document.hidden) return;
      const frame = sampleFrameRef.current?.();
      if (!frame?.data) return;

      const img = new Image();
      img.onload = () => {
        if (cancelled) return;
        if (!lumaCanvasRef.current) {
          lumaCanvasRef.current = document.createElement("canvas");
          lumaCanvasRef.current.width = 16;
          lumaCanvasRef.current.height = 16;
        }
        const ctx = lumaCanvasRef.current.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, 16, 16);
        const pixels = ctx.getImageData(0, 0, 16, 16).data;
        let sum = 0;
        const count = pixels.length / 4;
        for (let i = 0; i < pixels.length; i += 4) {
          sum += 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
        }
        const lumaPct = Math.round((sum / Math.max(1, count) / 255) * 100);
        setSnapshot((prev) => ({
          ...prev,
          lumaPct,
          lightingLevel: prev.lux !== null ? prev.lightingLevel : classifyLuma(lumaPct),
          updatedAtMs: Date.now(),
        }));
      };
      img.src = `data:image/jpeg;base64,${frame.data}`;
    };

    const timer = window.setInterval(sampleLuminance, 4500);
    const initTimer = window.setTimeout(sampleLuminance, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.clearTimeout(initTimer);
      try {
        sensor?.stop?.();
      } catch {
        // ignore
      }
    };
  }, [cameraActive]);

  const startGeoWatch = useCallback(() => {
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) return;
    if (geoWatchIdRef.current !== null) return;
    geoWatchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        setSnapshot((prev) => ({
          ...prev,
          geoStatus: "active",
          coords: {
            lat: Number(pos.coords.latitude.toFixed(4)),
            lon: Number(pos.coords.longitude.toFixed(4)),
            accuracyM: Math.round(pos.coords.accuracy || 0),
          },
          updatedAtMs: Date.now(),
        }));
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          setSnapshot((prev) => ({ ...prev, geoStatus: "denied" }));
        }
      },
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 10_000 }
    );
  }, []);

  // 5. Passive geolocation discovery if permission is already granted (no prompt on boot)
  useEffect(() => {
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) return;
    let alive = true;
    navigator.permissions
      ?.query?.({ name: "geolocation" })
      .then((status) => {
        if (!alive) return;
        if (status.state === "granted") {
          setSnapshot((prev) => ({ ...prev, geoStatus: "granted" }));
          startGeoWatch();
        } else if (status.state === "denied") {
          setSnapshot((prev) => ({ ...prev, geoStatus: "denied" }));
        }
      })
      .catch(() => {
        // permissions API unavailable on some browsers
      });

    return () => {
      alive = false;
      if (geoWatchIdRef.current !== null) {
        navigator.geolocation.clearWatch(geoWatchIdRef.current);
        geoWatchIdRef.current = null;
      }
    };
  }, [startGeoWatch]);

  const requestGeolocation = useCallback(() => {
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
      onNoticeRef.current?.("геолокация недоступна", "error");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setSnapshot((prev) => ({
          ...prev,
          geoStatus: "active",
          coords: {
            lat: Number(pos.coords.latitude.toFixed(4)),
            lon: Number(pos.coords.longitude.toFixed(4)),
            accuracyM: Math.round(pos.coords.accuracy || 0),
          },
          updatedAtMs: Date.now(),
        }));
        startGeoWatch();
        onNoticeRef.current?.("геолокация подключена", "system");
      },
      () => {
        setSnapshot((prev) => ({ ...prev, geoStatus: "denied" }));
        onNoticeRef.current?.("доступ к геопозиции отклонён", "error");
      },
      { enableHighAccuracy: false, timeout: 8000 }
    );
  }, [startGeoWatch]);

  const contextSummary = useMemo(() => {
    const parts: string[] = [];
    parts.push(
      `сеть ${snapshot.online ? snapshot.networkType : "офлайн"}${
        snapshot.rttMs !== null ? ` (~${snapshot.rttMs}мс)` : ""
      }`
    );
    if (snapshot.lightingLevel !== "неизвестно") {
      parts.push(
        `освещение: ${snapshot.lightingLevel}${
          snapshot.lux !== null
            ? ` (${snapshot.lux} лк)`
            : snapshot.lumaPct !== null
              ? ` (${snapshot.lumaPct}%)`
              : ""
        }`
      );
    }
    if (snapshot.batteryPct !== null) {
      parts.push(`заряд ${snapshot.batteryPct}%${snapshot.charging ? "⚡" : ""}`);
    }
    parts.push(`статус: ${snapshot.motionState}`);
    if (snapshot.coords) {
      parts.push(
        `координаты ${snapshot.coords.lat}, ${snapshot.coords.lon} (±${snapshot.coords.accuracyM}м)`
      );
    }
    return `Окружение устройства: ${parts.join(" · ")}.`;
  }, [snapshot]);

  return {
    snapshot,
    contextSummary,
    requestGeolocation,
  };
}
