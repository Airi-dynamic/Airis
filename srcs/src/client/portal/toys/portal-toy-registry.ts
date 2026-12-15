import { SCENARIOS } from "../../wargames/scenarios";
import { RAYTRACE_PARAMETERS, RAYTRACE_PRESET_NAMES } from "./portal-toy-scene";

/** 场景文件只在浏览器本地工作区里，这四段就是 `simula scene` 的全部动作。 */
export const SCENE_ACTIONS = ["list", "new", "save", "edit"] as const;

export const TOY_IDS = ["raytrace", "wargames"] as const;

export type ToyId = (typeof TOY_IDS)[number];
export type ToyQuality = "auto" | "low" | "high";
export type ToyValue = string | number | boolean;
/** 选项值：绝大多数是一次一个，`--ball` 这类可重复的选项攒成数组。 */
export type ToyParameterValue = ToyValue | readonly ToyValue[];

export type ToyParameterSpec = {
  name: string;
  note: string;
  values?: readonly string[];
  repeat?: boolean;
  default?: string | number;
  min?: number;
  max?: number;
  valueDescriptions?: Record<string, string>;
};

/** 一行一个实验：别名与参数挂在自己身上，删行即删干净，不会留下悬空引用。 */
export type ToySpec = {
  id: ToyId;
  title: string;
  equation: string;
  method: string;
  description: string;
  aliases: readonly string[];
  presets: readonly string[];
  parameters: readonly ToyParameterSpec[];
  controls: string;
};

export const TOY_SPECS: readonly ToySpec[] = [
  {
    id: "raytrace",
    title: "MONTE CARLO PATH TRACER",
    equation: "L=Le+integral(fr Li cos(theta) dω)",
    method: "seeded progressive path tracing · NEE + MIS · CPU reference / WebGL2 instrument",
    description: "镜面球、介质、发光体与红绿白 Cornell 房间。",
    aliases: ["rt", "pathtrace"],
    // 场景表就是预设与参数的定义处；帮助、补全、解析都从这里读，只有一份。
    presets: RAYTRACE_PRESET_NAMES,
    parameters: RAYTRACE_PARAMETERS,
    controls: "I 场景编辑 · drag/WASD 平移 · Q/E/Z/X 环绕 · 滚轮缩放 · [/] 曝光 · Alt 复位视角",
  },
  {
    id: "wargames",
    title: "GLOBAL THERMONUCLEAR WAR",
    equation: "simultaneous orders → launch → flight → impact",
    method: "seeded turn engine · evolutionary strategy search · WebGL2 / Canvas2D",
    description: "WOPR 全自动全球博弈与 Joshua 策略推演。",
    aliases: ["gtw", "wopr", "joshua", "wattage"],
    presets: SCENARIOS.map((s) => s.id),
    parameters: [
      {
        name: "mode",
        note: "自动博弈模式",
        default: "watch",
        values: ["watch", "joshua"],
        valueDescriptions: {
          watch: "自动双方交战，用户操作地图与倍率",
          joshua: "八类情景的 512 次真实候选评估",
        },
      },
      {
        name: "scale",
        note: "虚构兵力库存倍率",
        default: 1,
        values: ["1", "2", "4"],
        valueDescriptions: {
          "1": "标准库存，完整独立单位",
          "2": "两倍库存，稳定轨迹束",
          "4": "四倍库存，稳定轨迹束",
        },
      },
    ],
    controls:
      "north / south · theater @usa · units all · speed 32 · arrows/WASD pan · +/- zoom · Space pause",
  },
];

export const TOY_SPEC_BY_ID = Object.fromEntries(TOY_SPECS.map((spec) => [spec.id, spec])) as Record<
  ToyId,
  ToySpec
>;

