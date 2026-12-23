import type { TFunction } from "i18next";

/** Only the explicit export fields enter the kit; never spread session objects. */
export function emergencyKitContent(t: TFunction, kit: {
  userId: string; homeserver: string; key: string; createdAt: string;
}): string {
  return [
    t("securitySetup.kit.title", { defaultValue: "Tungstn emergency recovery kit" }),
    "",
    t("securitySetup.kit.account", { defaultValue: "Matrix ID: {{userId}}", userId: kit.userId }),
    t("securitySetup.kit.server", { defaultValue: "Homeserver: {{homeserver}}", homeserver: kit.homeserver }),
    t("securitySetup.kit.created", { defaultValue: "Key created (UTC): {{createdAt}}", createdAt: kit.createdAt }),
    "",
    t("settings.security.recovery.keyLabel", { defaultValue: "Recovery key" }),
    kit.key,
    "",
    t("securitySetup.kit.keepSafe", { defaultValue: "Keep this kit private, in a password manager or another safe place you can access if you lose your devices. Anyone with this key may be able to access your encrypted history." }),
    "",
    t("securitySetup.kit.restore", { defaultValue: "To restore your encrypted chats:" }),
    t("securitySetup.kit.signIn", { defaultValue: "1. Install a Matrix client such as Tungstn and sign in to the Matrix ID above using your usual password or sign-in provider. Select the homeserver above if needed. This kit does not sign you in." }),
    t("securitySetup.kit.enterKey", { defaultValue: "2. When asked to confirm the new device or restore encrypted chats, choose Use recovery key and paste the complete recovery key above. In Tungstn you can also open Settings, Security, and the guided setup." }),
    t("securitySetup.kit.wait", { defaultValue: "3. Wait for device confirmation and history recovery. Only messages available in your backup can be restored; some older messages may remain unavailable." }),
    "",
    t("securitySetup.kit.password", { defaultValue: "Your account password cannot unlock your encrypted history. This kit contains no account password, access token, or message content." }),
    t("securitySetup.kit.replacement", { defaultValue: "If you replace your recovery key, save a new kit. This kit will no longer restore the current recovery setup." }),
    "",
  ].join("\n");
}
