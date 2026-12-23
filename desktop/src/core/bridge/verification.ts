import { commands } from "../../generated/bindings";
import type {
  DeviceInfo,
  IdentityResetResult,
  IgnoredDeviceTrustOverride,
  RecoveryKeyCreationResult,
  RoomKeyBackupRestoreResult,
  SasEmoji,
  SecurityState,
  UnableToDecryptDiagnostics,
  UserIdentityVerificationState,
  VerificationFlowRef,
  VerificationFlowState,
  VerificationSession,
} from "../types";
import { unwrap } from "./common";

export async function getSecurityState(
  clientId: string,
): Promise<SecurityState> {
  return unwrap(await commands.getSecurityState(clientId));
}

export async function getDevices(clientId: string): Promise<DeviceInfo[]> {
  return unwrap(await commands.getDevices(clientId));
}

export async function getUserIdentityVerificationState(
  clientId: string,
  userId: string,
): Promise<UserIdentityVerificationState> {
  return unwrap(
    await commands.getUserIdentityVerificationState(clientId, userId),
  );
}

export async function getIgnoredDeviceTrustOverrides(
  clientId: string,
  userId: string,
): Promise<IgnoredDeviceTrustOverride[]> {
  return unwrap(await commands.getIgnoredDeviceTrustOverrides(clientId, userId));
}

export async function requestSelfVerification(
  clientId: string,
): Promise<VerificationFlowRef> {
  return unwrap(await commands.requestSelfVerification(clientId));
}

export async function requestDeviceVerification(
  clientId: string,
  deviceId: string,
): Promise<VerificationFlowRef> {
  return unwrap(await commands.requestDeviceVerification(clientId, deviceId));
}

export async function requestUserVerification(
  clientId: string,
  userId: string,
): Promise<VerificationFlowRef> {
  return unwrap(await commands.requestUserVerification(clientId, userId));
}

export async function acceptVerification(
  clientId: string,
  flow: VerificationFlowRef,
): Promise<void> {
  unwrap(await commands.acceptVerification(clientId, flow));
}

export async function confirmSasVerification(
  clientId: string,
  flow: VerificationFlowRef,
): Promise<void> {
  unwrap(await commands.confirmSasVerification(clientId, flow));
}

export async function mismatchSasVerification(
  clientId: string,
  flow: VerificationFlowRef,
): Promise<void> {
  unwrap(await commands.mismatchSasVerification(clientId, flow));
}

export async function cancelVerification(
  clientId: string,
  flow: VerificationFlowRef,
): Promise<void> {
  unwrap(await commands.cancelVerification(clientId, flow));
}

export async function getSasEmojis(
  clientId: string,
  flow: VerificationFlowRef,
): Promise<SasEmoji[]> {
  return unwrap(await commands.getSasEmojis(clientId, flow));
}

export async function getVerificationFlowState(
  clientId: string,
  flow: VerificationFlowRef,
): Promise<VerificationFlowState> {
  return unwrap(await commands.getVerificationFlowState(clientId, flow));
}

export async function getVerificationSessions(
  clientId: string,
): Promise<VerificationSession[]> {
  return unwrap(await commands.getVerificationSessions(clientId));
}

export async function resetIgnoredDeviceTrust(
  clientId: string,
  userId: string,
  deviceId: string,
): Promise<void> {
  unwrap(await commands.resetIgnoredDeviceTrust(clientId, userId, deviceId));
}

export async function deleteDevice(
  clientId: string,
  deviceId: string,
  password?: string | null,
): Promise<void> {
  unwrap(await commands.deleteDevice(clientId, deviceId, password ?? null));
}

export async function cleanupAllOtherSessions(
  clientId: string,
  password: string,
): Promise<number> {
  return unwrap(await commands.cleanupAllOtherSessions(clientId, password));
}

export async function enableRecovery(
  clientId: string,
): Promise<RecoveryKeyCreationResult> {
  return unwrap(await commands.enableRecovery(clientId));
}

export async function changeRecoveryKey(
  clientId: string,
): Promise<RecoveryKeyCreationResult> {
  return unwrap(await commands.changeRecoveryKey(clientId));
}

export async function resetIdentity(clientId: string): Promise<IdentityResetResult> {
  return unwrap(await commands.resetIdentity(clientId));
}

export async function continueResetIdentityWithPassword(
  clientId: string,
  password: string,
  uiaaSession?: string | null,
): Promise<IdentityResetResult> {
  return unwrap(
    await commands.continueResetIdentityWithPassword(
      clientId,
      password,
      uiaaSession ?? null,
    ),
  );
}

export async function continueResetIdentityOauth(clientId: string): Promise<IdentityResetResult> {
  return unwrap(await commands.continueResetIdentityOauth(clientId));
}

export async function cancelResetIdentity(clientId: string): Promise<void> {
  unwrap(await commands.cancelResetIdentity(clientId));
}

export async function recoverWithRecoveryKey(
  clientId: string,
  recoveryKey: string,
): Promise<void> {
  unwrap(await commands.recoverWithRecoveryKey(clientId, recoveryKey));
}

export async function restoreRoomKeysFromBackup(
  clientId: string,
  roomId: string,
): Promise<RoomKeyBackupRestoreResult> {
  return unwrap(await commands.restoreRoomKeysFromBackup(clientId, roomId));
}

export async function diagnoseUnableToDecrypt(
  clientId: string,
  roomId: string,
  eventId: string,
): Promise<UnableToDecryptDiagnostics> {
  return unwrap(await commands.diagnoseUnableToDecrypt(clientId, roomId, eventId));
}