/** 所有实验共用的选项；`seed` / `quality` / `step` 与实验无关，写在帮助与补全的公共段。 */
export const TOY_COMMON_OPTIONS: readonly ToyParameterSpec[] = [
  { name: "seed", note: "随机种子，决定初始条件" },
  {
    name: "quality",
    note: "渲染质量",
    default: "auto",
    values: ["auto", "low", "high"],
    valueDescriptions: { auto: "按设备选择质量", low: "较低计算成本", high: "优先细节" },
  },
  { name: "step", note: "启动前先推进的步数", default: 0, min: 0, max: 100000 },
];

/**
 * 参数的候选面按 `kind` 分派，`values` 让参数自己带上候选（`list`/`new`/…），
 * 于是补全不必认识任何一条具体的命令。
 */
export type ToyArgumentKind =
  "topic" | "literal" | "scene-file" | "preset" | "option" | "option-value" | "toggle" | "text";
export type ToyArgumentSpec = {
  name: string;
  kind: ToyArgumentKind;
  values?: readonly string[];
  optional?: boolean;
};

export type SimulaCommandSpec = {
  name: string;
  usage: string;
  summary: string;
  aliases?: readonly string[];
  args?: readonly ToyArgumentSpec[];
  examples?: readonly string[];
  /** 需要已有实验在跑；帮助里据此加注，执行时由 handler 调 ensure()。 */
  requiresJob?: boolean;
};

export const SIMULA_COMMANDS: readonly SimulaCommandSpec[] = [
  { name: "list", usage: "list", summary: "列出全部实验", aliases: ["ls"], examples: ["simula list"] },
  {
    name: "help",
    usage: "help [EXPERIMENT|COMMAND]",
    summary: "显示命令与实验列表；给出名字则显示其详情",
    args: [{ name: "topic", kind: "topic", optional: true }],
    examples: ["simula help", "simula help raytrace", "simula help snapshot"],
  },
  {
    name: "status",
    usage: "status",
    summary: "显示当前实验的状态与参数",
    aliases: ["info"],
    requiresJob: true,
  },
  { name: "focus", usage: "focus", summary: "把键盘焦点交回模拟视口", requiresJob: true },
  { name: "pause", usage: "pause", summary: "暂停推进", aliases: ["freeze"], requiresJob: true },
  { name: "resume", usage: "resume", summary: "继续推进", aliases: ["play"], requiresJob: true },
  { name: "reset", usage: "reset", summary: "重置到初始状态", aliases: ["restart"], requiresJob: true },
  {
    name: "stop",
    usage: "stop",
    summary: "结束实验并回到终端",
    /* `q` 是应用底行最短的出口，也是终端里最不需要解释的一个键；放进别名表而不是在
       卡内特判，卡内卡外就还是同一份动词表。 */
    aliases: ["q", "quit", "exit"],
    requiresJob: true,
  },
  {
    name: "audio",
    usage: "audio <on|off>",
    summary: "切换合成音效（默认关闭，不访问麦克风）",
    args: [{ name: "toggle", kind: "toggle" }],
    requiresJob: true,
  },
  {
    name: "edit",
    usage: "edit <on|off>",
    summary: "切换场景编辑态：点击放置球、拖动光源、Backspace 删除、U 撤销",
    args: [{ name: "toggle", kind: "toggle" }],
    requiresJob: true,
    examples: ["simula edit on"],
  },
  {
    name: "scene",
    usage: "scene <list|new|save|edit> [NAME] [BASE]",
    summary: "场景文件：列表、从内置预设新建、把当前场景存成文件、打开终端编辑器",
    args: [
      { name: "action", kind: "literal", values: SCENE_ACTIONS },
      { name: "name", kind: "scene-file", optional: true },
      { name: "base", kind: "preset", values: RAYTRACE_PRESET_NAMES, optional: true },
    ],
    examples: [
      "simula scene list",
      "simula scene new pool",
      "simula scene new pool prism",
      "simula scene save myroom",
      "simula scene edit pool",
      "simula raytrace --scene pool",
    ],
  },
  { name: "snapshot", usage: "snapshot", summary: "复制可完整重放本次实验的 simula 命令", requiresJob: true },
  {
    name: "save",
    usage: "save [FILENAME]",
    summary: "下载 .airisim.json 状态文件",
    args: [{ name: "filename", kind: "text", optional: true }],
    requiresJob: true,
  },
  { name: "load", usage: "load", summary: "从 .airisim.json 恢复实验", requiresJob: true },
];

