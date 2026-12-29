import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { StatusPanel } from "@/components/ui/status-panel";
import { Button } from "@/components/ui/button";
import { NameStyleAnimationControls } from "./name-style-animation-controls";
import { CoreCommandError } from "@/core/bridge/common";
import * as profileBridge from "@/core/bridge/profile";
import type { ProfileFieldAccess, UserProfile, UsernamePaint, UsernameStyle } from "@/generated/bindings";
import { canonicalUsernameStyle, defaultUsernameStyle, profileCache, useCachedProfile } from "@/features/profile";
import { settings } from "../model/settings-registry";
import { SettingsCard } from "./settings-card";
import { NameStyleHoverControls } from "./name-style-hover-controls";
import { NameStylePaintControls } from "./name-style-paint-controls";
import { NameStylePreviews, NameStyleSpecimens } from "./name-style-specimens";
import { NameColorPicker, NameStylePresetPicker } from "./name-style-preset-pickers";

interface Props { clientId: string; profile: UserProfile | null; support: ProfileFieldAccess; onRetry: () => void; onSaved: () => void }

export function NameStyleCard(props: Props) {
  const generation = useSyncExternalStore(profileCache.subscribeGeneration, profileCache.getGeneration);
  const current = useCachedProfile(props.clientId, props.profile?.user_id ?? "");
  return <NameStyleEditor key={`${props.clientId}:${generation}`} {...props} profile={current ?? props.profile} />;
}

