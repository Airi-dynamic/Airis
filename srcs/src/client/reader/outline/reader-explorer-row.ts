import { layoutExplorerTrack, type ExplorerTrack } from "./reader-explorer-track";
import { outlineKnotSize, presentOutlineKnot } from "./outline-knot";
import type { TocRecord } from "./toc-records";
import { setSymbolText } from "../../../shared/navigation/symbol-breaks.mjs";
import { resourceIcon } from "./reader-explorer-presentation";
import { appendSemanticText, presentHeadingText } from "../preferences/reader-text-presentation";
import {
  sourceJunctionX,
  sourceRowExpandable,
  type Row,
  type File,
} from "../navigation/reader-source-navigation";
import { omitOutlineSources } from "./reader-outline-sources";
export type ExplorerRowState = {
  top: number;
  height: number;
  previous?: Row;
  next?: Row;
  selected: boolean;
  ancestor: boolean;
  ancestorCollapsed: boolean;
  expanded: boolean;
  tabIndex: number;
  sourceItem?: HTMLElement | null;
  sourceRecord?: TocRecord;
  sourceMarkup?: string;
  contentRevision?: number;
  sourceCutoff?: number;
};
type RowActions = { toggle: (row: Row) => void; open: (file: File) => void };
const currentRows = new WeakMap<HTMLElement, { row: Row; actions?: RowActions }>();
const paintedRows = new WeakMap<
  HTMLElement,
  {
    key: string;
    title: string;
    kind: string;
    sectionDepth: number | undefined;
    foreign: boolean | undefined;
    presentation: Row["presentation"];
    sourceItem: HTMLElement | null | undefined;
    sourceRecord: TocRecord | undefined;
    revision: number;
  }
>();
const attribute = (element: Element, name: string, value: string) => {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
};
/** The reader, its inert mirror and native build use the same paint tree.
 * Measured multiline section rows retain their source associations and labels. */
