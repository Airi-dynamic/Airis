import { escapeHtml, escapeHtml as escapeAttribute } from "../shared/escape-html.mjs";
import siteThemes from "../../../config/public/info-themes.json" with { type: "json" };
import MarkdownIt from "markdown-it";
import footnote from "markdown-it-footnote";
import YAML from "yaml";

/**
 * The one source of truth for exported-document styles.  Keep these tokens
 * independent from the editor's terminal chrome: they describe the page that
 * is pasted into INFO and the standalone preview.
 */
export const INFO_THEMES = Object.freeze({
  info: {
    label: "INFO 原生",
    description: "接近 INFO 默认页面的中性蓝灰样式。",
    accent: "#0052cc",
    heading: "#172b4d",
    text: "#2f3134",
    muted: "#6b778c",
    border: "#dfe1e6",
    borderStrong: "#b3bac5",
    page: "#f5f6f7",
    surface: "#ffffff",
    tableHeader: "#f4f5f7",
    tableStripe: "#fafbfc",
    codeBackground: "#f4f5f7",
    codeText: "#c7254e",
    preBackground: "#f4f5f7",
    preText: "#253858",
    quoteBackground: "#f5fbfe",
    quoteText: "#4b4f53",
    headingRule: "bottom",
    radius: 3,
    bodyFont: '-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif',
    headingFont: "inherit",
    headingWeight: 600,
  },
  ...siteThemes,
  clean: {
    label: "Clean",
    description: "留白充足、低饱和青绿的轻量阅读样式。",
    accent: "#0f766e",
    heading: "#173f3b",
    text: "#263b39",
    muted: "#637b78",
    border: "#d8e4e2",
    borderStrong: "#9bb9b5",
    page: "#f4f8f7",
    surface: "#ffffff",
    tableHeader: "#edf5f3",
    tableStripe: "#f9fcfb",
    codeBackground: "#edf5f3",
    codeText: "#9b3f5f",
    preBackground: "#173f3b",
    preText: "#e8f4f2",
    quoteBackground: "#f1f8f6",
    quoteText: "#365651",
    headingRule: "none",
    radius: 9,
    bodyFont: '-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif',
    headingFont: "inherit",
    headingWeight: 600,
  },
  minimal: {
    label: "Minimal",
    description: "黑白灰、高密度、近乎无装饰的排版。",
    accent: "#202124",
    heading: "#111111",
    text: "#252525",
    muted: "#686868",
    border: "#d5d5d5",
    borderStrong: "#8c8c8c",
    page: "#f3f3f3",
    surface: "#ffffff",
    tableHeader: "#eeeeee",
    tableStripe: "#ffffff",
    codeBackground: "#f1f1f1",
    codeText: "#333333",
    preBackground: "#202124",
    preText: "#f5f5f5",
    quoteBackground: "#f7f7f7",
    quoteText: "#444444",
    headingRule: "bottom",
    radius: 0,
    bodyFont: 'Arial,"PingFang SC","Microsoft YaHei",sans-serif',
    headingFont: "inherit",
    headingWeight: 700,
  },
  editorial: {
    label: "Editorial",
    description: "暖纸、衬线标题与酒红强调的长文风格。",
    accent: "#8f3d52",
    heading: "#4b2933",
    text: "#3d3531",
    muted: "#756a64",
    border: "#ded2c6",
    borderStrong: "#b9a797",
    page: "#eee7dc",
    surface: "#fffdf8",
    tableHeader: "#eee2d4",
    tableStripe: "#faf5ed",
    codeBackground: "#f2e9df",
    codeText: "#7b3045",
    preBackground: "#3b3030",
    preText: "#f7eee4",
    quoteBackground: "#f8eee8",
    quoteText: "#59463f",
    headingRule: "left",
    radius: 2,
    bodyFont: 'Georgia,"Noto Serif SC","Songti SC",serif',
    headingFont: 'Georgia,"Noto Serif SC","Songti SC",serif',
    headingWeight: 600,
  },
  blueprint: {
    label: "Blueprint",
    description: "制图纸蓝、等宽标题与清晰结构线。",
    accent: "#1f5fbf",
    heading: "#173f79",
    text: "#263b55",
    muted: "#5f7692",
    border: "#b9cce4",
    borderStrong: "#6f91ba",
    page: "#edf4fb",
    surface: "#fafdff",
    tableHeader: "#dfeafa",
    tableStripe: "#f1f7fd",
    codeBackground: "#e5eef9",
    codeText: "#7541a3",
    preBackground: "#102f55",
    preText: "#e8f3ff",
    quoteBackground: "#eaf3fc",
    quoteText: "#294d75",
    headingRule: "left",
    radius: 0,
    bodyFont: '-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif',
    headingFont: 'ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace',
    headingWeight: 650,
  },
  academic: {
    label: "Academic",
    description: "深绿与米白构成的克制研究报告样式。",
    accent: "#386c5b",
    heading: "#264a3e",
    text: "#303a35",
    muted: "#68756e",
    border: "#cfd8d1",
    borderStrong: "#8ea399",
    page: "#f1f2ed",
    surface: "#fffef9",
    tableHeader: "#e4ebe5",
    tableStripe: "#f7f8f3",
    codeBackground: "#edf0e9",
    codeText: "#6d3c58",
    preBackground: "#23382f",
    preText: "#edf5ee",
    quoteBackground: "#f0f4ed",
    quoteText: "#405148",
    headingRule: "bottom",
    radius: 4,
    bodyFont: 'Georgia,"Noto Serif SC","Songti SC",serif',
    headingFont: "inherit",
    headingWeight: 600,
  },
  executive: {
    label: "Executive",
    description: "海军蓝与黄铜色的正式汇报样式。",
    accent: "#9a6b18",
    heading: "#172b4d",
    text: "#263142",
    muted: "#667085",
    border: "#d4d8df",
    borderStrong: "#929baa",
    page: "#eef0f3",
    surface: "#ffffff",
    tableHeader: "#e8edf4",
    tableStripe: "#faf8f2",
    codeBackground: "#f3efe4",
    codeText: "#704c12",
    preBackground: "#15243b",
    preText: "#f4ead1",
    quoteBackground: "#faf6e9",
    quoteText: "#4d493e",
    headingRule: "left",
    radius: 3,
    bodyFont: '-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif',
    headingFont: "inherit",
    headingWeight: 700,
  },
});

