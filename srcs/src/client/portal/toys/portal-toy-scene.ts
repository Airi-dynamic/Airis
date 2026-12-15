import type { ToyLaunch, ToyParameterSpec } from "./portal-toy-registry";

export type ToyVec3 = readonly [number, number, number];
export type ToyMaterialKind = "diffuse" | "metal" | "glass";

export const MATERIAL_KINDS: readonly ToyMaterialKind[] = ["diffuse", "metal", "glass"];

export type ToyMaterial = {
  kind: ToyMaterialKind;
  color: ToyVec3;
  /** GGX 粗糙度；diffuse 与 glass 忽略。 */
  roughness: number;
  /** 介电折射率；色散场景按通道偏移。 */
  ior: number;
  dispersion: number;
};
export type ToySphere = { center: ToyVec3; radius: number; material: ToyMaterial };
export type ToyPlane = { normal: ToyVec3; offset: number; material: ToyMaterial };
export type ToySky = { zenith: ToyVec3; horizon: ToyVec3; ground: ToyVec3 };
export type ToyLight = { position: ToyVec3; radius: number; color: ToyVec3; intensity: number };
export type ToyScene = {
  spheres: readonly ToySphere[];
  planes: readonly ToyPlane[];
  sky: ToySky;
  light: ToyLight;
  /** 环绕相机注视点与半径。 */
  target: ToyVec3;
  distance: number;
};

/**
 * 材质与几何都按 sRGB 十六进制书写、在构建期转成线性光：着色器末端统一做
 * ACES + gamma，中间保持线性，颜色才不会被压暗两次或提亮两次。
 */
function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}
function linearToSrgb(value: number): number {
  const clamped = Math.min(1, Math.max(0, value));
  return clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055;
}
function fromHex(value: string): ToyVec3 {
  const hex = /^#?([0-9a-f]{6})$/iu.exec(value.trim());
  if (!hex) throw new Error(`expected a #rrggbb color, got '${value}'`);
  const n = Number.parseInt(hex[1], 16);
  return [srgbToLinear((n >> 16) / 255), srgbToLinear(((n >> 8) & 255) / 255), srgbToLinear((n & 255) / 255)];
}

const material = (kind: ToyMaterialKind, color: ToyVec3): ToyMaterial => ({
  kind,
  color,
  roughness: 0.05,
  ior: 1.5,
  dispersion: 0,
});
export const diffuse = (color: ToyVec3): ToyMaterial => material("diffuse", color);
export const metal = (color: ToyVec3, roughness = 0.05): ToyMaterial => ({
  ...material("metal", color),
  roughness,
});
export const glass = (color: ToyVec3, ior = 1.5, dispersion = 0): ToyMaterial => ({
  ...material("glass", color),
  ior,
  dispersion,
});

const grey = (level: number): ToyVec3 => [srgbToLinear(level), srgbToLinear(level), srgbToLinear(level)];
/**
 * 平面约定：`dot(normal, x) = offset`，**法线指向房间内侧**。照这个约定，offset 就是
 * 法线轴上那个面的坐标：`normal=[0,1,0], offset=-0.56` 是 y=-0.56 的地板，
 * `normal=[0,0,1], offset=-1.02` 是 z=-1.02 的后墙（房间在 z>-1.02 一侧）。
 * 五个面围出一个前侧开口的盒子，相机站在开口外看进去。
 */
const ROOM: readonly ToyPlane[] = [
  { normal: [0, 1, 0], offset: -0.56, material: diffuse(grey(0.72)) },
  { normal: [0, -1, 0], offset: -0.74, material: diffuse(grey(0.76)) },
  { normal: [1, 0, 0], offset: -0.82, material: diffuse(fromHex("#b81f18")) },
  { normal: [-1, 0, 0], offset: -0.82, material: diffuse(fromHex("#1f9438")) },
  { normal: [0, 0, 1], offset: -1.02, material: diffuse(grey(0.76)) },
];
/**
 * 房间类场景的“天空”其实是环境光底：留一点冷灰而不是纯黑，镜面球才映得出东西、
 * 背光面也不会塌成死黑。数值远低于主光，只负责托底，不参与造型。
 */
const DARK_SKY: ToySky = {
  zenith: [0.035, 0.045, 0.07],
  horizon: [0.05, 0.06, 0.085],
  ground: [0.02, 0.022, 0.03],
};

export type ToyScenePreset = {
  name: string;
  summary: string;
  spheres: readonly ToySphere[];
  planes: readonly ToyPlane[];
  sky: ToySky;
  light: ToyLight;
  target: ToyVec3;
  distance: number;
};

/**
 * 场景表：一处声明，注册表的 preset 列表、帮助文本、补全候选、GPU uniform 与 CPU
 * 参考实现全部由它派生。加一个场景 = 加一行。
 *
 * 取景规则（房间类场景共用一个位姿）：相机放在 z=1.55 处朝 -z 看，即目标点
 * `[0, 0.04, -0.30]` 加 1.85 的轨道半径。房间高 1.30，在该距离上占画面高度约
 * 三分之二 —— 再近物体就顶到画框，再远房间就缩成一条缝。灯一律吊在顶棚
 * （y=0.74）下方，留出球半径的余量，否则会被顶棚切掉半个。
 */
