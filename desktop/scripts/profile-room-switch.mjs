#!/usr/bin/env node

import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 9222;
const DEFAULT_DURATION_MS = 2500;

function usage() {
  return [
    "Usage:",
    "  node desktop/scripts/profile-room-switch.mjs --source <room-id-or-label> --destination <room-id-or-label>",
    "",
    "Options:",
    "  --host <host>              DevTools host. Defaults to 127.0.0.1.",
    "  --port <port>              DevTools port. Defaults to 9222.",
    "  --target <substring>       Page URL/title substring.",
    "  --source <room>            Source room ID or exact accessible label.",
    "  --destination <room>       Destination room ID or exact accessible label.",
    "  --duration <ms>            Sample duration after the click. Defaults to 2500.",
    "  --runs <count>             Number of source -> destination samples. Defaults to 1.",
    "  --out <path>               JSON output path.",
  ].join("\n");
}

function parseArgs(argv) {
  const options = {
    destination: null,
    durationMs: DEFAULT_DURATION_MS,
    host: DEFAULT_HOST,
    outPath: null,
    port: DEFAULT_PORT,
    runs: 1,
    source: null,
    target: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    }
    const value = argv[index + 1];
    if (!value) throw new Error(`Missing value for ${arg}`);
    index += 1;
    if (arg === "--host") options.host = value;
    else if (arg === "--port") options.port = Number(value);
    else if (arg === "--target") options.target = value;
    else if (arg === "--source") options.source = value;
    else if (arg === "--destination") options.destination = value;
    else if (arg === "--duration") options.durationMs = Number(value);
    else if (arg === "--runs") options.runs = Number(value);
    else if (arg === "--out") options.outPath = value;
    else throw new Error(`Unknown option: ${arg}`);
  }

  if (!options.source || !options.destination) {
    throw new Error("Both --source and --destination are required");
  }
  if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error("Invalid run count");
  if (!Number.isFinite(options.durationMs) || options.durationMs <= 0) throw new Error("Invalid duration");
  if (!Number.isInteger(options.port) || options.port <= 0) throw new Error("Invalid DevTools port");
  return options;
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Request failed ${response.status}: ${url}`);
  return response.json();
}

async function selectPage({ host, port, target }) {
  const pages = await fetchJson(`http://${host}:${port}/json/list`);
  const candidates = pages
    .filter((page) => page.type === "page" && page.webSocketDebuggerUrl)
    .filter((page) => !target || `${page.title ?? ""} ${page.url ?? ""}`.includes(target))
    .sort((left, right) => {
      const score = (page) => (
        (/localhost|127\.0\.0\.1|app/i.test(page.url ?? "") ? 100 : 0)
        + (!/^devtools:|^chrome:/i.test(page.url ?? "") ? 10 : 0)
      );
      return score(right) - score(left);
    });
  if (candidates.length === 0) throw new Error("No matching Electron page target was found");
  return candidates[0];
}

