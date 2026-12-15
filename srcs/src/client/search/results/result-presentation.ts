import {
  appendSemanticText,
  presentHeadingText as presentResultHeading,
} from "../../reader/preferences/reader-text-presentation";
import { outlineDepthX, outlineTrack } from "../../reader/outline/outline-track";
import { registerReaderPreview } from "../../reader/reader-preview";
import { searchSectionPreview } from "./section-preview";
import { searchControlIcon } from "../ui/control-icon";

export { presentResultHeading };

export function resultNumber(index: number, className: string) {
  const number = document.createElement("span");
  number.className = `search-result-number ${className}`;
  number.textContent = String(index + 1).padStart(2, "0");
  number.setAttribute("aria-label", `第 ${index + 1} 个搜索结果`);
  return number;
}

export const resultKind = (kind = "prose") =>
  (({ prose: "正文", code: "代码", dsl: "DSL" }) as Record<string, string>)[kind] ?? "内容";

export function resultLocation(kind = "prose", source = "", owner?: HTMLElement | null) {
  const cue = document.createElement("span");
  cue.className = `search-location-cue search-location-${kind}`;
  if (kind === "code") cue.textContent = `// ${source || "代码块"}`;
  else if (kind === "dsl") {
    const block = owner?.closest<HTMLElement>(".custom-block");
    const type =
      block?.dataset.blockType ??
      block?.querySelector(".cb-type-watermark")?.textContent?.trim() ??
      [...(block?.classList ?? [])].find((name) =>
        ["timeline", "matrix", "file-tree", "swimlane", "graph", "grid", "bit-layout", "record"].includes(
          name,
        ),
      );
    const label = document.createElement("span");
    label.textContent = (type ?? "DSL").toUpperCase();
    cue.append(searchControlIcon("dsl"), label);
  } else cue.textContent = "位于正文中";
  return cue;
}

export function resultPreview(
  owner: HTMLElement,
  info: {
    title: string;
    depth: number;
    document?: string;
    ancestors?: string[];
    text?: string;
    at?: number;
    until?: number;
    kind?: string;
    source?: string;
    ordinal?: () => number;
    /** Branch headings preview their authored entry; occurrences show their text. */
    section?: string;
    page?: string;
  },
) {
  registerReaderPreview(owner, async (signal) => {
    if (info.section !== undefined && info.text === undefined) {
      try {
        const section = await searchSectionPreview(info.section, info.page, signal);
        if (section) return section;
      } catch (error) {
        if (signal.aborted) throw error;
        // A temporarily unavailable destination does not erase the search hit.
        // The next hover may retry its outline without rerunning the query.
      }
      const body = document.createElement("div"),
        heading = document.createElement("b");
      body.className = "toc-details";
      heading.className = "toc-detail-number";
      presentResultHeading(heading, info.title, info.depth);
      body.append(heading);
      return body;
    }
    const body = document.createElement("div");
    body.className = "toc-details search-result-preview";
    const heading = document.createElement("b");
    heading.className = "toc-detail-number";
    presentResultHeading(heading, info.title, info.depth);
    body.append(heading);
    if (info.document && info.document !== info.title) {
      const documentTitle = document.createElement("p");
      documentTitle.className = "search-preview-document";
      documentTitle.textContent = info.document;
      body.append(documentTitle);
    }
    const ancestors = [...new Set(info.ancestors ?? [])].filter(
      (title) => title !== info.title && title !== info.document,
    );
    if (ancestors.length) {
      const path = document.createElement("p");
      path.className = "search-preview-location";
      path.textContent = ancestors.join(" › ");
      body.append(path);
    }
    if (info.text) {
      const sample = document.createElement("p");
      sample.className = "search-preview-sample";
      const at = info.at ?? 0,
        until = info.until ?? at;
      const start = Math.max(0, at - 160),
        end = Math.min(info.text.length, until + 280);
      if (start) sample.append("…");
      const excerpt = document.createElement("span");
      appendSemanticText(excerpt, info.text.slice(start, end));
      const texts: Text[] = [],
        walker = document.createTreeWalker(excerpt, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node as Text);
      let position = start;
      for (const text of texts) {
        const from = Math.max(0, at - position),
          to = Math.min(text.length, until - position);
        position += text.length;
        if (to <= from) continue;
        const range = document.createRange(),
          mark = document.createElement("mark");
        range.setStart(text, from);
        range.setEnd(text, to);
        range.surroundContents(mark);
      }
      sample.append(excerpt);
      if (end < info.text.length) sample.append("…");
      body.append(sample);
    }
    const facts = document.createElement("p");
    facts.className = "search-preview-facts";
    facts.textContent = [
      info.ordinal ? `第 ${info.ordinal()} 个搜索结果` : "",
      info.kind ? resultKind(info.kind) : "",
      info.source,
    ]
      .filter(Boolean)
      .join(" · ");
    if (facts.textContent) body.append(facts);
    return body;
  });
}

export function resultTreeRail(
  element: HTMLElement,
  depth: number,
  height: number,
  previous?: { depth: number; height: number },
  next?: { depth: number; height: number },
) {
  const xAtDepth = (level: number) => (level === 1 ? 12 : outlineDepthX(level));
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("search-tree-rail");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", String(height));
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "var(--reader-outline-guide, var(--border))");
  path.setAttribute(
    "d",
    outlineTrack(
      [
        ...(previous
          ? [{ id: "before", depth: previous.depth, top: -previous.height, height: previous.height }]
          : []),
        { id: "row", depth, top: 0, height },
        ...(next ? [{ id: "after", depth: next.depth, top: height, height: next.height }] : []),
      ].map((row) => ({ ...row, x: xAtDepth(row.depth) })),
    ).d,
  );
  svg.append(path);
  element.style.setProperty("--search-tree-x", xAtDepth(depth) + "px");
  element.prepend(svg);
}

export function resultTreeHeading(
  title: string,
  depth: number,
  collapsed: boolean,
  count: number,
  ordinals?: [number, number],
  preview: { section?: string; page?: string } = { section: "" },
) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "search-tree-heading";
  button.setAttribute("aria-expanded", String(!collapsed));
  button.addEventListener("keydown", (event) => {
    const expanded = button.getAttribute("aria-expanded") === "true";
    if ((event.key === "ArrowLeft" && expanded) || (event.key === "ArrowRight" && !expanded)) {
      event.preventDefault();
      event.stopPropagation();
      button.click();
    }
  });
  const knot = document.createElement("span");
  knot.className = "search-tree-knot";
  knot.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.className = "search-tree-label";
  presentResultHeading(label, title, depth);
  button.append(knot, label);
  if (ordinals && ordinals[0] !== ordinals[1]) {
    const range = document.createElement("span");
    range.className = "search-tree-range";
    range.append(resultNumber(ordinals[0] - 1, ""));
    const bridge = document.createElement("span");
    bridge.className = "search-tree-range-bridge";
    bridge.setAttribute("aria-hidden", "true");
    range.append(bridge, resultNumber(ordinals[1] - 1, ""));
    range.setAttribute("aria-label", `第 ${ordinals[0]} 至 ${ordinals[1]} 个搜索结果`);
    button.append(range);
  } else if (!ordinals) {
    const amount = document.createElement("span");
    amount.className = "search-tree-count";
    amount.textContent = `${count} 处`;
    button.append(amount);
  }
  resultPreview(button, { title, depth, ...preview });
  return button;
}
