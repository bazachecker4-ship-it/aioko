import { useEffect, useRef, useState } from "react";
import {
  createStreamScanState,
  scanVideoForEntities,
} from "../lib/streamObjectDetector";
import type { RemoteTrackedEntity } from "../types";

interface RemoteVideoViewProps {
  stream: MediaStream | null;
  fallbackJpg?: string;
  alt: string;
  className?: string;
  fallbackDetect?: boolean;
  onFallbackEntities?: (entities: RemoteTrackedEntity[]) => void;
}

/**
 * Plays a true live WebRTC / local secondary MediaStream at 30-60 FPS when available,
 * keeping the fast JPEG frame visible underneath until real video frames arrive.
 */
export function RemoteVideoView({
  stream,
  fallbackJpg,
  alt,
  className = "w-full h-full object-cover block",
  fallbackDetect = false,
  onFallbackEntities,
}: RemoteVideoViewProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [hasLiveFrames, setHasLiveFrames] = useState(false);
  const onFallbackRef = useRef(onFallbackEntities);
  onFallbackRef.current = onFallbackEntities;

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (!stream) {
      el.srcObject = null;
      setHasLiveFrames(false);
      return;
    }

    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }

    const markReady = () => {
      if (el.readyState >= 2 && el.videoWidth > 0) {
        setHasLiveFrames(true);
      }
    };

    const ensurePlay = () => {
      if (el.paused) {
        void el.play().catch(() => {
          // muted autoplay normally succeeds; ignore transient abort
        });
      }
    };

    const boundTracks = new Set<MediaStreamTrack>();
    const onTrackUnmute = () => {
      ensurePlay();
      markReady();
    };
    const onTrackEnded = () => {
      const hasLive = stream
        .getVideoTracks()
        .some((t) => t.readyState === "live" && !t.muted);
      if (!hasLive) {
        setHasLiveFrames(false);
      }
    };

    const bindTracks = () => {
      for (const track of stream.getVideoTracks()) {
        if (boundTracks.has(track)) continue;
        boundTracks.add(track);
        track.addEventListener("unmute", onTrackUnmute);
        track.addEventListener("ended", onTrackEnded);
      }
    };

    const onAddTrack = () => {
      bindTracks();
      if (el.srcObject !== stream) {
        el.srcObject = stream;
      }
      ensurePlay();
    };

    const onRemoveTrack = () => {
      if (stream.getVideoTracks().length === 0) {
        setHasLiveFrames(false);
      }
    };

    const onVisibility = () => {
      if (!document.hidden) {
        ensurePlay();
        markReady();
      }
    };

    bindTracks();
    markReady();
    ensurePlay();

    el.addEventListener("loadeddata", markReady);
    el.addEventListener("canplay", onTrackUnmute);
    el.addEventListener("playing", markReady);
    el.addEventListener("pause", ensurePlay);
    el.addEventListener("stalled", ensurePlay);
    el.addEventListener("waiting", ensurePlay);
    stream.addEventListener("addtrack", onAddTrack);
    stream.addEventListener("removetrack", onRemoveTrack);
    document.addEventListener("visibilitychange", onVisibility);

    let rvfcId = 0;
    const videoWithRvfc = el as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    };
    if (typeof videoWithRvfc.requestVideoFrameCallback === "function") {
      rvfcId = videoWithRvfc.requestVideoFrameCallback(() => {
        markReady();
      });
    }

    return () => {
      if (rvfcId && typeof videoWithRvfc.cancelVideoFrameCallback === "function") {
        videoWithRvfc.cancelVideoFrameCallback(rvfcId);
      }
      el.removeEventListener("loadeddata", markReady);
      el.removeEventListener("canplay", onTrackUnmute);
      el.removeEventListener("playing", markReady);
      el.removeEventListener("pause", ensurePlay);
      el.removeEventListener("stalled", ensurePlay);
      el.removeEventListener("waiting", ensurePlay);
      stream.removeEventListener("addtrack", onAddTrack);
      stream.removeEventListener("removetrack", onRemoveTrack);
      document.removeEventListener("visibilitychange", onVisibility);
      for (const track of boundTracks) {
        track.removeEventListener("unmute", onTrackUnmute);
        track.removeEventListener("ended", onTrackEnded);
      }
    };
  }, [stream]);

  // Low-overhead (~0.3ms at 800ms cadence) fallback object scan when stream has no remote AI labels yet
  useEffect(() => {
    if (!fallbackDetect || !onFallbackRef.current) return;
    const state = createStreamScanState();
    if (!state) return;

    const timer = window.setInterval(() => {
      if (document.hidden) return;
      const vid = videoRef.current;
      const img = imgRef.current;
      const source =
        vid && stream && hasLiveFrames && vid.readyState >= 2 && vid.videoWidth > 0
          ? vid
          : img && img.complete && img.naturalWidth > 0
            ? img
            : null;
      if (!source) return;
      const detected = scanVideoForEntities(source, state);
      onFallbackRef.current?.(detected);
    }, 800);

    return () => window.clearInterval(timer);
  }, [fallbackDetect, hasLiveFrames, stream]);

  return (
    <div className="relative w-full h-full bg-black overflow-hidden">
      {fallbackJpg && (!stream || !hasLiveFrames) && (
        <img
          ref={imgRef}
          src={fallbackJpg}
          alt={alt}
          className={`absolute inset-0 ${className}`}
        />
      )}
      {stream && (
        <video
          ref={videoRef}
          muted
          playsInline
          autoPlay
          disablePictureInPicture
          className={`absolute inset-0 ${className} transition-opacity duration-150 ${
            hasLiveFrames ? "opacity-100" : "opacity-0"
          }`}
        />
      )}
      {!fallbackJpg && (!stream || !hasLiveFrames) && (
        <div className="absolute inset-0 flex items-center justify-center text-[10px] font-mono text-white/50 px-2 text-center">
          {stream ? "подключение потока..." : "ожидание кадра..."}
        </div>
      )}
    </div>
  );
}
