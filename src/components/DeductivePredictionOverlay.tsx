import { useState, useEffect } from "react";
import { Sparkles, BrainCircuit } from "lucide-react";
import type { RemoteTrackedEntity } from "../types";

interface DeductivePredictionOverlayProps {
  sceneDescription: string;
  entities: RemoteTrackedEntity[];
  enabled: boolean;
}

const DEDUCTIVE_PATTERNS: Array<{
  trigger: string[];
  prediction: string;
  confidence: number;
}> = [
  {
    trigger: ["ноутбук", "клавиатура", "экран"],
    prediction: "Интенсивная рабочая сессия или кодинг (>45 мин). Рекомендуется разминка глаз.",
    confidence: 94,
  },
  {
    trigger: ["кофе", "чашка", "кружка"],
    prediction: "Пауза на кофе/напиток. Вероятен короткий перерыв на отдых.",
    confidence: 88,
  },
  {
    trigger: ["телефон", "смартфон"],
    prediction: "Проверка уведомлений или входящего сообщения. Концентрация может рассеяться.",
    confidence: 85,
  },
  {
    trigger: ["человек", "лицо", "разговор"],
    prediction: "Диалог или совместное обсуждение задач. Активный обмен контекстом.",
    confidence: 91,
  },
  {
    trigger: ["дверь", "коридор", "выход"],
    prediction: "Переход в другое помещение или завершение задачи в этой зоне.",
    confidence: 82,
  },
];

/**
 * Deductive reasoning experimental test layer: analyzes current scene entities
 * and actions to predict next steps and contextual events in real-time.
 */
export function DeductivePredictionOverlay({
  sceneDescription,
  entities,
  enabled,
}: DeductivePredictionOverlayProps) {
  const [prediction, setPrediction] = useState<{
    text: string;
    confidence: number;
    reason: string;
  } | null>(null);

  useEffect(() => {
    if (!enabled || (!sceneDescription && entities.length === 0)) {
      setPrediction(null);
      return;
    }

    const combinedText = [
      sceneDescription,
      ...entities.map((e) => `${e.label} ${e.action || ""}`),
    ]
      .join(" ")
      .toLowerCase();

    let matched = DEDUCTIVE_PATTERNS.find((p) =>
      p.trigger.some((t) => combinedText.includes(t))
    );

    if (!matched && entities.length > 0) {
      const first = entities[0];
      matched = {
        trigger: [first.label],
        prediction: `Фиксация объекта «${first.label}»${first.action ? ` с действием «${first.action}»` : ""}. Ожидается продолжение активности.`,
        confidence: 76,
      };
    }

    if (matched) {
      setPrediction({
        text: matched.prediction,
        confidence: matched.confidence,
        reason: sceneDescription || entities[0]?.label || "контекст сцены",
      });
    } else {
    setPrediction({
      text: "Окружение стабильно. Пространственный индекс в норме.",
      confidence: 80,
      reason: "базовый мониторинг",
    });
  }
  }, [sceneDescription, entities, enabled]);

  if (!enabled || !prediction) return null;

  return (
    <div className="pointer-events-none fixed top-16 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-3 py-1.5 hud-spatial-plate text-[10px] font-mono text-white/90 animate-in fade-in slide-in-from-top-2 duration-300">
      <BrainCircuit className="w-3.5 h-3.5 text-amber-400 shrink-0 animate-pulse" />
      <span className="text-amber-300 font-bold shrink-0">Дедукция:</span>
      <span className="truncate max-w-[280px] sm:max-w-md">{prediction.text}</span>
      <span className="text-[8.5px] text-white/50 shrink-0 bg-white/10 px-1 py-0.2">
        {prediction.confidence}%
      </span>
    </div>
  );
}
