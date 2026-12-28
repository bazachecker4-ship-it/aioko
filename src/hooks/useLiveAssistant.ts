import { useCallback, useEffect, useRef, useState } from "react";
import {
  computeRmsLevel,
  downsampleTo16kHz,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
} from "../lib/audioUtils";
import { getTabSessionId } from "../lib/sessionIdentity";
import type { CapturedFrame } from "./useCameraStream";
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

interface UseLiveAssistantOptions {
  voiceName: VoiceName;
  autoGreeting: boolean;
  cameraFps: number;
  getMemorySnapshot: () => string;
  captureFrame: () => CapturedFrame | null;
  shouldSendFrame?: () => boolean;
  onFrameSent?: () => void;
  onToolCalls: (
    calls: LiveToolCall[]
  ) => Promise<Array<{ id?: string; name?: string; response: Record<string, unknown> }>>;
  onErrorNotice: (message: string) => void;
}

const MAX_TRANSCRIPTS = 3;

export function useLiveAssistant({
  voiceName,
  autoGreeting,
  cameraFps,
  getMemorySnapshot,
  captureFrame,
  shouldSendFrame,
  onFrameSent,
  onToolCalls,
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
  const waveformSamplesRef = useRef<Float32Array>(new Float32Array(128));

  const wsRef = useRef<WebSocket | null>(null);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const outputCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const videoTimerRef = useRef<number | null>(null);
  const pingTimerRef = useRef<number | null>(null);
  const nextStartTimeRef = useRef(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const isMutedRef = useRef(false);
  const isSpeakingRef = useRef(false);
  const lastLevelTsRef = useRef(0);
  const stateRef = useRef<LiveConnectionState>("idle");
  const greetedRef = useRef(false);

  // Latency & FPS measurement refs
  const frameTimestampsRef = useRef<number[]>([]);
  const awaitingResponseSinceRef = useRef<number | null>(null);
  const lastSpeechEnergyTsRef = useRef<number>(0);
  const lastVideoSentAtRef = useRef<number>(0);
  const lastContextSnapshotRef = useRef<string>("");

  // Latest callbacks in refs to avoid stale closures
  const captureFrameRef = useRef(captureFrame);
  const shouldSendFrameRef = useRef(shouldSendFrame);
  const onFrameSentRef = useRef(onFrameSent);
  const getMemorySnapshotRef = useRef(getMemorySnapshot);
  const onToolCallsRef = useRef(onToolCalls);
  const onErrorNoticeRef = useRef(onErrorNotice);
  const voiceNameRef = useRef(voiceName);
  const autoGreetingRef = useRef(autoGreeting);

  useEffect(() => {
    captureFrameRef.current = captureFrame;
  }, [captureFrame]);
  useEffect(() => {
    shouldSendFrameRef.current = shouldSendFrame;
  }, [shouldSendFrame]);
  useEffect(() => {
    onFrameSentRef.current = onFrameSent;
  }, [onFrameSent]);
  useEffect(() => {
    getMemorySnapshotRef.current = getMemorySnapshot;
  }, [getMemorySnapshot]);
  useEffect(() => {
    onToolCallsRef.current = onToolCalls;
  }, [onToolCalls]);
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
    (speaker: "user" | "assistant", delta: string) => {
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
            { ...last, text: trimmed, ts: now },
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
          isFinal: false,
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
      try {
        src.stop();
      } catch {
        // already stopped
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

  const sendCapturedFrame = useCallback((ws: WebSocket) => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    const frame = captureFrameRef.current();
    if (!frame) return false;

    ws.send(JSON.stringify({ type: "video", data: frame.data }));
    const now = performance.now();
    frameTimestampsRef.current = [
      ...frameTimestampsRef.current.filter((t) => now - t <= 4000),
      now,
    ];
    const spanSec =
      frameTimestampsRef.current.length > 1
        ? (now - frameTimestampsRef.current[0]) / 1000
        : 1;
    const aiFps =
      frameTimestampsRef.current.length > 1
        ? Number(
            ((frameTimestampsRef.current.length - 1) / Math.max(0.5, spanSec)).toFixed(1)
          )
        : 1.0;

    setMetrics((prev) => ({
      ...prev,
      aiFps,
      frameWidth: frame.width,
      frameHeight: frame.height,
      frameKb: frame.kb,
      encodeMs: frame.encodeMs,
    }));
    return true;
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
        waveformSamplesRef.current = float32;

        const buffer = ctx.createBuffer(1, float32.length, 24000);
        buffer.getChannelData(0).set(float32);

        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(ctx.destination);

        const now = ctx.currentTime;
        const startAt = Math.max(now + 0.01, nextStartTimeRef.current);
        src.start(startAt);
        nextStartTimeRef.current = startAt + buffer.duration;

        activeSourcesRef.current.add(src);
        isSpeakingRef.current = true;
        if (stateRef.current !== "speaking") {
          setLiveState("speaking");
        }

        const nowMs = performance.now();
        if (nowMs - lastLevelTsRef.current > 80) {
          lastLevelTsRef.current = nowMs;
          setAudioLevel(computeRmsLevel(float32));
        }

        src.onended = () => {
          activeSourcesRef.current.delete(src);
          if (activeSourcesRef.current.size === 0) {
            isSpeakingRef.current = false;
            setAudioLevel(0);
            waveformSamplesRef.current = new Float32Array(128);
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
    if (videoTimerRef.current !== null) {
      window.clearInterval(videoTimerRef.current);
      videoTimerRef.current = null;
    }
    if (pingTimerRef.current !== null) {
      window.clearInterval(pingTimerRef.current);
      pingTimerRef.current = null;
    }

    stopPlaybackQueue();
    greetedRef.current = false;
    awaitingResponseSinceRef.current = null;
    frameTimestampsRef.current = [];
    waveformSamplesRef.current = new Float32Array(128);

    if (processorRef.current) {
      processorRef.current.onaudioprocess = null;
      try {
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }
    if (sourceRef.current) {
      try {
        sourceRef.current.disconnect();
      } catch {
        // ignore
      }
      sourceRef.current = null;
    }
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

  const stop = useCallback(() => {
    cleanup();
    setLiveState("idle");
    setTranscripts([]);
  }, [cleanup, setLiveState]);

  const start = useCallback(async () => {
    if (wsRef.current) return;
    setLiveState("connecting");
    setTranscripts([]);
    greetedRef.current = false;

    try {
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      micStreamRef.current = micStream;

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;

      const inputCtx = new AudioCtx({ sampleRate: 16000 });
      const outputCtx = new AudioCtx({ sampleRate: 24000 });
      inputCtxRef.current = inputCtx;
      outputCtxRef.current = outputCtx;
      nextStartTimeRef.current = outputCtx.currentTime;

      await Promise.all([
        inputCtx.resume().catch(() => {}),
        outputCtx.resume().catch(() => {}),
      ]);

      const sessionId = getTabSessionId();
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(
        `${protocol}//${window.location.host}/live?sessionId=${encodeURIComponent(sessionId)}`
      );
      wsRef.current = ws;

      const sendPing = () => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping", ts: performance.now() }));
        }
      };

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: "start",
            sessionId,
            voiceName: voiceNameRef.current,
            memorySnapshot: getMemorySnapshotRef.current(),
          })
        );

        sendPing();
        pingTimerRef.current = window.setInterval(sendPing, 2500);

        // Send initial low-res frame immediately for instant scene context
        sendCapturedFrame(ws);
        lastVideoSentAtRef.current = performance.now();
        onFrameSentRef.current?.();

        // Live API video streaming max rate = 1 FPS; skip redundant static frames (heartbeat every 8s)
        videoTimerRef.current = window.setInterval(() => {
          const now = performance.now();
          const changed = shouldSendFrameRef.current
            ? shouldSendFrameRef.current()
            : true;
          const heartbeatDue = now - lastVideoSentAtRef.current >= 8000;
          if (!changed && !heartbeatDue) return;

          if (sendCapturedFrame(ws)) {
            lastVideoSentAtRef.current = now;
            onFrameSentRef.current?.();
          }
        }, 1000);
      };

      ws.onmessage = async (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(event.data as string) as Record<string, unknown>;
        } catch {
          return;
        }

        switch (msg.type) {
          case "pong": {
            if (typeof msg.ts === "number") {
              const rtt = Math.max(0, Math.round(performance.now() - msg.ts));
              setMetrics((prev) => ({ ...prev, pingMs: rtt }));
            }
            break;
          }
          case "connected":
          case "ready": {
            if (!isSpeakingRef.current) {
              setLiveState("listening");
            }
            // Send a short contextual greeting prompt once per session
            if (
              msg.type === "connected" &&
              autoGreetingRef.current &&
              !greetedRef.current &&
              ws.readyState === WebSocket.OPEN
            ) {
              greetedRef.current = true;
              sendCapturedFrame(ws);
              awaitingResponseSinceRef.current = performance.now();
              ws.send(
                JSON.stringify({
                  type: "text",
                  text: "Коротко поприветствуй пользователя на русском (одно живое предложение): скажи, что ты Око, на связи, видишь камеру и готов помочь.",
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
            finalizeAssistantLine();
            setLiveState("listening");
            break;
          }
          case "input_transcript": {
            if (typeof msg.text === "string" && msg.text.length > 0) {
              appendTranscriptDelta("user", msg.text);
              awaitingResponseSinceRef.current = performance.now();
            }
            break;
          }
          case "output_transcript": {
            if (typeof msg.text === "string" && msg.text.length > 0) {
              markFirstResponse();
              appendTranscriptDelta("assistant", msg.text);
            }
            break;
          }
          case "turn_complete": {
            finalizeAssistantLine();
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

      // Stream raw 16kHz PCM mic audio over WebSocket
      const source = inputCtx.createMediaStreamSource(micStream);
      const processor = inputCtx.createScriptProcessor(2048, 1, 1);
      sourceRef.current = source;
      processorRef.current = processor;

      source.connect(processor);
      processor.connect(inputCtx.destination);

      processor.onaudioprocess = (e) => {
        if (isMutedRef.current) return;
        const activeWs = wsRef.current;
        if (!activeWs || activeWs.readyState !== WebSocket.OPEN) return;

        const rawSamples = e.inputBuffer.getChannelData(0);
        const rms = computeRmsLevel(rawSamples);

        if (!isSpeakingRef.current) {
          // Copy into reusable fixed buffer (zero GC allocations during long sessions)
          if (waveformSamplesRef.current.length !== rawSamples.length) {
            waveformSamplesRef.current = new Float32Array(rawSamples.length);
          }
          waveformSamplesRef.current.set(rawSamples);
          const nowMs = performance.now();
          if (rms > 0.14) {
            lastSpeechEnergyTsRef.current = nowMs;
          } else if (
            lastSpeechEnergyTsRef.current > 0 &&
            nowMs - lastSpeechEnergyTsRef.current > 450 &&
            awaitingResponseSinceRef.current === null
          ) {
            // User finished speaking a phrase; measure latency until first AI response
            awaitingResponseSinceRef.current = lastSpeechEnergyTsRef.current;
            lastSpeechEnergyTsRef.current = 0;
          }

          if (nowMs - lastLevelTsRef.current > 80) {
            lastLevelTsRef.current = nowMs;
            setAudioLevel(rms);
          }
        }

        const pcm16k = downsampleTo16kHz(rawSamples, inputCtx.sampleRate);
        const base64 = float32ToPcm16Base64(pcm16k);
        activeWs.send(JSON.stringify({ type: "audio", data: base64 }));
      };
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
    scheduleAudioChunk,
    sendCapturedFrame,
    setLiveState,
    stopPlaybackQueue,
  ]);

  const sendContextUpdate = useCallback((memorySnapshot: string) => {
    if (memorySnapshot === lastContextSnapshotRef.current) return;
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      lastContextSnapshotRef.current = memorySnapshot;
      wsRef.current.send(
        JSON.stringify({ type: "context_update", memorySnapshot })
      );
    }
  }, []);

  const sendDirectVideoFrame = useCallback((base64Jpeg: string) => {
    if (!base64Jpeg) return;
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "video", data: base64Jpeg }));
    }
  }, []);

  const sendTextPrompt = useCallback((text: string): boolean => {
    const clean = text.trim();
    if (!clean || wsRef.current?.readyState !== WebSocket.OPEN) return false;
    wsRef.current.send(JSON.stringify({ type: "text", text: clean }));
    return true;
  }, []);

  const toggleMute = useCallback(() => {
    setIsMuted((prev) => !prev);
  }, []);

  useEffect(() => {
    return () => {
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
    sendDirectVideoFrame,
    sendTextPrompt,
  };
}
