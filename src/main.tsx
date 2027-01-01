import { createRoot } from "react-dom/client";
import { registerSW } from "virtual:pwa-register";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { FastBootShell } from "./components/FastBootShell.tsx";
import "./index.css";

if (typeof window !== "undefined") {
  // Recover automatically from stale chunk preload errors after deployments/restarts
  window.addEventListener("vite:preloadError", (event) => {
    const key = "oko_preload_reload_once";
    if (!sessionStorage.getItem(key)) {
      sessionStorage.setItem(key, "1");
      event.preventDefault();
      window.location.reload();
    }
  });

  if ("serviceWorker" in navigator) {
    if (import.meta.env.PROD) {
      registerSW({
        immediate: true,
        onRegisterError() {
          // Offline cache degrades gracefully in restricted iframes
        },
      });
    } else {
      // Unregister any previously installed dev-sw.js that can hijack Vite dev assets and cause white screens
      const hadController = Boolean(navigator.serviceWorker.controller);
      navigator.serviceWorker
        .getRegistrations()
        .then(async (regs) => {
          let unregistered = false;
          for (const reg of regs) {
            const ok = await reg.unregister().catch(() => false);
            if (ok) unregistered = true;
          }
          if ("caches" in window) {
            const keys = await caches.keys().catch(() => [] as string[]);
            await Promise.all(
              keys.map((k) => caches.delete(k).catch(() => false))
            );
          }
          const reloadKey = "oko_dev_sw_cleanup_reload";
          if (
            hadController &&
            unregistered &&
            !sessionStorage.getItem(reloadKey)
          ) {
            sessionStorage.setItem(reloadKey, "1");
            window.location.reload();
          }
        })
        .catch(() => {
          // ignore cleanup errors in restricted iframes
        });
    }
  }
}

const rootEl = document.getElementById("root");
if (rootEl) {
  try {
    createRoot(rootEl).render(
      <ErrorBoundary>
        <FastBootShell />
      </ErrorBoundary>
    );
    (window as unknown as { __OKO_MOUNTED__?: boolean }).__OKO_MOUNTED__ = true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    rootEl.textContent = `Ошибка запуска интерфейса: ${msg}`;
    rootEl.style.cssText =
      "display:flex;align-items:center;justify-content:center;min-height:100dvh;background:#000;color:#fff;padding:24px;text-align:center;font-family:monospace;font-size:13px;";
  }
}
