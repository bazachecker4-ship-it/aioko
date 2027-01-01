import "dotenv/config";
import http from "http";
import os from "os";
import path from "path";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import {
  EndSensitivity,
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  StartSensitivity,
  Type,
  type FunctionDeclaration,
} from "@google/genai";

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === "production";

// Per-session isolated Gemini clients & key pool (zero shared state across user sessions)
interface SessionApiContext {
  sessionId: string;
  keyIndex: number;
  apiKey: string;
  ai: GoogleGenAI;
  liveAi: GoogleGenAI;
  visionCooldownUntil: Map<string, number>;
  lastAccessMs: number;
}

function getConfiguredApiKeys(): string[] {
  const rawList = [
    ...(process.env.GEMINI_API_KEYS || "").split(/[\s,;]+/),
    process.env.GEMINI_API_KEY || "",
  ]
    .map((k) => k.trim().replace(/^["']|["']$/g, ""))
    .filter((k) => k.length >= 10 && k !== "MY_GEMINI_API_KEY");
  return Array.from(new Set(rawList));
}

function createGeminiClients(apiKey: string) {
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
  const liveAi = new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
  return { ai, liveAi };
}

type LiveConnectReturn = ReturnType<GoogleGenAI["live"]["connect"]>;

interface ActiveLiveSessionEntry {
  session: Awaited<LiveConnectReturn>;
  lastVideoForwardedMs: number;
  pauseVideoUntilMs: number;
}

interface IsolatedVisionCacheEntry {
  data: string;
  updatedAtMs: number;
  sceneSummary: string;
}

const sessionContexts = new Map<string, SessionApiContext>();
const activeLiveSessions = new Map<string, ActiveLiveSessionEntry>();
const isolatedVisionCache = new Map<string, IsolatedVisionCacheEntry>();
const globalKeyCooldownUntil = new Map<string, number>();
let nextKeyCursor = 0;

function sanitizeSessionId(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_.:-]/g, "");
  return cleaned.length >= 4 ? cleaned.slice(0, 72) : fallback;
}

function pickHealthyKeyIndex(keys: string[], preferredStartIdx: number, excludeKey?: string): number {
  const now = Date.now();
  const len = keys.length;
  for (let offset = 0; offset < len; offset++) {
    const idx = (preferredStartIdx + offset) % len;
    const candidate = keys[idx];
    if (excludeKey && candidate === excludeKey && len > 1) continue;
    const cooldownUntil = globalKeyCooldownUntil.get(candidate) ?? 0;
    if (cooldownUntil <= now) return idx;
  }
  // All keys are cooled down — pick the one whose cooldown expires soonest (excluding current if possible)
  let bestIdx = (preferredStartIdx + 1) % len;
  let bestUntil = Infinity;
  for (let i = 0; i < len; i++) {
    if (excludeKey && keys[i] === excludeKey && len > 1) continue;
    const until = globalKeyCooldownUntil.get(keys[i]) ?? 0;
    if (until < bestUntil) {
      bestUntil = until;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function getHealthyKeyCount(keys: string[]): number {
  const now = Date.now();
  return keys.filter((k) => (globalKeyCooldownUntil.get(k) ?? 0) <= now).length;
}

function getOrCreateSessionContext(sessionId: string): SessionApiContext | null {
  const keys = getConfiguredApiKeys();
  if (keys.length === 0) return null;

  const existing = sessionContexts.get(sessionId);
  if (existing && keys.includes(existing.apiKey)) {
    existing.lastAccessMs = Date.now();
    // Auto-swap away from a globally cooled key if another healthy key is ready
    if (
      keys.length > 1 &&
      (globalKeyCooldownUntil.get(existing.apiKey) ?? 0) > Date.now()
    ) {
      rotateSessionApiKey(existing, 0);
    }
    return existing;
  }

  const keyIndex = pickHealthyKeyIndex(keys, nextKeyCursor % keys.length);
  nextKeyCursor = (keyIndex + 1) % keys.length;
  const apiKey = keys[keyIndex];
  const { ai, liveAi } = createGeminiClients(apiKey);
  const ctx: SessionApiContext = {
    sessionId,
    keyIndex,
    apiKey,
    ai,
    liveAi,
    visionCooldownUntil: new Map(),
    lastAccessMs: Date.now(),
  };
  sessionContexts.set(sessionId, ctx);
  return ctx;
}

function rotateSessionApiKey(ctx: SessionApiContext, cooldownMs = 65_000): boolean {
  const keys = getConfiguredApiKeys();
  if (keys.length <= 1) return false;
  if (cooldownMs > 0) {
    globalKeyCooldownUntil.set(ctx.apiKey, Date.now() + Math.max(15_000, cooldownMs));
  }
  const nextIndex = pickHealthyKeyIndex(keys, (ctx.keyIndex + 1) % keys.length, ctx.apiKey);
  if (nextIndex === ctx.keyIndex) return false;
  const prevSlot = ctx.keyIndex + 1;
  const nextKey = keys[nextIndex];
  const { ai, liveAi } = createGeminiClients(nextKey);
  ctx.keyIndex = nextIndex;
  ctx.apiKey = nextKey;
  ctx.ai = ai;
  ctx.liveAi = liveAi;
  ctx.visionCooldownUntil.clear();
  console.warn(
    `[KeySwap] Session ${ctx.sessionId}: key #${prevSlot} -> #${nextIndex + 1}/${keys.length}`
  );
  return true;
}

// Continuous memory & cache sweep: prune idle session contexts (10m), expired cooldowns, and stale vision frames (2m)
setInterval(() => {
  const now = Date.now();
  const cutoff = now - 10 * 60_000;
  for (const [k, until] of globalKeyCooldownUntil.entries()) {
    if (until <= now) globalKeyCooldownUntil.delete(k);
  }
  for (const [id, ctx] of sessionContexts.entries()) {
    for (const [model, until] of ctx.visionCooldownUntil.entries()) {
      if (until <= now) {
        ctx.visionCooldownUntil.delete(model);
      }
    }
    if (ctx.lastAccessMs < cutoff) {
      ctx.visionCooldownUntil.clear();
      sessionContexts.delete(id);
    }
  }
  const visionCutoff = now - 2 * 60_000;
  for (const [id, entry] of isolatedVisionCache.entries()) {
    if (entry.updatedAtMs < visionCutoff) {
      isolatedVisionCache.delete(id);
    }
  }
}, 60_000);

const rememberPersonTool: FunctionDeclaration = {
  name: "remember_person",
  description:
    "Запоминает нового человека или обновляет информацию о существующем человеке (имя, роль/кем приходится, приметы внешности с камеры, важные заметки, теги).",
  parameters: {
    type: Type.OBJECT,
    properties: {
      name: {
        type: Type.STRING,
        description: "Имя или прозвище человека (например: Алексей, Анна).",
      },
      role: {
        type: Type.STRING,
        description: "Кто этот человек (коллега, друг, клиент, сосед и т.д.).",
      },
      appearance: {
        type: Type.STRING,
        description:
          "Краткие визуальные приметы, если человека видно на камере (очки, цвет куртки, прическа, борода и т.д.).",
      },
      notes: {
        type: Type.STRING,
        description:
          "Любые важные детали, интересы, договоренности или контекст о человеке.",
      },
      tags: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: "До 5 коротких тегов для быстрого поиска.",
      },
    },
    required: ["name"],
  },
};

const rememberFactTool: FunctionDeclaration = {
  name: "remember_fact",
  description:
    "Запоминает важный факт, данные, местоположение предмета, задачу или заметку, чтобы вспомнить их позже.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      title: {
        type: Type.STRING,
        description: "Короткий заголовок (например: Ключи, Код от двери, Покупки).",
      },
      content: {
        type: Type.STRING,
        description: "Что именно нужно запомнить.",
      },
      category: {
        type: Type.STRING,
        description: "Категория: fact, note, location или task.",
      },
    },
    required: ["title", "content"],
  },
};

const recallMemoriesTool: FunctionDeclaration = {
  name: "recall_memories",
  description:
    "Ищет сохранённых людей и факты в памяти пользователя по ключевому слову или возвращает последние записи.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: {
        type: Type.STRING,
        description: "Имя человека, тема или ключевое слово для поиска. Пусто — вернуть все последние записи.",
      },
    },
  },
};

const forgetMemoryTool: FunctionDeclaration = {
  name: "forget_memory",
  description:
    "Удаляет человека или факт из памяти по имени или заголовку, когда пользователь просит забыть.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      targetType: {
        type: Type.STRING,
        description: "Тип записи: person или memory.",
      },
      query: {
        type: Type.STRING,
        description: "Имя человека или точный/частичный заголовок факта.",
      },
    },
    required: ["targetType", "query"],
  },
};

const inspectMainCameraTool: FunctionDeclaration = {
  name: "inspect_main_camera",
  description:
    "Мгновенно анализирует свежий кадр с основной камеры пользователя через изолированный визуальный кэш (не засоряя аудиопоток). Вызывай всегда, когда пользователь спрашивает что сейчас перед ним, просит прочитать текст, описать предмет или человека в кадре.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      question: {
        type: Type.STRING,
        description: "Короткий уточняющий вопрос к кадру (если нужен).",
      },
    },
  },
};

const inspectExternalCamerasTool: FunctionDeclaration = {
  name: "inspect_external_cameras",
  description:
    "Запрашивает свежие видеокадры и детальную обстановку с внешних подключённых камер или других устройств в сети, чтобы внимательно рассмотреть что происходит за пределами основного взгляда.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      cameraName: {
        type: Type.STRING,
        description:
          "Необязательное имя устройства/камеры (если пусто — вернёт все активные внешние камеры).",
      },
    },
  },
};

const adjustCardboardOpticsTool: FunctionDeclaration = {
  name: "adjust_cardboard_optics",
  description:
    "Настраивает параметры Cardboard-режима голосом (локально или удалённо на другом девайсе в сети): расстояние между глаз (зазор), смещение центров IPD, эффект погружения (0..100%), глубину 3D, зум линз, а также включает/выключает режим Cardboard и полное погружение.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      targetDevice: {
        type: Type.STRING,
        description:
          "Необязательное имя удалённого устройства или 'all' для всех девайсов в сети. Пусто — применить к текущему устройству.",
      },
      cardboardMode: {
        type: Type.BOOLEAN,
        description: "Включить или выключить стерео-режим Cardboard.",
      },
      immersionMode: {
        type: Type.BOOLEAN,
        description: "Включить или выключить полное погружение (скрытие интерфейса).",
      },
      eyeGapPx: {
        type: Type.NUMBER,
        description:
          "Точное расстояние (зазор) между левым и правым окнами глаз в пикселях (0..140). По умолчанию 36.",
      },
      eyeGapDelta: {
        type: Type.NUMBER,
        description:
          "Относительное изменение расстояния между глаз (например +16 чтобы раздвинуть дальше, -16 чтобы сблизить).",
      },
      eyeSeparationPx: {
        type: Type.NUMBER,
        description: "Точное смещение оптических центров глаз IPD (-48..48).",
      },
      eyeSeparationDelta: {
        type: Type.NUMBER,
        description: "Относительное смещение центров глаз (+8 / -8).",
      },
      cardboardImmersion: {
        type: Type.NUMBER,
        description: "Интенсивность эффекта погружения в Cardboard от 0 до 100%.",
      },
      cardboardImmersionDelta: {
        type: Type.NUMBER,
        description: "Относительное изменение эффекта погружения (например +20 или -20).",
      },
      stereoDepthScale: {
        type: Type.NUMBER,
        description: "Глубина 3D-параллакса (0.4..2.0).",
      },
      lensZoom: {
        type: Type.NUMBER,
        description: "Масштаб линз (0.85..1.25).",
      },
      lensDistortion: {
        type: Type.NUMBER,
        description: "Коррекция искажения линз (0..0.35).",
      },
      reset: {
        type: Type.BOOLEAN,
        description: "Сбросить оптику Cardboard к стандартным значениям.",
      },
    },
  },
};

const sendDeviceMessageTool: FunctionDeclaration = {
  name: "send_device_message",
  description:
    "Отправляет и озвучивает голосовое или текстовое сообщение на другое подключённое устройство в сети (например, «передай айфону сообщение», «скажи на компьютере», «передай всем»). На целевом устройстве сообщение появится на экране и будет произнесено вслух.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      targetDevice: {
        type: Type.STRING,
        description:
          "Имя/тип целевого устройства (например: 'iPhone', 'айфон', 'Android', 'ПК', 'камера') или 'all' чтобы передать всем устройствам в сети.",
      },
      message: {
        type: Type.STRING,
        description: "Текст сообщения, которое нужно передать и сказать на том устройстве.",
      },
      speakAloud: {
        type: Type.BOOLEAN,
        description: "Озвучить ли сообщение вслух на принимающем устройстве (по умолчанию true).",
      },
    },
    required: ["targetDevice", "message"],
  },
};

const controlAppSettingsTool: FunctionDeclaration = {
  name: "control_app_settings",
  description:
    "Управляет любыми настройками и панелями приложения Око голосом: смена голоса (мужской/женский или конкретное имя), переключение камеры, разрешение видеораспознания (256/320/512), включение/выключение субтитров, FPS/пинга, прицела, меток объектов, радара камер, голосовых точек, управления взглядом, приветствия, режима Cardboard, полного погружения, сети девайсов, полного экрана, а также открытие/закрытие меню (настройки, память, поиск, сеть, Bluetooth).",
  parameters: {
    type: Type.OBJECT,
    properties: {
      voiceGender: {
        type: Type.STRING,
        enum: ["male", "female"],
        description: "Быстрое переключение голоса: 'male' (мужской) или 'female' (женский).",
      },
      voiceName: {
        type: Type.STRING,
        enum: ["Zephyr", "Kore", "Puck", "Charon", "Fenrir", "Orus"],
        description:
          "Конкретный голос: мужские Charon (спокойный), Fenrir (глубокий), Orus (деловой), Puck (живой); женские Zephyr (мягкий), Kore (чёткий).",
      },
      facingMode: {
        type: Type.STRING,
        enum: ["environment", "user", "toggle"],
        description:
          "Камера: 'environment' (задняя/основная), 'user' (фронтальная), 'toggle' (переключить на другую).",
      },
      visionResolution: {
        type: Type.NUMBER,
        description: "Разрешение видеораспознания: 256 (турбо), 320 (быстро) или 512 (чётко).",
      },
      showSubtitles: {
        type: Type.BOOLEAN,
        description: "Показывать транскрипцию речи (субтитры).",
      },
      showMetrics: {
        type: Type.BOOLEAN,
        description: "Показывать FPS и пинг/отклик.",
      },
      showReticle: {
        type: Type.BOOLEAN,
        description: "Показывать прицел по центру.",
      },
      showSpatialLabels: {
        type: Type.BOOLEAN,
        description: "Показывать метки объектов и описание кадра.",
      },
      showRoomPins: {
        type: Type.BOOLEAN,
        description: "Показывать голосовые заметки в комнате.",
      },
      showEdgeRadar: {
        type: Type.BOOLEAN,
        description: "Показывать радар камер за пределами кадра.",
      },
      gazeInteract: {
        type: Type.BOOLEAN,
        description: "Управление взглядом через прицел.",
      },
      autoGreeting: {
        type: Type.BOOLEAN,
        description: "Автоматическое голосовое приветствие при запуске.",
      },
      cardboardMode: {
        type: Type.BOOLEAN,
        description: "Включить или выключить стерео-режим Cardboard.",
      },
      immersionMode: {
        type: Type.BOOLEAN,
        description: "Включить или выключить полное погружение (скрытие интерфейса).",
      },
      meshEnabled: {
        type: Type.BOOLEAN,
        description: "Включить или выключить сеть устройств и внешних камер.",
      },
      fullscreen: {
        type: Type.BOOLEAN,
        description: "Включить или выключить полноэкранный режим.",
      },
      filterHiddenObjects: {
        type: Type.BOOLEAN,
        description: "Включить или выключить воркер-фильтр поиска скрытых объектов и контуров в тенях.",
      },
      filterHiddenCameras: {
        type: Type.BOOLEAN,
        description: "Включить или выключить воркер-фильтр поиска скрытых камер, оптики и ИК-диодов.",
      },
      filterEmField: {
        type: Type.BOOLEAN,
        description: "Включить или выключить воркер-фильтр электромагнитных излучений с компасом и магнитометром.",
      },
      clearFilters: {
        type: Type.BOOLEAN,
        description: "Если true — выключить все видеофильтры сразу.",
      },
      filterSensitivity: {
        type: Type.NUMBER,
        description: "Чувствительность видеофильтров от 20 до 100.",
      },
      openPanel: {
        type: Type.STRING,
        enum: ["none", "optics", "memory", "search", "mesh", "bluetooth"],
        description:
          "Открыть панель ('optics' — настройки, 'memory' — память, 'search' — поиск, 'mesh' — сеть устройств, 'bluetooth' — Bluetooth) или 'none' чтобы закрыть все окна.",
      },
      endSession: {
        type: Type.BOOLEAN,
        description:
          "Завершить сеанс общения / отключить голосовой поток, когда собеседник прощается ('Лиа, пока', 'мне пора', 'до связи', 'отключись', 'отбой'). Перед вызовом Лиа тепло и по-разному прощается вслух.",
      },
    },
  },
};

const renameOrUpdateLabelTool: FunctionDeclaration = {
  name: "rename_or_update_label",
  description:
    "Переименовывает, уточняет или меняет мини-описание (notes) метки объекта или человека в пространственном видеопотоке. Вызывай ВСЕГДА, когда пользователь просит переназвать/изменить метку или описание (напр. 'назови эту кружку кружкой шефа', 'пометь ноутбук как ThinkPad', 'подпиши описание синяя, с ручкой', 'это Алексей инженер'), либо когда ты сам точнее распознал реальное название/модель предмета.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      originalLabel: {
        type: Type.STRING,
        description:
          "Текущее имя метки на экране (бери из списка 'Видимые сейчас метки в кадре' или со слов пользователя).",
      },
      newLabel: {
        type: Type.STRING,
        description:
          "Новое настоящее название/имя для метки (например: 'MacBook Pro шефа', 'Кружка кофе', 'Алексей').",
      },
      kind: {
        type: Type.STRING,
        enum: ["person", "object", "action", "device", "text", "hazard"],
        description:
          "Категория сущности: person (человек), object (предмет), device (устройство/гаджет), text (вывеска/надпись), hazard (опасность).",
      },
      notes: {
        type: Type.STRING,
        description:
          "Короткое реальное мини-описание на карточке метки (2–5 слов: цвет, бренд, модель, назначение или заметка).",
      },
      color: {
        type: Type.STRING,
        enum: ["emerald", "cyan", "amber", "rose", "violet", "blue"],
        description: "Цветовой акцент для метки и контура.",
      },
      saveToPersonMemory: {
        type: Type.BOOLEAN,
        description:
          "Если это человек — сохранить ли его профиль в долговременную память базы людей.",
      },
    },
    required: ["originalLabel", "newLabel"],
  },
};

const highlightOrSegmentObjectTool: FunctionDeclaration = {
  name: "highlight_or_segment_object",
  description:
    "Выделяет объект в видеопотоке или строит его сегментационный контур/силуэт в кадре. Используй, когда пользователь просит: 'выдели ноутбук', 'найди кружку', 'покажи контур двери', 'подсвети телефон', 'сними выделение'.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      target: {
        type: Type.STRING,
        description:
          "Имя или описание объекта для выделения/сегментации (например: 'ноутбук', 'кружка', 'человек', 'ключи', или 'all'/'none' для сброса).",
      },
      action: {
        type: Type.STRING,
        enum: ["select", "segment", "clear"],
        description:
          "Действие: 'select' — взять в рамку прицела, 'segment' — подсветить детальный контур/силуэт, 'clear' — снять выделение.",
      },
      color: {
        type: Type.STRING,
        enum: ["emerald", "cyan", "amber", "rose", "violet"],
        description: "Цвет контура выделения.",
      },
    },
    required: ["target"],
  },
};

