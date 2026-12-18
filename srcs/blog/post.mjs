import Slugger, { slug } from "github-slugger";
import { parse } from "yaml";
import { numberReaderOutline } from "../src/shared/navigation/reader-navigation.mjs";
import { categoryIcons } from "./category-icons.mjs";
import { isSectionEnd } from "../plugins/sections/section-boundary.mjs";
import { lowerEmbeddedStructuredSections } from "../plugins/markdown/remark-structured-sections.mjs";

import { mediaFences, parseMediaFence, remoteMediaSource } from "../plugins/markdown/media-fence.mjs";

const opening = /^:::[\t ]+blog(?=[\t \r\n]|$)/u;
const header = /^:::[\t ]+blog[\t ]*\r?\n/u;
const closing = /^:::[\t ]*$/u;
const requiredFields = ["id", "date", "title"];
export const blogOptionalFields = [
  "summary",
  "category",
  "category-icon",
  "cover",
  "cover-alt",
  "cover-top",
  "cover-left",
  "pinned",
];
export const blogCoverOffsetMax = 50;
export const blogPostId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const blogPostDate = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}:\d{2}))?$/u;
const referenceTypes = new Set([
  "definition",
  "linkReference",
  "imageReference",
  "footnoteDefinition",
  "footnoteReference",
]);

export function omitBlankBlogFields(fields) {
  for (const name of blogOptionalFields) {
    const value = fields[name];
    if (value === null || (typeof value === "string" && !value.trim())) delete fields[name];
  }
}

function paragraphSource(node, source) {
  const { start, end } = node.position ?? {};
  return node.type === "paragraph" && start?.column === 1 && source.startsWith(":::", start.offset)
    ? source.slice(start.offset, end.offset)
    : "";
}

function postError(node, message) {
  return { ...node, type: "blogPostError", data: { message } };
}

function scopeReferences(nodes, id, prefix, imageReferences = new Set()) {
  const collect = (node) => {
    if (node.type === "imageReference") imageReferences.add(node.identifier);
    node.children?.forEach(collect);
  };
  nodes.forEach(collect);
  const scope = (node) => {
    if (node.type === "image" || (node.type === "definition" && imageReferences.has(node.identifier)))
      node.url = blogAssetUrl(node.url, prefix);
    if (node.type === "code" && mediaFences.includes(node.lang)) {
      const { src } = parseMediaFence(node.value, node.lang);
      if (!remoteMediaSource(src) && !src.startsWith("/"))
        node.value = node.value.replace(/^[ \t]*src:.*$/mu, () => `src: ${blogAssetUrl(src, prefix)}`);
    }
    if (referenceTypes.has(node.type)) node.identifier = `${id}--${node.identifier}`;
    node.children?.forEach(scope);
  };
  nodes.forEach(scope);
}

export function normalizeBlogDate(date) {
  const match = blogPostDate.exec(date);
  if (!match) return null;
  const [, day, time] = match;
  const wallTime = `${day}T${time ?? "00:00:00"}`;
  const parsed = new Date(`${wallTime}Z`);
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 19) !== wallTime) return null;
  return time ? wallTime : day;
}

export function normalizeBlogCoverOffset(value) {
  if (typeof value === "string") {
    const input = value.trim();
    if (!/^\d+(?:\.\d+)?%?$/u.test(input)) return null;
    value = Number(input.replace(/%$/u, ""));
  }
  return Number.isFinite(value) && value >= 0 && value <= blogCoverOffsetMax ? value : null;
}

