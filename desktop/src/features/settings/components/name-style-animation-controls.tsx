import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { usernameAnimationEasing } from "@/features/profile";
import type { UsernameAnimation, UsernameEasing } from "@/generated/bindings";

type Motion = Exclude<UsernameAnimation, { kind: "none" }>;

export function NameStyleAnimationControls({ animation, disabled, onChange }: { animation: UsernameAnimation; disabled: boolean; onChange: (value: UsernameAnimation) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const remembered = useRef<Motion>({ kind: "shift", duration_ms: 6000 });
  if (animation.kind !== "none") remembered.current = animation;
  const options: { value: Motion["kind"]; label: string }[] = [
    { value: "shift", label: t("settings.account.nameStyle.motionShift", { defaultValue: "Back and forth" }) },
    { value: "loop_right", label: t("settings.account.nameStyle.motionRight", { defaultValue: "Left to right loop" }) },
    { value: "loop_left", label: t("settings.account.nameStyle.motionLeft", { defaultValue: "Right to left loop" }) },
    { value: "radial_out", label: t("settings.account.nameStyle.motionOut", { defaultValue: "Radial loop · outward" }) },
    { value: "radial_in", label: t("settings.account.nameStyle.motionIn", { defaultValue: "Radial loop · inward" }) },
  ];
  const easings: { value: UsernameEasing; label: string }[] = [
    { value: "linear", label: t("settings.account.nameStyle.easingLinear", { defaultValue: "Linear · steady speed" }) },
    { value: "ease_in_out", label: t("settings.account.nameStyle.easingInOut", { defaultValue: "Ease in and out" }) },
    { value: "ease_in", label: t("settings.account.nameStyle.easingIn", { defaultValue: "Ease in · speed up" }) },
    { value: "ease_out", label: t("settings.account.nameStyle.easingOut", { defaultValue: "Ease out · slow down" }) },
  ];
  return <div className="space-y-3">
    <div className="flex items-center justify-between gap-3">
      <Label htmlFor={`${id}-enabled`}>{t("settings.account.nameStyle.animation", { defaultValue: "Animate gradient" })}</Label>
      <Switch id={`${id}-enabled`} disabled={disabled} checked={animation.kind !== "none"} onCheckedChange={(checked) => onChange(checked ? remembered.current : { kind: "none" })} />
    </div>
    {animation.kind !== "none" && <>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-2 sm:col-span-2">
          <Label htmlFor={`${id}-style`}>{t("settings.account.nameStyle.motionStyle", { defaultValue: "Animation style" })}</Label>
          <Select value={animation.kind} disabled={disabled} onValueChange={(value) => {
            const kind = options.find((option) => option.value === value)?.value;
            if (kind) onChange({ kind, duration_ms: animation.duration_ms, easing: kind === "shift" ? "ease_in_out" : "linear" });
          }}>
            <SelectTrigger id={`${id}-style`}><SelectValue /></SelectTrigger>
            <SelectContent>{options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor={`${id}-speed`}>{t("settings.account.nameStyle.speed", { defaultValue: "Animation speed" })}</Label>
          <Select value={String(animation.duration_ms)} disabled={disabled} onValueChange={(value) => { const duration = Number(value); if ([4000, 6000, 10000].includes(duration)) onChange({ ...animation, duration_ms: duration }); }}>
            <SelectTrigger id={`${id}-speed`}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="4000">{t("settings.account.nameStyle.fast", { defaultValue: "Fast (4 s)" })}</SelectItem>
              <SelectItem value="6000">{t("settings.account.nameStyle.normal", { defaultValue: "Normal (6 s)" })}</SelectItem>
              <SelectItem value="10000">{t("settings.account.nameStyle.slow", { defaultValue: "Slow (10 s)" })}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor={`${id}-easing`}>{t("settings.account.nameStyle.easing", { defaultValue: "Easing" })}</Label>
          <Select value={usernameAnimationEasing(animation)} disabled={disabled} onValueChange={(value) => { const easing = easings.find((option) => option.value === value)?.value; if (easing) onChange({ ...animation, easing }); }}>
            <SelectTrigger id={`${id}-easing`}><SelectValue /></SelectTrigger>
            <SelectContent>{easings.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      </div>
    </>}
  </div>;
}
