#!/usr/bin/env node

import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 9222;
const DEFAULT_DURATION_MS = 7000;
const DEFAULT_SCROLL_STEP_PX = 240;

function usage() {
  return [
    "Usage:",
    "  node desktop/scripts/profile-upscroll-jank.mjs [port] [target-url-substring] [duration-ms]",
    "  node desktop/scripts/profile-upscroll-jank.mjs --port 9222 --target localhost:5173 --duration 7000",
    "",
    "Options:",
    "  --host <host>              DevTools host. Defaults to 127.0.0.1.",
    "  --port <port>              DevTools port. Defaults to 9222.",
    "  --target <substring>       Page URL/title substring. Defaults to the best visible app page.",
    "  --duration <ms>            Workload duration. Defaults to 7000.",
    "  --step <px>                Upward scroll step per frame. Defaults to 240.",
    "  --out <path>               JSON output path. Defaults to /tmp/tungstn-upscroll-profile-<timestamp>.json.",
    "  --preserve-scroll          Start from the current scroll position instead of jumping to bottom first.",
  ].join("\n");
}

function parseArgs(argv) {
  const options = {
    durationMs: DEFAULT_DURATION_MS,
    host: DEFAULT_HOST,
    outPath: null,
    port: DEFAULT_PORT,
    preserveScroll: false,
    scrollStepPx: DEFAULT_SCROLL_STEP_PX,
    target: null,
  };

  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    }
    if (arg === "--preserve-scroll") {
      options.preserveScroll = true;
      continue;
    }

    const value = argv[index + 1];
    if (!value) throw new Error(`Missing value for ${arg}`);
    index += 1;

    if (arg === "--host") options.host = value;
    else if (arg === "--port") options.port = Number(value);
    else if (arg === "--target") options.target = value;
    else if (arg === "--duration") options.durationMs = Number(value);
    else if (arg === "--step") options.scrollStepPx = Number(value);
    else if (arg === "--out") options.outPath = value;
    else throw new Error(`Unknown option: ${arg}`);
  }

  if (positional[0] && /^\d+$/.test(positional[0])) options.port = Number(positional[0]);
  if (positional[1]) options.target = positional[1];
  if (positional[2] && /^\d+$/.test(positional[2])) options.durationMs = Number(positional[2]);

  if (!Number.isFinite(options.port) || options.port <= 0) throw new Error("Invalid DevTools port");
  if (!Number.isFinite(options.durationMs) || options.durationMs <= 0) throw new Error("Invalid duration");
  if (!Number.isFinite(options.scrollStepPx) || options.scrollStepPx <= 0) throw new Error("Invalid scroll step");
  return options;
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Request failed ${response.status}: ${url}`);
  return response.json();
}

function pageScore(page, target) {
  const text = `${page.title ?? ""} ${page.url ?? ""}`;
  let score = 0;
  if (page.type === "page") score += 1000;
  if (target && text.includes(target)) score += 5000;
  if (/localhost|127\.0\.0\.1|app/i.test(page.url ?? "")) score += 100;
  if (!/^devtools:|^chrome:/i.test(page.url ?? "")) score += 50;
  return score;
}

async function selectPage({ host, port, target }) {
  const pages = await fetchJson(`http://${host}:${port}/json/list`);
  const candidates = pages
    .filter((page) => page.type === "page" && page.webSocketDebuggerUrl)
    .filter((page) => !target || `${page.title ?? ""} ${page.url ?? ""}`.includes(target))
    .sort((left, right) => pageScore(right, target) - pageScore(left, target));

  if (candidates.length === 0) {
    throw new Error(target
      ? `No DevTools page matched target "${target}"`
      : "No DevTools page targets were found");
  }
  return candidates[0];
}

