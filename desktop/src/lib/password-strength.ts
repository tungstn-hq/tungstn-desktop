import { zxcvbn, zxcvbnOptions } from "@zxcvbn-ts/core";
import * as zxcvbnCommonPackage from "@zxcvbn-ts/language-common";
import commonWords from "@zxcvbn-ts/language-en/src/commonWords.json";
import firstnames from "@zxcvbn-ts/language-en/src/firstnames.json";
import lastnames from "@zxcvbn-ts/language-en/src/lastnames.json";
import translations from "@zxcvbn-ts/language-en/src/translations";
import wikipedia from "@zxcvbn-ts/language-en/src/wikipedia.json";

export type PasswordStrengthLabel = "empty" | "weak" | "fair" | "strong" | "excellent";

export interface PasswordStrengthResult {
  score: number;
  label: PasswordStrengthLabel;
  isStrong: boolean;
  feedback: string[];
}

const MIN_PASSWORD_LENGTH = 8;
const MIN_STRONG_SCORE = 3;

let configured = false;

function configureZxcvbn() {
  if (configured) return;

  zxcvbnOptions.setOptions({
    translations,
    graphs: zxcvbnCommonPackage.adjacencyGraphs,
    dictionary: {
      ...zxcvbnCommonPackage.dictionary,
      commonWords,
      firstnames,
      lastnames,
      wikipedia,
    },
  });
  configured = true;
}

function labelForScore(password: string, score: number): PasswordStrengthLabel {
  if (!password) return "empty";
  if (score >= 4) return "excellent";
  if (score >= 3) return "strong";
  if (score >= 2) return "fair";
  return "weak";
}

export function evaluatePasswordStrength(
  password: string,
  userInputs: string[] = [],
): PasswordStrengthResult {
  configureZxcvbn();

  const result = zxcvbn(
    password,
    userInputs.map((input) => input.trim()).filter(Boolean),
  );
  const feedback = [
    result.feedback.warning,
    ...result.feedback.suggestions,
    password && password.length < MIN_PASSWORD_LENGTH
      ? "Use at least 8 characters."
      : "",
  ].filter((item, index, items): item is string => Boolean(item) && items.indexOf(item) === index);

  return {
    score: result.score,
    label: labelForScore(password, result.score),
    isStrong: password.length >= MIN_PASSWORD_LENGTH && result.score >= MIN_STRONG_SCORE,
    feedback,
  };
}