async function connectCdp(webSocketDebuggerUrl) {
  const socket = new WebSocket(webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (!message.id || !pending.has(message.id)) return;
    const request = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(request.timeout);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out connecting to DevTools")), 10_000);
    socket.addEventListener("open", () => {
      clearTimeout(timeout);
      resolve();
    }, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  return {
    close: () => socket.close(),
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for ${method}`));
        }, 30_000);
        pending.set(id, { reject, resolve, timeout });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

function selectRoomInPage() {
  return async function selectRoom(target) {
    const roomButtons = Array.from(document.querySelectorAll("button[data-room-id]"));
    const button = roomButtons.find((entry) => entry.dataset.roomId === target)
      ?? roomButtons.find((entry) => entry.getAttribute("aria-label") === target);
    if (!button) throw new Error(`Room not found: ${target}`);
    if (button.getAttribute("aria-current") !== "page") button.click();

    const deadline = performance.now() + 5000;
    while (button.getAttribute("aria-current") !== "page") {
      if (performance.now() > deadline) throw new Error(`Room did not become selected: ${target}`);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      label: button.getAttribute("aria-label"),
      roomId: button.dataset.roomId,
    };
  };
}

function profileRoomSwitchInPage() {
  return async function profileRoomSwitch(target, durationMs) {
    const prefix = "tungstn:room-switch:";
    const roomButtons = Array.from(document.querySelectorAll("button[data-room-id]"));
    const destination = roomButtons.find((entry) => entry.dataset.roomId === target)
      ?? roomButtons.find((entry) => entry.getAttribute("aria-label") === target);
    if (!destination) throw new Error(`Room not found: ${target}`);

    const destinationRoomId = destination.dataset.roomId;
    performance.clearMarks?.();
    const resourceStart = performance.getEntriesByType("resource").length;
    const frameGaps = [];
    const longTasks = [];
    const layoutShifts = [];
    let longTaskObserver = null;
    let layoutShiftObserver = null;

    try {
      longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTasks.push({ duration: entry.duration, startTime: entry.startTime });
        }
      });
      longTaskObserver.observe({ type: "longtask", buffered: false });
    } catch {
      longTaskObserver = null;
    }
    try {
      layoutShiftObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) layoutShifts.push({ startTime: entry.startTime, value: entry.value });
        }
      });
      layoutShiftObserver.observe({ type: "layout-shift", buffered: false });
    } catch {
      layoutShiftObserver = null;
    }

    const percentile = (values, value) => {
      if (values.length === 0) return 0;
      const sorted = [...values].sort((left, right) => left - right);
      return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * value) - 1)];
    };
    const milestoneDomTimes = {};
    const clickTime = performance.now();
    let previousFrame = clickTime;
    destination.click();

    await new Promise((resolve) => {
      const frame = (now) => {
        frameGaps.push(now - previousFrame);
        previousFrame = now;
        if (
          milestoneDomTimes.selected === undefined
          && destination.getAttribute("aria-current") === "page"
        ) milestoneDomTimes.selected = now - clickTime;
        if (
          milestoneDomTimes.header === undefined
          && document.querySelector(`[data-room-header="${CSS.escape(destinationRoomId)}"]`)
        ) milestoneDomTimes.header = now - clickTime;
        if (
          milestoneDomTimes.timeline === undefined
          && document.querySelector("[data-timeline-presentation-count]")
        ) milestoneDomTimes.timeline = now - clickTime;
        if (
          milestoneDomTimes.settled === undefined
          && document.querySelector("[data-timeline-presentation-settled='true']")
        ) milestoneDomTimes.settled = now - clickTime;
        if (now - clickTime >= durationMs) resolve();
        else requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });

    longTaskObserver?.disconnect();
    layoutShiftObserver?.disconnect();
    const marks = performance.getEntriesByType("mark")
      .filter((entry) => entry.name.startsWith(prefix))
      .map((entry) => ({
        detail: entry.detail ?? null,
        name: entry.name.slice(prefix.length),
        sinceClickMs: entry.startTime - clickTime,
      }));
    const rows = document.querySelector(".mx_RoomView_MessageList")?.children.length ?? 0;
    const navigationRenders = marks.filter((entry) => entry.name === "navigation-render").length;
    const resources = performance.getEntriesByType("resource").slice(resourceStart).map((entry) => ({
      duration: entry.duration,
      initiatorType: entry.initiatorType,
      name: entry.name,
    }));

    return {
      destination: {
        label: destination.getAttribute("aria-label"),
        roomId: destinationRoomId,
      },
      durationMs: performance.now() - clickTime,
      frameGaps: {
        count: frameGaps.length,
        max: Math.max(0, ...frameGaps),
        over20ms: frameGaps.filter((gap) => gap > 20).length,
        over50ms: frameGaps.filter((gap) => gap > 50).length,
        p95: percentile(frameGaps, 0.95),
      },
      layoutShiftTotal: layoutShifts.reduce((sum, entry) => sum + entry.value, 0),
      layoutShifts,
      longTasks,
      milestones: milestoneDomTimes,
      mountedTimelineRows: rows,
      navigationRenders,
      performanceMarks: marks,
      resources,
    };
  };
}

function metricsMap(metrics) {
  return Object.fromEntries(metrics.map((entry) => [entry.name, entry.value]));
}

function metricDelta(before, after) {
  const names = [
    "LayoutCount",
    "LayoutDuration",
    "RecalcStyleCount",
    "RecalcStyleDuration",
    "ScriptDuration",
    "TaskDuration",
  ];
  return Object.fromEntries(names.map((name) => [name, (after[name] ?? 0) - (before[name] ?? 0)]));
}

async function evaluate(client, fn, ...args) {
  const expression = `(${fn.toString()})(${args.map((arg) => JSON.stringify(arg)).join(",")})`;
  const result = await client.send("Runtime.evaluate", {
    awaitPromise: true,
    expression,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  return result.result?.value;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const page = await selectPage(options);
  const client = await connectCdp(page.webSocketDebuggerUrl);
  try {
    await client.send("Runtime.enable");
    await client.send("Performance.enable");
    const runs = [];
    for (let run = 0; run < options.runs; run += 1) {
      const source = await evaluate(client, selectRoomInPage(), options.source);
      const before = metricsMap((await client.send("Performance.getMetrics")).metrics);
      const sample = await evaluate(
        client,
        profileRoomSwitchInPage(),
        options.destination,
        options.durationMs,
      );
      const after = metricsMap((await client.send("Performance.getMetrics")).metrics);
      runs.push({
        ...sample,
        browserMetrics: metricDelta(before, after),
        run: run + 1,
        source,
      });
    }

    const outPath = options.outPath
      ?? join(tmpdir(), `tungstn-room-switch-profile-${Date.now()}.json`);
    const output = {
      note: "Paint and forced-reflow call stacks require a DevTools trace; this harness records frame, long-task, layout, and style metrics.",
      outputPath: outPath,
      profiledAt: new Date().toISOString(),
      runs,
      targetPage: { title: page.title, url: page.url },
    };
    const text = `${JSON.stringify(output, null, 2)}\n`;
    await writeFile(outPath, text, "utf8");
    process.stdout.write(text);
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(usage());
  process.exit(1);
});
