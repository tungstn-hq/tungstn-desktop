import type { NativePresentedVideoFrame } from "./native-video-frames";

interface WebGpuAdapter {
  requestDevice(): Promise<WebGpuDevice>;
}

interface WebGpuCanvasContext {
  configure(descriptor: unknown): void;
  getCurrentTexture(): { createView(): unknown };
}

interface WebGpuCommandEncoder {
  beginRenderPass(descriptor: unknown): WebGpuRenderPass;
  finish(): unknown;
}

interface WebGpuDevice {
  createBindGroup(descriptor: unknown): unknown;
  createBindGroupLayout(descriptor: unknown): unknown;
  createCommandEncoder(): WebGpuCommandEncoder;
  createPipelineLayout(descriptor: unknown): unknown;
  createRenderPipeline(descriptor: unknown): unknown;
  createSampler(descriptor?: unknown): unknown;
  createShaderModule(descriptor: unknown): unknown;
  importExternalTexture(descriptor: { source: VideoFrame }): unknown;
  lost: Promise<{ message?: string; reason?: string }>;
  queue: {
    onSubmittedWorkDone(): Promise<void>;
    submit(commands: unknown[]): void;
  };
  destroy?(): void;
}

interface WebGpuNavigator {
  getPreferredCanvasFormat(): string;
  requestAdapter(): Promise<WebGpuAdapter | null>;
}

interface WebGpuRenderPass {
  draw(vertexCount: number): void;
  end(): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  setPipeline(pipeline: unknown): void;
}

export interface NativeWebGpuPresenter {
  checkHealth(): Promise<void>;
  dispose(): void;
  lost: Promise<NativeWebGpuPresenterLoss>;
  present(frame: NativePresentedVideoFrame): NativeWebGpuPresentationResult;
}

export type NativeWebGpuPresentationResult = "backpressured" | "presented";

export interface NativeWebGpuPresenterLoss {
  message: string;
  reason: string;
}

const FRAGMENT_SHADER_VISIBILITY = 0x2;
const MAX_IN_FLIGHT_PRESENTATIONS = 2;

export async function createNativeWebGpuPresenter(
  canvas: HTMLCanvasElement,
): Promise<NativeWebGpuPresenter | null> {
  const gpu = (navigator as Navigator & { gpu?: WebGpuNavigator }).gpu;
  if (!gpu) return null;
  const adapter = await gpu.requestAdapter();
  if (!adapter) return null;
  const device = await adapter.requestDevice();
  const getContext = canvas.getContext.bind(canvas) as unknown as (
    contextId: string,
  ) => WebGpuCanvasContext | null;
  const context = getContext("webgpu");
  if (!context) return null;
  const format = gpu.getPreferredCanvasFormat();
  context.configure({ alphaMode: "opaque", device, format });

  const bindGroupLayout = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        externalTexture: {},
        visibility: FRAGMENT_SHADER_VISIBILITY,
      },
      {
        binding: 1,
        sampler: {},
        visibility: FRAGMENT_SHADER_VISIBILITY,
      },
    ],
  });
  const pipeline = device.createRenderPipeline({
    fragment: {
      entryPoint: "main",
      module: device.createShaderModule({ code: FRAGMENT_SHADER }),
      targets: [{ format }],
    },
    layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
    primitive: { topology: "triangle-list" },
    vertex: {
      entryPoint: "main",
      module: device.createShaderModule({ code: VERTEX_SHADER }),
    },
  });
  const sampler = device.createSampler({
    magFilter: "linear",
    minFilter: "linear",
  });
  let disposed = false;
  let inFlightPresentations = 0;

  return {
    checkHealth: () => device.queue.onSubmittedWorkDone(),
    dispose() {
      disposed = true;
      device.destroy?.();
    },
    lost: device.lost.then((loss) => ({
      message: loss.message ?? "WebGPU device lost",
      reason: loss.reason ?? "unknown",
    })),
    present({ frame }) {
      if (disposed || inFlightPresentations >= MAX_IN_FLIGHT_PRESENTATIONS) {
        return "backpressured";
      }
      const externalTexture = device.importExternalTexture({ source: frame });
      const bindGroup = device.createBindGroup({
        entries: [
          { binding: 0, resource: externalTexture },
          { binding: 1, resource: sampler },
        ],
        layout: bindGroupLayout,
      });
      const commandEncoder = device.createCommandEncoder();
      const renderPass = commandEncoder.beginRenderPass({
        colorAttachments: [{
          clearValue: { a: 1, b: 0, g: 0, r: 0 },
          loadOp: "clear",
          storeOp: "store",
          view: context.getCurrentTexture().createView(),
        }],
      });
      renderPass.setPipeline(pipeline);
      renderPass.setBindGroup(0, bindGroup);
      renderPass.draw(6);
      renderPass.end();
      device.queue.submit([commandEncoder.finish()]);
      inFlightPresentations += 1;
      const retirePresentation = () => {
        inFlightPresentations = Math.max(0, inFlightPresentations - 1);
      };
      void device.queue.onSubmittedWorkDone().then(
        retirePresentation,
        retirePresentation,
      );
      return "presented";
    },
  };
}

const VERTEX_SHADER = `
struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
}

@vertex
fn main(@builtin(vertex_index) index: u32) -> VertexOutput {
  var positions = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>(-1.0,  1.0),
    vec2<f32>(-1.0,  1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
  );
  var uvs = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 0.0),
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 1.0),
    vec2<f32>(1.0, 0.0),
  );
  var output: VertexOutput;
  output.position = vec4<f32>(positions[index], 0.0, 1.0);
  output.uv = uvs[index];
  return output;
}
`;

const FRAGMENT_SHADER = `
@group(0) @binding(0) var frameTexture: texture_external;
@group(0) @binding(1) var frameSampler: sampler;

@fragment
fn main(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  return textureSampleBaseClampToEdge(frameTexture, frameSampler, uv);
}
`;
