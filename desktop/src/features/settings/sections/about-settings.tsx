import { openDesktopReleases } from "@/core/platform/desktop-updates";
import { AboutLicenseNoticesDialog } from "./about-license-notices-dialog";
import { DesktopUpdateDetails } from "./desktop-update-settings";
import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type MouseEventHandler,
  type ReactNode,
} from "react";
import { ExternalLink, FileText, Github, Info, Scale } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TungstnMark } from "@/components/ui/tungstn-mark";
import { cn } from "@/lib/utils";
import { settings } from "@/features/settings/model/settings-registry";
import { SettingsSectionHeader } from "@/features/settings/components/settings-section-header";
import { SettingsPanel } from "@/shared/settings-shell";
import { openExternalUrl } from "@/core/platform/external";
import { useResolvedThemePreset, type ThemePresetId } from "@/features/theming";
import mascotAmethyst from "../../../../assets/mascott/tungstn-T-amethyst.webp";
import mascotEmber from "../../../../assets/mascott/tungstn-T-ember.webp";
import mascotGlacier from "../../../../assets/mascott/tungstn-T-glacier.webp";
import mascotMoss from "../../../../assets/mascott/tungstn-T-moss.webp";
import mascotOled from "../../../../assets/mascott/tungstn-T-oled.webp";
import mascotSakura from "../../../../assets/mascott/tungstn-T-sakura.webp";
import mascotTungstn from "../../../../assets/mascott/tungstn-T-tungstn.webp";
import { useTranslation } from "react-i18next";

const THEMED_MASCOT_IMAGES: Readonly<Record<ThemePresetId, string>> = {
  default: mascotTungstn,
  glacier: mascotGlacier,
  moss: mascotMoss,
  ember: mascotEmber,
  amethyst: mascotAmethyst,
  sakura: mascotSakura,
  oled: mascotOled,
  system: mascotTungstn,
};

export function getThemedMascotImage(preset: ThemePresetId | (string & {}) | undefined): string {
  if (typeof preset === "string" && Object.hasOwn(THEMED_MASCOT_IMAGES, preset)) {
    return THEMED_MASCOT_IMAGES[preset as ThemePresetId];
  }
  return mascotTungstn;
}

const appVersion = __TUNGSTN_APP_VERSION__;
const appLicense = __TUNGSTN_APP_LICENSE__;
const appCommit = __TUNGSTN_APP_COMMIT__;
const repositoryName = "tungstn-desktop";
const repositoryUrl = `https://github.com/tungstn-hq/${repositoryName}`;
const licenseUrl = `${repositoryUrl}/blob/main/LICENSING.md`;
const heroGradientBackground = [
  "radial-gradient(ellipse at 8% 10%, color-mix(in oklch, var(--color-primary) 22%, transparent) 0%, transparent 38%)",
  "radial-gradient(ellipse at 92% 88%, color-mix(in oklch, var(--color-primary) 18%, transparent) 0%, transparent 44%)",
  "linear-gradient(135deg, color-mix(in oklch, var(--color-card) 90%, var(--color-primary) 10%) 0%, var(--color-card) 50%, color-mix(in oklch, var(--color-card) 86%, var(--color-primary) 14%) 100%)",
].join(", ");

function openExternal(url: string) {
  openExternalUrl(url);
}

