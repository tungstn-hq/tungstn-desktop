import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import type { RemoteAnimatedImageFailureReason } from "@/core/platform/remote-animated-image";
import {
  isRemoteAnimatedImageSessionApproved,
  loadRemoteAnimatedImageForClient,
  PreviewCancelledError,
  retainCachedRemoteAnimatedImage,
  type RemoteAnimatedImageHandle,
  type RemoteAnimatedImageLoadPriority,
} from "../../model/remote-animated-image-cache";
import {
  isTrustedRemoteGifOriginMatch,
  useTrustedRemoteGifOriginsStore,
} from "../../state/trusted-remote-gif-origins-store";
import { CollapsedImageMessage, ImageMessage } from "../media/image-message";
import { getImageTypeLabel } from "../media/media-classification";
import { remoteAnimatedImageMimeType } from "./remote-animated-image";

const EMPTY_ORIGINS: string[] = [];

const LARGE_FAILURE_REASONS = new Set<RemoteAnimatedImageFailureReason>([
  "too_large",
  "frame_too_large",
  "too_many_frames",
  "total_pixel_limit",
]);

type LoadTrigger = "none" | "cache" | "auto" | "session" | "manual";

export interface RemoteImagePreviewProps {
  clientId: string;
  url: string;
  autoplayGifs: boolean;
  collapseImagesByDefault: boolean;
  autoLoadRemoteGifLinks: boolean;
}

