import { describe, expect, it } from "vitest";
import { getVoiceErrorMessage, serializeVoiceError } from "./voice-errors";

describe("voice errors", () => {
  it("serializes Error details and nested causes", () => {
    const error = new Error("outer", {
      cause: new TypeError("inner"),
    });

    expect(serializeVoiceError(error)).toEqual({
      name: "Error",
      message: "outer",
      cause: "TypeError: inner",
    });
  });

  it("serializes non-Error thrown values", () => {
    expect(getVoiceErrorMessage("failure")).toBe("failure");
    expect(serializeVoiceError("failure")).toEqual({
      name: null,
      message: "failure",
      cause: null,
    });
  });
});
