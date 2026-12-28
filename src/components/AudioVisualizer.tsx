import { useEffect, useRef, type MutableRefObject } from "react";
import type { LiveConnectionState } from "../types";

interface AudioVisualizerProps {
  samplesRef: MutableRefObject<Float32Array>;
  state: LiveConnectionState;
  isMuted: boolean;
  compact?: boolean;
}

export function AudioVisualizer({
  samplesRef,
  state,
  isMuted,
  compact = false,
}: AudioVisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef(state);
  const mutedRef = useRef(isMuted);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    mutedRef.current = isMuted;
  }, [isMuted]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const width = compact ? 76 : 124;
    const height = compact ? 16 : 22;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.scale(dpr, dpr);

    let rafId = 0;
    const barCount = compact ? 18 : 28;
    const smoothBars = new Float32Array(barCount);

    const draw = () => {
      ctx.clearRect(0, 0, width, height);
      const currentState = stateRef.current;
      const muted = mutedRef.current;
      const active =
        currentState === "speaking" ||
        (currentState === "listening" && !muted);
      const samples = samplesRef.current;
      const midY = height / 2;

      const step = Math.max(1, Math.floor(samples.length / barCount));
      const gap = width / barCount;

      if (currentState === "speaking") {
        ctx.strokeStyle = "rgba(5, 5, 7, 0.96)";
      } else if (currentState === "listening" && !muted) {
        ctx.strokeStyle = "rgba(6, 78, 59, 0.94)";
      } else if (currentState === "connecting") {
        ctx.strokeStyle = "rgba(24, 24, 27, 0.72)";
      } else {
        ctx.strokeStyle = "rgba(24, 24, 27, 0.45)";
      }

      ctx.lineWidth = compact ? 1.1 : 1.3;
      ctx.lineCap = "round";
      ctx.beginPath();

      const t = performance.now() * 0.004;
      for (let i = 0; i < barCount; i++) {
        let energy = 0;
        if (active && samples.length > 0) {
          let sum = 0;
          const start = i * step;
          for (let j = 0; j < step && start + j < samples.length; j++) {
            const v = samples[start + j];
            sum += v * v;
          }
          energy = Math.min(1, Math.sqrt(sum / step) * 4.2);
        } else if (currentState === "connecting") {
          energy = 0.16 + 0.14 * Math.sin(t + i * 0.45);
        }

        // Taper edges softly so the waveform reads cleanly in AR space
        const norm = (i / (barCount - 1)) * 2 - 1;
        const envelope = Math.max(0.18, 1 - norm * norm * 0.72);
        const target = Math.max(0.08, energy * envelope);
        smoothBars[i] += (target - smoothBars[i]) * (target > smoothBars[i] ? 0.55 : 0.22);

        const barHalf = Math.max(0.8, smoothBars[i] * (midY - 2));
        const x = i * gap + gap * 0.5;
        ctx.moveTo(x, midY - barHalf);
        ctx.lineTo(x, midY + barHalf);
      }

      ctx.stroke();
      rafId = window.requestAnimationFrame(draw);
    };

    rafId = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [compact, samplesRef]);

  return (
    <canvas
      ref={canvasRef}
      style={{ width: compact ? 76 : 124, height: compact ? 16 : 22 }}
      className="hud-icon block"
      aria-label="Визуализация аудиопотока"
    />
  );
}