const THEMES = INFO_THEMES;

export const DEFAULT_OPTIONS = Object.freeze({
  theme: "info",
  space: "",
  tableWidth: "100%",
  breaks: false,
  allowHtml: false,
  mermaid: Object.freeze({
    enabled: true,
    theme: "neutral",
    background: "#ffffff",
    scale: 2,
    maxWidth: 1200,
  }),
});

const LANGUAGE_ALIASES = {
  bash: "bash",
  c: "c",
  cpp: "cpp",
  "c++": "cpp",
  css: "css",
  diff: "diff",
  go: "go",
  golang: "go",
  html: "html/xml",
  java: "java",
  javascript: "javascript",
  js: "javascript",
  json: "javascript",
  kotlin: "kotlin",
  markdown: "none",
  md: "none",
  plaintext: "none",
  python: "python",
  py: "python",
  ruby: "ruby",
  rust: "rust",
  sh: "bash",
  shell: "bash",
  sql: "sql",
  text: "none",
  ts: "javascript",
  typescript: "javascript",
  xml: "html/xml",
  yaml: "yaml",
  yml: "yaml",
};

const MERMAID_THEMES = new Set(["default", "neutral", "dark", "forest", "base"]);

export function parseFrontMatter(source) {
  const match = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
  if (!match) return { attributes: {}, body: source, bodyLineOffset: 0 };
  let attributes;
  try {
    attributes = YAML.parse(match[1]) ?? {};
  } catch (error) {
    throw new Error(`YAML front matter 格式错误: ${error.message}`, { cause: error });
  }
  return {
    attributes,
    body: source.slice(match[0].length),
    bodyLineOffset: match[0].split(/\r?\n/).length - 1,
  };
}

function getInfoOptions(attributes) {
  return attributes.info && typeof attributes.info === "object" ? attributes.info : {};
}

function compactObject(value) {
  return Object.fromEntries(Object.entries(value || {}).filter(([, entry]) => entry !== undefined));
}