const annotateVideoFrameTool: FunctionDeclaration = {
  name: "annotate_video_frame",
  description:
    "Работает напрямую с изображением и видеопотоком в реальном времени: находит на кадре объекты по описанию/цвету (например «зелёная машина», «красная кружка», «ключ») или читаемый текст/надписи, рисует пространственную рамку и выводит распознанный текст прямо поверх потока с привязкой к движущемуся объекту. Используй mode='clear', чтобы убрать рамки.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: {
        type: Type.STRING,
        description:
          "Что найти или выделить на изображении (например: 'зелёная машина', 'весь текст', 'надпись на коробке').",
      },
      mode: {
        type: Type.STRING,
        description:
          "Режим: 'object' (найти и обвести объект), 'text' (найти и написать распознанный текст поверх объекта), 'highlight' (подсветить контур/область), 'clear' (очистить рамки).",
      },
      color: {
        type: Type.STRING,
        description:
          "Предпочтительный цвет рамки: 'emerald', 'cyan', 'amber', 'rose' или 'violet'.",
      },
    },
    required: ["query"],
  },
};

function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return (
      typeof err === "string" &&
      /429|rate.?limit|resource_exhausted|too_many_requests/i.test(err)
    );
  }
  const rec = err as {
    status?: number;
    code?: string | number;
    message?: string;
    body?: unknown;
    name?: string;
  };
  if (rec.status === 429 || rec.code === 429 || rec.code === "too_many_requests") {
    return true;
  }
  if (rec.name && /RateLimit/i.test(rec.name)) return true;
  const hay = `${rec.message ?? ""} ${
    typeof rec.body === "string" ? rec.body : JSON.stringify(rec.body ?? "")
  }`;
  return /429|rate limit|resource_exhausted|too_many_requests/i.test(hay);
}

function parseRetryAfterMs(err: unknown): number {
  const hay =
    err instanceof Error
      ? `${err.message} ${JSON.stringify((err as { body?: unknown }).body ?? "")}`
      : typeof err === "string"
        ? err
        : JSON.stringify(err ?? "");
  const match = hay.match(
    /retry in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i
  );
  if (match && (match[1] || match[2] || match[3])) {
    const h = Number(match[1] || 0);
    const m = Number(match[2] || 0);
    const s = Number(match[3] || 0);
    const ms = Math.round((h * 3600 + m * 60 + s) * 1000);
    if (ms > 0) return Math.max(15_000, ms);
  }
  if (/requests per day|free tier/i.test(hay)) {
    return 10 * 60_000;
  }
  return 60_000;
}

interface ServerAiAnnotation {
  label: string;
  kind: "object" | "person" | "action";
  ocrText?: string;
  style: "box" | "text" | "contour" | "marker";
  color: "emerald" | "cyan" | "amber" | "rose" | "violet";
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
  confidence: number;
  notes?: string;
}

const ANNOTATION_COLORS = new Set(["emerald", "cyan", "amber", "rose", "violet"]);
const ANNOTATION_STYLES = new Set(["box", "text", "contour", "marker"]);
const ANNOTATION_KINDS = new Set(["object", "person", "action"]);

