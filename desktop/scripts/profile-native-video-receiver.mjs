#!/usr/bin/env node

import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const defaults = {
  durationMs: 10_000,
  host: "127.0.0.1",
  outPath: null,
  participantIdentity: null,
  port: 9222,
  sessionId: null,
  source: "screen_share",
  target: null,
  trackSid: null,
};

function usage() {
  return [
    "Usage:",
    "  pnpm profile:native-video-receiver -- --session <id> --participant <identity> --track <sid> [options]",
    "",
    "Options:",
    "  --duration <ms>       Capture duration. Defaults to 10000.",
    "  --host <host>         DevTools host. Defaults to 127.0.0.1.",
    "  --port <port>         DevTools port. Defaults to 9222.",
    "  --target <text>       Page URL/title substring.",
    "  --source <source>     Track source label. Defaults to screen_share.",
    "  --out <path>          JSON output path (defaults to /tmp).",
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
    if (arg === "--duration") options.durationMs = Number(value);
    else if (arg === "--host") options.host = value;
    else if (arg === "--out") options.outPath = value;
    else if (arg === "--participant") options.participantIdentity = value;
    else if (arg === "--port") options.port = Number(value);
    else if (arg === "--session") options.sessionId = value;
    else if (arg === "--source") options.source = value;
    else if (arg === "--target") options.target = value;
    else if (arg === "--track") options.trackSid = value;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!options.sessionId || !options.participantIdentity || !options.trackSid) {
    throw new Error("--session, --participant, and --track are required");
  }
  if (!Number.isFinite(options.durationMs) || options.durationMs < 1_000) {
    throw new Error("--duration must be at least 1000ms");
  }
  if (!Number.isInteger(options.port) || options.port < 1) throw new Error("Invalid port");
  return options;
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Request failed ${response.status}: ${url}`);
  return response.json();
}

async function selectPage(options) {
  const pages = await fetchJson(`http://${options.host}:${options.port}/json/list`);
  const candidates = pages.filter((page) =>
    page.type === "page"
    && page.webSocketDebuggerUrl
    && !/^devtools:|^chrome:/i.test(page.url ?? "")
  );
  const matches = options.target
    ? candidates.filter((page) => `${page.title ?? ""} ${page.url ?? ""}`.includes(options.target))
    : candidates;
  if (matches.length === 0) throw new Error("No matching DevTools page found");
  return matches[0];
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
    send(method, params = {}, timeoutMs = 60_000) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timeout });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

