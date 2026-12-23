import { describe, expect, it } from "vitest";
import { detectComposerGifCommandState } from "./use-composer-gif-command";

describe("detectComposerGifCommandState", () => {
  it("detects a GIF slash command at the start of the composer", () => {
    expect(detectComposerGifCommandState("/gif goku", 9)).toEqual({
      query: "goku",
      start: 0,
      end: 9,
    });
  });

  it("keeps multi-word GIF queries intact", () => {
    expect(detectComposerGifCommandState("/gif super saiyan", 17)?.query).toBe("super saiyan");
  });

  it("requires the command to own the composer draft", () => {
    expect(detectComposerGifCommandState("look /gif goku", 14)).toBeNull();
    expect(detectComposerGifCommandState("/gif goku\nextra", 9)).toBeNull();
  });

  it("ignores slash commands with non-GIF names", () => {
    expect(detectComposerGifCommandState("/gift goku", 10)).toBeNull();
  });
});
