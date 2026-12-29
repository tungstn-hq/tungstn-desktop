import { useCallback, useEffect, useId, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import type { UserProfile } from "@/generated/bindings";
import { FuzzyHighlightedText, FuzzyHighlightParts } from "@/components/fuzzy-highlighted-text";
import { useUserContextMenu } from "@/components/user-context-menu";
import type { FuzzyHighlightPart } from "@/shared/fuzzy-filter";
import { profileCache } from "./profile-cache";
import { buildUsernamePresentation, type UsernameSurface } from "./username-presentation";
import { useUsernameViewerPolicy } from "./viewer-policy";
import { useNameVisibility } from "./name-visibility";
import classes from "./username.module.css";

// Layout-neutral glyph bleed expands both the overflow clip box and the
// background-clip: text paint area without changing line-box height or spacing.
export const USERNAME_BLEED_CLASS = "px-[0.35em] -mx-[0.35em] py-[0.4em] -my-[0.4em]";
const NAME_BEFORE_BLEED_CLASS = "[&::before]:px-[0.35em] [&::before]:py-[0.4em]";
const NAME_AFTER_BLEED_CLASS = "[&::after]:px-[0.35em] [&::after]:py-[0.4em]";
const NAME_BOX_CLASS = `inline-block box-content h-[1lh] min-w-0 max-w-full align-bottom leading-[inherit] whitespace-nowrap text-ellipsis [unicode-bidi:isolate] ${USERNAME_BLEED_CLASS}`;

interface StyledUserNameProps {
  clientId?: string | null;
  userId?: string | null;
  text: string;
  highlightQuery?: string;
  highlightParts?: readonly FuzzyHighlightPart[];
  style?: unknown;
  tagColor?: string | null;
  surface: UsernameSurface;
  authoring?: boolean;
  backgrounds?: readonly string[];
  onVisibilityChange?: (visible: boolean) => void;
}

export function StyledUserName({ clientId, userId, text, highlightQuery, highlightParts, style, tagColor, surface, authoring = false, backgrounds, onVisibilityChange }: StyledUserNameProps) {
  const onContextMenu = useUserContextMenu(clientId, userId, text);
  const glowId = `username-glow-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const viewer = useUsernameViewerPolicy();
  const effectiveTagColor = !authoring && viewer.colorNamesByRole !== false ? (tagColor ?? null) : null;
  const policy = {
    show: authoring || viewer.show,
    animate: false,
    forcedColors: viewer.forced,
    linearGradients: viewer.linearGradients,
    backgrounds: backgrounds ?? viewer.backgrounds[surface],
    compact: surface !== "popover",
    hover: (authoring || viewer.animate) && !viewer.reduced && !viewer.forced && viewer.active,
    tagColor: effectiveTagColor,
  };
  const staticPresentation = buildUsernamePresentation(style, policy);
  const motionSurface = surface.startsWith("timeline") || surface === "popover"
    || surface === "footer" || surface === "member" || surface === "compact";
  const eligible = motionSurface && policy.hover && (authoring || viewer.show)
    && !staticPresentation.paintFallback && Boolean(staticPresentation.variables["--tungstn-username-gradient"]);
  // Static choices never request an animation slot.
  const requested = Boolean(buildUsernamePresentation(style, { ...policy, animate: eligible }).animationClass);
  const visibility = useNameVisibility(requested, authoring);
  useEffect(() => { onVisibilityChange?.(visibility.visible && viewer.show); }, [onVisibilityChange, visibility.visible, viewer.show]);
  const presentation = visibility.animated ? buildUsernamePresentation(style, { ...policy, animate: true }) : staticPresentation;
  const interactionClass = !authoring && (
    surface.startsWith("timeline")
    || surface === "footer"
    || surface === "member"
    || surface === "compact"
  ) ? classes.interactiveName : "";
  const glow = presentation.hoverClass === classes.hoverGlow;
  const layeredHover = [classes.hoverGlow, classes.hoverPrism, classes.hoverTilt, classes.hoverRoll, classes.hoverDimensional, classes.hoverLiquid, classes.hoverDiagonal, classes.hoverDuotone].includes(presentation.hoverClass);
  const beforeBleedClass = [classes.hoverGlow, classes.hoverDuotone].includes(presentation.hoverClass) ? NAME_BEFORE_BLEED_CLASS : "";
  const afterBleedClass = [classes.hoverShine, classes.hoverRoll, classes.hoverDimensional, classes.hoverLiquid, classes.hoverDiagonal, classes.hoverDuotone].includes(presentation.hoverClass) ? NAME_AFTER_BLEED_CLASS : "";
  let content: ReactNode = text;
  if (highlightParts) {
    content = <FuzzyHighlightParts parts={highlightParts} />;
  } else if (highlightQuery) {
    content = <FuzzyHighlightedText text={text} query={highlightQuery} />;
  }
  if (layeredHover) return <span ref={visibility.ref} onContextMenu={onContextMenu} className={[classes.name, NAME_BOX_CLASS, glow ? "overflow-visible" : "overflow-hidden", beforeBleedClass, afterBleedClass, interactionClass, presentation.fontClass, presentation.hoverClass, presentation.animationClass, presentation.animationClass ? classes.hoverAnimated : "", presentation.paintClass.includes(classes.cyclic!) ? classes.cyclic : "", presentation.paintClass === classes.gradient || presentation.paintClass.startsWith(`${classes.gradient} `) ? classes.hoverGradient : ""].filter(Boolean).join(" ")} style={{ ...presentation.variables, ...(glow ? { "--tungstn-username-glow-filter": `url(#${glowId})` } : {}) } as CSSProperties} data-hover-text={text}>
    {glow && <svg className={classes.glowDefinition} width="0" height="0" aria-hidden="true" focusable="false">
      <defs><filter id={glowId} x="-50%" y="-100%" width="200%" height="300%" colorInterpolationFilters="sRGB">
        <feMorphology in="SourceAlpha" operator="dilate" radius="0.5" result="letterCutout" />
        <feGaussianBlur in="SourceGraphic" stdDeviation="2" />
        <feComposite operator="out" in2="letterCutout" />
      </filter></defs>
    </svg>}
    <span className={`${classes.hoverMotion} box-content ${USERNAME_BLEED_CLASS}`}><span className={[classes.name, NAME_BOX_CLASS, "overflow-hidden", presentation.paintClass].filter(Boolean).join(" ")}>{content}</span></span>
  </span>;
  return <span ref={visibility.ref} onContextMenu={onContextMenu} className={[classes.name, NAME_BOX_CLASS, "overflow-hidden", afterBleedClass, interactionClass, presentation.fontClass, presentation.paintClass, presentation.animationClass, presentation.hoverClass].filter(Boolean).join(" ")} style={presentation.variables as CSSProperties} data-hover-text={presentation.hoverClass === classes.hoverShine ? text : undefined}>{content}</span>;
}

export function useUsernamePreviewMotion(enabled: boolean) {
  const viewer = useUsernameViewerPolicy();
  return useNameVisibility(enabled && !viewer.reduced && !viewer.forced && viewer.active, true);
}

export function useCachedProfile(client: string, user: string, observed = false): UserProfile | null {
  const generation = useSyncExternalStore(profileCache.subscribeGeneration, profileCache.getGeneration);
  const subscribe = useCallback((listener: () => void) => profileCache.subscribe(client, user, listener), [client, user, generation]);
  const snapshot = useCallback(() => profileCache.snapshot(client, user), [client, user, generation]);
  useEffect(() => observed ? profileCache.observe(client, user) : undefined, [client, user, generation, observed]);
  return useSyncExternalStore(subscribe, snapshot);
}

export function ConnectedUserName({ clientId, userId, text, highlightQuery, highlightParts, surface, tagColor }: { clientId: string; userId: string; text: string; highlightQuery?: string; highlightParts?: readonly FuzzyHighlightPart[]; surface: UsernameSurface; tagColor?: string | null }) {
  const [visible, setVisible] = useState(false);
  const profile = useCachedProfile(clientId, userId, visible);
  return <StyledUserName clientId={clientId} userId={userId} text={text} highlightQuery={highlightQuery} highlightParts={highlightParts} style={profile?.username_style} tagColor={tagColor} surface={surface} onVisibilityChange={setVisible} />;
}
