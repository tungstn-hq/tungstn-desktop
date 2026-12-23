import { TypingIndicator } from "./typing-indicator";
import type { TypingKnownUser } from "./typing-known-users";

export function TypingIndicatorOverlay({
  active,
  clientId,
  knownUsers,
  userIds,
}: {
  active: boolean;
  clientId: string;
  knownUsers: ReadonlyMap<string, TypingKnownUser>;
  userIds: string[];
}) {
  return (
    <div
      className={`pointer-events-none absolute inset-x-0 bottom-0 z-10 h-4 bg-background transition-all duration-[60ms] ease-out ${active ? "translate-y-0 opacity-100" : "translate-y-1 opacity-0"}`}
    >
      <div className="h-4 px-4">
        <TypingIndicator clientId={clientId} userIds={userIds} knownUsers={knownUsers} />
      </div>
    </div>
  );
}