export const RAYTRACE_PRESETS: readonly ToyScenePreset[] = [
  {
    name: "cornell",
    summary: "经典 Cornell 房间：一红一绿侧墙与单个顶灯",
    spheres: [
      { center: [-0.34, -0.26, -0.55], radius: 0.3, material: diffuse(grey(0.88)) },
      { center: [0.4, -0.31, -0.22], radius: 0.25, material: metal(fromHex("#d1ae52"), 0.22) },
    ],
    planes: ROOM,
    sky: DARK_SKY,
    light: { position: [0, 0.6, -0.72], radius: 0.11, color: fromHex("#fff3d0"), intensity: 38 },
    target: [0, 0.04, -0.3],
    distance: 1.85,
  },
  {
    name: "softbox",
    summary: "大面积柔光箱：软阴影与更平滑的间接光",
    spheres: [
      { center: [-0.34, -0.26, -0.5], radius: 0.3, material: diffuse(fromHex("#d8d8d2")) },
      { center: [0.38, -0.3, -0.25], radius: 0.26, material: metal(grey(0.92), 0.03) },
      { center: [0.02, -0.39, -0.62], radius: 0.17, material: glass(grey(0.96), 1.52) },
    ],
    planes: ROOM,
    sky: DARK_SKY,
    light: { position: [0, 0.5, -0.68], radius: 0.22, color: fromHex("#fff4dd"), intensity: 8 },
    target: [0, 0.04, -0.3],
    distance: 1.85,
  },
  {
    name: "dusk",
    summary: "黄昏户外：天空梯度作环境光，低角度暖色主光",
    spheres: [
      { center: [-0.34, -0.31, -0.3], radius: 0.24, material: metal(fromHex("#c9ccd6"), 0.02) },
      { center: [0.1, -0.32, -0.05], radius: 0.23, material: glass(grey(0.97), 1.5) },
      { center: [0.48, -0.35, 0.3], radius: 0.2, material: diffuse(fromHex("#9c4a2e")) },
      { center: [-0.68, -0.38, 0.05], radius: 0.17, material: metal(fromHex("#e0b25c"), 0.18) },
    ],
    planes: [{ normal: [0, 1, 0], offset: -0.55, material: diffuse(fromHex("#6c6152")) }],
    sky: { zenith: [0.06, 0.12, 0.3], horizon: [0.62, 0.34, 0.16], ground: [0.1, 0.08, 0.07] },
    light: { position: [-1.5, 0.72, -1.1], radius: 0.34, color: fromHex("#ffd9a0"), intensity: 12 },
    target: [0, -0.25, -0.15],
    distance: 2.2,
  },
  {
    name: "prism",
    summary: "三棱镜色散：白光按波长分通道折射出光谱",
    spheres: [
      { center: [-0.32, -0.27, -0.4], radius: 0.28, material: glass(grey(0.99), 1.62, 0.16) },
      { center: [0.44, -0.37, -0.1], radius: 0.18, material: metal(grey(0.94), 0.02) },
      { center: [-0.62, -0.4, 0.1], radius: 0.15, material: diffuse(fromHex("#b8452e")) },
    ],
    planes: [
      { normal: [0, 1, 0], offset: -0.55, material: diffuse(fromHex("#6e747c")) },
      { normal: [0, 0, 1], offset: -0.95, material: diffuse(fromHex("#7c828a")) },
      { normal: [1, 0, 0], offset: -0.9, material: diffuse(fromHex("#5c626a")) },
      { normal: [-1, 0, 0], offset: -0.9, material: diffuse(fromHex("#5c626a")) },
    ],
    sky: { zenith: [0.015, 0.018, 0.026], horizon: [0.022, 0.026, 0.036], ground: [0.01, 0.011, 0.014] },
    light: { position: [0, 0.56, -0.68], radius: 0.12, color: grey(1), intensity: 40 },
    target: [-0.05, -0.2, -0.35],
    distance: 1.9,
  },
  {
    name: "roughness",
    summary: "粗糙度阶梯：六个金属球的 GGX 高光从镜面到漫反射",
    spheres: [0.02, 0.06, 0.12, 0.2, 0.32, 0.48].map((roughness, index) => ({
      center: [-0.62 + index * 0.25, -0.34, -0.3],
      radius: 0.19,
      material: metal(fromHex("#d8dbe2"), roughness),
    })),
    planes: [
      { normal: [0, 1, 0], offset: -0.53, material: diffuse(grey(0.62)) },
      { normal: [0, 0, 1], offset: -1.02, material: diffuse(grey(0.72)) },
    ],
    sky: { zenith: [0.05, 0.06, 0.09], horizon: [0.09, 0.1, 0.13], ground: [0.03, 0.03, 0.04] },
    light: { position: [-0.15, 0.62, -0.55], radius: 0.2, color: fromHex("#fff2da"), intensity: 10 },
    target: [0, -0.15, -0.3],
    distance: 1.7,
  },
  {
    name: "mirror",
    summary: "镜面球与两个彩色漫反射球",
    spheres: [
      { center: [0, -0.18, -0.42], radius: 0.38, material: metal(grey(0.97), 0.02) },
      { center: [-0.56, -0.4, -0.34], radius: 0.16, material: diffuse(fromHex("#d1301f")) },
      { center: [0.55, -0.42, -0.06], radius: 0.14, material: diffuse(fromHex("#2563db")) },
    ],
    // 镜面球正对相机的那一半，映的是相机身后的空间；那里若是空的就只能映出黑。
    // 补一块背景板，反射里才有可看的东西。
    planes: [...ROOM, { normal: [0, 0, -1], offset: -2.4, material: diffuse(grey(0.55)) }],
    sky: DARK_SKY,
    light: { position: [0, 0.6, -0.72], radius: 0.11, color: fromHex("#fff3d0"), intensity: 38 },
    target: [0, 0.04, -0.3],
    distance: 1.85,
  },
  {
    name: "spheres",
    summary: "漫反射、金属与玻璃三种材质并置",
    spheres: [
      { center: [-0.34, -0.26, -0.5], radius: 0.3, material: diffuse(fromHex("#d93b2e")) },
      { center: [0.36, -0.29, -0.28], radius: 0.27, material: metal(fromHex("#2e8cf5"), 0.05) },
      { center: [0.02, -0.4, -0.66], radius: 0.16, material: glass(grey(0.98), 1.5) },
    ],
    planes: ROOM,
    sky: DARK_SKY,
    light: { position: [0, 0.6, -0.72], radius: 0.11, color: fromHex("#fff3d0"), intensity: 38 },
    target: [0, 0.04, -0.3],
    distance: 1.85,
  },
  {
    name: "glass",
    summary: "高折射率介质球与金属球",
    spheres: [
      { center: [-0.3, -0.25, -0.45], radius: 0.31, material: glass(fromHex("#f0f8ff"), 1.52) },
      { center: [0.38, -0.32, -0.2], radius: 0.24, material: metal(fromHex("#ebb84d"), 0.05) },
    ],
    planes: ROOM,
    sky: DARK_SKY,
    light: { position: [0, 0.6, -0.72], radius: 0.11, color: fromHex("#fff3d0"), intensity: 38 },
    target: [0, 0.04, -0.3],
    distance: 1.85,
  },
  {
    name: "custom",
    summary: "空房间：场景完全由 --ball 与 --light-* 决定",
    spheres: [],
    planes: ROOM,
    sky: DARK_SKY,
    light: { position: [0, 0.56, -0.72], radius: 0.16, color: fromHex("#fff3d0"), intensity: 30 },
    target: [0, 0.04, -0.3],
    distance: 1.85,
  },
];
export const RAYTRACE_PRESET_NAMES = RAYTRACE_PRESETS.map((preset) => preset.name);
export const RAYTRACE_PRESET_BY_NAME = Object.fromEntries(
  RAYTRACE_PRESETS.map((preset) => [preset.name, preset]),
) as Record<string, ToyScenePreset>;