function NameStyleEditor({ clientId, profile, support, onRetry, onSaved }: Props) {
  const { t } = useTranslation();
  const [confirmed, setConfirmed] = useState(profile?.username_style ?? defaultUsernameStyle);
  const [draft, setDraft] = useState<UsernameStyle>(confirmed);
  const [reset, setReset] = useState(false);
  const [paintValid, setPaintValid] = useState(true);
  const [hoverValid, setHoverValid] = useState(true);
  const valid = paintValid && hoverValid;
  const [saving, setSaving] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [formRevision, setFormRevision] = useState(0);
  const [paintRevision, setPaintRevision] = useState(0);
  const busy = useRef(false);
  const dirty = reset || JSON.stringify(draft) !== JSON.stringify(confirmed);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const unsupportedVersion = profile?.username_style_state === "unsupported_version";
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (profile && !dirtyRef.current && !busy.current) {
      const style = profile.username_style ?? defaultUsernameStyle;
      setConfirmed(style); setDraft(style);
    }
  }, [profile]);
  useEffect(() => profile ? profileCache.observe(clientId, profile.user_id, true) : undefined, [clientId, profile?.user_id]);

  const update = (next: UsernameStyle) => { setDraft(next); setReset(false); setSuccess(false); setError(null); };
  const explainError = (reason: unknown) => {
    if (reason instanceof CoreCommandError) {
      if (reason.httpStatusCode === 403) return t("settings.account.nameStyle.permission", { defaultValue: "Your homeserver does not allow changing this profile field." });
      if (reason.httpStatusCode === 404 || reason.matrixErrorCode === "M_UNRECOGNIZED") return t("settings.account.nameStyle.unsupported", { defaultValue: "Your homeserver does not support publishing name styles." });
      if (reason.matrixErrorCode === "M_TOO_LARGE" || reason.httpStatusCode === 413) return t("settings.account.nameStyle.tooLarge", { defaultValue: "Your profile is too large. Reduce its size before saving." });
      if (reason.kind === "InvalidArguments") return t("settings.account.nameStyle.invalid", { defaultValue: "The style is invalid or exceeds the 2 KiB limit." });
      if (reason.httpStatusCode === 429) return t("settings.account.nameStyle.rateLimited", { defaultValue: "The homeserver is limiting requests. Wait before trying again." });
    }
    setUncertain(true);
    return t("settings.account.nameStyle.uncertain", { defaultValue: "The save could not be confirmed. Your draft is kept. Read the published style before retrying." });
  };
  const save = async () => {
    if (!profile || busy.current || !valid || !dirty || support !== "editable" || uncertain) return;
    busy.current = true; setSaving(true); setError(null); setSuccess(false);
    const generation = profileCache.getGeneration();
    try {
      const value = canonicalUsernameStyle(draft);
      const accepted = reset || value === null ? await profileBridge.clearUsernameStyle(clientId) : await profileBridge.setUsernameStyle(clientId, value);
      if (generation !== profileCache.getGeneration()) return;
      profileCache.acceptStyle(clientId, profile, accepted);
      if (alive.current) { setConfirmed(accepted ?? defaultUsernameStyle); setDraft(accepted ?? defaultUsernameStyle); setReset(false); setSuccess(true); }
      // Independent confirmation: failure cannot undo a successful save.
      void profileCache.request(clientId, profile.user_id, { explicit: true, force: true }).catch(() => {});
      if (alive.current) onSaved();
    } catch (reason) {
      if (alive.current && generation === profileCache.getGeneration()) setError(explainError(reason));
    } finally {
      busy.current = false;
      if (alive.current && generation === profileCache.getGeneration()) setSaving(false);
    }
  };
  const readBack = async () => {
    if (!profile || busy.current) return;
    busy.current = true; setSaving(true);
    const generation = profileCache.getGeneration();
    try {
      const published = await profileCache.request(clientId, profile.user_id, { explicit: true, force: true });
      if (!alive.current || generation !== profileCache.getGeneration()) return;
      setConfirmed(published.username_style ?? defaultUsernameStyle);
      setUncertain(false); setError(null);
      if (JSON.stringify(published.username_style) === JSON.stringify(canonicalUsernameStyle(draft))) { setSuccess(true); setReset(false); }
    } catch {
      if (alive.current && generation === profileCache.getGeneration()) setError(t("settings.account.nameStyle.readFailed", { defaultValue: "Could not read the published style. Your draft is kept." }));
    } finally { busy.current = false; if (alive.current) setSaving(false); }
  };
  const chooseStyle = (style: UsernameStyle) => { setPaintValid(true); setPaintRevision((value) => value + 1); update(style); };
  const choosePaint = (paint: UsernamePaint) => chooseStyle({ ...draft, paint });
  const disabled = !profile || saving || support !== "editable" || unsupportedVersion;

  return <SettingsCard setting={settings.account.nameStyle} description={t("settings.account.nameStyle.description", { defaultValue: "Customize how your name appears in chats and profiles." })}>
    {support !== "editable" && (
      <StatusPanel
        variant={support === "unknown" ? "warning" : "info"}
        action={support === "unknown" ? (
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t("common.actions.retry", { defaultValue: "Retry" })}
          </Button>
        ) : undefined}
      >
        {support === "unknown"
          ? t("settings.account.nameStyle.unknown", { defaultValue: "Profile permissions could not be checked. Retry to enable saving." })
          : support === "read_only"
            ? t("settings.account.nameStyle.readOnly", { defaultValue: "Your homeserver manages this field. Name styles are read-only." })
            : t("settings.account.nameStyle.unsupported", { defaultValue: "Your homeserver does not support publishing name styles." })}
      </StatusPanel>
    )}
    {unsupportedVersion && <StatusPanel variant="warning">{t("settings.account.nameStyle.newerVersion", { defaultValue: "This style was created by a newer client. You can reset it explicitly, or keep it unchanged." })}</StatusPanel>}
    <div className="grid min-w-0 items-start gap-8 xl:grid-cols-[minmax(0,1fr)_20rem]">
      <fieldset disabled={disabled} className="min-w-0 divide-y divide-border/70 disabled:opacity-70">
        <div className="pb-5">
          <NameStylePresetPicker name={profile?.display_name ?? profile?.user_id ?? ""} draft={draft} disabled={disabled} onChange={chooseStyle} />
        </div>
        <div className="py-5">
          <NameStyleSpecimens name={profile?.display_name ?? profile?.user_id ?? ""} draft={draft} disabled={disabled} onFont={(font) => update({ ...draft, font })} />
        </div>
        <div className="space-y-4 py-5">
          <NameColorPicker name={profile?.display_name ?? profile?.user_id ?? ""} draft={draft} disabled={disabled} onChange={choosePaint} />
          <NameStylePaintControls key={`${formRevision}-${paintRevision}-${draft.paint.kind}`} paint={draft.paint} disabled={disabled} onChange={(paint) => update({ ...draft, paint })} onValidity={setPaintValid} />
        </div>
        {draft.paint.kind === "gradient" && <div className="py-5">
          <NameStyleAnimationControls key={formRevision} animation={draft.paint.animation} disabled={disabled} onChange={(animation) => { if (draft.paint.kind === "gradient") update({ ...draft, paint: { ...draft.paint, animation } }); }} />
        </div>}
        <div className="py-5">
          <NameStyleHoverControls key={formRevision} effect={draft.hover} colors={draft.hover_colors} disabled={disabled} onChange={(hover, hover_colors) => update({ ...draft, hover, hover_colors })} onValidity={setHoverValid} />
        </div>
      </fieldset>
      <aside className="min-w-0 xl:sticky xl:top-6">
        <NameStylePreviews name={profile?.display_name ?? profile?.user_id ?? ""} userId={profile?.user_id ?? ""} draft={draft} />
      </aside>
    </div>
    <div className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-4">
      <Button disabled={!profile || saving || !dirty || !valid || uncertain || support !== "editable" || (unsupportedVersion && !reset)} onClick={() => { void save(); }}>{t("settings.account.nameStyle.save", { defaultValue: "Save style" })}</Button>
      <Button variant="outline" disabled={saving || (!dirty && !uncertain)} onClick={() => { setDraft(confirmed); setReset(false); setError(null); setUncertain(false); setSuccess(false); setFormRevision((value) => value + 1); setPaintValid(true); setHoverValid(true); }}>{t("common.actions.cancel", { defaultValue: "Cancel" })}</Button>
      <Button variant="ghost" className="sm:ml-auto" disabled={!profile || saving || support !== "editable"} onClick={() => { setDraft(defaultUsernameStyle); setReset(true); setError(null); setSuccess(false); setFormRevision((value) => value + 1); setPaintValid(true); setHoverValid(true); }}>{t("settings.account.nameStyle.reset", { defaultValue: "Reset to default" })}</Button>
      {uncertain && <Button variant="outline" disabled={saving} onClick={() => { void readBack(); }}>{t("settings.account.nameStyle.readBack", { defaultValue: "Read published style" })}</Button>}
    </div>
    <p className="text-xs text-muted-foreground">{t("settings.account.nameStyle.publishing", { defaultValue: "Your style is public. Compatible clients can display it; other clients may show a normal name." })}</p>
    {reset && <StatusPanel variant="info">{t("settings.account.nameStyle.resetStaged", { defaultValue: "The published style will be removed when you save." })}</StatusPanel>}
    {success && <StatusPanel variant="success">{t("settings.account.nameStyle.saved", { defaultValue: "Name style published." })}</StatusPanel>}
    {error && <StatusPanel variant={uncertain ? "warning" : "error"}>{error}</StatusPanel>}
  </SettingsCard>;
}