export type SimulaCommandName = (typeof SIMULA_COMMANDS)[number]["name"];
export const SIMULA_COMMAND_NAMES = SIMULA_COMMANDS.map((command) => command.name) as SimulaCommandName[];
export const SIMULA_COMMAND_BY_NAME = Object.fromEntries(
  SIMULA_COMMANDS.map((command) => [command.name, command]),
) as Record<SimulaCommandName, SimulaCommandSpec>;

/**
 * 别名先落到表里再校验成员：删掉一行实验时它的别名随之消失，绝不会解析出一个
 * 已经不在表里的 id（那会让调用方拿到 undefined 的 spec 并崩在下一行）。
 */
const aliasIndex = (
  entries: readonly { aliases?: readonly string[] }[],
  keys: readonly string[],
): Record<string, string> => {
  const index: Record<string, string> = {};
  entries.forEach((entry, position) => {
    for (const alias of entry.aliases ?? []) index[alias] = keys[position];
  });
  return index;
};

/**
 * 距离用 Damerau 变体（相邻换位算一次编辑）：`stpo` → `stop` 这种最常见的笔误才
 * 能被容下。容错预算按词长分级：短词只容一错，否则 `sand`（已删实验的残留输入）会
 * 以距离 2 命中 `save`，把一个拼错的名字变成一条真会执行的命令。外壳与本模块共用
 * 这两个函数 —— 「哪个词最像」只该有一份判据。
 */
export const editDistance = (left: string, right: string) => {
  const rows = left.length + 1,
    cols = right.length + 1,
    d: number[][] = Array.from({ length: rows }, (_, i) => {
      const row = new Array<number>(cols).fill(0);
      row[0] = i;
      return row;
    });
  for (let j = 0; j < cols; j++) d[0][j] = j;
  for (let i = 1; i < rows; i++)
    for (let j = 1; j < cols; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1])
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[rows - 1][cols - 1];
};
export const errorBudget = (value: string) => (value.length <= 4 ? 1 : 2);

function exactChoice<T extends string>(
  value: string,
  choices: readonly T[],
  aliases: Record<string, string> = {},
): T | null {
  const aliased = aliases[value];
  if (aliased && (choices as readonly string[]).includes(aliased)) return aliased as T;
  return choices.find((choice) => choice === value) ?? null;
}
function fuzzyChoice<T extends string>(value: string, choices: readonly T[]): T | null {
  const prefix = value.length >= 2 ? choices.filter((choice) => choice.startsWith(value)) : [];
  if (prefix.length === 1) return prefix[0];
  const ranked = choices
    .map((choice) => ({ choice, distance: editDistance(value, choice) }))
    .sort((a, b) => a.distance - b.distance || a.choice.localeCompare(b.choice));
  return ranked[0] && ranked[0].distance <= errorBudget(value) ? ranked[0].choice : null;
}

const TOY_ALIASES = aliasIndex(TOY_SPECS, TOY_IDS);
const COMMAND_ALIASES = aliasIndex(SIMULA_COMMANDS, SIMULA_COMMAND_NAMES);

/** 只在实验之间消歧，用于 `simula <EXPERIMENT>` 的解析：那里命令名不参与竞争。 */
export const resolveToyId = (value: string): ToyId | null => {
  const folded = value.toLowerCase();
  return exactChoice(folded, TOY_IDS, TOY_ALIASES) ?? fuzzyChoice(folded, TOY_IDS);
};
export const resolveToyPreset = (id: ToyId, value: string): string | null =>
  fuzzyChoice(value.toLowerCase(), TOY_SPEC_BY_ID[id].presets);

export type SimulaVerb = { kind: "command"; name: SimulaCommandName } | { kind: "experiment"; id: ToyId };