/** GUI/CPU 共用的上限；GLSL 侧的 `MAX_SPHERES` / `MAX_PLANES` 必须与这两个值相等。 */
export const MAX_SCENE_SPHERES = 24;
export const MAX_SCENE_PLANES = 8;

/**
 * `--ball "x,y,z,r[,材质[,#色[,粗糙度|折射率]]]"` —— 一行一个物体，可以写在启动行里，
 * 也会被 `scene add` 追加到启动参数上，因此 snapshot 复制出的命令能完整还原场景。
 */
export function parseBallSpec(value: string): ToySphere {
  const parts = value.split(",").map((part) => part.trim());
  const [x, y, z, r] = parts.slice(0, 4).map(Number);
  if (![x, y, z, r].every(Number.isFinite) || r <= 0)
    throw new Error(`ball needs 'x,y,z,r' numbers first, got '${value}'`);
  const kind = (parts[4] ?? "diffuse").toLowerCase();
  if (!MATERIAL_KINDS.includes(kind as ToyMaterialKind))
    throw new Error(`unknown ball material '${parts[4]}'; try ${MATERIAL_KINDS.join(", ")}`);
  const color = parts[5] ? fromHex(parts[5]) : (grey(0.75) as ToyVec3);
  const extra = parts[6] === undefined ? undefined : Number(parts[6]);
  if (extra !== undefined && !Number.isFinite(extra)) throw new Error(`ball '${parts[6]}' is not a number`);
  if (kind === "metal") return { center: [x, y, z], radius: r, material: metal(color, extra ?? 0.05) };
  if (kind === "glass") return { center: [x, y, z], radius: r, material: glass(color, extra ?? 1.5) };
  return { center: [x, y, z], radius: r, material: diffuse(color) };
}

