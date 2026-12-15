import { dslNames } from "../../../shared/dsl/dsl-names.mjs";
import type { LogicalDocument } from "../../logical/logical-document";
import {
  bindReadingWindowTail,
  registerReadingWindowDecorator,
} from "../../reading/windows/reading-window-decorators";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";

/** The public reader and native pixel producer measure the same stateless
 * controls. Register before either prepares its first window; this does not
 * open inspection progress or a mutable reader profile. */
export function registerDslInspectionDecoration(source: LogicalDocument, lifetime: AbortSignal) {
  const directory = source.sourceMembers;
  if (!directory) throw Error("DSL 检查产物缺少同代成员拥有目录，请重新构建");
  const marker = document.getElementById("airi-dsl-inspection"),
    sourceReturn = marker && Boolean(JSON.parse(marker.textContent ?? "{}").returns);
  registerReadingWindowDecorator(async ({ root, source: readingSource, visibility, signal }) => {
    if (readingSource.manifest.root !== source.manifest.root) return;
    root.querySelectorAll(".dsl-inspection-block-controls").forEach((node) => node.remove());
    // A section DSL card can be selected without any of its prose. The
    // mounted window alone cannot distinguish that from an offscreen body.
    // Ask the same projection that selected the reading shells.
    if (visibility?.filtered) {
      for (const toggle of root.querySelectorAll<HTMLButtonElement>("button[data-section-toggle]")) {
        const id = toggle.getAttribute("aria-controls");
        if (!id || root.querySelector(`#${CSS.escape(id)}`)) continue;
        const body = await source.resolve(id, signal);
        if (!body || (await visibility.sectionHasContent(body, signal))) continue;
        const number = toggle.closest<HTMLElement>("[data-section-number]")?.dataset.sectionNumber;
        toggle.disabled = true;
        toggle.removeAttribute("aria-expanded");
        toggle.title = "当前筛选下没有可折叠的正文";
        toggle.setAttribute("aria-label", `章节 ${number ?? ""}，${toggle.title}`);
      }
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT),
      budget = createReaderTaskBudget(signal);
    let elements = new Map<string, HTMLElement>();
    const decorate = async () => {
      for await (const member of directory.forNodes(elements.keys(), signal)) {
        const target = elements.get(member.node)!;
        const visible =
          !visibility || (await visibility.memberVisible(directory.ranges(member, signal), signal));
        if (!visible) continue;
        const controls = document.createElement("span"),
          type = document.createElement("span"),
          hide = document.createElement("button"),
          original = document.createElement("button"),
          memberType = member.kind.slice("code:".length);
        controls.className = "dsl-inspection-block-controls";
        bindReadingWindowTail(controls, member.node);
        controls.setAttribute("data-search-ignore", "");
        controls.setAttribute("contenteditable", "false");
        controls.setAttribute("role", "group");
        controls.setAttribute(
          "aria-label",
          "检查 " + (dslNames[memberType] ?? memberType) + " · " + member.source.split("/").at(-1),
        );
        type.textContent = dslNames[memberType] ?? memberType;
        hide.type = original.type = "button";
        hide.textContent = "隐藏此块";
        original.textContent = "下载原文";
        hide.dataset.dslInspectionHide = member.key;
        original.dataset.dslInspectionOriginal = member.key;
        controls.append(type, hide);
        if (sourceReturn) {
          const origin = document.createElement("button");
          origin.type = "button";
          origin.textContent = "源码返回";
          origin.dataset.dslInspectionReturn = member.key;
          controls.append(origin);
        }
        controls.append(original);
        target.append(controls);
      }
      elements = new Map();
    };
    while (walker.nextNode()) {
      const pause = budget();
      if (pause) await pause;
      const element = walker.currentNode;
      if (!(element instanceof HTMLElement) || element.closest(".dsl-inspection-block-controls")) continue;
      const key = element.dataset.logicalNode;
      if (key && !elements.has(key)) elements.set(key, element);
      if (elements.size === 32) await decorate();
    }
    if (elements.size) await decorate();
  }, lifetime);
}
