#!/usr/bin/env node

import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const defaults = {
  count: 5,
  cooldownMs: 10_000,
  host: "127.0.0.1",
  port: 9222,
  target: null,
  roomId: null,
  spaceLabel: null,
  label: null,
  timeoutMs: 15_000,
  outPath: null,
};

function usage() {
  return [
    "Usage:",
    "  node desktop/scripts/profile-voice-join.mjs --room <room-id> [options]",
    "  node desktop/scripts/profile-voice-join.mjs --label <visible-room-label> [options]",
    "",
    "Options:",
    "  --count <n>        Number of join/leave samples. Defaults to 5.",
    "  --cooldown <ms>    Idle time between samples. Defaults to 10000 to avoid Matrix rate limits.",
    "  --host <host>      DevTools host. Defaults to 127.0.0.1.",
    "  --port <port>      DevTools port. Defaults to 9222.",
    "  --target <text>    Page URL/title substring.",
    "  --space <label>    Select this visible space before locating the room.",
    "  --timeout <ms>     Per-join timeout. Defaults to 15000.",
    "  --out <path>       Output path. Defaults to /tmp/tungstn-voice-join-profile-<timestamp>.json.",
  ].join("\n");
}

function parseArgs(argv) {
  const options = { ...defaults };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    }
    const value = argv[++index];
    if (!value) throw new Error(`Missing value for ${arg}`);
    if (arg === "--count") options.count = Number(value);
    else if (arg === "--cooldown") options.cooldownMs = Number(value);
    else if (arg === "--host") options.host = value;
    else if (arg === "--port") options.port = Number(value);
    else if (arg === "--target") options.target = value;
    else if (arg === "--room") options.roomId = value;
    else if (arg === "--space") options.spaceLabel = value;
    else if (arg === "--label") options.label = value;
    else if (arg === "--timeout") options.timeoutMs = Number(value);
    else if (arg === "--out") options.outPath = value;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!options.roomId && !options.label) {
    throw new Error("Pass either --room <room-id> or --label <visible-room-label>.");
  }
  if (!Number.isInteger(options.count) || options.count < 1) throw new Error("Invalid count");
  if (!Number.isFinite(options.cooldownMs) || options.cooldownMs < 0) {
    throw new Error("Invalid cooldown");
  }
  if (!Number.isInteger(options.port) || options.port < 1) throw new Error("Invalid port");
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 500) throw new Error("Invalid timeout");
  return options;
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Request failed ${response.status}: ${url}`);
  return response.json();
}

async function selectPage(options) {
  const pages = await fetchJson(`http://${options.host}:${options.port}/json/list`);
  const pagesWithSockets = pages.filter((page) => page.type === "page" && page.webSocketDebuggerUrl);
  const matching = options.target
    ? pagesWithSockets.filter((page) => `${page.title ?? ""} ${page.url ?? ""}`.includes(options.target))
    : pagesWithSockets.filter((page) => !/^devtools:|^chrome:/i.test(page.url ?? ""));
  if (matching.length === 0) throw new Error("No matching DevTools page found");
  return matching[0];
}

