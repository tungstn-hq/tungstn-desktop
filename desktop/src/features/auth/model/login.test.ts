import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import {
    createClientSecret,
    getLoginSubtitle,
    getServerOrigin,
    isSuccessfulAuthResult,
    passwordStrengthColorClass,
} from "./login";

const translate = ((_key: string, options?: { defaultValue?: string }) =>
    options?.defaultValue ?? _key) as TFunction;

describe("login model", () => {
    it("returns localized subtitles for each login state", () => {
        expect(getLoginSubtitle(translate, "homeserver", "sign-in")).toBe("Sign in or create an account with your provider");
        expect(getLoginSubtitle(translate, "credentials", "sign-in")).toBe("Sign in to continue");
        expect(getLoginSubtitle(translate, "credentials", "create-account")).toBe("Create an account");
        expect(getLoginSubtitle(translate, "credentials", "reset-password")).toBe("Reset your password");
    });

    it("creates Matrix client secrets as 16 random bytes encoded in hex", () => {
        expect(createClientSecret()).toMatch(/^[0-9a-f]{32}$/);
    });

    it("normalizes server origins and ignores invalid URLs", () => {
        expect(getServerOrigin("https://matrix.example/path?x=1")).toBe("https://matrix.example");
        expect(getServerOrigin("not a url")).toBeNull();
        expect(getServerOrigin(null)).toBeNull();
    });

    it("maps password scores to strength color classes", () => {
        expect(passwordStrengthColorClass(4)).toBe("bg-primary");
        expect(passwordStrengthColorClass(3)).toBe("bg-success");
        expect(passwordStrengthColorClass(2)).toBe("bg-warning");
        expect(passwordStrengthColorClass(1)).toBe("bg-destructive");
    });

    it("detects successful native and SSO auth results", () => {
        expect(isSuccessfulAuthResult({ AlreadyLoggedIn: { client_id: "client" } })).toBe(true);
        expect(isSuccessfulAuthResult({ Success: { client_id: "client" } })).toBe(true);
        expect(isSuccessfulAuthResult("AlreadyLoggedIn")).toBe(false);
        expect(isSuccessfulAuthResult({ Success: {} })).toBe(false);
        expect(isSuccessfulAuthResult({ AlreadyLoggedIn: null })).toBe(false);
        expect(isSuccessfulAuthResult({ Failure: "bad_password" })).toBe(false);
        expect(isSuccessfulAuthResult(null)).toBe(false);
    });
});
