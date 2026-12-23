import { loginSuccessClientId } from "@/stores/client-session-model";
import type { TFunction } from "i18next";

export type LoginStep = "homeserver" | "credentials";
export type AuthMode = "sign-in" | "create-account" | "reset-password";
export type ResetPhase = "request" | "token" | "complete" | "done";

export function getLoginSubtitle(
    t: TFunction,
    step: LoginStep,
    authMode: AuthMode,
): string {
    if (step === "homeserver") {
        return t("auth.subtitle.chooseProvider", { defaultValue: "Sign in or create an account with your provider" });
    }

    switch (authMode) {
        case "create-account":
            return t("auth.subtitle.createAccount", { defaultValue: "Create an account" });
        case "reset-password":
            return t("auth.subtitle.resetPassword", { defaultValue: "Reset your password" });
        case "sign-in":
            return t("auth.subtitle.signIn", { defaultValue: "Sign in to continue" });
    }
}

export function createClientSecret(): string {
    const bytes = new Uint8Array(16);
    if (globalThis.crypto?.getRandomValues) {
        globalThis.crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < bytes.length; i += 1) {
            bytes[i] = Math.floor(Math.random() * 256);
        }
    }

    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function getServerOrigin(rawUrl: string | null | undefined): string | null {
    if (!rawUrl) return null;
    try {
        return new URL(rawUrl).origin;
    } catch {
        return null;
    }
}

export function passwordStrengthColorClass(score: number): string {
    if (score >= 4) return "bg-primary";
    if (score >= 3) return "bg-success";
    if (score >= 2) return "bg-warning";
    return "bg-destructive";
}

export function isSuccessfulAuthResult(result: unknown): boolean {
    return loginSuccessClientId(result) !== null;
}
