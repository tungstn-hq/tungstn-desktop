/**
 * Coalesces concurrent async calls for the same key into a single in-flight
 * execution plus at most one trailing rerun of the latest queued task if
 * invoked again before settlement.
 */
export interface SingleFlightRunner<TKey extends string = string> {
  run: (key: TKey, task: () => Promise<void>) => Promise<void>;
  clear: (key?: TKey) => void;
}

export function createSingleFlightByKey<TKey extends string = string>(): SingleFlightRunner<TKey> {
  const inFlight = new Map<TKey, Promise<void>>();
  const pendingTasks = new Map<TKey, () => Promise<void>>();

  return {
    run: async (key, task) => {
      const existing = inFlight.get(key);
      if (existing) {
        pendingTasks.set(key, task);
        await existing;
        return;
      }

      let runner: Promise<void> | undefined;
      runner = (async () => {
        let nextTask: (() => Promise<void>) | undefined = task;
        try {
          while (nextTask) {
            const currentTask = nextTask;
            nextTask = undefined;
            await currentTask();
            if (inFlight.get(key) !== runner) break;
            nextTask = pendingTasks.get(key);
            if (nextTask) {
              pendingTasks.delete(key);
            }
          }
        } finally {
          if (inFlight.get(key) === runner) {
            inFlight.delete(key);
            pendingTasks.delete(key);
          }
        }
      })();

      inFlight.set(key, runner);
      await runner;
    },
    clear: (key) => {
      if (key === undefined) {
        inFlight.clear();
        pendingTasks.clear();
      } else {
        inFlight.delete(key);
        pendingTasks.delete(key);
      }
    },
  };
}
