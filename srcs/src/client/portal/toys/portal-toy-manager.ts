import { completionToken } from "../terminal/command-assist";
import { toyCompletionCandidates } from "./portal-toy-completion";
import { WargamesJob } from "../../wargames/app";
import { mountToyShell, bindToyCommandLine } from "./portal-toy-shell";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { tokenizeCommand } from "../portal-shell";
import { decodeToyState, encodeToyState } from "./portal-toy-state";
import { sceneName, scenePath, SCENE_DIRECTORY } from "../portal-filesystem";
import { sceneStore } from "./portal-scene-store";
import { createSceneEditor } from "./portal-scene-editor";
import {
  parseToyLaunch,
  replayCommand,
  resolveSimulaVerb,
  resolveToyPreset,
  simulaHelpLines,
  simulaListLines,
  SIMULA_COMMAND_BY_NAME,
  SCENE_ACTIONS,
  TOY_SPEC_BY_ID,
  suggestedChoices,
  type SimulaCommandName,
  type ToyHelpLine,
  type ToyLaunch,
  type ToyParameterValue,
  type ToyQuality,
  type ToyValue,
} from "./portal-toy-registry";
import {
  buildScene,
  cameraRay,
  diffuse,
  formatBallSpec,
  intersect,
  MATERIAL_KINDS,
  MAX_SCENE_PLANES,
  MAX_SCENE_SPHERES,
  orbitCamera,
  parseToySceneFile,
  RAYTRACE_PRESET_BY_NAME,
  RAYTRACE_PRESET_NAMES,
  RAYTRACE_PRESETS,
  serializeScenePreset,
  type SceneDiagnostic,
  type ToyRay,
  type ToyScene,
  type ToyScenePreset,
  type ToyVec3,
  type ToyView,
} from "./portal-toy-scene";
import {
  DISPLAY_FRAGMENT_SHADER,
  QUAD_VERTEX_SHADER,
  RAYTRACE_FRAGMENT_SHADER,
  TEXTURE_FRAGMENT_SHADER,
} from "./portal-toy-shader";
import { createToyWorker, type ToyWorkerFrame, type ToyWorkerSnapshot } from "./portal-toy-worker";

type Callbacks = {
  terminal: HTMLElement;
  input: HTMLInputElement;
  runtimeVersion: string;
  line(value: string, className?: string): void;
  chrome(): void;
  scrollToEnd(): void;
  /** Loaded before replacing an active simulation; optional resources never
   * make an existing game disappear on a failed first request. */
  wargamesSource?: () => Promise<string>;
};
type JobStatus = "starting" | "running" | "paused" | "stopped" | "error";

const cfg = PUBLIC_CONFIG.terminal.toys;
/** 命令反馈在状态行停留的时长；到点自动让位给运行遥测。 */
const NOTICE_MS = 6000;
/** 目标帧长：rAF 在跟得上的时候就锁在垂直同步上，它是唯一可信的「GPU 忙不忙」信号。 */
const FRAME_TARGET_MS = 1000 / 60;
/** 单帧提交的采样数上限：再多就是在一帧里排一场长队，交互延迟会盖过收敛的收益。 */
const MAX_SAMPLES_PER_FRAME = 64;
/** 采样封顶：再往上只是把电换成看不见的细节。 */
const MAX_RAYTRACE_SAMPLES = 4096;
/**
 * 渲染分辨率的像素数预算（按质量档）；实际尺寸还要被显示盒和设备像素比收一次。
 * 这是「多快能收敛」与「多清晰」之间唯一的旋钮：路径追踪的开销与像素数成正比，而
 * 一档降下去，同样的时间能多收两三倍的采样。auto 选 640×360 是因为在这个分辨率下
 * 一两秒内就能攒到上千个采样（肉眼已经干净），再往上只是把收敛推后。
 */
const RENDER_PIXELS: Record<ToyQuality, number> = { low: 320 * 180, auto: 640 * 360, high: 1280 * 720 };
/** 场景编辑：放下的球默认半径，以及颜色按放置顺序轮换，连点几个也能分清谁是谁。 */
const PLACE_RADIUS = 0.22;
const PLACE_COLORS: readonly ToyVec3[] = [
  [0.9, 0.22, 0.18],
  [0.22, 0.5, 0.92],
  [0.92, 0.72, 0.18],
  [0.3, 0.78, 0.38],
  [0.76, 0.36, 0.86],
  [0.92, 0.5, 0.22],
];
/** 撤销栈深度：一次会话里的手滑够撤了，再深只是把内存换成安慰。 */
const EDIT_HISTORY_LIMIT = 32;

const rayPoint = (ray: ToyRay, t: number): ToyVec3 => [
  ray.origin[0] + ray.direction[0] * t,
  ray.origin[1] + ray.direction[1] * t,
  ray.origin[2] + ray.direction[2] * t,
];
const round4 = (value: number) => Number(value.toFixed(4));

function dimensions(container: HTMLElement, launch: ToyLaunch) {
  const width = Math.max(320, container.clientWidth || 800),
    height = Math.max(240, container.clientHeight || 600);
  const base = launch.quality === "low" ? 96 : launch.quality === "high" ? 208 : 144,
    ratio = Math.max(0.6, Math.min(1.9, width / height));
  return { width: base, height: Math.max(40, Math.min(120, Math.round(base / ratio))) };
}
function metricText(metrics: Record<string, number | string>): string {
  return Object.entries(metrics)
    .map(([key, value]) => `${key}=${value}`)
    .join("  ·  ");
}
function parameter(launch: ToyLaunch, key: string, fallback: number): number {
  const value = launch.parameters[key],
    numeric = Array.isArray(value) ? Number.NaN : Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}