// Retired launch names must reach the unknown-command path. For example,
// "wave" is one edit from "save" and could otherwise run it.
const retiredExperiments = new Set([
  "fluid",
  "flow",
  "navier",
  "wave",
  "waves",
  "gravity",
  "grav",
  "nbody",
  "lenia",
  "life",
]);

/** Exact command and experiment names take priority over fuzzy suggestions. */
export function resolveSimulaVerb(raw: string): SimulaVerb | null {
  const value = raw.toLowerCase();
  const command = exactChoice(value, SIMULA_COMMAND_NAMES, COMMAND_ALIASES);
  if (command) return { kind: "command", name: command };
  const experiment = exactChoice(value, TOY_IDS, TOY_ALIASES);
  if (experiment) return { kind: "experiment", id: experiment };
  if (retiredExperiments.has(value)) return null;
  const nearCommand = fuzzyChoice(value, SIMULA_COMMAND_NAMES);
  if (nearCommand) return { kind: "command", name: nearCommand };
  const nearExperiment = fuzzyChoice(value, TOY_IDS);
  if (nearExperiment) return { kind: "experiment", id: nearExperiment };
  return null;
}

/**
 * 预算内最像 `value` 的候选，按距离排序。补全兜底与错误提示共用这一条判据 ——
 * 上限是**误差预算**而不是条数：预算外的词摆出来是噪声，不是猜测。
 */
export function nearestChoices(
  value: string,
  choices: readonly string[],
  limit = Number.POSITIVE_INFINITY,
): string[] {
  const folded = value.toLowerCase();
  return choices
    .map((choice) => ({ choice, distance: editDistance(folded, choice.toLowerCase()) }))
    .filter((item) => item.distance <= errorBudget(value))
    .sort((left, right) => left.distance - right.distance || left.choice.localeCompare(right.choice))
    .slice(0, limit)
    .map((item) => item.choice);
}

/**
 * 错误提示里的「你是不是想找」。与 `nearestChoices` 的差别只有一条：离得太远、
 * 预算内一个都没有时也得给几个方向 —— 报错说「没有」等于什么都没说。
 */
export function suggestedChoices(value: string, choices: readonly string[], limit = 3): string[] {
  const nearest = nearestChoices(value, choices, limit);
  if (nearest.length) return nearest;
  const folded = value.toLowerCase();
  return [...choices]
    .sort(
      (left, right) =>
        editDistance(folded, left.toLowerCase()) - editDistance(folded, right.toLowerCase()) ||
        left.localeCompare(right),
    )
    .slice(0, limit);
}

export function isToyId(value: string): value is ToyId {
  return TOY_IDS.includes(value as ToyId);
}

export function toyParameter(id: ToyId, name: string): ToyParameterSpec | undefined {
  return TOY_SPEC_BY_ID[id].parameters.find((parameter) => parameter.name === name);
}

/** 实验合成一个 `simula` 命令时要写出的全部 `--option` 名。 */
export function toyOptionNames(id: ToyId): string[] {
  return [
    ...TOY_COMMON_OPTIONS.map((option) => option.name),
    ...TOY_SPEC_BY_ID[id].parameters.map((parameter) => parameter.name),
  ];
}

export type ToyHelpLine = { text: string; className?: string };

/** 实验清单段：`list` 的全部内容，也是裸 `help` 的第一段。 */
export function toyOptionDescription(p: ToyParameterSpec, value?: string) {
  return (
    ((value && p.valueDescriptions?.[value]) || p.note) +
    (p.default !== undefined ? ` · 默认 ${p.default}` : "") +
    (p.min !== undefined ? ` · 范围 ${p.min}–${p.max}` : "") +
    (p.values && !value ? ` · ${p.values.join(" / ")}` : "")
  );
}
function experimentSection(lines: ToyHelpLine[]): void {
  lines.push({ text: "SIMULA / 模拟器与游戏", className: "term-line term-section" });
  for (const spec of TOY_SPECS)
    lines.push({ text: `  ${spec.id.padEnd(10)} ${spec.description}`, className: "term-line" });
  lines.push({ text: "", className: "term-line" });
  lines.push({ text: `simula <EXPERIMENT> [PRESET] [OPTIONS]`, className: "term-line term-strong" });
  for (const spec of TOY_COMMON_OPTIONS)
    lines.push({ text: `  --${spec.name.padEnd(14)} ${toyOptionDescription(spec)}`, className: "term-line" });
}

