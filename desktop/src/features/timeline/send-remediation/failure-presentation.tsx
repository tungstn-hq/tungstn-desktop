import type { TFunction } from "i18next";
import type { LocalSendFailureReason } from "@/core/types";

export function ReasonTargets({ reason }: { reason: LocalSendFailureReason }) {
    if (reason.code === "insecure_devices") {
        return (
            <ul className="mt-2 space-y-1 break-words [overflow-wrap:anywhere]">
                {reason.affected.map((affected) => (
                    <li key={affected.user_id}>
                        <span className="font-medium text-foreground">{affected.user_id}</span>
                        <span className="text-muted-foreground">
                            {": "}
                            {affected.device_ids.join(", ")}
                        </span>
                    </li>
                ))}
            </ul>
        );
    }
    if (reason.code === "identity_violations") {
        return (
            <ul className="mt-2 space-y-1 break-words [overflow-wrap:anywhere]">
                {reason.user_ids.map((userId) => (
                    <li key={userId} className="font-medium text-foreground">{userId}</li>
                ))}
            </ul>
        );
    }
    return null;
}

export function localizedPresenter(
    t: TFunction,
    reason: LocalSendFailureReason,
): { description: string; title: string } {
    switch (reason.code) {
        case "transient":
            return {
                title: t("timeline.sendFailure.transient.title", {
                    defaultValue: "Sending was interrupted",
                }),
                description: t("timeline.sendFailure.transient.description", {
                    defaultValue: "Check your connection and try again. Your message is still queued; you do not need to write it again.",
                }),
            };
        case "insecure_devices":
            return {
                title: t("timeline.sendFailure.insecureDevices.title", {
                    defaultValue: "A contact needs to confirm a device",
                }),
                description: t("timeline.sendFailure.insecureDevices.description", {
                    defaultValue: "Ask the people listed below to confirm these devices in their own app, then choose Check again. You cannot confirm their devices for them.",
                }),
            };
        case "identity_violations":
            return {
                title: t("timeline.sendFailure.identityViolations.title", {
                    defaultValue: "A verified identity changed",
                }),
                description: t("timeline.sendFailure.identityViolations.description", {
                    defaultValue: "A previously verified contact has changed their encrypted identity. Check with them, then verify them again to resume this message.",
                }),
            };
        case "cross_verification_required":
            return {
                title: t("timeline.sendFailure.crossVerificationRequired.title", {
                    defaultValue: "Confirm this device to send",
                }),
                description: t("timeline.sendFailure.crossVerificationRequired.description", {
                    defaultValue: "Use another signed-in device or your recovery key. Once this device is ready, Tungstn will retry this queued message.",
                }),
            };
        case "missing_media_content":
            return {
                title: t("timeline.sendFailure.missingMedia.title", {
                    defaultValue: "Attachment data is no longer available",
                }),
                description: t("timeline.sendFailure.missingMedia.description", {
                    defaultValue: "Discard this message and attach the file again.",
                }),
            };
        case "invalid_mime_type":
            return {
                title: t("timeline.sendFailure.invalidMimeType.title", {
                    defaultValue: "Attachment type is invalid",
                }),
                description: t("timeline.sendFailure.invalidMimeType.description", {
                    defaultValue: "Discard this message and add the attachment again with a valid type.",
                }),
            };
        case "generic":
            return {
                title: t("timeline.sendFailure.generic.title", {
                    defaultValue: "Message could not be sent",
                }),
                description: t("timeline.sendFailure.generic.description", {
                    defaultValue: "Try again. If sending still fails, check your connection and the message details below.",
                }),
            };
        case "unknown":
            return {
                title: t("timeline.sendFailure.unknown.title", {
                    defaultValue: "Message needs attention",
                }),
                description: t("timeline.sendFailure.unknown.description", {
                    defaultValue: "Tungstn could not identify the problem. You can retry or discard this message; no security settings will be changed.",
                }),
            };
    }
}
