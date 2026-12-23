import type { RendererStartupFailure } from "../electron/preload-api";
import { getElectronApi } from "./core/platform/electron-api";

const DEV_STARTUP_RETRY_KEY = "tungstn:dev-startup-retry-count";
const DEV_STARTUP_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

let startupSettled = false;

function clearStartupRetries(): void {
  if (!import.meta.env.DEV) return;
  try {
    window.sessionStorage.removeItem(DEV_STARTUP_RETRY_KEY);
  } catch {
    // Storage availability must not prevent startup or a manual retry.
  }
}

function retryDevModuleLoad(error: unknown): boolean {
  if (
    !import.meta.env.DEV ||
    !(error instanceof TypeError) ||
    !error.message.startsWith("Failed to fetch dynamically imported module:")
  ) {
    return false;
  }

  let attempt: number;
  let delayMs: number;
  try {
    const retries = Number(window.sessionStorage.getItem(DEV_STARTUP_RETRY_KEY) ?? "0");
    if (!Number.isInteger(retries) || retries < 0) return false;
    const delay = DEV_STARTUP_RETRY_DELAYS_MS[retries];
    if (delay === undefined) return false;
    attempt = retries + 1;
    delayMs = delay;
    // Persist before reloading so an unavailable server cannot cause a reload loop.
    window.sessionStorage.setItem(DEV_STARTUP_RETRY_KEY, String(attempt));
  } catch {
    return false;
  }

  console.warn("[renderer-startup] Retrying dev module load", {
    message: error.message,
    attempt,
    delayMs,
  });
  // Vite can reload when its connection returns after sleep. Reload the document
  // again to discard any failed imports cached in Chromium's module map.
  window.setTimeout(() => window.location.reload(), delayMs);
  return true;
}

function toStartupFailure(error: unknown, source: string): RendererStartupFailure {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message || "Unknown renderer startup error",
      stack: error.stack,
      source,
    };
  }

  return {
    message: typeof error === "string" ? error : "Unknown renderer startup error",
    source,
  };
}

function renderStartupFailure(): void {
  const root = document.getElementById("root") ?? document.body;
  const surface = document.createElement("main");
  const title = document.createElement("h1");
  const message = document.createElement("p");
  const retry = document.createElement("button");

  const isLight =
    document.documentElement.dataset.theme === "light"
    || (
      document.documentElement.dataset.theme !== "dark"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-color-scheme: light)").matches
    );
  const bgColor = isLight ? "#fafafa" : "#09090b";
  const fgColor = isLight ? "#18181b" : "#fafafa";
  const mutedColor = isLight ? "#52525b" : "#a1a1aa";
  const btnBorder = isLight ? "#d4d4d8" : "#3f3f46";
  const btnBg = isLight ? "#f4f4f5" : "#27272a";

  document.documentElement.style.backgroundColor = bgColor;
  document.body.style.margin = "0";
  document.body.style.backgroundColor = bgColor;
  document.body.style.color = fgColor;

  surface.dataset.rendererStartupError = "true";
  surface.style.cssText =
    "box-sizing:border-box;display:flex;min-height:100vh;align-items:center;" +
    "justify-content:center;flex-direction:column;gap:12px;padding:32px;" +
    "font:14px system-ui,-apple-system,sans-serif;text-align:center";

  title.textContent = "Tungstn couldn’t start";
  title.style.cssText = "margin:0;font-size:20px;font-weight:600";

  message.textContent =
    "The app hit an error while loading. Try again, or restart Tungstn if it continues.";
  message.style.cssText = `max-width:440px;margin:0;color:${mutedColor};line-height:1.5`;

  retry.type = "button";
  retry.textContent = "Try again";
  retry.style.cssText =
    `margin-top:8px;border:1px solid ${btnBorder};border-radius:8px;background:${btnBg};` +
    `color:${fgColor};padding:8px 14px;font:inherit;cursor:pointer`;
  retry.addEventListener("click", () => {
    clearStartupRetries();
    window.location.reload();
  });

  surface.append(title, message, retry);
  root.replaceChildren(surface);
}

function reportStartupFailure(error: unknown, source: string): void {
  if (startupSettled) return;
  startupSettled = true;

  if (source === "bootstrap" && retryDevModuleLoad(error)) {
    removeStartupListeners();
    return;
  }

  const failure = toStartupFailure(error, source);
  console.error("[renderer-startup] Renderer failed to start", failure);
  getElectronApi()?.rendererFatal(failure);
  renderStartupFailure();
  removeStartupListeners();
}

function handleWindowError(event: ErrorEvent): void {
  const message = String(event.message ?? "");
  if (
    import.meta.env.DEV &&
    message.includes("ResizeObserver loop completed with undelivered notifications")
  ) {
    return;
  }
  reportStartupFailure(event.error ?? message, "window-error");
}

function handleUnhandledRejection(event: PromiseRejectionEvent): void {
  reportStartupFailure(event.reason, "unhandled-rejection");
}

function removeStartupListeners(): void {
  window.removeEventListener("error", handleWindowError, { capture: true });
  window.removeEventListener("unhandledrejection", handleUnhandledRejection);
}

window.addEventListener("error", handleWindowError, { capture: true });
window.addEventListener("unhandledrejection", handleUnhandledRejection);

void import("./main")
  .then(({ startRenderer }) => startRenderer())
  .then(() => {
    if (startupSettled) return;
    startupSettled = true;
    clearStartupRetries();
    removeStartupListeners();
  })
  .catch((error: unknown) => reportStartupFailure(error, "bootstrap"));