export function resolveOptions(source, overrides = {}) {
  const { attributes } = parseFrontMatter(source);
  const frontMatter = getInfoOptions(attributes);
  const overrideValues = compactObject(overrides);
  const options = {
    ...DEFAULT_OPTIONS,
    ...compactObject(frontMatter),
    ...overrideValues,
    mermaid: {
      ...DEFAULT_OPTIONS.mermaid,
      ...compactObject(frontMatter.mermaid),
      ...(typeof overrideValues.mermaid === "object" ? compactObject(overrideValues.mermaid) : {}),
    },
  };
  if (overrideValues.mermaid === false) options.mermaid.enabled = false;
  if (!THEMES[options.theme])
    throw new Error(`未知主题“${options.theme}”，可选值：${Object.keys(THEMES).join(", ")}`);
  if (!MERMAID_THEMES.has(options.mermaid.theme))
    throw new Error(`未知 Mermaid 主题“${options.mermaid.theme}”，可选值：${[...MERMAID_THEMES].join(", ")}`);
  const scale = Number(options.mermaid.scale);
  const maxWidth = Number(options.mermaid.maxWidth);
  if (!Number.isFinite(scale) || scale < 1 || scale > 4) throw new Error("Mermaid scale 必须在 1 到 4 之间");
  if (!Number.isFinite(maxWidth) || maxWidth < 320 || maxWidth > 4096)
    throw new Error("Mermaid maxWidth 必须在 320 到 4096 之间");
  options.mermaid.scale = scale;
  options.mermaid.maxWidth = Math.round(maxWidth);
  return options;
}

export function updateInfoFrontMatter(source, values) {
  const match = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
  let document;
  try {
    document = match ? YAML.parseDocument(match[1], { keepSourceTokens: true }) : new YAML.Document({});
    if (document.errors.length) throw document.errors[0];
  } catch (error) {
    throw new Error(`YAML front matter 格式错误: ${error.message}`, { cause: error });
  }
  const body = match ? source.slice(match[0].length) : source;
  for (const [key, value] of Object.entries(values || {})) {
    if (key === "mermaid" && value && typeof value === "object") {
      for (const [mermaidKey, mermaidValue] of Object.entries(value))
        document.setIn(["info", "mermaid", mermaidKey], mermaidValue);
    } else {
      document.setIn(["info", key], value);
    }
  }
  return `---\n${document.toString().trimEnd()}\n---\n\n${body.replace(/^\s*\r?\n/, "")}`;
}

function cdata(value) {
  return String(value).replaceAll("]]>", "]]]]><![CDATA[>");
}

function byteLength(value) {
  return new TextEncoder().encode(value).byteLength;
}

function dataUriBytes(dataUri) {
  const encoded = String(dataUri).split(",", 2)[1] || "";
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((encoded.length * 3) / 4) - padding);
}

function addClass(token, className) {
  const existing = token.attrGet("class");
  token.attrSet("class", existing ? `${existing} ${className}` : className);
}

function wikiLinkPlugin(md, defaultSpace, renderLink) {
  md.inline.ruler.before("link", "info_wikilink", (state, silent) => {
    const start = state.pos;
    if (state.src.slice(start, start + 2) !== "[[") return false;
    const end = state.src.indexOf("]]", start + 2);
    if (end < 0) return false;
    const raw = state.src.slice(start + 2, end).trim();
    if (!raw || raw.toLowerCase() === "toc") return false;
    if (!silent) {
      const [targetPart, labelPart] = raw.split("|", 2);
      const separator = targetPart.indexOf(":");
      const space = separator > 0 ? targetPart.slice(0, separator).trim() : defaultSpace;
      const title = (separator > 0 ? targetPart.slice(separator + 1) : targetPart).trim();
      const token = state.push("info_wikilink", "", 0);
      token.meta = { title, space, label: labelPart?.trim() || "" };
    }
    state.pos = end + 2;
    return true;
  });
  md.renderer.rules.info_wikilink =
    renderLink ||
    ((tokens, index) => {
      const { title, space, label } = tokens[index].meta;
      const spaceAttribute = space ? ` ri:space-key="${escapeAttribute(space)}"` : "";
      const body = label ? `<ac:link-body>${escapeHtml(label)}</ac:link-body>` : "";
      return `<ac:link><ri:page ri:content-title="${escapeAttribute(title)}"${spaceAttribute}/>${body}</ac:link>`;
    });
}

