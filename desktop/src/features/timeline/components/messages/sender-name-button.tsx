import * as React from "react";
import { useUserContextMenu } from "@/components/user-context-menu";
import { Button } from "@/components/ui/button";
import { ConnectedUserName, type UsernameSurface } from "@/features/profile";
import { PowerLevelTagIcon, type ResolvedTag } from "@/features/room-members";
import { cn } from "@/lib/utils";

export const SenderNameButton = React.forwardRef<
  HTMLButtonElement,
  Omit<React.ComponentProps<typeof Button>, "children"> & {
    clientId: string;
    userId: string;
    children: string;
    highlighted?: boolean;
    selfMention?: boolean;
    tag?: ResolvedTag | null;
  }
>(function SenderNameButton(
  { clientId, userId, children, className, type = "button", highlighted = false, selfMention = false, tag = null, ...props },
  ref,
) {
  const onContextMenu = useUserContextMenu(clientId, userId, children);
  let surface: UsernameSurface = "timeline";
  if (selfMention) surface = "timeline-mention";
  if (highlighted) surface = "timeline-highlight";
  return (
    <>
      <Button
        ref={ref}
        onContextMenu={onContextMenu}
        type={type}
        variant="link"
        size="inline"
        className={cn(
          "mx_SenderProfile min-w-0 justify-start text-left text-sm font-bold",
          className,
        )}
        {...props}
      >
        <ConnectedUserName
          clientId={clientId}
          userId={userId}
          text={children}
          surface={surface}
          tagColor={tag?.color ?? null}
        />
      </Button>
      {tag?.icon && (
        <PowerLevelTagIcon
          clientId={clientId}
          icon={tag.icon}
          className="size-4 shrink-0 self-center"
        />
      )}
    </>
  );
});

SenderNameButton.displayName = "SenderNameButton";
