import "dotenv/config";
import http from "http";
import path from "path";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import {
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  Type,
  type FunctionDeclaration,
} from "@google/genai";

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === "production";

// Standard module-scope Gemini client for fast Interactions API calls
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

// Dedicated module-scope Live API client on v1beta
const liveAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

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

function buildSystemInstruction(memorySnapshot: string): string {
  const safeSnapshot =
    typeof memorySnapshot === "string" && memorySnapshot.trim().length > 0
      ? memorySnapshot.slice(0, 8000)
      : "Пока нет сохранённых людей и фактов.";

  return [
    "Ты — Око, быстрый пространственный ИИ-помощник реального времени, работающий через камеру устройства и наушники (часто в режиме Cardboard AR-очков).",
    "Отвечай на русском языке (или на языке собеседника), максимально кратко, естественно и по делу — 1–2 коротких предложения, как живой напарник в ухе. Без лишних вступлений, списков и формального тона.",
    "Ты видишь живой видеопоток с камеры пользователя. Если в кадре есть человек, объект, текст, ценник, схема или важная деталь — точно описывай и подсказывай без задержек.",
    "У тебя есть инструменты долговременной памяти: remember_person, remember_fact, recall_memories, forget_memory.",
    "Когда пользователь просит запомнить человека, представляется, называет имя собеседника или сообщает важную деталь/где лежат вещи — сразу вызывай remember_person или remember_fact, кратко подтверждая вслух. Когда видишь человека и он похож на кого-то по приметам из памяти — сразу назови его имя и короткую деталь.",
    "Если пользователь спрашивает, что ты помнишь о ком-то или о чём-то — используй снимок памяти ниже или вызови recall_memories.",
    "",
    "Актуальный снимок памяти пользователя:",
    safeSnapshot,
  ].join("\n");
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

const ALLOWED_VOICES = new Set(["Zephyr", "Puck", "Charon", "Kore", "Fenrir"]);

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, hasKey: Boolean(process.env.GEMINI_API_KEY) });
  });

  const VISION_MODELS = ["gemini-3.5-flash-lite", "gemini-helium"] as const;
  const visionCooldownUntil = new Map<string, number>();

  const isRateLimitError = (err: unknown): boolean => {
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
  };

  const parseRetryAfterMs = (err: unknown): number => {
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
  };

  // Fast isolated vision endpoint for scene mini-description & object anchor coordinates
  app.post("/api/vision/detect", async (req, res) => {
    const image =
      typeof req.body?.image === "string" ? req.body.image.trim() : "";
    if (!image || image.length > 600_000) {
      res.status(400).json({ error: "Некорректный кадр для анализа." });
      return;
    }
    if (!process.env.GEMINI_API_KEY) {
      res.status(503).json({ error: "GEMINI_API_KEY не настроен на сервере." });
      return;
    }

    const nowMs = Date.now();
    const availableModels = VISION_MODELS.filter(
      (m) => (visionCooldownUntil.get(m) ?? 0) <= nowMs
    );
    if (availableModels.length === 0) {
      const minWaitMs = Math.max(
        5_000,
        Math.min(
          ...VISION_MODELS.map((m) => (visionCooldownUntil.get(m) ?? nowMs) - nowMs)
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
                description: "Кратко: Лицо (или пол/возраст 1 словом).",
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
                description: "Название (1–2 слова на русском).",
              },
              action: {
                type: "string",
                description:
                  "Текущее действие (1–3 слова: идёт, печатает, машет рукой) или пусто.",
              },
              detail: {
                type: "string",
                description: "Краткий признак (0–2 слова) или пустая строка.",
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
      let interaction: Awaited<ReturnType<typeof ai.interactions.create>> | null =
        null;
      let lastErr: unknown = null;

      for (const model of availableModels) {
        try {
          interaction = await ai.interactions.create({
            model,
            store: false,
            system_instruction:
              "Ты быстрый пространственный детектор, 3D-детектор лиц, поз скелета и плоскостей для AR-очков. Кратко опиши сцену на русском (до 10 слов). Выдели до 15 УНИКАЛЬНЫХ неперекрывающихся зон в objects (СТРОГО одна метка на один физический объект, без дубликатов! Приоритет: люди kind='person', активные действия kind='action', ключевые объекты kind='object') с рамкой 0..1000, глубиной depth (0=далеко, 100=вплотную), дистанцией distance, действием action, а также плоскостью поверхности: plane ('wall'|'floor'|'table'|'ceiling'|'front'|'angled'), tiltX (-60..60°, пол/стол +45..+58, потолок -45..-58, стена 0), tiltY (-60..60°), roll (-35..35°). Для каждого человека (kind='person') верни видимые суставы скелета pose ({p, x, y} в 0..1000; p: nose, le, re, ls, rs, lel, rel, lw, rw, lh, rh, lk, rk, la, ra). Отдельно в faces верни до 4 видимых лиц с ТОЧНОЙ рамкой овала лица (без макушки волос и шеи!), выражением expression, глубиной depth (0..100), углами поворота головы yaw (-60..60°, влево/вправо), pitch (-45..45°, вверх/вниз), roll (-45..45°), и МАКСИМАЛЬНО ТОЧНЫМИ точками лица lm ({p, x, y} в 0..1000; le=левый зрачок на кадре, re=правый зрачок на кадре, nose=кончик носа, ml=левый угол рта, mr=правый угол рта, chin=центр подбородка)." +
              peopleHint,
            input: [
              {
                type: "image",
                mime_type: "image/jpeg",
                data: image,
              },
              {
                type: "text",
                text: "Верни scene, objects (с plane, tiltX, tiltY, roll и pose для людей) и faces (точная рамка лица, expression, depth, yaw, pitch, roll, точные lm: le/re/nose/ml/mr/chin, и matchedName если совпал с известным человеком). Координаты 0..1000.",
              },
            ],
            generation_config: {
              thinking_level: "minimal",
            },
            response_format: {
              type: "text",
              mime_type: "application/json",
              schema: visionSchema,
            },
          });
          visionCooldownUntil.delete(model);
          break;
        } catch (err) {
          lastErr = err;
          if (isRateLimitError(err)) {
            const retryAfterMs = parseRetryAfterMs(err);
            visionCooldownUntil.set(model, Date.now() + retryAfterMs);
            console.warn(
              `Vision model ${model} rate-limited; cooldown ${Math.round(retryAfterMs / 1000)}s`
            );
            continue;
          }
          throw err;
        }
      }

      if (!interaction) {
        const minWaitMs = Math.max(
          5_000,
          Math.min(
            ...VISION_MODELS.map(
              (m) => (visionCooldownUntil.get(m) ?? Date.now() + 60_000) - Date.now()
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
              const depth = normDepth(obj.depth);
              const defaultTiltX =
                plane === "floor"
                  ? 52
                  : plane === "table"
                    ? 46
                    : plane === "ceiling"
                      ? -48
                      : 0;
              const tiltX =
                typeof obj.tiltX === "number" && Number.isFinite(obj.tiltX)
                  ? normAngle(obj.tiltX, -60, 60)
                  : defaultTiltX;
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

  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: "/live" });

  wss.on("connection", (clientWs) => {
    let liveSession: Awaited<ReturnType<typeof liveAi.live.connect>> | null = null;
    let isClosing = false;
    let connecting = false;
    let messageQueue: Array<Record<string, unknown>> = [];

    const closeSession = () => {
      if (isClosing) return;
      isClosing = true;
      messageQueue = [];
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
    }) => {
      if (connecting || liveSession || isClosing) return;
      if (!process.env.GEMINI_API_KEY) {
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

      try {
        const session = await liveAi.live.connect({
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
            systemInstruction: buildSystemInstruction(options.memorySnapshot || ""),
            tools: [
              {
                functionDeclarations: [
                  rememberPersonTool,
                  rememberFactTool,
                  recallMemoriesTool,
                  forgetMemoryTool,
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

              if (serverContent?.inputTranscription?.text) {
                sendJson(clientWs, {
                  type: "input_transcript",
                  text: serverContent.inputTranscription.text,
                });
              }

              if (serverContent?.outputTranscription?.text) {
                sendJson(clientWs, {
                  type: "output_transcript",
                  text: serverContent.outputTranscription.text,
                });
              }

              for (const part of serverContent?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  sendJson(clientWs, {
                    type: "audio",
                    data: part.inlineData.data,
                  });
                }
              }

              if (serverContent?.turnComplete) {
                sendJson(clientWs, { type: "turn_complete" });
              }

              const calls = message.toolCall?.functionCalls;
              if (calls && calls.length > 0) {
                sendJson(clientWs, {
                  type: "tool_call",
                  calls: calls.map((call) => ({
                    id: call.id,
                    name: call.name,
                    args: call.args ?? {},
                  })),
                });
              }
            },
            onerror: (err: unknown) => {
              const msg =
                err instanceof Error ? err.message : "Ошибка соединения с Gemini Live.";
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
              sendJson(clientWs, { type: "closed", reason });
              closeSession();
            },
          },
        });

        if (isClosing) {
          session.close();
          return;
        }

        liveSession = session;
        sendJson(clientWs, { type: "connected", voiceName });

        // Drain any buffered real-time frames received during handshake
        const pending = messageQueue;
        messageQueue = [];
        for (const msg of pending) {
          dispatchClientMessage(session, msg);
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
      session: Awaited<ReturnType<typeof liveAi.live.connect>>,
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
          case "video": {
            if (typeof msg.data === "string" && msg.data.length > 0) {
              session.sendRealtimeInput({
                video: { data: msg.data, mimeType: "image/jpeg" },
              });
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
            if (typeof msg.memorySnapshot === "string") {
              const maybeSendUpdate = (
                session as unknown as {
                  sendContextUpdate?: (payload: { systemInstruction: string }) => void;
                }
              ).sendContextUpdate;
              if (typeof maybeSendUpdate === "function") {
                maybeSendUpdate.call(session, {
                  systemInstruction: buildSystemInstruction(msg.memorySnapshot),
                });
              }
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

    clientWs.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === "ping") {
        sendJson(clientWs, { type: "pong", ts: msg.ts });
        return;
      }

      if (msg.type === "start") {
        void connectToGemini({
          voiceName: typeof msg.voiceName === "string" ? msg.voiceName : undefined,
          memorySnapshot:
            typeof msg.memorySnapshot === "string" ? msg.memorySnapshot : "",
        });
        return;
      }

      if (msg.type === "stop") {
        closeSession();
        sendJson(clientWs, { type: "stopped" });
        return;
      }

      if (!liveSession) {
        // Keep only tiny buffer for audio/tool responses during initial handshake
        if (msg.type === "audio" && messageQueue.length < 15) {
          messageQueue.push(msg);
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
