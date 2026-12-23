import { afterEach, describe, expect, it, vi } from "vitest";
import { createNativeWebGpuPresenter } from "./native-video-webgpu";
import type { NativePresentedVideoFrame } from "./native-video-frames";

describe("native WebGPU presentation", () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, "gpu");
    vi.restoreAllMocks();
  });

  it("imports and submits each shared-texture VideoFrame", async () => {
    const renderPass = {
      draw: vi.fn(),
      end: vi.fn(),
      setBindGroup: vi.fn(),
      setPipeline: vi.fn(),
    };
    const commandEncoder = {
      beginRenderPass: vi.fn(() => renderPass),
      finish: vi.fn(() => "commands"),
    };
    const device = {
      createBindGroup: vi.fn(() => "bind-group"),
      createBindGroupLayout: vi.fn(() => "bind-group-layout"),
      createCommandEncoder: vi.fn(() => commandEncoder),
      createPipelineLayout: vi.fn(() => "pipeline-layout"),
      createRenderPipeline: vi.fn(() => "pipeline"),
      createSampler: vi.fn(() => "sampler"),
      createShaderModule: vi.fn(() => "shader"),
      importExternalTexture: vi.fn(() => "external-texture"),
      lost: new Promise<never>(() => {}),
      queue: {
        onSubmittedWorkDone: vi.fn(async () => {}),
        submit: vi.fn(),
      },
    };
    Object.defineProperty(navigator, "gpu", {
      configurable: true,
      value: {
        getPreferredCanvasFormat: () => "bgra8unorm",
        requestAdapter: async () => ({ requestDevice: async () => device }),
      },
    });
    const context = {
      configure: vi.fn(),
      getCurrentTexture: vi.fn(() => ({ createView: () => "texture-view" })),
    };
    const canvas = {
      getContext: vi.fn(() => context),
    } as unknown as HTMLCanvasElement;
    const frame = { close: vi.fn() } as unknown as VideoFrame;
    const presented = {
      deadlineFallback: false,
      decodeOutputMonotonicUs: 10_000,
      decodeOutputEpochUs: 1_700_000_000_000_000,
      decodeOutputWebrtcClockUs: 90_000,
      electronDeliveryMeasurementUnavailable: false,
      electronDeliveryUs: 1_000,
      electronImportUs: 500,
      electronQueueWaitUs: 250,
      frame,
      frameId: "frame-1",
      nativeBridgeElapsedUs: 1_000,
      preparationDurationUs: 0,
      preparationPath: "direct",
      presentationEpoch: "epoch-1",
      rendererArrivalMs: 90,
      renderDeadlineMs: 100,
      renderDeadlineEpochUs: 1_700_000_000_100_000,
      remainingRenderLeadUs: 10_000,
      renderLeadUs: 12_000,
      rotationDegrees: 0,
      sourcePixelFormat: 0x3432_3076,
      surfacePixelFormat: 0x3432_3076,
      trackId: "track-1",
      webrtcRenderDeadlineUs: 100_000,
      zeroCpuReadback: true,
    } satisfies NativePresentedVideoFrame;

    const presenter = await createNativeWebGpuPresenter(canvas);
    expect(presenter).not.toBeNull();
    expect(presenter?.present(presented)).toBe("presented");

    expect(device.importExternalTexture).toHaveBeenCalledWith({ source: frame });
    expect(renderPass.draw).toHaveBeenCalledWith(6);
    expect(device.queue.submit).toHaveBeenCalledWith(["commands"]);
    expect(frame.close).not.toHaveBeenCalled();
  });

  it("bounds submitted GPU work while earlier frames are still retained", async () => {
    const completions: Array<() => void> = [];
    const renderPass = {
      draw: vi.fn(),
      end: vi.fn(),
      setBindGroup: vi.fn(),
      setPipeline: vi.fn(),
    };
    const device = {
      createBindGroup: vi.fn(() => "bind-group"),
      createBindGroupLayout: vi.fn(() => "bind-group-layout"),
      createCommandEncoder: vi.fn(() => ({
        beginRenderPass: () => renderPass,
        finish: () => "commands",
      })),
      createPipelineLayout: vi.fn(() => "pipeline-layout"),
      createRenderPipeline: vi.fn(() => "pipeline"),
      createSampler: vi.fn(() => "sampler"),
      createShaderModule: vi.fn(() => "shader"),
      importExternalTexture: vi.fn(() => "external-texture"),
      lost: new Promise<never>(() => {}),
      queue: {
        onSubmittedWorkDone: vi.fn(() => new Promise<void>((resolve) => {
          completions.push(resolve);
        })),
        submit: vi.fn(),
      },
    };
    Object.defineProperty(navigator, "gpu", {
      configurable: true,
      value: {
        getPreferredCanvasFormat: () => "bgra8unorm",
        requestAdapter: async () => ({ requestDevice: async () => device }),
      },
    });
    const canvas = {
      getContext: vi.fn(() => ({
        configure: vi.fn(),
        getCurrentTexture: () => ({ createView: () => "texture-view" }),
      })),
    } as unknown as HTMLCanvasElement;
    const presenter = await createNativeWebGpuPresenter(canvas);
    const presented = {
      frame: {} as VideoFrame,
    } as NativePresentedVideoFrame;

    expect(presenter?.present(presented)).toBe("presented");
    expect(presenter?.present(presented)).toBe("presented");
    expect(presenter?.present(presented)).toBe("backpressured");
    expect(device.queue.submit).toHaveBeenCalledTimes(2);

    completions[0]?.();
    await Promise.resolve();
    expect(presenter?.present(presented)).toBe("presented");
  });
});