export function AboutSettingsSection() {
  const { t } = useTranslation();
  const resolvedThemePreset = useResolvedThemePreset();
  const mascotImage = getThemedMascotImage(resolvedThemePreset);
  const versionLabel = t("settings.about.stats.version", { defaultValue: "Version" });

  return (
    <div className="space-y-10">
      <section className="relative min-h-[31rem] overflow-hidden rounded-xl border border-border/70 bg-card text-card-foreground shadow-2xl shadow-black/20">
        <div
          aria-hidden="true"
          className="absolute inset-0"
          style={{ background: heroGradientBackground }}
        />

        <div className="relative z-10 grid min-h-[31rem] gap-8 p-7 pb-0 sm:p-8 sm:pb-0 lg:grid-cols-[minmax(0,25rem)_minmax(0,1fr)] lg:items-stretch lg:gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(23rem,0.75fr)] xl:gap-8 xl:p-10">
          <div className="flex min-w-0 flex-col gap-3 lg:pb-8 xl:justify-between xl:gap-10 xl:pb-0">
            <div className="space-y-6 xl:space-y-7">
              <div className="flex items-center gap-3">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-primary text-primary-foreground shadow-lg shadow-primary/20">
                  <TungstnMark
                    className="h-7 w-7"
                    style={{
                      filter: "drop-shadow(0 2px 4px rgba(0, 0, 0, 0.28))",
                    }}
                  />
                </div>
                <div>
                  <div className="text-sm font-semibold text-foreground">
                    {t("settings.about.productName", { defaultValue: "Tungstn Desktop" })}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {t("settings.about.tagline", {
                      defaultValue: "Open community chat, built on Matrix.",
                    })}
                  </div>
                </div>
              </div>

              <div className="space-y-4">
                <h4 className="max-w-3xl text-balance text-3xl font-semibold leading-tight text-foreground sm:text-4xl">
                  {t("settings.about.hero.title", {
                    defaultValue: "Community chat, built to stay yours.",
                  })}
                </h4>
                <p className="max-w-2xl text-sm leading-6 text-muted-foreground sm:text-base">
                  {t("settings.about.hero.description", {
                    defaultValue: "Private rooms, shared spaces, media, and voice in a native desktop client. Built on Matrix and free software, with no paywalls, no tracking, and no platform lock-in.",
                  })}
                </p>
              </div>
            </div>

            <div className="relative z-10 hidden xl:block">
              <AboutStat label={versionLabel} value={appVersion} />
            </div>

            <div className="pointer-events-none relative h-[clamp(19rem,34vw,22rem)] min-w-0 overflow-visible lg:h-auto xl:hidden">
              <div className="absolute left-0 top-[clamp(2rem,4vw,3rem)] z-10 flex w-[min(9rem,42%)] flex-col gap-2 lg:static lg:w-40">
                <AboutStat label={versionLabel} value={appVersion} />
              </div>
              <img
                src={mascotImage}
                alt=""
                className="absolute bottom-[clamp(-17rem,-21vw,-12rem)] left-[70%] h-[clamp(30rem,52vw,42rem)] max-w-none -translate-x-1/2 select-none object-contain drop-shadow-2xl sm:left-[70%] lg:hidden"
                draggable={false}
              />
            </div>
          </div>

          <div className="pointer-events-none relative hidden min-h-0 min-w-0 self-stretch lg:block">
            <img
              src={mascotImage}
              alt={t("settings.about.hero.mascotAlt", { defaultValue: "Tungstn mascot" })}
              className="absolute bottom-[-18.5rem] left-[50%] h-[48rem] max-w-none -translate-x-1/2 select-none object-contain drop-shadow-2xl xl:bottom-[-16.5rem] xl:left-[48%] xl:h-[44rem] 2xl:bottom-[-18rem] 2xl:h-[47rem]"
              draggable={false}
            />
          </div>
        </div>
      </section>

      <section className="grid gap-10 @[56rem]/settings-main:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] @[56rem]/settings-main:grid-rows-[auto_auto_auto] @[56rem]/settings-main:gap-y-0">
        <SettingsPanel
          className="@[56rem]/settings-main:row-span-3 @[56rem]/settings-main:grid @[56rem]/settings-main:grid-rows-subgrid"
          bodyClassName="space-y-0 @[56rem]/settings-main:row-span-2 @[56rem]/settings-main:grid @[56rem]/settings-main:grid-rows-subgrid"
          heading={(
            <SettingsSectionHeader
              setting={settings.about.release}
              description={t("settings.about.release.description", {
                defaultValue: "Build details for this desktop release.",
              })}
            />
          )}
        >
          <div className="flex flex-col overflow-hidden rounded-xl border border-border/70 bg-card divide-y divide-border/70">
            <AboutInfoRow label={t("settings.about.release.application", { defaultValue: "Application" })} value="Tungstn Desktop" />
            <AboutInfoRow label={t("settings.about.stats.version", { defaultValue: "Version" })} value={appVersion} />
            <AboutInfoRow label={t("settings.about.release.commit", { defaultValue: "Commit" })} value={appCommit} />
            <AboutInfoRow label={t("settings.about.stats.license", { defaultValue: "License" })} value={appLicense} />
            <AboutInfoRow label={t("settings.about.release.source", { defaultValue: "Source" })} value={repositoryName} />
          </div>
          <div className="pt-4 empty:hidden">
            <DesktopUpdateDetails />
          </div>
        </SettingsPanel>

        <SettingsPanel
          className="@[56rem]/settings-main:row-span-2 @[56rem]/settings-main:grid @[56rem]/settings-main:grid-rows-subgrid"
          bodyClassName="@container/project-links flex flex-col space-y-0"
          heading={(
            <SettingsSectionHeader
              setting={settings.about.projectLinks}
              description={t("settings.about.links.description", {
                defaultValue: "Repository, release notes, licensing, and issue tracking.",
              })}
            />
          )}
        >
          <div className="grid flex-1 grid-cols-1 gap-3 @[30rem]/project-links:grid-cols-2 @[30rem]/project-links:auto-rows-fr">
            <AboutLinkButton
              url={repositoryUrl}
              icon={<Github className="h-4 w-4" />}
              label={t("settings.about.links.sourceCode.label", { defaultValue: "Source Code" })}
              description={t("settings.about.links.sourceCode.description", {
                defaultValue: "View the desktop client repository.",
              })}
            />
            <AboutLinkButton
              onOpen={openDesktopReleases}
              icon={<FileText className="h-4 w-4" />}
              label={t("settings.about.links.releaseNotes.label", { defaultValue: "Release Notes" })}
              description={t("settings.about.links.releaseNotes.description", {
                defaultValue: "Review packaged desktop releases.",
              })}
            />
            <AboutLicenseNoticesDialog
              appLicense={appLicense}
              licenseUrl={licenseUrl}
              onOpenReleases={openDesktopReleases}
            >
              <AboutLinkButton
                external={false}
                icon={<Scale className="h-4 w-4" />}
                label={t("settings.about.links.license.label", { defaultValue: "License & Notices" })}
                description={t("settings.about.links.license.description", {
                  defaultValue: "View Tungstn’s GPLv3 license and open-source acknowledgements.",
                })}
              />
            </AboutLicenseNoticesDialog>
            <AboutLinkButton
              url={`${repositoryUrl}/issues`}
              icon={<Info className="h-4 w-4" />}
              label={t("settings.about.links.reportIssue.label", { defaultValue: "Report an Issue" })}
              description={t("settings.about.links.reportIssue.description", {
                defaultValue: "Open the issue tracker.",
              })}
            />
          </div>
        </SettingsPanel>
      </section>
    </div>
  );
}

