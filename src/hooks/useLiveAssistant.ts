import { useCallback, useEffect, useRef, useState } from "react";
import {
  computeRmsLevel,
  downsampleInto,
  float32ToPcm16Buffer,
  pcm16Base64ToFloat32,
  releaseAudioScratchBuffers,
} from "../lib/audioUtils";
import { getTabSessionId } from "../lib/sessionIdentity";
import type { AiAnnotationInput } from "../lib/fastObjectTracker";
import type {
  LiveConnectionState,
  LiveMetrics,
  TranscriptEntry,
  VoiceName,
} from "../types";

export interface LiveToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

export interface SpatialAnnotationPayload {
  action: "set" | "clear";
  summary?: string;
  items?: AiAnnotationInput[];
}

interface UseLiveAssistantOptions {
  voiceName: VoiceName;
  autoGreeting: boolean;
  cameraFps: number;
  getMemorySnapshot: () => string;
  onToolCalls: (
    calls: LiveToolCall[]
  ) => Promise<Array<{ id?: string; name?: string; response: Record<string, unknown> }>>;
  onSpatialAnnotations?: (payload: SpatialAnnotationPayload) => void;
  audioInputDeviceId?: string;
  audioOutputDeviceId?: string;
  onSaveResetContext?: (summary: string) => void;
  onErrorNotice: (message: string) => void;
}

const MAX_TRANSCRIPTS = 3;
const RESUME_CONTEXT_STORAGE_KEY = "oko_live_resume_ctx_v1";
const PING_RESET_THRESHOLD_MS = 2000;
const PING_TIMEOUT_MS = 3000;
const AUTO_RESET_COOLDOWN_MS = 10_000;

// Dedicated real-time AudioWorklet: fractional 16kHz downsampler + Int16 PCM + 150ms batching + silence gate
const MIC_WORKLET_CODE = `
class OkoMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.batchSize = 2400; // ~150ms @ 16kHz (~6.6 pkt/s instead of 16 pkt/s)
    this.batch = new Int16Array(this.batchSize);
    this.batchLen = 0;
    this.phase = 0;
    this.acc = 0;
    this.accCnt = 0;
    this.energySq = 0;
    this.hangoverBatches = 0; // keep sending ~900ms tail after speech ends
    this.wasActive = false;
    this.muted = false;
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === "mute") {
        this.muted = Boolean(e.data.muted);
        if (this.muted) this.resetState();
      } else if (e.data && e.data.type === "reset") {
        this.resetState();
      }
    };
  }
  resetState() {
    this.batchLen = 0;
    this.phase = 0;
    this.acc = 0;
    this.accCnt = 0;
    this.energySq = 0;
    this.hangoverBatches = 0;
    this.wasActive = false;
  }
  process(inputs) {
    if (this.muted) return true;
    const ch = inputs[0] && inputs[0][0];
    if (!ch || ch.length === 0) return true;

    const ratio = sampleRate / this.targetRate;
    for (let i = 0; i < ch.length; i++) {
      const s = ch[i];
      this.acc += s;
      this.accCnt++;
      this.phase += 1;
      if (this.phase >= ratio) {
        this.phase -= ratio;
        const avg = this.acc / this.accCnt;
        this.acc = 0;
        this.accCnt = 0;
        const c = avg > 1 ? 1 : avg < -1 ? -1 : avg;
        this.batch[this.batchLen++] = c < 0 ? c * 0x8000 : c * 0x7fff;
        this.energySq += c * c;
        if (this.batchLen >= this.batchSize) {
          this.flush();
        }
      }
    }
    return true;
  }
  flush() {
    const n = this.batchLen;
    const rms = Math.sqrt(this.energySq / Math.max(1, n));
    this.batchLen = 0;
    this.energySq = 0;

    if (rms >= 0.008) {
      this.hangoverBatches = 6; // 6 * 150ms = 900ms silence tail for VAD
      this.wasActive = true;
      const out = this.batch.slice(0, n);
      this.port.postMessage(out, [out.buffer]);
    } else if (this.hangoverBatches > 0) {
      this.hangoverBatches--;
      const out = this.batch.slice(0, n);
      this.port.postMessage(out, [out.buffer]);
    } else if (this.wasActive) {
      this.wasActive = false;
      this.port.postMessage("speech_end");
    }
  }
}
registerProcessor("oko-mic-processor", OkoMicProcessor);
`;

