import { execFile } from "child_process";
import { randomUUID } from "crypto";

export interface ApplicationAudioStreamInfo {
  id: string;
  name: string;
  applicationName: string | null;
  processId: number | null;
  binary: string | null;
  sinkInputIndex: number;
}

export interface ApplicationAudioCaptureInfo {
  sourceName: string;
  sourceDescription: string;
  useDefaultDevice: boolean;
}

interface ActiveApplicationAudioCapture {
  sinkInputIndex: number;
  originalSink: string | null;
  originalDefaultSource: string | null;
  sinkName: string;
  nullSinkModuleId: number;
  remapSourceModuleId: number;
  loopbackModuleId: number | null;
}

const APPLICATION_AUDIO_MODULE_PREFIX = "tungstn_share_";
const APPLICATION_AUDIO_SOURCE_DESCRIPTION_PREFIX =
  "Tungstn-Screen-Share-Audio";

function runPactl(args: string[], timeout = 2_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "pactl",
      args,
      { timeout, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, PATH: "/usr/bin:/bin:/run/current-system/sw/bin" } },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              stderr.trim() ||
                stdout.trim() ||
                `pactl ${args.join(" ")} failed: ${error.message}`,
            ),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function stringProperty(
  properties: Record<string, unknown>,
  key: string,
): string | null {
  const value = properties[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberProperty(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function applicationAudioStreamId(index: number): string {
  return `pulse-sink-input:${index}`;
}

function parseApplicationAudioStreamId(id: string): number | null {
  const match = /^pulse-sink-input:(\d+)$/.exec(id);
  if (!match) return null;
  const index = Number.parseInt(match[1], 10);
  return Number.isFinite(index) ? index : null;
}

export class ApplicationAudioController {
  private activeApplicationAudioCapture: ActiveApplicationAudioCapture | null = null;

  async listApplicationAudioStreams(): Promise<ApplicationAudioStreamInfo[]> {
    if (process.platform !== "linux") return [];
    const stdout = await runPactl(["-f", "json", "list", "sink-inputs"]);
    const parsed = JSON.parse(stdout || "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): ApplicationAudioStreamInfo[] => {
      const record = asRecord(entry);
      const index = numberProperty(record.index);
      if (index === null) return [];
      const properties = asRecord(record.properties);
      const applicationName = stringProperty(properties, "application.name");
      const mediaName = stringProperty(properties, "media.name");
      const binary =
        stringProperty(properties, "application.process.binary") ??
        stringProperty(properties, "application.process.command");
      const processId = numberProperty(properties["application.process.id"]);
      const name =
        [applicationName, mediaName].filter(Boolean).join(" - ") ||
        binary ||
        `Audio stream ${index}`;
      return [{ id: applicationAudioStreamId(index), name, applicationName, processId, binary, sinkInputIndex: index }];
    });
  }

  async prepareApplicationAudioCapture(streamId: string): Promise<ApplicationAudioCaptureInfo> {
    if (process.platform !== "linux") throw new Error("Application audio capture is only available on Linux");
    const sinkInputIndex = parseApplicationAudioStreamId(streamId);
    if (sinkInputIndex === null) throw new Error("Invalid application audio stream");
    await this.releaseApplicationAudioCapture();
    await this.cleanupStaleApplicationAudioModules();
    const sinkInput = await this.getPulseSinkInput(sinkInputIndex);
    if (!sinkInput) throw new Error("Selected application audio stream is no longer available");
    const originalSink = typeof sinkInput.sink === "string" || typeof sinkInput.sink === "number"
      ? String(sinkInput.sink)
      : null;
    const captureId = randomUUID().replace(/-/g, "");
    const sinkName = `${APPLICATION_AUDIO_MODULE_PREFIX}${captureId}`;
    const remapSourceName = `${sinkName}_source`;
    const nullSinkModuleId = Number.parseInt((await runPactl([
      "load-module",
      "module-null-sink",
      `sink_name=${sinkName}`,
      "sink_properties=device.description=Tungstn-Screen-Share-Audio",
    ])).trim(), 10);
    if (!Number.isFinite(nullSinkModuleId)) throw new Error("PulseAudio did not return a null-sink module id");
    let remapSourceModuleId: number | null = null;
    try {
      remapSourceModuleId = Number.parseInt((await runPactl([
        "load-module",
        "module-remap-source",
        `master=${sinkName}.monitor`,
        `source_name=${remapSourceName}`,
        "source_properties=device.description=Tungstn-Screen-Share-Audio",
      ])).trim(), 10);
      if (!Number.isFinite(remapSourceModuleId)) throw new Error("PulseAudio did not return a remap-source module id");
      await runPactl(["move-sink-input", String(sinkInputIndex), sinkName]);
      let loopbackModuleId: number | null = null;
      if (originalSink !== null) {
        const loopbackId = Number.parseInt((await runPactl([
          "load-module",
          "module-loopback",
          `source=${sinkName}.monitor`,
          `sink=${originalSink}`,
          "latency_msec=30",
        ])).trim(), 10);
        loopbackModuleId = Number.isFinite(loopbackId) ? loopbackId : null;
      }
      this.activeApplicationAudioCapture = {
        sinkInputIndex,
        originalSink,
        originalDefaultSource: null,
        sinkName,
        nullSinkModuleId,
        remapSourceModuleId,
        loopbackModuleId,
      };
      return {
        sourceName: remapSourceName,
        sourceDescription: APPLICATION_AUDIO_SOURCE_DESCRIPTION_PREFIX,
        useDefaultDevice: false,
      };
    } catch (error) {
      if (remapSourceModuleId !== null) {
        await runPactl(["unload-module", String(remapSourceModuleId)]).catch(() => undefined);
      }
      await runPactl(["unload-module", String(nullSinkModuleId)]).catch(() => undefined);
      throw error;
    }
  }

  async releaseApplicationAudioCapture(): Promise<void> {
    const capture = this.activeApplicationAudioCapture;
    this.activeApplicationAudioCapture = null;
    if (!capture) return;
    if (capture.originalDefaultSource !== null) {
      await runPactl(["set-default-source", capture.originalDefaultSource]).catch(() => undefined);
    }
    if (capture.originalSink !== null) {
      await runPactl(["move-sink-input", String(capture.sinkInputIndex), capture.originalSink]).catch(() => undefined);
    }
    if (capture.loopbackModuleId !== null) {
      await runPactl(["unload-module", String(capture.loopbackModuleId)]).catch(() => undefined);
    }
    await runPactl(["unload-module", String(capture.remapSourceModuleId)]).catch(() => undefined);
    await runPactl(["unload-module", String(capture.nullSinkModuleId)]).catch(() => undefined);
  }

  async restoreApplicationAudioDefaultSource(): Promise<void> {
    const capture = this.activeApplicationAudioCapture;
    if (!capture?.originalDefaultSource) return;
    await runPactl(["set-default-source", capture.originalDefaultSource]);
    this.activeApplicationAudioCapture = { ...capture, originalDefaultSource: null };
  }

  private async getPulseSinkInput(sinkInputIndex: number): Promise<Record<string, unknown> | null> {
    const stdout = await runPactl(["-f", "json", "list", "sink-inputs"]);
    const parsed = JSON.parse(stdout || "[]") as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed.map(asRecord).find((entry) => numberProperty(entry.index) === sinkInputIndex) ?? null;
  }

  private async cleanupStaleApplicationAudioModules(): Promise<void> {
    const stdout = await runPactl(["list", "modules", "short"]).catch(() => "");
    const moduleUnloadOrder = new Map([
      ["module-loopback", 0],
      ["module-remap-source", 1],
      ["module-null-sink", 2],
    ]);
    const modules = stdout
      .split(/\r?\n/)
      .flatMap((line): Array<{ index: number; name: string }> => {
        const [rawIndex, name, ...argumentParts] = line.split("\t");
        const index = Number.parseInt(rawIndex ?? "", 10);
        const argument = argumentParts.join("\t");
        if (!Number.isFinite(index) || !name || !argument.includes(APPLICATION_AUDIO_MODULE_PREFIX)) return [];
        return [{ index, name }];
      })
      .sort((a, b) => (moduleUnloadOrder.get(a.name) ?? 99) - (moduleUnloadOrder.get(b.name) ?? 99));
    for (const module of modules) {
      await runPactl(["unload-module", String(module.index)]).catch(() => undefined);
    }
  }
}