function cssRgb(node: Element, name: string): [number, number, number] {
  const value = getComputedStyle(node).getPropertyValue(name).trim();
  const hex = /^#([0-9a-f]{6})$/iu.exec(value);
  if (hex) {
    const n = Number.parseInt(hex[1], 16);
    return [n >> 16, (n >> 8) & 255, n & 255];
  }
  const rgb = /rgba?\(\s*([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)/iu.exec(value);
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : [255, 255, 255];
}
async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {}
  const area = document.createElement("textarea");
  area.value = value;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  try {
    return document.execCommand("copy");
  } finally {
    area.remove();
  }
}

type RenderTarget = { texture: WebGLTexture; fbo: WebGLFramebuffer };
type Uniforms = Record<string, WebGLUniformLocation>;

/**
 * 视口渲染器。两条互斥路径：
 *
 * - **GPU 渐进路径追踪**（`raytrace` + WebGL2）：场景与相机全部来自 `portal-toy-scene`
 *   这一份数据，颜色缓冲是两张浮点纹理乒乓累积，曝光放在独立的显示 pass 里 ——
 *   调曝光永远不需要重算。采样数由渲染器自己持有，`render()` 一帧塞满预算。
 * - **像素显示**（其余实验、WebGL2 不可用、上下文丢失）：像素由 worker 产出，这里
 *   只负责上传显示；没有 WebGL2 时按终端调色板上色。
 */
class InstrumentRenderer {
  readonly canvas: HTMLCanvasElement;
  scene: ToyScene | null = null;
  view: ToyView | null = null;
  /** 已累积的采样数；`step` 在 GPU 路径下就是它。 */
  samples = 0;
  private backendKind: "webgl2" | "canvas2d";
  private gpu = false;
  private gl: WebGL2RenderingContext | null = null;
  private context: CanvasRenderingContext2D | null = null;
  private quad: WebGLBuffer | null = null;
  private traceProgram: WebGLProgram | null = null;
  private displayProgram: WebGLProgram | null = null;
  private bridgeProgram: WebGLProgram | null = null;
  private bridgeTexture: WebGLTexture | null = null;
  private traceU: Uniforms = {};
  private displayU: Uniforms = {};
  private targets: [RenderTarget, RenderTarget] | null = null;
  private read = 0;
  private width = 0;
  private height = 0;
  private half = true;
  private exposure = 1;
  private bounces = 8;
  private sphereGeo = new Float32Array(0);
  private sphereColor = new Float32Array(0);
  private sphereExtra = new Float32Array(0);
  private planeGeo = new Float32Array(0);
  private planeColor = new Float32Array(0);

  constructor(
    canvas: HTMLCanvasElement,
    private launch: ToyLaunch,
    private custom: ToyScenePreset | null = null,
    forceCanvas = false,
  ) {
    this.canvas = canvas;
    const gl = forceCanvas
      ? null
      : canvas.getContext("webgl2", { alpha: false, antialias: false, preserveDrawingBuffer: true });
    if (!gl) {
      this.backendKind = "canvas2d";
      this.context = canvas.getContext("2d", { alpha: false });
      return;
    }
    this.gl = gl;
    this.backendKind = "webgl2";
    // 初始化失败（着色器不编译、浮点缓冲不可用）不能让整张卡片陪葬：退到 Canvas2D，
    // 由上层据此改走 worker 路径。两条路径的取舍只有这一处判断。
    try {
      if (launch.id === "raytrace") this.initializeRaytrace();
      else this.initializeBridge();
    } catch {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      this.gl = null;
      this.backendKind = "canvas2d";
      this.context = canvas.getContext("2d", { alpha: false });
    }
  }
  get backend() {
    return this.backendKind;
  }
  /** GPU 路径的开关：只有它在渲染器内部自己推进采样。 */
  get gpuRaytrace() {
    return this.gpu;
  }
  get resolution() {
    return `${this.width}×${this.height}`;
  }

  private compile(type: number, source: string): WebGLShader {
    const gl = this.gl!,
      shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
      throw new Error(gl.getShaderInfoLog(shader) || "WebGL shader failed");
    return shader;
  }
  private link(fragment: string): WebGLProgram {
    const gl = this.gl!,
      program = gl.createProgram()!;
    gl.attachShader(program, this.compile(gl.VERTEX_SHADER, QUAD_VERTEX_SHADER));
    gl.attachShader(program, this.compile(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw new Error(gl.getProgramInfoLog(program) || "WebGL link failed");
    return program;
  }
  /** 位置只查一次：采样循环里每帧几十次 getUniformLocation 是纯浪费。 */
  private locations(program: WebGLProgram, names: readonly string[]): Uniforms {
    const gl = this.gl!,
      out: Uniforms = {};
    for (const name of names) out[name] = gl.getUniformLocation(program, name)!;
    return out;
  }
  private createQuad(): WebGLBuffer {
    const gl = this.gl!,
      buffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    return buffer;
  }
  private bindQuad(program: WebGLProgram) {
    const gl = this.gl!,
      location = gl.getAttribLocation(program, "p");
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad!);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
  }
  private initializeRaytrace() {
    const gl = this.gl!;
    this.scene = buildScene(this.launch, this.custom);
    this.view = {
      yaw: 0,
      pitch: 0,
      panX: 0,
      panY: 0,
      distance: this.scene.distance,
      fov: parameter(this.launch, "fov", 55),
    };
    this.exposure = Math.max(0.05, parameter(this.launch, "exposure", 1));
    this.bounces = Math.round(Math.max(1, Math.min(12, parameter(this.launch, "bounces", 8))));
    this.traceProgram = this.link(RAYTRACE_FRAGMENT_SHADER);
    this.displayProgram = this.link(DISPLAY_FRAGMENT_SHADER);
    this.traceU = this.locations(this.traceProgram, [
      "resolution",
      "sampleIndex",
      "previous",
      "cameraPosition",
      "cameraRight",
      "cameraUp",
      "cameraForward",
      "tanHalfFov",
      "bounceLimit",
      "sphereCount",
      "sphereGeo",
      "sphereColor",
      "sphereExtra",
      "planeCount",
      "planeGeo",
      "planeColor",
      "lightPosition",
      "lightRadius",
      "lightColor",
      "lightIntensity",
      "skyZenith",
      "skyHorizon",
      "skyGround",
      "sceneDispersion",
    ]);
    this.displayU = this.locations(this.displayProgram, ["image", "exposure"]);
    this.quad = this.createQuad();
    this.sphereGeo = new Float32Array(MAX_SCENE_SPHERES * 4);
    this.sphereColor = new Float32Array(MAX_SCENE_SPHERES * 4);
    this.sphereExtra = new Float32Array(MAX_SCENE_SPHERES * 4);
    this.planeGeo = new Float32Array(MAX_SCENE_PLANES * 4);
    this.planeColor = new Float32Array(MAX_SCENE_PLANES * 4);
    // 没有浮点颜色缓冲就退成 8 位：1/n 的增量很快会低于量化台阶、画面停在中途，
    // 但总比完全不追好，而且这条路只在老设备上走。
    this.half = Boolean(gl.getExtension("EXT_color_buffer_float"));
    this.gpu = true;
  }
  private initializeBridge() {
    const gl = this.gl!;
    this.bridgeProgram = this.link(TEXTURE_FRAGMENT_SHADER);
    this.quad = this.createQuad();
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.bridgeTexture = texture;
  }
  private createTarget(internal: number, type: number): RenderTarget {
    const gl = this.gl!,
      texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, this.width, this.height, 0, gl.RGBA, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    return { texture, fbo };
  }
  /**
   * 渲染分辨率跟随显示盒：按 box 比例缩放，取「设备像素比」与「质量档像素预算」中
   * 更小的那个。老实现固定 480 像素再拉伸到上千像素宽，等于给整张图糊了三倍。
   */
  private resize() {
    const gl = this.gl;
    if (!gl || !this.scene) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const boxWidth = Math.max(120, this.canvas.clientWidth || 640),
      boxHeight = Math.max(80, this.canvas.clientHeight || 360);
    const scale = Math.min(dpr, Math.sqrt(RENDER_PIXELS[this.launch.quality] / (boxWidth * boxHeight)));
    const width = Math.max(64, Math.round(boxWidth * scale)),
      height = Math.max(40, Math.round(boxHeight * scale));
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;
    for (const target of this.targets ?? []) {
      gl.deleteTexture(target.texture);
      gl.deleteFramebuffer(target.fbo);
    }
    const internal = this.half ? gl.RGBA16F : gl.RGBA8,
      type = this.half ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    this.targets = [this.createTarget(internal, type), this.createTarget(internal, type)];
    // 尺寸变了历史就作废：清空后从零重来，而不是把两种分辨率混进同一个均值。
    this.read = 0;
    this.samples = 0;
    for (const target of this.targets) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  private uploadScene() {
    const gl = this.gl!,
      u = this.traceU,
      scene = this.scene!,
      camera = orbitCamera(scene, this.view!);
    const vec3 = (location: WebGLUniformLocation, value: ToyVec3) =>
      gl.uniform3f(location, value[0], value[1], value[2]);
    gl.useProgram(this.traceProgram);
    this.bindQuad(this.traceProgram!);
    gl.uniform2f(u.resolution, this.width, this.height);
    gl.uniform3f(u.cameraPosition, camera.position[0], camera.position[1], camera.position[2]);
    vec3(u.cameraRight, camera.right);
    vec3(u.cameraUp, camera.up);
    vec3(u.cameraForward, camera.forward);
    gl.uniform1f(u.tanHalfFov, camera.tanHalfFov);
    gl.uniform1i(u.bounceLimit, this.bounces);
    scene.spheres.forEach((sphere, index) => {
      const material = sphere.material;
      this.sphereGeo.set([sphere.center[0], sphere.center[1], sphere.center[2], sphere.radius], index * 4);
      this.sphereColor.set(
        [material.color[0], material.color[1], material.color[2], material.roughness],
        index * 4,
      );
      this.sphereExtra.set(
        [MATERIAL_KINDS.indexOf(material.kind), material.ior, material.dispersion, 0],
        index * 4,
      );
    });
    gl.uniform1i(u.sphereCount, scene.spheres.length);
    gl.uniform4fv(u.sphereGeo, this.sphereGeo);
    gl.uniform4fv(u.sphereColor, this.sphereColor);
    gl.uniform4fv(u.sphereExtra, this.sphereExtra);
    scene.planes.forEach((plane, index) => {
      this.planeGeo.set([plane.normal[0], plane.normal[1], plane.normal[2], plane.offset], index * 4);
      this.planeColor.set(
        [plane.material.color[0], plane.material.color[1], plane.material.color[2], 0],
        index * 4,
      );
    });
    gl.uniform1i(u.planeCount, scene.planes.length);
    gl.uniform4fv(u.planeGeo, this.planeGeo);
    gl.uniform4fv(u.planeColor, this.planeColor);
    vec3(u.lightPosition, scene.light.position);
    gl.uniform1f(u.lightRadius, scene.light.radius);
    vec3(u.lightColor, scene.light.color);
    gl.uniform1f(u.lightIntensity, scene.light.intensity);
    vec3(u.skyZenith, scene.sky.zenith);
    vec3(u.skyHorizon, scene.sky.horizon);
    vec3(u.skyGround, scene.sky.ground);
    gl.uniform1f(
      u.sceneDispersion,
      scene.spheres.reduce((most, sphere) => Math.max(most, sphere.material.dispersion || 0), 0),
    );
  }
  /**
   * 一次采样并混进历史（`mix(history, sample, 1/n)` 就是增量平均）。不显示、也不查
   * 显示盒尺寸 —— 尺寸每帧只该量一次，放进采样循环里就是几十次无谓的布局读取。
   */
  sample() {
    if (!this.gpu || !this.scene) return;
    const gl = this.gl!,
      targets = this.targets!;
    this.uploadScene();
    gl.uniform1f(this.traceU.sampleIndex, this.samples + 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets[1 - this.read].fbo);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, targets[this.read].texture);
    gl.uniform1i(this.traceU.previous, 0);
    gl.viewport(0, 0, this.width, this.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.read = 1 - this.read;
    this.samples++;
  }
  display() {
    const gl = this.gl;
    if (!gl || !this.scene || !this.targets) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(this.displayProgram);
    this.bindQuad(this.displayProgram!);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.targets[this.read].texture);
    gl.uniform1i(this.displayU.image, 0);
    gl.uniform1f(this.displayU.exposure, this.exposure);
    gl.viewport(0, 0, this.width, this.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  /**
   * 提交 `count` 个采样并显示结果。**不能按墙上时间做预算**：`drawArrays` 只是把命令
   * 排进队列就返回，测到的时间永远是零，循环会一口气排出几千个 draw 把 GPU 堵死。
   * 帧率高低由调用方按 rAF 间隔闭环调节。
   */
  render(count: number) {
    if (!this.gpu || !this.scene) return;
    this.resize();
    for (let drawn = 0; drawn < count && this.samples < MAX_RAYTRACE_SAMPLES; drawn++) this.sample();
    this.display();
  }
  /**
   * 场景参数变了就地重建，视口与曝光原样保留 —— 编辑时不该顺手把相机也复位。
   * 累积必须作废（像素对应的几何已经不是同一个场景），所以只重建、不保留历史。
   */
  reload() {
    if (!this.gpu) return;
    this.scene = buildScene(this.launch, this.custom);
    this.bounces = Math.round(Math.max(1, Math.min(12, parameter(this.launch, "bounces", this.bounces))));
    this.invalidate();
  }
  reset() {
    this.samples = 0;
    const gl = this.gl;
    if (!gl || !this.targets) return;
    for (const target of this.targets) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  /** 视角一变累积就作废 —— 但也只在这里作废，改曝光不走这条路。 */
  private invalidate() {
    this.samples = 0;
  }
  orbit(deltaYaw: number, deltaPitch: number) {
    if (!this.view) return;
    this.view = {
      ...this.view,
      yaw: this.view.yaw + deltaYaw,
      pitch: Math.max(-1.45, Math.min(1.45, this.view.pitch + deltaPitch)),
    };
    this.invalidate();
  }
  pan(deltaRight: number, deltaUp: number) {
    if (!this.view) return;
    this.view = { ...this.view, panX: this.view.panX + deltaRight, panY: this.view.panY + deltaUp };
    this.invalidate();
  }
  zoom(factor: number) {
    if (!this.view) return;
    this.view = { ...this.view, distance: Math.max(0.25, Math.min(12, this.view.distance * factor)) };
    this.invalidate();
  }
  resetView() {
    if (!this.scene || !this.view) return;
    this.view = { ...this.view, yaw: 0, pitch: 0, panX: 0, panY: 0, distance: this.scene.distance };
    this.invalidate();
  }
  adjustExposure(factor: number) {
    this.exposure = Math.max(0.05, Math.min(32, this.exposure * factor));
  }
  metrics(): Record<string, number | string> {
    if (!this.view) return {};
    return {
      exposure: Number(this.exposure.toFixed(2)),
      bounces: this.bounces,
      fov: Number(this.view.fov.toFixed(1)),
      yaw: Number(this.view.yaw.toFixed(3)),
      pitch: Number(this.view.pitch.toFixed(3)),
    };
  }
  /** worker 像素的显示路径：WebGL2 上传纹理，否则按终端调色板手绘。 */
  draw(frame: ToyWorkerFrame) {
    if (this.gpu) return;
    const { pixels } = frame;
    const { width, height } = frame;
    this.canvas.width = width;
    this.canvas.height = height;
    const rgba = new Uint8Array(width * height * 4),
      bg = cssRgb(this.canvas, "--term-bg"),
      red = cssRgb(this.canvas, "--term-pink"),
      green = cssRgb(this.canvas, "--term-green"),
      blue = cssRgb(this.canvas, "--term-cyan");
    for (let i = 0; i < width * height; i++) {
      const r = Math.max(0, Math.min(1, pixels[i * 3])),
        g = Math.max(0, Math.min(1, pixels[i * 3 + 1])),
        b = Math.max(0, Math.min(1, pixels[i * 3 + 2])),
        level = Math.max(r, g, b),
        sum = Math.max(1, r + g + b);
      rgba[i * 4] = Math.round(
        bg[0] * (1 - level) + ((red[0] * r + green[0] * g + blue[0] * b) / sum) * level,
      );
      rgba[i * 4 + 1] = Math.round(
        bg[1] * (1 - level) + ((red[1] * r + green[1] * g + blue[1] * b) / sum) * level,
      );
      rgba[i * 4 + 2] = Math.round(
        bg[2] * (1 - level) + ((red[2] * r + green[2] * g + blue[2] * b) / sum) * level,
      );
      rgba[i * 4 + 3] = 255;
    }
    const gl = this.gl;
    if (gl) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.useProgram(this.bridgeProgram);
      this.bindQuad(this.bridgeProgram!);
      gl.viewport(0, 0, width, height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.bridgeTexture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } else this.context?.putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer), width, height), 0, 0);
  }
  destroy() {
    const gl = this.gl;
    if (gl) {
      for (const target of this.targets ?? []) {
        gl.deleteTexture(target.texture);
        gl.deleteFramebuffer(target.fbo);
      }
      this.targets = null;
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
    this.gl = null;
    this.context = null;
    this.gpu = false;
  }
}

/**
 * 外壳就是「标题栏 + 视口 + 遥测行」三层，和场景编辑器同构：身份、模式、状态在顶上，
 * 遥测在底下，中间全是画面。帮助是盖在视口上的一层浮层，不是第四个模式。
 */
class ToyJob {
  readonly card = document.createElement("figure");
  canvas = document.createElement("canvas");
  readonly titleNode = document.createElement("span");
  readonly modeNode = document.createElement("span");
  readonly statusNode = document.createElement("span");
  readonly hintNode = document.createElement("span");
  readonly noteNode = document.createElement("span");
  readonly metricsNode = document.createElement("span");
  readonly metaNode = document.createElement("span");
  readonly promptNode = document.createElement("span");
  readonly commandNode = document.createElement("input");
  readonly helpPanel = document.createElement("div");
  readonly helpBody = document.createElement("pre");
  readonly helpTitle = document.createElement("span");
  worker: Worker | null = null;
  private cancelStartup?: (error: Error) => void;
  renderer: InstrumentRenderer | null = null;
  status: JobStatus = "starting";
  step = 0;
  focused = false;
  /** 底行持有键盘（`-- COMMAND --`）。与 `focused` 互斥：同一时刻只有一边吃键。 */
  cmdFocused = false;
  visible = true;
  pending = false;
  raf = 0;
  lastTick = 0;
  slowFrames = 0;
  effectiveFps: number;
  autoPaused = false;
  noticeTimer = 0;
  gridWidth = 0;
  gridHeight = 0;
  /** GPU 路径的闭环状态：这一帧提交几个采样、上一帧是什么时候来的。 */
  private gpuSamples = 4;
  private lastFrameAt = 0;
  /** 场景编辑态：显式切进来才生效，只对 GPU 光追路径有意义（那条路的场景是实时的）。 */
  editing = false;
  private selection = -1;
  private editHistory: Record<string, ToyParameterValue>[] = [];
  private pendingPlace: { x: number; y: number } | null = null;
  private lightDrag: { normal: ToyVec3; anchor: ToyVec3; offset: ToyVec3 } | null = null;
  lastFrame: ToyWorkerFrame | null = null;
  snapshotId = 0;
  snapshots = new Map<
    number,
    { resolve: (state: unknown) => void; reject: (error: Error) => void; timer: number }
  >();
  audio: AudioContext | null = null;
  oscillator: OscillatorNode | null = null;
  gain: GainNode | null = null;
  constructor(
    readonly launch: ToyLaunch,
    private callbacks: Callbacks,
    private onStatus: () => void,
    /** 底行提交时调用：由管理器接到外壳那条 `command()` 上，卡内不另立一张动词表。 */
    private submit: (value: string) => void,
    readonly custom: ToyScenePreset | null = null,
    readonly sceneWarnings: readonly SceneDiagnostic[] = [],
  ) {
    const spec = TOY_SPEC_BY_ID[launch.id];
    this.effectiveFps = cfg.instrumentFps;
    mountToyShell(this, this.canvas, launch.id, spec.title);
    this.card.dataset.status = this.status;
    this.canvas.className = "toy-instrument";
    this.canvas.setAttribute("aria-label", `${spec.title} instrument view`);
    this.bindCanvasLoss();
    this.titleNode.textContent = `${launch.id} · ${this.sceneLabel()}`;
    this.setHelpText(this.helpText());
    this.bindCommandLine();
    this.setMode();
    this.card.addEventListener("focus", () => {
      this.focused = true;
      this.card.dataset.focused = "true";
      this.setMode();
      this.onStatus();
    });
    this.card.addEventListener("blur", () => {
      this.exitEdit();
      this.focused = false;
      delete this.card.dataset.focused;
      this.setMode();
      this.onStatus();
    });
    const point = (event: PointerEvent) => {
      const rect = this.canvas.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
        y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
      };
    };
    let dragging = false,
      lastX = 0,
      lastY = 0;
    this.card.addEventListener("pointerdown", (event) => {
      if ((event.target as HTMLElement).closest("a,button,input,.toy-help-panel")) return;
      event.preventDefault();
      this.card.focus({ preventScroll: true });
      dragging = true;
      lastX = event.clientX;
      lastY = event.clientY;
      this.card.setPointerCapture?.(event.pointerId);
      if (this.editing) {
        const target = point(event);
        this.beginEditGesture(target.x, target.y);
        return;
      }
      if (this.worker)
        this.worker.postMessage({
          type: "poke",
          ...point(event),
          button: event.button,
          shift: event.shiftKey,
          alt: event.altKey,
        });
    });
    this.card.addEventListener("pointermove", (event) => {
      if (!dragging || !event.buttons) return;
      const dx = event.clientX - lastX,
        dy = event.clientY - lastY;
      lastX = event.clientX;
      lastY = event.clientY;
      if (this.lightDrag) {
        const target = point(event);
        this.dragLight(target.x, target.y);
        return;
      }
      if (this.worker)
        this.worker.postMessage({
          type: "drag",
          ...point(event),
          dx,
          dy,
          button: event.button,
          shift: event.shiftKey,
          alt: event.altKey,
        });
      else this.dragPointer(dx, dy, event.shiftKey);
    });
    const endDrag = (event: PointerEvent) => {
      dragging = false;
      this.card.releasePointerCapture?.(event.pointerId);
      this.endEditGesture();
    };
    this.card.addEventListener("pointerup", endDrag);
    this.card.addEventListener("pointercancel", endDrag);
    this.card.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        if (this.worker) this.worker.postMessage({ type: "control", key: event.deltaY < 0 ? "+" : "-" });
        else this.controlKey(event.deltaY < 0 ? "+" : "-", { shiftKey: false, altKey: false });
      },
      { passive: false },
    );
    this.card.addEventListener("contextmenu", (event) => event.preventDefault());
    // The simulation owns the terminal viewport while mounted, so it is never an off-screen history item.
    this.visible = true;
  }
  get activity() {
    return `simula:${this.launch.id}${this.status === "paused" ? "/paused" : this.status === "error" ? "/error" : ""}`;
  }
  renderBackend() {
    return this.renderer?.backend ?? "pending";
  }
  get canEdit() {
    return Boolean(this.renderer?.gpuRaytrace);
  }
  /**
   * 模式位有四个取值，且**编辑态是显式切过去的**：观察时的点击是环绕视角，编辑时的
   * 点击才动场景。把「看」和「改」混在同一个手势里，用户永远不知道自己那一下会干什么。
   * 帮助是叠在视口上的浮层，所以它压过其它三档 —— 盖住画面的东西就是当前模式。
   */
  private modeName(): "PANEL" | "COMMAND" | "EDIT" | "INTERACT" {
    if (!this.helpPanel.hidden) return "PANEL";
    if (this.cmdFocused) return "COMMAND";
    return this.editing ? "EDIT" : "INTERACT";
  }
  private setMode() {
    const mode = this.modeName();
    this.modeNode.textContent = `-- ${mode} --`;
    /* 出口写在脸上：每一档都直接说自己这一档的按键，不用去记一份别处的快捷键表。 */
    this.hintNode.textContent =
      this.status === "error"
        ? "q 或 Ctrl+C 关闭"
        : mode === "PANEL"
          ? "Esc 关闭"
          : mode === "EDIT"
            ? "点击放置 · 拖光源 · Backspace 删除 · U 撤销 · Esc 返回"
            : mode === "INTERACT"
              ? "Esc 命令行 · H 帮助 · I 编辑 · Space 暂停 · Ctrl+C 退出"
              : "Esc 回视口 · q 退出";
  }
  private helpText() {
    return simulaHelpLines(this.launch.id)
      .map((line) => line.text)
      .join("\n");
  }
  /** 标题线跟着内容走：`simula help snapshot` 的面板不该还写着实验名。 */
  private setHelpText(text: string) {
    this.helpBody.textContent = text;
    this.helpTitle.textContent = (text.split("\n")[0] || "HELP").trim();
  }
  showHelp(content?: string) {
    this.setHelpText(content ?? this.helpText());
    this.helpPanel.hidden = false;
    this.setMode();
  }
  toggleHelp() {
    this.helpPanel.hidden = !this.helpPanel.hidden;
    this.setMode();
  }
  private bindCommandLine() {
    bindToyCommandLine(this.commandNode, {
      focus: (focused) => {
        this.cmdFocused = focused;
        this.setMode();
        this.onStatus();
      },
      escape: () => {
        if (!this.helpPanel.hidden) this.toggleHelp();
        else this.returnToView();
      },
      toggleFocus: () => this.returnToView(),
      exit: () => this.exitApp("SIGINT"),
      submit: this.submit,
      empty: () => this.returnToView(),
      candidates: (value, cursor) => {
        const before = "simula " + value.slice(0, cursor);
        return toyCompletionCandidates(
          tokenizeCommand(before, { partial: true }),
          completionToken(value, cursor).current,
          before,
          "zh",
          { scenes: sceneStore.list().map((s) => s.name + ".json") },
        );
      },
    });
  }
  private bindCanvasLoss() {
    this.canvas.addEventListener(
      "webglcontextlost",
      (event) => {
        event.preventDefault();
        if (this.status === "stopped" || this.status === "error") return;
        void this.fallbackToCanvas("WebGL context lost · Canvas fallback");
      },
      { once: true },
    );
  }
  /**
   * 上下文没了：换一张画布重来。GPU 路径身后根本没有 worker，得先把 worker 建起来 ——
   * 这也是两条路径唯一需要互相转换的地方。
   */
  private async fallbackToCanvas(message: string) {
    cancelAnimationFrame(this.raf);
    const previous = this.status,
      lastFrame = this.lastFrame;
    const replacement = document.createElement("canvas");
    replacement.className = "toy-instrument";
    replacement.setAttribute("aria-label", `${this.launch.id} Canvas fallback`);
    this.canvas.replaceWith(replacement);
    this.canvas = replacement;
    this.renderer?.destroy();
    this.renderer = null;
    this.bindCanvasLoss();
    if (this.worker) {
      this.renderer = new InstrumentRenderer(this.canvas, this.launch, this.custom, true);
      this.card.dataset.backend = this.renderer.backend;
      if (lastFrame) this.renderer.draw(lastFrame);
      if (previous === "running") this.loop();
    } else {
      try {
        await this.start();
      } catch (error) {
        this.fail(error instanceof Error ? error.message : String(error));
        return;
      }
      if (previous === "paused") this.pause(this.pauseReason);
    }
    if (this.status === "running") this.setStatus(this.status, message);
  }
  /** 场景来自文件时报文件自己的名字：`--scene pool` 却写 `cornell` 会让人以为载入没生效。 */
  private sceneLabel() {
    return this.custom?.name ?? this.launch.preset;
  }
  /** 状态位上的原因不是装饰：`PAUSED` 只说明停了，用户不知道是自己按的还是被系统摁的。 */
  private setStatus(status: JobStatus, message = "") {
    this.status = status;
    this.card.dataset.status = status;
    this.statusNode.textContent = `${status.toUpperCase()}${message ? ` · ${message}` : ""}`;
    this.setMode();
    this.onStatus();
  }
  async start(restored?: unknown) {
    const { width, height } = dimensions(this.card, this.launch);
    this.gridWidth = width;
    this.gridHeight = height;
    this.renderer = new InstrumentRenderer(this.canvas, this.launch, this.custom);
    this.card.dataset.backend = this.renderer.backend;
    if (this.renderer.gpuRaytrace) {
      this.gpuSamples = 4;
      this.lastFrameAt = 0;
      this.autorun();
      this.gpuLoop();
      return;
    }
    const worker = (this.worker = createToyWorker());
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.cancelStartup = undefined;
        if (error) reject(error);
        else resolve();
      };
      this.cancelStartup = finish;
      const timer = window.setTimeout(
        () => finish(new Error("worker initialization timed out")),
        cfg.workerTimeoutMs,
      );
      worker.onmessage = ({ data }) => {
        if (this.worker !== worker) return;
        if (data.type === "ready") finish();
        else this.message(data);
      };
      worker.onerror = (event) => {
        if (this.worker !== worker) return;
        const message = event.message || "worker failed";
        if (this.cancelStartup) finish(new Error(message));
        else this.fail(message);
      };
    });
    if (this.worker !== worker) return;
    if (restored)
      this.worker.postMessage({
        type: "restore",
        state: restored,
        scene: buildScene(this.launch, this.custom),
      });
    else
      this.worker.postMessage({
        type: "start",
        launch: this.launch,
        width,
        height,
        scene: buildScene(this.launch, this.custom),
      });
    this.autorun();
    this.loop();
  }
  /** 减少动态偏好下不自动跑。这不是用户按的暂停，状态位上必须说得出这个区别。 */
  private autorun() {
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.setStatus(reduced ? "paused" : "running", reduced ? "减少动态" : "");
  }
  private message(message: any) {
    if (message.type === "error") {
      this.fail(message.message);
      return;
    }
    if (message.type === "snapshot") {
      const entry = this.snapshots.get(message.requestId);
      if (entry) {
        clearTimeout(entry.timer);
        this.snapshots.delete(message.requestId);
        entry.resolve((message as ToyWorkerSnapshot).state);
      }
      return;
    }
    if (message.type !== "frame") return;
    this.pending = false;
    if (this.launch.initialStep > message.step) {
      const iterations = this.launch.initialStep - message.step;
      this.launch.initialStep = 0;
      this.pending = true;
      this.worker?.postMessage({ type: "step", iterations });
      return;
    }
    const started = performance.now();
    this.lastFrame = message as ToyWorkerFrame;
    this.step = message.step;
    this.paint(message);
    const elapsed = performance.now() - started;
    if (this.launch.quality === "auto" && elapsed > cfg.frameBudgetMs) {
      this.slowFrames++;
      if (this.slowFrames >= cfg.slowFrameCount) {
        this.effectiveFps = Math.max(5, Math.floor(this.effectiveFps * 0.72));
        this.slowFrames = 0;
        if (this.status === "running") this.setStatus(this.status, `adaptive ${this.effectiveFps}fps`);
      }
    } else this.slowFrames = Math.max(0, this.slowFrames - 1);
    this.loop();
  }
  private paint(frame: ToyWorkerFrame) {
    const renderer = this.renderer;
    if (!renderer) return;
    renderer.draw(frame);
    this.card.dataset.backend = renderer.backend;
    if (
      this.status === "running" &&
      renderer.backend === "canvas2d" &&
      !this.statusNode.textContent?.includes("Canvas")
    )
      this.setStatus(this.status, "Canvas fallback");
    this.metricsNode.textContent = `step=${frame.step}  ·  ${metricText(frame.metrics)}`;
    this.metaNode.textContent = `${frame.width}×${frame.height} · ${renderer.backend} · ${Math.round(this.effectiveFps)}fps · seed=${this.launch.seed}`;
    this.updateAudio(frame.metrics);
  }
  private canRun() {
    return this.status === "running" && this.visible && !document.hidden && !this.pending;
  }
  loop() {
    cancelAnimationFrame(this.raf);
    if (!this.canRun()) return;
    this.raf = requestAnimationFrame((now) => {
      if (now - this.lastTick < 1000 / this.effectiveFps) {
        this.loop();
        return;
      }
      this.lastTick = now;
      this.pending = true;
      this.worker?.postMessage({ type: "step", iterations: 1 });
    });
  }
  /**
   * GPU 光追的自有循环。worker 不参与，采样进度由渲染器持有。每帧提交多少个采样由
   * **上一帧的实际间隔**闭环决定：rAF 跟得上的时候锁在垂直同步上，一旦超过目标帧长
   * 就说明 GPU 排满了，减量重来。老实现把光追挂在每秒 30 次的 worker 往返上，等于
   * 把显卡按在 30 采样/秒 —— 再等多久也到不了教科书清晰度。
   */
  private gpuLoop() {
    cancelAnimationFrame(this.raf);
    if (!this.canRun()) return;
    this.raf = requestAnimationFrame((now) => {
      const renderer = this.renderer;
      if (!renderer?.gpuRaytrace) return;
      renderer.render(this.gpuSamples);
      const interval = this.lastFrameAt ? now - this.lastFrameAt : FRAME_TARGET_MS;
      this.lastFrameAt = now;
      // 到顶之后帧长不再反映 GPU 负担（一帧一个 draw 都不用排），再调闭环就只是自欺。
      if (renderer.samples < MAX_RAYTRACE_SAMPLES) {
        if (interval > FRAME_TARGET_MS * 1.2)
          this.gpuSamples = Math.max(1, Math.floor(this.gpuSamples * 0.7));
        else if (interval < FRAME_TARGET_MS * 1.05)
          this.gpuSamples = Math.min(
            MAX_SAMPLES_PER_FRAME,
            this.gpuSamples + 1 + Math.ceil(this.gpuSamples * 0.25),
          );
      }
      this.step = renderer.samples;
      this.pending = false;
      this.paintMetrics(interval);
      this.updateAudio(renderer.metrics());
      this.gpuLoop();
    });
  }
  /** 状态行的真实值。`interval` 为 null 表示这一帧不是闭环画的，帧长那一段就原样留着。 */
  private paintMetrics(interval: number | null) {
    const renderer = this.renderer;
    if (!renderer) return;
    this.step = renderer.samples;
    const selection = this.editing && this.selection >= 0 ? `  ·  sel=#${this.selection + 1}` : "";
    this.metricsNode.textContent = `step=${renderer.samples}  ·  ${metricText(renderer.metrics())}  ·  ${this.gpuSamples}/frame${selection}`;
    // 实验名与场景名在标题栏，这里只留这一帧的数字。
    if (interval !== null)
      this.metaNode.textContent = `${renderer.resolution} · webgl2 · ${interval.toFixed(1)}ms/frame · seed=${this.launch.seed}`;
  }
  redraw() {
    if (this.renderer?.gpuRaytrace) return;
    if (this.lastFrame) this.paint(this.lastFrame);
  }
  /** 上一次暂停的原因。`fallbackToCanvas` 重开之后要把同一句话摆回去，不能改口成「手动」。 */
  private pauseReason = "手动";
  pause(reason = "手动") {
    if (this.status === "running") {
      this.pauseReason = reason;
      this.setStatus("paused", reason);
      cancelAnimationFrame(this.raf);
      this.silence();
    }
  }
  resume() {
    if (this.status === "paused") {
      this.setStatus("running");
      if (this.renderer?.gpuRaytrace) {
        this.lastFrameAt = 0;
        this.gpuLoop();
      } else this.loop();
    }
  }
  reset() {
    this.step = 0;
    if (this.renderer?.gpuRaytrace) {
      this.renderer.reset();
      this.gpuSamples = 4;
      this.lastFrameAt = 0;
      this.resume();
      return;
    }
    this.worker?.postMessage({ type: "reset" });
    this.resume();
  }
  singleStep() {
    if (this.renderer?.gpuRaytrace) {
      if (this.status !== "paused") return;
      this.renderer.render(1);
      this.step = this.renderer.samples;
      this.metricsNode.textContent = `step=${this.renderer.samples}  ·  ${metricText(this.renderer.metrics())}`;
      return;
    }
    if (this.status === "paused" && !this.pending) {
      this.pending = true;
      this.worker?.postMessage({ type: "step", iterations: 1 });
    }
  }
  /**
   * GPU 路径的按键。**只有真正改变了视角的键才丢弃累积**：老实现给每个键都接了
   * `resetRayAccumulation`，于是 `[`/`]` 之外全都在白白重算 —— 这正是「除了 Q/E
   * 别的键不仅没用还会清零进度」的来源。曝光改的是显示 pass，一个采样都不丢。
   */
  private controlKey(key: string, event: { shiftKey: boolean; altKey: boolean }) {
    const renderer = this.renderer;
    if (!renderer?.view) return;
    if (event.altKey) {
      renderer.resetView();
      return;
    }
    const stride = event.shiftKey ? 3 : 1,
      pan = 0.04 * stride;
    if (key === "arrowleft" || key === "a") renderer.pan(-pan, 0);
    else if (key === "arrowright" || key === "d") renderer.pan(pan, 0);
    else if (key === "arrowup" || key === "w") renderer.pan(0, pan);
    else if (key === "arrowdown" || key === "s") renderer.pan(0, -pan);
    else if (key === "q") renderer.orbit(-0.12 * stride, 0);
    else if (key === "e") renderer.orbit(0.12 * stride, 0);
    else if (key === "z") renderer.orbit(0, -0.1 * stride);
    else if (key === "x") renderer.orbit(0, 0.1 * stride);
    else if (key === "+" || key === "=") renderer.zoom(1 / 1.15);
    else if (key === "-") renderer.zoom(1.15);
    else if (key === "[") renderer.adjustExposure(1 / 1.12);
    else if (key === "]") renderer.adjustExposure(1.12);
  }
  /** 拖拽：默认环绕，按住 Shift 平移视点。两者都真的改视角，所以都要重新累积。 */
  private dragPointer(dx: number, dy: number, shift: boolean) {
    const renderer = this.renderer;
    if (!renderer?.view) return;
    if (shift) {
      const scale = 0.0016 * renderer.view.distance;
      renderer.pan(dx * scale, -dy * scale);
    } else renderer.orbit(-dx * 0.008, dy * 0.008);
  }
  /**
   * 编辑态的开关。**必须在模式位里看得见**：同一个点击在两种模式下做完全不同的事，
   * 没有显式切换就等于让用户赌自己现在在哪一档。
   */
  toggleEdit() {
    if (!this.renderer?.gpuRaytrace) {
      this.notice("场景编辑只在 WebGL2 光追路径下可用");
      return;
    }
    if (this.editing) this.exitEdit();
    else {
      this.editing = true;
      this.card.dataset.edit = "on";
    }
    this.setMode();
    this.notice(
      this.editing
        ? "EDIT · 点击放置球 · 拖动光源 · Backspace 删除 · U 撤销"
        : "INTERACT · 拖动环绕 · Q/E 旋转 · 滚轮缩放",
    );
    this.paintMetrics(null);
  }
  private exitEdit() {
    if (!this.editing) return;
    this.editing = false;
    this.selection = -1;
    this.lightDrag = null;
    this.pendingPlace = null;
    delete this.card.dataset.edit;
    this.setMode();
  }
  /** 屏幕归一化坐标（左上原点）到世界射线：与着色器共用同一份取景几何。 */
  private pickRay(u: number, v: number): ToyRay | null {
    const renderer = this.renderer,
      scene = renderer?.scene,
      view = renderer?.view;
    if (!renderer?.gpuRaytrace || !scene || !view) return null;
    const aspect = this.canvas.width / Math.max(1, this.canvas.height);
    return cameraRay(orbitCamera(scene, view), (2 * u - 1) * aspect, 1 - 2 * v);
  }
  private appended(): ToyValue[] {
    const balls = this.launch.parameters.ball;
    return Array.isArray(balls) ? [...balls] : [];
  }
  private setBalls(balls: ToyValue[]) {
    if (balls.length) this.launch.parameters.ball = balls;
    else delete this.launch.parameters.ball;
  }
  private pushEdit() {
    const snapshot: Record<string, ToyParameterValue> = {};
    for (const [key, value] of Object.entries(this.launch.parameters))
      snapshot[key] = Array.isArray(value) ? [...value] : value;
    this.editHistory.push(snapshot);
    if (this.editHistory.length > EDIT_HISTORY_LIMIT) this.editHistory.shift();
  }
  /**
   * 编辑落地：重建场景、让画面跟上。暂停时也补画一帧 —— 否则改完看不到结果，
   * 用户会以为点击没生效。
   */
  private commitEdit() {
    const renderer = this.renderer;
    if (!renderer?.gpuRaytrace) return;
    renderer.reload();
    if (this.status !== "running") renderer.render(1);
    this.paintMetrics(null);
  }
  /**
   * 编辑手势的第一拍。命中光源就抓住它（拖动即移动）；否则先记下按下的位置 ——
   * 松手时指针没怎么动才算一次点击，动了就落回原来的环绕逻辑。于是「拖着看」与
   * 「点着改」共用一个按键，不需要第二个鼠标键。
   */
  private beginEditGesture(u: number, v: number) {
    const renderer = this.renderer,
      scene = renderer?.scene,
      view = renderer?.view;
    if (!renderer?.gpuRaytrace || !scene || !view) return;
    const ray = this.pickRay(u, v);
    if (!ray) return;
    const hit = intersect(scene, ray);
    if (!hit?.emissive) {
      this.pendingPlace = { x: u, y: v };
      return;
    }
    const anchor = rayPoint(ray, hit.t),
      light = scene.light.position;
    this.pushEdit();
    // 参考平面正对相机：光源在屏幕上永远跟着指针走，不会因为斜切而漂移。
    this.lightDrag = {
      normal: orbitCamera(scene, view).forward,
      anchor,
      offset: [light[0] - anchor[0], light[1] - anchor[1], light[2] - anchor[2]],
    };
    this.notice("拖动光源 · 松手生效");
  }
  private dragLight(u: number, v: number) {
    const grab = this.lightDrag,
      ray = this.pickRay(u, v);
    if (!grab || !ray) return;
    const direction = ray.direction,
      normal = grab.normal;
    const denominator = normal[0] * direction[0] + normal[1] * direction[1] + normal[2] * direction[2];
    if (Math.abs(denominator) < 1e-6) return;
    const numerator =
      normal[0] * (grab.anchor[0] - ray.origin[0]) +
      normal[1] * (grab.anchor[1] - ray.origin[1]) +
      normal[2] * (grab.anchor[2] - ray.origin[2]);
    const t = numerator / denominator;
    if (!(t > 1e-4)) return;
    const position = rayPoint(ray, t);
    this.launch.parameters["light-x"] = round4(position[0] + grab.offset[0]);
    this.launch.parameters["light-y"] = round4(position[1] + grab.offset[1]);
    this.launch.parameters["light-z"] = round4(position[2] + grab.offset[2]);
    this.renderer?.reload();
    this.paintMetrics(null);
  }
  private endEditGesture() {
    if (this.lightDrag) {
      this.lightDrag = null;
      this.notice("光源已移动 · U 撤销");
      return;
    }
    const pending = this.pendingPlace;
    this.pendingPlace = null;
    if (pending) this.editClick(pending.x, pending.y);
  }
  private editClick(u: number, v: number) {
    const renderer = this.renderer,
      scene = renderer?.scene;
    if (!renderer?.gpuRaytrace || !scene) return;
    const ray = this.pickRay(u, v);
    if (!ray) return;
    const hit = intersect(scene, ray);
    if (!hit || hit.emissive) {
      this.selection = -1;
      this.paintMetrics(null);
      return;
    }
    const presetCount = scene.spheres.length - this.appended().length;
    // 预设物体是场景的地基：点它只是提示，不能删也不能改，删了预设就没有意义了。
    if (hit.index >= 0 && hit.index < presetCount) {
      this.notice(`预设物体 #${hit.index + 1} 不可编辑`);
      this.selection = -1;
      this.paintMetrics(null);
      return;
    }
    if (hit.index >= presetCount) {
      this.selection = hit.index;
      this.notice(`选中球 #${hit.index - presetCount + 1} · Backspace 删除`);
      this.paintMetrics(null);
      return;
    }
    this.placeBall(ray, hit.t, hit.normal);
  }
  /**
   * 在命中点沿表面外法线放一个球，正好贴住表面。平面的法线指向房间内部，
   * 所以要先按视线方向翻到朝向相机的那一侧，否则球会陷进地板里。
   */
  private placeBall(ray: ToyRay, t: number, normal: ToyVec3) {
    const scene = this.renderer?.scene;
    if (!scene || scene.spheres.length >= MAX_SCENE_SPHERES) {
      this.notice(`场景已满（上限 ${MAX_SCENE_SPHERES} 个球）`);
      return;
    }
    const facing =
      ray.direction[0] * normal[0] + ray.direction[1] * normal[1] + ray.direction[2] * normal[2] > 0 ? -1 : 1;
    const point = rayPoint(ray, t);
    const center: ToyVec3 = [
      point[0] + normal[0] * PLACE_RADIUS * facing,
      point[1] + normal[1] * PLACE_RADIUS * facing,
      point[2] + normal[2] * PLACE_RADIUS * facing,
    ];
    const balls = this.appended();
    const spec = formatBallSpec({
      center: [round4(center[0]), round4(center[1]), round4(center[2])],
      radius: PLACE_RADIUS,
      material: diffuse(PLACE_COLORS[balls.length % PLACE_COLORS.length]),
    });
    this.pushEdit();
    this.setBalls([...balls, spec]);
    this.selection = -1;
    this.commitEdit();
    this.notice(`已放置球 #${balls.length + 1} · Backspace 删除 · U 撤销`);
  }
  deleteBall() {
    const balls = this.appended();
    if (!balls.length) {
      this.notice("场景里没有可删除的物体");
      return;
    }
    const scene = this.renderer?.scene;
    const presetCount = scene ? scene.spheres.length - balls.length : 0;
    const index =
      this.selection >= presetCount && this.selection < presetCount + balls.length
        ? this.selection - presetCount
        : balls.length - 1;
    this.pushEdit();
    const remaining = balls.filter((_, position) => position !== index);
    this.setBalls(remaining);
    this.selection = -1;
    this.commitEdit();
    this.notice(`已删除球 #${index + 1} · 剩 ${remaining.length} 个 · U 撤销`);
  }
  undoEdit() {
    const previous = this.editHistory.pop();
    if (!previous) {
      this.notice("没有可撤销的编辑");
      return;
    }
    this.launch.parameters = previous;
    this.selection = -1;
    this.commitEdit();
    this.notice(`已撤销 · 还可撤销 ${this.editHistory.length} 步`);
  }
  /** 视口持有键盘。 */
  focus() {
    this.card.focus({ preventScroll: false });
  }
  /** 退一层回到视口：`-- PANEL --` / `-- COMMAND --` 都收在这一条上。 */
  returnToView() {
    this.helpPanel.hidden = true;
    this.card.focus({ preventScroll: false });
  }
  /** 进应用自己的命令行。焦点交给底行的输入框，**不是** shell 的提示符。 */
  enterCommand() {
    this.commandNode.focus({ preventScroll: true });
  }
  /**
   * 真正离开应用：停掉实验、摘掉卡片，并往 shell 输出里落一行回执 —— 与 `info-md: <文件>`、
   * `scene: <路径>` 对齐。卡片消失之后输出区是唯一还在说话的地方，没有这一行就只剩
   * 「画面没了」这一个信号。
   */
  exitApp(reason = "command") {
    const label = `${this.launch.id}${this.sceneLabel() ? ` · ${this.sceneLabel()}` : ""}`;
    this.stop(reason);
    this.callbacks.line(`simula ${label}: 已退出`, "term-line term-dim");
    this.callbacks.scrollToEnd();
    this.callbacks.input.focus({ preventScroll: true });
  }
  notice(message: string) {
    clearTimeout(this.noticeTimer);
    this.noteNode.textContent = message;
    this.noticeTimer = window.setTimeout(() => {
      this.noteNode.textContent = "";
    }, NOTICE_MS);
  }
  /**
   * 快照是 worker 的仿真状态（`simula save` 把它编码成可下载的状态文件）。
   * GPU 光追没有这一层 —— 见下面的说明。
   */
  async snapshot(): Promise<unknown> {
    const renderer = this.renderer;
    /* GPU 光追没有可序列化的仿真状态 —— 它的「状态」就是场景本身，而场景另有载体
       （工作区里的 JSON）。给它编一个 `{gpu:true}` 出来，只会让 `simula load` 拿到
       一份永远解不开的文件；不如在这里说清楚该用哪条命令。 */
    if (renderer?.gpuRaytrace)
      throw new Error("webgl2 光追没有可保存的仿真状态；场景请用 simula scene save <NAME> 存成文件");
    if (!this.worker) throw new Error("experiment is not running");
    const id = ++this.snapshotId;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.snapshots.delete(id);
        reject(new Error("snapshot timed out"));
      }, cfg.workerTimeoutMs);
      this.snapshots.set(id, { resolve, reject, timer });
      this.worker!.postMessage({ type: "snapshot", requestId: id });
    });
  }
  enableAudio() {
    if (this.audio) return;
    this.audio = new AudioContext();
    this.oscillator = this.audio.createOscillator();
    this.gain = this.audio.createGain();
    this.gain.gain.value = 0.018;
    this.oscillator.type = "sine";
    this.oscillator.connect(this.gain).connect(this.audio.destination);
    this.oscillator.start();
  }
  disableAudio() {
    this.oscillator?.stop();
    this.audio?.close();
    this.audio = null;
    this.oscillator = null;
    this.gain = null;
  }
  private updateAudio(metrics: Record<string, number | string>) {
    if (!this.audio || this.status !== "running") return;
    const value =
      Object.values(metrics).find(
        (item): item is number => typeof item === "number" && Number.isFinite(item),
      ) ?? 0;
    this.oscillator?.frequency.setTargetAtTime(
      110 + (Math.abs(value * 37) % 550),
      this.audio.currentTime,
      0.08,
    );
    this.gain?.gain.setTargetAtTime(0.018, this.audio.currentTime, 0.03);
  }
  private silence() {
    if (this.audio && this.gain) this.gain.gain.setTargetAtTime(0, this.audio.currentTime, 0.02);
  }
  visibility(hidden: boolean) {
    if (hidden && this.status === "running") {
      this.autoPaused = true;
      this.pause("自动 · 页面不可见");
    } else if (!hidden && this.autoPaused) {
      this.autoPaused = false;
      this.resume();
    }
  }
  private release(error: Error) {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.noticeTimer);
    this.cancelStartup?.(error);
    this.worker?.terminate();
    this.worker = null;
    this.renderer?.destroy();
    this.renderer = null;
    this.disableAudio();
    for (const entry of this.snapshots.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.snapshots.clear();
  }
  stop(reason = "stopped") {
    if (this.status === "stopped") return;
    this.release(new Error("experiment stopped"));
    this.setStatus("stopped", reason);
    this.card.tabIndex = -1;
    this.card.remove();
  }
  fail(message: string) {
    if (this.status === "stopped" || this.status === "error") return;
    this.release(new Error(message));
    this.setStatus("error", message);
    /* 出错的出口不是「把焦点交回外壳」：接管之后外壳根本不接键，卡片也还在屏幕上。
       把它推进命令行并聚焦，用户在那里敲 `q` 或按 Ctrl+C 收场 —— 错误路径与正常路径
       因此收敛成同一条。 */
    this.enterCommand();
  }
  /**
   * 卡内的按键。**编辑态的键只在编辑态存在**：`Backspace`/`U` 在观察时是自由键，
   * 不能让它们悄悄改场景；反之切进编辑态也不能丢掉相机键 —— 摆场景要一边挪视角一边放。
   */
  handleKey(event: KeyboardEvent): boolean {
    if (!this.focused) return false;
    const key = event.key.toLowerCase();
    /* Esc 一次只退一层：帮助是盖在视口上的浮层，先关它；再按才轮到模式本身。
       一步退回命令模式会让「编辑 → 看 → 命令」三级跳在一个键里发生，用户跟不上。 */
    if (event.key === "Escape") {
      if (!this.helpPanel.hidden) {
        this.toggleHelp();
        return true;
      }
      if (this.editing) this.exitEdit();
      else this.enterCommand();
      return true;
    }
    if (event.ctrlKey && key === "z") {
      if (this.editing) {
        this.undoEdit();
        return true;
      }
      this.pause();
      this.enterCommand();
      return true;
    }
    if (event.ctrlKey && key === "c") {
      this.exitApp("SIGINT");
      return true;
    }
    if (this.editing) {
      if (event.key === "Backspace" || event.key === "Delete") {
        this.deleteBall();
        return true;
      }
      if (key === "u") {
        this.undoEdit();
        return true;
      }
    }
    if (key === "i") {
      this.toggleEdit();
      return true;
    }
    if (event.key === " ") {
      this.status === "running" ? this.pause() : this.resume();
      return true;
    }
    if (event.key === ".") {
      this.singleStep();
      return true;
    }
    if (key === "r") {
      this.reset();
      return true;
    }
    if (key === "h" || key === "?") {
      this.toggleHelp();
      return true;
    }
    if (
      [
        "arrowup",
        "arrowdown",
        "arrowleft",
        "arrowright",
        "w",
        "a",
        "s",
        "d",
        "q",
        "e",
        "z",
        "x",
        "c",
        "+",
        "=",
        "-",
        "[",
        "]",
      ].includes(key)
    ) {
      if (this.worker)
        this.worker.postMessage({ type: "control", key, shift: event.shiftKey, alt: event.altKey });
      else this.controlKey(key, event);
      return true;
    }
    return false;
  }
}

