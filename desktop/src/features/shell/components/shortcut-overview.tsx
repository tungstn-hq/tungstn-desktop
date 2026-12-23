import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { buildShortcutOverview } from "@/app/shortcut-overview-groups";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { KeyboardShortcut } from "@/components/ui/keyboard-shortcut";
import { getElectronApi } from "@/core/platform/electron-api";
import { useGlobalShortcutStatus } from "@/core/shortcuts/use-global-shortcut-status";
import { useShortcutBindings } from "@/core/shortcuts/use-shortcut-bindings";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useShellStore } from "../state/shell-store";

function ShortcutList() {
  const { t } = useTranslation();
  const { bindings, systemShortcutSettings, loading } = useShortcutBindings();
  const { globalStatus } = useGlobalShortcutStatus();
  const pushToTalk = usePreference<boolean>(preferenceKeys.voipPushToTalkEnabled, false);
  const nativeEnabled = usePreference<boolean>(preferenceKeys.nativeGlobalShortcutsEnabled, false);
  const [desktop, setDesktop] = useState<{ label: string; keys: string }[]>([]);
  useEffect(() => {
    let active = true;
    void getElectronApi()?.getWindowShortcuts?.().then(rows => { if (active) setDesktop(rows); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const groups = buildShortcutOverview(t, {
    bindings, systemSettings: systemShortcutSettings, status: globalStatus,
    pushToTalkEnabled: pushToTalk.value,
    systemEnabled: !loading && (/Linux/i.test(navigator.platform) || nativeEnabled.value),
    desktop, platform: navigator.platform,
  });

  return <div tabIndex={0} role="region" aria-label={t("shortcuts.overview.list", { defaultValue: "Shortcuts by context" })}
    className="min-h-0 overflow-y-auto overscroll-contain px-5 py-4 focus-visible:outline-hidden focus-visible:shadow-[inset_2px_0_var(--color-ring)]">
    <div className="columns-[22rem] gap-x-8">
      {groups.map(group => <section key={group.label} className="mb-6 break-inside-avoid-column last:mb-0">
        <h3 className="mb-1 text-sm font-semibold">{group.label}</h3>
        <dl className="divide-y divide-border/60">
          {group.rows.map(row => <div key={row.label + row.chords.join(" ")} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
            <dt className="min-w-0 wrap-anywhere">{row.label}</dt>
            <dd className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
              {row.hold && <span className="text-xs text-muted-foreground">{t("shortcuts.overview.hold", { defaultValue: "Hold" })}</span>}
              {row.chords.map((chord, index) => <span key={chord} className="inline-flex max-w-full items-center gap-1.5">
                {index > 0 && <span className="text-xs text-muted-foreground">{t("shortcuts.overview.or", { defaultValue: "or" })}</span>}
                <KeyboardShortcut shortcut={chord} className="min-w-0 shrink" />
              </span>)}
            </dd>
          </div>)}
        </dl>
      </section>)}
    </div>
  </div>;
}

export function ShortcutOverview() {
  const { t } = useTranslation();
  const open = useShellStore(state => state.shortcutOverviewOpen);
  const close = useShellStore(state => state.closeShortcutOverview);
  const restore = useRef<(() => void) | null>(null);
  return <Dialog open={open} onOpenChange={value => { if (!value) close(); }}>
    <DialogContent data-shortcut-overview="" data-shortcut-scope="modal" aria-describedby={undefined}
      onEscapeKeyDown={event => event.preventDefault()}
      onOpenAutoFocus={() => { restore.current = useShellStore.getState().overviewReturnFocus; }}
      onCloseAutoFocus={event => { event.preventDefault(); restore.current?.(); restore.current = null; }}
      className="flex max-h-[85dvh] w-[calc(100%-2rem)] max-w-5xl flex-col overflow-hidden p-0">
      <DialogTitle className="shrink-0 border-b border-border px-5 py-4 pr-14">{t("shortcuts.overview.title", { defaultValue: "Keyboard shortcuts" })}</DialogTitle>
      <ShortcutList />
    </DialogContent>
  </Dialog>;
}