function tocPlugin(md, renderToc = () => '<ac:structured-macro ac:name="toc"/>') {
  md.block.ruler.before("paragraph", "info_toc", (state, startLine, endLine, silent) => {
    const start = state.bMarks[startLine] + state.tShift[startLine];
    const end = state.eMarks[startLine];
    if (!/^\s*(?:\[TOC\]|\[\[toc\]\])\s*$/i.test(state.src.slice(start, end))) return false;
    if (silent) return true;
    const token = state.push("info_toc", "", 0);
    token.block = true;
    token.map = [startLine, startLine + 1];
    state.line = startLine + 1;
    return true;
  });
  md.renderer.rules.info_toc = renderToc;
}

function enhanceTokens(md) {
  md.core.ruler.after("inline", "info_enhance_tokens", (state) => {
    for (let index = 0; index < state.tokens.length; index += 1) {
      const token = state.tokens[index];
      if (token.type === "blockquote_open") {
        const inline = state.tokens.slice(index + 1, index + 4).find((item) => item.type === "inline");
        const match = inline?.content.match(/^\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]\s*/i);
        token.meta = { kind: match?.[1]?.toUpperCase() || "QUOTE" };
        if (match) {
          inline.content = inline.content.slice(match[0].length);
          inline.children = md.parseInline(inline.content, state.env)[0]?.children ?? [];
        }
      }
      if (token.type === "inline" && /^\[[ xX]\]\s+/.test(token.content)) {
        const checked = /^\[[xX]\]/.test(token.content);
        token.content = token.content.replace(/^\[[ xX]\]\s+/, `${checked ? "☑" : "☐"} `);
        token.children = md.parseInline(token.content, state.env)[0]?.children ?? [];
        const listItem = state.tokens
          .slice(Math.max(0, index - 2), index)
          .find((item) => item.type === "list_item_open");
        if (listItem) addClass(listItem, "task-list-item");
      }
    }
  });
}

function mermaidBlocks(body) {
  return new MarkdownIt({ html: false })
    .parse(body, {})
    .filter(
      (token) => token.type === "fence" && token.info.trim().split(/\s+/u)[0].toLowerCase() === "mermaid",
    )
    .map((token, index) => ({ index, source: token.content.replace(/\n$/u, ""), map: token.map || [0, 0] }));
}

function mermaidImage(result, index, storage = true) {
  const alt = escapeAttribute(result.alt || `Mermaid 图 ${index + 1}`);
  const dimensions = `${result.width ? ` width="${Math.round(result.width)}"` : ""}${result.height ? ` height="${Math.round(result.height)}"` : ""}`;
  const image = `<img src="${escapeAttribute(result.dataUri)}" alt="${alt}"${dimensions} style="display: block; max-width: 100%; height: auto; margin: 16px auto;"/>`;
  return storage
    ? `<p>${image}</p>\n`
    : `<figure class="mermaid-figure">${image}<figcaption>${alt}</figcaption></figure>\n`;
}

function headingDecoration(theme, level) {
  if (level !== 2 || theme.headingRule === "none") return "";
  if (theme.headingRule === "left") return ` border-left: 4px solid ${theme.accent}; padding-left: 10px;`;
  return ` border-bottom: 1px solid ${theme.borderStrong}; padding-bottom: 6px;`;
}