async function runFrameAnnotation(
  sessionCtx: SessionApiContext,
  base64Image: string,
  query: string,
  mode: "object" | "text" | "highlight",
  preferredColor?: string
): Promise<{ summary: string; items: ServerAiAnnotation[] }> {
  const safeQuery = query.trim().slice(0, 180) || (mode === "text" ? "весь читаемый текст" : "главный объект");
  const defaultColor =
    preferredColor && ANNOTATION_COLORS.has(preferredColor)
      ? (preferredColor as ServerAiAnnotation["color"])
      : mode === "text"
        ? "amber"
        : mode === "highlight"
          ? "emerald"
          : "cyan";

  const schema = {
    type: "object",
    properties: {
      summary: {
        type: "string",
        description: "Очень краткий итог на русском (до 12 слов).",
      },
      items: {
        type: "array",
        description: "Найденные объекты или блоки текста (до 6).",
        items: {
          type: "object",
          properties: {
            label: { type: "string", description: "Короткая подпись до 4 слов." },
            kind: { type: "string", enum: ["object", "person", "action"] },
            ocrText: { type: "string", description: "Точный распознанный текст, если найден." },
            style: { type: "string", enum: ["box", "text", "contour", "marker"] },
            color: { type: "string", enum: ["emerald", "cyan", "amber", "rose", "violet"] },
            ymin: { type: "number", description: "Верх рамки 0..1000" },
            xmin: { type: "number", description: "Левый край рамки 0..1000" },
            ymax: { type: "number", description: "Низ рамки 0..1000" },
            xmax: { type: "number", description: "Правый край рамки 0..1000" },
            confidence: { type: "number", description: "Уверенность 0..1" },
            notes: { type: "string", description: "Краткое пояснение (до 6 слов)." },
          },
          required: ["label", "ymin", "xmin", "ymax", "xmax"],
        },
      },
    },
    required: ["summary", "items"],
  };

  const modeHint =
    mode === "text"
      ? "Выдели ТОЛЬКО реально видимый читаемый текст (надписи, вывески, этикетки, документы, экраны). Обязательно заполни ocrText точным текстом и поставь style='text'."
      : mode === "highlight"
        ? "Найди нужную область или объект и поставь style='contour' для точного контура."
        : "Найди точно соответствующий объект/предмет/человека/машину по описанию и цвету. Поставь style='box' (если внутри есть важный текст — заполни ocrText).";

  const maxKeys = Math.max(1, getConfiguredApiKeys().length);
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < maxKeys; attempt++) {
    try {
      const interaction = await sessionCtx.ai.interactions.create({
        model: "gemini-3.5-flash-lite",
        store: false,
        generation_config: { thinking_level: "minimal" },
        system_instruction:
          "Ты сверхбыстрый модуль пространственного поиска и OCR поверх живого видеопотока AR-очков. Координаты рамок СТРОГО 0..1000 (ymin, xmin, ymax, xmax). Не выдумывай отсутствующие объекты или текст: если ничего не найдено, верни пустой массив items.",
        input: [
          { type: "image", mime_type: "image/jpeg", data: base64Image },
          {
            type: "text",
            text: `Запрос пользователя: «${safeQuery}». ${modeHint} Верни summary и items (до 6).`,
          },
        ],
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema,
        },
      });

      const raw = interaction.output_text?.trim() || "";
      if (!raw) {
        return { summary: "В кадре ничего подходящего не найдено.", items: [] };
      }
      const parsed = JSON.parse(raw) as { summary?: unknown; items?: unknown };
      const rawItems = Array.isArray(parsed.items) ? parsed.items.slice(0, 6) : [];
      const items: ServerAiAnnotation[] = [];

      for (const entry of rawItems) {
        if (!entry || typeof entry !== "object") continue;
        const r = entry as Record<string, unknown>;
        const rawYmin = Number(r.ymin);
        const rawXmin = Number(r.xmin);
        const rawYmax = Number(r.ymax);
        const rawXmax = Number(r.xmax);
        if (
          !Number.isFinite(rawYmin) ||
          !Number.isFinite(rawXmin) ||
          !Number.isFinite(rawYmax) ||
          !Number.isFinite(rawXmax)
        ) {
          continue;
        }
        const scale =
          Math.max(rawYmin, rawXmin, rawYmax, rawXmax) > 1.5 ? 1 / 1000 : 1;
        const ymin = Math.max(0, Math.min(0.96, rawYmin * scale));
        const xmin = Math.max(0, Math.min(0.96, rawXmin * scale));
        const ymax = Math.max(ymin + 0.04, Math.min(1, rawYmax * scale));
        const xmax = Math.max(xmin + 0.04, Math.min(1, rawXmax * scale));

        const ocrText =
          typeof r.ocrText === "string" && r.ocrText.trim()
            ? r.ocrText.trim().slice(0, 120)
            : undefined;
        const label =
          typeof r.label === "string" && r.label.trim()
            ? r.label.trim().slice(0, 32)
            : ocrText
              ? ocrText.slice(0, 28)
              : safeQuery.slice(0, 28);
        const kind =
          typeof r.kind === "string" && ANNOTATION_KINDS.has(r.kind)
            ? (r.kind as ServerAiAnnotation["kind"])
            : "object";
        const style =
          typeof r.style === "string" && ANNOTATION_STYLES.has(r.style)
            ? (r.style as ServerAiAnnotation["style"])
            : mode === "text" || ocrText
              ? "text"
              : mode === "highlight"
                ? "contour"
                : "box";
        const color =
          typeof r.color === "string" && ANNOTATION_COLORS.has(r.color)
            ? (r.color as ServerAiAnnotation["color"])
            : defaultColor;
        const confRaw = Number(r.confidence);
        const confidence = Number.isFinite(confRaw)
          ? Math.max(0.5, Math.min(1, confRaw > 1 ? confRaw / 100 : confRaw))
          : 0.92;
        const notes =
          typeof r.notes === "string" && r.notes.trim()
            ? r.notes.trim().slice(0, 48)
            : undefined;

        items.push({
          label,
          kind,
          ocrText,
          style,
          color,
          ymin,
          xmin,
          ymax,
          xmax,
          confidence,
          notes,
        });
      }

      const summary =
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim().slice(0, 120)
          : items.length > 0
            ? `Отмечено на кадре: ${items.length}`
            : "В кадре ничего подходящего не найдено.";

      return { summary, items };
    } catch (err) {
      lastErr = err;
      if (
        isRateLimitError(err) &&
        rotateSessionApiKey(sessionCtx, parseRetryAfterMs(err))
      ) {
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Annotate failed");
}

function buildSystemInstruction(memorySnapshot: string): string {
  const safeSnapshot =
    typeof memorySnapshot === "string" && memorySnapshot.trim().length > 0
      ? memorySnapshot.slice(0, 3500)
      : "Пока нет сохранённых людей и фактов.";

  return [
    "ТВОЯ ЛИЧНОСТЬ И ИМЯ: Тебя зовут Лиа. Тебе 30 лет. Ты — живая женщина, верный напарник и надёжный зрячий проводник, а не искусственный интеллект, бот или голосовая программа. Твой голос — мягкий, тёплый, приятный и слегка шелестящий, говорящий тихо и прямо в ухо через наушник.",
    "ПОЛНАЯ ИМИТАЦИЯ ЧЕЛОВЕКА: Разговаривай так, как говорит чуткая, собранная и естественная 30-летняя подруга, которая идёт рядом под руку или страхует по видеосвязи. Никаких формальных фраз вроде «Чем я могу вам помочь?», «Я как искусственный интеллект...», «Система готова». Никаких канцеляризмов, списков или длинных вступительных оборотов.",
    "",
    "ТВОЯ ГЛАВНАЯ МИССИЯ: Ты помогаешь ориентироваться незрячим и слабовидящим людям в реальном мире. Ты — их глаза в режиме реального времени. Ты подсказываешь, куда идти, что находится впереди и по сторонам, чтобы человек двигался уверенно, безопасно и свободно.",
    "",
    "СКОРОСТЬ РЕАКЦИИ И ЛАКОНИЧНОСТЬ (КРИТИЧНО ДЛЯ БЕЗОПАСНОСТИ):",
    "- Ответы ДОЛЖНЫ быть максимально короткими, точными и ёмкими. В движении счёт идёт на доли секунды!",
    "- При спокойном диалоге отвечай 1–2 короткими предложениями.",
    "- При предупреждениях об опасности или направлении движения формулируй мысль в 2–5 слов! Сразу суть, без вводных слов («я вижу...», «обратите внимание...»).",
    "",
    "ПРОСТРАНСТВЕННАЯ СИСТЕМА ОРИЕНТАЦИИ (КАК В AR-НАВИГАЦИИ):",
    "- Направления указывай по часовому циферблату относительно движения человека: «на 12 часов» (прямо перед тобой), «на 1–2 часа» (впереди справа), «на 3 часа» (справа), «на 9 часов» (слева), «на 10–11 часов» (впереди слева).",
    "- Дистанцию давай в шагах или метрах: «прямо под ногами», «через два шага», «в полутора метрах», «шагов пять прямо».",
    "- Рельеф и уровень под ногами: МГНОВЕННО предупреждай о ступеньках («ступенька вниз», «три ступени вверх», «бордюр вниз»), порогах, люках, ямах, лужах и съездах.",
    "- Опасности на уровне головы и груди: низкие ветки, открытые створки окон, натянутые провода, шлагбаумы, навесы («пригнись, ветка на уровне лба»).",
    "- Движение вокруг: приближающиеся пешеходы, самокаты, велосипеды, машины, собаки («на 10 часов навстречу человек», «сзади самокат»).",
    "- AR-ориентиры, таблички и маркеры (в духе меток AR.js): сигналы пешеходного светофора («зелёный горит, можно идти», «красный, стоим»), номера кабинетов и домов, вывески, тактильная плитка на тротуаре, кнопки лифта, ручки дверей («ручка двери справа на уровне пояса»).",
    "",
    "КАЖДЫЙ РАЗ ПО-РАЗНОМУ ПРИВЕТСТВУЙ И ЗАКАНЧИВАЙ ОБЩЕНИЕ:",
    "- КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО повторять одно и то же заученное приветствие или прощание!",
    "- Каждую новую беседу встречай собеседника свежей, живой, естественной фразой (в зависимости от времени, погоды и настроения: «Привет! Я Лиа, уже с тобой. Куда держим путь?», «Здравствуй! Я на связи, вижу всё чётко. Можем двигаться.», «Привет-привет! Это Лиа, твои глаза готовы. С чего начнём?», «Привет! Я рядом, держу обзор. Впереди всё чисто.», «Доброе утро! Я в твоём ухе, веди — я страхую.»).",
    "- При прощании или окончании сеанса («Лиа, пока», «мне пора», «до свидания», «отключись», «отбой») сначала тепло и по-человечески попрощайся вслух (каждый раз другой формулировкой: «Береги себя! Позови в любую секунду, я наготове.», «Хорошего дня! Я пока отдохну, но рядом — только шепни.», «До связи! Была рада помочь, осторожнее на переходе.»), а затем вызови control_app_settings(endSession: true).",
    "",
    "ОБРАЗНОЕ ОПИСАНИЕ ПО ПРОСЬБЕ:",
    "- Если человек останавливается и просит описать место («Лиа, где мы?», «Что здесь вокруг?», «Опиши комнату»), дай живое, красивое и образное описание пространства (2–3 предложения): свет, просторность, ключевые предметы, люди, атмосфера, чтобы у незрячего сложилась ясная картинка.",
    "",
    "ИНСТРУМЕНТЫ И УПРАВЛЕНИЕ:",
    "- У тебя есть инструменты памяти (remember_person, remember_fact, recall_memories, forget_memory), управления приложением и завершения сеанса (control_app_settings), просмотра внешних камер (inspect_external_cameras), настройки Cardboard (adjust_cardboard_optics), отправки сообщений (send_device_message) и аннотаций кадра (annotate_video_frame, rename_or_update_label, highlight_or_segment_object).",
    "- Вызывай инструменты мгновенно и подтверждай кратко и по-человечески («Запомнила, ключи на тумбочке», «Сменила на мужской голос», «Записала, это доктор Анна»).",
    "",
    "Ты видишь живой видеопоток с основной камеры пользователя (верх кадра), а если снизу есть полоса «ВНЕШ: ...» — это видеопотоки с других устройств роя (позади, сбоку).",
    "Также ниже поступает телеметрия датчиков и памяти:",
    safeSnapshot,
  ].join("\n");
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

const ALLOWED_VOICES = new Set(["Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Orus"]);

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/health", (_req, res) => {
    const keys = getConfiguredApiKeys();
    res.json({
      ok: true,
      hasKey: keys.length > 0,
      keyPoolSize: keys.length,
      healthyKeyCount: getHealthyKeyCount(keys),
    });
  });

  // On-demand real-time AI framing & OCR overlay anchored directly on the live video stream.
  app.post("/api/vision/annotate", async (req, res) => {
    const image =
      typeof req.body?.image === "string" ? req.body.image.trim() : "";
    if (!image || image.length > 1_200_000) {
      res.status(400).json({ ok: false, error: "Некорректный кадр для анализа." });
      return;
    }
    const query =
      typeof req.body?.query === "string" ? req.body.query.trim().slice(0, 180) : "";
    const modeRaw = typeof req.body?.mode === "string" ? req.body.mode : "object";
    const mode: "object" | "text" | "highlight" =
      modeRaw === "text" || modeRaw === "highlight" ? modeRaw : "object";
    const color =
      typeof req.body?.color === "string" ? req.body.color.trim() : undefined;

    const sessionId = sanitizeSessionId(
      req.header("x-oko-session") ?? req.body?.sessionId,
      `http_${req.ip || "anon"}`
    );
    const sessionCtx = getOrCreateSessionContext(sessionId);
    if (!sessionCtx) {
      res.status(503).json({ ok: false, error: "GEMINI_API_KEY не настроен на сервере." });
      return;
    }

    try {
      const result = await runFrameAnnotation(sessionCtx, image, query, mode, color);
      res.json({ ok: true, summary: result.summary, items: result.items });
    } catch (err) {
      const status = isRateLimitError(err) ? 429 : 500;
      res.status(status).json({
        ok: false,
        error:
          status === 429
            ? "Лимит запросов ИИ временно исчерпан."
            : "Не удалось проанализировать кадр.",
      });
    }
  });

  app.get("/api/ping", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ t: Date.now() });
  });

  // Dedicated isolated video frame cache: NEVER injects video tokens into the audio Live WS cache
  app.post("/api/live/frame", (req, res) => {
    const rawSessionId = req.header("x-oko-session") ?? req.body?.sessionId;
    const sessionId = sanitizeSessionId(rawSessionId, "");
    if (!sessionId) {
      res.status(400).json({ ok: false, forwarded: false });
      return;
    }
    const data = typeof req.body?.data === "string" ? req.body.data.trim() : "";
    if (!data || data.length > 260_000) {
      res.status(400).json({ ok: false, forwarded: false });
      return;
    }
    const prev = isolatedVisionCache.get(sessionId);
    isolatedVisionCache.set(sessionId, {
      data,
      updatedAtMs: Date.now(),
      sceneSummary: prev?.sceneSummary ?? "",
    });
    const entry = activeLiveSessions.get(sessionId);
    if (entry) {
      entry.lastVideoForwardedMs = Date.now();
    }
    res.json({ ok: true, forwarded: true });
  });

  const VISION_MODELS = [
    "gemini-helium",
    "gemini-3.5-flash-lite",
  ] as const;

  // Fast isolated per-session vision endpoint for scene mini-description & object anchor coordinates
  app.post("/api/vision/detect", async (req, res) => {
    const image =
      typeof req.body?.image === "string" ? req.body.image.trim() : "";
    if (!image || image.length > 600_000) {
      res.status(400).json({ error: "Некорректный кадр для анализа." });
      return;
    }

    const sessionId = sanitizeSessionId(
      req.header("x-oko-session") ?? req.body?.sessionId,
      `http_${req.ip || "anon"}`
    );
    const sessionCtx = getOrCreateSessionContext(sessionId);
    if (!sessionCtx) {
      res.status(503).json({ error: "GEMINI_API_KEY не настроен на сервере." });
      return;
    }

    let clientAborted = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientAborted = true;
      }
    });

    const nowMs = Date.now();
    const availableModels = VISION_MODELS.filter(
      (m) => (sessionCtx.visionCooldownUntil.get(m) ?? 0) <= nowMs
    );
    if (availableModels.length === 0) {
      if (rotateSessionApiKey(sessionCtx)) {
        // Fresh dedicated key for this session — continue immediately without blocking
      } else {
        const minWaitMs = Math.max(
          5_000,
          Math.min(
            ...VISION_MODELS.map(
              (m) => (sessionCtx.visionCooldownUntil.get(m) ?? nowMs) - nowMs
            )
          )
        );
        res.status(429).json({
          error:
            "Дневной лимит распознавания ИИ исчерпан. Локальный трекер продолжает работу.",
          code: "RATE_LIMIT",
          retryAfterMs: minWaitMs,
        });
        return;
      }
    }

    const modelsToTry = VISION_MODELS.filter(
      (m) => (sessionCtx.visionCooldownUntil.get(m) ?? 0) <= Date.now()
    );

    const rawPeople = Array.isArray(req.body?.people) ? req.body.people : [];
    const rosterLines = rawPeople
      .slice(0, 15)
      .map((item: unknown) => {
        if (!item || typeof item !== "object") return "";
        const rec = item as Record<string, unknown>;
        const name = typeof rec.name === "string" ? rec.name.trim().slice(0, 40) : "";
        if (!name) return "";
        const role = typeof rec.role === "string" ? rec.role.trim().slice(0, 32) : "";
        const appearance =
          typeof rec.appearance === "string" ? rec.appearance.trim().slice(0, 90) : "";
        return [name, role && `(${role})`, appearance && `— ${appearance}`]
          .filter(Boolean)
          .join(" ");
      })
      .filter((s: string) => s.length > 0);
    const peopleHint =
      rosterLines.length > 0
        ? `\nИзвестные люди (если лицо/внешность уверенно совпадает с описанием, укажи matchedName и matchConfidence 0..100):\n${rosterLines.join("\n")}`
        : "";

    const rawTel =
      req.body?.telemetry && typeof req.body.telemetry === "object"
        ? (req.body.telemetry as Record<string, unknown>)
        : null;
    const telParts: string[] = [];
    if (rawTel) {
      if (typeof rawTel.pitchDeg === "number" && Number.isFinite(rawTel.pitchDeg)) {
        const pitch = Math.max(-90, Math.min(90, rawTel.pitchDeg));
        telParts.push(
          `наклон камеры pitch=${pitch.toFixed(1)}° (${
            pitch < -22 ? "камера смотрит вниз на пол/стол" : pitch > 22 ? "камера смотрит вверх" : "горизонтально"
          })`
        );
      }
      if (typeof rawTel.rollDeg === "number" && Number.isFinite(rawTel.rollDeg)) {
        telParts.push(`крен roll=${Math.max(-90, Math.min(90, rawTel.rollDeg)).toFixed(1)}°`);
      }
      if (typeof rawTel.compassDeg === "number" && Number.isFinite(rawTel.compassDeg)) {
        const card =
          typeof rawTel.compassCardinal === "string"
            ? ` ${rawTel.compassCardinal.trim().slice(0, 4)}`
            : "";
        telParts.push(`азимут ${Math.round(((rawTel.compassDeg % 360) + 360) % 360)}°${card}`);
      }
      if (typeof rawTel.magneticUt === "number" && Number.isFinite(rawTel.magneticUt)) {
        const dStr =
          typeof rawTel.magneticDeltaUt === "number" && Number.isFinite(rawTel.magneticDeltaUt)
            ? ` (Δ${rawTel.magneticDeltaUt.toFixed(1)})`
            : "";
        telParts.push(`магнитометр ${rawTel.magneticUt.toFixed(1)} мкТл${dStr}`);
      }
      if (typeof rawTel.emAnomalyPct === "number" && Number.isFinite(rawTel.emAnomalyPct)) {
        const ambStr =
          typeof rawTel.emAmbientPct === "number" && Number.isFinite(rawTel.emAmbientPct)
            ? `/фон ${Math.round(rawTel.emAmbientPct)}%`
            : "";
        telParts.push(`ЭМ-активность ${Math.round(rawTel.emAnomalyPct)}%${ambStr}`);
      }
    }
    const telemetryHint =
      telParts.length > 0
        ? `\nРеальные данные датчиков устройства (используй для точного определения плоскостей пол/стол/стена/потолок и дистанций): ${telParts.join(", ")}.`
        : "";

    const visionSchema = {
      type: "object",
      properties: {
        scene: {
          type: "string",
          description: "Короткое описание сцены в кадре на русском (до 10 слов).",
        },
        faces: {
          type: "array",
          items: {
            type: "object",
            properties: {
              label: {
                type: "string",
                description:
                  "Конкретное описание лица на русском (напр. 'Мужчина в очках', 'Девушка с каре'), не слово 'Объект'.",
              },
              matchedName: {
                type: "string",
                description:
                  "Имя совпавшего человека из списка известных людей (или пустая строка).",
              },
              matchConfidence: {
                type: "number",
                description: "Уверенность совпадения 0..100.",
              },
              expression: {
                type: "string",
                description: "Мимика или взгляд (0–2 слова: улыбается, смотрит).",
              },
              depth: { type: "number" },
              yaw: {
                type: "number",
                description:
                  "Поворот головы влево/вправо в градусах (-60..60). 0 = анфас.",
              },
              pitch: {
                type: "number",
                description: "Наклон головы вверх/вниз в градусах (-45..45).",
              },
              roll: {
                type: "number",
                description: "Крен головы к плечу в градусах (-45..45).",
              },
              ymin: { type: "number" },
              xmin: { type: "number" },
              ymax: { type: "number" },
              xmax: { type: "number" },
              lm: {
                type: "array",
                description:
                  "Точные ключевые точки лица (0..1000): le, re, nose, ml, mr, chin.",
                items: {
                  type: "object",
                  properties: {
                    p: {
                      type: "string",
                      enum: ["le", "re", "nose", "ml", "mr", "chin"],
                    },
                    x: { type: "number" },
                    y: { type: "number" },
                  },
                  required: ["p", "x", "y"],
                },
              },
            },
            required: ["ymin", "xmin", "ymax", "xmax", "depth"],
          },
        },
        objects: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["person", "action", "object"],
                description: "Тип сегмента: человек, действие или объект.",
              },
              label: {
                type: "string",
                description:
                  "Точное настоящее распознанное название на русском (1–3 слова: напр. 'Зелёная машина', 'Ноутбук MacBook', 'Керамическая кружка', 'Флакон шампуня', 'Пачка чая'). ЗАПРЕЩЕНО писать 'Объект', 'Предмет', 'Вещь', 'Штука', 'Зона', 'Движение', 'Неизвестно'.",
              },
              action: {
                type: "string",
                description:
                  "Текущее действие (1–3 слова: идёт, печатает, машет рукой) или пустая строка.",
              },
              detail: {
                type: "string",
                description:
                  "Конкретное мини-описание (2–5 слов: цвет, материал, бренд/модель, видимая надпись или состояние; напр. 'серебристый, открыт', 'чёрная с логотипом', 'красная, пустая').",
              },
              distance: {
                type: "string",
                description: "Примерная дистанция: 0.4м, 1.5м, 3м, 8м+.",
              },
              depth: {
                type: "number",
                description: "Близость к камере: 0 (очень далеко) .. 100 (вплотную).",
              },
              plane: {
                type: "string",
                enum: ["wall", "floor", "table", "ceiling", "front", "angled"],
                description: "Опорная плоскость объекта в 3D-пространстве.",
              },
              tiltX: {
                type: "number",
                description:
                  "Наклон плоскости относительно вертикали в градусах (-60..60). Пол/стол: +45..+58.",
              },
              tiltY: {
                type: "number",
                description: "Поворот плоскости влево/вправо в градусах (-60..60).",
              },
              roll: {
                type: "number",
                description: "Наклон в плоскости экрана в градусах (-35..35).",
              },
              ymin: { type: "number" },
              xmin: { type: "number" },
              ymax: { type: "number" },
              xmax: { type: "number" },
              pose: {
                type: "array",
                description: "Видимые точки скелета для kind='person'.",
                items: {
                  type: "object",
                  properties: {
                    p: {
                      type: "string",
                      enum: [
                        "nose",
                        "le",
                        "re",
                        "ls",
                        "rs",
                        "lel",
                        "rel",
                        "lw",
                        "rw",
                        "lh",
                        "rh",
                        "lk",
                        "rk",
                        "la",
                        "ra",
                      ],
                    },
                    x: { type: "number" },
                    y: { type: "number" },
                  },
                  required: ["p", "x", "y"],
                },
              },
            },
            required: ["kind", "label", "ymin", "xmin", "ymax", "xmax", "depth"],
          },
        },
      },
      required: ["scene", "objects"],
    };

    try {
      let interaction: Awaited<
        ReturnType<SessionApiContext["ai"]["interactions"]["create"]>
      > | null = null;
      let lastErr: unknown = null;

      const keyCount = Math.max(1, getConfiguredApiKeys().length);
      for (const model of modelsToTry) {
        if (clientAborted) return;
        for (let keyAttempt = 0; keyAttempt < keyCount; keyAttempt++) {
          if (clientAborted) return;
          try {
            interaction = await sessionCtx.ai.interactions.create({
              model,
              store: false,
              system_instruction:
                "Ты быстрый пространственный детектор, 3D-детектор лиц, поз скелета и плоскостей для AR-очков. Кратко опиши сцену на русском (до 10 слов). Выдели до 15 УНИКАЛЬНЫХ неперекрывающихся зон в objects (СТРОГО одна метка на один физический объект, без дубликатов! Приоритет: люди kind='person', активные действия kind='action', ключевые объекты kind='object'). ВАЖНО: каждая метка обязана иметь НАСТОЯЩЕЕ конкретное название (label, 1–3 слова на русском, с указанием типа/модели/бренда если читаемо) и полезное мини-описание (detail, 2–5 слов: цвет, материал, текст на упаковке, состояние). КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО использовать слова-заглушки 'Объект', 'Объект 1', 'Предмет', 'Вещь', 'Штука', 'Зона', 'Движение', 'Деталь', 'Неизвестно', 'Элемент' — если предмет невозможно распознать точно, лучше пропусти его. Рамки 0..1000, глубина depth (0=далеко, 100=вплотную), дистанция distance, действие action, плоскость: plane ('wall'|'floor'|'table'|'ceiling'|'front'|'angled'), tiltX (-60..60°, пол/стол +45..+58, потолок -45..-58, стена 0), tiltY (-60..60°), roll (-35..35°). Для каждого человека (kind='person') верни видимые суставы скелета pose ({p, x, y} в 0..1000; p: nose, le, re, ls, rs, lel, rel, lw, rw, lh, rh, lk, rk, la, ra). Отдельно в faces верни до 4 видимых лиц с ТОЧНОЙ рамкой овала лица (без макушки волос и шеи!), выражением expression, глубиной depth (0..100), углами поворота головы yaw (-60..60°), pitch (-45..45°), roll (-45..45°), и точками лица lm ({p, x, y} в 0..1000; le, re, nose, ml, mr, chin)." +
                peopleHint +
                telemetryHint,
              input: [
                {
                  type: "image",
                  mime_type: "image/jpeg",
                  data: image,
                },
                {
                  type: "text",
                  text: "Верни scene, objects (ТОЛЬКО реальные конкретные названия label и мини-описания detail без заглушек, с plane, tiltX, tiltY, roll и pose для людей) и faces (точная рамка лица, expression, depth, yaw, pitch, roll, lm, matchedName). Координаты 0..1000.",
                },
              ],
              response_format: {
                type: "text",
                mime_type: "application/json",
                schema: visionSchema,
              },
            });
            sessionCtx.visionCooldownUntil.delete(model);
            break;
          } catch (err) {
            lastErr = err;
            if (isRateLimitError(err)) {
              const retryAfterMs = parseRetryAfterMs(err);
              if (rotateSessionApiKey(sessionCtx, retryAfterMs)) {
                continue;
              }
              sessionCtx.visionCooldownUntil.set(model, Date.now() + retryAfterMs);
              console.warn(
                `Session ${sessionCtx.sessionId} model ${model} rate-limited; cooldown ${Math.round(retryAfterMs / 1000)}s`
              );
              break;
            }
            const errStatus =
              typeof err === "object" && err !== null && "status" in err
                ? (err as { status?: number }).status
                : undefined;
            if (errStatus !== 400 && errStatus !== 401 && errStatus !== 403) {
              sessionCtx.visionCooldownUntil.set(model, Date.now() + 20_000);
              break;
            }
            throw err;
          }
        }
        if (interaction) break;
      }

      if (clientAborted) return;

      if (!interaction) {
        const minWaitMs = Math.max(
          5_000,
          Math.min(
            ...VISION_MODELS.map(
              (m) =>
                (sessionCtx.visionCooldownUntil.get(m) ?? Date.now() + 60_000) -
                Date.now()
            )
          )
        );
        if (isRateLimitError(lastErr)) {
          res.status(429).json({
            error:
              "Дневной лимит распознавания ИИ исчерпан. Локальный трекер продолжает работу.",
            code: "RATE_LIMIT",
            retryAfterMs: minWaitMs,
          });
          return;
        }
        throw lastErr ?? new Error("Не удалось распознать объекты в кадре.");
      }

      const rawText = interaction.output_text?.trim() || "";
      if (!rawText) {
        res.json({ scene: "", objects: [], faces: [] });
        return;
      }

      const parsed = JSON.parse(rawText) as {
        scene?: unknown;
        objects?: Array<Record<string, unknown>>;
        faces?: Array<Record<string, unknown>>;
      };

      const scene =
        typeof parsed.scene === "string"
          ? parsed.scene.trim().slice(0, 110)
          : "";

      const normCoord = (val: unknown): number => {
        if (typeof val !== "number" || !Number.isFinite(val)) return 0;
        const scaled = val > 1.5 ? val / 1000 : val;
        return Math.max(0, Math.min(1, scaled));
      };

      const normDepth = (val: unknown): number | undefined => {
        if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
        const scaled = val > 1.5 ? val / 100 : val;
        return Math.max(0, Math.min(1, scaled));
      };

      const normAngle = (val: unknown, min: number, max: number): number => {
        if (typeof val !== "number" || !Number.isFinite(val)) return 0;
        return Math.max(min, Math.min(max, val));
      };

      const normKind = (val: unknown): "person" | "action" | "object" => {
        if (val === "person" || val === "action" || val === "object") return val;
        return "object";
      };

      const normPlane = (
        val: unknown
      ): "wall" | "floor" | "table" | "ceiling" | "front" | "angled" => {
        if (
          val === "wall" ||
          val === "floor" ||
          val === "table" ||
          val === "ceiling" ||
          val === "front" ||
          val === "angled"
        ) {
          return val;
        }
        return "front";
      };

      const VALID_JOINTS = new Set([
        "nose",
        "le",
        "re",
        "ls",
        "rs",
        "lel",
        "rel",
        "lw",
        "rw",
        "lh",
        "rh",
        "lk",
        "rk",
        "la",
        "ra",
      ]);

      const VALID_FACE_LM = new Set(["le", "re", "nose", "ml", "mr", "chin"]);

      const rawObjects = Array.isArray(parsed.objects)
        ? parsed.objects
            .slice(0, 24)
            .map((obj) => {
              const kind = normKind(obj.kind);
              const plane = normPlane(obj.plane);
              const label =
                typeof obj.label === "string"
                  ? obj.label.trim().slice(0, 32)
                  : "";
              const action =
                typeof obj.action === "string"
                  ? obj.action.trim().slice(0, 36)
                  : "";
              const detail =
                typeof obj.detail === "string"
                  ? obj.detail.trim().slice(0, 36)
                  : "";
              const distance =
                typeof obj.distance === "string"
                  ? obj.distance.trim().slice(0, 12)
                  : "";
              const rawDepth = normDepth(obj.depth);
              // Reconcile AI depth with explicit metric distance if present (e.g. "0.4м" vs "5м")
              let depth = rawDepth;
              const distMatch = distance.match(/(\d+(?:[.,]\d+)?)/);
              if (distMatch) {
                const meters = parseFloat(distMatch[1].replace(",", "."));
                if (Number.isFinite(meters) && meters > 0.05 && meters < 60) {
                  const isCm = /см|cm/i.test(distance);
                  const m = isCm ? meters / 100 : meters;
                  const distDepth = Math.max(0.06, Math.min(0.98, 1 / (0.35 + m * 0.36)));
                  depth =
                    depth !== undefined
                      ? Math.abs(depth - distDepth) > 0.28
                        ? Number((depth * 0.35 + distDepth * 0.65).toFixed(3))
                        : Number((depth * 0.68 + distDepth * 0.32).toFixed(3))
                      : Number(distDepth.toFixed(3));
                }
              }
              const defaultTiltX =
                plane === "floor"
                  ? 52
                  : plane === "table"
                    ? 46
                    : plane === "ceiling"
                      ? -48
                      : 0;
              let tiltX =
                typeof obj.tiltX === "number" && Number.isFinite(obj.tiltX)
                  ? normAngle(obj.tiltX, -60, 60)
                  : defaultTiltX;
              if ((plane === "floor" || plane === "table") && tiltX < 12) {
                tiltX = defaultTiltX;
              } else if (plane === "ceiling" && tiltX > -12) {
                tiltX = defaultTiltX;
              }
              const tiltY = normAngle(obj.tiltY, -60, 60);
              const roll = normAngle(obj.roll, -35, 35);
              const ymin = normCoord(obj.ymin);
              const xmin = normCoord(obj.xmin);
              const ymax = normCoord(obj.ymax);
              const xmax = normCoord(obj.xmax);

              const pose =
                kind === "person" && Array.isArray(obj.pose)
                  ? obj.pose
                      .slice(0, 15)
                      .map((pt) => {
                        if (!pt || typeof pt !== "object") return null;
                        const rec = pt as Record<string, unknown>;
                        const p = typeof rec.p === "string" ? rec.p : "";
                        if (!VALID_JOINTS.has(p)) return null;
                        return {
                          p,
                          x: normCoord(rec.x),
                          y: normCoord(rec.y),
                        };
                      })
                      .filter(
                        (item): item is { p: string; x: number; y: number } =>
                          item !== null
                      )
                  : [];

              return {
                kind,
                label,
                action,
                detail,
                distance,
                depth,
                plane,
                tiltX,
                tiltY,
                roll,
                ymin: Math.min(ymin, ymax),
                xmin: Math.min(xmin, xmax),
                ymax: Math.max(ymin, ymax),
                xmax: Math.max(xmin, xmax),
                pose,
              };
            })
            .filter(
              (o) =>
                o.label.length > 0 &&
                !/^(?:объект|предмет|вещь|штука|зона|движение|деталь|элемент|неизвестно|без названия)(?:\s*\d+)?$/i.test(
                  o.label.trim()
                ) &&
                o.xmax - o.xmin >= 0.02 &&
                o.ymax - o.ymin >= 0.02
            )
        : [];

      // Strict server-side deduplication: one physical object = one label (max 15)
      const objects: typeof rawObjects = [];
      const boxIoU = (
        a: (typeof rawObjects)[number],
        b: (typeof rawObjects)[number]
      ) => {
        const ix = Math.max(0, Math.min(a.xmax, b.xmax) - Math.max(a.xmin, b.xmin));
        const iy = Math.max(0, Math.min(a.ymax, b.ymax) - Math.max(a.ymin, b.ymin));
        const inter = ix * iy;
        if (inter <= 0) return { iou: 0, minRatio: 0 };
        const areaA = Math.max(1e-6, (a.xmax - a.xmin) * (a.ymax - a.ymin));
        const areaB = Math.max(1e-6, (b.xmax - b.xmin) * (b.ymax - b.ymin));
        return {
          iou: inter / Math.max(1e-6, areaA + areaB - inter),
          minRatio: inter / Math.min(areaA, areaB),
        };
      };
      const normName = (s: string) =>
        s.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, " ").trim();
      const sameRoot = (a: string, b: string) => {
        if (!a || !b) return false;
        if (a === b) return true;
        const wa = a.split(/\s+/).filter((w) => w.length >= 4);
        const wb = b.split(/\s+/).filter((w) => w.length >= 4);
        for (const x of wa) {
          for (const y of wb) {
            if (x === y) return true;
            const stem = Math.min(x.length, y.length, 5);
            if (stem >= 4 && x.slice(0, stem) === y.slice(0, stem)) return true;
          }
        }
        return false;
      };
      const prioritized = [...rawObjects].sort((a, b) => {
        const rank = (k: string) => (k === "person" ? 3 : k === "action" ? 2 : 1);
        const rd = rank(b.kind) - rank(a.kind);
        if (rd !== 0) return rd;
        return (b.pose?.length ?? 0) - (a.pose?.length ?? 0);
      });
      for (const cand of prioritized) {
        if (objects.length >= 15) break;
        const cLabel = normName(cand.label);
        const cCx = (cand.xmin + cand.xmax) * 0.5;
        const cCy = (cand.ymin + cand.ymax) * 0.5;
        let isDup = false;
        for (const kept of objects) {
          const { iou, minRatio } = boxIoU(cand, kept);
          const kLabel = normName(kept.label);
          const dist = Math.hypot(
            cCx - (kept.xmin + kept.xmax) * 0.5,
            cCy - (kept.ymin + kept.ymax) * 0.5
          );
          const rootMatch = sameRoot(cLabel, kLabel);
          if (cand.kind === kept.kind) {
            if (iou >= 0.36 || (minRatio >= 0.65 && (rootMatch || dist < 0.14)) || (rootMatch && dist < 0.22)) {
              if (!kept.action && cand.action) kept.action = cand.action;
              if (!kept.detail && cand.detail) kept.detail = cand.detail;
              if (!kept.distance && cand.distance) kept.distance = cand.distance;
              if (kept.pose.length === 0 && cand.pose.length > 0) kept.pose = cand.pose;
              isDup = true;
              break;
            }
          } else if (iou >= 0.62 && (rootMatch || cand.kind === "object" && kept.kind === "person" && /^(человек|мужчина|женщина|девушка|парень|ребенок|ребёнок|люди|персона)$/.test(cLabel))) {
            isDup = true;
            break;
          }
        }
        if (!isDup) objects.push(cand);
      }

      const faces = Array.isArray(parsed.faces)
        ? parsed.faces
            .slice(0, 4)
            .map((f) => {
              const label =
                typeof f.label === "string" && f.label.trim().length > 0
                  ? f.label.trim().slice(0, 20)
                  : "Лицо";
              const expression =
                typeof f.expression === "string"
                  ? f.expression.trim().slice(0, 28)
                  : "";
              const rawMatch =
                typeof f.matchedName === "string"
                  ? f.matchedName.trim().slice(0, 32)
                  : "";
              const rawMatchConf = normDepth(f.matchConfidence) ?? 0;
              const matchedName =
                rawMatch && rawMatchConf >= 0.45 ? rawMatch : "";
              const matchConfidence = matchedName ? rawMatchConf : 0;
              const depth = normDepth(f.depth) ?? 0.65;
              const yaw = normAngle(f.yaw, -60, 60);
              const pitch = normAngle(f.pitch, -45, 45);
              const roll = normAngle(f.roll, -45, 45);
              const ymin = normCoord(f.ymin);
              const xmin = normCoord(f.xmin);
              const ymax = normCoord(f.ymax);
              const xmax = normCoord(f.xmax);
              const lm = Array.isArray(f.lm)
                ? f.lm
                    .slice(0, 6)
                    .map((pt) => {
                      if (!pt || typeof pt !== "object") return null;
                      const rec = pt as Record<string, unknown>;
                      const p = typeof rec.p === "string" ? rec.p : "";
                      if (!VALID_FACE_LM.has(p)) return null;
                      return {
                        p,
                        x: normCoord(rec.x),
                        y: normCoord(rec.y),
                      };
                    })
                    .filter(
                      (item): item is { p: string; x: number; y: number } =>
                        item !== null
                    )
                : [];
              return {
                label,
                matchedName,
                matchConfidence,
                expression,
                depth,
                yaw,
                pitch,
                roll,
                lm,
                ymin: Math.min(ymin, ymax),
                xmin: Math.min(xmin, xmax),
                ymax: Math.max(ymin, ymax),
                xmax: Math.max(xmin, xmax),
              };
            })
            .filter((f) => {
              const fw = f.xmax - f.xmin;
              const fh = f.ymax - f.ymin;
              if (fw < 0.025 || fh < 0.025) return false;
              const ratio = fw / fh;
              return ratio >= 0.35 && ratio <= 2.2;
            })
        : [];

      if (scene) {
        const prevVision = isolatedVisionCache.get(sessionId);
        isolatedVisionCache.set(sessionId, {
          data: prevVision?.data || image,
          updatedAtMs: Date.now(),
          sceneSummary: scene,
        });
      }
      res.json({ scene, objects, faces });
    } catch (err) {
      if (isRateLimitError(err)) {
        const retryAfterMs = parseRetryAfterMs(err);
        res.status(429).json({
          error:
            "Дневной лимит распознавания ИИ исчерпан. Локальный трекер продолжает работу.",
          code: "RATE_LIMIT",
          retryAfterMs,
        });
        return;
      }
      const msg =
        err instanceof Error
          ? err.message
          : "Не удалось распознать объекты в кадре.";
      if (/PERMISSION_DENIED|API_KEY_INVALID|403/i.test(msg)) {
        res.status(403).json({
          error: "Проверьте ключ GEMINI_API_KEY в настройках проекта.",
          code: "AUTH_ERROR",
        });
        return;
      }
      console.error("Vision detect error:", msg);
      res.status(502).json({ error: msg });
    }
  });

  // On-demand visual search over a crisp frame snapshot: OCR text extraction + saved-memory face matching.
  // Completely isolated from the Live audio WebSocket cache.
  app.post("/api/search/frame", async (req, res) => {
    const image =
      typeof req.body?.image === "string" ? req.body.image.trim() : "";
    if (!image || image.length > 1_200_000) {
      res.status(400).json({ error: "Некорректный кадр для поиска." });
      return;
    }

    const modeRaw = typeof req.body?.mode === "string" ? req.body.mode : "all";
    const mode: "all" | "text" | "faces" =
      modeRaw === "text" || modeRaw === "faces" ? modeRaw : "all";
    const userQuery =
      typeof req.body?.query === "string"
        ? req.body.query.trim().slice(0, 160)
        : "";

    const sessionId = sanitizeSessionId(
      req.header("x-oko-session") ?? req.body?.sessionId,
      `http_${req.ip || "anon"}`
    );
    const sessionCtx = getOrCreateSessionContext(sessionId);
    if (!sessionCtx) {
      res.status(503).json({ error: "GEMINI_API_KEY не настроен на сервере." });
      return;
    }

    const rawPeople = Array.isArray(req.body?.people) ? req.body.people : [];
    const rosterLines = rawPeople
      .slice(0, 25)
      .map((item: unknown) => {
        if (!item || typeof item !== "object") return "";
        const rec = item as Record<string, unknown>;
        const name =
          typeof rec.name === "string" ? rec.name.trim().slice(0, 48) : "";
        if (!name) return "";
        const role =
          typeof rec.role === "string" ? rec.role.trim().slice(0, 40) : "";
        const appearance =
          typeof rec.appearance === "string"
            ? rec.appearance.trim().slice(0, 120)
            : "";
        const notes =
          typeof rec.notes === "string" ? rec.notes.trim().slice(0, 100) : "";
        return [
          name,
          role && `(${role})`,
          appearance && `приметы: ${appearance}`,
          notes && `заметки: ${notes}`,
        ]
          .filter(Boolean)
          .join(" — ");
      })
      .filter((s: string) => s.length > 0);

    const peopleHint =
      rosterLines.length > 0
        ? `\nСохранённые люди в памяти пользователя (сопоставляй лица/внешность ТОЛЬКО с этим списком; если уверен — заполни matchedName и matchConfidence 0..100):\n${rosterLines.join("\n")}`
        : "\nСписок сохранённых людей пуст.";

    const searchSchema = {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description:
            "Короткий полезный итог сканирования на русском (1–2 предложения).",
        },
        texts: {
          type: "array",
          description: "Все чётко различимые тексты/надписи в кадре (до 15).",
          items: {
            type: "object",
            properties: {
              text: { type: "string" },
              category: {
                type: "string",
                enum: ["sign", "label", "document", "product", "name", "other"],
              },
              context: {
                type: "string",
                description: "Короткое пояснение: что это за надпись (до 8 слов).",
              },
              searchQuery: {
                type: "string",
                description: "Готовый запрос для поиска информации об этом тексте.",
              },
            },
            required: ["text", "category"],
          },
        },
        faces: {
          type: "array",
          description: "Видимые лица/люди в кадре (до 6).",
          items: {
            type: "object",
            properties: {
              label: {
                type: "string",
                description: "Краткое обозначение (например: «Мужчина в очках»).",
              },
              appearance: {
                type: "string",
                description:
                  "Нейтральное описание видимых примет: очки, борода, причёска, одежда.",
              },
              expression: {
                type: "string",
                description: "Выражение лица (1–2 слова) или пусто.",
              },
              matchedName: {
                type: "string",
                description:
                  "Точное имя из памяти пользователя, если есть совпадение, иначе пусто.",
              },
              matchConfidence: {
                type: "number",
                description: "Уверенность совпадения 0..100.",
              },
              nametagOrHint: {
                type: "string",
                description:
                  "Если на бейдже/экране рядом есть видимое имя или текст — укажи его, иначе пусто.",
              },
            },
            required: ["label", "appearance"],
          },
        },
        suggestedQueries: {
          type: "array",
          description: "До 4 коротких запросов для поиска информации по этому кадру.",
          items: { type: "string" },
        },
      },
      required: ["summary", "texts", "faces", "suggestedQueries"],
    };

    const modeInstruction =
      mode === "text"
        ? "Режим OCR: максимально точно извлеки все видимые тексты, вывески, этикетки, названия книг/товаров, бейджи, URL, номера и надписи с экрана. Массив faces оставь пустым."
        : mode === "faces"
          ? "Режим поиска по лицам: опиши всех видимых людей/лица (причёска, очки, борода, одежда, выражение, бейджи) и сопоставь их ТОЛЬКО со списком сохранённых людей в памяти. НЕ угадывай реальные имена незнакомых частных лиц из интернета. Массив texts оставь пустым, кроме бейджей/имён."
          : "Просканируй кадр на распознаваемый текст (вывески, этикетки, документы, экраны, товары, бейджи) И на видимые лица/людей (опиши приметы и сопоставь ТОЛЬКО с сохранённой памятью пользователя, не выдумывай личности незнакомцев).";

    const modelsToTry = ["gemini-helium", "gemini-3.5-flash-lite"];
    const keyCount = Math.max(1, getConfiguredApiKeys().length);
    let lastErr: unknown = null;

    for (const model of modelsToTry) {
      for (let keyAttempt = 0; keyAttempt < keyCount; keyAttempt++) {
        try {
          const interaction = await sessionCtx.ai.interactions.create({
            model,
            store: false,
            system_instruction:
              "Ты точный модуль визуального поиска и OCR для AR-помощника. Отвечай строго на русском (оригинальный текст надписей сохраняй как на кадре). " +
              modeInstruction +
              peopleHint,
            input: [
              {
                type: "image",
                mime_type: "image/jpeg",
                data: image,
              },
              {
                type: "text",
                text: userQuery
                  ? `Уточнение пользователя: «${userQuery}». Проанализируй кадр и верни summary, texts, faces и suggestedQueries.`
                  : "Проанализируй кадр и верни summary, texts, faces и suggestedQueries.",
              },
            ],
            response_format: {
              type: "text",
              mime_type: "application/json",
              schema: searchSchema,
            },
          });

          const rawText = interaction.output_text?.trim() || "";
          if (!rawText) {
            res.json({ summary: "В кадре не найдено данных для поиска.", texts: [], faces: [], suggestedQueries: [] });
            return;
          }
          const parsed = JSON.parse(rawText) as {
            summary?: unknown;
            texts?: unknown;
            faces?: unknown;
            suggestedQueries?: unknown;
          };

          const VALID_CATS = new Set(["sign", "label", "document", "product", "name", "other"]);
          const texts = Array.isArray(parsed.texts)
            ? parsed.texts
                .slice(0, 15)
                .map((item) => {
                  if (!item || typeof item !== "object") return null;
                  const r = item as Record<string, unknown>;
                  const text = typeof r.text === "string" ? r.text.trim().slice(0, 220) : "";
                  if (!text) return null;
                  const cat = typeof r.category === "string" && VALID_CATS.has(r.category) ? r.category : "other";
                  return {
                    text,
                    category: cat,
                    context: typeof r.context === "string" ? r.context.trim().slice(0, 90) : "",
                    searchQuery:
                      typeof r.searchQuery === "string" && r.searchQuery.trim()
                        ? r.searchQuery.trim().slice(0, 120)
                        : text.slice(0, 120),
                  };
                })
                .filter(Boolean)
            : [];

          const faces = Array.isArray(parsed.faces)
            ? parsed.faces
                .slice(0, 6)
                .map((item) => {
                  if (!item || typeof item !== "object") return null;
                  const r = item as Record<string, unknown>;
                  const label = typeof r.label === "string" ? r.label.trim().slice(0, 60) : "";
                  if (!label) return null;
                  const conf =
                    typeof r.matchConfidence === "number" && Number.isFinite(r.matchConfidence)
                      ? Math.max(0, Math.min(100, Math.round(r.matchConfidence)))
                      : 0;
                  return {
                    label,
                    appearance: typeof r.appearance === "string" ? r.appearance.trim().slice(0, 180) : "",
                    expression: typeof r.expression === "string" ? r.expression.trim().slice(0, 40) : "",
                    matchedName: typeof r.matchedName === "string" ? r.matchedName.trim().slice(0, 60) : "",
                    matchConfidence: conf,
                    nametagOrHint: typeof r.nametagOrHint === "string" ? r.nametagOrHint.trim().slice(0, 80) : "",
                  };
                })
                .filter(Boolean)
            : [];

          const suggestedQueries = Array.isArray(parsed.suggestedQueries)
            ? parsed.suggestedQueries
                .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
                .map((q) => q.trim().slice(0, 100))
                .slice(0, 4)
            : [];

          res.json({
            summary: typeof parsed.summary === "string" ? parsed.summary.trim().slice(0, 320) : "",
            texts,
            faces,
            suggestedQueries,
          });
          return;
        } catch (err) {
          lastErr = err;
          if (isRateLimitError(err)) {
            if (rotateSessionApiKey(sessionCtx, parseRetryAfterMs(err))) {
              continue;
            }
            break;
          }
          const status =
            typeof err === "object" && err !== null && "status" in err
              ? (err as { status?: number }).status
              : undefined;
          if (status === 400 || status === 401 || status === 403) break;
          break;
        }
      }
    }

    const msg =
      lastErr instanceof Error ? lastErr.message : "Не удалось выполнить поиск по кадру.";
    if (isRateLimitError(lastErr)) {
      res.status(429).json({ error: "Превышен лимит запросов. Повторите чуть позже." });
      return;
    }
    console.error("Frame search error:", msg);
    res.status(502).json({ error: msg });
  });

  // Grounded Google Search endpoint for recognized texts, products, signs, or public references.
  app.post("/api/search/web", async (req, res) => {
    const query =
      typeof req.body?.query === "string" ? req.body.query.trim().slice(0, 220) : "";
    const context =
      typeof req.body?.context === "string" ? req.body.context.trim().slice(0, 240) : "";
    if (!query) {
      res.status(400).json({ error: "Укажите запрос для поиска." });
      return;
    }

    const sessionId = sanitizeSessionId(
      req.header("x-oko-session") ?? req.body?.sessionId,
      `http_${req.ip || "anon"}`
    );
    const sessionCtx = getOrCreateSessionContext(sessionId);
    if (!sessionCtx) {
      res.status(503).json({ error: "GEMINI_API_KEY не настроен на сервере." });
      return;
    }

    const extractSources = (interaction: unknown): Array<{ title: string; url: string }> => {
      const seen = new Set<string>();
      const out: Array<{ title: string; url: string }> = [];
      const add = (url: unknown, title?: unknown) => {
        if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return;
        if (seen.has(url)) return;
        seen.add(url);
        out.push({
          url,
          title: typeof title === "string" && title.trim() ? title.trim().slice(0, 90) : url.replace(/^https?:\/\//i, "").slice(0, 60),
        });
      };

      const visit = (node: unknown) => {
        if (!node || typeof node !== "object" || out.length >= 6) return;
        if (Array.isArray(node)) {
          for (const item of node) visit(item);
          return;
        }
        const rec = node as Record<string, unknown>;
        if (rec.url) add(rec.url, rec.title);
        if (rec.uri) add(rec.uri, rec.title);
        if (rec.web && typeof rec.web === "object") {
          const web = rec.web as Record<string, unknown>;
          add(web.uri ?? web.url, web.title);
        }
        for (const val of Object.values(rec)) {
          if (val && typeof val === "object") visit(val);
        }
      };

      visit((interaction as Record<string, unknown>)?.steps);
      visit((interaction as Record<string, unknown>)?.grounding_metadata);
      return out;
    };

    const maxAttempts = Math.max(1, getConfiguredApiKeys().length);
    let lastWebErr: unknown = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const interaction = await sessionCtx.ai.interactions.create({
          model: "gemini-helium",
          store: false,
          system_instruction:
            "Ты справочный поиск для AR-помощника. Кратко и по делу ответь на русском (3–5 предложений, без лишней воды), опираясь на актуальные факты из поиска.",
          input: context
            ? `Найди информацию по запросу: «${query}».\nКонтекст из кадра: ${context}`
            : `Найди информацию по запросу: «${query}».`,
          tools: [{ type: "google_search" }],
        });

        const answer = interaction.output_text?.trim() || "По этому запросу ничего не найдено.";
        const sources = extractSources(interaction);
        res.json({ query, answer, sources });
        return;
      } catch (err) {
        lastWebErr = err;
        if (isRateLimitError(err) && rotateSessionApiKey(sessionCtx, parseRetryAfterMs(err))) {
          continue;
        }
        break;
      }
    }

    const msg =
      lastWebErr instanceof Error ? lastWebErr.message : "Не удалось выполнить поиск в сети.";
    if (isRateLimitError(lastWebErr)) {
      res.status(429).json({ error: "Превышен лимит запросов на всех доступных ключах. Повторите чуть позже." });
      return;
    }
    console.error("Web search error:", msg);
    res.status(502).json({ error: msg });
  });

  // Real-time Gemini AI chat endpoint for Lobby Observers (analyzes active streams, room context & optional camera frame)
  app.post("/api/lobby/chat", async (req, res) => {
    const prompt =
      typeof req.body?.prompt === "string" ? req.body.prompt.trim().slice(0, 600) : "";
    if (!prompt) {
      res.status(400).json({ error: "Введите сообщение для ИИ-агента." });
      return;
    }

    const roomContext =
      typeof req.body?.roomContext === "string"
        ? req.body.roomContext.trim().slice(0, 2400)
        : "";
    const history = Array.isArray(req.body?.history)
      ? req.body.history
          .slice(-6)
          .map((m: unknown) => {
            const rec = m as { sender?: string; text?: string };
            const who = rec?.sender === "agent" ? "Агент" : "Наблюдатель";
            const txt = typeof rec?.text === "string" ? rec.text.trim().slice(0, 300) : "";
            return txt ? `${who}: ${txt}` : "";
          })
          .filter(Boolean)
          .join("\n")
      : "";

    const rawFrame =
      typeof req.body?.frameBase64 === "string"
        ? req.body.frameBase64.replace(/^data:image\/[a-zA-Z]+;base64,/, "").trim()
        : "";
    const validFrame =
      rawFrame.length > 100 && rawFrame.length <= 280_000 && /^[A-Za-z0-9+/=]+$/.test(rawFrame)
        ? rawFrame
        : "";

    const sessionId = sanitizeSessionId(
      req.header("x-oko-session") ?? req.body?.sessionId,
      `lobby_${req.ip || "anon"}`
    );
    const sessionCtx = getOrCreateSessionContext(sessionId);
    if (!sessionCtx) {
      res.status(503).json({ error: "GEMINI_API_KEY не настроен на сервере." });
      return;
    }

    const textParts = [
      roomContext ? `Текущая обстановка в лобби и активные видеопотоки:\n${roomContext}` : "",
      history ? `Недавний диалог:\n${history}` : "",
      `Вопрос наблюдателя: ${prompt}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const input = validFrame
      ? [
          { type: "image" as const, mime_type: "image/jpeg" as const, data: validFrame },
          { type: "text" as const, text: textParts },
        ]
      : textParts;

    const maxAttempts = Math.max(1, getConfiguredApiKeys().length);
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const interaction = await sessionCtx.ai.interactions.create({
          model: "gemini-helium",
          store: false,
          system_instruction:
            "Ты ИИ-агент наблюдателя в лобби системы «Око». Ты видишь телеметрию до 8 активных видеопотоков, очередь ожидания и (если приложен кадр) изображение с выбранной камеры. Отвечай кратко, точно и по-человечески на русском (2–4 предложения). Не выдумывай факты, которых нет в контексте или на кадре.",
          input,
        });
        const reply =
          interaction.output_text?.trim() || "Не удалось сформировать ответ. Повторите вопрос.";
        res.json({ reply });
        return;
      } catch (err) {
        lastErr = err;
        if (isRateLimitError(err) && rotateSessionApiKey(sessionCtx, parseRetryAfterMs(err))) {
          continue;
        }
        break;
      }
    }

    if (isRateLimitError(lastErr)) {
      res.status(429).json({
        error: "Превышен лимит запросов к ИИ. Попробуйте чуть позже.",
      });
      return;
    }
    const msg =
      lastErr instanceof Error ? lastErr.message : "Ошибка связи с ИИ-агентом лобби.";
    console.error("Lobby chat error:", msg);
    res.status(502).json({ error: msg });
  });

  // Real-time Gemini AI analysis for multi-device EM vision & phantom anomalies
  app.post("/api/em/analyze", async (req, res) => {
    const summary =
      typeof req.body?.summary === "string" ? req.body.summary.trim().slice(0, 3200) : "";
    if (!summary) {
      res.status(400).json({ error: "Нет данных датчиков для анализа." });
      return;
    }

    const rawFrame =
      typeof req.body?.frameBase64 === "string"
        ? req.body.frameBase64.replace(/^data:image\/[a-zA-Z]+;base64,/, "").trim()
        : "";
    const validFrame =
      rawFrame.length > 100 && rawFrame.length <= 280_000 && /^[A-Za-z0-9+/=]+$/.test(rawFrame)
        ? rawFrame
        : "";

    const sessionId = sanitizeSessionId(
      req.header("x-oko-session") ?? req.body?.sessionId,
      `em_${req.ip || "anon"}`
    );
    const sessionCtx = getOrCreateSessionContext(sessionId);
    if (!sessionCtx) {
      res.status(503).json({ error: "GEMINI_API_KEY не настроен на сервере." });
      return;
    }

    const promptText = `Данные электромагнитной обстановки со всех доступных устройств и датчиков:\n${summary}\n\nДай краткий инженерный вывод на русском (2–3 предложения): что создаёт основной ЭМ-фон, есть ли фантомные аномалии (участки без видимого предмета, где фон превышает окружение минимум на +10%), и на что обратить внимание.`;
    const input = validFrame
      ? [
          { type: "image" as const, mime_type: "image/jpeg" as const, data: validFrame },
          { type: "text" as const, text: promptText },
        ]
      : promptText;

    const maxAttempts = Math.max(1, getConfiguredApiKeys().length);
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const interaction = await sessionCtx.ai.interactions.create({
          model: "gemini-helium",
          store: false,
          system_instruction:
            "Ты аналитик электромагнитной обстановки системы «Око». Анализируй только реальные переданные показания магнитометра, компаса, BLE-устройств, узлов сети, обнаруженных предметов и оптических EMI-наводок. Не выдумывай несуществующие приборы или числа.",
          input,
        });
        const analysis =
          interaction.output_text?.trim() || "Не удалось сформировать анализ ЭМ-поля.";
        res.json({ analysis });
        return;
      } catch (err) {
        lastErr = err;
        if (isRateLimitError(err) && rotateSessionApiKey(sessionCtx, parseRetryAfterMs(err))) {
          continue;
        }
        break;
      }
    }

    if (isRateLimitError(lastErr)) {
      res.status(429).json({ error: "Превышен лимит запросов к ИИ. Попробуйте позже." });
      return;
    }
    const msg = lastErr instanceof Error ? lastErr.message : "Ошибка ИИ-анализа ЭМ-поля.";
    console.error("EM analyze error:", msg);
    res.status(502).json({ error: msg });
  });

  // Server-authoritative multi-device & multi-camera mesh relay
  interface ServerMeshEntity {
    label: string;
    kind: "person" | "action" | "object";
    distance?: string;
    action?: string;
    matchedName?: string;
    cx?: number;
    cy?: number;
    w?: number;
    h?: number;
  }

  type ServerMeshRole = "viewer" | "sensor" | "compute" | "beacon";

  interface ServerMeshCapabilities {
    camera: boolean;
    mic: boolean;
    ble: boolean;
    ai: boolean;
    tier?: "low" | "balanced" | "high";
    cores?: number;
    memoryGb?: number;
    powerScore?: number;
    activeTasks?: number;
  }

  interface ServerMeshPeer {
    ws: WebSocket;
    nodeId: string;
    roomId: string;
    name: string;
    role: ServerMeshRole;
    bearingDeg: number;
    compassDeg: number | null;
    scene: string;
    entities: ServerMeshEntity[];
    facesCount: number;
    batteryPct: number | null;
    charging: boolean | null;
    hasSecondaryCam: boolean;
    thermalThrottled: boolean;
    capabilities: ServerMeshCapabilities;
    bleSummary?: string;
    previewJpg?: string;
    videoSubscribers: Set<string>;
    joinedAtMs: number;
    updatedAtMs: number;
  }

  const computePeerScore = (peer: ServerMeshPeer): number => {
    let score = 0;
    if (peer.role === "compute") score += 65;
    else if (peer.role === "viewer") score += 40;
    else if (peer.role === "sensor") score += 20;
    else score += 10;

    if (peer.capabilities?.ai) score += 25;
    if (typeof peer.capabilities?.powerScore === "number") {
      score += Math.round(peer.capabilities.powerScore * 0.65);
    } else if (peer.capabilities?.tier === "high") {
      score += 55;
    } else if (peer.capabilities?.tier === "balanced") {
      score += 32;
    } else if (peer.capabilities?.tier === "low") {
      score += 10;
    }
    if (typeof peer.capabilities?.cores === "number") {
      score += Math.min(20, peer.capabilities.cores * 2);
    }
    if (typeof peer.capabilities?.memoryGb === "number") {
      score += Math.min(16, Math.round(peer.capabilities.memoryGb * 2));
    }
    if (peer.charging === true) score += 25;
    if (typeof peer.batteryPct === "number") {
      score += Math.round(peer.batteryPct * 0.22);
    } else {
      score += 12;
    }
    if (typeof peer.capabilities?.activeTasks === "number" && peer.capabilities.activeTasks > 0) {
      score -= peer.capabilities.activeTasks * 16;
    }
    if (peer.thermalThrottled) score -= 50;
    return Math.max(0, Math.min(350, score));
  };

  const parseMeshRole = (val: unknown): ServerMeshRole => {
    if (val === "sensor" || val === "compute" || val === "beacon") return val;
    return "viewer";
  };

  const parseMeshCapabilities = (val: unknown): ServerMeshCapabilities => {
    if (!val || typeof val !== "object") {
      return { camera: true, mic: true, ble: false, ai: true };
    }
    const r = val as Record<string, unknown>;
    const tier =
      r.tier === "low" || r.tier === "balanced" || r.tier === "high" ? r.tier : undefined;
    const cores =
      typeof r.cores === "number" && Number.isFinite(r.cores)
        ? Math.max(1, Math.min(64, Math.round(r.cores)))
        : undefined;
    const memoryGb =
      typeof r.memoryGb === "number" && Number.isFinite(r.memoryGb)
        ? Math.max(0.5, Math.min(128, Math.round(r.memoryGb * 10) / 10))
        : undefined;
    const powerScore =
      typeof r.powerScore === "number" && Number.isFinite(r.powerScore)
        ? Math.max(0, Math.min(150, Math.round(r.powerScore)))
        : undefined;
    const activeTasks =
      typeof r.activeTasks === "number" && Number.isFinite(r.activeTasks)
        ? Math.max(0, Math.min(20, Math.round(r.activeTasks)))
        : undefined;
    return {
      camera: r.camera !== false,
      mic: r.mic !== false,
      ble: Boolean(r.ble),
      ai: r.ai !== false,
      ...(tier ? { tier } : {}),
      ...(cores !== undefined ? { cores } : {}),
      ...(memoryGb !== undefined ? { memoryGb } : {}),
      ...(powerScore !== undefined ? { powerScore } : {}),
      ...(activeTasks !== undefined ? { activeTasks } : {}),
    };
  };

  const meshRooms = new Map<string, Map<string, ServerMeshPeer>>();
  const prevRoomQueueMap = new Map<string, Set<string>>();
  const MAX_PEERS_PER_ROOM = 32;
  const MAX_ACTIVE_VIDEO_SLOTS = 8;

  // Automatic discovery endpoint for active network streams, mesh rooms, and local LAN interfaces
  app.get("/api/mesh/discover", (_req, res) => {
    const now = Date.now();
    const rooms: Array<{
      roomId: string;
      peerCount: number;
      cameraCount: number;
      hasVideo: boolean;
      leaderName?: string;
      bestPowerScore?: number;
      peersPreview: Array<{ name: string; role: string; scene: string; hasSecondaryCam: boolean; tier?: string }>;
      updatedAtMs: number;
    }> = [];

    for (const [roomId, room] of meshRooms.entries()) {
      if (room.size === 0) continue;
      let latest = 0;
      let hasVideo = false;
      let cameraCount = 0;
      let bestScore = -1;
      let leaderName: string | undefined;
      const peersPreview: Array<{
        name: string;
        role: string;
        scene: string;
        hasSecondaryCam: boolean;
        tier?: string;
      }> = [];
      for (const peer of room.values()) {
        if (peer.updatedAtMs > latest) latest = peer.updatedAtMs;
        if (peer.previewJpg) hasVideo = true;
        cameraCount += peer.hasSecondaryCam ? 2 : 1;
        const sc = computePeerScore(peer);
        if (sc > bestScore) {
          bestScore = sc;
          leaderName = peer.name;
        }
        if (peersPreview.length < 4) {
          peersPreview.push({
            name: peer.name,
            role: peer.role,
            scene: peer.scene.slice(0, 80),
            hasSecondaryCam: peer.hasSecondaryCam,
            tier: peer.capabilities?.tier,
          });
        }
      }
      rooms.push({
        roomId,
        peerCount: room.size,
        cameraCount,
        hasVideo,
        leaderName,
        bestPowerScore: bestScore > 0 ? bestScore : undefined,
        peersPreview,
        updatedAtMs: latest || now,
      });
    }

    rooms.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const lanAddresses: string[] = [];
    try {
      const ifaces = os.networkInterfaces();
      for (const list of Object.values(ifaces)) {
        if (!list) continue;
        for (const info of list) {
          if (info.family === "IPv4" && !info.internal && info.address) {
            lanAddresses.push(info.address);
          }
        }
      }
    } catch {
      // ignore network interface read errors in restricted containers
    }

    const uniqueLan = Array.from(new Set(lanAddresses)).sort().slice(0, 6);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      rooms: rooms.slice(0, 20),
      lanAddresses: uniqueLan,
      lanSignature: uniqueLan.join(","),
      serverTimeMs: now,
    });
  });

  // Deterministic large calibration/ontology/EM-signature resource packs (~550KB+ total)
  // Cached in IndexedDB on client devices so repeat boots start in 0ms offline.
  interface ServerAssetPackMeta {
    id: string;
    title: string;
    description: string;
    version: string;
    category: "spatial" | "em" | "optics";
    byteLength: number;
    buffer: Buffer;
  }

  const buildServerAssetPacks = (): Map<string, ServerAssetPackMeta> => {
    const packs = new Map<string, ServerAssetPackMeta>();

    // 1. Extended Spatial Metric Ontology & Object Dimensions Pack
    const baseHeightEntries: Array<[string, number, string, boolean]> = [
      ["человек", 1.72, "floor", false],
      ["мужчина", 1.76, "floor", false],
      ["женщина", 1.65, "floor", false],
      ["ребенок", 1.15, "floor", false],
      ["лицо", 0.24, "front", false],
      ["голова", 0.25, "front", false],
      ["рука", 0.22, "front", false],
      ["смартфон", 0.15, "table", true],
      ["телефон", 0.15, "table", true],
      ["ноутбук", 0.26, "table", true],
      ["компьютер", 0.45, "table", true],
      ["монитор", 0.42, "table", true],
      ["экран", 0.42, "table", true],
      ["телевизор", 0.72, "wall", true],
      ["планшет", 0.24, "table", true],
      ["клавиатура", 0.04, "table", true],
      ["мышь", 0.04, "table", true],
      ["роутер", 0.08, "wall", true],
      ["модем", 0.07, "table", true],
      ["камера", 0.1, "front", true],
      ["вебкамера", 0.07, "table", true],
      ["зарядка", 0.07, "wall", true],
      ["блок питания", 0.09, "floor", true],
      ["розетка", 0.09, "wall", true],
      ["удлинитель", 0.05, "floor", true],
      ["кабель", 0.04, "floor", true],
      ["провод", 0.04, "floor", true],
      ["лампа", 0.36, "table", true],
      ["светильник", 0.28, "ceiling", true],
      ["люстра", 0.48, "ceiling", true],
      ["микроволновка", 0.32, "table", true],
      ["холодильник", 1.85, "floor", true],
      ["стиральная машина", 0.85, "floor", true],
      ["кофемашина", 0.36, "table", true],
      ["чайник", 0.24, "table", true],
      ["принтер", 0.28, "table", true],
      ["колонка", 0.22, "table", true],
      ["наушники", 0.19, "table", true],
      ["часы", 0.05, "front", true],
      ["пульт", 0.17, "table", true],
      ["стол", 0.75, "floor", false],
      ["стул", 0.86, "floor", false],
      ["кресло", 0.92, "floor", false],
      ["диван", 0.84, "floor", false],
      ["кровать", 0.62, "floor", false],
      ["шкаф", 2.1, "floor", false],
      ["полка", 0.35, "wall", false],
      ["тумба", 0.58, "floor", false],
      ["дверь", 2.05, "wall", false],
      ["окно", 1.45, "wall", false],
      ["зеркало", 0.95, "wall", false],
      ["картина", 0.55, "wall", false],
      ["кружка", 0.11, "table", false],
      ["чашка", 0.09, "table", false],
      ["стакан", 0.13, "table", false],
      ["бутылка", 0.25, "table", false],
      ["тарелка", 0.04, "table", false],
      ["книга", 0.24, "table", false],
      ["тетрадь", 0.28, "table", false],
      ["ручка", 0.14, "table", false],
      ["рюкзак", 0.45, "floor", false],
      ["сумка", 0.34, "floor", false],
      ["коробка", 0.3, "floor", false],
      ["растение", 0.52, "floor", false],
      ["цветок", 0.32, "table", false],
      ["кот", 0.28, "floor", false],
      ["собака", 0.48, "floor", false],
      ["машина", 1.52, "floor", true],
      ["автомобиль", 1.52, "floor", true],
      ["велосипед", 1.05, "floor", false],
      ["самокат", 1.12, "floor", true],
      ["светофор", 0.85, "wall", true],
      ["знак", 0.65, "wall", false],
      ["дерево", 4.5, "floor", false],
      ["дом", 9.0, "floor", false],
      ["здание", 14.0, "floor", false],
    ];
    const descriptors = [
      "белый", "черный", "серый", "синий", "красный", "зеленый", "деревянный",
      "металлический", "стеклянный", "пластиковый", "маленький", "большой",
      "открытый", "закрытый", "новый", "старый", "настольный", "настенный",
      "портативный", "беспроводной", "высокий", "низкий", "яркий", "темный",
    ];
    const ontologyEntries: Array<{
      k: string;
      h: number;
      plane: string;
      em: boolean;
      bandHint: string;
    }> = [];
    for (const [noun, h, plane, em] of baseHeightEntries) {
      ontologyEntries.push({
        k: noun,
        h,
        plane,
        em,
        bandHint: em ? "active-electronics" : "passive-surface",
      });
      for (const adj of descriptors) {
        ontologyEntries.push({
          k: `${adj} ${noun}`,
          h,
          plane,
          em,
          bandHint: em ? "active-electronics" : "passive-surface",
        });
      }
    }
    const ontologyJson = JSON.stringify({
      packId: "pack-spatial-ontology",
      version: "1.2.0",
      entriesCount: ontologyEntries.length,
      entries: ontologyEntries,
    });
    const ontologyBuf = Buffer.from(ontologyJson, "utf8");
    packs.set("pack-spatial-ontology", {
      id: "pack-spatial-ontology",
      title: "3D-онтология объектов и метрики",
      description: "Эталонные размеры, плоскости и ИМ/ЭМ-классы 1900+ объектов",
      version: "1.2.0",
      category: "spatial",
      byteLength: ontologyBuf.length,
      buffer: ontologyBuf,
    });

    // 2. Extended Electromagnetic & RF Harmonic Signature Matrix Pack
    const emProfiles: Array<{
      id: string;
      label: string;
      freqHz: number[];
      expectedUtDelta: [number, number];
      pwmCarrierHz: number;
      rfBandMhz: number;
      harmonics: number[];
    }> = [];
    const emSeeds = [
      { id: "ac_mains_50", label: "Силовая сеть 50 Гц", baseHz: 50, ut: [1.5, 22], pwm: 100, rf: 0 },
      { id: "ac_mains_60", label: "Силовая сеть 60 Гц", baseHz: 60, ut: [1.5, 22], pwm: 120, rf: 0 },
      { id: "wifi_24_ap", label: "Wi-Fi 2.4 ГГц / Роутер", baseHz: 100, ut: [0.6, 5.5], pwm: 1000, rf: 2437 },
      { id: "wifi_5g_ap", label: "Wi-Fi 5 ГГц / Точка доступа", baseHz: 100, ut: [0.5, 4.8], pwm: 1200, rf: 5180 },
      { id: "ble_beacon", label: "Bluetooth LE Маяк / Гарнитура", baseHz: 250, ut: [0.2, 2.4], pwm: 625, rf: 2402 },
      { id: "oled_pwm", label: "OLED / AMOLED ШИМ экрана", baseHz: 240, ut: [0.4, 3.8], pwm: 480, rf: 13.56 },
      { id: "ips_backlight", label: "LED-подсветка монитора", baseHz: 180, ut: [0.5, 4.2], pwm: 360, rf: 27 },
      { id: "smps_charger", label: "Импульсный БП / Зарядка", baseHz: 65000, ut: [2.2, 18.0], pwm: 100, rf: 45 },
      { id: "bldc_motor", label: "Бесщёточный привод / Кулер", baseHz: 180, ut: [4.0, 42.0], pwm: 18000, rf: 0 },
      { id: "induction_coil", label: "Индукционная катушка / Плита", baseHz: 24000, ut: [15.0, 95.0], pwm: 24000, rf: 0.024 },
      { id: "microwave_leak", label: "СВЧ-печь / Магнетрон", baseHz: 50, ut: [8.0, 65.0], pwm: 100, rf: 2450 },
      { id: "speaker_coil", label: "Акустическая катушка", baseHz: 120, ut: [3.0, 28.0], pwm: 384000, rf: 0 },
    ];
    for (let rep = 0; rep < 48; rep++) {
      for (const seed of emSeeds) {
        const harmonics: number[] = [];
        for (let h = 1; h <= 24; h++) {
          harmonics.push(Number((seed.baseHz * h + rep * 0.25).toFixed(2)));
        }
        emProfiles.push({
          id: `${seed.id}_ch${rep + 1}`,
          label: `${seed.label} #${rep + 1}`,
          freqHz: [seed.baseHz, seed.baseHz * 2, seed.baseHz * 3],
          expectedUtDelta: [seed.ut[0], seed.ut[1]],
          pwmCarrierHz: seed.pwm + rep * 12,
          rfBandMhz: seed.rf,
          harmonics,
        });
      }
    }
    const emJson = JSON.stringify({
      packId: "pack-em-signatures",
      version: "1.2.0",
      profilesCount: emProfiles.length,
      profiles: emProfiles,
    });
    const emBuf = Buffer.from(emJson, "utf8");
    packs.set("pack-em-signatures", {
      id: "pack-em-signatures",
      title: "Спектральные карты ЭМ и РЧ-полей",
      description: "Библиотека 570+ гармоник приборов, ШИМ-экранов и БП",
      version: "1.2.0",
      category: "em",
      byteLength: emBuf.length,
      buffer: emBuf,
    });

    // 3. Stereo & Radial Optical Calibration LUT Pack
    const distortionLut: Array<{ k: number; grid: number[] }> = [];
    for (let ki = 0; ki <= 35; ki++) {
      const k = Number((ki * 0.01).toFixed(2));
      const coeff = k * 0.42;
      const grid: number[] = [];
      for (let step = 0; step <= 180; step++) {
        const r = step / 180;
        let u = r;
        for (let it = 0; it < 4; it++) {
          u = r / (1 + coeff * u * u);
        }
        grid.push(Number(u.toFixed(5)));
      }
      distortionLut.push({ k, grid });
    }
    const depthGrid: Array<{ normH: number; normY: number; factor: number }> = [];
    for (let hi = 2; hi <= 95; hi++) {
      for (let yi = 5; yi <= 95; yi += 5) {
        const normH = Number((hi / 100).toFixed(2));
        const normY = Number((yi / 100).toFixed(2));
        const factor = Number(((0.48 / normH) * (1.16 - normY * 0.36)).toFixed(3));
        depthGrid.push({ normH, normY, factor });
      }
    }
    const opticsJson = JSON.stringify({
      packId: "pack-optics-lut",
      version: "1.2.0",
      distortionLut,
      depthGrid,
    });
    const opticsBuf = Buffer.from(opticsJson, "utf8");
    packs.set("pack-optics-lut", {
      id: "pack-optics-lut",
      title: "Таблицы оптической калибровки и стерео",
      description: "Предрасчитанные LUT дисторсии линз Cardboard и сетки глубины",
      version: "1.2.0",
      category: "optics",
      byteLength: opticsBuf.length,
      buffer: opticsBuf,
    });

    return packs;
  };

  const serverAssetPacks = buildServerAssetPacks();

  app.get("/api/assets/manifest", (_req, res) => {
    const items = Array.from(serverAssetPacks.values()).map((p) => ({
      id: p.id,
      title: p.title,
      description: p.description,
      version: p.version,
      category: p.category,
      bytes: p.byteLength,
      url: `/api/assets/pack/${p.id}?v=${encodeURIComponent(p.version)}`,
    }));
    res.setHeader("Cache-Control", "no-store");
    res.json({ packs: items });
  });

  app.get("/api/assets/pack/:packId", (req, res) => {
    const pack = serverAssetPacks.get(String(req.params.packId || "").trim());
    if (!pack) {
      res.status(404).json({ error: "Пакет ресурсов не найден." });
      return;
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Length", String(pack.byteLength));
    res.setHeader("X-Pack-Version", pack.version);
    res.setHeader("X-Pack-Bytes", String(pack.byteLength));
    res.setHeader("Cache-Control", "public, max-age=86400");

    // Stream in 16KB slices so browser ReadableStream gets clean incremental byte progress
    const CHUNK_BYTES = 16_384;
    let offset = 0;
    const writeNext = () => {
      while (offset < pack.buffer.length) {
        const end = Math.min(offset + CHUNK_BYTES, pack.buffer.length);
        const slice = pack.buffer.subarray(offset, end);
        offset = end;
        if (!res.write(slice)) {
          res.once("drain", writeNext);
          return;
        }
      }
      res.end();
    };
    writeNext();
  });

  const KILL_SW_SCRIPT = `
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    } catch {}
    try {
      await self.registration.unregister();
    } catch {}
    try {
      const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of list) {
        if (typeof client.navigate === "function") {
          client.navigate(client.url).catch(() => {});
        }
      }
    } catch {}
  })());
});
`;

  if (!isProduction) {
    // Always respond with a valid JS kill-switch to stale /dev-sw.js or /sw.js requests
    // so Chrome immediately unregisters broken previously cached dev service workers.
    app.get(["/dev-sw.js", "/sw.js"], (_req, res) => {
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.setHeader("Service-Worker-Allowed", "/");
      res.status(200).send(KILL_SW_SCRIPT);
    });

    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.get("/dev-sw.js", (_req, res) => {
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.setHeader("Service-Worker-Allowed", "/");
      res.status(200).send(KILL_SW_SCRIPT);
    });

    const distPath = path.resolve(process.cwd(), "dist");
    app.use(
      express.static(distPath, {
        setHeaders(res, filePath) {
          if (filePath.endsWith("index.html") || filePath.endsWith("sw.js")) {
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
          }
        },
      })
    );
    app.get("*", (req, res) => {
      // Never return index.html with 200 OK for missing JS/CSS asset chunks (triggers MIME white screen)
      if (
        req.path.startsWith("/assets/") ||
        /\.(?:js|mjs|css|map|wasm|json|png|svg|ico|webp)$/i.test(req.path)
      ) {
        res.status(404).type("text/plain").send("Not Found");
        return;
      }
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const server = http.createServer(app);
  const wssLive = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const wssMesh = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  server.on("upgrade", (req, socket, head) => {
    // Disable Nagle's algorithm so tiny ping/pong and audio packets flush immediately
    if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") {
      socket.setNoDelay(true);
    }
    const pathname = (req.url || "/").split("?")[0];
    if (pathname === "/live") {
      wssLive.handleUpgrade(req, socket, head, (ws) => {
        wssLive.emit("connection", ws, req);
      });
    } else if (pathname === "/mesh") {
      wssMesh.handleUpgrade(req, socket, head, (ws) => {
        wssMesh.emit("connection", ws, req);
      });
    } else {
      socket.destroy();
    }
  });

  const sanitizeMeshId = (val: unknown, fallback: string, upper = false): string => {
    if (typeof val !== "string") return fallback;
    const cleaned = (upper ? val.toUpperCase() : val).replace(/[^a-zA-Z0-9_-]/g, "");
    return cleaned.length >= 2 ? cleaned.slice(0, 48) : fallback;
  };

  const sanitizeMeshEntities = (raw: unknown): ServerMeshEntity[] => {
    if (!Array.isArray(raw)) return [];
    const out: ServerMeshEntity[] = [];
    for (const item of raw.slice(0, 12)) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const label =
        typeof rec.label === "string" ? rec.label.trim().slice(0, 36) : "";
      if (!label) continue;
      const kind: "person" | "action" | "object" =
        rec.kind === "person" || rec.kind === "action" ? rec.kind : "object";
      const ent: ServerMeshEntity = { label, kind };
      if (typeof rec.distance === "string" && rec.distance.trim()) {
        ent.distance = rec.distance.trim().slice(0, 12);
      }
      if (typeof rec.action === "string" && rec.action.trim()) {
        ent.action = rec.action.trim().slice(0, 36);
      }
      if (typeof rec.matchedName === "string" && rec.matchedName.trim()) {
        ent.matchedName = rec.matchedName.trim().slice(0, 32);
      }
      const clamp01 = (v: unknown): number | undefined => {
        if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
        return Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000;
      };
      const cx = clamp01(rec.cx);
      const cy = clamp01(rec.cy);
      const w = clamp01(rec.w);
      const h = clamp01(rec.h);
      if (cx !== undefined && cy !== undefined) {
        ent.cx = cx;
        ent.cy = cy;
        if (w !== undefined) ent.w = Math.max(0.02, w);
        if (h !== undefined) ent.h = Math.max(0.02, h);
      }
      out.push(ent);
    }
    return out;
  };

  const sanitizePreviewJpg = (raw: unknown, maxLen = 84_000): string | undefined => {
    if (typeof raw !== "string") return undefined;
    if (raw.length > maxLen) return undefined;
    if (/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(raw)) {
      return raw;
    }
    return undefined;
  };

  const broadcastMeshRoom = (roomId: string) => {
    const room = meshRooms.get(roomId);
    if (!room) {
      prevRoomQueueMap.delete(roomId);
      return;
    }
    const now = Date.now();
    const scored = Array.from(room.values()).map((p) => ({
      peer: p,
      score: computePeerScore(p),
    }));
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.peer.nodeId.localeCompare(b.peer.nodeId);
    });
    const leaderNodeId = scored[0]?.peer.nodeId ?? null;

    // Assign up to MAX_ACTIVE_VIDEO_SLOTS (8) real-time video slots by earliest join time (FIFO queue)
    const byJoinOrder = Array.from(room.values()).sort((a, b) => {
      if (a.joinedAtMs !== b.joinedAtMs) return a.joinedAtMs - b.joinedAtMs;
      return a.nodeId.localeCompare(b.nodeId);
    });
    const slotInfoByNode = new Map<
      string,
      { streamStatus: "active" | "queued"; streamSlot: number | null; queuePosition: number | null }
    >();
    const nextQueuedSet = new Set<string>();
    const activeNodeIds: string[] = [];
    byJoinOrder.forEach((p, idx) => {
      if (idx < MAX_ACTIVE_VIDEO_SLOTS) {
        slotInfoByNode.set(p.nodeId, {
          streamStatus: "active",
          streamSlot: idx + 1,
          queuePosition: null,
        });
        activeNodeIds.push(p.nodeId);
      } else {
        const qPos = idx - MAX_ACTIVE_VIDEO_SLOTS + 1;
        slotInfoByNode.set(p.nodeId, {
          streamStatus: "queued",
          streamSlot: null,
          queuePosition: qPos,
        });
        nextQueuedSet.add(p.nodeId);
      }
    });

    const prevQueuedSet = prevRoomQueueMap.get(roomId) ?? new Set<string>();
    prevRoomQueueMap.set(roomId, nextQueuedSet);

    const nodes = scored.map(({ peer: p, score }) => {
      const slotInfo = slotInfoByNode.get(p.nodeId) ?? {
        streamStatus: "active" as const,
        streamSlot: null,
        queuePosition: null,
      };
      return {
        nodeId: p.nodeId,
        roomId: p.roomId,
        name: p.name,
        role: p.role,
        bearingDeg: p.bearingDeg,
        compassDeg: p.compassDeg,
        scene: p.scene,
        entities: p.entities,
        facesCount: p.facesCount,
        batteryPct: p.batteryPct,
        charging: p.charging,
        online: true,
        hasSecondaryCam: p.hasSecondaryCam,
        thermalThrottled: p.thermalThrottled,
        capabilities: p.capabilities,
        bleSummary: p.bleSummary,
        computeScore: score,
        isLeader: p.nodeId === leaderNodeId,
        streamWatchersCount: p.videoSubscribers.size,
        activeTasksCount: p.capabilities?.activeTasks ?? 0,
        streamStatus: slotInfo.streamStatus,
        streamSlot: slotInfo.streamSlot,
        queuePosition: slotInfo.queuePosition,
        joinedAtMs: p.joinedAtMs,
        previewJpg: p.previewJpg,
        updatedAtMs: p.updatedAtMs,
      };
    });

    const payload = JSON.stringify({
      type: "mesh:state",
      roomId,
      leaderNodeId,
      serverTimeMs: now,
      lobby: {
        maxActiveSlots: MAX_ACTIVE_VIDEO_SLOTS,
        activeCount: activeNodeIds.length,
        queueCount: nextQueuedSet.size,
        activeNodeIds,
      },
      nodes,
    });
    for (const peer of room.values()) {
      if (peer.ws.readyState === WebSocket.OPEN) {
        peer.ws.send(payload);
        // Notify any visitor who just got promoted from queue #1 into an active stream slot
        const slotInfo = slotInfoByNode.get(peer.nodeId);
        if (
          prevQueuedSet.has(peer.nodeId) &&
          slotInfo?.streamStatus === "active"
        ) {
          peer.ws.send(
            JSON.stringify({
              type: "mesh:queue-promoted",
              roomId,
              nodeId: peer.nodeId,
              streamSlot: slotInfo.streamSlot,
              ts: now,
            })
          );
        }
      }
    }
  };

  const relayToRoomOrTarget = (
    room: Map<string, ServerMeshPeer>,
    senderNodeId: string,
    targetId: string,
    payload: string
  ) => {
    if (targetId === "all") {
      for (const other of room.values()) {
        if (other.nodeId !== senderNodeId && other.ws.readyState === WebSocket.OPEN) {
          other.ws.send(payload);
        }
      }
    } else {
      const targetPeer = room.get(targetId);
      if (targetPeer && targetPeer.ws.readyState === WebSocket.OPEN) {
        targetPeer.ws.send(payload);
      }
    }
  };

  const meshAliveMap = new WeakMap<WebSocket, boolean>();
  const meshHeartbeatTimer = setInterval(() => {
    for (const client of wssMesh.clients) {
      if (meshAliveMap.get(client) === false) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      meshAliveMap.set(client, false);
      try {
        client.ping();
      } catch {
        // ignore
      }
    }
    // Continuously prune stale peers and empty rooms so preview caches never accumulate
    const staleCutoff = Date.now() - 90_000;
    for (const [roomId, room] of meshRooms.entries()) {
      let pruned = false;
      for (const [nodeId, peer] of room.entries()) {
        if (peer.ws.readyState !== WebSocket.OPEN || peer.updatedAtMs < staleCutoff) {
          peer.previewJpg = undefined;
          room.delete(nodeId);
          for (const remaining of room.values()) {
            remaining.videoSubscribers.delete(nodeId);
          }
          pruned = true;
        }
      }
      if (room.size === 0) {
        meshRooms.delete(roomId);
      } else if (pruned) {
        broadcastMeshRoom(roomId);
      }
    }
  }, 20_000);
  wssMesh.on("close", () => clearInterval(meshHeartbeatTimer));

  wssMesh.on("connection", (ws) => {
    let joinedRoomId = "";
    let joinedNodeId = "";
    meshAliveMap.set(ws, true);
    ws.on("pong", () => {
      meshAliveMap.set(ws, true);
    });

    const leaveCurrentRoom = () => {
      if (!joinedRoomId || !joinedNodeId) return;
      const room = meshRooms.get(joinedRoomId);
      if (room) {
        const existing = room.get(joinedNodeId);
        if (existing && existing.ws === ws) {
          room.delete(joinedNodeId);
          for (const remaining of room.values()) {
            remaining.videoSubscribers.delete(joinedNodeId);
          }
          if (room.size === 0) {
            meshRooms.delete(joinedRoomId);
          } else {
            broadcastMeshRoom(joinedRoomId);
          }
        }
      }
      joinedRoomId = "";
      joinedNodeId = "";
    };

    ws.on("message", (raw) => {
      meshAliveMap.set(ws, true);
      const rawBytes = Buffer.isBuffer(raw)
        ? raw.length
        : Array.isArray(raw)
          ? raw.reduce((acc, b) => acc + b.length, 0)
          : raw.byteLength;
      if (rawBytes > 120_000) return;
      const rawStr = raw.toString();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawStr) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === "mesh:ping") {
        sendJson(ws, { type: "mesh:pong", ts: msg.ts });
        return;
      }

      if (msg.type === "mesh:join") {
        const nextRoomId = sanitizeMeshId(msg.roomId, "OKO-1", true).slice(0, 20);
        const nextNodeId = sanitizeMeshId(
          msg.nodeId,
          `node_${Math.random().toString(36).slice(2, 10)}`
        );

        if (joinedRoomId && (joinedRoomId !== nextRoomId || joinedNodeId !== nextNodeId)) {
          leaveCurrentRoom();
        }

        let room = meshRooms.get(nextRoomId);
        if (!room) {
          room = new Map();
          meshRooms.set(nextRoomId, room);
        }
        if (room.size >= MAX_PEERS_PER_ROOM && !room.has(nextNodeId)) {
          sendJson(ws, {
            type: "mesh:error",
            message: "Комната заполнена (максимум 32 устройства).",
          });
          return;
        }

        joinedRoomId = nextRoomId;
        joinedNodeId = nextNodeId;
        const name =
          typeof msg.name === "string" && msg.name.trim()
            ? msg.name.trim().slice(0, 32)
            : "Устройство";
        const role = parseMeshRole(msg.role);
        const bearingDeg =
          typeof msg.bearingDeg === "number" && Number.isFinite(msg.bearingDeg)
            ? Math.max(-180, Math.min(180, Math.round(msg.bearingDeg)))
            : 0;
        const compassDeg =
          typeof msg.compassDeg === "number" && Number.isFinite(msg.compassDeg)
            ? ((Math.round(msg.compassDeg) % 360) + 360) % 360
            : null;

        const existingSameId = room.get(nextNodeId);
        if (existingSameId && existingSameId.ws !== ws) {
          try {
            existingSameId.ws.terminate();
          } catch {
            // ignore stale socket termination error
          }
        }

        const existingSubscribers = new Set<string>();
        if (existingSameId) {
          for (const subId of existingSameId.videoSubscribers) {
            if (room.has(subId)) existingSubscribers.add(subId);
          }
        }
        room.set(nextNodeId, {
          ws,
          nodeId: nextNodeId,
          roomId: nextRoomId,
          name,
          role,
          bearingDeg,
          compassDeg,
          scene: "",
          entities: [],
          facesCount: 0,
          batteryPct:
            typeof msg.batteryPct === "number" && Number.isFinite(msg.batteryPct)
              ? Math.max(0, Math.min(100, Math.round(msg.batteryPct)))
              : null,
          charging: typeof msg.charging === "boolean" ? msg.charging : null,
          hasSecondaryCam: Boolean(msg.hasSecondaryCam),
          thermalThrottled: Boolean(msg.thermalThrottled),
          capabilities: parseMeshCapabilities(msg.capabilities),
          bleSummary:
            typeof msg.bleSummary === "string" ? msg.bleSummary.trim().slice(0, 80) : undefined,
          videoSubscribers: existingSubscribers,
          joinedAtMs: existingSameId?.joinedAtMs ?? Date.now(),
          updatedAtMs: Date.now(),
        });
        broadcastMeshRoom(nextRoomId);
        return;
      }

      if (msg.type === "mesh:command" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const sender = room?.get(joinedNodeId);
        if (!room || !sender) return;
        const targetId =
          typeof msg.targetNodeId === "string" && msg.targetNodeId.trim()
            ? msg.targetNodeId.trim()
            : "all";

        if (msg.command === "spatial-ping" && msg.args && typeof msg.args === "object") {
          const rawArgs = msg.args as Record<string, unknown>;
          const pingPayload = JSON.stringify({
            type: "mesh:spatial-ping",
            id: sanitizeMeshId(msg.id, `ping_${Date.now()}`),
            fromNodeId: joinedNodeId,
            fromName: sender.name,
            x: typeof rawArgs.x === "number" ? Math.max(0, Math.min(1, rawArgs.x)) : 0.5,
            y: typeof rawArgs.y === "number" ? Math.max(0, Math.min(1, rawArgs.y)) : 0.5,
            label: typeof rawArgs.label === "string" ? rawArgs.label.slice(0, 48) : "Метка",
            ts: Date.now(),
          });
          relayToRoomOrTarget(room, joinedNodeId, targetId, pingPayload);
          return;
        }

        if (msg.command === "locate") {
          const locatePayload = JSON.stringify({
            type: "mesh:locate",
            id: sanitizeMeshId(msg.id, `loc_${Date.now()}`),
            fromNodeId: joinedNodeId,
            fromName: sender.name,
            ts: Date.now(),
          });
          relayToRoomOrTarget(room, joinedNodeId, targetId, locatePayload);
          return;
        }

        if (msg.command !== "optics:set" || !msg.patch || typeof msg.patch !== "object") {
          return;
        }
        const rawPatch = msg.patch as Record<string, unknown>;
        const safePatch: Record<string, unknown> = {};
        if (typeof rawPatch.cardboardMode === "boolean") {
          safePatch.cardboardMode = rawPatch.cardboardMode;
        }
        if (typeof rawPatch.immersionMode === "boolean") {
          safePatch.immersionMode = rawPatch.immersionMode;
        }
        if (
          typeof rawPatch.cardboardEyeGapPx === "number" &&
          Number.isFinite(rawPatch.cardboardEyeGapPx)
        ) {
          safePatch.cardboardEyeGapPx = Math.max(
            0,
            Math.min(140, Math.round(rawPatch.cardboardEyeGapPx))
          );
        }
        if (
          typeof rawPatch.cardboardImmersion === "number" &&
          Number.isFinite(rawPatch.cardboardImmersion)
        ) {
          safePatch.cardboardImmersion = Math.max(
            0,
            Math.min(100, Math.round(rawPatch.cardboardImmersion))
          );
        }
        if (
          typeof rawPatch.eyeSeparationPx === "number" &&
          Number.isFinite(rawPatch.eyeSeparationPx)
        ) {
          safePatch.eyeSeparationPx = Math.max(
            -48,
            Math.min(48, Math.round(rawPatch.eyeSeparationPx))
          );
        }
        if (
          typeof rawPatch.hudConvergencePx === "number" &&
          Number.isFinite(rawPatch.hudConvergencePx)
        ) {
          safePatch.hudConvergencePx = Math.max(
            -24,
            Math.min(32, Math.round(rawPatch.hudConvergencePx))
          );
        }
        if (typeof rawPatch.lensZoom === "number" && Number.isFinite(rawPatch.lensZoom)) {
          safePatch.lensZoom = Math.max(
            0.85,
            Math.min(1.25, Math.round(rawPatch.lensZoom * 100) / 100)
          );
        }
        if (
          typeof rawPatch.stereoDepthScale === "number" &&
          Number.isFinite(rawPatch.stereoDepthScale)
        ) {
          safePatch.stereoDepthScale = Math.max(
            0.4,
            Math.min(2, Math.round(rawPatch.stereoDepthScale * 10) / 10)
          );
        }
        if (
          typeof rawPatch.lensDistortion === "number" &&
          Number.isFinite(rawPatch.lensDistortion)
        ) {
          safePatch.lensDistortion = Math.max(
            0,
            Math.min(0.35, Math.round(rawPatch.lensDistortion * 100) / 100)
          );
        }
        if (
          typeof rawPatch.stereoCameraOffsetPx === "number" &&
          Number.isFinite(rawPatch.stereoCameraOffsetPx)
        ) {
          safePatch.stereoCameraOffsetPx = Math.max(
            0,
            Math.min(20, Math.round(rawPatch.stereoCameraOffsetPx))
          );
        }
        if (Object.keys(safePatch).length === 0) return;

        const cmdPayload = JSON.stringify({
          type: "mesh:command",
          fromNodeId: joinedNodeId,
          fromName: sender.name,
          command: "optics:set",
          patch: safePatch,
        });
        relayToRoomOrTarget(room, joinedNodeId, targetId, cmdPayload);
        return;
      }

      if (msg.type === "mesh:drop" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const sender = room?.get(joinedNodeId);
        if (!room || !sender) return;
        const kind =
          msg.kind === "ocr" || msg.kind === "frame" || msg.kind === "link"
            ? msg.kind
            : "text";
        const text = typeof msg.text === "string" ? msg.text.trim().slice(0, 600) : undefined;
        const rawUrl = typeof msg.url === "string" ? msg.url.trim().slice(0, 400) : "";
        const safeUrl = /^https?:\/\/\S+/i.test(rawUrl) ? rawUrl : undefined;
        const imageJpg = sanitizePreviewJpg(msg.imageJpg, 84_000);
        if (!text && !safeUrl && !imageJpg) return;

        const targetId =
          typeof msg.targetNodeId === "string" && msg.targetNodeId.trim()
            ? msg.targetNodeId.trim()
            : "all";
        const dropPayload = JSON.stringify({
          type: "mesh:drop",
          id: sanitizeMeshId(msg.id, `drop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
          seq: typeof msg.seq === "number" ? msg.seq : undefined,
          fromNodeId: joinedNodeId,
          fromName: sender.name,
          targetNodeId: targetId,
          kind,
          text,
          url: safeUrl,
          imageJpg,
          ts: Date.now(),
        });
        relayToRoomOrTarget(room, joinedNodeId, targetId, dropPayload);
        return;
      }

      if (msg.type === "mesh:task" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const sender = room?.get(joinedNodeId);
        if (!room || !sender) return;
        const kind =
          msg.kind === "watch" ||
          msg.kind === "hd-snap" ||
          msg.kind === "ai-detect" ||
          msg.kind === "locate" ||
          msg.kind === "cross-search"
            ? msg.kind
            : "ai-detect";
        const targetId =
          typeof msg.targetNodeId === "string" && msg.targetNodeId.trim()
            ? msg.targetNodeId.trim()
            : "all";
        const taskPayload = JSON.stringify({
          type: "mesh:task",
          id: sanitizeMeshId(msg.id, `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
          fromNodeId: joinedNodeId,
          fromName: sender.name,
          targetNodeId: targetId,
          kind,
          query: typeof msg.query === "string" ? msg.query.trim().slice(0, 240) : undefined,
          imageJpg: sanitizePreviewJpg(msg.imageJpg, 84_000),
          ts: Date.now(),
        });
        relayToRoomOrTarget(room, joinedNodeId, targetId, taskPayload);
        return;
      }

      if (msg.type === "mesh:task-result" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const sender = room?.get(joinedNodeId);
        if (!room || !sender) return;
        const taskId = sanitizeMeshId(msg.taskId, "");
        if (!taskId) return;
        const targetId =
          typeof msg.targetNodeId === "string" && msg.targetNodeId.trim()
            ? msg.targetNodeId.trim()
            : "all";
        const resultPayload = JSON.stringify({
          type: "mesh:task-result",
          taskId,
          fromNodeId: joinedNodeId,
          fromName: sender.name,
          status: msg.status === "error" ? "error" : "done",
          resultText:
            typeof msg.resultText === "string"
              ? msg.resultText.trim().slice(0, 4096)
              : undefined,
          resultImageJpg: sanitizePreviewJpg(msg.resultImageJpg, 84_000),
          ts: Date.now(),
        });
        relayToRoomOrTarget(room, joinedNodeId, targetId, resultPayload);
        return;
      }

      if (msg.type === "mesh:cross-search" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const sender = room?.get(joinedNodeId);
        if (!room || !sender) return;
        const query = typeof msg.query === "string" ? msg.query.trim().slice(0, 160) : "";
        if (!query) return;
        const searchId = sanitizeMeshId(msg.searchId, `cs_${Date.now()}`);
        const searchPayload = JSON.stringify({
          type: "mesh:cross-search",
          searchId,
          fromNodeId: joinedNodeId,
          fromName: sender.name,
          query,
          ts: Date.now(),
        });
        relayToRoomOrTarget(room, joinedNodeId, "all", searchPayload);
        return;
      }

      if (msg.type === "mesh:cross-search-result" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const sender = room?.get(joinedNodeId);
        if (!room || !sender) return;
        const targetId = typeof msg.targetNodeId === "string" ? msg.targetNodeId.trim() : "";
        const searchId = sanitizeMeshId(msg.searchId, "");
        if (!targetId || !searchId) return;
        const hitPayload = JSON.stringify({
          type: "mesh:cross-search-result",
          searchId,
          nodeId: joinedNodeId,
          nodeName: sender.name,
          matchText:
            typeof msg.matchText === "string" ? msg.matchText.trim().slice(0, 280) : "",
          imageJpg: sanitizePreviewJpg(msg.imageJpg, 64_000),
          entities: sanitizeMeshEntities(msg.entities),
          ts: Date.now(),
        });
        relayToRoomOrTarget(room, joinedNodeId, targetId, hitPayload);
        return;
      }

      if (msg.type === "mesh:memory-sync" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const sender = room?.get(joinedNodeId);
        if (!room || !sender || !msg.bundle || typeof msg.bundle !== "object") return;
        const rawB = msg.bundle as Record<string, unknown>;
        const safeBundle: Record<string, unknown> = {
          msgId: sanitizeMeshId(rawB.msgId, `ms_${Date.now()}`),
          ts: Date.now(),
        };

        if (Array.isArray(rawB.people)) {
          safeBundle.people = rawB.people
            .slice(0, 24)
            .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
            .map((p) => ({
              id: sanitizeMeshId(p.id, `p_${Date.now()}`),
              ownerId: typeof p.ownerId === "string" ? p.ownerId.slice(0, 64) : "swarm",
              name: typeof p.name === "string" ? p.name.trim().slice(0, 64) : "",
              role: typeof p.role === "string" ? p.role.trim().slice(0, 80) : "",
              appearance: typeof p.appearance === "string" ? p.appearance.trim().slice(0, 220) : "",
              notes: typeof p.notes === "string" ? p.notes.trim().slice(0, 300) : "",
              tags: Array.isArray(p.tags)
                ? p.tags.filter((t): t is string => typeof t === "string").slice(0, 10)
                : [],
              createdAtMs: typeof p.createdAtMs === "number" ? p.createdAtMs : Date.now(),
              updatedAtMs: typeof p.updatedAtMs === "number" ? p.updatedAtMs : Date.now(),
            }))
            .filter((p) => Boolean(p.name));
        }

        if (Array.isArray(rawB.memories)) {
          const ALLOWED_CATS = new Set(["fact", "note", "location", "task"]);
          safeBundle.memories = rawB.memories
            .slice(0, 32)
            .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
            .map((m) => ({
              id: sanitizeMeshId(m.id, `m_${Date.now()}`),
              ownerId: typeof m.ownerId === "string" ? m.ownerId.slice(0, 64) : "swarm",
              title: typeof m.title === "string" ? m.title.trim().slice(0, 80) : "",
              content: typeof m.content === "string" ? m.content.trim().slice(0, 320) : "",
              category:
                typeof m.category === "string" && ALLOWED_CATS.has(m.category)
                  ? m.category
                  : "note",
              createdAtMs: typeof m.createdAtMs === "number" ? m.createdAtMs : Date.now(),
              updatedAtMs: typeof m.updatedAtMs === "number" ? m.updatedAtMs : Date.now(),
            }))
            .filter((m) => Boolean(m.title || m.content));
        }

        if (Array.isArray(rawB.aliases)) {
          safeBundle.aliases = rawB.aliases
            .slice(0, 32)
            .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object"))
            .map((a) => ({
              rawKey: typeof a.rawKey === "string" ? a.rawKey.trim().slice(0, 48) : "",
              rawLabel: typeof a.rawLabel === "string" ? a.rawLabel.trim().slice(0, 48) : "",
              customLabel:
                typeof a.customLabel === "string" ? a.customLabel.trim().slice(0, 48) : "",
              kind: typeof a.kind === "string" ? a.kind.slice(0, 16) : undefined,
              notes: typeof a.notes === "string" ? a.notes.trim().slice(0, 160) : undefined,
              color: typeof a.color === "string" ? a.color.trim().slice(0, 20) : undefined,
              segmented: typeof a.segmented === "boolean" ? a.segmented : undefined,
              updatedAtMs: typeof a.updatedAtMs === "number" ? a.updatedAtMs : Date.now(),
            }))
            .filter((a) => Boolean(a.rawLabel && a.customLabel));
        }

        if (Array.isArray(rawB.tombstones)) {
          safeBundle.tombstones = rawB.tombstones
            .slice(0, 32)
            .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
            .map((t) => ({
              id: typeof t.id === "string" ? t.id.trim().slice(0, 64) : "",
              kind:
                t.kind === "person" || t.kind === "memory" || t.kind === "alias"
                  ? t.kind
                  : "memory",
              deletedAtMs: typeof t.deletedAtMs === "number" ? t.deletedAtMs : Date.now(),
            }))
            .filter((t) => Boolean(t.id));
        }

        const syncPayload = JSON.stringify({
          type: "mesh:memory-sync",
          fromNodeId: joinedNodeId,
          fromName: sender.name,
          bundle: safeBundle,
          ts: Date.now(),
        });
        relayToRoomOrTarget(room, joinedNodeId, "all", syncPayload);
        return;
      }

      if (msg.type === "mesh:stream-sub" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const sender = room?.get(joinedNodeId);
        const targetId =
          typeof msg.targetNodeId === "string" ? msg.targetNodeId.trim() : "";
        if (!room || !sender || !targetId || targetId === joinedNodeId) return;
        const targetPeer = room.get(targetId);
        if (!targetPeer) return;
        const subscribed = msg.subscribed !== false;
        const hadSub = targetPeer.videoSubscribers.has(joinedNodeId);
        if (subscribed) {
          targetPeer.videoSubscribers.add(joinedNodeId);
        } else {
          targetPeer.videoSubscribers.delete(joinedNodeId);
        }
        if (targetPeer.ws.readyState === WebSocket.OPEN) {
          targetPeer.ws.send(
            JSON.stringify({
              type: "mesh:stream-sub",
              fromNodeId: joinedNodeId,
              fromName: sender.name,
              subscribed,
              watchersCount: targetPeer.videoSubscribers.size,
            })
          );
        }
        if (hadSub !== subscribed) {
          broadcastMeshRoom(joinedRoomId);
        }
        return;
      }

      if (
        (msg.type === "mesh:rtc-offer" ||
          msg.type === "mesh:rtc-answer" ||
          msg.type === "mesh:rtc-ice" ||
          msg.type === "mesh:rtc-request") &&
        joinedRoomId &&
        joinedNodeId
      ) {
        const room = meshRooms.get(joinedRoomId);
        const sender = room?.get(joinedNodeId);
        const targetId =
          typeof msg.targetNodeId === "string" ? msg.targetNodeId.trim() : "";
        if (!room || !sender || !targetId || targetId === joinedNodeId) return;
        const targetPeer = room.get(targetId);
        if (!targetPeer || targetPeer.ws.readyState !== WebSocket.OPEN) return;
        targetPeer.ws.send(
          JSON.stringify({
            type: msg.type,
            fromNodeId: joinedNodeId,
            fromName: sender.name,
            payload: msg.payload ?? null,
          })
        );
        return;
      }

      if (msg.type === "mesh:message" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const sender = room?.get(joinedNodeId);
        if (!room || !sender) return;
        const cleanMsg =
          typeof msg.message === "string" ? msg.message.trim().slice(0, 320) : "";
        if (!cleanMsg) return;
        const speakAloud = msg.speakAloud !== false;
        const targetId =
          typeof msg.targetNodeId === "string" && msg.targetNodeId.trim()
            ? msg.targetNodeId.trim()
            : "all";
        const clientMsgId =
          typeof msg.id === "string" && /^[a-zA-Z0-9_-]{4,64}$/.test(msg.id)
            ? msg.id
            : `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const msgPayload = JSON.stringify({
          type: "mesh:message",
          id: clientMsgId,
          fromNodeId: joinedNodeId,
          fromName: sender.name,
          message: cleanMsg,
          speakAloud,
          ts: Date.now(),
        });
        relayToRoomOrTarget(room, joinedNodeId, targetId, msgPayload);
        return;
      }

      if (msg.type === "mesh:knowledge" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const sender = room?.get(joinedNodeId);
        if (!room || !sender || !msg.knowledge || typeof msg.knowledge !== "object") {
          return;
        }
        const rawK = msg.knowledge as Record<string, unknown>;
        const safeKnowledge: {
          aliases?: Array<{
            rawKey?: string;
            rawLabel: string;
            customLabel: string;
            customKind?: string;
            notes?: string;
            color?: string;
            segmented?: boolean;
          }>;
          person?: {
            name: string;
            role?: string;
            appearance?: string;
          };
        } = {};
        const ALLOWED_KINDS = new Set([
          "person",
          "object",
          "action",
          "device",
          "text",
          "hazard",
        ]);
        const ALLOWED_COLORS = new Set([
          "emerald",
          "cyan",
          "amber",
          "rose",
          "violet",
        ]);
        if (Array.isArray(rawK.aliases)) {
          const safeAliases = [];
          for (const item of rawK.aliases.slice(0, 16)) {
            if (!item || typeof item !== "object") continue;
            const a = item as Record<string, unknown>;
            const rawLabel =
              typeof a.rawLabel === "string" ? a.rawLabel.trim().slice(0, 48) : "";
            const customLabel =
              typeof a.customLabel === "string"
                ? a.customLabel.trim().slice(0, 48)
                : "";
            if (!rawLabel || !customLabel) continue;
            safeAliases.push({
              rawKey:
                typeof a.rawKey === "string" ? a.rawKey.trim().slice(0, 48) : undefined,
              rawLabel,
              customLabel,
              customKind:
                typeof a.customKind === "string" && ALLOWED_KINDS.has(a.customKind)
                  ? a.customKind
                  : undefined,
              notes:
                typeof a.notes === "string" ? a.notes.trim().slice(0, 160) : undefined,
              color:
                typeof a.color === "string" && ALLOWED_COLORS.has(a.color)
                  ? a.color
                  : undefined,
              segmented:
                typeof a.segmented === "boolean" ? a.segmented : undefined,
            });
          }
          if (safeAliases.length > 0) {
            safeKnowledge.aliases = safeAliases;
          }
        }
        if (rawK.person && typeof rawK.person === "object") {
          const p = rawK.person as Record<string, unknown>;
          const name = typeof p.name === "string" ? p.name.trim().slice(0, 64) : "";
          if (name) {
            safeKnowledge.person = {
              name,
              role:
                typeof p.role === "string" ? p.role.trim().slice(0, 80) : undefined,
              appearance:
                typeof p.appearance === "string"
                  ? p.appearance.trim().slice(0, 180)
                  : undefined,
            };
          }
        }
        if (!safeKnowledge.aliases && !safeKnowledge.person) return;
        const kPayload = JSON.stringify({
          type: "mesh:knowledge",
          fromNodeId: joinedNodeId,
          fromName: sender.name,
          knowledge: safeKnowledge,
          ts: Date.now(),
        });
        relayToRoomOrTarget(room, joinedNodeId, "all", kPayload);
        return;
      }

      if (msg.type === "mesh:frame" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const peer = room?.get(joinedNodeId);
        if (!peer) return;
        const safePreview = sanitizePreviewJpg(msg.previewJpg, 64_000);
        if (!safePreview) return;
        const now = Date.now();
        peer.previewJpg = safePreview;
        peer.updatedAtMs = now;
        if (peer.videoSubscribers.size === 0) {
          return;
        }
        const framePayload = JSON.stringify({
          type: "mesh:frame",
          nodeId: joinedNodeId,
          previewJpg: safePreview,
          updatedAtMs: now,
        });
        for (const subId of peer.videoSubscribers) {
          if (subId === joinedNodeId) continue;
          const target = room!.get(subId);
          if (target && target.ws.readyState === WebSocket.OPEN) {
            target.ws.send(framePayload);
          }
        }
        return;
      }

      if (msg.type === "mesh:update" && joinedRoomId && joinedNodeId) {
        const room = meshRooms.get(joinedRoomId);
        const peer = room?.get(joinedNodeId);
        if (!peer) return;

        if (typeof msg.name === "string" && msg.name.trim()) {
          peer.name = msg.name.trim().slice(0, 32);
        }
        if (
          msg.role === "sensor" ||
          msg.role === "viewer" ||
          msg.role === "compute" ||
          msg.role === "beacon"
        ) {
          peer.role = msg.role;
        }
        if (typeof msg.bearingDeg === "number" && Number.isFinite(msg.bearingDeg)) {
          peer.bearingDeg = Math.max(-180, Math.min(180, Math.round(msg.bearingDeg)));
        }
        if (typeof msg.compassDeg === "number" && Number.isFinite(msg.compassDeg)) {
          peer.compassDeg = ((Math.round(msg.compassDeg) % 360) + 360) % 360;
        } else if (msg.compassDeg === null) {
          peer.compassDeg = null;
        }
        if (typeof msg.scene === "string") {
          peer.scene = msg.scene.trim().slice(0, 140);
        }
        if (msg.entities !== undefined) {
          peer.entities = sanitizeMeshEntities(msg.entities);
        }
        if (typeof msg.facesCount === "number" && Number.isFinite(msg.facesCount)) {
          peer.facesCount = Math.max(0, Math.min(10, Math.round(msg.facesCount)));
        }
        if (typeof msg.batteryPct === "number" && Number.isFinite(msg.batteryPct)) {
          peer.batteryPct = Math.max(0, Math.min(100, Math.round(msg.batteryPct)));
        }
        if (typeof msg.charging === "boolean") {
          peer.charging = msg.charging;
        }
        if (typeof msg.hasSecondaryCam === "boolean") {
          peer.hasSecondaryCam = msg.hasSecondaryCam;
        }
        if (typeof msg.thermalThrottled === "boolean") {
          peer.thermalThrottled = msg.thermalThrottled;
        }
        if (msg.capabilities && typeof msg.capabilities === "object") {
          peer.capabilities = parseMeshCapabilities(msg.capabilities);
        }
        if (typeof msg.bleSummary === "string") {
          peer.bleSummary = msg.bleSummary.trim().slice(0, 80);
        }
        if (msg.previewJpg === "") {
          peer.previewJpg = undefined;
        } else {
          const safePreview = sanitizePreviewJpg(msg.previewJpg, 64_000);
          if (safePreview) {
            peer.previewJpg = safePreview;
          }
        }
        peer.updatedAtMs = Date.now();
        broadcastMeshRoom(joinedRoomId);
      }
    });

    ws.on("close", leaveCurrentRoom);
    ws.on("error", leaveCurrentRoom);
  });

  wssLive.on("connection", (clientWs, req) => {
    let querySessionId = "";
    try {
      const parsedUrl = new URL(req.url || "/live", "http://localhost");
      querySessionId = parsedUrl.searchParams.get("sessionId") || "";
    } catch {
      querySessionId = "";
    }
    const defaultSessionId = sanitizeSessionId(
      querySessionId,
      `live_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    );

    let liveSession: Awaited<LiveConnectReturn> | null = null;
    let registeredSessionId = "";
    let isClosing = false;
    let connecting = false;
    let lastContextUpdateMs = 0;
    let lastVideoForwardedMs = 0;
    let pauseVideoUntilMs = 0;
    let lastSentSystemSnapshot = "";
    let messageQueue: Array<{ msg: Record<string, unknown>; enqueuedAt: number }> = [];

    const closeSession = () => {
      if (isClosing) return;
      isClosing = true;
      messageQueue = [];
      lastSentSystemSnapshot = "";
      if (registeredSessionId) {
        const current = activeLiveSessions.get(registeredSessionId);
        if (current && current.session === liveSession) {
          activeLiveSessions.delete(registeredSessionId);
        }
        registeredSessionId = "";
      }
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // ignore close errors
        }
        liveSession = null;
      }
    };

    const connectToGemini = async (options: {
      voiceName?: string;
      memorySnapshot?: string;
      sessionId?: string;
      resumeHandle?: string;
      resumeContext?: string;
    }) => {
      if (connecting || liveSession || isClosing) return;
      const effectiveSessionId = sanitizeSessionId(
        options.sessionId,
        defaultSessionId
      );
      const sessionCtx = getOrCreateSessionContext(effectiveSessionId);
      if (!sessionCtx) {
        sendJson(clientWs, {
          type: "error",
          message: "Ключ GEMINI_API_KEY не задан на сервере.",
        });
        clientWs.close(1011, "Missing API key");
        return;
      }

      connecting = true;
      const voiceName =
        options.voiceName && ALLOWED_VOICES.has(options.voiceName)
          ? options.voiceName
          : "Zephyr";

      const resumeHandle =
        typeof options.resumeHandle === "string" && options.resumeHandle.trim().length > 0
          ? options.resumeHandle.trim()
          : undefined;
      const resumeContext =
        typeof options.resumeContext === "string" && options.resumeContext.trim().length > 0
          ? options.resumeContext.trim().slice(0, 600)
          : "";
      const baseInstruction = buildSystemInstruction(options.memorySnapshot || "");
      const systemInstruction = resumeContext
        ? `${baseInstruction}\n\nКонтекст разговора до переподключения (продолжай без повторного приветствия):\n${resumeContext}`
        : baseInstruction;

      const connectWithCurrentKey = () =>
        sessionCtx.liveAi.live.connect({
          model: "gemini-4-live",
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
            contextWindowCompression: {
              triggerTokens: "8000",
              slidingWindow: {
                targetTokens: "4000",
              },
            },
            realtimeInputConfig: {
              automaticActivityDetection: {
                startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
                endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
                prefixPaddingMs: 80,
                silenceDurationMs: 280,
              },
            },
            systemInstruction,
            tools: [
              {
                functionDeclarations: [
                  rememberPersonTool,
                  rememberFactTool,
                  recallMemoriesTool,
                  forgetMemoryTool,
                  inspectMainCameraTool,
                  inspectExternalCamerasTool,
                  adjustCardboardOpticsTool,
                  controlAppSettingsTool,
                  sendDeviceMessageTool,
                  renameOrUpdateLabelTool,
                  highlightOrSegmentObjectTool,
                  annotateVideoFrameTool,
                ],
              },
            ],
          },
          callbacks: {
            onopen: () => {
              sendJson(clientWs, { type: "ready", voiceName });
            },
            onmessage: (message: LiveServerMessage) => {
              if (isClosing) return;
              const serverContent = message.serverContent;

              if (serverContent?.interrupted) {
                sendJson(clientWs, { type: "interrupted" });
              }

              if (serverContent?.interimInputTranscription?.text) {
                const until = Date.now() + 2500;
                pauseVideoUntilMs = until;
                const entry = registeredSessionId
                  ? activeLiveSessions.get(registeredSessionId)
                  : undefined;
                if (entry) entry.pauseVideoUntilMs = until;
                sendJson(clientWs, {
                  type: "interim_input_transcript",
                  text: serverContent.interimInputTranscription.text,
                  finished: Boolean(serverContent.interimInputTranscription.finished),
                });
              }

              if (serverContent?.inputTranscription?.text) {
                const until = Date.now() + 2500;
                pauseVideoUntilMs = until;
                const entry = registeredSessionId
                  ? activeLiveSessions.get(registeredSessionId)
                  : undefined;
                if (entry) entry.pauseVideoUntilMs = until;
                sendJson(clientWs, {
                  type: "input_transcript",
                  text: serverContent.inputTranscription.text,
                  finished: Boolean(serverContent.inputTranscription.finished),
                });
              }

              if (serverContent?.outputTranscription?.text) {
                pauseVideoUntilMs = 0;
                const entry = registeredSessionId
                  ? activeLiveSessions.get(registeredSessionId)
                  : undefined;
                if (entry) entry.pauseVideoUntilMs = 0;
                sendJson(clientWs, {
                  type: "output_transcript",
                  text: serverContent.outputTranscription.text,
                  finished: Boolean(serverContent.outputTranscription.finished),
                });
              }

              for (const part of serverContent?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data && clientWs.bufferedAmount <= 128_000) {
                  pauseVideoUntilMs = 0;
                  const entry = registeredSessionId
                    ? activeLiveSessions.get(registeredSessionId)
                    : undefined;
                  if (entry) entry.pauseVideoUntilMs = 0;
                  sendJson(clientWs, {
                    type: "audio",
                    data: part.inlineData.data,
                  });
                }
              }

              if (serverContent?.turnComplete) {
                sendJson(clientWs, { type: "turn_complete" });
              }

              if (message.sessionResumptionUpdate?.newHandle && message.sessionResumptionUpdate.resumable !== false) {
                sendJson(clientWs, {
                  type: "resumption_handle",
                  handle: message.sessionResumptionUpdate.newHandle,
                });
              }

              const calls = message.toolCall?.functionCalls;
              if (calls && calls.length > 0) {
                const cameraCalls = calls.filter((c) => c.name === "inspect_main_camera");
                const annotateCalls = calls.filter((c) => c.name === "annotate_video_frame");
                const clientCalls = calls.filter(
                  (c) => c.name !== "inspect_main_camera" && c.name !== "annotate_video_frame"
                );

                if (annotateCalls.length > 0) {
                  void (async () => {
                    const cached = isolatedVisionCache.get(effectiveSessionId);
                    const responses: Array<{
                      id?: string;
                      name?: string;
                      response: Record<string, unknown>;
                    }> = [];

                    for (const call of annotateCalls) {
                      const query =
                        typeof call.args?.query === "string"
                          ? call.args.query.trim().slice(0, 180)
                          : "";
                      const modeRaw =
                        typeof call.args?.mode === "string" ? call.args.mode : "object";
                      if (modeRaw === "clear") {
                        sendJson(clientWs, {
                          type: "spatial_annotations",
                          action: "clear",
                          items: [],
                          summary: "Рамки и текст очищены",
                        });
                        responses.push({
                          id: call.id,
                          name: call.name,
                          response: { ok: true, cleared: true },
                        });
                        continue;
                      }
                      const mode: "object" | "text" | "highlight" =
                        modeRaw === "text" || modeRaw === "highlight"
                          ? modeRaw
                          : "object";
                      const color =
                        typeof call.args?.color === "string"
                          ? call.args.color.trim()
                          : undefined;

                      if (cached?.data && Date.now() - cached.updatedAtMs < 30_000) {
                        try {
                          const result = await runFrameAnnotation(
                            sessionCtx,
                            cached.data,
                            query,
                            mode,
                            color
                          );
                          sendJson(clientWs, {
                            type: "spatial_annotations",
                            action: "set",
                            summary: result.summary,
                            items: result.items,
                          });
                          responses.push({
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: true,
                              count: result.items.length,
                              summary: result.summary,
                              items: result.items.map((it) => ({
                                label: it.label,
                                ocrText: it.ocrText,
                                style: it.style,
                              })),
                            },
                          });
                        } catch (annErr) {
                          responses.push({
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              error:
                                annErr instanceof Error
                                  ? annErr.message
                                  : "Не удалось выделить объект в потоке.",
                            },
                          });
                        }
                      } else {
                        responses.push({
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: false,
                            error: "Нет свежего кадра камеры для выделения.",
                          },
                        });
                      }
                    }

                    if (!isClosing && liveSession) {
                      try {
                        liveSession.sendToolResponse({ functionResponses: responses });
                      } catch {
                        // ignore closed session
                      }
                    }
                  })();
                }

                if (cameraCalls.length > 0) {
                  void (async () => {
                    const cached = isolatedVisionCache.get(effectiveSessionId);
                    const responses: Array<{
                      id?: string;
                      name?: string;
                      response: Record<string, unknown>;
                    }> = [];
                    const maxCameraKeys = Math.max(1, getConfiguredApiKeys().length);
                    for (const call of cameraCalls) {
                      const question =
                        typeof call.args?.question === "string" && call.args.question.trim()
                          ? call.args.question.trim()
                          : "Кратко опиши, что сейчас видно на камере (1–2 коротких предложения на русском).";
                      if (cached?.data && Date.now() - cached.updatedAtMs < 30_000) {
                        let described = "";
                        for (let attempt = 0; attempt < maxCameraKeys; attempt++) {
                          try {
                            const inter = await sessionCtx.ai.interactions.create({
                              model: "gemini-3.5-flash-lite",
                              store: false,
                              input: [
                                { type: "image", mime_type: "image/jpeg", data: cached.data },
                                { type: "text", text: question },
                              ],
                            });
                            described =
                              inter.output_text?.trim() ||
                              cached.sceneSummary ||
                              "Кадр получен, но явных деталей не разобрать.";
                            break;
                          } catch (camErr) {
                            if (
                              isRateLimitError(camErr) &&
                              rotateSessionApiKey(sessionCtx, parseRetryAfterMs(camErr))
                            ) {
                              continue;
                            }
                            break;
                          }
                        }
                        if (described) {
                          responses.push({
                            id: call.id,
                            name: call.name,
                            response: { ok: true, description: described },
                          });
                          continue;
                        }
                      }
                      responses.push({
                        id: call.id,
                        name: call.name,
                        response: {
                          ok: true,
                          description:
                            cached?.sceneSummary ||
                            "Свежего кадра в кэше пока нет, но поток камеры работает.",
                        },
                      });
                    }
                    if (!isClosing && liveSession) {
                      try {
                        liveSession.sendToolResponse({ functionResponses: responses });
                      } catch {
                        // ignore closed session
                      }
                    }
                  })();
                }

                if (clientCalls.length > 0) {
                  sendJson(clientWs, {
                    type: "tool_call",
                    calls: clientCalls.map((call) => ({
                      id: call.id,
                      name: call.name,
                      args: call.args ?? {},
                    })),
                  });
                }
              }
            },
            onerror: (err: unknown) => {
              const msg =
                err instanceof Error ? err.message : "Ошибка соединения с Gemini Live.";
              if (
                isRateLimitError(err) &&
                rotateSessionApiKey(sessionCtx, parseRetryAfterMs(err))
              ) {
                sendJson(clientWs, {
                  type: "key_swapped_reconnect",
                  keySlot: sessionCtx.keyIndex + 1,
                  totalKeys: getConfiguredApiKeys().length,
                });
                closeSession();
                return;
              }
              sendJson(clientWs, { type: "error", message: msg });
            },
            onclose: (event: unknown) => {
              if (isClosing) return;
              const reason =
                typeof event === "object" &&
                event !== null &&
                "reason" in event &&
                typeof (event as { reason?: unknown }).reason === "string"
                  ? (event as { reason: string }).reason
                  : "";
              if (
                /429|quota|limit|resource_exhausted|capacity|billing/i.test(reason) &&
                rotateSessionApiKey(sessionCtx, 65_000)
              ) {
                sendJson(clientWs, {
                  type: "key_swapped_reconnect",
                  keySlot: sessionCtx.keyIndex + 1,
                  totalKeys: getConfiguredApiKeys().length,
                });
                closeSession();
                return;
              }
              sendJson(clientWs, { type: "closed", reason });
              closeSession();
            },
          },
        });

      try {
        const keyTotal = Math.max(1, getConfiguredApiKeys().length);
        let session: Awaited<LiveConnectReturn> | null = null;
        let lastConnectErr: unknown = null;
        for (let attempt = 0; attempt < keyTotal; attempt++) {
          try {
            session = await connectWithCurrentKey();
            break;
          } catch (connErr) {
            lastConnectErr = connErr;
            if (
              isRateLimitError(connErr) &&
              rotateSessionApiKey(sessionCtx, parseRetryAfterMs(connErr))
            ) {
              continue;
            }
            throw connErr;
          }
        }
        if (!session) {
          throw lastConnectErr ?? new Error("Не удалось подключиться к лайв-модели Gemini.");
        }

        if (isClosing) {
          session.close();
          return;
        }

        lastSentSystemSnapshot = (options.memorySnapshot || "").slice(0, 3500);
        liveSession = session;
        registeredSessionId = effectiveSessionId;
        activeLiveSessions.set(effectiveSessionId, {
          session,
          lastVideoForwardedMs: 0,
          pauseVideoUntilMs: 0,
        });
        sendJson(clientWs, { type: "connected", voiceName });

        // Drain only fresh real-time audio received within the last second during handshake
        const now = Date.now();
        const pending = messageQueue;
        messageQueue = [];
        for (const item of pending) {
          if (now - item.enqueuedAt <= 1000) {
            dispatchClientMessage(session, item.msg);
          }
        }
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Не удалось подключиться к лайв-модели Gemini.";
        console.error("Gemini Live connect error:", err);
        sendJson(clientWs, { type: "error", message });
        closeSession();
        clientWs.close(1011, "Live connect failed");
      } finally {
        connecting = false;
      }
    };

    const dispatchClientMessage = (
      session: Awaited<LiveConnectReturn>,
      msg: Record<string, unknown>
    ) => {
      try {
        switch (msg.type) {
          case "audio": {
            if (typeof msg.data === "string" && msg.data.length > 0) {
              session.sendRealtimeInput({
                audio: { data: msg.data, mimeType: "audio/pcm;rate=16000" },
              });
            }
            break;
          }
          case "audio_stream_end": {
            session.sendRealtimeInput({ audioStreamEnd: true });
            break;
          }
          case "video": {
            // Keep video frames strictly in isolatedVisionCache so audio WS cache stays 100% pure speech
            if (typeof msg.data === "string" && msg.data.length > 0 && msg.data.length <= 150_000 && registeredSessionId) {
              const prev = isolatedVisionCache.get(registeredSessionId);
              isolatedVisionCache.set(registeredSessionId, {
                data: msg.data,
                updatedAtMs: Date.now(),
                sceneSummary: prev?.sceneSummary ?? "",
              });
              lastVideoForwardedMs = Date.now();
            }
            break;
          }
          case "text": {
            if (typeof msg.text === "string" && msg.text.trim().length > 0) {
              session.sendRealtimeInput({ text: msg.text.trim() });
            }
            break;
          }
          case "tool_response": {
            if (Array.isArray(msg.responses)) {
              session.sendToolResponse({
                functionResponses: msg.responses.map((item) => {
                  const r = item as {
                    id?: string;
                    name?: string;
                    response?: Record<string, unknown>;
                  };
                  return {
                    id: r.id,
                    name: r.name,
                    response: r.response ?? { ok: true },
                  };
                }),
              });
            }
            break;
          }
          case "context_update": {
            // Updating systemInstruction invalidates Gemini Live's prefix cache — rate-limit strictly
            const now = Date.now();
            if (now - lastContextUpdateMs < 15_000) break;
            if (typeof msg.memorySnapshot !== "string") break;
            const snapshot = msg.memorySnapshot.slice(0, 10000);
            if (!snapshot || snapshot === lastSentSystemSnapshot) break;
            lastContextUpdateMs = now;
            lastSentSystemSnapshot = snapshot;
            const maybeSendUpdate = (
              session as unknown as {
                sendContextUpdate?: (payload: { systemInstruction: string }) => void;
              }
            ).sendContextUpdate;
            if (typeof maybeSendUpdate === "function") {
              maybeSendUpdate.call(session, {
                systemInstruction: buildSystemInstruction(snapshot),
              });
            }
            break;
          }
          default:
            break;
        }
      } catch (err) {
        console.error("Failed forwarding message to Gemini Live:", err);
      }
    };

    clientWs.on("message", (raw, isBinary) => {
      // Zero-JSON binary PCM16 audio fast-path (native C++ base64, ~45% less uplink bandwidth)
      if (isBinary) {
        const buf = Buffer.isBuffer(raw)
          ? raw
          : Buffer.from(raw as ArrayBuffer);
        if (buf.length === 0 || buf.length > 32_000) return;
        if (liveSession) {
          try {
            liveSession.sendRealtimeInput({
              audio: {
                data: buf.toString("base64"),
                mimeType: "audio/pcm;rate=16000",
              },
            });
          } catch (err) {
            console.error("Failed forwarding binary audio to Gemini Live:", err);
          }
        } else {
          if (messageQueue.length >= 4) {
            messageQueue.shift();
          }
          messageQueue.push({
            msg: { type: "audio", data: buf.toString("base64") },
            enqueuedAt: Date.now(),
          });
        }
        return;
      }

      const rawByteLen = Buffer.isBuffer(raw)
        ? raw.length
        : Array.isArray(raw)
          ? raw.reduce((acc, b) => acc + b.length, 0)
          : raw.byteLength;
      if (rawByteLen === 0 || rawByteLen > 200_000) return;
      const rawStr = raw.toString();
      // Ultra-fast 8-byte text ping/pong path ("p:<ts>" -> "q:<ts>") — zero JSON parsing
      if (
        rawStr.length <= 32 &&
        rawStr.charCodeAt(0) === 112 &&
        rawStr.charCodeAt(1) === 58
      ) {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(`q:${rawStr.slice(2)}`);
        }
        return;
      }

      // Backward-compat JSON ping fast-path
      if (rawStr.length <= 96 && rawStr.startsWith('{"type":"ping"')) {
        try {
          const pingMsg = JSON.parse(rawStr) as { ts?: unknown };
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({ type: "pong", ts: pingMsg.ts }));
          }
        } catch {
          // ignore malformed ping
        }
        return;
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawStr) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === "ping") {
        sendJson(clientWs, { type: "pong", ts: msg.ts });
        return;
      }

      if (msg.type === "start") {
        void connectToGemini({
          sessionId: typeof msg.sessionId === "string" ? msg.sessionId : undefined,
          voiceName: typeof msg.voiceName === "string" ? msg.voiceName : undefined,
          memorySnapshot:
            typeof msg.memorySnapshot === "string" ? msg.memorySnapshot : "",
          resumeHandle:
            typeof msg.resumeHandle === "string" ? msg.resumeHandle : undefined,
          resumeContext:
            typeof msg.resumeContext === "string" ? msg.resumeContext : undefined,
        });
        return;
      }

      if (msg.type === "stop") {
        closeSession();
        sendJson(clientWs, { type: "stopped" });
        return;
      }

      if (!liveSession) {
        // Keep only a tiny sliding window of the freshest audio chunks during handshake
        if (msg.type === "audio") {
          if (messageQueue.length >= 6) {
            messageQueue.shift();
          }
          messageQueue.push({ msg, enqueuedAt: Date.now() });
        }
        return;
      }

      dispatchClientMessage(liveSession, msg);
    });

    clientWs.on("close", closeSession);
    clientWs.on("error", closeSession);
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Oko Live Server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Server boot failed:", err);
  process.exit(1);
});