function blogAssetUrl(url, prefix) {
  if (!prefix) return url.startsWith("../assets/") ? `./${url.slice(3)}` : url;
  if (/^(?:[a-z][\w+.-]*:|#)/iu.test(url)) return url;
  const parts = decodeURIComponent(url)
    .replace(/^(?:\.\/)+/u, "")
    .split("/");
  if (parts.some((part) => !part || part.startsWith(".") || part.includes("\\")))
    throw Error("博客图片须位于当前文章目录内");
  return `./${prefix}${parts.map(encodeURIComponent).join("/")}`;
}

function groupPost(start, end, content, raw) {
  if (!header.test(raw)) return postError(start, "请在 ::: blog 的下一行开始填写文章元数据");
  let fields;
  try {
    fields = parse(raw.replace(header, ""));
  } catch (error) {
    return postError(start, `文章元数据无法解析：${error.message}`);
  }
  if (!fields || Array.isArray(fields) || typeof fields !== "object")
    return postError(start, "文章元数据必须是 YAML 字段");
  omitBlankBlogFields(fields);
  for (const name of Object.keys(fields)) {
    if (!requiredFields.includes(name) && !blogOptionalFields.includes(name) && name !== "asset-prefix")
      return postError(start, `未知的 blog 字段：${name}`);
    if (name === "pinned") {
      if (typeof fields.pinned !== "boolean") return postError(start, "pinned 应为 true 或 false");
      continue;
    }
    if (name === "cover-top" || name === "cover-left") {
      const offset = normalizeBlogCoverOffset(fields[name]);
      if (offset === null) return postError(start, `${name} 应为 0% 到 ${blogCoverOffsetMax}%`);
      fields[name] = offset;
      continue;
    }
    if (typeof fields[name] !== "string" || !fields[name].trim())
      return postError(start, `blog 字段 ${name} 需要非空文本`);
  }
  for (const name of requiredFields)
    if (!Object.hasOwn(fields, name)) return postError(start, `blog 缺少字段 ${name}`);
  const {
    id,
    date: authoredDate,
    title,
    summary,
    pinned,
    category,
    cover,
    "cover-alt": coverAlt,
    "cover-top": coverTop,
    "cover-left": coverLeft,
    "category-icon": categoryIcon,
    "asset-prefix": prefix,
  } = fields;
  if (categoryIcon && !categoryIcons.includes(categoryIcon))
    return postError(start, `category-icon 可选 ${categoryIcons.join("、")}`);
  if (!blogPostId.test(id)) return postError(start, "文章 id 由小写字母、数字和单个连字符组成");
  const date = normalizeBlogDate(authoredDate);
  if (!date) return postError(start, "date 应为北京时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss");
  if (!content.length) return postError(start, "在元数据后留一行空行，再写博客正文");
  if (cover && /^[a-z][a-z\d+.-]*:/iu.test(cover) && !/^https?:\/\//iu.test(cover))
    return postError(start, "封面地址支持相对路径及 HTTP(S) 链接");
  if (prefix !== undefined && prefix !== `post-assets/${id}/`)
    return postError(start, "博客图片前缀与文章 ID 不一致");
  let coverUrl;
  try {
    if (cover) coverUrl = blogAssetUrl(cover, prefix);
    scopeReferences(content, id, prefix);
  } catch (error) {
    return postError(start, error.message);
  }
  const image = coverUrl && {
    type: "image",
    url: coverUrl,
    alt: coverAlt ?? "",
    position: start.position,
    data: {
      hProperties: {
        loading: "lazy",
        decoding: "async",
        ...(coverTop !== undefined ? { dataBlogCoverTop: coverTop } : {}),
        ...(coverLeft !== undefined ? { dataBlogCoverLeft: coverLeft } : {}),
      },
    },
  };
  return {
    type: "blogPost",
    data: { id, date, title, summary, category, categoryIcon, pinned },
    position: { start: start.position.start, end: end.position.end },
    children: [...(image ? [{ type: "blogPostCover", children: [image] }] : []), ...content],
  };
}

/** Use parsed paragraphs as delimiters. Code, list items, blockquotes and raw
 * examples keep their normal Markdown meaning and cannot close a post. */
export function groupBlogPosts(tree, source) {
  if (!source.includes("blog")) return tree;
  const children = [];
  let changed = false;
  let entry;
  for (const node of tree.children) {
    const raw = paragraphSource(node, source);
    if (opening.test(raw)) {
      if (entry) children.push(postError(entry.start, "blog 块不能嵌套"), ...entry.content);
      entry = { start: node, raw, content: [] };
      changed = true;
    } else if (entry && closing.test(raw)) {
      const post = groupPost(entry.start, node, entry.content, entry.raw);
      children.push(post);
      if (post.type === "blogPostError") children.push(...entry.content, node);
      entry = undefined;
    } else (entry?.content ?? children).push(node);
  }
  if (entry) children.push(postError(entry.start, "blog 块需要独立的 ::: 结束行"), ...entry.content);
  if (changed) tree.children = children;
  return tree;
}

function element(hName, className, children, properties = {}) {
  return {
    type: "blogPostElement",
    data: {
      hName,
      hProperties: { ...(className ? { className: className.split(" ") } : {}), ...properties },
    },
    children,
  };
}

const text = (value) => ({ type: "text", value });
const icons = {
  share: "M11 2.5 18.5 9 11 15.5v-4C7 11.5 4 13 1.5 17.5 2 10 5.5 6.5 11 6.5z",
  collapse: "M4 10l6-6 6 6M4 16l6-6 6 6",
  calendar: "M5 2v4m10-4v4M3 8h14M4 4h12l1 1v11l-1 1H4l-1-1V5z",
  text: "M7 3H3v4m10-4h4v4M3 13v4h4m10-4v4h-4M6 7h8m-8 3h8m-8 3h5",
};

function icon(name) {
  return element(
    "svg",
    "docs-blog-icon reader-metadata-glyph",
    [element("path", "", [], { d: icons[name] })],
    {
      viewBox: "0 0 20 20",
      ariaHidden: "true",
      dataSearchIgnore: "",
    },
  );
}

function shareButton(id, title) {
  return element("button", "docs-blog-share reader-action", [icon("share")], {
    type: "button",
    title: "分享这篇文章",
    ariaLabel: `分享《${title}》`,
    dataSharePost: id,
    dataSearchIgnore: "",
  });
}

const postLabelTypes = {
  category: { label: "分类" },
  date: { glyph: "calendar", label: "发布日期" },
  "word-count": { glyph: "text", label: "正文字数" },
};

function postLabel(tag, kind, value, properties, categoryIcon = "tag") {
  const { glyph, label } = postLabelTypes[kind];
  const mark = glyph
    ? icon(glyph)
    : element(
        "span",
        `docs-blog-icon reader-metadata-glyph docs-blog-category-icon docs-blog-category-icon--${categoryIcon}`,
        [],
        { ariaHidden: "true" },
      );
  return element(
    tag,
    `docs-blog-post-label docs-blog-post-${kind}${kind === "category" ? " cb-type-watermark" : ""}`,
    [
      element("span", "reader-metadata-label", [mark], { ariaHidden: "true" }),
      element("span", "docs-blog-post-label-value", [text(value)]),
    ],
    { dataReaderCvLabel: label, title: label, ...properties },
  );
}

const monthNames = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });
const monthName = (date) => monthNames.format(date).toUpperCase();

function postCalendarScale(date) {
  // Use a UTC grid for the Shanghai wall clock, with month boundaries at local midnight.
  const current = new Date(date.length === 10 ? date : `${date}Z`);
  const start = new Date(`${date.slice(0, 7)}-01`);
  const next = new Date(start);
  next.setUTCMonth(start.getUTCMonth() + 1);
  const duration = +next - +start;
  const days = duration / 86_400_000;
  const position = (tick) => (tick - 1) / days;
  const x = (tick) => (position(tick) * 1000).toFixed(3);
  const shift = (fraction) => `--calendar-position:${(fraction * 100).toFixed(7)}%`;
  const publicationPosition = shift((+current - +start) / duration);
  const minor = [],
    major = [],
    legends = [];
  for (let tick = 1; tick <= days + 1; tick++) {
    if (tick === 1 || tick === days + 1) major.push(`M${x(tick)} 4v16`);
    else if (tick % 5 === 0) {
      major.push(`M${x(tick)} 11v9`);
      legends.push(
        element("span", "docs-blog-calendar-day", [text(String(tick).padStart(2, "0"))], {
          style: shift(position(tick)),
        }),
      );
    } else minor.push(`M${x(tick)} 12v4`);
  }
  const stroke = (name, d) =>
    element("path", `docs-blog-calendar-${name}`, [], { d, vectorEffect: "non-scaling-stroke" });
  return element(
    "span",
    "docs-blog-post-calendar",
    [
      element("span", "docs-blog-calendar-month", [text(monthName(current))]),
      element("span", "docs-blog-calendar-scale", [
        element(
          "svg",
          "docs-blog-calendar-ruler",
          [
            stroke("rail", "M0 8H1000 M0 11H1000"),
            stroke("minor", minor.join(" ")),
            stroke("major", major.join(" ")),
          ],
          { viewBox: "0 0 1000 22", preserveAspectRatio: "none" },
        ),
        element("span", "docs-blog-calendar-elapsed", [], { style: publicationPosition }),
        ...legends,
        element(
          "svg",
          "docs-blog-calendar-marker",
          [element("path", "", [], { d: "M1 0v11", vectorEffect: "non-scaling-stroke" })],
          { viewBox: "0 0 2 11", style: publicationPosition },
        ),
      ]),
      element("span", "docs-blog-calendar-month", [text(monthName(next))]),
    ],
    { ariaHidden: "true", dataSearchIgnore: "", title: date.replace("T", " ") },
  );
}

function outlineHeading(depth, id, number, title, className, properties = {}) {
  return {
    type: "heading",
    depth,
    data: { hProperties: { id, className: [className], dataOutlineNumber: number, ...properties } },
    children: [text(title)],
  };
}

function headingText(node) {
  return node.value ?? node.alt ?? (node.children ?? []).map(headingText).join("");
}

function proseText(node) {
  if (node.type === "text") return node.value;
  if (node.type === "inlineCode" || node.type === "break") return " ";
  const value = (node.children ?? []).map(proseText).join("");
  return /^(paragraph|heading|tableCell)$/u.test(node.type) ? `${value}\n` : value;
}

function wordCount(body) {
  const prose = body.map(proseText).join("\n");
  const han = /\p{Script=Han}/gu;
  const characters = prose.match(han)?.length ?? 0;
  const words = prose.replace(han, " ").match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:['’][\p{L}\p{M}\p{N}]+)*/gu);
  return characters + (words?.length ?? 0);
}

function preparePostHeadings(body, id, postDepth) {
  const headings = [];
  const boundaries = [];
  let base = 6;
  const collect = (node) => {
    if (node.type === "heading") {
      headings.push(node);
      boundaries.push(node);
      base = Math.min(base, node.depth);
    }
    for (const child of node.children ?? []) collect(child);
  };
  for (const node of body) {
    if (isSectionEnd(node)) boundaries.push(node);
    else collect(node);
  }
  if (!headings.length) return;
  const slugger = new Slugger();
  slugger.slug("disclosure");
  const sectionIds = new Set(
    headings.filter((node) => node.data?.sectionTopic).map((node) => node.data.hProperties.id),
  );
  const rows = [];
  const stack = [];
  let closedSection = false;
  for (const node of boundaries) {
    if (isSectionEnd(node)) {
      if (stack.pop()) closedSection = true;
      continue;
    }
    const depth = Math.min(6, postDepth + 1 + node.depth - base);
    while (stack.length && stack.at(-1).depth >= depth) stack.pop();
    const properties = node.data?.hProperties;
    let anchor = node.data?.sectionTopic ? properties.id : null;
    if (!anchor) {
      const name = headingText(node);
      do {
        anchor = `${id}--${slugger.slug(slug(name) ? name : "heading")}`;
      } while (sectionIds.has(anchor));
    }
    const row = {
      depth,
      slug: anchor,
      ...(node.data?.sectionTopic ? { number: properties["data-section-number"] } : {}),
      ...(closedSection ? { parent: stack.at(-1)?.slug ?? null } : {}),
    };
    rows.push(row);
    stack.push(row);
  }
  const outline = numberReaderOutline(rows);
  for (const [index, heading] of headings.entries()) {
    const entry = outline[index];
    heading.depth = entry.depth;
    heading.data = {
      ...heading.data,
      hProperties: {
        ...heading.data?.hProperties,
        id: entry.slug,
        dataOutlineNumber: entry.number,
      },
    };
  }
}

function presentPost(post, depth, number, file) {
  const { id, date, title, summary: description, category, categoryIcon } = post.data;
  const cover = post.children[0]?.type === "blogPostCover" ? post.children[0] : null;
  const body = lowerEmbeddedStructuredSections(
    cover ? post.children.slice(1) : post.children,
    file,
    `${id}--section--`,
  );
  preparePostHeadings(body, id, depth);
  const summary = element("summary", "reader-block-toggle docs-blog-post-summary", [
    ...(cover
      ? [
          element(
            "span",
            "docs-blog-post-cover",
            cover.children.map((image) => ({
              ...image,
              data: { ...image.data, imageInspectionOwned: true },
            })),
          ),
        ]
      : []),
    outlineHeading(depth, id, number, title, "docs-blog-post-title"),
    ...(description ? [element("span", "docs-blog-post-description", [text(description)])] : []),
    element("span", "docs-blog-post-meta", [
      postLabel("time", "date", date.replace("T", " "), {
        dateTime: date.length === 10 ? date : `${date}+08:00`,
      }),
      postLabel("span", "word-count", `${wordCount(body).toLocaleString("zh-CN")} 字`),
      ...(category ? [postLabel("span", "category", category, {}, categoryIcon)] : []),
      shareButton(id, title),
    ]),
    postCalendarScale(date),
  ]);
  const disclosure = element(
    "details",
    "docs-blog-post reader-section",
    [
      summary,
      element("div", "docs-blog-post-body", body, { dataReaderFlow: "" }),
      element("div", "docs-blog-post-actions", [
        element("button", "docs-blog-collapse reader-action", [icon("collapse")], {
          type: "button",
          title: "收起这篇文章",
          ariaLabel: `收起《${title}》`,
          ariaControls: `${id}--disclosure`,
          dataReaderCollapse: id,
          dataSearchIgnore: "",
        }),
        shareButton(id, title),
      ]),
    ],
    { id: `${id}--disclosure`, dataReaderFlow: "", dataReaderDslEdge: "" },
  );
  post.data = { ...post.data, ...disclosure.data };
  post.children = disclosure.children;
  return post;
}

/** Retain native headings and disclosures through sharding and runtime fold
 * preparation. Markdown children continue through the standard pipeline. */
export default function remarkBlogPosts() {
  return (tree, file) => {
    groupBlogPosts(tree, String(file.value));
    if (!tree.children.some((node) => node.type === "blogPost" || node.type === "blogPostError")) return;
    const ids = new Set();
    const children = [];
    const pinned = [];
    const yearStats = new Map();
    const monthCounts = new Map();
    for (const post of tree.children) {
      if (post.type === "blogPostError") file.fail(post.data.message, post);
      if (post.type !== "blogPost") continue;
      const { id } = post.data;
      if (ids.has(id)) file.fail(`重复的 blog 短名 ${id}`, post);
      ids.add(id);
      if (post.data.pinned) {
        pinned.push(post);
        continue;
      }
      const year = post.data.date.slice(0, 4);
      const month = post.data.date.slice(0, 7);
      if (!yearStats.has(year)) yearStats.set(year, { posts: 0, months: new Set() });
      const stats = yearStats.get(year);
      stats.posts++;
      stats.months.add(month);
      monthCounts.set(month, (monthCounts.get(month) ?? 0) + 1);
    }
    let year, month, ordinal;
    for (const post of tree.children) {
      if (post.type !== "blogPost") {
        children.push(post);
        continue;
      }
      if (pinned.length) {
        children.push(
          outlineHeading(2, "blog-pinned--posts", "置顶文章", "置顶文章", "docs-blog-pinned", {
            dataBlogArchivePosts: pinned.length,
          }),
          ...pinned.map((entry, index) => presentPost(entry, 3, `置顶-${index + 1}`, file)),
        );
        pinned.length = 0;
      }
      if (post.data.pinned) continue;
      const { date } = post.data;
      const nextYear = date.slice(0, 4),
        nextMonth = date.slice(0, 7);
      if (year !== nextYear) {
        year = nextYear;
        const { posts, months } = yearStats.get(year);
        children.push(
          outlineHeading(2, `blog-year--${year}`, year, year, "docs-blog-year", {
            dataBlogArchivePosts: posts,
            dataBlogArchiveMonths: months.size,
          }),
        );
      }
      if (month !== nextMonth) {
        month = nextMonth;
        ordinal = 0;
        const number = month.replace("-", ".");
        children.push(
          outlineHeading(3, `blog-month--${month}`, number, number, "docs-blog-month", {
            dataBlogArchivePosts: monthCounts.get(month),
          }),
        );
      }

      children.push(presentPost(post, 4, `${month.replace("-", ".")}-${++ordinal}`, file));
    }
    tree.children = children;
  };
}