/** 线性光 → `#rrggbb`。球描述符与场景文件共用一份，避免两处各写一套取整规则。 */
function toHex(color: ToyVec3): string {
  return `#${color
    .map((channel) =>
      Math.round(linearToSrgb(channel) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

export function formatBallSpec(sphere: ToySphere): string {
  const { material } = sphere;
  const fields = [
    sphere.center.map((value) => Number(value.toFixed(4))).join(","),
    String(Number(sphere.radius.toFixed(4))),
    material.kind,
    toHex(material.color),
  ];
  if (material.kind === "metal") fields.push(String(Number(material.roughness.toFixed(4))));
  if (material.kind === "glass")
    fields.push(String(Number(material.ior.toFixed(4))), String(Number(material.dispersion.toFixed(4))));
  return fields.join(",");
}

/** 场景参数表：注册表、帮助、补全都读它，避免参数名在多处各写一份。 */
export const RAYTRACE_PARAMETERS: readonly ToyParameterSpec[] = [
  { name: "ball", note: "追加物体：x,y,z,r[,材质[,#色[,粗糙度|折射率]]]，可重复", repeat: true },
  { name: "scene", note: "从工作区载入场景 JSON 文件，覆盖 preset" },
  { name: "exposure", note: "曝光（后处理，不重算）" },
  { name: "bounces", note: "反弹次数" },
  { name: "fov", note: "视场角" },
  { name: "roughness", note: "主球粗糙度" },
  { name: "ior", note: "主球折射率" },
  { name: "target-x", note: "环绕中心 x" },
  { name: "target-y", note: "环绕中心 y" },
  { name: "target-z", note: "环绕中心 z" },
  { name: "distance", note: "环绕半径" },
  { name: "sphere-x", note: "主球 x" },
  { name: "sphere-y", note: "主球 y" },
  { name: "sphere-z", note: "主球 z" },
  { name: "sphere-radius", note: "主球半径" },
  { name: "light-x", note: "光源 x" },
  { name: "light-y", note: "光源 y" },
  { name: "light-z", note: "光源 z" },
  { name: "light-radius", note: "光源半径" },
  { name: "light-intensity", note: "光源强度" },
];

const scalar = (launch: ToyLaunch, key: string): number | undefined => {
  const value = launch.parameters[key];
  const numeric = Array.isArray(value) ? Number.NaN : Number(value);
  return Number.isFinite(numeric) ? numeric : undefined;
};
const pick = (value: number | undefined, fallback: number): number => value ?? fallback;
const overrideVec = (
  source: ToyVec3,
  launch: ToyLaunch,
  keys: readonly [string, string, string],
): ToyVec3 => [
  pick(scalar(launch, keys[0]), source[0]),
  pick(scalar(launch, keys[1]), source[1]),
  pick(scalar(launch, keys[2]), source[2]),
];

/**
 * 场景的唯一构建入口：preset 提供底座，`--ball` 追加物体，标量选项覆盖主球/光源/相机。
 * GPU 侧把它打包成 uniform，CPU 参考实现直接读它，两边看到的几何完全相同。
 */
/**
 * `--scene` 载入的自定义预设由调用方解析后传进来：`buildScene` 保持纯函数（它同时
 * 被 GPU 侧与参考渲染调用，不能自己去读浏览器存储）。传了就覆盖 preset 查表，
 * `--ball` / `--light-*` 这一层覆盖照旧生效。
 */
export function buildScene(launch: ToyLaunch, custom: ToyScenePreset | null = null): ToyScene {
  const preset = custom ?? RAYTRACE_PRESET_BY_NAME[launch.preset] ?? RAYTRACE_PRESETS[0];
  const balls = Array.isArray(launch.parameters.ball) ? launch.parameters.ball : [];
  const spheres: ToySphere[] = preset.spheres.map((sphere, index) => {
    if (index > 0) return sphere;
    const roughness = scalar(launch, "roughness"),
      ior = scalar(launch, "ior");
    const material =
      sphere.material.kind === "metal" && roughness !== undefined
        ? { ...sphere.material, roughness }
        : sphere.material.kind === "glass" && ior !== undefined
          ? { ...sphere.material, ior }
          : sphere.material;
    return {
      center: overrideVec(sphere.center, launch, ["sphere-x", "sphere-y", "sphere-z"]),
      radius: pick(scalar(launch, "sphere-radius"), sphere.radius),
      material,
    };
  });
  for (const spec of balls) spheres.push(parseBallSpec(String(spec)));
  const light = preset.light;
  return {
    spheres: spheres.slice(0, MAX_SCENE_SPHERES),
    planes: preset.planes,
    sky: preset.sky,
    light: {
      position: overrideVec(light.position, launch, ["light-x", "light-y", "light-z"]),
      radius: pick(scalar(launch, "light-radius"), light.radius),
      color: light.color,
      intensity: pick(scalar(launch, "light-intensity"), light.intensity),
    },
    target: overrideVec(preset.target, launch, ["target-x", "target-y", "target-z"]),
    distance: pick(scalar(launch, "distance"), preset.distance),
  };
}

export type ToyRay = { origin: ToyVec3; direction: ToyVec3 };
/** `index` 是命中的球在 `scene.spheres` 里的下标（平面与光源为 -1），供场景编辑选中用。 */
export type ToyHit = {
  t: number;
  normal: ToyVec3;
  material: ToyMaterial;
  inside: boolean;
  emissive: boolean;
  color: ToyVec3;
  index: number;
};

/**
 * CPU 侧唯一的求交实现：参考渲染与鼠标拾取都走它，因此“点哪儿放球”与“看到什么”
 * 一定一致。GLSL 有一份同语义的副本（无法共享代码），由 GPU/CPU 对照测试兜底。
 */
export function intersect(scene: ToyScene, ray: ToyRay): ToyHit | null {
  const [ox, oy, oz] = ray.origin,
    [dx, dy, dz] = ray.direction;
  let best = Number.POSITIVE_INFINITY,
    hit: ToyHit | null = null;
  scene.spheres.forEach((sphere, index) => {
    const sx = ox - sphere.center[0],
      sy = oy - sphere.center[1],
      sz = oz - sphere.center[2];
    const b = sx * dx + sy * dy + sz * dz,
      c = sx * sx + sy * sy + sz * sz - sphere.radius * sphere.radius;
    const disc = b * b - c;
    if (disc <= 0) return;
    const t = -b - Math.sqrt(disc);
    if (t <= 1e-3 || t >= best) return;
    best = t;
    hit = {
      t,
      normal: [
        (ox + dx * t - sphere.center[0]) / sphere.radius,
        (oy + dy * t - sphere.center[1]) / sphere.radius,
        (oz + dz * t - sphere.center[2]) / sphere.radius,
      ],
      material: sphere.material,
      inside: false,
      emissive: false,
      color: [0, 0, 0],
      index,
    };
  });
  for (const plane of scene.planes) {
    const denominator = plane.normal[0] * dx + plane.normal[1] * dy + plane.normal[2] * dz;
    if (Math.abs(denominator) < 1e-6) continue;
    const t =
      (plane.offset - plane.normal[0] * ox - plane.normal[1] * oy - plane.normal[2] * oz) / denominator;
    if (t <= 1e-3 || t >= best) continue;
    best = t;
    hit = {
      t,
      normal: plane.normal,
      material: plane.material,
      inside: false,
      emissive: false,
      color: [0, 0, 0],
      index: -1,
    };
  }
  const light = scene.light;
  const lx = ox - light.position[0],
    ly = oy - light.position[1],
    lz = oz - light.position[2];
  const b = lx * dx + ly * dy + lz * dz,
    c = lx * lx + ly * ly + lz * lz - light.radius * light.radius;
  const disc = b * b - c;
  if (disc > 0) {
    const t = -b - Math.sqrt(disc);
    if (t > 1e-3 && t < best) {
      best = t;
      hit = {
        t,
        normal: [
          (ox + dx * t - light.position[0]) / light.radius,
          (oy + dy * t - light.position[1]) / light.radius,
          (oz + dz * t - light.position[2]) / light.radius,
        ],
        material: diffuse([0, 0, 0]),
        inside: false,
        emissive: true,
        color: light.color,
        index: -1,
      };
    }
  }
  return hit;
}

/** 遮挡测试：只回答“有没有东西挡在 t 之前”，不构造命中信息。 */
export function occluded(scene: ToyScene, origin: ToyVec3, direction: ToyVec3, distance: number): boolean {
  const [ox, oy, oz] = origin,
    [dx, dy, dz] = direction;
  for (const sphere of scene.spheres) {
    const sx = ox - sphere.center[0],
      sy = oy - sphere.center[1],
      sz = oz - sphere.center[2];
    const b = sx * dx + sy * dy + sz * dz,
      c = sx * sx + sy * sy + sz * sz - sphere.radius * sphere.radius;
    const disc = b * b - c;
    if (disc <= 0) continue;
    const t = -b - Math.sqrt(disc);
    if (t > 1e-3 && t < distance) return true;
  }
  for (const plane of scene.planes) {
    const denominator = plane.normal[0] * dx + plane.normal[1] * dy + plane.normal[2] * dz;
    if (Math.abs(denominator) < 1e-6) continue;
    const t =
      (plane.offset - plane.normal[0] * ox - plane.normal[1] * oy - plane.normal[2] * oz) / denominator;
    if (t > 1e-3 && t < distance) return true;
  }
  const lx = ox - scene.light.position[0],
    ly = oy - scene.light.position[1],
    lz = oz - scene.light.position[2];
  const b = lx * dx + ly * dy + lz * dz,
    c = lx * lx + ly * ly + lz * lz - scene.light.radius * scene.light.radius;
  const disc = b * b - c;
  if (disc > 0) {
    const t = -b - Math.sqrt(disc);
    if (t > 1e-3 && t < distance) return true;
  }
  return false;
}

/** 与 GLSL `skyColor` 同式：射线逃逸时按 y 在三个色带间插值。 */
export function skyColor(sky: ToySky, direction: ToyVec3): ToyVec3 {
  const t = direction[1];
  const from = t >= 0 ? sky.horizon : sky.ground,
    to = t >= 0 ? sky.zenith : sky.horizon;
  const k = Math.min(1, Math.abs(t));
  return [from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k, from[2] + (to[2] - from[2]) * k];
}

export type ToyView = {
  yaw: number;
  pitch: number;
  panX: number;
  panY: number;
  distance: number;
  fov: number;
};
export type ToyCamera = {
  position: ToyVec3;
  right: ToyVec3;
  up: ToyVec3;
  forward: ToyVec3;
  tanHalfFov: number;
};

const cross = (a: ToyVec3, b: ToyVec3): ToyVec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const normalize = (v: ToyVec3): ToyVec3 => {
  const n = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
};

/**
 * 环绕相机是唯一的取景实现：GPU uniform、CPU 参考渲染、鼠标拾取与场景编辑都用它，
 * 因此“看到的位置”“点到的东西”“放下去的位置”三者天然一致。
 */
export function orbitCamera(scene: ToyScene, view: ToyView): ToyCamera {
  const cp = Math.cos(view.pitch),
    sp = Math.sin(view.pitch);
  const direction: ToyVec3 = [cp * Math.sin(view.yaw), sp, cp * Math.cos(view.yaw)];
  const distance = Math.max(0.2, view.distance);
  const forward = normalize([-direction[0], -direction[1], -direction[2]]);
  const right = normalize(cross(forward, [0, 1, 0]));
  const up = cross(right, forward);
  // 平移移动的是注视点而不是相机：轨道半径因此保持不变，拖拽手感不会因为平移而改变。
  const target: ToyVec3 = [
    scene.target[0] + right[0] * view.panX + up[0] * view.panY,
    scene.target[1] + right[1] * view.panX + up[1] * view.panY,
    scene.target[2] + right[2] * view.panX + up[2] * view.panY,
  ];
  return {
    position: [
      target[0] + direction[0] * distance,
      target[1] + direction[1] * distance,
      target[2] + direction[2] * distance,
    ],
    right,
    up,
    forward,
    tanHalfFov: Math.tan((view.fov * Math.PI) / 360),
  };
}

/** 屏幕归一化坐标（-1..1，已按高归一）到世界射线，拾取与参考渲染共用。 */
export function cameraRay(camera: ToyCamera, rx: number, ry: number): ToyRay {
  const dx =
    camera.forward[0] + camera.right[0] * rx * camera.tanHalfFov + camera.up[0] * ry * camera.tanHalfFov;
  const dy =
    camera.forward[1] + camera.right[1] * rx * camera.tanHalfFov + camera.up[1] * ry * camera.tanHalfFov;
  const dz =
    camera.forward[2] + camera.right[2] * rx * camera.tanHalfFov + camera.up[2] * ry * camera.tanHalfFov;
  const n = Math.hypot(dx, dy, dz) || 1;
  return { origin: camera.position, direction: [dx / n, dy / n, dz / n] };
}

/**
 * 场景文件（`~/.simula/scenes/*.json`）的读写。格式**就是**预设表的结构，只把颜色
 * 写成 `#rrggbb`（人能读能改）—— 表里加一个字段，文件就能写一个字段，不存在第二份
 * 需要跟着同步的 schema。
 *
 * 所有键都是可选的，缺的键从 `base` 继承（默认取空房间 `custom`）：于是
 * `{"spheres":[…]}` 就得到一间有家具的房间，而任何拼错的键都会被报出来。静默降级
 * 本身不是问题，问题在于用户不知道它降级了。
 */
export type SceneDiagnostic = {
  level: "error" | "warning";
  /** JSON 路径，如 `spheres[2].radius`；语法错误时为空串。 */
  path: string;
  message: string;
  /** 仅语法错误带行列（schema 错误只报路径，见下方 `report`）。 */
  line: number;
  column: number;
};
export type SceneFileResult = { preset: ToyScenePreset | null; diagnostics: SceneDiagnostic[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `JSON.parse` 的报错文案各家引擎不同，位置信息也不一定给。V8 会把**原文片段**塞进
 * 消息里（长文件截断加 `...`），直接透出去等于把用户刚写的 JSON 再回显一遍；只留下
 * 原因那一句，位置我们自己拼。
 */
function syntaxDiagnostic(text: string, error: unknown): SceneDiagnostic {
  const message = error instanceof Error ? error.message : String(error);
  const reason = message
    .replace(/,\s*[\s\S]*"?\s*is not valid JSON$/u, "")
    .replace(/\s*at position \d+(?:\s*\(line \d+ column \d+\))?$/u, "")
    .replace(/\s+of the JSON data$/u, "");
  // V8 直接给行列；Firefox 给「line L column C」。都取不到（Safari）就退化成「不指位置」：
  // 指错的行比不指更坏，用户会照着改一处本来就对的地方。
  const explicit = /\(line (\d+) column (\d+)\)/u.exec(message) ?? /line (\d+) column (\d+)/u.exec(message);
  let line = 0,
    column = 0;
  if (explicit) {
    line = Number(explicit[1]);
    column = Number(explicit[2]);
  } else {
    const at = /at position (\d+)/u.exec(message);
    if (at) {
      const before = text.slice(0, Math.min(Number(at[1]), text.length)).split("\n");
      line = before.length;
      column = before[before.length - 1].length + 1;
    }
  }
  return {
    level: "error",
    path: "",
    message: `JSON 语法错误：${reason}${line ? `（第 ${line} 行第 ${column} 列）` : ""}`,
    line,
    column,
  };
}

/**
 * schema 错误只报路径、不报行列：路径是稳定且唯一的（`spheres[2].radius`），而
 * 从路径反推行号需要重新扫一遍原文，同名键一多就会指到别处 —— 指错的错处比不指更坏。
 */
function readVec3(value: unknown, path: string, fallback: ToyVec3, report: Report): ToyVec3 {
  if (value === undefined) return fallback;
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !value.every((item) => typeof item === "number" && Number.isFinite(item))
  ) {
    report(path, "需要三个数字组成的数组，例如 [0, 1, 0]");
    return fallback;
  }
  return [value[0] as number, value[1] as number, value[2] as number];
}

/** 颜色：`"#rrggbb"`（sRGB，与预设表里的写法一致）或三个 0..1 的**线性**分量。 */
function readColor(value: unknown, path: string, fallback: ToyVec3, report: Report): ToyVec3 {
  if (value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return fromHex(value);
    } catch {
      report(path, `颜色需要写成 "#rrggbb"，收到 ${JSON.stringify(value)}`);
      return fallback;
    }
  }
  if (Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isFinite(item))) {
    const linear = readVec3(value, path, fallback, report);
    if (linear.some((channel) => channel < 0)) {
      report(path, "线性颜色分量不能为负");
      return fallback;
    }
    return linear;
  }
  report(path, `颜色需要 "#rrggbb" 或三个数字，收到 ${JSON.stringify(value)}`);
  return fallback;
}

function readNumber(
  value: unknown,
  path: string,
  fallback: number,
  report: Report,
  range: { min?: number; max?: number } = {},
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    report(path, `需要一个数字，收到 ${JSON.stringify(value)}`);
    return fallback;
  }
  if (range.min !== undefined && value < range.min) {
    report(path, `不得小于 ${range.min}，收到 ${value}`);
    return fallback;
  }
  if (range.max !== undefined && value > range.max) {
    report(path, `不得大于 ${range.max}，收到 ${value}`);
    return fallback;
  }
  return value;
}