export function simulaListLines(): ToyHelpLine[] {
  const lines: ToyHelpLine[] = [];
  experimentSection(lines);
  lines.push({ text: "", className: "term-line" });
  lines.push({ text: "simula help EXPERIMENT · simula help COMMAND", className: "term-line term-dim" });
  return lines;
}

/**
 * help 的唯一渲染器：终端输出与卡内帮助面板都读它，两边不会各长一套格式。
 */
export function simulaHelpLines(topic?: string): ToyHelpLine[] {
  const lines: ToyHelpLine[] = [];
  if (topic) {
    const verb = resolveSimulaVerb(topic);
    if (!verb)
      throw new Error(
        `unknown topic '${topic}'; try ${suggestedChoices(topic, [...TOY_IDS, ...SIMULA_COMMAND_NAMES]).join(", ")}`,
      );
    if (verb.kind === "experiment") {
      const spec = TOY_SPEC_BY_ID[verb.id];
      lines.push({ text: `${spec.id.toUpperCase()} · ${spec.title}`, className: "term-line term-strong" });
      lines.push({ text: `  ${spec.description}` });
      lines.push({ text: `  equation  ${spec.equation}`, className: "term-line ansi-cyan" });
      lines.push({ text: `  method    ${spec.method}`, className: "term-line term-dim" });
      lines.push({ text: `  preset    ${spec.presets.join("  ")}` });
      lines.push({
        text: `  option    ${spec.parameters.map((parameter) => `--${parameter.name}`).join("  ") || "(none)"}`,
      });
      for (const option of [...TOY_COMMON_OPTIONS, ...spec.parameters])
        lines.push({ text: `  --${option.name}  ${toyOptionDescription(option)}` });
      lines.push({ text: `  controls  ${spec.controls}`, className: "term-line term-dim" });
      lines.push({ text: "" });
      lines.push({
        text: `  simula ${spec.id} ${spec.presets[0]} --seed 42`,
        className: "term-line term-dim",
      });
      return lines;
    }
    const spec = SIMULA_COMMAND_BY_NAME[verb.name];
    lines.push({ text: `simula ${spec.usage}`, className: "term-line term-strong" });
    lines.push({ text: `  ${spec.summary}` });
    if (spec.aliases?.length)
      lines.push({ text: `  alias     ${spec.aliases.join("  ")}`, className: "term-line term-dim" });
    if (spec.requiresJob) lines.push({ text: "  需要已有实验在运行", className: "term-line term-dim" });
    for (const example of spec.examples ?? [])
      lines.push({ text: `  $ ${example}`, className: "term-line term-dim" });
    return lines;
  }
  experimentSection(lines);
  lines.push({ text: "", className: "term-line" });
  lines.push({ text: "命令", className: "term-line term-section" });
  for (const spec of SIMULA_COMMANDS)
    lines.push({ text: `  ${spec.usage.padEnd(26)} ${spec.summary}`, className: "term-line" });
  lines.push({ text: "", className: "term-line" });
  lines.push({ text: "simula help EXPERIMENT · simula help COMMAND", className: "term-line term-dim" });
  return lines;
}

export type ToyLaunch = {
  id: ToyId;
  preset: string;
  seed: string;
  quality: ToyQuality;
  initialStep: number;
  parameters: Record<string, ToyParameterValue>;
};

