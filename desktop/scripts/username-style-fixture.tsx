// Isolated Electron qualification fixture. No real account or network is used.
import { Profiler, useState } from "react";
import { createRoot } from "react-dom/client";
import { initializeI18n } from "../src/i18n";
import { NameStyleCard } from "../src/features/settings/components/name-style-card";
import { StyledUserName } from "../src/features/profile";
import type { UsernameAnimation, UsernameStyle } from "../src/generated/bindings";
import "../src/index.css";

const gradient = { version: 1, font: "bangers", paint: { kind: "gradient", colors: ["#BAADE1", "#F472B6", "#001EFF"], angle_deg: 45, animation: { kind: "shift", duration_ms: 6000 } } } satisfies UsernameStyle;
const profile = { user_id: "@alex:example.org", display_name: "Alex", profile_status: null, profile_bio: null, avatar_url: null, username_style: null, username_style_state: "absent" as const };
const state = { commits: 0, commitTimes: [] as number[], environmentEvents: [] as { type: string; time: number }[], setMode: (_mode: string) => {}, ready: false };
for (const type of ["focus", "blur", "visibilitychange"]) window.addEventListener(type, () => state.environmentEvents.push({ type, time: performance.now() }));
Object.assign(window, { usernameStyleFixture: state, electronAPI: { coreCommands: { get_preference: async () => null, get_user_profile: async () => profile } } });
await initializeI18n();

function Fixture() {
  const [mode, setMode] = useState("editor");
  state.setMode = setMode;
  const animation: UsernameAnimation = mode === "static" ? { kind: "none" } : mode === "animated" || mode === "editor" ? gradient.paint.animation : { kind: mode as "loop_right" | "loop_left" | "radial_out" | "radial_in", duration_ms: 6000, easing: "linear" };
  const style = mode === "default" ? undefined : { ...gradient, paint: { ...gradient.paint, animation } };
  return <Profiler id="qualification" onRender={() => { state.commits++; state.commitTimes.push(performance.now()); state.ready = true; }}>
    <main className="min-h-screen bg-background p-6 text-foreground">
      {mode === "editor" ? <div className="mx-auto max-w-4xl"><NameStyleCard clientId="fixture" profile={profile} support="editable" onRetry={() => {}} onSaved={() => {}} /></div> : <div id="timeline" className="h-[560px] overflow-auto">
        {Array.from({ length: 100 }, (_, index) => <div key={index} className="flex h-6 items-center gap-2 text-sm leading-5"><StyledUserName text={`Alex ${index} · مرحبا 😀`} style={style} surface="timeline" backgrounds={["#101010"]} /><span className="text-xs">12:34</span><span>Message text</span></div>)}
      </div>}
      <button id="sentinel" style={{ color: "rgb(255, 0, 0)" }}>Unstyled sibling</button>
    </main>
  </Profiler>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
