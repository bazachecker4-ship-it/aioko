import { useEffect, useMemo, useState } from "react";
import { computeDeviceCapabilityProfile } from "../lib/deviceProfile";
import type { DeviceCapabilityProfile } from "../types";

export type EcoModeSetting = "auto" | "off" | "force";

export interface DeviceAdaptationState {
  isMobileViewport: boolean;
  wakeLockActive: boolean;
  batteryPct: number | null;
  charging: boolean | null;
  lowBattery: boolean;
  ecoActive: boolean;
  networkSaveData: boolean;
  networkEffectiveType: string | null;
  networkType: string | null;
  networkDownlinkMbps: number | null;
  networkRttMs: number | null;
  networkConstrained: boolean;
  networkSignature: string;
  networkChangeVersion: number;
  keyboardInsetPx: number;
  profile: DeviceCapabilityProfile;
}

interface BatteryManagerLike extends EventTarget {
  level: number;
  charging: boolean;
}

interface NetworkInformationLike extends EventTarget {
  saveData?: boolean;
  effectiveType?: string;
  type?: string;
  downlink?: number;
  rtt?: number;
}

export function useDeviceAdaptation(opts: {
  wakeLockEnabled: boolean;
  keepAwake: boolean;
  ecoMode: EcoModeSetting;
}): DeviceAdaptationState {
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false
  );
  const [wakeLockActive, setWakeLockActive] = useState(false);
  const [batteryPct, setBatteryPct] = useState<number | null>(null);
  const [charging, setCharging] = useState<boolean | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [networkSaveData, setNetworkSaveData] = useState(false);
  const [networkEffectiveType, setNetworkEffectiveType] = useState<string | null>(null);
  const [networkType, setNetworkType] = useState<string | null>(null);
  const [networkDownlinkMbps, setNetworkDownlinkMbps] = useState<number | null>(null);
  const [networkRttMs, setNetworkRttMs] = useState<number | null>(null);
  const [networkChangeVersion, setNetworkChangeVersion] = useState(0);
  const [keyboardInsetPx, setKeyboardInsetPx] = useState(0);

  // Mobile breakpoint listener
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mql = window.matchMedia("(max-width: 767px)");
    const update = () => setIsMobileViewport(mql.matches);
    update();
    mql.addEventListener?.("change", update);
    return () => mql.removeEventListener?.("change", update);
  }, []);

  // Screen Wake Lock API + visibilitychange re-acquire
  useEffect(() => {
    if (typeof navigator === "undefined" || !("wakeLock" in navigator)) {
      setWakeLockActive(false);
      return;
    }
    const shouldHold = opts.wakeLockEnabled && opts.keepAwake;
    if (!shouldHold) {
      setWakeLockActive(false);
      return;
    }

    let sentinel: { release: () => Promise<void>; addEventListener?: (e: string, cb: () => void) => void } | null = null;
    let cancelled = false;

    const acquire = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      try {
        const wl = (navigator as Navigator & {
          wakeLock?: { request: (type: "screen") => Promise<typeof sentinel> };
        }).wakeLock;
        if (!wl) return;
        const nextSentinel = await wl.request("screen");
        if (cancelled) {
          void nextSentinel?.release().catch(() => {});
          return;
        }
        sentinel = nextSentinel;
        setWakeLockActive(true);
        sentinel?.addEventListener?.("release", () => {
          if (!cancelled) setWakeLockActive(false);
        });
      } catch {
        if (!cancelled) setWakeLockActive(false);
      }
    };

    void acquire();

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void acquire();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      setWakeLockActive(false);
      void sentinel?.release().catch(() => {});
    };
  }, [opts.wakeLockEnabled, opts.keepAwake]);

  // Battery Status API
  useEffect(() => {
    if (typeof navigator === "undefined") return;
    const navWithBattery = navigator as Navigator & {
      getBattery?: () => Promise<BatteryManagerLike>;
    };
    if (typeof navWithBattery.getBattery !== "function") return;

    let battery: BatteryManagerLike | null = null;
    let cancelled = false;

    const syncBattery = () => {
      if (!battery || cancelled) return;
      setBatteryPct(Math.round(battery.level * 100));
      setCharging(Boolean(battery.charging));
    };

    navWithBattery
      .getBattery()
      .then((bat) => {
        if (cancelled) return;
        battery = bat;
        syncBattery();
        bat.addEventListener("levelchange", syncBattery);
        bat.addEventListener("chargingchange", syncBattery);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (battery) {
        battery.removeEventListener("levelchange", syncBattery);
        battery.removeEventListener("chargingchange", syncBattery);
      }
    };
  }, []);

  // Network Information API + immediate switch detection (Wi-Fi <-> cellular, online/offline, tab resume)
  useEffect(() => {
    if (typeof navigator === "undefined" || typeof window === "undefined") return;
    const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;

    const syncConn = (bumpVersion = false) => {
      setIsOnline(navigator.onLine);
      if (conn) {
        setNetworkSaveData(Boolean(conn.saveData));
        setNetworkEffectiveType(
          typeof conn.effectiveType === "string" ? conn.effectiveType : null
        );
        setNetworkType(typeof conn.type === "string" ? conn.type : null);
        setNetworkDownlinkMbps(
          typeof conn.downlink === "number" && Number.isFinite(conn.downlink)
            ? Number(conn.downlink.toFixed(1))
            : null
        );
        setNetworkRttMs(typeof conn.rtt === "number" ? conn.rtt : null);
      }
      if (bumpVersion) {
        setNetworkChangeVersion((v) => v + 1);
      }
    };

    syncConn(false);

    const onConnChange = () => syncConn(true);
    const onOnline = () => syncConn(true);
    const onOffline = () => syncConn(false);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        syncConn(true);
      }
    };

    conn?.addEventListener?.("change", onConnChange);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      conn?.removeEventListener?.("change", onConnChange);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // visualViewport keyboard offset
  useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return;
    const vv = window.visualViewport;
    const syncViewport = () => {
      const inset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      const cleanInset = inset > 60 ? inset : 0;
      setKeyboardInsetPx(cleanInset);
      document.documentElement.style.setProperty("--keyboard-inset", `${cleanInset}px`);
    };
    syncViewport();
    vv.addEventListener("resize", syncViewport);
    vv.addEventListener("scroll", syncViewport);
    return () => {
      vv.removeEventListener("resize", syncViewport);
      vv.removeEventListener("scroll", syncViewport);
      document.documentElement.style.setProperty("--keyboard-inset", "0px");
    };
  }, []);

  const lowBattery = batteryPct !== null && charging === false && batteryPct <= 20;
  const networkConstrained = Boolean(
    networkSaveData ||
      networkEffectiveType === "slow-2g" ||
      networkEffectiveType === "2g" ||
      (networkRttMs !== null && networkRttMs > 450)
  );
  const ecoActive =
    opts.ecoMode === "force" || (opts.ecoMode === "auto" && (lowBattery || networkSaveData));

  const rttBucket =
    networkRttMs !== null ? Math.round(networkRttMs / 150) * 150 : -1;
  const networkSignature = `${isOnline ? "1" : "0"}|${networkType ?? ""}|${
    networkEffectiveType ?? ""
  }|${rttBucket}|v${networkChangeVersion}`;

  const profile = useMemo(
    () =>
      computeDeviceCapabilityProfile({
        ecoActive,
        networkConstrained,
        networkType,
        networkEffectiveType,
        networkRttMs,
        networkDownlinkMbps,
        networkSaveData,
        networkSignature,
        batteryPct,
        charging,
        isMobileViewport,
      }),
    [
      ecoActive,
      networkConstrained,
      networkType,
      networkEffectiveType,
      networkRttMs,
      networkDownlinkMbps,
      networkSaveData,
      networkSignature,
      batteryPct,
      charging,
      isMobileViewport,
    ]
  );

  return {
    isMobileViewport,
    wakeLockActive,
    batteryPct,
    charging,
    lowBattery,
    ecoActive,
    networkSaveData,
    networkEffectiveType,
    networkType,
    networkDownlinkMbps,
    networkRttMs,
    networkConstrained,
    networkSignature,
    networkChangeVersion,
    keyboardInsetPx,
    profile,
  };
}

