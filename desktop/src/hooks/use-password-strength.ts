import { useEffect, useMemo, useState } from "react";
import type { PasswordStrengthResult } from "@/lib/password-strength";

type Evaluator = typeof import("@/lib/password-strength").evaluatePasswordStrength;
let loadedEvaluator: Evaluator | undefined;

function unevaluatedPasswordStrength(password: string): PasswordStrengthResult {
  return {
    score: 0,
    label: password ? "weak" : "empty",
    isStrong: false,
    feedback: [],
  };
}

export function usePasswordStrength(
  password: string,
  userInputs: readonly string[] = [],
): PasswordStrengthResult {
  const [evaluate, setEvaluate] = useState<Evaluator | undefined>(() => loadedEvaluator);
  useEffect(() => {
    if (!password || evaluate) return;
    let active = true;
    void import("@/lib/password-strength")
      .then(({ evaluatePasswordStrength }) => {
        loadedEvaluator = evaluatePasswordStrength;
        if (active) setEvaluate(() => evaluatePasswordStrength);
      })
      .catch(() => {
        // Keep submission disabled and let the next edit retry a failed dictionary load.
      });
    return () => { active = false; };
  }, [password, evaluate]);

  // Callers pass inline arrays. Re-evaluate when their contents or the password change.
  const contextKey = JSON.stringify(userInputs);
  return useMemo(
    () => password && evaluate ? evaluate(password, [...userInputs]) : unevaluatedPasswordStrength(password),
    [evaluate, password, contextKey],
  );
}