function createStorageMarkdown(options = {}, diagrams = []) {
  const theme = THEMES[options.theme];
  const md = new MarkdownIt({
    html: Boolean(options.allowHtml),
    linkify: true,
    typographer: false,
    breaks: Boolean(options.breaks),
  }).use(footnote);
  wikiLinkPlugin(md, options.space || "");
  tocPlugin(md);
  enhanceTokens(md);
  let diagramIndex = 0;
  const defaultLinkOpen =
    md.renderer.rules.link_open ||
    ((tokens, index, rendererOptions, env, renderer) => renderer.renderToken(tokens, index, rendererOptions));
  md.renderer.rules.link_open = (tokens, index, rendererOptions, env, renderer) => {
    tokens[index].attrSet("style", `color: ${theme.accent}; text-decoration: none;`);
    return defaultLinkOpen(tokens, index, rendererOptions, env, renderer);
  };
  md.renderer.rules.heading_open = (tokens, index) => {
    const tag = tokens[index].tag;
    const level = Number(tag.slice(1));
    const size = { 1: 28, 2: 22, 3: 18, 4: 16, 5: 14, 6: 13 }[level];
    const decoration = headingDecoration(theme, level);
    return `<${tag} style="color: ${theme.heading}; font-family: ${escapeAttribute(theme.headingFont)}; font-size: ${size}px; font-weight: ${theme.headingWeight}; line-height: 1.35; margin: ${level === 1 ? "24px" : "20px"} 0 10px;${decoration}">`;
  };
  md.renderer.rules.heading_close = (tokens, index) => `</${tokens[index].tag}>\n`;
  md.renderer.rules.paragraph_open = (tokens, index) =>
    tokens[index].hidden ? "" : '<p style="line-height: 1.7; margin: 8px 0;">';
  md.renderer.rules.bullet_list_open = () => '<ul style="line-height: 1.7; margin: 8px 0;">';
  md.renderer.rules.ordered_list_open = (tokens, index) => {
    const start = tokens[index].attrGet("start");
    return `<ol${start ? ` start="${escapeAttribute(start)}"` : ""} style="line-height: 1.7; margin: 8px 0;">`;
  };
  md.renderer.rules.list_item_open = (tokens, index) => {
    const className = tokens[index].attrGet("class");
    return `<li${className ? ` class="${escapeAttribute(className)}"` : ""} style="margin: 4px 0;">`;
  };
  md.renderer.rules.table_open = () => {
    const columns =
      Array.isArray(options.columnWidths) && options.columnWidths.length
        ? `<colgroup>${options.columnWidths.map((width) => `<col style="width: ${escapeAttribute(width)};"/>`).join("")}</colgroup>\n`
        : "";
    return `<table class="relative-table wrapped" style="width: ${escapeAttribute(options.tableWidth)}; border-collapse: collapse; margin: 14px 0;">\n${columns}`;
  };
  md.renderer.rules.thead_open = () => "<tbody>\n";
  md.renderer.rules.thead_close = () => "";
  md.renderer.rules.tbody_open = () => "";
  md.renderer.rules.th_open = (tokens, index) => {
    const alignment = tokens[index].attrGet("style") || "text-align: left;";
    return `<th style="background: ${theme.tableHeader}; border: 1px solid ${theme.borderStrong}; color: ${theme.heading}; font-weight: ${theme.headingWeight}; padding: 9px 11px; ${escapeAttribute(alignment)}">`;
  };
  md.renderer.rules.td_open = (tokens, index) => {
    const alignment = tokens[index].attrGet("style") || "";
    let rowNumber = 0;
    for (let cursor = index - 1; cursor >= 0 && tokens[cursor].type !== "tbody_open"; cursor -= 1)
      if (tokens[cursor].type === "tr_open") rowNumber += 1;
    const stripe = rowNumber % 2 === 1 ? ` background: ${theme.tableStripe};` : "";
    return `<td style="border: 1px solid ${theme.border}; padding: 9px 11px; vertical-align: top; overflow-wrap: break-word;${stripe} ${escapeAttribute(alignment)}">`;
  };
  md.renderer.rules.code_inline = (tokens, index) =>
    `<code style="background: ${theme.codeBackground}; border-radius: ${theme.radius}px; color: ${theme.codeText}; padding: 2px 5px;">${escapeHtml(tokens[index].content)}</code>`;
  md.renderer.rules.fence = (tokens, index) => {
    const token = tokens[index];
    const requested = token.info.trim().split(/\s+/u)[0].toLowerCase();
    if (requested === "mermaid" && options.mermaid.enabled) {
      const current = diagramIndex++;
      return mermaidImage(diagrams[current], current, true);
    }
    const language = LANGUAGE_ALIASES[requested] || (requested === "mermaid" ? "none" : requested) || "none";
    const title = token.info.trim().slice(requested.length).trim();
    const titleParameter = title ? `<ac:parameter ac:name="title">${escapeHtml(title)}</ac:parameter>` : "";
    return `<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">${escapeHtml(language)}</ac:parameter><ac:parameter ac:name="theme">Confluence</ac:parameter><ac:parameter ac:name="linenumbers">true</ac:parameter>${titleParameter}<ac:plain-text-body><![CDATA[${cdata(token.content.replace(/\n$/u, ""))}]]></ac:plain-text-body></ac:structured-macro>\n`;
  };
  md.renderer.rules.code_block = md.renderer.rules.fence;
  const panelKinds = { NOTE: "info", TIP: "tip", WARNING: "warning", IMPORTANT: "note", CAUTION: "warning" };
  md.renderer.rules.blockquote_open = (tokens, index) => {
    const kind = tokens[index].meta?.kind || "QUOTE";
    return kind === "QUOTE"
      ? `<ac:structured-macro ac:name="panel"><ac:parameter ac:name="borderColor">${theme.accent}</ac:parameter><ac:parameter ac:name="bgColor">${theme.quoteBackground}</ac:parameter><ac:rich-text-body>`
      : `<ac:structured-macro ac:name="${panelKinds[kind]}"><ac:rich-text-body>`;
  };
  md.renderer.rules.blockquote_close = () => "</ac:rich-text-body></ac:structured-macro>\n";
  md.renderer.rules.image = (tokens, index) => {
    const token = tokens[index];
    const src = token.attrGet("src") || "";
    const caption = token.attrGet("title") || token.content || "";
    const captionAttribute = caption ? ` ac:alt="${escapeAttribute(caption)}"` : "";
    if (/^https?:\/\//i.test(src))
      return `<ac:image ac:align="center"${captionAttribute}><ri:url ri:value="${escapeAttribute(src)}"/></ac:image>`;
    const filename = src.split("/").pop() || src;
    return `<ac:image ac:align="center"${captionAttribute}><ri:attachment ri:filename="${escapeAttribute(filename)}"/></ac:image>`;
  };
  md.renderer.rules.hr = () =>
    `<hr style="border: 0; border-top: 1px solid ${theme.border}; margin: 20px 0;"/>\n`;
  md.renderer.rules.hardbreak = () => "<br/>\n";
  md.renderer.rules.softbreak = () => (options.breaks ? "<br/>\n" : "\n");
  return md;
}

function renderStorage(body, options, diagrams = []) {
  const rendered = createStorageMarkdown(options, diagrams).render(body).trim();
  const cursor = '<p class="auto-cursor-target"><br/></p>';
  return `${cursor}\n${rendered}\n${cursor}\n`;
}

function createPreviewMarkdown(options, diagrams = []) {
  const md = new MarkdownIt({
    html: Boolean(options.allowHtml),
    linkify: true,
    breaks: Boolean(options.breaks),
  }).use(footnote);
  wikiLinkPlugin(md, options.space || "", (tokens, index) => {
    const { title, space, label } = tokens[index].meta;
    const hint = space ? `${space}: ${title}` : title;
    return `<span class="internal-link" title="INFO 站内页面：${escapeAttribute(hint)}">${escapeHtml(label || title)}</span>`;
  });
  tocPlugin(md, () => '<nav class="toc-placeholder">目录将在 INFO 页面中自动生成</nav>');
  enhanceTokens(md);
  md.renderer.rules.blockquote_open = (tokens, index) =>
    `<blockquote data-kind="${escapeAttribute(tokens[index].meta?.kind || "QUOTE")}">`;
  md.renderer.rules.table_open = () => {
    const columns = options.columnWidths?.length
      ? `<colgroup>${options.columnWidths.map((width) => `<col style="width: ${escapeAttribute(width)};"/>`).join("")}</colgroup>`
      : "";
    return `<table style="width: ${escapeAttribute(options.tableWidth)};">${columns}`;
  };
  md.renderer.rules.image = (tokens, index) => {
    const token = tokens[index];
    const src = token.attrGet("src") || "";
    const alt = token.content || token.attrGet("title") || src;
    if (/^https?:\/\//i.test(src))
      return `<img src="${escapeAttribute(src)}" alt="${escapeAttribute(alt)}"/>`;
    const filename = src.split("/").pop() || src;
    return `<span class="attachment-placeholder" role="img" aria-label="附件：${escapeAttribute(alt)}"><strong>ATTACHMENT</strong><span>${escapeHtml(filename)}</span><small>${escapeHtml(alt)}</small></span>`;
  };
  let diagramIndex = 0;
  const defaultFence = md.renderer.rules.fence?.bind(md.renderer);
  md.renderer.rules.fence = (tokens, index, rendererOptions, env, renderer) => {
    const requested = tokens[index].info.trim().split(/\s+/u)[0].toLowerCase();
    if (requested !== "mermaid" || !options.mermaid.enabled)
      return defaultFence(tokens, index, rendererOptions, env, renderer);
    const current = diagramIndex++;
    const result = diagrams[current];
    if (result?.dataUri) return mermaidImage(result, current, false);
    return `<section class="mermaid-error"><strong>Mermaid 图 ${current + 1} 渲染失败</strong><pre><code>${escapeHtml(tokens[index].content)}</code></pre></section>`;
  };
  return md;
}

function renderPreview(body, attributes, options, diagrams = []) {
  const theme = THEMES[options.theme];
  const title = attributes.title || "Markdown 预览";
  const content = createPreviewMarkdown(options, diagrams).render(body);
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(title)}</title><style>
:root{color-scheme:light;--accent:${theme.accent};--heading:${theme.heading};--text:${theme.text};--muted-text:${theme.muted};--border:${theme.border};--border-strong:${theme.borderStrong};--table-head:${theme.tableHeader};--table-stripe:${theme.tableStripe};--code-bg:${theme.codeBackground};--code-text:${theme.codeText};--pre-bg:${theme.preBackground};--pre-text:${theme.preText};--quote-bg:${theme.quoteBackground};--quote-text:${theme.quoteText};--radius:${theme.radius}px}
*{box-sizing:border-box}body{margin:0;background:${theme.page};color:var(--text);font:15px/1.72 ${theme.bodyFont}}
article{width:min(960px,100%);min-height:100vh;margin:0 auto;padding:28px 32px;background:${theme.surface}}
h1,h2,h3,h4,h5,h6{color:var(--heading);font-family:${theme.headingFont};font-weight:${theme.headingWeight};line-height:1.35;margin:20px 0 10px}h1{font-size:28px;margin-top:24px}h2{font-size:22px;${theme.headingRule === "bottom" ? "border-bottom:1px solid var(--border-strong);padding-bottom:6px" : theme.headingRule === "left" ? "border-left:4px solid var(--accent);padding-left:10px" : ""}}h3{font-size:18px}h4{font-size:16px}h5{font-size:14px}h6{font-size:13px}p{margin:8px 0}li{margin:4px 0}a,.internal-link{color:var(--accent);text-decoration:none}
table{width:100%;border-collapse:collapse;margin:18px 0}th,td{border:1px solid var(--border);padding:9px 11px;text-align:left;vertical-align:top}th{background:var(--table-head);border-color:var(--border-strong);color:var(--heading)}tbody tr:nth-child(even){background:var(--table-stripe)}
code{background:var(--code-bg);border-radius:var(--radius);padding:2px 5px;color:var(--code-text)}pre{overflow:auto;background:var(--pre-bg);color:var(--pre-text);border:1px solid var(--border-strong);border-radius:var(--radius);padding:12px 16px;line-height:1.55}pre code{background:transparent;color:inherit;padding:0}
blockquote{margin:14px 0;padding:9px 16px;border-left:4px solid var(--accent);background:var(--quote-bg);color:var(--quote-text)}.internal-link{border-bottom:1px dashed var(--accent);cursor:help}.toc-placeholder{margin:16px 0;padding:10px 14px;border:1px dashed var(--border-strong);border-radius:var(--radius);color:var(--muted-text);background:var(--table-stripe)}
blockquote[data-kind="QUOTE"]{background:#fafafa;border-color:var(--border)}blockquote[data-kind="TIP"]{background:#f3faf5;border-color:#57a773}blockquote[data-kind="WARNING"],blockquote[data-kind="IMPORTANT"]{background:#fffae6;border-color:#d5a52c}blockquote[data-kind="CAUTION"]{background:#fff3f0;border-color:#de6145}th,td{overflow-wrap:break-word}
img{max-width:100%;height:auto}.attachment-placeholder{display:grid;grid-template-columns:auto 1fr;gap:1px 12px;align-items:center;margin:14px 0;padding:12px 14px;border:1px dashed var(--border-strong);border-radius:var(--radius);background:var(--table-stripe);color:var(--text)}.attachment-placeholder strong{grid-row:1/3;color:var(--accent);font:700 11px/1 ui-monospace,monospace;letter-spacing:.08em}.attachment-placeholder span{font-weight:600}.attachment-placeholder small{color:var(--muted-text)}.mermaid-figure{margin:20px 0;text-align:center}.mermaid-figure img{margin-inline:auto}.mermaid-figure figcaption{margin-top:6px;color:var(--muted-text);font-size:13px}.mermaid-error{border:1px solid #f0b8b8;background:#fff7f7;padding:12px;border-radius:var(--radius);color:#ae2a19}hr{border-color:var(--border-strong)}
@media(max-width:640px){article{width:100%;padding:24px 20px;border:0}}
</style></head><body><article>${content}</article></body></html>\n`;
}

export function convertMarkdownToStorage(source, overrides = {}) {
  const parsed = parseFrontMatter(source);
  const options = resolveOptions(source, overrides);
  if (options.mermaid.enabled && mermaidBlocks(parsed.body).length)
    throw new Error("文档包含 Mermaid，请使用异步 compileMarkdown()");
  return renderStorage(parsed.body, options);
}

export function convertMarkdownToPreview(source, overrides = {}) {
  const parsed = parseFrontMatter(source);
  const options = resolveOptions(source, overrides);
  if (options.mermaid.enabled && mermaidBlocks(parsed.body).length)
    throw new Error("文档包含 Mermaid，请使用异步 compileMarkdown()");
  return renderPreview(parsed.body, parsed.attributes, options);
}

export async function compileMarkdown(source, overrides = {}) {
  const parsed = parseFrontMatter(source);
  const { renderMermaid, ...configOverrides } = overrides;
  const options = resolveOptions(source, configOverrides);
  const blocks = options.mermaid.enabled ? mermaidBlocks(parsed.body) : [];
  const diagrams = [];
  const diagnostics = [];
  for (const block of blocks) {
    try {
      if (typeof renderMermaid !== "function") throw new Error("未配置 Mermaid PNG 渲染器");
      const result = await renderMermaid(block.source, { ...options.mermaid, index: block.index });
      if (!result?.dataUri?.startsWith("data:image/png;base64,"))
        throw new Error("渲染器没有返回 PNG Data URI");
      diagrams.push({ ...result, alt: result.alt || `Mermaid 图 ${block.index + 1}` });
    } catch (error) {
      diagrams.push(null);
      diagnostics.push({
        severity: "error",
        code: "MERMAID_RENDER_FAILED",
        message: error instanceof Error ? error.message : String(error),
        diagramIndex: block.index,
        lineStart: parsed.bodyLineOffset + block.map[0] + 1,
        lineEnd: parsed.bodyLineOffset + block.map[1],
      });
    }
  }
  const previewHtml = renderPreview(parsed.body, parsed.attributes, options, diagrams);
  const hasErrors = diagnostics.some((item) => item.severity === "error");
  const storageHtml = hasErrors ? "" : renderStorage(parsed.body, options, diagrams);
  const inlineImageBytes = diagrams.reduce((sum, item) => sum + (item ? dataUriBytes(item.dataUri) : 0), 0);
  const totalBytes = storageHtml ? byteLength(storageHtml) : 0;
  if (totalBytes > 5 * 1024 * 1024)
    diagnostics.push({
      severity: "warning",
      code: "LARGE_OUTPUT",
      message: `INFO 源码大小为 ${(totalBytes / 1048576).toFixed(1)} MiB，复制和粘贴可能较慢`,
    });
  return {
    ok: !hasErrors,
    storageHtml,
    previewHtml,
    diagnostics,
    stats: { mermaidCount: blocks.length, inlineImageBytes, totalBytes },
    options,
  };
}

export const availableThemes = Object.keys(THEMES);
export const themeOptions = Object.entries(THEMES).map(([id, theme]) =>
  Object.freeze({
    id,
    label: theme.label,
    description: theme.description,
    swatches: Object.freeze([theme.accent, theme.heading, theme.tableHeader, theme.surface]),
  }),
);
export const availableMermaidThemes = [...MERMAID_THEMES];
