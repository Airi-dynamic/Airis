import { bindFiletreeReading } from "../figures/filetree-reading";
import { changeLogicalStructureSources } from "../logical/state/logical-reading-state";

/** The compiler marks the block that owns a source-visibility control. */
export const treeSourceOwnerSelector = ".custom-block.xt.has-tree-sources";

const pending = new WeakMap<HTMLElement, { visible: boolean; task: AbortController }>();

/** 按图块显示低频源码位置。状态只属于当前页面，不写入全局偏好。 */
export function initDslTreeSourceToggles(contentWrap: HTMLElement): void {
  bindFiletreeReading(contentWrap);
  contentWrap.addEventListener("click", (event) => {
    const origin = event.target instanceof Element ? event.target : null;
    const button = origin?.closest<HTMLButtonElement>("[data-tree-source-toggle]");
    if (!button || !contentWrap.contains(button)) return;
    const block = button.closest<HTMLElement>(treeSourceOwnerSelector);
    if (!block) return;
    const previous = pending.get(block),
      visible = !(previous?.visible ?? block.classList.contains("is-tree-source-visible")),
      key = block.dataset.logicalNode;
    if (key && block.closest("article[data-logical-window]")) {
      const task = new AbortController(),
        change = changeLogicalStructureSources(key, visible, task.signal);
      if (change) {
        previous?.task.abort();
        pending.set(block, { visible, task });
        void change
          .catch((error) => {
            if (error?.name !== "AbortError") console.error("[logical source visibility]", error);
          })
          .finally(() => {
            if (pending.get(block)?.task === task) pending.delete(block);
          });
        return;
      }
    }
    setTreeSourceVisibility(block, visible);
    block.dispatchEvent(new CustomEvent("airi:dsl-source-visibility-changed", { bubbles: true }));
  });
}

/** Apply the same reader state after a virtual block is restored. */
export function setTreeSourceVisibility(block: HTMLElement, visible: boolean): void {
  block.classList.toggle("is-tree-source-visible", visible);
  const button = block.querySelector<HTMLButtonElement>("[data-tree-source-toggle]");
  if (!button) return;
  const pressed = String(visible);
  if (button.getAttribute("aria-pressed") !== pressed) button.setAttribute("aria-pressed", pressed);
  const label = visible ? "隐藏源码位置" : "显示源码位置",
    previous = button.getAttribute("aria-label"),
    description = button.getAttribute("aria-description");
  if (previous !== label) button.setAttribute("aria-label", label);
  // The shared reader moves native titles to an accessible description on
  // hover/focus. Keep that owned description current without recreating the
  // title on every virtual commit, or overwriting a separate authored hint.
  if (description !== null && description === previous && description !== label)
    button.setAttribute("aria-description", label);
  if (button.hasAttribute("title") && button.title !== label) button.title = label;
}
