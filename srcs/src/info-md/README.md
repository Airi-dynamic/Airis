# INFO Markdown 工具

## AIRI docs-cli 终端组件

docs 首页终端输入 `info-md` 恢复最近草稿；`info-md plan.md` 恢复同名草稿，没有时新建缓冲区，同名多份时先选择。通过 `:open` 导入本地文件。终端与编辑区共享八种主题：`linux`、`gruvbox`、`tokyo-night`、`rose-pine-dawn`、`industrial`、`ultraviolet`、`blueprint`、`disco`；INFO 文档预览和导出不受终端配色影响。

底部命令栏支持 `:help`、`:open`（`:e`）、`:w`（保存浏览器草稿）、`:copy`（复制 INFO HTML）、`:export`（下载 HTML）、`:compile`、`:preview`、`:source`、`:set` 和 `:q`。按 `Esc`（或 `Ctrl+;`）回到命令栏，输入 `:q` 返回 docs shell；也可直接按 `Ctrl+Z` 挂起并返回。命令栏内按 `Esc` 或空 Enter 继续编辑。`⌘/Ctrl+S` 保存，`⌘/Ctrl+Enter` 复制 INFO 源码，不使用任何功能键。Mac 的 `⌘Z` 保持撤销行为。`:q` 保留当前页面会话里的编辑内容；重新执行 `info-md` 可以继续编辑，关闭或刷新页面前仍需 `:w` 保存；已保存草稿在重启浏览器后仍可恢复。

Ctrl/⌘+Shift+P 打开可搜索命令面板，↑↓ 选择、Enter 执行、Escape 关闭。Alt+1/2/3 切换编辑、预览、源码；Ctrl/⌘+F 查找替换，Ctrl/⌘+G 跳转行号；也可以执行 `:find`、`:line 42`、`:edit`。命令栏支持 ↑↓ 历史和 Tab 补全。无需进入 Vim 模式，鼠标点击、拖选和定位光标正常工作。

docs 中 `help info-md` 和 Tab 补全可以发现此命令。命令中的文件名是草稿名称，不会修改 docs 的源文档。

源码位于 `srcs/src/info-md/`。在仓库根目录完成 `make build ACTION=install` 后，在 `srcs/` 运行 CLI：

```bash
npm run info-md -- plan.md -o /tmp/info-plan.html
```

`converter.js` 和 `cli.js` 分别负责转换和命令行，`web/` 保存交互编辑器。站点通过 `srcs/scripts/page/browser/info-md-runtime.mjs` 将组件内联到首页。主题位于 `srcs/src/shared/terminal/terminal-themes.ts` 和 `srcs/src/styles/terminal/terminal-themes.css`。开发服务器在组件变化后重载页面，编辑前应保存草稿。

把 Markdown 编译成 INFO（Confluence 7.x）可识别的 storage HTML。模块提供：

- 站点首页内嵌的交互编辑器（终端执行 `info-md` 进入）。
- `info-md` CLI，适合批量转换、脚本和文档构建链。
- Mermaid 围栏渲染，图表会转成 PNG Data URI 并直接内联到 HTML，不依赖附件、外链或 INFO 插件。

生成结果不是普通网页源码：表格使用 INFO 的 `relative-table wrapped` 结构，代码、目录、提示框、图片和站内链接使用 Confluence 的 `ac:*` / `ri:*` 标签；样式保持接近 INFO 原生编辑体验。

## 编辑器

在站点首页终端执行 `info-md` 进入，无需安装、服务器或网络。页面、Markdown、Mermaid 图片和剪贴板内容都只在浏览器本地处理。

常用流程：

1. 用 `:open` 导入本地 Markdown，或直接编辑缓冲区。
2. 在右侧确认“效果”；需要排查时切换到“INFO 源码”。
3. 在命令栏执行 `:copy`（或按 `⌘/Ctrl+Enter`）复制 INFO 源码。
4. 在 INFO 页面进入编辑状态，打开 HTML 源代码编辑器，粘贴并保存。

`⌘/Ctrl+S`、`:w` 保存到当前站点的 IndexedDB 草稿库，不触发下载，也不改写导入文件。`:draft list` 列出草稿，`:draft open ID` 恢复，`:draft rm ID` 确认后删除。多标签页保存冲突会另存副本。草稿不跨站点或设备同步，清除浏览器站点数据也会删除草稿；存储不可用时保留编辑内容并报告错误。

