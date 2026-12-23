/**
 * Reuses the previous tree for JSON-shaped values when the next value is
 * structurally equal. Changed containers retain equal descendants so store
 * selectors can rely on reference identity without serializing whole trees.
 */
export function retainEqualValue<T>(previous: T, next: T): T {
  if (Object.is(previous, next)) return previous;

  if (Array.isArray(previous) && Array.isArray(next)) {
    let unchanged = previous.length === next.length;
    const retained = next.map((value, index) => {
      const candidate = retainEqualValue(previous[index], value);
      if (!Object.is(candidate, previous[index])) unchanged = false;
      return candidate;
    });
    return (unchanged ? previous : retained) as T;
  }

  if (isRecord(previous) && isRecord(next)) {
    const previousKeys = Object.keys(previous);
    const nextKeys = Object.keys(next);
    let unchanged = previousKeys.length === nextKeys.length;
    const retained: Record<string, unknown> = {};
    for (const key of nextKeys) {
      const candidate = retainEqualValue(previous[key], next[key]);
      retained[key] = candidate;
      if (!Object.hasOwn(previous, key) || !Object.is(candidate, previous[key])) {
        unchanged = false;
      }
    }
    return (unchanged ? previous : retained) as T;
  }

  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object"
    && value !== null
    && Object.getPrototypeOf(value) === Object.prototype;
}
