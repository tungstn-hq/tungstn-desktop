import { createContext, useContext, type ReactNode } from "react";

const AnimatedImagePlaybackHoverContext = createContext(false);

export function AnimatedImagePlaybackHoverProvider({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  return (
    <AnimatedImagePlaybackHoverContext.Provider value={active}>
      {children}
    </AnimatedImagePlaybackHoverContext.Provider>
  );
}

export function useAnimatedImagePlaybackHover(): boolean {
  return useContext(AnimatedImagePlaybackHoverContext);
}
