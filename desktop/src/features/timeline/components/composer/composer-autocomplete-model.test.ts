import { describe, expect, it } from "vitest";
import { detectAutocompleteState } from "./composer-autocomplete-model";

describe("detectAutocompleteState", () => {
  it("only opens command queries from a slash in the first character", () => {
    expect(detectAutocompleteState("/", 1)).toEqual({
      kind: "command",
      query: "",
      start: 0,
      end: 1,
    });
    expect(detectAutocompleteState("/g", 2)).toEqual({
      kind: "command",
      query: "g",
      start: 0,
      end: 2,
    });

    expect(detectAutocompleteState("hello /g", "hello /g".length)).toBeNull();
    expect(detectAutocompleteState("hello/g", "hello/g".length)).toBeNull();
    expect(detectAutocompleteState("(/g", "(/g".length)).toBeNull();
  });

  it("opens a fresh emoji query immediately after a completed custom emoji token", () => {
    const value = ":tungstn::";

    expect(detectAutocompleteState(value, value.length)).toEqual({
      kind: "emoji",
      query: "",
      start: value.length - 1,
      end: value.length,
    });
  });

  it("opens a fresh emoji query immediately after a native emoji", () => {
    const value = "😀:";

    expect(detectAutocompleteState(value, value.length)).toEqual({
      kind: "emoji",
      query: "",
      start: value.length - 1,
      end: value.length,
    });
  });

  it("does not treat completed custom emoji or normal words ending with colon as active emoji queries", () => {
    expect(detectAutocompleteState(":tungstn:", ":tungstn:".length)).toBeNull();
    expect(detectAutocompleteState("hello:", "hello:".length)).toBeNull();
  });
});