`:export md` 下载 Markdown；`:export` 或 `:export html` 下载编译结果。通过文件选择器取得写入权限后，才可用独立的 `:write-file` 写回原文件。剪贴板同样优先使用现代 API，失败时先尝试兼容复制，再失败会打开并全选源码供手动复制。

设置抽屉可调整 INFO 主题、空间 key、表格宽度、换行策略，以及 Mermaid 主题、背景、像素倍率和最大宽度。设置会写回 Markdown 的 `info` front matter，并保留其他字段、顺序和注释。未保存状态显示在底部状态栏，关闭页面前也会提醒。

超过 5 MiB 的结果会显示体积警告，但仍允许复制或下载。任何 Mermaid 语法错误都会显示图表序号、Markdown 行号和原始错误，并阻止复制与 HTML 导出；普通预览会保留出错图表的源码以便修改。

编辑器由站点构建内联：`build-web.mjs` 把 CodeMirror、Markdown、Mermaid 和 CSS 全部打进一份自包含 HTML，再审计其中不存在外部脚本、样式或图片依赖。

## CLI

在 `srcs/` 内经 npm script 调用：

```bash
# 输入文件 → 同名 HTML
npm run info-md -- plan.md

# 指定文件名，并把结果同时放入剪贴板
npm run info-md -- plan.md -o plan.html --copy

# 生成浏览器预览页（不能粘贴到 INFO 源码编辑器）
npm run info-md -- plan.md --format preview

# 递归转换目录中的全部 .md/.markdown
npm run info-md -- ./docs --out-dir ./build

# 把不同路径的文件导出到同一目录
npm run info-md -- ./notes/plan.md ./logs/week.markdown -d ./build
```

CLI 只有检测到 Mermaid 时才启动无头浏览器。Node 版本以项目配置为准。依赖安装会准备 Chrome Headless Shell；若包管理器禁用了安装脚本，可在 `srcs/` 手动执行：

```bash
npx puppeteer browsers install chrome-headless-shell
```

传入目录时，导出结果保留目录下的相对路径。单独传入的文件按文件名导出。没有 Markdown 扩展名的文件会追加 `.html` 或 `.preview.html`。如果目标重名、指向本批输入或已是目录，命令会在转换前报告冲突。

CLI 和网页共用 Mermaid 渲染器。整批渲染成功后，CLI 才逐个替换输出文件。渲染失败会保留已有输出。替换失败时，CLI 会撤销本批已完成的替换，保留导出期间其他人保存的修改。只有整批提交后才会列出成功的文件。

如果进程在替换中途被强制终止，用同一组输出路径重新运行命令。CLI 会先恢复上次未完成的批次，再开始转换。恢复前请保留输出目录里的 `.info-md-*` 文件。不同文件的替换有先后，其他程序若要一次读取整批结果，请等命令成功退出。输出目录所在的文件系统需要支持硬链接。使用 `--stdout` 时不会创建输出文件或恢复记录。

### CLI 参数

```text
info-md <input...> [options]

-o, --output <file>                单文件输出路径
-d, --out-dir <directory>          批量输出目录
-f, --format <format>              storage（默认）或 preview
-t, --theme <theme>                文档风格，见下表（默认 info）
-s, --space <key>                  站内链接的默认空间 key
    --table-width <width>           表格宽度，默认 100%
    --breaks                        普通换行生成 <br/>
    --allow-html                    允许可信 Markdown 中的原始 HTML
    --no-mermaid                    不渲染 Mermaid，保留为代码块
    --mermaid-theme <theme>         default、neutral、dark、forest、base
    --mermaid-background <color>    PNG 背景色
    --mermaid-scale <number>        像素倍率，1–4
    --mermaid-max-width <pixels>    最大逻辑宽度，320–4096
    --copy                          复制单文件结果到剪贴板
    --stdout                        输出到标准输出
    --no-cursor                     移除首尾辅助光标段落
```

配置优先级为“CLI 参数 > front matter > 默认值”。

### 文档风格

