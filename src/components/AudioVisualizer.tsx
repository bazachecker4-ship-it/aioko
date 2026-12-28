import { useEffect, useRef, type MutableRefObject } from "react";
import type { LiveConnectionState } from "../types";

interface AudioVisualizerProps {
  samplesRef: MutableRefObject<Float32Array>;
  state: LiveConnectionState;
  isMuted: boolean;
  compact?: boolean;
}

/**
 * High-contrast real-time waveform visualizer designed to stay clearly readable
 * over both dark night rooms and bright daylight video feeds.
 */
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

    const width = compact ? 86 : 144;
    const height = compact ? 18 : 26;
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

      let fillColor = "rgba(148, 163, 184, 0.5)";
      let glowColor = "rgba(15, 23, 42, 0.7)";
      if (currentState === "speaking") {
        fillColor = "#f8fafc";
        glowColor = "rgba(56, 189, 248, 0.65)";
      } else if (currentState === "listening" && !muted) {
        fillColor = "#34d399";
        glowColor = "rgba(16, 185, 129, 0.55)";
      } else if (currentState === "connecting") {
        fillColor = "#fbbf24";
        glowColor = "rgba(245, 158, 11, 0.45)";
      } else if (currentState === "error") {
        fillColor = "#fb7185";
        glowColor = "rgba(244, 63, 94, 0.45)";
      }

      // Compute peak energy across buffer for adaptive visual sensitivity
      let framePeak = 0;
      if (active && samples.length > 0) {
        for (let k = 0; k < samples.length; k += 4) {
          const abs = Math.abs(samples[k]);
          if (abs > framePeak) framePeak = abs;
        }
      }
      const gain = framePeak > 0.005 ? Math.min(18, Math.max(5.5, 0.85 / framePeak)) : 6;

      ctx.lineCap = "round";
      const t = performance.now() * 0.005;

      // Update smoothed bar amplitudes first
      for (let i = 0; i < barCount; i++) {
        let energy = 0;
        if (active && samples.length > 0) {
          let sum = 0;
          const start = i * step;
          const end = Math.min(samples.length, start + step);
          const count = Math.max(1, end - start);
          for (let j = start; j < end; j++) {
            const v = samples[j];
            sum += v * v;
          }
          energy = Math.min(1, Math.sqrt(sum / count) * gain);
        } else if (currentState === "connecting") {
          energy = 0.2 + 0.22 * (0.5 + 0.5 * Math.sin(t + i * 0.42));
        } else if (currentState === "listening" && muted) {
          energy = 0.08;
        }

        const norm = (i / (barCount - 1)) * 2 - 1;
        const envelope = Math.max(0.24, 1 - norm * norm * 0.65);
        const target = Math.max(active ? 0.12 : 0.08, energy * envelope);
        smoothBars[i] += (target - smoothBars[i]) * (target > smoothBars[i] ? 0.62 : 0.2);
      }

      // Subtle dark backing pass for crisp edge separation on bright backgrounds
      ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
      ctx.lineWidth = compact ? 3.2 : 4;
      ctx.beginPath();
      for (let i = 0; i < barCount; i++) {
        const barHalf = Math.max(1.2, smoothBars[i] * (midY - 2));
        const x = i * gap + gap * 0.5;
        ctx.moveTo(x, midY - barHalf);
        ctx.lineTo(x, midY + barHalf);
      }
      ctx.stroke();

      // Primary luminous waveform bars
      ctx.strokeStyle = fillColor;
      ctx.shadowColor = glowColor;
      ctx.shadowBlur = active ? 6 : 0;
      ctx.lineWidth = compact ? 1.8 : 2.3;
      ctx.beginPath();
      for (let i = 0; i < barCount; i++) {
        const barHalf = Math.max(1.2, smoothBars[i] * (midY - 2));
        const x = i * gap + gap * 0.5;
        ctx.moveTo(x, midY - barHalf);
        ctx.lineTo(x, midY + barHalf);
      }
      ctx.stroke();
      ctx.shadowBlur = 0;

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
      style={{ width: compact ? 86 : 144, height: compact ? 18 : 26 }}
      className="block shrink-0"
      aria-label="Визуализация аудиопотока"
    />
  );
}