export function createTerminalToyManager(callbacks: Callbacks) {
  let active: ToyJob | WargamesJob | null = null;
  /** 场景编辑器的当前文件；空串表示没在编辑。外壳据此判断「屏幕被谁占着」。 */
  let sceneEditing = "";
  const update = () => {
    const mounted = Boolean(active && active.status !== "stopped");
    callbacks.terminal.classList.toggle("terminal-toy-active", mounted);
    callbacks.chrome();
  };
  const live = () => (active && active.status !== "stopped" ? active : null);
  const ensure = () => {
    const job = live();
    if (!job) throw new Error("no active experiment");
    return job;
  };
  const editor = createSceneEditor({
    terminal: callbacks.terminal,
    onExit: (name, saved) => {
      sceneEditing = "";
      callbacks.line(
        `scene: ${scenePath(name)}${saved ? "" : " · 未保存的改动已丢弃"}`,
        "term-line term-dim",
      );
      callbacks.chrome();
      callbacks.scrollToEnd();
      callbacks.input.focus({ preventScroll: true });
    },
  });
  /**
   * `--scene NAME` → 已校验的自定义预设。工作区是浏览器本地的，只有这一层读得到文件，
   * 于是 `buildScene` 保持纯函数（GPU 与 CPU 参考实现都调它，它不能自己去碰存储）。
   * 读不到、名字不合法、文件写坏了 —— 三种都在这里变成操作者看得懂的一句话。
   */
  const resolveScene = (
    launch: ToyLaunch,
  ): { preset: ToyScenePreset | null; warnings: SceneDiagnostic[]; label: string } => {
    const raw = launch.parameters.scene;
    if (raw === undefined) return { preset: null, warnings: [], label: "" };
    const name = sceneName(String(raw));
    if (!name) throw new Error(`--scene '${String(raw)}' 不是合法的场景名（字母数字开头，可含 - 与 _）`);
    const label = scenePath(name),
      text = sceneStore.read(name);
    if (text === null) throw new Error(`--scene: 工作区里没有 ${label}；simula scene list 看看有哪些`);
    const result = parseToySceneFile(text);
    // `preset` 只在没有 error 时非空 —— 报第一条错就够定位了，编辑器里能看到全部。
    if (!result.preset) {
      const first = result.diagnostics.find((item) => item.level === "error");
      throw new Error(
        `--scene ${name}: ${label} 跑不起来 · ${first ? `${first.path ? `${first.path} ` : ""}${first.message}` : "无法解析"}`,
      );
    }
    return {
      preset: result.preset,
      warnings: result.diagnostics.filter((item) => item.level === "warning"),
      label,
    };
  };
  /**
   * 卡内底行提交。分词与外壳同一条（引号、转义、长度上限都一致），执行走同一个 `command()`，
   * 报错也只落在同一个出口。接管之后 shell 的输出区是隐藏的，所以错误必须说给应用自己听 ——
   * `report` 会落到标题栏的瞬态提示上。
   */
  const runFromCard = (value: string) => {
    let args: string[];
    try {
      args = tokenizeCommand(value);
    } catch (error) {
      report(error instanceof Error ? error.message : String(error));
      return;
    }
    void command(args).catch((error) => {
      report(`simula: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  const launch = async (value: ToyLaunch, restored?: unknown) => {
    // 先解析再停手：场景文件有问题时不该顺带把正在跑的实验杀掉。
    const scene = resolveScene(value);
    const workerSource = value.id === "wargames" ? await callbacks.wargamesSource?.() : undefined;
    if (value.id === "wargames" && !workerSource) throw Error("Wargames worker 资源不可用");
    active?.stop("replaced");
    const job =
      value.id === "wargames"
        ? new WargamesJob(value, callbacks, update, runFromCard, workerSource!)
        : new ToyJob(value, callbacks, update, runFromCard, scene.preset, scene.warnings);
    active = job;
    callbacks.terminal.append(job.card);
    update();
    try {
      await job.start(restored);
      if (job !== live()) return job;
      job.visibility(document.hidden);
      job.focus();
    } catch (error) {
      if (job !== live()) return job;
      job.fail(error instanceof Error ? error.message : String(error));
      throw error;
    }
    if (scene.preset)
      job.notice(
        `场景 ${scene.label}${scene.warnings.length ? ` · ${scene.warnings.length} 个警告（simula scene edit 查看）` : ""}`,
      );
    return job;
  };
  const readFile = async () => {
    let file: File;
    if ("showOpenFilePicker" in window) {
      const [handle] = await (window as any).showOpenFilePicker({
        types: [
          {
            description: "AIRI simulation state",
            accept: { "application/json": [".airisim.json", ".airitoy.json"] },
          },
        ],
        multiple: false,
      });
      file = await handle.getFile();
    } else
      file = await new Promise<File>((resolve, reject) => {
        const picker = document.createElement("input");
        picker.type = "file";
        picker.accept = ".json,.airisim.json,.airitoy.json,application/json";
        picker.addEventListener(
          "change",
          () => (picker.files?.[0] ? resolve(picker.files[0]) : reject(new Error("no state file selected"))),
          { once: true },
        );
        picker.click();
      });
    if (file.size > cfg.maxStateBytes)
      throw new Error(`state file exceeds ${Math.round(cfg.maxStateBytes / 1048576)} MiB`);
    return file.text();
  };
  /** help/list 的输出：有实验在跑就落进它的帮助面板，否则落到终端 —— 与真终端程序一致。 */
  const emit = (lines: ToyHelpLine[]) => {
    const job = live();
    if (job) {
      job.showHelp(lines.map((line) => line.text).join("\n"));
      return;
    }
    for (const line of lines) callbacks.line(line.text, line.className ?? "term-line");
  };
  const report = (message: string) => {
    const job = live();
    if (job) job.notice(message);
    else callbacks.line(message, "term-line term-dim");
  };
  const usageError = (name: SimulaCommandName) =>
    new Error(`usage: simula ${SIMULA_COMMAND_BY_NAME[name].usage}`);

  /** 场景清单：事实只有存储那一份，`ls scenes -l` 与它读的是同一个 `sceneStore`。 */
  const sceneListLines = (): ToyHelpLine[] => {
    const scenes = sceneStore.list();
    const lines: ToyHelpLine[] = [
      { text: `场景文件 · ${SCENE_DIRECTORY}`, className: "term-line term-section" },
    ];
    if (!scenes.length)
      lines.push({
        text: "  （空）· simula scene new <NAME> 从内置预设新建一份",
        className: "term-line term-dim",
      });
    for (const scene of scenes)
      lines.push({
        text: `  ${`${scene.name}.json`.padEnd(24)} ${String(new TextEncoder().encode(scene.text).length).padStart(6)} bytes`,
        className: "term-line",
      });
    lines.push({ text: "", className: "term-line" });
    lines.push({
      text: "simula scene new <NAME> [BASE] · save <NAME> · edit <NAME> · simula raytrace --scene <NAME>",
      className: "term-line term-dim",
    });
    return lines;
  };
  const sceneHandler = (args: string[]): void => {
    const action = (args[0] ?? "list").toLowerCase();
    if (action === "list") {
      emit(sceneListLines());
      return;
    }
    const name = args[1] ? sceneName(args[1]) : null;
    if (!name) throw usageError("scene");
    if (action === "new") {
      if (sceneStore.read(name) !== null)
        throw new Error(`${scenePath(name)} 已存在；simula scene edit ${name} 改它，或换个名字`);
      const asked = args[2];
      const base = asked ? resolveToyPreset("raytrace", asked) : null;
      if (asked && !base)
        throw new Error(
          `unknown scene base '${asked}'; try ${suggestedChoices(asked, RAYTRACE_PRESET_NAMES).join(", ")}`,
        );
      const source = RAYTRACE_PRESET_BY_NAME[base ?? RAYTRACE_PRESETS[0].name];
      // 从内置预设拷一份**完整**的原文出来：文件是自包含的，之后改内置预设不会反过来改用户的场景。
      sceneStore.write(
        name,
        serializeScenePreset({ ...source, name, summary: `从内置场景 ${source.name} 复制的场景` }),
      );
      report(`NEW · ${scenePath(name)} · simula scene edit ${name}`);
      return;
    }
    if (action === "save") {
      const job = ensure();
      // 点着摆出来的场景（放下的球、拖过的光源）就在 launch 参数里，`buildScene` 把它合并成一份完整场景。
      if (job.launch.id !== "raytrace")
        throw new Error(`${job.launch.id} 不使用场景文件；场景文件仅适用于 raytrace`);
      const built = buildScene(job.launch, job.custom);
      sceneStore.write(name, serializeScenePreset({ ...built, name, summary: "从当前会话保存的场景" }));
      report(`SAVED · ${scenePath(name)} · ${built.spheres.length} 球 · simula raytrace --scene ${name}`);
      return;
    }
    if (action === "edit") {
      if (sceneStore.read(name) === null)
        throw new Error(`${scenePath(name)} 不存在；先 simula scene new ${name}`);
      // 编辑器和实验卡片抢同一块屏幕，先把实验停掉 —— 否则两张画面会叠在一起。
      active?.stop("scene editor");
      sceneEditing = name;
      editor.open(name);
      callbacks.chrome();
      return;
    }
    throw new Error(`unknown scene action '${action}'; try ${SCENE_ACTIONS.join(", ")}`);
  };

  const handlers: Record<SimulaCommandName, (args: string[]) => Promise<void> | void> = {
    list: () => emit(simulaListLines()),
    help: (args) => emit(simulaHelpLines((args[0] ?? "").toLowerCase() || undefined)),
    status: () => {
      const job = live();
      report(
        job
          ? `${job.activity} · step=${job.step} · quality=${job.launch.quality} · edit=${job.editing ? "on" : "off"} · audio=${job.audio ? "on" : "off"} · ${job.renderBackend()}`
          : "simula: no active experiment",
      );
    },
    focus: () => {
      ensure().focus();
    },
    pause: () => {
      ensure().pause();
    },
    resume: () => {
      ensure().resume();
    },
    reset: () => {
      ensure().reset();
    },
    stop: () => {
      ensure().exitApp("command");
    },
    audio: (args) => {
      const mode = (args[0] ?? "").toLowerCase();
      if (mode !== "on" && mode !== "off") throw usageError("audio");
      const job = ensure();
      if (mode === "on") job.enableAudio();
      else job.disableAudio();
      job.notice(`${job.status.toUpperCase()} · audio=${mode}`);
    },
    edit: (args) => {
      const mode = (args[0] ?? "").toLowerCase();
      if (mode !== "on" && mode !== "off") throw usageError("edit");
      const job = ensure();
      if (!job.canEdit) throw new Error("scene editing needs the WebGL2 path tracer");
      if (Boolean(job.editing) !== (mode === "on")) job.toggleEdit();
      else report(`${job.status.toUpperCase()} · edit=${mode}`);
    },
    scene: sceneHandler,
    snapshot: async () => {
      if (ensure().launch.id === "wargames") throw new Error("WOPR DOES NOT USE SAVE FILES");
      const job = ensure(),
        command = replayCommand(job.launch, job.step);
      const copied = await copyText(command);
      job.notice(`${copied ? "COPIED" : "SNAPSHOT"} · ${command}`);
    },
    save: async (args) => {
      const job = ensure(),
        state = await job.snapshot(),
        source = await encodeToyState(job.launch, job.step, state, callbacks.runtimeVersion),
        bytes = new Blob([source]).size;
      if (bytes > cfg.maxStateBytes)
        throw new Error(`encoded state exceeds ${Math.round(cfg.maxStateBytes / 1048576)} MiB`);
      const name = (args[0] || `${job.launch.id}-${job.launch.seed}.airisim.json`).replace(
        /[^a-z0-9._-]/giu,
        "-",
      );
      const url = URL.createObjectURL(new Blob([source], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), PUBLIC_CONFIG.terminal.revokeUrlMs);
      job.notice(`SAVED · ${name} · ${bytes} bytes`);
    },
    load: async () => {
      const previous = live(),
        wasRunning = previous?.status === "running";
      previous?.pause();
      try {
        const source = await readFile(),
          decoded = await decodeToyState(source, cfg.maxStateBytes);
        if (decoded.launch.id === "wargames") throw new Error("WOPR DOES NOT USE SAVE FILES");
        const job = await launch(decoded.launch, decoded.workerState);
        job.notice(`RESTORED · step=${decoded.document.step}`);
      } catch (error) {
        if (wasRunning && previous === live() && previous.status === "paused") previous.resume();
        throw error;
      }
    },
  };
  const command = async (args: string[]) => {
    const game = live();
    if (game instanceof WargamesJob && args[0]?.startsWith(":")) args = [args[0].slice(1), ...args.slice(1)];
    if (game instanceof WargamesJob && (await game.command(args))) return;
    /* `-h`/`--help` 与外壳同一条判据：出现在哪儿都算。前面带着动词就出那一项的帮助，
       不带就出总览 —— `simula raytrace -h` 与 `simula help raytrace` 是同一份。 */
    const helpAt = args.findIndex((arg) => arg === "-h" || arg === "--help");
    if (helpAt >= 0) {
      const topic = args.slice(0, helpAt).find((arg) => !arg.startsWith("-"));
      emit(simulaHelpLines(topic?.toLowerCase() || undefined));
      return;
    }
    const verb = resolveSimulaVerb((args[0] ?? "list").toLowerCase());
    if (verb?.kind === "command") {
      await handlers[verb.name](args.slice(1));
      return;
    }
    // 剩下的都按实验启动处理；不认得的名字由 parseToyLaunch 报错并给候选。
    await launch(
      parseToyLaunch([...args], String(Date.now()), { quality: cfg.defaultQuality as ToyQuality }),
    );
  };
  /**
   * 卡内的按键只交给**活着的**实验：`simula stop` 之后卡片虽然没了，`active` 还留着，
   * 老写法会把键继续喂给一个已经停掉的 job（它会照单全收）—— 场景编辑器的文本框正
   * 张着嘴等输入，这一条就是两边不打架的前提。
   */
  const key = (event: KeyboardEvent) => {
    const job = live();
    if (!job) return false;
    if (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "g") {
      event.preventDefault();
      job.focused ? job.enterCommand() : job.returnToView();
      return true;
    }
    if (job.handleKey(event)) {
      event.preventDefault();
      return true;
    }
    return false;
  };
  const destroy = () => {
    active?.stop("destroyed");
    active = null;
    update();
  };
  // 模拟器挂载点属于本模块：外壳只问“这个节点是不是正在运行的实验”，
  // 不关心卡片类名或 data-status 取值。
  const ownsElement = (node: Element | null | undefined) => {
    const job = live();
    return Boolean(node && job && job.card.contains(node));
  };
  const retireNode = (node: Element | null | undefined) => {
    if (ownsElement(node)) destroy();
  };
  document.addEventListener("visibilitychange", () => active?.visibility(document.hidden));
  // A cached page keeps its command session. Pause it before freezing and
  // let visibility() resume only work that was running before navigation.
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) active?.visibility(true);
    else destroy();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) active?.visibility(document.hidden);
  });
  return {
    command,
    key,
    destroy,
    retireNode,
    ownsElement,
    refresh: () => active?.redraw(),
    notify: (message: string) => active?.notice(message),
    get activity() {
      return editor.isActive() ? `scene:${sceneEditing}` : live() ? active!.activity : "shell";
    },
    isEditingSceneFile: () => editor.isActive(),
    hasActive: () => Boolean(live()),
  };
}
