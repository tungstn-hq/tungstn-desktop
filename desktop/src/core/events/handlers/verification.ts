import type { AppEvent, VerificationSession } from "@/core/types";

interface VerificationEventDeps {
  applyVerificationSession: (session: VerificationSession) => void;
}

export function handleVerificationEvent(event: AppEvent, deps: VerificationEventDeps): boolean {
  if (event.domain !== "VerificationSessionChanged") return false;

  deps.applyVerificationSession(event.payload.session);
  return true;
}
