import { SecuritySettingsVerificationFlow } from "@/features/settings/components/security-settings-verification-flow";
import type { VerificationFlowRef } from "@/core/types";

export function SecuritySettingsActiveVerificationFlow({
  clientId,
  flow,
  deviceId,
  isCurrent,
  onComplete,
  onCancel,
}: {
  clientId: string;
  flow: VerificationFlowRef;
  deviceId: string | null;
  isCurrent: () => boolean;
  onComplete: () => void;
  onCancel: () => void;
}) {
  return (
    <SecuritySettingsVerificationFlow
      clientId={clientId}
      flow={flow}
      deviceId={deviceId}
      isCurrent={isCurrent}
      onComplete={onComplete}
      onCancel={onCancel}
    />
  );
}