function readMaterial(value: unknown, path: string, fallback: ToyMaterial, report: Report): ToyMaterial {
  if (value === undefined) return fallback;
  if (!isRecord(value)) {
    report(path, '材质需要是一个对象，例如 {"kind":"metal","color":"#c0c8d0","roughness":0.1}');
    return fallback;
  }
  const kind = value.kind === undefined ? fallback.kind : String(value.kind).toLowerCase();
  if (!MATERIAL_KINDS.includes(kind as ToyMaterialKind)) {
    report(`${path}.kind`, `未知材质 '${String(value.kind)}'；可用 ${MATERIAL_KINDS.join(" / ")}`);
    return fallback;
  }
  const material: ToyMaterial = {
    kind: kind as ToyMaterialKind,
    color: readColor(value.color, `${path}.color`, fallback.color, report),
    roughness: readNumber(value.roughness, `${path}.roughness`, fallback.roughness, report, {
      min: 0,
      max: 1,
    }),
    ior: readNumber(value.ior, `${path}.ior`, fallback.ior, report, { min: 1.0001, max: 4 }),
    dispersion: readNumber(value.dispersion, `${path}.dispersion`, fallback.dispersion, report, {
      min: 0,
      max: 1,
    }),
  };
  // 只对用得上的字段发警告：漫反射球的 roughness 是死数据，写错了也该说一声。
  if (
    kind === "diffuse" &&
    (value.roughness !== undefined || value.ior !== undefined || value.dispersion !== undefined)
  ) {
    report(path, "漫反射材质忽略 roughness/ior/dispersion");
  }
  if (kind === "metal" && (value.ior !== undefined || value.dispersion !== undefined))
    report(path, "金属材质忽略 ior/dispersion");
  if (kind === "glass" && value.roughness !== undefined) report(path, "玻璃材质忽略 roughness");
  return material;
}

