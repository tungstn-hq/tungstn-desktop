import { useSyncExternalStore } from "react";
import { getPreference } from "@/core/bridge/preferences";
import { subscribePreferenceCommits } from "@/core/preferences/preference-commits";
import { preferenceKeys, preferenceStorageKey } from "@/core/preferences/preference-keys";
import { useClientStore } from "@/stores/client-store";
import { profileCache } from "./profile-cache";
import type { UsernameSurface } from "./username-presentation";

interface ViewerPolicy {
  show: boolean;
  colorNamesByRole: boolean;
  animate: boolean;
  reduced: boolean;
  forced: boolean;
  active: boolean;
  linearGradients: boolean;
  backgrounds: Record<UsernameSurface, readonly string[]>;
}
const emptyBackgrounds = (): ViewerPolicy["backgrounds"] => ({ footer: [], timeline: [], "timeline-mention": [], "timeline-highlight": [], member: [], compact: [], reply: [], "reply-mention": [], "reply-highlight": [], popover: [] });
let policy: ViewerPolicy = { show: false, colorNamesByRole: true, animate: false, reduced: false, forced: false, active: false, linearGradients: false, backgrounds: emptyBackgrounds() };
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;
const emit = (patch: Partial<ViewerPolicy>) => {
  if ((Object.keys(patch) as (keyof ViewerPolicy)[]).every((key) => patch[key] === policy[key])) return;
  policy = { ...policy, ...patch }; listeners.forEach((listener) => listener());
};

function surfaceBackgrounds(): ViewerPolicy["backgrounds"] {
  try {
    const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!context) return emptyBackgrounds();
    const style = getComputedStyle(document.documentElement);
    const hex = () => `#${[...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map((value) => value.toString(16).padStart(2, "0")).join("")}`;
    const resolve = (value: string, base?: string, alpha = 1) => {
      context.clearRect(0, 0, 1, 1);
      context.globalAlpha = 1;
      if (base) { context.fillStyle = base; context.fillRect(0, 0, 1, 1); }
      context.globalAlpha = alpha;
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      if (context.getImageData(0, 0, 1, 1).data[3] !== 255) throw new Error("Unknown surface background");
      return hex();
    };
    const token = (name: string) => style.getPropertyValue(`--app-color-${name}`).trim();
    if (!["background", "card", "popover", "primary", "accent", "warning"].every((name) => token(name))) return emptyBackgrounds();
    const base = ["background", "card", "popover"].map((name) => resolve(token(name)));
    // Only names in a mention/highlight row need those brighter backdrops.
    // Ordinary rows still cover hover, pinned actions, and editing backgrounds.
    const timeline = base.flatMap((color) => [color, resolve(token("accent"), color, 0.3), resolve(token("accent"), color, 0.35)]);
    const mention = base.flatMap((color) => [resolve(token("warning"), color, 0.1), resolve(token("warning"), color, 0.15)]);
    const highlight = [...timeline, ...mention, ...base.map((color) => resolve(token("primary"), color, 0.4))];
    const member = [base[1]!, resolve(token("accent"))];
    return { footer: [base[0]!], timeline, "timeline-mention": mention, "timeline-highlight": highlight, member, compact: member, reply: [...timeline, ...member], "reply-mention": [...mention, ...member], "reply-highlight": [...highlight, ...member], popover: [base[2]!] };
  } catch { return emptyBackgrounds(); }
}

function start() {
  let alive = true;
  let revision = 0;
  const media = window.matchMedia("(prefers-reduced-motion: reduce)");
  const forced = window.matchMedia("(forced-colors: active)");
  const environment = () => {
    profileCache.setVisible(!document.hidden);
    emit({ reduced: media.matches, forced: forced.matches, active: !document.hidden && document.hasFocus(), linearGradients: typeof CSS !== "undefined" && CSS.supports("background-image", "linear-gradient(90deg in srgb-linear, #000000, #FFFFFF)") });
  };
  const theme = () => emit({ backgrounds: surfaceBackgrounds() });
  const onOnline = () => {
    profileCache.notifyOnline();
  };
  const load = async (reset = true) => {
    const request = ++revision;
    const client = useClientStore.getState().activeClientId;
    if (reset) emit({ show: false, colorNamesByRole: true, animate: false });
    const read = async (key: string) => {
      const storage = preferenceStorageKey(key, client);
      const value = await getPreference(storage).catch(() => null);
      const inherited = value === null && storage !== key ? await getPreference(key).catch(() => null) : value;
      return typeof inherited === "boolean" ? inherited : true;
    };
    const [show, colorNamesByRole, animate] = await Promise.all([
      read(preferenceKeys.showUsernameStyles),
      read(preferenceKeys.colorNamesByRole),
      read(preferenceKeys.animateUsernameGradients),
    ]);
    if (alive && request === revision) emit({ show, colorNamesByRole, animate });
  };
  const unsubscribeClient = useClientStore.subscribe((next, previous) => {
    if (next.activeClientId !== previous.activeClientId) void load();
  });
  const unsubscribeGeneration = profileCache.subscribeGeneration(() => { void load(); });
  const unsubscribePreferences = subscribePreferenceCommits((event) => {
    const client = useClientStore.getState().activeClientId;
    if (event.storageKey === preferenceStorageKey(preferenceKeys.showUsernameStyles, client)) { emit({ show: event.value !== false }); void load(false); }
    if (event.storageKey === preferenceStorageKey(preferenceKeys.colorNamesByRole, client)) { emit({ colorNamesByRole: event.value !== false }); void load(false); }
    if (event.storageKey === preferenceStorageKey(preferenceKeys.animateUsernameGradients, client)) { emit({ animate: event.value !== false }); void load(false); }
  });
  const observer = new MutationObserver(theme);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-theme", "data-theme-preset", "class"] });
  media.addEventListener("change", environment);
  forced.addEventListener("change", environment);
  document.addEventListener("visibilitychange", environment);
  window.addEventListener("focus", environment);
  window.addEventListener("blur", environment);
  window.addEventListener("online", onOnline);
  environment(); theme(); void load();
  return () => {
    alive = false;
    observer.disconnect(); unsubscribeClient(); unsubscribePreferences(); unsubscribeGeneration();
    media.removeEventListener("change", environment); forced.removeEventListener("change", environment);
    document.removeEventListener("visibilitychange", environment);
    window.removeEventListener("focus", environment); window.removeEventListener("blur", environment);
    window.removeEventListener("online", onOnline);
    profileCache.setVisible(false);
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!stop) stop = start();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { stop?.(); stop = undefined; }
  };
}
export function useUsernameViewerPolicy() { return useSyncExternalStore(subscribe, () => policy); }
