/**
 * SDK pagination remains page-oriented; the frontend reveals those pages in
 * smaller commits to protect the renderer frame budget.
 */
export const TIMELINE_HISTORY_PREPEND_COMMIT = {
  maxItems: 5,
  intervalMs: 16,
} as const;