interface AboutStatProps {
  label: string;
  value: string;
}

function AboutStat({ label, value }: AboutStatProps) {
  return (
    <div className="py-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 truncate text-sm font-medium text-foreground">{value}</div>
    </div>
  );
}

function AboutInfoRow({ label, value }: AboutStatProps) {
  return (
    <div className="flex flex-1 items-center justify-between gap-3 px-5 py-2.5">
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className="truncate text-sm font-medium text-foreground">{value}</span>
    </div>
  );
}

export interface AboutLinkButtonProps
  extends Omit<ComponentPropsWithoutRef<"button">, "children"> {
  url?: string;
  onOpen?: () => void;
  external?: boolean;
  icon: ReactNode;
  label: string;
  description: string;
}

export const AboutLinkButton = forwardRef<HTMLButtonElement, AboutLinkButtonProps>(
  function AboutLinkButton(
    {
      url,
      onOpen,
      external = true,
      icon,
      label,
      description,
      className,
      onClick,
      type = "button",
      ...props
    },
    ref,
  ) {
    const handleClick: MouseEventHandler<HTMLButtonElement> = (event) => {
      onClick?.(event);
      if (event.defaultPrevented) return;
      if (onOpen) {
        onOpen();
        return;
      }
      if (external && url) {
        openExternal(url);
      }
    };

    return (
      <Button
        ref={ref}
        type={type}
        variant="outline"
        size="inline"
        className={cn(
          "h-full min-h-24 w-full min-w-0 items-start justify-start gap-3 overflow-hidden whitespace-normal break-words rounded-xl border-border/70 bg-card px-4 py-4 text-left shadow-none",
          className,
        )}
        onClick={handleClick}
        {...props}
      >
        <span
          aria-hidden="true"
          className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground"
        >
          {icon}
        </span>
        <span className="min-w-0 flex-1 space-y-1">
          <span className="block break-words text-sm font-medium leading-5 text-foreground">
            {label}
            {external && (
              <ExternalLink
                aria-hidden="true"
                className="ml-1.5 inline h-3.5 w-3.5 align-[-0.125em] text-muted-foreground"
              />
            )}
          </span>
          <span className="block break-words text-xs leading-5 text-muted-foreground">
            {description}
          </span>
        </span>
      </Button>
    );
  },
);