function profileInPage() {
  return async function collectNativeVideoProfile(config) {
    const api = globalThis.__tungstnNativeVideoProfile;
    const command = window.electronAPI?.coreCommands?.get_room_voice_video_stats;
    if (!api?.snapshot || !api?.reset) {
      throw new Error("Native video profiling instrumentation is unavailable");
    }
    if (typeof command !== "function") {
      throw new Error("Native video stats command is unavailable");
    }
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const cumulativeFields = [
      "bytes", "packets", "packets_lost", "frames_received", "frames_decoded",
      "frames_rendered", "frames_dropped", "jitter_buffer_delay_micros",
      "jitter_buffer_target_delay_micros", "jitter_buffer_minimum_delay_micros",
      "jitter_buffer_emitted_count", "total_inter_frame_delay_micros",
      "total_decode_time_micros", "packets_discarded", "retransmitted_packets_received",
      "nack_count", "pli_count", "fir_count",
    ];
    const counterDelta = (current, previous) => {
      if (!Number.isFinite(current) || !Number.isFinite(previous) || current < previous) return null;
      return current - previous;
    };
    const presentationDelta = (current, previous) => Object.fromEntries(
      Object.keys(current ?? {}).map((key) => [key, counterDelta(current[key], previous?.[key])]),
    );

    api.reset(config.trackSid);
    const startedAt = performance.now();
    const samples = [];
    let previousStats = null;
    let previousPresentation = null;
    while (performance.now() - startedAt < config.durationMs) {
      await sleep(Math.min(1_000, config.durationMs - (performance.now() - startedAt)));
      const stats = await command({
        participantIdentity: config.participantIdentity,
        sessionId: config.sessionId,
        trackSid: config.trackSid,
      }).catch(() => null);
      const presentation = api.snapshot(config.trackSid);
      const receiverChanged = previousStats
        && stats
        && previousStats.receiver_id !== stats.receiver_id;
      const transportDeltas = Object.fromEntries(cumulativeFields.map((field) => [
        field,
        receiverChanged ? null : counterDelta(stats?.[field], previousStats?.[field]),
      ]));
      const decoderChanged = stats?.native_receive?.decoder?.id !== previousStats?.native_receive?.decoder?.id;
      const nativeDeltas = Object.fromEntries([
        ["decoder", ["inputs", "decoded", "outputs", "dropped", "decode_failures", "export_failures", "preparation_failures"]],
        ["presentation", ["arrivals", "submitted", "dropped", "preparation_failures", "import_failures", "transport_failures"]],
      ].map(([stage, fields]) => [stage, Object.fromEntries(fields.map((field) => [
        field, receiverChanged || (stage === "decoder" && decoderChanged) ? null
          : counterDelta(stats?.native_receive?.[stage]?.[field], previousStats?.native_receive?.[stage]?.[field]),
      ]))]));
      samples.push({
        decoderChanged,
        nativeDeltas,
        elapsedMs: performance.now() - startedAt,
        presentationCounters: presentation?.counters ?? null,
        presentationDeltas: presentationDelta(
          presentation?.counters,
          previousPresentation?.counters,
        ),
        receiverChanged: Boolean(receiverChanged),
        stats,
        transportDeltas,
      });
      previousStats = stats;
      previousPresentation = presentation;
    }
    return {
      presentation: api.snapshot(config.trackSid),
      samples,
    };
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const page = await selectPage(options);
  const cdp = await connectCdp(page.webSocketDebuggerUrl);
  try {
    await cdp.send("Runtime.enable");
    const expression = `(${profileInPage().toString()})(${JSON.stringify(options)})`;
    const response = await cdp.send("Runtime.evaluate", {
      awaitPromise: true,
      expression,
      returnByValue: true,
    }, Math.max(60_000, options.durationMs + 15_000));
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description ?? "Renderer profile failed");
    }
    const result = response.result.value;
    const lastStats = [...result.samples].reverse().find((sample) => sample.stats)?.stats ?? null;
    const report = {
      capturedAt: new Date().toISOString(),
      durationMs: options.durationMs,
      page: { title: page.title, url: page.url },
      presentation: result.presentation,
      samples: result.samples,
      stream: {
        availableIncomingBitrateBps: lastStats?.available_incoming_bitrate_bps ?? null,
        candidatePairId: lastStats?.candidate_pair_id ?? null,
        codec: lastStats?.mime_type ?? null,
        configuredFloorMicros: lastStats?.configured_jitter_buffer_minimum_delay_micros ?? null,
        decoder: lastStats?.implementation ?? null,
        height: lastStats?.frame_height ?? result.presentation?.height ?? null,
        jitterBufferState: lastStats?.jitter_buffer_minimum_delay_state ?? null,
        mid: lastStats?.mid ?? null,
        participantIdentity: options.participantIdentity,
        presentationEpoch: result.presentation?.presentationEpoch ?? null,
        receiverId: lastStats?.receiver_id ?? null,
        sessionId: options.sessionId,
        source: options.source,
        ssrc: lastStats?.ssrc ?? null,
        trackSid: options.trackSid,
        width: lastStats?.frame_width ?? result.presentation?.width ?? null,
      },
    };
    const output = options.outPath ?? join(
      tmpdir(),
      `tungstn-native-video-receiver-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
    );
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(JSON.stringify({ output, stream: report.stream }, null, 2));
  } finally {
    cdp.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
