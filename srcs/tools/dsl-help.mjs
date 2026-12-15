import { readFile } from "node:fs/promises";
import { ACTIVE_DSL_FENCES, isDslFence } from "../plugins/sections/custom-block-fences.mjs";
import { dslNames } from "../src/shared/dsl/dsl-names.mjs";

const names = [...new Set([...Object.keys(dslNames), ...ACTIVE_DSL_FENCES])].filter((lang) =>
  isDslFence({ type: "code", lang, meta: "example" }),
);
const mediaNames = { image: "图片", video: "视频", vedio: "视频（兼容围栏名）" };
const label = (name) => dslNames[name] ?? mediaNames[name] ?? name;
const fixtures = "srcs/playground/dsl/";
const models = fixtures + "reader-models.md";
const gallery = fixtures + "catalog.md";
const review = fixtures + "review.md";
const examples = {
  table: [models, "先写列名，再写每一行的单元格，可以补充行头、分带和源码标注。"],
  mathmatrix: [models, "用围栏中的矩阵行、矩阵名与定界符组织数学表达式。"],
  intervals: [gallery, "先给出时间单位，再为每个对象列出区间和约束。"],
  chronology: [models, "按事件顺序组织条目，可以标注日期与条件分支。"],
  calltree: [models, "按缩进表示调用层级，依次写出调用对象和下级调用。"],
  sequence: [models, "先用 lane 声明参与者，再按消息发生次序写出箭头。"],
  flow: [fixtures + "graph-range/chain-interaction.md", "用 path 声明路径，在路径内写 step 与 link。"],
  scale: [models, "定义数值轴后标出值或区间。"],
  gantt: [fixtures + "graph-range/gantt-interaction.md", "声明时间轴和任务区间，需要分组时再指定轨道。"],
  diagram: [
    fixtures + "graph-range/interaction.md",
    "围栏名后写 topology 或 statechart，再声明有名字的节点和连接。",
  ],
  structure: [models, "声明对象及其成员，并用具名对象写出关联。"],
  ownership: [models, "按层级写出拥有者与其持有对象，再标注借用或跨树引用。"],
  eventmodel: [models, "按阶段组织角色、命令、事件和视图。"],
  quadrant: [gallery, "声明横轴和纵轴，再用带坐标的点表示对象。"],
  fishbone: [gallery, "先写结果，再通过缩进组织主因、细因和说明。"],
  bytelayout: [models, "选择 bytes、bits 或 packed 模式，按位置描述字段和布局边界。"],
  filetree: [models, "按缩进描述文件或目录，并在各项后写说明。"],
  context: [review, "放在所解释的代码块前，声明源码范围或被解释块的身份，再写上下游和执行过程。"],
  details: [gallery, "在围栏名后写顶栏文字，在围栏内写默认折叠的 Markdown 说明。"],
  "inline-app": [gallery, "直接编写 HTML，或用 src 引用 assets/inline-apps 下的静态入口。"],
  section: [review, "section title 写文档标题。编号章节使用 section <层级>；正式稿按覆盖要求填写三段导读。"],
  source: [review, "在生成的 review 文档中声明版本侧和文件范围，正文摘录应与该侧源码一致。"],
  diff: [review, "在生成的 review 文档中分别声明 before 与 after，保留两侧源码和变更行的说明。"],
};

async function readExamples(file, name) {
  const source = await readFile(new URL("../../" + file, import.meta.url), "utf8");
  const matches = [];
  let fence;
  for (const [index, line] of source.split(/\r?\n/u).entries()) {
    if (fence) {
      fence.lines.push(line);
      if (fence.close.test(line)) {
        if (fence.name === name) matches.push(fence);
        fence = undefined;
      }
      continue;
    }
    const opening = /^(?: {0,3})(`{3,}|~{3,})\s*(\S+)(?:\s+.*)?$/u.exec(line);
    if (!opening) continue;
    const [, marker, lang] = opening;
    fence = {
      name: lang,
      line: index + 1,
      close: new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`, "u"),
      lines: [line],
    };
  }
  return matches;
}

function imageHelp() {
  return [
    "博客正文中，普通配图可直接使用 Markdown。图片放在本篇 index.md 所在目录，或其中的子目录。",
    "例如把图片放在 blogs/drafts/<文章 ID>/images/front.webp，在 index.md 里写：",
    "",
    "![商品正面](./images/front.webp)",
    "![安装细节](./images/detail.webp)",
    "",
    "需要指定图片位置或在图片上添加编号时，每张图片写一个 image 围栏。围栏名后的文字用作图片说明。",
    "src 必填。position 可填 default、center 或两个非负缩进值，例如 2ch 4ch。",
    "marks 可选。1@35,60 表示把编号 1 放在距左侧 35%、距顶端 60% 的位置，多个标记以分号分隔。",
    "",
    "```image 安装细节",
    "src: ./images/detail.webp",
    "position: center",
    "marks: 1@35,60; 2@72,40",
    "```",
    "",
    "阅读时点「+」放大图片，再直接拖动图面查看超出的部分。",
    "封面在博客 frontmatter 或 ::: blog 元数据中写 cover: ./images/front.webp 和 cover-alt: 商品正面。",
    "可选 cover-top: 8%，表示从原图高度的 8% 开始显示。0% 对齐顶部，允许 0% 到 50%。",
    "可选 cover-left: 8%，表示从原图宽度的 8% 开始显示。0% 对齐左侧，允许 0% 到 50%。",
    "各字段只在对应方向需要裁切时生效，起点限制在可填满封面的范围内。留空的方向居中。",
    "用 make blog ACTION=preview DRAFTS=1 预览草稿。",
  ].join("\n");
}

const name = process.argv[2]?.trim() ?? "";
if (!name) {
  console.log("Docs DSL\n");
  for (const item of names) console.log(`  ${item.padEnd(13)} ${label(item)}`);
  console.log(
    "\n用 make help TOPIC=dsl DSL=<围栏名> 查看写法和示例。\n博客配图：make help TOPIC=dsl DSL=image",
  );
} else if (!names.includes(name)) {
  console.error(`未知 DSL「${name}」。用 make help TOPIC=dsl 查看当前围栏名。`);
  process.exitCode = 2;
} else {
  console.log(`${name}  ${label(name)}\n`);
  if (name === "image") {
    console.log(imageHelp());
  } else if (name === "video" || name === "vedio") {
    console.log(
      `src 填相对路径、站点根路径或 HTTP(S) 地址。position 可填 default、center 或两个非负缩进值。博客中的本地文件放在本篇文章目录。\n\n~~~${name} 安装过程\nsrc: ./videos/install.mp4\nposition: center\n~~~`,
    );
  } else {
    const [file, usage] = examples[name] ?? [gallery, ""];
    const matches = await readExamples(file, name);
    const shortest = matches.reduce(
      (best, sample) => (!best || sample.lines.length < best.lines.length ? sample : best),
      undefined,
    );
    const selected = name === "section" ? matches.slice(0, 2) : shortest ? [shortest] : [];
    if (usage) console.log(usage);
    if (!selected.length) console.log(`当前的 ${file} 中没有 ${name} 示例。`);
    for (const sample of selected)
      console.log(`\n${sample.lines.join("\n")}\n示例来源 ${file}:${sample.line}`);
  }
}