async function connectCdp(url) {
  const socket = new WebSocket(url);
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timeout);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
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
        }, 60_000);
        pending.set(id, { resolve, reject, timeout });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function profileInPage() {
  return async function runVoiceJoinSample(config) {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const normalizedText = (node) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
    const isVisible = (node) => {
      if (!(node instanceof HTMLElement)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== "hidden";
    };
    const findButton = (label) => Array.from(document.querySelectorAll("button"))
      .find((button) => isVisible(button) && (
        normalizedText(button).includes(label)
        || (button.getAttribute("aria-label") ?? "").includes(label)
        || (button.getAttribute("title") ?? "").includes(label)
      ));
    const findRoom = () => {
      if (config.roomId) {
        return document.querySelector(`[data-room-id="${CSS.escape(config.roomId)}"]`);
      }
      return Array.from(document.querySelectorAll("[data-room-id], button"))
        .find((node) => isVisible(node) && normalizedText(node).includes(config.label));
    };
    const voiceStatus = () => {
      const text = normalizedText(document.body);
      if (text.includes("Voice connection failed")) return "failed";
      if (
        text.includes("Voice connected")
        || document.querySelector('[aria-label="Connected to voice"]')
      ) return "connected";
      if (
        text.includes("Voice connecting")
        || text.includes("Joining…")
        || document.querySelector('[aria-label="Voice connecting"]')
      ) return "connecting";
      return "idle";
    };
    const measureVoicePanel = () => {
      const panel = document.querySelector("[data-voice-panel-slot]");
      if (!(panel instanceof HTMLElement)) return null;
      const rect = panel.getBoundingClientRect();
      const measure = (node) => {
        const nodeRect = node.getBoundingClientRect();
        return {
          height: nodeRect.height,
          width: nodeRect.width,
        };
      };
      return {
        height: rect.height,
        width: rect.width,
        state: panel.querySelector("[data-voice-panel-state]")
          ?.getAttribute("data-voice-panel-state") ?? null,
        buttons: Array.from(panel.querySelectorAll("button")).map((button) => ({
          label: button.getAttribute("aria-label")
            ?? button.getAttribute("title")
            ?? normalizedText(button),
          ...measure(button),
        })),
        icons: Array.from(panel.querySelectorAll("button svg")).map((icon) => ({
          buttonLabel: icon.closest("button")?.getAttribute("aria-label")
            ?? icon.closest("button")?.getAttribute("title")
            ?? "",
          ...measure(icon),
        })),
      };
    };
    const waitFor = async (predicate, timeoutMs) => {
      const started = performance.now();
      while (performance.now() - started < timeoutMs) {
        const value = predicate();
        if (value) return value;
        await sleep(10);
      }
      return null;
    };

    if (voiceStatus() !== "idle") {
      return { error: "Voice state was not idle before the sample", cleanupCompleted: false };
    }
    let roomButton = findRoom();
    if (!(roomButton instanceof HTMLElement) && config.spaceLabel) {
      const spaceButton = findButton(config.spaceLabel);
      if (spaceButton instanceof HTMLElement) {
        spaceButton.click();
        roomButton = await waitFor(() => findRoom(), 2_000);
      }
    }
    if (!(roomButton instanceof HTMLElement)) {
      return { error: "Target voice room was not found", cleanupCompleted: false };
    }

    performance.clearMarks("voice-profile-click");
    performance.mark("voice-profile-click");
    const startedAt = performance.now();
    roomButton.click();

    const connectingAt = await waitFor(
      () => voiceStatus() === "connecting" ? performance.now() - startedAt : null,
      Math.min(config.timeoutMs, 2_000),
    );
    const connectingPanel = measureVoicePanel();
    const terminal = await waitFor(() => {
      const status = voiceStatus();
      return status === "connected" || status === "failed" ? status : null;
    }, config.timeoutMs);
    const terminalAt = terminal ? performance.now() - startedAt : null;
    const terminalPanel = measureVoicePanel();

    const marks = performance.getEntriesByType("mark")
      .filter((entry) => entry.name.startsWith("voice-join:") && entry.startTime >= startedAt - 1)
      .map((entry) => ({
        name: entry.name,
        startTime: entry.startTime - startedAt,
        detail: entry.detail ?? null,
      }));

    let cleanupCompleted = terminal === "failed";
    if (terminal === "connected") {
      const leaveButton = Array.from(document.querySelectorAll("button"))
        .find((button) => isVisible(button) && (
          button.getAttribute("title") === "Leave voice call"
          || button.getAttribute("aria-label") === "Leave voice call"
        ));
      if (leaveButton instanceof HTMLElement) leaveButton.click();
      cleanupCompleted = Boolean(await waitFor(() => voiceStatus() === "idle", 5_000));
    }

    return {
      cleanupCompleted,
      connectingPanel,
      connectingMs: connectingAt,
      error: terminal ? null : "Timed out waiting for terminal voice state",
      marks,
      terminal,
      terminalPanel,
      terminalMs: terminalAt,
    };
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const page = await selectPage(options);
  const cdp = await connectCdp(page.webSocketDebuggerUrl);
  try {
    await cdp.send("Runtime.enable");
    const expression = `(${profileInPage().toString()})(${JSON.stringify({
      roomId: options.roomId,
      label: options.label,
      spaceLabel: options.spaceLabel,
      timeoutMs: options.timeoutMs,
    })})`;
    const samples = [];
    for (let index = 0; index < options.count; index += 1) {
      const response = await cdp.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      const sample = { index, ...response.result.value };
      samples.push(sample);
      if (!sample.cleanupCompleted) break;
      if (index + 1 < options.count && options.cooldownMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.cooldownMs));
      }
    }
    const successful = samples.filter((sample) => sample.terminal === "connected");
    const summary = {
      requestedSamples: options.count,
      completedSamples: samples.length,
      successfulSamples: successful.length,
      connectingP50Ms: percentile(successful.map((sample) => sample.connectingMs).filter(Number.isFinite), 0.5),
      connectingP95Ms: percentile(successful.map((sample) => sample.connectingMs).filter(Number.isFinite), 0.95),
      connectedP50Ms: percentile(successful.map((sample) => sample.terminalMs).filter(Number.isFinite), 0.5),
      connectedP95Ms: percentile(successful.map((sample) => sample.terminalMs).filter(Number.isFinite), 0.95),
    };
    const report = {
      capturedAt: new Date().toISOString(),
      page: { title: page.title, url: page.url },
      target: { roomId: options.roomId, label: options.label, spaceLabel: options.spaceLabel },
      cooldownMs: options.cooldownMs,
      summary,
      samples,
    };
    const output = options.outPath ?? join(
      tmpdir(),
      `tungstn-voice-join-profile-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
    );
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(JSON.stringify({ output, summary }, null, 2));
  } finally {
    cdp.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