export function RemoteImagePreview({
  clientId,
  url,
  autoplayGifs,
  collapseImagesByDefault,
  autoLoadRemoteGifLinks,
}: RemoteImagePreviewProps) {
  const { t } = useTranslation();
  const contentId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<RemoteAnimatedImageHandle | null>(null);
  const mountedRef = useRef(true);
  const requestTokenRef = useRef(0);
  const collapseImagesByDefaultRef = useRef(collapseImagesByDefault);
  const prevCollapseImagesByDefaultRef = useRef(collapseImagesByDefault);

  const [handle, setHandle] = useState<RemoteAnimatedImageHandle | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "failed">("idle");
  const [failureReason, setFailureReason] = useState<RemoteAnimatedImageFailureReason | null>(null);
  const [loadTrigger, setLoadTrigger] = useState<LoadTrigger>("none");
  const [expandedFromCollapsed, setExpandedFromCollapsed] = useState(false);
  const [imageCollapsed, setImageCollapsed] = useState(collapseImagesByDefault);

  collapseImagesByDefaultRef.current = collapseImagesByDefault;

  const origin = useMemo(() => {
    try {
      return new URL(url).origin;
    } catch {
      return "";
    }
  }, [url]);

  const originTrusted = useTrustedRemoteGifOriginsStore((state) => {
    if (!clientId || !origin || !Object.hasOwn(state.originsByAccount, clientId)) return false;
    return isTrustedRemoteGifOriginMatch(
      state.originsByAccount[clientId] ?? EMPTY_ORIGINS,
      origin,
    );
  });
  const sessionApproved = isRemoteAnimatedImageSessionApproved(clientId, url);
  const autoLoadEligible = autoLoadRemoteGifLinks || originTrusted;

  const releaseCurrentHandle = useCallback(() => {
    const current = handleRef.current;
    handleRef.current = null;
    current?.release();
  }, []);

  const installHandle = useCallback((nextHandle: RemoteAnimatedImageHandle) => {
    const previous = handleRef.current;
    handleRef.current = nextHandle;
    if (previous && previous !== nextHandle) {
      previous.release();
    }
    setHandle(nextHandle);
  }, []);

  useLayoutEffect(() => {
    mountedRef.current = true;
    requestTokenRef.current += 1;
    const defaultCollapsed = collapseImagesByDefaultRef.current;
    const cached = retainCachedRemoteAnimatedImage(clientId, url);
    if (cached) {
      installHandle(cached);
      setLoadTrigger("cache");
      setStatus("idle");
      setFailureReason(null);
      setExpandedFromCollapsed(false);
      setImageCollapsed(defaultCollapsed);
    } else {
      releaseCurrentHandle();
      setHandle(null);
      setLoadTrigger("none");
      setStatus("idle");
      setFailureReason(null);
      setExpandedFromCollapsed(false);
      setImageCollapsed(defaultCollapsed);
    }

    return () => {
      mountedRef.current = false;
      requestTokenRef.current += 1;
      releaseCurrentHandle();
    };
  }, [clientId, installHandle, releaseCurrentHandle, url]);

  useEffect(() => {
    if (prevCollapseImagesByDefaultRef.current === collapseImagesByDefault) return;
    prevCollapseImagesByDefaultRef.current = collapseImagesByDefault;
    setExpandedFromCollapsed(false);
    setImageCollapsed(collapseImagesByDefault);
  }, [collapseImagesByDefault]);

  const triggerLoad = useCallback(async (
    trigger: "auto" | "session" | "manual",
    options: {
      bypassNegativeCache: boolean;
      priority: RemoteAnimatedImageLoadPriority;
    },
  ) => {
    const token = requestTokenRef.current + 1;
    requestTokenRef.current = token;
    setLoadTrigger(trigger);
    if (trigger === "manual") {
      setImageCollapsed(false);
    }
    setFailureReason(null);

    const cached = retainCachedRemoteAnimatedImage(clientId, url, {
      allowPreviewAlias: false,
    });
    if (cached) {
      if (!mountedRef.current || requestTokenRef.current !== token) {
        cached.release();
        return;
      }
      installHandle(cached);
      setStatus("idle");
      return;
    }

    setStatus("loading");
    try {
      const result = await loadRemoteAnimatedImageForClient(clientId, url, {
        bypassNegativeCache: options.bypassNegativeCache,
        priority: options.priority,
        isCancelled: () => !mountedRef.current || requestTokenRef.current !== token,
      });

      if (!mountedRef.current || requestTokenRef.current !== token) {
        if (result.ok) {
          result.handle.release();
        }
        return;
      }

      if (result.ok) {
        installHandle(result.handle);
        setStatus("idle");
        setFailureReason(null);
        return;
      }

      setStatus("failed");
      setFailureReason(result.reason);
    } catch (error) {
      if (!mountedRef.current || requestTokenRef.current !== token) return;
      if (error instanceof PreviewCancelledError) {
        setStatus("idle");
        setFailureReason(null);
        return;
      }
      setStatus("failed");
      setFailureReason("unavailable");
    }
  }, [clientId, installHandle, url]);

  useEffect(() => {
    if (
      !sessionApproved
      || (collapseImagesByDefault && !expandedFromCollapsed)
      || handle
      || handleRef.current
      || status !== "idle"
    ) {
      return;
    }
    void triggerLoad("session", {
      bypassNegativeCache: false,
      priority: "high",
    });
  }, [collapseImagesByDefault, expandedFromCollapsed, handle, sessionApproved, status, triggerLoad]);

  useEffect(() => {
    if (
      !autoLoadEligible
      || collapseImagesByDefault
      || sessionApproved
      || handle
      || handleRef.current
      || status !== "idle"
    ) {
      return;
    }

    if (typeof IntersectionObserver === "undefined") {
      void triggerLoad("auto", {
        bypassNegativeCache: false,
        priority: "normal",
      });
      return;
    }

    const target = containerRef.current;
    if (!target) return;

    let triggered = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (triggered) return;
        if (entries.some((entry) => entry.isIntersecting)) {
          triggered = true;
          observer.disconnect();
          void triggerLoad("auto", {
            bypassNegativeCache: false,
            priority: "normal",
          });
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(target);

    return () => {
      observer.disconnect();
    };
  }, [autoLoadEligible, collapseImagesByDefault, handle, sessionApproved, status, triggerLoad]);

  useEffect(() => {
    if (
      !handle?.isPreviewAlias
      || !autoLoadEligible
      || (collapseImagesByDefault && !expandedFromCollapsed)
      || status !== "idle"
    ) {
      return;
    }
    void triggerLoad("auto", {
      bypassNegativeCache: false,
      priority: "high",
    });
  }, [autoLoadEligible, collapseImagesByDefault, expandedFromCollapsed, handle, status, triggerLoad]);

  useEffect(() => {
    if (
      (loadTrigger === "auto" || loadTrigger === "session")
      && status === "loading"
      && (
        (loadTrigger === "auto" && !autoLoadEligible)
        || (collapseImagesByDefault && !expandedFromCollapsed)
      )
    ) {
      requestTokenRef.current += 1;
      setStatus("idle");
      setLoadTrigger("none");
    }
  }, [autoLoadEligible, collapseImagesByDefault, expandedFromCollapsed, loadTrigger, status]);

  let failureHint: string | null = null;
  if (status === "failed" && failureReason !== null) {
    failureHint = LARGE_FAILURE_REASONS.has(failureReason)
      ? t("timeline.media.image.errors.tooLarge", { defaultValue: "Image too large" })
      : t("timeline.media.image.errors.unavailable", { defaultValue: "Unavailable" });
  }

  const loadOriginalRemoteImage = useCallback(async () => {
    const activeHandle = handleRef.current;
    if (activeHandle && !activeHandle.isPreviewAlias) {
      return {
        bytes: await activeHandle.readBytes(),
        mimeType: activeHandle.mimeType,
      };
    }

    const result = await loadRemoteAnimatedImageForClient(clientId, url, {
      bypassNegativeCache: true,
      priority: "high",
    });
    if (!result.ok) {
      throw new Error("Could not load original remote image");
    }
    try {
      return {
        bytes: await result.handle.readBytes(),
        mimeType: result.handle.mimeType,
      };
    } finally {
      result.handle.release();
    }
  }, [clientId, url]);

  if (handle) {
    const shouldCollapse = (
      loadTrigger === "manual"
      || expandedFromCollapsed
    )
      ? false
      : collapseImagesByDefault;
    const showAliasBar = handle.isPreviewAlias && !shouldCollapse && !imageCollapsed;

    const showAliasAlwaysAllow = !originTrusted && status !== "loading" && Boolean(origin);
    let upgradeLabel: string = t("timeline.media.image.loadFullImage", {
      defaultValue: "Load full image",
    });
    if (status === "loading") {
      upgradeLabel = t("timeline.media.image.loadingFullImage", {
        defaultValue: "Loading full image...",
      });
    } else if (status === "failed") {
      upgradeLabel = `${t("common.actions.retry", { defaultValue: "Retry" })} · ${upgradeLabel}`;
    }

    return (
      <div ref={containerRef} data-timeline-media-container>
        <ImageMessage
          autoplayGifs={autoplayGifs}
          collapseImagesByDefault={shouldCollapse}
          onCollapsedChange={(nextCollapsed) => {
            setImageCollapsed(nextCollapsed);
            setExpandedFromCollapsed(!nextCollapsed);
          }}
          body={url}
          url={url}
          externalPreviewData={handle.objectUrl}
          loadOriginalImage={loadOriginalRemoteImage}
          mimeType={handle.mimeType}
          isAnimated
          width={null}
          height={null}
          previewMedia
        />
        {showAliasBar && (
          <div
            data-remote-image-preview-alias-bar="true"
            className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground"
          >
            <span>
              {t("timeline.media.image.cachedPreviewLabel", {
                defaultValue: "Cached preview",
              })}
            </span>
            <span aria-hidden="true">·</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={status === "loading"}
              aria-busy={status === "loading" ? "true" : undefined}
              onClick={() => {
                void triggerLoad("manual", {
                  bypassNegativeCache: true,
                  priority: "high",
                });
              }}
              className="h-auto px-1 py-0 text-xs text-muted-foreground underline-offset-2 hover:bg-transparent hover:text-foreground hover:underline"
            >
              {upgradeLabel}
            </Button>
            {showAliasAlwaysAllow && (
              <>
                <span aria-hidden="true">·</span>
                <SimpleTooltip
                  content={t("timeline.media.image.alwaysAllowTooltip", {
                    defaultValue: "Always load external images from {{origin}}",
                    origin,
                  })}
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={!clientId}
                    aria-label={t("timeline.media.image.alwaysAllowAria", {
                      defaultValue: "Always load images from {{origin}}",
                      origin,
                    })}
                    onClick={() => {
                      if (!clientId) return;
                      useTrustedRemoteGifOriginsStore.getState().trustOrigin(clientId, origin);
                      void triggerLoad("manual", {
                        bypassNegativeCache: true,
                        priority: "high",
                      });
                    }}
                    className="h-auto px-1 py-0 text-xs text-muted-foreground underline-offset-2 hover:bg-transparent hover:text-foreground hover:underline"
                  >
                    {t("timeline.media.image.alwaysAllow", { defaultValue: "Always allow" })}
                  </Button>
                </SimpleTooltip>
              </>
            )}
            {failureHint && (
              <span data-remote-image-error-hint="true" className="text-xs text-muted-foreground">
                ({failureHint})
              </span>
            )}
          </div>
        )}
      </div>
    );
  }

  if (
    (autoLoadEligible || sessionApproved)
    && collapseImagesByDefault
    && !expandedFromCollapsed
    && status === "idle"
  ) {
    return (
      <div ref={containerRef} data-timeline-media-container>
        <CollapsedImageMessage
          filename={url}
          contentId={contentId}
          imageType={getImageTypeLabel(url, remoteAnimatedImageMimeType(url))}
          onExpand={() => {
            setExpandedFromCollapsed(true);
            setImageCollapsed(false);
            void triggerLoad("manual", {
              bypassNegativeCache: false,
              priority: "high",
            });
          }}
        />
      </div>
    );
  }

  let primaryLabel = (
    <>
      {t("timeline.media.image.loadFromOrigin", {
        defaultValue: "Load image from {{origin}}",
        origin,
      })}
    </>
  );
  if (status === "loading") {
    primaryLabel = (
      <>
        {t("timeline.media.image.loadingFromOrigin", {
          defaultValue: "Loading image from {{origin}}...",
          origin,
        })}
      </>
    );
  } else if (status === "failed") {
    primaryLabel = (
      <>
        <span>{t("common.actions.retry", { defaultValue: "Retry" })} · </span>
        {t("timeline.media.image.loadFromOrigin", {
          defaultValue: "Load image from {{origin}}",
          origin,
        })}
      </>
    );
  }

  const showAlwaysAllow = !originTrusted && status !== "loading" && Boolean(origin);

  return (
    <div
      ref={containerRef}
      data-timeline-media-container
      className="flex flex-wrap items-center gap-1.5"
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-auto max-w-full whitespace-normal break-all"
        disabled={status === "loading"}
        aria-busy={status === "loading" ? "true" : undefined}
        onClick={() => {
          void triggerLoad("manual", {
            bypassNegativeCache: true,
            priority: "high",
          });
        }}
      >
        {primaryLabel}
      </Button>
      {showAlwaysAllow && (
        <SimpleTooltip
          content={t("timeline.media.image.alwaysAllowTooltip", {
            defaultValue: "Always load external images from {{origin}}",
            origin,
          })}
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto text-xs text-muted-foreground hover:text-foreground"
            disabled={!clientId}
            aria-label={t("timeline.media.image.alwaysAllowAria", {
              defaultValue: "Always load images from {{origin}}",
              origin,
            })}
            onClick={() => {
              if (!clientId) return;
              useTrustedRemoteGifOriginsStore.getState().trustOrigin(clientId, origin);
              void triggerLoad("manual", {
                bypassNegativeCache: true,
                priority: "high",
              });
            }}
          >
            {t("timeline.media.image.alwaysAllow", { defaultValue: "Always allow" })}
          </Button>
        </SimpleTooltip>
      )}
      {failureHint && (
        <span
          data-remote-image-error-hint="true"
          className="text-xs text-muted-foreground"
        >
          {failureHint}
        </span>
      )}
    </div>
  );
}