export function parseToyLaunch(
  args: string[],
  seedFallback = String(Date.now()),
  defaults: { quality?: ToyQuality } = {},
): ToyLaunch {
  const rawId = (args.shift() ?? "").toLowerCase(),
    id = resolveToyId(rawId);
  if (!id)
    throw new Error(
      `unknown experiment '${rawId || "(missing)"}'; try ${suggestedChoices(rawId, TOY_IDS).join(", ")}`,
    );
  const spec = TOY_SPEC_BY_ID[id];
  let preset = spec.presets[0];
  if (args[0] && !args[0].startsWith("-")) {
    const rawPreset = args.shift()!;
    const resolved = resolveToyPreset(id, rawPreset);
    if (!resolved)
      throw new Error(
        `unknown ${id} preset '${rawPreset}'; try ${suggestedChoices(rawPreset, spec.presets).join(", ")}`,
      );
    preset = resolved;
  }
  let seed = seedFallback;
  let quality: ToyQuality = defaults.quality ?? "auto";
  let initialStep = 0;
  const parameters: Record<string, ToyParameterValue> = {};
  while (args.length) {
    let option = args.shift()!;
    const short: Record<string, string> = { "-s": "--seed", "-q": "--quality" };
    option = short[option] ?? option;
    let inline: string | undefined;
    const equals = option.indexOf("=");
    if (equals > 2) {
      inline = option.slice(equals + 1);
      option = option.slice(0, equals);
    }
    if (!option.startsWith("--")) throw new Error(`unexpected argument '${option}'`);
    const key = option.slice(2);
    if (!key) throw new Error("empty option");
    const raw = inline ?? args.shift();
    if (raw === undefined || raw.startsWith("--")) throw new Error(`${option} requires a value`);
    const declaration = [...TOY_COMMON_OPTIONS, ...TOY_SPEC_BY_ID[id].parameters].find((p) => p.name === key);
    if (
      declaration?.min !== undefined &&
      (!Number.isFinite(Number(raw)) ||
        Number(raw) < declaration.min ||
        Number(raw) > (declaration.max ?? Infinity))
    )
      throw new Error(`${option}: ${toyOptionDescription(declaration)}`);
    if (key === "seed") seed = raw;
    else if (key === "step") {
      initialStep = Number(raw);
      if (!Number.isInteger(initialStep) || initialStep < 0 || initialStep > 100000)
        throw new Error("--step must be an integer from 0 to 100000");
    } else if (key === "quality") {
      if (raw !== "auto" && raw !== "low" && raw !== "high")
        throw new Error("--quality must be auto, low, or high");
      quality = raw;
    } else {
      const spec = toyParameter(id, key);
      if (!spec)
        throw new Error(
          `unknown ${id} option '--${key}'; try ${suggestedChoices(key, toyOptionNames(id))
            .map((value) => `--${value}`)
            .join(", ")}`,
        );
      const declared = spec.values;
      if (declared && !declared.includes(raw)) throw new Error(`--${key} must be ${declared.join(" or ")}`);
      const parsed: ToyValue =
        raw === "true"
          ? true
          : raw === "false"
            ? false
            : Number.isFinite(Number(raw)) && raw.trim() !== ""
              ? Number(raw)
              : raw;
      // 可重复的选项按出现顺序攒成数组：`--ball A --ball B` 与 `--ball B --ball A` 是
      // 两个不同的场景，顺序必须保住。
      if (spec.repeat) parameters[key] = [...(Array.isArray(parameters[key]) ? parameters[key] : []), parsed];
      else parameters[key] = parsed;
    }
  }
  return { id, preset, seed, quality, initialStep, parameters };
}

export function replayCommand(launch: ToyLaunch, step = 0): string {
  const quote = (value: ToyValue) =>
    typeof value === "string" && /\s|['"\\]/u.test(value) ? JSON.stringify(value) : String(value);
  const options = Object.entries(launch.parameters)
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([key, value]) =>
      (Array.isArray(value) ? value : [value]).flatMap((item) => [`--${key}`, quote(item)]),
    );
  return [
    "simula",
    launch.id,
    launch.preset,
    "--seed",
    quote(launch.seed),
    "--quality",
    launch.quality,
    ...options,
    ...(step ? ["--step", String(step)] : []),
  ].join(" ");
}