async function connectCdp(webSocketDebuggerUrl) {
  if (typeof WebSocket !== "function") {
    throw new Error("This script requires a Node runtime with global WebSocket support.");
  }

  const socket = new WebSocket(webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject, timeout } = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(timeout);
    if (message.error) reject(new Error(message.error.message ?? JSON.stringify(message.error)));
    else resolve(message.result);
  });

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out connecting to DevTools WebSocket")), 10_000);
    socket.addEventListener("open", () => {
      clearTimeout(timeout);
      resolve();
    }, { once: true });
    socket.addEventListener("error", () => {
      clearTimeout(timeout);
      reject(new Error("DevTools WebSocket connection failed"));
    }, { once: true });
  });

  return {
    close() {
      socket.close();
    },
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for ${method}`));
        }, 30_000);
        pending.set(id, { resolve, reject, timeout });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

function pageProfiler() {
  return async function runUpscrollProfile(config) {
    const durationMs = config.durationMs;
    const scrollStepPx = config.scrollStepPx;
    const startAtBottom = !config.preserveScroll;

    function isElement(value) {
      return value instanceof HTMLElement;
    }

    function firstScrollToken(node) {
      return node?.dataset?.scrollTokens?.split(",")[0] ?? node?.id ?? null;
    }

    function scoreScroller(node) {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      if (rect.width < 240 || rect.height < 240) return -1;
      if (node.scrollHeight <= node.clientHeight + 100) return -1;
      if (style.visibility === "hidden" || style.display === "none") return -1;
      const overflowScore = style.overflowY === "auto" || style.overflowY === "scroll" ? 200 : 0;
      const listScore = node.querySelector(".mx_RoomView_MessageList") ? 2000 : 0;
      const classScore = node.classList.contains("mx_ScrollPanel") ? 1000 : 0;
      const instantScore = node.hasAttribute("data-scroll-instant") ? 250 : 0;
      return listScore + classScore + instantScore + overflowScore + rect.height + node.scrollHeight / 100;
    }

    function pickScroller() {
      return Array.from(document.querySelectorAll("*"))
        .filter(isElement)
        .map((node) => ({ node, score: scoreScroller(node) }))
        .filter((candidate) => candidate.score >= 0)
        .sort((left, right) => right.score - left.score)[0]?.node ?? null;
    }

    function getList(scroller) {
      return scroller.querySelector(".mx_RoomView_MessageList") ?? scroller.querySelector("ol[role='list']");
    }

    function visibleRows(scroller) {
      const list = getList(scroller);
      const viewport = scroller.getBoundingClientRect();
      const rows = list ? Array.from(list.children).filter(isElement) : [];
      return rows
        .map((row, index) => {
          const rect = row.getBoundingClientRect();
          return { index, rect, row };
        })
        .filter(({ rect }) => rect.bottom > viewport.top && rect.top < viewport.bottom);
    }

    function rowLabel(entry) {
      const row = entry.row;
      return {
        eventId: row.dataset.timelineRemoteEventId || row.dataset.timelineEventId || null,
        height: Math.round(entry.rect.height),
        index: entry.index,
        itemId: row.dataset.timelineItemId || null,
        text: (row.innerText || "").replace(/\s+/g, " ").trim().slice(0, 160),
        token: firstScrollToken(row),
        top: Math.round(entry.rect.top),
      };
    }

    function measure(scroller) {
      const list = getList(scroller);
      const rows = list ? Array.from(list.children).filter(isElement) : [];
      const eventRows = rows.filter((row) => row.dataset.timelineItemId || row.dataset.timelineRemoteEventId);
      const visible = visibleRows(scroller);
      return {
        firstVisible: visible[0] ? rowLabel(visible[0]) : null,
        lastVisible: visible[visible.length - 1] ? rowLabel(visible[visible.length - 1]) : null,
        rowCount: rows.length,
        eventRowCount: eventRows.length,
        scrollHeight: Math.round(scroller.scrollHeight),
        scrollTop: Math.round(scroller.scrollTop),
        visibleRowCount: visible.length,
      };
    }

    function percentile(values, percentileValue) {
      if (values.length === 0) return 0;
      const sorted = [...values].sort((left, right) => left - right);
      const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * percentileValue) - 1));
      return sorted[index];
    }

    const scroller = pickScroller();
    if (!scroller) {
      return {
        error: "No active timeline scroller found",
        title: document.title,
        url: location.href,
      };
    }

    if (startAtBottom) {
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const samples = [];
    const debugEntries = [];
    const frameGaps = [];
    const longTasks = [];
    const layoutShifts = [];
    let longTaskObserver = null;
    let layoutShiftObserver = null;

    try {
      longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTasks.push({
            duration: Math.round(entry.duration),
            name: entry.name,
            startTime: Math.round(entry.startTime),
          });
        }
      });
      longTaskObserver.observe({ type: "longtask", buffered: true });
    } catch {
      longTaskObserver = null;
    }

    try {
      layoutShiftObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.hadRecentInput) continue;
          layoutShifts.push({
            startTime: Math.round(entry.startTime),
            value: Number(entry.value.toFixed(4)),
          });
        }
      });
      layoutShiftObserver.observe({ type: "layout-shift", buffered: true });
    } catch {
      layoutShiftObserver = null;
    }

    performance.mark?.("tungstn:timeline:upscroll-profile-start");
    const startTime = performance.now();
    let lastFrameTime = startTime;
    let previousMeasure = measure(scroller);
    const initial = previousMeasure;

    await new Promise((resolve) => {
      function frame(now) {
        frameGaps.push(now - lastFrameTime);
        lastFrameTime = now;

        const beforeScrollTop = scroller.scrollTop;
        scroller.scrollTop = Math.max(0, scroller.scrollTop - scrollStepPx);
        if (scroller.scrollTop === beforeScrollTop) {
          scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
        }

        const current = measure(scroller);
        const sample = {
          ...current,
          t: Math.round(now - startTime),
        };
        samples.push(sample);

        const downwardJump = current.scrollTop - previousMeasure.scrollTop;
        if (downwardJump > 80) {
          debugEntries.push({
            atMs: sample.t,
            kind: "scrollTop-downward-jump",
            previousScrollTop: previousMeasure.scrollTop,
            scrollTop: current.scrollTop,
            value: downwardJump,
          });
        }
        if (current.rowCount !== previousMeasure.rowCount) {
          debugEntries.push({
            atMs: sample.t,
            kind: "row-count-change",
            previousValue: previousMeasure.rowCount,
            value: current.rowCount,
          });
        }
        if (Math.abs(current.scrollHeight - previousMeasure.scrollHeight) > 80) {
          debugEntries.push({
            atMs: sample.t,
            kind: "scroll-height-change",
            previousValue: previousMeasure.scrollHeight,
            value: current.scrollHeight,
          });
        }

        previousMeasure = current;
        if (now - startTime >= durationMs) resolve();
        else requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });

    performance.mark?.("tungstn:timeline:upscroll-profile-end");
    longTaskObserver?.disconnect();
    layoutShiftObserver?.disconnect();

    const final = measure(scroller);
    const rowCounts = samples.map((sample) => sample.rowCount);
    const scrollHeights = samples.map((sample) => sample.scrollHeight);
    const jumps = debugEntries.filter((entry) => entry.kind === "scrollTop-downward-jump");
    const marks = performance.getEntriesByType("mark")
      .filter((entry) => entry.name.startsWith("tungstn:timeline:"))
      .map((entry) => ({
        name: entry.name,
        startTime: Math.round(entry.startTime),
      }));

    return {
      cls: Number(layoutShifts.reduce((sum, entry) => sum + entry.value, 0).toFixed(4)),
      debugEntries,
      debugEntryCount: debugEntries.length,
      durationMs: Math.round(performance.now() - startTime),
      final,
      frameGaps: {
        count: frameGaps.length,
        max: Math.round(Math.max(0, ...frameGaps)),
        p95: Math.round(percentile(frameGaps, 0.95)),
      },
      initial,
      jumpCount: jumps.length,
      layoutShifts,
      longTaskCount: longTasks.length,
      longTasks,
      maxDownwardJump: Math.round(Math.max(0, ...jumps.map((entry) => entry.value))),
      performanceMarks: marks,
      rowCount: {
        final: final.rowCount,
        initial: initial.rowCount,
        max: Math.max(initial.rowCount, final.rowCount, ...rowCounts),
        min: Math.min(initial.rowCount, final.rowCount, ...rowCounts),
      },
      samples,
      scroller: {
        className: scroller.className,
        clientHeight: scroller.clientHeight,
        scrollHeight: scroller.scrollHeight,
        scrollTop: Math.round(scroller.scrollTop),
      },
      scrollHeight: {
        final: final.scrollHeight,
        initial: initial.scrollHeight,
        max: Math.max(initial.scrollHeight, final.scrollHeight, ...scrollHeights),
        min: Math.min(initial.scrollHeight, final.scrollHeight, ...scrollHeights),
      },
      title: document.title,
      url: location.href,
    };
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const page = await selectPage(options);
  const client = await connectCdp(page.webSocketDebuggerUrl);
  try {
    await client.send("Runtime.enable");
    const expression = `(${pageProfiler().toString()})(${JSON.stringify({
      durationMs: options.durationMs,
      preserveScroll: options.preserveScroll,
      scrollStepPx: options.scrollStepPx,
    })})`;
    const result = await client.send("Runtime.evaluate", {
      awaitPromise: true,
      expression,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text ?? "Runtime.evaluate failed");
    }
    const value = result.result?.value;
    const outPath = options.outPath ?? join(tmpdir(), `tungstn-upscroll-profile-${Date.now()}.json`);
    const output = {
      ...value,
      outputPath: outPath,
      profiledAt: new Date().toISOString(),
      targetPage: {
        title: page.title,
        url: page.url,
      },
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
  console.error("");
  console.error(usage());
  process.exit(1);
});