export function useLiveAssistant({
  voiceName,
  autoGreeting,
  cameraFps,
  getMemorySnapshot,
  onToolCalls,
  onSpatialAnnotations,
  audioInputDeviceId,
  audioOutputDeviceId,
  onSaveResetContext,
  onErrorNotice,
}: UseLiveAssistantOptions) {
  const [state, setState] = useState<LiveConnectionState>("idle");
  const [isMuted, setIsMuted] = useState(false);
  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);
  const [audioLevel, setAudioLevel] = useState(0);
  const [metrics, setMetrics] = useState<LiveMetrics>({
    cameraFps: 0,
    aiFps: 0,
    frameWidth: 0,
    frameHeight: 0,
    frameKb: 0,
    encodeMs: 0,
    pingMs: null,
    responseMs: null,
  });

  // Live PCM sample buffer consumed directly by AudioVisualizer canvas at 60fps
  const waveformSamplesRef = useRef<Float32Array>(new Float32Array(256));

  const wsRef = useRef<WebSocket | null>(null);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const outputCtxRef = useRef<AudioContext | null>(null);
  const inputAnalyserRef = useRef<AnalyserNode | null>(null);
  const outputAnalyserRef = useRef<AnalyserNode | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
  const waveformRafRef = useRef<number | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const workletUrlRef = useRef<string | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const pingTimerRef = useRef<number | null>(null);
  const maintenanceTimerRef = useRef<number | null>(null);
  const autoReconnectTimerRef = useRef<number | null>(null);
  const nextStartTimeRef = useRef(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const isMutedRef = useRef(false);
  const isSpeakingRef = useRef(false);
  const lastLevelTsRef = useRef(0);
  const lastEmittedLevelRef = useRef(0);
  const stateRef = useRef<LiveConnectionState>("idle");
  const hasGreetedInSessionRef = useRef(false);
  const isAutoReconnectRef = useRef(false);
  const resumeHandleRef = useRef<string>("");
  const savedResetContextRef = useRef<string>("");
  const transcriptsRef = useRef<TranscriptEntry[]>([]);
  const interimInputActiveRef = useRef(false);
  const resetPcmBatchRef = useRef<(() => void) | null>(null);
  const pingMsRef = useRef<number | null>(null);
  const pendingPingSentTsRef = useRef<number | null>(null);
  const lastAutoResetAtRef = useRef<number>(0);
  const startFnRef = useRef<(() => Promise<void>) | null>(null);

  // Latency measurement refs
  const awaitingResponseSinceRef = useRef<number | null>(null);
  const lastSpeechEnergyTsRef = useRef<number>(0);
  const lastContextSnapshotRef = useRef<string>("");
  const lastContextSentMsRef = useRef<number>(0);

  // Latest callbacks in refs to avoid stale closures
  const getMemorySnapshotRef = useRef(getMemorySnapshot);
  const onToolCallsRef = useRef(onToolCalls);
  const onSpatialAnnotationsRef = useRef(onSpatialAnnotations);
  const onSaveResetContextRef = useRef(onSaveResetContext);
  const onErrorNoticeRef = useRef(onErrorNotice);
  const voiceNameRef = useRef(voiceName);
  const autoGreetingRef = useRef(autoGreeting);
  const audioInputIdRef = useRef(audioInputDeviceId);
  const audioOutputIdRef = useRef(audioOutputDeviceId);

  useEffect(() => {
    transcriptsRef.current = transcripts;
  }, [transcripts]);
  useEffect(() => {
    onSaveResetContextRef.current = onSaveResetContext;
  }, [onSaveResetContext]);

  useEffect(() => {
    audioInputIdRef.current = audioInputDeviceId;
  }, [audioInputDeviceId]);
  useEffect(() => {
    audioOutputIdRef.current = audioOutputDeviceId;
    const outCtx = outputCtxRef.current as (AudioContext & {
      setSinkId?: (id: string) => Promise<void>;
    }) | null;
    if (outCtx?.setSinkId && typeof audioOutputDeviceId === "string") {
      void outCtx.setSinkId(audioOutputDeviceId).catch(() => {
        // ignore unsupported sinkId or disconnected device
      });
    }
  }, [audioOutputDeviceId]);

  useEffect(() => {
    getMemorySnapshotRef.current = getMemorySnapshot;
  }, [getMemorySnapshot]);
  useEffect(() => {
    onToolCallsRef.current = onToolCalls;
  }, [onToolCalls]);
  useEffect(() => {
    onSpatialAnnotationsRef.current = onSpatialAnnotations;
  }, [onSpatialAnnotations]);
  useEffect(() => {
    onErrorNoticeRef.current = onErrorNotice;
  }, [onErrorNotice]);
  useEffect(() => {
    voiceNameRef.current = voiceName;
  }, [voiceName]);
  useEffect(() => {
    autoGreetingRef.current = autoGreeting;
  }, [autoGreeting]);
  useEffect(() => {
    isMutedRef.current = isMuted;
    workletNodeRef.current?.port.postMessage({ type: "mute", muted: isMuted });
  }, [isMuted]);

  // Keep cameraFps synced in metrics
  useEffect(() => {
    setMetrics((prev) =>
      prev.cameraFps === cameraFps ? prev : { ...prev, cameraFps }
    );
  }, [cameraFps]);

  const setLiveState = useCallback((next: LiveConnectionState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const appendTranscriptDelta = useCallback(
    (speaker: "user" | "assistant", delta: string, finished = false) => {
      if (!delta) return;
      const now = Date.now();
      setTranscripts((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.speaker === speaker && !last.isFinal) {
          const combined = (last.text + delta).replace(/\s+/g, " ");
          const trimmed =
            combined.length > 220 ? `…${combined.slice(-219)}` : combined;
          return [
            ...prev.slice(0, -1),
            { ...last, text: trimmed, isFinal: finished, ts: now },
          ];
        }
        // Finalize previous speaker's active line when speaker switches
        const finalized = prev.map((item) =>
          item.isFinal ? item : { ...item, isFinal: true }
        );
        const entry: TranscriptEntry = {
          id: `${speaker}_${now}_${Math.random().toString(36).slice(2, 6)}`,
          speaker,
          text: delta.trimStart(),
          isFinal: finished,
          ts: now,
        };
        return [...finalized.slice(-(MAX_TRANSCRIPTS - 1)), entry];
      });
    },
    []
  );

  const replaceInterimUserTranscript = useCallback(
    (text: string, finished = false) => {
      const clean = text.replace(/\s+/g, " ").trimStart();
      if (!clean) return;
      const trimmed = clean.length > 220 ? `…${clean.slice(-219)}` : clean;
      const now = Date.now();
      setTranscripts((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.speaker === "user" && !last.isFinal) {
          return [
            ...prev.slice(0, -1),
            { ...last, text: trimmed, isFinal: finished, ts: now },
          ];
        }
        const finalized = prev.map((item) =>
          item.isFinal ? item : { ...item, isFinal: true }
        );
        const entry: TranscriptEntry = {
          id: `user_${now}_${Math.random().toString(36).slice(2, 6)}`,
          speaker: "user",
          text: trimmed,
          isFinal: finished,
          ts: now,
        };
        return [...finalized.slice(-(MAX_TRANSCRIPTS - 1)), entry];
      });
    },
    []
  );

  const finalizeAssistantLine = useCallback(() => {
    setTranscripts((prev) =>
      prev.map((item) => (item.isFinal ? item : { ...item, isFinal: true }))
    );
  }, []);

  const stopPlaybackQueue = useCallback(() => {
    for (const src of activeSourcesRef.current) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        // already stopped
      }
      try {
        src.disconnect();
      } catch {
        // already disconnected
      }
    }
    activeSourcesRef.current.clear();
    if (outputCtxRef.current) {
      nextStartTimeRef.current = outputCtxRef.current.currentTime;
    } else {
      nextStartTimeRef.current = 0;
    }
    isSpeakingRef.current = false;
  }, []);

  const markFirstResponse = useCallback(() => {
    if (awaitingResponseSinceRef.current !== null) {
      const elapsed = Math.round(
        performance.now() - awaitingResponseSinceRef.current
      );
      awaitingResponseSinceRef.current = null;
      if (elapsed >= 0 && elapsed < 15000) {
        setMetrics((prev) => ({ ...prev, responseMs: elapsed }));
      }
    }
  }, []);

  const scheduleAudioChunk = useCallback(
    (base64Pcm: string) => {
      const ctx = outputCtxRef.current;
      if (!ctx) return;

      try {
        if (ctx.state === "suspended") {
          void ctx.resume();
        }
        const float32 = pcm16Base64ToFloat32(base64Pcm);
        if (float32.length === 0) return;

        markFirstResponse();

        const buffer = ctx.createBuffer(1, float32.length, 24000);
        buffer.getChannelData(0).set(float32);

        const src = ctx.createBufferSource();
        src.buffer = buffer;
        if (outputAnalyserRef.current) {
          src.connect(outputAnalyserRef.current);
        } else {
          src.connect(ctx.destination);
        }

        const now = ctx.currentTime;
        // Clamp runaway drift so audio playback never falls seconds behind real time
        if (nextStartTimeRef.current - now > 1.2 || nextStartTimeRef.current < now - 0.1) {
          nextStartTimeRef.current = now + 0.02;
        }
        const startAt = Math.max(now + 0.01, nextStartTimeRef.current);
        src.start(startAt);
        nextStartTimeRef.current = startAt + buffer.duration;

        activeSourcesRef.current.add(src);
        isSpeakingRef.current = true;
        if (stateRef.current !== "speaking") {
          setLiveState("speaking");
        }

        const nowMs = performance.now();
        if (nowMs - lastLevelTsRef.current > 160) {
          lastLevelTsRef.current = nowMs;
          const rms = computeRmsLevel(float32);
          if (Math.abs(rms - lastEmittedLevelRef.current) >= 0.03) {
            lastEmittedLevelRef.current = rms;
            setAudioLevel(rms);
          }
        }

        src.onended = () => {
          src.onended = null;
          try {
            src.disconnect();
          } catch {
            // ignore
          }
          activeSourcesRef.current.delete(src);
          if (activeSourcesRef.current.size === 0) {
            isSpeakingRef.current = false;
            if (lastEmittedLevelRef.current !== 0) {
              lastEmittedLevelRef.current = 0;
              setAudioLevel(0);
            }
            waveformSamplesRef.current.fill(0);
            if (stateRef.current === "speaking") {
              setLiveState("listening");
            }
          }
        };
      } catch (err) {
        console.error("Audio playback error:", err);
      }
    },
    [markFirstResponse, setLiveState]
  );

  const cleanup = useCallback(() => {
    if (pingTimerRef.current !== null) {
      window.clearInterval(pingTimerRef.current);
      pingTimerRef.current = null;
    }
    if (maintenanceTimerRef.current !== null) {
      window.clearInterval(maintenanceTimerRef.current);
      maintenanceTimerRef.current = null;
    }

    if (waveformRafRef.current !== null) {
      window.cancelAnimationFrame(waveformRafRef.current);
      waveformRafRef.current = null;
    }

    stopPlaybackQueue();
    resetPcmBatchRef.current = null;
    interimInputActiveRef.current = false;
    awaitingResponseSinceRef.current = null;
    lastSpeechEnergyTsRef.current = 0;
    pendingPingSentTsRef.current = null;
    pingMsRef.current = null;
    lastContextSnapshotRef.current = "";
    lastContextSentMsRef.current = 0;
    lastEmittedLevelRef.current = 0;
    waveformSamplesRef.current.fill(0);
    releaseAudioScratchBuffers();

    if (workletNodeRef.current) {
      workletNodeRef.current.port.onmessage = null;
      try {
        workletNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      workletNodeRef.current = null;
    }
    if (workletUrlRef.current) {
      URL.revokeObjectURL(workletUrlRef.current);
      workletUrlRef.current = null;
    }
    if (processorRef.current) {
      processorRef.current.onaudioprocess = null;
      try {
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }
    if (silentGainRef.current) {
      try {
        silentGainRef.current.disconnect();
      } catch {
        // ignore
      }
      silentGainRef.current = null;
    }
    if (sourceRef.current) {
      try {
        sourceRef.current.disconnect();
      } catch {
        // ignore
      }
      sourceRef.current = null;
    }
    inputAnalyserRef.current = null;
    outputAnalyserRef.current = null;
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (inputCtxRef.current) {
      void inputCtxRef.current.close().catch(() => {});
      inputCtxRef.current = null;
    }
    if (outputCtxRef.current) {
      void outputCtxRef.current.close().catch(() => {});
      outputCtxRef.current = null;
    }
    if (wsRef.current) {
      const ws = wsRef.current;
      wsRef.current = null;
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "stop" }));
        }
        ws.close();
      } catch {
        // ignore
      }
    }
    setAudioLevel(0);
    setMetrics((prev) => ({
      ...prev,
      aiFps: 0,
      pingMs: null,
      responseMs: null,
    }));
  }, [stopPlaybackQueue]);

  const saveContextBeforeReset = useCallback(() => {
    const recent = transcriptsRef.current.slice(-3);
    if (recent.length === 0) return;
    const summary = recent
      .map((entry) => `${entry.speaker === "user" ? "Пользователь" : "Око"}: ${entry.text.trim()}`)
      .filter((line) => line.length > 6)
      .join(" | ")
      .slice(0, 560);
    if (!summary) return;
    savedResetContextRef.current = summary;
    try {
      sessionStorage.setItem(RESUME_CONTEXT_STORAGE_KEY, summary);
    } catch {
      // ignore storage quota
    }
    onSaveResetContextRef.current?.(summary);
  }, []);

  const stop = useCallback(() => {
    if (autoReconnectTimerRef.current !== null) {
      window.clearTimeout(autoReconnectTimerRef.current);
      autoReconnectTimerRef.current = null;
    }
    isAutoReconnectRef.current = false;
    hasGreetedInSessionRef.current = false;
    resumeHandleRef.current = "";
    cleanup();
    setLiveState("idle");
    setTranscripts([]);
  }, [cleanup, setLiveState]);

  const triggerHighPingReset = useCallback(
    (observedMs: number) => {
      const now = Date.now();
      if (now - lastAutoResetAtRef.current < AUTO_RESET_COOLDOWN_MS) return;
      if (stateRef.current === "idle") return;
      lastAutoResetAtRef.current = now;
      isAutoReconnectRef.current = true;
      // Persist recent spoken context to memory & sessionStorage BEFORE tearing down the session
      saveContextBeforeReset();
      onErrorNoticeRef.current(
        `сброс речи (пинг ${Math.round(observedMs)}мс > 2с) · контекст сохранён`
      );
      cleanup();
      setLiveState("connecting");
      if (autoReconnectTimerRef.current !== null) {
        window.clearTimeout(autoReconnectTimerRef.current);
      }
      autoReconnectTimerRef.current = window.setTimeout(() => {
        autoReconnectTimerRef.current = null;
        void startFnRef.current?.();
      }, 300);
    },
    [cleanup, saveContextBeforeReset, setLiveState]
  );

  // Immediately apply a new voice mid-session without replaying the greeting
  const appliedVoiceRef = useRef<VoiceName>(voiceName);
  useEffect(() => {
    const prev = appliedVoiceRef.current;
    appliedVoiceRef.current = voiceName;
    if (
      prev !== voiceName &&
      (stateRef.current === "listening" || stateRef.current === "speaking")
    ) {
      saveContextBeforeReset();
      resumeHandleRef.current = "";
      isAutoReconnectRef.current = true;
      cleanup();
      setLiveState("connecting");
      if (autoReconnectTimerRef.current !== null) {
        window.clearTimeout(autoReconnectTimerRef.current);
      }
      autoReconnectTimerRef.current = window.setTimeout(() => {
        autoReconnectTimerRef.current = null;
        void startFnRef.current?.();
      }, 220);
    }
  }, [voiceName, cleanup, saveContextBeforeReset, setLiveState]);

  const start = useCallback(async () => {
    if (wsRef.current) return;
    setLiveState("connecting");
    if (!isAutoReconnectRef.current) {
      setTranscripts([]);
      try {
        const stored = sessionStorage.getItem(RESUME_CONTEXT_STORAGE_KEY);
        if (stored && !savedResetContextRef.current) {
          savedResetContextRef.current = stored;
        }
      } catch {
        // ignore storage access errors
      }
    } else {
      isAutoReconnectRef.current = false;
    }

    try {
      const preferredMic = audioInputIdRef.current?.trim();
      let micStream: MediaStream;
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            ...(preferredMic ? { deviceId: { ideal: preferredMic } } : {}),
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
      } catch {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
      }
      micStreamRef.current = micStream;

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;

      const inputCtx = new AudioCtx({ sampleRate: 16000 });
      const outputCtx = new AudioCtx({ sampleRate: 24000 });
      const preferredSpeaker = audioOutputIdRef.current?.trim();
      const sinkCtx = outputCtx as AudioContext & {
        setSinkId?: (id: string) => Promise<void>;
      };
      if (preferredSpeaker && typeof sinkCtx.setSinkId === "function") {
        void sinkCtx.setSinkId(preferredSpeaker).catch(() => {});
      }
      inputCtxRef.current = inputCtx;
      outputCtxRef.current = outputCtx;
      nextStartTimeRef.current = outputCtx.currentTime;

      await Promise.all([
        inputCtx.resume().catch(() => {}),
        outputCtx.resume().catch(() => {}),
      ]);

      // Dedicated real-time analysers so AudioVisualizer reflects actual audible mic & AI sound
      const inputAnalyser = inputCtx.createAnalyser();
      inputAnalyser.fftSize = 512;
      inputAnalyser.smoothingTimeConstant = 0.25;
      inputAnalyserRef.current = inputAnalyser;

      const outputAnalyser = outputCtx.createAnalyser();
      outputAnalyser.fftSize = 512;
      outputAnalyser.smoothingTimeConstant = 0.25;
      outputAnalyser.connect(outputCtx.destination);
      outputAnalyserRef.current = outputAnalyser;

      if (waveformSamplesRef.current.length !== 256) {
        waveformSamplesRef.current = new Float32Array(256);
      }

      const pollWaveform = () => {
        if (!inputCtxRef.current && !outputCtxRef.current) {
          waveformRafRef.current = null;
          return;
        }
        const activeAnalyser = isSpeakingRef.current
          ? outputAnalyserRef.current
          : isMutedRef.current
            ? null
            : inputAnalyserRef.current;

        const buf = waveformSamplesRef.current;
        if (activeAnalyser) {
          activeAnalyser.getFloatTimeDomainData(
            buf as unknown as Float32Array<ArrayBuffer>
          );
          const nowMs = performance.now();
          if (nowMs - lastLevelTsRef.current > 160) {
            lastLevelTsRef.current = nowMs;
            const rms = computeRmsLevel(buf);
            if (
              Math.abs(rms - lastEmittedLevelRef.current) >= 0.03 ||
              (rms === 0 && lastEmittedLevelRef.current !== 0)
            ) {
              lastEmittedLevelRef.current = rms;
              setAudioLevel(rms);
            }
            if (!isSpeakingRef.current) {
              if (rms > 0.1) {
                lastSpeechEnergyTsRef.current = nowMs;
              } else if (
                lastSpeechEnergyTsRef.current > 0 &&
                nowMs - lastSpeechEnergyTsRef.current > 350 &&
                awaitingResponseSinceRef.current === null
              ) {
                awaitingResponseSinceRef.current = lastSpeechEnergyTsRef.current;
                lastSpeechEnergyTsRef.current = 0;
              }
            }
          }
        } else {
          buf.fill(0);
        }
        waveformRafRef.current = window.requestAnimationFrame(pollWaveform);
      };
      waveformRafRef.current = window.requestAnimationFrame(pollWaveform);

      const sessionId = getTabSessionId();
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(
        `${protocol}//${window.location.host}/live?sessionId=${encodeURIComponent(sessionId)}`
      );
      wsRef.current = ws;

      const sendPing = () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const now = performance.now();
        // Auto-reset if previous ping received no pong for > 3s
        if (
          pendingPingSentTsRef.current !== null &&
          now - pendingPingSentTsRef.current > PING_TIMEOUT_MS
        ) {
          const stalledMs = now - pendingPingSentTsRef.current;
          pendingPingSentTsRef.current = null;
          triggerHighPingReset(stalledMs);
          return;
        }
        pendingPingSentTsRef.current = now;
        // 8-byte zero-JSON text ping ("p:<ms>")
        ws.send(`p:${Math.round(now)}`);
      };

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: "start",
            sessionId,
            voiceName: voiceNameRef.current,
            memorySnapshot: getMemorySnapshotRef.current(),
            ...(resumeHandleRef.current ? { resumeHandle: resumeHandleRef.current } : {}),
            ...(savedResetContextRef.current
              ? { resumeContext: savedResetContextRef.current }
              : {}),
          })
        );

        sendPing();
        pingTimerRef.current = window.setInterval(sendPing, 3000);

        // Continuous memory & cache hygiene loop every 15s during live streaming
        maintenanceTimerRef.current = window.setInterval(() => {
          const nowPerf = performance.now();
          if (
            awaitingResponseSinceRef.current !== null &&
            nowPerf - awaitingResponseSinceRef.current > 15_000
          ) {
            awaitingResponseSinceRef.current = null;
          }
          setTranscripts((prev) =>
            prev.length > MAX_TRANSCRIPTS ? prev.slice(-MAX_TRANSCRIPTS) : prev
          );
          const outCtx = outputCtxRef.current;
          if (outCtx && activeSourcesRef.current.size === 0) {
            nextStartTimeRef.current = outCtx.currentTime;
          }
          if (ws.bufferedAmount > 8_000) {
            resetPcmBatchRef.current?.();
          }
          releaseAudioScratchBuffers();
        }, 15_000);
      };

      ws.onmessage = async (event) => {
        const rawData = event.data;
        if (typeof rawData !== "string") return;

        // Ultra-fast 8-byte text pong path ("q:<ms>") — zero JSON parsing
        if (rawData.charCodeAt(0) === 113 && rawData.charCodeAt(1) === 58) {
          const sentTs = Number(rawData.slice(2));
          if (Number.isFinite(sentTs)) {
            const rtt = Math.max(0, Math.round(performance.now() - sentTs));
            pendingPingSentTsRef.current = null;
            pingMsRef.current = rtt;
            setMetrics((prev) => ({ ...prev, pingMs: rtt }));
            if (rtt > PING_RESET_THRESHOLD_MS) {
              triggerHighPingReset(rtt);
              return;
            }
            if (rtt > 800) {
              resetPcmBatchRef.current?.();
            }
          }
          return;
        }

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(rawData) as Record<string, unknown>;
        } catch {
          return;
        }

        switch (msg.type) {
          case "pong": {
            if (typeof msg.ts === "number") {
              const rtt = Math.max(0, Math.round(performance.now() - msg.ts));
              pendingPingSentTsRef.current = null;
              pingMsRef.current = rtt;
              setMetrics((prev) => ({ ...prev, pingMs: rtt }));
              if (rtt > PING_RESET_THRESHOLD_MS) {
                triggerHighPingReset(rtt);
                return;
              }
              if (rtt > 800) {
                resetPcmBatchRef.current?.();
              }
            }
            break;
          }
          case "resumption_handle": {
            if (typeof msg.handle === "string" && msg.handle.length > 0) {
              resumeHandleRef.current = msg.handle;
            }
            break;
          }
          case "connected":
          case "ready": {
            if (!isSpeakingRef.current) {
              setLiveState("listening");
            }
            // Greet ONLY once per user-initiated session — never after cache/ping reset
            if (
              msg.type === "connected" &&
              autoGreetingRef.current &&
              !hasGreetedInSessionRef.current &&
              !resumeHandleRef.current &&
              ws.readyState === WebSocket.OPEN
            ) {
              hasGreetedInSessionRef.current = true;
              awaitingResponseSinceRef.current = performance.now();
              const greetingPrompts = [
                "Поприветствуй собеседника тепло и по-человечески, как 30-летняя Лиа — зрячий проводник и напарница. Скажи одну короткую живую фразу своими словами, что ты рядом и готова подсказывать дорогу. Без шаблонов.",
                "Поздоровайся живо и тепло от лица Лии: мягко, легко, одним коротким предложением скажи, что ты на связи и держишь обзор.",
                "Приветствие Лии: тепло и по-дружески поприветствуй собеседника одной живой фразой, спроси куда направляемся или скажи, что готова идти рядом.",
                "Начало пути: поприветствуй коротко и тепло от лица 30-летней Лии, скажи что ты в наушнике и всё видишь перед вами.",
                "Живое приветствие от Лии: скажи привет собеседнику легко и с улыбкой в голосе, скажи что дорога под контролем.",
              ];
              const promptText =
                greetingPrompts[Math.floor(Math.random() * greetingPrompts.length)];
              ws.send(
                JSON.stringify({
                  type: "text",
                  text: promptText,
                })
              );
            }
            break;
          }
          case "audio": {
            if (typeof msg.data === "string") {
              scheduleAudioChunk(msg.data);
            }
            break;
          }
          case "interrupted": {
            stopPlaybackQueue();
            interimInputActiveRef.current = false;
            finalizeAssistantLine();
            setLiveState("listening");
            break;
          }
          case "interim_input_transcript": {
            if (typeof msg.text === "string" && msg.text.length > 0) {
              const finished = Boolean(msg.finished);
              interimInputActiveRef.current = !finished;
              replaceInterimUserTranscript(msg.text, finished);
              awaitingResponseSinceRef.current = performance.now();
            }
            break;
          }
          case "input_transcript": {
            if (typeof msg.text === "string" && msg.text.length > 0) {
              const finished = Boolean(msg.finished);
              if (interimInputActiveRef.current) {
                replaceInterimUserTranscript(msg.text, finished);
                if (finished) {
                  interimInputActiveRef.current = false;
                }
              } else {
                appendTranscriptDelta("user", msg.text, finished);
              }
              awaitingResponseSinceRef.current = performance.now();
            }
            break;
          }
          case "output_transcript": {
            if (typeof msg.text === "string" && msg.text.length > 0) {
              interimInputActiveRef.current = false;
              markFirstResponse();
              appendTranscriptDelta("assistant", msg.text, Boolean(msg.finished));
            }
            break;
          }
          case "turn_complete": {
            interimInputActiveRef.current = false;
            finalizeAssistantLine();
            break;
          }
          case "spatial_annotations": {
            const action = msg.action === "clear" ? "clear" : "set";
            const items = Array.isArray(msg.items)
              ? (msg.items as AiAnnotationInput[])
              : [];
            const summary = typeof msg.summary === "string" ? msg.summary : undefined;
            onSpatialAnnotationsRef.current?.({ action, summary, items });
            break;
          }
          case "tool_call": {
            const calls = Array.isArray(msg.calls)
              ? (msg.calls as LiveToolCall[])
              : [];
            if (calls.length > 0) {
              try {
                const responses = await onToolCallsRef.current(calls);
                if (wsRef.current?.readyState === WebSocket.OPEN) {
                  wsRef.current.send(
                    JSON.stringify({ type: "tool_response", responses })
                  );
                }
              } catch (err) {
                console.error("Tool call execution failed:", err);
                if (wsRef.current?.readyState === WebSocket.OPEN) {
                  wsRef.current.send(
                    JSON.stringify({
                      type: "tool_response",
                      responses: calls.map((c) => ({
                        id: c.id,
                        name: c.name,
                        response: {
                          ok: false,
                          error:
                            err instanceof Error
                              ? err.message
                              : "Ошибка выполнения команды памяти",
                        },
                      })),
                    })
                  );
                }
              }
            }
            break;
          }
          case "key_swapped_reconnect": {
            saveContextBeforeReset();
            resumeHandleRef.current = "";
            isAutoReconnectRef.current = true;
            const wsToClose = wsRef.current;
            wsRef.current = null;
            if (wsToClose && wsToClose.readyState < WebSocket.CLOSING) {
              try {
                wsToClose.close(1000, "key_swapped");
              } catch {
                // ignore
              }
            }
            cleanup();
            setLiveState("connecting");
            onErrorNoticeRef.current(
              typeof msg.message === "string" && msg.message.trim()
                ? msg.message
                : "Лимит ключа — переключаю на резервный ключ и переподключаю эфир..."
            );
            if (autoReconnectTimerRef.current !== null) {
              window.clearTimeout(autoReconnectTimerRef.current);
            }
            autoReconnectTimerRef.current = window.setTimeout(() => {
              autoReconnectTimerRef.current = null;
              void startFnRef.current?.();
            }, 350);
            break;
          }
          case "error": {
            const errMsg =
              typeof msg.message === "string"
                ? msg.message
                : "Ошибка лайв-соединения.";
            onErrorNoticeRef.current(errMsg);
            cleanup();
            setLiveState("error");
            break;
          }
          case "closed":
          case "stopped": {
            if (stateRef.current !== "error") {
              cleanup();
              setLiveState("idle");
            }
            break;
          }
          default:
            break;
        }
      };

      ws.onerror = () => {
        onErrorNoticeRef.current("Потеряно соединение с сервером лайв-ассистента.");
        cleanup();
        setLiveState("error");
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          cleanup();
          if (stateRef.current !== "error") {
            setLiveState("idle");
          }
        }
      };

      // Dedicated real-time AudioWorklet thread for mic capture (isolated from DOM/WebGL/video)
      const source = inputCtx.createMediaStreamSource(micStream);
      const silentGain = inputCtx.createGain();
      silentGain.gain.value = 0;
      sourceRef.current = source;
      silentGainRef.current = silentGain;
      source.connect(inputAnalyser);

      const sendBinaryPcm = (pcm16: Int16Array) => {
        if (isMutedRef.current) return;
        const activeWs = wsRef.current;
        if (!activeWs || activeWs.readyState !== WebSocket.OPEN) return;
        // Strict 8KB cap so uplink NEVER snowballs ahead of ping
        if (activeWs.bufferedAmount > 8_000) return;
        activeWs.send(pcm16.buffer as ArrayBuffer);
      };

      const sendSpeechEnd = () => {
        const activeWs = wsRef.current;
        if (activeWs && activeWs.readyState === WebSocket.OPEN && activeWs.bufferedAmount <= 8_000) {
          activeWs.send(JSON.stringify({ type: "audio_stream_end" }));
        }
      };

      let workletAttached = false;
      if (typeof AudioWorkletNode === "function" && inputCtx.audioWorklet) {
        try {
          const blob = new Blob([MIC_WORKLET_CODE], { type: "application/javascript" });
          const workletUrl = URL.createObjectURL(blob);
          workletUrlRef.current = workletUrl;
          await inputCtx.audioWorklet.addModule(workletUrl);
          if (wsRef.current !== ws) return;

          const workletNode = new AudioWorkletNode(inputCtx, "oko-mic-processor", {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
          });
          workletNode.port.postMessage({ type: "mute", muted: isMutedRef.current });
          workletNode.port.onmessage = (ev: MessageEvent<Int16Array | string>) => {
            if (ev.data === "speech_end") {
              sendSpeechEnd();
            } else if (ev.data instanceof Int16Array && ev.data.length > 0) {
              sendBinaryPcm(ev.data);
            }
          };
          resetPcmBatchRef.current = () => {
            workletNode.port.postMessage({ type: "reset" });
          };
          source.connect(workletNode);
          workletNode.connect(silentGain);
          silentGain.connect(inputCtx.destination);
          workletNodeRef.current = workletNode;
          workletAttached = true;
        } catch {
          if (workletUrlRef.current) {
            URL.revokeObjectURL(workletUrlRef.current);
            workletUrlRef.current = null;
          }
        }
      }

      if (!workletAttached) {
        const processor = inputCtx.createScriptProcessor(4096, 1, 1);
        processorRef.current = processor;
        source.connect(processor);
        processor.connect(silentGain);
        silentGain.connect(inputCtx.destination);

        const BATCH_SAMPLES = 2400; // ~150ms @ 16kHz
        const pcmBatch = new Float32Array(BATCH_SAMPLES * 2);
        let pcmBatchLen = 0;
        let hangoverBatches = 0;
        let wasActive = false;
        resetPcmBatchRef.current = () => {
          pcmBatchLen = 0;
          hangoverBatches = 0;
          wasActive = false;
          pcmBatch.fill(0);
        };

        processor.onaudioprocess = (e) => {
          if (isMutedRef.current) {
            pcmBatchLen = 0;
            return;
          }
          const activeWs = wsRef.current;
          if (!activeWs || activeWs.readyState !== WebSocket.OPEN) {
            pcmBatchLen = 0;
            return;
          }
          if (activeWs.bufferedAmount > 8_000) {
            pcmBatchLen = 0;
            return;
          }

          const rawSamples = e.inputBuffer.getChannelData(0);
          const written = downsampleInto(
            rawSamples,
            inputCtx.sampleRate,
            pcmBatch,
            pcmBatchLen
          );
          pcmBatchLen += written;

          if (pcmBatchLen >= BATCH_SAMPLES || pcmBatchLen >= pcmBatch.length) {
            const chunk = pcmBatch.subarray(0, pcmBatchLen);
            let sq = 0;
            for (let i = 0; i < chunk.length; i++) sq += chunk[i] * chunk[i];
            const rms = Math.sqrt(sq / Math.max(1, chunk.length));
            if (rms >= 0.008) {
              hangoverBatches = 6;
              wasActive = true;
              sendBinaryPcm(float32ToPcm16Buffer(chunk));
            } else if (hangoverBatches > 0) {
              hangoverBatches--;
              sendBinaryPcm(float32ToPcm16Buffer(chunk));
            } else if (wasActive) {
              wasActive = false;
              sendSpeechEnd();
            }
            pcmBatchLen = 0;
          }
        };
      }
    } catch (err) {
      const message =
        err instanceof Error && err.name === "NotAllowedError"
          ? "Разрешите доступ к микрофону для голосового общения."
          : "Не удалось включить голосовой поток.";
      onErrorNoticeRef.current(message);
      cleanup();
      setLiveState("error");
    }
  }, [
    appendTranscriptDelta,
    cleanup,
    finalizeAssistantLine,
    markFirstResponse,
    replaceInterimUserTranscript,
    scheduleAudioChunk,
    setLiveState,
    stopPlaybackQueue,
    triggerHighPingReset,
  ]);

  useEffect(() => {
    startFnRef.current = start;
  }, [start]);

  const sendContextUpdate = useCallback((memorySnapshot: string) => {
    if (!memorySnapshot || memorySnapshot === lastContextSnapshotRef.current) return;
    const now = Date.now();
    // Avoid invalidating Gemini Live's prefix cache more often than every 15s
    if (now - lastContextSentMsRef.current < 15_000) return;
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      lastContextSnapshotRef.current = memorySnapshot;
      lastContextSentMsRef.current = now;
      wsRef.current.send(
        JSON.stringify({ type: "context_update", memorySnapshot })
      );
    }
  }, []);

  const sendTextPrompt = useCallback((text: string): boolean => {
    const clean = text.trim();
    if (!clean || wsRef.current?.readyState !== WebSocket.OPEN) return false;
    wsRef.current.send(JSON.stringify({ type: "text", text: clean }));
    return true;
  }, []);

  const toggleMute = useCallback(() => {
    setIsMuted((prev) => {
      const next = !prev;
      if (next) {
        resetPcmBatchRef.current?.();
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: "audio_stream_end" }));
        }
      }
      return next;
    });
  }, []);

  const isSpeechBusy = useCallback(() => {
    return awaitingResponseSinceRef.current !== null || interimInputActiveRef.current;
  }, []);

  const getPingMs = useCallback(() => pingMsRef.current, []);

  // Flush stale audio buffers & resume audio contexts immediately after returning from background
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        resetPcmBatchRef.current?.();
        if (inputCtxRef.current?.state === "suspended") {
          void inputCtxRef.current.resume().catch(() => {});
        }
        if (outputCtxRef.current) {
          if (outputCtxRef.current.state === "suspended") {
            void outputCtxRef.current.resume().catch(() => {});
          }
          if (activeSourcesRef.current.size === 0) {
            nextStartTimeRef.current = outputCtxRef.current.currentTime;
          }
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (autoReconnectTimerRef.current !== null) {
        window.clearTimeout(autoReconnectTimerRef.current);
        autoReconnectTimerRef.current = null;
      }
      cleanup();
    };
  }, [cleanup]);

  return {
    state,
    isMuted,
    transcripts,
    audioLevel,
    metrics,
    waveformSamplesRef,
    start,
    stop,
    toggleMute,
    sendContextUpdate,
    sendTextPrompt,
    isSpeechBusy,
    getPingMs,
  };
}