export function presentExplorerRow(
  row: Row,
  index: number,
  state: ExplorerRowState,
  previous?: HTMLElement,
  actions?: RowActions,
): HTMLElement {
  const element = previous ?? document.createElement("div");
  currentRows.set(element, { row, actions });
  const reused = element.childElementCount > 0;
  const previousPaint = paintedRows.get(element),
    contentRevision = state.contentRevision ?? 0;
  const samePaint =
    previousPaint &&
    previousPaint.key === row.key &&
    previousPaint.title === row.title &&
    previousPaint.kind === row.kind &&
    previousPaint.sectionDepth === row.sectionDepth &&
    previousPaint.foreign === row.foreign &&
    previousPaint.presentation === row.presentation &&
    previousPaint.sourceItem === state.sourceItem &&
    previousPaint.sourceRecord === state.sourceRecord &&
    previousPaint.revision === contentRevision;
  const refreshDetails = !samePaint;
  const className = `reader-tree-row reader-tree-${row.kind}`;
  if (
    !element.classList.contains("reader-tree-row") ||
    !element.classList.contains(`reader-tree-${row.kind}`)
  )
    element.className = className;
  attribute(element, "data-row-key", row.key);
  attribute(element, "data-row-index", String(index));
  if (element.style.top !== `${state.top}px`) element.style.top = `${state.top}px`;
  if (element.style.height !== `${state.height}px`) element.style.height = `${state.height}px`;
  if (element.style.paddingInlineStart !== `${8 + row.depth * 8}px`)
    element.style.paddingInlineStart = `${8 + row.depth * 8}px`;
  if (element.style.getPropertyValue("--tree-depth") !== String(row.depth))
    element.style.setProperty("--tree-depth", String(row.depth));
  attribute(element, "role", "treeitem");
  attribute(element, "aria-level", String(row.depth + 1));
  const selected = state.selected,
    containsActive = state.ancestor;
  attribute(element, "aria-selected", String(selected));
  element.classList.toggle("reader-tree-active-ancestor", containsActive);
  if (containsActive && state.ancestorCollapsed)
    attribute(element, "aria-description", "当前读点位于此目录中");
  else element.removeAttribute("aria-description");
  if (sourceRowExpandable(row)) attribute(element, "aria-expanded", String(state.expanded));
  else element.removeAttribute("aria-expanded");
  const label = (element.querySelector(".reader-tree-label") ??
    document.createElement(row.href ? "a" : "button")) as HTMLAnchorElement | HTMLButtonElement;
  if (label.className !== "reader-tree-label") label.className = "reader-tree-label";
  if (label instanceof HTMLAnchorElement) attribute(label, "href", row.href!);
  else if (!reused && actions) {
    label.type = "button";
    let directTap: string | undefined;
    label.addEventListener("pointerdown", (event) => {
      directTap =
        event.isPrimary &&
        event.button === 0 &&
        (event.pointerType === "touch" || event.pointerType === "pen")
          ? currentRows.get(element)?.row.key
          : undefined;
    });
    label.addEventListener("pointercancel", () => {
      directTap = undefined;
    });
    label.addEventListener("click", (event) => {
      const current = currentRows.get(element)!;
      const tapped = event.detail === 1 && directTap === current.row.key;
      directTap = undefined;
      if (event.detail > 1) return;
      if (sourceRowExpandable(current.row)) current.actions?.toggle(current.row);
      else if (tapped && current.row.file?.binding) current.actions?.open(current.row.file);
    });
  }
  if (!reused) {
    if (row.kind === "section") {
      const guides = document.createElement("span");
      guides.className = "reader-tree-guides";
      guides.ariaHidden = "true";
      element.append(guides);
    } else {
      const arrow = document.createElement("span");
      arrow.className = "reader-tree-arrow";
      arrow.ariaHidden = "true";
      arrow.innerHTML =
        '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M3.14598 5.85423L7.64598 10.3542C7.84098 10.5492 8.15798 10.5492 8.35298 10.3542L12.853 5.85423C13.048 5.65923 13.048 5.34223 12.853 5.14723C12.658 4.95223 12.341 4.95223 12.146 5.14723L7.99998 9.29323L3.85398 5.14723C3.65898 4.95223 3.34198 4.95223 3.14698 5.14723C2.95198 5.34223 2.95098 5.65923 3.14598 5.85423Z"/></svg>';
      const icon = document.createElement("span");
      icon.className = "reader-tree-icon";
      icon.ariaHidden = "true";
      icon.innerHTML = resourceIcon(row.title, row.kind === "folder");
      icon.hidden = row.kind === "folder";
      if (sourceRowExpandable(row)) label.append(arrow);
      label.append(icon);
    }
    const title = document.createElement("span");
    title.className = "reader-tree-text";
    label.append(title);
  }
  const text = label.querySelector<HTMLElement>(".reader-tree-text")!;
  let sourceItem = state.sourceItem;
  if (!sourceItem && !samePaint && state.sourceMarkup !== undefined) {
    if (state.sourceRecord) sourceItem = state.sourceRecord.render(state.sourceMarkup);
    else {
      const template = document.createElement("template");
      template.innerHTML = state.sourceMarkup;
      sourceItem = template.content.firstElementChild as HTMLElement;
    }
  }
  const appendDetails = (info: HTMLElement, panel: HTMLElement) => {
    if (label.parentElement === element) {
      element.insertBefore(info, label);
      element.insertBefore(panel, label);
    } else element.append(info, panel);
  };
  if (refreshDetails && reused) {
    for (const child of [...element.children])
      if (child.matches("[data-reader-info],.toc-details")) child.remove();
    label.removeAttribute("aria-keyshortcuts");
  }
  if (!samePaint) {
    if (sourceItem) {
      const number = sourceItem.querySelector(".toc-section-number")?.cloneNode(true);
      const main = sourceItem.querySelector(":scope > a > .toc-section-main");
      const fields = main
        ? [...main.children]
            .filter((node) => !node.matches(".toc-symbol-match,.toc-inherited-locations"))
            .map((node) => node.cloneNode(true))
        : [];
      text.replaceChildren(...[number, ...fields].filter((node): node is Node => !!node));
      if (!main) text.textContent = row.title;
      if (refreshDetails) {
        const original = sourceItem.querySelector<HTMLElement>(".toc-details");
        if (original) {
          const panel = original.cloneNode(true) as HTMLElement;
          panel.classList.remove("has-inherited-locations");
          panel.querySelector(":scope > .toc-inherited-locations")?.remove();
          panel.id = `tree-info-${encodeURIComponent(row.key)}`;
          panel.hidden = true;
          delete panel.dataset.searchRevealed;
          panel.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
          const primary = sourceItem.querySelector("a [data-symbol-role=primary]")?.cloneNode(true) as
            HTMLElement | undefined;
          if (primary && !panel.querySelector(".reader-info-primary")) {
            primary.classList.add("reader-info-primary");
            panel.prepend(primary);
          }
          const info = document.createElement("button");
          info.type = "button";
          info.hidden = true;
          info.dataset.readerInfo = panel.id;
          info.setAttribute("aria-controls", panel.id);
          info.setAttribute("aria-label", "章节详情");
          label.setAttribute("aria-keyshortcuts", "Alt+Enter");
          appendDetails(info, panel);
        }
      }
    } else if (row.presentation?.topic) {
      const presentation = row.presentation;
      const number = document.createElement("span");
      number.className = "toc-section-number";
      number.textContent = presentation.number ?? "";
      const topic = document.createElement("span");
      topic.className = "toc-section-topic";
      const title = `${row.foreign ? "↗ " : ""}${presentation.topic}`;
      if (row.sectionDepth !== undefined) {
        presentHeadingText(topic, title, row.sectionDepth);
        number.style.color = topic.style.color;
      } else appendSemanticText(topic, title);
      text.replaceChildren(number, topic);
      if (presentation.summary) {
        const summary = document.createElement("span");
        summary.className = "toc-section-summary toc-row-summary";
        appendSemanticText(summary, presentation.summary);
        text.append(summary);
      }
      for (const [role, values] of [
        ["primary", [presentation.primarySymbol]],
        ["secondary", presentation.secondarySymbols ?? []],
        ["source", row.sectionDepth === 1 ? [] : (presentation.files ?? [])],
      ] as const) {
        const valuesPresent = values.flatMap((value) => (value ? [value] : []));
        if (!valuesPresent.length) continue;
        const group = document.createElement("span");
        group.className =
          role === "source"
            ? "toc-section-files toc-row-files"
            : `toc-section-symbols${role === "secondary" ? " toc-row-secondary" : ""}`;
        if (role !== "source") group.dataset.symbolRole = role;
        for (const value of valuesPresent) {
          const code = document.createElement("code");
          code.className = role === "source" ? "toc-section-file" : "toc-section-symbol";
          setSymbolText(code, value);
          group.append(code);
        }
        text.append(group);
      }
      if (refreshDetails) {
        const panel = document.createElement("div");
        panel.className = "toc-details";
        panel.hidden = true;
        panel.id = `tree-info-${encodeURIComponent(row.key)}`;
        const title = document.createElement("b");
        title.className = "toc-detail-number";
        title.textContent = row.title;
        panel.append(title);
        const summary = document.createElement("span");
        summary.className = "toc-section-summary";
        appendSemanticText(summary, presentation.summary ?? "");
        panel.append(summary);
        for (const [role, values] of [
          ["primary", [presentation.primarySymbol]],
          ["secondary", presentation.secondarySymbols ?? []],
          ["source", row.sectionDepth === 1 ? [] : (presentation.files ?? [])],
        ] as const) {
          const group = document.createElement("span");
          group.dataset.symbolRole = role;
          if (role === "primary") group.className = "reader-info-primary";
          for (const value of values)
            if (value) {
              const code = document.createElement("code");
              setSymbolText(code, value);
              if (role === "source") code.className = "toc-section-file";
              group.append(code);
            }
          panel.append(group);
        }
        const info = document.createElement("button");
        info.type = "button";
        info.hidden = true;
        info.dataset.readerInfo = panel.id;
        info.setAttribute("aria-label", "章节详情");
        label.setAttribute("aria-keyshortcuts", "Alt+Enter");
        appendDetails(info, panel);
      }
    } else if (row.sectionDepth !== undefined) {
      text.replaceChildren();
      presentHeadingText(text, `${row.foreign ? "↗ " : ""}${row.title}`, row.sectionDepth);
    } else text.textContent = `${row.foreign ? "↗ " : ""}${row.title}`;
    paintedRows.set(element, {
      key: row.key,
      title: row.title,
      kind: row.kind,
      sectionDepth: row.sectionDepth,
      foreign: row.foreign,
      presentation: row.presentation,
      sourceItem: state.sourceItem,
      sourceRecord: state.sourceRecord,
      revision: contentRevision,
    });
  }
  const sectionDepth = row.sectionDepth ?? state.sourceRecord?.depth;
  omitOutlineSources(element, sectionDepth !== undefined && sectionDepth <= (state.sourceCutoff ?? 1));
  const title =
    row.kind === "section" && (state.sourceItem || state.sourceRecord || state.sourceMarkup !== undefined)
      ? ""
      : row.file
        ? `${row.file.source} · ${row.file.path}\n${row.title}`
        : row.title;
  if (label.title !== title) label.title = title;
  if (label.tabIndex !== state.tabIndex) label.tabIndex = state.tabIndex;
  if (row.foreign) attribute(label, "aria-label", `另一篇文档：${row.title}`);
  else label.removeAttribute("aria-label");
  if (row.kind === "file" && !reused) {
    if (actions)
      label.addEventListener("dblclick", (event) => {
        event.preventDefault();
        const current = currentRows.get(element)!;
        if (current.row.file) current.actions?.open(current.row.file);
      });
    const action = document.createElement("button");
    action.type = "button";
    action.className = "reader-open-source";
    action.innerHTML =
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M8 3H3v10h10V8M9 2h5v5M14 2L7 9"/></svg>';
    action.title = action.ariaLabel = `打开源码 ${row.file!.path}`;
    action.disabled = !row.file!.binding;
    if (actions)
      action.addEventListener("click", () => {
        const current = currentRows.get(element)!;
        if (current.row.file) current.actions?.open(current.row.file);
      });
    element.append(label, action);
  } else if (!reused) element.append(label);
  const action = element.querySelector<HTMLButtonElement>(".reader-open-source");
  if (action) action.disabled = !row.file?.binding;
  if (row.kind !== "section") return element;
  const part = state.sourceItem?.dataset.readingPart ?? state.sourceRecord?.part ?? row.readingPart;
  attribute(element, "data-reading-part", part === "code" ? "code" : "overview");
  const guides = element.querySelector<HTMLElement>(".reader-tree-guides")!;
  const junction = (entry: Row): [number, number] => [sourceJunctionX(entry), 17];
  const [x, y] = junction(row),
    leaf = !sourceRowExpandable(row);
  const track: ExplorerTrack = {
    node: [x, y],
    size: outlineKnotSize(leaf),
    before: state.previous?.kind === "section" ? junction(state.previous) : undefined,
    after: state.next?.kind === "section" ? junction(state.next) : undefined,
  };
  attribute(element, "data-tree-track", JSON.stringify(track));
  // A reused row keeps its paint tree; scrolling/selection must not recreate
  // the rail and invalidate the native mirror or an in-flight pointer target.
  let guidePath = guides.querySelector("path");
  if (!guidePath) {
    guides.innerHTML = '<svg width="100%" height="100%" aria-hidden="true"><path/></svg>';
    guidePath = guides.querySelector("path")!;
  }
  layoutExplorerTrack(element, state.height);
  const svg = guidePath.parentElement!;
  const knot = presentOutlineKnot(
    {
      x,
      y,
      leaf,
      hexagon: part === "code",
      folded: !leaf && !state.expanded,
      ancestor: containsActive,
      active: selected,
    },
    svg.querySelector<SVGGElement>("g") ?? undefined,
  );
  if (!knot.parentNode) svg.append(knot);
  return element;
}
