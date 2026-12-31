import { useCallback, useEffect, useRef, useState } from "react";
import type { VisionResolution } from "../types";

export interface CapturedFrame {
  data: string;
  width: number;
  height: number;
  kb: number;
  encodeMs: number;
}

interface CaptureFrameOptions {
  maxDim?: number;
  quality?: number;
}

interface UseCameraStreamResult {
  stream: MediaStream | null;
  error: string | null;
  isActive: boolean;
  cameraFps: number;
  captureFrame: (opts?: CaptureFrameOptions) => CapturedFrame | null;
  drawFrame: (
    ctx: CanvasRenderingContext2D,
    dx: number,
    dy: number,
    dw: number,
    dh: number
  ) => { vw: number; vh: number } | null;
  restartCamera: () => Promise<void>;
}

const QUALITY_BY_RES: Record<VisionResolution, number> = {
  256: 0.42,
  320: 0.48,
  512: 0.6,
};

export interface AdaptiveCameraConstraints {
  maxWidth?: number;
  maxHeight?: number;
  idealFps?: number;
}

export function useCameraStream(
  facingMode: "environment" | "user",
  visionResolution: VisionResolution,
  enabled: boolean = true,
  adaptiveConstraints?: AdaptiveCameraConstraints
): UseCameraStreamResult {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cameraFps, setCameraFps] = useState(0);

  const streamRef = useRef<MediaStream | null>(null);
  const hiddenVideoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const visionResRef = useRef<VisionResolution>(visionResolution);
  const idealWidth = adaptiveConstraints?.maxWidth ?? 960;
  const idealHeight = adaptiveConstraints?.maxHeight ?? 540;
  const idealFps = adaptiveConstraints?.idealFps ?? 60;
  const adaptiveRef = useRef({ idealWidth, idealHeight, idealFps });
  adaptiveRef.current = { idealWidth, idealHeight, idealFps };

  useEffect(() => {
    visionResRef.current = visionResolution;
  }, [visionResolution]);

  const stopCurrentStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setStream(null);
    setCameraFps(0);
  }, []);

  const startCamera = useCallback(async () => {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setError("Камера недоступна в этом браузере.");
      return;
    }

    stopCurrentStream();
    setError(null);

    const { idealWidth: reqW, idealHeight: reqH, idealFps: reqFps } = adaptiveRef.current;

    try {
      let media: MediaStream;
      try {
        // Low-latency adaptive FPS & resolution for smooth live WebRTC & Cardboard pass-through
        media = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: reqW },
            height: { ideal: reqH },
            frameRate: { min: Math.min(24, reqFps), ideal: reqFps },
          },
          audio: false,
        });
      } catch {
        try {
          media = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: facingMode },
              width: { ideal: 640 },
              height: { ideal: 360 },
              frameRate: { ideal: 30 },
            },
            audio: false,
          });
        } catch {
          media = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false,
          });
        }
      }

      streamRef.current = media;
      setStream(media);

      if (!hiddenVideoRef.current) {
        const video = document.createElement("video");
        video.muted = true;
        video.playsInline = true;
        video.autoplay = true;
        hiddenVideoRef.current = video;
      }
      hiddenVideoRef.current.srcObject = media;
      await hiddenVideoRef.current.play().catch(() => {
        // autoplay may reject until user gesture; visible <video> handles playback
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.name === "NotAllowedError"
          ? "Разрешите доступ к камере для работы лайв-зрения."
          : "Не удалось запустить камеру устройства.";
      setError(msg);
      setStream(null);
    }
  }, [facingMode, stopCurrentStream]);

  // Smoothly adapt live video track constraints when device capability tier changes without restarting hardware
  useEffect(() => {
    const vTrack = streamRef.current?.getVideoTracks()[0];
    if (!vTrack || typeof vTrack.applyConstraints !== "function") return;
    void vTrack
      .applyConstraints({
        width: { ideal: idealWidth },
        height: { ideal: idealHeight },
        frameRate: { min: Math.min(24, idealFps), ideal: idealFps },
      })
      .catch(() => {
        // ignore if device driver prefers fixed sensor mode
      });
  }, [idealWidth, idealHeight, idealFps, stream]);

  useEffect(() => {
    if (!enabled) {
      stopCurrentStream();
      return;
    }
    void startCamera();
    return () => {
      stopCurrentStream();
      if (hiddenVideoRef.current) {
        hiddenVideoRef.current.srcObject = null;
      }
    };
  }, [enabled, startCamera, stopCurrentStream]);

  // Real camera FPS measurement using requestVideoFrameCallback when available
  useEffect(() => {
    const video = hiddenVideoRef.current;
    if (!stream || !video) return;

    let cancelled = false;
    let frameCount = 0;
    let windowStart = performance.now();
    let vfcHandle = 0;
    let rafHandle = 0;

    const recordFrame = (now: number) => {
      frameCount += 1;
      const elapsed = now - windowStart;
      if (elapsed >= 1000) {
        setCameraFps(Math.round((frameCount * 1000) / elapsed));
        frameCount = 0;
        windowStart = now;
      }
    };

    const videoWithRvfc = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: (now: number) => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    };

    if (typeof videoWithRvfc.requestVideoFrameCallback === "function") {
      const onFrame = (now: number) => {
        if (cancelled) return;
        recordFrame(now);
        vfcHandle = videoWithRvfc.requestVideoFrameCallback!(onFrame);
      };
      vfcHandle = videoWithRvfc.requestVideoFrameCallback(onFrame);
    } else {
      let lastTime = -1;
      const tick = (now: number) => {
        if (cancelled) return;
        if (video.currentTime !== lastTime) {
          lastTime = video.currentTime;
          recordFrame(now);
        }
        rafHandle = window.requestAnimationFrame(tick);
      };
      rafHandle = window.requestAnimationFrame(tick);
    }

    return () => {
      cancelled = true;
      if (vfcHandle && typeof videoWithRvfc.cancelVideoFrameCallback === "function") {
        videoWithRvfc.cancelVideoFrameCallback(vfcHandle);
      }
      if (rafHandle) {
        window.cancelAnimationFrame(rafHandle);
      }
    };
  }, [stream]);

  const captureFrame = useCallback((opts?: CaptureFrameOptions): CapturedFrame | null => {
    const video = hiddenVideoRef.current;
    if (!video || !streamRef.current || video.readyState < 2) return null;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (vw === 0 || vh === 0) return null;

    const t0 = performance.now();
    const baseRes = visionResRef.current;
    const maxDim = opts?.maxDim ? Math.max(96, Math.min(512, opts.maxDim)) : baseRes;
    const quality =
      typeof opts?.quality === "number"
        ? Math.max(0.2, Math.min(0.85, opts.quality))
        : QUALITY_BY_RES[baseRes];
    const scale = Math.min(1, maxDim / Math.max(vw, vh));
    const width = Math.max(1, Math.round(vw * scale));
    const height = Math.max(1, Math.round(vh * scale));

    if (!canvasRef.current) {
      canvasRef.current = document.createElement("canvas");
      ctxRef.current = canvasRef.current.getContext("2d", {
        alpha: false,
        desynchronized: true,
      });
    }
    const canvas = canvasRef.current;
    const ctx = ctxRef.current;
    if (!ctx) return null;

    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/jpeg", quality);
    const commaIdx = dataUrl.indexOf(",");
    if (commaIdx < 0) return null;

    const data = dataUrl.slice(commaIdx + 1);
    const encodeMs = Math.max(0.1, Number((performance.now() - t0).toFixed(1)));
    const kb = Number(((data.length * 0.75) / 1024).toFixed(1));

    return {
      data,
      width,
      height,
      kb,
      encodeMs,
    };
  }, []);

  const drawFrame = useCallback(
    (
      targetCtx: CanvasRenderingContext2D,
      dx: number,
      dy: number,
      dw: number,
      dh: number
    ): { vw: number; vh: number } | null => {
      const video = hiddenVideoRef.current;
      if (!video || !streamRef.current || video.readyState < 2) return null;
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (vw === 0 || vh === 0) return null;
      targetCtx.drawImage(video, dx, dy, dw, dh);
      return { vw, vh };
    },
    []
  );

  return {
    stream,
    error,
    isActive: stream !== null,
    cameraFps,
    captureFrame,
    drawFrame,
    restartCamera: startCamera,
  };
}
