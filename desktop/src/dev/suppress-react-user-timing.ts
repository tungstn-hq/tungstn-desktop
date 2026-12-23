const REACT_COMPONENT_MEASURE_PREFIX = "\u200b";
const REACT_COMPONENT_TRACK = "Components ⚛";
const REACT_SCHEDULER_TRACK_GROUP = "Scheduler ⚛";

declare global {
  interface Window {
    __tungstnReactUserTimingSuppressed?: boolean;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasReactDevToolsTimingDetail(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const detail = value.detail;
  if (!isRecord(detail)) return false;
  const devtools = detail.devtools;
  if (!isRecord(devtools)) return false;

  return (
    devtools.track === REACT_COMPONENT_TRACK ||
    devtools.trackGroup === REACT_SCHEDULER_TRACK_GROUP
  );
}

function isReactUserTimingMeasure(
  measureName: string,
  startOrMeasureOptions?: string | PerformanceMeasureOptions,
): boolean {
  return (
    measureName.startsWith(REACT_COMPONENT_MEASURE_PREFIX) ||
    hasReactDevToolsTimingDetail(startOrMeasureOptions)
  );
}

if (
  import.meta.env.DEV &&
  typeof window !== "undefined" &&
  typeof performance !== "undefined" &&
  typeof performance.measure === "function" &&
  !window.__tungstnReactUserTimingSuppressed
) {
  window.__tungstnReactUserTimingSuppressed = true;

  const measure = performance.measure.bind(performance);

  performance.measure = ((measureName, startOrMeasureOptions, endMark) => {
    if (isReactUserTimingMeasure(measureName, startOrMeasureOptions)) {
      return undefined as unknown as PerformanceMeasure;
    }

    return measure(measureName, startOrMeasureOptions, endMark);
  }) satisfies Performance["measure"];
}
