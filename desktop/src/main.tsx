import "./dev/suppress-react-user-timing";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { AppErrorBoundary } from "./app/AppErrorBoundary";
import { registerAppCommands } from "./app/register-app-commands";
import { registerExternalLinkClicks } from "./core/platform/external";
import { getElectronApi } from "./core/platform/electron-api";
import { initializeI18n } from "./i18n";
import "./styles/hljs-theme.css";
import "./index.css";

if (import.meta.env.DEV) {
  let resizeObserverLoopCount = 0;
  let lastResizeObserverLoopReportAt = 0;

  window.addEventListener("error", (event) => {
    const message = String(event.message ?? "");
    if (!message.includes("ResizeObserver loop completed with undelivered notifications")) {
      return;
    }

    event.preventDefault();
    resizeObserverLoopCount += 1;

    const now = Date.now();
    if (now - lastResizeObserverLoopReportAt < 10_000) return;
    lastResizeObserverLoopReportAt = now;

    console.debug("[resize-observer-loop suppressed]", {
      count: resizeObserverLoopCount,
      message,
      pathname: window.location.pathname,
      timestamp: now,
    });
    resizeObserverLoopCount = 0;
  }, { capture: true });
}

function afterNextPaint(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

export async function startRenderer(): Promise<void> {
  registerAppCommands();
  registerExternalLinkClicks();
  await initializeI18n();

  const rootElement = document.getElementById("root");
  if (!rootElement) {
    throw new Error("Renderer root element is missing");
  }

  createRoot(rootElement).render(
    <StrictMode>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </StrictMode>,
  );

  await afterNextPaint();
  document.documentElement.dataset.rendererReady = "true";
  getElectronApi()?.rendererReady();
}