/**
 * 形如 `{"sky":{…}}` 的分段：不是对象就报错并当成「没写」，让其余字段仍能各自校验，
 * 而不是整份文件因为一个类型错误就什么都不报。
 */
function asSection(value: unknown, path: string, report: Report): Record<string, unknown> | null {
  if (value === undefined) return null;
  if (isRecord(value)) return value;
  report(path, `${path} 需要是一个对象`);
  return {};
}

/** 未知键按编辑距离给出最近的名字 —— 报「skyz 不认识」不如报「skyz 是不是想写 sky」。 */
function warnUnknownKeys(
  record: Record<string, unknown>,
  known: readonly string[],
  path: string,
  report: Report,
): void {
  for (const key of Object.keys(record)) {
    if (known.includes(key)) continue;
    const guess = known
      .map((name) => ({ name, distance: editDistance(key.toLowerCase(), name) }))
      .sort((left, right) => left.distance - right.distance)[0];
    report(
      `${path}.${key}`,
      `未知字段 '${key}'${guess && guess.distance <= 2 ? `，是否想写 '${guess.name}'` : ""}`,
    );
  }
}

function editDistance(left: string, right: string): number {
  const rows: number[][] = [];
  for (let i = 0; i <= left.length; i += 1) rows.push([i, ...Array<number>(right.length).fill(0)]);
  for (let j = 0; j <= right.length; j += 1) rows[0][j] = j;
  for (let i = 1; i <= left.length; i += 1)
    for (let j = 1; j <= right.length; j += 1) {
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    }
  return rows[left.length][right.length];
}

