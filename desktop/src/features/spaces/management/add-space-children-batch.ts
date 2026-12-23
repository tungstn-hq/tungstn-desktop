export type AddSpaceChildrenBatchResult = {
  successfulIds: string[];
  failures: Map<string, string>;
};

export async function addSpaceChildrenBatch(
  childIds: string[],
  addChild: (childId: string) => Promise<void>,
): Promise<AddSpaceChildrenBatchResult> {
  const outcomes = await Promise.all(
    childIds.map(async (childId) => {
      try {
        await addChild(childId);
        return { childId, error: null };
      } catch (error) {
        return {
          childId,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
  const successfulIds: string[] = [];
  const failures = new Map<string, string>();
  for (const outcome of outcomes) {
    if (outcome.error === null) {
      successfulIds.push(outcome.childId);
    } else {
      failures.set(outcome.childId, outcome.error);
    }
  }
  return { successfulIds, failures };
}