站点可在 `config/public/info-themes.json` 中提供额外的风格，字段参见 `converter.js` 中的 `clean`。这些风格作用于 INFO 源码和独立预览，不会改变编辑器外壳的终端主题。设置面板、CLI 参数校验、补全和编译器共用同一份风格注册表。

| 名称        | 用途                             |
| ----------- | -------------------------------- |
| `info`      | 接近 INFO 默认页面的中性蓝灰样式 |
| `clean`     | 留白充足的低饱和青绿样式         |
| `minimal`   | 黑白灰、高密度、近乎无装饰       |
| `editorial` | 暖纸、衬线标题与酒红强调         |
| `blueprint` | 制图纸蓝、等宽标题与清晰结构线   |
| `academic`  | 深绿与米白的研究报告样式         |
| `executive` | 海军蓝与黄铜色的正式汇报样式     |

首次打开编辑器时载入全功能样例，覆盖 front matter、标题层级、目录、链接、列表、任务、表格、五类信息块、引用、Mermaid、代码、附件、换行、脚注、分隔线与默认 HTML 转义。该样例同时作为编译器回归测试，新增语法能力时应同步扩充。

## Front matter

推荐配置：

```yaml
---
title: 页面标题
info:
  theme: info
  space: INF
  tableWidth: 100%
  columnWidths: [12%, 18%, 34%, 36%]
  breaks: false
  mermaid:
    enabled: true
    theme: neutral
    background: "#ffffff"
    scale: 2
    maxWidth: 1200
---
```

`columnWidths` 会生成 `<colgroup>`，适合计划表、参数表等固定列比例的文档。

## Mermaid

使用标准围栏代码块：

````markdown
```mermaid
flowchart LR
  A[阅读文档] --> B[本地构建]
  B --> C[测试环境验证]
  C --> D[上线与观测]
```
````

有效图表最终统一生成：

```html
<p><img src="data:image/png;base64,..." alt="Mermaid 图 1" width="..." height="..." style="..." /></p>
```

默认使用白色背景、`neutral` 主题、2 倍像素密度和 1200px 最大逻辑宽度。输出不包含 Mermaid 源码宏、附件引用或网络图片地址。

## 其他 Markdown 扩展

- 标题、段落、粗体、斜体、删除线、链接、自动链接和脚注
- 有序/无序列表、任务列表、引用、分隔线和 GFM 表格
- 普通围栏代码块，转换为有语言和行号的 Confluence `code` 宏
- `[TOC]` 或 `[[toc]]`，转换为 Confluence 目录宏
- `[!NOTE]`、`[!TIP]`、`[!WARNING]`、`[!IMPORTANT]`、`[!CAUTION]` 提示框
- INFO 站内链接：`[[总体设计]]`、`[[INF:总体设计]]`、`[[INF:总体设计|显示文字]]`

在 Markdown 表格中，站内链接显示文本前的竖线需要转义，例如 `[[INF:总体设计\|查看文档]]`。

普通图片仍沿用原有规则：`![说明](https://...)` 生成远程 `ac:image`；`![说明](diagram.png)` 引用目标页面中同名附件，工具不会自动上传本地图片。

原始 HTML 默认被转义。只有文件完全可信时才应在 CLI 中使用 `--allow-html`。

## 编程接口

共享异步编译接口：

```js
import { compileMarkdown } from "./converter.js";
import { createNodeMermaidRenderer } from "./mermaid-node.js";

const renderMermaid = createNodeMermaidRenderer();
try {
  const result = await compileMarkdown(source, { renderMermaid });
  if (!result.ok) console.error(result.diagnostics);
  else console.log(result.storageHtml, result.previewHtml, result.stats);
} finally {
  await renderMermaid.close();
}
```

同步接口 `convertMarkdownToStorage()` / `convertMarkdownToPreview()` 用于不含 Mermaid 的文档；启用 Mermaid 时使用异步编译接口。

静态产物暴露：

```js
window.InfoMdApp.mount(root, options);
window.InfoMdApp.setMarkdown(source, options);
await window.InfoMdApp.compile();
window.InfoMdApp.getStorageHtml();
window.InfoMdApp.destroy();
```

## 检查导出结果

把编译结果粘贴到 INFO 的 HTML 源代码编辑器并保存，检查中文流程图、表格、提示框、代码宏与站内链接。流程图应仍是可选中、缩放和删除的普通 PNG 图片。
