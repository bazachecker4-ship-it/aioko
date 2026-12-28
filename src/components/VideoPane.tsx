import { type MutableRefObject, useEffect, useRef, useState } from "react";
import type { FastObjectTracker } from "../lib/fastObjectTracker";

interface VideoPaneProps {
  stream: MediaStream | null;
  facingMode: "environment" | "user";
  offsetX?: number;
  zoom?: number;
  distortion?: number;
  /** Stereo eye sign (+1 left, -1 right, 0 mono) for dual-camera depth parallax */
  eyeSign?: -1 | 0 | 1;
  /** Stereo depth intensity multiplier (from optics settings) */
  stereoDepth?: number;
  /** Shared real-time tracker for live object/face depth-map parallax relief */
  trackerRef?: MutableRefObject<FastObjectTracker | null>;
}

const VERT_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAG_SRC = `
precision mediump float;
uniform sampler2D u_tex;
uniform float u_distortion;
uniform float u_zoom;
uniform float u_offsetNormX;
uniform float u_mirror;
uniform vec2 u_coverScale;
uniform float u_eyeSign;
uniform float u_stereoDepth;
uniform float u_paneW;
uniform vec4 u_depthZones[8];
varying vec2 v_uv;

vec2 screenToUnzoom(vec2 p, float k) {
  float r2 = dot(p, p);
  vec2 warped = p * (1.0 + k * r2);
  vec2 wUv = warped * 0.5 + 0.5;
  return (wUv - 0.5 - vec2(u_offsetNormX, 0.0)) / max(0.01, u_zoom) + 0.5;
}

vec2 unzoomToVidUv(vec2 unzoom) {
  vec2 vidUv = (unzoom - 0.5) * u_coverScale + 0.5;
  if (u_mirror > 0.5) {
    vidUv.x = 1.0 - vidUv.x;
  }
  return vidUv;
}

float computeDepthParallax(vec2 unzoom) {
  if (abs(u_eyeSign) < 0.5 || u_stereoDepth < 0.01) return 0.0;

  // Spatial room depth model: walls sit slightly behind zero-parallax plane,
  // while floor/desk foreground (bottom) and ceiling (top) curve toward viewer
  float floorLift = smoothstep(0.54, 0.98, unzoom.y) * 0.44;
  float ceilLift = (1.0 - smoothstep(0.02, 0.28, unzoom.y)) * 0.20;
  float sideWallCurve = smoothstep(0.18, 0.54, abs(unzoom.x - 0.5)) * 0.14;
  float sceneDepth = 0.22 + floorLift + ceilLift + sideWallCurve;

  // Live tracked foreground objects & faces create smooth 3D relief mounds
  float maxZoneW = 0.0;
  float zoneDepthSum = 0.0;
  float zoneWeightSum = 0.0;
  for (int i = 0; i < 8; i++) {
    vec4 z = u_depthZones[i];
    if (z.z > 0.005) {
      vec2 d = (unzoom - z.xy) / vec2(z.z, z.z * 1.18);
      float w = exp(-dot(d, d) * 1.65);
      zoneDepthSum += z.w * w;
      zoneWeightSum += w;
      maxZoneW = max(maxZoneW, w);
    }
  }
  if (zoneWeightSum > 0.001) {
    float objDepth = zoneDepthSum / zoneWeightSum;
    sceneDepth = mix(
      sceneDepth,
      max(sceneDepth, objDepth),
      clamp(maxZoneW * 0.92, 0.0, 0.92)
    );
  }

  // Pixel-locked crossed disparity + subtle dual-camera angular toe-in keystone
  float pxScale = 16.0 / max(220.0, u_paneW);
  float depthDisp = (sceneDepth - 0.35) * u_stereoDepth * pxScale;
  float nx = unzoom.x - 0.5;
  float toeIn = (nx * nx * 0.009 - 0.0022) * u_stereoDepth;
  return clamp(u_eyeSign * (depthDisp + toeIn), -0.032, 0.032);
}

void main() {
  vec2 p = v_uv * 2.0 - 1.0;
  float r2 = dot(p, p);
  float k = u_distortion * 0.42;
  float ca = u_distortion * 0.012;

  vec2 unzoomG = screenToUnzoom(p, k);
  vec2 baseVidG = unzoomToVidUv(unzoomG);
  if (baseVidG.x < 0.0 || baseVidG.x > 1.0 || baseVidG.y < 0.0 || baseVidG.y > 1.0) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  float parallax = computeDepthParallax(unzoomG);
  vec2 parallaxVec = vec2(parallax, 0.0);

  vec2 uvG = clamp(unzoomToVidUv(unzoomG - parallaxVec), 0.001, 0.999);
  vec2 uvR = clamp(unzoomToVidUv(screenToUnzoom(p, k + ca) - parallaxVec), 0.001, 0.999);
  vec2 uvB = clamp(unzoomToVidUv(screenToUnzoom(p, k - ca) - parallaxVec), 0.001, 0.999);

  float r = texture2D(u_tex, uvR).r;
  float g = texture2D(u_tex, uvG).g;
  float b = texture2D(u_tex, uvB).b;

  float vigStrength = clamp(u_distortion * 4.0, 0.0, 1.0);
  float vig = mix(1.0, 1.0 - smoothstep(0.95, 1.68, r2) * 0.65, vigStrength);
  gl_FragColor = vec4(vec3(r, g, b) * vig, 1.0);
}
`;

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function VideoPane({
  stream,
  facingMode,
  offsetX = 0,
  zoom = 1,
  distortion = 0,
  eyeSign = 0,
  stereoDepth = 1,
  trackerRef,
}: VideoPaneProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [glFailed, setGlFailed] = useState(false);

  const paramsRef = useRef({
    facingMode,
    offsetX,
    zoom,
    distortion,
    eyeSign,
    stereoDepth,
    trackerRef,
  });
  paramsRef.current = {
    facingMode,
    offsetX,
    zoom,
    distortion,
    eyeSign,
    stereoDepth,
    trackerRef,
  };

  const useWebGl =
    (distortion > 0.005 || (eyeSign !== 0 && stereoDepth > 0.01)) && !glFailed;

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }
    if (stream) {
      void el.play().catch(() => {
        // autoplay handled cleanly after interaction
      });
    }
  }, [stream]);

  useEffect(() => {
    if (!useWebGl) return;
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;

    let gl: WebGLRenderingContext | null = null;
    let program: WebGLProgram | null = null;
    let tex: WebGLTexture | null = null;
    let buf: WebGLBuffer | null = null;
    let rafId = 0;
    let contextLost = false;

    let uTex: WebGLUniformLocation | null = null;
    let uDist: WebGLUniformLocation | null = null;
    let uZoom: WebGLUniformLocation | null = null;
    let uOffX: WebGLUniformLocation | null = null;
    let uMirror: WebGLUniformLocation | null = null;
    let uCover: WebGLUniformLocation | null = null;
    let uEyeSign: WebGLUniformLocation | null = null;
    let uStereoDepth: WebGLUniformLocation | null = null;
    let uPaneW: WebGLUniformLocation | null = null;
    let uDepthZones: WebGLUniformLocation | null = null;

    // Pre-allocated uniform buffer (zero per-frame allocations)
    const depthBuf = new Float32Array(32);

    const initGl = (): boolean => {
      gl = canvas.getContext("webgl", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: "high-performance",
      });
      if (!gl) {
        setGlFailed(true);
        return false;
      }

      const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
      if (!vs || !fs) {
        setGlFailed(true);
        return false;
      }
      program = gl.createProgram();
      if (!program) {
        setGlFailed(true);
        return false;
      }
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        setGlFailed(true);
        return false;
      }

      buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
        gl.STATIC_DRAW
      );
      const aPos = gl.getAttribLocation(program, "a_pos");
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

      tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

      uTex = gl.getUniformLocation(program, "u_tex");
      uDist = gl.getUniformLocation(program, "u_distortion");
      uZoom = gl.getUniformLocation(program, "u_zoom");
      uOffX = gl.getUniformLocation(program, "u_offsetNormX");
      uMirror = gl.getUniformLocation(program, "u_mirror");
      uCover = gl.getUniformLocation(program, "u_coverScale");
      uEyeSign = gl.getUniformLocation(program, "u_eyeSign");
      uStereoDepth = gl.getUniformLocation(program, "u_stereoDepth");
      uPaneW = gl.getUniformLocation(program, "u_paneW");
      uDepthZones = gl.getUniformLocation(program, "u_depthZones");

      gl.useProgram(program);
      gl.uniform1i(uTex, 0);
      return true;
    };

    const onContextLost = (e: Event) => {
      e.preventDefault();
      contextLost = true;
    };
    const onContextRestored = () => {
      contextLost = false;
      initGl();
    };

    canvas.addEventListener("webglcontextlost", onContextLost);
    canvas.addEventListener("webglcontextrestored", onContextRestored);

    if (!initGl()) {
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      return;
    }

    let lastVideoTime = -1;
    let lastDrawW = 0;
    let lastDrawH = 0;

    const renderFrame = () => {
      rafId = window.requestAnimationFrame(renderFrame);
      if (contextLost || !gl || !program || !tex) return;

      const cw = canvas.clientWidth;
      const ch = canvas.clientHeight;
      if (cw <= 0 || ch <= 0) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
      const targetW = Math.round(cw * dpr);
      const targetH = Math.round(ch * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        gl.viewport(0, 0, targetW, targetH);
        lastDrawW = targetW;
        lastDrawH = targetH;
      }

      if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
        if (lastDrawW !== targetW || lastDrawH !== targetH) {
          gl.clearColor(0, 0, 0, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
        return;
      }

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (video.currentTime !== lastVideoTime) {
        lastVideoTime = video.currentTime;
        try {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        } catch {
          return;
        }
      }

      const {
        facingMode: mode,
        offsetX: ox,
        zoom: z,
        distortion: dist,
        eyeSign: es,
        stereoDepth: sd,
        trackerRef: tRef,
      } = paramsRef.current;

      const vRatio = video.videoWidth / video.videoHeight;
      const cRatio = cw / ch;
      const coverX = vRatio > cRatio ? cRatio / vRatio : 1;
      const coverY = vRatio > cRatio ? 1 : vRatio / cRatio;
      const mirror = mode === "user";

      // Pack up to 8 closest live faces & tracked objects into pre-allocated u_depthZones buffer
      depthBuf.fill(0);
      const tracker = tRef?.current;
      if (tracker && es !== 0 && sd > 0.01) {
        let count = 0;
        const faceCount = tracker.getActiveFaceCount();
        const faces = tracker.getFacePool();
        for (let i = 0; i < faceCount && count < 8; i++) {
          const f = faces[i];
          const nx = mirror ? 1 - f.cx : f.cx;
          const zx = (nx - 0.5) / coverX + 0.5;
          const zy = (f.cy - 0.5) / coverY + 0.5;
          const rad = Math.min(
            0.48,
            Math.max(0.1, (Math.max(f.w / coverX, f.h / coverY) || 0.2) * 0.85)
          );
          const off = count * 4;
          depthBuf[off] = zx;
          depthBuf[off + 1] = zy;
          depthBuf[off + 2] = rad;
          depthBuf[off + 3] = f.depth;
          count++;
        }
        for (let s = 0; s < 15 && count < 8; s++) {
          const tr = tracker.getSlotSnapshot(s);
          if (!tr) continue;
          const nx = mirror ? 1 - tr.cx : tr.cx;
          const zx = (nx - 0.5) / coverX + 0.5;
          const zy = (tr.cy - 0.5) / coverY + 0.5;
          const rad = Math.min(
            0.52,
            Math.max(0.09, Math.max(tr.w / coverX, tr.h / coverY) * 0.72)
          );
          const off = count * 4;
          depthBuf[off] = zx;
          depthBuf[off + 1] = zy;
          depthBuf[off + 2] = rad;
          depthBuf[off + 3] = tr.depth;
          count++;
        }
      }

      gl.useProgram(program);
      gl.uniform1f(uDist, dist);
      gl.uniform1f(uZoom, z);
      gl.uniform1f(uOffX, ox / cw);
      gl.uniform1f(uMirror, mirror ? 1 : 0);
      gl.uniform2f(uCover, coverX, coverY);
      gl.uniform1f(uEyeSign, es);
      gl.uniform1f(uStereoDepth, sd);
      gl.uniform1f(uPaneW, cw);
      if (uDepthZones) {
        gl.uniform4fv(uDepthZones, depthBuf);
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    rafId = window.requestAnimationFrame(renderFrame);

    return () => {
      window.cancelAnimationFrame(rafId);
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      if (gl) {
        if (tex) gl.deleteTexture(tex);
        if (buf) gl.deleteBuffer(buf);
        if (program) gl.deleteProgram(program);
      }
    };
  }, [useWebGl]);

  const mirror = facingMode === "user" ? -1 : 1;

  return (
    <>
      <video
        ref={videoRef}
        muted
        playsInline
        autoPlay
        className={`absolute inset-0 w-full h-full object-cover bg-black ${
          useWebGl ? "opacity-0 pointer-events-none" : "opacity-100"
        }`}
        style={
          useWebGl
            ? undefined
            : {
                transform: `translate3d(${offsetX}px, 0, 0) scaleX(${
                  mirror * zoom
                }) scaleY(${zoom})`,
              }
        }
      />
      {useWebGl && (
        <canvas
          ref={canvasRef}
          className="absolute inset-0 w-full h-full bg-black block"
          aria-hidden="true"
        />
      )}
    </>
  );
}
