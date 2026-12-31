import { useCallback, useEffect, useState } from "react";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export interface PWAInstallState {
  canNativeInstall: boolean;
  isInstalled: boolean;
  isIosSafari: boolean;
  showIosGuide: boolean;
  setShowIosGuide: (open: boolean) => void;
  promptInstall: () => Promise<"accepted" | "dismissed" | "ios-guide" | "unavailable">;
}

function detectStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const mq = window.matchMedia?.("(display-mode: standalone)").matches;
  const iosStandalone = Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
  return Boolean(mq || iosStandalone);
}

function detectIosSafari(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  const isSafari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
  return isIos && isSafari;
}

export function usePWAInstall(): PWAInstallState {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState<boolean>(() => detectStandalone());
  const [showIosGuide, setShowIosGuide] = useState(false);
  const isIosSafari = detectIosSafari();

  useEffect(() => {
    if (typeof window === "undefined") return;

    const handleBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };

    const handleInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
      setShowIosGuide(false);
    };

    const mql = window.matchMedia?.("(display-mode: standalone)");
    const handleDisplayChange = () => {
      setIsInstalled(detectStandalone());
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstall);
    window.addEventListener("appinstalled", handleInstalled);
    mql?.addEventListener?.("change", handleDisplayChange);

    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
      window.removeEventListener("appinstalled", handleInstalled);
      mql?.removeEventListener?.("change", handleDisplayChange);
    };
  }, []);

  const promptInstall = useCallback(async () => {
    if (isInstalled) return "unavailable";
    if (deferredPrompt) {
      try {
        await deferredPrompt.prompt();
        const choice = await deferredPrompt.userChoice;
        if (choice.outcome === "accepted") {
          setDeferredPrompt(null);
        }
        return choice.outcome;
      } catch {
        return "unavailable";
      }
    }
    if (isIosSafari) {
      setShowIosGuide(true);
      return "ios-guide";
    }
    return "unavailable";
  }, [deferredPrompt, isInstalled, isIosSafari]);

  return {
    canNativeInstall: Boolean(deferredPrompt),
    isInstalled,
    isIosSafari,
    showIosGuide,
    setShowIosGuide,
    promptInstall,
  };
}