type Report = (path: string, message: string) => void;

const SCENE_KEYS = ["name", "summary", "spheres", "planes", "sky", "light", "target", "distance"] as const;
const SKY_KEYS = ["zenith", "horizon", "ground"] as const;
const LIGHT_KEYS = ["position", "radius", "color", "intensity"] as const;

/** 预设 → 文件文本。给编辑器和 `scene export` 用，颜色一律写成 `#rrggbb`。 */
export function serializeScenePreset(preset: ToyScenePreset): string {
  const vec = (value: ToyVec3) => value.map((channel) => Number(channel.toFixed(5)));
  const material = (value: ToyMaterial) => {
    const written: Record<string, unknown> = { kind: value.kind, color: toHex(value.color) };
    if (value.kind === "metal") written.roughness = Number(value.roughness.toFixed(4));
    if (value.kind === "glass") {
      written.ior = Number(value.ior.toFixed(4));
      if (value.dispersion > 0) written.dispersion = Number(value.dispersion.toFixed(4));
    }
    return written;
  };
  return `${JSON.stringify(
    {
      name: preset.name,
      summary: preset.summary,
      spheres: preset.spheres.map((sphere) => ({
        center: vec(sphere.center),
        radius: Number(sphere.radius.toFixed(4)),
        material: material(sphere.material),
      })),
      planes: preset.planes.map((plane) => ({
        normal: vec(plane.normal),
        offset: Number(plane.offset.toFixed(4)),
        material: material(plane.material),
      })),
      sky: {
        zenith: vec(preset.sky.zenith),
        horizon: vec(preset.sky.horizon),
        ground: vec(preset.sky.ground),
      },
      light: {
        position: vec(preset.light.position),
        radius: Number(preset.light.radius.toFixed(4)),
        color: toHex(preset.light.color),
        intensity: preset.light.intensity,
      },
      target: vec(preset.target),
      distance: preset.distance,
    },
    null,
    2,
  )}\n`;
}

