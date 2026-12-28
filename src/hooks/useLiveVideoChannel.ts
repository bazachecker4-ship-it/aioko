import { useCallback, useEffect, useRef, useState } from "react";
import { getTabSessionId } from "../lib/sessionIdentity";
import type { CapturedFrame } from "./useCameraStream";

export interface LiveVideoMetrics {
  aiFps: number;
  frameWidth: number;
  frameHeight: number;
  frameKb: number;
  encodeMs: number;
}

interface UseLiveVideoChannelOptions {
  enabled: boolean;
  captureFrame: () => CapturedFrame | null;
  shouldSendFrame?: () => boolean;
  isSpeechBusy: () => boolean;
  getPingMs: () => number | null;
  onFrameSent?: () => void;
}

const EMPTY_VIDEO_METRICS: LiveVideoMetrics = {
  aiFps: 0,
  frameWidth: 0,
  frameHeight: 0,
  frameKb: 0,
  encodeMs: 0,
};

function scheduleWhenIdle(fn: () => void): () => void {
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof win.requestIdleCallback === "function") {
    const id = win.requestIdleCallback(fn, { timeout: 600 });
    return () => {
      win.cancelIdleCallback?.(id);
    };
  }
  const timerId = window.setTimeout(fn, 16);
  return () => {
    window.clearTimeout(timerId);
  };
}

/**
 * Isolated video upload channel for Gemini Live.
 * Sends compact JPEG frames over a separate HTTP endpoint (POST /api/live/frame)
 * scheduled on idle slices so video encoding and uploads NEVER block the /live
 * speech WebSocket or AudioWorklet thread.
 */
export function useLiveVideoChannel({
  enabled,
  captureFrame,
  shouldSendFrame,
  isSpeechBusy,
  getPingMs,
  onFrameSent,
}: UseLiveVideoChannelOptions) {
  const [videoMetrics, setVideoMetrics] = useState<LiveVideoMetrics>(EMPTY_VIDEO_METRICS);

  const captureFrameRef = useRef(captureFrame);
  const shouldSendFrameRef = useRef(shouldSendFrame);
  const isSpeechBusyRef = useRef(isSpeechBusy);
  const getPingMsRef = useRef(getPingMs);
  const onFrameSentRef = useRef(onFrameSent);

  useEffect(() => {
    captureFrameRef.current = captureFrame;
  }, [captureFrame]);
  useEffect(() => {
    shouldSendFrameRef.current = shouldSendFrame;
  }, [shouldSendFrame]);
  useEffect(() => {
    isSpeechBusyRef.current = isSpeechBusy;
  }, [isSpeechBusy]);
  useEffect(() => {
    getPingMsRef.current = getPingMs;
  }, [getPingMs]);
  useEffect(() => {
    onFrameSentRef.current = onFrameSent;
  }, [onFrameSent]);

  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const timestampsRef = useRef<number[]>([]);
  const lastSentAtRef = useRef(0);
  const backoffUntilRef = useRef(0);

  const uploadFrame = useCallback(async (base64Jpeg: string, meta?: CapturedFrame) => {
    if (!base64Jpeg || inFlightRef.current) return false;
    const now = performance.now();
    if (now < backoffUntilRef.current) return false;

    const controller = new AbortController();
    abortRef.current = controller;
    inFlightRef.current = true;
    const timeoutId = window.setTimeout(() => controller.abort(), 1500);

    try {
      const res = await fetch("/api/live/frame", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Oko-Session": getTabSessionId(),
        },
        body: JSON.stringify({ data: base64Jpeg }),
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.status >= 500) {
          backoffUntilRef.current = performance.now() + 4000;
        }
        return false;
      }
      const json = (await res.json().catch(() => ({}))) as { forwarded?: boolean };
      if (json.forwarded) {
        const ts = performance.now();
        timestampsRef.current = [
          ...timestampsRef.current.filter((t) => ts - t <= 6000),
          ts,
        ];
        const spanSec =
          timestampsRef.current.length > 1
            ? (ts - timestampsRef.current[0]) / 1000
            : 1;
        const aiFps =
          timestampsRef.current.length > 1
            ? Number(
                ((timestampsRef.current.length - 1) / Math.max(0.5, spanSec)).toFixed(1)
              )
            : 0.4;
        if (meta) {
          setVideoMetrics({
            aiFps,
            frameWidth: meta.width,
            frameHeight: meta.height,
            frameKb: meta.kb,
            encodeMs: meta.encodeMs,
          });
        }
        return true;
      }
      return false;
    } catch {
      backoffUntilRef.current = performance.now() + 3000;
      return false;
    } finally {
      window.clearTimeout(timeoutId);
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      inFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
      timestampsRef.current = [];
      backoffUntilRef.current = 0;
      setVideoMetrics(EMPTY_VIDEO_METRICS);
      return;
    }

    let cancelled = false;
    let cancelIdle: (() => void) | null = null;
    lastSentAtRef.current = 0;

    const tick = () => {
      if (cancelled || document.hidden) return;
      if (inFlightRef.current) return;
      const now = performance.now();
      if (now < backoffUntilRef.current) return;

      const pingMs = getPingMsRef.current();
      if (pingMs !== null && pingMs > 800) {
        backoffUntilRef.current = now + 4000;
        return;
      }
      if (isSpeechBusyRef.current()) return;

      const changed = shouldSendFrameRef.current
        ? shouldSendFrameRef.current()
        : true;
      const heartbeatDue = now - lastSentAtRef.current >= 12_000;
      if (!changed && !heartbeatDue) return;

      cancelIdle?.();
      cancelIdle = scheduleWhenIdle(() => {
        if (cancelled || inFlightRef.current || isSpeechBusyRef.current()) return;
        const frame = captureFrameRef.current();
        if (!frame) return;
        lastSentAtRef.current = performance.now();
        onFrameSentRef.current?.();
        void uploadFrame(frame.data, frame);
      });
    };

    const intervalId = window.setInterval(tick, 2400);
    // Initial light scene frame shortly after speech connects
    const initTimer = window.setTimeout(tick, 900);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      window.clearTimeout(initTimer);
      cancelIdle?.();
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [enabled, uploadFrame]);

  const sendExternalFrame = useCallback(
    (base64Jpeg: string) => {
      if (!enabled || !base64Jpeg || document.hidden) return;
      if (isSpeechBusyRef.current()) return;
      const pingMs = getPingMsRef.current();
      if (pingMs !== null && pingMs > 800) return;
      void uploadFrame(base64Jpeg);
    },
    [enabled, uploadFrame]
  );

  return {
    videoMetrics,
    sendExternalFrame,
  };
}
