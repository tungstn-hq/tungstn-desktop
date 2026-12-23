import * as React from "react";
import { Slot } from "radix-ui";

import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useWindowActive } from "@/hooks/use-window-active";

const AvatarAutoplayContext = React.createContext(false);
const AvatarInteractionContext = React.createContext(false);

export function AvatarMotionPolicyProvider({
  autoplayGifs,
  children,
  windowActive,
}: React.PropsWithChildren<{
  autoplayGifs: boolean;
  windowActive: boolean;
}>) {
  return (
    <AvatarAutoplayContext.Provider value={autoplayGifs && windowActive}>
      {children}
    </AvatarAutoplayContext.Provider>
  );
}

export function AvatarMotionProvider({ children }: React.PropsWithChildren) {
  const autoplayGifs = usePreference<boolean>(preferenceKeys.autoplayGifs, false);
  const windowActive = useWindowActive();

  return (
    <AvatarMotionPolicyProvider
      autoplayGifs={autoplayGifs.value}
      windowActive={windowActive}
    >
      {children}
    </AvatarMotionPolicyProvider>
  );
}

/**
 * Makes every Avatar inside the child respond to the child's hover state.
 * Slot keeps this behavior DOM-transparent so row layout and styling remain
 * owned by the feature that renders the row.
 */
export const AvatarInteractionTrigger = React.forwardRef<
  HTMLElement,
  React.ComponentPropsWithoutRef<typeof Slot.Root>
>(function AvatarInteractionTrigger(
  {
    children,
    onPointerEnter,
    onPointerLeave,
    ...props
  },
  ref,
) {
  const [interactionActive, setInteractionActive] = React.useState(false);

  return (
    <AvatarInteractionContext.Provider value={interactionActive}>
      <Slot.Root
        ref={ref}
        onPointerEnter={(event) => {
          onPointerEnter?.(event);
          if (!event.defaultPrevented) setInteractionActive(true);
        }}
        onPointerLeave={(event) => {
          onPointerLeave?.(event);
          if (!event.defaultPrevented) setInteractionActive(false);
        }}
        {...props}
      >
        {children}
      </Slot.Root>
    </AvatarInteractionContext.Provider>
  );
});

export function useAvatarAutoplayActive(): boolean {
  return React.useContext(AvatarAutoplayContext);
}

export function useAvatarInteractionActive(): boolean {
  return React.useContext(AvatarInteractionContext);
}

export function useAvatarMotionActive(): boolean {
  const autoplayActive = React.useContext(AvatarAutoplayContext);
  const interactionActive = React.useContext(AvatarInteractionContext);
  return autoplayActive || interactionActive;
}