/**
 * 解析 + 校验。返回 `preset` 与**全部**诊断（不是遇到第一个错就返回）：编辑器要一次
 * 把问题列全，否则用户改一个跑一次，改到第五个才发现还有第六个。
 * `preset` 只在没有 error 时非空 —— 有 error 仍返回一个可渲染的近似场景会让用户
 * 以为文件生效了。
 */
export function parseToySceneFile(
  text: string,
  base: ToyScenePreset | null = RAYTRACE_PRESET_BY_NAME.custom,
): SceneFileResult {
  const diagnostics: SceneDiagnostic[] = [];
  const report: Report = (path, message) =>
    diagnostics.push({ level: "error", path, message, line: 0, column: 0 });
  const warn: Report = (path, message) =>
    diagnostics.push({ level: "warning", path, message, line: 0, column: 0 });

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { preset: null, diagnostics: [syntaxDiagnostic(text, error)] };
  }
  if (!isRecord(raw)) {
    report("", '场景文件的最外层必须是一个 JSON 对象，例如 {"spheres":[…]}');
    return { preset: null, diagnostics };
  }
  // `base=null` 的含义是「不许继承几何与光照」，但缺的键仍要有中性默认值可落，
  // 于是落回 custom（空房间）而不是第一个预设 —— Cornell 的红绿墙当默认值太意外了。
  if (base === null && (raw.spheres === undefined || raw.light === undefined)) {
    report("", "没有可继承的 preset 时必须给出 spheres 与 light");
  }
  const source = base ?? RAYTRACE_PRESET_BY_NAME.custom;
  warnUnknownKeys(raw, SCENE_KEYS, "", warn);

  const spheres: ToySphere[] = [];
  if (raw.spheres !== undefined) {
    if (!Array.isArray(raw.spheres)) report("spheres", "spheres 需要是一个数组");
    else
      raw.spheres.forEach((entry, index) => {
        const path = `spheres[${index}]`;
        if (!isRecord(entry)) {
          report(path, '每个球需要一个对象，例如 {"center":[0,0,0],"radius":0.3}');
          return;
        }
        warnUnknownKeys(entry, ["center", "radius", "material"], path, warn);
        if (entry.radius === undefined) report(`${path}.radius`, "球必须给出 radius");
        const radius = readNumber(entry.radius, `${path}.radius`, -1, report, { min: 0.001, max: 4 });
        spheres.push({
          center: readVec3(entry.center, `${path}.center`, [0, 0, 0], report),
          radius,
          material: readMaterial(entry.material, `${path}.material`, diffuse(grey(0.75)), report),
        });
      });
  } else if (base) spheres.push(...base.spheres);

  const planes: ToyPlane[] = [];
  if (raw.planes !== undefined) {
    if (!Array.isArray(raw.planes)) report("planes", "planes 需要是一个数组");
    else
      raw.planes.forEach((entry, index) => {
        const path = `planes[${index}]`;
        if (!isRecord(entry)) {
          report(path, '每个平面需要一个对象，例如 {"normal":[0,1,0],"offset":-0.55}');
          return;
        }
        warnUnknownKeys(entry, ["normal", "offset", "material"], path, warn);
        const normal = readVec3(entry.normal, `${path}.normal`, [0, 1, 0], report);
        if (Math.hypot(...normal) < 1e-6) report(`${path}.normal`, "平面法线不能是零向量");
        planes.push({
          normal,
          offset: readNumber(entry.offset, `${path}.offset`, 0, report),
          material: readMaterial(entry.material, `${path}.material`, diffuse(grey(0.72)), report),
        });
      });
  } else if (base) planes.push(...base.planes);

  const skyRecord = asSection(raw.sky, "sky", report);
  if (skyRecord) warnUnknownKeys(skyRecord, SKY_KEYS, "sky", warn);
  const sky: ToySky = {
    zenith: readColor(skyRecord?.zenith, "sky.zenith", source.sky.zenith, report),
    horizon: readColor(skyRecord?.horizon, "sky.horizon", source.sky.horizon, report),
    ground: readColor(skyRecord?.ground, "sky.ground", source.sky.ground, report),
  };

  const lightRecord = asSection(raw.light, "light", report);
  if (lightRecord) warnUnknownKeys(lightRecord, LIGHT_KEYS, "light", warn);
  const light: ToyLight = {
    position: readVec3(lightRecord?.position, "light.position", source.light.position, report),
    radius: readNumber(lightRecord?.radius, "light.radius", source.light.radius, report, {
      min: 0.005,
      max: 2,
    }),
    color: readColor(lightRecord?.color, "light.color", source.light.color, report),
    intensity: readNumber(lightRecord?.intensity, "light.intensity", source.light.intensity, report, {
      min: 0,
      max: 400,
    }),
  };

  const target = readVec3(raw.target, "target", source.target, report);
  const distance = readNumber(raw.distance, "distance", source.distance, report, { min: 0.3, max: 12 });

  if (spheres.length > MAX_SCENE_SPHERES)
    report("spheres", `最多 ${MAX_SCENE_SPHERES} 个球，收到 ${spheres.length}`);
  if (planes.length > MAX_SCENE_PLANES)
    report("planes", `最多 ${MAX_SCENE_PLANES} 个平面，收到 ${planes.length}`);

  const failed = diagnostics.some((diagnostic) => diagnostic.level === "error");
  if (failed) return { preset: null, diagnostics };
  return {
    preset: {
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : (base ?? source).name,
      summary: typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.trim() : "自定义场景",
      spheres,
      planes,
      sky,
      light,
      target,
      distance,
    },
    diagnostics,
  };
}
