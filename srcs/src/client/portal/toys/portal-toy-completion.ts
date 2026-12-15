import type { CompletionKind, PortalLocale } from "../portal-command-registry";
import {
  resolveSimulaVerb,
  resolveToyId,
  SIMULA_COMMAND_BY_NAME,
  SIMULA_COMMANDS,
  TOY_COMMON_OPTIONS,
  TOY_SPEC_BY_ID,
  TOY_SPECS,
  toyOptionNames,
  toyOptionDescription,
  toyParameter,
  type SimulaCommandSpec,
  type ToySpec,
} from "./portal-toy-registry";

export type ToyCompletion = { value: string; kind: CompletionKind; description: string };

const text = (locale: PortalLocale, zh: string, en: string, jp: string): string => ({ zh, en, jp })[locale];

/**
 * 实验语法（实验名、预设、子命令、`--option` 面）由本模块独占；门户补全引擎只按
 * registry 的 `completion.toys` 标志把整批候选并入通用候选池，不解析玩具语法。
 *
 * 候选全部从 `SIMULA_COMMANDS` / `TOY_SPECS` 两张表推出来，位置也按表的
 * `args[].kind` 走 —— 加一个子命令或一个实验不需要碰这个文件。
 */
export function toyCompletionCandidates(
  tokens: string[],
  current: string,
  beforeCursor: string,
  locale: PortalLocale,
  context: { scenes?: readonly string[] } = {},
): ToyCompletion[] {
  const values: ToyCompletion[] = [];
  const add = (value: string, kind: CompletionKind, description: string) =>
    values.push({ value, kind, description });
  const addExperiment = (spec: ToySpec) => add(spec.id, "arg", spec.description);
  const addCommand = (spec: SimulaCommandSpec) => add(spec.name, "arg", spec.summary);

  // 光标后的空格不会产生空 token，所以「正在补第几个词」必须自己算：有尾随空格时
  // 待补的是下一个词。少了这一步，`simula audio ` 会被当成还在补第一格。
  const trailing = /\s$/u.test(beforeCursor);
  const argument = tokens.length - (trailing ? 0 : 1);
  // `simula` 之后的第一格：实验名与子命令同一个池子。
  if (argument <= 1) {
    TOY_SPECS.forEach(addExperiment);
    SIMULA_COMMANDS.forEach(addCommand);
    return values;
  }

  const verb = resolveSimulaVerb(tokens[1] ?? "");
  if (verb?.kind === "command") {
    /* 每格只出**这一格**的候选：`simula scene ` 该给动作名而不是文件名，反过来也一样。
       token 0 是 `simula`、1 是子命令，所以第 n 格参数对应 token n+2。 */
    const args = SIMULA_COMMAND_BY_NAME[verb.name].args ?? [];
    args.forEach((spec, index) => {
      if (index + 2 !== argument) return;
      if (spec.kind === "topic") {
        TOY_SPECS.forEach(addExperiment);
        SIMULA_COMMANDS.forEach(addCommand);
      } else if (spec.kind === "toggle")
        ["on", "off"].forEach((item) => add(item, "arg", text(locale, "开关值", "toggle", "切替値")));
      else if (spec.kind === "scene-file") {
        /* 场景文件名只有存储知道（它们是用户建的），调用方传进来 —— 本模块不碰浏览器存储。
           `scenes` 与门户其余各处同一个约定：**带扩展名的文件名**（`ls scenes/` 印的就是它）。 */
        for (const name of context.scenes ?? [])
          add(name, "path", text(locale, "场景文件", "scene file", "シーンファイル"));
      } else if (spec.kind === "literal" || spec.kind === "preset") {
        const fromScene = spec.kind === "preset";
        const description = fromScene
          ? text(locale, "内置场景", "built-in scene", "組み込みシーン")
          : text(locale, "子命令", "subcommand", "サブコマンド");
        for (const item of spec.values ?? []) add(item, "arg", description);
      }
    });
    return values;
  }

  const experiment = verb?.kind === "experiment" ? verb.id : resolveToyId(tokens[1] ?? "");
  if (!experiment) return values;

  // 上一格若是声明过取值面的选项，下一格就补它的值（`--dimension ` → 2 / 3）。
  const equal = tokens.at(-1)?.startsWith("--") && tokens.at(-1)?.includes("=");
  const previous = (
    equal ? tokens.at(-1)!.split("=")[0] : ((trailing ? tokens.at(-1) : tokens.at(-2)) ?? "")
  ).replace(/^--/u, "");
  const declared = [...TOY_COMMON_OPTIONS, ...TOY_SPEC_BY_ID[experiment].parameters].find(
    (option) => option.name === previous,
  );
  if (declared?.values) {
    declared.values.forEach((item) => add(item, "arg", toyOptionDescription(declared, item)));
    return values;
  }

  if (argument <= 2 && !current.startsWith("-")) {
    TOY_SPEC_BY_ID[experiment].presets.forEach((item) =>
      add(item, "arg", text(locale, "模型预设", "model preset", "モデルプリセット")),
    );
  }
  toyOptionNames(experiment).forEach((item) =>
    add(
      `--${item}`,
      "opt",
      toyOptionDescription(
        [...TOY_COMMON_OPTIONS, ...TOY_SPEC_BY_ID[experiment].parameters].find((p) => p.name === item) || {
          name: item,
          note: item,
        },
      ),
    ),
  );
  if (toyParameter(experiment, "dimension")) {
    add("--3d", "opt", text(locale, "启用三维模型", "enable 3D model", "3D モデルを有効化"));
    add("--2d", "opt", text(locale, "启用二维模型", "enable 2D model", "2D モデルを有効化"));
  }
  return values;
}
